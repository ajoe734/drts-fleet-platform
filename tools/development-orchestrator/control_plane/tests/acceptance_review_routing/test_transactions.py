from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from adapters.base import DeliveryResult
from common import apply_worker_unit_env
from control_plane.domain.dispatch_policy import ReadyDispatchPolicy, resolve_dispatch_target
from control_plane.infra import review_source
from control_plane.runtime import supervisor_runtime as runtime
from control_plane.usecases.task_board_commands import run_task_board_command
from orchestrator_test_support import DispatchEnvironmentIsolation

from .fixtures import acceptance_task, outside_list_request, snapshot


class AcceptanceReviewTransactions(DispatchEnvironmentIsolation, unittest.TestCase):
    """Use the real CLI module, transaction, persistence and append-only log.

    Only the filesystem root is isolated. No status handler, permission,
    dispatch policy or fence is mocked.
    """

    def setUp(self):
        super().setUp()
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / "ai-status.json"
        self.original = acceptance_task()
        self.task_id = self.original["id"]
        self.path.write_text(json.dumps({"sprint": "test", "objective": "Acceptance reviewer routing",
                                         "tasks": [self.original], "blockers": [], "handoffs": []}))
        self.config = {"paths": {"status_file": str(self.path)}}
        # Normalize through the same CLI before preservation comparisons.
        result = self.command("sync", [], "Supervisor")
        self.assertTrue(result.ok, result.error)

    def task(self):
        return json.loads(self.path.read_text())["tasks"][0]

    def command(self, command, args, actor="Codex2", **extra):
        return run_task_board_command(self.config, command, args, environ={
            "AI_NAME": actor,
            "ACCEPTANCE_REVIEW_SNAPSHOT_JSON": json.dumps(snapshot(self.task())),
            **extra,
        })

    def request(self, actor="Codex2", **extra):
        return self.command("request-acceptance-review", [self.task_id, "Full900 failed", "failed-run-38326823141"],
                            actor, **extra)

    def fence(self, role="reviewer", task_id=None, agent=None):
        return {"ORCH_RUN_ID": f"test-{role}", "ORCH_DISPATCH_ROLE": role,
                "ORCH_DISPATCH_TASK_ID": task_id or self.task_id,
                "ORCH_DISPATCH_AGENT": agent or ("Codex" if role == "reviewer" else "Codex2"),
                "ORCH_DISPATCH_CANDIDATE_SHA": self.original["candidate_sha"],
                "ORCH_DISPATCH_CANDIDATE_GENERATION": self.original["candidate_generation"]}

    def unchanged_rejection(self, action, error):
        before = self.path.read_bytes()
        log = self.root / "ai-activity-log.jsonl"
        log_before = log.read_bytes() if log.exists() else b""
        result = action()
        self.assertEqual(result.returncode, 1, result.error)
        self.assertIn(error, result.error)
        self.assertEqual(before, self.path.read_bytes())
        self.assertEqual(log_before, log.read_bytes() if log.exists() else b"")

    def test_request_from_each_allowed_actor_changes_only_metadata(self):
        for actor in ("Codex2", "Codex", "Supervisor"):
            before = self.task()
            self.assertTrue(self.request(actor).ok)
            requested = self.task()
            request = requested.pop("acceptance_review_request")
            before.pop("acceptance_review_request", None)
            self.assertEqual(requested, before)
            self.assertEqual(request["requested_by"], actor)
            self.assertEqual({key: request[key] for key in snapshot(self.original)}, snapshot(self.original))
            self.assertEqual(request["state"], "pending")
            self.assertTrue(self.command("decline-acceptance-review", [self.task_id, request["request_id"], "No repair"], "Codex").ok)

    def test_dispatched_owner_can_request_and_records_progress_receipt(self):
        before = self.task()
        self.assertTrue(self.request(**self.fence("owner")).ok)
        after = self.task()
        receipt = after.pop("worker_outcomes")["test-owner"]
        after.pop("acceptance_review_request")
        self.assertEqual(after, before)
        self.assertEqual(receipt["outcome"], "progress")
        self.assertEqual(receipt["role"], "owner")

    def test_request_rejects_foreign_actor_duplicate_and_empty_evidence(self):
        self.unchanged_rejection(lambda: self.request("Gemini"), "Only the owner")
        self.unchanged_rejection(lambda: self.command("request-acceptance-review", [self.task_id, "reason", " "]), "Usage")
        self.assertTrue(self.request().ok)
        self.unchanged_rejection(lambda: self.request(), "already pending")

    def test_request_rejects_nonacceptance_unlocked_or_unreviewed_source(self):
        for changes in ({"status": "done"}, {"status": "in_progress"}, {"mutates_canonical": False},
                        {"candidate_sha": "short"}, {"merge_sha": ""}, {"candidate_generation": ""},
                        {"reviewed_sha": "a" * 40}, {"ci_sha": "a" * 40}, {"ci_status": "failure"},
                        {"reviewer": "Codex2"}):
            with self.subTest(changes=changes):
                state = json.loads(self.path.read_text())
                state["tasks"][0] = {**self.original, **changes}
                self.path.write_text(json.dumps(state))
                self.unchanged_rejection(lambda: self.request(), "locked acceptance candidate")

    def test_request_rejects_stale_foreign_and_malformed_snapshot(self):
        for value in ("not json", "[]", "{}", json.dumps({**snapshot(self.original), "task_id": "FOREIGN"}),
                      json.dumps({**snapshot(self.original), "merge_sha": "a" * 40})):
            self.unchanged_rejection(lambda: self.request(ACCEPTANCE_REVIEW_SNAPSHOT_JSON=value), "ACCEPTANCE_REVIEW_SNAPSHOT_JSON")

    def test_decline_only_current_reviewer_and_exact_request(self):
        self.assertTrue(self.request().ok)
        requested = self.task()
        request_id = requested["acceptance_review_request"]["request_id"]
        args = [self.task_id, request_id, "Evidence does not require source repair"]
        for actor in ("Codex2", "Supervisor", "Gemini"):
            self.unchanged_rejection(lambda: self.command("decline-acceptance-review", args, actor), "Only the assigned reviewer")
        self.unchanged_rejection(lambda: self.command("decline-acceptance-review", [self.task_id, "stale", "No"], "Codex"), "request changed")
        self.assertTrue(self.command("decline-acceptance-review", args, "Codex", **self.fence()).ok)
        declined = self.task()
        receipt = declined.pop("worker_outcomes")["test-reviewer"]
        decision_metadata = declined.pop("acceptance_review_request")
        requested.pop("acceptance_review_request")
        self.assertEqual(declined, requested)
        self.assertEqual(decision_metadata["state"], "declined")
        self.assertEqual(receipt["outcome"], "advanced")
        decision = resolve_dispatch_target(self.task(), {self.task_id: self.task()}, ReadyDispatchPolicy())
        self.assertEqual(decision.target_agent, "Codex2")
        self.assertEqual(decision.reason.value, "acceptance_ready_dispatch")
        self.unchanged_rejection(lambda: self.command("decline-acceptance-review", args, "Codex"), "request changed")

    def test_owner_start_reopen_and_supervisor_reopen_still_rejected(self):
        self.assertTrue(self.request().ok)
        for command, actor, error in (("start", "Codex2", "explicit reviewer reopen"),
                                      ("reopen", "Codex2", "Only the reviewer"),
                                      ("reopen", "Supervisor", "Unknown agent: Supervisor")):
            self.unchanged_rejection(lambda: self.command(command, [self.task_id, "Repair"], actor), error)

    def test_acceptance_reopen_requires_reviewer_dispatch_and_matching_actor(self):
        self.assertTrue(self.request().ok)
        request_id = self.task()["acceptance_review_request"]["request_id"]
        requested_board = self.path.read_bytes()
        for role, actor, error in (("owner", "Codex", "actor must match"),
                                   ("reviewer", "Codex2", "actor must match"),
                                   ("reviewer", "Supervisor", "actor must match"),
                                   ("owner", "Codex2", "Only a reviewer dispatch")):
            with self.subTest(role=role, actor=actor):
                # Keep cases independent if an old implementation wrongly reopens.
                self.path.write_bytes(requested_board)
                self.unchanged_rejection(
                    lambda: self.command("reopen", [self.task_id, "Repair"], actor,
                                         ACCEPTANCE_REVIEW_REQUEST_ID=request_id, **self.fence(role)),
                    error,
                )

    def test_unfenced_current_reviewer_can_reopen_pending_acceptance_review(self):
        self.assertTrue(self.request().ok)
        request_id = self.task()["acceptance_review_request"]["request_id"]
        result = self.command("reopen", [self.task_id, "Precise acceptance finding"], "Codex",
                              ACCEPTANCE_REVIEW_REQUEST_ID=request_id)
        self.assertTrue(result.ok, result.error)
        task = self.task()
        self.assertEqual(task["status"], "in_progress")
        self.assertNotIn("candidate_sha", task)
        self.assertEqual(task["acceptance_review_request"]["state"], "reopened")
        self.assertEqual(task["acceptance_review_request"]["resolved_by"], "Codex")

    def test_nonacceptance_owner_and_reviewer_reopen_permissions_are_retained(self):
        for status in ("in_progress", "review"):
            for role, actor in (("owner", "Codex2"), ("reviewer", "Codex")):
                with self.subTest(status=status, role=role):
                    state = json.loads(self.path.read_text())
                    state["tasks"][0] = {**self.original, "status": status}
                    self.path.write_text(json.dumps(state))
                    result = self.command("reopen", [self.task_id, "Existing rework permission"], actor,
                                          **self.fence(role))
                    self.assertTrue(result.ok, result.error)
                    task = self.task()
                    self.assertEqual(task["status"], "in_progress")
                    self.assertNotIn("candidate_sha", task)
                    self.assertEqual(task["owner"], self.original["owner"])
                    self.assertEqual(task["reviewer"], self.original["reviewer"])

    def test_current_original_task_reviewer_reopen_consumes_request(self):
        self.assertTrue(self.request().ok)
        request_id = self.task()["acceptance_review_request"]["request_id"]
        self.unchanged_rejection(lambda: self.command("reopen", [self.task_id, "Repair"], "Codex", **self.fence()), "request changed")
        result = self.command("reopen", [self.task_id, "Precise producer finding; owner must repair"], "Codex",
                              ACCEPTANCE_REVIEW_REQUEST_ID=request_id, **self.fence())
        self.assertTrue(result.ok, result.error)
        task = self.task()
        self.assertEqual(task["status"], "in_progress")
        for key in ("candidate_sha", "reviewed_sha", "ci_sha", "merge_sha", "acceptance_evidence"):
            self.assertNotIn(key, task)
        self.assertEqual(task["required_acceptance"], self.original["required_acceptance"])
        self.assertEqual(task["owner"], "Codex2")
        self.assertEqual(task["acceptance_review_request"]["state"], "reopened")
        self.assertEqual(task["worker_outcomes"]["test-reviewer"]["outcome"], "advanced")
        log = [json.loads(line) for line in (self.root / "ai-activity-log.jsonl").read_text().splitlines()]
        types = [entry["type"] for entry in log]
        self.assertIn("acceptance_review_requested", types)
        self.assertIn("acceptance_review_resolved", types)
        self.assertEqual(types[-1], "reopen")

    def test_foreign_task_fence_stays_exit_one_for_all_review_actions(self):
        self.assertTrue(self.request().ok)
        request_id = self.task()["acceptance_review_request"]["request_id"]
        for command, args in (("reopen", [self.task_id, "Repair"]),
                              ("request-acceptance-review", [self.task_id, "reason", "evidence"]),
                              ("decline-acceptance-review", [self.task_id, request_id, "No repair"])):
            self.unchanged_rejection(lambda: self.command(command, args, "Codex", **self.fence(task_id="FOREIGN")),
                                     "Dispatched worker cannot mutate a different task")

    def test_stale_dispatch_generation_and_reassigned_reviewer_stay_fenced(self):
        self.assertTrue(self.request().ok)
        request_id = self.task()["acceptance_review_request"]["request_id"]
        for change, error in (({"candidate_generation": "new-generation"}, "candidate changed"),
                              ({"candidate_sha": "a" * 40}, "candidate changed"),
                              ({"reviewer": "Gemini"}, "assignment changed")):
            state = json.loads(self.path.read_text())
            state["tasks"][0] = {**state["tasks"][0], **change}
            self.path.write_text(json.dumps(state))
            self.unchanged_rejection(lambda: self.command("reopen", [self.task_id, "Repair"], "Codex",
                                      ACCEPTANCE_REVIEW_REQUEST_ID=request_id, **self.fence()), error)
            state["tasks"][0].update({key: self.original[key] for key in change})
            self.path.write_text(json.dumps(state))

    def test_merge_drift_rejects_decline_and_reopen_without_writing(self):
        self.assertTrue(self.request().ok)
        request_id = self.task()["acceptance_review_request"]["request_id"]
        state = json.loads(self.path.read_text())
        state["tasks"][0]["merge_sha"] = "a" * 40
        self.path.write_text(json.dumps(state))
        for command, args in (("reopen", [self.task_id, "Repair"]),
                              ("decline-acceptance-review", [self.task_id, request_id, "No repair"])):
            self.unchanged_rejection(lambda: self.command(command, args, "Codex", **self.fence(),
                                      ACCEPTANCE_REVIEW_REQUEST_ID=request_id), "request changed")

    def test_worker_cannot_impersonate_requester_or_declining_reviewer(self):
        self.unchanged_rejection(lambda: self.request("Supervisor", **self.fence("owner")), "actor must match")
        self.assertTrue(self.request().ok)
        request_id = self.task()["acceptance_review_request"]["request_id"]
        self.unchanged_rejection(lambda: self.command("decline-acceptance-review", [self.task_id, request_id, "No"],
                                                     "Codex", **self.fence("owner")), "actor must match")

    def test_stale_request_can_be_superseded_only_with_current_snapshot(self):
        self.assertTrue(self.request().ok)
        first = self.task()["acceptance_review_request"]
        state = json.loads(self.path.read_text())
        state["tasks"][0]["candidate_generation"] = "new-generation"
        self.path.write_text(json.dumps(state))
        self.unchanged_rejection(lambda: self.request(ACCEPTANCE_REVIEW_SNAPSHOT_JSON=json.dumps(snapshot(self.original))),
                                 "exactly match")
        before = self.task()
        self.assertTrue(self.request().ok)
        after = self.task()
        replacement = after.pop("acceptance_review_request")
        before.pop("acceptance_review_request")
        self.assertEqual(after, before)
        self.assertNotEqual(first["request_id"], replacement["request_id"])
        log = [json.loads(line) for line in (self.root / "ai-activity-log.jsonl").read_text().splitlines()]
        requests = [entry["request"]["request_id"] for entry in log if entry["type"] == "acceptance_review_requested"]
        self.assertEqual(requests, [first["request_id"], replacement["request_id"]])

    def test_existing_done_reopen_permission_clears_obsolete_pending_routing(self):
        self.assertTrue(self.request().ok)
        state = json.loads(self.path.read_text())
        state["tasks"][0]["status"] = "done"
        self.path.write_text(json.dumps(state))
        self.assertTrue(self.command("reopen", [self.task_id, "New finding after done"], "Codex").ok)
        task = self.task()
        self.assertEqual(task["status"], "in_progress")
        self.assertNotIn("acceptance_review_request", task)
        self.assertEqual(task["required_acceptance"], self.original["required_acceptance"])


class ReviewerLifecycle(DispatchEnvironmentIsolation):
    """One task from handoff to evidence with a reviewer its list never names.

    The board commands, dispatcher, queue, launch checks, worktrees, worker
    environment and Git history are real. Only worker process delivery is
    mocked, plus the roster and repository root the eligibility gate reads.
    """

    OWNER, REVIEWER, LISTED = "Codex2", "Codex", "Gemini"
    LANES = (OWNER, REVIEWER, LISTED)
    AUTHORS = (OWNER,)
    STALE = "Worker assignment changed; discard stale attempt"

    def setUp(self):
        super().setUp()
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / "ai-status.json"
        self.config = {
            "paths": {"status_file": str(self.path),
                      "event_queue": str(self.root / "events.jsonl"),
                      "activity_log": str(self.root / "activity.jsonl"),
                      "task_brief_dir": str(self.root / "briefs"),
                      "state_file": str(self.root / "state.json")},
            "agents": {name.lower(): {"id": name.lower(), "display_name": name, "provider": name.lower(),
                                      "adapter": "file_inbox"}
                       for name in self.LANES},
            "providers": {},
            "supervisor": {"worker_worktrees": {"enabled": True}, "helper_claim": {"enabled": False}},
            "ready_dispatcher": {"max_tasks_per_agent": 3},
        }
        for patch in (mock.patch.object(review_source, "load_config", return_value=self.config),
                      mock.patch.dict(review_source.task_is_dispatch_eligible_for_agent.__kwdefaults__, root=self.root)):
            patch.start()
            self.addCleanup(patch.stop)

        self.git("init", "-q", "-b", "dev")
        self.commit("base")
        self.git("checkout", "-q", "-b", "codex2/c123")
        for author in self.AUTHORS:
            self.commit(f"change-{author}", f"LLM-Agent: {author}")
        self.candidate = self.git("rev-parse", "HEAD")
        self.git("checkout", "-q", "dev")
        self.git("update-ref", "refs/remotes/origin/dev", "dev")

        task = acceptance_task()
        self.task_id = task["id"]
        for key in ("candidate_sha", "candidate_generation", "candidate_branch", "reviewed_sha", "ci_sha",
                    "ci_status", "merge_sha"):
            del task[key]
        task.update(status="in_progress", owner=self.OWNER, reviewer=self.REVIEWER,
                    eligible_agents={"owner": [self.OWNER], "reviewer": [self.LISTED]})
        self.save(task)
        self.runs = 0

    def git(self, *args):
        return subprocess.run(["git", "-c", "user.name=Routing Test", "-c", "user.email=test@example.invalid", *args],
                              cwd=self.root, check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, name, *trailers):
        (self.root / f"{name}.txt").write_text(name)
        self.git("add", f"{name}.txt")
        self.git("commit", "-q", "-m", "\n\n".join((name, *trailers)))

    def task(self):
        return json.loads(self.path.read_text())["tasks"][0]

    def save(self, task):
        self.path.write_text(json.dumps({"sprint": "test", "objective": "Acceptance reviewer routing",
                                         "tasks": [task], "blockers": [], "handoffs": []}))

    def command(self, command, args, env, error=None):
        before = self.path.read_bytes()
        result = run_task_board_command(self.config, command, [self.task_id, *args], environ=env)
        self.assertEqual((result.returncode, result.stderr), (1, error) if error else (0, ""))
        if error:
            self.assertEqual(self.path.read_bytes(), before)

    def run_next(self, reason, agent):
        """Dispatch over two ticks, then launch the one queued event; returns the worker's environment."""
        Path(self.config["paths"]["event_queue"]).unlink(missing_ok=True)
        state = {"workers": {}, "queue": {"events": {}}}
        for _ in range(2):
            runtime.dispatch_ready_tasks(self.config, state, provider_report={})
        events = runtime.load_event_queue(self.config)
        self.assertEqual([(event["target_agent"], event["reason"]) for event in events], [(agent.lower(), reason)])
        self.runs += 1
        run_id = f"run-{self.runs}"
        request = runtime.build_request(self.config, events[0])
        with mock.patch.object(runtime, "build_adapter") as adapter:
            adapter.return_value.deliver.return_value = DeliveryResult(
                True, "codex", "codex", "codex", True, False, run_id=run_id)
            started = runtime.start_worker_for_request(
                self.config, state, {}, request, queue_event_id=events[0]["event_id"], attempt_count=1,
                event_id_for_log=None)
        self.assertTrue(started[0], started[1])
        adapter.return_value.deliver.assert_called_once()
        if reason == "review_ready_dispatch":
            workspace = state["workers"][run_id]["workspace_root"]
            self.assertEqual(self.git("-C", workspace, "rev-parse", "HEAD"), self.candidate)
        env = {"AI_NAME": agent}
        apply_worker_unit_env(env, self.config, run_id, request.metadata)
        return env

    def approve_and_merge(self):
        owner = self.run_next("owned_in_progress_dispatch", self.OWNER)
        self.command("handoff", [self.REVIEWER, "Ready"], {
            **owner, "CANDIDATE_SHA": self.candidate, "CANDIDATE_BRANCH": "codex2/c123"})
        reviewer = self.run_next("review_ready_dispatch", self.REVIEWER)
        self.command("approve", ["Reviewed"], {**reviewer, "REVIEWED_SHA": self.candidate})
        # A merge commit makes the candidate an ancestor of the trunk, so the
        # range used during review no longer holds any commit to attribute.
        self.git("merge", "-q", "--no-ff", "codex2/c123", "-m", "Merge candidate")
        self.git("update-ref", "refs/remotes/origin/dev", "dev")
        self.assertEqual(self.git("rev-list", f"origin/dev..{self.candidate}"), "")
        self.command("reconcile-candidate", ["Merged"], {
            "AI_NAME": "Supervisor", "CANDIDATE_HEAD_SHA": self.candidate, "CANDIDATE_CI_STATUS": "success",
            "MERGE_SHA": self.git("rev-parse", "dev")})
        self.assertEqual(self.task()["status"], "acceptance")

    def request_review(self):
        owner = self.run_next("acceptance_ready_dispatch", self.OWNER)
        current = {"ACCEPTANCE_REVIEW_SNAPSHOT_JSON": json.dumps(snapshot(self.task()))}
        self.command("request-acceptance-review", ["Full900 failed", "failed-run"], {**owner, **current})
        request_id = self.task()["acceptance_review_request"]["request_id"]
        reviewer = self.run_next("review_ready_dispatch", self.REVIEWER)
        return request_id, {**reviewer, **current, "ACCEPTANCE_REVIEW_REQUEST_ID": request_id}


class OutsideListReviewerLifecycle(ReviewerLifecycle, unittest.TestCase):
    """The reviewer who signed the candidate keeps the decision after the merge."""

    def test_declined_request_returns_evidence_collection_to_the_owner(self):
        self.approve_and_merge()
        request_id, reviewer = self.request_review()
        for name in (self.OWNER, self.LISTED):
            self.command("decline-acceptance-review", [request_id, "No"],
                         {**reviewer, "AI_NAME": name, "ORCH_DISPATCH_AGENT": name}, self.STALE)
        self.command("decline-acceptance-review", ["stale", "No"], reviewer,
                     "Acceptance review request changed; discard stale decision")
        self.command("decline-acceptance-review", [request_id, "Evidence is enough"], reviewer)
        # Resolving the request ends what the unlisted reviewer was let in for.
        self.command("note", ["More"], reviewer, self.STALE)

        owner = self.run_next("acceptance_ready_dispatch", self.OWNER)
        self.command("record-acceptance", ["Collected"], {**owner, "ACCEPTANCE_EVIDENCE_JSON": json.dumps(
            {"full900": "passing-run", "previous_gate": "passing-run"})})
        task = self.task()
        self.assertEqual(task["status"], "done")
        self.assertEqual((task["owner"], task["reviewer"]), (self.OWNER, self.REVIEWER))
        self.assertEqual(task["eligible_agents"]["reviewer"], [self.LISTED])

    def test_reopened_request_returns_repair_to_the_owner(self):
        self.approve_and_merge()
        _, reviewer = self.request_review()
        self.command("reopen", ["Precise finding"], reviewer)
        self.assertEqual(self.task()["acceptance_review_request"]["state"], "reopened")
        self.run_next("owned_in_progress_dispatch", self.OWNER)

    def test_reviewer_replaced_after_the_approval_is_not_the_signer(self):
        self.approve_and_merge()
        self.request_review()
        signed = self.task()
        # Failed CI hands an approved candidate back to its owner, where the
        # reviewer can be replaced without a new handoff or approval.
        self.save({**signed, "status": "in_progress"})
        self.command("reassign", [self.OWNER, self.LISTED, "Replace"], {"AI_NAME": "Supervisor"})
        replaced = {**self.task(), "status": "acceptance",
                    "eligible_agents": {"owner": [self.OWNER], "reviewer": ["Claude"]},
                    "acceptance_review_request": {**signed["acceptance_review_request"], "reviewer": self.LISTED}}
        self.assertEqual((replaced["reviewer"], replaced["reviewed_sha"]), (self.LISTED, self.candidate))
        for name in (self.LISTED, self.REVIEWER):
            self.assertFalse(review_source.task_is_dispatch_eligible_for_agent(replaced, name, "reviewer"))

    def test_worker_write_requires_the_recorded_approval(self):
        self.approve_and_merge()
        request_id, reviewer = self.request_review()
        signed = self.task()
        handoff = signed["candidate_review_handoff"]
        self.assertEqual(handoff.keys(), outside_list_request()["candidate_review_handoff"].keys())
        for changes in ({"candidate_review_handoff": None},
                        {"candidate_review_handoff": {**handoff, "reviewer": self.LISTED}},
                        {"candidate_generation": "new"}, {"candidate_sha": "a" * 40}, {"merge_sha": "a" * 40}):
            with self.subTest(changes=changes):
                self.save({**signed, **changes})
                self.command("decline-acceptance-review", [request_id, "No"], reviewer, self.STALE)


class PendingReviewTransfer(ReviewerLifecycle, unittest.TestCase):
    """The Supervisor moves an undecided acceptance review to another independent reviewer."""

    # Gemini2 owned this task without committing to it and is not a listed
    # reviewer. Claude committed to it without ever owning it, and is listed.
    SUCCESSOR, AUTHOR, NEXT = "Gemini2", "Claude", "Pi"
    LANES = (*ReviewerLifecycle.LANES, SUCCESSOR, AUTHOR, NEXT)
    AUTHORS = (*ReviewerLifecycle.AUTHORS, AUTHOR)
    UNPROVEN = "not proven independent"

    def setUp(self):
        super().setUp()
        task = self.task()
        task["previous_owners"] = [self.SUCCESSOR]
        task["eligible_agents"]["reviewer"].append(self.AUTHOR)
        self.save(task)
        self.approve_and_merge()
        self.request_id, self.signer = self.request_review()
        self.pending = self.task()

    def log(self):
        return [json.loads(line) for line in (self.root / "ai-activity-log.jsonl").read_text().splitlines()]

    def transfer(self, reviewer=SUCCESSOR, reason="Codex is out of quota", owner=ReviewerLifecycle.OWNER, **env):
        return run_task_board_command(self.config, "reassign", [self.task_id, owner, reviewer, reason],
                                      environ={"AI_NAME": "Supervisor", **env})

    def refused(self, error, *args, **kwargs):
        board, log = self.path.read_bytes(), self.log()
        result = self.transfer(*args, **kwargs)
        self.assertEqual(result.returncode, 1, result.error)
        self.assertIn(error, result.error)
        self.assertEqual((self.path.read_bytes(), self.log()), (board, log))

    def moved(self, *args, **kwargs):
        result = self.transfer(*args, **kwargs)
        self.assertTrue(result.ok, result.error)
        return self.task()["acceptance_review_request"]

    def current(self, request_id):
        return {"ACCEPTANCE_REVIEW_SNAPSHOT_JSON": json.dumps(snapshot(self.task())),
                "ACCEPTANCE_REVIEW_REQUEST_ID": request_id}

    def test_only_the_reviewer_seat_moves(self):
        before, logged = json.loads(self.path.read_text()), len(self.log())
        self.assertNotIn(self.SUCCESSOR, self.pending["eligible_agents"]["reviewer"])
        self.assertIn(self.SUCCESSOR, self.pending["previous_owners"])
        request = self.moved()

        after = json.loads(self.path.read_text())
        for board in (before, after):
            self.assertEqual((board["blockers"], [row["status"] for row in board["handoffs"]]), ([], ["done"]))
        task = after["tasks"][0]
        changed = {key for key in {*task, *self.pending} if task.get(key) != self.pending.get(key)}
        self.assertLessEqual(changed, {"reviewer", "acceptance_review_request", "last_update"})
        self.assertEqual((task["owner"], task["reviewer"]), (self.OWNER, self.SUCCESSOR))
        self.assertEqual(task["candidate_review_handoff"]["reviewer"], self.REVIEWER)

        old = self.pending["acceptance_review_request"]
        self.assertNotEqual(request["request_id"], old["request_id"])
        self.assertEqual(request, {
            **old, "reviewer": self.SUCCESSOR, "requested_by": "Supervisor",
            "request_id": request["request_id"], "requested_at": request["requested_at"],
            "transfer": {"from_reviewer": self.REVIEWER, "from_request_id": old["request_id"],
                         "reason": "Codex is out of quota", "transferred_by": "Supervisor",
                         "transferred_at": request["requested_at"]}})
        closed, opened, reassigned = self.log()[logged:]
        self.assertEqual([row["type"] for row in (closed, opened, reassigned)],
                         ["acceptance_review_resolved", "acceptance_review_requested", "reassign"])
        self.assertEqual(closed["request"], {
            **old, "state": "transferred", "resolved_by": "Supervisor", "resolution": "Codex is out of quota",
            "resolved_at": closed["request"]["resolved_at"]})
        self.assertEqual(opened["request"], request)
        self.assertEqual((reassigned["owner"], reassigned["reviewer"]), (self.OWNER, self.SUCCESSOR))

    def test_existing_management_call_needs_nothing_extra(self):
        def move(reviewer):
            return runtime.persist_task_reassignment(
                self.config, task_id=self.task_id, new_owner=self.OWNER, new_reviewer=reviewer, message="Out of quota")
        self.assertFalse(move(self.AUTHOR))
        self.assertEqual(self.task(), self.pending)
        self.assertTrue(move(self.SUCCESSOR))
        self.assertEqual(self.task()["reviewer"], self.SUCCESSOR)

    def test_previous_reviewer_and_previous_request_cannot_decide(self):
        request_id = self.moved()["request_id"]
        successor = {**self.run_next("review_ready_dispatch", self.SUCCESSOR), **self.current(request_id)}
        for decided in (self.request_id, request_id):
            for signer in (self.signer, {**self.signer, **self.current(decided)}):
                self.command("decline-acceptance-review", [decided, "No"], signer, self.STALE)
                self.command("reopen", ["Finding"], signer, self.STALE)
            # Outside a dispatch the same reviewer has no worker fence to stop at.
            signer = {"AI_NAME": self.REVIEWER, **self.current(decided)}
            self.command("decline-acceptance-review", [decided, "No"], signer,
                         "Only the assigned reviewer can decline acceptance review")
            self.command("reopen", ["Finding"], signer,
                         f"Only the owner ({self.OWNER}) or reviewer ({self.SUCCESSOR}) can reopen {self.task_id}")
        changed = "Acceptance review request changed; discard stale decision"
        self.command("decline-acceptance-review", [self.request_id, "No"], successor, changed)
        self.command("reopen", ["Finding"], {**successor, **self.current(self.request_id)}, changed)
        self.command("decline-acceptance-review", [request_id, "No"],
                     {**successor, "ACCEPTANCE_REVIEW_SNAPSHOT_JSON": self.signer["ACCEPTANCE_REVIEW_SNAPSHOT_JSON"]},
                     "ACCEPTANCE_REVIEW_SNAPSHOT_JSON must exactly match the current original-task snapshot")
        self.command("decline-acceptance-review", [request_id, "Evidence is enough"], successor)

    def test_successor_declines_and_the_owner_collects(self):
        request_id = self.moved()["request_id"]
        successor = {**self.run_next("review_ready_dispatch", self.SUCCESSOR), **self.current(request_id)}
        self.command("decline-acceptance-review", [request_id, "Evidence is enough"], successor)
        self.assertEqual(self.task()["acceptance_review_request"]["resolved_by"], self.SUCCESSOR)

        # A later request about the same candidate keeps the seat, and what it rests on.
        owner = self.run_next("acceptance_ready_dispatch", self.OWNER)
        self.command("request-acceptance-review", ["Look again", "second-run"], {**owner, **self.current("")})
        again = self.task()["acceptance_review_request"]
        self.assertEqual((again["requested_by"], again["transfer"]["from_request_id"]), (self.OWNER, self.request_id))
        successor = {**self.run_next("review_ready_dispatch", self.SUCCESSOR), **self.current(again["request_id"])}
        self.command("decline-acceptance-review", [again["request_id"], "Still enough"], successor)

        owner = self.run_next("acceptance_ready_dispatch", self.OWNER)
        self.command("record-acceptance", ["Collected"], {**owner, "ACCEPTANCE_EVIDENCE_JSON": json.dumps(
            {"full900": "passing-run", "previous_gate": "passing-run"})})
        task = self.task()
        self.assertEqual((task["status"], task["owner"], task["reviewer"]), ("done", self.OWNER, self.SUCCESSOR))
        for key in ("candidate_review_handoff", "reviewed_sha", "candidate_generation", "merge_sha"):
            self.assertEqual(task[key], self.pending[key])
        self.assertEqual(task["candidate_review_handoff"]["reviewer"], self.REVIEWER)

    def test_successor_reopens_for_the_owner(self):
        request_id = self.moved()["request_id"]
        successor = {**self.run_next("review_ready_dispatch", self.SUCCESSOR), **self.current(request_id)}
        self.command("reopen", ["Precise finding"], successor)
        request = self.task()["acceptance_review_request"]
        self.assertEqual((request["state"], request["resolved_by"]), ("reopened", self.SUCCESSOR))
        self.run_next("owned_in_progress_dispatch", self.OWNER)

    def test_event_queued_before_the_transfer_never_starts(self):
        Path(self.config["paths"]["event_queue"]).unlink()
        state = {"workers": {}, "queue": {"events": {}}}
        runtime.dispatch_ready_tasks(self.config, state, provider_report={})
        (event,) = runtime.load_event_queue(self.config)
        self.assertEqual(event["target_agent"], self.REVIEWER.lower())
        retry = runtime.build_request(self.config, event)
        self.moved()
        with mock.patch.object(runtime, "build_adapter") as adapter:
            runtime.process_queue(self.config, state, {})
            # A worker retry reuses its snapshot without passing the queue check.
            started = runtime.start_worker_for_request(
                self.config, state, {}, retry, queue_event_id=event["event_id"], attempt_count=2, event_id_for_log=None)
        adapter.assert_not_called()
        self.assertEqual(started[:2], (False, "dispatch_role_contract_changed"))
        self.assertEqual(state["queue"]["events"][event["event_id"]]["status"], "completed")
        for _ in range(2):
            runtime.dispatch_ready_tasks(self.config, state, provider_report={})
        self.assertEqual([row["target_agent"] for row in runtime.load_event_queue(self.config)],
                         [self.REVIEWER.lower(), self.SUCCESSOR.lower()])

    def test_seat_can_move_again_without_changing_the_signer(self):
        first = self.moved()
        successor = {**self.run_next("review_ready_dispatch", self.SUCCESSOR), **self.current(first["request_id"])}
        second = self.moved(self.NEXT, "Gemini2 is out of quota")
        self.assertEqual((second["transfer"]["from_reviewer"], second["transfer"]["from_request_id"]),
                         (self.SUCCESSOR, first["request_id"]))
        self.assertEqual((second["reason"], second["evidence_ref"]), (first["reason"], first["evidence_ref"]))
        self.assertEqual(self.task()["candidate_review_handoff"], self.pending["candidate_review_handoff"])
        self.command("decline-acceptance-review", [second["request_id"], "No"], successor, self.STALE)
        self.run_next("review_ready_dispatch", self.NEXT)

    def test_anyone_who_took_part_in_the_implementation_is_refused(self):
        self.refused("Reviewer cannot equal owner", self.OWNER)
        self.assertIn(self.AUTHOR, self.pending["eligible_agents"]["reviewer"])
        self.assertNotIn(self.AUTHOR, self.pending["previous_owners"])
        self.refused(self.UNPROVEN, self.AUTHOR)
        # Evidence collection moved to another owner; the submitter is still refused.
        self.save({**self.pending, "owner": self.NEXT, "eligible_agents": {"owner": [self.NEXT], "reviewer": [self.OWNER]},
                   "acceptance_review_request": {**self.pending["acceptance_review_request"], "requested_by": "Supervisor"}})
        self.refused(self.UNPROVEN, self.OWNER, owner=self.NEXT)
        agents = self.config["agents"]
        for name in (self.OWNER, self.NEXT, self.AUTHOR):
            with self.subTest(shares_an_account_with=name), \
                    mock.patch.dict(agents[name.lower()], account_pool="shared"), \
                    mock.patch.dict(agents[self.SUCCESSOR.lower()], account_pool="shared"):
                self.refused(self.UNPROVEN, owner=self.NEXT)
        with mock.patch.dict(agents):
            del agents[self.SUCCESSOR.lower()]
            self.refused(self.UNPROVEN, owner=self.NEXT)
        self.moved(owner=self.NEXT)

    def test_held_or_changed_task_is_refused(self):
        request, handoff = self.pending["acceptance_review_request"], self.pending["candidate_review_handoff"]
        held, closed = "is held by", f"Reviewer reassignment is not allowed while {self.task_id} is acceptance"
        cases = {
            "human hold": ({"human_hold": "Wait for the user"}, held),
            "operator pause": ({"operator_pause": True}, held),
            "waiting": ({"waiting_for": "Supervisor"}, held),
            "external gate": ({"external_gate": True}, held),
            "unfinished dependency": ({"depends_on": ["DEP"]}, "cannot be dispatched"),
            "candidate drift": ({"candidate_sha": "a" * 40}, closed),
            "generation drift": ({"candidate_generation": "new"}, closed),
            "merge drift": ({"merge_sha": "a" * 40}, closed),
            "approval drift": ({"reviewed_sha": "a" * 40}, closed),
            "failed CI": ({"ci_status": "failure"}, closed),
            "no request": ({"acceptance_review_request": None}, closed),
            "declined": ({"acceptance_review_request": {**request, "state": "declined"}}, closed),
            "reopened": ({"acceptance_review_request": {**request, "state": "reopened"}}, closed),
            "request for someone else": ({"acceptance_review_request": {**request, "reviewer": self.LISTED}}, closed),
            "no submission": ({"candidate_review_handoff": None}, self.UNPROVEN),
            "another submission": ({"candidate_review_handoff": {**handoff, "candidate_generation": "new"}}, self.UNPROVEN),
        }
        dependency = {**acceptance_task(), "id": "DEP", "status": "blocked"}
        for name, (changes, error) in cases.items():
            with self.subTest(name):
                self.save({**self.pending, **changes})
                board = json.loads(self.path.read_text())
                board["tasks"].append(dependency)
                self.path.write_text(json.dumps(board))
                self.refused(error)
        self.save(self.pending)
        board = json.loads(self.path.read_text())
        blocker = {"task_id": self.task_id, "status": "open", "message": "Waiting", "owner": self.OWNER,
                   "waiting_for": self.LISTED, "created_at": "2026-10-13T01:28:18Z"}
        self.path.write_text(json.dumps({**board, "blockers": [blocker]}))
        self.refused(held)
        self.path.write_text(json.dumps({**board, "blockers": [{**blocker, "status": "resolved"}]}))
        self.moved()

    def test_only_an_explicit_supervisor_reviewer_change_is_accepted(self):
        for actor in (self.OWNER, self.REVIEWER, self.SUCCESSOR):
            self.refused("Only Supervisor can reassign a task", AI_NAME=actor)
        self.refused("must use their assigned task lifecycle commands", **{**self.signer, "AI_NAME": "Supervisor"})
        self.refused("Owner reassignment is not allowed", owner=self.LISTED)
        self.refused("requires a reason", reason=" ")
        self.refused("reviewer changed before reassignment", TASK_EXPECTED_REVIEWER=self.LISTED)
        # The last check before the append-only log is written.
        self.refused("Unknown agent: Nobody", TASK_HANDOFF_TO="Nobody")
        self.moved()
