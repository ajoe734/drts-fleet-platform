from __future__ import annotations

import json
import os
import subprocess
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from typing import Any
from unittest.mock import patch

from control_plane.infra import runtime_repo
from control_plane.runtime import supervisor_runtime as runtime
from control_plane.usecases.supervisor_tick import (
    SupervisorTickOptions,
    SupervisorTickPorts,
    SupervisorTickRunner,
    TickPhase,
    build_tick_plan,
)


def recording_ports(calls: list[str], *, focus_mode: str) -> SupervisorTickPorts:
    state: dict[str, Any] = {
        "supervisor": {},
        "workers": {},
        "queue": {"events": {}},
    }

    def record(name: str, result: Any = False):
        def callback(*_args: Any, **_kwargs: Any) -> Any:
            calls.append(name)
            return result

        return callback

    return SupervisorTickPorts(
        utc_now=record("utc_now", "2026-07-18T00:00:00Z"),
        current_pid=record("current_pid", 42),
        notify=record("notify", None),
        load_runtime_state=record("load_runtime_state", state),
        save_runtime_state=record("save_runtime_state", None),
        refresh_control_plane_summary=record("refresh_summary", None),
        load_status=record("load_status", {"execution_mode": focus_mode}),
        load_provider_report=record("load_provider_report", {}),
        safe_load_approval_state=record("load_approvals", {"pending": []}),
        ensure_candidate_lifecycle_migration=record("migrate_candidate", False),
        write_supervisor_pid=record("write_pid", None),
        write_activity_log=record("activity_log", None),
        console_log=record("console_log", None),
        desired_focus_mode=record("desired_focus_mode", focus_mode),
        update_mode_metadata=record("update_mode", None),
        reap_finished_children=record("reap_children", 0),
        maintain_disk_guard=record("disk_guard", False),
        expire_provider_pauses=record("expire_pauses", []),
        prune_stale_approvals=record("prune_approvals", []),
        run_scan=record("scan", False),
        poll_workers=record("poll_workers", False),
        cleanup_inactive_worker_worktrees=record("cleanup_worktrees", False),
        reconcile_queue_records=record("reconcile_queue", False),
        prune_event_queue=record("prune_queue", False),
        prune_completed_dispatch_pauses=record("prune_dispatch_pauses", False),
        prune_unmatched_provider_pauses=record("prune_provider_pauses", False),
        prune_failure_streaks=record("prune_failure_streaks", False),
        refresh_chair_review_state=record("refresh_chair", False),
        ensure_planning_baton_dispatch=record("planning_baton", False),
        queue_chair_review=record("queue_chair", False),
        break_full_deadlock=record("break_deadlock", False),
        dispatch_ready_tasks=record("dispatch_ready", False),
        process_queue=record("process_queue", False),
        sync_github_bus=record("github_sync", False),
        trim_worker_history=record("trim_workers", None),
        trim_seen_events=record("trim_events", None),
        log_runtime_summary=record("runtime_summary", None),
    )


class SupervisorTickPlanTests(unittest.TestCase):
    def test_planning_mode_has_no_execution_phase(self) -> None:
        plan = build_tick_plan("planning")

        self.assertEqual(
            plan.phases,
            (
                TickPhase.RECONCILE,
                TickPhase.PLANNING,
                TickPhase.DELIVERY,
                TickPhase.FINALIZE,
            ),
        )

    def test_unknown_mode_fails_closed_to_execution_plan(self) -> None:
        plan = build_tick_plan("unexpected")

        self.assertEqual(plan.focus_mode, "execution")
        self.assertIn(TickPhase.EXECUTION, plan.phases)


class SupervisorTickRunnerTests(unittest.TestCase):
    def test_scan_expires_pauses_once_on_the_final_snapshot(self) -> None:
        calls: list[str] = []
        runner = SupervisorTickRunner(recording_ports(calls, focus_mode="execution"))
        runner.run({"supervisor": {}, "watcher": {}}, SupervisorTickOptions(watch=True))
        self.assertEqual(calls.count("load_provider_report"), 1)
        self.assertEqual(calls.count("poll_workers"), 1)
        self.assertEqual(calls.count("save_runtime_state"), 2)
        self.assertLess(calls.index("poll_workers"), calls.index("save_runtime_state"))
        self.assertLess(calls.index("save_runtime_state"), calls.index("scan"))
        self.assertEqual(calls.count("reconcile_queue"), 2)
        self.assertEqual(calls.count("expire_pauses"), 1)
        self.assertLess(calls.index("scan"), calls.index("expire_pauses"))
        self.assertLess(calls.index("expire_pauses"), calls.index("dispatch_ready"))

    def test_planning_tick_excludes_execution_policies(self) -> None:
        calls: list[str] = []
        runner = SupervisorTickRunner(recording_ports(calls, focus_mode="planning"))

        result = runner.run(
            {"supervisor": {}, "watcher": {}},
            SupervisorTickOptions(watch=False, manage_pid_file=False),
        )

        self.assertEqual(result.focus_mode, "planning")
        self.assertIn("planning_baton", calls)
        self.assertNotIn("queue_chair", calls)
        self.assertNotIn("dispatch_ready", calls)
        self.assertLess(calls.index("save_runtime_state"), calls.index("refresh_summary"))
        self.assertLess(calls.index("refresh_summary"), calls.index("runtime_summary"))

    def test_execution_tick_orders_reconcile_policy_delivery_finalize(self) -> None:
        calls: list[str] = []
        runner = SupervisorTickRunner(recording_ports(calls, focus_mode="execution"))

        result = runner.run(
            {"supervisor": {}, "watcher": {}},
            SupervisorTickOptions(watch=False, manage_pid_file=False),
        )

        self.assertEqual(result.focus_mode, "execution")
        ordered = [
            "migrate_candidate",
            "poll_workers",
            "save_runtime_state",
            "disk_guard",
            "cleanup_worktrees",
            "refresh_chair",
            "queue_chair",
            "dispatch_ready",
            "process_queue",
            "github_sync",
            "save_runtime_state",
            "refresh_summary",
        ]
        self.assertEqual([call for call in calls if call in ordered], ordered)

    def test_failed_write_does_not_publish_a_summary_or_start_unrecorded_work(self) -> None:
        for fail_on in (1, 2):
            with self.subTest(fail_on=fail_on):
                calls = []

                def save(*_args):
                    calls.append("save")
                    if calls.count("save") == fail_on:
                        raise OSError("disk full")

                ports = replace(recording_ports(calls, focus_mode="execution"), save_runtime_state=save)
                result = SupervisorTickRunner(ports).run({}, SupervisorTickOptions(watch=False))
                self.assertFalse(result.saved)
                self.assertEqual(calls.count("save"), fail_on)
                self.assertEqual(calls.count("console_log"), 1)
                self.assertNotIn("refresh_summary", calls)
                self.assertEqual(calls.count("dispatch_ready"), fail_on - 1)


class SupervisorTickPersistenceTests(unittest.TestCase):
    def setUp(self) -> None:
        root = Path(self.enterContext(TemporaryDirectory()))
        self.path = root / "state.json"
        self.config = {
            "paths": {
                "state_file": str(self.path),
                "status_file": str(root / "board.json"),
                "approval_queue": str(root / "approvals.json"),
                "activity_log": str(root / "events.jsonl"),
                "event_queue": str(root / "queue.jsonl"),
            },
            "schema": {
                "tasks_path": "tasks", "handoffs_path": "handoffs", "task_id_field": "id",
                "assignee_field": "owner", "reviewer_field": "reviewer", "status_field": "status",
            },
            "agents": {"a": {"display_name": "A"}, "b": {"display_name": "B"}},
            "supervisor": {"deadlock_breaker_enabled": False},
            "ready_dispatcher": {"enabled": False},
            "chair_review": {"enabled": False},
        }
        (root / "board.json").write_text(json.dumps({"tasks": [
            {"id": "T", "status": "done", "owner": "A", "candidate_lifecycle_version": 1,
             "worker_outcomes": {"exit": {"command": "handoff", "outcome": "advanced"}}},
            {"id": "U", "status": "in_progress", "owner": "B", "candidate_lifecycle_version": 1},
        ]}))
        self.now = "2026-12-29T12:00:00Z"
        self.enterContext(patch.object(runtime, "utc_now", side_effect=lambda: self.now))
        for name in ("_sd_notify", "refresh_control_plane_summary", "maintain_disk_guard",
                     "cleanup_inactive_worker_worktrees", "sync_github_bus"):
            self.enterContext(patch.object(runtime, name, return_value=False))

    def test_run_once_publishes_reaped_child_and_live_lease_before_slow_work(self) -> None:
        live = self.enterContext(subprocess.Popen(
            [sys.executable, "-c", "input()"], stdin=subprocess.PIPE,
        ))
        self.addCleanup(live.communicate, b"\n", timeout=5)
        exited = self.enterContext(subprocess.Popen([sys.executable, "-c", "pass"]))
        # Leave the exited child waitable for the real supervisor reaper.
        os.waitid(os.P_PID, exited.pid, os.WEXITED | os.WNOWAIT)
        state = runtime_repo.default_state()
        previous = "2026-12-29T11:59:00Z"
        state["supervisor"].update(pid=1, last_heartbeat_at=previous, last_tick_completed_at=previous)
        state["workers"] = {
            "exit": {"status": "running", "run_id": "exit", "agent_id": "a",
                     "task_id": "T", "pid": exited.pid, "queue_event_id": "first"},
            "live": {"status": "running", "run_id": "live", "agent_id": "b",
                     "task_id": "U", "pid": live.pid, "queue_event_id": "second"},
        }
        Path(self.config["paths"]["event_queue"]).write_text(
            '{"event_id":"first","task_id":"T"}\n{"event_id":"second","task_id":"U"}\n'
        )
        state["provider_pauses"]["a"] = {"kind": "maintenance"}
        runtime_repo.save_runtime_state(self.config, state)
        self.config["supervisor"]["max_worker_history"] = 1
        entered, release = Event(), Event()
        snapshots = []

        def observe(*_args):
            snapshots.append(json.loads(self.path.read_text()))
            return False

        def block_sync(*_args):
            entered.set()
            self.assertTrue(release.wait(10))
            return False

        runtime.maintain_disk_guard.side_effect = observe
        runtime.cleanup_inactive_worker_worktrees.side_effect = observe
        runtime.sync_github_bus.side_effect = block_sync
        started = self.now
        with ThreadPoolExecutor(max_workers=1) as pool:
            tick = pool.submit(runtime.run_once, self.config, watch=True, quiet=True)
            try:
                if not entered.wait(5):
                    tick.result(timeout=1)
                    self.fail("sync did not start")
                self.now = "2026-12-29T12:02:00Z"
                self.assertFalse(tick.done())
                snapshots.append(json.loads(self.path.read_text()))
                self.assertEqual(len(snapshots), 3)
                for snapshot in snapshots:
                    supervisor = snapshot["supervisor"]
                    self.assertEqual(supervisor["last_heartbeat_at"], started)
                    self.assertEqual(supervisor["last_tick_completed_at"], previous)
                    self.assertEqual(supervisor["tick"]["started_at"], started)
                    self.assertNotEqual(supervisor["tick"]["phase"], "complete")
                    self.assertEqual(supervisor["pid"], os.getpid())
                    self.assertEqual(supervisor["mode_occupancy"]["execution"]["running"], 1)
                    self.assertEqual(snapshot["workers"]["exit"]["terminal_outcome"], "advanced")
                    self.assertEqual(snapshot["workers"]["live"]["pid"], live.pid)
                    self.assertEqual(snapshot["queue"]["events"]["first"]["status"], "completed")
                    self.assertEqual(snapshot["queue"]["events"]["second"]["status"], "started")
                    self.assertEqual(snapshot["provider_pauses"]["a"]["kind"], "maintenance")
            finally:
                release.set()
            self.assertTrue(tick.result(timeout=5))
        final = json.loads(self.path.read_text())
        saved = final["supervisor"]
        self.assertEqual(saved["started_at"], started)
        self.assertEqual(saved["last_heartbeat_at"], self.now)
        self.assertEqual(saved["last_tick_completed_at"], self.now)
        self.assertEqual(saved["tick"]["phase"], "complete")
        self.assertEqual(final["workers"]["live"]["pid"], live.pid)
        self.assertEqual(final["queue"]["events"]["second"]["status"], "started")
        self.assertEqual(final["provider_pauses"]["a"]["kind"], "maintenance")
        self.assertEqual(json.loads(runtime_repo.state_digest_path(self.config).read_text())["supervisor"], saved)
        runtime._sd_notify.assert_called_once_with("WATCHDOG=1")
        self.assertIsNone(live.poll())

    def test_other_process_edits_survive_cleanup_dispatch_and_sync(self) -> None:
        state = runtime_repo.default_state()
        state["workers"]["waiting"] = {
            "status": "completed", "terminal_outcome": "progress",
            "redispatch_after": "2099-01-01T00:00:00Z",
        }
        runtime_repo.save_runtime_state(self.config, state)

        def cleanup(_config, state):
            state["maintenance"]["worker_workspace_cleanup"]["last_attempt_at"] = self.now
            subprocess.run(
                [sys.executable, "-c", """
import json, sys
from control_plane.infra.runtime_repo import load_runtime_state, save_runtime_state
config = json.loads(sys.argv[1])
state = load_runtime_state(config)
state["provider_pauses"]["a"] = {"kind": "maintenance"}
save_runtime_state(config, state)
""", json.dumps(self.config)],
                cwd=Path(__file__).resolve().parents[2], check=True, timeout=10,
            )
            return False

        def sync(config, state):
            other = runtime_repo.load_runtime_state(config)
            other["provider_pauses"].pop("a")
            other["provider_pauses"]["b"] = {"kind": "maintenance"}
            other["supervisor"]["mode_switch_requested"] = "planning"
            runtime_repo.save_runtime_state(config, other)
            # The bus can lift a progress cooldown on confirmed CI evidence.
            worker = state["workers"]["waiting"]
            worker["progress_ci_wakeup"] = {"previous_redispatch_after": worker.pop("redispatch_after")}
            return True

        runtime.cleanup_inactive_worker_worktrees.side_effect = cleanup
        runtime.sync_github_bus.side_effect = sync
        dispatch = runtime.dispatch_ready_tasks

        def check_pause(config, state, report):
            self.assertEqual(state["provider_pauses"]["a"]["kind"], "maintenance")
            return dispatch(config, state, report)

        with patch.object(runtime, "dispatch_ready_tasks", side_effect=check_pause) as observed:
            self.assertTrue(runtime.run_once(self.config, watch=False, quiet=True))
            observed.assert_called_once()
        final = json.loads(self.path.read_text())
        self.assertEqual(set(final["provider_pauses"]), {"b"})
        self.assertEqual(final["supervisor"]["mode_switch_requested"], "planning")
        self.assertNotIn("redispatch_after", final["workers"]["waiting"])
        self.assertIn("progress_ci_wakeup", final["workers"]["waiting"])
        self.assertEqual(final["maintenance"]["worker_workspace_cleanup"]["last_attempt_at"], self.now)

    def test_pause_writer_cannot_reset_new_deliveries_to_queued(self) -> None:
        state = runtime_repo.default_state()
        state["provider_pauses"]["a"] = {"kind": "maintenance"}
        runtime_repo.save_runtime_state(self.config, state)

        def dispatch(config, state, _report):
            # The chair still needs the failed result after queue pruning.
            state["chair_review"]["active_review"] = {"queue_event_id": "failed"}
            for key in ("started", "deferred", "failed", "manual"):
                runtime.enqueue_event(config, {
                    "event_id": key, "target_agent": "b", "task_id": "U", "message": key,
                })
            return True

        def launch(config, state, _report, request, *, queue_event_id, **_kwargs):
            if queue_event_id == "deferred":
                return False, "resource_admission:busy", None
            if queue_event_id == "failed":
                return False, "launch failed", None
            if queue_event_id == "manual":
                # Serialize the other process between enqueue and the delivery checkpoint.
                subprocess.run(
                    [sys.executable, "-c", """
import json, sys
from control_plane.infra.runtime_repo import load_runtime_state, save_runtime_state
config = json.loads(sys.argv[1])
state = load_runtime_state(config)
state["provider_pauses"].pop("a")
state["provider_pauses"]["b"] = {"kind": "maintenance"}
save_runtime_state(config, state)
""", json.dumps(config)],
                    cwd=Path(__file__).resolve().parents[2], check=True, timeout=10,
                )
                rebuilt = json.loads(self.path.read_text())["queue"]["events"]
                self.assertEqual(rebuilt["started"], {"status": "queued", "attempt_count": 0})
            run_id = "run-" + queue_event_id
            state["workers"][run_id] = {
                "run_id": run_id, "agent_id": request.agent_id, "queue_event_id": queue_event_id,
                "status": "manual_pending" if queue_event_id == "manual" else "running",
            }
            return True, run_id, None

        with patch.object(runtime, "dispatch_ready_tasks", side_effect=dispatch), patch.object(
            runtime, "start_worker_for_request", side_effect=launch
        ):
            self.assertTrue(runtime.run_once(self.config, watch=False, quiet=True))
        final = json.loads(self.path.read_text())
        self.assertEqual(set(final["provider_pauses"]), {"b"})
        self.assertEqual(final["provider_pauses"]["b"]["kind"], "maintenance")
        events = final["queue"]["events"]
        for key, status in (("started", "started"), ("manual", "manual_pending")):
            with self.subTest(key=key):
                self.assertEqual(events[key]["status"], status)
                self.assertEqual(events[key]["run_id"], "run-" + key)
                self.assertEqual(events[key]["attempt_count"], 1)
                self.assertEqual(events[key]["last_attempt_at"], self.now)
                self.assertEqual(events[key]["processed_at"], self.now)
        with self.subTest(key="deferred"):
            self.assertEqual(events["deferred"]["status"], "waiting_capacity")
            self.assertEqual(events["deferred"]["attempt_count"], 0)
            self.assertEqual(events["deferred"]["blocked_reason"], "resource_admission:busy")
            self.assertTrue(events["deferred"]["next_retry_at"])
        with self.subTest(key="failed"):
            self.assertEqual(events["failed"]["status"], "failed")
            self.assertEqual(events["failed"]["error"], "launch failed")

    def test_pause_save_spanning_delivery_checkpoint_keeps_the_lease(self) -> None:
        def dispatch(config, _state, _report):
            return runtime.enqueue_event(config, {
                "event_id": "new", "target_agent": "b", "task_id": "U", "message": "launch",
            })

        def launch(config, state, *_args, **_kwargs):
            nonlocal writer
            writer = runtime_repo.load_runtime_state(config)
            self.assertEqual(writer["queue"]["events"]["new"]["status"], "queued")
            state["workers"]["run"] = {"run_id": "run", "queue_event_id": "new", "status": "running"}
            return True, "run", None

        def sync(config, _state):
            checkpoint = json.loads(self.path.read_text())
            self.assertEqual(checkpoint["queue"]["events"]["new"]["run_id"], "run")
            writer["provider_pauses"]["a"] = {"kind": "maintenance"}
            runtime_repo.save_runtime_state(config, writer)
            if fail:
                raise RuntimeError("sync failed")
            return False

        runtime.sync_github_bus.side_effect = sync
        for fail in (False, True):
            with self.subTest(fail=fail), patch.object(
                runtime, "dispatch_ready_tasks", side_effect=dispatch
            ), patch.object(runtime, "start_worker_for_request", side_effect=launch):
                writer = {}
                runtime_repo.save_runtime_state(self.config, runtime_repo.default_state())
                Path(self.config["paths"]["event_queue"]).write_text("")
                if fail:
                    with self.assertRaisesRegex(RuntimeError, "sync failed"):
                        runtime.run_once(self.config, watch=False, quiet=True)
                else:
                    self.assertTrue(runtime.run_once(self.config, watch=False, quiet=True))
                final = json.loads(self.path.read_text())
                self.assertEqual(final["provider_pauses"]["a"]["kind"], "maintenance")
                self.assertEqual(final["queue"]["events"]["new"]["status"], "started")
                self.assertEqual(final["workers"]["run"]["status"], "running")

    def test_rebuilt_queue_cannot_split_an_updated_retry_record(self) -> None:
        runtime.enqueue_event(self.config, {
            "event_id": "retry", "target_agent": "b", "task_id": "U", "message": "retry",
        })
        state = runtime_repo.default_state()
        state["queue"]["events"]["retry"] = {
            "status": "waiting_capacity", "attempt_count": 1, "next_retry_at": "2000-01-01T00:00:00Z",
        }
        runtime_repo.save_runtime_state(self.config, state)

        def launch(config, *_args, **_kwargs):
            # An older snapshot lacks the retry record. Reload will synthesize it
            # alongside an unrelated new event that should still be imported.
            other = runtime_repo.load_runtime_state(config)
            other["queue"]["events"].pop("retry")
            runtime.enqueue_event(config, {"event_id": "other", "task_id": "U"})
            runtime_repo.save_runtime_state(config, other)
            return False, "resource_admission:busy", None

        with patch.object(runtime, "start_worker_for_request", side_effect=launch):
            self.assertTrue(runtime.run_once(self.config, watch=False, quiet=True))
        events = json.loads(self.path.read_text())["queue"]["events"]
        self.assertEqual(events["other"]["status"], "queued")
        self.assertEqual(events["retry"]["status"], "waiting_capacity")
        self.assertEqual(events["retry"]["attempt_count"], 1)
        self.assertEqual(events["retry"]["blocked_reason"], "resource_admission:busy")
        self.assertNotEqual(events["retry"]["next_retry_at"], "2000-01-01T00:00:00Z")

    def test_external_pruning_keeps_renewed_guard_and_current_tick(self) -> None:
        state = runtime_repo.default_state()
        state["chair_reassignment_guards"]["U:owner"] = {"expires_at": "2099-01-01T00:00:00Z"}
        runtime_repo.save_runtime_state(self.config, state)

        def dispatch(config, state, _report):
            runtime.remember_chair_reassignment_guard(
                config, state, task_id="U", role="owner", from_agent="a", to_agent="b",
            )
            other = runtime_repo.load_runtime_state(config)
            other["chair_reassignment_guards"]["U:owner"]["expires_at"] = "2000-01-01T00:00:00Z"
            other["supervisor"].pop("tick")
            other["supervisor"]["mode_switch_requested"] = "planning"
            runtime_repo.save_runtime_state(config, other)
            self.assertNotIn("U:owner", other["chair_reassignment_guards"])
            return True

        with patch.object(runtime, "dispatch_ready_tasks", side_effect=dispatch):
            self.assertTrue(runtime.run_once(self.config, watch=False, quiet=True))
        final = json.loads(self.path.read_text())
        self.assertEqual(final["supervisor"]["mode_switch_requested"], "planning")
        with self.subTest(key="guard"):
            self.assertTrue(runtime.chair_reassignment_guard_active(final, "U", "owner", "b"))
        with self.subTest(key="tick"):
            self.assertEqual(final["supervisor"]["tick"]["phase"], "complete")
            self.assertEqual(final["supervisor"]["tick"]["started_at"], self.now)

    def test_failed_sync_cannot_mutate_pruned_worker_receipt(self) -> None:
        def poll(_config, state, _report):
            state["workers"]["waiting"] = {
                "status": "completed", "terminal_outcome": "progress",
                "redispatch_after": "2000-01-01T00:00:00Z", "metadata": {"committed": True},
            }
            return True

        def fail(config, state):
            self.assertNotIn("waiting", runtime_repo.load_runtime_state(config)["workers"])
            worker = state["workers"]["waiting"]
            worker["progress_ci_wakeup"] = {"previous_redispatch_after": worker.pop("redispatch_after")}
            worker["metadata"]["committed"] = False
            raise RuntimeError("sync failed")

        runtime.sync_github_bus.side_effect = fail
        for watch in (False, True):
            with self.subTest(watch=watch), patch.object(runtime, "poll_workers", side_effect=poll):
                with self.assertRaisesRegex(RuntimeError, "sync failed"):
                    runtime.run_once(self.config, watch=watch, quiet=True)
                saved = json.loads(self.path.read_text())
                self.assertEqual(saved["supervisor"]["tick"]["failed_at"], self.now)
                worker = saved["workers"]["waiting"]
                self.assertNotIn("progress_ci_wakeup", worker)
                self.assertEqual(worker["redispatch_after"], "2000-01-01T00:00:00Z")
                self.assertTrue(worker["metadata"]["committed"])

    def test_failed_sync_keeps_the_dispatched_lease_and_prior_completion(self) -> None:
        previous = "2026-12-29T11:58:00Z"
        state = runtime_repo.default_state()
        state["supervisor"]["last_tick_completed_at"] = previous
        runtime_repo.save_runtime_state(self.config, state)
        started = self.now
        dispatched = "2026-12-29T12:00:10Z"

        def deliver(_config, state, _report):
            self.now = dispatched
            state["workers"]["new"] = {"run_id": "new", "status": "running", "pid": 42}
            return True

        def fail(config, _state):
            latest = runtime_repo.load_runtime_state(config)
            self.assertEqual(latest["workers"]["new"]["pid"], 42)
            self.assertEqual(latest["supervisor"]["tick"]["phase"], "github_sync")
            latest["provider_pauses"]["b"] = {"kind": "maintenance"}
            runtime_repo.save_runtime_state(config, latest)
            self.now = "2026-12-29T12:01:00Z"
            raise RuntimeError("sync failed")

        runtime.sync_github_bus.side_effect = fail
        with patch.object(runtime, "process_queue", side_effect=deliver), self.assertRaisesRegex(
            RuntimeError, "sync failed"
        ):
            runtime.run_once(self.config, watch=False, quiet=True)
        final = json.loads(self.path.read_text())
        self.assertEqual(final["workers"]["new"]["pid"], 42)
        self.assertEqual(final["provider_pauses"]["b"]["kind"], "maintenance")
        supervisor = final["supervisor"]
        self.assertEqual(supervisor["last_heartbeat_at"], started)
        self.assertEqual(supervisor["last_tick_completed_at"], previous)
        self.assertEqual(supervisor["tick"]["last_completed_phase"], "dispatch")
        self.assertEqual(supervisor["tick"]["last_completed_at"], dispatched)
        self.assertEqual(supervisor["tick"]["failed_at"], self.now)
        runtime.refresh_control_plane_summary.assert_not_called()

    def test_maintenance_failure_ages_the_heartbeat_until_next_success(self) -> None:
        started = self.now

        def fail(*_args):
            self.now = "2026-12-29T12:01:00Z"
            raise RuntimeError("cleanup failed")

        runtime.cleanup_inactive_worker_worktrees.side_effect = fail
        with self.assertRaisesRegex(RuntimeError, "cleanup failed"):
            runtime.run_once(self.config, watch=True, quiet=True)
        supervisor = json.loads(self.path.read_text())["supervisor"]
        self.assertEqual(supervisor["last_heartbeat_at"], started)
        self.assertIsNone(supervisor.get("last_tick_completed_at"))
        self.assertEqual(supervisor["tick"]["last_completed_phase"], "workers")
        self.assertEqual(supervisor["tick"]["last_completed_at"], started)
        self.assertEqual(supervisor["tick"]["failed_at"], self.now)
        runtime.sync_github_bus.assert_not_called()

        runtime.cleanup_inactive_worker_worktrees.side_effect = None
        runtime.run_once(self.config, watch=True, quiet=True)
        supervisor = json.loads(self.path.read_text())["supervisor"]
        self.assertEqual(supervisor["started_at"], started)
        self.assertEqual(supervisor["last_tick_completed_at"], self.now)
        self.assertNotIn("failed_at", supervisor["tick"])

    def test_returning_sync_cannot_overwrite_a_replacement_supervisor(self) -> None:
        def replace_supervisor(config, _state):
            latest = runtime_repo.load_runtime_state(config)
            latest["supervisor"].update(pid=123, started_at="2026-12-29T12:00:20Z")
            runtime_repo.save_runtime_state(config, latest)
            return False

        runtime.sync_github_bus.side_effect = replace_supervisor
        with self.assertRaisesRegex(RuntimeError, "supervisor changed"):
            runtime.run_once(self.config, watch=False, quiet=True)
        supervisor = json.loads(self.path.read_text())["supervisor"]
        self.assertEqual(supervisor["pid"], 123)
        self.assertNotIn("failed_at", supervisor["tick"])
        self.assertIsNone(supervisor.get("last_tick_completed_at"))


if __name__ == "__main__":
    unittest.main()
