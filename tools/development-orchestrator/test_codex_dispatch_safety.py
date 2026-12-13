"""Regression cases for Codex dispatch and between-tick configuration changes."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import common
import provider_permissions
import watch_events
from adapters import codex
from control_plane.infra import approval_repo
from control_plane.runtime import supervisor_runtime as runtime
from control_plane.tests.acceptance_review_routing.fixtures import requested_task


TIMEOUT_LOG = '{"type":"turn.failed","error":{"message":"reason: timed out"}}'
STARTUP_LOG = "Error: unknown configuration field `ask_for_approval` for -c/--config."
ONE_RETRY = {"max_attempts": 1, "jitter_seconds": 0, "backoff_schedule_seconds": [5]}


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

    def _mock_launch_io(self, models=("old", "new")):
        self.enterContext(mock.patch.dict(codex._PREFLIGHT, clear=True))
        self.enterContext(mock.patch.object(runtime, "ensure_task_brief"))
        self.enterContext(mock.patch.object(runtime, "ensure_execution_workspace",
                                            return_value=(self.root, None, None, "test")))
        self.enterContext(mock.patch.object(runtime, "record_worker_evidence", return_value="evidence"))
        self.activity = self.enterContext(mock.patch.object(runtime, "write_activity_log"))
        self.enterContext(mock.patch.object(runtime, "console_log"))
        self.enterContext(mock.patch.object(codex, "command_exists", return_value="/opt/codex"))

        def probe(command, **kwargs):
            if command == ["/opt/codex", "--version"]:
                return mock.Mock(stdout="codex-cli 0.177.4")
            self.assertEqual(command, ["/opt/codex", "debug", "models"])
            return mock.Mock(stdout=json.dumps({"models": [{"slug": model} for model in models]}))

        self.probe = self.enterContext(mock.patch.object(codex.subprocess, "run", side_effect=probe))
        self.enterContext(mock.patch.object(codex, "worker_result_path", return_value=self.root / "result"))
        self.enterContext(mock.patch.object(codex, "runtime_log_path", return_value=self.root / "log"))
        self.spawn = self.enterContext(mock.patch.object(
            codex, "spawn_background_process", return_value=(mock.Mock(pid=42), None)))

    def _reload_primary(self, *, secondary=None):
        providers = {"codex": {"codex": {"model": "new"}}}
        if secondary:
            providers["codex2"] = {"codex": {"model": secondary}}
        self.local.write_text(json.dumps({"providers": providers}))
        self.assertIs(self.reload.poll(self.config), self.config)
        updated = self.reload.poll(self.config)
        self.assertEqual(updated["providers"]["codex"]["codex"]["model"], "new")
        if secondary:
            self.assertEqual(updated["providers"]["codex2"]["codex"]["model"], secondary)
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

    def _mock_shared_login(self, models=("old", "new")):
        self._mock_launch_io(models)
        self.enterContext(mock.patch.object(provider_permissions, "command_exists", return_value="/opt/codex"))
        self.enterContext(mock.patch.object(provider_permissions, "_codex_auth_ready", return_value=True))
        (self.root / "auth.json").write_text('{"tokens":{"account_id":"same-login"}}')

    def _chair_setup(self, *, models=("new",), rotation=0, secondary="new"):
        self._mock_shared_login(models)
        self.spawn.side_effect = lambda *args, **kwargs: (mock.Mock(pid=40 + self.spawn.call_count), None)
        codex.runtime_log_path.side_effect = lambda provider, lane: self.root / f"{lane}.log"
        self.config["providers"]["codex2"]["codex"]["model"] = secondary
        self.config["paths"]["approval_queue"] = str(self.root / "approvals.json")
        self.config["paths"]["activity_log"] = str(self.root / "activity.jsonl")
        self.config["schema"] = {"tasks_path": "tasks", "task_id_field": "id", "handoffs_path": "handoffs"}
        self.config["chair_review"] = {"enabled": True}
        self.config["supervisor"]["stall_after_seconds"] = 3600
        self.base.write_text(json.dumps(self.config))
        self.reload = runtime.ModelReload(str(self.base))
        self.board = {"execution_mode": "supervisor_managed_execution", "tasks": [], "handoffs": []}
        (self.root / "ai-status.json").write_text(json.dumps(self.board))
        state = runtime.load_runtime_state(self.config)
        state["chair_review"]["rotation_index"] = rotation
        runtime.save_runtime_state(self.config, state)

        self._mock_clock()
        self.alive = self.enterContext(mock.patch.object(runtime, "pid_is_alive", return_value=True))
        self.terminate = self.enterContext(mock.patch.object(runtime, "terminate_worker_pid"))
        self.enterContext(mock.patch.object(runtime, "worker_process_tree_cpu_ticks", return_value={}))
        self.enterContext(mock.patch.object(runtime, "worker_unit_cpu_usage", return_value=None))
        self.enterContext(mock.patch.object(runtime, "reap_finished_children", return_value=0))
        self.enterContext(mock.patch.object(runtime.OptionalAutomation, "reconcile", return_value=False))
        for name in ("maintain_disk_guard", "ensure_candidate_lifecycle_migration", "sync_github_bus",
                     "cleanup_inactive_worker_worktrees", "refresh_control_plane_summary", "_sd_notify",
                     "log_runtime_summary"):
            self.enterContext(mock.patch.object(runtime, name, return_value=False))
        self.runner = runtime.SupervisorTickRunner(runtime.supervisor_tick_ports())

    def _mock_clock(self):
        start = datetime.now(timezone.utc).replace(microsecond=0)
        self.seconds = 0

        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                return (start + timedelta(seconds=self.seconds)).astimezone(tz)

        for module in (runtime, common):
            self.enterContext(mock.patch.object(module, "datetime", Clock))
        self.enterContext(mock.patch.object(codex, "time")).monotonic.side_effect = lambda: self.seconds

    def _chair_tick(self, seconds, *, approval=False, paused=False):
        self.seconds = seconds
        if approval:
            self._add_approval("A")
        result = self.runner.run(self.config, runtime.SupervisorTickOptions(watch=True, manage_pid_file=False))
        self.assertTrue(result.saved)
        self.assertEqual(result.focus_mode, "execution")
        state = runtime.load_runtime_state(self.config)
        self.assertEqual(bool(state["provider_pauses"]), paused)
        return state

    def _add_approval(self, approval_id):
        approvals = approval_repo.load_approval_state(self.config)
        approvals["pending"].append({"approval_id": approval_id, "task_id": "T", "status": "pending",
                                     "created_at": common.utc_now()})
        approval_repo.save_approval_state(self.config, approvals)

    def _assert_approval_worker(self, state, lane, starts):
        active = state["chair_review"]["active_review"]
        self.assertIsNotNone(active)
        self.assertEqual((active["reason"], active["briefed_approval_ids"]), ("approval_triage", ["A"]))
        pending = approval_repo.load_approval_state(self.config)["pending"]
        self.assertEqual([item["approval_id"] for item in pending], ["A"])
        running = [(w["agent_id"], w["queue_event_id"]) for w in state["workers"].values()
                   if w["status"] == "running"]
        self.assertEqual(running, [(lane, active["queue_event_id"])])
        self.assertEqual(active["agent_id"], lane)
        self.assertEqual(list(state["queue"]["events"]), [active["queue_event_id"]])
        self.assertEqual(self.spawn.call_count, starts)

    def _chair_exit(self, state, diagnostic=STARTUP_LOG, *, seconds=2):
        worker, = (w for w in state["workers"].values() if w["status"] == "running")
        Path(worker["log_path"]).write_text(diagnostic + "\n")
        self.alive.side_effect = lambda pid: pid > worker["pid"]
        state = self._chair_tick(seconds)
        Path(worker["log_path"]).unlink()
        return state

    def _check_chair_preemption(self, source):
        self._chair_setup(models=("new",) if source == "preflight" else ("old", "new"))
        state = self._chair_tick(0)
        original = state["chair_review"]["active_review"]
        self.assertEqual((original["reason"], original["agent_id"]), ("operational_review", "codex"))
        if source == "startup":
            state = self._chair_exit(state)
        record = state["queue"]["events"][original["queue_event_id"]]
        if source != "running":
            self.assertEqual(record["status"], "waiting_capacity")
            self.assertTrue(record["blocked_reason"].startswith(codex.PREFLIGHT_PREFIX))
        state = self._chair_tick(self.seconds + 2, approval=True)
        self.assertEqual(state["chair_review"]["active_review"]["agent_id"], "codex2")
        self.assertEqual(self.terminate.call_count, int(source == "running"))
        with self.subTest(stage="preemption"):
            self.assertNotIn(original["queue_event_id"], state["queue"]["events"])
        self.config = self._reload_primary()
        for seconds in (65, 67):
            state = self._chair_tick(seconds)
        self._assert_approval_worker(state, "codex2", 1 if source == "preflight" else 2)

    def test_chair_preempts_preflight_wait(self):
        self._check_chair_preemption("preflight")

    def test_chair_preempts_native_startup_wait(self):
        self._check_chair_preemption("startup")

    def test_chair_preempts_running_worker(self):
        self._check_chair_preemption("running")

    def test_chair_short_native_diagnostic_defers_until_repair(self):
        self._chair_setup(models=("old", "new"), secondary="old")
        state = self._chair_tick(0, approval=True)
        original = state["chair_review"]["active_review"]
        state = self._chair_exit(state, "Error: unknown configuration field")
        self.assertEqual(state["chair_review"]["active_review"], original)
        record = state["queue"]["events"][original["queue_event_id"]]
        self.assertEqual((record["status"], record["attempt_count"]), ("waiting_capacity", 1))
        self._chair_tick(65)
        self.spawn.assert_called_once()
        self.config = self._reload_primary()
        for seconds in (130, 132):
            state = self._chair_tick(seconds)
            self.assertEqual(state["chair_review"]["active_review"], original)
            self._assert_approval_worker(state, "codex", 2)

    def test_chair_orphaned_wait_cannot_restart(self):
        self._chair_setup()
        state = self._chair_tick(0)
        state["chair_review"]["active_review"] = None
        runtime.save_runtime_state(self.config, state)
        self.config = self._reload_primary()
        state = self._chair_tick(65)
        self.spawn.assert_not_called()
        self.assertFalse(state["queue"]["events"])

    def test_chair_orphaned_retry_cannot_restart(self):
        self._chair_setup(models=("old", "new"))
        self.config["ready_dispatcher"] = {"max_tasks_per_agent": 3}
        state = self._chair_tick(0)
        worker, = state["workers"].values()
        runtime.schedule_worker_retry(self.config, worker, "retry later")
        state["chair_review"]["active_review"] = None
        runtime.save_runtime_state(self.config, state)
        state = self._chair_tick(600)
        self.spawn.assert_called_once()
        self.assertFalse(state["queue"]["events"])

    def test_chair_approval_rotates_from_incompatible_lane(self):
        self._chair_setup()
        state = self._chair_tick(0, approval=True)
        active = state["chair_review"]["active_review"]
        self.assertEqual((active["reason"], active["agent_id"]), ("approval_triage", "codex"))
        self.assertEqual(state["queue"]["events"][active["queue_event_id"]]["status"], "waiting_capacity")
        self.spawn.assert_not_called()
        for seconds in (65, 130, 960, 1800):
            state = self._chair_tick(seconds)
            with self.subTest(seconds=seconds):
                self._assert_approval_worker(state, "codex2", 1)
        # At most one new check per model after the 60s cache expires.
        self.assertLessEqual(self.probe.call_count, 6)

    def test_chair_approval_uses_spare_slot_without_displacing_work(self):
        self._chair_setup()
        runtime.enqueue_event(self.config, {"event_id": "job", "target_agent": "codex2",
                                            "message": "unrelated", "context_files": ["x"]})
        state = self._chair_tick(0, approval=True)
        busy, = state["workers"].values()
        self.assertEqual(busy["queue_event_id"], "job")
        self._chair_tick(2)
        self.spawn.assert_called_once()
        self.config["ready_dispatcher"] = {"max_tasks_per_agent_by_lane": {"codex2": 2}}
        for seconds in (4, 65):
            state = self._chair_tick(seconds)
            active = state["chair_review"]["active_review"]
            self.assertEqual(active["agent_id"], "codex2")
            self.assertEqual(state["workers"][busy["run_id"]]["status"], "running")
            self.assertEqual({w["queue_event_id"] for w in state["workers"].values()},
                             {"job", active["queue_event_id"]})
            self.assertEqual(self.spawn.call_count, 2)

    def test_chair_approval_keeps_original_if_both_lanes_recover(self):
        self._chair_setup(secondary="old")
        original = self._chair_tick(0, approval=True)["chair_review"]["active_review"]
        self.config = self._reload_primary(secondary="new")
        for seconds in (65, 67):
            state = self._chair_tick(seconds)
            self.assertEqual(state["chair_review"]["active_review"], original)
            self._assert_approval_worker(state, "codex", 1)

    def _pause_new_pool(self, state, seconds):
        identity = runtime._dispatch_identity(self.config, runtime.load_provider_report(self.config),
                                              "codex", {"model_preference": "new"})
        runtime.pause_provider(state, "codex", "quota", kind="quota", reset_seconds=seconds, identity=identity)
        runtime.save_runtime_state(self.config, state)

    def _chair_waiting_for_pool(self, *, secondary=None):
        self._chair_setup(secondary="old", models=("new", "other"))
        state = self._chair_tick(0, approval=True)
        original = state["chair_review"]["active_review"]
        self._pause_new_pool(state, 3600)
        self.assertEqual(self._chair_tick(2, paused=True)["chair_review"]["active_review"], original)
        self.spawn.assert_not_called()
        self.config = self._reload_primary(secondary=secondary)
        return original

    def _assert_chair_pool_rotation(self, original, times):
        for seconds in times:
            state = self._chair_tick(seconds, paused=True)
            self.assertEqual(self._paused_lanes(self.config, state, runtime.load_provider_report(self.config)),
                             [True, False])
            self._assert_approval_worker(state, "codex2", 1)
            self.assertNotIn(original["queue_event_id"], state["queue"]["events"])

    def test_chair_approval_rotates_after_reload_into_paused_pool(self):
        original = self._chair_waiting_for_pool(secondary="other")
        self._assert_chair_pool_rotation(original, (65, 130, 960, 1800))

    def test_chair_approval_uses_queued_model_for_pause_and_preflight(self):
        original = self._chair_waiting_for_pool(secondary="other")
        queue = runtime.queue_repository(self.config)
        event, = queue.load()
        event["metadata"]["model_preference"] = "other"
        queue.replace([event])
        state = self._chair_tick(65, paused=True)
        self.assertEqual(state["chair_review"]["active_review"], original)
        self._assert_approval_worker(state, "codex", 1)
        worker, = state["workers"].values()
        self.assertEqual(worker["metadata"]["codex_model"], "other")

    def test_chair_approval_rotates_from_queued_incompatible_model(self):
        self._chair_setup(secondary="old")
        self._chair_tick(0, approval=True)
        queue = runtime.queue_repository(self.config)
        event, = queue.load()
        event["metadata"]["model_preference"] = "old"
        queue.replace([event])
        self.config = self._reload_primary(secondary="new")
        state = self._chair_tick(65)
        self._assert_approval_worker(state, "codex2", 1)

    def test_chair_approval_busy_alternative_can_use_its_unpaused_default(self):
        self.config["ready_dispatcher"] = {"max_tasks_per_agent_by_lane": {"codex2": 2}}
        self._chair_setup(models=("new", "other"), secondary="other")
        runtime.enqueue_event(self.config, {"event_id": "job", "target_agent": "codex2",
                                            "message": "work", "context_files": ["x"],
                                            "metadata": {"model_preference": "new"}})
        state = self._chair_tick(0, approval=True)
        busy, = state["workers"].values()
        self._pause_new_pool(state, 3600)
        state = self._chair_tick(2, paused=True)
        self.assertEqual(state["chair_review"]["active_review"]["agent_id"], "codex2")
        self.assertEqual(state["workers"][busy["run_id"]]["status"], "running")
        self.assertEqual(sorted(w["metadata"]["codex_model"] for w in state["workers"].values()), ["new", "other"])
        self.assertEqual(self.spawn.call_count, 2)

    def test_chair_approval_rotates_when_alternative_recovers_later(self):
        original = self._chair_waiting_for_pool()
        state = self._chair_tick(65, paused=True)
        record = state["queue"]["events"][original["queue_event_id"]]
        self.assertEqual(record["blocked_reason"], runtime.CODEX_DISPATCH_PAUSED)
        self.spawn.assert_not_called()
        self.config = self._reload_primary(secondary="other")
        self._assert_chair_pool_rotation(original, (130, 960, 1800))

    def test_chair_approval_waits_for_pool_reset_without_alternative(self):
        original = self._chair_waiting_for_pool()
        for seconds in (65, 130, 960, 1800):
            state = self._chair_tick(seconds, paused=True)
            self.assertEqual(state["chair_review"]["active_review"], original)
            self.spawn.assert_not_called()
        for seconds in (3602, 3605):
            state = self._chair_tick(seconds)
            self.assertEqual(state["chair_review"]["active_review"], original)
            self._assert_approval_worker(state, "codex", 1)

    def test_chair_approval_resolved_during_wait_is_not_dispatched(self):
        self._chair_setup()
        state = self._chair_tick(0, approval=True)
        original = state["chair_review"]["active_review"]
        runtime.resolve_approval(self.config, "A", decision="deny")
        self.config = self._reload_primary()
        state = self._chair_tick(65)
        self.assertNotIn(original["queue_event_id"], state["queue"]["events"])
        self.assertFalse(any(w["request_snapshot"]["reason"] == "chair_review:approval_triage"
                             for w in state["workers"].values()))

    def _assert_retired_approval(self, state, event_id, starts):
        launches = [call.args[1] for call in self.activity.call_args_list
                    if call.args[1].get("queue_event_id") == event_id
                    and call.args[1]["type"] in {"worker_started", "worker_retried"}]
        self.assertEqual(len(launches), starts)
        self.assertNotIn(event_id, state["queue"]["events"])
        self.assertNotEqual((state["chair_review"]["active_review"] or {}).get("queue_event_id"), event_id)
        self.assertFalse(state["chair_review"].get("failure_streak"))
        approvals = approval_repo.load_approval_state(self.config)
        self.assertFalse(approvals["pending"])
        self.assertEqual([(item["approval_id"], item["decision"]) for item in approvals["history"]], [("A", "deny")])

    def _check_resolved_after_deferral(self, guard):
        self.config["supervisor"]["disk_guard"] = {"enabled": True}
        self._chair_setup(secondary="old")
        state = self._chair_tick(0, approval=True)
        event_id = state["chair_review"]["active_review"]["queue_event_id"]
        if guard == "quota":
            self._pause_new_pool(state, 180)
            self.config = self._reload_primary()
        else:
            state["resource_guard"]["memory_pressure_some_avg10"] = 90 if guard == "memory" else 0
            state["disk_guard"]["dispatch_blocked"] = guard == "disk"
            runtime.save_runtime_state(self.config, state)
        state = self._chair_tick(65, paused=guard == "quota")
        record = state["queue"]["events"][event_id]
        if guard == "disk":
            self.assertEqual((record["status"], record["deferred_reason"]), ("queued", "disk_guard"))
        elif guard == "memory":
            self.assertTrue(record["blocked_reason"].startswith("resource_admission:"))
        else:
            self.assertEqual(record["blocked_reason"], runtime.CODEX_DISPATCH_PAUSED)
        self.spawn.assert_not_called()
        runtime.resolve_approval(self.config, "A", decision="deny")
        if guard != "quota":
            self.config = self._reload_primary()
        after_resolution = self._chair_tick(67, paused=guard == "quota")
        state = self._chair_tick(130, paused=guard == "quota")
        state["resource_guard"]["memory_pressure_some_avg10"] = 0
        state["disk_guard"]["dispatch_blocked"] = False
        runtime.save_runtime_state(self.config, state)
        for seconds in (185, 245):
            state = self._chair_tick(seconds)
        self._assert_retired_approval(state, event_id, 0)
        self._assert_retired_approval(after_resolution, event_id, 0)

    def test_chair_approval_resolved_during_resource_wait(self):
        self._check_resolved_after_deferral("memory")

    def test_chair_approval_resolved_during_disk_wait(self):
        self._check_resolved_after_deferral("disk")

    def test_chair_approval_resolved_during_quota_wait(self):
        self._check_resolved_after_deferral("quota")

    def _chair_first_attempt(self, slots, models):
        self.config["ready_dispatcher"] = {"max_tasks_per_agent": slots}
        self._chair_setup(secondary="old", models=models)
        original = self._chair_tick(0, approval=True)["chair_review"]["active_review"]
        self.config = self._reload_primary()
        state = self._chair_tick(65)
        self.assertEqual(state["chair_review"]["active_review"], original)
        self._assert_approval_worker(state, "codex", 1)
        return state, original

    def _chair_scheduled_retry(self, *, slots=2, models=("new",)):
        state, original = self._chair_first_attempt(slots, models)
        worker, = state["workers"].values()
        runtime.schedule_worker_retry(self.config, worker, "transient")
        runtime.save_runtime_state(self.config, state)
        self.alive.side_effect = lambda pid: pid != worker["pid"]
        return original

    def _enable_disk_guard(self):
        self.config["supervisor"]["disk_guard"] = {"enabled": True}
        self.enterContext(mock.patch.object(runtime, "disk_usage_snapshot",
                                            return_value={"usage_percent": 50, "free_gb": 80}))

    def _chair_timeout_retry(self, slots=1):
        self.config["worker_retry"] = dict(ONE_RETRY)
        self._enable_disk_guard()
        state, original = self._chair_first_attempt(slots, ("new",))
        state = self._chair_exit(state, TIMEOUT_LOG, seconds=66)
        worker, = state["workers"].values()
        self.assertEqual((worker["status"], worker["retry_count"]), ("retry_backoff", 1))
        self.assertEqual(worker["queue_event_id"], original["queue_event_id"])
        return state, worker

    def _check_chair_retry_budget(self, delay):
        state, worker = self._chair_timeout_retry()
        event_id = worker["queue_event_id"]
        if delay == "quota":
            self._pause_new_pool(state, 80)
        elif delay == "preflight":
            codex.note_startup_failure(worker["metadata"], "same launch failed")
        self._chair_tick(68, paused=delay == "quota")
        state = self._chair_tick(130, paused=delay == "quota")
        if delay == "startup":
            self._assert_approval_worker(state, "codex", 2)
            state = self._chair_exit(state, seconds=131)
        expected = 3 if delay == "startup" else 2
        ticks = {"direct": (), "quota": (146,), "preflight": (146, 200, 265, 330, 395),
                 "startup": (200, 265, 330, 395, 460)}
        for seconds in ticks[delay]:
            self.assertEqual(self.spawn.call_count, expected - 1)
            state = self._chair_tick(seconds)
        self._assert_approval_worker(state, "codex", expected)
        running, = (w for w in state["workers"].values() if w["status"] == "running")
        self.assertEqual(running["queue_event_id"], event_id)
        counts = running["attempt_count"], running["retry_count"]
        # Exhausting the budget must not schedule another retry of this event.
        exit_at = self.seconds + 1
        self._chair_exit(state, TIMEOUT_LOG, seconds=exit_at)
        self._chair_tick(exit_at + 2)
        self._chair_tick(exit_at + 10)
        self.assertEqual((counts, self.spawn.call_count), ((expected, 1), expected))

    def test_chair_retry_budget_direct(self):
        self._check_chair_retry_budget("direct")

    def test_chair_retry_budget_after_quota(self):
        self._check_chair_retry_budget("quota")

    def test_chair_retry_budget_after_preflight(self):
        self._check_chair_retry_budget("preflight")

    def test_chair_retry_budget_after_native_exit(self):
        self._check_chair_retry_budget("startup")

    def _check_retry_disk_guard(self, slots, *, enabled=True):
        state, worker = self._chair_timeout_retry(slots)
        self.config["supervisor"]["disk_guard"]["enabled"] = enabled
        state["disk_guard"]["dispatch_blocked"] = True
        runtime.save_runtime_state(self.config, state)
        starts = []
        for seconds in (68, 130, 132, 151, 153):
            if seconds == 151:
                state["disk_guard"]["dispatch_blocked"] = False
                runtime.save_runtime_state(self.config, state)
            state = self._chair_tick(seconds)
            self.assertEqual(runtime.disk_guard_dispatch_blocked(self.config, state), enabled and seconds < 151)
            self.assertEqual(state["chair_review"]["active_review"]["queue_event_id"], worker["queue_event_id"])
            starts.append(self.spawn.call_count)
        self.assertEqual(starts, [1, 1, 1, 2, 2] if enabled else [1, 2, 2, 2, 2])
        self._assert_approval_worker(state, "codex", 2)
        retry, = (w for w in state["workers"].values() if w["status"] == "running")
        self.assertEqual((retry["attempt_count"], retry["retry_count"]), (2, 1))

    def test_chair_retry_disk_guard_single_slot(self):
        self._check_retry_disk_guard(1)

    def test_chair_retry_disk_guard_spare_slots(self):
        self._check_retry_disk_guard(3)

    def test_chair_retry_disk_guard_disabled(self):
        self._check_retry_disk_guard(1, enabled=False)

    def test_chair_retry_disk_guard_resolved(self):
        state, worker = self._chair_timeout_retry()
        state["disk_guard"]["dispatch_blocked"] = True
        runtime.save_runtime_state(self.config, state)
        self._chair_tick(68)
        runtime.resolve_approval(self.config, "A", decision="deny")
        state = self._chair_tick(130)
        self._assert_retired_approval(state, worker["queue_event_id"], 1)
        state["disk_guard"]["dispatch_blocked"] = False
        runtime.save_runtime_state(self.config, state)
        self._assert_retired_approval(self._chair_tick(151), worker["queue_event_id"], 1)

    def _check_model_probe_approval(self, *, retry=False, resolve=True, other=None, compatible=True):
        if retry:
            self._chair_timeout_retry()
            self._chair_tick(68)
        else:
            self._chair_setup(rotation=1 if compatible else 0)
            self._add_approval("A")
            if other == "briefed":
                self._add_approval("B")
        original_probe = self.probe.side_effect
        starts = []

        def probe(command, **kwargs):
            result = original_probe(command, **kwargs)
            if command[-1] == "models" and not starts:
                starts.append(self.spawn.call_count)
                if resolve:
                    runtime.resolve_approval(self.config, "A", decision="deny")
                if other == "late":
                    self._add_approval("B")
            return result

        self.probe.side_effect = probe
        state = self._chair_tick(130 if retry else 0)
        self.assertEqual(starts, [int(retry)])
        event_id = next(c.args[1]["queue_event_id"] for c in self.activity.call_args_list
                        if c.args[1]["type"] == "chair_review_queued")
        if not resolve:
            self._assert_approval_worker(state, "codex" if retry else "codex2", starts[0] + 1)
        elif other == "briefed":
            self.assertEqual(state["chair_review"]["active_review"]["queue_event_id"], event_id)
            self.spawn.assert_called_once()
        elif other == "late":
            self.assertNotIn(event_id, state["queue"]["events"])
            self.spawn.assert_not_called()
            active = self._chair_tick(2)["chair_review"]["active_review"]
            self.assertNotEqual(active["queue_event_id"], event_id)
            self.assertEqual(active["briefed_approval_ids"], ["B"])
        else:
            self._assert_retired_approval(state, event_id, starts[0])

    def test_chair_model_probe_resolved_before_first_launch(self):
        self._check_model_probe_approval()

    def test_chair_model_probe_resolved_during_failed_preflight(self):
        self._check_model_probe_approval(compatible=False)

    def test_chair_model_probe_resolved_before_retry(self):
        self._check_model_probe_approval(retry=True)

    def test_chair_model_probe_pending_before_first_launch(self):
        self._check_model_probe_approval(resolve=False)

    def test_chair_model_probe_pending_before_retry(self):
        self._check_model_probe_approval(retry=True, resolve=False)

    def test_chair_model_probe_keeps_partly_pending_briefing(self):
        self._check_model_probe_approval(other="briefed")

    def test_chair_model_probe_late_id_requires_new_briefing(self):
        self._check_model_probe_approval(other="late")

    def test_chair_resolved_during_worker_environment_preparation(self):
        self._chair_setup(rotation=1)
        prepare = codex.apply_worker_unit_env

        def finish_preparation(*args):
            unit = prepare(*args)
            runtime.resolve_approval(self.config, "A", decision="deny")
            return unit

        with mock.patch.object(codex, "apply_worker_unit_env", side_effect=finish_preparation):
            state = self._chair_tick(0, approval=True)
        event_id, = (c.args[1]["queue_event_id"] for c in self.activity.call_args_list
                     if c.args[1]["type"] == "chair_review_queued")
        self.assertEqual(self.spawn.call_count, 0)
        self._assert_retired_approval(state, event_id, 0)

    def test_chair_approval_resolved_before_due_retry(self):
        original = self._chair_scheduled_retry()
        runtime.resolve_approval(self.config, "A", decision="deny")
        for seconds in (130, 132):
            state = self._chair_tick(seconds)
        self._assert_retired_approval(state, original["queue_event_id"], 1)

    def test_chair_approval_pending_at_due_retry(self):
        original = self._chair_scheduled_retry()
        for seconds in (130, 132):
            state = self._chair_tick(seconds)
            self.assertEqual(state["chair_review"]["active_review"], original)
            self._assert_approval_worker(state, "codex", 2)

    def test_chair_approval_retry_reuses_exited_attempt_slot(self):
        original = self._chair_scheduled_retry(slots=1)
        state = runtime.load_runtime_state(self.config)
        state["resource_guard"]["memory_pressure_some_avg10"] = 90
        runtime.save_runtime_state(self.config, state)
        state = self._chair_tick(130)
        self.spawn.assert_called_once()
        self.assertEqual(state["chair_review"]["active_review"], original)
        state["resource_guard"]["memory_pressure_some_avg10"] = 0
        runtime.save_runtime_state(self.config, state)
        for seconds in (150, 152):
            state = self._chair_tick(seconds)
            self.assertEqual(state["chair_review"]["active_review"], original)
            self._assert_approval_worker(state, "codex", 2)

    def test_chair_approval_retry_rotates_away_from_paused_pool(self):
        original = self._chair_scheduled_retry(models=("new", "other"))
        self._pause_new_pool(runtime.load_runtime_state(self.config), 3600)
        state = self._chair_tick(130, paused=True)
        self.assertEqual(state["chair_review"]["active_review"], original)
        self.spawn.assert_called_once()
        self.config = self._reload_primary(secondary="other")
        for seconds in (132, 195):
            state = self._chair_tick(seconds, paused=True)
            self.assertNotIn(original["queue_event_id"], state["queue"]["events"])
            self._assert_approval_worker(state, "codex2", 2)
            replacement, = (w for w in state["workers"].values() if w["status"] == "running")
            self.assertEqual((replacement["attempt_count"], replacement["retry_count"]), (1, 0))

    def test_chair_approval_retry_keeps_quota_delay_without_alternative(self):
        original = self._chair_scheduled_retry()
        self._pause_new_pool(runtime.load_runtime_state(self.config), 80)
        # The pool resets at 145. A quota deferral at 130 uses the configured
        # dispatch delay (15s), even when a retry transfers back to the queue.
        for seconds in (130, 140):
            state = self._chair_tick(seconds, paused=True)
            self.assertEqual(state["chair_review"]["active_review"], original)
            self.spawn.assert_called_once()
        for seconds in (146, 148):
            state = self._chair_tick(seconds)
            self.assertEqual(state["chair_review"]["active_review"], original)
            self._assert_approval_worker(state, "codex", 2)

    def test_chair_approval_pending_through_backoff_tick(self):
        original = self._chair_scheduled_retry()
        state = self._chair_tick(66)
        self.assertEqual(state["chair_review"]["active_review"], original)
        self.spawn.assert_called_once()
        state = self._chair_tick(130)
        self.assertEqual(state["chair_review"]["active_review"], original)
        self._assert_approval_worker(state, "codex", 2)

    def test_chair_approval_resolved_during_backoff_tick(self):
        original = self._chair_scheduled_retry()
        runtime.resolve_approval(self.config, "A", decision="deny")
        for seconds in (66, 130):
            self._assert_retired_approval(self._chair_tick(seconds), original["queue_event_id"], 1)

    def test_chair_approval_late_id_gets_fresh_briefing_on_retry(self):
        original = self._chair_scheduled_retry()
        runtime.resolve_approval(self.config, "A", decision="deny")
        self._add_approval("B")
        for seconds in (130, 132, 134):
            state = self._chair_tick(seconds)
            active = state["chair_review"]["active_review"]
            self.assertIsNotNone(active)
            self.assertEqual(active["briefed_approval_ids"], ["B"])
            self.assertNotIn(original["queue_event_id"], state["queue"]["events"])
            if seconds == 130:
                # B gets the next rotation slot. Codex2 still uses old.
                self.assertEqual(active["agent_id"], "codex2")
                record = state["queue"]["events"][active["queue_event_id"]]
                self.assertTrue(record["blocked_reason"].startswith(codex.PREFLIGHT_PREFIX))
                self.spawn.assert_called_once()
                continue
            self.assertEqual(active["agent_id"], "codex")
            self.assertEqual([w["queue_event_id"] for w in state["workers"].values() if w["status"] == "running"],
                             [active["queue_event_id"]])
            self.assertEqual(self.spawn.call_count, 2)

    def test_chair_approval_resolved_between_selection_and_delivery(self):
        self._chair_setup(secondary="old")
        state = self._chair_tick(0, approval=True)
        event_id = state["chair_review"]["active_review"]["queue_event_id"]
        self.config = self._reload_primary()
        self.seconds = 65
        report = runtime.load_provider_report(self.config)
        self.assertFalse(runtime.queue_chair_review(self.config, state, self.board, report))
        runtime.resolve_approval(self.config, "A", decision="deny")
        self.assertTrue(runtime.process_queue(self.config, state, report))
        self.spawn.assert_not_called()
        self.assertEqual(state["queue"]["events"][event_id]["status"], "completed")
        runtime.prune_event_queue(self.config, state)
        self._assert_retired_approval(state, event_id, 0)

    def test_chair_approval_partially_resolved_briefing_keeps_original(self):
        self._chair_setup(secondary="old")
        self._add_approval("A")
        self._add_approval("B")
        original = self._chair_tick(0)["chair_review"]["active_review"]
        self.assertEqual(original["briefed_approval_ids"], ["A", "B"])
        runtime.resolve_approval(self.config, "B", decision="deny")
        self._add_approval("C")
        self.config = self._reload_primary()
        state = self._chair_tick(65)
        self.assertEqual(state["chair_review"]["active_review"], original)
        self.assertEqual([w["queue_event_id"] for w in state["workers"].values()], [original["queue_event_id"]])
        self.spawn.assert_called_once()

    def test_chair_approval_resolved_while_running_keeps_worker(self):
        self._chair_setup(rotation=1)
        state = self._chair_tick(0, approval=True)
        original = state["chair_review"]["active_review"]
        worker, = state["workers"].values()
        runtime.resolve_approval(self.config, "A", decision="deny")
        state = self._chair_tick(2)
        self.assertEqual(state["chair_review"]["active_review"], original)
        self.assertEqual(state["workers"][worker["run_id"]]["status"], "running")
        self.spawn.assert_called_once()
        self.terminate.assert_not_called()

    def test_chair_approval_rotates_when_due_retry_fails_preflight(self):
        self._chair_setup(models=("old", "new"))
        self.config["ready_dispatcher"] = {"max_tasks_per_agent": 2}
        state = self._chair_tick(0, approval=True)
        worker, = state["workers"].values()
        runtime.schedule_worker_retry(self.config, worker, "transient")
        runtime.save_runtime_state(self.config, state)
        self.alive.side_effect = lambda pid: pid != worker["pid"]
        # Another run has since reported a native rejection of this exact launch.
        codex.note_startup_failure(worker["metadata"], "same launch failed")
        for seconds in (65, 67):
            self._assert_approval_worker(self._chair_tick(seconds), "codex2", 2)

    def test_chair_approval_rotates_after_native_exit_and_resolves_once(self):
        self._chair_setup(models=("old", "new"))
        state = self._chair_tick(0, approval=True)
        old = state["chair_review"]["active_review"]
        self._chair_exit(state)
        state = self._chair_tick(4)
        self._assert_approval_worker(state, "codex2", 2)
        active = state["chair_review"]["active_review"]
        self.assertNotEqual(active["queue_event_id"], old["queue_event_id"])
        self.assertNotEqual(active["json_path"], old["json_path"])
        Path(active["markdown_path"]).write_text("# Approval review")
        Path(active["json_path"]).write_text(json.dumps({
            "version": 1, "decision": "approval_triage", "reason": "reviewed",
            "blocked_by": [], "provider_actions": [], "reassignment_actions": [],
            "task_actions": [], "recommended_focus": [],
            "approval_actions": [{"approval_id": "A", "decision": "deny", "reason": "not routine"}],
        }))
        self.alive.side_effect = None
        self.alive.return_value = False
        for seconds in (6, 310):
            self._chair_tick(seconds)
        approvals = approval_repo.load_approval_state(self.config)
        self.assertFalse(approvals["pending"])
        self.assertEqual([(item["approval_id"], item["decision"]) for item in approvals["history"]], [("A", "deny")])
        self.assertEqual(sum(c.args[1].get("type") == "chair_review_queued"
                             and "approval_triage" in c.args[1]["message"] for c in self.activity.call_args_list), 2)

    def test_chair_approval_respects_lane_ban_and_existing_cooldown(self):
        self._chair_setup()
        self.config["ready_dispatcher"] = {"max_tasks_per_agent_by_lane": {"codex2": 0}}
        state = self._chair_tick(0, approval=True)
        original = state["chair_review"]["active_review"]
        until = (runtime.datetime.now(timezone.utc) + timedelta(seconds=900)).isoformat()
        state["chair_review"]["cooldown_until"] = until
        runtime.save_runtime_state(self.config, state)
        self.assertEqual(self._chair_tick(2)["chair_review"]["active_review"], original)
        self.spawn.assert_not_called()
        self.assertEqual(self.probe.call_count, 2)
        self.config["ready_dispatcher"]["max_tasks_per_agent_by_lane"]["codex2"] = 1
        state = self._chair_tick(4)
        self._assert_approval_worker(state, "codex2", 1)
        self.assertEqual(state["chair_review"]["cooldown_until"], until)

    def test_chair_approval_skips_incompatible_override_without_rotation_churn(self):
        self._chair_setup()
        self.config["agents"]["codex2"]["model_preference"] = "missing"
        state = self._chair_tick(0, approval=True)
        original = state["chair_review"]
        for seconds in (2, 4, 6):
            self.assertEqual(self._chair_tick(seconds)["chair_review"], original)
        self.spawn.assert_not_called()
        self.assertLessEqual(self.probe.call_count, 4)
        del self.config["agents"]["codex2"]["model_preference"]
        self._assert_approval_worker(self._chair_tick(8), "codex2", 1)

    def test_chair_approval_resource_delay_keeps_original(self):
        self._chair_setup(models=("old", "new"))
        self.config["supervisor"]["resource_guard"] = {"max_total_workers": 0}
        state = self._chair_tick(0, approval=True)
        original = state["chair_review"]["active_review"]
        self.assertEqual(self._chair_tick(2)["chair_review"]["active_review"], original)
        self.spawn.assert_not_called()
        del self.config["supervisor"]["resource_guard"]
        state = self._chair_tick(20)
        self.assertEqual(state["chair_review"]["active_review"], original)
        self._assert_approval_worker(state, "codex", 1)

    def test_chair_approval_healthy_lane_starts_first(self):
        self._chair_setup(rotation=1)
        self._assert_approval_worker(self._chair_tick(0, approval=True), "codex2", 1)

    def test_chair_approval_same_launch_waits_for_repair(self):
        self._chair_setup(secondary="old")
        state = self._chair_tick(0, approval=True)
        original = state["chair_review"]["active_review"]
        for seconds in (2, 4, 65):
            state = self._chair_tick(seconds)
            self.assertEqual(state["chair_review"]["active_review"], original)
        self.spawn.assert_not_called()
        self.assertEqual(self.probe.call_count, 4)
        self.config = self._reload_primary()
        for seconds in (130, 132):
            state = self._chair_tick(seconds)
            self.assertEqual(state["chair_review"]["active_review"], original)
            self._assert_approval_worker(state, "codex", 1)

    def test_chair_operational_wait_recovers_once(self):
        self._chair_setup()
        state = self._chair_tick(0)
        original = state["chair_review"]["active_review"]
        self.config = self._reload_primary()
        for seconds in (65, 67):
            state = self._chair_tick(seconds)
            self.assertEqual(state["chair_review"]["active_review"], original)
            self.assertEqual(state["queue"]["events"][original["queue_event_id"]]["status"], "started")
            self.spawn.assert_called_once()

    def _check_quota_after_reload(self, shared_scope):
        self._mock_shared_login()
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
        self._mock_shared_login()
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
        self._mock_launch_io(models=["new"])
        event = {"event_id": "job", "target_agent": "codex", "message": "work", "context_files": ["x"]}
        runtime.enqueue_event(self.config, event)
        state = runtime.load_runtime_state(self.config)
        runtime.process_queue(self.config, state, {})
        record = runtime.queue_status(state, "job")
        self.assertIn("does not list", record["blocked_reason"])
        self.assertEqual(record["attempt_count"], 0)
        self.assertFalse(state["workers"])
        record.pop("next_retry_at")
        runtime.process_queue(self.config, state, {})
        self.spawn.assert_not_called()
        self.activity.assert_called_once()
        self.assertEqual(self.probe.call_count, 2)
        updated = self._reload_primary()
        record.pop("next_retry_at")
        runtime.process_queue(updated, state, {})
        runtime.process_queue(updated, state, {})
        self.spawn.assert_called_once()
        self.assertEqual(record["status"], "started")
        self.assertEqual(record["attempt_count"], 1)
        self.assertNotIn("blocked_reason", record)
        self.assertEqual(state["workers"][record["run_id"]]["metadata"]["codex_model"], "new")
        self.assertEqual(self.probe.call_count, 4)

    def _task_tick_setup(self, task, *, models=("old", "new")):
        self.config["ready_dispatcher"] = {"max_tasks_per_agent": 1, "helper_claim": {"enabled": False}}
        self.config["worker_retry"] = dict(ONE_RETRY, fallback_mode="none")
        self._enable_disk_guard()
        self._chair_setup(models=models)
        self.config["chair_review"]["enabled"] = False
        self.config["schema"].update(status_field="status", assignee_field="owner", reviewer_field="reviewer")
        self.board["tasks"] = [task]
        for module in (runtime, watch_events):
            self.enterContext(mock.patch.object(module, "load_status", side_effect=lambda config: deepcopy(self.board)))
        self.enterContext(mock.patch.object(watch_events, "render_wakeup_message", return_value="work"))
        self.enterContext(mock.patch.object(watch_events, "selected_shared_files", return_value=[self.base]))
        self.enterContext(mock.patch.object(watch_events, "write_activity_log"))

        def workspace(config, request, routing):
            if request.reason == "review_ready_dispatch":
                return self.root / "reviews", request.metadata["task"]["candidate_sha"], "dev", "existing_review_worktree"
            return self.root, None, None, "test"

        runtime.ensure_execution_workspace.side_effect = workspace
        self.runner = runtime.SupervisorTickRunner(runtime.supervisor_tick_ports())

    def _task_retry_after_disk_wait(self, task):
        self._task_tick_setup(task)
        state = self._chair_tick(0)
        first, = state["workers"].values()
        state = self._chair_exit(state, TIMEOUT_LOG, seconds=1)
        self.assertEqual(state["workers"][first["run_id"]]["status"], "retry_backoff")
        state["disk_guard"]["dispatch_blocked"] = True
        runtime.save_runtime_state(self.config, state)
        state = self._chair_tick(10)
        self.spawn.assert_called_once()
        self.assertEqual(state["workers"][first["run_id"]]["status"], "retry_backoff")
        state["disk_guard"]["dispatch_blocked"] = False
        runtime.save_runtime_state(self.config, state)
        return first["queue_event_id"]

    def _check_task_retry(self, change, expected=None):
        task = {"id": "T", "status": "in_progress", "owner": "Codex", "reviewer": "Codex2"}
        event_id = self._task_retry_after_disk_wait(task)
        if change == "removed":
            self.board["tasks"].clear()
        else:
            task.update(change)
            if task.get("depends_on"):
                self.board["tasks"].append({"id": "D", "status": "blocked"})
        for seconds in (15, 17):
            state = self._chair_tick(seconds)
            running = [w for w in state["workers"].values() if w["status"] == "running"]
            self.assertEqual([(w["agent_id"], w["request_snapshot"]["reason"]) for w in running],
                             [expected] if expected else [])
            self.assertEqual(self.spawn.call_count, 1 + bool(expected))
            if change:
                self.assertNotIn(event_id, state["queue"]["events"])
                self.assertFalse(any(c.args[1].get("queue_event_id") == event_id
                                     and c.args[1]["type"] == "worker_retried" for c in self.activity.call_args_list))
            if expected:
                worker, = running
                self.assertEqual(worker["queue_event_id"] == event_id, not change)
                self.assertEqual((worker["attempt_count"], worker["retry_count"]), (1, 0) if change else (2, 1))

    def test_task_retry_handed_to_reviewer(self):
        self._check_task_retry({"status": "review", "candidate_sha": "a" * 40, "candidate_generation": "new"},
                               ("codex2", "review_ready_dispatch"))

    def test_task_retry_done(self):
        self._check_task_retry({"status": "done"})

    def test_task_retry_blocked(self):
        self._check_task_retry({"status": "blocked"})

    def test_task_retry_dependency_blocked(self):
        self._check_task_retry({"depends_on": ["D"]})

    def test_task_retry_removed(self):
        self._check_task_retry("removed")

    def test_task_retry_reassigned(self):
        self._check_task_retry({"owner": "Codex2", "reviewer": "Codex"}, ("codex2", "owned_in_progress_dispatch"))

    def test_task_retry_unchanged(self):
        self._check_task_retry({}, ("codex", "owned_in_progress_dispatch"))

    def test_task_retry_same_owner_new_reason(self):
        self._check_task_retry({"status": "todo"}, ("codex", "owned_ready_dispatch"))

    def test_task_retry_same_owner_new_generation(self):
        self._check_task_retry({"candidate_generation": "new"}, ("codex", "owned_in_progress_dispatch"))

    def test_task_retry_acceptance_keeps_original_event_and_budget(self):
        event_id = self._task_retry_after_disk_wait(requested_task())
        for seconds in (65, 67):
            state = self._chair_tick(seconds)
            worker, = (w for w in state["workers"].values() if w["status"] == "running")
            self.assertEqual((worker["queue_event_id"], worker["attempt_count"], worker["retry_count"]),
                             (event_id, 2, 1))
            self.assertEqual(self.spawn.call_count, 2)

    def _check_live_task_parent(self, task, slots):
        self._task_tick_setup(task)
        self.config["ready_dispatcher"]["max_tasks_per_agent"] = slots
        state = self._chair_tick(0)
        first, = state["workers"].values()
        runtime.schedule_worker_retry(self.config, first, "transient")
        runtime.save_runtime_state(self.config, state)
        state = self._chair_tick(10)
        self.assertEqual(self.spawn.call_count, 1)
        self.assertEqual(state["workers"][first["run_id"]]["status"], "retry_backoff")
        self.alive.side_effect = lambda pid: pid != first["pid"]
        state = self._chair_tick(30)
        retry, = (w for w in state["workers"].values() if w["status"] == "running")
        self.assertEqual((retry["queue_event_id"], retry["attempt_count"], retry["retry_count"]),
                         (first["queue_event_id"], 2, 1))
        self.assertEqual(self.spawn.call_count, 2)

    def test_task_retry_acceptance_waits_for_live_parent(self):
        self._check_live_task_parent(requested_task(), 1)

    def test_task_retry_spare_slots_do_not_duplicate_live_owner(self):
        self._check_live_task_parent({"id": "T", "status": "in_progress", "owner": "Codex"}, 3)

    def test_task_retry_spare_slots_do_not_duplicate_live_reviewer(self):
        self._check_live_task_parent(self._review_task(), 3)

    def _check_task_model_probe(self, task, *, change=None, request_change=None, retry=False, compatible=True):
        if retry:
            self._task_retry_after_disk_wait(task)
        else:
            self._task_tick_setup(task, models=("old", "new") if compatible else ("new",))
        original_probe = self.probe.side_effect
        starts = []

        def probe(command, **kwargs):
            result = original_probe(command, **kwargs)
            if command[-1] == "models":
                starts.append(self.spawn.call_count)
                if request_change:
                    task["acceptance_review_request"].update(request_change)
                if change:
                    task.update(change)
            return result

        self.probe.side_effect = probe
        state = self._chair_tick(65 if retry else 0)
        self.assertEqual(starts, [int(retry)])
        if change or request_change:
            self.assertEqual(self.spawn.call_count, int(retry))
            self.assertFalse(any(runtime.is_active_worker(w) for w in state["workers"].values()))
            self.assertFalse(state["queue"]["events"])
        else:
            self.spawn.assert_called_once()
            worker, = state["workers"].values()
            self.assertEqual((worker["status"], worker["agent_id"]), ("running", "codex"))
            snapshot = worker["request_snapshot"]["metadata"]
            self.assertEqual(snapshot["dispatch_candidate_generation"], task.get("candidate_generation", ""))
            self.assertEqual(snapshot["task"].get("acceptance_review_request"), task.get("acceptance_review_request"))

    def _review_task(self):
        return {"id": "T", "status": "review", "owner": "Codex2", "reviewer": "Codex",
                "candidate_sha": "b" * 40, "candidate_generation": "first"}

    def test_task_model_probe_acceptance_declined(self):
        self._check_task_model_probe(requested_task(), request_change={"state": "declined"})

    def test_task_model_probe_acceptance_replaced(self):
        self._check_task_model_probe(requested_task(), request_change={"request_id": "request-2"})
        worker, = self._chair_tick(2)["workers"].values()
        self.assertEqual(worker["request_snapshot"]["metadata"]["task"]["acceptance_review_request"]["request_id"],
                         "request-2")
        self.spawn.assert_called_once()

    def test_task_model_probe_acceptance_gated(self):
        self._check_task_model_probe(requested_task(), change={"external_gate": True})

    def test_task_model_probe_acceptance_unchanged(self):
        self._check_task_model_probe(requested_task())

    def test_task_model_probe_review_replaced(self):
        self._check_task_model_probe(self._review_task(), change={"candidate_sha": "c" * 40, "candidate_generation": "next"})

    def test_task_model_probe_review_generation_only(self):
        self._check_task_model_probe(self._review_task(), change={"candidate_generation": "next"})
        worker, = self._chair_tick(2)["workers"].values()
        self.assertEqual(worker["request_snapshot"]["metadata"]["dispatch_candidate_generation"], "next")
        self.spawn.assert_called_once()

    def test_task_model_probe_failed_preflight_drops_replaced_generation(self):
        self._check_task_model_probe(self._review_task(), change={"candidate_generation": "next"}, compatible=False)

    def test_task_model_probe_review_integrating(self):
        self._check_task_model_probe(self._review_task(), change={"status": "integrating"})

    def test_task_model_probe_review_unchanged(self):
        self._check_task_model_probe(self._review_task())

    def test_task_model_probe_owner_blocked(self):
        self._check_task_model_probe({"id": "T", "owner": "Codex", "status": "in_progress"}, change={"status": "blocked"})

    def test_task_model_probe_owner_unchanged(self):
        self._check_task_model_probe({"id": "T", "owner": "Codex", "status": "in_progress"})

    def _writing_task(self):
        return {"id": "T", "status": "in_progress", "owner": "Codex", "reviewer": "Codex2",
                "mutates_canonical": True, "write_scopes": ["a.py", "b.py"], "execution_branch": "codex/original"}

    def _startup_tasks(self, secondary="old"):
        task = self._writing_task()
        self._task_tick_setup(task)
        self.config["providers"]["codex2"]["codex"]["model"] = secondary
        self.base.write_text(json.dumps(self.config))
        self.reload = runtime.ModelReload(str(self.base))
        other = dict(task, id="U", write_scopes=["u.py"], execution_branch="codex2/u",
                     owner="Codex2", reviewer="Codex")
        return task, other, self._chair_tick(0)

    def _model_rejection(self, worker):
        model = worker["metadata"]["codex_model"]
        message = f"The '{model}' model is not supported when using Codex with a ChatGPT account."
        return json.dumps({"type": "turn.failed", "error": {"message": message}})

    def _startup_replacement(self, *, blocked=False, secondary="old"):
        task, other, state = self._startup_tasks(secondary)
        failed, = state["workers"].values()
        if blocked:
            task["status"] = "blocked"
            self.board["tasks"].append(dict(other, owner="Codex", reviewer="Codex2", execution_branch="codex/u"))
        else:
            task.update(owner="Codex2", reviewer="Codex")
        state = self._chair_exit(state, self._model_rejection(failed) if blocked else STARTUP_LOG)
        self.assertNotIn(failed["queue_event_id"], state["queue"]["events"])
        replacement, = state["queue"]["events"]
        if secondary == "old":
            state = self._chair_tick(4)
            self.assertEqual(self.spawn.call_count, 1)
            self.assertEqual(state["queue"]["events"][replacement]["status"], "waiting_capacity")
        self.assertEqual(codex._PREFLIGHT[failed["metadata"]["codex_launch_key"]][0], 302)
        return replacement

    def _assert_replacement_runs_once(self, event_id, seconds, task_id, agent, model):
        for when in (seconds, seconds + 2):
            state = self._chair_tick(when)
            self.assertEqual(list(state["queue"]["events"]), [event_id])
            worker, = (w for w in state["workers"].values() if w["status"] == "running")
            self.assertEqual((worker["queue_event_id"], worker["task_id"], worker["agent_id"]),
                             (event_id, task_id, agent))
            self.assertEqual((worker["attempt_count"], worker["retry_count"]), (1, 0))
            self.assertEqual(worker["metadata"]["codex_model"], model)
            self.assertEqual(self.spawn.call_count, 2)

    def test_startup_reassigned_waits_until_expiry(self):
        replacement = self._startup_replacement()
        for seconds in (242, 301):
            self._chair_tick(seconds)
            self.assertEqual(self.spawn.call_count, 1)
        self._assert_replacement_runs_once(replacement, 302, "T", "codex2", "old")

    def test_startup_blocked_releases_slot_for_repaired_model(self):
        replacement = self._startup_replacement(blocked=True)
        self.config = self._reload_primary()
        self._assert_replacement_runs_once(replacement, 62, "U", "codex", "new")

    def test_startup_reassigned_to_other_model_keeps_old_cooldown(self):
        replacement = self._startup_replacement(secondary="new")
        self._assert_replacement_runs_once(replacement, 4, "T", "codex2", "new")

    def _startup_retry_pair(self, secondary="old"):
        _, other, state = self._startup_tasks(secondary)
        state = self._chair_exit(state, TIMEOUT_LOG, seconds=1)
        parent, = state["workers"].values()
        self.assertEqual(parent["status"], "retry_backoff")
        self.board["tasks"].append(other)
        state = self._chair_tick(2)
        sibling, = (w for w in state["workers"].values() if w["status"] == "running")
        return state, parent, sibling

    def _assert_task_retried(self, state, parent, model="old"):
        worker, = (w for w in state["workers"].values() if w["task_id"] == "T" and w["status"] == "running")
        self.assertEqual((worker["queue_event_id"], worker["attempt_count"], worker["retry_count"]),
                         (parent["queue_event_id"], 2, 1))
        self.assertEqual(worker["metadata"]["codex_model"], model)

    def _check_startup_before_retry(self, model):
        state, parent, sibling = self._startup_retry_pair(model)
        if model == "new":
            self.config = self._reload_primary()
        diagnostic = self._model_rejection(sibling) if model == "new" else STARTUP_LOG
        state = self._chair_exit(state, diagnostic, seconds=6)
        for seconds in (6, 8, 246, 291, 305):
            if seconds != 6:
                state = self._chair_tick(seconds)
            self.assertEqual(self.spawn.call_count, 2)
            self.assertEqual(codex._PREFLIGHT[sibling["metadata"]["codex_launch_key"]][0], 306)
            waiting = state["workers"][parent["run_id"]]
            self.assertEqual((waiting["status"], waiting["queue_event_id"], waiting["attempt_count"],
                              waiting["retry_count"]), ("retry_backoff", parent["queue_event_id"], 1, 1))
            self.assertEqual(state["queue"]["events"][sibling["queue_event_id"]]["status"], "waiting_capacity")
        for seconds in (306, 308):
            state = self._chair_tick(seconds)
            self._assert_task_retried(state, parent, model)
            resumed, = (w for w in state["workers"].values() if w["task_id"] == "U" and w["status"] == "running")
            self.assertEqual((resumed["queue_event_id"], resumed["attempt_count"], resumed["retry_count"]),
                             (sibling["queue_event_id"], 2, 0))
            self.assertEqual(self.spawn.call_count, 4)

    def test_startup_exit_precedes_due_retry(self):
        self._check_startup_before_retry("old")

    def test_startup_exit_precedes_retry_reloaded_to_same_model(self):
        self._check_startup_before_retry("new")

    def test_startup_exit_cools_original_model_after_failed_lane_reloads(self):
        state, parent, sibling = self._startup_retry_pair()
        self.local.write_text(json.dumps({"providers": {"codex2": {"codex": {"model": "new"}}}}))
        self.assertIs(self.reload.poll(self.config), self.config)
        self.config = self.reload.poll(self.config)
        self.assertEqual(self.config["providers"]["codex2"]["codex"]["model"], "new")
        state = self._chair_exit(state, self._model_rejection(sibling), seconds=6)
        self.assertEqual(self.spawn.call_count, 2)
        state = self._chair_tick(66)
        self.assertEqual(state["workers"][parent["run_id"]]["status"], "retry_backoff")
        resumed, = (w for w in state["workers"].values() if w["status"] == "running")
        self.assertEqual((resumed["queue_event_id"], resumed["metadata"]["codex_model"]),
                         (sibling["queue_event_id"], "new"))
        self.assertEqual(self.spawn.call_count, 3)
        self._assert_task_retried(self._chair_tick(306), parent)
        self.assertEqual(self.spawn.call_count, 4)

    def test_startup_exit_allows_retry_on_different_model(self):
        state, parent, sibling = self._startup_retry_pair("new")
        state = self._chair_exit(state, self._model_rejection(sibling), seconds=6)
        self._assert_task_retried(state, parent)
        self.assertEqual(codex._PREFLIGHT[sibling["metadata"]["codex_launch_key"]][0], 306)
        self.assertEqual(self.spawn.call_count, 3)

    def test_startup_live_sibling_does_not_delay_retry(self):
        _, parent, sibling = self._startup_retry_pair()
        Path(sibling["log_path"]).write_text(STARTUP_LOG)
        state = self._chair_tick(6)
        self._assert_task_retried(state, parent)
        self.assertEqual(state["workers"][sibling["run_id"]]["status"], "running")
        self.assertFalse(codex._PREFLIGHT[sibling["metadata"]["codex_launch_key"]][2])
        self.terminate.assert_not_called()

    def test_startup_quoted_tool_output_does_not_delay_retry(self):
        state, parent, sibling = self._startup_retry_pair()
        self.board["tasks"][1]["status"] = "blocked"
        quoted = json.dumps({"type": "item.completed", "item": {
            "type": "command_execution", "aggregated_output": self._model_rejection(sibling)}})
        state = self._chair_exit(state, quoted, seconds=6)
        self._assert_task_retried(state, parent)
        self.assertFalse(codex._PREFLIGHT[sibling["metadata"]["codex_launch_key"]][2])
        self.assertEqual(self.spawn.call_count, 3)

    def test_startup_orphan_cools_launch_without_recreating_event(self):
        _, _, state = self._startup_tasks()
        worker, = state["workers"].values()
        state["queue"]["events"].clear()
        Path(worker["log_path"]).write_text(STARTUP_LOG)
        self.alive.return_value = False
        runtime.poll_workers(self.config, state)
        self.assertFalse(state["workers"])
        self.assertFalse(state["queue"]["events"])
        self.assertEqual(codex._PREFLIGHT[worker["metadata"]["codex_launch_key"]][0], 300)

    def test_startup_history_never_extends_cooldown(self):
        _, _, state = self._startup_tasks()
        worker, = state["workers"].values()
        Path(worker["log_path"]).write_text(self._model_rejection(worker))
        self.alive.return_value = False
        with mock.patch.object(runtime, "note_startup_failure", wraps=codex.note_startup_failure) as record:
            runtime.poll_workers(self.config, state)
            self.assertEqual(worker["status"], "interrupted")
            self.seconds = 299
            for status in ("interrupted", "superseded", "retried", "retry_backoff", "fallback"):
                worker["status"] = status
                runtime.poll_workers(self.config, state)
                self.assertEqual(codex._PREFLIGHT[worker["metadata"]["codex_launch_key"]][0], 300)
            record.assert_called_once()

    def test_task_contract_probe_scope_reduced(self):
        self._check_task_model_probe(self._writing_task(), change={"write_scopes": ["a.py"]})

    def test_task_contract_probe_report_only(self):
        self._check_task_model_probe(self._writing_task(), change={"mutates_canonical": False, "write_scopes": []})

    def test_task_contract_probe_successor_branch(self):
        self._check_task_model_probe(self._writing_task(), change={"execution_branch": "codex/successor"})

    def test_task_contract_probe_unchanged(self):
        self._check_task_model_probe(self._writing_task())

    def test_task_contract_mode_only(self):
        self._check_task_model_probe(self._writing_task(), change={"mutates_canonical": False})

    def test_task_contract_failed_preflight_drops_revoked_scope(self):
        self._check_task_model_probe(self._writing_task(), change={"write_scopes": []}, compatible=False)

    def test_task_contract_waiting_event_replaced_before_retry_due(self):
        task = self._writing_task()
        self._task_tick_setup(task, models=("new",))
        state = self._chair_tick(0)
        original, = state["queue"]["events"]
        task["write_scopes"] = ["a.py"]
        state = self._chair_tick(2)
        current, = state["queue"]["events"]
        self.assertNotEqual(original, current)
        self.assertEqual(state["queue"]["events"][current]["status"], "waiting_capacity")
        self.spawn.assert_not_called()

    def test_task_contract_exited_parent_releases_slot_during_backoff(self):
        task = self._writing_task()
        self._task_tick_setup(task)
        state = self._chair_exit(self._chair_tick(0), TIMEOUT_LOG, seconds=1)
        parent, = state["workers"].values()
        self.assertEqual(parent["status"], "retry_backoff")
        task["execution_branch"] = "codex/successor"
        state = self._chair_tick(2)
        self.assertNotIn(parent["queue_event_id"], state["queue"]["events"])
        worker, = (w for w in state["workers"].values() if runtime.is_active_worker(w))
        self.assertEqual((worker["status"], worker["attempt_count"], worker["retry_count"]), ("running", 1, 0))
        self.assertEqual(self.spawn.call_count, 2)

    def _assert_original_task_retry(self, event_id):
        state = self._chair_tick(65)
        worker, = (w for w in state["workers"].values() if w["status"] == "running")
        self.assertEqual((worker["queue_event_id"], worker["attempt_count"], worker["retry_count"]), (event_id, 2, 1))
        self.assertEqual(self.spawn.call_count, 2)

    def test_task_contract_equivalent_scope_and_defaults_preserve_retry(self):
        task = self._writing_task()
        event_id = self._task_retry_after_disk_wait(task)
        task.pop("mutates_canonical")
        task.update(write_scopes=["b.py", "a.py", "a.py"], execution_branch=" codex/original ")
        self._assert_original_task_retry(event_id)

    def test_task_contract_explicit_default_branch_preserves_retry(self):
        task = self._writing_task()
        task.pop("execution_branch")
        event_id = self._task_retry_after_disk_wait(task)
        task["execution_branch"] = "codex/t"
        self._assert_original_task_retry(event_id)

    def test_task_contract_live_owner_keeps_workspace(self):
        task = self._writing_task()
        self._task_tick_setup(task)
        original, = self._chair_tick(0)["workers"].values()
        task.update(write_scopes=["a.py"], execution_branch="codex/successor")
        worker, = self._chair_tick(65)["workers"].values()
        self.assertEqual((worker["status"], worker["run_id"]), ("running", original["run_id"]))
        self.spawn.assert_called_once()
        self.terminate.assert_not_called()

    def test_task_contract_reviewer_ignores_owner_branch(self):
        task = dict(self._review_task(), execution_branch="codex2/original")
        event_id = self._task_retry_after_disk_wait(task)
        task["execution_branch"] = "codex2/successor"
        self._assert_original_task_retry(event_id)

    def _check_task_workspace(self, stage, change, *, replaced=True):
        task = dict(self._writing_task(), last_update="2026-12-13T00:00:00Z")
        render = watch_events.render_wakeup_message
        workspace = runtime.ensure_execution_workspace
        run = codex.subprocess.run
        retry = stage == "retry"
        first = stage == "first_probe"
        self._task_tick_setup(task, models=("old", "new") if first or retry else ("new",))
        self.base.write_text(json.dumps(self.config))
        self.reload = runtime.ModelReload(str(self.base))
        watch_events.render_wakeup_message.side_effect = render
        runtime.ensure_execution_workspace.side_effect = workspace
        self.enterContext(mock.patch.object(
            runtime, "_worktree_for_branch", side_effect=lambda root, branch, **kw: self.root / "existing" / branch))
        cli = self.probe.side_effect
        original = []
        probe_time = {"first_probe": 0, "recovery_probe": 65}.get(stage)

        def update():
            if change:
                task.update(change)
                if stage != "same_second":
                    task["last_update"] = "2026-12-13T00:00:01Z"

        def probe(command, **kwargs):
            if command[:2] == ["git", "check-ref-format"]:
                return run(command, **kwargs)
            result = cli(command, **kwargs)
            if command[-1] == "models" and self.seconds == probe_time:
                event, = runtime.load_event_queue(self.config)
                original.append(event["event_id"])
                update()
            return result

        # Only the Git ref check uses a real subprocess. Change the board
        # during the selected probe, never the reload's validation probe.
        self.probe.side_effect = probe
        state = self._chair_tick(0)
        if not first:
            event_id, = state["queue"]["events"]
            if retry:
                state = self._chair_exit(state, TIMEOUT_LOG, seconds=1)
                parent, = state["workers"].values()
                self.assertEqual(parent["status"], "retry_backoff")
            else:
                self.assertEqual(state["queue"]["events"][event_id]["status"], "waiting_capacity")
            if stage != "recovery_probe":
                original.append(event_id)
                update()
            self.config = self._reload_primary()
            state = self._chair_tick(65)
            self.assertEqual(original, [event_id])

        old_id, = original
        if replaced and stage in {"first_probe", "recovery_probe"}:
            self.assertFalse(state["queue"]["events"])
            self.spawn.assert_not_called()
        for seconds in ((2, 4) if first else (67, 69)):
            state = self._chair_tick(seconds)
            worker, = (w for w in state["workers"].values() if runtime.is_active_worker(w))
            self.assertEqual(worker["status"], "running")
            self.assertEqual(self.spawn.call_count, 1 + int(retry))
            self.assertEqual(list(state["queue"]["events"]), [worker["queue_event_id"]])
            self.assertEqual(worker["queue_event_id"] != old_id, replaced)
            self.assertEqual((worker["attempt_count"], worker["retry_count"]),
                             (2, 1) if retry and not replaced else (1, 0))

        launch = self.spawn.call_args
        argv = launch.args[0]
        branch = task["execution_branch"] or "codex/t"
        self.assertEqual(launch.kwargs["cwd"], self.root / "existing" / branch)
        self.assertEqual(launch.kwargs["env"]["ORCH_TASK_BRANCH"], branch)
        self.assertEqual(argv[argv.index("-C") + 1], str(launch.kwargs["cwd"]))
        self.assertEqual(argv[argv.index("--model") + 1], "old" if first else "new")
        prompt = argv[-1]
        self.assertIn(f"Task branch: `{branch}`", prompt)
        if branch != "codex/original":
            self.assertNotIn("codex/original", prompt)
        self.assertIn(f"write_scopes: `{json.dumps(task['write_scopes'])}`", prompt)
        self.assertEqual("本任務不修改 canonical source" in prompt, not task["mutates_canonical"])
        self.assertEqual("完成實作及檢查後 commit" in prompt, task["mutates_canonical"])

    def test_task_workspace_first_probe_rebuilds_scope(self):
        self._check_task_workspace("first_probe", {"write_scopes": ["a.py"]})

    def test_task_workspace_retry_uses_successor(self):
        self._check_task_workspace("retry", {"execution_branch": "codex/successor"})

    def test_task_workspace_recovery_returns_to_default_branch(self):
        self._check_task_workspace("recovery_probe", {"execution_branch": None})

    def test_task_workspace_retry_keeps_progress_and_budget(self):
        self._check_task_workspace("retry", {"next": "progress"}, replaced=False)

    def test_task_workspace_recovery_probe_rebuilds_report_instructions(self):
        self._check_task_workspace("recovery_probe", {"mutates_canonical": False, "write_scopes": []})

    def test_task_workspace_waiting_scope_changed_in_same_second(self):
        self._check_task_workspace("same_second", {"write_scopes": ["a.py"]})

    def test_task_workspace_recovery_unchanged(self):
        self._check_task_workspace("recovery_probe", None, replaced=False)

    def test_task_model_probe_reviewer_no_longer_eligible(self):
        self._check_task_model_probe(self._review_task(), change={"eligible_agents": {"owner": ["Codex2"], "reviewer": []}})

    def test_task_model_probe_owner_retry_blocked(self):
        self._check_task_model_probe({"id": "T", "owner": "Codex", "status": "in_progress"},
                                     change={"status": "blocked"}, retry=True)

    def test_task_model_probe_acceptance_retry_gated(self):
        self._check_task_model_probe(requested_task(), change={"external_gate": True}, retry=True)

    def test_task_environment_prepared_after_candidate_changed(self):
        task = self._review_task()
        self._task_tick_setup(task)
        prepare = codex.apply_worker_unit_env

        def finish_preparation(*args):
            unit = prepare(*args)
            task["candidate_generation"] = "next"
            return unit

        with mock.patch.object(codex, "apply_worker_unit_env", side_effect=finish_preparation) as prepare_env:
            state = self._chair_tick(0)
        prepare_env.assert_called_once()
        self.assertEqual(self.spawn.call_count, 0)
        self.assertFalse(state["queue"]["events"])

    def _enqueue_owned_job(self):
        self.task = {"id": "T", "owner": "Codex", "status": "in_progress"}
        self.board = {"tasks": [self.task]}
        self.enterContext(mock.patch.object(runtime, "load_status", return_value=self.board))
        event = {"event_id": "job", "target_agent": "codex", "task_id": "T", "message": "work",
                 "context_files": ["x"], "reason": "owned_in_progress_dispatch"}
        event["event_key"] = runtime.current_dispatch_event_key(self.config, event, {"T": self.task})
        self.assertTrue(event["event_key"])
        runtime.enqueue_event(self.config, event)

    def _startup_failure(self, *, sibling_status=None):
        self._mock_launch_io()
        self._enqueue_owned_job()
        state = runtime.load_runtime_state(self.config)
        runtime.process_queue(self.config, state, {})
        self.spawn.assert_called_once()
        self.spawn.reset_mock()
        worker = state["workers"][runtime.queue_status(state, "job")["run_id"]]
        if sibling_status:
            state["workers"]["other"] = dict(worker, run_id="other", status=sibling_status)
        self._fail_startup(state, worker)
        return state

    def _fail_job(self, state, worker, diagnostic):
        Path(worker["log_path"]).write_text(diagnostic + "\n")
        signal = runtime.detect_worker_failure_signal(worker)
        self.assertEqual(runtime.handle_worker_failure_signal(
            self.config, state, {}, worker, signal, current_mode="execution", live=False), (True, True))
        Path(worker["log_path"]).unlink()

    def _fail_startup(self, state, worker):
        self._fail_job(state, worker, STARTUP_LOG)

    def _next_tick(self, config, state):
        runtime.reconcile_queue_records(config, state)
        runtime.prune_event_queue(config, state)
        runtime.save_runtime_state(config, state)
        state = runtime.load_runtime_state(config)
        runtime.reconcile_queue_records(config, state)
        runtime.prune_event_queue(config, state)
        return state

    def _paused_lanes(self, config, state, report):
        return [runtime.is_agent_dispatch_paused(config, state, lane, provider_report=report)
                for lane in ("codex", "codex2")]

    def _quota_job(self, secondary_model):
        self._mock_shared_login()
        self.config["providers"]["codex2"]["codex"]["model"] = secondary_model
        self.config["ready_dispatcher"] = {"max_tasks_per_agent": 3, "helper_claim": {"enabled": False}}
        self.config["chair_review"] = {"enabled": True}
        self.config["worker_reassignment"] = {"enabled": True}
        self.base.write_text(json.dumps(self.config))
        self.reload = runtime.ModelReload(str(self.base))
        self._enqueue_owned_job()
        self.enterContext(mock.patch.object(watch_events, "load_status", return_value=self.board))
        self.enterContext(mock.patch.object(watch_events, "render_wakeup_message", return_value="work"))
        self.enterContext(mock.patch.object(watch_events, "selected_shared_files", return_value=[self.base]))
        self.enterContext(mock.patch.object(watch_events, "write_activity_log"))
        return runtime.load_runtime_state(self.config), runtime.load_provider_report(self.config)

    def _quota_tick(self, config, state):
        state = self._next_tick(config, state)
        report = runtime.load_provider_report(config)
        runtime.expire_provider_pauses(config, state, report)
        runtime.prune_unmatched_provider_pauses(config, config, state, report)
        runtime.prune_failure_streaks(state, self.board)
        return state, report

    def _dispatch_twice(self, config, state, report):
        for _ in range(2):
            runtime.dispatch_ready_tasks(config, state, report)
            runtime.process_queue(config, state, report)

    def _job_after_timeout(self):
        self.config["worker_retry"] = dict(ONE_RETRY, fallback_mode="none")
        state, report = self._quota_job("new")
        self._mock_clock()
        self.alive = self.enterContext(mock.patch.object(runtime, "pid_is_alive", return_value=False))
        runtime.process_queue(self.config, state, report)
        first, = state["workers"].values()
        self.seconds = 1
        self._fail_job(state, first, TIMEOUT_LOG)
        return state

    def _check_job_retry_disk_guard(self, slots, *, parent_alive=False):
        self._enable_disk_guard()
        state = self._job_after_timeout()
        self.config["ready_dispatcher"]["max_tasks_per_agent"] = slots
        starts = []
        for self.seconds in (10, 13, 15, 35, 55):
            state["disk_guard"]["dispatch_blocked"] = self.seconds < 15
            self.alive.return_value = parent_alive and self.seconds == 15
            state, report = self._quota_tick(self.config, state)
            runtime.retry_due_workers(self.config, state, report, runtime.datetime.now(timezone.utc))
            self._dispatch_twice(self.config, state, report)
            starts.append(self.spawn.call_count)
        self.assertEqual(starts, [1, 1, 1 if parent_alive else 2, 2, 2])
        worker, = (w for w in state["workers"].values() if w["status"] == "running")
        self.assertEqual((worker["queue_event_id"], worker["attempt_count"], worker["retry_count"]), ("job", 2, 1))

    def test_job_retry_disk_guard_single_slot(self):
        self._check_job_retry_disk_guard(1)

    def test_job_retry_disk_guard_spare_slots(self):
        self._check_job_retry_disk_guard(3)

    def test_job_retry_disk_guard_live_parent_keeps_slot(self):
        self._check_job_retry_disk_guard(1, parent_alive=True)

    def _check_job_retry_budget(self, *, startup):
        state = self._job_after_timeout()
        self.seconds = 10
        state, report = self._quota_tick(self.config, state)
        runtime.retry_due_workers(self.config, state, report, runtime.datetime.now(timezone.utc))
        worker, = (w for w in state["workers"].values() if w["status"] == "running")
        self.assertEqual((worker["attempt_count"], worker["retry_count"]), (2, 1))
        if startup:
            self.seconds = 11
            self._fail_startup(state, worker)
            self.config = self._reload_primary()
            self.seconds = 75
            state, report = self._quota_tick(self.config, state)
            self._dispatch_twice(self.config, state, report)
            worker, = (w for w in state["workers"].values() if w["status"] == "running")
        self.assertEqual(worker["queue_event_id"], "job")
        counts = worker["attempt_count"], worker["retry_count"]
        self.seconds += 1
        self._fail_job(state, worker, TIMEOUT_LOG)
        self.seconds += 10
        state, report = self._quota_tick(self.config, state)
        runtime.retry_due_workers(self.config, state, report, runtime.datetime.now(timezone.utc))
        expected = 3 if startup else 2
        self.assertEqual((counts, self.spawn.call_count), ((expected, 1), expected))

    def test_job_retry_budget_direct(self):
        self._check_job_retry_budget(startup=False)

    def test_job_retry_budget_after_native_exit(self):
        self._check_job_retry_budget(startup=True)

    def _leave_paused_pool(self):
        state, report = self._quota_job("new")
        old = report["providers"]["codex"]["identity"]
        runtime.pause_provider(state, "codex", "quota", kind="quota", reset_seconds=3600, identity=old)
        resume_at = state["provider_pauses"]["pool:" + old["quota_pool"]]["resume_at"]
        runtime.process_queue(self.config, state, report)
        record = runtime.queue_status(state, "job")
        self.assertEqual((record["status"], record["attempt_count"]), ("waiting_capacity", 0))
        config = self._reload_primary()
        state, report = self._quota_tick(config, state)
        self.assertEqual(self._paused_lanes(config, state, report), [False, False])
        self.assertEqual(runtime.active_provider_pause_records(state), [])
        self.assertFalse(runtime.lane_has_recorded_pause(state, "codex"))
        self.assertEqual(runtime.chair_review_reason(state, {}, self.board, config), "operational_review")
        return config, state, old, datetime.fromtimestamp(resume_at, timezone.utc)

    def test_quota_survives_model_round_trip_until_reset(self):
        config, state, old, reset = self._leave_paused_pool()
        self.local.write_text("{}")
        self.assertIs(self.reload.poll(config), config)
        config = self.reload.poll(config)
        state, report = self._quota_tick(config, state)
        self.assertEqual(report["providers"]["codex"]["identity"], old)
        record = runtime.queue_status(state, "job")
        with mock.patch.object(runtime, "datetime", wraps=datetime) as clock:
            clock.now.return_value = runtime.parse_runtime_timestamp(record["next_retry_at"]) + timedelta(seconds=1)
            self.assertLess(clock.now.return_value, reset)
            self.assertEqual(runtime.expire_provider_pauses(config, state, report), [])
            self._dispatch_twice(config, state, report)
            self.assertEqual((self.spawn.call_count, record["status"], record["attempt_count"]),
                             (0, "waiting_capacity", 0))
            self.assertEqual(self._paused_lanes(config, state, report), [True, False])
            self.assertEqual(len(runtime.active_provider_pause_records(state)), 1)
            clock.now.return_value = reset + timedelta(seconds=1)
            state, report = self._quota_tick(config, state)
            self._dispatch_twice(config, state, report)
        self.spawn.assert_called_once()
        record = runtime.queue_status(state, "job")
        self.assertEqual((record["status"], record["attempt_count"]), ("started", 1))
        self.assertEqual(state["workers"][record["run_id"]]["identity"], old)

    def test_quota_stops_late_override_while_new_pool_runs(self):
        config, state, old, reset = self._leave_paused_pool()
        state, report = self._quota_tick(config, state)
        with mock.patch.object(runtime, "datetime", wraps=datetime) as clock:
            clock.now.return_value = reset - timedelta(minutes=30)
            self._dispatch_twice(config, state, report)
            worker = state["workers"][runtime.queue_status(state, "job")["run_id"]]
            self.assertEqual(worker["metadata"]["codex_model"], "new")
            runtime.enqueue_event(config, {"event_id": "late", "target_agent": "codex2", "message": "work",
                                           "context_files": ["x"], "metadata": {"model_preference": "old"}})
            runtime.process_queue(config, state, report)
            record = runtime.queue_status(state, "late")
            self.assertEqual((self.spawn.call_count, record["status"], record["attempt_count"]),
                             (1, "waiting_capacity", 0))
            state, report = self._quota_tick(config, state)
            self.assertEqual(self._paused_lanes(config, state, report), [False, False])
            self.assertEqual(runtime.chair_review_reason(state, {}, self.board, config), "operational_review")
            clock.now.return_value = reset + timedelta(seconds=1)
            state, report = self._quota_tick(config, state)
            self._dispatch_twice(config, state, report)
        self.assertEqual(self.spawn.call_count, 2)
        self.assertEqual(state["workers"][runtime.queue_status(state, "late")["run_id"]]["identity"], old)

    def test_quota_is_retired_after_actual_account_change(self):
        config, state, old, _ = self._leave_paused_pool()
        self.assertIn("pool:" + old["quota_pool"], state["provider_pauses"])
        (self.root / "auth.json").write_text('{"tokens":{"account_id":"other-login"}}')
        runtime.write_provider_capabilities(config)
        state, report = self._quota_tick(config, state)
        self.assertNotEqual(report["providers"]["codex"]["identity"]["fingerprint"], old["fingerprint"])
        self.assertEqual(state["provider_pauses"], {})

    def test_quota_survives_auth_recovery_on_the_new_model(self):
        config, state, old, _ = self._leave_paused_pool()
        report = runtime.load_provider_report(config)
        runtime.pause_provider(state, "codex", "login expired", kind="auth",
                               identity=report["providers"]["codex"]["identity"])
        self.assertEqual(self._paused_lanes(config, state, report), [True, True])
        self.assertTrue(runtime.apply_chair_provider_action(
            config, state, {"agent": "Codex", "action": "clear_pause", "reason": "login restored"}))
        self.assertEqual(self._paused_lanes(config, state, report), [False, False])
        self.assertEqual(set(state["provider_pauses"]), {"pool:" + old["quota_pool"]})

    def test_quota_survives_lane_clear_and_deadlock_probe_with_an_earlier_auth_pause(self):
        self._mock_shared_login()
        state = runtime.load_runtime_state(self.config)
        report = runtime.load_provider_report(self.config)
        identity = report["providers"]["codex"]["identity"]
        runtime.pause_provider(state, "codex", "login expired", kind="auth", identity=identity)
        runtime.pause_provider(state, "codex", "quota", kind="quota", reset_seconds=3600, identity=identity)
        self.assertFalse(runtime.apply_chair_provider_action(
            self.config, state, {"agent": "Codex", "action": "clear_pause", "reason": "login restored"}))
        self.assertTrue(runtime.break_full_deadlock(self.config, state, {"tasks": [{"id": "T", "status": "todo"}]}))
        self.assertEqual(set(state["provider_pauses"]), {"pool:" + identity["quota_pool"]})
        self.assertEqual(self._paused_lanes(self.config, state, report), [True, True])

    def _failed_quota_job(self, secondary_model="old"):
        state, report = self._quota_job(secondary_model)
        runtime.process_queue(self.config, state, report)
        self.spawn.assert_called_once()
        self.spawn.reset_mock()
        worker = state["workers"][runtime.queue_status(state, "job")["run_id"]]
        Path(worker["log_path"]).write_text(json.dumps({"type": "turn.failed", "error": {
            "message": "You've hit your usage limit. Resets in 6h."}}))
        signal = runtime.detect_worker_failure_signal(worker)
        self.assertEqual(runtime.handle_worker_failure_signal(
            self.config, state, report, worker, signal, current_mode="execution", live=False), (True, True))
        self.assertEqual(state["failure_streaks"]["T:owner"]["last_failure_kind"], "quota_terminal")
        pause = state["provider_pauses"]["pool:" + worker["identity"]["quota_pool"]]
        return state, datetime.fromtimestamp(pause["resume_at"], timezone.utc)

    def _check_quota_reset(self, *, reload_model, secondary_model="old"):
        state, reset = self._failed_quota_job(secondary_model)
        config = self._reload_primary() if reload_model else self.config
        state, report = self._quota_tick(config, state)
        waiting = {"reason": "owned_in_progress_dispatch", "target_agent": "Codex"}
        self.assertTrue(runtime.task_waiting_on_chair_reassignment(state, self.task, **waiting))
        self._dispatch_twice(config, state, report)
        self.spawn.assert_not_called()
        with mock.patch.object(runtime, "datetime", wraps=datetime) as clock:
            clock.now.return_value = reset + timedelta(seconds=1)
            state, report = self._quota_tick(config, state)
            self.assertEqual(state["provider_pauses"], {})
            self.assertEqual(self._paused_lanes(config, state, report), [False, False])
            self._dispatch_twice(config, state, report)
        self.assertEqual((self.spawn.call_count, runtime.task_waiting_on_chair_reassignment(
            state, self.task, **waiting)), (1, False))
        self.assertEqual([(w["task_id"], w["metadata"]["codex_model"]) for w in state["workers"].values()],
                         [("T", "new" if reload_model else "old")])

    def test_quota_reset_releases_unchanged_owner(self):
        self._check_quota_reset(reload_model=False)

    def test_quota_reset_releases_owner_after_lane_moves(self):
        self._check_quota_reset(reload_model=True)

    def test_quota_reset_releases_owner_after_both_lanes_leave_pool(self):
        self._check_quota_reset(reload_model=True, secondary_model="new")

    def test_quota_reset_matches_failed_workers_across_lanes_and_preserves_other_waits(self):
        state, report = self._quota_job("old")
        for task, model in (("peer", "old"), ("other", "new")):
            self.board["tasks"].append({"id": task, "owner": "Codex2", "status": "in_progress"})
            runtime.enqueue_event(self.config, {"event_id": task, "task_id": task, "target_agent": "codex2",
                                                "message": "work", "context_files": ["x"],
                                                "metadata": {"model_preference": model}})
        runtime.process_queue(self.config, state, report)
        workers = {w["task_id"]: w for w in state["workers"].values()}
        old, new = workers["peer"]["identity"], workers["other"]["identity"]
        self.assertEqual(workers["T"]["identity"], old)
        self.assertNotEqual(old["quota_pool"], new["quota_pool"])
        runtime.pause_provider(state, "codex2", "quota", kind="quota", reset_seconds=3600, identity=old)
        runtime.pause_provider(state, "codex2", "quota", kind="quota", reset_seconds=7200, identity=new)
        reset = datetime.fromtimestamp(state["provider_pauses"]["pool:" + old["quota_pool"]]["resume_at"],
                                       timezone.utc)
        for task in ("newer", "auth"):
            self.board["tasks"].append({"id": task, "owner": "Codex2", "status": "in_progress"})
            workers[task] = dict(workers["peer"], task_id=task)
        for task, worker in workers.items():
            reason = "authentication failed" if task == "auth" else "You've hit your usage limit."
            failure = runtime.register_worker_failure_streak(self.config, state, worker, reason, terminal=True)
            self.assertTrue(failure["awaiting_chair"])
            if task == "newer":
                failure["last_failure_at"] = (reset + timedelta(seconds=1)).isoformat()
        config = self._reload_primary()
        state, report = self._quota_tick(config, state)
        with mock.patch.object(runtime, "datetime", wraps=datetime) as clock:
            clock.now.return_value = reset + timedelta(seconds=2)
            self.assertEqual(runtime.expire_provider_pauses(config, state, report), ["pool:" + old["quota_pool"]])
            self.assertEqual(set(state["provider_pauses"]), {"pool:" + new["quota_pool"]})
            self.assertEqual(set(state["failure_streaks"]), {"other:owner", "newer:owner", "auth:owner"})
            clock.now.return_value = reset + timedelta(hours=2)
            self.assertEqual(runtime.expire_provider_pauses(config, state, report), ["pool:" + new["quota_pool"]])
            self.assertEqual(set(state["failure_streaks"]), {"newer:owner", "auth:owner"})

    def _check_paused_reload(self, source, *, pause_old=False):
        self._mock_shared_login(models=("new",) if source == "preflight" else ("old", "new"))
        self.config["providers"]["codex2"]["codex"]["model"] = "new"
        self.config["ready_dispatcher"] = {"max_tasks_per_agent": 3}
        self.base.write_text(json.dumps(self.config))
        self.reload = runtime.ModelReload(str(self.base))
        self._enqueue_owned_job()
        state = runtime.load_runtime_state(self.config)
        report = runtime.load_provider_report(self.config)
        runtime.process_queue(self.config, state, report)
        record = runtime.queue_status(state, "job")
        attempts = 0 if source == "preflight" else 1
        self.assertEqual(self.spawn.call_count, attempts)
        self.spawn.reset_mock()
        if source == "preflight":
            self.assertIn("does not list", record["blocked_reason"])
        elif source == "startup":
            self._fail_startup(state, state["workers"][record["run_id"]])
        else:
            parent = record["run_id"]
            self.enterContext(mock.patch.object(runtime, "pid_is_alive", return_value=False))
            runtime.schedule_worker_retry(self.config, state["workers"][parent], "transient")
        if source != "retry":
            self.assertEqual(record["status"], "waiting_capacity")

        lane = "codex" if pause_old else "codex2"
        runtime.pause_provider(state, lane, "quota", kind="quota", reset_seconds=3600,
                               identity=report["providers"][lane]["identity"])
        self.assertEqual(self._paused_lanes(self.config, state, report), [pause_old, not pause_old])
        config = self._reload_primary()
        state = self._next_tick(config, state)
        report = runtime.load_provider_report(config)
        runtime.expire_provider_pauses(config, state, report)
        runtime.prune_unmatched_provider_pauses(config, config, state, report)
        self.assertEqual(self._paused_lanes(config, state, report), [not pause_old] * 2)

        def deliver_due():
            target = state["workers"][parent] if source == "retry" else runtime.queue_status(state, "job")
            target["next_retry_at"] = "2000-01-01T00:00:00Z"
            runtime.retry_due_workers(config, state, report, datetime.now(timezone.utc))
            runtime.dispatch_ready_tasks(config, state, report)
            self.assertEqual([event["event_id"] for event in runtime.load_event_queue(config)], ["job"])
            runtime.process_queue(config, state, report)
            return target

        if not pause_old:
            held = deliver_due()
            self.assertEqual((self.spawn.call_count, held["status"], held["attempt_count"]),
                             (0, "retry_backoff" if source == "retry" else "waiting_capacity", attempts))
            self.assertGreater(runtime.parse_runtime_timestamp(held["next_retry_at"]), datetime.now(timezone.utc))
            if source == "retry":
                self.assertEqual(held["retry_count"], 1)
            state = self._next_tick(config, state)
            for pause in state["provider_pauses"].values():
                pause["resume_at"] = 1
            self.assertTrue(runtime.expire_provider_pauses(config, state, report))
        deliver_due()
        state = self._next_tick(config, state)
        runtime.retry_due_workers(config, state, report, datetime.now(timezone.utc))
        runtime.process_queue(config, state, report)
        self.spawn.assert_called_once()
        running = [w for w in state["workers"].values() if w["status"] == "running"]
        self.assertEqual([(w["queue_event_id"], w["attempt_count"], w["metadata"]["codex_model"])
                          for w in running], [("job", attempts + 1, "new")])

    def test_preflight_queue_waits_for_reloaded_pool(self):
        self._check_paused_reload("preflight")

    def test_startup_queue_waits_for_reloaded_pool(self):
        self._check_paused_reload("startup")

    def test_worker_retry_waits_for_reloaded_pool(self):
        self._check_paused_reload("retry")

    def test_preflight_queue_can_leave_paused_pool(self):
        self._check_paused_reload("preflight", pause_old=True)

    def test_worker_retry_can_leave_paused_pool(self):
        self._check_paused_reload("retry", pause_old=True)

    def _check_model_preference(self, source, *, shared=False):
        self._mock_shared_login()
        self.config["ready_dispatcher"] = {"max_tasks_per_agent": 3}
        event = {"event_id": "job", "target_agent": "codex", "message": "work", "context_files": ["x"]}
        if source == "agent":
            self.config["agents"]["codex"]["model_preference"] = "old"
        elif source == "provider":
            self.config["providers"]["codex"]["model_preference"] = {"default": "old"}
        elif source == "event":
            event["metadata"] = {"model_preference": "old"}
        if shared:
            for provider in self.config["providers"].values():
                provider["codex"]["quota_scope"] = "shared"
        self.base.write_text(json.dumps(self.config))
        self.reload = runtime.ModelReload(str(self.base))
        original = runtime.load_provider_report(self.config)
        config = self._reload_primary()
        report = runtime.load_provider_report(config)
        old = original["providers"]["codex"]["identity"]
        default = report["providers"]["codex"]["identity"].copy()
        state = runtime.load_runtime_state(config)
        runtime.enqueue_event(config, event)
        runtime.process_queue(config, state, report)
        worker = state["workers"][runtime.queue_status(state, "job")["run_id"]]
        command = self.spawn.call_args.args[0]
        model = "old" if source else "new"
        self.assertEqual((command[command.index("--model") + 1], worker["metadata"]["codex_model"]), (model, model))
        with self.subTest(check="worker pool"):
            self.assertEqual(worker["identity"], old if source else default)
        runtime.pause_provider(state, "codex", "quota", kind="quota", reset_seconds=3600,
                               identity=worker["identity"])
        with self.subTest(check="paused lanes"):
            self.assertEqual(self._paused_lanes(config, state, report), [True, bool(source or shared)])
        self.assertEqual(report["providers"]["codex"]["identity"], default)

        # The next delivery must check the requested pool even when the
        # provider default is available, and vice versa.
        runtime.clear_provider_pause(state, "codex")
        runtime.pause_provider(state, "codex2", "quota", kind="quota", reset_seconds=3600, identity=old)
        runtime.enqueue_event(config, dict(event, event_id="next"))
        runtime.process_queue(config, state, report)
        held = bool(source or shared)
        self.assertEqual(self.spawn.call_count, 1 if held else 2)
        if held:
            record = runtime.queue_status(state, "next")
            self.assertEqual((record["status"], record["attempt_count"]), ("waiting_capacity", 0))
            runtime.clear_provider_pause(state, "codex2")
            if not shared:
                runtime.pause_provider(state, "codex", "quota", kind="quota", reset_seconds=3600, identity=default)
            record["next_retry_at"] = "2000-01-01T00:00:00Z"
            runtime.process_queue(config, state, report)
            self.assertEqual(self.spawn.call_count, 2)
            self.assertEqual(state["workers"][record["run_id"]]["identity"], old)

    def test_agent_model_preference_controls_quota_after_reload(self):
        self._check_model_preference("agent")

    def test_provider_model_preference_controls_quota_after_reload(self):
        self._check_model_preference("provider")

    def test_event_model_preference_controls_quota_after_reload(self):
        self._check_model_preference("event")

    def test_no_model_preference_uses_reloaded_pool(self):
        self._check_model_preference(None)

    def test_explicit_shared_scope_wins_over_event_preference(self):
        self._check_model_preference("event", shared=True)

    def test_active_event_override_does_not_block_new_work_in_a_different_pool(self):
        self._mock_shared_login()
        self.config["ready_dispatcher"] = {"max_tasks_per_agent": 3}
        self.base.write_text(json.dumps(self.config))
        self.reload = runtime.ModelReload(str(self.base))
        config = self._reload_primary()
        report = runtime.load_provider_report(config)
        state = runtime.load_runtime_state(config)
        runtime.enqueue_event(config, {"event_id": "pinned", "target_agent": "codex",
                                       "message": "work", "context_files": ["x"],
                                       "metadata": {"model_preference": "old"}})
        runtime.process_queue(config, state, report)
        worker = state["workers"][runtime.queue_status(state, "pinned")["run_id"]]
        runtime.pause_provider(state, "codex", "quota", kind="quota", reset_seconds=3600,
                               identity=worker["identity"])
        self.assertEqual(self._paused_lanes(config, state, report), [True, True])
        status = {"tasks": [{"id": "T", "owner": "Codex", "status": "in_progress"}]}
        with (
            mock.patch.object(runtime, "load_status", return_value=status),
            mock.patch.object(watch_events, "load_status", return_value=status),
            mock.patch.object(watch_events, "render_wakeup_message", return_value="work"),
            mock.patch.object(watch_events, "selected_shared_files", return_value=[self.base]),
            mock.patch.object(watch_events, "write_activity_log"),
        ):
            self.assertTrue(runtime.dispatch_ready_tasks(config, state, report))
            runtime.process_queue(config, state, report)
        self.assertEqual(self.spawn.call_count, 2)
        self.assertEqual({w["task_id"]: w["metadata"]["codex_model"] for w in state["workers"].values()},
                         {None: "old", "T": "new"})

    def test_queued_override_keeps_its_pause_when_both_lane_defaults_move(self):
        self._mock_shared_login()
        self.config["providers"]["codex2"]["codex"]["model"] = "new"
        self.config["ready_dispatcher"] = {"max_tasks_per_agent": 3}
        self.base.write_text(json.dumps(self.config))
        self.reload = runtime.ModelReload(str(self.base))
        state = runtime.load_runtime_state(self.config)
        old = runtime.load_provider_report(self.config)["providers"]["codex"]["identity"]
        runtime.pause_provider(state, "codex", "quota", kind="quota", reset_seconds=3600, identity=old)
        event = {"target_agent": "codex", "message": "work", "context_files": ["x"]}
        runtime.enqueue_event(self.config, dict(event, event_id="pinned", metadata={"model_preference": "old"}))
        runtime.enqueue_event(self.config, dict(event, event_id="default"))
        config = self._reload_primary()
        state = self._next_tick(config, state)
        report = runtime.load_provider_report(config)
        runtime.prune_unmatched_provider_pauses(config, config, state, report)
        runtime.process_queue(config, state, report)
        pinned = runtime.queue_status(state, "pinned")
        self.assertEqual((pinned["status"], pinned["attempt_count"]), ("waiting_capacity", 0))
        self.spawn.assert_called_once()
        default = state["workers"][runtime.queue_status(state, "default")["run_id"]]
        self.assertEqual(default["metadata"]["codex_model"], "new")
        runtime.clear_provider_pause(state, "codex")
        pinned["next_retry_at"] = "2000-01-01T00:00:00Z"
        runtime.process_queue(config, state, report)
        worker = state["workers"][pinned["run_id"]]
        self.assertEqual(worker["identity"], old)
        runtime.schedule_worker_retry(config, worker, "transient")
        runtime.pause_provider(state, "codex", "quota", kind="quota", reset_seconds=3600, identity=old)
        state = self._next_tick(config, state)
        runtime.prune_unmatched_provider_pauses(config, config, state, report)
        retry = state["workers"][worker["run_id"]]
        retry["next_retry_at"] = "2000-01-01T00:00:00Z"
        runtime.retry_due_workers(config, state, report, datetime.now(timezone.utc))
        self.assertEqual((retry["status"], self.spawn.call_count), ("retry_backoff", 2))
        runtime.clear_provider_pause(state, "codex")
        retry["next_retry_at"] = "2000-01-01T00:00:00Z"
        runtime.retry_due_workers(config, state, report, datetime.now(timezone.utc))
        self.assertEqual(self.spawn.call_count, 3)
        self.assertEqual(state["workers"][retry["superseded_by_run_id"]]["identity"], old)
        self.assertEqual(default["identity"], report["providers"]["codex"]["identity"])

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
        self._assert_single_recovery(state)

    def _assert_single_recovery(self, state):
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
        state["resource_guard"]["memory_pressure_some_avg10"] = 0
        self._assert_single_recovery(state)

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
        state["disk_guard"]["dispatch_blocked"] = False
        self.config["supervisor"].pop("disk_guard")
        self._assert_single_recovery(state)

    def test_startup_retry_prunes_stale_assignment(self):
        state = self._startup_failure()
        self.task["owner"] = "Codex2"
        state = self._next_tick(self.config, state)
        self.assertNotIn("job", state["queue"]["events"])
        self.assertEqual(runtime.load_event_queue(self.config), [])

    def test_startup_failure_with_retried_parent_keeps_queue_ownership(self):
        state = self._startup_failure(sibling_status="retried")
        state = self._next_tick(self.config, state)
        self.assertIn("job", state["queue"]["events"])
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
        log.write_text("Error: unknown configuration field `ask_for_approval` for -c/--config.\n")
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
        for output in (rejection, invalid, sandbox, "Error: unknown configuration field"):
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
