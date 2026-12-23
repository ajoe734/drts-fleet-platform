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


class OutsideListReviewerLifecycle(DispatchEnvironmentIsolation, unittest.TestCase):
    """One task from handoff to evidence with a reviewer its list never names.

    The board commands, dispatcher, queue, launch checks, worktrees, worker
    environment and Git history are real. Only worker process delivery is
    mocked, plus the roster and repository root the eligibility gate reads.
    """

    OWNER, REVIEWER, LISTED = "Codex2", "Codex", "Gemini"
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
                       for name in (self.OWNER, self.REVIEWER, self.LISTED)},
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
        self.commit("change", "LLM-Agent: Codex2")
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
