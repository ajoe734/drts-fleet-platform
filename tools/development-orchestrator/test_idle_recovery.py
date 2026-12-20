"""Regression checks for idle recovery and reviewed tooling activation."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch, Mock

import github_bus
from control_plane.runtime import supervisor_runtime as rt
from control_plane.infra import reviewed_release as rel
from control_plane.domain.unblock_resolution import approved_scope_path
from control_plane.infra.queue_repo import QueueRepository
from control_plane.infra.task_board_repo import task_board_lock_path, task_board_transaction
from test_dispatch_balance import merged, task, worker


def past(seconds):
    return (datetime.now(timezone.utc) - timedelta(seconds=seconds)).isoformat()


def fixture_git(root, *args):
    return subprocess.check_output(
        ["git", "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", *args],
        cwd=root, text=True, timeout=10,
    ).strip()


class Idle(unittest.TestCase):
    def setUp(self):
        self.state = {"workers": {}, "queue": {"events": {}}, "provider_pauses": {},
                      "supervisor": {"focus_mode": "execution"},
                      "deadlock_recovery": {"idle": {"since": past(302)}}}
        self.board = {"tasks": [task(status="blocked")], "blockers": []}
        self.config = {"supervisor": {}}
        for name in ("load_approval_state", "write_activity_log", "choose_chair_reviewer",
                     "apply_chair_candidate_ci_resume_action", "dependency_ready_blocked_task_records"):
            p = patch.object(rt, name)
            setattr(self, name, p.start())
            self.addCleanup(p.stop)
        self.load_approval_state.return_value = {"pending": []}
        self.dependency_ready_blocked_task_records.return_value = []

    def check(self, busy=False):
        return rt.idle_recovery(self.config, self.state, self.board, {}, busy=busy)

    def test_five_minutes_then_suppress_unchanged(self):
        self.state["deadlock_recovery"].clear()
        self.assertFalse(self.check())
        self.assertFalse(self.check())
        self.load_approval_state.assert_not_called()
        clock = self.state["deadlock_recovery"]["idle"]
        clock["since"] = past(305)
        self.assertFalse(self.check())
        self.assertFalse(self.check())
        clock["checked_at"] = past(305)
        self.assertFalse(self.check())
        self.write_activity_log.assert_called_once()
        self.assertFalse(self.check(busy=True))
        self.assertNotIn("idle", self.state["deadlock_recovery"])

    def test_active_review_maintenance_and_pending_approvals(self):
        for key, value in (("chair_review", {"active_review": {"id": "one"}}),
                           ("provider_pauses", {"codex": {"kind": "maintenance"}})):
            with patch.dict(self.state, {key: value}):
                self.check()
        self.state["deadlock_recovery"]["idle"] = {"since": past(305)}
        self.load_approval_state.return_value = {"pending": [{"status": "pending", "id": "waiting"}]}
        self.check()
        self.dependency_ready_blocked_task_records.assert_not_called()

    def test_retry_only_unserved_chair_when_lane_available(self):
        self.dependency_ready_blocked_task_records.return_value = [{"task_id": "T"}]
        self.state["chair_review"] = {"blocked": {"reason": "blocked_task_triage", "blocked_at": past(600)},
                                      "last_attempt_at": past(800), "cooldown_until": past(-1000)}
        self.choose_chair_reviewer.return_value = ("codex", "Codex")
        self.check()
        self.assertNotIn("cooldown_until", self.state["chair_review"])

    def test_no_automatic_merged_approval_or_dependency_bypass(self):
        self.dependency_ready_blocked_task_records.side_effect = self.records
        self.board["tasks"][0]["depends_on"] = ["upstream"]
        self.board["tasks"].append(task("upstream", status="in_progress"))
        with patch.object(rt, "apply_supervisor_merged_acceptance_resume") as resume:
            self.check()
            resume.assert_not_called()
        self.apply_chair_candidate_ci_resume_action.assert_not_called()
        self.assertEqual(self.write_activity_log.call_args.args[1]["dependency_ready_blocked"], 0)

    records = staticmethod(rt.dependency_ready_blocked_task_records)

    def test_busy_guards(self):
        self.assertTrue(rel.idle(self.state, {"pending": []}))
        for key, value in [("queue", {"events": {"one": {}}}), ("workers", {"run": {"status": "running"}}),
                           ("workers", {"run": {"status": "suspended_approval"}}),
                           ("disk_guard", {"dispatch_blocked": True}),
                           ("provider_pauses", {"codex": {"kind": "maintenance"}}),
                           ("chair_review", {"active_review": "running"})]:
            with patch.dict(self.state, {key: value}):
                self.assertFalse(rel.idle(self.state, {"pending": []}), key)
        self.assertFalse(rel.idle(self.state, {"pending": [{"id": "q"}]}))

    def test_scoped_file_in_dev_not_in_status_checkout(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            def git(*args):
                return subprocess.check_output(["git", *args], cwd=root, text=True).strip()
            git("init", "-q")
            name = "tests/w7.ts"
            (root / "tests").mkdir()
            (root / name).write_text("fixture")
            git("add", name)
            git("-c", "user.email=test@example.invalid", "-c", "user.name=Fixture", "commit", "-qm", "fixture")
            git("update-ref", "refs/remotes/origin/dev", "HEAD")
            (root / name).unlink()
            t = task(status="blocked", waiting_for="Claude", next="scope", auto_scope_extensions=[name],
                     write_scopes=["tests/stub.ts"])
            board = {"tasks": [t], "blockers": [{"task_id": "TASK", "kind": "scope", "status": "open",
                     "owner": t["owner"], "waiting_for": "Claude", "message": "scope",
                     "created_at": t["last_update"], "scope_path": name}]}
            self.assertEqual(approved_scope_path(board, t, root), name)
            board["tasks"].append(task("BUSY", write_scopes=["tests/**"]))
            self.assertIsNone(approved_scope_path(board, t, root))
            board["tasks"].pop()
            (root / name).symlink_to("missing")
            self.assertIsNone(approved_scope_path(board, t, root))

    @staticmethod
    def release():
        t = merged(id="ORCH-REPAIR", phase="Tooling", task_class="implementation",
                   pr_url="https://github.com/ajoe734/drts-fleet-platform/pull/5",
                   required_acceptance=["review_ci_merge", "active_release_dispatch_verified"])
        proof = {k: t[k] for k in ("candidate_sha", "candidate_generation", "reviewed_sha", "reviewer",
                                   "ci_sha", "ci_status", "merge_sha", "pr_url")}
        proof.update(base="dev", review_run="rev", tree="c"*40)
        t["acceptance_evidence"] = {"review_ci_merge": proof}
        t["worker_outcomes"] = {"rev": dict(command="approve", role="reviewer", outcome="advanced",
                                              agent=t["reviewer"], candidate_sha=t["candidate_sha"],
                                              candidate_generation=t["candidate_generation"])}
        return t

    def test_release_bound_to_review_and_exact_merge(self):
        t = self.release()
        self.assertEqual(rel.reviewed_release(t), "b"*40)
        for k, v in (("reviewer", t["owner"]), ("external_gate", True), ("worker_outcomes", {}),
                     ("previous_owners", [t["reviewer"]]), ("candidate_generation", "replaced"),
                     ("merge_sha", "d"*40), ("ci_sha", "e"*40), ("phase", "Product"), ("status", "blocked")):
            self.assertIsNone(rel.reviewed_release(dict(t, **{k: v})), k)

    def test_release_rejects_malformed_proof_and_gate_fields(self):
        t = self.release()
        for field, value in (("previous_owners", 1), ("required_acceptance", [["active_release_dispatch_verified"]]),
                             ("worker_outcomes", None), ("worker_outcomes", {"rev": None})):
            with self.subTest(field=field, value=value):
                self.assertIsNone(rel.reviewed_release(dict(t, **{field: value})))
        proof = t["acceptance_evidence"]["review_ci_merge"]
        for value in (["c" * 40], "short", "z" * 40):
            with self.subTest(tree=value), patch.dict(proof, tree=value):
                self.assertIsNone(rel.reviewed_release(t))
        with patch.dict(proof, review_run=" "), patch.dict(t["worker_outcomes"], {" ": t["worker_outcomes"]["rev"]}):
            self.assertIsNone(rel.reviewed_release(t))

    @patch.object(rt.subprocess, "run")
    def test_opt_in_single_offer(self, run):
        t = self.release()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(rt, "config_path", return_value=root / "ai-status.json"), patch.object(
                    rt, "REPO_ROOT", (root / ".artifacts/releases/active").resolve()):
                def offer():
                    return rt.offer_tooling_release(self.config, self.state, {"tasks": [t]}, {"pending": []})
                self.assertFalse(offer())
                self.config["supervisor"]["auto_activate_reviewed_tooling"] = True
                self.assertTrue(offer())
                self.assertFalse(offer())
                run.assert_called_once()


class ReleasePaths(unittest.TestCase):
    def check_rename(self, source, destination):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        def git(*args):
            return fixture_git(root, *args)

        git("init", "-q")
        git("config", "diff.renames", "true")
        (root / rel.PACKAGE).mkdir(parents=True)
        (root / rel.PACKAGE / "base").write_text("base")
        (root / "apps").mkdir()
        (root / source).write_text("rename fixture")
        git("add", ".")
        git("commit", "-qm", "active release")
        git("mv", source, destination)
        tree = git("write-tree")
        candidate = git("commit-tree", tree, "-p", "HEAD", "-m", "candidate")
        head = git("commit-tree", tree, "-p", "HEAD", "-m", "merged")
        git("update-ref", "refs/remotes/origin/dev", head)
        self.assertEqual(git("diff", "--name-status", "HEAD", head), f"R100\t{source}\t{destination}")

        t = Idle.release()
        t.update(candidate_sha=candidate, reviewed_sha=candidate, ci_sha=candidate, merge_sha=head)
        t["acceptance_evidence"]["review_ci_merge"].update(
            candidate_sha=candidate, reviewed_sha=candidate, ci_sha=candidate, merge_sha=head, tree=tree)
        t["worker_outcomes"]["rev"]["candidate_sha"] = candidate
        run = rel.run
        def github(*args, **kwargs):
            if args[:3] == ("gh", "pr", "view"):
                return json.dumps(dict(url=t["pr_url"], state="MERGED", baseRefName="dev",
                                       headRefOid=candidate, mergeCommit={"oid": head}))
            if args[:3] == ("gh", "pr", "checks"):
                return json.dumps([dict(name="orchestrator-tests", bucket="pass")])
            self.assertEqual(args[0], "git")
            return run(*args, **kwargs)
        with patch.object(rel, "run", side_effect=github):
            self.assertEqual(rel.check_git(root, root, t), head)

    def test_rename_into_tooling_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "not tooling only"):
            self.check_rename("apps/example.txt", rel.PACKAGE + "/example.txt")

    def test_rename_out_of_tooling_rejected(self):
        with self.assertRaisesRegex(RuntimeError, "not tooling only"):
            self.check_rename(rel.PACKAGE + "/example.txt", "apps/example.txt")

    def test_rename_inside_tooling_allowed(self):
        self.check_rename(rel.PACKAGE + "/example.txt", rel.PACKAGE + "/renamed.txt")


class IdleCI(unittest.TestCase):
    def setUp(self):
        from test_chair_review import CandidateCiResumeTests

        self.fixture = CandidateCiResumeTests()
        self.addCleanup(self.fixture.doCleanups)
        self.fixture.setUp()
        self.action = self.fixture.block_ci_candidate_beyond_chair_window()
        self.config = self.fixture.config
        self.state = {"workers": {}, "queue": {"events": {}}, "provider_pauses": {},
                      "supervisor": {"focus_mode": "execution"},
                      "deadlock_recovery": {"idle": {"since": past(301)}}}
        self.config["supervisor"] = {"auto_activate_reviewed_tooling": True}
        self.board = rt.load_status(self.config)
        for ctx in (patch.dict(os.environ, PATH=os.defpath),
                    patch.object(rt, "load_approval_state", return_value={"pending": []}),
                    patch.object(rt, "REPO_ROOT", self.fixture.root / ".artifacts/releases/active")):
            ctx.start()
            self.addCleanup(ctx.stop)

    def check(self):
        self.state["deadlock_recovery"]["idle"]["checked_at"] = past(301)
        return rt.idle_recovery(self.config, self.state, self.board, {}, busy=False)

    def check_offers(self, failure=None):
        a, b = Idle.release(), Idle.release()
        b.update(id="ORCH-SECOND", merge_sha="c" * 40)
        b["acceptance_evidence"]["review_ci_merge"]["merge_sha"] = b["merge_sha"]
        self.board["tasks"].extend([a, b, dict(a, id="ORCH-DUPLICATE")])
        self.fixture.pr["mergeStateStatus"] = "DIRTY"
        with patch.object(rt.subprocess, "run", side_effect=failure) as run, patch.object(
                github_bus, "gh_json", side_effect=self.fixture.observe) as reads:
            for _ in range(5):
                self.check()
        offers = [call.args[0][-3] for call in run.call_args_list]
        polls = [call for call in reads.call_args_list if call.args[0][0] == "pr"]
        self.assertEqual((offers, len(polls)), (["ORCH-REPAIR", "ORCH-SECOND"], 5))

    def test_deferred_releases_do_not_alternate_or_starve_ci(self):
        self.check_offers()

    def test_launch_failures_do_not_alternate_or_starve_ci(self):
        self.check_offers(subprocess.CalledProcessError(1, "systemd-run"))

    def test_invalid_review_receipt_skips_only_that_release(self):
        initial = self.board
        for run_id, outcomes in (({"id": "rev"}, None), (["rev"], None), ("missing", None),
                                 ("rev", []), ("rev", {"rev": ["approve"]}), ("rev", None)):
            with self.subTest(run_id=run_id, outcomes=outcomes):
                first, second = Idle.release(), Idle.release()
                evidence = first.pop("acceptance_evidence")
                evidence["review_ci_merge"]["review_run"] = run_id
                second.update(id="ORCH-NEXT", merge_sha="d" * 40)
                second["acceptance_evidence"]["review_ci_merge"]["merge_sha"] = second["merge_sha"]
                board = dict(initial, tasks=[*initial["tasks"], first, second])
                self.fixture.path.write_text(json.dumps(board))
                result = rt.run_task_board_command(
                    self.config, "record-acceptance", [first["id"], "merge evidence"],
                    environ={"AI_NAME": "Supervisor", "ACCEPTANCE_EVIDENCE_JSON": json.dumps(evidence)})
                self.assertTrue(result.ok, result.error)
                self.board = rt.load_status(self.config)
                recorded = self.board["tasks"][-2]
                self.assertEqual(recorded["acceptance_evidence"], evidence)
                if outcomes is not None:
                    recorded["worker_outcomes"] = outcomes
                self.state["deadlock_recovery"] = {"idle": {"since": past(301)}}
                with patch.object(rt.subprocess, "run") as launch, patch.object(
                        github_bus, "gh_json", side_effect=self.fixture.observe) as reads:
                    self.check()
                expected = first if run_id == "rev" and outcomes is None else second
                launch.assert_called_once()
                self.assertEqual(launch.call_args.args[0][-3], expected["id"])
                self.assertEqual(self.state["deadlock_recovery"]["release_attempts"],
                                 {expected["merge_sha"]: expected["id"]})
                self.assertEqual(reads.call_count, 2)

    def test_green_observation_waits_for_explicit_chair_decision(self):
        before = self.fixture.path.read_bytes()
        with patch.object(github_bus, "gh_json", side_effect=self.fixture.observe) as reads:
            self.check()
            self.assertEqual(reads.call_count, 2)
            self.assertEqual(self.fixture.path.read_bytes(), before)
            self.assertTrue(rt.apply_chair_parent_resume_action(self.config, {}, self.action))
            self.assertEqual(reads.call_count, 4)
        board = rt.load_status(self.config)
        self.assertEqual(board["tasks"][-1]["status"], "review")
        self.assertEqual(board["blockers"][0]["status"], "resolved")

    def test_system_hold_survives_either_order_of_ci_wait(self):
        from control_plane.domain.chair_policy import open_blocker_fingerprint

        candidate = self.fixture.task
        candidate.pop("waiting_for", None)
        tid = candidate["id"]
        hold = ("system-block", [tid, "independent maintenance"], {"AI_NAME": "Supervisor"})
        wait = ("blocker", [tid, "rerun", candidate["reviewer"], "--candidate-ci"], {
            "AI_NAME": candidate["owner"], "ORCH_RUN_ID": "delayed-owner",
            "ORCH_DISPATCH_TASK_ID": tid, "ORCH_DISPATCH_ROLE": "owner",
            "ORCH_DISPATCH_AGENT": candidate["owner"],
            "ORCH_DISPATCH_CANDIDATE_SHA": candidate["candidate_sha"],
            "ORCH_DISPATCH_CANDIDATE_GENERATION": candidate["candidate_generation"],
        })
        for first, second in ((hold, wait), (wait, hold), (wait, wait)):
            with self.subTest(first=first[0], second=second[0]):
                self.fixture.path.write_text(json.dumps(self.fixture.board))
                for command, args, env in (first, second):
                    result = rt.run_task_board_command(self.config, command, args, environ=env)
                    self.assertTrue(result.ok, result.error)
                before = rt.load_status(self.config)
                fingerprint, _ = open_blocker_fingerprint(before["blockers"], tid)
                action = dict(self.action, blocker_fingerprint=fingerprint)
                with patch.object(github_bus, "gh_json", side_effect=self.fixture.observe):
                    resumed = rt.apply_chair_parent_resume_action(self.config, {}, action)
                after = rt.load_status(self.config)
                current = after["tasks"][-1]
                if hold in (first, second):
                    self.assertFalse(resumed)
                    self.assertEqual(after, before)
                    self.assertEqual((current["status"], current["next"]), ("blocked", hold[1][1]))
                    if first == hold:
                        self.assertNotIn("waiting_for", current)
                    self.assertCountEqual([b["kind"] for b in after["blockers"] if b["status"] == "open"],
                                          ["general", "candidate_ci"])
                else:
                    self.assertTrue(resumed)
                    self.assertEqual(current["status"], "review")
                    self.assertEqual([b["status"] for b in after["blockers"]], ["resolved", "resolved"])

    def test_system_hold_during_idle_ci_observation_remains_blocked(self):
        def observe(args):
            result = self.fixture.observe(args)
            if args[0] == "api":
                hold = rt.run_task_board_command(
                    self.config, "system-block", [self.action["task_id"], "maintenance"],
                    environ={"AI_NAME": "Supervisor"})
                self.assertTrue(hold.ok, hold.error)
            return result
        with patch.object(github_bus, "gh_json", side_effect=observe):
            self.check()
        board = rt.load_status(self.config)
        current = board["tasks"][-1]
        self.assertEqual((current["status"], current["next"]), ("blocked", "maintenance"))
        self.assertEqual(board["blockers"][0]["status"], "open")

    def test_explicit_chair_cannot_overwrite_note_after_github_read(self):
        def observe(args):
            result = self.fixture.observe(args)
            if args[0] == "api":
                note = rt.run_task_board_command(
                    self.config, "note", [self.action["task_id"], "new instructions"],
                    environ={"AI_NAME": "Supervisor"})
                self.assertTrue(note.ok, note.error)
            return result
        with patch.object(github_bus, "gh_json", side_effect=observe):
            self.assertFalse(rt.apply_chair_parent_resume_action(self.config, {}, self.action))
        current = rt.load_status(self.config)["tasks"][-1]
        self.assertEqual((current["status"], current["next"]), ("blocked", "new instructions"))

    def test_legacy_or_empty_blockers_never_polled_by_idle(self):
        original = self.board["blockers"][0]
        legacy = {k: v for k, v in original.items() if k not in ("kind", "candidate_ci_identity")}
        for rows in ([], [legacy], [dict(legacy, status="OPEN")],
                     [original, {"task_id": original["task_id"], "kind": "general", "status": "OPEN"}]):
            with self.subTest(rows=rows):
                self.board["blockers"] = rows
                self.state["deadlock_recovery"]["idle"] = {"since": past(301)}
                self.fixture.path.write_text(json.dumps(self.board))
                before = self.fixture.path.read_bytes()
                with patch.object(github_bus, "gh_json", side_effect=self.fixture.observe) as reads:
                    self.check()
                    self.assertEqual(rt.load_status(self.config)["tasks"][-1]["status"], "blocked")
                    self.assertEqual(self.fixture.path.read_bytes(), before)
                    reads.assert_not_called()

    def test_dirty_pr_stays_blocked(self):
        before = self.fixture.path.read_bytes()
        self.fixture.pr["mergeStateStatus"] = "DIRTY"
        with patch.object(github_bus, "gh_json", side_effect=self.fixture.observe) as reads:
            self.check()
        self.assertEqual(reads.call_count, 2)
        self.assertEqual(self.fixture.path.read_bytes(), before)

    def test_uppercase_typed_wait_is_observed_without_duplicate_log_or_resume(self):
        self.board["blockers"][0]["status"] = "OPEN"
        self.fixture.path.write_text(json.dumps(self.board))
        before = self.fixture.path.read_bytes()
        with patch.object(github_bus, "gh_json", side_effect=self.fixture.observe) as reads:
            self.check()
            self.assertEqual(self.fixture.path.read_bytes(), before)
            self.check()
        self.assertEqual(reads.call_count, 4)
        self.assertEqual(self.fixture.path.read_bytes(), before)
        rows = [json.loads(line) for line in self.fixture.runtime_log.read_text().splitlines()]
        self.assertEqual([r["task_id"] for r in rows if r["type"] == "idle_ci_observed"],
                         [self.action["task_id"]])


class DispatchClock(unittest.TestCase):
    def setUp(self):
        from test_dispatch_balance import BalanceTests

        self.fixture = BalanceTests()
        self.addCleanup(self.fixture.doCleanups)
        self.fixture.setUp()
        self.state = self.fixture.state
        self.state["deadlock_recovery"] = {"idle": {"since": past(301)}}
        self.fixture.config["agents"].clear()
        self.fixture.board["tasks"] = [task(status="blocked")]

    def assert_fresh_interval(self):
        recovery = self.state["deadlock_recovery"]
        self.state["workers"].clear()
        self.state["provider_pauses"].clear()
        with patch.object(rt, "load_approval_state", return_value={"pending": []}) as check:
            self.fixture.dispatch()
            check.assert_not_called()
            recovery["idle"]["since"] = past(301)
            self.fixture.dispatch()
            check.assert_called_once()

    def test_scope_early_return_with_worker_resets_clock(self):
        self.fixture.scope_request()
        self.state["workers"]["other"] = worker("other")
        self.fixture.dispatch()
        self.assertEqual(self.fixture.board["tasks"][0]["status"], "in_progress")
        self.assert_fresh_interval()

    def test_scope_early_return_during_maintenance_resets_clock(self):
        self.fixture.scope_request()
        self.state["provider_pauses"]["codex"] = {"kind": "maintenance"}
        self.fixture.dispatch()
        self.assert_fresh_interval()

    def test_disabled_dispatch_resets_clock(self):
        with patch.dict(self.fixture.config["ready_dispatcher"], enabled=False):
            self.fixture.dispatch()
        self.assert_fresh_interval()

    def test_disk_hold_resets_clock(self):
        with patch.object(rt, "disk_guard_dispatch_blocked", return_value=True):
            self.fixture.dispatch()
        self.assert_fresh_interval()

    def test_running_worker_resets_clock(self):
        self.state["workers"]["other"] = worker("other")
        self.fixture.dispatch()
        self.assert_fresh_interval()


class Activation(unittest.TestCase):
    """Real file state, tick lock, health loop and handover. No real service."""
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.runtime = self.root / ".orchestrator"
        self.runtime.mkdir()
        (self.root / ".local").mkdir()
        self.board = self.root / "ai-status.json"
        self.task = Idle.release()
        self.board.write_text(json.dumps({"tasks": [self.task], "blockers": []}))
        self.config = self.runtime / "config.local.json"
        self.config.write_text(json.dumps({"supervisor": {"auto_activate_reviewed_tooling": True}}))
        self.events = self.runtime / "event-queue.jsonl"
        self.events.touch()
        self.approvals = self.runtime / "approval-queue.json"
        self.approvals.write_text('{"pending":[]}')
        self.state = {"workers": {}, "queue": {"events": {}}, "provider_pauses": {},
                      "supervisor": {"focus_mode": "execution", "pid": 1, "last_heartbeat_at": "0"}}
        self.save()
        self.main = 1
        self.units = ""
        self.starts = []
        self.stops = []
        self.after_stop = lambda: None
        self.after_new_start = lambda: None
        self.on_tick = lambda: None
        artifacts = self.root / ".artifacts"
        releases = artifacts / "releases"
        self.old = releases / "old"
        self.new = releases / ("orchestrator-" + self.task["merge_sha"][:12])
        self.old.mkdir(parents=True)
        self.new.mkdir()
        self.link = releases / "active"
        self.link.symlink_to(self.old)
        self.args = SimpleNamespace(releases_dir=releases, repo_root=self.root, pid=1,
                                    artifact_root=artifacts, task=self.task["id"])
        self.lifecycle = Mock()
        self.lifecycle.verify_release.return_value = (True, "tests")
        self.lifecycle.select_release.side_effect = self.select
        for ctx in (
            patch.object(rel, "__file__", str(self.old / rel.PACKAGE / "control_plane/infra/reviewed_release.py")),
            patch.object(rel, "check_git", return_value=self.task["merge_sha"]),
            patch.object(rel, "isolated_environment"), patch.object(rel, "bridge"),
            patch.object(rel, "run", side_effect=self.git),
            patch.object(rel, "control", side_effect=self.control), patch.object(rel, "sleep", side_effect=self.tick),
        ):
            ctx.start()
            self.addCleanup(ctx.stop)

    def save(self):
        (self.runtime / "state.json").write_text(json.dumps(self.state))

    def git(self, *args, **kwargs):
        if "--show-toplevel" in args:
            return str(self.new)
        if "status" in args:
            return ""
        return "HEAD" if "--abbrev-ref" in args else self.task["merge_sha"]

    def select(self, args, target, **kw):
        self.assertEqual(self.link.resolve().name, kw["expected"])
        self.link.unlink()
        self.link.symlink_to(target)

    def control(self, command, *args):
        live = self.state["supervisor"]
        if command == "show":
            return str(self.main)
        if command == "list-units":
            return self.units
        if command == "stop":
            self.stops.append(self.main)
            # A dead process cannot handle SIGTERM or clear its PID file.
            if self.main:
                self.exit_cleanly(live["pid"])
                self.save()
            if len(self.stops) == 1:
                self.after_stop()
        elif command == "start":
            self.starts.append(self.link.resolve())
            self.main = 2 if self.starts[-1] == self.new else 3
            (self.runtime / "supervisor.pid").write_text(str(self.main))
            if self.starts[-1] == self.new:
                self.after_new_start()
                self.save()
        else:
            self.fail(command)

    def tick(self, seconds):
        live = self.state["supervisor"]
        if self.starts[-1] == self.old:
            live.update(pid=3, last_heartbeat_at=str(int(live["last_heartbeat_at"]) + 1))
        else:
            self.on_tick()
        self.save()

    def activate(self):
        rel.activate_reviewed(self.args, self.lifecycle)

    def assert_rollback(self):
        with self.assertRaisesRegex(RuntimeError, "no fresh supervisor heartbeat"):
            self.activate()
        self.assertEqual(self.starts, [self.new, self.old])
        self.assertEqual(self.link.resolve(), self.old)
        self.assertFalse(self.lifecycle.select_release.call_args.kwargs["verified"])

    def test_empty_failed_first_tick_rolls_back(self):
        self.assert_rollback()
        self.assertEqual(self.stops, [1, 2])

    def test_stalled_heartbeat_without_work_rolls_back(self):
        self.on_tick = lambda: self.state["supervisor"].update(pid=2)
        self.assert_rollback()

    def crash_before_pid_read(self):
        self.main = 0
        (self.runtime / "supervisor.pid").unlink()

    def test_crash_before_pid_read_rolls_back_without_waiting(self):
        self.after_new_start = self.crash_before_pid_read
        self.on_tick = Mock()
        self.assert_rollback()
        self.on_tick.assert_not_called()
        self.assertEqual(self.stops, [1, 0])
        self.assertEqual(self.state["supervisor"]["last_heartbeat_at"], "2")

    def test_crash_cancels_restart_before_restartsec(self):
        elapsed = 0
        def tick():
            nonlocal elapsed
            elapsed += 1
            if elapsed == 1:
                self.main = 0
            elif elapsed == 11:  # Restart=on-failure, RestartSec=10
                self.main = 4
        self.on_tick = tick
        self.assert_rollback()
        self.assertEqual(elapsed, 1)
        self.assertEqual(self.stops, [1, 0])

    def test_no_launch_pid_with_replacement_shutdown_requires_operator(self):
        self.after_new_start = lambda: self.exit_cleanly(4)
        self.assert_operator_required()

    def test_no_launch_pid_with_replacement_state_requires_operator(self):
        def replaced():
            self.crash_before_pid_read()
            self.state["supervisor"]["pid"] = 4
        self.after_new_start = replaced
        self.assert_operator_required()

    def test_no_launch_pid_with_unattributed_pid_file_requires_operator(self):
        def replaced():
            self.main = 0
            (self.runtime / "supervisor.pid").write_text("4")
        self.after_new_start = replaced
        self.assert_operator_required()

    def test_crash_before_pid_read_with_pending_delivery_requires_operator(self):
        def crash():
            self.crash_before_pid_read()
            QueueRepository(self.events).enqueue({"event_id": "queued"})
        self.after_new_start = crash
        self.assert_operator_required()

    def test_dead_idle_process_rolls_back(self):
        self.on_tick = lambda: setattr(self, "main", 0)
        self.assert_rollback()
        self.assertEqual(self.stops, [1, 0])
        live = self.state["supervisor"]
        self.assertEqual((live["last_pid"], live["pid"], live["last_heartbeat_at"]), (1, 3, "2"))

    def test_crash_after_first_heartbeat_keeps_original_shutdown_record(self):
        def crash():
            if self.main:
                self.heartbeat()
                self.main = 0
        self.on_tick = crash
        self.assert_rollback()
        live = self.state["supervisor"]
        self.assertEqual((live["last_pid"], live["pid"], live["last_heartbeat_at"]), (1, 3, "3"))

    def test_rollback_waits_for_crashed_pid_to_be_replaced_in_state(self):
        def crash():
            self.state["supervisor"].update(pid=2, last_heartbeat_at="1")
            self.main = 0
        def delayed_tick(seconds):
            if self.starts[-1] == self.old:
                # The restarted service has written its PID file, but its
                # first tick has not yet persisted state.json.
                rel.sleep.side_effect = self.tick
                return
            self.tick(seconds)
        self.on_tick = crash
        rel.sleep.side_effect = delayed_tick
        self.assert_rollback()
        self.assertEqual(self.state["supervisor"]["last_heartbeat_at"], "3")

    def test_rollback_rejects_unrelated_shutdown_record(self):
        def foreign_exit(seconds):
            if self.starts[-1] == self.old:
                self.state["supervisor"]["last_pid"] = 4
            self.tick(seconds)
        rel.sleep.side_effect = foreign_exit
        self.on_tick = lambda: setattr(self, "main", 0)
        with self.assertRaises(rel.SupervisorChanged):
            self.activate()
        self.assertEqual(self.starts, [self.new, self.old])

    def exit_cleanly(self, previous):
        self.main = 0
        self.state["supervisor"].update(pid=None, last_pid=previous)
        (self.runtime / "supervisor.pid").unlink(missing_ok=True)

    def test_launched_pid_heartbeat_then_idle_exit_rolls_back(self):
        def tick():
            if self.state["supervisor"]["pid"] is None and self.main:
                self.heartbeat()
            else:
                self.exit_cleanly(2)
        self.on_tick = tick
        self.assert_rollback()
        self.assertEqual(self.stops, [1, 0])

    def assert_operator_required(self):
        with self.assertRaises(RuntimeError):
            self.activate()
        self.assertEqual(self.starts, [self.new])
        self.assertEqual(self.stops, [1])
        self.assertEqual(self.link.resolve(), self.new)

    def test_dead_process_with_independent_unit_is_held(self):
        def crash():
            self.main = 0
            self.units = "drts-worker-other.service"
        self.on_tick = crash
        self.assert_operator_required()

    def test_dead_process_with_running_worker_is_held(self):
        def crash():
            self.main = 0
            self.state["workers"]["job"] = {"status": "running"}
        self.on_tick = crash
        self.assert_operator_required()

    def test_dead_process_with_delivery_is_held(self):
        def crash():
            self.main = 0
            QueueRepository(self.events).enqueue({"event_id": "queued"})
        self.on_tick = crash
        self.assert_operator_required()

    def test_replaced_supervisor_is_held_even_if_state_matches(self):
        def replace():
            self.main = 4
            self.state["supervisor"]["pid"] = 4
            (self.runtime / "supervisor.pid").write_text("4")
        self.on_tick = replace
        self.assert_operator_required()

    def test_replacement_heartbeat_then_clean_exit_requires_operator(self):
        def tick():
            if self.main == 2:
                self.main = 4
                self.state["supervisor"].update(pid=4, last_heartbeat_at="1")
                (self.runtime / "supervisor.pid").write_text("4")
            else:
                self.exit_cleanly(4)
        self.on_tick = tick
        self.assert_operator_required()

    def test_replacement_exits_between_health_samples(self):
        self.on_tick = lambda: self.exit_cleanly(4)
        self.assert_operator_required()

    def assert_shutdown_held(self):
        self.on_tick = self.heartbeat
        with self.assertRaises(rel.SupervisorChanged):
            self.activate()
        self.lifecycle.select_release.assert_not_called()
        self.assertEqual((self.stops, self.starts), ([1], []))
        self.assertEqual(self.link.resolve(), self.old)

    def test_replacement_stopped_during_initial_shutdown_requires_operator(self):
        def stopped():
            self.exit_cleanly(4)
            self.save()
        self.after_stop = stopped
        self.assert_shutdown_held()

    def test_shutdown_replacement_with_pending_delivery_never_restarts(self):
        def stopped():
            QueueRepository(self.events).enqueue({"event_id": "new"})
            self.exit_cleanly(4)
            self.save()
        self.after_stop = stopped
        self.assert_shutdown_held()
        self.assertEqual(QueueRepository(self.events).load(), [{"event_id": "new"}])

    def test_shutdown_replacement_with_worker_never_restarts(self):
        def stopped():
            self.state["workers"]["job"] = {"status": "running"}
            self.state["supervisor"]["pid"] = 4
            self.save()
        self.after_stop = stopped
        self.assert_shutdown_held()

    def test_shutdown_foreign_pid_file_with_busy_unit_never_restarts(self):
        def stopped():
            self.units = "drts-worker-other.service"
            (self.runtime / "supervisor.pid").write_text("4")
        self.after_stop = stopped
        self.assert_shutdown_held()

    def test_shutdown_foreign_main_pid_takes_priority_over_pending_delivery(self):
        def stopped():
            self.main = 4
            QueueRepository(self.events).enqueue({"event_id": "new"})
        self.after_stop = stopped
        self.assert_shutdown_held()

    def test_foreign_pid_file_before_shutdown_prevents_stop(self):
        (self.runtime / "supervisor.pid").write_text("4")
        with self.assertRaises(rel.SupervisorChanged):
            self.activate()
        self.assertEqual((self.stops, self.starts), ([], []))
        self.lifecycle.select_release.assert_not_called()

    def test_replacement_during_final_idle_check_prevents_stop(self):
        def control(command, *args):
            if command == "list-units" and rel.check_git.call_count == 2:
                self.main = 4
            return self.control(command, *args)
        rel.control.side_effect = control
        with self.assertRaises(rel.SupervisorChanged):
            self.activate()
        self.assertEqual((self.stops, self.starts), ([], []))
        self.lifecycle.select_release.assert_not_called()

    def replace_during_selection(self, release):
        def select(args, target, **kwargs):
            self.select(args, target, **kwargs)
            if target == release:
                self.exit_cleanly(4)
                self.save()
        self.lifecycle.select_release.side_effect = select
        with self.assertRaises(rel.SupervisorChanged):
            self.activate()
        self.assertEqual(self.link.resolve(), release)

    def test_replacement_during_selection_prevents_target_start(self):
        self.replace_during_selection(self.new)
        self.assertEqual((self.stops, self.starts), ([1], []))

    def test_replacement_during_rollback_prevents_source_start(self):
        self.replace_during_selection(self.old)
        self.assertEqual((self.stops, self.starts), ([1, 2], [self.new]))

    def test_replacement_during_work_check_prevents_restart(self):
        def control(command, *args):
            if command == "list-units" and self.stops:
                self.exit_cleanly(4)
                self.save()
                self.units = "drts-worker-other.service"
            return self.control(command, *args)
        rel.control.side_effect = control
        self.assert_shutdown_held()

    def test_replacement_during_tree_check_prevents_selection(self):
        def git(*args, **kwargs):
            if self.stops and "status" in args:
                self.exit_cleanly(4)
                self.save()
            return self.git(*args, **kwargs)
        rel.run.side_effect = git
        self.assert_shutdown_held()

    def test_transient_state_pid_disagreement_requires_operator(self):
        def tick():
            live = self.state["supervisor"]
            if live["pid"] is None:
                live["pid"] = 4
            else:
                self.heartbeat()
        self.on_tick = tick
        self.assert_operator_required()

    def test_transient_pid_file_disagreement_requires_operator(self):
        def tick():
            pid_file = self.runtime / "supervisor.pid"
            pid_file.write_text("4" if self.state["supervisor"]["pid"] is None else "2")
            self.heartbeat()
        self.on_tick = tick
        self.assert_operator_required()

    def test_transient_replacement_without_shutdown_record_requires_operator(self):
        # The replacement can disappear before the next MainPID query.
        def show_once(command, *args):
            if command == "show" and self.starts == [self.new] and self.main == 4:
                self.main = 0
                return "4"
            return self.control(command, *args)
        def tick():
            if self.main == 2:
                self.main = 4
        rel.control.side_effect = show_once
        self.on_tick = tick
        self.assert_operator_required()

    def assert_cancelled_before_selection(self):
        with self.assertRaises(RuntimeError):
            self.activate()
        self.lifecycle.select_release.assert_not_called()
        self.assertEqual(self.starts, [self.old])
        self.assertEqual(self.link.resolve(), self.old)

    def detached_target(self):
        fixture_git(self.new, "init", "-q")
        module = self.new / rel.PACKAGE / "control_plane/runtime/fixture.py"
        module.parent.mkdir(parents=True)
        module.write_text("# fixture\n")
        fixture_git(self.new, "add", ".")
        fixture_git(self.new, "commit", "-qm", "release")
        fixture_git(self.new, "checkout", "-q", "--detach")
        head = fixture_git(self.new, "rev-parse", "HEAD")
        self.task["merge_sha"] = self.task["acceptance_evidence"]["review_ci_merge"]["merge_sha"] = head
        self.board.write_text(json.dumps({"tasks": [self.task], "blockers": []}))
        self.new = self.new.rename(self.new.parent / ("orchestrator-" + head[:12]))
        rel.check_git.return_value = head

        def git(*args, cwd, **kwargs):
            if cwd == self.new:
                return fixture_git(cwd, *args[1:])
            return self.git(*args, **kwargs)
        rel.run.side_effect = git
        self.on_tick = self.heartbeat
        return self.new / rel.PACKAGE / "control_plane/runtime/drift_fixture.py"

    def heartbeat(self):
        live = self.state["supervisor"]
        live.update(pid=2, last_heartbeat_at=str(int(live["last_heartbeat_at"]) + 1))

    def test_clean_detached_target_after_stop_is_selected(self):
        self.detached_target()
        self.activate()
        self.assertEqual(self.starts, [self.new])
        self.assertEqual(self.link.resolve(), self.new)
        self.lifecycle._audit.assert_called_once()

    def test_untracked_tool_during_stop_cancels(self):
        drift = self.detached_target()
        self.after_stop = lambda: drift.write_text("# new code\n")
        self.assert_cancelled_before_selection()
        self.assertTrue(drift.exists())

    def test_ignored_tool_during_stop_cancels(self):
        drift = self.detached_target()
        (self.new / ".git/info/exclude").write_text(drift.name + "\n")
        self.after_stop = lambda: drift.write_text("# ignored\n")
        self.assert_cancelled_before_selection()

    def test_newer_dev_tooling_during_stop_cancels(self):
        def git(*args, **kwargs):
            if self.stops and "origin/dev:" + rel.PACKAGE in args:
                return "d" * 40
            return self.git(*args, **kwargs)
        rel.run.side_effect = git
        self.on_tick = self.heartbeat
        self.assert_cancelled_before_selection()

    def test_reattached_head_during_stop_cancels(self):
        self.detached_target()
        self.after_stop = lambda: fixture_git(self.new, "checkout", "-qb", "other")
        self.assert_cancelled_before_selection()

    def test_new_commit_during_stop_cancels(self):
        self.detached_target()
        self.after_stop = lambda: fixture_git(self.new, "commit", "--allow-empty", "-qm", "replacement")
        self.assert_cancelled_before_selection()

    def test_retargeted_path_during_stop_cancels(self):
        self.detached_target()
        def replace():
            moved = self.new.rename(self.new.parent / "moved")
            self.new.symlink_to(moved)
        self.after_stop = replace
        self.assert_cancelled_before_selection()

    def test_reopen_during_stop_cancels(self):
        def reopen():
            with task_board_transaction(self.board):
                board = rel.load(self.board)
                board["tasks"][0]["status"] = "in_progress"
                self.board.write_text(json.dumps(board))
        self.after_stop = reopen
        self.assert_cancelled_before_selection()

    def test_enqueue_during_stop_cancels(self):
        self.after_stop = lambda: QueueRepository(self.events).enqueue({"event_id": "new"})
        self.assert_cancelled_before_selection()
        self.assertEqual(QueueRepository(self.events).load(), [{"event_id": "new"}])

    def test_opt_out_during_stop_cancels(self):
        self.after_stop = lambda: self.config.write_text("{}")
        self.assert_cancelled_before_selection()

    def test_pending_approval_during_stop_cancels(self):
        self.after_stop = lambda: self.approvals.write_text('{"pending":[{"id":"new"}]}')
        self.assert_cancelled_before_selection()

    def test_activation_matches_approval_pruning_lock_order(self):
        # prune_stale_approvals takes the approval lock and then reads the
        # event queue. An opposite order here can deadlock a stopped unit.
        take_queue_lock = rel.hold_jsonl_lock
        def check_order(path):
            with self.approvals.with_suffix(".lock").open("a") as other, self.assertRaises(BlockingIOError):
                fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return take_queue_lock(path)
        with patch.object(rel, "hold_jsonl_lock", side_effect=check_order):
            with rel.selection_transaction(self.root):
                pass

    def test_healthy_switch_serializes_board_and_delivery_writers(self):
        def select(*args, **kwargs):
            for path in (task_board_lock_path(self.board), self.runtime / ".event-queue.jsonl.lock",
                         self.approvals.with_suffix(".lock")):
                with path.open("a") as competing_writer, self.assertRaises(BlockingIOError, msg=str(path)):
                    fcntl.flock(competing_writer, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.select(*args, **kwargs)
        self.lifecycle.select_release.side_effect = select
        self.on_tick = self.heartbeat
        self.activate()
        self.assertEqual(self.starts, [self.new])
        self.lifecycle._audit.assert_called_once()
