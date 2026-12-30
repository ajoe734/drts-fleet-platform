from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from enum import Enum
from typing import Any, Callable

from common import resolve_path
from control_plane.domain.worker_lifecycle import is_active_worker, is_terminal_worker


class TickPhase(str, Enum):
    RECONCILE = "reconcile"
    PLANNING = "planning"
    EXECUTION = "execution"
    DELIVERY = "delivery"
    FINALIZE = "finalize"


@dataclass(frozen=True)
class TickPlan:
    focus_mode: str
    phases: tuple[TickPhase, ...]


@dataclass(frozen=True)
class SupervisorTickOptions:
    watch: bool
    replay: bool = False
    quiet: bool = False
    verbose: bool = False
    once: bool = False
    manage_pid_file: bool = True


@dataclass(frozen=True)
class TickResult:
    changed: bool
    saved: bool
    focus_mode: str
    phases: tuple[TickPhase, ...]


@dataclass(frozen=True)
class SupervisorTickPorts:
    utc_now: Callable[[], str]
    current_pid: Callable[[], int]
    notify: Callable[[str], None]
    load_runtime_state: Callable[[dict[str, Any]], dict[str, Any]]
    save_runtime_state: Callable[[dict[str, Any], dict[str, Any]], None]
    refresh_control_plane_summary: Callable[..., None]
    load_status: Callable[[dict[str, Any]], dict[str, Any]]
    load_provider_report: Callable[[dict[str, Any]], dict[str, Any]]
    safe_load_approval_state: Callable[[dict[str, Any]], dict[str, Any]]
    ensure_candidate_lifecycle_migration: Callable[[dict[str, Any], dict[str, Any]], bool]
    write_supervisor_pid: Callable[[dict[str, Any]], None]
    write_activity_log: Callable[[dict[str, Any], dict[str, Any]], None]
    console_log: Callable[..., None]
    desired_focus_mode: Callable[[dict[str, Any]], str]
    update_mode_metadata: Callable[..., None]
    reap_finished_children: Callable[[], int]
    maintain_disk_guard: Callable[[dict[str, Any], dict[str, Any]], bool]
    expire_provider_pauses: Callable[..., list[str]]
    prune_stale_approvals: Callable[[dict[str, Any]], int]
    run_scan: Callable[..., bool]
    poll_workers: Callable[..., bool]
    cleanup_inactive_worker_worktrees: Callable[[dict[str, Any], dict[str, Any]], bool]
    reconcile_queue_records: Callable[[dict[str, Any], dict[str, Any]], bool]
    prune_event_queue: Callable[[dict[str, Any], dict[str, Any]], bool]
    prune_completed_dispatch_pauses: Callable[..., bool]
    prune_unmatched_provider_pauses: Callable[..., bool]
    prune_failure_streaks: Callable[[dict[str, Any], dict[str, Any]], bool]
    refresh_chair_review_state: Callable[..., bool]
    ensure_planning_baton_dispatch: Callable[..., bool]
    queue_chair_review: Callable[..., bool]
    break_full_deadlock: Callable[..., bool]
    dispatch_ready_tasks: Callable[..., bool]
    process_queue: Callable[..., bool]
    sync_github_bus: Callable[[dict[str, Any], dict[str, Any]], bool]
    trim_worker_history: Callable[[dict[str, Any], int], None]
    trim_seen_events: Callable[[dict[str, Any], int], None]
    log_runtime_summary: Callable[..., None]


def build_tick_plan(focus_mode: str) -> TickPlan:
    mode = "planning" if str(focus_mode).strip().lower() == "planning" else "execution"
    mode_phase = TickPhase.PLANNING if mode == "planning" else TickPhase.EXECUTION
    return TickPlan(
        focus_mode=mode,
        phases=(
            TickPhase.RECONCILE,
            mode_phase,
            TickPhase.DELIVERY,
            TickPhase.FINALIZE,
        ),
    )


def _runtime_revision(config: dict[str, Any]) -> tuple[int, int] | None:
    path = resolve_path(config.get("paths", {}).get("state_file"))
    if path is None:
        return None
    try:
        info = path.stat()
    except FileNotFoundError:
        return None
    return info.st_ino, info.st_mtime_ns


def _apply_external_changes(
    state: dict[str, Any], before: dict[str, Any], latest: dict[str, Any],
    path: tuple[str, ...] = (),
) -> None:
    """Apply only other writers' edits, preserving local dispatch and CI results."""
    missing = object()
    for key in before | latest:
        # Only this runner advances the live tick. Other supervisor fields
        # (such as mode_switch_requested) still accept operator edits.
        if path == ("supervisor",) and key == "tick":
            continue
        old = before.get(key, missing)
        value = latest.get(key, missing)
        if value == old:
            continue
        local = state.get(key, missing)
        if value is missing:
            # External pruning can race with renewal of the same guard.
            if local == old:
                del state[key]
        elif path == ("queue", "events") and local != old:
            # Reload reconstructs records from the queue file. Keep a local
            # attempt's status, counters and retry deadline together.
            continue
        elif isinstance(value, dict) and isinstance(old, dict) and isinstance(local, dict):
            _apply_external_changes(local, old, value, (*path, key))
        else:
            state[key] = deepcopy(value)


class SupervisorTickRunner:
    def __init__(self, ports: SupervisorTickPorts) -> None:
        self.ports = ports

    def run(
        self,
        config: dict[str, Any],
        options: SupervisorTickOptions,
    ) -> TickResult:
        reaped_children = self.ports.reap_finished_children()
        changed = bool(reaped_children)
        if reaped_children:
            self.ports.write_activity_log(
                config,
                {
                    "type": "worker_child_processes_reaped",
                    "message": (
                        f"Reaped {reaped_children} finished supervisor child process(es)."
                    ),
                    "count": reaped_children,
                },
            )
        if options.manage_pid_file:
            self.ports.write_supervisor_pid(config)

        status = self.ports.load_status(config)
        if self.ports.ensure_candidate_lifecycle_migration(config, status):
            changed = True
            status = self.ports.load_status(config)
        focus_mode = self.ports.desired_focus_mode(status)
        provider_report = self.ports.load_provider_report(config)
        changed = bool(self.ports.prune_stale_approvals(config)) or changed

        state = self.ports.load_runtime_state(config)
        previous_heartbeat = state.get("supervisor", {}).get("last_heartbeat_at")
        changed = self.ports.poll_workers(config, state, provider_report) or changed
        # Publish an observed worker set before even disk maintenance, which
        # can archive worktrees. A blocked scan must age this heartbeat.
        started = self.ports.utc_now()
        self._stamp(state, focus_mode, started)
        supervisor = state["supervisor"]
        tick = supervisor["tick"] = {
            "started_at": started,
            "phase": "scan",
            "last_completed_phase": "workers",
            "last_completed_at": started,
        }
        self.ports.notify("WATCHDOG=1")
        if not self._save(config, state, options):
            return TickResult(changed, False, focus_mode, ())

        # A failed sync can mutate the working copy in place. Keep the
        # committed receipts independent of both the original and reloaded state.
        receipts = {
            key: deepcopy(worker)
            for key, worker in state["workers"].items() if is_terminal_worker(worker)
        }
        delivery_checkpoint: tuple[dict[str, Any], dict[str, Any]] | None = None

        def reload_snapshot() -> dict[str, Any]:
            latest = self.ports.load_runtime_state(config)
            if any(latest["supervisor"].get(key) != supervisor.get(key)
                   for key in ("pid", "started_at", "lifecycle")):
                raise RuntimeError("supervisor changed during tick")
            # The repository prunes settled attempts on load. Keep this
            # poll's receipts available through dispatch and finalization.
            for key, worker in receipts.items():
                if key not in latest["workers"]:
                    latest["workers"][key] = deepcopy(worker)
            # A writer can read before the delivery checkpoint and save during
            # sync. Replay its edits on the committed lease, even on failure.
            if delivery_checkpoint is not None:
                before, committed = delivery_checkpoint
                if latest["supervisor"].get("tick") != committed["supervisor"]["tick"]:
                    recovered = deepcopy(committed)
                    _apply_external_changes(recovered, before, latest)
                    return recovered
            return latest

        try:
            if options.watch:
                changed = self.ports.run_scan(config, state, replay=options.replay) or changed
                # The watcher saves its cursor and may extend the queue.
                state = reload_snapshot()
                state["supervisor"]["tick"] = tick

            # Rollover serializes the tick with activation, but the operator
            # can still update state during maintenance or GitHub I/O.
            revision = _runtime_revision(config)
            baseline = deepcopy(state)

            def refresh() -> None:
                nonlocal revision, baseline
                current = _runtime_revision(config)
                if current != revision:
                    latest = reload_snapshot()
                    _apply_external_changes(state, baseline, latest)
                    revision, baseline = current, latest

            changed = self.ports.maintain_disk_guard(config, state) or changed
            refresh()
            changed = self.ports.cleanup_inactive_worker_worktrees(config, state) or changed
            refresh()
            tick.update(
                last_completed_phase="scan", last_completed_at=self.ports.utc_now(), phase="dispatch"
            )
            plan, changed = self._dispatch(config, state, provider_report, changed)
            refresh()
            delivered = self.ports.process_queue(config, state, provider_report)
            changed = self._reconcile_queue(
                config, state, self.ports.load_status(config), provider_report, delivered or changed
            )
            tick.update(
                last_completed_phase="dispatch", last_completed_at=self.ports.utc_now(), phase="github_sync"
            )
            if delivered:
                # A new lease must survive a blocked or failed sync. Idle
                # ticks need only the worker snapshot and the final write.
                refresh()
                self.ports.update_mode_metadata(
                    state, focus_mode=plan.focus_mode, heartbeat_at=tick["last_completed_at"]
                )
                if not self._save(config, state, options):
                    return TickResult(changed, False, plan.focus_mode, plan.phases[:-1])
                committed = deepcopy(state)
                delivery_checkpoint = baseline, committed
                revision, baseline = _runtime_revision(config), committed
            changed = self.ports.sync_github_bus(config, state) or changed
            refresh()
            self._trim_history(config, state)
        except Exception:
            # The outer loop owns failure accounting. Keep the last committed
            # snapshot and never mask the original exception.
            try:
                latest = reload_snapshot()
                latest["supervisor"]["tick"] = dict(tick, failed_at=self.ports.utc_now())
                self._save(config, latest, options)
            except Exception:
                pass
            raise

        completed = self.ports.utc_now()
        self._stamp(state, plan.focus_mode, completed)
        tick.update(phase="complete", last_completed_phase="finalize", last_completed_at=completed)
        state["supervisor"]["last_tick_completed_at"] = completed
        if not self._save(config, state, options):
            return TickResult(changed, False, plan.focus_mode, plan.phases)
        try:
            self.ports.refresh_control_plane_summary(
                config,
                state,
                provider_report,
            )
        except Exception as exc:
            try:
                self.ports.write_activity_log(
                    config,
                    {
                        "type": "control_plane_summary_refresh_failed",
                        "message": f"{type(exc).__name__}: {exc}",
                    },
                )
            except Exception:
                pass
        self.ports.log_runtime_summary(
            state,
            self.ports.safe_load_approval_state(config),
            changed=changed,
            quiet=options.quiet,
            verbose=options.verbose,
            previous_heartbeat=previous_heartbeat,
            warn_after_seconds=float(
                config.get("supervisor", {}).get(
                    "heartbeat_warn_after_seconds", 10.0
                )
            ),
            once=options.once,
        )
        return TickResult(changed, True, plan.focus_mode, plan.phases)

    def _stamp(
        self, state: dict[str, Any], focus_mode: str, heartbeat_at: str
    ) -> None:
        supervisor_state = state.setdefault("supervisor", {})
        previous_pid = supervisor_state.get("pid")
        current_pid = self.ports.current_pid()
        supervisor_state["pid"] = current_pid
        supervisor_state["last_heartbeat_at"] = heartbeat_at
        supervisor_state["lifecycle"] = "running"
        if not supervisor_state.get("started_at") or previous_pid != current_pid:
            supervisor_state["started_at"] = heartbeat_at
        self.ports.update_mode_metadata(
            state,
            focus_mode=focus_mode,
            heartbeat_at=heartbeat_at,
        )

    def _save(
        self, config: dict[str, Any], state: dict[str, Any], options: SupervisorTickOptions
    ) -> bool:
        try:
            self.ports.save_runtime_state(config, state)
        except OSError as exc:
            self.ports.console_log(f"unable to save runtime state: {exc}", quiet=options.quiet)
            return False
        return True

    def _trim_history(self, config: dict[str, Any], state: dict[str, Any]) -> None:
        workers = state["workers"]
        self.ports.trim_worker_history(
            state, int(config.get("supervisor", {}).get("max_worker_history", 200))
        )
        # A quiet active lease can be older than every terminal record.
        for run_id in workers.keys() - state["workers"].keys():
            worker = workers[run_id]
            if is_active_worker(worker) or worker.get("redispatch_after"):
                state["workers"][run_id] = worker
        self.ports.trim_seen_events(
            state, int(config.get("watcher", {}).get("max_seen_events", 2000))
        )

    def _dispatch(
        self,
        config: dict[str, Any],
        state: dict[str, Any],
        provider_report: dict[str, Any],
        changed: bool,
    ) -> tuple[TickPlan, bool]:
        changed = bool(self.ports.expire_provider_pauses(config, state, provider_report)) or changed
        changed = self._reconcile_queue(
            config, state, self.ports.load_status(config), provider_report, changed
        )
        changed = self.ports.refresh_chair_review_state(config, state, provider_report) or changed
        status = self.ports.load_status(config)
        plan = build_tick_plan(self.ports.desired_focus_mode(status))
        if TickPhase.PLANNING in plan.phases:
            changed = self.ports.ensure_planning_baton_dispatch(config, state, status) or changed
        else:
            changed = self.ports.queue_chair_review(config, state, status, provider_report) or changed
            changed = self.ports.break_full_deadlock(
                config, state, status, provider_report=provider_report
            ) or changed
            changed = self.ports.dispatch_ready_tasks(config, state, provider_report) or changed
        return plan, changed

    def _reconcile_queue(
        self,
        config: dict[str, Any],
        state: dict[str, Any],
        status: dict[str, Any],
        provider_report: dict[str, Any],
        changed: bool,
    ) -> bool:
        changed = self.ports.reconcile_queue_records(config, state) or changed
        changed = self.ports.prune_event_queue(config, state) or changed
        changed = self.ports.prune_completed_dispatch_pauses(
            state, status, config=config, provider_report=provider_report
        ) or changed
        changed = self.ports.prune_unmatched_provider_pauses(
            config, config, state, provider_report
        ) or changed
        changed = self.ports.prune_failure_streaks(state, status) or changed
        return changed
