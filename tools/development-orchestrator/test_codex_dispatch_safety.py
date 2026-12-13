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
import provider_permissions
from adapters import codex
from control_plane.runtime import supervisor_runtime as runtime


class DispatchSafetyTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.config = {
            "paths": {"status_file": str(self.root / "ai-status.json"),
                      "event_queue": str(self.root / "queue.jsonl"),
                      "state_file": str(self.root / "state.json"),
                      "provider_capabilities": str(self.root / "providers.json")},
            "supervisor": {"auto_refresh_provider_capabilities": False,
                           "provider_capabilities_refresh_interval_seconds": 300},
            "agents": {key: {"provider": key, "adapter": "codex", "display_name": key.capitalize()}
                       for key in ("codex", "codex2")},
            "providers": {key: {"delivery_mode": "codex", "codex": {"model": "old", "config_home": str(self.root)}}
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

    def _mock_launch_io(self):
        self.enterContext(mock.patch.dict(codex._PREFLIGHT, clear=True))
        self.enterContext(mock.patch.object(runtime, "ensure_task_brief"))
        self.enterContext(mock.patch.object(runtime, "ensure_execution_workspace",
                                            return_value=(self.root, None, None, "test")))
        self.enterContext(mock.patch.object(runtime, "record_worker_evidence", return_value="evidence"))
        self.enterContext(mock.patch.object(runtime, "write_activity_log"))
        self.enterContext(mock.patch.object(runtime, "console_log"))
        self.enterContext(mock.patch.object(codex, "command_exists", return_value="/opt/codex"))
        self.enterContext(mock.patch.object(codex.subprocess, "run", side_effect=[
            mock.Mock(stdout="codex-cli 0.177.4"),
            mock.Mock(stdout='{"models":[{"slug":"old"},{"slug":"new"}]}'),
        ] * 2))
        self.enterContext(mock.patch.object(codex, "worker_result_path", return_value=self.root / "result"))
        self.enterContext(mock.patch.object(codex, "runtime_log_path", return_value=self.root / "log"))
        return self.enterContext(mock.patch.object(codex, "spawn_background_process",
                                                   return_value=(mock.Mock(pid=42), None)))

    def _reload_primary(self):
        self.local.write_text('{"providers":{"codex":{"codex":{"model":"new"}}}}')
        self.assertIs(self.reload.poll(self.config), self.config)
        updated = self.reload.poll(self.config)
        self.assertEqual(updated["providers"]["codex"]["codex"]["model"], "new")
        return updated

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

    def _check_quota_after_reload(self, shared_scope):
        self._mock_launch_io()
        self.enterContext(mock.patch.object(provider_permissions, "command_exists", return_value="/opt/codex"))
        self.enterContext(mock.patch.object(provider_permissions, "_codex_auth_ready", return_value=True))
        (self.root / "auth.json").write_text('{"tokens":{"account_id":"same-login"}}')
        self.config["ready_dispatcher"] = {"max_tasks_per_agent": 2}
        if shared_scope:
            for provider in self.config["providers"].values():
                provider["codex"]["quota_scope"] = "shared"
        self.base.write_text(json.dumps(self.config))
        self.reload = runtime.ModelReload(str(self.base))
        state = {}

        def launch(config, report, job):
            runtime.enqueue_event(config, {"event_id": job, "target_agent": "codex",
                                           "message": "work", "context_files": ["x"]})
            runtime.process_queue(config, state, report)
            return state["workers"][runtime.queue_status(state, job)["run_id"]]

        cached = runtime.build_provider_capabilities(self.config)
        runtime.write_provider_capabilities(self.config, report=cached)
        old_worker = launch(self.config, cached, "first")
        old_identity = old_worker["identity"].copy()
        self.assertTrue(old_identity["quota_pool"])
        updated = self._reload_primary()
        report = runtime.load_provider_report(updated)
        old_pause = {}
        runtime.pause_provider(old_pause, "codex", "previous quota", kind="quota", identity=old_identity)
        with self.subTest(source="existing pause"):
            self.assertEqual(runtime.is_agent_dispatch_paused(updated, old_pause, "codex",
                                                             provider_report=report), shared_scope)
            self.assertTrue(runtime.is_agent_dispatch_paused(updated, old_pause, "codex2",
                                                            provider_report=report))
        new_worker = launch(updated, report, "second")
        self.assertEqual(new_worker["metadata"]["codex_model"], "new")
        runtime.pause_provider(state, "codex", "quota exceeded", kind="quota", identity=new_worker["identity"])
        fresh = runtime.build_provider_capabilities(updated)
        runtime.write_provider_capabilities(updated, report=fresh)
        for source, capabilities in (("cached", report), ("refreshed", runtime.load_provider_report(updated))):
            with self.subTest(source=source):
                paused = [runtime.is_agent_dispatch_paused(updated, state, lane, provider_report=capabilities)
                          for lane in ("codex", "codex2")]
                self.assertEqual(paused, [True, shared_scope])
                self.assertEqual(capabilities["providers"]["codex"]["selected_model"], "new")
        self.assertEqual(new_worker["identity"], fresh["providers"]["codex"]["identity"])
        self.assertEqual(old_worker["identity"], old_identity)
        self.assertEqual(old_worker["metadata"]["codex_model"], "old")
        self.assertEqual(fresh["providers"]["codex2"]["identity"], old_identity)

    def test_reloaded_model_invalidates_cache_only_once(self):
        self._mock_launch_io()
        self.enterContext(mock.patch.object(provider_permissions, "command_exists", return_value="/opt/codex"))
        self.enterContext(mock.patch.object(provider_permissions, "_codex_auth_ready", return_value=True))
        runtime.write_provider_capabilities(self.config)
        updated = self._reload_primary()
        with mock.patch.object(runtime, "build_provider_capabilities", wraps=runtime.build_provider_capabilities) as build:
            runtime.load_provider_report(self.config)
            build.assert_not_called()
            first = runtime.load_provider_report(updated)
            second = runtime.load_provider_report(updated)
            self.assertEqual(first, second)
            build.assert_called_once_with(updated)

    def test_model_reload_corrects_unexpired_quota_pool_before_dispatch(self):
        self._check_quota_after_reload(shared_scope=False)

    def test_model_reload_preserves_explicit_quota_scope(self):
        self._check_quota_after_reload(shared_scope=True)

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

    def _startup_failure(self, *, sibling_status=None):
        self.spawn = self._mock_launch_io()
        self.task = {"id": "T", "owner": "Codex", "status": "in_progress"}
        self.enterContext(mock.patch.object(runtime, "load_status", return_value={"tasks": [self.task]}))
        event = {"event_id": "job", "target_agent": "codex", "task_id": "T", "message": "work",
                 "context_files": ["x"], "reason": "owned_in_progress_dispatch"}
        event["event_key"] = runtime.current_dispatch_event_key(self.config, event, {"T": self.task})
        self.assertTrue(event["event_key"])
        runtime.enqueue_event(self.config, event)
        state = runtime.load_runtime_state(self.config)
        runtime.process_queue(self.config, state, {})
        self.spawn.assert_called_once()
        self.spawn.reset_mock()
        worker = state["workers"][runtime.queue_status(state, "job")["run_id"]]
        if sibling_status:
            state["workers"]["other"] = dict(worker, run_id="other", status=sibling_status)
        Path(worker["log_path"]).write_text("Error: unknown configuration field `ask_for_approval` for -c/--config.\n")
        signal = runtime.detect_worker_failure_signal(worker)
        self.assertEqual(runtime.handle_worker_failure_signal(
            self.config, state, {}, worker, signal, current_mode="execution", live=False), (True, True))
        return state

    def _next_tick(self, config, state):
        runtime.reconcile_queue_records(config, state)
        runtime.prune_event_queue(config, state)
        runtime.save_runtime_state(config, state)
        state = runtime.load_runtime_state(config)
        runtime.reconcile_queue_records(config, state)
        runtime.prune_event_queue(config, state)
        return state

    def test_startup_failure_survives_reload_and_retries_original_event_once(self):
        state = self._startup_failure()
        retry_at = runtime.queue_status(state, "job")["next_retry_at"]
        state = self._next_tick(self.config, state)
        self.assertEqual([e["event_id"] for e in runtime.load_event_queue(self.config)], ["job"])
        record = runtime.queue_status(state, "job")
        self.assertEqual(record["next_retry_at"], retry_at)
        self.assertFalse(runtime.process_queue(self.config, state, {}))
        record["next_retry_at"] = "2000-01-01T00:00:00Z"
        runtime.process_queue(self.config, state, {})
        self.assertIn("codex_preflight:", record["blocked_reason"])
        self.spawn.assert_not_called()
        updated = self._reload_primary()
        state = self._next_tick(updated, state)
        runtime.queue_status(state, "job")["next_retry_at"] = "2000-01-01T00:00:00Z"
        runtime.process_queue(updated, state, {})
        state = self._next_tick(updated, state)
        runtime.process_queue(updated, state, {})
        self.spawn.assert_called_once()
        record = runtime.queue_status(state, "job")
        self.assertEqual((record["status"], record["attempt_count"]), ("started", 2))
        worker = state["workers"][record["run_id"]]
        self.assertEqual((worker["queue_event_id"], worker["metadata"]["codex_model"]), ("job", "new"))

    def test_startup_retry_survives_resource_deferral(self):
        state = self._startup_failure()
        record = runtime.queue_status(state, "job")
        record["next_retry_at"] = "2000-01-01T00:00:00Z"
        state["resource_guard"]["memory_pressure_some_avg10"] = 90
        runtime.process_queue(self.config, state, {})
        self.assertTrue(record["blocked_reason"].startswith("resource_admission:"))
        state = self._next_tick(self.config, state)
        self.assertIn("job", state["queue"]["events"])
        self.assertEqual(state["queue"]["events"]["job"]["status"], "waiting_capacity")
        self.spawn.assert_not_called()

    def test_startup_retry_survives_disk_deferral(self):
        state = self._startup_failure()
        record = runtime.queue_status(state, "job")
        record["next_retry_at"] = "2000-01-01T00:00:00Z"
        self.config["supervisor"]["disk_guard"] = {"enabled": True}
        state["disk_guard"]["dispatch_blocked"] = True
        runtime.process_queue(self.config, state, {})
        self.assertEqual(record["deferred_reason"], "disk_guard")
        state = self._next_tick(self.config, state)
        self.assertIn("job", state["queue"]["events"])
        self.assertEqual(state["queue"]["events"]["job"]["status"], "queued")
        self.spawn.assert_not_called()

    def test_startup_retry_prunes_stale_assignment(self):
        state = self._startup_failure()
        self.task["owner"] = "Codex2"
        state = self._next_tick(self.config, state)
        self.assertNotIn("job", state["queue"]["events"])
        self.assertEqual(runtime.load_event_queue(self.config), [])

    def test_startup_failure_with_retried_parent_keeps_queue_ownership(self):
        state = self._startup_failure(sibling_status="retried")
        state = self._next_tick(self.config, state)
        self.assertEqual(state["queue"]["events"]["job"]["status"], "waiting_capacity")
        self.assertEqual(state["workers"], {})

    def test_startup_failure_does_not_redispatch_over_active_sibling(self):
        state = self._startup_failure(sibling_status="running")
        state = self._next_tick(self.config, state)
        runtime.process_queue(self.config, state, {})
        self.assertEqual(runtime.queue_status(state, "job")["status"], "started")
        self.assertEqual(state["workers"]["other"]["queue_event_id"], "job")
        self.spawn.assert_not_called()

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

    def test_invalid_approval_value_cools_only_after_exit(self):
        log = self.root / "worker.log"
        log.write_text("error: invalid value 'on-failure' for '--ask-for-approval <APPROVAL_POLICY>'\n"
                       "  [possible values: on-request, never]\n")
        worker = {"mode": "codex", "log_path": str(log), "status": "running",
                  "metadata": {"codex_launch_key": "launch"}}
        signal = runtime.detect_worker_failure_signal(worker)
        self.assertIsNotNone(signal)
        self.assertEqual(signal.source, "codex_startup")
        self.assertIsNone(runtime.detect_worker_failure_signal(dict(worker, mode="claude_cli")))
        with (
            mock.patch.dict(codex._PREFLIGHT, clear=True),
            mock.patch.object(runtime, "record_worker_evidence"),
            mock.patch.object(runtime, "write_activity_log"),
        ):
            state = {"workers": {"run": worker}}
            for live in (True, False):
                runtime.handle_worker_failure_signal(self.config, state, {}, worker, signal,
                                                     current_mode="execution", live=live)
                self.assertEqual("launch" in codex._PREFLIGHT, not live)
                self.assertNotIn("provider_pauses", state)

    def test_quoted_startup_diagnostics_do_not_trigger_cooldown(self):
        log = self.root / "worker.log"
        worker = {"mode": "codex", "log_path": str(log)}
        rejection = '\n'.join([
            '{"type":"thread.started"}', '{"type":"turn.started"}',
            json.dumps({"type": "turn.failed", "error": {
                "message": "The 'old' model is not supported when using Codex with a ChatGPT account."}}),
        ])
        log.write_text("Reading additional input from stdin...\n" + rejection)
        self.assertEqual(runtime.detect_worker_failure_signal(worker).source, "codex_startup")
        invalid = "error: invalid value 'on-failure' for '--ask-for-approval <APPROVAL_POLICY>'"
        sandbox = "error: invalid value 'invalid' for '--sandbox <SANDBOX_MODE>'"
        log.write_text(sandbox)
        with self.subTest(native="sandbox"):
            self.assertIsNotNone(runtime.detect_worker_failure_signal(worker))
            self.assertEqual(runtime.detect_worker_failure_signal(worker).source, "codex_startup")
        for output in (rejection, invalid, sandbox):
            tool = json.dumps({"type": "item.completed", "item": {"type": "command_execution",
                                                                 "aggregated_output": output}})
            for text in ('exec\n/bin/bash -lc "cat old.log" in /repo\n succeeded in 0ms:\n' + output,
                         'tokens used\n' + output, "Here is the previous run:\n" + output,
                         tool, tool + "\n" + rejection, output + '\n{"type":"turn.completed"}'):
                with self.subTest(text=text):
                    log.write_text(text)
                    self.assertIsNone(runtime.detect_worker_failure_signal(worker))
        log.write_text("error: invalid value 'bad' for '--format <FORMAT>'")
        self.assertIsNone(runtime.detect_worker_failure_signal(worker))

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
