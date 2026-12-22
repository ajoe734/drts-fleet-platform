import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from common import load_rotation_cooldowns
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
        # adapters/antigravity.py:261 is one of the Gemini-family adapters
        # (alongside adapters/gemini.py:274, which shares the same Google
        # quota backend and phrasing) known to emit this bare spelling, so
        # the signal is authoritative under its mode.
        signal = detect_failure_signal_in_lines([self.REAL_BARE_GROUP_QUOTA_LINE], mode="antigravity")
        self.assertIsNotNone(signal)
        self.assertEqual(signal.reason, self.REAL_BARE_GROUP_QUOTA_LINE)
        self.assertEqual(signal.source, "group_quota_exhausted")
        self.assertTrue(signal.provider_pause_authorized)

    def test_bare_group_quota_line_requires_a_gemini_family_mode(self):
        # The same literal line under any other adapter's mode (or no mode at
        # all) must not gain quota authority: only the Gemini-family CLIs
        # (gemini, antigravity) are known to emit this bare spelling for a
        # real exhausted lane.
        for mode in (None, "copilot_local", "codex", "claude_cli", "pi", "file_inbox"):
            with self.subTest(mode=mode):
                self.assertIsNone(detect_failure_signal_in_lines([self.REAL_BARE_GROUP_QUOTA_LINE], mode=mode))

    def test_bare_group_quota_line_requires_being_the_sole_log_content(self):
        # Codex review ORCH-AGY-BARE-TERMINAL-QUOTA-PROVENANCE-20261026-DEV F1:
        # a reviewer- or agent-authored excerpt that quotes another worker's
        # bare terminal output verbatim (e.g. pasted into a task brief,
        # review comment, or an unrelated worker's own transcript) must not
        # read as this reader's own authoritative quota failure, even under
        # the antigravity mode and even though the quoted line fullmatches.
        quoted_excerpt = [
            "Previous worker log:",
            "~~~text",
            self.REAL_BARE_GROUP_QUOTA_LINE,
            "~~~",
            "End of excerpt.",
        ]
        for mode in ("antigravity", "copilot_local", "codex", None):
            with self.subTest(mode=mode):
                self.assertIsNone(detect_failure_signal_in_lines(quoted_excerpt, mode=mode))

    def test_bare_group_quota_line_live_negative_via_log_file(self):
        # The exact reproduction from review: a worker log holding the quoted
        # excerpt (not a genuine standalone antigravity exit) must never
        # surface a failure signal for a live scan to act on, regardless of
        # which adapter mode reads it.
        with tempfile.TemporaryDirectory() as tmp:
            for mode in ("copilot_local", "antigravity"):
                log_path = Path(tmp) / f"worker-{mode}.log"
                log_path.write_text(
                    "\n".join([
                        "Previous worker log:",
                        "~~~text",
                        self.REAL_BARE_GROUP_QUOTA_LINE,
                        "~~~",
                        "End of excerpt.",
                    ]) + "\n",
                    encoding="utf-8",
                )
                worker = {"log_path": str(log_path), "mode": mode}
                with self.subTest(mode=mode):
                    self.assertIsNone(supervisor.detect_worker_failure_signal(worker))

    def test_resolve_terminal_worker_reason_recovers_real_bare_group_quota_log(self):
        # Reproduces the exact gap: before this fix `detect_worker_failure`
        # found nothing for this log, so the premature-exit reason stuck and
        # the evidence recorded only "Worker exited before the task reached a
        # terminal status." instead of the real native receipt.
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "worker.log"
            log_path.write_text(self.REAL_BARE_GROUP_QUOTA_LINE + "\n", encoding="utf-8")
            worker = {"log_path": str(log_path), "mode": "antigravity"}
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
        worker = {"provider": "gemini", "agent_id": "gemini", "pid": 12345, "identity": identity_a,
                  "mode": "antigravity"}
        signal = detect_failure_signal_in_lines([self.REAL_BARE_GROUP_QUOTA_LINE], mode="antigravity")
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

    def test_unauthorized_extracted_response_text_is_not_upgraded_to_quota_terminal(self):
        # Codex review F2 reverse test: the same literal bare-quota sentence,
        # when it is only the *value* of an antigravity stream result's
        # `response` field (not its native `error`), is unauthorized --
        # worker_failure_detector already marks it so. classify_worker_failure
        # must not re-derive quota_terminal from the string alone regardless:
        # before this fix it did, which terminated the worker live from a
        # live scan with no pause ever recorded to show for it.
        event = json.dumps({"event": "result", "result": {
            "status": "ERROR", "response": self.REAL_BARE_GROUP_QUOTA_LINE,
        }})
        signal = detect_failure_signal_in_lines([event], mode="antigravity")
        self.assertIsNotNone(signal)
        self.assertEqual(signal.reason, self.REAL_BARE_GROUP_QUOTA_LINE)
        self.assertFalse(signal.provider_pause_authorized)

        config = {"agents": {"gemini": {"provider": "gemini"}}}
        worker = {"provider": "gemini", "agent_id": "gemini", "pid": 12345, "mode": "antigravity"}

        self.assertEqual(
            supervisor.classify_worker_failure(
                config, worker, signal.reason, authorized=signal.provider_pause_authorized,
            )["kind"],
            "terminal",
        )
        # The implicit default stays True for callers that only ever see this
        # text after it already passed the raw-line provenance check.
        self.assertEqual(
            supervisor.classify_worker_failure(config, worker, signal.reason)["kind"],
            "quota_terminal",
        )

        for live in (True, False):
            with self.subTest(live=live):
                state: dict = {}
                with (mock.patch.object(supervisor, "console_log"),
                      mock.patch.object(supervisor, "terminate_worker_pid") as terminate,
                      mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None),
                      mock.patch.object(supervisor, "finalize_terminal_worker_outcome")):
                    handled, changed = supervisor.handle_worker_failure_signal(
                        config, state, {}, worker, signal, current_mode="execution", live=live,
                    )
                terminate.assert_not_called()
                if live:
                    # Unauthorized, unclassified text is not even live-actionable.
                    self.assertEqual((handled, changed), (False, False))
                else:
                    # Dead-scan reassignment still proceeds normally -- just
                    # without any provider-level pause or termination.
                    self.assertEqual((handled, changed), (True, True))
                self.assertEqual(state.get("provider_pauses", {}), {})

    def test_rotation_enabled_native_quota_signal_cools_gemini_slot_and_isolates_accounts(self):
        # Acceptance #2 regression: the real, authorized bare-exit signal
        # flowing through a rotation-enabled Antigravity lane must cool only
        # the model slot it just used (not pause the whole lane), so the next
        # dispatch on this same account picks the other model, while a
        # separate account/lane's own rotation state is untouched.
        with tempfile.TemporaryDirectory() as tmp:
            config = {
                "paths": {"antigravity_rotation": str(Path(tmp) / "antigravity-rotation.json")},
                "agents": {
                    "gemini": {"provider": "gemini", "adapter": "antigravity"},
                    "gemini2": {"provider": "gemini2", "adapter": "antigravity"},
                },
                "providers": {
                    "gemini": {"antigravity": {"model_rotation": {
                        "enabled": True, "primary": "", "fallback": "Claude Sonnet 4.6 (Thinking)",
                        "cooldown_seconds": 900,
                    }}},
                    "gemini2": {"antigravity": {"model_rotation": {
                        "enabled": True, "primary": "", "fallback": "Claude Sonnet 4.6 (Thinking)",
                        "cooldown_seconds": 900,
                    }}},
                },
            }
            signal = detect_failure_signal_in_lines([self.REAL_BARE_GROUP_QUOTA_LINE], mode="antigravity")
            self.assertIsNotNone(signal)
            self.assertTrue(signal.provider_pause_authorized)

            worker = {
                "provider": "gemini", "agent_id": "gemini", "pid": 12345, "run_id": "run-1",
                "queue_event_id": "evt-1", "mode": "antigravity",
                "metadata": {"rotation_slot": "gemini"},
                "request_snapshot": {
                    "agent_id": "gemini", "provider": "gemini", "delivery_mode": "antigravity",
                    "message": "do the task",
                },
            }
            state: dict = {}
            with (mock.patch.object(supervisor, "console_log"),
                  mock.patch.object(supervisor, "terminate_worker_pid"),
                  mock.patch.object(supervisor, "record_worker_evidence", return_value="evidence/ref.json"),
                  mock.patch.object(supervisor, "finalize_queue_event_record"),
                  mock.patch.object(
                      supervisor, "start_worker_for_request", return_value=(True, "run-2", None)
                  ) as start_mock):
                handled, changed = supervisor.handle_worker_failure_signal(
                    config, state, {}, worker, signal, current_mode="execution", live=False,
                )

            self.assertEqual((handled, changed), (True, True))
            start_mock.assert_called_once()
            self.assertEqual(worker.get("rotation_redispatch_run_id"), "run-2")
            self.assertEqual(worker.get("status"), "rotated")
            # Handled by cooling one model slot, not a lane-wide pause.
            self.assertEqual(state.get("provider_pauses", {}), {})

            now = datetime.now(timezone.utc).timestamp()
            gemini_cooldowns = load_rotation_cooldowns(config, "gemini")
            self.assertGreater(gemini_cooldowns["gemini_until"], now)
            self.assertEqual(gemini_cooldowns["claude_until"], 0.0)

            gemini_rotation = supervisor.antigravity_rotation_config(
                config["providers"]["gemini"]["antigravity"]
            )
            next_slot, _next_model, both_cooling = supervisor.select_rotation_model(
                config, "gemini", gemini_rotation, now=now
            )
            self.assertEqual(next_slot, "claude")
            self.assertFalse(both_cooling)

            # The unrelated account/lane never shared this cooldown state.
            gemini2_rotation = supervisor.antigravity_rotation_config(
                config["providers"]["gemini2"]["antigravity"]
            )
            slot2, _model2, cooling2 = supervisor.select_rotation_model(
                config, "gemini2", gemini2_rotation, now=now
            )
            self.assertEqual(slot2, "gemini")
            self.assertFalse(cooling2)

    def test_authorized_bare_quota_exit_evidence_agrees_with_the_pause_decision(self):
        # Codex/Claude2 review F2 first half: `classify_worker_failure` (which
        # gates pause_provider/rotation) and `worker_evidence.summarize_worker_failure`
        # (which the terminal-outcome path used to label `worker["last_error_kind"]`
        # and the persisted evidence file) disagreed for this exact signal --
        # the former said quota_terminal, the latter "terminal", because the
        # bare line carried no marker `classify_failure` recognized without
        # being told this call is authorized. Reproduces the real, non-rotation
        # lane exit end to end through `handle_worker_failure_signal` and
        # checks the in-memory record it leaves, not just the pause registry.
        signal = detect_failure_signal_in_lines([self.REAL_BARE_GROUP_QUOTA_LINE], mode="antigravity")
        self.assertIsNotNone(signal)
        self.assertTrue(signal.provider_pause_authorized)

        config = {"agents": {"gemini": {"provider": "gemini"}}}
        worker = {
            "provider": "gemini", "agent_id": "gemini", "pid": 12345, "run_id": "run-authorized",
            "mode": "antigravity",
        }
        state: dict = {}
        with tempfile.TemporaryDirectory() as tmp:
            config["paths"] = {"evidence_dir": tmp}
            with (mock.patch.object(supervisor, "console_log"),
                  mock.patch.object(supervisor, "terminate_worker_pid"),
                  mock.patch.object(supervisor, "write_activity_log"),
                  mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None)):
                handled, changed = supervisor.handle_worker_failure_signal(
                    config, state, {}, worker, signal, current_mode="execution", live=False,
                )
        self.assertEqual((handled, changed), (True, True))
        self.assertIn("gemini", state.get("provider_pauses", {}))
        self.assertTrue(supervisor.is_agent_dispatch_paused(config, state, "gemini", provider_report={}))
        # The evidence the terminal path recorded must agree with the pause
        # decision above -- not fall back to the generic "terminal" label a
        # naive, authorization-blind classify_failure fix would still produce
        # for this call path.
        self.assertEqual(worker["last_error_kind"], "quota/terminal")

    def test_unauthorized_bare_quota_citation_evidence_is_not_upgraded_via_the_terminal_path(self):
        # The counterpart to the test above, and the exact regression an
        # authorization-blind fix to `classify_failure` would reintroduce:
        # this same literal sentence, carried as an unauthorized citation (the
        # detector already marks `provider_pause_authorized=False`), must
        # stay "terminal" all the way through the non-live terminal-outcome
        # path -- not just at the top-level `classify_worker_failure` call --
        # since nothing authorized a pause or rotation for it.
        event = json.dumps({"event": "result", "result": {
            "status": "ERROR", "response": self.REAL_BARE_GROUP_QUOTA_LINE,
        }})
        signal = detect_failure_signal_in_lines([event], mode="antigravity")
        self.assertIsNotNone(signal)
        self.assertFalse(signal.provider_pause_authorized)

        config = {"agents": {"gemini": {"provider": "gemini"}}}
        worker = {
            "provider": "gemini", "agent_id": "gemini", "pid": 12345, "run_id": "run-unauthorized",
            "mode": "antigravity",
        }
        state: dict = {}
        with tempfile.TemporaryDirectory() as tmp:
            config["paths"] = {"evidence_dir": tmp}
            with (mock.patch.object(supervisor, "console_log"),
                  mock.patch.object(supervisor, "terminate_worker_pid") as terminate,
                  mock.patch.object(supervisor, "write_activity_log"),
                  mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None)):
                handled, changed = supervisor.handle_worker_failure_signal(
                    config, state, {}, worker, signal, current_mode="execution", live=False,
                )
        self.assertEqual((handled, changed), (True, True))
        terminate.assert_not_called()
        self.assertEqual(state.get("provider_pauses", {}), {})
        self.assertFalse(supervisor.is_agent_dispatch_paused(config, state, "gemini", provider_report={}))
        self.assertEqual(worker["last_error_kind"], "terminal")
