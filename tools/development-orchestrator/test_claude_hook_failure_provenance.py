"""Local Claude hook output is not authoritative provider failure evidence."""
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from control_plane.infra.worker_failure_detector import (
    detect_failure_signal_in_lines,
    detect_worker_failure_signal,
)


class ClaudeHookFailureProvenanceTests(unittest.TestCase):
    @staticmethod
    def hook_event(subtype="hook_response", *, exit_code=0):
        # Faithful redaction of the 2026-11-29 stream-json event: a successful
        # permission hook echoes the source-inspection command it allowed.
        output = json.dumps({
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "allow",
                "permissionDecisionReason": (
                    'Bash command classified as allow: grep -n '
                    '"AUTHENTICATION_ERROR\\|EXPO_TOKEN" '
                    'operations/verification/native-existing-builds/lookup.cjs'
                ),
            },
        })
        return {
            "type": "system",
            "subtype": subtype,
            "hook_id": "controlled-hook",
            "hook_name": "PreToolUse:Bash",
            "hook_event": "PreToolUse",
            "output": output,
            "stdout": output,
            "stderr": "",
            "exit_code": exit_code,
        }

    def test_local_hook_lifecycle_does_not_authorize_a_provider_pause(self):
        for subtype in ("hook_started", "hook_progress", "hook_response"):
            with self.subTest(subtype=subtype):
                self.assertIsNone(detect_failure_signal_in_lines([
                    json.dumps(self.hook_event(subtype)),
                ]))

    def test_failed_hook_credentials_are_not_model_provider_credentials(self):
        hook = self.hook_event(exit_code=2)
        hook["stderr"] = "API Error: 401 Invalid authentication credentials"
        self.assertIsNone(detect_failure_signal_in_lines([json.dumps(hook)]))

    def test_live_file_reader_ignores_hook_after_valid_assistant_events(self):
        events = [
            {"type": "assistant", "message": {"content": [
                {"type": "text", "text": "Inspecting the error classifier."},
            ]}},
            self.hook_event(),
            {"type": "user", "message": {"content": [
                {"type": "tool_result", "content": "42: AUTHENTICATION_ERROR"},
            ]}},
        ]
        with TemporaryDirectory() as tmp:
            log = Path(tmp) / "worker.jsonl"
            log.write_text("\n".join(json.dumps(row) for row in events) + "\n")
            self.assertIsNone(detect_worker_failure_signal({"log_path": str(log)}))

    def test_hook_does_not_mask_real_raw_failures_before_or_after_it(self):
        hook = json.dumps(self.hook_event())
        for error in (
            "API Error: 401 Invalid authentication credentials",
            "Error: Individual quota reached",
            "The selected model is at capacity",
        ):
            for lines in ([error, hook], [hook, error]):
                with self.subTest(error=error, lines=lines):
                    signal = detect_failure_signal_in_lines(lines)
                    self.assertIsNotNone(signal)
                    self.assertEqual(signal.reason, error)
                    self.assertEqual(signal.source, "raw_process_line")
                    self.assertTrue(signal.provider_pause_authorized)

    def test_hook_does_not_mask_native_provider_error_events(self):
        hook = json.dumps(self.hook_event())
        for event in (
            {"type": "error", "error": {"type": "authentication_error"}},
            {"type": "result", "is_error": True, "result": "API Error: 401 provider rejected credentials"},
            {"type": "rate_limit_event", "rate_limit_info": {"status": "rejected"}},
        ):
            expected = detect_failure_signal_in_lines([json.dumps(event)])
            self.assertIsNotNone(expected)
            self.assertTrue(expected.provider_pause_authorized)
            for lines in ([json.dumps(event), hook], [hook, json.dumps(event)]):
                with self.subTest(event=event, lines=lines):
                    self.assertEqual(detect_failure_signal_in_lines(lines), expected)

    def test_unknown_system_subtypes_keep_existing_error_detection(self):
        for subtype in ("api_error", "future_provider_error", None, ["hook_response"], {"name": "hook_response"}):
            with self.subTest(subtype=subtype):
                signal = detect_failure_signal_in_lines([json.dumps({
                    "type": "system", "subtype": subtype,
                    "error": {"type": "authentication_error"},
                })])
                self.assertIsNotNone(signal)
                self.assertTrue(signal.provider_pause_authorized)


if __name__ == "__main__":
    unittest.main()
