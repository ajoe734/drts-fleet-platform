"""Regression cases for Codex dispatch and between-tick configuration changes."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import common
from adapters import codex
from control_plane.runtime import supervisor_runtime as runtime


class DispatchSafetyTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.config = {
            "paths": {"status_file": str(self.root / "ai-status.json")},
            "agents": {"codex": {"provider": "codex", "adapter": "codex"}},
            "providers": {key: {"delivery_mode": "codex", "codex": {"model": "old"}}
                          for key in ("codex", "codex2")},
        }
        self.base = self.root / "config.json"
        self.base.write_text(json.dumps(self.config))
        self.local = self.root / "config.local.json"
        self.local.write_text("{}")
        for module in (common, runtime):
            patch = mock.patch.object(module, "LOCAL_CONFIG_PATH", self.local)
            patch.start()
            self.addCleanup(patch.stop)
        self.reload = runtime.ModelReload(str(self.base))

    def test_stable_model_changes_are_atomic_only_for_new_dispatch(self):
        self.local.write_text('{"providers":{"codex":{"codex":{"model":"new"}},'
                              '"codex2":{"codex":{"model":"missing"}}}}')
        ok = ("cli", "key", "1.2.3", "")
        blocked = ("cli", "key", "1.2.3", "codex_preflight: model missing")
        with (
            mock.patch.object(runtime, "preflight", side_effect=[ok, blocked, ok, ok]) as probe,
            mock.patch.object(runtime, "console_log") as log,
        ):
            self.assertIs(self.reload.poll(self.config), self.config)
            probe.assert_not_called()
            self.assertIs(self.reload.poll(self.config), self.config)
            self.assertIs(self.reload.poll(self.config), self.config)
            self.assertEqual(probe.call_count, 2)
            log.assert_called_once()
            self.local.write_text(self.local.read_text().replace("missing", "fixed"))
            self.assertIs(self.reload.poll(self.config), self.config)
            updated = self.reload.poll(self.config)
            self.assertEqual(updated["providers"]["codex"]["codex"]["model"], "new")
            self.assertEqual(updated["providers"]["codex2"]["codex"]["model"], "fixed")
            self.assertEqual(self.config["providers"]["codex"]["codex"]["model"], "old")
            self.assertIs(self.reload.poll(updated), updated)
            self.assertEqual(probe.call_count, 4)

    def test_invalid_or_privileged_changes_preserve_last_good_snapshot(self):
        with (
            mock.patch.object(runtime, "preflight") as probe,
            mock.patch.object(runtime, "console_log"),
        ):
            for value in ("", "{", "[]", '{"providers":{"codex":{"codex":{"model":"new"}}}} {}',
                          '{"providers":{"codex":{"codex":{"cli":"/untrusted","model":"new"}}}}',
                          '{"providers":{"codex":{"codex":{"config_home":"/other"}}}}',
                          '{"paths":{"status_file":"/other"}}', '{"providers":null}', None):
                if value is None:
                    self.local.unlink()
                else:
                    self.local.write_text(value)
                self.assertIs(self.reload.poll(self.config), self.config)
                self.assertIs(self.reload.poll(self.config), self.config)
            probe.assert_not_called()

    def test_real_queue_rechecks_same_event_and_launches_once_after_model_fix(self):
        state = {"workers": {}, "queue": {"events": {}}}
        event = {"event_id": "job", "target_agent": "codex", "message": "work", "context_files": ["x"]}
        catalog = [mock.Mock(stdout="codex-cli 0.177.4"), mock.Mock(stdout='{"models":[{"slug":"new"}]}')]
        with (
            mock.patch.dict(codex._PREFLIGHT, clear=True),
            mock.patch.object(runtime, "load_status", return_value={"tasks": []}),
            mock.patch.object(runtime, "load_event_queue", return_value=[event]),
            mock.patch.object(runtime, "stale_dispatch_skip_message", return_value=None),
            mock.patch.object(runtime, "ensure_execution_workspace", return_value=(self.root, None, None, "test")),
            mock.patch.object(runtime, "write_activity_log") as activity,
            mock.patch.object(codex, "command_exists", return_value="/opt/codex"),
            mock.patch.object(codex.subprocess, "run", side_effect=catalog * 2) as probe,
            mock.patch.object(codex, "worker_result_path", return_value=self.root / "result"),
            mock.patch.object(codex, "runtime_log_path", return_value=self.root / "log"),
            mock.patch.object(codex, "spawn_background_process", return_value=(mock.Mock(pid=42), None)) as spawn,
        ):
            runtime.process_queue(self.config, state, {})
            record = runtime.queue_status(state, "job")
            self.assertIn("does not list", record["blocked_reason"])
            self.assertEqual(record.get("attempt_count", 0), 0)
            self.assertFalse(state["workers"])
            record.pop("next_retry_at")
            runtime.process_queue(self.config, state, {})
            spawn.assert_not_called()
            activity.assert_called_once()
            self.assertEqual(probe.call_count, 2)
            self.local.write_text('{"providers":{"codex":{"codex":{"model":"new"}}}}')
            self.reload.poll(self.config)
            updated = self.reload.poll(self.config)
            record.pop("next_retry_at")
            runtime.process_queue(updated, state, {})
            runtime.process_queue(updated, state, {})
            spawn.assert_called_once()
            self.assertEqual(record["status"], "started")
            self.assertEqual(record["attempt_count"], 1)
            self.assertNotIn("blocked_reason", record)
            self.assertEqual(state["workers"][record["run_id"]]["metadata"]["codex_model"], "new")
            self.assertEqual(probe.call_count, 4)

    def test_terminal_startup_failure_defers_original_event_without_account_pause(self):
        log = self.root / "worker.log"
        log.write_text("Error: unknown configuration field " + chr(96) + "ask_for_approval" + chr(96) + " for -c/--config.\n")
        worker = {"mode": "codex", "provider": "codex", "run_id": "run", "status": "running",
                  "queue_event_id": "job", "log_path": str(log),
                  "metadata": {"codex_launch_key": "key", "codex_version": "0.177.4"}}
        state = {"workers": {"run": worker}, "queue": {"events": {"job": {"run_id": "run"}}}}
        signal = runtime.detect_worker_failure_signal(worker)
        self.assertEqual(signal.source, "codex_startup")
        with (
            mock.patch.dict(codex._PREFLIGHT, clear=True),
            mock.patch.object(runtime, "record_worker_evidence", return_value="evidence"),
            mock.patch.object(runtime, "write_activity_log"),
        ):
            for live in (True, False):
                handled, changed = runtime.handle_worker_failure_signal(
                    self.config, state, {}, worker, signal, current_mode="execution", live=live)
                self.assertEqual((handled, changed), (not live, not live))
            self.assertIn("key", codex._PREFLIGHT)
            self.assertNotIn("provider_pauses", state)
            self.assertEqual(worker["status"], "interrupted")
            runtime.reconcile_queue_records(self.config, state)
            self.assertEqual(runtime.queue_status(state, "job")["status"], "waiting_capacity")

    def test_only_native_first_turn_model_rejection_is_authoritative(self):
        log = self.root / "worker.log"
        worker = {"mode": "codex", "log_path": str(log)}
        message = "The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account."
        error = json.dumps({"type": "turn.failed", "error": {"message": message}})
        warning = json.dumps({"type": "item.completed", "item": {"type": "error", "message": message}})
        tool = json.dumps({"type": "item.completed", "item": {"type": "command_execution", "output": error}})
        for text in (warning, tool, tool + "\n" + error, error + '\n{"type":"turn.completed"}'):
            log.write_text(text)
            self.assertIsNone(runtime.detect_worker_failure_signal(worker))
        log.write_text(warning + '\n{"type":"turn.started"}\n' + error)
        self.assertEqual(runtime.detect_worker_failure_signal(worker).source, "codex_startup")
        self.assertIsNone(runtime.detect_worker_failure_signal(dict(worker, mode="claude_cli")))

    def test_command_summary_recognizes_absolute_cli_with_policy(self):
        prompt = "message" * 100
        summary = runtime.summarize_command_for_activity_log(
            ["/opt/codex", "--ask-for-approval", "on-request", "exec", prompt])
        self.assertEqual(summary["prompt_chars"], len(prompt))
        self.assertNotIn(prompt, summary["args_preview"])
