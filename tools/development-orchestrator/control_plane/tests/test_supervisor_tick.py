from __future__ import annotations

import json
import os
import subprocess
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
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
        state["supervisor"].update(pid=1, last_heartbeat_at="2026-12-29T11:59:00Z")
        state["workers"] = {
            "exit": {"status": "running", "run_id": "exit", "agent_id": "a",
                     "task_id": "T", "pid": exited.pid},
            "live": {"status": "running", "run_id": "live", "agent_id": "b",
                     "task_id": "U", "pid": live.pid},
        }
        state["provider_pauses"]["a"] = {"kind": "maintenance"}
        runtime_repo.save_runtime_state(self.config, state)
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
                for snapshot in snapshots:
                    supervisor = snapshot["supervisor"]
                    self.assertEqual(supervisor["last_heartbeat_at"], started)
                    self.assertEqual(supervisor["pid"], os.getpid())
                    self.assertEqual(supervisor["mode_occupancy"]["execution"]["running"], 1)
                    self.assertEqual(snapshot["workers"]["exit"]["terminal_outcome"], "advanced")
                    self.assertEqual(snapshot["workers"]["live"]["pid"], live.pid)
                    self.assertEqual(snapshot["provider_pauses"]["a"]["kind"], "maintenance")
            finally:
                release.set()
            self.assertTrue(tick.result(timeout=5))
        saved = json.loads(self.path.read_text())["supervisor"]
        self.assertEqual(saved["started_at"], started)
        self.assertEqual(saved["last_heartbeat_at"], self.now)
        self.assertIsNone(live.poll())


if __name__ == "__main__":
    unittest.main()
