"""Real candidate ranges exercised through the board writer and dispatch gate."""
import copy
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from test_ai_status import ai_status
from control_plane.infra import review_source


class ReviewSourceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.git("init", "-q")
        self.commit("base")
        self.git("update-ref", "refs/remotes/origin/dev", "HEAD")
        self.commit("change\n\nLLM-Agent: Claude\nTask-ID: T")
        self.commit("follow-up\n\nLLM-Agent: Codex")
        self.task = dict(id="T", owner="Codex", reviewer="Claude2", status="review",
                         eligible_agents=dict(owner=["Codex"], reviewer=["Claude2"]),
                         previous_owners=["Codex2", "Claude"], candidate_branch="feature",
                         candidate_sha=self.git("rev-parse", "HEAD"), candidate_generation="v1")
        self.task["candidate_review_handoff"] = {
            k: self.task[k] for k in ("owner", "reviewer", "candidate_sha", "candidate_branch", "candidate_generation")
        }
        self.cfg = dict(agents={n.lower(): dict(display_name=n) for n in ("Claude", "Claude2", "Codex", "Codex2")})
        for ctx in (patch.object(ai_status, "ROOT", self.root),
                    patch.object(review_source, "load_config", return_value=self.cfg),
                    patch.object(ai_status, "append_log"), patch.dict(os.environ, AI_NAME="Supervisor")):
            ctx.start()
            self.addCleanup(ctx.stop)

    def git(self, *args):
        return subprocess.check_output(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                                        *args], cwd=self.root, text=True).strip()

    def commit(self, message):
        self.git("commit", "-q", "--allow-empty", "-m", message)

    def test_independent_historical_owner_can_review_outside_list(self):
        state = dict(tasks=[self.task], blockers=[], handoffs=[], agents=[])
        self.assertTrue(ai_status.reviewer_eligible(self.task, "Codex2"))
        ai_status.command_reassign(state, ["T", "Codex", "Codex2", "Review current submission"])
        self.assertEqual(self.task["reviewer"], "Codex2")
        self.assertTrue(ai_status.candidate_review_handoff_is_current(self.task))
        self.assertTrue(review_source.task_is_dispatch_eligible_for_agent(self.task, "Codex2", root=self.root))

    def test_author_anywhere_in_range_and_same_account_are_excluded(self):
        self.task["eligible_agents"]["reviewer"].extend(["Claude", "Codex", "Codex2"])
        self.task["previous_owners"] = []
        self.assertFalse(ai_status.reviewer_eligible(self.task, "Claude"))
        self.assertFalse(ai_status.reviewer_eligible(self.task, "Codex"))
        self.cfg["agents"]["codex2"]["provider"] = "claude"
        self.assertFalse(ai_status.reviewer_eligible(self.task, "Codex2"))

    def test_no_expansion_on_hold_stale_invalid_or_acceptance(self):
        for changes in (dict(human_hold=True), dict(candidate_generation="v2"), dict(status="acceptance"),
                        dict(eligible_agents=dict(owner=["Codex"], reviewer=[])),
                        dict(eligible_agents={"reviewer": 1}), dict(candidate_sha="bad")):
            self.assertFalse(ai_status.reviewer_eligible(dict(self.task, **changes), "Codex2"), changes)
        self.assertFalse(review_source.task_is_dispatch_eligible_for_agent(self.task, "Codex2", "owner"))

    def test_unattributed_commit_cannot_expand_review(self):
        self.commit("unknown")
        self.task["candidate_sha"] = self.task["candidate_review_handoff"]["candidate_sha"] = self.git("rev-parse", "HEAD")
        self.assertFalse(ai_status.reviewer_eligible(self.task, "Codex2"))
        self.task["eligible_agents"]["reviewer"].append("Claude")
        self.task["previous_owners"] = []
        self.assertFalse(ai_status.reviewer_eligible(self.task, "Claude"))

    def test_clean_sync_merge_keeps_both_branches_attributed(self):
        head = self.git("rev-parse", "HEAD")
        self.git("checkout", "-qb", "topic", "HEAD~1")
        self.commit("other branch\n\nLLM-Agent: Claude")
        self.git("merge", "-q", "--no-ff", head, "-m", "Sync")
        self.task["candidate_sha"] = self.task["candidate_review_handoff"]["candidate_sha"] = self.git("rev-parse", "HEAD")
        self.assertTrue(ai_status.reviewer_eligible(self.task, "Codex2"))
        self.assertFalse(ai_status.reviewer_eligible(self.task, "Claude"))

    def test_stale_proof_does_not_exempt_former_owner_even_if_listed(self):
        self.task["eligible_agents"]["reviewer"].append("Codex2")
        self.assertTrue(ai_status.reviewer_eligible(self.task, "Codex2"))
        self.task["candidate_generation"] = "stale"
        self.assertFalse(ai_status.reviewer_eligible(self.task, "Codex2"))

    def test_review_preferences_allow_new_registered_lanes_only(self):
        from control_plane.runtime import supervisor_runtime as runtime
        settings = {"reviewer_fallbacks": {"Claude": ["Codex2", "Gone", "Codex2"]}}
        names = runtime.reviewer_candidates_for(self.cfg, settings, "Claude")
        self.assertEqual(names, ["Codex2", "Claude2", "Codex"])

    def test_removed_reviewer_and_rechecking_expanded_reviewer(self):
        self.task["reviewer"] = self.task["candidate_review_handoff"]["reviewer"] = "Retired"
        state = dict(tasks=[self.task], blockers=[], handoffs=[], agents=[])
        for message in ("Recover an orphaned review", "Keep the same valid reviewer"):
            ai_status.command_reassign(state, ["T", "Codex", "Codex2", message])
            self.assertEqual(self.task["candidate_review_handoff"]["reviewer"], "Codex2")
            self.assertEqual(self.task["reviewer"], "Codex2")

    def test_account_and_hold_checks_apply_to_current_reviewer(self):
        for hold in ("human_hold", "waiting_for", "reviewed_sha", "non_dispatchable"):
            self.assertFalse(ai_status.reviewer_eligible(dict(self.task, **{hold: True}), "Claude2"))
        del self.task["candidate_review_handoff"]
        self.task["previous_owners"].append("cLaUde2")
        self.assertFalse(ai_status.reviewer_eligible(self.task, "Claude2"))
        self.task["previous_owners"] = []
        self.cfg["agents"]["claude2"]["provider"] = "codex"
        self.assertFalse(ai_status.reviewer_eligible(self.task, "Claude2"))

    def test_author_cannot_approve_even_when_assigned(self):
        self.task["reviewer"] = self.task["candidate_review_handoff"]["reviewer"] = "Claude"
        self.task["eligible_agents"]["reviewer"].append("Claude")
        self.task["previous_owners"] = []
        state = dict(tasks=[self.task], blockers=[], handoffs=[], agents=[])
        with patch.dict(os.environ, AI_NAME="Claude", REVIEWED_SHA=self.task["candidate_sha"]), \
                patch.object(ai_status, "candidate_required", return_value=True), \
                patch.object(ai_status, "git_commit_exists", return_value=True), \
                self.assertRaisesRegex(SystemExit, "not independent"):
            ai_status.command_approve(state, ["T", "Reviewed this candidate"])
        self.assertNotIn("reviewed_sha", self.task)

    def test_assign_cannot_replace_review_roles(self):
        state = dict(tasks=[self.task], blockers=[], handoffs=[], agents=[])
        for owner, reviewer in (("Codex", "Claude"), ("Codex2", "Claude2")):
            with self.assertRaises(SystemExit):
                ai_status.command_assign(state, ["T", owner, reviewer])
            self.assertEqual((self.task["owner"], self.task["reviewer"]), ("Codex", "Claude2"))

    def test_manual_merge_resolution_needs_attribution(self):
        head = self.git("rev-parse", "HEAD")
        self.git("checkout", "-qb", "topic", "HEAD~1")
        self.commit("another branch\n\nLLM-Agent: Claude")
        self.git("merge", "-q", "--no-ff", "--no-commit", head)
        (self.root / "extra").write_text("unattributed resolution\n")
        self.git("add", "extra")
        self.commit("manual merge")
        self.task["candidate_sha"] = self.task["candidate_review_handoff"]["candidate_sha"] = self.git("rev-parse", "HEAD")
        self.assertFalse(ai_status.reviewer_eligible(self.task, "Codex2"))

    def test_root_and_octopus_authors_rejected_even_when_listed(self):
        self.task["previous_owners"] = []
        tree = self.git("rev-parse", "HEAD^{tree}")
        parents = [self.git("commit-tree", tree, "-m", str(n)) for n in range(3)]
        for refs in ([], [arg for parent in parents for arg in ("-p", parent)]):
            sha = self.git("commit-tree", tree, *refs, "-m", "implementation\n\nLLM-Agent: Claude2")
            self.task["candidate_sha"] = self.task["candidate_review_handoff"]["candidate_sha"] = sha
            self.assertFalse(ai_status.reviewer_eligible(self.task, "Claude2"))

    def test_cannot_change_both_roles_on_submission(self):
        state = dict(tasks=[self.task], blockers=[], handoffs=[], agents=[])
        with self.assertRaisesRegex(SystemExit, "Owner reassignment"):
            ai_status.command_reassign(state, ["T", "Claude2", "Codex2", "Reassign both roles"])
        self.assertEqual(self.task["owner"], "Codex")
        self.assertEqual(self.task["candidate_review_handoff"]["reviewer"], "Claude2")

    def test_reopen_does_not_grant_a_new_assignment_or_approval(self):
        check = review_source.task_is_dispatch_eligible_for_agent
        self.task["reviewed_sha"] = self.task["candidate_sha"]
        self.assertFalse(check(self.task, "Claude2", "reviewer", root=self.root))
        self.assertFalse(check(self.task, "Codex2", "reviewer", root=self.root, reopening=True))
        self.assertTrue(check(self.task, "Claude2", "reviewer", root=self.root, reopening=True))
        self.task["human_hold"] = True
        self.assertFalse(check(self.task, "Claude2", "reviewer", root=self.root, reopening=True))

    def accepted(self, merge_sha, **changes):
        """The submission after its assigned reviewer approved it and asked to see it again."""
        task = {**self.task, "status": "acceptance", "merge_sha": merge_sha, "ci_status": "success",
                "reviewed_sha": self.task["candidate_sha"], "ci_sha": self.task["candidate_sha"], **changes}
        task["candidate_review_handoff"] = {**self.task["candidate_review_handoff"], "reviewer": task["reviewer"]}
        task["acceptance_review_request"] = dict(
            {k: task[k] for k in ("candidate_sha", "candidate_generation", "reviewed_sha", "merge_sha", "reviewer")},
            task_id="T", request_id="r1", state="pending", requested_by="Supervisor",
            requested_at="2026-12-21T00:00:00Z", reason="Check evidence", evidence_ref="run")
        return task

    def merge(self, parent="refs/remotes/origin/dev"):
        """Merge the submission so that origin/dev contains it."""
        sha = self.git("commit-tree", "HEAD^{tree}", "-p", parent, "-p", self.task["candidate_sha"], "-m", "merge")
        self.git("update-ref", "refs/remotes/origin/dev", sha)
        self.assertEqual(self.git("rev-list", f"origin/dev..{self.task['candidate_sha']}"), "")
        return sha

    def returns_to_signer(self, task):
        return review_source.task_is_dispatch_eligible_for_agent(task, task["reviewer"], root=self.root)

    def test_merged_source_is_counted_from_the_trunk_it_joined(self):
        self.cfg["agents"]["gemini"] = dict(display_name="Gemini")
        sha = self.merge()
        # Codex2 owned this task before, so only a complete recount clears it.
        self.assertTrue(self.returns_to_signer(self.accepted(sha, reviewer="Codex2")))
        self.assertTrue(self.returns_to_signer(self.accepted(sha, reviewer="Gemini")))
        # Claude wrote a commit; the record of owners alone would not show it.
        self.assertFalse(self.returns_to_signer(self.accepted(sha, reviewer="Claude", previous_owners=[])))
        # The recount speaks for the signer alone. Another former owner stays
        # out, listed and independent or not.
        self.task["eligible_agents"]["reviewer"].append("Codex2")
        self.assertFalse(review_source.task_is_dispatch_eligible_for_agent(
            self.accepted(sha, reviewer="Gemini"), "Codex2", root=self.root))

    def test_squash_merge_is_counted_the_same_way(self):
        sha = self.git("commit-tree", "HEAD^{tree}", "-p", "refs/remotes/origin/dev", "-m", "squash")
        self.git("update-ref", "refs/remotes/origin/dev", sha)
        self.assertTrue(self.returns_to_signer(self.accepted(sha, reviewer="Codex2")))
        self.assertFalse(self.returns_to_signer(self.accepted(sha, reviewer="Claude", previous_owners=[])))

    def test_inconclusive_recount_keeps_the_signature_except_for_former_owners(self):
        self.cfg["agents"]["gemini"] = dict(display_name="Gemini")
        tree = self.git("rev-parse", "HEAD^{tree}")
        trunk = self.git("commit-tree", tree, "-m", "trunk work\n\nLLM-Agent: Gemini")
        candidate = self.git("commit-tree", tree, "-p", trunk, "-m", "change\n\nLLM-Agent: Codex")
        self.task["candidate_sha"] = self.task["candidate_review_handoff"]["candidate_sha"] = candidate
        # A shallow clone cuts the trunk loose from the candidate's history, so
        # the range also lists trunk work by people who never touched the task.
        cut = self.git("commit-tree", tree, "-m", "shallow boundary")
        disconnected = self.git("commit-tree", tree, "-p", cut, "-m", "squash")
        self.assertIn(trunk, self.git("rev-list", f"{disconnected}^1..{candidate}"))
        for name, merge_sha in (("disconnected", disconnected), ("fast-forward", candidate), ("missing", "a" * 40)):
            with self.subTest(name):
                self.assertTrue(self.returns_to_signer(self.accepted(merge_sha, reviewer="Gemini")))
                self.assertFalse(self.returns_to_signer(self.accepted(merge_sha, reviewer="Codex2")))

    def move(self, task, reviewer):
        """Ask for the pending decision to move, as the Supervisor does, on an otherwise empty board."""
        ai_status.append_log.reset_mock()
        state = dict(tasks=[task], blockers=[], handoffs=[], agents=[])
        ai_status.command_reassign(state, ["T", "Codex", reviewer, "The signer is unavailable"])

    def assert_not_moved(self, task, reviewer, error):
        before = copy.deepcopy(task)
        with self.assertRaisesRegex(SystemExit, error):
            self.move(task, reviewer)
        self.assertEqual(task, before)
        ai_status.append_log.assert_not_called()

    def test_decision_moves_only_to_someone_absent_from_the_merged_range(self):
        check = review_source.task_is_dispatch_eligible_for_agent
        squash = self.git("commit-tree", "HEAD^{tree}", "-p", "refs/remotes/origin/dev", "-m", "squash")
        for name, merge_sha in (("squash", squash), ("merge", self.merge())):
            with self.subTest(name):
                # Claude committed; a list entry and no record of owning the task do not hide it.
                author = self.accepted(merge_sha, previous_owners=["Codex2"],
                                       eligible_agents=dict(owner=["Codex"], reviewer=["Claude2", "Claude"]))
                self.assert_not_moved(author, "Claude", "check commits")
                # Codex2 owned the task and committed nothing.
                task = self.accepted(merge_sha)
                self.assertIn("Codex2", task["previous_owners"])
                self.move(task, "Codex2")
                self.assertEqual(task["candidate_review_handoff"]["reviewer"], "Claude2")
                for lane, allowed in (("Codex2", True), ("Claude2", False), ("Claude", False), ("Codex", False)):
                    self.assertEqual(check(task, lane, root=self.root), allowed, lane)

    def test_inconclusive_source_never_moves_a_decision(self):
        self.cfg["agents"]["gemini"] = dict(display_name="Gemini")
        merged = self.merge()
        self.move(self.accepted(merged), "Gemini")
        cut = self.git("commit-tree", "HEAD^{tree}", "-m", "shallow boundary")
        disconnected = self.git("commit-tree", "HEAD^{tree}", "-p", cut, "-m", "squash")
        for name, merge_sha in (("shallow", disconnected), ("fast-forward", self.task["candidate_sha"]),
                                ("missing", "a" * 40)):
            with self.subTest(name):
                task = self.accepted(merge_sha)
                # The signer may still answer; someone who never signed may not take over.
                self.assertTrue(self.returns_to_signer(task))
                self.assert_not_moved(task, "Gemini", "not every commit could be attributed")
        self.commit("unknown")
        self.task["candidate_sha"] = self.task["candidate_review_handoff"]["candidate_sha"] = self.git("rev-parse", "HEAD")
        self.assert_not_moved(self.accepted(merged), "Gemini", "not every commit could be attributed")

    def test_moved_decision_is_recounted_when_it_is_dispatched(self):
        task = self.accepted(self.merge())
        self.move(task, "Codex2")
        self.assertTrue(self.returns_to_signer(task))
        self.assertFalse(review_source.task_is_dispatch_eligible_for_agent(task, "Codex2", root=self.root / "gone"))
        with patch.dict(self.cfg["agents"]["codex2"], provider="claude"):
            self.assertFalse(self.returns_to_signer(task))

    def report_task(self, **overrides):
        """Hand off a noncanonical report task through the real board command."""
        task = dict(
            id="RPT",
            title="Report review",
            owner="Codex",
            reviewer="Claude2",
            status="in_progress",
            task_class="report",
            mutates_canonical=False,
            depends_on=[],
            eligible_agents=dict(owner=["Codex"], reviewer=["Claude2"]),
            **overrides,
        )
        state = dict(tasks=[task], blockers=[], handoffs=[], agents=[])
        with patch.dict(os.environ, AI_NAME=task["owner"], CANDIDATE_SHA="", CANDIDATE_BRANCH=""):
            ai_status.command_handoff(state, [task["id"], task["reviewer"], "Report ready for review"])
        return state, task

    def test_noncanonical_report_handoff_allows_listed_reviewer_reassign_and_approve(self):
        for name, required, expected_status in (
            ("no_required_acceptance", [], "done"),
            ("missing_required_acceptance", ["external_smoke"], "acceptance"),
        ):
            with self.subTest(name):
                state, task = self.report_task(required_acceptance=required)
                self.assertEqual(task["status"], "review")
                self.assertEqual(task["candidate_sha"], "not_applicable")
                self.assertEqual(task["candidate_branch"], "not_applicable")
                self.assertEqual(
                    task["candidate_review_handoff"],
                    {
                        k: task[k]
                        for k in ("owner", "reviewer", "candidate_sha", "candidate_branch", "candidate_generation")
                    },
                )
                self.assertTrue(
                    review_source.task_is_dispatch_eligible_for_agent(task, "Claude2", "reviewer", root=self.root)
                )
                self.assertTrue(ai_status.reviewer_eligible(task, "Claude2"))

                with patch.dict(os.environ, AI_NAME="Supervisor"):
                    ai_status.command_reassign(state, [task["id"], "Codex", "Claude2", "Keep assigned reviewer"])
                self.assertEqual(task["reviewer"], "Claude2")

                with patch.dict(os.environ, AI_NAME="Claude2", REVIEWED_SHA="not_applicable"):
                    ai_status.command_approve(state, [task["id"], "Approved report"])
                self.assertEqual(task["status"], expected_status)
                self.assertEqual(task["reviewed_sha"], "not_applicable")
                self.assertEqual(task["merge_sha"], "not_applicable")

    def test_noncanonical_report_enforces_owner_former_owner_alias_and_list_boundaries(self):
        _, task = self.report_task()
        # Baseline: listed independent reviewer is allowed.
        self.assertTrue(ai_status.reviewer_eligible(task, "Claude2"))

        # Current owner is rejected even if listed as reviewer.
        owner_listed = copy.deepcopy(task)
        owner_listed["eligible_agents"]["reviewer"].append("Codex")
        self.assertFalse(review_source.task_is_dispatch_eligible_for_agent(owner_listed, "Codex", "reviewer", root=self.root))
        self.assertFalse(ai_status.reviewer_eligible(owner_listed, "Codex"))

        # Unlisted independent agent is rejected (proves _source_independent returns None, not True).
        self.assertFalse(review_source.task_is_dispatch_eligible_for_agent(task, "Codex2", "reviewer", root=self.root))
        self.assertFalse(ai_status.reviewer_eligible(task, "Codex2"))

        # Listed former owner (case-insensitive) is rejected.
        former = copy.deepcopy(task)
        former["previous_owners"] = ["Codex", "cLaUde2"]
        self.assertFalse(review_source.task_is_dispatch_eligible_for_agent(former, "Claude2", "reviewer", root=self.root))
        self.assertFalse(ai_status.reviewer_eligible(former, "Claude2"))

        # Listed reviewer sharing the owner's account is rejected.
        with patch.dict(self.cfg["agents"]["claude2"], provider="codex"):
            self.assertFalse(review_source.task_is_dispatch_eligible_for_agent(task, "Claude2", "reviewer", root=self.root))
            self.assertFalse(ai_status.reviewer_eligible(task, "Claude2"))

    def test_noncanonical_report_rejects_handoff_mismatch_holds_and_invalid_candidates(self):
        _, task = self.report_task()

        # Mismatched candidate_review_handoff fields are rejected.
        for field, bad_value in (
            ("owner", "Codex2"),
            ("reviewer", "Codex2"),
            ("candidate_generation", "stale-generation"),
            ("candidate_sha", "other"),
            ("candidate_branch", "feature"),
        ):
            with self.subTest(handoff_mismatch=field):
                mutated = copy.deepcopy(task)
                mutated["candidate_review_handoff"][field] = bad_value
                self.assertFalse(
                    review_source.task_is_dispatch_eligible_for_agent(mutated, "Claude2", "reviewer", root=self.root)
                )
                self.assertFalse(ai_status.reviewer_eligible(mutated, "Claude2"))

        # Holds still block dispatch/review.
        for hold in ("human_hold", "waiting_for", "non_dispatchable"):
            with self.subTest(hold=hold):
                held = copy.deepcopy(task)
                held[hold] = True if hold != "waiting_for" else "Human"
                self.assertFalse(
                    review_source.task_is_dispatch_eligible_for_agent(held, "Claude2", "reviewer", root=self.root)
                )
                self.assertFalse(ai_status.reviewer_eligible(held, "Claude2"))

        # Non-report mutates_canonical values with not_applicable candidate are rejected.
        for label, value in (("true", True), ("none", None), ("string_false", "false")):
            with self.subTest(mutates_canonical=label):
                canonical = copy.deepcopy(task)
                if value is None:
                    canonical.pop("mutates_canonical", None)
                else:
                    canonical["mutates_canonical"] = value
                self.assertFalse(
                    review_source.task_is_dispatch_eligible_for_agent(canonical, "Claude2", "reviewer", root=self.root)
                )
                self.assertFalse(ai_status.reviewer_eligible(canonical, "Claude2"))

        # Malformed SHA or non-not_applicable branch even with mutates_canonical=False is rejected.
        for label, changes in (
            ("bad_sha", dict(candidate_sha="bad")),
            ("short_sha", dict(candidate_sha="deadbeef")),
            ("non_report_branch", dict(candidate_branch="feature")),
        ):
            with self.subTest(invalid_candidate=label):
                invalid = copy.deepcopy(task)
                invalid.update(changes)
                invalid["candidate_review_handoff"].update(changes)
                self.assertFalse(
                    review_source.task_is_dispatch_eligible_for_agent(invalid, "Claude2", "reviewer", root=self.root)
                )
                self.assertFalse(ai_status.reviewer_eligible(invalid, "Claude2"))

    def test_noncanonical_report_rejects_former_owner_same_account_alias_and_allows_distinct_account(self):
        task = dict(
            id="RPT-ALIAS",
            title="Report review",
            owner="Claude",
            reviewer="Claude2",
            status="todo",
            task_class="report",
            mutates_canonical=False,
            depends_on=[],
            required_acceptance=[],
            eligible_agents=dict(owner=["Codex", "Claude"], reviewer=["Claude2"]),
        )
        state = dict(tasks=[task], blockers=[], handoffs=[], agents=[])

        with patch.dict(os.environ, AI_NAME="Claude"):
            ai_status.command_start(state, ["RPT-ALIAS", "Start report"])
            ai_status.command_progress(state, ["RPT-ALIAS", "Drafted report"])
        with patch.dict(os.environ, AI_NAME="Supervisor"):
            ai_status.command_reassign(state, ["RPT-ALIAS", "Codex", "Claude2", "Reassign owner"])
        with patch.dict(os.environ, AI_NAME="Codex", CANDIDATE_SHA="", CANDIDATE_BRANCH=""):
            ai_status.command_handoff(state, ["RPT-ALIAS", "Claude2", "Report ready"])

        self.assertIn("Claude", task.get("previous_owners", []))
        self.assertEqual(task["status"], "review")
        self.assertEqual(task["candidate_sha"], "not_applicable")
        self.assertEqual(task["candidate_branch"], "not_applicable")

        # Same account as former owner Claude must be rejected.
        with (
            patch.dict(self.cfg["agents"]["claude"], account_pool="shared-claude"),
            patch.dict(self.cfg["agents"]["claude2"], account_pool="shared-claude"),
        ):
            self.assertFalse(
                review_source.task_is_dispatch_eligible_for_agent(task, "Claude2", "reviewer", root=self.root)
            )
            self.assertFalse(ai_status.reviewer_eligible(task, "Claude2"))
            with (
                patch.dict(os.environ, AI_NAME="Claude2", REVIEWED_SHA="not_applicable"),
                self.assertRaises(SystemExit),
            ):
                ai_status.command_approve(state, ["RPT-ALIAS", "Attempt approve"])
            self.assertEqual(task["status"], "review")
            self.assertNotIn("reviewed_sha", task)

        # Distinct accounts on the exact same card must be allowed.
        self.assertTrue(
            review_source.task_is_dispatch_eligible_for_agent(task, "Claude2", "reviewer", root=self.root)
        )
        self.assertTrue(ai_status.reviewer_eligible(task, "Claude2"))
        with patch.dict(os.environ, AI_NAME="Claude2", REVIEWED_SHA="not_applicable"):
            ai_status.command_approve(state, ["RPT-ALIAS", "Approved report"])
        self.assertEqual(task["status"], "done")
        self.assertEqual(task["reviewed_sha"], "not_applicable")
        self.assertEqual(task["merge_sha"], "not_applicable")
