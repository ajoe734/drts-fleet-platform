import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from control_plane.infra.worker_failure_detector import detect_failure_signal_in_lines
from control_plane.runtime import supervisor_runtime as supervisor


class AntigravityFailureProvenanceTests(unittest.TestCase):
    def test_rotation_availability_precedes_queue_delivery(self):
        with (mock.patch.object(supervisor, "provider_info_for_agent", return_value={"auth_ready": True}),
              mock.patch.object(supervisor, "_antigravity_rotation_for_worker", return_value={"enabled": True}),
              mock.patch.object(supervisor, "provider_report_key_for_agent", return_value="lane"),
              mock.patch.object(supervisor, "select_rotation_model") as select):
            for cooling in (True, False):
                select.return_value = (None, None, cooling)
                self.assertEqual(supervisor.is_agent_dispatch_paused(
                    {}, {}, "lane", provider_report={}), cooling)

    quota = "........[2026-09-12 00:39:52] quota pause: agent=codex2 reset_in=14400s reason=You've hit your usage limit. Resets in 96h."

    def step(self, step_type, state="DONE"):
        return json.dumps({"event": "step_update", "step_update": {
            "step_type": step_type, "state": state, "tool_name": "run_command",
            "tool_info": {"parameters": {"CommandLine": "python3 -m unittest test_chair_review"},
                          "output": self.quota},
            "text": "API Error: 401 Unauthorized",
        }})

    def test_in_flight_tool_output_never_pauses_reader(self):
        # Live scans happen before a terminal result; test stdout is task data.
        for state in ("ACTIVE", "DONE", "ERROR"):
            with self.subTest(state=state):
                self.assertIsNone(detect_failure_signal_in_lines([self.step("tool", state)]))

    def test_prompts_and_responses_are_not_provider_errors(self):
        for kind in ("user_input", "agent_response"):
            with self.subTest(kind=kind):
                self.assertIsNone(detect_failure_signal_in_lines([self.step(kind)]))

    def test_native_rejection_after_tool_output_still_pauses(self):
        for error in (
            "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 116h50m26s.",
            "individual QUOTA reached. Resets in 61h.",
            "Error: Individual quota reached. Resets in 61h.",
            "API Error: 401 Unauthorized",
        ):
            with self.subTest(error=error):
                event = json.dumps({"event": "result", "result": {"status": "ERROR", "error": error}})
                signal = detect_failure_signal_in_lines([self.step("tool"), event])
                self.assertIsNotNone(signal)
                self.assertEqual(signal.reason, error)
                self.assertTrue(signal.provider_pause_authorized)

    def test_stream_error_step_still_detected(self):
        event = json.dumps({"event": "step_update", "step_update": {
            "step_type": "error_message", "error_message": "Error: Individual quota reached"}})
        signal = detect_failure_signal_in_lines([self.step("tool"), event])
        self.assertIsNotNone(signal)
        self.assertTrue(signal.provider_pause_authorized)

    def test_raw_rejection_after_tool_output_still_detected(self):
        signal = detect_failure_signal_in_lines([self.step("tool"), "Error: Individual quota reached"])
        self.assertIsNotNone(signal)
        self.assertEqual(signal.source, "raw_process_line")
        self.assertTrue(signal.provider_pause_authorized)

    def test_bare_quota_requires_native_terminal_error(self):
        error = "Individual quota reached. Resets in 61h."
        for kind in ("tool", "user_input", "agent_response"):
            with self.subTest(step_type=kind):
                event = json.dumps({"event": "step_update", "step_update": {
                    "step_type": kind, "state": "ERROR", "text": error,
                    "error_message": error,
                }})
                self.assertIsNone(detect_failure_signal_in_lines([event]))
        done = json.dumps({"event": "result", "result": {"status": "DONE", "error": error}})
        self.assertIsNone(detect_failure_signal_in_lines([done]))
        response = json.dumps({"event": "result", "result": {"status": "ERROR", "response": error}})
        signal = detect_failure_signal_in_lines([response])
        self.assertIsNotNone(signal)
        self.assertFalse(signal.provider_pause_authorized)
        # A non-prefix lookalike must not acquire quota authority.
        lookalike = json.dumps({"event": "result", "result": {
            "status": "ERROR", "error": "Reported: Individual quota reached"}})
        signal = detect_failure_signal_in_lines([lookalike])
        self.assertIsNotNone(signal)
        self.assertFalse(signal.provider_pause_authorized)

    def test_original_supervisor_pause_and_shared_pool_selection_boundary(self):
        # Simulate native log receipts only; no provider call or active release
        # activation. Keep classifier, pause registry and selection unmocked.
        error = "Individual quota reached. Resets in 61h."
        identity = {"quota_pool": "agy:shared-account", "fingerprint": "account-a"}
        config = {"agents": {
            "gemini": {"provider": "gemini"},
            "gemini2": {"provider": "gemini2"},
        }}
        report = {"providers": {
            agent: {"auth_ready": True, "identity": identity}
            for agent in ("gemini", "gemini2")
        }}
        for live in (True, False):
            for authoritative in (True, False):
                with self.subTest(live=live, authoritative=authoritative):
                    result = {"status": "ERROR", ("error" if authoritative else "response"): error}
                    signal = detect_failure_signal_in_lines([
                        json.dumps({"event": "result", "result": result})])
                    self.assertIsNotNone(signal)
                    self.assertEqual(signal.provider_pause_authorized, authoritative)
                    state = {}
                    worker = {"provider": "gemini", "agent_id": "gemini", "pid": 12345,
                              "identity": identity}
                    with (mock.patch.object(supervisor, "console_log"),
                          mock.patch.object(supervisor, "terminate_worker_pid"),
                          mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None),
                          mock.patch.object(supervisor, "finalize_terminal_worker_outcome")):
                        self.assertEqual(supervisor.handle_worker_failure_signal(
                            config, state, report, worker, signal, current_mode="execution", live=live),
                            (True, True))
                    self.assertEqual(supervisor.classify_worker_failure(config, worker, error)["kind"],
                                     "quota_terminal")
                    pauses = state.get("provider_pauses", {})
                    self.assertEqual("pool:agy:shared-account" in pauses, authoritative)
                    for agent in ("gemini", "gemini2"):
                        self.assertEqual(supervisor.is_agent_dispatch_paused(
                            config, state, agent, provider_report=report), authoritative)

    # ORCH-AGY-BARE-TERMINAL-QUOTA-PROVENANCE-20261026-DEV: a genuine, de-identified
    # terminal receipt (evidence gemini-20261221T234814Z-6e595509) consisted of this
    # single bare line and nothing else -- no "Error:" prefix, no JSON envelope.
    # `detect_worker_failure_signal` previously matched no pattern at all for it, so
    # the worker fell to the unauthorized generic premature-exit path (see
    # `supervisor.PREMATURE_EXIT_REASON`) instead of a quota pause, and the same
    # lane/account was free to be redispatched within seconds.
    REAL_BARE_GROUP_QUOTA_LINE = "Model quota exhausted for gemini group"

    def test_bare_group_quota_line_reproduces_real_terminal_output_detection(self):
        signal = detect_failure_signal_in_lines([self.REAL_BARE_GROUP_QUOTA_LINE])
        self.assertIsNotNone(signal)
        self.assertEqual(signal.reason, self.REAL_BARE_GROUP_QUOTA_LINE)
        self.assertEqual(signal.source, "antigravity_group_quota_exhausted")
        self.assertTrue(signal.provider_pause_authorized)

    def test_resolve_terminal_worker_reason_recovers_real_bare_group_quota_log(self):
        # Reproduces the exact gap: before this fix `detect_worker_failure`
        # found nothing for this log, so the premature-exit reason stuck and
        # the evidence recorded only "Worker exited before the task reached a
        # terminal status." instead of the real native receipt.
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "worker.log"
            log_path.write_text(self.REAL_BARE_GROUP_QUOTA_LINE + "\n", encoding="utf-8")
            worker = {"log_path": str(log_path), "mode": "gemini"}
            resolved = supervisor.resolve_terminal_worker_reason(
                worker, supervisor.PREMATURE_EXIT_REASON
            )
        self.assertEqual(resolved, self.REAL_BARE_GROUP_QUOTA_LINE)

    def test_group_quota_text_is_not_authoritative_as_a_quote_tool_output_or_conversation(self):
        # A sentence that merely mentions the real line (a report, a commit
        # message, an assistant turn discussing this very bug) must not gain
        # quota authority -- only the bare, unenveloped line itself may.
        quoting_sentence = f'The log only shows "{self.REAL_BARE_GROUP_QUOTA_LINE}" and nothing else.'
        self.assertIsNone(detect_failure_signal_in_lines([quoting_sentence]))

        # Embedded as another lane's tool stdout/assistant text inside a JSON
        # transcript: not this reader's own provider failure.
        tool_step = json.dumps({"event": "step_update", "step_update": {
            "step_type": "tool", "state": "DONE", "tool_name": "run_command",
            "tool_info": {"parameters": {"CommandLine": "cat worker.log"},
                          "output": self.REAL_BARE_GROUP_QUOTA_LINE},
        }})
        self.assertIsNone(detect_failure_signal_in_lines([tool_step]))

        assistant_text = json.dumps({"type": "assistant", "message": {
            "content": [{"type": "text", "text": self.REAL_BARE_GROUP_QUOTA_LINE}]
        }})
        self.assertIsNone(detect_failure_signal_in_lines([assistant_text]))

    def test_bare_group_quota_classifies_quota_terminal_and_scopes_to_its_own_account(self):
        identity_a = {"quota_pool": "agy:account-a", "fingerprint": "account-a"}
        identity_b = {"quota_pool": "agy:account-b", "fingerprint": "account-b"}
        config = {"agents": {
            "gemini": {"provider": "gemini"},
            "gemini2": {"provider": "gemini2"},
        }}
        report = {"providers": {
            "gemini": {"auth_ready": True, "identity": identity_a},
            "gemini2": {"auth_ready": True, "identity": identity_b},
        }}
        worker = {"provider": "gemini", "agent_id": "gemini", "pid": 12345, "identity": identity_a}
        signal = detect_failure_signal_in_lines([self.REAL_BARE_GROUP_QUOTA_LINE])
        self.assertIsNotNone(signal)

        self.assertEqual(
            supervisor.classify_worker_failure(config, worker, signal.reason)["kind"],
            "quota_terminal",
        )

        state: dict = {}
        with (mock.patch.object(supervisor, "console_log"),
              mock.patch.object(supervisor, "terminate_worker_pid"),
              mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None),
              mock.patch.object(supervisor, "finalize_terminal_worker_outcome")):
            self.assertEqual(
                supervisor.handle_worker_failure_signal(
                    config, state, report, worker, signal, current_mode="execution", live=False
                ),
                (True, True),
            )

        # The affected account's own lane is paused and barred from immediate
        # same-slot redispatch (what the incident's retry_count=0 restart
        # within seconds skipped past)...
        self.assertTrue(supervisor.is_agent_dispatch_paused(config, state, "gemini", provider_report=report))
        # ...but the unrelated account on a different lane is untouched.
        self.assertFalse(supervisor.is_agent_dispatch_paused(config, state, "gemini2", provider_report=report))
        pauses = state.get("provider_pauses", {})
        self.assertIn("pool:agy:account-a", pauses)
        self.assertNotIn("pool:agy:account-b", pauses)
