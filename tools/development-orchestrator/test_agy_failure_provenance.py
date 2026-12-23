import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from common import load_rotation_cooldowns, record_rotation_cooldown
from control_plane.infra.worker_evidence import (
    UNKNOWN_PROVENANCE,
    read_record_provenance,
    read_worker_evidence,
    record_worker_evidence,
)
from control_plane.infra.worker_failure_detector import (
    WorkerFailureSignal,
    detect_failure_signal_in_lines,
)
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
            evidence_file = Path(tmp) / "run-authorized.json"
            evidence = json.loads(evidence_file.read_text(encoding="utf-8"))
        self.assertEqual((handled, changed), (True, True))
        self.assertIn("gemini", state.get("provider_pauses", {}))
        self.assertTrue(supervisor.is_agent_dispatch_paused(config, state, "gemini", provider_report={}))
        # The evidence the terminal path recorded must agree with the pause
        # decision above -- not fall back to the generic "terminal" label a
        # naive, authorization-blind classify_failure fix would still produce
        # for this call path.
        self.assertEqual(worker["last_error_kind"], "quota/terminal")
        self.assertEqual(evidence["kind"], "quota/terminal")
        self.assertEqual(evidence["worker_run_id"], "run-authorized")
        self.assertEqual(evidence["signal_source"], "group_quota_exhausted")
        self.assertIs(evidence["provider_pause_authorized"], True)
        pause = state["provider_pauses"]["gemini"]
        self.assertEqual(pause["worker_run_id"], "run-authorized")
        self.assertEqual(pause["evidence_ref"], worker["last_evidence_ref"])
        self.assertEqual(pause["signal_source"], "group_quota_exhausted")
        self.assertIs(pause["provider_pause_authorized"], True)
        active_pauses = supervisor.active_provider_pause_records(state)
        self.assertEqual(len(active_pauses), 1)
        self.assertEqual(active_pauses[0]["worker_run_id"], "run-authorized")
        self.assertEqual(active_pauses[0]["evidence_ref"], worker["last_evidence_ref"])
        self.assertEqual(active_pauses[0]["signal_source"], "group_quota_exhausted")
        self.assertIs(active_pauses[0]["provider_pause_authorized"], True)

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
            evidence_path = Path(tmp) / "run-unauthorized.json"
            evidence = json.loads(evidence_path.read_text(encoding="utf-8"))
        self.assertEqual((handled, changed), (True, True))
        terminate.assert_not_called()
        self.assertEqual(state.get("provider_pauses", {}), {})
        self.assertFalse(supervisor.is_agent_dispatch_paused(config, state, "gemini", provider_report={}))
        self.assertEqual(worker["last_error_kind"], "terminal")
        self.assertEqual(evidence["kind"], "terminal")
        self.assertTrue(evidence["summary"].startswith("terminal:"))
        self.assertEqual(evidence["worker_run_id"], "run-unauthorized")
        self.assertEqual(evidence["signal_source"], "antigravity_stream_result_error")
        self.assertIs(evidence["provider_pause_authorized"], False)

    def _rotation_config(self, tmp: str) -> dict:
        return {
            "paths": {
                "antigravity_rotation": str(Path(tmp) / "antigravity-rotation.json"),
                "evidence_dir": str(Path(tmp) / "evidence"),
            },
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

    def test_authorized_single_pool_cooldown_correlates_evidence_and_rotation_state(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = self._rotation_config(tmp)
            signal = detect_failure_signal_in_lines([self.REAL_BARE_GROUP_QUOTA_LINE], mode="antigravity")
            self.assertIsNotNone(signal)
            self.assertTrue(signal.provider_pause_authorized)
            worker = {
                "provider": "gemini", "agent_id": "gemini", "pid": 12345, "run_id": "run-single-cool",
                "task_id": "TASK-SINGLE", "queue_event_id": "evt-single", "mode": "antigravity",
                "metadata": {"rotation_slot": "gemini"},
                "request_snapshot": {
                    "agent_id": "gemini", "provider": "gemini", "delivery_mode": "antigravity",
                    "message": "do the task",
                },
            }
            state: dict = {}
            with (mock.patch.object(supervisor, "console_log"),
                  mock.patch.object(supervisor, "terminate_worker_pid"),
                  mock.patch.object(supervisor, "write_activity_log"),
                  mock.patch.object(supervisor, "finalize_queue_event_record"),
                  mock.patch.object(
                      supervisor, "start_worker_for_request", return_value=(True, "run-single-next", None)
                  ) as start_mock):
                handled, changed = supervisor.handle_worker_failure_signal(
                    config, state, {}, worker, signal, current_mode="execution", live=False,
                )

            evidence_file = Path(tmp) / "evidence" / "run-single-cool.json"
            evidence = json.loads(evidence_file.read_text(encoding="utf-8"))
            self.assertEqual((handled, changed), (True, True))
            start_mock.assert_called_once()
            self.assertEqual(state.get("provider_pauses", {}), {})
            self.assertEqual(worker["status"], "rotated")
            self.assertEqual(worker["last_error_kind"], "quota/terminal")
            self.assertEqual(evidence["kind"], "quota/terminal")
            self.assertEqual(evidence["worker_run_id"], "run-single-cool")
            self.assertEqual(evidence["signal_source"], "group_quota_exhausted")
            self.assertIs(evidence["provider_pause_authorized"], True)

            now = datetime.now(timezone.utc).timestamp()
            cooldowns = load_rotation_cooldowns(config, "gemini")
            self.assertGreater(cooldowns["gemini_until"], now)
            self.assertEqual(cooldowns["claude_until"], 0.0)

            prov = supervisor.read_rotation_cooldown_provenance(config, "gemini", "gemini")
            self.assertEqual(prov["worker_run_id"], "run-single-cool")
            self.assertEqual(prov["evidence_ref"], worker["last_evidence_ref"])
            self.assertEqual(prov["signal_source"], "group_quota_exhausted")
            self.assertIs(prov["provider_pause_authorized"], True)

            gemini_rotation = supervisor.antigravity_rotation_config(
                config["providers"]["gemini"]["antigravity"]
            )
            gemini2_rotation = supervisor.antigravity_rotation_config(
                config["providers"]["gemini2"]["antigravity"]
            )
            self.assertEqual(supervisor.select_rotation_model(config, "gemini", gemini_rotation, now=now)[:3],
                             ("claude", "Claude Sonnet 4.6 (Thinking)", False))
            self.assertFalse(supervisor.is_agent_dispatch_paused(config, state, "gemini", provider_report={}))
            self.assertEqual(supervisor.select_rotation_model(config, "gemini2", gemini2_rotation, now=now)[0],
                             "gemini")
            self.assertFalse(supervisor.is_agent_dispatch_paused(config, state, "gemini2", provider_report={}))

    def test_authorized_dual_pool_cooldown_correlates_evidence_pause_cooldown_and_activity(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = self._rotation_config(tmp)
            now = datetime.now(timezone.utc).timestamp()
            record_rotation_cooldown(config, "gemini", "claude", now + 600)
            signal = detect_failure_signal_in_lines([self.REAL_BARE_GROUP_QUOTA_LINE], mode="antigravity")
            self.assertIsNotNone(signal)
            self.assertTrue(signal.provider_pause_authorized)

            worker = {
                "provider": "gemini", "agent_id": "gemini", "pid": 12345, "run_id": "run-dual-cool",
                "task_id": "TASK-DUAL", "queue_event_id": "evt-dual", "mode": "antigravity",
                "metadata": {"rotation_slot": "gemini"},
                "request_snapshot": {
                    "agent_id": "gemini", "provider": "gemini", "delivery_mode": "antigravity",
                    "message": "do the task",
                },
            }
            state: dict = {}
            activities: list[dict] = []
            with (mock.patch.object(supervisor, "console_log"),
                  mock.patch.object(supervisor, "terminate_worker_pid"),
                  mock.patch.object(supervisor, "finalize_queue_event_record"),
                  mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None),
                  mock.patch.object(
                      supervisor,
                      "write_activity_log",
                      side_effect=lambda _cfg, event: activities.append(dict(event)),
                  ),
                  mock.patch.object(supervisor, "start_worker_for_request") as start_mock):
                handled, changed = supervisor.handle_worker_failure_signal(
                    config, state, {}, worker, signal, current_mode="execution", live=False,
                )

            evidence_file = Path(tmp) / "evidence" / "run-dual-cool.json"
            evidence = json.loads(evidence_file.read_text(encoding="utf-8"))
            self.assertEqual((handled, changed), (True, True))
            start_mock.assert_not_called()
            self.assertEqual(worker["last_error_kind"], "quota/terminal")
            self.assertEqual(evidence["kind"], "quota/terminal")
            self.assertEqual(evidence["raw_message"], self.REAL_BARE_GROUP_QUOTA_LINE)
            self.assertEqual(evidence["worker_run_id"], "run-dual-cool")
            self.assertEqual(evidence["signal_source"], "group_quota_exhausted")
            self.assertIs(evidence["provider_pause_authorized"], True)

            prov = supervisor.read_rotation_cooldown_provenance(config, "gemini", "gemini")
            self.assertEqual(prov["worker_run_id"], "run-dual-cool")
            self.assertEqual(prov["evidence_ref"], worker["last_evidence_ref"])
            self.assertEqual(prov["signal_source"], "group_quota_exhausted")
            self.assertIs(prov["provider_pause_authorized"], True)

            pause = state["provider_pauses"]["gemini"]
            self.assertEqual(pause["kind"], "quota")
            self.assertEqual(pause["worker_run_id"], "run-dual-cool")
            self.assertEqual(pause["evidence_ref"], worker["last_evidence_ref"])
            self.assertEqual(pause["signal_source"], "group_quota_exhausted")
            self.assertIs(pause["provider_pause_authorized"], True)

            active_pauses = supervisor.active_provider_pause_records(state)
            self.assertEqual(len(active_pauses), 1)
            self.assertEqual(active_pauses[0]["worker_run_id"], "run-dual-cool")
            self.assertEqual(active_pauses[0]["evidence_ref"], worker["last_evidence_ref"])

            paused_events = [e for e in activities if e.get("type") == "antigravity_rotation_paused"]
            self.assertEqual(len(paused_events), 1)
            event = paused_events[0]
            self.assertEqual(event["worker_run_id"], "run-dual-cool")
            self.assertEqual(event["queue_event_id"], "evt-dual")
            self.assertEqual(event["evidence_ref"], worker["last_evidence_ref"])
            self.assertEqual(event["rotation_slot"], "gemini")
            self.assertEqual(event["pause_scope"], "gemini")
            self.assertEqual(event["signal_source"], "group_quota_exhausted")
            self.assertIs(event["provider_pause_authorized"], True)

            gemini_rotation = supervisor.antigravity_rotation_config(
                config["providers"]["gemini"]["antigravity"]
            )
            gemini2_rotation = supervisor.antigravity_rotation_config(
                config["providers"]["gemini2"]["antigravity"]
            )
            self.assertTrue(supervisor.is_agent_dispatch_paused(config, state, "gemini", provider_report={}))
            self.assertEqual(supervisor.select_rotation_model(config, "gemini", gemini_rotation, now=now),
                             (None, None, True))
            self.assertFalse(supervisor.is_agent_dispatch_paused(config, state, "gemini2", provider_report={}))
            self.assertEqual(supervisor.select_rotation_model(config, "gemini2", gemini2_rotation, now=now)[0],
                             "gemini")

    def test_normal_quota_pause_and_premature_exit_recovery_correlate_run_provenance(self):
        identity_a = {"quota_pool": "agy:account-a", "fingerprint": "account-a"}
        identity_b = {"quota_pool": "agy:account-b", "fingerprint": "account-b"}
        report = {"providers": {
            "gemini": {"auth_ready": True, "identity": identity_a},
            "gemini2": {"auth_ready": True, "identity": identity_b},
        }}
        with tempfile.TemporaryDirectory() as tmp:
            config = {
                "paths": {"evidence_dir": str(Path(tmp) / "evidence")},
                "agents": {
                    "gemini": {"provider": "gemini"},
                    "gemini2": {"provider": "gemini2"},
                },
            }
            signal = detect_failure_signal_in_lines([self.REAL_BARE_GROUP_QUOTA_LINE], mode="antigravity")
            worker = {
                "provider": "gemini", "agent_id": "gemini", "pid": 12345,
                "run_id": "run-normal-quota", "mode": "antigravity", "identity": identity_a,
            }
            state: dict = {}
            with (mock.patch.object(supervisor, "console_log"),
                  mock.patch.object(supervisor, "terminate_worker_pid"),
                  mock.patch.object(supervisor, "write_activity_log"),
                  mock.patch.object(supervisor, "finalize_queue_event_record"),
                  mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None)):
                handled, changed = supervisor.handle_worker_failure_signal(
                    config, state, report, worker, signal, current_mode="execution", live=False,
                )
            evidence = json.loads((Path(tmp) / "evidence" / "run-normal-quota.json").read_text(encoding="utf-8"))
            self.assertEqual((handled, changed), (True, True))
            self.assertEqual(evidence["kind"], "quota/terminal")
            self.assertEqual(evidence["worker_run_id"], "run-normal-quota")
            self.assertEqual(evidence["signal_source"], "group_quota_exhausted")
            self.assertIs(evidence["provider_pause_authorized"], True)
            pause = state["provider_pauses"]["pool:agy:account-a"]
            self.assertEqual(pause["worker_run_id"], "run-normal-quota")
            self.assertEqual(pause["evidence_ref"], worker["last_evidence_ref"])
            self.assertEqual(pause["signal_source"], "group_quota_exhausted")
            self.assertIs(pause["provider_pause_authorized"], True)
            active = supervisor.active_provider_pause_records(state)
            self.assertEqual(active[0]["worker_run_id"], "run-normal-quota")
            self.assertEqual(active[0]["evidence_ref"], worker["last_evidence_ref"])
            self.assertTrue(supervisor.is_agent_dispatch_paused(config, state, "gemini", provider_report=report))
            self.assertFalse(supervisor.is_agent_dispatch_paused(config, state, "gemini2", provider_report=report))

            # Premature-exit recovery via finalize_terminal_worker_outcome also
            # preserves the detector's provenance.
            log_path = Path(tmp) / "premature.log"
            log_path.write_text(self.REAL_BARE_GROUP_QUOTA_LINE + "\n", encoding="utf-8")
            premature_worker = {
                "provider": "gemini", "agent_id": "gemini", "run_id": "run-premature-quota",
                "mode": "antigravity", "identity": identity_a, "log_path": str(log_path),
            }
            premature_state: dict = {}
            with (mock.patch.object(supervisor, "console_log"),
                  mock.patch.object(supervisor, "write_activity_log"),
                  mock.patch.object(supervisor, "finalize_queue_event_record"),
                  mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None)):
                supervisor.finalize_terminal_worker_outcome(
                    config,
                    premature_state,
                    premature_worker,
                    supervisor.PREMATURE_EXIT_REASON,
                    allow_provider_pause=True,
                )
            premature_ev = json.loads(
                (Path(tmp) / "evidence" / "run-premature-quota.json").read_text(encoding="utf-8")
            )
            self.assertEqual(premature_ev["kind"], "quota/terminal")
            self.assertEqual(premature_ev["signal_source"], "group_quota_exhausted")
            self.assertIs(premature_ev["provider_pause_authorized"], True)
            premature_pause = premature_state["provider_pauses"]["pool:agy:account-a"]
            self.assertEqual(premature_pause["worker_run_id"], "run-premature-quota")
            self.assertEqual(premature_pause["evidence_ref"], premature_worker["last_evidence_ref"])
            self.assertEqual(premature_pause["signal_source"], "group_quota_exhausted")
            self.assertIs(premature_pause["provider_pause_authorized"], True)

    def test_unauthorized_citation_on_rotation_lane_neither_cools_nor_pauses(self):
        event = json.dumps({"event": "result", "result": {
            "status": "ERROR", "response": self.REAL_BARE_GROUP_QUOTA_LINE,
        }})
        signal = detect_failure_signal_in_lines([event], mode="antigravity")
        self.assertIsNotNone(signal)
        self.assertFalse(signal.provider_pause_authorized)

        with tempfile.TemporaryDirectory() as tmp:
            config = self._rotation_config(tmp)
            worker = {
                "provider": "gemini", "agent_id": "gemini", "pid": 12345,
                "run_id": "run-rot-unauth", "mode": "antigravity",
                "metadata": {"rotation_slot": "gemini"},
                "request_snapshot": {
                    "agent_id": "gemini", "provider": "gemini", "delivery_mode": "antigravity",
                    "message": "do the task",
                },
            }
            state: dict = {}
            with (mock.patch.object(supervisor, "console_log"),
                  mock.patch.object(supervisor, "terminate_worker_pid") as terminate,
                  mock.patch.object(supervisor, "write_activity_log"),
                  mock.patch.object(supervisor, "finalize_queue_event_record"),
                  mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None)):
                handled, changed = supervisor.handle_worker_failure_signal(
                    config, state, {}, worker, signal, current_mode="execution", live=False,
                )
            evidence = json.loads((Path(tmp) / "evidence" / "run-rot-unauth.json").read_text(encoding="utf-8"))
            self.assertEqual((handled, changed), (True, True))
            terminate.assert_not_called()
            self.assertEqual(state.get("provider_pauses", {}), {})
            cooldowns = load_rotation_cooldowns(config, "gemini")
            self.assertEqual(cooldowns["gemini_until"], 0.0)
            self.assertEqual(cooldowns["claude_until"], 0.0)
            self.assertEqual(worker["last_error_kind"], "terminal")
            self.assertEqual(evidence["kind"], "terminal")
            self.assertEqual(evidence["signal_source"], "antigravity_stream_result_error")
            self.assertIs(evidence["provider_pause_authorized"], False)
            rotation = supervisor.antigravity_rotation_config(config["providers"]["gemini"]["antigravity"])
            self.assertFalse(supervisor.is_agent_dispatch_paused(config, state, "gemini", provider_report={}))
            self.assertEqual(supervisor.select_rotation_model(config, "gemini", rotation)[0], "gemini")

    def test_missing_signal_source_is_unknown_and_never_authorized(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = self._rotation_config(tmp)
            worker = {"provider": "gemini", "agent_id": "gemini", "run_id": "run-missing-src"}

            # Legacy positional call without explicit classification/provenance fails closed.
            with self.assertRaises(TypeError):
                record_worker_evidence(config, worker, self.REAL_BARE_GROUP_QUOTA_LINE)

            for blank_source in (None, ""):
                with self.subTest(blank_source=blank_source):
                    record_worker_evidence(
                        config,
                        worker,
                        self.REAL_BARE_GROUP_QUOTA_LINE,
                        failure_kind="terminal",
                        signal_source=blank_source,
                        provider_pause_authorized=True,
                    )
                    ev = json.loads((Path(tmp) / "evidence" / "run-missing-src.json").read_text(encoding="utf-8"))
                    self.assertEqual(ev["signal_source"], UNKNOWN_PROVENANCE)
                    self.assertIs(ev["provider_pause_authorized"], False)

            for live in (True, False):
                for use_rotation in (False, True):
                    with self.subTest(live=live, use_rotation=use_rotation):
                        case_config = config if use_rotation else {
                            "paths": {"evidence_dir": str(Path(tmp) / "evidence")},
                            "agents": {"gemini": {"provider": "gemini"}},
                        }
                        run_id = f"run-src-missing-{int(live)}-{int(use_rotation)}"
                        case_worker = {
                            "provider": "gemini", "agent_id": "gemini", "pid": 12345,
                            "run_id": run_id, "mode": "antigravity",
                            "metadata": {"rotation_slot": "gemini"},
                        }
                        state: dict = {}
                        blank_signal = WorkerFailureSignal(self.REAL_BARE_GROUP_QUOTA_LINE, "", True)
                        with (mock.patch.object(supervisor, "console_log"),
                              mock.patch.object(supervisor, "terminate_worker_pid") as terminate,
                              mock.patch.object(supervisor, "write_activity_log"),
                              mock.patch.object(supervisor, "finalize_queue_event_record"),
                              mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None)):
                            handled, changed = supervisor.handle_worker_failure_signal(
                                case_config, state, {}, case_worker, blank_signal,
                                current_mode="execution", live=live,
                            )
                        terminate.assert_not_called()
                        self.assertEqual(state.get("provider_pauses", {}), {})
                        self.assertFalse(supervisor.is_agent_dispatch_paused(
                            case_config, state, "gemini", provider_report={}
                        ))
                        if live:
                            self.assertEqual((handled, changed), (False, False))
                        else:
                            self.assertEqual((handled, changed), (True, True))
                            ev = json.loads((Path(tmp) / "evidence" / f"{run_id}.json").read_text(encoding="utf-8"))
                            self.assertEqual(case_worker["last_error_kind"], "terminal")
                            self.assertEqual(ev["kind"], "terminal")
                            self.assertEqual(ev["signal_source"], UNKNOWN_PROVENANCE)
                            self.assertIs(ev["provider_pause_authorized"], False)
                        if use_rotation:
                            cooldowns = load_rotation_cooldowns(case_config, "gemini")
                            self.assertEqual(cooldowns["gemini_until"], 0.0)
                            self.assertEqual(cooldowns["claude_until"], 0.0)

            # Direct finalize_terminal_worker_outcome without signal_source fails closed.
            fin_worker = {"provider": "gemini", "agent_id": "gemini", "run_id": "run-fin-missing-src"}
            fin_state: dict = {}
            with (mock.patch.object(supervisor, "console_log"),
                  mock.patch.object(supervisor, "write_activity_log"),
                  mock.patch.object(supervisor, "finalize_queue_event_record"),
                  mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None)):
                supervisor.finalize_terminal_worker_outcome(
                    config, fin_state, fin_worker, self.REAL_BARE_GROUP_QUOTA_LINE,
                    allow_provider_pause=True, authorized=True, signal_source=None,
                )
            fin_ev = json.loads((Path(tmp) / "evidence" / "run-fin-missing-src.json").read_text(encoding="utf-8"))
            self.assertEqual(fin_state.get("provider_pauses", {}), {})
            self.assertEqual(fin_ev["kind"], "terminal")
            self.assertEqual(fin_ev["signal_source"], UNKNOWN_PROVENANCE)
            self.assertIs(fin_ev["provider_pause_authorized"], False)

    def test_legacy_records_read_as_unknown_without_mutation_or_backfill(self):
        with tempfile.TemporaryDirectory() as tmp:
            # 1) Legacy evidence file on disk
            ev_path = Path(tmp) / "legacy-run.json"
            legacy_ev_raw = json.dumps({
                "worker_run_id": "legacy-run",
                "kind": "terminal",
                "raw_message": "old failure",
            }, indent=2) + "\n"
            ev_path.write_text(legacy_ev_raw, encoding="utf-8")
            parsed_ev = read_worker_evidence(ev_path)
            self.assertEqual(parsed_ev["worker_run_id"], "legacy-run")
            self.assertEqual(parsed_ev["signal_source"], UNKNOWN_PROVENANCE)
            self.assertEqual(parsed_ev["provider_pause_authorized"], UNKNOWN_PROVENANCE)
            self.assertEqual(ev_path.read_text(encoding="utf-8"), legacy_ev_raw)

            # 2) Legacy provider_pauses entry in state
            legacy_entry = {
                "kind": "quota",
                "reason": "legacy pause",
                "paused_at": "2026-10-01T00:00:00Z",
                "resume_at": None,
                "schema": 3,
                "lane_id": "gemini",
            }
            snapshot = dict(legacy_entry)
            state = {"provider_pauses": {"gemini": legacy_entry}}
            records = supervisor.active_provider_pause_records(state)
            self.assertEqual(len(records), 1)
            self.assertEqual(records[0]["worker_run_id"], UNKNOWN_PROVENANCE)
            self.assertEqual(records[0]["evidence_ref"], UNKNOWN_PROVENANCE)
            self.assertEqual(records[0]["signal_source"], UNKNOWN_PROVENANCE)
            self.assertEqual(records[0]["provider_pause_authorized"], UNKNOWN_PROVENANCE)
            self.assertEqual(state["provider_pauses"]["gemini"], snapshot)

            # 3) Legacy antigravity-rotation.json on disk
            rot_path = Path(tmp) / "antigravity-rotation.json"
            legacy_rot_raw = json.dumps({"gemini": {"gemini_until": 1899999999.0}}) + "\n"
            rot_path.write_text(legacy_rot_raw, encoding="utf-8")
            rot_config = {"paths": {"antigravity_rotation": str(rot_path)}}
            rot_prov = supervisor.read_rotation_cooldown_provenance(rot_config, "gemini", "gemini")
            self.assertEqual(rot_prov["until"], 1899999999.0)
            self.assertEqual(rot_prov["worker_run_id"], UNKNOWN_PROVENANCE)
            self.assertEqual(rot_prov["evidence_ref"], UNKNOWN_PROVENANCE)
            self.assertEqual(rot_prov["signal_source"], UNKNOWN_PROVENANCE)
            self.assertEqual(rot_prov["provider_pause_authorized"], UNKNOWN_PROVENANCE)
            self.assertEqual(rot_path.read_text(encoding="utf-8"), legacy_rot_raw)

            # 4) Legacy antigravity_rotation_paused activity record
            legacy_activity = {
                "type": "antigravity_rotation_paused",
                "provider": "gemini",
                "message": "old dual pool pause",
            }
            activity_snapshot = dict(legacy_activity)
            activity_prov = read_record_provenance(legacy_activity)
            self.assertEqual(activity_prov["worker_run_id"], UNKNOWN_PROVENANCE)
            self.assertEqual(activity_prov["evidence_ref"], UNKNOWN_PROVENANCE)
            self.assertEqual(activity_prov["signal_source"], UNKNOWN_PROVENANCE)
            self.assertEqual(activity_prov["provider_pause_authorized"], UNKNOWN_PROVENANCE)
            self.assertEqual(legacy_activity, activity_snapshot)

    def test_codex_startup_and_retry_callers_persist_explicit_provenance(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = {
                "paths": {"evidence_dir": str(Path(tmp) / "evidence")},
                "agents": {
                    "codex": {"provider": "codex"},
                    "gemini": {"provider": "gemini"},
                },
                "worker_retry": {
                    "max_attempts": 1,
                    "backoff_schedule_seconds": [60],
                    "jitter_seconds": 0,
                    "fallback_mode": "none",
                    "transient_error_patterns": ["429", "resource_exhausted"],
                },
            }
            # codex_startup path
            codex_worker = {
                "provider": "codex", "agent_id": "codex", "run_id": "run-codex-startup",
                "queue_event_id": "evt-codex", "mode": "codex",
                "metadata": {"codex_version": "0.177.4", "codex_model": "gpt-test"},
            }
            codex_signal = WorkerFailureSignal("rejected a CLI option or configuration field", "codex_startup", False)
            with (mock.patch.object(supervisor, "note_startup_failure"),
                  mock.patch.object(supervisor, "_return_codex_event_to_queue"),
                  mock.patch.object(supervisor, "write_activity_log")):
                handled, changed = supervisor.handle_worker_failure_signal(
                    config, {}, {}, codex_worker, codex_signal, current_mode="execution", live=False,
                )
            self.assertEqual((handled, changed), (True, True))
            codex_ev = json.loads((Path(tmp) / "evidence" / "run-codex-startup.json").read_text(encoding="utf-8"))
            self.assertEqual(codex_ev["kind"], "codex_startup")
            self.assertEqual(codex_ev["signal_source"], "codex_startup")
            self.assertIs(codex_ev["provider_pause_authorized"], False)

            # maybe_trigger_retry_or_fallback with explicit source
            retry_worker = {
                "provider": "gemini", "agent_id": "gemini", "run_id": "run-retry-explicit",
                "task_id": "T-RETRY", "retry_count": 0, "queue_event_id": "evt-retry",
            }
            with (mock.patch.object(supervisor, "request_for_worker", return_value={"task_id": "T-RETRY"}),
                  mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None),
                  mock.patch.object(supervisor, "write_activity_log")):
                supervisor.maybe_trigger_retry_or_fallback(
                    config, {}, {}, retry_worker, "status: 429 RESOURCE_EXHAUSTED",
                    authorized=True, signal_source="raw_process_line",
                )
            retry_ev = json.loads((Path(tmp) / "evidence" / "run-retry-explicit.json").read_text(encoding="utf-8"))
            self.assertEqual(retry_ev["kind"], "capacity/429")
            self.assertEqual(retry_ev["signal_source"], "raw_process_line")
            self.assertIs(retry_ev["provider_pause_authorized"], True)

            # maybe_trigger_retry_or_fallback with omitted source fails closed to unknown/False
            retry_unknown_worker = {
                "provider": "gemini", "agent_id": "gemini", "run_id": "run-retry-unknown",
                "task_id": "T-RETRY-U", "retry_count": 0, "queue_event_id": "evt-retry-u",
            }
            with (mock.patch.object(supervisor, "request_for_worker", return_value={"task_id": "T-RETRY-U"}),
                  mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None),
                  mock.patch.object(supervisor, "write_activity_log")):
                supervisor.maybe_trigger_retry_or_fallback(
                    config, {}, {}, retry_unknown_worker, self.REAL_BARE_GROUP_QUOTA_LINE,
                )
            retry_unknown_ev = json.loads(
                (Path(tmp) / "evidence" / "run-retry-unknown.json").read_text(encoding="utf-8")
            )
            self.assertEqual(retry_unknown_ev["kind"], "terminal")
            self.assertEqual(retry_unknown_ev["signal_source"], UNKNOWN_PROVENANCE)
            self.assertIs(retry_unknown_ev["provider_pause_authorized"], False)

    def _reassignment_config(self, tmp: str, *, extra: dict | None = None) -> dict:
        config = {
            "paths": {"evidence_dir": str(Path(tmp) / "evidence")},
            "agents": {
                "gemini": {"provider": "gemini", "display_name": "Gemini"},
                "codex": {"provider": "codex", "display_name": "Codex"},
                "claude": {"provider": "claude", "display_name": "Claude"},
            },
            "chair_review": {"enabled": False},
            "worker_reassignment": {
                "enabled": True,
                "reassign_on_terminal_failure": True,
                "eligible_statuses": ["todo", "in_progress", "review"],
                "owner_fallbacks": {"Gemini": ["Codex"]},
                "reviewer_fallbacks": {"Gemini": ["Codex"]},
            },
        }
        if extra:
            config.update(extra)
        return config

    def test_normal_quota_pause_reassignment_persists_evidence_and_pause_provenance(self):
        with tempfile.TemporaryDirectory() as tmp:
            config = self._reassignment_config(tmp)
            task = {"id": "T1", "status": "in_progress", "owner": "Gemini", "reviewer": "Claude"}
            worker = {
                "provider": "gemini",
                "agent_id": "gemini",
                "pid": 1,
                "run_id": "run-reassigned-quota",
                "task_id": "T1",
                "mode": "antigravity",
                "queue_event_id": "evt-rq",
                "request_snapshot": {
                    "reason": "owned_in_progress_dispatch",
                    "metadata": {"dispatch_role": "owner"},
                },
            }
            signal = detect_failure_signal_in_lines([self.REAL_BARE_GROUP_QUOTA_LINE], mode="antigravity")
            self.assertIsNotNone(signal)
            state: dict = {}
            before = datetime.now(timezone.utc).timestamp()
            with (mock.patch.object(supervisor, "console_log"),
                  mock.patch.object(supervisor, "terminate_worker_pid"),
                  mock.patch.object(supervisor, "write_activity_log"),
                  mock.patch.object(supervisor, "finalize_queue_event_record"),
                  mock.patch.object(supervisor, "load_status", return_value={"tasks": [task]}),
                  mock.patch.object(
                      supervisor,
                      "first_viable_agent",
                      side_effect=lambda _c, cand, **k: next(
                          (x for x in cand if x not in k.get("exclude", set())), None
                      ),
                  ),
                  mock.patch.object(
                      supervisor, "persist_task_reassignment", return_value=True
                  ) as persist_mock):
                handled, changed = supervisor.handle_worker_failure_signal(
                    config, state, {}, worker, signal, current_mode="execution", live=False,
                )

            self.assertEqual((handled, changed), (True, True))
            self.assertEqual(worker["status"], "reassigned")
            self.assertEqual(worker["reassigned_to"], "Codex")
            persist_mock.assert_called_once()
            self.assertEqual(persist_mock.call_args.kwargs["task_id"], "T1")
            self.assertEqual(persist_mock.call_args.kwargs["new_owner"], "Codex")
            self.assertEqual(persist_mock.call_args.kwargs["new_reviewer"], "Claude")

            evidence_file = Path(tmp) / "evidence" / "run-reassigned-quota.json"
            self.assertTrue(evidence_file.exists(), "reassigned quota pause must write evidence file")
            evidence = json.loads(evidence_file.read_text(encoding="utf-8"))
            self.assertEqual(evidence["worker_run_id"], "run-reassigned-quota")
            self.assertEqual(evidence["kind"], "quota/terminal")
            self.assertEqual(evidence["signal_source"], "group_quota_exhausted")
            self.assertIs(evidence["provider_pause_authorized"], True)

            self.assertEqual(worker["last_error_kind"], "quota/terminal")
            self.assertEqual(worker["last_error_summary"], evidence["summary"])
            self.assertTrue(worker["last_evidence_ref"])
            self.assertTrue(worker["last_evidence_ref"].endswith("run-reassigned-quota.json"))

            pause = state["provider_pauses"]["gemini"]
            self.assertEqual(pause["kind"], "quota")
            self.assertEqual(pause["resume_at_source"], "reset_seconds")
            self.assertGreaterEqual(pause["resume_at"], before + 14400 - 2)
            self.assertEqual(pause["worker_run_id"], "run-reassigned-quota")
            self.assertEqual(pause["evidence_ref"], worker["last_evidence_ref"])
            self.assertEqual(pause["signal_source"], "group_quota_exhausted")
            self.assertIs(pause["provider_pause_authorized"], True)

            active = supervisor.active_provider_pause_records(state)
            self.assertEqual(len(active), 1)
            self.assertEqual(active[0]["worker_run_id"], "run-reassigned-quota")
            self.assertEqual(active[0]["evidence_ref"], worker["last_evidence_ref"])

            self.assertTrue(supervisor.is_agent_dispatch_paused(config, state, "gemini", provider_report={}))
            self.assertFalse(supervisor.is_agent_dispatch_paused(config, state, "codex", provider_report={}))

    def test_reassigned_auth_capacity_and_unauthorized_paths_correlate_evidence_and_pauses(self):
        cases = [
            (
                "auth",
                json.dumps({"event": "result", "result": {
                    "status": "ERROR",
                    "error": "Failed to authenticate. API Error: 401 Invalid authentication credentials",
                }}),
                None,
                "auth",
                "antigravity_stream_result_error",
                True,
                "auth",
            ),
            (
                "capacity",
                json.dumps({"event": "result", "result": {
                    "status": "ERROR",
                    "error": "status: 429 RESOURCE_EXHAUSTED No capacity available",
                }}),
                {"worker_retry": {"enabled": False, "capacity_pause_seconds": 300}},
                "capacity/429",
                "antigravity_stream_result_error",
                True,
                "capacity",
            ),
            (
                "unauthorized_citation",
                json.dumps({"event": "result", "result": {
                    "status": "ERROR",
                    "response": self.REAL_BARE_GROUP_QUOTA_LINE,
                }}),
                None,
                "terminal",
                "antigravity_stream_result_error",
                False,
                None,
            ),
        ]
        for (
            name,
            line,
            extra_config,
            expected_kind,
            expected_source,
            expected_auth,
            expected_pause_kind,
        ) in cases:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as tmp:
                config = self._reassignment_config(tmp, extra=extra_config)
                task = {"id": "T1", "status": "in_progress", "owner": "Gemini", "reviewer": "Claude"}
                run_id = f"run-reassigned-{name}"
                worker = {
                    "provider": "gemini",
                    "agent_id": "gemini",
                    "pid": 1,
                    "run_id": run_id,
                    "task_id": "T1",
                    "mode": "antigravity",
                    "queue_event_id": f"evt-{name}",
                    "request_snapshot": {
                        "reason": "owned_in_progress_dispatch",
                        "metadata": {"dispatch_role": "owner"},
                    },
                }
                signal = detect_failure_signal_in_lines([line], mode="antigravity")
                self.assertIsNotNone(signal)
                state: dict = {}
                before = datetime.now(timezone.utc).timestamp()
                with (mock.patch.object(supervisor, "console_log"),
                      mock.patch.object(supervisor, "terminate_worker_pid"),
                      mock.patch.object(supervisor, "write_activity_log"),
                      mock.patch.object(supervisor, "finalize_queue_event_record"),
                      mock.patch.object(supervisor, "load_status", return_value={"tasks": [task]}),
                      mock.patch.object(
                          supervisor,
                          "first_viable_agent",
                          side_effect=lambda _c, cand, **k: next(
                              (x for x in cand if x not in k.get("exclude", set())), None
                          ),
                      ),
                      mock.patch.object(supervisor, "persist_task_reassignment", return_value=True)):
                    handled, changed = supervisor.handle_worker_failure_signal(
                        config, state, {}, worker, signal, current_mode="execution", live=False,
                    )

                self.assertEqual((handled, changed), (True, True))
                self.assertEqual(worker["status"], "reassigned")
                self.assertEqual(worker["reassigned_to"], "Codex")
                self.assertEqual(worker["last_error_kind"], expected_kind)

                evidence_file = Path(tmp) / "evidence" / f"{run_id}.json"
                self.assertTrue(evidence_file.exists(), f"{name} reassignment must write evidence file")
                evidence = json.loads(evidence_file.read_text(encoding="utf-8"))
                self.assertEqual(evidence["kind"], expected_kind)
                self.assertEqual(evidence["worker_run_id"], run_id)
                self.assertEqual(evidence["signal_source"], expected_source)
                self.assertIs(evidence["provider_pause_authorized"], expected_auth)
                self.assertEqual(worker["last_error_summary"], evidence["summary"])
                self.assertTrue(worker["last_evidence_ref"])

                if expected_pause_kind is None:
                    self.assertEqual(state.get("provider_pauses", {}), {})
                else:
                    pause = state["provider_pauses"]["gemini"]
                    self.assertEqual(pause["kind"], expected_pause_kind)
                    if expected_pause_kind == "auth":
                        self.assertIsNone(pause["resume_at"])
                    else:
                        self.assertEqual(pause["resume_at_source"], "reset_seconds")
                        self.assertGreaterEqual(pause["resume_at"], before + 300 - 2)
                    self.assertEqual(pause["worker_run_id"], run_id)
                    self.assertEqual(pause["evidence_ref"], worker["last_evidence_ref"])
                    self.assertEqual(pause["signal_source"], expected_source)
                    self.assertIs(pause["provider_pause_authorized"], expected_auth)
