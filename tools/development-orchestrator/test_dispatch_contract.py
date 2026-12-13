"""Regressions for role drift, committed outcomes and stale review writes."""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from common import build_task_brief, _merge_task_payload
from control_plane.domain.dispatch_policy import material_task_fingerprint
from control_plane.domain.task_records import task_is_dispatch_eligible_for_agent, validate_task_eligibility
from control_plane.domain.worker_lifecycle import worker_reported_outcome
from control_plane.runtime import supervisor_runtime as runtime
from control_plane.tests.acceptance_review_routing.fixtures import acceptance_task
from control_plane.usecases.task_board_commands import (
    TaskBoardCommandExecutor, TaskBoardCommandRuntime, run_task_board_command,
)
from orchestrator_test_support import DispatchEnvironmentIsolation


class AcceptanceWorkerReceiptTests(DispatchEnvironmentIsolation, unittest.TestCase):
    def setUp(self):
        super().setUp()
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "ai-status.json"
        self.config = {"paths": {"status_file": str(self.path)}}
        self.original = acceptance_task()
        self.env = {
            "AI_NAME": self.original["owner"], "ORCH_DISPATCH_AGENT": self.original["owner"],
            "ORCH_RUN_ID": "run-1", "ORCH_DISPATCH_ROLE": "owner", "ORCH_DISPATCH_TASK_ID": self.original["id"],
            "ORCH_DISPATCH_CANDIDATE_SHA": self.original["candidate_sha"],
            "ORCH_DISPATCH_CANDIDATE_GENERATION": self.original["candidate_generation"],
            "ACCEPTANCE_EVIDENCE_JSON": '{"full900":"verified"}',
        }
        self.write_board()

    def write_board(self):
        self.path.write_text(json.dumps({"sprint": "test", "objective": "Acceptance", "tasks": [self.original]}))

    def task(self):
        return json.loads(self.path.read_text())["tasks"][0]

    def command(self, name="record-acceptance", message="Verified gate"):
        return run_task_board_command(self.config, name, [self.original["id"], message], environ=self.env)

    def assert_gate_recorded(self, status):
        task = self.task()
        self.assertEqual(task["status"], status)
        self.assertEqual(task["acceptance_evidence"], {**self.original["acceptance_evidence"], "full900": "verified"})
        for key in self.original.keys() - {"status", "acceptance_evidence", "last_update", "next"}:
            self.assertEqual(task[key], self.original[key], key)
        return task

    def finalize(self, run_id="run-1", expected="completed"):
        task = self.task()
        worker = {"run_id": run_id, "task_id": task["id"], "agent_id": task["owner"].lower(),
                  "status": "running", "queue_event_id": "event",
                  "request_snapshot": {"reason": "acceptance_ready_dispatch", "metadata": {"dispatch_role": "owner"}}}
        event = {"status": "running", "run_id": run_id}
        state = {"workers": {run_id: worker}, "queue": {"events": {"event": event}}}
        args = dict(current_mode="execution", task_status=task["status"], now=datetime.now(timezone.utc),
                    expected_completion_statuses=runtime.worker_expected_completion_statuses(self.config, worker, task))
        with (mock.patch.object(runtime, "write_activity_log") as log,
              mock.patch.object(runtime, "record_worker_evidence", return_value="fixture"),
              mock.patch.object(runtime, "maybe_reassign_task_after_worker_failure", return_value=None),
              mock.patch.object(runtime, "maybe_pause_provider_for_terminal_failure"),
              mock.patch.object(runtime, "maybe_autopause_unhealthy_lane")):
            self.assertTrue(runtime.finalize_exited_worker(self.config, state, worker, **args))
            self.assertFalse(runtime.finalize_exited_worker(self.config, state, worker, **args))
        log.assert_called_once()
        self.assertEqual(log.call_args.args[1]["type"], "worker_" + expected)
        self.assertEqual(worker["status"], expected)
        self.assertEqual(event["status"], expected)
        return worker

    def test_final_acceptance_advances_with_or_without_prior_progress(self):
        for prior_progress in (False, True):
            with self.subTest(prior_progress=prior_progress):
                self.write_board()
                if prior_progress:
                    result = self.command("progress", "Checking gate")
                    self.assertTrue(result.ok, result.error)
                result = self.command()
                self.assertTrue(result.ok, result.error)
                task = self.assert_gate_recorded("done")
                worker = self.finalize()
                self.assertEqual(worker["terminal_outcome"], "advanced")
                self.assertNotIn("redispatch_after", worker)
                self.assertEqual(task["worker_outcomes"]["run-1"], {
                    "command": "record-acceptance", "outcome": "advanced", "agent": task["owner"], "role": "owner",
                    "candidate_sha": task["candidate_sha"], "candidate_generation": task["candidate_generation"],
                    "summary": "Verified gate", "at": task["last_update"],
                })

    def test_partial_acceptance_fingerprints_committed_evidence(self):
        self.original["required_acceptance"].append("pending")
        self.write_board()
        result = self.command()
        self.assertTrue(result.ok, result.error)
        task = self.assert_gate_recorded("acceptance")
        worker = self.finalize()
        receipt = task["worker_outcomes"]["run-1"]
        self.assertEqual(receipt["command"], "record-acceptance")
        self.assertEqual(receipt["progress_fingerprint"], material_task_fingerprint(task, {task["id"]: task}))
        self.assertEqual(worker["terminal_outcome"], "progress")
        self.assertEqual(worker["progress_fingerprint"], receipt["progress_fingerprint"])

    def test_same_run_can_finish_partial_acceptance_without_downgrading_on_late_progress(self):
        self.original["required_acceptance"].append("pending")
        self.write_board()
        result = self.command()
        self.assertTrue(result.ok, result.error)
        self.assertEqual(self.task()["worker_outcomes"]["run-1"]["outcome"], "progress")
        self.env["ACCEPTANCE_EVIDENCE_JSON"] = '{"pending":"last proof"}'
        result = self.command(message="Verified last gate")
        self.assertTrue(result.ok, result.error)
        final = self.task()
        self.assertEqual(final["status"], "done")
        self.assertEqual(final["worker_outcomes"]["run-1"]["outcome"], "advanced")
        result = self.command("progress", "Late note")
        self.assertTrue(result.ok, result.error)
        self.assertEqual(self.task()["worker_outcomes"], final["worker_outcomes"])
        self.assertEqual(self.finalize()["terminal_summary"], "Verified last gate")

    def test_acceptance_without_run_id_leaves_no_receipt(self):
        del self.env["ORCH_RUN_ID"]
        result = self.command()
        self.assertTrue(result.ok, result.error)
        self.assertNotIn("worker_outcomes", self.assert_gate_recorded("done"))

    def test_failed_projection_rolls_back_acceptance_and_receipt(self):
        # Fail after the handler logs acceptance and sync_all saves the board.
        self.path.with_name("current-work.md").mkdir()
        result = self.command()
        self.assertFalse(result.ok)
        self.assertIn("current-work.md", result.error)
        self.assertIn("acceptance_recorded", self.path.with_name("ai-activity-log.jsonl").read_text())
        self.assertEqual(self.task(), self.original)
        self.finalize(expected="failed")

    def test_stale_run_cannot_claim_another_runs_acceptance(self):
        result = self.command()
        self.assertTrue(result.ok, result.error)
        before = self.task()
        self.env["ORCH_RUN_ID"] = "stale"
        rejected = self.command()
        self.assertIn("not awaiting acceptance", rejected.error)
        self.assertEqual(self.task(), before)
        self.finalize("stale", expected="failed")

    def test_reassigned_acceptance_worker_cannot_leave_a_receipt(self):
        self.original["owner"] = "Gemini"
        self.original["eligible_agents"]["owner"].append("Gemini")
        self.write_board()
        result = self.command()
        self.assertIn("assignment changed", result.error)
        self.assertEqual(self.task(), self.original)


class DispatchContractTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.task = {"id": "TEST", "owner": "Gemini", "reviewer": "Codex", "status": "in_progress",
                     "eligible_agents": {"owner": ["Gemini", "Gemini2"], "reviewer": ["Codex", "Codex2"]}}
        self.state = {"tasks": [deepcopy(self.task)]}
        self.env = {"ORCH_RUN_ID": "run-1", "ORCH_DISPATCH_TASK_ID": "TEST", "ORCH_DISPATCH_ROLE": "owner",
                    "ORCH_DISPATCH_AGENT": "Gemini", "ORCH_DISPATCH_CANDIDATE_SHA": "",
                    "ORCH_DISPATCH_CANDIDATE_GENERATION": ""}

    def executor(self, command, handler, sync=None):
        def save(state):
            self.state = deepcopy(state)
        return TaskBoardCommandExecutor(TaskBoardCommandRuntime(
            status_file=self.root / 'ai-status.json', load_state=lambda: deepcopy(self.state),
            save_state=save, sync_all=sync or save, read_only_commands={}, mutation_commands={command: handler}))

    def test_role_map_keeps_implementers_out_of_review_and_reviewers_out_of_implementation(self):
        for status in ('todo', 'in_progress', 'review'):
            task = {**self.task, 'status': status}
            self.assertTrue(task_is_dispatch_eligible_for_agent(task, 'Gemini', 'owner'))
            self.assertFalse(task_is_dispatch_eligible_for_agent(task, 'Codex', 'owner'))
            self.assertTrue(task_is_dispatch_eligible_for_agent(task, 'Codex', 'reviewer'))
            self.assertFalse(task_is_dispatch_eligible_for_agent(task, 'Gemini', 'reviewer'))
        with self.assertRaises(ValueError):
            validate_task_eligibility({**self.task, 'owner': 'Codex'})

    def test_malformed_and_empty_role_policy_fail_closed(self):
        for policy in ({'owners': ['Gemini']}, {'owner': [], 'reviewer': []},
                       {'owner': ['Gemini'], 'reviewer': 'Codex'}, 'Gemini'):
            self.assertFalse(task_is_dispatch_eligible_for_agent({**self.task, 'eligible_agents': policy}, 'Gemini'))
        for policy in (None, [], ['Gemini'], {'agents': ['Gemini']}):
            self.assertTrue(task_is_dispatch_eligible_for_agent({**self.task, 'eligible_agents': policy}, 'Gemini'))

    def test_committed_handoff_survives_ci_reopen_and_is_consumed_once(self):
        def handoff(state, args):
            state['tasks'][0].update(status='review', candidate_sha='a' * 40, candidate_generation='generation-a')
        with mock.patch.dict(os.environ, self.env):
            self.executor('handoff', handoff).execute('handoff', ['TEST', 'Codex', 'tests passed'])
        task = self.state['tasks'][0]
        task.update(status='in_progress', candidate_sha=None)  # fast CI failure
        worker = {'run_id': 'run-1', 'task_id': 'TEST', 'agent_id': 'gemini', 'status': 'running'}
        with (mock.patch.object(runtime, 'load_status', return_value=self.state),
              mock.patch.object(runtime, 'write_activity_log'),
              mock.patch.object(runtime, 'finalize_queue_event_record') as finalize,
              mock.patch.object(runtime, 'finalize_terminal_worker_outcome') as failed):
            args = dict(current_mode='execution', task_status='in_progress', expected_completion_statuses={'review'},
                        now=datetime.now(timezone.utc))
            self.assertTrue(runtime.finalize_exited_worker({}, {}, worker, **args))
            self.assertFalse(runtime.finalize_exited_worker({}, {}, worker, **args))
        failed.assert_not_called()
        finalize.assert_called_once()
        self.assertEqual(worker['status'], 'completed')
        self.assertEqual(task['status'], 'in_progress')

    def test_failed_transaction_does_not_leave_a_completion_receipt(self):
        def fail(state):
            raise OSError('projection failed')
        with mock.patch.dict(os.environ, self.env), self.assertRaises(OSError):
            self.executor('handoff', lambda state, args: state['tasks'][0].update(status='review'), fail).execute(
                'handoff', ['TEST', 'Codex', 'done'])
        self.assertNotIn('worker_outcomes', self.state['tasks'][0])
        self.assertEqual(self.state['tasks'][0]['status'], 'in_progress')

    def test_stale_review_cannot_clear_new_candidate_or_same_marker_report(self):
        for sha in ('b' * 40, 'not_applicable'):
            self.state['tasks'][0].update(status='review', candidate_sha=sha, candidate_generation='new')
            env = {**self.env, 'ORCH_DISPATCH_ROLE': 'reviewer', 'ORCH_DISPATCH_AGENT': 'Codex',
                   'ORCH_DISPATCH_CANDIDATE_SHA': sha, 'ORCH_DISPATCH_CANDIDATE_GENERATION': 'old'}
            handler = mock.Mock()
            with mock.patch.dict(os.environ, env), self.assertRaisesRegex(SystemExit, 'candidate changed'):
                self.executor('reopen', handler).execute('reopen', ['TEST', 'outdated findings'])
            handler.assert_not_called()
            self.assertEqual(self.state['tasks'][0]['candidate_generation'], 'new')

    def test_old_owner_cannot_mutate_after_reassignment(self):
        self.state['tasks'][0]['owner'] = 'Gemini2'
        with mock.patch.dict(os.environ, self.env), self.assertRaisesRegex(SystemExit, 'assignment changed'):
            self.executor('progress', mock.Mock()).execute('progress', ['TEST', 'stale'])

    def test_dispatch_fencing_rejects_non_lifecycle_commands_even_with_temporary_status(self):
        for role, agent in (('owner', 'Gemini'), ('reviewer', 'Codex')):
            with self.subTest(role=role):
                env = {**self.env, 'ORCH_DISPATCH_ROLE': role, 'ORCH_DISPATCH_AGENT': agent}
                handler = mock.Mock()
                sync = mock.Mock()
                with mock.patch.dict(os.environ, env), self.assertRaisesRegex(SystemExit, 'assigned task lifecycle'):
                    self.executor('change', handler, sync).execute('change', ['TEST'])
                handler.assert_not_called()
                sync.assert_not_called()

    def test_chair_cannot_turn_a_task_failure_into_indefinite_manual_lane_pause(self):
        self.assertFalse(runtime.chair_provider_pause_reason_is_actionable(
            'manual', 'UI worker exited before task reached terminal status twice'))

    def test_new_worker_cannot_claim_completion_from_another_attempts_task_status(self):
        task = {**self.task, 'status': 'review'}
        worker = {'run_id': 'run-2', 'task_id': 'TEST', 'status': 'running',
                  'request_snapshot': {'metadata': {'dispatch_role': 'owner'}}}
        with (mock.patch.object(runtime, 'load_status', return_value={'tasks': [task]}),
              mock.patch.object(runtime, 'finalize_terminal_worker_outcome') as failed):
            runtime.finalize_exited_worker({}, {}, worker, current_mode='execution', task_status='review',
                                          expected_completion_statuses={'review'}, now=datetime.now(timezone.utc))
        failed.assert_called_once()

    def test_read_only_board_access_does_not_require_a_write_lock(self):
        executor = TaskBoardCommandExecutor(TaskBoardCommandRuntime(
            self.root / 'ai-status.json', lambda: self.state, mock.Mock(), mock.Mock(),
            {'show': lambda state, args: state['tasks'][0]}, {}))
        with mock.patch('control_plane.usecases.task_board_commands.task_board_transaction', side_effect=PermissionError):
            self.assertEqual(executor.execute_with_result('show', ['TEST'])['id'], 'TEST')

    def test_results_require_schema_and_native_success_is_not_task_success(self):
        path = self.root / 'result.json'
        path.write_text('{"outcome":"progress"}')
        self.assertIsNone(worker_reported_outcome({'result_path': str(path)}))
        path.write_text(json.dumps({'event': 'result', 'result': {'status': 'SUCCESS', 'response': 'shell failed'}}))
        worker = {'mode': 'antigravity', 'log_path': str(path)}
        self.assertIsNone(worker_reported_outcome(worker))
        result = {'outcome': 'progress', 'summary': 'Tests pending', 'task_status_written': 'in_progress',
                  'blocker': None, 'verification': []}
        path.write_text(json.dumps({'event': 'result', 'result': {'status': 'SUCCESS', 'response': json.dumps(result)}}))
        self.assertEqual(worker_reported_outcome(worker), result)
        path.write_text(json.dumps({'event': 'result', 'result': {'status': 'SUCCESS',
                        'response': json.dumps({**result, 'toolAction': 'provider annotation'}),
                        'structured_output': result}}))
        self.assertEqual(worker_reported_outcome(worker), result)

    def test_brief_preserves_full_live_feedback_and_execution_contract(self):
        task = {**self.task, 'next': 'A' * 1000 + 'critical final finding', 'task_spec_ref': 'spec.md',
                'required_acceptance': ['proof'], 'write_scopes': ['tools/'], 'mutates_canonical': False}
        merged = _merge_task_payload({}, task={'id': 'TEST', 'next': 'old feedback'}, status={'tasks': [task]})
        brief = build_task_brief({}, merged)
        for text in ('critical final finding', 'spec.md', 'proof', 'tools/', 'false'):
            self.assertIn(text, brief)


if __name__ == '__main__':
    unittest.main()
