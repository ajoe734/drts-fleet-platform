from __future__ import annotations

import subprocess
import tempfile
import unittest
from copy import deepcopy
from pathlib import Path
from unittest import mock

from adapters.base import DeliveryRequest, DeliveryResult
from common import apply_worker_unit_env
from control_plane.domain.task_records import build_dispatch_event, task_is_dispatch_eligible_for_agent
from control_plane.infra import review_source
from control_plane.runtime import supervisor_runtime as runtime
from orchestrator_test_support import DispatchEnvironmentIsolation

from .fixtures import acceptance_task, outside_list_request, requested_task, snapshot, transferred_request


class ManagedAcceptanceReviewRuntime(DispatchEnvironmentIsolation, unittest.TestCase):
    """Actual policy/queue/admission/workspace/fence metadata; process delivery is mocked."""

    def setUp(self):
        super().setUp()
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.config = {
            "paths": {"status_file": str(self.root / "ai-status.json"),
                      "event_queue": str(self.root / "events.jsonl"),
                      "activity_log": str(self.root / "activity.jsonl"),
                      "task_brief_dir": str(self.root / "briefs"),
                      "state_file": str(self.root / "state.json")},
            "agents": {name.lower(): {"id": name.lower(), "display_name": name, "provider": name.lower(), "adapter": "codex"}
                       for name in ("Codex", "Codex2")},
            "providers": {},
            "supervisor": {"worker_worktrees": {"enabled": True}, "helper_claim": {"enabled": False}},
            "ready_dispatcher": {"max_tasks_per_agent": 3},
        }
        self.task = requested_task()

    def request(self, task=None, agent="codex", reason="review_ready_dispatch"):
        return DeliveryRequest(agent, agent, "codex", "Review original acceptance task", self.task["id"], reason,
                               metadata={"mode": "execution", "task": deepcopy(task or self.task)})

    def start(self, request, state=None):
        return runtime.start_worker_for_request(self.config, state or {"workers": {}}, {}, request,
                                                queue_event_id="evt-original", attempt_count=1, event_id_for_log=None)

    def test_normal_dispatch_only_original_assigned_reviewer_with_role_eligibility(self):
        state = {"workers": {}, "queue": {"events": {}}}
        with (mock.patch.object(runtime, "load_status", return_value={"tasks": [self.task]}),
              mock.patch.object(runtime, "load_event_queue", return_value=[]),
              mock.patch.object(runtime, "queue_delivery_event", return_value=True) as queue):
            runtime.dispatch_ready_tasks(self.config, state, provider_report={})
        queue.assert_called_once()
        event = queue.call_args.args[1]
        self.assertEqual(event["task_id"], self.task["id"])
        self.assertEqual(event["target_agent"], "Codex")
        self.assertEqual(event["reason"], "review_ready_dispatch")
        self.assertEqual(event["task"]["candidate_sha"], self.task["candidate_sha"])
        self.assertEqual(event["task"]["acceptance_review_request"], self.task["acceptance_review_request"])
        self.assertTrue(task_is_dispatch_eligible_for_agent(self.task, "Codex"))
        self.assertFalse(task_is_dispatch_eligible_for_agent(self.task, "Codex2"))
        self.assertEqual(self.task["status"], "acceptance")

    def outside_list(self):
        """Gemini is listed and idle, but Codex holds the recorded approval."""
        self.config["agents"]["gemini"] = {"id": "gemini", "display_name": "Gemini", "provider": "gemini", "adapter": "codex"}
        for patch in (mock.patch.object(review_source, "load_config", return_value=self.config),
                      mock.patch.dict(review_source.task_is_dispatch_eligible_for_agent.__kwdefaults__, root=self.root)):
            patch.start()
            self.addCleanup(patch.stop)
        self.task = outside_list_request()

    def dispatched(self, task, state=None):
        """Run one real dispatcher tick and read back the real queue file."""
        with mock.patch.object(runtime, "load_status", return_value={"tasks": [deepcopy(task)]}):
            runtime.dispatch_ready_tasks(self.config, state or {"workers": {}, "queue": {"events": {}}}, provider_report={})
        return [(event["target_agent"], event["reason"]) for event in runtime.load_event_queue(self.config)]

    def launch(self, task, request=None):
        with (mock.patch.object(runtime, "load_status", return_value={"tasks": [task]}),
              mock.patch.object(runtime, "ensure_task_brief"),
              mock.patch.object(runtime, "ensure_execution_workspace", return_value=(
                  self.root / "reviews", task["candidate_sha"], "dev", "existing_review_worktree")),
              mock.patch.object(runtime, "build_adapter") as adapter):
            adapter.return_value.deliver.return_value = DeliveryResult(
                True, "codex", "codex", "codex", True, False, run_id="review-run")
            started = self.start(request or self.request(task))
        self.assertEqual(adapter.return_value.deliver.call_count, int(started[0]))
        return started[:2]

    def test_outside_list_signer_is_dispatched_once_and_accepted_at_launch(self):
        self.outside_list()
        state = {"workers": {}, "queue": {"events": {}}}
        for _ in range(2):
            self.assertEqual(self.dispatched(self.task, state), [("codex", "review_ready_dispatch")])
        self.assertTrue(self.launch(self.task)[0])
        for agent in ("Codex2", "Gemini"):
            request = self.request(agent=agent.lower())
            self.assertEqual(self.launch(self.task, request), (False, "dispatch_role_contract_changed"))

    def test_outside_list_reviewer_without_matching_approval_is_refused(self):
        self.outside_list()
        handoff = self.task["candidate_review_handoff"]
        request = self.task["acceptance_review_request"]
        cases = {
            "no handoff": {"candidate_review_handoff": None},
            "another signer": {"candidate_review_handoff": {**handoff, "reviewer": "Gemini"}},
            "self review": {"candidate_review_handoff": {**handoff, "owner": "Codex"}},
            "unknown submitter": {"candidate_review_handoff": {k: v for k, v in handoff.items() if k != "owner"}},
            "another candidate": {"candidate_review_handoff": {**handoff, "candidate_sha": "a" * 40}},
            "another generation": {"candidate_review_handoff": {**handoff, "candidate_generation": "new"}},
            "another branch": {"candidate_review_handoff": {**handoff, "candidate_branch": "codex2/other"}},
            "never approved": {"reviewed_sha": ""},
            "approved another candidate": {"reviewed_sha": "a" * 40},
            "candidate drift": {"candidate_sha": "a" * 40},
            "generation drift": {"candidate_generation": "new"},
            "merge drift": {"merge_sha": "a" * 40},
            "foreign request": {"acceptance_review_request": {**request, "task_id": "FOREIGN"}},
            "unidentified request": {"acceptance_review_request": {**request, "request_id": " "}},
            "request for another reviewer": {"acceptance_review_request": {**request, "reviewer": "Gemini"}},
            "former owner": {"previous_owners": ["Codex"]},
            "owner receipt": {"worker_outcomes": {"run": {"role": "owner", "agent": "Codex"}}},
            "held": {"human_hold": True},
            "nobody listed": {"eligible_agents": {"owner": ["Codex2"], "reviewer": []}},
            "malformed list": {"eligible_agents": {"owner": ["Codex2"], "reviewer": [1]}},
        }
        for name, changes in cases.items():
            with self.subTest(name):
                task = {**deepcopy(self.task), **changes}
                self.assertEqual(self.dispatched(task), [])
                self.assertFalse(self.launch(task)[0])
                self.assertFalse(self.launch(task, self.request())[0])
        # The key itself is absent on boards older than the handoff record.
        del self.task["candidate_review_handoff"]
        self.assertEqual(self.dispatched(self.task), [])
        self.assertEqual(self.launch(self.task), (False, "dispatch_role_contract_changed"))

    def test_outside_list_signer_sharing_an_owner_account_is_refused(self):
        self.outside_list()
        self.config["agents"]["codex"]["account_pool"] = "shared"
        moved = {**deepcopy(self.task), "owner": "Gemini"}
        self.assertTrue(review_source.task_is_dispatch_eligible_for_agent(moved, "Codex"))
        # Checked against both the current owner and the one who submitted it.
        for task, lane in ((self.task, "codex2"), (moved, "codex2"), (moved, "gemini")):
            with self.subTest(owner=task["owner"], shared=lane), \
                    mock.patch.dict(self.config["agents"][lane], account_pool="shared"):
                self.assertEqual(self.dispatched(task), [])
                self.assertEqual(self.launch(task), (False, "dispatch_role_contract_changed"))
        without_signer = {"agents": {k: v for k, v in self.config["agents"].items() if k != "codex"}}
        for roster in ({"return_value": without_signer}, {"side_effect": OSError}):
            with self.subTest(roster=roster), mock.patch.object(review_source, "load_config", **roster):
                self.assertFalse(review_source.task_is_dispatch_eligible_for_agent(self.task, "Codex"))

    def test_outside_list_signer_keeps_request_identity_fence_at_launch(self):
        self.outside_list()
        for changes, error in (({"request_id": "replacement"}, "dispatch_acceptance_review_changed"),
                               ({"state": "declined"}, "dispatch_role_contract_changed")):
            current = deepcopy(self.task)
            current["acceptance_review_request"].update(changes)
            self.assertEqual(self.launch(current, self.request()), (False, error))

    def transferred(self):
        """Gemini holds the seat Codex signed from; the candidate's real history shows Codex2 alone."""
        self.outside_list()
        self.task = transferred_request()
        self.git(self.root, "init", "-q", "-b", "dev")
        self.git(self.root, "commit", "-q", "--allow-empty", "-m", "base")
        self.lock("LLM-Agent: Codex2")

    def lock(self, *messages):
        """Merge a candidate made of these commits and bind the whole task to it."""
        candidate = self.git(self.root, "rev-parse", "dev")
        tree = f"{candidate}^{{tree}}"
        for message in messages:
            candidate = self.git(self.root, "commit-tree", tree, "-p", candidate, "-m", f"change\n\n{message}")
        merge = self.git(self.root, "commit-tree", tree, "-p", "dev", "-p", candidate, "-m", "merge")
        self.task.update({key: candidate for key in ("candidate_sha", "reviewed_sha", "ci_sha")}, merge_sha=merge)
        self.task["candidate_review_handoff"]["candidate_sha"] = candidate
        self.task["acceptance_review_request"].update(snapshot(self.task))

    def test_transferred_request_starts_the_successor_only(self):
        before = outside_list_request()
        self.transferred()
        state = {"workers": {}, "queue": {"events": {}}}
        for _ in range(2):
            self.assertEqual(self.dispatched(self.task, state), [("gemini", "review_ready_dispatch")])
        self.assertTrue(self.launch(self.task, self.request(agent="gemini"))[0])
        for agent in ("codex", "codex2"):
            for snapshot_task in (self.task, before):
                self.assertEqual(self.launch(self.task, self.request(snapshot_task, agent)),
                                 (False, "dispatch_role_contract_changed"))
        stale = deepcopy(self.task)
        stale["acceptance_review_request"]["request_id"] = "request-1"
        self.assertEqual(self.launch(self.task, self.request(stale, "gemini")),
                         (False, "dispatch_acceptance_review_changed"))
        self.assertIsNone(runtime.proactive_claim_plan_for_idle_agent(
            self.config, task=self.task, task_map={self.task["id"]: self.task}, idle_agent_name="Codex",
            idle_agent_names=["Codex"], agent_loads={"Gemini": [0]},
            helper_settings={"enabled": True, "task_statuses": ["acceptance"]}))

    def test_reviewer_without_a_complete_transfer_record_is_refused(self):
        self.transferred()
        request, handoff = self.task["acceptance_review_request"], self.task["candidate_review_handoff"]
        transfer = request["transfer"]
        requests = {
            "no record": {k: v for k, v in request.items() if k != "transfer"},
            "empty record": {**request, "transfer": None},
            "moved by someone else": {**request, "transfer": {**transfer, "transferred_by": "Codex2"}},
            "moved from themselves": {**request, "transfer": {**transfer, "from_reviewer": "Gemini"}},
            "moved from itself": {**request, "transfer": {**transfer, "from_request_id": "request-2"}},
            **{f"no {key}": {**request, "transfer": {**transfer, key: " "}} for key in transfer},
        }
        cases = {
            **{name: {"acceptance_review_request": value} for name, value in requests.items()},
            "no submission": {"candidate_review_handoff": None},
            "unknown signer": {"candidate_review_handoff": {**handoff, "reviewer": ""}},
            "self review": {"candidate_review_handoff": {**handoff, "owner": "Gemini"}},
            "another submission": {"candidate_review_handoff": {**handoff, "candidate_branch": "codex2/other"}},
            "held": {"human_hold": True},
            "nobody listed": {"eligible_agents": {"owner": ["Codex2"], "reviewer": []}},
        }
        for name, changes in cases.items():
            with self.subTest(name):
                task = {**deepcopy(self.task), **changes}
                self.assertEqual(self.dispatched(task), [])
                self.assertFalse(self.launch(task, self.request(task, "gemini"))[0])
        self.assertEqual(self.dispatched(self.task), [("gemini", "review_ready_dispatch")])

    def test_transferred_seat_is_recounted_even_for_a_listed_reviewer(self):
        self.transferred()
        self.task["eligible_agents"]["reviewer"].append("Gemini")
        for messages in (("LLM-Agent: Codex2", "LLM-Agent: Gemini"), ("LLM-Agent: Codex2", "Nobody signed this")):
            with self.subTest(messages):
                self.lock(*messages)
                self.assertEqual(self.dispatched(self.task), [])
                self.assertEqual(self.launch(self.task, self.request(agent="gemini")),
                                 (False, "dispatch_role_contract_changed"))
        self.lock("LLM-Agent: Codex2", "LLM-Agent: Codex")
        self.assertEqual(self.dispatched(self.task), [("gemini", "review_ready_dispatch")])

    def test_no_review_overlap_with_active_original_owner_or_reviewer(self):
        for agent in ("codex", "codex2"):
            state = {"workers": {"active": {"task_id": self.task["id"], "agent_id": agent, "status": "running"}},
                     "queue": {"events": {}}}
            with (mock.patch.object(runtime, "load_status", return_value={"tasks": [self.task]}),
                  mock.patch.object(runtime, "load_event_queue", return_value=[]),
                  mock.patch.object(runtime, "queue_delivery_event") as queue):
                runtime.dispatch_ready_tasks(self.config, state, provider_report={})
                self.assertEqual(self.start(self.request(), state)[1], "dispatch_original_task_active")
            queue.assert_not_called()

    def test_queued_original_owner_event_becomes_stale_and_cannot_retry(self):
        owner_task = acceptance_task()
        event = build_dispatch_event(owner_task, "Codex2", "acceptance_ready_dispatch", {owner_task["id"]: owner_task})
        event["event_key"] = event.pop("key")
        self.assertIsNotNone(runtime.stale_dispatch_skip_message(self.config, event, {self.task["id"]: self.task}))
        with mock.patch.object(runtime, "load_status", return_value={"tasks": [self.task]}):
            self.assertEqual(self.start(self.request(owner_task, "codex2", "acceptance_ready_dispatch"))[1],
                             "dispatch_acceptance_review_changed")

    def test_queued_review_drift_rejected_before_delivery(self):
        event = build_dispatch_event(self.task, "Codex", "review_ready_dispatch", {self.task["id"]: self.task})
        event["event_key"] = event.pop("key")
        for changes in ({"candidate_sha": "a" * 40}, {"candidate_generation": "new"}, {"merge_sha": "a" * 40},
                        {"reviewed_sha": "a" * 40}, {"reviewer": "Gemini"}, {"external_gate": True},
                        {"ci_status": "failure"}, {"depends_on": ["DEP"]}):
            with self.subTest(changes=changes):
                current = {**deepcopy(self.task), **changes}
                board = {"tasks": [current, {"id": "DEP", "status": "blocked"}]}
                self.assertIsNotNone(runtime.stale_dispatch_skip_message(self.config, event, {t["id"]: t for t in board["tasks"]}))
                with (mock.patch.object(runtime, "load_status", return_value=board),
                      mock.patch.object(runtime, "build_adapter") as adapter):
                    self.assertFalse(self.start(self.request())[0])
                adapter.assert_not_called()
        for state in ("declined", "reopened"):
            current = deepcopy(self.task)
            current["acceptance_review_request"]["state"] = state
            with mock.patch.object(runtime, "load_status", return_value={"tasks": [current]}):
                self.assertFalse(self.start(self.request())[0])

    def test_missing_board_task_and_request_identity_drift_reject_retry(self):
        for tasks in ([], [{**self.task, "acceptance_review_request": {
                **self.task["acceptance_review_request"], "request_id": "replacement"}}]):
            with (mock.patch.object(runtime, "load_status", return_value={"tasks": tasks}),
                  mock.patch.object(runtime, "build_adapter") as adapter):
                self.assertEqual(self.start(self.request())[1], "dispatch_acceptance_review_changed")
            adapter.assert_not_called()

    def test_request_resolved_during_workspace_io_rejected_before_delivery(self):
        current = deepcopy(self.task)
        current["acceptance_review_request"]["state"] = "declined"
        with (mock.patch.object(runtime, "load_status", side_effect=[{"tasks": [self.task]}, {"tasks": [current]}]),
              mock.patch.object(runtime, "ensure_task_brief"),
              mock.patch.object(runtime, "ensure_execution_workspace", return_value=(
                  self.root / "reviews", self.task["candidate_sha"], "dev", "existing_review_worktree")),
              mock.patch.object(runtime, "build_adapter") as adapter):
            self.assertEqual(self.start(self.request())[1], "dispatch_acceptance_review_changed")
        adapter.assert_not_called()

    def test_pending_original_owner_queue_prevents_second_review_enqueue(self):
        owner_task = acceptance_task()
        event = build_dispatch_event(owner_task, "Codex2", "acceptance_ready_dispatch", {owner_task["id"]: owner_task})
        event.update(event_id="evt-owner", target_agent="codex2", event_key=event.pop("key"))
        state = {"workers": {}, "queue": {"events": {"evt-owner": {"status": "queued"}}}}
        with (mock.patch.object(runtime, "load_status", return_value={"tasks": [self.task]}),
              mock.patch.object(runtime, "load_event_queue", return_value=[event]),
              mock.patch.object(runtime, "queue_delivery_event") as queue):
            runtime.dispatch_ready_tasks(self.config, state, provider_report={})
        queue.assert_not_called()

    def test_original_review_dispatch_completion_keeps_existing_receipt_protocol(self):
        worker = {"request_snapshot": {"reason": "review_ready_dispatch", "metadata": {"task": self.task}}}
        statuses = runtime.worker_expected_completion_statuses(self.config, worker, self.task)
        self.assertIn("in_progress", statuses)
        self.assertIn("acceptance", statuses)
        self.assertNotIn("integrating", statuses)

    def test_current_request_does_not_enable_helper_reassignment(self):
        self.assertIsNone(runtime.proactive_claim_plan_for_idle_agent(
            self.config, task=self.task, task_map={self.task["id"]: self.task}, idle_agent_name="Gemini",
            idle_agent_names=["Gemini"], agent_loads={"Codex": [0]}, helper_settings={"enabled": True, "task_statuses": ["acceptance"]}))

    def test_config_disabling_worktrees_cannot_deliver_acceptance_review_in_root(self):
        self.config["supervisor"]["worker_worktrees"]["enabled"] = False
        with (mock.patch.object(runtime, "load_status", return_value={"tasks": [self.task]}),
              mock.patch.object(runtime, "ensure_task_brief"),
              mock.patch.object(runtime, "build_adapter") as adapter):
            result = self.start(self.request())
        self.assertFalse(result[0])
        self.assertEqual(result[1], "reviewer_workspace_unavailable:acceptance_review_requires_pinned_workspace")
        adapter.assert_not_called()

    def git(self, root, *args):
        return subprocess.run(["git", "-c", "user.name=Routing Test", "-c", "user.email=test@example.invalid", *args],
                              cwd=root, check=True, capture_output=True, text=True).stdout.strip()

    def test_actual_managed_detached_workspace_and_original_task_fence(self):
        self.git(self.root, "init", "-b", "dev")
        (self.root / "candidate.txt").write_text("frozen candidate\n")
        self.git(self.root, "add", "candidate.txt")
        self.git(self.root, "commit", "-m", "test candidate")
        sha = self.git(self.root, "rev-parse", "HEAD")
        self.task.update(candidate_sha=sha, reviewed_sha=sha, ci_sha=sha, merge_sha=sha)
        self.task["acceptance_review_request"].update(snapshot(self.task))
        owner = self.root / ".artifacts/worktrees/auto/owner"
        self.git(self.root, "worktree", "add", "-b", "codex2/c123", str(owner), "dev")
        (owner / "candidate.txt").write_text("unrelated owner WIP\n")
        owner_before = self.git(owner, "status", "--porcelain")
        result = DeliveryResult(True, "codex", "codex", "codex", True, False, run_id="test-review-run")
        state = {"workers": {}}
        # Only I/O reads of the board and worker launch are mocked. Worktree
        # provisioning, role/admission checks, prompt and fence metadata run.
        with (mock.patch.object(runtime, "load_status", return_value={"tasks": [self.task]}),
              mock.patch.object(runtime, "ensure_task_brief"),
              mock.patch.object(runtime, "build_adapter") as adapter):
            adapter.return_value.deliver.return_value = result
            request = self.request()
            started = self.start(request, state)
        self.assertTrue(started[0], started[1])
        adapter.return_value.deliver.assert_called_once()
        worker = state["workers"]["test-review-run"]
        workspace = Path(worker["workspace_root"])
        self.assertNotEqual(workspace, owner)
        self.assertNotEqual(workspace, self.root)
        self.assertEqual(self.git(workspace, "rev-parse", "HEAD"), sha)
        self.assertEqual(self.git(workspace, "branch", "--show-current"), "")
        self.assertEqual((workspace / "candidate.txt").read_text(), "frozen candidate\n")
        self.assertEqual(self.git(owner, "status", "--porcelain"), owner_before)
        env = {}
        apply_worker_unit_env(env, self.config, "test-review-run", request.metadata)
        self.assertEqual(env["ORCH_DISPATCH_TASK_ID"], self.task["id"])
        self.assertEqual(env["ORCH_DISPATCH_ROLE"], "reviewer")
        self.assertEqual(env["ORCH_DISPATCH_AGENT"], "Codex")
        self.assertEqual(env["ORCH_DISPATCH_CANDIDATE_SHA"], sha)
        self.assertEqual(env["ORCH_DISPATCH_CANDIDATE_GENERATION"], self.task["candidate_generation"])
        self.assertIn("do not edit, commit, push", request.message)
        self.assertIn("decline-acceptance-review", request.message)
        self.assertIn("ACCEPTANCE_REVIEW_SNAPSHOT_JSON", request.message)
        runtime.attach_workspace_metadata(self.config, request, workspace, sha, "dev", worker["workspace_source"])
        self.assertEqual(request.message.count("Acceptance reviewer decision (original task only)"), 1)
