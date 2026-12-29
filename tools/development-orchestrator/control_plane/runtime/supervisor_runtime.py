#!/usr/bin/env python3
from __future__ import annotations

import argparse
import atexit
import hashlib
import json
import math
import os
import socket
import random
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import time
import traceback
from collections.abc import Iterable, Mapping
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

THIS_DIR = Path(__file__).resolve().parents[2]
REPO_ROOT = THIS_DIR.parents[1]
SUPERVISOR_ENTRYPOINT = Path(__file__).resolve()
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

from adapters import build_adapter
from adapters.codex import CodexAdapter, PREFLIGHT_PREFIX, note_startup_failure, preflight, resolve_codex_model
from approval_queue import prune_stale_approvals, resolve_approval
from adapters.base import DeliveryRequest
from branch_routing import route_task
from control_plane.domain.dispatch_policy import (
    DispatchReason as DomainDispatchReason,
    ReadyDispatchPolicy,
    material_task_fingerprint,
    claim_snapshot,
    immediate_unlock_counts,
    transferable_acceptance,
    pending_acceptance_review,
    resolve_dispatch_target as resolve_domain_dispatch_target,
)
from control_plane.domain.worker_lifecycle import (
    heartbeat_lag_seconds,
    parse_worker_dispatched_at,
    trim_worker_history,
    worker_last_activity_at,
    worker_reported_outcome,
    worker_supports_approval_resume,
    ACTIVE_WORKER_STATUSES as ACTIVE_RUNTIME_STATUSES,
    OCCUPIED_WORKER_STATUSES,
    consume_result as consume_worker_result,
    is_active_worker,
    is_terminal_worker,
    redispatch_is_deferred as attempt_is_deferred,
)
from control_plane.domain.failure_policy import (
    classify_failure as classify_domain_failure,
    infer_pause_resume_at as infer_domain_pause_resume_at,
    infer_rejected_rate_limit_resume_at,
    retry_settings as domain_retry_settings,
)
from control_plane.domain.resource_admission import decide as resource_admission_decision
from control_plane.domain.lane_health import pause_matches_lane, quota_pool_key
from control_plane.domain.unblock_resolution import (
    HELD_RECHECK,
    MERGED_RUNTIME_ACCEPTANCE_READY,
    approved_scope_path,
    has_unfinished_unblock_helper,
    held_recheck_clock,
    held_recheck_due,
    acceptance_review_request_blocks_resume,
    merged_acceptance_resume_identity,
    parent_resume_blocker,
)
from control_plane.domain.chair_policy import (
    CANDIDATE_CI_RECOVERED,
    MERGED_ACCEPTANCE_RESUME_ACTION_KEYS,
    candidate_ci_blockers_recoverable,
    candidate_ci_recovery_identity,
    normalize_review_defaults as normalize_domain_review_defaults,
    open_blocker_fingerprint,
    open_task_blockers,
)
from control_plane.infra.approval_repo import load_approval_state
from control_plane.infra.review_source import task_is_dispatch_eligible_for_agent
from control_plane.domain.task_records import (
    _has_dispatchable_backlog,
    _task_branch,
    _task_is_open,
    build_dispatch_event,
    current_dispatch_event_key,
    dispatch_reason_priority,
    outstanding_queue_event_references,
    ready_dispatch_signature,
    task_index_from_status,
    task_is_noncanonical_report,
    task_role_for_dispatch_reason,
)
from control_plane.infra.agent_directory import (
    adapter_info_for_agent,
    display_name_is_legacy_alias,
    known_agent_display_names,
    ordered_idle_agent_names,
    provider_report_age_seconds,
    provider_report_key_for_agent,
    resolve_agent_model_preference,
    status_agent_names_by_lane,
)
from control_plane.infra.host_probes import (
    observe_worker_process_activity,
    worker_process_tree_cpu_ticks,
    worker_unit_cpu_usage,
    _current_cgroup_path,
    _host_available_memory_bytes,
    _read_cgroup_number,
    _read_memory_pressure_avg10,
    _sd_notify,
    _signal_worker_pid,
    parse_proc_stat_process_accounting,
    reap_child_pid,
    reap_finished_children,
)
from control_plane.infra.queue_repo import (
    enqueue_event,
    load_event_queue,
    queue_repository,
)
from control_plane.infra.runtime_repo import (
    clear_dispatch_pause,
    load_runtime_state,
    queue_event_record,
    save_runtime_state,
    upsert_dispatch_pause,
)
from control_plane.infra.worker_failure_detector import (
    WorkerFailureSignal,
    detect_worker_failure,
    detect_worker_failure_signal,
)
from control_plane.infra.worker_evidence import (
    UNKNOWN_PROVENANCE,
    brief_reason_text,
    format_worker_failure_summary,
    normalize_signal_provenance,
    read_record_provenance,
    read_worker_evidence,
    record_worker_evidence,
    summarize_worker_failure,
)
from control_plane.infra.artifact_retention import (
    prune_runtime_artifacts,
    prune_stale_releases,
)
from control_plane.infra.scratch_cleanup import maintain_scratch_cleanup
from control_plane.infra.worktree_maintenance import (
    WORKSPACE_PACKAGE_PARENTS,
    _diagnostic as _worktree_diagnostic,
    _disk_guard_path,
    _disk_guard_should_cleanup,
    _prune_worktree_archive,
    cleanup_inactive_worker_worktrees,
    disk_guard_settings,
    disk_usage_snapshot,
    node_modules_dirs,
    node_modules_packages,
    prune_stale_worker_worktrees,
    worktree_cleanup_settings,
    worktree_entries,
)
from control_plane.projections.control_plane_summary import (
    refresh_control_plane_summary,
)
from control_plane.usecases.supervisor_tick import (
    SupervisorTickOptions,
    SupervisorTickPorts,
    SupervisorTickRunner,
)
from control_plane.usecases.task_board_commands import run_task_board_command
from control_plane.usecases.dispatch_runtime import (
    active_worker_agent_counts,
    active_worker_indexes,
    active_worker_queue_event_ids,
    agent_has_dispatchable_primary_work,
    dependencies_satisfied,
    governance_lineage_depth,
    helper_claim_settings,
    is_governance_artifact,
    lane_dispatch_disabled,
    max_tasks_per_agent_for_lane,
    ready_dispatch_settings,
    redispatch_candidate_statuses,
    task_phase_priority,
)
from control_plane.usecases.chair_review_policy import (
    blocked_task_holds_delivery,
    blocked_task_triage_kind,
    chair_provider_pause_reason_is_actionable,
    chair_task_action_index,
    pending_approval_items,
    validate_chair_review_payload,
)
from common import (
    AI_GUIDE_PATH,
    DEFAULT_CONFIG_PATH,
    LOCAL_CONFIG_PATH,
    resolve_path,
    ROOT as CANONICAL_ROOT,
    ROTATION_FALLBACK_SLOT,
    ROTATION_PRIMARY_SLOT,
    agent_config_for,
    antigravity_rotation_config,
    antigravity_rotation_path,
    apply_worker_unit_env,
    background_process_pid,
    canonical_relpath,
    command_exists,
    config_path,
    record_rotation_cooldown,
    select_rotation_model,
    display_name_for,
    ensure_task_brief,
    load_config,
    load_json,
    load_status,
    new_runtime_id,
    normalize_agent_id,
    parse_iso_utc as parse_runtime_timestamp,
    relpath,
    runtime_env_overrides,
    selected_shared_files,
    shell_quote,
    snapshot_task,
    spawn_background_process,
    task_board_cli_path,
    utc_now,
    write_activity_log,
    write_json,
)
from github_bus import (
    GitHubBusError,
    bound_task_pr,
    candidate_ci_recovery_observation_succeeded,
    candidate_pr_observation,
    infer_repo_slug,
    sync_github_bus,
)
from provider_permissions import provider_capabilities as build_provider_capabilities, write_provider_capabilities
from watch_events import queue_delivery_event, run_scan, trim_seen_events


SESSION_ID_PATTERNS = [
    re.compile(r'"session_id"\s*:\s*"([^"]+)"'),
    re.compile(r'"sessionId"\s*:\s*"([^"]+)"'),
]
URL_PATTERN = re.compile(r"https://github\.com/[^\s)]+")

LOCAL_TZ = ZoneInfo("Asia/Taipei")
SUPERVISOR_LOG_QUIET = False
# Process-lifetime counter for the fallback-reap oscillation breaker. Kept as a
# module global (not in `state`) because `state` is reloaded from disk each cycle,
# which would reset per-cycle increments and defeat the cap. Resets on restart.
_FALLBACK_REAP_COUNTS: dict[str, int] = {}
MODE_BUCKETS = ("planning", "execution", "coordination")
EXECUTION_DISPATCH_REASONS = {
    "review_ready_dispatch",
    "owned_in_progress_dispatch",
    "owned_ready_dispatch",
    "acceptance_ready_dispatch",
}
CHAIRMAN_SKILL_PATH = THIS_DIR / "skills" / "chairman-operational-review.md"


# Shutdown timing budget. systemd's TimeoutStopSec is 30s (see the unit file);
# everything below must finish well inside it so the stop never escalates to a
# SIGKILL of the control group, which is what strands in-flight `git worktree
# add` calls as permanently locked `initializing` worktrees.
WORKER_TERM_GRACE_SECONDS = 1.0
WORKER_TERM_POLL_SECONDS = 0.05
SHUTDOWN_TOTAL_BUDGET_SECONDS = 10.0


class SupervisorShutdown(BaseException):
    """Raised from the SIGTERM/SIGINT handler to unwind the tick and stop cleanly.

    Derives from BaseException, not Exception, for the same reason
    KeyboardInterrupt and SystemExit do: a shutdown request is not a failure
    that recovery code may absorb, it is an instruction to leave.

    This used to derive from Exception, and a tick crosses 17 `except
    Exception` handlers that log-and-continue or `pass` (worktree node_modules
    provisioning, recovery probes, approval classification, tick accounting).
    Any of them silently ate the shutdown, so the supervisor kept ticking as
    if nothing had been asked of it. systemd waited out TimeoutStopSec=30 and
    escalated to SIGKILL of the whole control group, which killed whatever
    `git worktree add` was in flight and left the worktree locked
    `initializing` forever -- residue the disk guard then skips by design.
    Two SIGKILLs on 2026-08-17 (03:24, 05:00) and 21 stranded worktrees
    holding 13 GB came from that chain.

    Consequence to respect when editing: `except Exception` no longer runs
    during shutdown. Cleanup that must survive a stop belongs in `finally`.
    """

    def __init__(self, signum: int) -> None:
        self.signum = signum
        self.reason = supervisor_shutdown_reason(signum)
        super().__init__(self.reason)


CHAIRMAN_JSON_TEMPLATE_PATH = THIS_DIR / "templates" / "chairman-decision-packet.example.json"
CHAIRMAN_REPORT_TEMPLATE_PATH = THIS_DIR / "templates" / "chairman-review-report-template.md"
PREMATURE_EXIT_REASON = "Worker exited before the task reached a terminal status."
TASK_ID_MENTION_PATTERN = re.compile(r"\b[A-Z][A-Z0-9]+(?:-[A-Z0-9]+)+\b")


def supervisor_pid_path(config: dict[str, Any]) -> Path:
    return config_path(config, "state_file").parent / "supervisor.pid"


def write_supervisor_pid(config: dict[str, Any]) -> None:
    path = supervisor_pid_path(config)
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"{os.getpid()}\n", encoding="utf-8")
    except OSError as exc:
        console_log(f"unable to write supervisor pid file {path}: {exc}", quiet=SUPERVISOR_LOG_QUIET)


def clear_supervisor_pid(config: dict[str, Any]) -> None:
    path = supervisor_pid_path(config)
    if not path.exists():
        return
    try:
        current = path.read_text(encoding="utf-8").strip()
    except OSError:
        return
    if current == str(os.getpid()):
        path.unlink(missing_ok=True)




def maintain_disk_guard(config: dict[str, Any], state: dict[str, Any]) -> bool:
    resource_changed = maintain_resource_guard(config, state)
    # Has its own switch: reclaiming /tmp must not require opting in to the
    # usage threshold below, which stops dispatch.
    resource_changed = maintain_scratch_cleanup(config, state) or resource_changed
    settings = disk_guard_settings(config)
    if not settings.get("enabled", False):
        return resource_changed

    record = state.setdefault("disk_guard", {})
    # Sampling cadence, not policy cadence. Unthrottled, this stamped a fresh
    # last_check_at and a fresh used/free byte count into the runtime state on
    # every 2s tick, which dirtied the whole 274 KB document for readings that
    # nothing acts on until they cross an 80/85% threshold -- 14 GB/day of
    # rewrites on a completely idle fleet. maintain_resource_guard, right above,
    # has had exactly this throttle all along.
    #
    # Cleanup scheduling is unaffected: _disk_guard_should_cleanup keys off
    # last_cleanup_at against cleanup_interval_seconds (3600s by default), so a
    # coarser check just evaluates that condition on a coarser grid.
    now = datetime.now(timezone.utc)
    last_check = parse_runtime_timestamp(str(record.get("last_check_at") or ""))
    check_interval = float(settings.get("check_interval_seconds", 30.0))
    if last_check is not None and (now - last_check).total_seconds() < max(1.0, check_interval):
        return resource_changed

    path = _disk_guard_path(config, settings)
    snapshot = disk_usage_snapshot(path)
    if snapshot is None:
        record["last_check_at"] = utc_now()
        record["last_error"] = f"Unable to read disk usage for {path}"
        return True

    changed = resource_changed
    before_blocked = bool(record.get("dispatch_blocked"))
    record.update(snapshot)
    record["last_check_at"] = utc_now()

    cleanup_result: dict[str, Any] | None = None
    if _disk_guard_should_cleanup(record, settings, snapshot):
        cleanup_result = prune_stale_worker_worktrees(config, state, settings)
        # Cleanup archives dirty worktrees; keep that archive bounded so it does
        # not itself fill the disk and perpetuate the dispatch block.
        archive_prune = _prune_worktree_archive(worktree_cleanup_settings(config))
        if int(archive_prune.get("removed") or 0) > 0:
            record["last_archive_prune"] = archive_prune
        # Worktrees were the only thing this sweep reclaimed, so everything else
        # the fleet writes per run grew without a ceiling: 491 MB of worker logs,
        # 7099 chair-review files, 895 worker results, none of it referenced once
        # its run ended. Same cadence, same disk, same sweep.
        retention_result = prune_runtime_artifacts(config, state)
        if int(retention_result.get("removed") or 0) > 0:
            record["last_artifact_retention"] = retention_result
            write_activity_log(
                config,
                {
                    "type": "runtime_artifact_retention",
                    "message": (
                        f"Aged out {retention_result['removed']} run artifact(s), "
                        f"freeing {retention_result['bytes'] / (1024 * 1024):.1f} MB"
                    ),
                    "directories": retention_result.get("directories"),
                    "errors": retention_result.get("errors"),
                },
            )
        release_prune = prune_stale_releases(config, disk_guard_settings(config))
        if int(release_prune.get("removed") or 0) > 0 or release_prune.get("ok") is False:
            record["last_release_prune"] = release_prune
        record["last_cleanup_at"] = utc_now()
        record["last_cleanup"] = cleanup_result
        changed = True
        refreshed = disk_usage_snapshot(path)
        if refreshed is not None:
            snapshot = refreshed
            record.update(snapshot)

    usage_percent = float(snapshot.get("usage_percent") or 0.0)
    free_gb = float(snapshot.get("free_gb") or 0.0)
    block_percent = float(settings.get("block_dispatch_usage_percent", 85.0))
    min_free_gb = float(settings.get("min_free_gb", 5.0))
    dispatch_blocked = usage_percent >= block_percent or free_gb < min_free_gb
    record["dispatch_blocked"] = dispatch_blocked
    record["reason"] = (
        f"disk usage {usage_percent:.2f}% >= {block_percent:.2f}% or free {free_gb:.2f}GB < {min_free_gb:.2f}GB"
        if dispatch_blocked
        else None
    )
    if before_blocked != dispatch_blocked:
        changed = True

    warn_percent = float(settings.get("warn_usage_percent", 80.0))
    if cleanup_result and int(cleanup_result.get("removed") or 0) > 0:
        archived = int(cleanup_result.get("archived") or 0)
        message = f"Pruned {cleanup_result.get('removed')} stale auto worktree(s)"
        if archived > 0:
            message += f" after archiving {archived} dirty worktree(s)"
        message += f"; disk usage now {usage_percent:.2f}% with {free_gb:.2f}GB free."
        try:
            write_activity_log(
                config,
                {
                    "type": "disk_guard_worktree_prune",
                    "message": message,
                    "checked": cleanup_result.get("checked"),
                    "removed": cleanup_result.get("removed"),
                    "skipped": cleanup_result.get("skipped"),
                    "failed": cleanup_result.get("failed"),
                    "archived": cleanup_result.get("archived"),
                    "errors": cleanup_result.get("errors"),
                    "usage_percent": usage_percent,
                    "free_gb": free_gb,
                },
            )
        except OSError:
            pass
    if dispatch_blocked or usage_percent >= warn_percent:
        console_log(
            (
                "disk guard: "
                f"usage={usage_percent:.2f}% free={free_gb:.2f}GB "
                f"dispatch_blocked={dispatch_blocked}"
            ),
            quiet=SUPERVISOR_LOG_QUIET,
        )
    return changed


def maintain_resource_guard(config: dict[str, Any], state: dict[str, Any]) -> bool:
    record = state.setdefault("resource_guard", {})
    now = datetime.now(timezone.utc)
    last = parse_runtime_timestamp(str(record.get("last_check_at") or ""))
    settings = ((config.get("supervisor") or {}).get("resource_guard") or {})
    interval = float(settings.get("check_interval_seconds", 5.0))
    if last is not None and (now - last).total_seconds() < max(1.0, interval):
        return False

    cgroup = _current_cgroup_path()
    workers_by_unit = {
        str(worker.get("worker_unit") or ""): worker
        for worker in (state.get("workers") or {}).values()
        if isinstance(worker, dict) and worker.get("worker_unit")
    }
    worker_units: dict[str, int] = {}
    control_units: dict[str, int] = {}
    if cgroup is not None:
        try:
            for child in cgroup.glob("drts-worker-*.service"):
                usage = _read_cgroup_number(child, "memory.current")
                if usage is None:
                    continue
                worker = workers_by_unit.get(child.name)
                if worker is not None:
                    previous = worker.get("resource_usage") if isinstance(worker.get("resource_usage"), dict) else {}
                    peak = _read_cgroup_number(child, "memory.peak") or usage
                    worker["resource_usage"] = {
                        "sampled_at": utc_now(),
                        "memory_current_bytes": usage,
                        "memory_peak_bytes": max(int(previous.get("memory_peak_bytes") or 0), peak, usage),
                        "memory_high_bytes": _read_cgroup_number(child, "memory.high"),
                        "memory_max_bytes": _read_cgroup_number(child, "memory.max"),
                    }
                role = str((worker or {}).get("role") or ((worker or {}).get("metadata") or {}).get("control_role") or "")
                (control_units if role == "chair" else worker_units)[child.name] = usage
        except OSError:
            pass

    snapshot = {
        "last_check_at": utc_now(),
        "cgroup_path": str(cgroup) if cgroup else None,
        "memory_current_bytes": _read_cgroup_number(cgroup, "memory.current"),
        "worker_memory_current_bytes": sum(worker_units.values()),
        "control_memory_current_bytes": sum(control_units.values()),
        "worker_unit_count": len(worker_units),
        "control_unit_count": len(control_units),
        "host_available_bytes": _host_available_memory_bytes(),
        "memory_max_bytes": _read_cgroup_number(cgroup, "memory.max"),
        "memory_pressure_some_avg10": _read_memory_pressure_avg10(cgroup),
    }
    changed = any(record.get(key) != value for key, value in snapshot.items())
    record.update(snapshot)
    return changed


def disk_guard_dispatch_blocked(config: dict[str, Any], state: dict[str, Any]) -> bool:
    settings = disk_guard_settings(config)
    if not settings.get("enabled", False):
        return False
    record = state.get("disk_guard") if isinstance(state.get("disk_guard"), dict) else {}
    if bool(record.get("dispatch_blocked")):
        return True
    snapshot = disk_usage_snapshot(_disk_guard_path(config, settings))
    if snapshot is None:
        return False
    return (
        float(snapshot.get("usage_percent") or 0.0) >= float(settings.get("block_dispatch_usage_percent", 85.0))
        or float(snapshot.get("free_gb") or 0.0) < float(settings.get("min_free_gb", 5.0))
    )


def note_dispatch_blocked_by_disk_guard(config: dict[str, Any], state: dict[str, Any], source: str) -> bool:
    if not disk_guard_dispatch_blocked(config, state):
        return False
    guard = state.setdefault("disk_guard", {})
    reason = str(guard.get("reason") or "disk guard blocked dispatch")
    now = utc_now()
    last_at = parse_runtime_timestamp(guard.get("last_dispatch_block_log_at"))
    cooldown_seconds = 300.0
    if (
        guard.get("last_dispatch_block_source") == source
        and guard.get("last_dispatch_block_reason") == reason
        and last_at is not None
        and (datetime.now(timezone.utc) - last_at).total_seconds() < cooldown_seconds
    ):
        return False
    guard["last_dispatch_block_source"] = source
    guard["last_dispatch_block_reason"] = reason
    guard["last_dispatch_block_log_at"] = now
    try:
        write_activity_log(
            config,
            {
                "type": "dispatch_blocked_disk_guard",
                "source": source,
                "message": reason,
                "usage_percent": guard.get("usage_percent"),
                "free_gb": guard.get("free_gb"),
            },
        )
    except OSError:
        pass
    console_log(f"dispatch blocked by disk guard ({source}): {reason}", quiet=SUPERVISOR_LOG_QUIET)
    return True


def mark_dispatch_deferred_by_disk_guard(
    config: dict[str, Any],
    state: dict[str, Any],
    record: dict[str, Any],
    *,
    event_id: str | None = None,
    task_id: str | None = None,
    target_agent: str | None = None,
) -> bool:
    reason = str((state.get("disk_guard") or {}).get("reason") or "disk guard blocked dispatch")
    now = utc_now()
    changed = record.get("status") != "queued" or record.get("deferred_reason") != "disk_guard"
    record["status"] = "queued"
    record["deferred_reason"] = "disk_guard"
    record["last_deferred_at"] = now
    record["last_deferred_message"] = reason
    try:
        write_activity_log(
            config,
            {
                "type": "dispatch_deferred_disk_guard",
                "task_id": task_id,
                "target_agent": target_agent,
                "queue_event_id": event_id,
                "message": reason,
                "usage_percent": (state.get("disk_guard") or {}).get("usage_percent"),
                "free_gb": (state.get("disk_guard") or {}).get("free_gb"),
            },
        )
    except OSError:
        pass
    return changed


def supervisor_shutdown_reason(signum: int) -> str:
    try:
        signal_name = signal.Signals(signum).name
    except ValueError:
        signal_name = str(signum)
    return f"signal:{signal_name}"


def raise_supervisor_shutdown(signum: int, _frame: Any) -> None:
    raise SupervisorShutdown(signum)


def install_supervisor_signal_handlers() -> None:
    signal.signal(signal.SIGTERM, raise_supervisor_shutdown)
    signal.signal(signal.SIGINT, raise_supervisor_shutdown)


def suspend_supervisor_signal_handlers() -> None:
    """Stop converting stop signals into exceptions once shutdown has begun.

    Shutdown cleanup writes runtime state and reaps workers. A second SIGTERM
    landing mid-cleanup would raise a fresh SupervisorShutdown out of that
    work and persist a half-written stop, which is worse than finishing.
    Cleanup is deadline-bounded (SHUTDOWN_TOTAL_BUDGET_SECONDS), so ignoring
    the signal cannot hang: systemd's SIGKILL remains the outer backstop.
    """
    for signum in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(signum, signal.SIG_IGN)
        except (OSError, ValueError):  # not the main thread, or unsupported
            pass


def _supervisor_script_arg_matches(
    part: str,
    *,
    current_script: str,
    current_script_name: str,
    current_script_rel: str,
) -> bool:
    return part == current_script or part == current_script_rel or part.endswith(f"/{current_script_name}")


def supervisor_cmdline_matches_current_script(parts: list[str], proc_cwd: str) -> bool:
    """Is this /proc entry a supervisor for this repository?

    The cwd gate exists to avoid matching a supervisor serving some other
    checkout on the same machine, which is a real thing to guard against. It
    was written as `proc_cwd != str(REPO_ROOT)`, and REPO_ROOT is derived from
    where this file lives. Once the supervisor ran from a pinned release those
    stopped being the same directory:

        proc cwd    /home/lupin/drts-fleet-platform
        REPO_ROOT   .../.artifacts/releases/orchestrator-<sha>

    The comparison could not come out true, so this returned False for every
    process, and terminate_older_supervisors -- the only caller's caller -- had
    nothing to terminate. It did not start failing; it never had the ability to
    succeed. A second supervisor ran 43 hours alongside the systemd one and was
    found only because someone read `ps`.

    Equality was the wrong shape besides. That orphan's cwd was
    `<repo>/tools/development-orchestrator`, a subdirectory, so even against
    the correct root it would not have matched. The question the gate wants to
    ask is whether the process stands inside this repository, which is what it
    now asks.
    """
    current_script = str(SUPERVISOR_ENTRYPOINT.resolve())
    current_script_name = SUPERVISOR_ENTRYPOINT.name
    current_script_rel = "tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py"
    if not parts or not proc_cwd:
        return False
    if not _path_is_within(Path(proc_cwd), CANONICAL_ROOT):
        return False

    # Only match the actual supervisor process, not a parent wrapper such as
    # `timeout ... python3 tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py` or a shell/nohup launcher.
    executable = Path(parts[0]).name
    if _supervisor_script_arg_matches(
        parts[0],
        current_script=current_script,
        current_script_name=current_script_name,
        current_script_rel=current_script_rel,
    ):
        return True
    if executable.startswith("python") and len(parts) > 1:
        return _supervisor_script_arg_matches(
            parts[1],
            current_script=current_script,
            current_script_name=current_script_name,
            current_script_rel=current_script_rel,
        )
    return False


def supervisor_config_argument(parts: list[str], proc_cwd: str) -> str:
    """The --config a supervisor command line names, resolved to a real path.

    Two supervisors are duplicates when they manage the same machine truth,
    not when they merely run the same code out of the same checkout. The
    default matches parse_args, resolved against the process's own cwd because
    that is what the process itself would have done.
    """
    value = ""
    for index, part in enumerate(parts):
        if part == "--config" and index + 1 < len(parts):
            value = parts[index + 1]
            break
        if part.startswith("--config="):
            value = part.split("=", 1)[1]
            break
    candidate = Path(value or ".orchestrator/config.json")
    if not candidate.is_absolute():
        if not proc_cwd:
            return ""
        candidate = Path(proc_cwd) / candidate
    try:
        return str(candidate.resolve())
    except OSError:
        return str(candidate)


def iter_matching_supervisor_pids() -> list[int]:
    """Live supervisors managing the same machine truth as this process.

    The cwd gate alone answers "is this a supervisor for this repository",
    which is not the same question. test_supervisor_shutdown starts the
    shipped entrypoint against a throwaway config to prove a real SIGTERM
    stops it cleanly. That child is a supervisor, it does stand inside the
    repository, and main() runs terminate_older_supervisors for it -- so it
    found the production supervisor, saw a lower pid, and killed it. Running
    the orchestrator suite took the fleet's supervisor down with it, and the
    pre-merge gate runs that suite on every candidate.

    It left no trace where anyone would look: the child writes its
    supervisor_replaced record through its own throwaway config, so the
    canonical activity log shows none and the guard reads as though it had
    never fired.

    Config identity is the question the guard wants. A supervisor on another
    config manages another state file and another queue, and is not a
    duplicate of anything.
    """
    own_config = supervisor_config_argument(list(sys.argv), os.getcwd())
    matches: list[int] = []
    for proc_dir in Path("/proc").iterdir():
        if not proc_dir.name.isdigit():
            continue
        pid = int(proc_dir.name)
        cmdline_path = proc_dir / "cmdline"
        try:
            raw = cmdline_path.read_bytes()
        except OSError:
            continue
        if not raw:
            continue
        parts = [part.decode("utf-8", errors="ignore") for part in raw.split(b"\x00") if part]
        try:
            proc_cwd = str((proc_dir / "cwd").resolve())
        except OSError:
            proc_cwd = ""
        if not supervisor_cmdline_matches_current_script(parts, proc_cwd):
            continue
        if not own_config or supervisor_config_argument(parts, proc_cwd) != own_config:
            continue
        matches.append(pid)
    return sorted(matches)


def process_start_ticks(pid: int | None) -> int | None:
    """When a process started, in clock ticks since boot, or None.

    Field 22 of /proc/<pid>/stat, counted from after the final ')'. The comm
    field is parenthesised and may itself contain spaces and parentheses, so
    splitting the whole line would let a process named `(a b)` shift every
    offset after it.
    """
    if not pid:
        return None
    try:
        stat_text = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return None
    # The remainder after the last ')' begins at field 3 (state), which puts
    # field 22 (starttime) at index 19.
    fields = stat_text.rpartition(")")[2].split()
    if len(fields) < 20:
        return None
    try:
        return int(fields[19])
    except ValueError:
        return None


def supervisor_is_older_than_current(
    candidate_pid: int,
    candidate_start_ticks: int | None,
    current_pid: int,
    current_start_ticks: int | None,
) -> bool:
    """Did `candidate_pid` start before this process did?

    This was `candidate_pid < current_pid`, which reads PID order as start
    order. Linux issues PIDs cyclically up to /proc/sys/kernel/pid_max and
    wraps, and this host has wrapped: processes days old hold PIDs above
    3_000_000 while minutes-old ones sit near 2_000_000. After a wrap a fresh
    supervisor takes a low PID, so `candidate_pid < current_pid` is false for
    every pre-wrap orphan and the guard skips exactly the process it exists to
    terminate. That is the same "a second supervisor ran beside the systemd
    one" this module already documents, reached by a second, independent
    route: the cwd gate was widened to make orphans visible, and then this
    comparison declined to act on them.

    Start order is what the question is actually about, so read it rather than
    infer it. PID order stays the tiebreak for the two cases it can still
    answer -- a shared start tick, and a /proc read that returned nothing.
    """
    if candidate_pid == current_pid:
        return False
    if candidate_start_ticks is None or current_start_ticks is None:
        return candidate_pid < current_pid
    if candidate_start_ticks != current_start_ticks:
        return candidate_start_ticks < current_start_ticks
    return candidate_pid < current_pid


def terminate_older_supervisors(config: dict[str, Any]) -> None:
    current_pid = os.getpid()
    current_start_ticks = process_start_ticks(current_pid)
    terminated: list[int] = []
    for pid in iter_matching_supervisor_pids():
        if not supervisor_is_older_than_current(
            pid, process_start_ticks(pid), current_pid, current_start_ticks
        ):
            continue
        if not pid_is_alive(pid):
            continue
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            continue
        deadline = time.time() + 2.0
        while time.time() < deadline and pid_is_alive(pid):
            time.sleep(0.1)
        if pid_is_alive(pid):
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
            deadline = time.time() + 1.0
            while time.time() < deadline and pid_is_alive(pid):
                time.sleep(0.05)
        terminated.append(pid)
    for pid in terminated:
        write_activity_log(
            config,
            {
                "type": "supervisor_replaced",
                "message": f"Terminated older supervisor process {pid} while starting {current_pid}.",
                "old_pid": pid,
                "new_pid": current_pid,
            },
        )


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run the local orchestrator supervisor loop.")
    parser.add_argument("--config", default=".orchestrator/config.json")
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--no-watch", action="store_true", help="Process the event queue without running watch_events first.")
    parser.add_argument("--replay", action="store_true", help="Pass replay through to watch_events for the first scan.")
    parser.add_argument("--poll-interval", type=float, default=None)
    parser.add_argument("--quiet", action="store_true", help="Suppress terminal heartbeat output.")
    parser.add_argument("--verbose", action="store_true", help="Print active worker and queue details each tick.")
    return parser.parse_args()


def console_log(message: str, *, quiet: bool = False) -> None:
    if quiet:
        return
    timestamp = datetime.now(LOCAL_TZ).strftime("%Y-%m-%d %H:%M:%S")
    print(f"[{timestamp}] {message}", flush=True)


def format_runtime_timestamp_local(ts: str | None) -> str:
    dt = parse_runtime_timestamp(ts)
    if dt is None:
        return "-"
    return dt.astimezone(LOCAL_TZ).strftime("%Y-%m-%d %H:%M:%S")


def _git_capture(repo_root: Path, args: list[str], *, timeout: float = 30.0) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=str(repo_root),
        text=True,
        capture_output=True,
        timeout=timeout,
    )


def _execution_branch(repo_root: Path, request: DeliveryRequest) -> str:
    """Prefer a task-scoped branch override only when Git accepts it.

    The override is owner-authored (e.g. a successor branch published after a
    CI repair) and names the owner's own in-progress branch. A reviewer
    dispatch for the same task must never inherit it: doing so makes
    `_worktree_for_branch` resolve to the owner's existing, possibly-dirty
    worktree instead of an isolated review workspace (see
    SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923). Reviewers always get their
    own agent-scoped default branch, which cannot collide with the owner's.
    """
    default_branch = _task_branch(request.agent_id, request.task_id or "")
    if task_role_for_dispatch_reason(request.reason) == "reviewer":
        return default_branch
    metadata = request.metadata if isinstance(request.metadata, dict) else {}
    task = metadata.get("task") if isinstance(metadata.get("task"), dict) else {}
    configured_branch = task.get("execution_branch")
    if not isinstance(configured_branch, str) or not configured_branch.strip():
        return default_branch

    result = _git_capture(
        repo_root,
        ["check-ref-format", "--branch", configured_branch.strip()],
    )
    if result.returncode != 0:
        return default_branch
    return (result.stdout or "").strip() or default_branch


def _path_is_within(path: Path, parent: Path) -> bool:
    try:
        path.resolve().relative_to(parent.resolve())
    except ValueError:
        return False
    return True


def _worktree_for_branch(
    repo_root: Path,
    branch: str,
    *,
    exclude: Path | None = None,
    within: Path | None = None,
    exclude_within: Path | None = None,
) -> Path | None:
    ref = f"refs/heads/{branch}"
    excluded = exclude.resolve() if exclude else None
    required_parent = within.resolve() if within else None
    excluded_parent = exclude_within.resolve() if exclude_within else None
    try:
        entries = worktree_entries(repo_root)
    except (OSError, ValueError, subprocess.SubprocessError):
        # Never reuse a guessed path. Let Git check branch occupancy on add.
        return None
    for entry in entries:
        if entry.get("branch") == ref:
            path = Path(entry["worktree"]).resolve()
            if excluded is not None and path == excluded:
                continue
            if required_parent is not None and not _path_is_within(path, required_parent):
                continue
            if excluded_parent is not None and _path_is_within(path, excluded_parent):
                continue
            return path
    return None


def _current_branch(path: Path) -> str | None:
    # An unrelated checkout can occupy the preferred owner path. If we
    # cannot confirm its branch, keep looking for an available suffix.
    try:
        result = _git_capture(path, ["branch", "--show-current"])
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return None
    if result.returncode != 0 or result.stderr:
        return None
    return (result.stdout or "").strip() or None


def _branch_exists(repo_root: Path, branch: str) -> bool:
    return _git_capture(repo_root, ["show-ref", "--verify", "--quiet", f"refs/heads/{branch}"]).returncode == 0


def _remote_branch_exists(repo_root: Path, branch: str) -> bool:
    return _git_capture(repo_root, ["rev-parse", "--verify", "--quiet", f"origin/{branch}"]).returncode == 0


def _worker_worktree_base(config: dict[str, Any], repo_root: Path) -> Path:
    settings = ((config.get("branch_strategy") or {}).get("worker_worktrees") or {})
    raw_root = str(settings.get("root") or ".artifacts/worktrees/auto").strip()
    base = Path(raw_root).expanduser()
    if not base.is_absolute():
        base = repo_root / base
    return base.resolve()


def _worker_worktrees_enabled(config: dict[str, Any]) -> bool:
    settings = ((config.get("branch_strategy") or {}).get("worker_worktrees") or {})
    return settings.get("enabled", True) is not False


def _agent_task_slug(agent_id: str, task_id: str) -> str:
    return re.sub(r"[^a-z0-9._-]+", "-", f"{normalize_agent_id(agent_id)}-{task_id.lower()}").strip("-")


def _candidate_worktree_path(base: Path, agent_id: str, task_id: str, branch: str) -> Path:
    slug = _agent_task_slug(agent_id, task_id)
    candidate = base / slug
    if not candidate.exists():
        return candidate
    if _current_branch(candidate) == branch:
        return candidate
    for index in range(2, 20):
        suffixed = base / f"{slug}-{index}"
        if not suffixed.exists() or _current_branch(suffixed) == branch:
            return suffixed
    return base / f"{slug}-{new_runtime_id('wt')}"


def _owner_override_branch(repo_root: Path, request: DeliveryRequest) -> str | None:
    """The ref a task's owner-authored `execution_branch` override currently names, if valid.

    Mirrors the same `check-ref-format` validation `_execution_branch` applies
    for the owner role.
    """
    metadata = request.metadata if isinstance(request.metadata, dict) else {}
    task = metadata.get("task") if isinstance(metadata.get("task"), dict) else {}
    configured_branch = task.get("execution_branch")
    if not isinstance(configured_branch, str) or not configured_branch.strip():
        return None
    result = _git_capture(
        repo_root,
        ["check-ref-format", "--branch", configured_branch.strip()],
    )
    if result.returncode != 0:
        return None
    return (result.stdout or "").strip() or None


def _reviewer_workspace_base(base: Path) -> Path:
    """Dedicated namespace reviewer workspaces live in, and owner workspaces never do.

    Owner and coordination worktrees are always allocated directly under
    `base` (see `_candidate_worktree_path`, `_candidate_coordination_worktree_path`);
    neither one ever descends into a `review/` subdirectory. Giving reviewers
    their own subtree therefore rules out ever landing on an owner's path by
    construction, instead of by comparing branch names or directory slugs
    after the fact and hoping every edge case was enumerated -- the exact
    class of bug this closed, reopened, and closed again (see
    SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 F1, F1.a, F1.b): an owner's
    `execution_branch` override is an arbitrary Git ref an owner can (by
    coincidence or design) set equal to whatever name a reviewer-branch
    picker would ever choose. No name comparison can close that off for
    good; a disjoint namespace does.
    """
    return base / "review"


def _reviewer_owner_branch(repo_root: Path, request: DeliveryRequest) -> str:
    """The branch the task's *owner* is actually working from.

    Used only as a last-resort source of commit content when the task has no
    `candidate_sha` pinned yet -- never to pick the reviewer's own worktree
    path or branch, and never surfaced verbatim in reviewer-facing metadata
    or messages (see `_reviewer_candidate_commit`, which resolves this down
    to a commit before it goes anywhere near reviewer output).
    """
    metadata = request.metadata if isinstance(request.metadata, dict) else {}
    task = metadata.get("task") if isinstance(metadata.get("task"), dict) else {}
    owner_agent = str(task.get("owner") or "").strip() or request.agent_id
    default_branch = _task_branch(owner_agent, request.task_id or "")
    return _owner_override_branch(repo_root, request) or default_branch


def _reviewer_candidate_commit(
    repo_root: Path, request: DeliveryRequest, owner_branch: str
) -> tuple[str, bool]:
    """Resolve the exact, immutable commit a reviewer dispatch must examine.

    Prefers the owner's pinned `candidate_sha` handoff -- the same value the
    wake-up prompt's review guardrails already tell the reviewer to check
    `git rev-parse HEAD` against (see `watch_events.render_wakeup_message`).
    All worktrees of one repository share a single object database, so any
    commit any worktree has made -- pushed or not -- is resolvable here
    without a network fetch. Falls back to the current tip of the owner's
    branch only when no candidate has been pinned yet.

    Returns `(commit, pin_unresolvable)`. `pin_unresolvable` is True only
    when the task pinned an explicit `candidate_sha` that could not be
    resolved locally even after an attempted `git fetch origin` for that
    exact object -- in that case `commit` is the pinned SHA itself (not "",
    and never a substituted owner-branch tip), so callers can report the
    locked candidate's identity instead of silently reviewing something
    else (see SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R3-N2). When no
    candidate is pinned at all and the owner branch also doesn't resolve,
    `commit` is "" and `pin_unresolvable` is False.
    """
    metadata = request.metadata if isinstance(request.metadata, dict) else {}
    task = metadata.get("task") if isinstance(metadata.get("task"), dict) else {}
    raw_sha = task.get("candidate_sha")
    if isinstance(raw_sha, str) and raw_sha.strip() and raw_sha.strip().lower() != "not_applicable":
        pinned = raw_sha.strip()
        result = _git_capture(repo_root, ["rev-parse", "--verify", "--quiet", f"{pinned}^{{commit}}"])
        resolved = (result.stdout or "").strip()
        if result.returncode == 0 and resolved:
            return resolved, False
        _git_capture(repo_root, ["fetch", "origin", pinned], timeout=60.0)
        result = _git_capture(repo_root, ["rev-parse", "--verify", "--quiet", f"{pinned}^{{commit}}"])
        resolved = (result.stdout or "").strip()
        if result.returncode == 0 and resolved:
            return resolved, False
        return pinned, True
    for ref in (f"refs/heads/{owner_branch}", f"refs/remotes/origin/{owner_branch}"):
        result = _git_capture(repo_root, ["rev-parse", "--verify", "--quiet", ref])
        resolved = (result.stdout or "").strip()
        if result.returncode == 0 and resolved:
            return resolved, False
    return "", False


def _reusable_review_worktree(path: Path, commit: str) -> bool:
    """True only when `path` is still exactly what a fresh reviewer allocation would be.

    Detached at `commit`, clean, and -- critically -- still detached (no
    branch checked out). A path that used to satisfy the commit/clean checks
    but has since had a branch attached (e.g. an owner's `execution_branch`
    override coincidentally checked out there, or any other drift) is no
    longer safe to hand back as "the reviewer's existing workspace": a
    branch ref there is exactly what let an owner's branch lookup steal it
    back before (see SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R3-N1). Such
    a path is left untouched and a fresh one is allocated instead.
    """
    try:
        # Don't discover the enclosing repository through a missing .git.
        if not stat.S_ISREG((path / ".git").lstat().st_mode):
            return False
        head = _git_capture(path, ["rev-parse", "--is-inside-work-tree", "--verify", "--quiet", "HEAD"])
        if head.returncode or head.stderr or head.stdout.splitlines() != ["true", commit]:
            return False
        # Filenames and warnings can contain arbitrary bytes. Git can exit
        # zero with only a warning when it cannot read a directory.
        status = subprocess.run(
            ["git", "--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=all"],
            cwd=path, capture_output=True, timeout=30.0,
        )
        if status.returncode or status.stdout or status.stderr:
            return False
        # Only a successful, empty answer proves HEAD is detached.
        branch = _git_capture(path, ["branch", "--show-current"])
        return branch.returncode == 0 and not (branch.stdout or branch.stderr)
    except (OSError, subprocess.SubprocessError, UnicodeError):
        # Even entering the old workspace as Git's cwd can fail.
        return False


def _select_review_worktree(review_base: Path, agent_id: str, task_id: str, commit: str) -> tuple[Path, bool]:
    """Return the detached workspace path and whether it is safe to reuse.

    Never resets or force-checks-out an existing path: if something already
    occupies the natural slug and isn't already a clean, still-detached
    checkout of this exact commit (e.g. earlier drift/WIP, or a branch
    checked out there, left by a prior review round), a fresh,
    distinctly-suffixed path is allocated instead -- the existing workspace
    is left untouched (see SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923).
    """
    slug = f"{_agent_task_slug(agent_id, task_id)}-{commit[:12]}"
    for index in range(1, 20):
        candidate = review_base / (slug if index == 1 else f"{slug}-{index}")
        try:
            # A link can resolve outside the isolated reviewer directory.
            if not stat.S_ISDIR(candidate.lstat().st_mode):
                continue
        except FileNotFoundError:
            return candidate, False
        except OSError:
            continue
        if _reusable_review_worktree(candidate, commit):
            return candidate, True
    return review_base / f"{slug}-{new_runtime_id('rev')}", False


def ensure_reviewer_review_workspace(
    config: dict[str, Any],
    repo_root: Path,
    request: DeliveryRequest,
    base: Path,
    base_branch: str,
) -> tuple[Path, str | None, str | None, str | None]:
    """Give a reviewer a workspace that can never be -- or become -- the owner's.

    Detached at the resolved candidate commit, inside a namespace
    (`_reviewer_workspace_base`) the owner's own path allocator can never
    write into. No branch is ever checked out here, so there is no ref for a
    future owner override to coincidentally collide with.
    """
    owner_branch = _reviewer_owner_branch(repo_root, request)
    commit, pin_unresolvable = _reviewer_candidate_commit(repo_root, request, owner_branch)
    if pin_unresolvable:
        # A candidate_sha was explicitly pinned but no local object (even
        # after `git fetch origin`) matches it. Never substitute the owner's
        # branch tip for a present, locked candidate -- that would silently
        # review the wrong commit under the pinned SHA's name (see
        # SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R3-N2). Report the
        # exact identity we could not provision and fail this dispatch.
        write_activity_log(
            config,
            {
                "type": "worker_workspace_fallback",
                "task_id": request.task_id,
                "target_agent": display_name_for(config, request.agent_id),
                "message": (
                    f"Pinned reviewer candidate_sha `{commit}` could not be resolved locally or via "
                    "`git fetch origin`; refusing to substitute the owner branch tip. Falling back to "
                    f"canonical workspace. owner_branch={owner_branch}"
                ),
            },
        )
        return repo_root, commit, base_branch, "unresolvable_pinned_candidate"
    if not commit:
        write_activity_log(
            config,
            {
                "type": "worker_workspace_fallback",
                "task_id": request.task_id,
                "target_agent": display_name_for(config, request.agent_id),
                "message": (
                    "Could not resolve any locally-reachable commit for reviewer candidate; "
                    f"falling back to canonical workspace. owner_branch={owner_branch}"
                ),
            },
        )
        return repo_root, None, base_branch, "fallback_canonical"

    review_base = _reviewer_workspace_base(base)
    review_base.mkdir(parents=True, exist_ok=True)
    destination, reuse = _select_review_worktree(review_base, request.agent_id, request.task_id or "", commit)
    if reuse:
        return destination.resolve(), commit, base_branch, "existing_review_worktree"

    result = _git_capture(repo_root, ["worktree", "add", "--detach", str(destination), commit], timeout=90.0)
    if result.returncode != 0:
        write_activity_log(
            config,
            {
                "type": "worker_workspace_fallback",
                "task_id": request.task_id,
                "target_agent": display_name_for(config, request.agent_id),
                "message": (
                    "Could not create isolated reviewer worktree; falling back to canonical workspace. "
                    f"commit={commit} stderr={(result.stderr or result.stdout or '').strip()}"
                ),
            },
        )
        return repo_root, commit, base_branch, "fallback_canonical"
    _provision_worktree_node_modules(config, request, repo_root, destination)
    return destination.resolve(), commit, base_branch, "created_review_worktree"


def _coordination_workspace_key(request: DeliveryRequest) -> str:
    metadata = request.metadata if isinstance(request.metadata, dict) else {}
    chair_review = metadata.get("chair_review") if isinstance(metadata.get("chair_review"), dict) else {}
    raw = (
        metadata.get("workspace_key")
        or metadata.get("coordination_workspace_key")
        or chair_review.get("reason")
        or request.reason
        or "coordination"
    )
    slug = re.sub(r"[^a-z0-9._-]+", "-", str(raw).lower()).strip("-")
    return slug or "coordination"


def _is_git_worktree(path: Path) -> bool:
    if not path.is_dir():
        return False
    result = _git_capture(path, ["rev-parse", "--is-inside-work-tree"])
    return result.returncode == 0 and (result.stdout or "").strip() == "true"


def _candidate_coordination_worktree_path(base: Path, agent_id: str, workspace_key: str) -> Path:
    slug = re.sub(
        r"[^a-z0-9._-]+",
        "-",
        f"{normalize_agent_id(agent_id)}-coordination-{workspace_key}",
    ).strip("-")
    candidate = base / slug
    if not candidate.exists() or _is_git_worktree(candidate):
        return candidate
    for index in range(2, 20):
        suffixed = base / f"{slug}-{index}"
        if not suffixed.exists() or _is_git_worktree(suffixed):
            return suffixed
    return base / f"{slug}-{new_runtime_id('wt')}"


def ensure_coordination_workspace(
    config: dict[str, Any],
    request: DeliveryRequest,
) -> tuple[Path, str | None, str | None, str | None]:
    repo_root = config_path(config, "status_file").parents[0].resolve()
    base_branch = str(
        ((config.get("branch_strategy") or {}).get("worker_worktrees") or {}).get("coordination_base_branch")
        or "dev"
    )
    base = _worker_worktree_base(config, repo_root)
    base.mkdir(parents=True, exist_ok=True)
    workspace_key = _coordination_workspace_key(request)
    destination = _candidate_coordination_worktree_path(base, request.agent_id, workspace_key)
    if _is_git_worktree(destination):
        _provision_worktree_node_modules(config, request, repo_root, destination)
        return destination.resolve(), None, base_branch, "existing_coordination_worktree"

    base_ref = f"origin/{base_branch}" if _remote_branch_exists(repo_root, base_branch) else base_branch
    result = _git_capture(
        repo_root,
        ["worktree", "add", "--detach", str(destination), base_ref],
        timeout=90.0,
    )
    if result.returncode != 0:
        write_activity_log(
            config,
            {
                "type": "worker_workspace_fallback",
                "task_id": request.task_id,
                "target_agent": display_name_for(config, request.agent_id),
                "message": (
                    "Could not create isolated coordination worktree; falling back to canonical workspace. "
                    f"key={workspace_key} stderr={(result.stderr or result.stdout or '').strip()}"
                ),
            },
        )
        return repo_root, None, base_branch, "fallback_canonical"
    _provision_worktree_node_modules(config, request, repo_root, destination)
    return destination.resolve(), None, base_branch, "created_coordination_worktree"


def _provision_worktree_node_modules(
    config: dict[str, Any], request: DeliveryRequest, repo_root: Path, destination: Path,
) -> None:
    """Give a task worktree node_modules of its own, filled from the canonical install.

    Worktrees start without node_modules (gitignored), and a worker that had to
    run a slow `pnpm install` first ended up `blocked` at closeout. Linking the
    canonical directories whole solved that, but an install in the worktree then
    wrote through the link: it repointed the canonical packages into the
    worktree, and every worker lost its tools when the worktree was removed.

    So every directory here is real, and only the packages in the canonical
    store are linked. Whatever an installer creates, replaces or deletes stays
    in the worktree, no matter which lane runs it. Workspace packages are the
    worktree's own, as after an install. An existing node_modules is left alone.

    Best-effort: the worktree is delivered with whatever could be linked, and
    what is missing is recorded instead of surfacing later as a missing module.
    """
    entry = None
    try:
        unusable = _fill_worktree_node_modules(repo_root.resolve(), destination.resolve())
        if unusable:
            more = f" and {len(unusable) - 5} more" if len(unusable) > 5 else ""
            entry = {
                "type": "canonical_node_modules_links_broken",
                "count": len(unusable),
                "message": (
                    f"{len(unusable)} canonical node_modules entries are dead or lead outside the canonical "
                    f"checkout ({', '.join(unusable[:5])}{more}). New links in {destination.name} leave them "
                    "out. The canonical node_modules needs a repair."
                ),
            }
    except Exception as exc:
        entry = {
            "type": "worker_workspace_node_modules_incomplete",
            "message": f"Could not finish node_modules in {destination.name}: {exc}",
        }
    if entry is not None:
        try:
            write_activity_log(
                config,
                {"task_id": request.task_id, "target_agent": display_name_for(config, request.agent_id), **entry},
            )
        except Exception:
            pass


def _fill_worktree_node_modules(repo_root: Path, destination: Path) -> list[str]:
    """Create what `destination` lacks; return the canonical entries it cannot use."""
    if destination == repo_root:
        return []  # canonical fallback already has node_modules
    unusable: list[str] = []
    store = (repo_root / "node_modules" / ".pnpm").resolve()
    for source in node_modules_dirs(repo_root):
        target = destination / source.relative_to(repo_root)
        create = target.parent.is_dir() and not os.path.lexists(target)
        try:
            packages = node_modules_packages(source)
        except OSError:
            unusable.append(str(source.relative_to(repo_root)))
            continue
        if create:
            target.mkdir()
        for package in packages:
            link = _worktree_package_link(package, repo_root, destination, store)
            if link is None:
                unusable.append(str(package.relative_to(repo_root)))
            elif create and link.is_dir():
                entry = target / package.relative_to(source)
                entry.parent.mkdir(exist_ok=True)
                entry.symlink_to(link)
        if create and (source / ".bin").is_dir():
            (target / ".bin").mkdir()
            for tool in (source / ".bin").iterdir():
                # A copy, because an installer may write to an existing tool in
                # place. pnpm's launchers find their package relative to
                # themselves, so a copy runs the worktree's.
                if tool.is_file() and not tool.is_symlink():
                    shutil.copy2(tool, target / ".bin" / tool.name)
                else:
                    unusable.append(f"{tool.relative_to(repo_root)} (not a launcher file)")
    return unusable


def _worktree_package_link(package: Path, repo_root: Path, destination: Path, store: Path) -> Path | None:
    """What a worktree should link for this canonical package, or None if it is unusable."""
    try:
        location = package.resolve(strict=True)
    except (OSError, RuntimeError):
        return None
    if location.is_relative_to(store):
        return location
    parts = location.relative_to(repo_root).parts if location.is_relative_to(repo_root) else ()
    if len(parts) == 2 and parts[0] in WORKSPACE_PACKAGE_PARENTS:
        return destination.joinpath(*parts)
    return None


def ensure_execution_workspace(
    config: dict[str, Any],
    request: DeliveryRequest,
    routing: Any | None,
) -> tuple[Path, str | None, str | None, str | None]:
    repo_root = config_path(config, "status_file").parents[0].resolve()
    mode = str((request.metadata or {}).get("mode") or "").strip().lower()
    if not _worker_worktrees_enabled(config):
        return repo_root, None, None, None
    if mode == "coordination":
        return ensure_coordination_workspace(config, request)
    if not request.task_id or mode == "planning":
        return repo_root, None, None, None

    base_branch = routing.base_branch if routing else "dev"
    base = _worker_worktree_base(config, repo_root)

    if task_role_for_dispatch_reason(request.reason) == "reviewer":
        return ensure_reviewer_review_workspace(config, repo_root, request, base, base_branch)

    branch = _execution_branch(repo_root, request)
    # Never let an owner's branch lookup resolve into the reviewer namespace:
    # if a reviewer workspace has drifted onto a branch that happens to equal
    # the owner's execution_branch override, it must stay the reviewer's --
    # not get claimed here as the owner's "existing_worktree" (see
    # SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R3-N1).
    existing = _worktree_for_branch(
        repo_root,
        branch,
        exclude=repo_root,
        within=base,
        exclude_within=_reviewer_workspace_base(base),
    )
    if existing is not None:
        return existing, branch, base_branch, "existing_worktree"

    base.mkdir(parents=True, exist_ok=True)
    destination = _candidate_worktree_path(base, request.agent_id, request.task_id, branch)
    if destination.exists() and _current_branch(destination) == branch:
        return destination.resolve(), branch, base_branch, "existing_path"

    branch_checked_out = _worktree_for_branch(repo_root, branch) is not None
    local_branch_exists = _branch_exists(repo_root, branch)
    if local_branch_exists:
        command = ["worktree", "add"]
        if branch_checked_out:
            command.append("--force")
        command.extend([str(destination), branch])
    elif _remote_branch_exists(repo_root, branch):
        command = ["worktree", "add", "-b", branch, str(destination), f"origin/{branch}"]
    else:
        base_ref = f"origin/{base_branch}" if _remote_branch_exists(repo_root, base_branch) else base_branch
        command = ["worktree", "add", "-b", branch, str(destination), base_ref]
    result = _git_capture(repo_root, command, timeout=90.0)
    if result.returncode != 0:
        write_activity_log(
            config,
            {
                "type": "worker_workspace_fallback",
                "task_id": request.task_id,
                "target_agent": display_name_for(config, request.agent_id),
                "message": (
                    "Could not create isolated worker worktree; falling back to canonical workspace. "
                    f"branch={branch} stderr={(result.stderr or result.stdout or '').strip()}"
                ),
            },
        )
        return repo_root, branch, base_branch, "fallback_canonical"
    # An inactive branch can be behind a verified continuation already
    # observed from origin. This new, unshared worktree is safe to advance
    # before we deliver it. Leave existing worktrees and diverged refs alone.
    if local_branch_exists and not branch_checked_out:
        remote = _git_capture(
            repo_root, ["rev-parse", "--verify", "--quiet", f"refs/remotes/origin/{branch}^{{commit}}"],
        )
        if remote.returncode == 0:
            tip = remote.stdout.strip()
            ancestor = _git_capture(destination, ["merge-base", "--is-ancestor", "HEAD", tip])
            if ancestor.returncode == 0:
                merge = _git_capture(destination, ["merge", "--ff-only", "--quiet", tip])
                if merge.returncode != 0:
                    write_activity_log(config, {
                        "type": "worker_workspace_fast_forward_failed",
                        "task_id": request.task_id,
                        "target_agent": display_name_for(config, request.agent_id),
                        "message": f"Could not fast-forward the new worker worktree to {tip}.",
                    })
    _provision_worktree_node_modules(config, request, repo_root, destination)
    return destination.resolve(), branch, base_branch, "created_worktree"


def attach_workspace_metadata(
    config: dict[str, Any],
    request: DeliveryRequest,
    workspace_root: Path,
    branch: str | None,
    base_branch: str | None,
    workspace_source: str | None,
) -> None:
    canonical_root = config_path(config, "status_file").parents[0].resolve()
    request.metadata = dict(request.metadata or {})
    request.metadata["workspace_root"] = str(workspace_root)
    request.metadata["canonical_root"] = str(canonical_root)
    if branch:
        request.metadata["task_branch"] = branch
    if base_branch:
        request.metadata["base_branch"] = base_branch
    if workspace_source:
        request.metadata["workspace_source"] = workspace_source

    mode = str(request.metadata.get("mode") or "").strip().lower()
    acceptance_notice = (
        "- Acceptance: verify pages yourself. You may start product servers, Docker Compose and "
        "Playwright/headless Chromium on this VM, open the deployed shared dev site, or use the existing "
        "hosted browser workflows. Record which environment and SHA the evidence came from, and stop what "
        "you started. Hand a step to a person only for a physical device, a payment authorization or a "
        "person's own identity, and state which automated check you tried first.\n"
    )
    repair_root = str(workspace_root) if workspace_root != canonical_root else "<worktree-path>"
    node_deps_notice = (
        "- Node dependencies: run `python3 tools/development-orchestrator/bin/ensure-local-node-modules.py "
        f"repair --root {repair_root}` ONLY if a Node check fails with unresolved modules or this task "
        "modified dependencies (skip for docs-only or Python-only work to save disk). "
        "Before running repair, check `df -h /` (and `df -BM --output=avail /`); if available space is "
        "below 20G (20480M), stop and report instead of installing. "
        "Do NOT run `pnpm install` directly in a worktree that still has legacy symlinked `node_modules`. "
        "`packages/control-plane-auth` exports only `dist/`, so before running typecheck/tests on packages "
        "that depend on `@drts/control-plane-auth` (such as `apps/api` or `apps/passenger-app-web`), build it "
        "first with `pnpm --filter @drts/control-plane-auth build` (or `pnpm --filter \"<app>^...\" build` / "
        "`turbo run typecheck`).\n"
    )
    is_reviewer = task_role_for_dispatch_reason(request.reason) == "reviewer"
    status_cli = task_board_cli_path()
    task_payload = request.metadata.get("task")
    task_payload = task_payload if isinstance(task_payload, dict) else {}
    review_request = task_payload.get("acceptance_review_request")
    acceptance_review_notice = ""
    if is_reviewer and isinstance(review_request, dict) and review_request.get("state") == "pending":
        snapshot = {key: review_request[key] for key in (
            "task_id", "candidate_sha", "candidate_generation", "reviewed_sha", "merge_sha", "reviewer"
        )}
        acceptance_review_notice = (
            "\nAcceptance reviewer decision (original task only):\n"
            f"- Request `{review_request['request_id']}`: {review_request['reason']}\n"
            f"- Evidence: `{review_request['evidence_ref']}`. Review the frozen candidate read-only; "
            "do not edit, commit, push, switch branches or approve it again.\n"
            f"- Set `ACCEPTANCE_REVIEW_SNAPSHOT_JSON` to `{json.dumps(snapshot, sort_keys=True)}` "
            f"and `ACCEPTANCE_REVIEW_REQUEST_ID` to `{review_request['request_id']}` for your decision.\n"
            f"- If source repair is required, use existing `reopen {request.task_id} <findings>`; "
            f"otherwise use `decline-acceptance-review {request.task_id} {review_request['request_id']} <reason>`. "
            "Only the assigned reviewer decides; the request grants no acceptance credit.\n"
        )
    if (
        request.task_id
        and is_reviewer
        and task_is_noncanonical_report(task_payload)
        and workspace_root == canonical_root
    ):
        # No Git candidate exists to isolate for an explicit
        # `mutates_canonical=false` report/verification review --
        # `workspace_source` is `fallback_canonical` by construction here,
        # not a provisioning failure. Say so honestly instead of reusing the
        # "isolated review workspace could not be created" wording below
        # (see SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R5-N1). If the
        # report task's owner branch happens to exist, `_reviewer_candidate_commit`
        # resolves a real commit and this task gets an actual isolated
        # worktree instead (`workspace_root != canonical_root`); that case
        # falls through to the ordinary isolated-workspace notice below
        # rather than falsely claiming "canonical workspace" here (see
        # SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R6-N2).
        notice = (
            "\n\nSupervisor-assigned workspace:\n"
            f"- Worker cwd: `{workspace_root}` (canonical workspace; this is a report/evidence review "
            "with no Git candidate to isolate).\n"
            f"- Canonical machine-truth root: `{canonical_root}`.\n"
            "- Do not `git switch` the canonical root for task code.\n"
            f"{acceptance_notice}"
            f"{node_deps_notice}"
        )
    elif request.task_id and is_reviewer and workspace_source == "unresolvable_pinned_candidate":
        # The task locked a candidate_sha we could not resolve to any local
        # object (see `_reviewer_candidate_commit`). Report that honestly
        # instead of quietly handing back some other commit under the
        # locked SHA's name (see SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923
        # R3-N2).
        notice = (
            "\n\nSupervisor-assigned workspace:\n"
            f"- Worker cwd: `{workspace_root}` (canonical workspace fallback; locked candidate could not "
            "be provisioned).\n"
            f"- Locked candidate `{branch}` is not resolvable in this repository, even after an "
            "attempted `git fetch origin` -- do NOT review this workspace's HEAD as if it were that "
            "candidate. Report `blocker`/`progress` and wait for the object to become available.\n"
            f"- Canonical machine-truth root: `{canonical_root}`.\n"
            "- Do not `git switch` the canonical root for task code.\n"
            f"{acceptance_notice}"
            f"{node_deps_notice}"
        )
    elif request.task_id and is_reviewer and workspace_root != canonical_root:
        # `branch` is actually the resolved candidate commit here (see
        # `ensure_reviewer_review_workspace`) -- no branch is ever checked
        # out in a reviewer workspace, so the prompt must say so honestly
        # instead of implying a branch exists to `git switch` to (see
        # SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923).
        notice = (
            "\n\nSupervisor-assigned workspace:\n"
            f"- Worker cwd: `{workspace_root}` (isolated, detached review workspace).\n"
            f"- Reviewing candidate `{branch}`; no branch is checked out here -- do not `git switch`.\n"
            f"- Canonical machine-truth root: `{canonical_root}`.\n"
            f"- Use `{status_cli}` for state changes; it runs current release code and writes through "
            "`ORCH_STATUS_ROOT` / `AI_STATUS_ROOT` to canonical machine truth.\n"
            f"{acceptance_notice}"
            f"{node_deps_notice}"
        )
    elif request.task_id and is_reviewer and workspace_root == canonical_root:
        notice = (
            "\n\nSupervisor-assigned workspace:\n"
            f"- Worker cwd: `{workspace_root}` (canonical workspace fallback; isolated review workspace "
            "could not be created).\n"
            f"- Canonical machine-truth root: `{canonical_root}`.\n"
            "- Do not `git switch` the canonical root for task code.\n"
            f"{acceptance_notice}"
            f"{node_deps_notice}"
        )
    elif request.task_id and branch:
        if workspace_root == canonical_root:
            workspace_line = (
                f"- Worker cwd: `{workspace_root}` (canonical workspace fallback; avoid switching it to another task branch)."
            )
        else:
            workspace_line = f"- Worker cwd: `{workspace_root}` (isolated task worktree)."
        notice = (
            "\n\nSupervisor-assigned workspace:\n"
            f"{workspace_line}\n"
            f"- Task branch: `{branch}` from base `{base_branch or 'dev'}`.\n"
            f"- Canonical machine-truth root: `{canonical_root}`.\n"
            f"- Use `{status_cli}` for state changes; it runs current release code and writes through "
            "`ORCH_STATUS_ROOT` / `AI_STATUS_ROOT` to canonical machine truth.\n"
            "- Do not `git switch` the canonical root for task code; use the assigned cwd/branch.\n"
            f"{acceptance_notice}"
            f"{node_deps_notice}"
        )
    elif mode == "coordination" and workspace_root != canonical_root:
        notice = (
            "\n\nSupervisor-assigned workspace:\n"
            f"- Worker cwd: `{workspace_root}` (isolated coordination worktree).\n"
            f"- Canonical machine-truth root: `{canonical_root}`.\n"
            "- Read/write machine truth through the absolute canonical paths above or `ORCH_STATUS_ROOT`; "
            "do not infer live status from this worktree's checked-out copy.\n"
            "- Do not edit product code from a coordination run.\n"
            f"{acceptance_notice}"
            f"{node_deps_notice}"
        )
    else:
        return
    # Retries reconstruct `request` from a worker's `request_snapshot`
    # (`request_for_worker` -> `retry_due_workers`), which already carries a
    # previously-rendered notice for whatever workspace that earlier attempt
    # was assigned. `ensure_execution_workspace` may legitimately reallocate
    # a *different* workspace this time (e.g. the prior reviewer checkout
    # went dirty or had a branch attached, see `_reusable_review_worktree`).
    # Always replace any prior notice with the one reflecting the current
    # allocation instead of leaving a stale heading/path/branch in place
    # (see SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R6-N1).
    marker = "\n\nSupervisor-assigned workspace:"
    marker_index = request.message.find(marker)
    base_message = request.message[:marker_index] if marker_index != -1 else request.message
    # Adapters write the prompt as UTF-8 and hash it for the activity log.
    # Keep the actual cwd in metadata, argv and the environment byte-exact.
    display_notice = _worktree_diagnostic(notice)
    if display_notice != notice:
        display_notice += (
            "- The workspace path above contains escaped bytes. Use the assigned cwd "
            "or \"$ORCH_WORKSPACE_ROOT\" for filesystem operations.\n"
        )
    request.message = base_message.rstrip() + display_notice + acceptance_review_notice


def summarize_runtime(state: dict[str, Any], approval_state: dict[str, Any]) -> dict[str, Any]:
    workers = state.get("workers", {}) or {}
    queue_events = state.get("queue", {}).get("events", {}) or {}
    pending_approvals = pending_approval_items(approval_state)
    active_workers = [
        {
            "run_id": run_id,
            "task_id": worker.get("task_id"),
            "agent_id": worker.get("agent_id"),
            "provider": worker.get("provider"),
            "status": worker.get("status"),
        }
        for run_id, worker in workers.items()
        if is_active_worker(worker)
    ]
    queue_items = [
        {
            "event_id": event_id,
            "status": record.get("status"),
            "run_id": record.get("run_id"),
            "error": record.get("error"),
        }
        for event_id, record in queue_events.items()
        if str(record.get("status") or "") not in {"completed", "done"}
    ]
    return {
        "active_worker_count": len(active_workers),
        "queue_count": len(queue_items),
        "pending_approval_count": len(pending_approvals),
        "active_workers": active_workers,
        "queue_items": queue_items,
    }


def safe_load_approval_state(config: dict[str, Any]) -> dict[str, Any]:
    try:
        state = load_approval_state(config)
    except KeyError:
        return {"pending": [], "history": []}
    pending = [item for item in (state.get("pending", []) or []) if item.get("status") == "pending"]
    return {
        **state,
        "pending": pending,
        "history": state.get("history", []) or [],
    }


def log_runtime_summary(
    state: dict[str, Any],
    approval_state: dict[str, Any],
    *,
    changed: bool,
    quiet: bool,
    verbose: bool,
    previous_heartbeat: str | None = None,
    warn_after_seconds: float = 10.0,
    once: bool = False,
) -> None:
    summary = summarize_runtime(state, approval_state)
    heartbeat = (
        state.get("supervisor", {}).get("last_heartbeat_at")
        or "-"
    )
    heartbeat_local = format_runtime_timestamp_local(heartbeat if heartbeat != "-" else None)
    lag_seconds = heartbeat_lag_seconds(previous_heartbeat, heartbeat)
    lag_summary = f"{lag_seconds:.1f}s" if lag_seconds is not None else "-"
    mode = "once" if once else "tick"
    console_log(
        (
            f"supervisor {mode}: heartbeat={heartbeat_local} lag={lag_summary} changed={'yes' if changed else 'no'} "
            f"queue={summary['queue_count']} "
            f"approvals={summary['pending_approval_count']} "
            f"active_workers={summary['active_worker_count']}"
        ),
        quiet=quiet,
    )
    if lag_seconds is not None and lag_seconds > warn_after_seconds:
        console_log(
            f"WARNING heartbeat lag exceeded threshold: {lag_seconds:.1f}s > {warn_after_seconds:.1f}s",
            quiet=quiet,
        )
    if not verbose or quiet:
        return
    console_log(f"heartbeat: {heartbeat_local} (utc={heartbeat}, lag={lag_summary})", quiet=quiet)
    if summary["active_workers"]:
        details = ", ".join(
            f"{item['agent_id'] or item['provider']}:{item['task_id']}({item['status']})"
            for item in summary["active_workers"]
        )
        console_log(f"active workers: {details}", quiet=quiet)
    else:
        console_log("active workers: none", quiet=quiet)
    if summary["queue_items"]:
        details = ", ".join(
            f"{item['event_id']}({item['status']})"
            for item in summary["queue_items"]
        )
        console_log(f"queue: {details}", quiet=quiet)
    else:
        console_log("queue: empty", quiet=quiet)


def desired_focus_mode_from_status(status: dict[str, Any]) -> str:
    execution_mode = str(status.get("execution_mode") or "").strip()
    if execution_mode == "discussion_planning":
        return "planning"
    return "execution"


def runtime_mode_for_snapshot(reason: str | None, metadata: dict[str, Any] | None) -> str:
    metadata = metadata or {}
    explicit = str(metadata.get("mode") or "").strip().lower()
    if explicit in MODE_BUCKETS:
        return explicit
    normalized_reason = str(reason or "").strip().lower()
    if normalized_reason.startswith("planning:"):
        return "planning"
    if normalized_reason.startswith("coordination:"):
        return "coordination"
    return "execution"


def worker_runtime_mode(worker: dict[str, Any]) -> str:
    snapshot = dict(worker.get("request_snapshot", {}) or {})
    return runtime_mode_for_snapshot(snapshot.get("reason"), snapshot.get("metadata"))


def update_supervisor_mode_metadata(
    state: dict[str, Any],
    *,
    focus_mode: str,
    heartbeat_at: str,
) -> None:
    supervisor_state = state.setdefault("supervisor", {})
    previous_focus = str(supervisor_state.get("focus_mode") or "").strip()
    supervisor_state["focus_mode"] = focus_mode
    supervisor_state["mode_status"] = "active"
    supervisor_state.setdefault("mode_switch_requested", None)
    if previous_focus and previous_focus != focus_mode:
        supervisor_state["last_mode_switch_at"] = heartbeat_at

    occupancy = {
        "planning": {"running": 0, "pending": 0, "queued": 0},
        "execution": {"running": 0, "pending": 0, "queued": 0},
        "coordination": {"running": 0, "pending": 0, "queued": 0},
    }

    for worker in state.get("workers", {}).values():
        worker_status = str(worker.get("status") or "")
        if worker_status not in ACTIVE_RUNTIME_STATUSES:
            continue
        snapshot = dict(worker.get("request_snapshot", {}) or {})
        bucket = runtime_mode_for_snapshot(snapshot.get("reason"), snapshot.get("metadata"))
        occupancy.setdefault(bucket, {"running": 0, "pending": 0, "queued": 0})
        occupancy[bucket]["pending" if worker_status == "suspended_approval" else "running"] += 1

    active_event_ids = active_worker_queue_event_ids(state, ACTIVE_RUNTIME_STATUSES)
    for event_id, record in state.get("queue", {}).get("events", {}).items():
        if event_id in active_event_ids:
            continue
        queue_status = str(record.get("status") or "").strip().lower()
        if queue_status in {"completed", "failed", "done"}:
            continue
        bucket = str(record.get("mode") or "execution").strip().lower()
        if bucket not in occupancy:
            bucket = "execution"
        if queue_status == "queued":
            occupancy[bucket]["queued"] += 1
        else:
            occupancy[bucket]["pending"] += 1

    supervisor_state["mode_occupancy"] = occupancy
    # Planning skips the dispatcher. A worker or review can also appear in
    # delivery after dispatch and finish during the next reconciliation.
    if focus_mode != "execution" or idle_interrupted(state):
        reset_idle_clock(state)


def mark_supervisor_stopped(
    config: dict[str, Any],
    *,
    reason: str,
    signum: int | None = None,
    terminate_workers: bool = True,
) -> bool:
    stopped_at = utc_now()
    message = f"Supervisor stopped before worker completed: {reason}"
    changed = False
    try:
        state = load_runtime_state(config)
    except Exception as exc:
        console_log(f"unable to load runtime state during supervisor shutdown: {exc}", quiet=SUPERVISOR_LOG_QUIET)
        return False

    supervisor_state = state.setdefault("supervisor", {})
    previous_pid = supervisor_state.get("pid")
    reset_idle_clock(state)
    supervisor_state["last_pid"] = previous_pid
    supervisor_state["pid"] = None
    supervisor_state["lifecycle"] = "stopped"
    supervisor_state["mode_status"] = "stopped"
    supervisor_state["stopped_at"] = stopped_at
    supervisor_state["stop_reason"] = reason
    if signum is not None:
        supervisor_state["stop_signal"] = signum
    changed = True

    active_statuses = set(ACTIVE_RUNTIME_STATUSES)
    doomed_pids: list[int] = []
    for worker in state.setdefault("workers", {}).values():
        status = str(worker.get("status") or "")
        if status not in active_statuses:
            continue
        worker["previous_status"] = status
        worker["status"] = "interrupted"
        worker["last_event_at"] = stopped_at
        worker["last_error"] = message
        worker["interrupted_by"] = "supervisor_shutdown"
        worker["supervisor_stopped_at"] = stopped_at
        if worker.get("pid"):
            worker["stopped_pid"] = worker.get("pid")
            doomed_pids.append(int(worker["pid"]))
        worker["pid"] = None
        queue_event_id = worker.get("queue_event_id")
        if queue_event_id:
            record = queue_status(state, str(queue_event_id))
            if str(record.get("status") or "") not in {"completed", "failed", "done"}:
                record["status"] = "failed"
                record["processed_at"] = stopped_at
                record["error"] = message
        changed = True

    # One overlapped sweep instead of a serial grace period per worker, so a
    # full fleet costs ~1s of the stop budget rather than ~12s.
    if terminate_workers and doomed_pids:
        terminate_worker_pids(doomed_pids)

    chair = state.setdefault("chair_review", {})
    active_review = chair.get("active_review")
    if active_review:
        queue_event_id = active_review.get("queue_event_id")
        if queue_event_id:
            record = queue_status(state, str(queue_event_id))
            if str(record.get("status") or "") not in {"completed", "failed", "done"}:
                record["status"] = "failed"
                record["processed_at"] = stopped_at
                record["error"] = f"Supervisor stopped before chair review completed: {reason}"
        chair["interrupted_review"] = {
            **dict(active_review),
            "interrupted_at": stopped_at,
            "interruption_reason": reason,
        }
        chair["active_review"] = None
        changed = True

    update_supervisor_mode_metadata(
        state,
        focus_mode=str(supervisor_state.get("focus_mode") or "execution"),
        heartbeat_at=stopped_at,
    )
    supervisor_state["lifecycle"] = "stopped"
    supervisor_state["mode_status"] = "stopped"
    supervisor_state["pid"] = None

    try:
        save_runtime_state(config, state)
        write_activity_log(
            config,
            {
                "type": "supervisor_stopped",
                "message": f"Supervisor stopped cleanly: {reason}",
                "old_pid": previous_pid,
                "stopped_at": stopped_at,
                "signal": signum,
            },
        )
    except Exception as exc:
        console_log(f"unable to save runtime state during supervisor shutdown: {exc}", quiet=SUPERVISOR_LOG_QUIET)
        return False
    return changed


def planning_primary_file(workspace: Path, status: dict[str, Any], current_owner: str) -> str:
    discussion_loop = status.get("discussion_loop", {}) if isinstance(status.get("discussion_loop"), dict) else {}
    starter = str(discussion_loop.get("starter") or "").strip()
    supervisor = str(discussion_loop.get("supervisor") or "").strip()

    if current_owner == supervisor:
        return "consensus-packet.md"
    if current_owner == starter and not (workspace / "review-round-1.md").exists():
        return "starter-draft.md"
    for candidate in ("review-round-1.md", "review-round-2.md", "review-round-3.md", "review-round-4.md"):
        if (workspace / candidate).exists():
            return candidate
    return "starter-draft.md"


def planning_target_files(workspace: Path, primary_file: str) -> list[str]:
    candidates = [
        "README.md",
        "starter-draft.md",
        "scope-matrix.md",
        "backlog-proposal.md",
        "baton-log.md",
        "supervisor-queue.md",
        primary_file,
        "consensus-packet.md",
    ]
    result: list[str] = []
    for candidate in candidates:
        path = workspace / candidate
        if path.exists():
            result.append(relpath(path))
    return list(dict.fromkeys(result))


def build_planning_baton_message(
    config: dict[str, Any],
    *,
    workspace: str,
    current_owner: str,
    primary_file: str,
    target_files: list[str],
    status: dict[str, Any] | None = None,
) -> str:
    shared_files = [
        relpath(path)
        for path in selected_shared_files(
            config,
            mode="planning",
            status=status,
        )
    ]
    shared_block = "\n".join(f"- {path}" for path in shared_files) if shared_files else "- (none)"
    target_block = "\n".join(f"- {path}" for path in target_files) if target_files else "- (none)"
    return (
        f"You are the current planning baton owner for `{workspace}`.\n\n"
        f"Primary file to advance: `{primary_file}`\n"
        f"Current baton owner: `{current_owner}`\n\n"
        "Planning goals:\n"
        "- Read the shared canonical files first.\n"
        "- Update the active planning artifact with cited feedback or synthesis.\n"
        "- Do not start execution tasks or implementation commits from this planning dispatch.\n\n"
        "Shared files:\n"
        f"{shared_block}\n\n"
        "Target files:\n"
        f"{target_block}\n"
    )


def ensure_planning_baton_dispatch(
    config: dict[str, Any],
    state: dict[str, Any],
    status: dict[str, Any],
) -> bool:
    if desired_focus_mode_from_status(status) != "planning":
        return False

    workspace_value = str(status.get("discussion_workspace") or "").strip()
    discussion_loop = status.get("discussion_loop", {}) if isinstance(status.get("discussion_loop"), dict) else {}
    current_owner = str(discussion_loop.get("current_owner") or "").strip()
    if not workspace_value or not current_owner:
        return False

    workspace = Path(workspace_value)
    if not workspace.is_absolute():
        # Against the checkout that owns the status file, not against the
        # release copy this code was cut into -- a relative value resolved
        # there points at a path that cannot exist, and the exists() check
        # below then turns that into a silently disabled feature.
        workspace = (CANONICAL_ROOT / workspace).resolve()
    if not workspace.exists():
        return False

    primary_file = planning_primary_file(workspace, status, current_owner)
    workspace_label = workspace.name
    planning_key = f"planning:{workspace_label}:{current_owner}:{primary_file}"

    for worker in state.get("workers", {}).values():
        if str(worker.get("status") or "") not in ACTIVE_RUNTIME_STATUSES:
            continue
        snapshot = dict(worker.get("request_snapshot", {}) or {})
        metadata = dict(snapshot.get("metadata", {}) or {})
        if metadata.get("planning_event_key") == planning_key:
            return False

    queue_records = state.get("queue", {}).get("events", {})
    for event in load_event_queue(config):
        if str(event.get("event_key") or "") != planning_key:
            continue
        record = queue_records.get(str(event.get("event_id") or ""), {})
        if str(record.get("status") or "").lower() not in {"completed", "failed", "done"}:
            return False

    target_files = planning_target_files(workspace, primary_file)
    planning_task_id = f"PLANNING-{workspace_label}-{current_owner}".upper()
    agent = agent_config_for(config, current_owner)
    queue_payload = {
        "event_id": new_runtime_id("evt"),
        "created_at": utc_now(),
        "event_key": planning_key,
        "task_id": planning_task_id,
        "target_agent": agent["id"],
        "target_display_name": display_name_for(config, agent["id"]),
        "provider": agent.get("provider", agent["id"]),
        "reason": f"planning:{primary_file}",
        "message": build_planning_baton_message(
            config,
            workspace=workspace_value,
            current_owner=current_owner,
            primary_file=primary_file,
            target_files=target_files,
            status=status,
        ),
        "context_files": [
            relpath(path)
            for path in selected_shared_files(
                config,
                mode="planning",
                status=status,
            )
        ],
        "target_files": target_files,
        "metadata": {
            "mode": "planning",
            "planning_event_key": planning_key,
            "workspace": workspace_value,
            "current_owner": current_owner,
            "primary_file": primary_file,
            "task": {
                "id": planning_task_id,
                "task_class": "planning",
                "artifacts": target_files,
                "next": f"Advance {primary_file} for the active planning baton.",
            },
        },
    }
    enqueue_event(config, queue_payload)
    queue_record = queue_event_record(state, queue_payload["event_id"])
    queue_record["status"] = "queued"
    queue_record["attempt_count"] = 0
    queue_record["mode"] = "planning"
    write_activity_log(
        config,
        {
            "type": "planning_wake_queued",
            "task_id": planning_task_id,
            "target_agent": display_name_for(config, agent["id"]),
            "message": f"Queued planning baton wake-up for {current_owner}: {primary_file}",
            "queue_event_id": queue_payload["event_id"],
        },
    )
    return True


def _codex_models_changed(config: dict[str, Any], report: dict[str, Any]) -> bool:
    cached = report.get("providers") or {}
    for name, provider in (config.get("providers") or {}).items():
        if not isinstance(provider, dict) or provider.get("delivery_mode") != "codex":
            continue
        settings = provider.get("codex") or {}
        model = str(settings.get("model") or "").strip() or None
        info = cached.get(name)
        if not isinstance(info, dict) or info.get("selected_model") != model:
            return True
    return False


def load_provider_report(config: dict[str, Any]) -> dict[str, Any]:
    try:
        supervisor_cfg = config.get("supervisor", {})
        path = config_path(config, "provider_capabilities")
        report = load_json(path, default={}) or {}
        # The native poll interval must not drive provider CLI calls.
        interval = float(
            supervisor_cfg.get("provider_capabilities_refresh_interval_seconds", 900.0)
        )
        # A model-only reload can change the quota pool even though the login
        # is unchanged. Rebuild once, before pause checks and worker delivery,
        # using the same identity rules as a normal capability refresh.
        expired = interval > 0 and provider_report_age_seconds(path, report) >= interval
        if expired or _codex_models_changed(config, report):
            report = build_provider_capabilities(config)
            write_provider_capabilities(config, report=report)
        return report
    except KeyError:
        return {}


def _sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def extract_prompt_text(command: list[str]) -> str | None:
    if not command:
        return None
    if "--prompt" in command:
        index = command.index("--prompt")
        if index + 1 < len(command):
            return str(command[index + 1])
    # `cli [options] -- <prompt>` (pi): the prompt is the one argument after `--`.
    if len(command) >= 2 and command[-2] == "--":
        return str(command[-1])
    if "-p" in command:
        index = command.index("-p")
        if index + 1 < len(command):
            return str(command[index + 1])
    if len(command) >= 5 and command[1] == "--ask-for-approval" and command[3] == "exec":
        return str(command[-1])
    if len(command) >= 2 and Path(command[0]).name == "codex" and command[1] == "exec":
        return str(command[-1])
    return None


def summarize_command_for_activity_log(command: list[str]) -> dict[str, Any]:
    if not command:
        return {}
    prompt = extract_prompt_text(command)
    sanitized_args: list[str] = []
    skip_next = False
    for index, token in enumerate(command):
        if skip_next:
            skip_next = False
            continue
        if token in {"--prompt", "-p"}:
            skip_next = True
            continue
        if prompt is not None and index == len(command) - 1 and token == prompt:
            continue
        sanitized_args.append(token)
    summary: dict[str, Any] = {
        "argv0": command[0],
        "argc": len(command),
        "args_preview": sanitized_args[:12],
    }
    if len(sanitized_args) > 12:
        summary["args_truncated"] = True
    if prompt:
        summary["prompt_chars"] = len(prompt)
        summary["prompt_sha256"] = _sha256_text(prompt)
        summary["prompt_preview"] = prompt[:240] + ("..." if len(prompt) > 240 else "")
    return summary


def _new_request_metadata(
    config: dict[str, Any], agent: dict[str, Any], overrides: dict[str, Any] | None = None,
) -> dict[str, Any]:
    metadata = dict(overrides or {})
    model_preference = resolve_agent_model_preference(config, agent)
    if model_preference and "model_preference" not in metadata:
        metadata["model_preference"] = model_preference
    return metadata


def build_request(config: dict[str, Any], event: dict[str, Any]) -> DeliveryRequest:
    agent = agent_config_for(config, event["target_agent"])
    metadata = _new_request_metadata(config, agent, event.get("metadata"))
    task_payload = metadata.get("task") if isinstance(metadata.get("task"), dict) else {}
    mode = str(metadata.get("mode") or "").strip().lower()
    if mode not in {"planning", "execution", "coordination"}:
        mode = "planning" if str(task_payload.get("task_class") or "").lower() == "planning" else "execution"
    context_files = event.get("context_files")
    if not context_files:
        context_files = [
            relpath(path)
            for path in selected_shared_files(
                config,
                mode=mode,
                task=task_payload,
            )
        ]
    return DeliveryRequest(
        agent_id=agent["id"],
        provider=agent.get("provider", agent["id"]),
        delivery_mode=config.get("providers", {}).get(agent.get("provider", agent["id"]), {}).get(
            "delivery_mode", agent.get("adapter", "file_inbox")
        ),
        message=event["message"],
        task_id=event.get("task_id"),
        reason=event.get("reason"),
        context_files=context_files,
        target_files=event.get("target_files", []),
        metadata=metadata,
    )


def queue_status(state: dict[str, Any], event_id: str) -> dict[str, Any]:
    return queue_event_record(state, event_id)


def request_snapshot(request: DeliveryRequest) -> dict[str, Any]:
    return {
        "agent_id": request.agent_id,
        "provider": request.provider,
        "delivery_mode": request.delivery_mode,
        "message": request.message,
        "task_id": request.task_id,
        "reason": request.reason,
        "context_files": list(request.context_files),
        "target_files": list(request.target_files),
        "metadata": dict(request.metadata),
    }


def request_from_snapshot(snapshot: dict[str, Any]) -> DeliveryRequest:
    return DeliveryRequest(
        agent_id=snapshot["agent_id"],
        provider=snapshot["provider"],
        delivery_mode=snapshot["delivery_mode"],
        message=snapshot["message"],
        task_id=snapshot.get("task_id"),
        reason=snapshot.get("reason"),
        context_files=list(snapshot.get("context_files", []) or []),
        target_files=list(snapshot.get("target_files", []) or []),
        metadata=dict(snapshot.get("metadata", {}) or {}),
    )


CODEX_DISPATCH_PAUSED = "codex_provider_paused"
CHAIR_APPROVAL_RESOLVED = "chair_approval_resolved"
CHAIR_REVIEW_CHANGED = "dispatch_chair_review_changed"
ORIGINAL_TASK_ACTIVE = "dispatch_original_task_active"
TASK_CONTRACT_CHANGED = "dispatch_execution_contract_changed"
STALE_TASK_DISPATCH = frozenset({
    "dispatch_role_contract_changed", "dispatch_candidate_changed", "dispatch_acceptance_review_changed",
    TASK_CONTRACT_CHANGED,
})


def _task_contract_changed(
    task: dict[str, Any], payload: dict[str, Any], role: str, agent_id: str,
) -> bool:
    """Check the rendered write permissions and owner branch independently of progress updates."""
    default_branch = _task_branch(agent_id, str(task.get("id") or "")) if role == "owner" else ""

    def contract(source: dict[str, Any]) -> tuple[bool, object, str]:
        # Scope order and duplicates do not grant new paths. Preserve malformed
        # values as-is so they cannot compare equal to a valid list of paths.
        scopes = source.get("write_scopes", [])
        if isinstance(scopes, list) and all(isinstance(path, str) for path in scopes):
            scopes = frozenset(scopes)
        branch = source.get("execution_branch") if role == "owner" else None
        override = branch.strip() if isinstance(branch, str) else ""
        return source.get("mutates_canonical") is not False, scopes, override or default_branch

    return contract(payload) != contract(task)


def _snapshot_contract_changed(snapshot: dict[str, Any], task: dict[str, Any]) -> bool:
    """Queued events and worker retries both carry the task that produced their prompt."""
    role = task_role_for_dispatch_reason(snapshot.get("reason"))
    if not role:
        return False
    metadata = snapshot.get("metadata")
    payload = metadata.get("task") if isinstance(metadata, dict) else snapshot.get("task")
    agent_id = str(snapshot.get("agent_id") or snapshot.get("target_agent") or "")
    return _task_contract_changed(task, payload if isinstance(payload, dict) else {}, role, agent_id)


def start_worker_for_request(
    config: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any],
    request: DeliveryRequest,
    *,
    queue_event_id: str | None,
    attempt_count: int,
    event_id_for_log: str | None,
    parent_run_id: str | None = None,
    retry_count: int = 0,
    delivery_mode_override: str | None = None,
    activity_type: str = "worker_started",
    activity_message: str | None = None,
) -> tuple[bool, str | None, dict[str, Any] | None]:
    # Chair events have no task assignment. A queued wake or retry snapshot
    # can outlive its review, including across a supervisor restart.
    def check_chair_review() -> str | None:
        active = (state.get("chair_review") or {}).get("active_review")
        if not queue_event_id or not isinstance(active, dict) or active.get("queue_event_id") != queue_event_id:
            return CHAIR_REVIEW_CHANGED
        if active.get("reason") == "approval_triage" and _retire_resolved_approval_review(
            config, state, active, safe_load_approval_state(config),
        ):
            return CHAIR_APPROVAL_RESOLVED
        return None

    is_chair_review = str(request.reason or "").startswith("chair_review:")
    if is_chair_review and (block := check_chair_review()):
        return False, block, None
    agent = agent_config_for(config, request.agent_id)
    request_metadata = request.metadata if isinstance(request.metadata, dict) else {}
    role = task_role_for_dispatch_reason(request.reason)
    target = display_name_for(config, agent["id"])
    adapter_name = delivery_mode_override or agent.get("adapter", "file_inbox")
    task_payload = request_metadata.get("task")
    task_payload = task_payload if isinstance(task_payload, dict) else {}
    review_request = task_payload.get("acceptance_review_request")
    acceptance_review_dispatch = (
        bool(request.task_id) and role == "reviewer"
        and isinstance(review_request, dict) and review_request.get("state") == "pending"
    )
    admission_state = state
    replaced_parent = None
    if parent_run_id and queue_event_id and (
        adapter_name == "codex" or request.reason == "chair_review:approval_triage"
    ):
        # The retry replaces the exited attempt in its reserved slot. All
        # other workers and resource limits still count toward admission.
        workers = state.get("workers", {})
        parent = workers.get(parent_run_id, {})
        if parent.get("status") == "retry_backoff" and parent.get("queue_event_id") == queue_event_id:
            if pid_is_alive(parent.get("pid")):
                # A spare slot can take other tasks, but cannot start a
                # second copy of this assignment while its PID still runs.
                if request.task_id and role:
                    return False, "resource_admission:retry parent still active", None
            else:
                replaced_parent = parent
                admission_state = {
                    **state,
                    "workers": {key: item for key, item in workers.items() if key != parent_run_id},
                }

    def check_task_dispatch() -> str | None:
        # Direct retries bypass process_queue. Recompute the decision from a
        # fresh board, but never replace a snapshot's candidate with a new one.
        task_map = task_index_from_status(config, load_status(config))
        task = task_map.get(request.task_id)
        if task is None or task_payload.get("id", request.task_id) != request.task_id:
            return "dispatch_acceptance_review_changed" if review_request is not None else "dispatch_role_contract_changed"
        if task.get(role) != target or not task_is_dispatch_eligible_for_agent(task, target, role):
            return "dispatch_role_contract_changed"
        if any(task_payload.get(key) != task.get(key) for key in ("candidate_sha", "candidate_generation")):
            return "dispatch_candidate_changed"
        # The prompt and workspace belong to the original assignment. Retire
        # it on drift so the dispatcher rebuilds both from the same new task.
        if _task_contract_changed(task, task_payload, role, request.agent_id):
            return TASK_CONTRACT_CHANGED
        decision = resolve_domain_dispatch_target(task, task_map, ReadyDispatchPolicy.from_config(config))
        if decision is None or decision.reason.value != request.reason or decision.target_agent != target:
            if acceptance_review_dispatch or request.reason == "acceptance_ready_dispatch":
                return "dispatch_acceptance_review_changed"
            return "dispatch_role_contract_changed"
        if role == "reviewer" and (acceptance_review_dispatch or task.get("status") == "acceptance"):
            current_request = pending_acceptance_review(task)
            if current_request is None or review_request != current_request:
                return "dispatch_acceptance_review_changed"
            if any(w is not replaced_parent and w.get("task_id") == request.task_id and is_active_worker(w)
                   for w in state.get("workers", {}).values()):
                return ORIGINAL_TASK_ACTIVE
        return None

    launch_guard = check_chair_review if is_chair_review else None
    if request.task_id and role:
        launch_guard = check_task_dispatch
        if block := check_task_dispatch():
            return False, block, None
        request.metadata.update({"dispatch_role": role, "dispatch_task_id": request.task_id,
                                 "dispatch_agent": target,
                                 "dispatch_candidate_sha": task_payload.get("candidate_sha") or "",
                                 "dispatch_candidate_generation": task_payload.get("candidate_generation") or ""})
    # Queued work and retry snapshots may predate a pause or model reload.
    # Recheck after the assignment guards, before provisioning a worktree.
    if adapter_name == "codex" and is_agent_dispatch_paused(
        config, state, agent["id"], provider_report=provider_report or {"providers": {}},
        request_metadata=request_metadata,
    ):
        return False, CODEX_DISPATCH_PAUSED, None
    admission = resource_admission_decision(config, admission_state, request_metadata, agent_id=agent["id"])
    if not admission.allowed:
        reason = f"resource_admission:{admission.reason}"
        queue_record = queue_status(state, event_id_for_log) if event_id_for_log else {}
        if queue_record.get("blocked_reason") != reason:
            write_activity_log(
                config,
                {
                    "type": "worker_dispatch_deferred",
                    "task_id": request.task_id,
                    "provider": request.provider,
                    "target_agent": display_name_for(config, agent["id"]),
                    "queue_event_id": event_id_for_log,
                    "message": reason,
                    "execution_count": admission.execution_count,
                    "control_count": admission.control_count,
                    "heavy_count": admission.heavy_count,
                    "total_count": admission.total_count,
                },
            )
        return False, reason, None
    if request.task_id:
        ensure_task_brief(config, task=(request.metadata or {}).get("task"), task_id=request.task_id)
    # OPS-GIT-WORKFLOW-006: refuse dispatch when a fragile-surface diff is
    # uncommitted, so the next dispatch cannot quietly stash design-intent
    # work. Opt-in via `branch_strategy.worker_tree_guard.enabled`.
    guard_block = check_worker_tree_guard(config, reason=request.reason)
    if guard_block and not guard_block.get("log_only"):
        offender_summary = ", ".join(
            f"{item['path']} ~ {item['glob']}" for item in guard_block["offenders"][:5]
        )
        if len(guard_block["offenders"]) > 5:
            offender_summary += f" (+{len(guard_block['offenders']) - 5} more)"
        write_activity_log(
            config,
            {
                "type": "dispatch_blocked_dirty_tree",
                "task_id": request.task_id,
                "target_agent": display_name_for(config, agent["id"]),
                "reason": request.reason,
                "queue_event_id": event_id_for_log,
                "parent_run_id": parent_run_id,
                "dirty_paths": guard_block["dirty_paths"],
                "matched_globs": guard_block["matched_globs"],
                "message": (
                    "Worker dispatch refused: uncommitted fragile-surface diffs in working tree "
                    "(see docs/ops/branch-strategy.md §11). Anchor-commit required before next dispatch. "
                    f"Offenders: {offender_summary}"
                ),
            },
        )
        return False, "dispatch_blocked_dirty_tree", None
    if guard_block and guard_block.get("log_only"):
        write_activity_log(
            config,
            {
                "type": "dispatch_dirty_tree_warning",
                "task_id": request.task_id,
                "target_agent": display_name_for(config, agent["id"]),
                "reason": request.reason,
                "queue_event_id": event_id_for_log,
                "parent_run_id": parent_run_id,
                "dirty_paths": guard_block["dirty_paths"],
                "matched_globs": guard_block["matched_globs"],
                "message": (
                    "worker_tree_guard log_only canary: would have refused dispatch due to "
                    f"uncommitted fragile-surface diffs ({len(guard_block['offenders'])} offenders)."
                ),
            },
        )
    routing = route_task(request.task_id, config=config) if request.task_id else None
    workspace_root, task_branch, base_branch, workspace_source = ensure_execution_workspace(
        config,
        request,
        routing,
    )
    attach_workspace_metadata(config, request, workspace_root, task_branch, base_branch, workspace_source)

    if acceptance_review_dispatch:
        if (workspace_root == config_path(config, "status_file").parent.resolve()
                or workspace_source not in {"existing_review_worktree", "created_review_worktree"}
                or task_branch != task_payload.get("candidate_sha")):
            return False, "reviewer_workspace_unavailable:acceptance_review_requires_pinned_workspace", None
        # Worktree provisioning can fetch/create a detached candidate checkout.
        if block := check_task_dispatch():
            return False, block, None
    if (
        role == "reviewer"
        and workspace_source in ("unresolvable_pinned_candidate", "fallback_canonical")
        and not task_is_noncanonical_report(task_payload)
    ):
        # Provisioning the reviewer's isolated workspace failed outright --
        # either the locked `candidate_sha` could not be resolved locally
        # even after `git fetch origin`, or `git worktree add` itself
        # failed. `attach_workspace_metadata` already put an honest warning
        # in the wake-up prompt, but a prompt warning is not a failed
        # dispatch: without this gate the reviewer was still launched in the
        # mutable canonical/owner workspace and a "running" worker record
        # was created for it (see SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923
        # R4-N1). Defer through the same queue/retry path `resource_admission`
        # already uses instead of ever delivering a review there.
        #
        # Explicit `mutates_canonical=false` report/verification reviews are
        # exempt: they have no Git candidate to isolate at all (candidate_sha
        # and candidate_branch are `not_applicable`), so `workspace_source`
        # is *always* `fallback_canonical` for them by construction, never a
        # transient failure. Gating on it here would defer these reviews
        # forever, since no owner Git ref will ever appear to resolve
        # (see SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R5-N1).
        reason = f"reviewer_workspace_unavailable:{workspace_source}"
        write_activity_log(
            config,
            {
                "type": "worker_dispatch_deferred",
                "task_id": request.task_id,
                "provider": request.provider,
                "target_agent": display_name_for(config, agent["id"]),
                "queue_event_id": event_id_for_log,
                "message": (
                    "Reviewer dispatch deferred: could not provision an isolated review "
                    f"workspace ({workspace_source}). Refusing to deliver into the canonical/owner "
                    "workspace."
                ),
            },
        )
        return False, reason, None

    adapter = build_adapter(adapter_name, config=config, provider_capabilities=provider_report)
    # Worktree setup and CLI probes can outlast either assignment. Codex
    # invokes this after preparation, without persisting the callback.
    if launch_guard and isinstance(adapter, CodexAdapter):
        result = adapter.deliver(request, launch_guard=launch_guard)
    else:
        if is_chair_review and (block := check_chair_review()):
            return False, block, None
        result = adapter.deliver(request)
    if not result.ok:
        if result.error in STALE_TASK_DISPATCH or result.error in {
            CHAIR_APPROVAL_RESOLVED, CHAIR_REVIEW_CHANGED, ORIGINAL_TASK_ACTIVE,
        }:
            return False, result.error, None
        if (result.error or "").startswith(PREFLIGHT_PREFIX):
            record = queue_status(state, event_id_for_log) if event_id_for_log else {}
            if record.get("blocked_reason") != result.error:
                write_activity_log(config, {"type": "worker_dispatch_deferred", "task_id": request.task_id,
                                            "provider": request.provider, "queue_event_id": event_id_for_log,
                                            "message": result.error})
            return False, result.error, None
        write_activity_log(
            config,
            {
                "type": "worker_failed",
                "task_id": request.task_id,
                "target_agent": display_name_for(config, agent["id"]),
                "delivery_mode": result.mode,
                "message": result.error or result.notes or "Worker delivery failed.",
                "queue_event_id": event_id_for_log,
                "parent_run_id": parent_run_id,
            },
        )
        return False, result.error or result.notes or "Worker delivery failed.", None

    worker_run_id = result.run_id or new_runtime_id(request.provider)
    provider_identity = _dispatch_identity(config, provider_report, agent["id"], request_metadata)
    # Branch-strategy routing: stamp the worker record with the integration
    # track it belongs to so the dashboard, promote-nightly workflow, and
    # any downstream PR-creation can see where this work is supposed to land.
    # See docs/ops/branch-strategy.md §4 and orchestrator-integration-guide.md.
    state.setdefault("workers", {})[worker_run_id] = {
        "run_id": worker_run_id,
        "provider": request.provider,
        "agent_id": agent["id"],
        "identity": provider_identity,
        "role": "chair" if request_metadata.get("control_role") == "chair" else "worker",
        "task_id": request.task_id,
        "session_id": result.session_id,
        "mode": result.mode,
        "status": "manual_pending" if result.manual_confirmation_required and not result.auto_delivered else "running",
        "last_event_at": utc_now(),
        "deferred_action": None,
        "resume_token": result.resume_token or result.session_id,
        "pr_url": normalize_pr_url(config, result.pr_url),
        "session_url": result.session_url,
        "attempt_count": attempt_count,
        "queue_event_id": queue_event_id,
        "command": result.command,
        "log_path": result.log_path,
        "payload_path": result.payload_path,
        "result_path": (result.metadata or {}).get("result_path"),
        "pid": result.pid,
        "notes": result.notes,
        "metadata": result.metadata,
        "worker_unit": (result.metadata or {}).get("worker_unit"),
        "workspace_root": str(workspace_root),
        "canonical_root": str(config_path(config, "status_file").parents[0].resolve()),
        "task_branch": task_branch,
        "workspace_source": workspace_source,
        "request_snapshot": request_snapshot(request),
        "parent_run_id": parent_run_id,
        "retry_count": retry_count,
        "next_retry_at": None,
        "last_error": None,
        "last_error_kind": None,
        "last_error_summary": None,
        "last_evidence_ref": None,
        "track": routing.track if routing else None,
        "base_branch": routing.base_branch if routing else None,
        "publish_branch": routing.publish_branch if routing else None,
        "gate_layer": "feat" if routing else None,
        "routing_matched_rule": routing.matched_rule_index if routing else None,
    }
    clear_dispatch_pause(state, task_id=request.task_id, worker_run_id=worker_run_id)
    write_activity_log(
        config,
        {
            "type": activity_type,
            "task_id": request.task_id,
            "target_agent": display_name_for(config, agent["id"]),
            "provider": request.provider,
            "delivery_mode": result.mode,
            "message": activity_message or f"Worker started via {result.adapter}: {request.reason}",
            "queue_event_id": event_id_for_log,
            "worker_run_id": worker_run_id,
            "parent_run_id": parent_run_id,
            "command_summary": summarize_command_for_activity_log(result.command),
            "log_path": result.log_path,
            "payload_path": result.payload_path,
        },
    )
    return True, worker_run_id, result.as_dict()


def _dispatch_defer_retry_seconds(config: dict[str, Any]) -> int:
    return max(1, int((config.get("supervisor") or {}).get("dispatch_defer_retry_seconds", 15)))


def _defer_queue_dispatch(config: dict[str, Any], record: dict[str, Any], reason: str) -> None:
    seconds = 60 if reason.startswith(PREFLIGHT_PREFIX) else _dispatch_defer_retry_seconds(config)
    retry_at = datetime.now(timezone.utc) + timedelta(seconds=seconds)
    record.update(status="waiting_capacity", error=reason, blocked_reason=reason,
                  next_retry_at=retry_at.replace(microsecond=0).isoformat().replace("+00:00", "Z"))


def _return_codex_event_to_queue(
    config: dict[str, Any], state: dict[str, Any], event_id: str | None, reason: str,
) -> None:
    if not event_id:
        return
    record = queue_status(state, event_id)
    attempts = [item for item in state.get("workers", {}).values() if item.get("queue_event_id") == event_id]
    if record.get("status") in {"completed", "failed"} or not all(is_terminal_worker(w) for w in attempts):
        return
    # A retry consumes its budget when scheduled, but only a successful
    # launch advances attempt_count. Save both before detaching the lineage
    # so reconciliation and reload cannot settle the event from old attempts.
    for attempt in attempts:
        for counter in ("attempt_count", "retry_count"):
            record[counter] = max(int(record.get(counter) or 0), int(attempt.get(counter) or 0))
        attempt["queue_event_id"] = None
    record.pop("run_id", None)
    record.pop("processed_at", None)
    _defer_queue_dispatch(config, record, reason)


def _skip_stale_dispatch(
    config: dict[str, Any], record: dict[str, Any], event: dict[str, Any], message: str,
) -> None:
    record.update(status="completed", processed_at=utc_now(), skip_reason="stale_dispatch_event")
    write_activity_log(
        config,
        {
            "type": "wake_skipped",
            "task_id": event.get("task_id"),
            "target_agent": event.get("target_display_name") or event.get("target_agent"),
            "message": message,
            "queue_event_id": event["event_id"],
        },
    )


def _queue_worker_status(worker: dict[str, Any]) -> str:
    return "manual_pending" if worker["status"] in {"manual_pending", "waiting_approval", "suspended_approval"} else "started"


def process_queue(config: dict[str, Any], state: dict[str, Any], provider_report: dict[str, Any]) -> bool:
    changed = False
    task_map = task_index_from_status(config, load_status(config))
    active_statuses = {str(value) for value in ready_dispatch_settings(config).get("active_worker_statuses", [])}
    for event in load_event_queue(config):
        event_id = event.get("event_id")
        if not event_id:
            continue
        record = queue_status(state, event_id)
        if record.get("status") in {"started", "manual_pending", "completed", "failed"}:
            continue
        if record.get("status") == "waiting_capacity":
            next_retry = parse_runtime_timestamp(record.get("next_retry_at"))
            if next_retry is not None and next_retry > datetime.now(timezone.utc):
                continue
        active_worker = next(
            (
                worker
                for worker in state.get("workers", {}).values()
                if worker.get("queue_event_id") == event_id and worker.get("status") in active_statuses
            ),
            None,
        )
        if active_worker:
            desired_status = _queue_worker_status(active_worker)
            if record.get("status") != desired_status or record.get("run_id") != active_worker.get("run_id"):
                record["status"] = desired_status
                record["run_id"] = active_worker.get("run_id") or event_id
                record["processed_at"] = record.get("processed_at") or utc_now()
                changed = True
            continue
        skip_message = stale_dispatch_skip_message(config, event, task_map)
        if skip_message:
            _skip_stale_dispatch(config, record, event, skip_message)
            changed = True
            continue
        if disk_guard_dispatch_blocked(config, state):
            changed = mark_dispatch_deferred_by_disk_guard(
                config,
                state,
                record,
                event_id=event_id,
                task_id=event.get("task_id"),
                target_agent=event.get("target_display_name") or event.get("target_agent"),
            ) or changed
            continue
        if not isinstance(event.get("message"), str) or not event["message"].strip():
            # Never let a malformed persisted event crash the supervisor or be auto-delivered.
            record["status"] = "manual_pending"
            record["processed_at"] = utc_now()
            record["error"] = "invalid_queue_event_missing_message"
            write_activity_log(
                config,
                {
                    "type": "wake_manual_pending",
                    "task_id": event.get("task_id"),
                    "target_agent": event.get("target_display_name") or event.get("target_agent"),
                    "message": "Queue event is missing a non-empty delivery message; manual reconciliation required.",
                    "queue_event_id": event_id,
                },
            )
            changed = True
            continue
        request = build_request(config, event)
        next_attempt = int(record.get("attempt_count", 0)) + 1
        ok, outcome, _ = start_worker_for_request(
            config,
            state,
            provider_report,
            request,
            queue_event_id=event_id,
            attempt_count=next_attempt,
            retry_count=int(record.get("retry_count") or 0),
            event_id_for_log=event_id,
        )
        if not ok:
            if outcome == CHAIR_APPROVAL_RESOLVED:
                changed = True
                continue
            if outcome in STALE_TASK_DISPATCH:
                _skip_stale_dispatch(config, record, event, outcome)
            elif outcome and (outcome == CODEX_DISPATCH_PAUSED or outcome.startswith(
                (PREFLIGHT_PREFIX, "resource_admission:", "reviewer_workspace_unavailable:")
            )):
                _defer_queue_dispatch(config, record, outcome)
            else:
                record.update(status="failed", error=outcome)
            changed = True
            continue

        now = utc_now()
        record.update(attempt_count=next_attempt, last_attempt_at=now, processed_at=now,
                      run_id=outcome, status=_queue_worker_status(state["workers"][outcome]))
        record.pop("error", None)
        record.pop("blocked_reason", None)
        record.pop("next_retry_at", None)
        changed = True
    return changed


def pid_is_alive(pid: int | None) -> bool:
    if not pid:
        return False
    proc_stat = Path(f"/proc/{pid}/stat")
    try:
        stat_text = proc_stat.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        stat_text = ""
    if stat_text:
        parts = stat_text.split()
        if len(parts) >= 3 and parts[2] == "Z":
            reap_child_pid(pid)
            return False
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def terminate_worker_pid(pid: int | None) -> bool:
    if not pid:
        return False
    if not _signal_worker_pid(int(pid), signal.SIGTERM):
        return False
    deadline = time.time() + WORKER_TERM_GRACE_SECONDS
    while time.time() < deadline:
        if not pid_is_alive(pid):
            reap_child_pid(pid)
            return True
        time.sleep(WORKER_TERM_POLL_SECONDS)
    # SIGKILL failing here means the pid is already gone, which is the outcome
    # we wanted; SIGTERM was delivered either way.
    _signal_worker_pid(int(pid), signal.SIGKILL)
    reap_child_pid(pid)
    return True


def terminate_worker_pids(
    pids: Iterable[int | None],
    *,
    budget_seconds: float = SHUTDOWN_TOTAL_BUDGET_SECONDS,
) -> dict[int, bool]:
    """SIGTERM every worker at once, then collect them all against one deadline.

    Terminating serially cost WORKER_TERM_GRACE_SECONDS per worker, so stopping
    a full fleet (`supervisor.resource_guard.max_total_workers` is 12) spent
    ~12s of systemd's 30s TimeoutStopSec waiting out grace periods that could
    have overlapped. Signalling first and waiting once bounds the sweep by the
    grace period plus polling no matter how many workers are running.

    Returns {pid: whether a stop signal was delivered}.
    """
    targets = [int(pid) for pid in pids if pid]
    if not targets:
        return {}
    delivered = {pid: _signal_worker_pid(pid, signal.SIGTERM) for pid in targets}
    pending = [pid for pid, ok in delivered.items() if ok]
    deadline = time.time() + min(WORKER_TERM_GRACE_SECONDS, budget_seconds)
    while pending and time.time() < deadline:
        pending = [pid for pid in pending if _still_running_after_reap(pid)]
        if pending:
            time.sleep(WORKER_TERM_POLL_SECONDS)
    for pid in pending:
        _signal_worker_pid(pid, signal.SIGKILL)
        reap_child_pid(pid)
    return delivered


def _still_running_after_reap(pid: int) -> bool:
    if pid_is_alive(pid):
        return True
    reap_child_pid(pid)
    return False


def normalize_pr_url(config: dict[str, Any], url: str | None) -> str | None:
    if not url:
        return None
    repo = (((config.get("github_bus") or {}).get("repo")) or "").strip()
    if not repo:
        return url
    expected = f"github.com/{repo}/"
    if "github.com/" in url and expected not in url:
        return None
    return url


def file_iso_mtime(path: Path) -> str | None:
    if not path.exists():
        return None
    return datetime.fromtimestamp(path.stat().st_mtime, tz=timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _agy_stream_productive_event_count(content: str) -> int | None:
    """Count agy `--output-format stream-json` events that are real turn progress.

    agy's stream floods the log with `step_update` events as the turn runs,
    including repeated `error_message` steps while it retries/stalls
    internally; those advance the log's mtime without the turn actually
    moving forward. Returns ``None`` when the log has no agy event-shaped
    JSON at all, so callers fall back to plain mtime-based visibility for
    every other adapter's log format.

    Otherwise returns a count of turn steps that actually represent forward
    progress, so `update_from_log` can tell transport visibility (bytes were
    appended) apart from productive progress (the turn advanced):

    - `step_update` entries are deduplicated by `(conversation_id,
      step_index)`, so a replayed/duplicated line for an already-seen step
      never inflates the count.
    - an `agent_response` step immediately followed by an `error_message`
      step (same conversation, next step_index) is a failed attempt, not
      progress -- agy's stream shows this as a continuous retry-then-fail
      loop while a turn is stuck, and none of those attempts ever produced
      a usable response.
    - an `agent_response` step with no known successor yet, and no terminal
      `result` event yet, is *unconfirmed*: a later append could still
      reveal it as a failed retry, so it is not counted until a following
      event (another step, or the terminal result) proves it wasn't. Without
      this, a from-scratch recount on every poll credits each retry's
      optimistic response immediately, an `error_message` invalidates it,
      and the *next* retry's optimistic response gets credited all over
      again -- so repeated failed retries keep re-triggering recovery and
      resetting the stall clock even though the turn never produces a
      usable response.
    - the terminal `result` event only counts when its status is not
      `ERROR`; a structured failure is not progress no matter how much
      stream noise led up to it.
    - `step_update` and `result` payloads are only trusted when their
      nested `step_update`/`result` value is actually a dict. Some other
      providers' logs reuse the `event` field name with a differently
      shaped value (e.g. a plain string), which must neither crash this
      parser nor be misidentified as agy-shaped.
    - a `result` event only establishes agy's schema when the nested dict
      carries a `status` key, mirroring
      ``worker_failure_detector._is_antigravity_result_event``. Some other
      providers' logs reuse `{"event": "result", ...}` with an unrelated
      dict shape (e.g. `{"message": "Task complete"}`), which must not be
      misidentified as agy-shaped either.

    Callers must still scope this to a worker whose configured adapter is
    actually antigravity: captured tool output that happens to embed a
    literal agy stream-json line (e.g. another worker's log inspected via
    `cat`) can carry this exact shape without the worker itself being an
    agy process.
    """
    found_schema = False
    steps: dict[tuple[str, int], str] = {}
    step_order: list[tuple[str, int]] = []
    result_statuses: list[str] = []
    for line in content.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            payload = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(payload, dict):
            continue
        event = payload.get("event")
        if event == "step_update":
            step = payload.get("step_update")
            if not isinstance(step, dict):
                continue
            found_schema = True
            try:
                step_index = int(step.get("step_index"))
            except (TypeError, ValueError):
                continue
            key = (str(step.get("conversation_id") or ""), step_index)
            if key not in steps:
                step_order.append(key)
            steps[key] = str(step.get("step_type") or "").strip()
        elif event == "result":
            result = payload.get("result")
            if not isinstance(result, dict) or "status" not in result:
                continue
            found_schema = True
            result_statuses.append(str(result.get("status") or "").strip().upper())
    if not found_schema:
        return None
    turn_finished = bool(result_statuses)
    last_key = step_order[-1] if step_order else None
    count = 0
    for key in step_order:
        conversation_id, step_index = key
        step_type = steps[key]
        if step_type == "error_message":
            continue
        if step_type == "agent_response":
            next_type = steps.get((conversation_id, step_index + 1))
            if next_type == "error_message":
                continue
            if next_type is None and key == last_key and not turn_finished:
                continue
        count += 1
    count += sum(1 for status in result_statuses if status and status != "ERROR")
    return count


def update_from_log(config: dict[str, Any], worker: dict[str, Any]) -> None:
    log_path_value = worker.get("log_path")
    if not log_path_value:
        return
    log_path = Path(log_path_value)
    if not log_path.exists():
        return
    mtime = file_iso_mtime(log_path)
    try:
        content = log_path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        content = None
    # Only a worker whose *configured* adapter is antigravity may ever be
    # treated as agy-shaped. Matching on log content shape alone (any
    # `{"event": ...}` line) misidentifies other adapters' logs: a Codex
    # worker that captures tool output embedding a literal agy stream-json
    # line (e.g. `cat`-ing another worker's agy log) would otherwise gain
    # `_agy_stream_productive_event_count` and have its own ordinary
    # progress ignored by the agy-only stall-clock logic below.
    agent = agent_config_for(config, str(worker.get("agent_id") or worker.get("provider") or ""))
    is_agy_adapter = str(agent.get("adapter") or "") == "antigravity"
    productive_count = (
        _agy_stream_productive_event_count(content) if content is not None and is_agy_adapter else None
    )
    if productive_count is None:
        worker["_agy_retry_noise_detected"] = False
        if mtime and (not worker.get("last_event_at") or mtime > worker.get("last_event_at", "")):
            worker["last_event_at"] = mtime
    else:
        # The baseline is recorded on every call, not only inside the
        # mtime-advanced branch below. `file_iso_mtime` truncates to whole
        # seconds, so two polls landing in the same second used to skip
        # storing this counter entirely on the poll that first observed a
        # real step (last_event_at was unchanged that tick, so the old code
        # never ran `worker["_agy_stream_productive_event_count"] = ...`).
        # The next poll then compared against a phantom zero baseline and
        # credited every already-seen step as fresh progress, which is
        # exactly how a trailing error-only append on an already-observed
        # log used to falsely mark a stalled worker as recovered.
        previous_count = int(worker.get("_agy_stream_productive_event_count") or 0)
        worker["_agy_stream_productive_event_count"] = productive_count
        # Bytes actually landing in the log this poll (mtime advanced) with
        # no productive gain is concrete evidence of retry-loop noise (a
        # fresh error_message step, say). A log that stayed byte-for-byte
        # unchanged this poll is not noise -- it is silence, which a quiet
        # but live child command (no error, no retry) also produces, and
        # that must remain eligible for CPU-tick-based activity credit.
        log_bytes_advanced = bool(mtime and (not worker.get("last_event_at") or mtime > worker.get("last_event_at", "")))
        worker["_agy_retry_noise_detected"] = log_bytes_advanced and not (productive_count > previous_count)
        if (
            productive_count > previous_count
            and log_bytes_advanced
        ):
            worker["last_event_at"] = mtime
    if content is None:
        return
    for line in content.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            payload = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not worker.get("session_id") and payload.get("session_id"):
            worker["session_id"] = payload.get("session_id")
            worker.setdefault("resume_token", worker["session_id"])
        if payload.get("type") == "result":
            if payload.get("stop_reason") == "tool_deferred":
                worker["status"] = "waiting_approval"
                worker["deferred_tool_use"] = payload.get("deferred_tool_use")
            if payload.get("pr_url") and not worker.get("pr_url"):
                worker["pr_url"] = normalize_pr_url(config, payload.get("pr_url"))
            if payload.get("session_url") and not worker.get("session_url"):
                worker["session_url"] = payload.get("session_url")
    if not worker.get("session_id"):
        for pattern in SESSION_ID_PATTERNS:
            match = pattern.search(content)
            if match:
                worker["session_id"] = match.group(1)
                worker.setdefault("resume_token", worker["session_id"])
                break
    if not worker.get("pr_url"):
        for url in URL_PATTERN.findall(content):
            if "/pull/" in url:
                worker["pr_url"] = normalize_pr_url(config, url)
                break
    worker["pr_url"] = normalize_pr_url(config, worker.get("pr_url"))
    if not worker.get("session_url"):
        for url in URL_PATTERN.findall(content):
            if "/agent" in url or "/sessions/" in url:
                worker["session_url"] = url
                break


def resolve_terminal_worker_reason(worker: dict[str, Any], reason: str) -> str:
    if reason != PREMATURE_EXIT_REASON:
        return reason
    detected = detect_worker_failure(worker)
    return detected or reason


def classify_worker_failure(
    config: dict[str, Any], worker: dict[str, Any], reason: str | None, *, authorized: bool = True
) -> dict[str, Any]:
    # The bare `Model quota exhausted for <group> group` line (see its
    # provenance in worker_failure_detector) is classified by the shared
    # `classify_failure` itself now, gated on the same `authorized` flag this
    # wrapper forwards, so every caller of either function agrees: a caller
    # that recomputes a classification from `reason` text alone without
    # threading the original signal's `provider_pause_authorized` must not
    # silently upgrade an unauthorized citation of that text to quota_terminal.
    return classify_domain_failure(config, worker, reason, authorized=authorized).as_mapping()


def _worker_failure_label_and_summary(failure: dict[str, Any], reason: str) -> tuple[str, str]:
    """Same formatting as `worker_evidence.summarize_worker_failure`, but from an
    already-computed `failure` mapping instead of reclassifying `reason` with
    `summarize_worker_failure`'s classification path."""
    return format_worker_failure_summary(failure, reason)


def infer_pause_resume_at(reason: str | None, *, paused_at: datetime | None = None) -> float | None:
    return infer_domain_pause_resume_at(reason, paused_at=paused_at)


def worker_retry_settings(config: dict[str, Any], provider: str | None) -> dict[str, Any]:
    return domain_retry_settings(config, provider)


def provider_info_for_agent(
    config: dict[str, Any],
    provider_report: dict[str, Any],
    agent_id: str,
) -> dict[str, Any]:
    provider_key = provider_report_key_for_agent(config, agent_id)
    candidates = [provider_key, normalize_agent_id(agent_id)]
    providers = (provider_report.get("providers", {}) or {}) if isinstance(provider_report, dict) else {}
    for candidate in candidates:
        info = providers.get(candidate)
        if isinstance(info, dict):
            return info
    return {}


def provider_pause_registry(state: dict[str, Any]) -> dict[str, Any]:
    state["provider_pause_schema"] = 3
    return state.setdefault("provider_pauses", {})


def _lane_pause_items(state: dict[str, Any]) -> Iterable[tuple[str, dict[str, Any]]]:
    """Lane health and lane-wide actions exclude unused model pools.

    Dispatch and expiry always consult the full registry. A request can select
    a previously unused pool between reconciliation and delivery.
    """
    for key, entry in (state.get("provider_pauses") or {}).items():
        if isinstance(entry, dict) and not entry.get("inactive_pool"):
            yield key, entry


def _hydrate_reason_hint_resume_at(state: dict[str, Any], agent_id: str, entry: dict[str, Any]) -> float | None:
    kind = str(entry.get("kind") or "")
    if kind not in {"quota", "capacity"}:
        return None
    resume_at = entry.get("resume_at")
    if resume_at is not None:
        try:
            return float(resume_at)
        except (TypeError, ValueError):
            return None
    hinted = infer_pause_resume_at(
        str(entry.get("reason") or ""),
        paused_at=parse_runtime_timestamp(str(entry.get("paused_at") or "")),
    )
    if hinted is None:
        return None
    entry["resume_at"] = hinted
    entry["resume_at_source"] = "reason_hint"
    return hinted


def _attach_run_evidence_ref_to_pauses(
    state: dict[str, Any],
    worker_run_id: str | None,
    evidence_ref: str | None,
) -> None:
    run_id = str(worker_run_id or "").strip()
    ref = str(evidence_ref or "").strip()
    if not run_id or not ref:
        return
    for entry in (state.get("provider_pauses") or {}).values():
        if isinstance(entry, dict) and entry.get("worker_run_id") == run_id and not entry.get("evidence_ref"):
            entry["evidence_ref"] = ref


def pause_provider(
    state: dict[str, Any],
    agent_id: str,
    reason: str,
    *,
    kind: str,
    reset_seconds: int | None = None,
    identity: dict[str, Any] | None = None,
    worker_run_id: str | None = None,
    evidence_ref: str | None = None,
    signal_source: str | None = None,
    provider_pause_authorized: bool | None = None,
) -> str:
    normalized = normalize_agent_id(agent_id) or str(agent_id).strip()
    resume_at = (
        datetime.now(timezone.utc).timestamp() + reset_seconds
        if reset_seconds is not None
        else None
    )
    resume_source = "reset_seconds" if reset_seconds is not None else None
    if kind in {"quota", "capacity"}:
        hinted = infer_pause_resume_at(reason)
        # The provider states when the quota actually resets; a caller-supplied
        # default (quota pauses hardcode 4h) is only a guess. Waking earlier than
        # the stated reset just burns an attempt and re-pauses, so take whichever
        # is later.
        if hinted is not None and (resume_at is None or hinted > resume_at):
            resume_at = hinted
            resume_source = "reason_hint"
    entry = {
        "kind": kind,
        "reason": reason,
        "paused_at": utc_now(),
        "resume_at": resume_at,
        "schema": 3,
        "lane_id": normalized,
    }
    pool = str((identity or {}).get("quota_pool") or "")
    fingerprint = str((identity or {}).get("fingerprint") or "")
    if kind == "quota" and pool:
        entry.update({"scope": "quota_pool", "quota_pool": pool, "identity_fingerprint": fingerprint})
        registry_key = f"pool:{pool}"
    elif fingerprint:
        entry.update({"scope": "identity", "identity_fingerprint": fingerprint})
        registry_key = f"identity:{normalized}:{fingerprint}"
    else:
        entry["scope"] = "lane"
        registry_key = normalized
    if resume_source:
        entry["resume_at_source"] = resume_source
    run_id = str(worker_run_id or "").strip()
    if run_id:
        entry["worker_run_id"] = run_id
    ev_ref = str(evidence_ref or "").strip()
    if ev_ref:
        entry["evidence_ref"] = ev_ref
    if signal_source is not None or provider_pause_authorized is not None:
        norm_source, norm_auth = normalize_signal_provenance(signal_source, provider_pause_authorized)
        entry["signal_source"] = norm_source
        entry["provider_pause_authorized"] = norm_auth
    provider_pause_registry(state)[registry_key] = entry
    console_log(
        f"{kind} pause: agent={normalized} reset_in={reset_seconds or 0}s reason={reason}",
        quiet=SUPERVISOR_LOG_QUIET,
    )
    return registry_key


def maybe_pause_provider_for_terminal_failure(
    config: dict[str, Any],
    state: dict[str, Any],
    worker: dict[str, Any],
    reason: str,
    *,
    authorized: bool = True,
    signal_source: str | None = None,
) -> None:
    failure = classify_worker_failure(config, worker, reason, authorized=authorized)
    agent_id = str(worker.get("agent_id") or worker.get("provider") or "")
    if not agent_id:
        return
    provenance_kwargs: dict[str, Any] = {"worker_run_id": worker.get("run_id")}
    if signal_source is not None:
        norm_source, norm_auth = normalize_signal_provenance(signal_source, authorized)
        provenance_kwargs["signal_source"] = norm_source
        provenance_kwargs["provider_pause_authorized"] = norm_auth
    if failure.get("kind") == "quota_terminal":
        pause_provider(
            state, agent_id, reason, kind="quota",
            reset_seconds=None if infer_rejected_rate_limit_resume_at(reason) is not None else 14400,
            identity=worker.get("identity"),
            **provenance_kwargs,
        )
    elif failure.get("kind") == "auth":
        pause_provider(
            state, agent_id, reason, kind="auth", reset_seconds=None, identity=worker.get("identity"),
            **provenance_kwargs,
        )


def _antigravity_rotation_for_worker(config: dict[str, Any], worker: dict[str, Any]) -> dict[str, Any]:
    """Return the normalized model_rotation config for a worker's Antigravity lane
    (enabled=False for non-Antigravity lanes)."""
    agent = agent_config_for(config, str(worker.get("agent_id") or worker.get("provider") or ""))
    if str(agent.get("adapter") or "") != "antigravity":
        return {"enabled": False}
    provider_key = str(agent.get("provider") or "").strip()
    provider = config.get("providers", {}).get(provider_key, {})
    settings = provider.get("antigravity", {}) if isinstance(provider, dict) else {}
    return antigravity_rotation_config(settings)


def _record_rotation_cooldown_provenance(
    config: dict[str, Any],
    provider_key: str,
    slot: str,
    *,
    worker: Mapping[str, Any],
    evidence_ref: str | None,
    signal_source: str | None,
    provider_pause_authorized: bool | None,
) -> None:
    path = antigravity_rotation_path(config)
    data = load_json(path, default={}) or {}
    if not isinstance(data, dict):
        data = {}
    entry = data.get(str(provider_key))
    if not isinstance(entry, dict):
        entry = {}
    norm_source, norm_auth = normalize_signal_provenance(signal_source, provider_pause_authorized)
    prov: dict[str, Any] = {
        "worker_run_id": str(worker.get("run_id") or "").strip() or UNKNOWN_PROVENANCE,
        "queue_event_id": worker.get("queue_event_id"),
        "task_id": worker.get("task_id"),
        "signal_source": norm_source,
        "provider_pause_authorized": norm_auth,
        "recorded_at": utc_now(),
    }
    if evidence_ref:
        prov["evidence_ref"] = str(evidence_ref).strip()
    entry[f"{slot}_provenance"] = prov
    data[str(provider_key)] = entry
    write_json(path, data)


def read_rotation_cooldown_provenance(
    config: dict[str, Any],
    provider_key: str,
    slot: str,
) -> dict[str, Any]:
    """Read cooldown provenance without mutating or backfilling legacy entries."""
    data = load_json(antigravity_rotation_path(config), default={}) or {}
    entry = data.get(str(provider_key)) if isinstance(data, dict) else None
    entry = entry if isinstance(entry, dict) else {}
    try:
        until = float(entry.get(f"{slot}_until") or 0)
    except (TypeError, ValueError):
        until = 0.0
    provenance = read_record_provenance(entry.get(f"{slot}_provenance"))
    return {
        "provider": str(provider_key),
        "slot": slot,
        "until": until,
        "worker_run_id": provenance["worker_run_id"],
        "evidence_ref": provenance["evidence_ref"],
        "signal_source": provenance["signal_source"],
        "provider_pause_authorized": provenance["provider_pause_authorized"],
    }


def maybe_rotate_antigravity_lane(
    config: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any],
    worker: dict[str, Any],
    failure: dict[str, Any],
    reason: str,
    *,
    authorized: bool,
    signal_source: str | None = None,
) -> bool:
    """Handle a quota/capacity failure on a rotation-enabled Antigravity lane by
    cooling the model the worker just used and re-dispatching on the SAME lane so
    the adapter switches to the other model — instead of pausing the whole lane.

    The lane is only truly paused when BOTH model pools are cooling. Returns True
    when the failure was handled here (the caller must stop its own
    pause/retry/finalize flow for this worker)."""
    if not authorized:
        return False
    if failure.get("kind") not in {"quota_terminal", "capacity"}:
        return False
    rotation = _antigravity_rotation_for_worker(config, worker)
    if not rotation.get("enabled"):
        return False
    # Idempotency guard: the failing primary run keeps its log on disk, so every
    # subsequent tick re-reads the same quota line, re-classifies it, and would
    # fire another rotation redispatch. Observed 2026-07-27: one gemini worker
    # spawned 30 identical fallback children off a single queue event (all with
    # attempt_count=2, all parented to the same run) and drove load to 48 on a
    # 12-core box. Once we have redispatched this worker, the rotation is done.
    if worker.get("rotation_redispatch_run_id"):
        return True
    agent_id = str(worker.get("agent_id") or worker.get("provider") or "")
    if not agent_id:
        return False
    request = request_for_worker(config, worker)
    if request is None:
        return False

    metadata = worker.get("metadata") if isinstance(worker.get("metadata"), dict) else {}
    slot = str(metadata.get("rotation_slot") or "").strip().lower()
    if slot not in {ROTATION_PRIMARY_SLOT, ROTATION_FALLBACK_SLOT}:
        # Unknown which model this run used (e.g. metadata lost); assume the
        # primary pool, which is agy's default.
        slot = ROTATION_PRIMARY_SLOT
    other = ROTATION_FALLBACK_SLOT if slot == ROTATION_PRIMARY_SLOT else ROTATION_PRIMARY_SLOT

    cooldown_seconds = int(rotation.get("cooldown_seconds", 900))
    now = datetime.now(timezone.utc).timestamp()
    # Prefer the provider's own reset hint over the fixed cooldown. agy reports
    # "Resets in 29h35m13s"; retrying that pool every 900s just burns one
    # instant-fail call per cycle (~40 pointless rotations/day were observed on
    # 2026-07-27/28). Only ever extend the cooldown, never shorten it.
    hinted_resume = infer_domain_pause_resume_at(reason)
    slot_until = now + cooldown_seconds
    if hinted_resume is not None and float(hinted_resume) > slot_until:
        slot_until = float(hinted_resume)
    cooldowns = record_rotation_cooldown(config, agent_id, slot, slot_until)
    other_until = float(cooldowns.get(f"{other}_until", 0) or 0)

    terminate_worker_pid(worker.get("pid"))
    effective_failure = (
        failure
        if failure.get("label")
        else {**classify_worker_failure(config, worker, reason, authorized=authorized), **failure}
    )
    failure_kind, failure_summary = _worker_failure_label_and_summary(effective_failure, reason)
    norm_source, norm_auth = normalize_signal_provenance(signal_source, authorized)

    if other_until > now:
        # Both pools cooling — really pause the lane until the sooner pool frees
        # (so it wakes to retry the moment a model is available again), then fall
        # back to normal terminal handling so the task can reassign to a healthy
        # lane instead of stranding on the paused one.
        resume_at = min(slot_until, other_until)
        reset_seconds = max(1, int(resume_at - now))
        pause_key = pause_provider(
            state,
            agent_id,
            failure_summary,
            kind="quota",
            reset_seconds=reset_seconds,
            worker_run_id=worker.get("run_id"),
            signal_source=norm_source,
            provider_pause_authorized=norm_auth,
        )
        finalize_terminal_worker_outcome(
            config,
            state,
            worker,
            reason,
            authorized=norm_auth,
            signal_source=norm_source,
            failure=effective_failure,
        )
        evidence_ref = worker.get("last_evidence_ref")
        _attach_run_evidence_ref_to_pauses(state, worker.get("run_id"), evidence_ref)
        _record_rotation_cooldown_provenance(
            config,
            agent_id,
            slot,
            worker=worker,
            evidence_ref=evidence_ref,
            signal_source=norm_source,
            provider_pause_authorized=norm_auth,
        )
        write_activity_log(
            config,
            {
                "type": "antigravity_rotation_paused",
                "provider": worker.get("provider"),
                "task_id": worker.get("task_id"),
                "message": (
                    f"Antigravity {agent_id}: both rotation pools cooling; lane paused "
                    f"{reset_seconds}s ({failure_summary})."
                ),
                "worker_run_id": worker.get("run_id"),
                "queue_event_id": worker.get("queue_event_id"),
                "evidence_ref": evidence_ref,
                "rotation_slot": slot,
                "pause_scope": pause_key,
                "signal_source": norm_source,
                "provider_pause_authorized": norm_auth,
            },
        )
        console_log(
            f"antigravity rotation: {agent_id} both pools cooling; lane paused {reset_seconds}s",
            quiet=SUPERVISOR_LOG_QUIET,
        )
        return True

    # The other pool is warm: retire this worker cleanly (no lane pause, no
    # failure-streak penalty, no reassignment away) and re-dispatch on the SAME
    # lane so the adapter selects the other model.
    evidence_ref = record_worker_evidence(
        config,
        worker,
        reason,
        failure_kind=failure_kind,
        failure_summary=failure_summary,
        signal_source=norm_source,
        provider_pause_authorized=norm_auth,
    )
    _record_rotation_cooldown_provenance(
        config,
        agent_id,
        slot,
        worker=worker,
        evidence_ref=evidence_ref,
        signal_source=norm_source,
        provider_pause_authorized=norm_auth,
    )
    worker["last_error"] = failure_summary
    worker["last_error_kind"] = failure_kind
    worker["last_error_summary"] = failure_summary
    worker["last_evidence_ref"] = evidence_ref
    worker["status"] = "rotated"
    worker["last_event_at"] = utc_now()
    finalize_queue_event_record(config, state, worker, "completed")
    ok, outcome, _ = start_worker_for_request(
        config,
        state,
        provider_report,
        request,
        queue_event_id=worker.get("queue_event_id"),
        attempt_count=int(worker.get("attempt_count", 0)) + 1,
        event_id_for_log=worker.get("queue_event_id"),
        parent_run_id=worker.get("run_id"),
        activity_type="antigravity_rotation_redispatch",
        activity_message=(
            f"Antigravity {agent_id} exhausted its {slot} model ({failure_summary}); "
            f"re-dispatched on the same lane to switch to {other}."
        ),
    )
    if ok:
        worker["rotation_redispatch_run_id"] = outcome
        console_log(
            f"antigravity rotation: {agent_id} {slot}->{other} redispatch run={outcome}",
            quiet=SUPERVISOR_LOG_QUIET,
        )
        return True

    # Re-dispatch itself failed — fall back to a bounded capacity pause so the
    # lane does not spin on an immediate retry.
    reset_seconds = max(1, cooldown_seconds)
    pause_provider(
        state,
        agent_id,
        failure_summary,
        kind="capacity",
        reset_seconds=reset_seconds,
        worker_run_id=worker.get("run_id"),
        evidence_ref=evidence_ref,
        signal_source=norm_source,
        provider_pause_authorized=norm_auth,
    )
    worker["status"] = "failed"
    worker["last_event_at"] = utc_now()
    finalize_queue_event_record(config, state, worker, "failed", failure_summary)
    console_log(
        f"antigravity rotation: {agent_id} redispatch failed; lane paused {reset_seconds}s",
        quiet=SUPERVISOR_LOG_QUIET,
    )
    return True


def clear_provider_pause(
    state: dict[str, Any], agent_id: str, *,
    pause_keys: list[str] | None = None, affected_lanes: set[str] | None = None,
) -> dict[str, Any]:
    """Retire a provider pause and the failure records that could resurrect it."""
    normalized = normalize_agent_id(agent_id) or str(agent_id).strip()
    registry = provider_pause_registry(state)
    keys = pause_keys if pause_keys is not None else [
        key for key, entry in registry.items()
        if key == normalized or (isinstance(entry, dict) and entry.get("lane_id") == normalized)
    ]
    cleared = {key: registry.pop(key) for key in keys if key in registry}
    lanes = affected_lanes or {normalized}
    retired = [entry for entry in state.get("dispatch_pauses", [])
               if cleared and normalize_agent_id(str(entry.get("provider") or "")) in lanes
               and entry.get("failure_kind") in {"quota/terminal", "quota_terminal", "auth"}]
    state["dispatch_pauses"] = [entry for entry in state.get("dispatch_pauses", [])
                                if entry not in retired]
    return {"cleared_provider_pauses": cleared, "retired_dispatch_pauses": retired}


def lane_has_recorded_pause(state: dict[str, Any], agent_id: str) -> bool:
    """Whether the registry holds a pause naming this lane, by key or by field.

    The key carries the name too, and for lane-scoped entries it is the only
    place it appears -- `{"gemini": {...}}` with no lane_id inside. Reading the
    field alone made those entries invisible here while clear_provider_pause,
    asking the same question two functions away, found them by checking both.
    """
    normalized = normalize_agent_id(agent_id) or str(agent_id).strip()
    return any(
        key == normalized or entry.get("lane_id") == normalized
        for key, entry in _lane_pause_items(state)
    )


def _dispatch_identity(
    config: dict[str, Any],
    provider_report: dict[str, Any],
    agent_id: str,
    request_metadata: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Keep the probed account, but scope its quota to the model being sent."""
    identity = provider_info_for_agent(config, provider_report, agent_id).get("identity")
    if not isinstance(identity, dict):
        return None
    agent = agent_config_for(config, agent_id)
    if agent.get("adapter") != "codex" or not identity.get("fingerprint"):
        return identity
    settings = config.get("providers", {}).get(agent.get("provider", "codex"), {}).get("codex", {})
    # build_request has already applied lane defaults to concrete requests.
    # A retry must use the saved request, including an explicit empty override.
    if request_metadata is None:
        request_metadata = _new_request_metadata(config, agent)
    scope = settings.get("quota_scope") or resolve_codex_model(settings, request_metadata.get("model_preference"))
    pool = quota_pool_key("codex", identity["fingerprint"], scope)
    return {**identity, "quota_pool": pool}


def _codex_override_pools(
    config: dict[str, Any],
    state: dict[str, Any],
    report: dict[str, Any],
    *,
    agent_id: str | None = None,
    include_queued: bool = False,
) -> set[str]:
    """Find pools pinned by requests that can outlive a lane default."""
    requests = [
        worker.get("request_snapshot") or {}
        for worker in state.get("workers", {}).values()
        if worker.get("mode") == "codex" and is_active_worker(worker)
        and (agent_id is None or worker.get("agent_id") == agent_id)
    ]
    if include_queued and (config.get("paths") or {}).get("event_queue"):
        records = (state.get("queue") or {}).get("events", {})
        requests.extend(event for event in load_event_queue(config)
                        if records.get(event.get("event_id"), {}).get("status")
                        not in {"completed", "failed"})
    pools = set()
    for request in requests:
        metadata = request.get("metadata")
        if not isinstance(metadata, dict) or "model_preference" not in metadata:
            continue
        lane = request.get("target_agent") or request.get("agent_id")
        if not lane or agent_config_for(config, lane).get("adapter") != "codex":
            continue
        identity = _dispatch_identity(config, report, lane, metadata)
        if identity and identity.get("quota_pool"):
            pools.add(identity["quota_pool"])
    return pools


def pause_covers_lane(
    config: dict[str, Any],
    provider_report: dict[str, Any],
    pause: dict[str, Any],
    agent_id: str,
    *,
    request_metadata: dict[str, Any] | None = None,
) -> bool:
    """Whether one pause entry applies to one lane.

    A pause is not always keyed by lane. An identity-scoped entry is keyed by
    the account fingerprint and therefore covers every lane sharing that
    account, which is the whole point: when codex2 returned 401 the same
    credentials backed codex, so both had to stop. Anything that answers "can
    this lane take work" must go through here, or it will disagree with the
    dispatcher -- the chair briefing used to look pauses up by lane name, could
    not see the identity-scoped entry, and offered the chair a lane the
    dispatcher was silently refusing.
    """
    normalized = normalize_agent_id(agent_id) or str(agent_id).strip()
    identity = _dispatch_identity(config, provider_report, normalized, request_metadata)
    pool = str((identity or {}).get("quota_pool") or "") or None
    if not pause_matches_lane(pause, identity, pool, normalized):
        return False
    if str(pause.get("scope") or "lane") == "lane" and pause.get("lane_id") not in {None, normalized}:
        return False
    return True


def lanes_covered_by_pause(
    config: dict[str, Any],
    provider_report: dict[str, Any],
    pause: dict[str, Any],
) -> list[str]:
    """Every configured lane the given pause takes out, not just its trigger."""
    return sorted(
        normalize_agent_id(agent_id) or str(agent_id).strip()
        for agent_id in (config.get("agents", {}) or {})
        if pause_covers_lane(config, provider_report, pause, agent_id)
    )


def is_agent_dispatch_paused(
    config: dict[str, Any],
    state: dict[str, Any],
    agent_id: str,
    *,
    provider_report: dict[str, Any] | None = None,
    request_metadata: dict[str, Any] | None = None,
) -> bool:
    normalized = normalize_agent_id(agent_id) or str(agent_id).strip()
    report = load_provider_report(config) if provider_report is None else provider_report
    provider_info = provider_info_for_agent(config, report, normalized)
    if provider_info.get("auth_ready") is False:
        return True
    rotation = _antigravity_rotation_for_worker(config, {"agent_id": normalized})
    if rotation["enabled"]:
        key = provider_report_key_for_agent(config, normalized)
        _, _, cooling = select_rotation_model(config, key, rotation)
        if cooling:
            return True
    active_pools = None
    for entry in provider_pause_registry(state).values():
        if not isinstance(entry, dict):
            continue
        if not pause_covers_lane(config, report, entry, normalized, request_metadata=request_metadata):
            # A lane-level health query also covers its active overrides. An
            # individual delivery checks only its own model, never a sibling's.
            if request_metadata is not None or entry.get("scope") != "quota_pool":
                continue
            if active_pools is None:
                active_pools = _codex_override_pools(config, state, report, agent_id=normalized)
            if entry.get("quota_pool") not in active_pools:
                continue
        if str(entry.get("kind") or "") == "auth":
            return True
        if str(entry.get("resume_at_source") or "") == "reason_hint":
            return True
        resume_at = entry.get("resume_at")
        if resume_at is None or float(resume_at) > datetime.now(timezone.utc).timestamp():
            return True
    return False


def _force_recovery_probe(config: dict[str, Any]) -> dict[str, Any] | None:
    """Recheck login evidence once when all dispatchable lanes are stuck."""
    try:
        report = build_provider_capabilities(config)
        write_provider_capabilities(config, report=report)
        return report
    except Exception as exc:  # noqa: BLE001 - recovery probe must never crash the tick
        console_log(f"recovery probe failed: {exc}", quiet=SUPERVISOR_LOG_QUIET)
        return None


def _lane_probe_healthy(
    config: dict[str, Any], report: dict[str, Any] | None, agent_id: str
) -> bool | None:
    """True only if a capability probe says the lane is installed AND auth-ready.
    NOTE: verifies install + login, NOT quota — a chronic-quota lane can still
    read healthy here, so callers must treat True as 'worth retrying', not
    'guaranteed to dispatch'."""
    if not report:
        return None
    info = provider_info_for_agent(config, report, agent_id)
    if not info:
        return None
    if info.get("installed") is False:
        return False
    auth_ready = info.get("auth_ready")
    if auth_ready is None:
        return None
    return bool(auth_ready)


def expire_provider_pauses(
    config: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any],
) -> list[str]:
    pauses = provider_pause_registry(state)
    expired: list[str] = []
    quota_resets_by_pool: dict[str, float] = {}
    quota_resets_by_lane: dict[str, float] = {}
    now_ts = datetime.now(timezone.utc).timestamp()
    for pause_key, entry in list(pauses.items()):
        agent_id = str(entry.get("lane_id") or pause_key)
        kind = str(entry.get("kind") or "")
        if kind == "auth":
            # Auth failures from real worker runs are stronger evidence than a
            # lightweight capability probe. Keep the lane paused until a human or
            # explicit repair flow clears it. (break_full_deadlock may clear it as
            # a last resort when the whole fleet is wedged.)
            continue
        resume_at = entry.get("resume_at")
        if resume_at is None:
            resume_at = _hydrate_reason_hint_resume_at(state, agent_id, entry)
        if resume_at is not None:
            resume_at = float(resume_at)
        if resume_at is not None and resume_at <= now_ts:
            pauses.pop(pause_key, None)
            expired.append(pause_key)
            if kind == "quota":
                if entry.get("scope") == "quota_pool" and entry.get("quota_pool"):
                    quota_resets_by_pool[entry["quota_pool"]] = resume_at
                for lane in lanes_covered_by_pause(config, provider_report, entry):
                    quota_resets_by_lane[lane] = max(resume_at, quota_resets_by_lane.get(lane, resume_at))
            console_log(f"provider pause expired: scope={pause_key} now available", quiet=SUPERVISOR_LOG_QUIET)

    # A quota failure also holds the task for reassignment. Remove failures from
    # the expired quota period so normal dispatch can retry the current assignment.
    if quota_resets_by_pool or quota_resets_by_lane:
        failures = failure_streak_registry(state)
        for key, failure in list(failures.items()):
            if not isinstance(failure, dict) or failure.get("last_failure_kind") != "quota_terminal":
                continue
            # A lane can change models while the task is waiting. Only legacy
            # records and failures without a pool use current lane coverage.
            pool = failure.get("last_failure_quota_pool")
            if pool:
                reset_at = quota_resets_by_pool.get(pool)
            else:
                lane = normalize_agent_id(str(failure.get("agent") or ""))
                reset_at = quota_resets_by_lane.get(lane)
            failed_at = parse_runtime_timestamp(str(failure.get("last_failure_at") or ""))
            if reset_at is not None and failed_at is not None and failed_at.timestamp() < reset_at:
                failures.pop(key)
    return expired


def worker_reassignment_settings(config: dict[str, Any]) -> dict[str, Any]:
    settings = dict(config.get("worker_reassignment", {}) or {})
    settings.setdefault("enabled", True)
    settings.setdefault("after_attempts", 2)
    settings.setdefault("reassign_on_terminal_failure", True)
    default_eligible_statuses: list[str] = []
    ready_settings = ready_dispatch_settings(config)
    for key in ("owned_statuses", "review_statuses"):
        for value in ready_settings.get(key, []) or []:
            normalized = str(value).strip().lower()
            if normalized and normalized not in default_eligible_statuses:
                default_eligible_statuses.append(normalized)
    settings.setdefault("eligible_statuses", default_eligible_statuses or ["backlog", "todo", "in_progress", "review"])
    default_fallbacks = {
        "Claude": ["Claude2", "Codex", "Codex2", "Gemini", "Gemini2", "Copilot"],
        "Claude2": ["Codex", "Codex2", "Claude", "Gemini", "Gemini2", "Copilot"],
        "Gemini": ["Gemini2", "Codex", "Codex2", "Claude", "Claude2", "Copilot"],
        "Gemini2": ["Gemini", "Codex", "Codex2", "Claude", "Claude2", "Copilot"],
        "Codex": ["Codex2", "Claude2", "Claude", "Gemini", "Gemini2", "Copilot"],
        "Codex2": ["Codex", "Claude2", "Claude", "Gemini", "Gemini2", "Copilot"],
        "Copilot": ["Codex", "Codex2", "Claude2", "Claude", "Gemini", "Gemini2"],
    }
    settings.setdefault("owner_fallbacks", default_fallbacks)
    return settings


from worker_tree_guard import (  # noqa: E402
    check_worker_tree_guard,
)


def chair_review_settings(config: dict[str, Any]) -> dict[str, Any]:
    settings = dict(config.get("chair_review", {}) or {})
    settings.setdefault("enabled", False)
    settings.setdefault("cooldown_seconds", 900)
    # How long an unchanged operational review may be skipped before the chair
    # looks anyway. 0 disables the floor and skips for as long as nothing moves.
    settings.setdefault("idle_review_interval_seconds", 86400)
    settings.setdefault(
        "failure_streak_threshold",
        int(worker_reassignment_settings(config).get("after_attempts", 2)),
    )
    settings.setdefault("default_approval_ttl_minutes", 45)
    # Max depth of the auto-generated unblock/repair lineage. 1 = a first-class task
    # may get one unblock child, but that child can never spawn its own repair
    # (no -repair-repair). Raise only if you deliberately want deeper auto-chains.
    settings.setdefault("max_unblock_lineage_depth", 1)
    return settings


def chair_review_dir(config: dict[str, Any]) -> Path:
    path = config_path(config, "state_file").parent / "chair-reviews"
    path.mkdir(parents=True, exist_ok=True)
    return path


def failure_streak_key(task_id: str, role: str) -> str:
    return f"{task_id}:{role}"


def failure_streak_registry(state: dict[str, Any]) -> dict[str, Any]:
    return state.setdefault("failure_streaks", {})


def lane_failure_autopause_settings(config: dict[str, Any]) -> dict[str, Any]:
    """Defense-in-depth: pause a whole lane whose workers keep dying terminally
    across distinct tasks, even when the failure text isn't classified/authorized
    for a provider pause (e.g. an unrecognized CLI auth format that only surfaces
    as a premature exit). Catches "silently dying lane" magnets that the
    availability-first scheduler would otherwise keep re-selecting."""
    settings = dict((config.get("ready_dispatcher", {}) or {}).get("lane_failure_autopause", {}) or {})
    settings.setdefault("enabled", True)
    settings.setdefault("threshold", 3)          # distinct-task terminal failures
    # Total terminal failures, repeats included. Distinct tasks alone never
    # tripped on 2026-10-06: a model the ChatGPT account rejects failed the
    # Codex lane every ~3 s for 10 hours, but only ever on two tasks.
    settings.setdefault("failure_threshold", 6)
    settings.setdefault("window_seconds", 900)   # rolling window
    settings.setdefault("reset_seconds", 1800)   # capacity pause auto-expiry (self-correcting)
    return settings


def lane_failure_registry(state: dict[str, Any]) -> dict[str, Any]:
    return state.setdefault("lane_failure_streaks", {})


def record_lane_terminal_failure(
    config: dict[str, Any],
    state: dict[str, Any],
    agent_id: str,
    task_id: str | None,
) -> bool:
    """Track per-lane terminal failures in a rolling window, both distinct
    tasks and total attempts. Returns True when either crosses its threshold."""
    settings = lane_failure_autopause_settings(config)
    if not settings.get("enabled", True):
        return False
    normalized = normalize_agent_id(agent_id) or str(agent_id or "").strip()
    if not normalized:
        return False
    now = datetime.now(timezone.utc).timestamp()
    window = float(settings.get("window_seconds", 900))
    registry = lane_failure_registry(state)
    entry = registry.get(normalized)
    if not isinstance(entry, dict) or (now - float(entry.get("window_start") or 0)) > window:
        entry = {"window_start": now, "tasks": []}
    tasks = entry.setdefault("tasks", [])
    tid = str(task_id or "").strip()
    if tid and tid not in tasks:
        tasks.append(tid)
    elif not tid:
        # no task id — count as an anonymous distinct failure slot
        tasks.append(f"__anon_{len(tasks)}")
    entry["count"] = len(tasks)
    entry["failures"] = int(entry.get("failures") or 0) + 1
    entry["last_failure_at"] = utc_now()
    registry[normalized] = entry
    return entry["count"] >= int(settings.get("threshold", 3)) or entry["failures"] >= int(
        settings.get("failure_threshold", 6)
    )


def clear_lane_failure(state: dict[str, Any], agent_id: str) -> None:
    normalized = normalize_agent_id(agent_id) or str(agent_id or "").strip()
    if normalized:
        lane_failure_registry(state).pop(normalized, None)


def maybe_autopause_unhealthy_lane(
    config: dict[str, Any],
    state: dict[str, Any],
    worker: dict[str, Any],
    reason: str,
    *,
    authorized: bool = True,
) -> None:
    """Lane-level safety net, independent of allow_provider_pause: if a lane racks
    up enough terminal (non-transient) failures, across distinct tasks or in
    total, pause it so the scheduler stops routing to a dead/broken lane (e.g.
    revoked auth token that only 401s at worker runtime)."""
    settings = lane_failure_autopause_settings(config)
    if not settings.get("enabled", True):
        return
    agent_id = str(worker.get("agent_id") or worker.get("provider") or "")
    normalized = normalize_agent_id(agent_id) or agent_id.strip()
    if not normalized:
        return
    # Already paused (by classification or earlier) — reset the counter and stop.
    if lane_has_recorded_pause(state, normalized):
        clear_lane_failure(state, normalized)
        return
    failure = classify_worker_failure(config, worker, reason, authorized=authorized)
    if failure.get("transient"):
        return  # transient (retryable) failures don't count toward lane health
    if record_lane_terminal_failure(config, state, normalized, worker.get("task_id")):
        entry = lane_failure_registry(state).get(normalized) or {}
        window = int(settings.get("window_seconds", 900))
        pause_provider(
            state,
            normalized,
            (
                f"Auto-paused (lane health): {entry.get('failures')} terminal worker failures "
                f"across {entry.get('count')} distinct tasks within {window}s — lane appears "
                f"unhealthy (e.g. revoked auth that only 401s at runtime, or a model the "
                f"account rejects). Latest: {reason}"
            ),
            kind="capacity",
            reset_seconds=int(settings.get("reset_seconds", 1800)),
            worker_run_id=worker.get("run_id"),
        )
        clear_lane_failure(state, normalized)


def chair_reassignment_guard_registry(state: dict[str, Any]) -> dict[str, Any]:
    return state.setdefault("chair_reassignment_guards", {})


def chair_reassignment_guard_key(task_id: str, role: str) -> str:
    return f"{task_id}:{role}"


def remember_chair_reassignment_guard(
    config: dict[str, Any],
    state: dict[str, Any],
    *,
    task_id: str,
    role: str,
    from_agent: str,
    to_agent: str,
) -> None:
    seconds = float(chair_review_settings(config).get("reassignment_guard_seconds", 1800))
    expires_at = (datetime.now(timezone.utc) + timedelta(seconds=max(60.0, seconds))).replace(microsecond=0)
    chair_reassignment_guard_registry(state)[chair_reassignment_guard_key(task_id, role)] = {
        "task_id": task_id,
        "role": role,
        "from": from_agent,
        "to": to_agent,
        "created_at": utc_now(),
        "expires_at": expires_at.isoformat().replace("+00:00", "Z"),
    }


def chair_reassignment_guard_active(state: dict[str, Any] | None, task_id: str, role: str, assigned_agent: str) -> bool:
    if state is None:
        return False
    guard = chair_reassignment_guard_registry(state).get(chair_reassignment_guard_key(task_id, role))
    if not isinstance(guard, dict):
        return False
    expires_at = parse_runtime_timestamp(guard.get("expires_at"))
    if expires_at is not None and expires_at <= datetime.now(timezone.utc):
        chair_reassignment_guard_registry(state).pop(chair_reassignment_guard_key(task_id, role), None)
        return False
    return str(guard.get("to") or "") == str(assigned_agent or "")


def clear_failure_streak(state: dict[str, Any], task_id: str, role: str | None = None) -> None:
    registry = failure_streak_registry(state)
    if role is None:
        prefix = f"{task_id}:"
        for key in [key for key in registry if key.startswith(prefix)]:
            registry.pop(key, None)
        return
    registry.pop(failure_streak_key(task_id, role), None)


def worker_assignment_role(config: dict[str, Any], worker: dict[str, Any], task: dict[str, Any] | None) -> str | None:
    role = task_role_for_dispatch_reason(((worker.get("request_snapshot") or {}).get("reason")))
    if role:
        return role
    if not task:
        return None
    agent_name = display_name_for(config, str(worker.get("agent_id") or worker.get("provider") or ""))
    agent_ids = {
        normalize_agent_id(str(worker.get("agent_id") or "")),
        normalize_agent_id(str(worker.get("provider") or "")),
        normalize_agent_id(agent_name),
    }
    agent_ids.discard("")
    task_status = str(task.get("status") or "").lower()
    if task_status == "review" and normalize_agent_id(str(task.get("reviewer") or "")) in agent_ids:
        return "reviewer"
    if normalize_agent_id(str(task.get("owner") or "")) in agent_ids:
        return "owner"
    return None


def repeated_failure_records(
    state: dict[str, Any],
    status: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    return [
        dict(record)
        for record in failure_streak_registry(state).values()
        if isinstance(record, dict) and record.get("awaiting_chair")
    ]


def active_provider_pause_records(state: dict[str, Any]) -> list[dict[str, Any]]:
    now_ts = datetime.now(timezone.utc).timestamp()
    records: list[dict[str, Any]] = []
    for pause_key, entry in _lane_pause_items(state):
        resume_at = entry.get("resume_at")
        if resume_at is not None and float(resume_at or 0) <= now_ts:
            continue
        provenance = read_record_provenance(entry)
        records.append(
            {
                "agent_id": entry.get("lane_id") or pause_key,
                "pause_scope": pause_key,
                "kind": entry.get("kind") or "quota",
                "reason": entry.get("reason") or "",
                "paused_at": entry.get("paused_at"),
                "resume_at": resume_at,
                "worker_run_id": provenance["worker_run_id"],
                "evidence_ref": provenance["evidence_ref"],
                "signal_source": provenance["signal_source"],
                "provider_pause_authorized": provenance["provider_pause_authorized"],
            }
        )
    return sorted(records, key=lambda item: str(item.get("paused_at") or ""), reverse=True)


def actionable_dispatch_pause_records(
    state: dict[str, Any],
    status: dict[str, Any] | None = None,
    *,
    limit: int = 8,
) -> list[dict[str, Any]]:
    records = [
        dict(item)
        for item in state.get("dispatch_pauses", []) or []
        if isinstance(item, dict) and str(item.get("task_id") or "").strip()
    ]
    records.sort(key=lambda item: str(item.get("paused_at") or ""), reverse=True)
    return records[:limit]


def chair_attention_watermark(state: dict[str, Any]) -> datetime | None:
    """When the chair last looked at the fleet's urgent signals.

    Novelty used to be measured against last_review_at alone, which advances
    only when a review succeeds. A chair that kept failing therefore saw the
    same pause as unseen information on every tick, bypassed its own cooldown
    forever, and left the cadence with no brake at all. An attempt is a look:
    the chair was dispatched with that information in its briefing whether or
    not it managed to produce a verdict.
    """
    chair_state = state.get("chair_review") or {}
    seen = [
        stamp
        for stamp in (
            parse_runtime_timestamp(chair_state.get("last_review_at")),
            parse_runtime_timestamp(chair_state.get("last_attempt_at")),
        )
        if stamp is not None
    ]
    return max(seen) if seen else None


def chair_review_needs_immediate_attention(
    state: dict[str, Any],
    status: dict[str, Any] | None = None,
    approval_state: dict[str, Any] | None = None,
) -> bool:
    watermark = chair_attention_watermark(state)
    # A reviewed streak can remain open while its lane is quota-paused or no
    # eligible replacement exists. Only newer failures bypass the cooldown.
    for failure in repeated_failure_records(state, status):
        failed_at = parse_runtime_timestamp(failure.get("last_failure_at"))
        if watermark is None or (failed_at is not None and failed_at > watermark):
            return True
    # Approvals and pauses both persist until something else resolves them, so
    # both are judged against the same watermark: only a signal recorded since
    # the chair last looked is new information. Pending approvals previously had
    # no watermark at all, which made their bypass permanent while one sat in
    # the queue.
    chair_state = state.get("chair_review") or {}
    briefed = chair_state.get("last_briefed_approval_ids")
    briefed_ids = {str(value) for value in briefed} if isinstance(briefed, list) else None
    chair_failing = int(chair_state.get("failure_streak") or 0) > 0
    for item in pending_approval_items(approval_state or {}):
        created_at = parse_runtime_timestamp(str(item.get("created_at") or ""))
        if watermark is None or created_at is None or created_at > watermark:
            return True
        # Older than the watermark but never listed to the chair (it was past
        # the briefing limit). Unseen, so urgent -- unless the chair is failing,
        # where the ordinary failure cooldown must keep governing retries.
        if (
            briefed_ids is not None
            and not chair_failing
            and str(item.get("approval_id") or "") not in briefed_ids
        ):
            return True
    for pause in (
        *actionable_dispatch_pause_records(state, status, limit=1),
        *active_provider_pause_records(state),
    ):
        paused_at = parse_runtime_timestamp(str(pause.get("paused_at") or ""))
        if watermark is None or paused_at is None or paused_at > watermark:
            return True
    return False


def prune_failure_streaks(state: dict[str, Any], status: dict[str, Any]) -> bool:
    task_map = {str(task.get("id") or ""): task for task in status.get("tasks", []) or [] if task.get("id")}
    keep: dict[str, Any] = {}
    changed = False
    for key, record in failure_streak_registry(state).items():
        task_id = str(record.get("task_id") or "")
        role = str(record.get("role") or "")
        agent = str(record.get("agent") or "")
        task = task_map.get(task_id)
        if not task:
            changed = True
            continue
        task_status = str(task.get("status") or "").lower()
        if task_status in {"done", "superseded"}:
            changed = True
            continue
        if role == "reviewer":
            if task_status != "review" or str(task.get("reviewer") or "") != agent:
                changed = True
                continue
        elif role == "owner":
            if task_status not in {"todo", "backlog", "in_progress"} or str(task.get("owner") or "") != agent:
                changed = True
                continue
        keep[key] = record
    if changed:
        state["failure_streaks"] = keep
    return changed


def register_worker_failure_streak(
    config: dict[str, Any],
    state: dict[str, Any],
    worker: dict[str, Any],
    reason: str,
    *,
    terminal: bool,
    authorized: bool = True,
) -> dict[str, Any] | None:
    task_id = str(worker.get("task_id") or "").strip()
    if not task_id:
        return None
    status = load_status(config)
    task = next((item for item in status.get("tasks", []) or [] if str(item.get("id") or "") == task_id), None)
    if task is None:
        return None
    role = worker_assignment_role(config, worker, task)
    if role is None:
        return None
    agent_name = display_name_for(config, str(worker.get("agent_id") or worker.get("provider") or ""))
    if not agent_name:
        return None
    failure = classify_worker_failure(config, worker, reason, authorized=authorized)
    kind = str(failure.get("kind") or "terminal")
    threshold = 1 if kind in {"auth", "quota_terminal"} else int(chair_review_settings(config).get("failure_streak_threshold", 2))
    registry = failure_streak_registry(state)
    key = failure_streak_key(task_id, role)
    previous = registry.get(key, {}) if isinstance(registry.get(key), dict) else {}
    count = int(previous.get("count", 0)) + 1 if previous.get("agent") == agent_name else 1
    record = {
        "task_id": task_id,
        "role": role,
        "agent": agent_name,
        "count": count,
        "threshold": threshold,
        "awaiting_chair": bool(terminal and count >= threshold),
        "last_failure_at": utc_now(),
        "last_failure_kind": kind,
        "last_failure_summary": str(worker.get("last_error_summary") or reason),
        "last_worker_run_id": worker.get("run_id"),
        "last_evidence_ref": worker.get("last_evidence_ref"),
    }
    if kind == "quota_terminal":
        # The worker may have used an override. Bind the wait to its pool
        # only for a pool-scoped pause (rotation can pause a whole lane).
        pool = (worker.get("identity") or {}).get("quota_pool")
        if pool and f"pool:{pool}" in state.get("provider_pauses", {}):
            record["last_failure_quota_pool"] = pool
    registry[key] = record
    return record


def task_waiting_on_chair_reassignment(
    state: dict[str, Any],
    task: dict[str, Any],
    *,
    reason: str,
    target_agent: str,
) -> bool:
    role = task_role_for_dispatch_reason(reason)
    if role is None:
        return False
    task_id = str(task.get("id") or "")
    record = failure_streak_registry(state).get(failure_streak_key(task_id, role))
    if not isinstance(record, dict) or not record.get("awaiting_chair"):
        return False
    return str(record.get("agent") or "") == str(target_agent or "")


def normalized_mapping_values(mapping: dict[str, Any], key: str) -> list[str]:
    target = (key or "").strip().casefold()
    for candidate_key, values in mapping.items():
        if str(candidate_key).strip().casefold() != target:
            continue
        return [str(value).strip() for value in list(values or []) if str(value).strip()]
    return []


def task_agent_display_name(config: dict[str, Any], status: dict[str, Any] | None, agent_id: str) -> str:
    agent = agent_config_for(config, agent_id)
    configured = str(agent.get("display_name") or agent.get("name") or agent_id).strip()
    by_lane = status_agent_names_by_lane(status)
    for candidate in (
        agent.get("provider"),
        agent.get("id"),
        agent_id,
        configured,
    ):
        normalized = normalize_agent_id(str(candidate or ""))
        if normalized in by_lane:
            return by_lane[normalized]
    return configured


def agent_supports_auto_delivery(
    config: dict[str, Any],
    provider_report: dict[str, Any] | None,
    agent_id: str,
) -> bool:
    report = provider_report if isinstance(provider_report, dict) else {}
    provider_info = provider_info_for_agent(config, report, agent_id)
    if provider_info.get("auth_ready") is False:
        return False
    adapter_info = adapter_info_for_agent(config, report, agent_id)
    if adapter_info:
        expected_adapter = str(agent_config_for(config, agent_id).get("adapter") or "").strip()
        reported_adapter = str(adapter_info.get("adapter") or "").strip()
        if expected_adapter and reported_adapter and expected_adapter != reported_adapter:
            return False
        if adapter_info.get("supported") is False or adapter_info.get("can_auto_deliver") is False:
            return False
        if adapter_info.get("can_auto_deliver") is True:
            return True
    if provider_info.get("local_cli_worker_supported") is False:
        return False
    return True


def reviewer_candidates_for(config: dict[str, Any], settings: dict[str, Any], current: str) -> list[str]:
    """Preserve configured order without losing newly registered reviewers."""
    registered = known_agent_display_names(config)
    preferred = normalized_mapping_values(settings.get("reviewer_fallbacks", {}), current)
    return [name for name in dict.fromkeys([*preferred, *sorted(registered)])
            if name in registered and name != current]


def first_viable_agent(
    config: dict[str, Any],
    preferred: list[str],
    exclude: set[str],
    state: dict[str, Any] | None = None,
    *,
    provider_report: dict[str, Any] | None = None,
    task: dict[str, Any] | None = None,
    role: str | None = None,
) -> str | None:
    known = known_agent_display_names(config)
    seen: set[str] = set()
    effective_provider_report = provider_report
    if effective_provider_report is None and state is not None:
        effective_provider_report = load_provider_report(config)
    for candidate in preferred:
        name = str(candidate or "").strip()
        if not name or name in seen or name in exclude or display_name_is_legacy_alias(name):
            continue
        seen.add(name)
        if task is not None and not task_is_dispatch_eligible_for_agent(task, name, role):
            continue
        if name in known:
            if lane_dispatch_disabled(config, name):
                continue
            if state is not None and is_agent_dispatch_paused(
                config,
                state,
                name,
                provider_report=effective_provider_report,
            ):
                continue
            return name
    return None


def recovered_taskless_dispatch_pause(
    config: dict[str, Any],
    state: dict[str, Any],
    pause: dict[str, Any],
    provider_report: dict[str, Any],
) -> bool:
    if str(pause.get("task_id") or "").strip():
        return False
    # The kind of failure that recorded it is not what makes it stale. This used
    # to clear only `auth`, so a taskless quota/terminal entry could never be
    # removed by anything: it names no task, so the task-based rules skip it,
    # and it named the wrong kind, so this one did too. One from 2026-08-13 was
    # still on the board six days later. It blocks nothing -- the consumer drops
    # taskless records -- but it counts as a failure on every surface that reads
    # the list, forever, and each new one adds another.
    #
    # What the guards below check is whether the lane still has a subject: a
    # recorded provider pause, an unfinished retry window, or a probe that says
    # it is unusable. Those are the same questions for a quota failure as for an
    # auth one, which is why the existing auth case still keeps a lane whose
    # provider pause has not expired.
    blocked_until = parse_runtime_timestamp(str(pause.get("blocked_until") or ""))
    if blocked_until is not None and blocked_until > datetime.now(timezone.utc):
        return False
    agent_id = normalize_agent_id(str(pause.get("provider") or ""))
    if not agent_id:
        return False
    if lane_has_recorded_pause(state, agent_id):
        return False
    provider_info = provider_info_for_agent(config, provider_report, agent_id)
    if provider_info.get("auth_ready") is False:
        return False
    adapter_info = adapter_info_for_agent(config, provider_report, agent_id)
    if adapter_info and adapter_info.get("supported") is False:
        return False
    return True


def prune_unmatched_provider_pauses(
    config_paths: dict[str, Any],
    config: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any],
) -> bool:
    """Retire pause records that can no longer stop any configured lane.

    A pause is scoped to a lane, an identity or a quota pool. When the lane it
    was recorded against moves to a different account -- as codex2 did when its
    adapter changed -- the record outlives what it described: it cannot block
    dispatch any more, but it keeps the probe warning about a fault that no
    longer exists and pins the chair to provider_health_triage, because
    chair_review_reason picks that topic whenever any pause is on file. Stale
    state that still speaks is the failure this whole series has been removing.

    Identity- and pool-scoped records are only retired when at least one lane's
    identity actually resolved. A transient probe failure makes every account
    invisible at once, and dropping a real pause because we momentarily could
    not see the account is far worse than carrying a stale one for a cycle.
    Lane-scoped records need no identity, so they are judged on the lane alone.

    A Codex model change can leave a live account with no current request for
    one of its pools. Keep its deadline for later requests and model rollbacks.
    """
    registry = provider_pause_registry(state)
    if not registry:
        return False
    agent_ids = list((config.get("agents", {}) or {}))
    identities = {
        lane: provider_info_for_agent(config, provider_report, lane).get("identity")
        for lane in agent_ids
    }
    identities_resolved = any(isinstance(identity, dict) for identity in identities.values())
    codex_accounts = {
        identity["fingerprint"] for lane, identity in identities.items()
        if isinstance(identity, dict) and identity.get("fingerprint")
        and agent_config_for(config, lane).get("adapter") == "codex"
    }
    kept: dict[str, Any] = {}
    retired: list[str] = []
    active_pools = None
    requested_pools = None
    changed = False
    for key, entry in registry.items():
        if not isinstance(entry, dict):
            retired.append(key)
            continue
        if str(entry.get("scope") or "lane") != "lane" and not identities_resolved:
            kept[key] = entry
            continue
        covered = any(pause_covers_lane(config, provider_report, entry, agent_id) for agent_id in agent_ids)
        retain_deadline = False
        if not covered and entry.get("scope") == "quota_pool":
            retain_deadline = (
                entry.get("kind") == "quota" and entry.get("resume_at") is not None
                and entry.get("identity_fingerprint") in codex_accounts
            )
            if retain_deadline:
                # An active override affects lane health. A queued override
                # needs the deadline at delivery, but doesn't occupy a lane.
                if active_pools is None:
                    active_pools = _codex_override_pools(config, state, provider_report)
                covered = entry.get("quota_pool") in active_pools
            else:
                # Preserve the existing check for legacy or unbounded pauses.
                if requested_pools is None:
                    requested_pools = _codex_override_pools(config, state, provider_report, include_queued=True)
                covered = entry.get("quota_pool") in requested_pools
        if covered:
            if entry.pop("inactive_pool", False):
                changed = True
        elif retain_deadline:
            if not entry.get("inactive_pool"):
                entry["inactive_pool"] = True
                changed = True
        else:
            retired.append(key)
            continue
        kept[key] = entry
    if not retired:
        return changed
    state["provider_pauses"] = kept
    write_activity_log(
        config_paths or config,
        {
            "type": "provider_pause_retired",
            "message": (
                "Retired provider pause(s) that no longer cover any configured lane: "
                + ", ".join(retired)
            ),
            "pause_scopes": retired,
        },
    )
    return True


ORPHANED_RECORD_GRACE_SECONDS = 3600.0


def orphaned_dispatch_pause(
    status: dict[str, Any],
    pause: dict[str, Any],
    task_by_id: dict[str, dict[str, Any]],
) -> bool:
    """Retire a pause whose task_id names a subject the board does not have.

    Every other rule here asks the board about the task the pause names: it is
    done, it has a live worker, it moved on since. A task_id that resolves to
    nothing answers none of those questions, so such a record survives all of
    them, forever. `recovered_taskless_dispatch_pause` does not catch it
    either -- that one returns early unless the task_id is empty, and these are
    not empty, they are wrong.

    Four of them, written on 2026-09-13 against worker-run labels
    (`PLANNING-PHASE1-CLAUDE2`) instead of board task ids, were still on the
    list three days later. By themselves they block no dispatch. But
    provider_health_triage reads this list as current lane health, and on
    2026-09-16 a chair did exactly that and paused both Claude lanes with no
    resume_at, on a seven-day quota window that had reset two days earlier.
    That pause then held the only reviewer the remaining live tasks had.

    An unknown id is not on its own proof of an orphan: a pause is written the
    moment a dispatch fails and the board file is written by another path, so a
    genuinely new task can be missing from it for a tick. Hence the grace
    period. An id the board has explicitly archived needs no such benefit of
    the doubt.
    """
    task_id = str(pause.get("task_id") or "").strip()
    if not task_id or task_id in task_by_id:
        return False
    now = datetime.now(timezone.utc)
    blocked_until = parse_runtime_timestamp(str(pause.get("blocked_until") or ""))
    if blocked_until is not None and blocked_until > now:
        return False
    paused_at = parse_runtime_timestamp(str(pause.get("paused_at") or ""))
    resume_at = infer_pause_resume_at(str(pause.get("summary") or ""), paused_at=paused_at)
    if resume_at is not None and resume_at > now.timestamp():
        return False
    archived = status.get("archived_task_ids", []) or []
    if isinstance(archived, list) and task_id in {str(item) for item in archived}:
        return True
    if paused_at is None:
        return False
    return (now - paused_at).total_seconds() >= ORPHANED_RECORD_GRACE_SECONDS


def prune_completed_dispatch_pauses(
    state: dict[str, Any],
    status: dict[str, Any],
    *,
    config: dict[str, Any] | None = None,
    provider_report: dict[str, Any] | None = None,
) -> bool:
    tasks = status.get("tasks", [])
    if not isinstance(tasks, list):
        return False
    if provider_report is None:
        provider_report = load_provider_report(config) if config else {}
    task_by_id = {
        str(task.get("id") or ""): task
        for task in tasks
        if str(task.get("id") or "").strip()
    }
    active_task_ids = {
        str(worker.get("task_id") or "")
        for worker in (state.get("workers", {}) or {}).values()
        if str(worker.get("task_id") or "").strip() and is_active_worker(worker)
    }

    def pause_is_stale_for_updated_task(pause: dict[str, Any]) -> bool:
        task = task_by_id.get(str(pause.get("task_id") or ""))
        if not isinstance(task, dict):
            return False
        paused_at = str(pause.get("paused_at") or "").strip()
        last_update = str(task.get("last_update") or "").strip()
        return bool(paused_at and last_update and last_update > paused_at)

    pauses = list(state.get("dispatch_pauses", []) or [])
    keep = [
        pause
        for pause in pauses
        if str(task_by_id.get(str(pause.get("task_id") or ""), {}).get("status") or "").strip().lower() != "done"
        and str(pause.get("task_id") or "") not in active_task_ids
        and not pause_is_stale_for_updated_task(pause)
        and not recovered_taskless_dispatch_pause(config, state, pause, provider_report)
        and not orphaned_dispatch_pause(status, pause, task_by_id)
    ]
    if len(keep) == len(pauses):
        return False
    state["dispatch_pauses"] = keep
    return True


def proactive_claim_plan_for_idle_agent(
    config: dict[str, Any],
    *,
    task: dict[str, Any],
    task_map: dict[str, dict[str, Any]],
    idle_agent_name: str,
    idle_agent_names: list[str],
    agent_loads: dict[str, list[int]],
    helper_settings: dict[str, Any],
    state: dict[str, Any] | None = None,
) -> dict[str, str] | None:
    if not helper_settings.get("enabled", True):
        return None
    if task.get("external_gate") or task.get("waiting_for"):
        return None
    if task.get("status") == "acceptance" and not transferable_acceptance(task):
        return None

    allowed_statuses = {str(value).lower() for value in helper_settings.get("task_statuses", ["backlog", "todo", "in_progress", "review"])}
    task_status = str(task.get("status") or "").lower()
    if task_status not in allowed_statuses:
        return None
    if task_status == "review":
        receipts = task.get("worker_outcomes") or {}
        if task.get("reviewed_sha") or not isinstance(receipts, dict) or any(
            isinstance(row, dict) and row.get("role") == "reviewer"
            and row.get("candidate_generation") == task.get("candidate_generation")
            and row.get("candidate_sha") == task.get("candidate_sha")
            for row in receipts.values()
        ):
            return None
    decision = resolve_domain_dispatch_target(task, task_map, ReadyDispatchPolicy.from_config(config))
    if decision is None or decision.target_agent == idle_agent_name:
        return None
    reason = decision.reason.value
    assigned_agent = decision.target_agent
    owner = str(task.get("owner") or "")
    reviewer = str(task.get("reviewer") or "")
    counterpart_agent = str(task.get("owner") or "") if reason == "review_ready_dispatch" else str(task.get("reviewer") or "")
    claim_role = "reviewer" if reason == "review_ready_dispatch" else "owner"

    if state is not None and redispatch_is_deferred(
        state.get("workers", {}), task["id"], assigned_agent, config=config, task=task, tasks_by_id=task_map
    ):
        return None
    if not task_is_dispatch_eligible_for_agent(task, idle_agent_name, claim_role):
        return None

    if chair_reassignment_guard_active(state, str(task.get("id") or ""), claim_role, assigned_agent):
        return None

    # A saturated lane is not equivalent to a quota outage. Move only
    # frozen evidence collection, and only to an explicit standby account.
    if task_status == "acceptance":
        standbys = helper_settings.get("acceptance_fallbacks") or {}
        siblings = standbys.get(assigned_agent) if isinstance(standbys, dict) else None
        if not state or not isinstance(siblings, list) or idle_agent_name not in siblings:
            return None
        if assigned_agent in idle_agent_names or idle_agent_name == reviewer:
            return None
        # Use the existing expiry, model and account matching rules with a
        # quota-only view. A stale quota record plus an auth outage cannot
        # authorize a transfer.
        report = load_provider_report(config)
        if provider_info_for_agent(config, report, assigned_agent).get("auth_ready") is False:
            return None
        quotas = {
            key: pause for key, pause in provider_pause_registry(state).items()
            if isinstance(pause, dict) and pause.get("kind") == "quota"
        }
        if not quotas or not is_agent_dispatch_paused(
            config, {**state, "provider_pauses": quotas}, assigned_agent, provider_report=report
        ):
            return None
        return {
            "reason": reason, "claim_role": "owner", "assigned_agent": assigned_agent,
            "claim_agent": idle_agent_name, "new_owner": idle_agent_name, "new_reviewer": reviewer,
            "handoff_from": assigned_agent, "handoff_to": idle_agent_name,
        }

    if helper_settings.get("prefer_assigned_when_idle", True) and assigned_agent in idle_agent_names:
        return None

    # Respect explicit owner when their lane is paused (not just busy).
    # `idle_agent_names` excludes both paused and at-capacity agents, so
    # `assigned_agent not in idle_agent_names` conflates the two. Without
    # this guard, a task explicitly owned by a paused lane (e.g. Gemini
    # under quota_exhausted, or Codex with broken CLI) gets reshuffled
    # to whoever is idle — typically cascading the entire queue onto a
    # single lane. See feedback_supervisor_ignores_explicit_owner.md.
    if helper_settings.get("respect_explicit_owner_when_paused", True) and state is not None:
        if not lane_dispatch_disabled(config, assigned_agent) and is_agent_dispatch_paused(config, state, assigned_agent):
            assigned_load = len(agent_loads.get(assigned_agent, []))
            if assigned_load == 0:
                return None

    current_priority = dispatch_reason_priority(reason)
    assigned_loads = agent_loads.get(assigned_agent, [])
    has_higher_priority_load = current_priority is not None and any(priority < current_priority for priority in assigned_loads)
    if lane_dispatch_disabled(config, assigned_agent):
        # A lane ban (`max_tasks_per_agent_by_lane = 0`) means the assigned lane
        # cannot service this task on the current host, so waiting for
        # higher-priority load on that lane would deadlock dispatch.
        has_higher_priority_load = True
    assigned_busy = assigned_agent not in idle_agent_names

    if helper_settings.get("require_owner_higher_priority_load", False):
        if not has_higher_priority_load and not (helper_settings.get("availability_first", True) and assigned_busy):
            return None
    elif helper_settings.get("require_assigned_agent_busy", True) and not (assigned_busy or has_higher_priority_load):
        return None

    reassignment_settings = worker_reassignment_settings(config)
    ordered_idle = ordered_idle_agent_names(
        [
            name
            for name in idle_agent_names
            if name != assigned_agent and (claim_role != "reviewer" or name != counterpart_agent)
        ],
        agent_loads,
    )
    if claim_role == "reviewer":
        fallback_candidates = reviewer_candidates_for(config, reassignment_settings, assigned_agent)
    else:
        fallback_candidates = normalized_mapping_values(reassignment_settings.get("owner_fallbacks", {}), assigned_agent)
    # Full lanes are otherwise considered viable and shadow the next idle fallback.
    candidate_order = [name for name in fallback_candidates if name in ordered_idle]
    if helper_settings.get("availability_first", True) or helper_settings.get("allow_any_idle_lane", True):
        candidate_order.extend(ordered_idle)
    # Optional soft targets only rank eligible idle helpers. Hard capacity and
    # the original fallback order (for ties) still apply.
    targets = helper_settings.get("target_load_by_lane")
    if isinstance(targets, dict) and targets:
        def relative_load(name: str) -> float:
            target = targets.get(normalize_agent_id(name))
            if type(target) is not int or target <= 0:
                return float("inf")
            return len(agent_loads.get(name, [])) / target

        candidate_order.sort(key=relative_load)
    best_agent = first_viable_agent(
        config,
        candidate_order,
        exclude={assigned_agent, counterpart_agent} if claim_role == "reviewer" else {assigned_agent},
        state=state, task=task, role=claim_role,
    )
    if best_agent != idle_agent_name:
        return None

    if claim_role == "reviewer":
        return {
            "reason": reason,
            "claim_role": claim_role,
            "assigned_agent": assigned_agent,
            "claim_agent": idle_agent_name,
            "new_owner": owner,
            "new_reviewer": idle_agent_name,
            "handoff_from": assigned_agent,
            "handoff_to": idle_agent_name,
        }

    reviewer_candidates: list[str] = []
    if reviewer:
        reviewer_candidates.append(reviewer)
    if owner and owner != reviewer:
        reviewer_candidates.append(owner)
    reviewer_candidates.extend(reviewer_candidates_for(config, reassignment_settings, assigned_agent))
    if helper_settings.get("availability_first", True) or helper_settings.get("allow_any_idle_lane", True):
        reviewer_candidates.extend(ordered_idle)

    new_reviewer = first_viable_agent(
        config, reviewer_candidates, exclude={idle_agent_name}, state=state, task=task, role="reviewer"
    )
    if not new_reviewer:
        return None
    return {
        "reason": reason,
        "claim_role": claim_role,
        "assigned_agent": assigned_agent,
        "claim_agent": idle_agent_name,
        "new_owner": idle_agent_name,
        "new_reviewer": new_reviewer,
        "handoff_from": assigned_agent,
        "handoff_to": idle_agent_name,
    }


def ensure_candidate_lifecycle_migration(
    config: dict[str, Any], status: dict[str, Any]
) -> bool:
    tasks = status.get("tasks", []) or []
    if not any(
        isinstance(task, dict) and task.get("candidate_lifecycle_version") != 1
        for task in tasks
    ):
        return False
    result = run_task_board_command(config, "migrate-candidate-lifecycle")
    if result.ok:
        return True
    write_activity_log(
        config,
        {
            "type": "candidate_lifecycle_migration_failed",
            "message": result.error,
        },
    )
    return False


def upsert_worker_dispatch_pause(
    state: dict[str, Any],
    worker: dict[str, Any],
    *,
    failure_kind: str,
    summary: str,
    raw_ref: str,
    blocked_until: str | None = None,
) -> None:
    upsert_dispatch_pause(
        state,
        {
            "provider": worker.get("provider"),
            "task_id": worker.get("task_id"),
            "worker_run_id": worker.get("run_id"),
            "paused_at": utc_now(),
            "blocked_until": blocked_until,
            "failure_kind": failure_kind,
            "summary": summary,
            "raw_ref": raw_ref,
            "mode_bucket": "execution",
        },
    )


def persist_task_reassignment(
    config: dict[str, Any],
    *,
    task_id: str,
    new_owner: str,
    new_reviewer: str,
    message: str,
    handoff_to: str | None = None,
    handoff_from: str | None = None,
    evidence_ref: str | None = None,
    observed: dict[str, Any] | None = None,
) -> bool:
    status = load_status(config)
    task = next((item for item in status.get("tasks", []) or [] if item.get("id") == task_id), None)
    if task is None:
        return False
    short_message = brief_reason_text(message, max_length=280)
    environ = {
        "AI_NAME": "Supervisor",
        "TASK_EXPECTED_OWNER": str(task.get("owner") or ""),
        "TASK_EXPECTED_REVIEWER": str(task.get("reviewer") or ""),
    }
    if observed is not None:
        environ["TASK_CLAIM_SNAPSHOT"] = claim_snapshot(observed)
    if evidence_ref:
        environ["TASK_EVIDENCE_REF"] = evidence_ref
    if handoff_to:
        environ["TASK_HANDOFF_TO"] = handoff_to
    if handoff_from:
        environ["TASK_HANDOFF_FROM"] = handoff_from
    result = run_task_board_command(
        config,
        "reassign",
        [task_id, new_owner, new_reviewer, short_message],
        environ=environ,
    )
    if result.ok:
        if observed is not None:
            # The task-board clock is authoritative for the event signature.
            current = task_index_from_status(config, load_status(config)).get(task_id)
            if (not current or current.get("owner") != new_owner or current.get("reviewer") != new_reviewer
                    or any(current.get(k) != observed.get(k) for k in ("status", "candidate_sha", "candidate_generation"))):
                return False
            observed.update(current)
        return True
    write_activity_log(
        config,
        {
            "type": "task_reassignment_failed",
            "task_id": task_id,
            "message": result.error,
        },
    )
    return False


def maybe_reassign_task_after_worker_failure(
    config: dict[str, Any],
    worker: dict[str, Any],
    reason: str,
    *,
    terminal: bool = False,
    state: dict[str, Any] | None = None,
    provider_report: dict[str, Any] | None = None,
    authorized: bool = True,
) -> str | None:
    settings = worker_reassignment_settings(config)
    if not settings.get("enabled", True):
        return None

    if chair_review_settings(config).get("enabled", True):
        if state is not None and terminal:
            register_worker_failure_streak(config, state, worker, reason, terminal=True, authorized=authorized)
        return None

    attempt_number = int(worker.get("retry_count", 0)) + 1
    if not terminal and attempt_number < int(settings.get("after_attempts", 2)):
        return None
    if terminal and not settings.get("reassign_on_terminal_failure", True):
        return None

    task_id = str(worker.get("task_id") or "")
    if not task_id:
        return None
    status = load_status(config)
    task = next((item for item in status.get("tasks", []) if item.get("id") == task_id), None)
    if task is None:
        return None

    task_status = str(task.get("status") or "").lower()
    if task_status not in {str(value).lower() for value in settings.get("eligible_statuses", [])}:
        return None

    dispatch_settings = ready_dispatch_settings(config)
    review_statuses = {str(value).lower() for value in dispatch_settings.get("review_statuses", ["review"])}
    owned_statuses = {str(value).lower() for value in dispatch_settings.get("owned_statuses", ["in_progress", "todo", "backlog"])}

    failing_agent = display_name_for(config, str(worker.get("agent_id") or worker.get("provider") or ""))
    failure_label, failure_summary = _worker_failure_label_and_summary(
        classify_worker_failure(config, worker, reason, authorized=authorized), reason
    )
    evidence_ref = str(worker.get("last_evidence_ref") or "").strip() or None
    owner = str(task.get("owner") or "")
    reviewer = str(task.get("reviewer") or "")

    if task_status in review_statuses and reviewer == failing_agent:
        candidates = reviewer_candidates_for(config, settings, failing_agent)
        new_reviewer = first_viable_agent(
            config,
            candidates,
            task=task, role="reviewer" if task_status in review_statuses else "owner",
            exclude={owner, reviewer},
            state=state,
            provider_report=provider_report,
        )
        if not new_reviewer:
            return None
        message = f"Auto-reassigned review from {reviewer} to {new_reviewer} after repeated {failing_agent} {failure_summary}"
        if evidence_ref:
            message += f" (raw_ref: {evidence_ref})"
        if not persist_task_reassignment(
            config,
            task_id=task_id,
            new_owner=owner,
            new_reviewer=new_reviewer,
            message=message,
            handoff_to=new_reviewer,
            handoff_from=reviewer,
            evidence_ref=evidence_ref,
        ):
            return None
        write_activity_log(
            config,
            {
                "type": "task_reassigned",
                "task_id": task_id,
                "message": message,
                "from_reviewer": reviewer,
                "to_reviewer": new_reviewer,
                "worker_run_id": worker.get("run_id"),
            },
        )
        console_log(
            f"reassigned review: task={task_id} from={reviewer} to={new_reviewer} kind={failure_label}",
            quiet=SUPERVISOR_LOG_QUIET,
        )
        return new_reviewer

    if task_status in owned_statuses and owner == failing_agent:
        candidates = normalized_mapping_values(settings.get("owner_fallbacks", {}), failing_agent)
        new_owner = first_viable_agent(
            config,
            candidates,
            task=task, role="reviewer" if task_status in review_statuses else "owner",
            exclude={owner, reviewer},
            state=state,
            provider_report=provider_report,
        )
        if not new_owner:
            return None
        reviewer_candidates = [reviewer]
        reviewer_candidates.extend(reviewer_candidates_for(config, settings, failing_agent))
        new_reviewer = first_viable_agent(
            config,
            reviewer_candidates,
            task=task, role="reviewer",
            exclude={new_owner},
            state=state,
            provider_report=provider_report,
        )
        if not new_reviewer:
            return None
        message = f"Auto-reassigned ownership from {owner} to {new_owner} after repeated {failing_agent} {failure_summary}"
        if evidence_ref:
            message += f" (raw_ref: {evidence_ref})"
        if not persist_task_reassignment(
            config,
            task_id=task_id,
            new_owner=new_owner,
            new_reviewer=new_reviewer,
            message=message,
            handoff_from=owner,
            evidence_ref=evidence_ref,
        ):
            return None
        write_activity_log(
            config,
            {
                "type": "task_reassigned",
                "task_id": task_id,
                "message": message,
                "from_owner": owner,
                "to_owner": new_owner,
                "from_reviewer": reviewer,
                "to_reviewer": new_reviewer,
                "worker_run_id": worker.get("run_id"),
            },
        )
        console_log(
            f"reassigned owner: task={task_id} from={owner} to={new_owner} kind={failure_label}",
            quiet=SUPERVISOR_LOG_QUIET,
        )
        return new_owner

    return None


def is_transient_worker_failure(
    config: dict[str, Any], worker: dict[str, Any], reason: str | None, *, authorized: bool = True
) -> bool:
    if not reason:
        return False
    if not worker_retry_settings(config, worker.get("provider")).get("enabled", True):
        return False
    return bool(classify_worker_failure(config, worker, reason, authorized=authorized).get("transient"))


def retry_delay_seconds(config: dict[str, Any], worker: dict[str, Any]) -> float:
    retry = worker_retry_settings(config, worker.get("provider"))
    retry_count = int(worker.get("retry_count", 0))
    schedule = list(retry.get("backoff_schedule_seconds", []) or [5, 15, 30, 60, 120])
    index = min(retry_count, len(schedule) - 1)
    base_delay = float(schedule[index])
    jitter = float(retry.get("jitter_seconds", 0) or 0)
    return base_delay + (random.uniform(0, jitter) if jitter > 0 else 0)


def request_for_worker(config: dict[str, Any], worker: dict[str, Any]) -> DeliveryRequest | None:
    snapshot = worker.get("request_snapshot")
    if isinstance(snapshot, dict) and snapshot.get("message"):
        return request_from_snapshot(snapshot)
    queue_event_id = worker.get("queue_event_id")
    if not queue_event_id:
        return None
    for event in load_event_queue(config):
        if event.get("event_id") == queue_event_id:
            return build_request(config, event)
    return None


def schedule_worker_retry(config: dict[str, Any], worker: dict[str, Any], reason: str) -> None:
    delay = retry_delay_seconds(config, worker)
    retry_at = datetime.fromtimestamp(datetime.now(timezone.utc).timestamp() + delay, tz=timezone.utc)
    worker["status"] = "retry_backoff"
    worker["retry_count"] = int(worker.get("retry_count", 0)) + 1
    worker["next_retry_at"] = retry_at.replace(microsecond=0).isoformat().replace("+00:00", "Z")
    worker["last_error"] = reason
    worker["last_event_at"] = utc_now()


def existing_file_inbox_fallback_run_id(state: dict[str, Any], queue_event_id: str | None, exclude_run_id: str | None = None) -> str | None:
    if not queue_event_id:
        return None
    fallback_statuses = {"manual_pending", "waiting_approval", "running", "retry_backoff", "fallback", "completed"}
    for candidate in state.get("workers", {}).values():
        if candidate.get("run_id") == exclude_run_id:
            continue
        if candidate.get("queue_event_id") != queue_event_id:
            continue
        if candidate.get("mode") != "file_inbox":
            continue
        if candidate.get("status") not in fallback_statuses:
            continue
        run_id = candidate.get("run_id")
        if run_id:
            return str(run_id)
    return None


def maybe_trigger_retry_or_fallback(
    config: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any],
    worker: dict[str, Any],
    reason: str,
    *,
    allow_provider_pause: bool = True,
    authorized: bool = False,
    signal_source: str | None = None,
    failure: dict[str, Any] | None = None,
) -> tuple[bool, bool]:
    retry = worker_retry_settings(config, worker.get("provider"))
    norm_source, norm_auth = normalize_signal_provenance(signal_source, authorized)
    effective_failure = (
        failure
        if (failure is not None and norm_source != UNKNOWN_PROVENANCE)
        else classify_worker_failure(config, worker, reason, authorized=norm_auth)
    )
    failure_kind, failure_summary = _worker_failure_label_and_summary(effective_failure, reason)
    evidence_ref = record_worker_evidence(
        config,
        worker,
        reason,
        failure_kind=failure_kind,
        failure_summary=failure_summary,
        signal_source=norm_source,
        provider_pause_authorized=norm_auth,
    )
    worker["last_error"] = failure_summary
    worker["last_error_kind"] = failure_kind
    worker["last_error_summary"] = failure_summary
    worker["last_evidence_ref"] = evidence_ref
    max_attempts = int(retry.get("max_attempts", 5))
    retry_count = int(worker.get("retry_count", 0))
    request = request_for_worker(config, worker)
    if request is None:
        return False, False
    reassigned_to = maybe_reassign_task_after_worker_failure(config, worker, reason, state=state)
    if reassigned_to:
        worker["status"] = "reassigned"
        worker["reassigned_to"] = reassigned_to
        worker["last_error"] = reason
        worker["last_event_at"] = utc_now()
        finalize_queue_event_record(config, state, worker, "completed")
        return True, True
    if retry_count < max_attempts:
        schedule_worker_retry(config, worker, failure_summary)
        if effective_failure.get("kind") == "capacity":
            hinted = infer_pause_resume_at(reason)
            current_retry_ts = datetime.fromisoformat(worker["next_retry_at"].replace("Z", "+00:00")).timestamp()
            target_ts = current_retry_ts
            if hinted is not None and hinted > target_ts:
                target_ts = hinted
            
            reset_seconds = int(
                worker_retry_settings(config, worker.get("provider")).get("capacity_pause_seconds", 300)
            )
            if reset_seconds > 0:
                fallback_ts = datetime.now(timezone.utc).timestamp() + reset_seconds
                if fallback_ts > target_ts:
                    target_ts = fallback_ts
            
            if target_ts > current_retry_ts:
                worker["next_retry_at"] = datetime.fromtimestamp(target_ts, tz=timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        upsert_worker_dispatch_pause(
            state,
            worker,
            failure_kind=failure_kind,
            summary=failure_summary,
            raw_ref=evidence_ref,
            blocked_until=worker.get("next_retry_at"),
        )
        write_activity_log(
            config,
            {
                "type": "worker_retry_scheduled",
                "provider": worker.get("provider"),
                "task_id": worker.get("task_id"),
                "message": f"Transient worker failure detected ({failure_kind}); retry {worker.get('retry_count')} scheduled at {worker.get('next_retry_at')}: {failure_summary} (raw_ref: {evidence_ref})",
                "worker_run_id": worker["run_id"],
                "next_retry_at": worker.get("next_retry_at"),
            },
        )
        console_log(
            f"retry scheduled: provider={worker.get('provider')} task={worker.get('task_id')} kind={failure_kind} next={worker.get('next_retry_at')}",
            quiet=SUPERVISOR_LOG_QUIET,
        )
        return True, True

    if effective_failure.get("kind") == "capacity" and allow_provider_pause and norm_auth:
        agent_id = str(worker.get("agent_id") or worker.get("provider") or "")
        if agent_id:
            reset_seconds = int(
                worker_retry_settings(config, worker.get("provider")).get("capacity_pause_seconds", 300)
            )
            if reset_seconds > 0:
                pause_provider(
                    state,
                    agent_id,
                    failure_summary,
                    kind="capacity",
                    reset_seconds=reset_seconds,
                    worker_run_id=worker.get("run_id"),
                    evidence_ref=evidence_ref,
                    signal_source=norm_source,
                    provider_pause_authorized=norm_auth,
                )

    if retry.get("fallback_mode") == "file_inbox":
        existing_fallback = existing_file_inbox_fallback_run_id(
            state,
            worker.get("queue_event_id"),
            exclude_run_id=worker.get("run_id"),
        )
        if existing_fallback:
            worker["status"] = "fallback"
            worker["fallback_run_id"] = existing_fallback
            worker["last_event_at"] = utc_now()
            return True, True
        if not worker.get("fallback_run_id"):
            ok, outcome, _ = start_worker_for_request(
                config,
                state,
                provider_report,
                request,
                queue_event_id=worker.get("queue_event_id"),
                attempt_count=int(worker.get("attempt_count", 0)) + 1,
                event_id_for_log=worker.get("queue_event_id"),
                parent_run_id=worker["run_id"],
                delivery_mode_override="file_inbox",
                activity_type="worker_fallback_started",
                activity_message=f"Worker fell back to file inbox after transient failures: {reason}",
            )
            if ok:
                worker["status"] = "fallback"
                worker["fallback_run_id"] = outcome
                worker["last_event_at"] = utc_now()
                upsert_worker_dispatch_pause(
                    state,
                    worker,
                    failure_kind=failure_kind,
                    summary=failure_summary,
                    raw_ref=evidence_ref,
                )
                return True, True
    return False, False


def missing_declared_outputs(paths: Any) -> list[str]:
    """Which of the declared output paths do not exist.

    One implementation, because two layers ask it: the worker lifecycle checks
    the contract the dispatch event declared, and the chair checks the same
    contract before trusting a decision packet. The chair used to hand-roll its
    own `markdown_path.exists()` test, which is the same question asked a second
    way -- and a second way is how the two drift apart.
    """
    return [str(path) for path in (paths or []) if not Path(str(path)).exists()]


def undelivered_declared_outputs(worker: dict[str, Any]) -> list[str]:
    """Outputs the dispatch event declared that the run never produced.

    Workers are launched detached and observed through /proc, so no exit status
    is ever captured. Completion was therefore inferred from two negatives --
    the process is gone, and no line in its log matched one of the known failure
    patterns -- which makes success the default for every failure mode nobody
    has written a pattern for yet. An antigravity run whose entire log read
    "Error: Agent execution terminated due to error." was recorded as having
    exited cleanly, and the lane failure was never attributed to anyone.

    The dispatch already states what the run must produce, so that contract is
    the positive evidence the runtime has been throwing away. Enforcing it here
    is what stops the pattern list from being the only line of defence; the list
    goes back to its real job, deciding whether a fault belongs to the provider.
    An empty declaration stays a no-op -- only a stated contract can be checked.
    """
    return missing_declared_outputs((worker.get("request_snapshot") or {}).get("target_files"))


def finalize_terminal_worker_outcome(
    config: dict[str, Any],
    state: dict[str, Any],
    worker: dict[str, Any],
    reason: str,
    *,
    allow_provider_pause: bool = False,
    authorized: bool = False,
    signal_source: str | None = None,
    failure: dict[str, Any] | None = None,
) -> bool:
    if reason == PREMATURE_EXIT_REASON:
        detected_signal = detect_worker_failure_signal(worker)
        if detected_signal is not None:
            reason = detected_signal.reason
            signal_source = detected_signal.source
            authorized = detected_signal.provider_pause_authorized
            failure = None
    norm_source, norm_auth = normalize_signal_provenance(signal_source, authorized)
    if allow_provider_pause and norm_auth:
        maybe_pause_provider_for_terminal_failure(
            config,
            state,
            worker,
            reason,
            authorized=norm_auth,
            signal_source=norm_source,
        )
    # Lane-health safety net runs regardless of allow_provider_pause: an
    # unclassified/unauthorized terminal failure (e.g. codex's revoked-token 401
    # that surfaces only as a premature exit) still counts toward the lane's
    # distinct-task failure streak so a dead lane gets paused instead of staying a
    # zero-load magnet for re-dispatch.
    maybe_autopause_unhealthy_lane(config, state, worker, reason, authorized=norm_auth)
    effective_failure = (
        failure
        if (failure is not None and norm_source != UNKNOWN_PROVENANCE)
        else classify_worker_failure(config, worker, reason, authorized=norm_auth)
    )
    failure_kind, failure_summary = _worker_failure_label_and_summary(effective_failure, reason)
    evidence_ref = record_worker_evidence(
        config,
        worker,
        reason,
        failure_kind=failure_kind,
        failure_summary=failure_summary,
        signal_source=norm_source,
        provider_pause_authorized=norm_auth,
    )
    _attach_run_evidence_ref_to_pauses(state, worker.get("run_id"), evidence_ref)
    worker["last_error"] = failure_summary
    worker["last_error_kind"] = failure_kind
    worker["last_error_summary"] = failure_summary
    worker["last_evidence_ref"] = evidence_ref
    reassigned_to = maybe_reassign_task_after_worker_failure(
        config,
        worker,
        reason,
        terminal=True,
        state=state,
    )
    if reassigned_to:
        worker["status"] = "reassigned"
        worker["reassigned_to"] = reassigned_to
        worker["last_event_at"] = utc_now()
        upsert_worker_dispatch_pause(
            state,
            worker,
            failure_kind=failure_kind,
            summary=failure_summary,
            raw_ref=evidence_ref,
        )
        finalize_queue_event_record(config, state, worker, "completed")
        return True

    worker["status"] = "failed"
    worker["last_event_at"] = utc_now()
    upsert_worker_dispatch_pause(
        state,
        worker,
        failure_kind=failure_kind,
        summary=failure_summary,
        raw_ref=evidence_ref,
    )
    write_activity_log(
        config,
        {
            "type": "worker_failed",
            "provider": worker.get("provider"),
            "task_id": worker.get("task_id"),
            "message": f"{failure_summary} (raw_ref: {evidence_ref})",
            "worker_run_id": worker["run_id"],
            "pr_url": worker.get("pr_url"),
            "session_url": worker.get("session_url"),
        },
    )
    finalize_queue_event_record(config, state, worker, "failed", f"{failure_summary} (raw_ref: {evidence_ref})")
    return False


def worker_expected_completion_statuses(
    config: dict[str, Any],
    worker: dict[str, Any],
    task: dict[str, Any] | None,
) -> set[str]:
    settings = ready_dispatch_settings(config)
    review_statuses = {str(value).lower() for value in settings.get("review_statuses", ["review"])}
    integrating_statuses = {"integrating"}
    done_statuses = {str(value).lower() for value in settings.get("dependency_done_statuses", ["done"])}
    statuses = set(done_statuses)

    reason = str(((worker.get("request_snapshot") or {}).get("reason")) or "").strip().lower()
    if reason in {"owned_ready_dispatch", "owned_in_progress_dispatch"}:
        statuses.update(review_statuses)
        return statuses
    if reason == "review_ready_dispatch":
        snapshot_task = ((worker.get("request_snapshot") or {}).get("metadata") or {}).get("task") or {}
        if (snapshot_task.get("acceptance_review_request") or {}).get("state") == "pending":
            statuses.update({"acceptance", "in_progress"})
            return statuses
        statuses.update(integrating_statuses)
        return statuses
    if reason == "acceptance_ready_dispatch":
        # An acceptance worker either records all required same-SHA evidence,
        # leaves the task in acceptance for a later evidence source, or
        # reopens implementation when deployed verification finds a defect.
        statuses.update({"acceptance", "in_progress"})
        return statuses

    if not task:
        return statuses

    schema = config.get("schema", {})
    owner_field = schema.get("assignee_field", "owner")
    reviewer_field = schema.get("reviewer_field", "reviewer")
    agent_id = normalize_agent_id(str(worker.get("agent_id") or worker.get("provider") or ""))
    owner_id = normalize_agent_id(str(task.get(owner_field) or ""))
    reviewer_id = normalize_agent_id(str(task.get(reviewer_field) or ""))
    if agent_id and agent_id == reviewer_id:
        statuses.update(integrating_statuses)
    elif agent_id and agent_id == owner_id:
        statuses.update(review_statuses)
    return statuses


def worker_progress_retry_seconds(config: dict[str, Any]) -> int:
    settings = config.get("supervisor") or {}
    return max(0, int(settings.get("progress_retry_seconds", 120)))


def worker_progress_retry_max_seconds(config: dict[str, Any]) -> int:
    settings = config.get("supervisor") or {}
    return max(worker_progress_retry_seconds(config), int(settings.get("progress_retry_max_seconds", 3600)))


# A streak nobody has extended for this long belongs to a task that is no
# longer being dispatched; dropping it keeps state.json from growing one entry
# for every task that ever reported progress.
PROGRESS_STREAK_RETENTION_SECONDS = 48 * 3600


def record_progress_streak(
    state: dict[str, Any],
    worker: dict[str, Any],
    fingerprint: str,
    now: datetime,
) -> int:
    """Count consecutive progress attempts that left the task materially unchanged.

    An owner waiting on something outside its control can only report "still
    waiting", and that report rewrites last_update, which makes the task look
    dispatchable again. With a flat progress_retry_seconds every such attempt
    came back two minutes later, indefinitely: on 2026-10-03..07 three waiting
    tasks took more than half of the Codex lane's tokens that way.
    """
    registry = state.setdefault("progress_streaks", {})
    cutoff = now - timedelta(seconds=PROGRESS_STREAK_RETENTION_SECONDS)
    for key in [
        key
        for key, entry in registry.items()
        if not isinstance(entry, dict) or (parse_runtime_timestamp(entry.get("updated_at")) or cutoff) <= cutoff
    ]:
        registry.pop(key, None)
    task_id = str(worker.get("task_id") or "").strip()
    agent_id = normalize_agent_id(str(worker.get("agent_id") or worker.get("provider") or ""))
    key = f"{task_id}:{agent_id}"
    previous = registry.get(key)
    count = int(previous.get("count") or 0) + 1 if previous and previous.get("fingerprint") == fingerprint else 1
    registry[key] = {
        "task_id": task_id,
        "agent_id": agent_id,
        "fingerprint": fingerprint,
        "count": count,
        "updated_at": now.replace(microsecond=0).isoformat().replace("+00:00", "Z"),
    }
    return count


def acceptance_poll_seconds(config: dict[str, Any]) -> int:
    """Read an independent, positive interval for off-board acceptance checks."""
    default = 6 * 3600
    value = (config.get("supervisor") or {}).get("acceptance_poll_seconds", default)
    try:
        seconds = int(str(value))
        # Reject unrepresentable timestamps before constructing a worker deadline.
        datetime.now(timezone.utc) + timedelta(seconds=seconds)
    except (ValueError, OverflowError):
        return default
    return seconds if seconds > 0 else default


def unchanged_acceptance_wait(
    worker: dict[str, Any], receipt: dict[str, Any], task: dict[str, Any], streak: int,
) -> bool:
    """Only slow repeated owner polls on the same, incomplete acceptance."""
    review = task.get("acceptance_review_request")
    if review and (not isinstance(review, dict) or review.get("state") != "declined"):
        return False
    if (streak < 2 or task.get("status") != "acceptance"
            or receipt.get("command") != "progress" or receipt.get("role") != "owner"
            or receipt.get("outcome") != "progress"
            or not task.get("owner") or worker.get("task_id") != task.get("id")
            or normalize_agent_id(worker.get("agent_id") or "") != normalize_agent_id(task["owner"])):
        return False
    required = task.get("required_acceptance")
    evidence = task.get("acceptance_evidence") or {}
    return (isinstance(required, list) and isinstance(evidence, dict)
            and any(isinstance(key, str) and key.strip() and not evidence.get(key) for key in required))


def redispatch_is_deferred(workers, task_id, agent_id, *, config=None, now=None, task=None, tasks_by_id=None):
    """Recover a committed acceptance wait even after worker records are pruned."""
    if (task and task.get("status") == "acceptance" and tasks_by_id is not None
            and task.get("id") == task_id and task.get("owner")
            and normalize_agent_id(task["owner"]) == normalize_agent_id(agent_id)):
        receipts = task.get("worker_outcomes")
        if isinstance(receipts, dict) and len(receipts) >= 2:
            # The status transaction keeps the last 32 receipts in commit
            # order. Neither a note nor a restart can refresh the deadline.
            pair = list(receipts.values())[-2:]
            fingerprint = material_task_fingerprint(task, tasks_by_id)
            if all(isinstance(row, dict) and row.get("agent") == task["owner"]
                   and row.get("progress_fingerprint") == fingerprint
                   and row.get("candidate_sha") == task.get("candidate_sha")
                   and row.get("candidate_generation") == task.get("candidate_generation")
                   and unchanged_acceptance_wait({"task_id": task_id, "agent_id": agent_id}, row, task, 2)
                   for row in pair):
                latest = pair[-1]
                observed = latest.get("observed_tooling_release")
                if isinstance(observed, str) and re.fullmatch(r"orchestrator-[a-f0-9]{12}", observed):
                    from control_plane.infra.reviewed_release import reviewed_release
                    target = reviewed_release(task)
                    if target and re.fullmatch(r"orchestrator-[a-f0-9]{12}", REPO_ROOT.name):
                        if REPO_ROOT.name != observed:
                            return False
                        if observed != "orchestrator-" + target[:12]:
                            return True
                at = parse_runtime_timestamp(latest.get("at"))
                current = parse_runtime_timestamp(now) if isinstance(now, str) else now
                current = current or datetime.now(timezone.utc)
                if at and 0 <= (current - at).total_seconds() < acceptance_poll_seconds(config or {}):
                    return True
    return attempt_is_deferred(
        workers, task_id, agent_id, now=now, task=task, tasks_by_id=tasks_by_id,
    )


def consume_progress_outcome(
    config: dict[str, Any],
    worker: dict[str, Any],
    outcome: dict[str, Any],
    *,
    now: datetime | None = None,
    state: dict[str, Any] | None = None,
    task: dict[str, Any] | None = None,
    task_map: dict[str, dict[str, Any]] | None = None,
) -> bool:
    """Persist one completed progress attempt and its immutable redispatch time.

    Given the runtime state and the task as the attempt left it, the wait
    doubles for each consecutive attempt that changed nothing material, up to
    progress_retry_max_seconds. Any material change starts over at
    progress_retry_seconds. A repeated acceptance wait gets a separate
    bounded poll for off-board evidence. Material changes bypass it in
    redispatch_is_deferred, including a new request for independent review.
    """
    current = now or datetime.now(timezone.utc)
    completed_at = current.replace(microsecond=0).isoformat().replace("+00:00", "Z")
    delay = worker_progress_retry_seconds(config)
    retry_after = current + timedelta(seconds=delay)
    consumed = consume_worker_result(
        worker,
        outcome,
        completed_at=completed_at,
        redispatch_after=retry_after.replace(microsecond=0).isoformat().replace("+00:00", "Z"),
    )
    # Only a first consumption extends the streak; an exact replay must not.
    if consumed and state is not None and task:
        fingerprint = outcome.get("progress_fingerprint") or material_task_fingerprint(task, task_map or {})
        worker["progress_fingerprint"] = fingerprint
        streak = record_progress_streak(state, worker, fingerprint, current)
        delay = min(worker_progress_retry_max_seconds(config), delay * 2 ** min(streak - 1, 16))
        if unchanged_acceptance_wait(worker, outcome, task, streak):
            # A clock is still necessary for external receipts that have no
            # native change event. Notes do not renew the deadline.
            delay = acceptance_poll_seconds(config)
        retry_after = current + timedelta(seconds=delay)
        worker["progress_streak"] = streak
        worker["redispatch_after"] = retry_after.replace(microsecond=0).isoformat().replace("+00:00", "Z")
    return consumed


def apply_worker_reported_block(
    config: dict[str, Any], worker: dict[str, Any], outcome: dict[str, Any]
) -> bool:
    task_id = str(worker.get("task_id") or "").strip()
    if not task_id:
        return False
    reported_reason = str(outcome.get("blocker") or outcome.get("summary") or "")
    if classify_worker_failure(config, worker, reported_reason).get("kind") == "environment":
        return False
    summary = brief_reason_text(reported_reason or "Worker reported a blocker.", max_length=280)
    result_path = str(worker.get("result_path") or "").strip()
    evidence_ref = canonical_relpath(config, Path(result_path)) if result_path else ""
    result = run_task_board_command(
        config,
        "system-block",
        [task_id, summary],
        environ={
            "AI_NAME": "Supervisor",
            "AI_STATUS_PRODUCER": "worker_result_recovery",
            "ORCH_RUN_ID": str(worker.get("run_id") or ""),
            "EVIDENCE_REF": evidence_ref,
            **{f"ORCH_DISPATCH_{key.upper()}": str(((worker.get("request_snapshot") or {}).get("metadata") or {}).get(f"dispatch_{key}") or "")
               for key in ("task_id", "role", "agent", "candidate_sha", "candidate_generation")},
        },
    )
    return result.ok


def retry_due_workers(
    config: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any],
    now: datetime,
) -> bool:
    changed = False
    active_sibling_statuses = {"running", "manual_pending", "waiting_approval", "suspended_approval", "stalled", "fallback"}
    for worker in list(state.get("workers", {}).values()):
        if worker.get("status") != "retry_backoff":
            continue
        next_retry_at = parse_runtime_timestamp(worker.get("next_retry_at"))
        if next_retry_at is None or next_retry_at > now:
            continue
        queue_event_id = worker.get("queue_event_id")
        run_id = str(worker.get("run_id") or "")
        shadowed = False
        for sibling in state.get("workers", {}).values():
            if sibling is worker or sibling.get("queue_event_id") != queue_event_id:
                continue
            sibling_status = str(sibling.get("status") or "")
            sibling_run_id = str(sibling.get("run_id") or "")
            if sibling_status in active_sibling_statuses or (sibling_status == "retry_backoff" and sibling_run_id > run_id):
                shadowed = True
                break
        if shadowed:
            worker["status"] = "superseded"
            worker["last_event_at"] = utc_now()
            worker["last_error"] = "Retry suppressed because another worker already owns this queue event."
            write_activity_log(
                config,
                {
                    "type": "worker_superseded",
                    "provider": worker.get("provider"),
                    "task_id": worker.get("task_id"),
                    "message": worker["last_error"],
                    "worker_run_id": worker.get("run_id"),
                },
            )
            changed = True
            continue
        request = request_for_worker(config, worker)
        if request is None:
            worker["status"] = "failed"
            worker["last_event_at"] = utc_now()
            write_activity_log(
                config,
                {
                    "type": "worker_failed",
                    "provider": worker.get("provider"),
                    "task_id": worker.get("task_id"),
                    "message": "Retry was due, but the original request could not be reconstructed.",
                    "worker_run_id": worker["run_id"],
                },
            )
            changed = True
            continue
        # Direct retries bypass process_queue. Leave a blocked attempt due
        # so it can resume as soon as the guard lifts. Normal reconciliation
        # can still retire stale assignments and resolved approval reviews.
        if disk_guard_dispatch_blocked(config, state):
            continue
        ok, outcome, _ = start_worker_for_request(
            config,
            state,
            provider_report,
            request,
            queue_event_id=worker.get("queue_event_id"),
            attempt_count=int(worker.get("attempt_count", 0)) + 1,
            event_id_for_log=worker.get("queue_event_id"),
            parent_run_id=worker["run_id"],
            retry_count=int(worker.get("retry_count", 0)),
            activity_type="worker_retried",
            activity_message=f"Worker retry launched after backoff from {worker['run_id']}",
        )
        if ok:
            worker["status"] = "retried"
            worker["superseded_by_run_id"] = outcome
            worker["last_event_at"] = utc_now()
        elif outcome in STALE_TASK_DISPATCH:
            # Release this event for the ready dispatcher without counting
            # an obsolete assignment as a failed launch or killing a live PID.
            if not pid_is_alive(worker.get("pid")):
                changed = supersede_worker(
                    config, state, worker, alive=False, reason=outcome, console_reason="",
                ) or changed
            continue
        elif outcome == CHAIR_APPROVAL_RESOLVED:
            # The review and its backoff attempts were retired together.
            changed = True
            continue
        elif request.reason == "chair_review:approval_triage" and outcome and (
            outcome.startswith(PREFLIGHT_PREFIX) or outcome == CODEX_DISPATCH_PAUSED
        ):
            # A deferred Codex launch can be reassigned by queue_chair_review.
            kind = CODEX_DISPATCH_PAUSED if outcome == CODEX_DISPATCH_PAUSED else "codex_preflight"
            worker.update(status="interrupted", last_error_kind=kind,
                          last_error=outcome, last_event_at=utc_now())
            _return_codex_event_to_queue(config, state, queue_event_id, outcome)
        else:
            if outcome == CODEX_DISPATCH_PAUSED or str(outcome or "").startswith(("resource_admission:", PREFLIGHT_PREFIX)):
                delay = _dispatch_defer_retry_seconds(config)
                worker["status"] = "retry_backoff"
                worker["next_retry_at"] = (
                    datetime.now(timezone.utc) + timedelta(seconds=delay)
                ).replace(microsecond=0).isoformat().replace("+00:00", "Z")
            else:
                worker["status"] = "failed"
                worker["last_event_at"] = utc_now()
                worker["last_error"] = outcome
        changed = True
    return changed


def _claude_resume_allowed_tools(approval: dict[str, Any] | None) -> list[str]:
    if not approval:
        return []
    candidates: list[str] = []
    for value in (
        approval.get("resume_override_rule"),
        approval.get("suggested_rule"),
        approval.get("tool_name"),
    ):
        if not isinstance(value, str):
            continue
        normalized = value.strip()
        if normalized and normalized not in candidates:
            candidates.append(normalized)
    return candidates


def resume_claude_worker(
    config: dict[str, Any],
    worker: dict[str, Any],
    provider_report: dict[str, Any],
    *,
    approval: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    session_id = worker.get("session_id") or worker.get("resume_token")
    if not session_id:
        return None
    provider_key = str(worker.get("provider") or "claude").strip() or "claude"
    provider = config.get("providers", {}).get(provider_key, config.get("providers", {}).get("claude", {}))
    runtime = provider.get("runtime", {})
    cli = command_exists(runtime.get("cli") or "claude")
    if not cli:
        return None
    resume_message = str(runtime.get("resume_continuation_message") or "Continue.")
    command = [
        runtime.get("cli") or cli,
        "--resume",
        str(session_id),
        "-p",
        resume_message,
        "--output-format",
        runtime.get("output_format", "stream-json"),
    ]
    if runtime.get("output_format", "stream-json") == "stream-json":
        command.append("--verbose")
    if runtime.get("include_hook_events", True):
        command.append("--include-hook-events")
    allowed_tools = (
        _claude_resume_allowed_tools(approval)
        if runtime.get("resume_use_allowed_tools_from_approval", True)
        else []
    )
    if allowed_tools:
        command.extend(["--allowedTools", *allowed_tools])
    provider_info = (provider_report or {}).get("providers", {}).get(provider_key, {})
    resume_permission_mode = runtime.get("resume_permission_mode_after_approval", "bypassPermissions")
    if worker.get("last_approval_id"):
        command.extend(["--permission-mode", resume_permission_mode])
    elif runtime.get("enable_auto_mode_if_supported", True) and provider_info.get("supports_auto_approve"):
        command.extend(["--permission-mode", runtime.get("auto_permission_mode", "auto")])
    else:
        command.extend(["--permission-mode", runtime.get("permission_mode", "acceptEdits")])
    mcp_config = runtime.get("mcp_config")
    if mcp_config:
        command.extend(["--mcp-config", str(config_path(config, "claude_mcp_config"))])
    permission_prompt_tool = runtime.get("permission_prompt_tool")
    if permission_prompt_tool:
        command.extend(["--permission-prompt-tool", str(permission_prompt_tool)])
    log_path = config_path(config, "state_file").parent / "logs" / f"{new_runtime_id(f'{provider_key}-resume')}.log"
    env = os.environ.copy()
    runtime_overrides = runtime_env_overrides(runtime)
    for key in ("HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME"):
        if runtime_overrides.get(key):
            Path(runtime_overrides[key]).mkdir(parents=True, exist_ok=True)
    env.update(runtime_overrides)
    env.update(
        {
            "ORCH_RUN_ID": worker["run_id"],
            "ORCH_TASK_ID": worker.get("task_id") or "",
            "ORCH_AGENT_ID": worker.get("agent_id") or "",
            "ORCH_SESSION_ID": str(session_id),
        }
    )
    metadata = worker.get("metadata") if isinstance(worker.get("metadata"), dict) else {}
    worker_unit = apply_worker_unit_env(env, config, worker["run_id"], metadata)
    process, _ = spawn_background_process(
        command,
        cwd=config_path(config, "status_file").parents[0],
        log_path=log_path,
        env=env,
    )
    previous_logs = list(worker.get("previous_log_paths") or [])
    if worker.get("log_path"):
        previous_logs.append(worker["log_path"])
    worker["previous_log_paths"] = previous_logs
    worker["pid"] = background_process_pid(process)
    worker["worker_unit"] = worker_unit
    worker["status"] = "running"
    worker["deferred_action"] = None
    worker["last_event_at"] = utc_now()
    worker["log_path"] = str(log_path)
    worker["resume_count"] = int(worker.get("resume_count", 0)) + 1
    worker["last_resumed_session_id"] = str(session_id)
    worker["command"] = command
    worker.setdefault("metadata", {})["shell_command"] = shell_quote(command)
    worker["metadata"]["resume_permission_mode"] = resume_permission_mode if worker.get("last_approval_id") else None
    worker["metadata"]["resume_allowed_tools"] = allowed_tools
    return {
        "command": command,
        "log_path": str(log_path),
        "pid": background_process_pid(process),
        "allowed_tools": allowed_tools,
    }


def handle_worker_failure_signal(
    config: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any],
    worker: dict[str, Any],
    failure_signal: WorkerFailureSignal,
    *,
    current_mode: str,
    live: bool,
    startup_recorded: bool = False,
) -> tuple[bool, bool]:
    """Apply a detected provider failure and report (handled, changed)."""
    failure_reason = failure_signal.reason
    if failure_signal.source == "codex_startup":
        if live:
            return False, False
        metadata = worker.get("metadata") or {}
        if not startup_recorded:
            note_startup_failure(metadata, failure_reason)
        reason = (f"{PREFLIGHT_PREFIX} CLI {metadata.get('codex_version', 'unknown')} "
                  f"{failure_reason} (model {metadata.get('codex_model') or 'default'})")
        worker.update(
            status="interrupted",
            last_error_kind="codex_startup",
            last_error=reason,
            last_event_at=utc_now(),
            last_evidence_ref=record_worker_evidence(
                config,
                worker,
                reason,
                failure_kind="codex_startup",
                failure_summary=reason,
                signal_source=failure_signal.source,
                provider_pause_authorized=failure_signal.provider_pause_authorized,
            ),
        )
        event_id = worker.get("queue_event_id")
        _return_codex_event_to_queue(config, state, event_id, reason)
        write_activity_log(config, {"type": "worker_dispatch_deferred", "provider": worker.get("provider"),
                                    "task_id": worker.get("task_id"), "worker_run_id": worker.get("run_id"),
                                    "queue_event_id": event_id, "message": reason})
        return True, True
    signal_source, authorized = normalize_signal_provenance(
        failure_signal.source,
        failure_signal.provider_pause_authorized,
    )
    failure = classify_worker_failure(
        config, worker, failure_reason, authorized=authorized
    )
    if live and failure.get("kind") not in {"auth", "quota_terminal", "capacity"}:
        return False, False

    prefix = "live worker failure" if live else "worker failure"
    transient = "" if live else f" transient={'yes' if failure.get('transient') else 'no'}"
    console_log(
        f"{prefix}: provider={worker.get('provider')} task={worker.get('task_id')} "
        f"kind={failure.get('label')}{transient} source={signal_source} reason={failure_reason}",
        quiet=SUPERVISOR_LOG_QUIET,
    )
    if maybe_rotate_antigravity_lane(
        config,
        state,
        provider_report,
        worker,
        failure,
        failure_reason,
        authorized=authorized,
        signal_source=signal_source,
    ):
        return True, True

    if live:
        terminate_worker_pid(worker.get("pid"))

    agent_id = str(worker.get("agent_id") or worker.get("provider") or "")
    if failure.get("kind") == "quota_terminal" and authorized and agent_id:
        pause_provider(
            state,
            agent_id,
            failure_reason,
            kind="quota",
            # A native rejected event supplies an authoritative reset. Other
            # textual hints retain the existing four-hour minimum.
            reset_seconds=None if infer_rejected_rate_limit_resume_at(failure_reason) is not None else 14400,
            identity=worker.get("identity"),
            worker_run_id=worker.get("run_id"),
            signal_source=signal_source,
            provider_pause_authorized=authorized,
        )
    if failure.get("kind") == "auth" and authorized and agent_id:
        pause_provider(
            state,
            agent_id,
            failure_reason,
            kind="auth",
            reset_seconds=None,
            identity=worker.get("identity"),
            worker_run_id=worker.get("run_id"),
            signal_source=signal_source,
            provider_pause_authorized=authorized,
        )
    if failure.get("kind") == "capacity" and current_mode == "coordination":
        reset_seconds = int(
            worker_retry_settings(config, worker.get("provider")).get("capacity_pause_seconds", 300)
        )
        if agent_id and authorized:
            pause_provider(
                state,
                agent_id,
                failure_reason,
                kind="capacity",
                reset_seconds=reset_seconds,
                worker_run_id=worker.get("run_id"),
                signal_source=signal_source,
                provider_pause_authorized=authorized,
            )
        finalize_terminal_worker_outcome(
            config,
            state,
            worker,
            failure_reason,
            authorized=authorized,
            signal_source=signal_source,
            failure=failure,
        )
        return True, True

    if is_transient_worker_failure(config, worker, failure_reason, authorized=authorized):
        handled, changed = maybe_trigger_retry_or_fallback(
            config,
            state,
            provider_report,
            worker,
            failure_reason,
            allow_provider_pause=authorized,
            authorized=authorized,
            signal_source=signal_source,
            failure=failure,
        )
        if handled:
            return True, changed

    if failure.get("kind") == "capacity" and authorized and agent_id:
        reset_seconds = int(
            worker_retry_settings(config, worker.get("provider")).get("capacity_pause_seconds", 300)
        )
        if reset_seconds > 0:
            pause_provider(
                state,
                agent_id,
                failure_reason,
                kind="capacity",
                reset_seconds=reset_seconds,
                worker_run_id=worker.get("run_id"),
                signal_source=signal_source,
                provider_pause_authorized=authorized,
            )

    reassigned_to = maybe_reassign_task_after_worker_failure(
        config,
        worker,
        failure_reason,
        terminal=True,
        state=state,
        provider_report=provider_report,
        authorized=authorized,
    )
    if reassigned_to:
        failure_kind, failure_summary = _worker_failure_label_and_summary(failure, failure_reason)
        evidence_ref = record_worker_evidence(
            config,
            worker,
            failure_reason,
            failure_kind=failure_kind,
            failure_summary=failure_summary,
            signal_source=signal_source,
            provider_pause_authorized=authorized,
        )
        _attach_run_evidence_ref_to_pauses(state, worker.get("run_id"), evidence_ref)
        worker["status"] = "reassigned"
        worker["reassigned_to"] = reassigned_to
        worker["last_error"] = failure_reason
        worker["last_error_kind"] = failure_kind
        worker["last_error_summary"] = failure_summary
        worker["last_evidence_ref"] = evidence_ref
        worker["last_event_at"] = utc_now()
        finalize_queue_event_record(config, state, worker, "completed")
        return True, True

    finalize_terminal_worker_outcome(
        config,
        state,
        worker,
        failure_reason,
        authorized=authorized,
        signal_source=signal_source,
        failure=failure,
    )
    return True, True


def finalize_exited_worker(
    config: dict[str, Any],
    state: dict[str, Any],
    worker: dict[str, Any],
    *,
    current_mode: str,
    task_status: str,
    expected_completion_statuses: set[str],
    now: datetime,
) -> bool:
    """Consume the outcome of a dead worker that has no provider failure."""
    if is_terminal_worker(worker) or worker.get("status") == "manual_pending":
        return False

    fresh_tasks = task_index_from_status(config, load_status(config))
    fresh_task = fresh_tasks.get(worker.get("task_id")) or {}
    requires_receipt = bool(((worker.get("request_snapshot") or {}).get("metadata") or {}).get("dispatch_role"))
    receipt = (fresh_task.get("worker_outcomes") or {}).get(worker.get("run_id"))
    if receipt and receipt.get("outcome") in {"advanced", "blocked", "progress"}:
        if receipt["outcome"] == "progress":
            consume_progress_outcome(
                config, worker, receipt, now=now, state=state, task=fresh_task, task_map=fresh_tasks
            )
        else:
            consume_worker_result(worker, receipt, completed_at=utc_now())
        finalize_queue_event_record(config, state, worker, "completed")
        clear_lane_failure(state, worker.get("agent_id") or worker.get("provider"))
        write_activity_log(config, {"type": "worker_completed", "task_id": worker.get("task_id"),
                                   "worker_run_id": worker["run_id"],
                                   "message": "Consumed committed attempt outcome: " + receipt["command"],
                                   "redispatch_after": worker.get("redispatch_after"),
                                   "progress_streak": worker.get("progress_streak")})
        return True

    if current_mode in {"planning", "coordination"}:
        undelivered = undelivered_declared_outputs(worker)
        if undelivered:
            finalize_terminal_worker_outcome(
                config,
                state,
                worker,
                "Worker exited without producing its declared output: "
                + ", ".join(undelivered[:3]),
            )
            return True
        worker["status"] = "completed"
        worker["last_event_at"] = utc_now()
        write_activity_log(
            config,
            {
                "type": "worker_completed",
                "provider": worker.get("provider"),
                "task_id": worker.get("task_id"),
                "message": f"{current_mode.title()} worker exited cleanly.",
                "worker_run_id": worker["run_id"],
                "session_url": worker.get("session_url"),
            },
        )
        finalize_queue_event_record(config, state, worker, "completed")
    elif task_status in expected_completion_statuses and not requires_receipt:
        worker["status"] = "completed"
        worker["last_event_at"] = utc_now()
        write_activity_log(
            config,
            {
                "type": "worker_completed",
                "provider": worker.get("provider"),
                "task_id": worker.get("task_id"),
                "message": f"Background worker process exited after advancing the task to `{task_status}`.",
                "worker_run_id": worker["run_id"],
                "pr_url": worker.get("pr_url"),
                "session_url": worker.get("session_url"),
            },
        )
        finalize_queue_event_record(config, state, worker, "completed")
    else:
        outcome = worker_reported_outcome(worker)
        if outcome and outcome.get("outcome") == "blocked" and apply_worker_reported_block(config, worker, outcome):
            worker["status"] = "completed"
            worker["last_event_at"] = utc_now()
            finalize_queue_event_record(config, state, worker, "completed")
            write_activity_log(
                config,
                {
                    "type": "worker_completed",
                    "provider": worker.get("provider"),
                    "task_id": worker.get("task_id"),
                    "message": "Supervisor persisted the worker's reported task blocker.",
                    "worker_run_id": worker["run_id"],
                },
            )
            return True
        if (outcome and outcome.get("outcome") in {"advanced", "progress"}
                and not (worker.get("request_snapshot", {}).get("metadata") or {}).get("dispatch_role")):
            if not consume_progress_outcome(
                config, worker, outcome, now=now, state=state, task=fresh_task, task_map=fresh_tasks
            ):
                return False
            finalize_queue_event_record(config, state, worker, "completed")
            write_activity_log(
                config,
                {
                    "type": "worker_progress_completed",
                    "provider": worker.get("provider"),
                    "task_id": worker.get("task_id"),
                    "message": "Worker reported progress; its completed attempt owns the redispatch cooldown.",
                    "worker_run_id": worker["run_id"],
                    "result_id": worker.get("consumed_result_id"),
                    "redispatch_after": worker.get("redispatch_after"),
                    "progress_streak": worker.get("progress_streak"),
                },
            )
            return True

        # The cached task snapshot can predate a worker's final status write.
        fresh_status = str(fresh_task.get("status") or "").lower()
        if not requires_receipt and fresh_status and fresh_status != task_status and fresh_status in expected_completion_statuses:
            worker["status"] = "completed"
            worker["last_event_at"] = utc_now()
            write_activity_log(
                config,
                {
                    "type": "worker_completed",
                    "provider": worker.get("provider"),
                    "task_id": worker.get("task_id"),
                    "message": (
                        f"Background worker process exited after advancing the task to `{fresh_status}` "
                        "(observed on fresh re-read; cached snapshot predated the worker's status write)."
                    ),
                    "worker_run_id": worker["run_id"],
                    "pr_url": worker.get("pr_url"),
                    "session_url": worker.get("session_url"),
                },
            )
            finalize_queue_event_record(config, state, worker, "completed")
        else:
            finalize_terminal_worker_outcome(
                config,
                state,
                worker,
                PREMATURE_EXIT_REASON,
                allow_provider_pause=True,
            )

    if worker.get("status") == "completed":
        clear_lane_failure(state, worker.get("agent_id") or worker.get("provider"))
    return True


def handle_worker_approval_state(
    config: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any],
    worker: dict[str, Any],
    *,
    pending: list[dict[str, Any]],
    resolved: list[dict[str, Any]],
    alive: bool,
) -> tuple[bool, bool]:
    """Advance approval state and report (stop_processing, changed)."""
    if pending:
        if not alive and not worker_supports_approval_resume(worker):
            worker["status"] = "failed"
            worker["deferred_action"] = None
            worker["deferred_tool_use"] = None
            worker["last_event_at"] = utc_now()
            worker["last_error"] = "Worker exited while waiting for approval."
            for approval in pending:
                approval_id = approval.get("approval_id")
                if not approval_id:
                    continue
                try:
                    resolve_approval(
                        config,
                        approval_id,
                        decision="deny",
                        note="Auto-denied because the worker exited before approval could be applied.",
                        remember=False,
                    )
                except KeyError:
                    pass
            write_activity_log(
                config,
                {
                    "type": "worker_failed",
                    "provider": worker.get("provider"),
                    "task_id": worker.get("task_id"),
                    "message": worker["last_error"],
                    "worker_run_id": worker["run_id"],
                },
            )
            finalize_queue_event_record(config, state, worker, "failed", worker["last_error"])
            return True, True

        approval = pending[0]
        next_status = "waiting_approval" if alive else "suspended_approval"
        if worker.get("status") == next_status:
            return True, False
        worker["status"] = next_status
        worker["deferred_action"] = approval.get("approval_id")
        worker["last_event_at"] = approval.get("created_at") or worker.get("last_event_at") or utc_now()
        write_activity_log(
            config,
            {
                "type": "worker_waiting_approval",
                "provider": worker.get("provider"),
                "task_id": worker.get("task_id"),
                "message": (
                    f"Worker suspended for approval {approval.get('approval_id')}"
                    if next_status == "suspended_approval"
                    else f"Worker waiting on approval {approval.get('approval_id')}"
                ),
                "worker_run_id": worker["run_id"],
                "approval_id": approval.get("approval_id"),
            },
        )
        if worker.get("queue_event_id"):
            queue_status(state, worker["queue_event_id"])["status"] = "manual_pending"
        return True, True

    changed = False
    if worker.get("status") in {"waiting_approval", "suspended_approval"} and resolved:
        latest = resolved[-1]
        if latest.get("approval_id") != worker.get("last_approval_id"):
            if latest.get("decision") == "allow" and not alive and worker_supports_approval_resume(worker):
                # The suspended attempt released its slot. Other work may now
                # occupy it, so do not consume this approval until a resumed
                # process can be admitted. Its exact approval/task binding stays
                # intact while it waits; this does not authorize another action.
                admission_state = {
                    **state,
                    "workers": {run_id: item for run_id, item in state.get("workers", {}).items()
                                if run_id != worker.get("run_id")},
                }
                snapshot = worker.get("request_snapshot") or {}
                admission = resource_admission_decision(
                    config, admission_state, snapshot.get("metadata") or worker.get("metadata"),
                    agent_id=worker.get("agent_id") or worker.get("provider"),
                )
                lane_paused = is_agent_dispatch_paused(
                    config, state, worker.get("agent_id") or worker.get("provider"),
                    provider_report=provider_report or {"providers": {}},
                )
                if not admission.allowed or lane_paused:
                    changed = worker.get("status") != "suspended_approval"
                    worker["status"] = "suspended_approval"
                    return True, changed
            worker["last_approval_id"] = latest.get("approval_id")
            # A live worker consumes the broker's approval itself. Launching a
            # second process can collide with its existing systemd unit and
            # replace the live worker's stdout path with a failed launch log.
            # Only an exited, resumable session needs a replacement process.
            if latest.get("decision") == "allow" and not alive and worker_supports_approval_resume(worker):
                resumed = resume_claude_worker(config, worker, provider_report, approval=latest)
                write_activity_log(
                    config,
                    {
                        "type": "worker_resumed",
                        "provider": worker.get("provider"),
                        "task_id": worker.get("task_id"),
                        "message": f"Resumed worker after approval {latest.get('approval_id')}",
                        "worker_run_id": worker["run_id"],
                        "approval_id": latest.get("approval_id"),
                        "command": resumed.get("command") if resumed else None,
                        "log_path": resumed.get("log_path") if resumed else None,
                        "allowed_tools": resumed.get("allowed_tools") if resumed else None,
                    },
                )
                changed = True
                if resumed:
                    return True, True
            # The broker denies this tool operation, not the entire live CLI
            # session. Keep its record so cleanup cannot remove an in-use
            # worktree while the worker chooses an authorized alternative.
            if latest.get("decision") == "deny" and not alive:
                worker["status"] = "failed"
                worker["last_event_at"] = utc_now()
                reason = latest.get("note") or "Worker approval denied."
                write_activity_log(
                    config,
                    {
                        "type": "worker_failed",
                        "provider": worker.get("provider"),
                        "task_id": worker.get("task_id"),
                        "message": reason,
                        "worker_run_id": worker["run_id"],
                        "approval_id": latest.get("approval_id"),
                    },
                )
                finalize_queue_event_record(config, state, worker, "failed", reason)
                return True, True
        changed = True

    current_status = worker.get("status")
    if current_status not in {"waiting_approval", "suspended_approval"}:
        return False, changed

    worker["deferred_action"] = None
    worker["deferred_tool_use"] = None
    if not resolved:
        worker["last_approval_id"] = None
    worker["last_event_at"] = utc_now()
    if alive:
        worker["status"] = "running"
    else:
        worker["status"] = "failed"
        worker["last_error"] = (
            "Approval state disappeared before the worker could resume."
            if current_status == "waiting_approval"
            else "Approval state disappeared before the suspended worker could resume."
        )
        write_activity_log(
            config,
            {
                "type": "worker_failed",
                "provider": worker.get("provider"),
                "task_id": worker.get("task_id"),
                "message": worker["last_error"],
                "worker_run_id": worker["run_id"],
            },
        )
        finalize_queue_event_record(config, state, worker, "failed", worker["last_error"])
    return False, True


def supersede_worker(
    config: dict[str, Any],
    state: dict[str, Any],
    worker: dict[str, Any],
    *,
    alive: bool,
    reason: str,
    console_reason: str,
) -> bool:
    """Supersede a worker unless its dispatch cooldown still protects it."""
    if alive and worker_in_dispatch_cooldown(
        worker,
        ready_dispatch_settings(config).get("dispatch_cooldown_seconds", 300),
    ):
        return False
    if alive:
        terminate_worker_pid(worker.get("pid"))
    worker["status"] = "superseded"
    worker["last_event_at"] = utc_now()
    worker["last_error"] = reason
    finalize_queue_event_record(config, state, worker, "completed", reason)
    write_activity_log(
        config,
        {
            "type": "worker_superseded",
            "provider": worker.get("provider"),
            "task_id": worker.get("task_id"),
            "message": reason,
            "worker_run_id": worker.get("run_id"),
        },
    )
    console_log(
        f"worker superseded{console_reason}: task={worker.get('task_id')} "
        f"provider={worker.get('provider')} run={worker.get('run_id')}",
        quiet=SUPERVISOR_LOG_QUIET,
    )
    return True


def poll_workers(
    config: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any] | None = None,
) -> bool:
    changed = False
    approval_state = load_approval_state(config)
    task_map = task_index_from_status(config, load_status(config))
    valid_queue_event_ids = set(state.get("queue", {}).get("events", {}))
    redispatch_statuses = redispatch_candidate_statuses(config)
    active_worker_statuses = set(ACTIVE_RUNTIME_STATUSES)
    pending_by_run: dict[str, list[dict[str, Any]]] = {}
    resolved_by_run: dict[str, list[dict[str, Any]]] = {}
    for item in approval_state.get("pending", []):
        run_id = item.get("worker_run_id")
        if run_id:
            pending_by_run.setdefault(run_id, []).append(item)
    for item in approval_state.get("history", []):
        run_id = item.get("worker_run_id")
        if run_id:
            resolved_by_run.setdefault(run_id, []).append(item)

    stall_after = float(config.get("supervisor", {}).get("stall_after_seconds", 300))
    now = datetime.now(timezone.utc)
    provider_report = load_provider_report(config) if provider_report is None else provider_report
    workers = state.setdefault("workers", {})
    codex_exits: dict[str, WorkerFailureSignal | None] = {}

    def pending_codex_exit(worker: dict[str, Any]) -> bool:
        # Backoff and fallback attempts already had their exits consumed.
        return (
            worker.get("mode") == "codex"
            and is_active_worker(worker)
            and worker.get("status") not in {"retry_backoff", "fallback"}
        )

    def observe_exit(run_id: str, worker: dict[str, Any]) -> bool:
        # A live PID can exit while another retry is being prepared. Only
        # cache confirmed exits, including those without a failure signal.
        if run_id in codex_exits:
            return True
        if pid_is_alive(worker.get("pid")):
            return False
        if pending_codex_exit(worker):
            signal = detect_worker_failure_signal(worker)
            codex_exits[run_id] = signal
            if signal and signal.source == "codex_startup":
                note_startup_failure(worker.get("metadata") or {}, signal.reason)
        return True

    # A retry can share a launch key with a different, now obsolete assignment.
    # Record its cooldown before any retry or cleanup, leaving queue ownership
    # to normal reconciliation. Reuse the exit observation only for this poll.
    for run_id, worker in workers.items():
        if pending_codex_exit(worker):
            observe_exit(run_id, worker)
    changed = retry_due_workers(config, state, provider_report, now) or changed
    worker_cpu_ticks = worker_process_tree_cpu_ticks(
        [int(worker["pid"]) for worker in workers.values() if str(worker.get("pid") or "").isdigit()]
    )
    for worker in state.get("workers", {}).values():
        if not isinstance(worker, dict) or not str(worker.get("pid") or "").isdigit():
            continue
        unit_usage = worker_unit_cpu_usage(worker)
        if unit_usage is not None:
            worker_cpu_ticks[int(worker["pid"])] = unit_usage
    for run_id, worker in list(workers.items()):
        previous_last_event_at = worker.get("last_event_at")
        task = task_map.get(worker.get("task_id"), {})
        # Finished attempts are immutable history. Their result was consumed
        # exactly once when they became terminal, so a later poll must not
        # reinterpret the same result file or refresh any timestamps.
        if is_terminal_worker(worker):
            continue
        if worker.get("queue_event_id") and worker.get("queue_event_id") not in valid_queue_event_ids:
            if worker.get("status") in {
                "running", "waiting_approval", "retry_backoff", "manual_pending", "stalled",
            } and observe_exit(run_id, worker):
                task_status = str(task_map.get(worker.get("task_id"), {}).get("status") or "").lower()
                workers.pop(run_id, None)
                write_activity_log(
                    config,
                    {
                        "type": "worker_reaped",
                        "provider": worker.get("provider"),
                        "task_id": worker.get("task_id"),
                        "message": (
                            "Dropped orphaned worker after its queue event disappeared; open tasks will be redispatched."
                            if task_status in {"todo", "in_progress", "review", "blocked"}
                            else "Dropped orphaned worker after its queue event disappeared."
                        ),
                        "worker_run_id": worker.get("run_id"),
                    },
                )
                changed = True
                continue
        update_from_log(config, worker)
        alive = not observe_exit(run_id, worker)
        last_event_advanced = bool(
            previous_last_event_at
            and worker.get("last_event_at")
            and worker.get("last_event_at") > previous_last_event_at
        )
        previous_process_activity_at = worker.get("last_process_activity_at")
        process_activity_advanced, process_activity_persisted = observe_worker_process_activity(
            worker,
            worker_cpu_ticks.get(int(worker["pid"])) if str(worker.get("pid") or "").isdigit() else None,
            now,
        )
        if (
            process_activity_advanced
            and not last_event_advanced
            and worker.get("_agy_retry_noise_detected")
        ):
            # agy floods /proc CPU accounting with retry-loop noise while a turn is
            # stuck in a repeated error_message cycle (see
            # _agy_stream_productive_event_count). This poll's update_from_log call
            # found concrete evidence of that noise -- the log actually gained new
            # bytes (mtime advanced) but produced no productive-count gain -- so a
            # bare CPU tick increase must not renew the effective stall clock or the
            # stalled->running recovery below, or an ordinary retry keeps an
            # error-only loop looking alive forever. A quiet-but-live agy worker
            # whose log received no new bytes at all this poll (no evidence of
            # retry noise) keeps its CPU-tick activity credit, same as any other
            # adapter's quiet child-command progress (e.g. a long test run).
            if previous_process_activity_at is None:
                worker.pop("last_process_activity_at", None)
            else:
                worker["last_process_activity_at"] = previous_process_activity_at
            process_activity_advanced = False
            process_activity_persisted = False
        changed = process_activity_persisted or changed
        current_mode = worker_runtime_mode(worker)
        task_status = str(task.get("status") or "").lower()
        expected_completion_statuses = worker_expected_completion_statuses(config, worker, task)
        assignment_moved = (
            worker.get("queue_event_id")
            and current_mode == "execution"
            and not worker_matches_current_assignment(config, worker, task_map)
        )
        priority_escalation = (
            alive
            and worker.get("queue_event_id")
            and current_mode == "execution"
            and worker.get("status") in active_worker_statuses
            and higher_priority_ready_task_exists(config, worker, task_map, state=state, active_statuses=active_worker_statuses)
        )
        supersede_reason = None
        console_reason = ""
        if assignment_moved and not (not alive and task_status in expected_completion_statuses):
            supersede_reason = "Worker superseded after task responsibility moved to another agent."
        elif priority_escalation:
            supersede_reason = "Worker superseded to prioritize higher-priority review work."
            console_reason = " for priority escalation"
        if supersede_reason:
            if worker.get("status") == "superseded":
                continue
            changed = supersede_worker(
                config,
                state,
                worker,
                alive=alive,
                reason=supersede_reason,
                console_reason=console_reason,
            ) or changed
            continue
        if not alive and worker.get("status") == "retry_backoff":
            # Release the exited attempt's slot even if its timer has not
            # elapsed or disk admission is still blocked. Leave live work alone.
            if task and _snapshot_contract_changed(worker.get("request_snapshot") or {}, task):
                changed = supersede_worker(
                    config, state, worker, alive=False, reason=TASK_CONTRACT_CHANGED, console_reason="",
                ) or changed
                continue
            # Approval reviews are owned by active_review, not a task role.
            # Keep the attempt until retry_due_workers or Chair reconciliation.
            review = (state.get("chair_review") or {}).get("active_review")
            if (isinstance(review, dict) and review.get("reason") == "approval_triage"
                    and review.get("queue_event_id") and review["queue_event_id"] == worker.get("queue_event_id")):
                continue
        if (
            not alive
            and worker.get("queue_event_id")
            and worker.get("status") in {"fallback", "manual_pending", "retry_backoff", "stalled", "waiting_approval", "suspended_approval"}
            and not worker_matches_current_assignment(config, worker, task_map)
        ):
            workers.pop(run_id, None)
            finalize_queue_event_record(
                config,
                state,
                worker,
                "completed",
                "Dropped stale worker after task ownership/review assignment moved to another agent.",
            )
            write_activity_log(
                config,
                {
                    "type": "worker_reaped",
                    "provider": worker.get("provider"),
                    "task_id": worker.get("task_id"),
                    "message": "Dropped stale worker after task responsibility moved to another agent.",
                    "worker_run_id": worker.get("run_id"),
                },
            )
            changed = True
            continue
        provider_info = (provider_report or {}).get("providers", {}).get(str(worker.get("provider") or ""), {})
        # Oscillation breaker: if the local CLI worker keeps transient-failing and
        # falling back to file_inbox while the health probe reports the provider
        # "recovered", the reap-drop-then-redispatch below spins forever (burning
        # quota, never completing). Cap the number of times we drop-and-redispatch
        # a given queue event; once capped, keep the file_inbox fallback in place so
        # the task can actually be delivered via the inbox path instead of looping.
        # Key on task_id (stable across redispatches) rather than queue_event_id,
        # which can be regenerated on each redispatch and would defeat the cap.
        _fallback_reap_key = str(worker.get("task_id") or worker.get("queue_event_id") or "")
        _fallback_reap_counts = _FALLBACK_REAP_COUNTS
        _fallback_reap_cap = int(
            (config.get("supervisor", {}) or {}).get("fallback_reap_redispatch_cap", 4)
        )
        _fallback_reap_seen = int(_fallback_reap_counts.get(_fallback_reap_key, 0)) if _fallback_reap_key else 0
        _fallback_reap_eligible = (
            not alive
            and worker.get("queue_event_id")
            and worker.get("status") == "manual_pending"
            and worker.get("mode") == "file_inbox"
            and worker_matches_current_assignment(config, worker, task_map)
            and task_status in redispatch_statuses
            and provider_info.get("auth_ready")
            and provider_info.get("local_cli_worker_supported")
        )
        if _fallback_reap_eligible and _fallback_reap_seen < _fallback_reap_cap:
            if _fallback_reap_key:
                _fallback_reap_counts[_fallback_reap_key] = _fallback_reap_seen + 1
            workers.pop(run_id, None)
            finalize_queue_event_record(
                config,
                state,
                worker,
                "completed",
                "Dropped inbox fallback after provider auth recovered; task will be redispatched automatically.",
            )
            write_activity_log(
                config,
                {
                    "type": "worker_reaped",
                    "provider": worker.get("provider"),
                    "task_id": worker.get("task_id"),
                    "message": "Dropped inbox fallback after provider auth recovered; task will be redispatched automatically.",
                    "worker_run_id": worker.get("run_id"),
                },
            )
            changed = True
            continue
        if _fallback_reap_eligible and _fallback_reap_seen >= _fallback_reap_cap:
            # Capped: stop dropping the fallback. Let the file_inbox delivery stand
            # so the task can complete via the inbox path, and stop the redispatch
            # storm. Log once per worker so the condition is visible.
            if not worker.get("fallback_reap_capped_logged"):
                worker["fallback_reap_capped_logged"] = True
                write_activity_log(
                    config,
                    {
                        "type": "worker_reaped",
                        "provider": worker.get("provider"),
                        "task_id": worker.get("task_id"),
                        "message": (
                            f"Fallback reap/redispatch oscillation capped at {_fallback_reap_cap}; "
                            "keeping file_inbox delivery to break the loop."
                        ),
                        "worker_run_id": worker.get("run_id"),
                    },
                )
            continue
        pending = pending_by_run.get(worker["run_id"], [])
        resolved = resolved_by_run.get(worker["run_id"], [])
        stop_processing, approval_changed = handle_worker_approval_state(
            config,
            state,
            provider_report,
            worker,
            pending=pending,
            resolved=resolved,
            alive=alive,
        )
        changed = approval_changed or changed
        if stop_processing:
            continue

        if alive:
            live_failure_signal = detect_worker_failure_signal(worker)
            if live_failure_signal:
                handled, failure_changed = handle_worker_failure_signal(
                    config,
                    state,
                    provider_report,
                    worker,
                    live_failure_signal,
                    current_mode=current_mode,
                    live=True,
                )
                changed = failure_changed or changed
                if handled:
                    continue
            if worker.get("status") == "stalled" and (last_event_advanced or process_activity_advanced):
                worker["status"] = "running"
                worker["last_event_at"] = worker.get("last_event_at") or utc_now()
                write_activity_log(
                    config,
                    {
                        "type": "worker_recovered",
                        "provider": worker.get("provider"),
                        "task_id": worker.get("task_id"),
                        "message": "Worker produced new output or local process activity after being marked stalled; status restored to running.",
                        "worker_run_id": worker["run_id"],
                    },
                )
                console_log(
                    f"worker recovered: task={worker.get('task_id')} provider={worker.get('provider')} run={worker.get('run_id')}",
                    quiet=SUPERVISOR_LOG_QUIET,
                )
                changed = True
                continue
            last_activity = worker_last_activity_at(worker)
            if last_activity:
                last_dt = datetime.fromisoformat(last_activity.replace("Z", "+00:00"))
                stalled_for_seconds = (now - last_dt).total_seconds()
                if worker.get("status") == "stalled" and stalled_for_seconds >= stall_after * 2:
                    terminate_worker_pid(worker.get("pid"))
                    reason = f"Worker remained stalled for {int(stalled_for_seconds)} seconds and was terminated for redispatch."
                    finalize_terminal_worker_outcome(config, state, worker, reason)
                    console_log(
                        f"worker terminated after extended stall: task={worker.get('task_id')} provider={worker.get('provider')} run={worker.get('run_id')}",
                        quiet=SUPERVISOR_LOG_QUIET,
                    )
                    changed = True
                    continue
                if (now - last_dt).total_seconds() >= stall_after and worker.get("status") != "stalled":
                    worker["status"] = "stalled"
                    write_activity_log(
                        config,
                        {
                            "type": "worker_stalled",
                            "provider": worker.get("provider"),
                            "task_id": worker.get("task_id"),
                            "message": f"Worker appears stalled after {int(stall_after)} seconds.",
                            "worker_run_id": worker["run_id"],
                        },
                    )
                    changed = True
            continue

        if worker.get("status") in {"retry_backoff", "fallback"}:
            continue

        observed = run_id in codex_exits
        failure_signal = codex_exits[run_id] if observed else detect_worker_failure_signal(worker)
        if failure_signal and worker.get("status") != "failed":
            handled, failure_changed = handle_worker_failure_signal(
                config,
                state,
                provider_report,
                worker,
                failure_signal,
                current_mode=current_mode,
                live=False,
                startup_recorded=observed,
            )
            changed = failure_changed or changed
            if handled:
                continue

        changed = finalize_exited_worker(
            config,
            state,
            worker,
            current_mode=current_mode,
            task_status=task_status,
            expected_completion_statuses=expected_completion_statuses,
            now=now,
        ) or changed
    return changed


def reconcile_queue_records(config: dict[str, Any], state: dict[str, Any]) -> bool:
    changed = False
    queue_events = state.get("queue", {}).get("events", {})
    if not queue_events:
        return False
    active_statuses = {str(value) for value in ready_dispatch_settings(config).get("active_worker_statuses", [])}
    for event_id, record in queue_events.items():
        workers = [worker for worker in state.get("workers", {}).values() if worker.get("queue_event_id") == event_id]
        if not workers:
            continue
        if any(worker.get("status") in active_statuses for worker in workers):
            continue
        latest = sorted(workers, key=lambda item: item.get("last_event_at") or "", reverse=True)[0]
        next_status = "failed" if any(worker.get("status") == "failed" for worker in workers) else "completed"
        if record.get("status") != next_status:
            record["status"] = next_status
            record["processed_at"] = latest.get("last_event_at") or utc_now()
            if next_status == "failed" and latest.get("last_error"):
                record["error"] = latest.get("last_error")
            changed = True
    return changed



def worker_in_dispatch_cooldown(
    worker: dict[str, Any],
    cooldown_seconds: int,
    *,
    now: datetime | None = None,
) -> bool:
    """Return True if the worker is within the dispatch cooldown window.

    Cooldown only protects *running* workers — stalled / fallback / etc.
    workers must remain recoverable via the normal supersede paths.

    Returns False when:
      - cooldown_seconds <= 0 (feature disabled)
      - worker.status is not "running"
      - run_id has no parseable timestamp (synthetic fixtures, legacy records)
      - dispatched_at is older than cooldown_seconds
    """
    if cooldown_seconds <= 0:
        return False
    if worker.get("status") != "running":
        return False
    dispatched_at = parse_worker_dispatched_at(worker.get("run_id"))
    if dispatched_at is None:
        return False
    if now is None:
        now = datetime.now(timezone.utc)
    return (now - dispatched_at).total_seconds() < cooldown_seconds


def outstanding_delivery_indexes(config: dict[str, Any], state: dict[str, Any]) -> tuple[set[str], set[tuple[str, str]], set[str]]:
    agents: set[str] = set()
    task_agents: set[tuple[str, str]] = set()
    event_keys: set[str] = set()
    queue_records = state.get("queue", {}).get("events", {})
    active_statuses = {str(value) for value in ready_dispatch_settings(config).get("active_worker_statuses", [])}
    active_event_ids = active_worker_queue_event_ids(state, active_statuses)
    for event in load_event_queue(config):
        event_id = str(event.get("event_id") or "")
        if not event_id:
            continue
        if event_id in active_event_ids:
            continue
        record = queue_records.get(event_id, {})
        if record.get("status") in {"completed", "failed"}:
            continue
        event_key = str(event.get("event_key") or "")
        if event_key:
            event_keys.add(event_key)
        agent_id = str(event.get("target_agent") or "")
        task_id = str(event.get("task_id") or "")
        if agent_id:
            agents.add(agent_id)
        if task_id and agent_id:
            task_agents.add((task_id, agent_id))
    return agents, task_agents, event_keys


def outstanding_delivery_agent_counts(config: dict[str, Any], state: dict[str, Any]) -> dict[str, int]:
    counts: dict[str, int] = {}
    queue_records = state.get("queue", {}).get("events", {})
    active_statuses = {str(value) for value in ready_dispatch_settings(config).get("active_worker_statuses", [])}
    active_event_ids = active_worker_queue_event_ids(state, active_statuses)
    for event in load_event_queue(config):
        event_id = str(event.get("event_id") or "")
        if not event_id:
            continue
        if event_id in active_event_ids:
            continue
        record = queue_records.get(event_id, {})
        if record.get("status") in {"completed", "failed"}:
            continue
        agent_id = str(event.get("target_agent") or "")
        if agent_id:
            counts[agent_id] = counts.get(agent_id, 0) + 1
    return counts


def finalize_queue_event_record(config: dict[str, Any], state: dict[str, Any], worker: dict[str, Any], status: str, error: str | None = None) -> None:
    queue_event_id = worker.get("queue_event_id")
    if not queue_event_id:
        return
    active_statuses = {str(value) for value in ready_dispatch_settings(config).get("active_worker_statuses", [])}
    for item in state.get("workers", {}).values():
        if item.get("run_id") == worker.get("run_id"):
            continue
        if item.get("queue_event_id") == queue_event_id and item.get("status") in active_statuses:
            return
    record = queue_status(state, queue_event_id)
    record["status"] = status
    record["processed_at"] = utc_now()
    if error:
        record["error"] = error
    else:
        record.pop("error", None)



def prune_event_queue(config: dict[str, Any], state: dict[str, Any]) -> bool:
    task_map = task_index_from_status(config, load_status(config))
    active_statuses = {str(value) for value in ready_dispatch_settings(config).get("active_worker_statuses", [])}
    redispatch_statuses = redispatch_candidate_statuses(config)
    queue_events = state.setdefault("queue", {}).setdefault("events", {})
    referenced_event_ids = outstanding_queue_event_references(state)

    def prune_loaded_queue(
        events: list[dict[str, Any]],
    ) -> tuple[list[dict[str, Any]], bool]:
        if not events:
            return events, False
        kept: list[dict[str, Any]] = []
        kept_ids: set[str] = set()
        changed = False

        for event in events:
            event_id = event.get("event_id")
            if not event_id:
                changed = True
                continue

            record = queue_events.get(event_id, {})
            related_workers = [
                worker
                for worker in state.get("workers", {}).values()
                if worker.get("queue_event_id") == event_id
            ]
            has_active_worker = any(
                worker.get("status") in active_statuses
                for worker in related_workers
            )
            # "Still needed" is not the same as "a worker is still running".
            still_needed = has_active_worker or event_id in referenced_event_ids
            skip_message = stale_dispatch_skip_message(config, event, task_map)

            # A deferred Chair event without its active_review reference
            # must also stop reserving the lane before the next selection.
            if not still_needed and (skip_message or str(event.get("reason") or "").startswith("chair_review:")):
                completed = queue_status(state, event_id)
                completed["status"] = "completed"
                completed["processed_at"] = completed.get("processed_at") or utc_now()
                completed["skip_reason"] = "stale_dispatch_event"
                changed = True
                continue

            if not related_workers and record.get("status") in {
                "started",
                "manual_pending",
                "retry_backoff",
                "stalled",
            }:
                record["status"] = "queued"
                record.pop("processed_at", None)
                record.pop("error", None)
                changed = True
                kept.append(event)
                kept_ids.add(event_id)
                continue

            current_task = task_map.get(str(event.get("task_id") or ""))
            current_status = (
                str(current_task.get("status") or "").lower()
                if current_task
                else ""
            )

            if (
                record.get("status") == "failed"
                and not still_needed
                and current_status in redispatch_statuses
            ):
                changed = True
                continue

            if (
                record.get("status") in {"completed", "failed"}
                and not still_needed
            ):
                changed = True
                continue

            kept.append(event)
            kept_ids.add(event_id)

        if changed:
            state["queue"]["events"] = {
                event_id: record
                for event_id, record in queue_events.items()
                if event_id in kept_ids
            }
        return kept, changed

    return queue_repository(config).update(prune_loaded_queue)


def agent_dispatch_loads(
    config: dict[str, Any],
    state: dict[str, Any],
    active_statuses: set[str],
) -> dict[str, list[int]]:
    loads: dict[str, list[int]] = {}

    for worker in state.get("workers", {}).values():
        if worker.get("status") not in active_statuses:
            continue
        reason = str(worker.get("request_snapshot", {}).get("reason") or "")
        priority = dispatch_reason_priority(reason)
        if priority is None:
            continue
        agent_name = display_name_for(config, str(worker.get("agent_id") or ""))
        if not agent_name:
            continue
        loads.setdefault(agent_name, []).append(priority)

    queue_records = state.get("queue", {}).get("events", {})
    active_event_ids = active_worker_queue_event_ids(state, active_statuses)
    for event in load_event_queue(config):
        event_id = str(event.get("event_id") or "")
        if not event_id:
            continue
        if event_id in active_event_ids:
            continue
        record = queue_records.get(event_id, {})
        if record.get("status") in {"completed", "failed"}:
            continue
        reason = str(event.get("reason") or "")
        priority = dispatch_reason_priority(reason)
        if priority is None:
            continue
        agent_name = str(event.get("target_display_name") or display_name_for(config, str(event.get("target_agent") or "")))
        if not agent_name:
            continue
        loads.setdefault(agent_name, []).append(priority)

    return loads


def higher_priority_ready_task_exists(
    config: dict[str, Any],
    worker: dict[str, Any],
    task_map: dict[str, dict[str, Any]],
    *,
    state: dict[str, Any] | None = None,
    active_statuses: set[str] | None = None,
) -> bool:
    current_priority = dispatch_reason_priority(worker.get("request_snapshot", {}).get("reason"))
    if current_priority is None:
        return False

    agent_id = normalize_agent_id(str(worker.get("agent_id") or worker.get("provider") or ""))
    agent_name = display_name_for(config, agent_id)
    current_task_id = str(worker.get("task_id") or "")
    # A review takes the next free slot. Killing an owner between push
    # and handoff loses the review request. Read the live task because
    # the owner may have started from todo since the dispatch snapshot.
    current_task = task_map.get(current_task_id) or {}
    if worker.get("status") == "running" and current_task.get("status") == "in_progress":
        return False
    settings = ready_dispatch_settings(config)
    policy = ReadyDispatchPolicy.from_config(config)
    active_task_agents: set[tuple[str, str]] = set()
    pending_task_agents: set[tuple[str, str]] = set()
    if state is not None:
        normalized_active_statuses = active_statuses or {
            str(value) for value in settings.get("active_worker_statuses", [])
        }
        active_agent_counts = active_worker_agent_counts(state, normalized_active_statuses)
        try:
            pending_agent_counts = outstanding_delivery_agent_counts(config, state)
            _pending_agents, pending_task_agents, _pending_event_keys = outstanding_delivery_indexes(config, state)
        except (KeyError, OSError):
            pending_agent_counts = {}
            pending_task_agents = set()
        lane_capacity = max_tasks_per_agent_for_lane(settings, agent_id)
        lane_load = active_agent_counts.get(agent_id, 0) + pending_agent_counts.get(agent_id, 0)
        if lane_load < lane_capacity:
            return False
        _active_agents, active_task_agents = active_worker_indexes(state, normalized_active_statuses)

    occupied = {tid for tid, _ in active_task_agents | pending_task_agents}
    for task_id, task in task_map.items():
        if task_id == current_task_id or task_id in occupied:
            continue
        decision = resolve_domain_dispatch_target(task, task_map, policy)
        if decision is None or decision.target_agent != agent_name:
            continue
        candidate_priority = dispatch_reason_priority(decision.reason.value)
        candidate_reason = decision.reason.value
        if candidate_priority is None or candidate_priority >= current_priority:
            continue
        if not task_is_dispatch_eligible_for_agent(task, agent_name):
            continue
        if state is not None and redispatch_is_deferred(
            state.get("workers", {}), task_id, agent_name, config=config, task=task, tasks_by_id=task_map
        ):
            continue
        if state is not None and task_waiting_on_chair_reassignment(
            state,
            task,
            reason=candidate_reason,
            target_agent=agent_name,
        ):
            continue
        if candidate_priority < current_priority:
            return True

    return False


def worker_matches_current_assignment(
    config: dict[str, Any],
    worker: dict[str, Any],
    task_map: dict[str, dict[str, Any]],
) -> bool:
    task_id = str(worker.get("task_id") or "")
    task = task_map.get(task_id)
    if not task:
        return False
    agent_name = display_name_for(config, str(worker.get("agent_id") or ""))
    agent_ids = {
        normalize_agent_id(str(worker.get("agent_id") or "")),
        normalize_agent_id(str(worker.get("provider") or "")),
        normalize_agent_id(agent_name),
    }
    agent_ids.discard("")
    decision = resolve_domain_dispatch_target(task, task_map, ReadyDispatchPolicy.from_config(config))
    return decision is not None and normalize_agent_id(decision.target_agent) in agent_ids


# Staleness is only defined for task-bound dispatch events: the check asks
# whether a task's current dispatch decision still matches the one that was
# queued. Coordination events (chair review, and anything else enqueued with
# task_id=None) have no such decision, so they must never be judged here —
# current_dispatch_event_key would return None for every one of them and mark
# them stale forever. Derive the set from the domain enum rather than repeating
# the literals: the hand-maintained set this replaces had already silently lost
# acceptance_ready_dispatch, and when it was dropped entirely every chair review
# event became "stale" and the control plane spun on chair_review_lost_queue_event.
TASK_DISPATCH_REASONS = frozenset(reason.value for reason in DomainDispatchReason)


def orphaned_queue_event_skip_message(
    event: dict[str, Any],
    task_map: dict[str, dict[str, Any]],
) -> str | None:
    """Retire a queued event whose task the board does not have.

    The staleness rules below only run for reasons in TASK_DISPATCH_REASONS,
    so an event queued by any other path -- a planning baton dispatch, for
    instance -- had no expiry at all. `reconcile_queue_records` does not reach
    it either: that one starts from the event's workers, and an event that
    never admitted a worker has none.

    `evt-20260913T145733Z-0f405329` was one. A planning-round dispatch to the
    Copilot lane, naming task `PLANNING-PHASE1-COPILOT`, which is a worker-run
    label rather than a board task. Its lane had no capacity, so it was
    deferred with `waiting_capacity` and re-queued on every tick, and it was
    still being retried four days later, long after that planning round ended
    and the supervisor had moved to execution mode.

    The grace period is the same concession made for dispatch pauses: an event
    is queued before the board file is rewritten, so a genuinely new task can
    be missing for a tick.
    """
    task_id = str(event.get("task_id") or "").strip()
    if not task_id or task_id in task_map:
        return None
    created_at = parse_runtime_timestamp(str(event.get("created_at") or ""))
    if created_at is None:
        return None
    age = (datetime.now(timezone.utc) - created_at).total_seconds()
    if age < ORPHANED_RECORD_GRACE_SECONDS:
        return None
    return (
        f"Skipped stale queued event for {task_id}: the board has no such task, "
        f"and the event has been waiting since {event.get('created_at')}."
    )


def stale_dispatch_skip_message(config: dict[str, Any], event: dict[str, Any], task_map: dict[str, dict[str, Any]]) -> str | None:
    reason = str(event.get("reason") or "")
    if reason not in TASK_DISPATCH_REASONS:
        return orphaned_queue_event_skip_message(event, task_map)

    expected_key = current_dispatch_event_key(config, event, task_map)
    task_id = str(event.get("task_id") or "unknown task")
    if expected_key is None:
        return f"Skipped stale queued wake event for {task_id}: task is no longer eligible for {reason}."

    queued_key = str(event.get("event_key") or "")
    if queued_key and queued_key != expected_key:
        return f"Skipped stale queued wake event for {task_id}: task state changed after the wake-up was queued."

    # The key can stay identical across two board edits in the same second.
    if _snapshot_contract_changed(event, task_map[task_id]):
        return f"Skipped stale queued wake event for {task_id}: task execution contract changed."

    return None


def chair_review_output_paths(config: dict[str, Any], agent_name: str) -> tuple[Path, Path]:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    slug = normalize_agent_id(agent_name) or "chair"
    review_dir = chair_review_dir(config)
    return review_dir / f"{stamp}-{slug}.md", review_dir / f"{stamp}-{slug}.json"


def dependency_ready_blocked_task_records(
    config: dict[str, Any],
    status: dict[str, Any] | None,
    *,
    limit: int | None = 8,
    include_held: bool = False,
) -> list[dict[str, Any]]:
    if not isinstance(status, dict):
        return []
    settings = ready_dispatch_settings(config)
    dependency_done_statuses = {str(value).lower() for value in settings.get("dependency_done_statuses", ["done"])}
    task_map = task_index_from_status(config, status)
    records: list[dict[str, Any]] = []
    for task in status.get("tasks", []) or []:
        if not isinstance(task, dict):
            continue
        task_id = str(task.get("id") or "").strip()
        if not task_id or str(task.get("status") or "").lower() != "blocked":
            continue
        if not dependencies_satisfied(task, task_map, dependency_done_statuses):
            continue
        action, helper_task_id = blocked_task_triage_action(status, task)
        if action == "wait_for_unblock_task" or (action == "wait_for_parent_resolution" and not include_held):
            continue
        records.append(
            {
                "task_id": task_id,
                "task": task,
                "owner": str(task.get("owner") or "").strip(),
                "reviewer": str(task.get("reviewer") or "").strip(),
                "kind": blocked_task_triage_kind(task),
                "action": action,
                "helper_task_id": helper_task_id,
                "next": brief_reason_text(task.get("next"), max_length=220),
                "candidate_ci_recovery": candidate_ci_recovery_context(status, task),
                "merged_acceptance_resume": merged_acceptance_resume_context(status, task),
            }
        )
    records.sort(key=lambda item: (
        item["action"] == "wait_for_parent_resolution",
        task_phase_priority(item["task"], task_map, dependency_done_statuses),
    ))
    return records[:limit]


def candidate_ci_recovery_context(status: dict[str, Any], task: dict[str, Any]) -> dict[str, Any] | None:
    """Structural eligibility for the explicit Chair CI-recovery resume.

    Only exposes the option; the Chair decides whether CI is the sole
    remaining blocker, and the Supervisor re-verifies GitHub at apply time.
    """
    if task.get("external_gate") or blocked_task_holds_delivery(task):
        return None
    identity = candidate_ci_recovery_identity(task)
    if identity is None:
        return None
    blockers = status.get("blockers")
    if not candidate_ci_blockers_recoverable(blockers, task, identity):
        return None
    fingerprint, open_count = open_blocker_fingerprint(blockers, str(task.get("id") or ""))
    return {**identity, "blocker_fingerprint": fingerprint, "open_blockers": open_count}


def has_explicit_candidate_ci_resume(payload: dict[str, Any], record: dict[str, Any]) -> bool:
    """The Chair chose the explicit CI-recovery route for this task.

    Presence of the decision, not proof it is still valid: a stale decision
    (blocker set, generation, PR or dependencies changed since the Chair
    snapshot) is rejected at apply time and the task simply stays blocked.
    It must never fall back to a synthesized or required unblock helper.
    """
    return any(
        isinstance(action, dict)
        and action.get("task_id") == record.get("task_id")
        and action.get("action") == "resume_parent_task"
        and action.get("resume_basis") == CANDIDATE_CI_RECOVERED
        for action in payload.get("task_actions", []) or []
    )


def has_explicit_merged_acceptance_resume(payload: dict[str, Any], record: dict[str, Any]) -> bool:
    """The Chair chose the explicit merged-acceptance route for this task.

    Explicit intent only, like has_explicit_candidate_ci_resume: fresh
    eligibility is not re-checked here. A stale decision (second blocker,
    merge/CI/review drift, evidence already recorded) is rejected by the
    apply-time gateway with no residue and the task stays blocked; it must
    never fall back to a synthesized or required unblock helper.
    """
    return any(
        isinstance(action, dict)
        and action.get("task_id") == record.get("task_id")
        and action.get("action") == "resume_parent_task"
        and action.get("resume_basis") == MERGED_RUNTIME_ACCEPTANCE_READY
        for action in payload.get("task_actions", []) or []
    )


def has_explicit_parent_resume(payload: dict[str, Any], record: dict[str, Any]) -> bool:
    return has_explicit_candidate_ci_resume(payload, record) or has_explicit_merged_acceptance_resume(payload, record)


CHAIR_BLOCKED_TASK_WINDOW = 8
# Bounded admission past the window: at most this many recovery-ready records
# are appended per review. Any Chair action on one (resume, or a helper) takes
# it out of the dependency-ready set, so the next ones rotate in.
CHAIR_CI_RECOVERY_RESERVE = 2


def candidate_ci_recovery_ready(record: dict[str, Any]) -> bool:
    """Require a recoverable blocker set and verified own-workflow CI evidence."""
    recovery = record.get("candidate_ci_recovery")
    task = record.get("task") or {}
    return (
        isinstance(recovery, dict)
        and str(task.get("ci_status") or "").lower() == "success"
        and task.get("ci_sha") == recovery["candidate_sha"]
        and task.get("ci_recovery_generation") == recovery["candidate_generation"]
    )


# Exact protocol token a Chair/operator writes to request the explicit route.
# It only orders admission into the bounded reserve; eligibility and any
# resume still come from the structural R1-R4 checks, never from this text.
CANDIDATE_CI_RECOVERY_REQUEST_PATTERN = re.compile(r"(?<![\w-])resume_basis\s*=\s*candidate_ci_recovered(?![\w-])")


def candidate_ci_recovery_requested(record: dict[str, Any]) -> bool:
    task = record.get("task") or {}
    return bool(CANDIDATE_CI_RECOVERY_REQUEST_PATTERN.search(str(task.get("next") or "")))


def merged_acceptance_resume_ready(record: dict[str, Any]) -> bool:
    """Structurally explicit-positive: the record carries an eligible
    merged-acceptance context (reviewed, same-SHA green, merged, outstanding
    required keys, no live acceptance request or open helper, exactly one
    open blocker, no external gate or release hold). No free text is inspected."""
    return isinstance(record.get("merged_acceptance_resume"), dict)


def chair_blocked_task_selection(
    config: dict[str, Any],
    status: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    """The one bounded blocked-task list the Chair prompt, context validation,
    stale mixed-batch check and reassignment synthesis share.

    Every caller gets the same set from the same arguments: no path chooses
    its own held view, so whatever the prompt lists as an explicit route is
    exactly what validation, deferral and synthesis admit. Held records
    (wait_for_parent_resolution) are kept for tracking, sorted after
    actionable ones, and never require or synthesize an action.

    Keeps the held/phase-sorted window unchanged, then appends, in their
    original relative order, at most CHAIR_CI_RECOVERY_RESERVE out-of-window
    records that are ready for an explicit Supervisor resume (candidate CI
    recovery or merged acceptance), so a fixed window cannot starve them while
    the batch stays bounded. Ready CI records that are also explicitly
    requested take the reserve first, so earlier green records that
    legitimately stay blocked cannot hold it forever; the remaining slots
    alternate between CI-ready and merged-ready records so neither route can
    starve the other.

    A merged-ready record is admitted even when an older completed helper
    holds it at wait_for_parent_resolution: the merged gateway never resumes
    through that helper (and refuses an unfinished one), so only the explicit
    merged route is exposed, with the helper history left as it is.
    """
    records = dependency_ready_blocked_task_records(config, status, limit=None, include_held=True)
    window = records[:CHAIR_BLOCKED_TASK_WINDOW]
    beyond = list(enumerate(records))[CHAIR_BLOCKED_TASK_WINDOW:]
    ci_ready = [item for item in beyond if candidate_ci_recovery_ready(item[1])]
    merged_ready = [item for item in beyond if merged_acceptance_resume_ready(item[1])]
    prioritized = [item for item in ci_ready if candidate_ci_recovery_requested(item[1])]
    unrequested = [item for item in ci_ready if not candidate_ci_recovery_requested(item[1])]
    for position in range(max(len(unrequested), len(merged_ready))):
        prioritized += unrequested[position:position + 1] + merged_ready[position:position + 1]
    admitted = sorted(prioritized[:CHAIR_CI_RECOVERY_RESERVE], key=lambda item: item[0])
    return window + [record for _, record in admitted]


# A reasoned deferral must name exactly one task and say why, e.g.
# "HELD-UNBLOCK: needs original human triage; no nested helper permitted".
# The separator is an ASCII or full-width (U+FF1A) colon, as Chairs write in Chinese.
CHAIR_DEFERRAL_ENTRY_PATTERN = re.compile(r"\s*([A-Z][A-Z0-9]+(?:-[A-Z0-9]+)+)\s*[:：]\s*(\S.*?)\s*", re.DOTALL)
CHAIR_DEFERRAL_MIN_REASON_CHARS = 24
# A short milestone label such as "PD-4" (letters plus a one- or two-digit
# number) is not a task id; any other id-shaped token in a reason still names
# another task and disqualifies the deferral.
CHAIR_DEFERRAL_LABEL_PATTERN = re.compile(r"[A-Z]+-\d{1,2}")


def chair_unblock_recursion_guarded(
    config: dict[str, Any] | None,
    task: dict[str, Any],
    task_map: dict[str, dict[str, Any]],
) -> bool:
    """True when create_unblock_task can never materialize for this task: the
    recursion guard escalates a governance artifact (or a deep lineage)
    instead of generating a nested helper."""
    max_depth = int(chair_review_settings(config or {}).get("max_unblock_lineage_depth", 1))
    return is_governance_artifact(task) or governance_lineage_depth(task, task_map) >= max_depth


def chair_reasoned_deferral_task_ids(
    config: dict[str, Any] | None,
    payload: dict[str, Any],
    records: list[dict[str, Any]],
    status: dict[str, Any] | None,
) -> set[str]:
    """Selected blocked records the Chair explicitly and specifically deferred.

    Not a generic missing-action waiver. A blocked_by entry must be exactly
    "TASK-ID: reason" with a specific reason, for a listed record whose
    expected route is create_unblock_task and that has no action of its own,
    and the record must be either
    - a governance artifact the recursion guard would refuse a helper for, or
    - a record whose default helper the creator would refuse because its
      stable ID is already reserved (archived or still on the board), or
    - any other record, but only inside a mixed recovery batch: the same
      payload carries an explicit candidate CI recovery or merged-acceptance
      resume that matches a selected record's current context exactly.
    Such a deferral leaves the record untouched instead of rejecting the
    review or synthesizing a helper. Outside a mixed batch, ordinary records
    keep the existing helper route.
    """
    if not isinstance(status, dict):
        return set()
    task_map = task_index_from_status(config or {}, status)
    action_index = chair_task_action_index(payload)
    recovery_targets = {
        str(record.get("task_id") or "")
        for record in chair_blocked_task_selection(config or {}, status)
        if matching_explicit_parent_resume(payload, record)
    }
    guarded = {
        str(record.get("task_id") or ""): record
        for record in records
        if record.get("action") == "create_unblock_task"
        and str(record.get("task_id") or "") not in action_index
        and str(record.get("task_id") or "") not in recovery_targets
        and (
            recovery_targets
            or chair_unblock_recursion_guarded(config, record.get("task") or {}, task_map)
            or chair_unblock_helper_reserved(
                status, task_map, str(record.get("task_id") or ""), str(record.get("kind") or "")
            )
        )
    }
    return chair_deferral_entry_task_ids(payload) & set(guarded)


def chair_deferral_entry_task_ids(payload: dict[str, Any]) -> set[str]:
    """Task ids named by well-formed "TASK-ID: specific reason" (or full-width "TASK-ID：") blocked_by entries."""
    named: set[str] = set()
    for entry in payload.get("blocked_by") or []:
        match = CHAIR_DEFERRAL_ENTRY_PATTERN.fullmatch(entry) if isinstance(entry, str) else None
        if match is None:
            continue
        reason = match.group(2)
        names_other_task = any(
            not CHAIR_DEFERRAL_LABEL_PATTERN.fullmatch(token) for token in TASK_ID_MENTION_PATTERN.findall(reason)
        )
        if len(reason) < CHAIR_DEFERRAL_MIN_REASON_CHARS or names_other_task:
            continue
        named.add(match.group(1))
    return named


def stale_mixed_recovery_deferrals(
    config: dict[str, Any] | None,
    payload: dict[str, Any],
    status: dict[str, Any] | None,
) -> list[str]:
    """Deferred task ids of a mixed batch whose explicit recovery is stale.

    A mixed batch pairs an explicit candidate_ci_recovered or
    merged_runtime_acceptance_ready resume with reasoned deferrals. If any
    explicit resume no longer matches a selected record's current context
    (new blocker, fingerprint/generation/PR/merge/owner/reviewer/required-key
    drift, dependency not done...), the batch's premise is gone: the whole
    review is refused before any GitHub read or board write, and nothing is
    synthesized for its deferred records. Ordinary batches are unaffected.
    """
    if not isinstance(payload, dict) or not isinstance(status, dict):
        return []
    explicit = {
        str(action.get("task_id") or "")
        for action in payload.get("task_actions", []) or []
        if isinstance(action, dict)
        and action.get("action") == "resume_parent_task"
        and action.get("resume_basis") in {CANDIDATE_CI_RECOVERED, MERGED_RUNTIME_ACCEPTANCE_READY}
    }
    if not explicit:
        return []
    named = chair_deferral_entry_task_ids(payload)
    if not named:
        return []
    selection = chair_blocked_task_selection(config or {}, status)
    matched = {str(record.get("task_id") or "") for record in selection if matching_explicit_parent_resume(payload, record)}
    if explicit <= matched:
        return []
    selected = {str(record.get("task_id") or "") for record in selection}
    return sorted(named & selected)


def matching_candidate_ci_resume(payload: dict[str, Any], record: dict[str, Any]) -> bool:
    """The payload carries an explicit CI recovery for this record that matches
    its current recovery context exactly (apply still re-verifies everything)."""
    recovery = record.get("candidate_ci_recovery")
    if not isinstance(recovery, dict):
        return False
    return any(
        isinstance(action, dict)
        and action.get("task_id") == record.get("task_id")
        and action.get("action") == "resume_parent_task"
        and action.get("resume_basis") == CANDIDATE_CI_RECOVERED
        and all(action.get(key) == recovery[key] for key in
                ("candidate_sha", "candidate_generation", "pr_url", "blocker_fingerprint"))
        for action in payload.get("task_actions", []) or []
    )


def matching_merged_acceptance_resume(payload: dict[str, Any], record: dict[str, Any]) -> bool:
    """The payload carries an explicit merged-acceptance resume for this record
    whose full observed snapshot (the nine observation fields) matches its
    current merged context exactly; the gateway still re-reads under lock."""
    merged = record.get("merged_acceptance_resume")
    if not isinstance(merged, dict):
        return False
    return any(
        isinstance(action, dict)
        and action.get("task_id") == record.get("task_id")
        and action.get("action") == "resume_parent_task"
        and action.get("resume_basis") == MERGED_RUNTIME_ACCEPTANCE_READY
        and action.get("resume_status") == "acceptance"
        and all(key in MERGED_ACCEPTANCE_RESUME_ACTION_KEYS for key in action)
        and merged_acceptance_observation_matches(merged, action)
        for action in payload.get("task_actions", []) or []
    )


def matching_explicit_parent_resume(payload: dict[str, Any], record: dict[str, Any]) -> bool:
    return matching_candidate_ci_resume(payload, record) or matching_merged_acceptance_resume(payload, record)


def reassignment_followup_task_records(
    config: dict[str, Any],
    payload: dict[str, Any],
    status: dict[str, Any] | None,
) -> list[dict[str, Any]]:
    if not isinstance(payload, dict) or not isinstance(status, dict):
        return []
    mentioned_task_ids: list[str] = []
    seen_task_ids: set[str] = set()
    for entry in [*(payload.get("blocked_by") or []), *(payload.get("recommended_focus") or [])]:
        if not isinstance(entry, str):
            continue
        for task_id in TASK_ID_MENTION_PATTERN.findall(entry):
            if task_id in seen_task_ids:
                continue
            seen_task_ids.add(task_id)
            mentioned_task_ids.append(task_id)
    if not mentioned_task_ids:
        return []
    ready_blocked = {
        str(item.get("task_id") or "").strip(): item
        for item in chair_blocked_task_selection(config, status)
        if str(item.get("task_id") or "").strip()
    }
    return [
        ready_blocked[task_id]
        for task_id in mentioned_task_ids
        if task_id in ready_blocked and str(ready_blocked[task_id].get("action") or "").strip() in {
            "create_unblock_task",
            "resume_parent_task",
        }
    ]


# The briefing lists at most this many pending approvals. approval_triage is
# held to exactly the approvals it was shown (see chair_briefed_approval_ids);
# the rest wait for the next round.
CHAIR_BRIEFED_APPROVAL_LIMIT = 6


def chair_briefed_approval_ids(approval_state: dict[str, Any]) -> list[str]:
    """The approval ids a chair briefing built from approval_state lists.

    Validation used to demand every approval pending when the packet came back,
    while the briefing listed only the first six pending at dispatch. With seven
    pending, or one more arriving during a 2-3 minute review, no chair output
    could pass: on 2026-12-08 Claude2 and Claude each produced a correct packet
    for the approvals they were shown and both were thrown away, and a six-hour
    failure cooldown left seven approvals unanswered.
    """
    return [
        approval_id
        for approval_id in (
            str(item.get("approval_id") or "").strip()
            for item in pending_approval_items(approval_state)[:CHAIR_BRIEFED_APPROVAL_LIMIT]
        )
        if approval_id
    ]


def _chair_review_summary_lines(
    config: dict[str, Any],
    approval_state: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any] | None = None,
    status: dict[str, Any] | None = None,
) -> tuple[list[str], list[str], list[str], list[str], list[str], list[str]]:
    approval_lines: list[str] = []
    for item in pending_approval_items(approval_state)[:CHAIR_BRIEFED_APPROVAL_LIMIT]:
        tool_input = item.get("tool_input") if isinstance(item.get("tool_input"), dict) else {}
        description = tool_input.get("description") or item.get("suggested_rule") or ""
        description_text = f" description={brief_reason_text(description, max_length=120)}" if description else ""
        approval_lines.append(
            f"- {item.get('approval_id')}: task={item.get('task_id') or '-'} tool={item.get('tool_name') or '-'} risk={item.get('risk_class') or '-'}{description_text}"
        )
    if not approval_lines:
        approval_lines.append("- none")

    failure_lines: list[str] = []
    for item in repeated_failure_records(state, status)[:6]:
        failure_lines.append(
            f"- {item.get('task_id')}: role={item.get('role')} agent={item.get('agent')} count={item.get('count')}/{item.get('threshold')} kind={item.get('last_failure_kind')}"
        )
    if not failure_lines:
        failure_lines.append("- none")

    provider_lines: list[str] = []
    report = provider_report if isinstance(provider_report, dict) else {}
    pauses = provider_pause_registry(state)
    for item in active_provider_pause_records(state)[:8]:
        resume = item.get("resume_at")
        resume_text = f" resume_at={resume}" if resume is not None else ""
        # Name every lane the pause takes out. Only the triggering lane used to
        # be reported, so when one account's 401 stopped both codex and codex2
        # the chair never learned codex was affected and kept routing work to it.
        entry = pauses.get(str(item.get("pause_scope") or ""))
        covered = lanes_covered_by_pause(config, report, entry) if isinstance(entry, dict) else []
        affects_text = f" affects={','.join(covered)}" if covered else ""
        provider_lines.append(
            f"- {item.get('agent_id')}: kind={item.get('kind')} paused_at={item.get('paused_at') or '-'}{resume_text}{affects_text} run={item.get('worker_run_id')} source={item.get('signal_source')} reason={brief_reason_text(item.get('reason'), max_length=180)}"
        )
    if not provider_lines:
        provider_lines.append("- none")

    dispatchable_provider_lines: list[str] = []
    for agent_id, agent in (config.get("agents", {}) or {}).items():
        display_name = task_agent_display_name(config, status, agent_id)
        normalized = normalize_agent_id(agent_id)
        if not display_name or display_name_is_legacy_alias(display_name):
            continue
        # Ask the dispatcher's own question. Anything else here is a second
        # opinion the chair cannot act on: this list is what it picks lanes from.
        if is_agent_dispatch_paused(config, state, normalized, provider_report=report):
            continue
        provider_info = provider_info_for_agent(config, report, normalized)
        adapter_info = (report.get("agent_adapters", {}) or {}).get(normalized, {})
        if provider_info.get("auth_ready") is False:
            continue
        if not agent_supports_auto_delivery(config, provider_report, agent_id):
            continue
        details = ["not_paused=true"]
        if provider_info.get("auth_ready") is not None:
            details.append(f"auth_ready={provider_info.get('auth_ready')}")
        supported = provider_info.get("local_cli_worker_supported")
        if supported is None:
            supported = adapter_info.get("can_auto_deliver")
        if supported is not None:
            details.append(f"auto_dispatch={supported}")
        model = provider_info.get("selected_model")
        if model:
            details.append(f"model={model}")
        dispatchable_provider_lines.append(f"- {normalized} ({display_name}): " + " ".join(details))
    if not dispatchable_provider_lines:
        dispatchable_provider_lines.append("- none")

    dispatch_pause_lines: list[str] = []
    for item in actionable_dispatch_pause_records(state, status):
        blocked_until = item.get("blocked_until") or "-"
        dispatch_pause_lines.append(
            f"- task={item.get('task_id')} provider={item.get('provider') or '-'} kind={item.get('failure_kind') or '-'} paused_at={item.get('paused_at') or '-'} blocked_until={blocked_until} summary={brief_reason_text(item.get('summary'), max_length=180)}"
        )
    if not dispatch_pause_lines:
        dispatch_pause_lines.append("- none")

    blocked_task_lines: list[str] = []
    for item in chair_blocked_task_selection(config, status):
        action_label = str(item.get("action") or "-")
        helper_label = str(item.get("helper_task_id") or "-")
        recovery = item.get("candidate_ci_recovery")
        recovery_label = (
            f" ci_recovery=eligible candidate_sha={recovery['candidate_sha']} candidate_generation={recovery['candidate_generation']} pr_url={recovery['pr_url']}"
            f" ci={item['task'].get('ci_status') or '-'} blocker_fingerprint={recovery['blocker_fingerprint']} open_blockers={recovery['open_blockers']}"
            if isinstance(recovery, dict) else ""
        )
        merged = item.get("merged_acceptance_resume")
        merged_acceptance_label = (
            f" merged_acceptance=eligible candidate_sha={merged['identity']['candidate_sha']}"
            f" candidate_generation={merged['identity']['candidate_generation']} merge_sha={merged['identity']['merge_sha']}"
            f" candidate_branch={merged['identity']['candidate_branch']} owner={merged['identity']['owner']}"
            f" reviewer={merged['identity']['reviewer']}"
            f" required_acceptance={'|'.join(merged['identity']['required_acceptance'])}"
            f" depends_on={'|'.join(merged['depends_on']) or '-'}"
            f" blocker_fingerprint={merged['blocker_fingerprint']} open_blockers={merged['open_blockers']}"
            if isinstance(merged, dict) else ""
        )
        blocked_task_lines.append(
            f"- {item.get('task_id')}: kind={item.get('kind')} action={action_label} helper={helper_label} owner={item.get('owner') or '-'} reviewer={item.get('reviewer') or '-'}{recovery_label}{merged_acceptance_label} next={item.get('next') or '-'}"
        )
    if not blocked_task_lines:
        blocked_task_lines.append("- none")

    return approval_lines, failure_lines, provider_lines, dispatchable_provider_lines, dispatch_pause_lines, blocked_task_lines


def repeated_owner_waits(
    status: dict[str, Any] | None, state: dict[str, Any],
) -> list[tuple[str, str]]:
    """Surface a stable wait once per material state through ordinary chair review."""
    records = state.get("progress_streaks") or {}
    if not records:
        return []
    tasks = {row["id"]: row for row in (status or {}).get("tasks", [])
             if isinstance(row, dict) and row.get("id")}
    waits = []
    for entry in records.values():
        if not isinstance(entry, dict) or int(entry.get("count") or 0) < 3:
            continue
        task = tasks.get(entry.get("task_id"))
        if not task or task.get("status") != "in_progress" or task.get("external_gate"):
            continue
        if not task.get("owner") or normalize_agent_id(task["owner"]) != entry.get("agent_id"):
            continue
        if not dependencies_satisfied(task, tasks, {"done"}):
            continue
        fingerprint = material_task_fingerprint(task, tasks)
        if fingerprint == entry.get("fingerprint"):
            waits.append((task["id"], fingerprint))
    return sorted(waits)


def build_chair_review_message(
    config: dict[str, Any],
    *,
    reason: str,
    markdown_path: Path,
    json_path: Path,
    approval_state: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any] | None = None,
    status: dict[str, Any] | None = None,
) -> str:
    (
        approval_lines,
        failure_lines,
        provider_lines,
        dispatchable_provider_lines,
        dispatch_pause_lines,
        blocked_task_lines,
    ) = _chair_review_summary_lines(
        config,
        approval_state,
        state,
        provider_report=provider_report,
        status=status,
    )
    waits = repeated_owner_waits(status, state)
    wait_notice = ""
    if waits:
        wait_notice = (
            "\n\nRepeated owner progress with unchanged task state (3+):\n"
            + ", ".join(task_id for task_id, _ in waits)
            + "\n請查核最新回報、寫入範圍與上游修復。列出具體待解事項，勿僅憑次數改派、擴權或放行。"
        )
    machine_truth_lines: list[str] = []
    for label, key in (
        ("ai-status", "status_file"),
        ("runtime state", "state_file"),
        ("approval queue", "approval_queue"),
    ):
        try:
            path = config_path(config, key)
        except KeyError:
            continue
        if key == "state_file":
            # Point the chair at the bounded chair-scoped digest, not the full
            # state.json — the latter exceeds the 256 KB worker Read cap under
            # concurrent dispatch (fat per-worker request_snapshot/command/metadata
            # + seen_event_keys). See runtime_state.build_state_digest /
            # feedback_ai_status_handoff_bloat.
            path = path.parent / "state-digest.json"
            machine_truth_lines.append(
                f"- {label} (chair-scoped digest of state.json; tasks live in ai-status): `{path.resolve()}`"
            )
            continue
        machine_truth_lines.append(f"- {label}: `{path.resolve()}`")
    if not machine_truth_lines:
        machine_truth_lines.append("- configured machine-truth paths are unavailable in this test/config context")
    return (
        "你是本輪 chairman，角色是 operational reviewer，不是主線實作者。\n\n"
        "請閱讀 canonical machine truth；若本次 cwd 是 isolated worktree，不要讀 worktree 內的 stale state copy。\n"
        + "\n".join(machine_truth_lines)
        + "\n\n然後只做 operational 決策，不要改主線產品實作。\n\n"
        f"Chair review reason: `{reason}`\n\n"
        "你必須輸出兩個檔案：\n"
        f"- Markdown report: `{markdown_path.resolve()}`\n"
        f"- JSON decision: `{json_path.resolve()}`\n\n"
        "可直接參考 repo 內範本：\n"
        f"- Markdown template: `{CHAIRMAN_REPORT_TEMPLATE_PATH.resolve()}`\n"
        f"- JSON template: `{CHAIRMAN_JSON_TEMPLATE_PATH.resolve()}`\n\n"
        "JSON 必須完整符合以下 schema：\n"
        "{\n"
        '  "version": 1,\n'
        '  "decision": "operational_review",\n'
        '  "approval_ttl_minutes": 45,\n'
        '  "reason": "why",\n'
        '  "blocked_by": [],\n'
        '  "approval_actions": [],\n'
        '  "reassignment_actions": [\n'
        '    {"task_id": "TASK-ID", "role": "owner", "from": "OldAgent", "to": "NewAgent", "reason": "why"}\n'
        "  ],\n"
        '  "task_actions": [\n'
        '    {"task_id": "TASK-ID", "action": "dispatch_now", "reason": "why now"},\n'
        '    {"task_id": "BLOCKED-TASK-ID", "action": "create_unblock_task", "unblock_kind": "history_repair", "target_agent": "Codex", "reviewer": "Codex2", "reason": "why this repair route"},\n'
        '    {"task_id": "BLOCKED-PARENT-ID", "action": "resume_parent_task", "resume_status": "todo", "reason": "existing unblock child is done; owner can resume execution"}\n'
        "  ],\n"
        '  "provider_actions": [\n'
        '    {"agent": "AgentName", "action": "pause", "kind": "auth", "reason": "why"}\n'
        '  ],\n'
        '  "recommended_focus": []\n'
        "}\n\n"
        "硬規則：\n"
        "- `approval_ttl_minutes` 必須是整數。\n"
        "- reassignment_actions 必須使用 `role` 與 `reason`；不要用 `field` / `rationale`。\n"
        "- reviewer 改派只允許 `todo` / `in_progress` / `review` 狀態，用來維持 owner/reviewer 分離或處理 review 交接。\n"
        "- owner 改派只允許 `backlog` / `todo` / `in_progress`；改派會重開成 `todo` 重新派工。\n"
        "- `task_actions` 目前只允許 `dispatch_now` / `create_unblock_task` / `resume_parent_task`；不能繞過 dependency gate 或 commit gate。\n"
        "- `dispatch_now` 只能對 machine truth 已符合派工條件的非 blocked 任務觸發。\n"
        "- `create_unblock_task` 只能用在下方 Dependency-ready blocked tasks；它會建立 task-scoped unblock child task，不會直接把 parent 從 blocked 改成 todo/done。\n"
        "- `resume_parent_task` 一般只能用在已經有 completed unblock child 的 blocked parent；它會把 parent 轉回可派工狀態，讓 owner 繼續主線執行。\n"
        "- 唯一例外：摘要標示 `ci_recovery=eligible` 的 blocked task（單一舊格式 open blocker，或所有 open blockers 都明確綁在同一 candidate 的 CI），若你實際確認所有剩餘阻礙只涉及原交審 candidate 的 CI 且已恢復，可明確輸出 `resume_parent_task` 並附 `resume_basis=candidate_ci_recovered`、`resume_status=in_progress`、摘要中的完整 `candidate_sha` / `candidate_generation` / `pr_url` / `blocker_fingerprint` 與具體 reason，不需新 helper。Supervisor 會重讀同 PR/head/branch 的 own-workflow CI 並比對 open blocker 集合，只沿原 handoff 恢復獨立 review；這不批准 Source、不適用仍有其他未解 blocker，普通 note 不會執行此動作。\n"
        "- 另一對等例外：摘要標示 `merged_acceptance=eligible` 的 blocked task（該行帶 `open_blockers=0` 或 `open_blockers=1`、已獨立 review、同 SHA own CI 成功、已 merge、仍有 outstanding required acceptance keys）。若 `open_blockers=1`，你必須實際確認那一個 open blocker 是唯一剩餘阻礙；若 `open_blockers=0`，代表這個已 merge 的任務目前沒有任何 open blocker（原 blocker 已 resolved 或原本就沒有），不需要、也不要去確認或捏造一個不存在的 blocker，`blocker_fingerprint` 在這種情況下就是既有的空集合 fingerprint，照樣原樣抄錄即可。兩種 open_blockers 值都可明確輸出 `resume_parent_task` 並附 `resume_basis=merged_runtime_acceptance_ready`、`resume_status=acceptance`、以及摘要中那一行完整的 `candidate_sha` / `candidate_generation` / `merge_sha` / `candidate_branch` / `owner` / `reviewer` / `required_acceptance`（字串陣列）/ `depends_on`（字串陣列，可為空）/ `blocker_fingerprint` 與具體 reason，不需新 helper、不要附 `pr_url`、`helper` 或 `open_blockers`。這九項必須原樣抄自同一行摘要，任何一項與 Supervisor 重讀的現況不符都會整個拒絕、零殘留，不會改用重讀到的新值。Supervisor 會在既有 taskboard lock 下重新核對這個完整快照，只讓原 owner/reviewer 繼續記錄 required acceptance；這不核准任何 acceptance key、不寫 evidence、不適用 `open_blockers` 為 2 或以上（仍有其他未解 blocker）或尚未 merge 的任務。\n"
        "- `wait_for_parent_resolution` 表示 helper 明確保留 blocked，或主任务又回報了更新的阻塞；舊 helper done 不能再次恢復派工。保留阻塞與 next，具體落實剩餘 routing/產品修復後由 Supervisor 明確 resume，不要重建同一 helper 或只重試 owner。若同一行另有 `merged_acceptance=eligible`，舊 helper 歷史照舊不動，唯一可選的是上述明確 merged acceptance resume（不建新 helper、不經舊 helper resume）；不選則保持原狀。\n"
        "- 理由延期（不建 helper、也不給該任務任何 action）只限下方摘要中預期 `action=create_unblock_task`、且本輪沒有自己 `task_actions` 的被選中 blocked task，並且必須符合下列其一：(1) governance artifact 或 lineage 深度已達上限、recursion guard 會拒絕替它建 child 的既有 helper/治理列；(2) 它預設的穩定 helper ID（`<TASK-ID>-UNBLOCK-<KIND>`）已保留在 board 上或 archive 裡；(3) 其他一般任務，只有在同一份 JSON 同時帶有一個與某個被選中任務現況完全吻合的明確 `resume_parent_task`（`resume_basis=candidate_ci_recovered` 或 `merged_runtime_acceptance_ready`）的 mixed batch 裡才可延期。此外的一般任務（包括看起來只差真人 operator、已有人追蹤或已在 blocked_by / recommended_focus 評論過的）都不構成豁免，仍須輸出 `create_unblock_task`。這不是「所有 blocked 列都可延期」，也不要為此新建 helper-of-helper、history 或 archive 任務。mixed batch 裡的明確 resume 只要與現況不符（stale 或 malformed），整批會在任何動作前被拒絕，其中的延期一併失效。\n"
        "- 延期項目寫在 `blocked_by`，每一項的精確格式是 `TASK-ID: 具體理由`（ASCII `:` 或全形 `：` 皆可）：字串開頭剛好一個被選中的任務 ID，冒號後的理由至少 24 個字元，且理由裡不得再出現任何其他像任務 ID 的 token（例如 `ORIGINAL-PARENT`、`RGP-002`、`H3-HOLD` 都會讓該項失效；`PD-4` 這種字母加一或兩位數字的里程碑標籤與一般自然語言敘述不受影響）。裸 ID（只寫 `\"HELD-UNBLOCK\"`、沒有冒號與理由）、理由太短、理由夾帶其他 ID 樣式 token、或不符上述資格的任務，引擎都不承認為延期，該任務仍算缺 action，`blocked_task_triage` 會整批拒絕。合法範例：`\"HELD-UNBLOCK：既有治理 helper，recursion guard 禁止再建 nested helper，維持原 blocker 與 owner/reviewer 不動。\"`\n"
        "- blocked task 若是 branch/commit/worktree/push 污染，`unblock_kind=history_repair`；若是 product/contract/canonical 決策缺口，`unblock_kind=planning_decision`；其他才用 `manual_unblock`。\n"
        "- 若 Chair review reason 是 `reassignment_triage`，且 `blocked_by` / `recommended_focus` 已明確指出某個 dependency-ready blocked task 的 unblock route，請直接輸出對應 `task_actions` (`create_unblock_task` 或 `resume_parent_task`)，不要只留在 `recommended_focus`。\n"
        "- 若 Chair review reason 是 `blocked_task_triage`，對摘要中的 actionable blocked task 採取 `create_unblock_task` 或 `resume_parent_task`；`wait_for_parent_resolution` 只供追蹤剩餘阻塞，不能把舊證據當成新修復。\n"
        "- 頁面驗收屬於可自動執行的工作：worker 可在本 VM 啟動開發伺服器、Docker Compose 與無頭瀏覽器，也可用已部署的 shared dev 或既有 hosted browser workflow。若 blocker 只剩「VM 不能架站／不能開瀏覽器」或「需要真人看頁面」，視為已解除，請走上述既有恢復路徑；只有實體裝置、付費授權或本人身分才交給真人，並須寫明已試過哪項自動驗收。\n"
        "- `provider_actions` 目前只允許 `pause` / `clear_pause`，只針對 exact lane 生效；暫停原因必須具體；不要重複 pause 已在 Provider lane pauses 列出的 lane，除非你要改變其狀態。\n"
        "- 若 Chair review reason 是 `approval_triage`，Pending approvals 不可只評論；上方 Pending approvals 列出的每一個 approval 都必須在 `approval_actions` 中明確 `allow` 或 `deny`，並寫具體 reason。未列出的 approval（超過列表上限或派發後才出現）由下一輪 `approval_triage` 處理。\n"
        "- `approval_actions` 必須使用 `decision` 欄位，不要用 `action`；格式是 `{\"approval_id\":\"...\",\"decision\":\"allow|deny\",\"reason\":\"...\"}`。\n"
        "- `approval_triage` 只處理 approval；不要輸出 `provider_actions`。Provider 狀態放在 recommended_focus，等 `provider_health_triage` 再改 lane。\n"
        "- `recommended_focus` 只保留監看、待外部條件、或目前無法由 machine truth 直接執行的事項；已經能執行的 follow-up 一律寫進 action arrays。\n"
        "- `Agent`/subagent approval 只有在 prompt 明確是 read-only explore/review、無修改/無祕密/無破壞性操作時才可 allow；否則 deny，不要留空。\n"
        "- approval allow 只能放行 read-only、focused test、scoped validation，或 branch/upstream 清楚的普通 non-force `git push`。\n"
        "- `git push --force`、`--mirror`、`--delete`、`--all`、`--tags` 這類 broad push 一律不要 allow。\n"
        "- lane/provider id 必須精確判讀：`Claude`/`Claude2`、`Gemini`/`Gemini2`、`Codex`/`Codex2` 是不同帳號/額度 lane；不要因為 `claude` paused 就推論 `claude2` 也 paused，除非 machine truth 明確列出該 exact lane。\n"
        "- 若 provider/lane 顯示 auth、quota、capacity 或 repeated terminal degraded，不要把新工作派回該 lane；請優先用 reassignment_actions 把可改派的 owner/reviewer work 移到健康 lane。\n"
        "- 若任務 owner/reviewer 指到 `legacy alias`，那不是可執行 lane；請用 reassignment_actions 改到真實健康 lane。\n"
        "- 若資訊不足，保守輸出 blocked_by / recommended_focus，不要猜。\n\n"
        "Pending approvals:\n"
        + "\n".join(approval_lines)
        + "\n\nRepeated failure loops:\n"
        + "\n".join(failure_lines)
        + wait_notice
        + "\n\nProvider lane pauses / degraded lanes:\n"
        + "\n".join(provider_lines)
        + "\n\nDispatch-capable lanes (not paused; may still be busy):\n"
        + "\n".join(dispatchable_provider_lines)
        + "\n\nDispatch pauses requiring chair attention:\n"
        + "\n".join(dispatch_pause_lines)
        + "\n\nDependency-ready blocked tasks requiring chair repair:\n"
        + "\n".join(blocked_task_lines)
        + "\n"
    )


def chair_review_reason(
    state: dict[str, Any],
    approval_state: dict[str, Any],
    status: dict[str, Any] | None = None,
    config: dict[str, Any] | None = None,
) -> str | None:
    if pending_approval_items(approval_state):
        return "approval_triage"
    if repeated_failure_records(state, status):
        return "reassignment_triage"
    if config is not None and dependency_ready_blocked_task_records(config, status, limit=1):
        return "blocked_task_triage"
    if active_provider_pause_records(state) or actionable_dispatch_pause_records(state, status, limit=1):
        # A pause is a standing condition, not an event. Returning the triage
        # unconditionally while any pause existed meant the 900s cooldown was
        # the only throttle: with four lanes quota-paused on 2026-09-21 the
        # chair ran provider_health_triage 88 times in a day, ~145s each with
        # the supervisor loop held for the duration, and every verdict carried
        # empty provider_actions because the pauses were accurate and nothing
        # had changed. The same digest that gates operational_review already
        # covers provider and dispatch pauses, failure streaks, approvals and
        # task routing, so an unchanged digest means an unchanged briefing; a
        # new or lifted pause changes it and brings the triage straight back,
        # and the idle floor still returns the chair once a day regardless.
        if operational_review_is_redundant(state, status, approval_state, config=config):
            return None
        return "provider_health_triage"
    if operational_review_is_redundant(state, status, approval_state, config=config):
        return None
    return "operational_review"


def operational_review_fingerprint(
    status: dict[str, Any] | None,
    approval_state: dict[str, Any],
    state: dict[str, Any],
) -> str:
    """A digest of the machine truth an operational review reports on.

    Only what the chair can act on: task status and routing, pending
    approvals, provider and dispatch pauses, failure streaks. Note what is
    absent -- heartbeats, disk and memory samples, every timestamp. Those move
    on their own each tick, and including any of them would make every
    fingerprint unique, which is indistinguishable from having none.
    """
    tasks = sorted(
        (
            str(task.get("id") or ""),
            str(task.get("status") or ""),
            str(task.get("owner") or ""),
            str(task.get("reviewer") or ""),
        )
        for task in ((status or {}).get("tasks") or [])
        if isinstance(task, dict)
    )
    payload = json.dumps(
        {
            "repeated_owner_waits": repeated_owner_waits(status, state),
            "tasks": tasks,
            "approvals": sorted(
                str(item.get("id") or item.get("task_id") or "")
                for item in pending_approval_items(approval_state)
            ),
            "provider_pauses": sorted(str(key) for key, _ in _lane_pause_items(state)),
            "dispatch_pauses": sorted(
                str(entry.get("task_id") or entry.get("agent") or entry)
                if isinstance(entry, dict)
                else str(entry)
                for entry in (state.get("dispatch_pauses") or [])
            ),
            "failure_streaks": sorted(
                (str(key), int(value.get("count", 0)) if isinstance(value, dict) else int(value or 0))
                for key, value in (state.get("failure_streaks") or {}).items()
            ),
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def operational_review_is_redundant(
    state: dict[str, Any],
    status: dict[str, Any] | None,
    approval_state: dict[str, Any],
    *,
    config: dict[str, Any] | None = None,
    now: datetime | None = None,
) -> bool:
    """Would this operational review re-derive the answer already on record?

    chair_review_reason ended in an unconditional `return "operational_review"`.
    The reason was therefore never None, the `if reason is None: return False`
    gate in queue_chair_review could not fire, and the only throttle left was
    the 900s cooldown -- which does not care whether there is anything to say.
    An idle fleet spent one provider lane every fifteen minutes re-deriving the
    same answer: on 2026-08-20, 91 reviews, every one of them with no actions
    and no blockers.

    Reviews that have something to report are untouched by this, and that is
    the distinction the fingerprint draws rather than any notion of "busy": on
    2026-08-22, with the release chain blocked, all 86 reviews carried actions
    or blockers and every one of them would still run.

    A floor keeps the chair looking on its own schedule even when nothing in
    the fingerprint moves, so that whatever the digest does not cover cannot
    silence it forever. Set idle_review_interval_seconds to 0 to remove it.
    """
    chair_state = state.setdefault("chair_review", {})
    previous = str(chair_state.get("last_operational_fingerprint") or "")
    if not previous:
        return False
    if previous != operational_review_fingerprint(status, approval_state, state):
        return False
    floor = float(chair_review_settings(config or {}).get("idle_review_interval_seconds", 86400) or 0)
    if floor <= 0:
        return True
    last_review = parse_runtime_timestamp(chair_state.get("last_operational_review_at"))
    if last_review is None:
        return False
    return ((now or datetime.now(timezone.utc)) - last_review).total_seconds() < floor


def _chair_launch_available(
    config: dict[str, Any], agent_id: str, request_metadata: dict[str, Any] | None = None,
) -> bool:
    """Use the delivery preflight and its per-launch cache for Chair selection."""
    agent = agent_config_for(config, agent_id)
    if agent.get("adapter") != "codex":
        return True
    settings = config.get("providers", {}).get(agent.get("provider", "codex"), {}).get("codex", {})
    if request_metadata is None:
        request_metadata = _new_request_metadata(config, agent)
    model = resolve_codex_model(settings, request_metadata.get("model_preference"))
    _, _, _, error = preflight(settings, model, config_path(config, "status_file").parent)
    return not error


def choose_chair_reviewer(
    config: dict[str, Any],
    state: dict[str, Any],
    status: dict[str, Any],
    provider_report: dict[str, Any],
    *,
    allow_primary_work_fallback: bool = False,
    verify_launch: bool = False,
) -> tuple[str, str] | None:
    settings = ready_dispatch_settings(config)
    active_statuses = {str(value) for value in settings.get("active_worker_statuses", [])}
    active_agents, _active_task_agents = active_worker_indexes(state, active_statuses)
    pending_agents, _pending_task_agents, _pending_event_keys = outstanding_delivery_indexes(config, state)
    active_agent_counts = active_worker_agent_counts(state, active_statuses)
    pending_agent_counts = outstanding_delivery_agent_counts(config, state)
    task_map = task_index_from_status(config, status)
    # Task-role failures still block redispatch of that assignment. They do not
    # establish provider incapacity: failed lifecycle writes must not disqualify
    # every lane capable of repairing them. Provider pauses/capability and lane
    # admission below remain authoritative for chair availability.
    candidates: list[tuple[str, str]] = []
    primary_work_candidates: list[tuple[str, str]] = []
    active_recovery_candidates: list[tuple[str, str]] = []
    # A lane whose last chair review failed goes behind every other option,
    # busy lanes included, and is used only when nothing else can take the
    # review. An idle lane that fails fast is the one that always looks free:
    # Pi failed 89 chair reviews in a row from 2026-12-05 while Claude and
    # Claude2, busy with primary work, were never considered.
    failed_lanes = chair_failed_lanes(state)
    demoted_candidates: list[tuple[str, str]] = []
    demoted_fallback_candidates: list[tuple[str, str]] = []
    for agent_id, agent in (config.get("agents", {}) or {}).items():
        configured_display_name = str(agent.get("display_name") or agent.get("name") or agent_id).strip()
        display_name = task_agent_display_name(config, status, agent_id)
        if not display_name or display_name_is_legacy_alias(display_name) or display_name_is_legacy_alias(configured_display_name):
            continue
        normalized = normalize_agent_id(agent_id)
        # A lane override of 0 is an operator ban. Resource admission applies it
        # to chair events too (they carry no control_role), so a banned lane
        # picked as chair never starts and its active_review blocks every later
        # chair review. Pi sat that way from 2026-10-04 to 2026-10-06.
        if max_tasks_per_agent_for_lane(settings, normalized) <= 0:
            continue
        if normalized in pending_agents or (normalized in active_agents and not allow_primary_work_fallback):
            continue
        # A busy lane may be running a model override in a different pool.
        # This new Chair request will use the lane's own defaults.
        if is_agent_dispatch_paused(
            config, state, agent_id, provider_report=provider_report,
            request_metadata=_new_request_metadata(config, agent_config_for(config, agent_id)),
        ):
            continue
        if not agent_supports_auto_delivery(config, provider_report, agent_id):
            continue
        if normalized in active_agents:
            lane_capacity = max_tasks_per_agent_for_lane(settings, normalized)
            lane_load = active_agent_counts.get(normalized, 0) + pending_agent_counts.get(normalized, 0)
            if lane_load < lane_capacity:
                if normalized in failed_lanes:
                    demoted_fallback_candidates.append((normalized, display_name))
                else:
                    active_recovery_candidates.append((normalized, display_name))
            continue
        if agent_has_dispatchable_primary_work(config, status, display_name, task_map):
            if allow_primary_work_fallback:
                if normalized in failed_lanes:
                    demoted_fallback_candidates.append((normalized, display_name))
                else:
                    primary_work_candidates.append((normalized, display_name))
            continue
        if normalized in failed_lanes:
            demoted_candidates.append((normalized, display_name))
            continue
        candidates.append((normalized, display_name))
    # Try replacements in normal priority and rotation order. Only probe
    # eligible lanes, stopping at the first viable one. Failed chair lanes
    # remain a last resort. An unsuccessful search consumes no rotation.
    chair_state = state.setdefault("chair_review", {})
    rotation_index = int(chair_state.get("rotation_index", 0) or 0)
    for group in (candidates, primary_work_candidates, active_recovery_candidates,
                  demoted_candidates, demoted_fallback_candidates):
        for offset in range(len(group)):
            index = (rotation_index + offset) % len(group)
            chosen = group[index]
            if verify_launch and not _chair_launch_available(config, chosen[0]):
                continue
            chair_state["rotation_index"] = (index + 1) % len(group)
            return chosen
    return None


def _pending_briefed_approval_ids(
    approval_state: dict[str, Any], briefed_approval_ids: Iterable[str] | None,
) -> list[str]:
    # Legacy reviews without a saved briefing still cover all pending IDs.
    briefed = None if briefed_approval_ids is None else {str(value).strip() for value in briefed_approval_ids}
    return [
        approval_id
        for item in pending_approval_items(approval_state)
        if (approval_id := str(item.get("approval_id") or "").strip())
        and (briefed is None or approval_id in briefed)
    ]


def _retire_resolved_approval_review(
    config: dict[str, Any], state: dict[str, Any], active: dict[str, Any], approval_state: dict[str, Any],
) -> bool:
    """Close an unlaunched briefing without treating it as a missing report."""
    if _pending_briefed_approval_ids(approval_state, active.get("briefed_approval_ids")):
        return False
    event_id = active.get("queue_event_id")
    attempts = [worker for worker in state.get("workers", {}).values()
                if worker.get("queue_event_id") == event_id and is_active_worker(worker)]
    if any(worker["status"] != "retry_backoff" for worker in attempts):
        return False
    reason = "Briefed approvals are no longer pending."
    for worker in attempts:
        worker.update(status="superseded", last_event_at=utc_now(), last_error=reason)
    finalize_queue_event_record(config, state, active, "completed", reason)
    state["chair_review"]["active_review"] = None
    return True


def queue_chair_review(
    config: dict[str, Any],
    state: dict[str, Any],
    status: dict[str, Any],
    provider_report: dict[str, Any],
) -> bool:
    settings = chair_review_settings(config)
    if not settings.get("enabled", True):
        return False
    chair_state = state.setdefault("chair_review", {})
    active = chair_state.get("active_review")
    if active and (not isinstance(active, dict) or active.get("reason") != "approval_triage"):
        return False
    approval_state = safe_load_approval_state(config)
    if active:
        event_id = active.get("queue_event_id")
        record = state.get("queue", {}).get("events", {}).get(event_id, {})
        if not event_id or record.get("status") in {"completed", "failed"}:
            return False
        if _retire_resolved_approval_review(config, state, active, approval_state):
            return True
        blocked_reason = str(record.get("blocked_reason") or "")
        if (
            record.get("status") != "waiting_capacity"
            or not (blocked_reason.startswith(PREFLIGHT_PREFIX) or blocked_reason == CODEX_DISPATCH_PAUSED)
            or _chair_review_active_worker(state, event_id, set(ACTIVE_RUNTIME_STATUSES))
        ):
            return False
        # A reload can repair the CLI check but move this event into a
        # paused pool. Rebuild the same effective metadata as build_request.
        event = next((item for item in load_event_queue(config) if item.get("event_id") == event_id), None)
        agent_id = active.get("agent_id")
        if not event or not agent_id:
            return False
        metadata = _new_request_metadata(config, agent_config_for(config, agent_id), event.get("metadata"))
        if not is_agent_dispatch_paused(
            config, state, agent_id, provider_report=provider_report, request_metadata=metadata,
        ) and _chair_launch_available(config, agent_id, metadata):
            return False
    ready_blocked_tasks = dependency_ready_blocked_task_records(config, status, limit=1)
    reason = chair_review_reason(state, approval_state, status=status, config=config)
    if reason is None:
        return False
    # Continue an already admitted approval even though its IDs have been
    # briefed. The pending event still excludes its lane from selection.
    needs_immediate_attention = bool(active) or chair_review_needs_immediate_attention(state, status, approval_state)
    immediate_attention = bool(needs_immediate_attention or ready_blocked_tasks)
    # A dependency-ready blocked task stays listed until the parent is actually
    # unblocked, which the chair's own repair action cannot do on its own. It
    # therefore raises urgency for reviewer-lane selection but must not bypass
    # the cooldown, or every tick re-queues the same blocked_task_triage.
    # One gate. Urgency is already defined as "information the chair has not
    # looked at yet", so a failing chair stops manufacturing its own bypass and
    # the ordinary cooldown governs retries without a parallel backoff field.
    bypass_cooldown = needs_immediate_attention
    now = datetime.now(timezone.utc)
    cooldown_until = parse_runtime_timestamp(chair_state.get("cooldown_until"))
    if not bypass_cooldown and cooldown_until is not None and cooldown_until > now:
        return False
    chosen = choose_chair_reviewer(
        config,
        state,
        status,
        provider_report,
        allow_primary_work_fallback=immediate_attention,
        verify_launch=bool(active),
    )
    if chosen is None:
        if active:
            return False  # Keep the original event and retry deadline.
        blocked = chair_state.setdefault("blocked", {})
        signature = f"{reason}:{utc_now()[:13]}"
        if blocked.get("signature") == signature:
            return False
        blocked.update(
            {
                "reason": reason,
                "blocked_at": utc_now(),
                "signature": signature,
                "message": "No dispatch-capable chairman lane was available for immediate operational review.",
            }
        )
        write_activity_log(
            config,
            {
                "type": "chair_review_blocked",
                "message": "Chairman review could not be queued because no dispatch-capable lane was available.",
                "reason": reason,
            },
        )
        return True
    agent_id, display_name = chosen
    chair_state.pop("blocked", None)
    markdown_path, json_path = chair_review_output_paths(config, display_name)
    context_files = [config_path(config, "status_file"), config_path(config, "state_file"), config_path(config, "approval_queue")]
    if AI_GUIDE_PATH.exists():
        context_files.insert(0, AI_GUIDE_PATH)
    if CHAIRMAN_SKILL_PATH.exists():
        context_files.append(CHAIRMAN_SKILL_PATH)
    for item in pending_approval_items(approval_state):
        brief = ensure_task_brief(config, task_id=str(item.get("task_id") or ""), runtime_state=state)
        if brief is not None:
            context_files.append(brief)
    for item in repeated_failure_records(state, status):
        brief = ensure_task_brief(config, task_id=str(item.get("task_id") or ""), runtime_state=state)
        if brief is not None:
            context_files.append(brief)
    message = build_chair_review_message(
        config,
        reason=reason,
        markdown_path=markdown_path,
        json_path=json_path,
        approval_state=approval_state,
        state=state,
        provider_report=provider_report,
        status=status,
    )
    queue_payload = {
        "event_id": new_runtime_id("evt"),
        "created_at": utc_now(),
        "event_key": f"chair:{reason}:{display_name}:{json_path.name}",
        "task_id": None,
        "target_agent": agent_id,
        "target_display_name": display_name,
        "provider": agent_config_for(config, agent_id).get("provider", agent_id),
        "reason": f"chair_review:{reason}",
        "message": message,
        "context_files": [str(path.resolve()) for path in context_files if path.exists()],
        "target_files": [str(markdown_path.resolve()), str(json_path.resolve())],
        "metadata": {
            "mode": "coordination",
            "workspace_key": f"chair-{reason}",
            "chair_review": {
                "reason": reason,
                "markdown_path": str(markdown_path.resolve()),
                "json_path": str(json_path.resolve()),
            },
        },
    }
    enqueue_event(config, queue_payload)
    if active:
        finalize_queue_event_record(config, state, active, "completed",
                                    f"Approval review reassigned to {display_name} after Codex launch deferral.")
    record = queue_event_record(state, queue_payload["event_id"])
    record["status"] = "queued"
    record["attempt_count"] = 0
    record["mode"] = "coordination"
    # An attempt is a look, whatever its outcome: this is the watermark that
    # keeps already-seen pauses and approvals from re-triggering forever.
    chair_state["last_attempt_at"] = utc_now()
    if reason in {"operational_review", "provider_health_triage"}:
        # Both reasons report on the same digest, so both stamp the watermark
        # that lets chair_review_reason skip an unchanged fleet.
        chair_state["last_operational_fingerprint"] = operational_review_fingerprint(
            status, approval_state, state
        )
        chair_state["last_operational_review_at"] = utc_now()
    briefed_approval_ids = chair_briefed_approval_ids(approval_state)
    # Part of the watermark: a pending approval this briefing did not list has
    # not been looked at yet, however old it is.
    chair_state["last_briefed_approval_ids"] = briefed_approval_ids
    chair_state["active_review"] = {
        "agent_id": agent_id,
        "agent": display_name,
        "reason": reason,
        "requested_at": utc_now(),
        "queue_event_id": queue_payload["event_id"],
        "markdown_path": str(markdown_path),
        "json_path": str(json_path),
        "target_files": list(queue_payload["target_files"]),
        "briefed_approval_ids": briefed_approval_ids,
    }
    write_activity_log(
        config,
        {
            "type": "chair_review_queued",
            "target_agent": display_name,
            "message": f"Queued chairman review for {reason}.",
            "queue_event_id": queue_payload["event_id"],
            **({"replaces_queue_event_id": active["queue_event_id"]} if active else {}),
        },
    )
    return True


def normalize_chair_review_payload_defaults(config: dict[str, Any], payload: Any) -> Any:
    return normalize_domain_review_defaults(payload, chair_review_settings(config))


def normalize_chair_review_payload_for_reason(
    payload: Any,
    *,
    reason: str | None,
    config: dict[str, Any] | None = None,
    status: dict[str, Any] | None = None,
) -> Any:
    if not isinstance(payload, dict):
        return payload
    normalized = dict(payload)
    if reason == "approval_triage" and normalized.get("provider_actions"):
        # Approval triage must not mutate provider state, but a noisy chairman
        # response should not block safe approval decisions from being applied.
        normalized["provider_actions"] = []
    return normalized


def validate_chair_review_context(
    payload: dict[str, Any],
    *,
    reason: str | None,
    approval_state: dict[str, Any],
    config: dict[str, Any] | None = None,
    status: dict[str, Any] | None = None,
    briefed_approval_ids: Iterable[str] | None = None,
) -> str | None:
    if reason == "approval_triage":
        if payload.get("provider_actions"):
            return "approval_triage must not emit provider_actions"
        # Late arrivals and IDs beyond the briefing limit belong to a later review.
        pending_ids = _pending_briefed_approval_ids(approval_state, briefed_approval_ids)
        if pending_ids:
            action_ids = {
                str(action.get("approval_id") or "").strip()
                for action in payload.get("approval_actions", []) or []
                if isinstance(action, dict)
                and action.get("decision") in {"allow", "deny"}
                and str(action.get("approval_id") or "").strip()
            }
            missing = [approval_id for approval_id in pending_ids if approval_id not in action_ids]
            if missing:
                return f"approval_triage must resolve pending approvals: {', '.join(missing[:6])}"
    if reason in {"blocked_task_triage", "reassignment_triage"} and config is not None:
        stale_deferrals = stale_mixed_recovery_deferrals(config, payload, status)
        if stale_deferrals:
            return (
                f"{reason} mixed recovery batch is stale; refusing it without deferring "
                + ", ".join(stale_deferrals[:6])
            )
    if reason == "blocked_task_triage" and config is not None:
        ready_blocked = chair_blocked_task_selection(config, status)
        if ready_blocked:
            action_index = chair_task_action_index(payload)
            deferred = chair_reasoned_deferral_task_ids(config, payload, ready_blocked, status)
            missing: list[str] = []
            for item in ready_blocked:
                task_id = str(item.get("task_id") or "").strip()
                expected_action = str(item.get("action") or "").strip()
                if not task_id or not expected_action or task_id in deferred:
                    continue
                # Held: listed for tracking or for its optional explicit merged
                # route; there is no wait_for_parent_resolution action to require.
                if expected_action == "wait_for_parent_resolution":
                    continue
                if expected_action not in action_index.get(task_id, set()) and not has_explicit_parent_resume(payload, item):
                    missing.append(f"{task_id}:{expected_action}")
            if missing:
                return "blocked_task_triage must resolve blocked tasks via " + ", ".join(missing[:6])
    if reason == "reassignment_triage" and config is not None:
        followup_records = reassignment_followup_task_records(config, payload, status)
        if followup_records:
            action_index = chair_task_action_index(payload)
            deferred = chair_reasoned_deferral_task_ids(config, payload, followup_records, status)
            missing: list[str] = []
            for item in followup_records:
                task_id = str(item.get("task_id") or "").strip()
                expected_action = str(item.get("action") or "").strip()
                if not task_id or not expected_action or task_id in deferred:
                    continue
                if expected_action not in action_index.get(task_id, set()) and not has_explicit_parent_resume(payload, item):
                    missing.append(f"{task_id}:{expected_action}")
            if missing:
                return "reassignment_triage must materialize follow-up task actions via " + ", ".join(missing[:6])
    return None


def _approval_is_routine_safe(approval: dict[str, Any]) -> bool:
    risk_class = str(approval.get("risk_class") or "")
    if risk_class in {"safe_read", "settings_allowed"}:
        return True
    tool_name = str(approval.get("tool_name") or "")
    tool_input = approval.get("tool_input") if isinstance(approval.get("tool_input"), dict) else {}
    if tool_name == "Agent":
        text = " ".join(
            str(tool_input.get(key) or "")
            for key in ("description", "prompt", "subagent_type")
        ).lower()
        safety_qualified_text = text
        for phrase in ("do not edit", "don't edit", "without editing", "no edits"):
            safety_qualified_text = safety_qualified_text.replace(phrase, "")
        read_only_terms = (
            "read",
            "review",
            "inspect",
            "explore",
            "analyze",
            "analyse",
            "report",
            "look for",
        )
        unsafe_terms = (
            "edit",
            "modify",
            "write",
            "delete",
            "remove",
            "commit",
            "push",
            "secret",
            "token",
            "credential",
            "password",
            "apply_patch",
            "run command",
            "execute",
        )
        return (
            bool(text)
            and any(term in text for term in read_only_terms)
            and not any(term in safety_qualified_text for term in unsafe_terms)
        )
    if tool_name != "Bash":
        return False
    command = str(tool_input.get("command") or tool_input.get("cmd") or "").strip()
    if not command:
        return False
    tokens = shlex.split(command)
    if not tokens:
        return False
    if tokens[:2] == ["git", "push"]:
        disallowed = {"--force", "-f", "--force-with-lease", "--mirror", "--delete", "--all", "--tags", "--prune"}
        if any(token in disallowed for token in tokens[2:]):
            return False
        positionals = [token for token in tokens[2:] if not token.startswith("-")]
        return len(positionals) >= 2
    # The chairman is the escalation path for commands the classifier cannot
    # judge. Asking the classifier again — "would this have run unreviewed?" —
    # sends the escalation back to what escalated it, so every gap in the
    # pattern set became a permanent deadlock rather than a review. Bound the
    # chairman by what no reviewer may permit instead.
    try:
        from permission_broker import command_hard_boundary_reason
    except Exception:  # noqa: BLE001 - fall back to the conservative answer
        return False
    return command_hard_boundary_reason(command) is None


def apply_chair_approval_actions(config: dict[str, Any], payload: dict[str, Any]) -> bool:
    changed = False
    approval_state = safe_load_approval_state(config)
    pending_by_id = {
        str(item.get("approval_id") or ""): item
        for item in pending_approval_items(approval_state)
        if str(item.get("approval_id") or "")
    }
    for action in payload.get("approval_actions", []) or []:
        if not isinstance(action, dict):
            continue
        approval_id = str(action.get("approval_id") or "").strip()
        decision = str(action.get("decision") or "").strip()
        if not approval_id or decision not in {"allow", "deny"}:
            continue
        approval = pending_by_id.get(approval_id)
        if approval is None:
            continue
        note = str(action.get("reason") or payload.get("reason") or "").strip() or None
        remember = bool(action.get("remember", False))
        resolved_decision = decision
        if decision == "allow" and not _approval_is_routine_safe(approval):
            resolved_decision = "deny"
            note = note or "Denied by supervisor policy: approval exceeded chairman routine-allow scope."
        try:
            resolve_approval(
                config,
                approval_id,
                decision=resolved_decision,
                note=note,
                remember=remember if resolved_decision == "allow" else False,
            )
            changed = True
        except KeyError:
            continue
    return changed


def apply_chair_reassignment_action(
    config: dict[str, Any],
    state: dict[str, Any],
    action: dict[str, Any],
    provider_report: dict[str, Any],
) -> bool:
    task_id = str(action.get("task_id") or "").strip()
    role = str(action.get("role") or "").strip()
    from_agent = str(action.get("from") or "").strip()
    to_agent = str(action.get("to") or "").strip()
    reason = str(action.get("reason") or "").strip()

    # Every guard below used to be a bare `return False`. A chair decision that
    # named a task the board does not have was therefore accepted, recorded as
    # `last_decision`, and applied to nothing, in silence: no activity log, no
    # guard entry, no queue event. From the outside that is indistinguishable
    # from a supervisor that has stopped consuming decisions, and in September
    # 2026 it was read as exactly that for several hours while the real cause
    # was a chair copying worker-run labels out of `dispatch_pauses` into
    # `task_id`. A rejected action has to say why it was rejected.
    def reject(detail: str) -> bool:
        write_activity_log(
            config,
            {
                "type": "chair_reassignment_rejected",
                "task_id": task_id or None,
                "role": role or None,
                "from_agent": from_agent or None,
                "to_agent": to_agent or None,
                "message": f"Rejected chair reassignment: {detail}",
            },
        )
        return False

    if not task_id or role not in {"owner", "reviewer"} or not from_agent or not to_agent or not reason:
        return reject(
            "action is malformed; task_id/from/to/reason must be non-empty and "
            f"role must be owner or reviewer (got role={role!r})."
        )
    if to_agent not in known_agent_display_names(config):
        return reject(f"target agent {to_agent} is not a known agent display name.")
    if is_agent_dispatch_paused(config, state, to_agent, provider_report=provider_report):
        return reject(f"target agent {to_agent} is dispatch-paused, so it cannot take the work.")
    status = load_status(config)
    task = next((item for item in status.get("tasks", []) or [] if str(item.get("id") or "") == task_id), None)
    if task is None:
        archived = status.get("archived_task_ids", []) or []
        if isinstance(archived, list) and task_id in {str(item) for item in archived}:
            return reject(f"{task_id} is archived; an archived task cannot be reassigned.")
        return reject(
            f"{task_id} is not on the task board. Check that the id is a board task id "
            "and not a worker run label or a dispatch-pause record."
        )
    if not task_is_dispatch_eligible_for_agent(task, to_agent, role):
        return reject(f"{task_id} is not dispatch-eligible for {to_agent}.")
    current_owner = str(task.get("owner") or "").strip()
    current_reviewer = str(task.get("reviewer") or "").strip()
    if role == "owner" and to_agent == current_reviewer:
        return reject(f"{to_agent} already reviews {task_id}; owner and reviewer must differ.")
    if role == "reviewer" and to_agent == current_owner:
        return reject(f"{to_agent} already owns {task_id}; owner and reviewer must differ.")
    task_status = str(task.get("status") or "").lower()
    if role == "reviewer":
        if task_status not in {"todo", "in_progress", "review"}:
            return reject(
                f"reviewer reassignment needs {task_id} in todo/in_progress/review, but it is {task_status or 'unset'}."
            )
        if current_reviewer != from_agent:
            return reject(
                f"{task_id} reviewer is {current_reviewer or 'unset'}, not the {from_agent} the action hands off from."
            )
    else:
        if task_status not in {"backlog", "todo", "in_progress"}:
            return reject(
                f"owner reassignment needs {task_id} in backlog/todo/in_progress, but it is {task_status or 'unset'}."
            )
        if current_owner != from_agent:
            return reject(
                f"{task_id} owner is {current_owner or 'unset'}, not the {from_agent} the action hands off from."
            )
    message = brief_reason_text(
        f"Chairman reassigned {role} from {from_agent} to {to_agent}: {reason}",
        max_length=280,
    )
    result = run_task_board_command(
        config,
        "reassign",
        [
            task_id,
            to_agent if role == "owner" else current_owner,
            to_agent if role == "reviewer" else current_reviewer,
            message,
        ],
        environ={
            "AI_NAME": "Supervisor",
            "TASK_EXPECTED_OWNER": current_owner,
            "TASK_EXPECTED_REVIEWER": current_reviewer,
            "TASK_REASSIGN_REOPEN": "1" if role == "owner" else "0",
            "TASK_HANDOFF_FROM": from_agent,
            "TASK_HANDOFF_TO": to_agent,
        },
    )
    if not result.ok:
        write_activity_log(
            config,
            {
                "type": "chair_reassignment_failed",
                "task_id": task_id,
                "message": result.error,
            },
        )
        return False
    clear_failure_streak(state, task_id, role)
    remember_chair_reassignment_guard(
        config,
        state,
        task_id=task_id,
        role=role,
        from_agent=from_agent,
        to_agent=to_agent,
    )
    write_activity_log(
        config,
        {
            "type": "chair_reassignment_applied",
            "task_id": task_id,
            "message": message,
            "role": role,
            "from_agent": from_agent,
            "to_agent": to_agent,
        },
    )
    return True


def apply_chair_reassignment_actions(
    config: dict[str, Any],
    state: dict[str, Any],
    payload: dict[str, Any],
    provider_report: dict[str, Any],
) -> bool:
    changed = False
    actions = [
        action
        for action in payload.get("reassignment_actions", []) or []
        if isinstance(action, dict)
    ]
    actions.sort(
        key=lambda action: 0
        if action.get("role") == "reviewer"
        else 1
    )
    for action in actions:
        changed = apply_chair_reassignment_action(config, state, action, provider_report) or changed
    return changed


def chair_dispatch_action_reason(
    config: dict[str, Any],
    task: dict[str, Any],
    task_map: dict[str, dict[str, Any]],
) -> tuple[str, str] | None:
    decision = resolve_domain_dispatch_target(task, task_map, ReadyDispatchPolicy.from_config(config))
    if decision is None:
        return None
    return decision.target_agent, decision.reason.value


def chair_unblock_task_id(parent_task_id: str, unblock_kind: str) -> str:
    slug = re.sub(r"[^A-Za-z0-9]+", "-", unblock_kind).strip("-").upper() or "MANUAL"
    return f"{parent_task_id}-UNBLOCK-{slug}"


def completed_unblock_task_for_parent(
    status: dict[str, Any],
    parent_task_id: str,
    unblock_kind: str,
) -> dict[str, Any] | None:
    completed: list[dict[str, Any]] = []
    for task in status.get("tasks", []) or []:
        if not isinstance(task, dict):
            continue
        if str(task.get("helper_parent") or "") != parent_task_id:
            continue
        if str(task.get("task_class") or "").lower() != "unblock":
            continue
        if str(task.get("helper_kind") or "") != unblock_kind:
            continue
        if str(task.get("status") or "").lower() != "done":
            continue
        completed.append(task)
    if not completed:
        return None
    completed.sort(key=lambda item: str(item.get("last_update") or ""))
    return completed[-1]


def open_unblock_task_for_parent(status: dict[str, Any], parent_task_id: str, unblock_kind: str) -> dict[str, Any] | None:
    for task in status.get("tasks", []) or []:
        if not isinstance(task, dict):
            continue
        if str(task.get("helper_parent") or "") != parent_task_id:
            continue
        if str(task.get("task_class") or "").lower() != "unblock":
            continue
        if str(task.get("helper_kind") or "") != unblock_kind:
            continue
        # A superseded helper is never archived, so counting it as open would
        # hide its parent from the chair and from the recheck for good.
        if not _task_is_open(task):
            continue
        return task
    return None


def chair_unblock_helper_reserved(
    status: dict[str, Any],
    task_map: dict[str, dict[str, Any]],
    parent_task_id: str,
    unblock_kind: str,
) -> bool:
    """True when create_unblock_task cannot materialize this parent's helper of
    this kind: an open helper exists, or its stable ID is taken on the board or
    reserved by the archive. Completed helpers leave the live task map when
    archived; their stable IDs must remain reserved, otherwise each chair tick
    can resurrect the same work. Reservation alone never resolves the parent."""
    unblock_id = chair_unblock_task_id(parent_task_id, unblock_kind)
    archived_task_ids = status.get("archived_task_ids", []) or []
    if isinstance(archived_task_ids, dict):
        archived_ids = {str(task_id) for task_id, archived in archived_task_ids.items() if archived}
    elif isinstance(archived_task_ids, (list, tuple, set)):
        archived_ids = {str(task_id) for task_id in archived_task_ids}
    else:
        archived_ids = set()
    return (
        open_unblock_task_for_parent(status, parent_task_id, unblock_kind) is not None
        or task_map.get(unblock_id) is not None
        or unblock_id in archived_ids
    )


def blocked_task_triage_action(
    status: dict[str, Any],
    task: dict[str, Any],
) -> tuple[str, str | None]:
    if task.get("external_gate") or blocked_task_holds_delivery(task):
        return "wait_for_parent_resolution", None
    task_id = str(task.get("id") or "").strip()
    if not task_id:
        return "create_unblock_task", None
    unblock_kind = blocked_task_triage_kind(task)
    completed_helper = completed_unblock_task_for_parent(status, task_id, unblock_kind)
    if completed_helper is not None:
        if parent_resume_blocker(status, task, completed_helper):
            return "wait_for_parent_resolution", str(completed_helper.get("id") or "").strip() or None
        return "resume_parent_task", str(completed_helper.get("id") or "").strip() or None
    open_helper = open_unblock_task_for_parent(status, task_id, unblock_kind)
    if open_helper is not None:
        return "wait_for_unblock_task", str(open_helper.get("id") or "").strip() or None
    return "create_unblock_task", None


def chair_unblock_agent(
    config: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any],
    preferred: list[str],
    *,
    exclude: set[str],
) -> str | None:
    known = known_agent_display_names(config)
    seen: set[str] = set()
    all_agents = [
        str(agent.get("display_name") or agent.get("name") or agent_id).strip()
        for agent_id, agent in (config.get("agents", {}) or {}).items()
    ]
    for candidate in preferred + all_agents:
        display_name = display_name_for(config, str(candidate or ""))
        if not display_name or display_name in seen or display_name not in known:
            continue
        seen.add(display_name)
        if display_name in exclude or display_name_is_legacy_alias(display_name):
            continue
        if is_agent_dispatch_paused(config, state, display_name, provider_report=provider_report):
            continue
        return display_name
    return None


def unblock_task_acceptance(unblock_kind: str) -> list[str]:
    if unblock_kind == "history_repair":
        return [
            "Identify the exact branch/worktree/commit contamination that keeps the parent blocked",
            "Repair or document a non-destructive repair path without force-pushing shared history",
            "Produce task-scoped commit/push/PR evidence for any canonical change",
            "Update the parent task with the concrete unblocked next step",
        ]
    if unblock_kind == "planning_decision":
        return [
            "Resolve or route the missing product/contract decision through canonical planning artifacts",
            "Record the decision, scope cut, or explicit follow-up needed by the parent task",
            "Produce task-scoped commit/push/PR evidence for any canonical change",
            "Update the parent task with the concrete unblocked next step",
        ]
    return [
        "Diagnose why the dependency-ready parent remains blocked",
        "Make only the task-scoped change needed to unblock or document the remaining blocker",
        "Produce task-scoped commit/push/PR evidence for any canonical change",
        "Update the parent task with the concrete unblocked next step",
    ]


def escalate_governance_recursion_for_human(
    config: dict[str, Any],
    state: dict[str, Any] | None,
    parent: dict[str, Any],
    chair_reason: str,
) -> None:
    """Record that a blocked governance artifact needs human attention instead of
    auto-generating a deeper repair task.

    The supervisor used to dig the auto-repair lineage deeper (X-UNBLOCK-UNBLOCK).
    Now we stop, log, and surface the parent on a bounded escalation list so a human
    (or the dashboard) can clear it. We never generate more auto-work here."""
    parent_id = str(parent.get("id") or "").strip()
    write_activity_log(
        config,
        {
            "type": "governance_recursion_blocked",
            "task_id": parent_id,
            "message": (
                f"Refused to auto-generate an unblock task for governance artifact {parent_id} "
                f"(task_class={parent.get('task_class')!r}, helper_parent={parent.get('helper_parent')!r}); "
                f"needs human triage. Chair reason: {chair_reason}"
            ),
        },
    )
    if state is None or not parent_id:
        return
    registry = state.setdefault("governance_escalations", {})
    if not isinstance(registry, dict):
        registry = {}
        state["governance_escalations"] = registry
    registry[parent_id] = {
        "task_id": parent_id,
        "task_class": str(parent.get("task_class") or ""),
        "helper_parent": str(parent.get("helper_parent") or ""),
        "reason": brief_reason_text(chair_reason, max_length=280),
        "flagged_at": utc_now(),
    }
    # Keep the registry bounded — newest 50 escalations.
    if len(registry) > 50:
        for stale_key in sorted(
            registry,
            key=lambda key: str(registry.get(key, {}).get("flagged_at") or ""),
        )[: len(registry) - 50]:
            registry.pop(stale_key, None)


def create_chair_unblock_task(
    config: dict[str, Any],
    state: dict[str, Any],
    action: dict[str, Any],
    provider_report: dict[str, Any],
) -> bool:
    parent_id = str(action.get("task_id") or "").strip()
    chair_reason = str(action.get("reason") or "").strip()
    if not parent_id or not chair_reason:
        return False

    status = load_status(config)
    task_map = task_index_from_status(config, status)
    parent = task_map.get(parent_id)
    if parent is None or str(parent.get("status") or "").lower() != "blocked":
        return False
    if parent.get("external_gate") or blocked_task_holds_delivery(parent):
        return False
    # Recursion base case: a blocked unblock/repair task or auto-generated helper
    # must NOT spawn another governance
    # child. Without this, a blocked `X-UNBLOCK` triages into `X-UNBLOCK-UNBLOCK`
    # and the pipeline self-reproduces. Escalate to a human instead of digging the
    # auto-repair lineage deeper.
    if chair_unblock_recursion_guarded(config, parent, task_map):
        escalate_governance_recursion_for_human(config, state, parent, chair_reason)
        return False
    dependency_done_statuses = {
        str(value).lower() for value in ready_dispatch_settings(config).get("dependency_done_statuses", ["done"])
    }
    if not dependencies_satisfied(parent, task_map, dependency_done_statuses):
        return False

    requested_kind = str(action.get("unblock_kind") or "").strip()
    unblock_kind = requested_kind if requested_kind else blocked_task_triage_kind(parent)
    if unblock_kind not in {"history_repair", "planning_decision", "manual_unblock"}:
        unblock_kind = blocked_task_triage_kind(parent)
    unblock_id = chair_unblock_task_id(parent_id, unblock_kind)
    if chair_unblock_helper_reserved(status, task_map, parent_id, unblock_kind):
        return False

    requested_owner = str(action.get("target_agent") or "").strip()
    requested_reviewer = str(action.get("reviewer") or "").strip()
    parent_owner = str(parent.get("owner") or "").strip()
    parent_reviewer = str(parent.get("reviewer") or "").strip()
    owner = chair_unblock_agent(
        config,
        state,
        provider_report,
        [requested_owner, parent_owner, "Codex", "Codex2", "Claude2", "Claude", "Gemini2", "Gemini", "Copilot"],
        exclude=set(),
    )
    if owner is None:
        return False
    reviewer = chair_unblock_agent(
        config,
        state,
        provider_report,
        [requested_reviewer, parent_reviewer, "Codex2", "Codex", "Claude2", "Claude", "Gemini2", "Gemini", "Copilot"],
        exclude={owner},
    )
    if reviewer is None:
        return False

    title_by_kind = {
        "history_repair": f"Repair unblock path for {parent_id} branch/commit history",
        "planning_decision": f"Resolve planning blocker for {parent_id}",
        "manual_unblock": f"Unblock {parent_id}",
    }
    summary_by_kind = {
        "history_repair": (
            f"Chairman generated unblock task for {parent_id}: repair branch/worktree/commit contamination "
            "without force-pushing shared history."
        ),
        "planning_decision": (
            f"Chairman generated unblock task for {parent_id}: resolve or route the missing product/contract decision."
        ),
        "manual_unblock": f"Chairman generated unblock task for {parent_id}: diagnose and clear the remaining blocker.",
    }
    metadata = {
        "task_class": "unblock",
        "auto_generated": True,
        "helper_parent": parent_id,
        "helper_kind": unblock_kind,
        "mutates_canonical": True,
        "auto_created_by": "chairman-blocked-task-triage",
    }
    result = run_task_board_command(
        config,
        "assign",
        [unblock_id, owner, reviewer],
        environ={
            "AI_NAME": "Codex",
            "TASK_PHASE": str(parent.get("phase") or "Blocked Task Unblock"),
            "TASK_TITLE": title_by_kind[unblock_kind],
            "TASK_SUMMARY_ZH": summary_by_kind[unblock_kind],
            "TASK_DEPENDS_ON": ",".join(str(dep) for dep in (parent.get("depends_on") or [])),
            "TASK_ARTIFACTS": f"support/unblock/{parent_id}/{unblock_id}.md",
            "TASK_ACCEPTANCE": ",".join(unblock_task_acceptance(unblock_kind)),
            "TASK_METADATA_JSON": json.dumps(metadata, ensure_ascii=False),
        },
    )
    if not result.ok:
        write_activity_log(
            config,
            {
                "type": "chair_unblock_task_create_failed",
                "task_id": parent_id,
                "unblock_task_id": unblock_id,
                "message": result.error,
            },
        )
        return False

    status = load_status(config)
    task_map = task_index_from_status(config, status)
    unblock_task = task_map.get(unblock_id)
    if unblock_task is not None:
        state.setdefault("watcher", {}).setdefault("task_snapshots", {})[
            unblock_id
        ] = snapshot_task(unblock_task, config.get("schema", {}))
        dispatch_plan = chair_dispatch_action_reason(config, unblock_task, task_map)
        if dispatch_plan is not None:
            target_agent, dispatch_reason = dispatch_plan
            active_statuses = {str(value) for value in ready_dispatch_settings(config).get("active_worker_statuses", [])}
            active_agent_counts = active_worker_agent_counts(state, active_statuses)
            pending_agent_counts = outstanding_delivery_agent_counts(config, state)
            lane_id = normalize_agent_id(target_agent)
            lane_capacity = max_tasks_per_agent_for_lane(ready_dispatch_settings(config), lane_id)
            lane_load = active_agent_counts.get(lane_id, 0) + pending_agent_counts.get(lane_id, 0)
            if lane_load < lane_capacity and not is_agent_dispatch_paused(config, state, target_agent, provider_report=provider_report):
                _pending_agents, _pending_task_agents, pending_event_keys = outstanding_delivery_indexes(config, state)
                event = build_dispatch_event(unblock_task, target_agent, dispatch_reason, task_map)
                if event["key"] not in pending_event_keys and queue_delivery_event(config, event):
                    state.setdefault("seen_event_keys", {})[event["key"]] = utc_now()

    write_activity_log(
        config,
        {
            "type": "chair_unblock_task_created",
            "task_id": parent_id,
            "unblock_task_id": unblock_id,
            "unblock_kind": unblock_kind,
            "owner": owner,
            "reviewer": reviewer,
            "message": f"Chairman created {unblock_id} for blocked parent {parent_id}: {chair_reason}",
        },
    )
    return True


def apply_chair_parent_resume_action(
    config: dict[str, Any],
    state: dict[str, Any],
    action: dict[str, Any],
) -> bool:
    task_id = str(action.get("task_id") or "").strip()
    chair_reason = str(action.get("reason") or "").strip()
    if not task_id or not chair_reason:
        return False

    status = load_status(config)
    task_map = task_index_from_status(config, status)
    parent = task_map.get(task_id)
    if parent is None or str(parent.get("status") or "").lower() != "blocked":
        return False
    if parent.get("external_gate") or blocked_task_holds_delivery(parent):
        return False

    dependency_done_statuses = {
        str(value).lower() for value in ready_dispatch_settings(config).get("dependency_done_statuses", ["done"])
    }
    if not dependencies_satisfied(parent, task_map, dependency_done_statuses):
        return False
    if "resume_basis" in action:
        if action.get("resume_basis") == CANDIDATE_CI_RECOVERED:
            return apply_chair_candidate_ci_resume_action(
                config, status, parent, action, chair_reason, dependency_done_statuses
            )
        if action.get("resume_basis") == MERGED_RUNTIME_ACCEPTANCE_READY:
            return apply_chair_merged_acceptance_resume_action(config, status, parent, action, chair_reason)
        return False

    unblock_kind = blocked_task_triage_kind(parent)
    completed_helper = completed_unblock_task_for_parent(status, task_id, unblock_kind)
    if completed_helper is None:
        return False
    if parent_resume_blocker(status, parent, completed_helper):
        return False

    resume_status = str(action.get("resume_status") or "todo").strip().lower() or "todo"
    if resume_status not in {"backlog", "todo", "in_progress"}:
        return False

    helper_id = str(completed_helper.get("id") or "").strip()
    message = brief_reason_text(
        f"Chairman resumed after {helper_id}: {chair_reason}", max_length=280
    )
    result = run_task_board_command(
        config,
        "resume-blocked",
        [task_id, resume_status, message],
        environ={
            "AI_NAME": "Supervisor",
            "TASK_RESUME_HELPER_ID": helper_id,
        },
    )
    if not result.ok:
        write_activity_log(
            config,
            {
                "type": "chair_parent_resume_failed",
                "task_id": task_id,
                "helper_task_id": helper_id,
                "message": result.error,
            },
        )
        return False

    write_activity_log(
        config,
        {
            "type": "chair_parent_resume_applied",
            "task_id": task_id,
            "helper_task_id": helper_id,
            "resume_status": resume_status,
            "message": message,
        },
    )
    return True


def verified_candidate_ci_url(config: dict, parent: dict, identity: dict) -> str | None:
    """Read the bound PR's own successful workflows without changing the board."""
    repo = infer_repo_slug(config, {})
    pr = bound_task_pr(parent, identity["candidate_branch"], identity["candidate_sha"])
    if not repo or not pr:
        return None
    try:
        observation = candidate_pr_observation(repo, int(pr["number"]))
        if (
            observation.get("url") != identity["pr_url"]
            or observation.get("headRefOid") != identity["candidate_sha"]
            or observation.get("headRefName") != identity["candidate_branch"]
        ):
            return None
        succeeded, ci_url = candidate_ci_recovery_observation_succeeded(observation)
    except (GitHubBusError, ValueError, TypeError):
        return None
    return ci_url if succeeded else None


def apply_chair_candidate_ci_resume_action(
    config: dict[str, Any],
    status: dict[str, Any],
    parent: dict[str, Any],
    action: dict[str, Any],
    chair_reason: str,
    dependency_done_statuses: set[str],
) -> bool:
    """Restore the original review route after a verified CI recovery.

    All checks finish before any board write or activity-log entry, so a
    rejected decision leaves no partial-resume residue.
    """
    task_id = str(parent.get("id") or "")
    if action.get("resume_basis") != CANDIDATE_CI_RECOVERED or "helper_task_id" in action:
        return False
    if str(action.get("resume_status") or "in_progress").strip().lower() != "in_progress":
        return False
    identity = candidate_ci_recovery_identity(parent)
    if identity is None:
        return False
    # Bind the Chair's observation: the same candidate on the same PR it saw.
    if any(action.get(key) != identity[key] for key in ("candidate_sha", "candidate_generation", "pr_url")):
        return False
    recovery = candidate_ci_recovery_context(status, parent)
    if recovery is None or action.get("blocker_fingerprint") != recovery["blocker_fingerprint"]:
        return False
    fingerprint = recovery["blocker_fingerprint"]
    snapshot = claim_snapshot(parent)
    ci_url = verified_candidate_ci_url(config, parent, identity)
    if not ci_url:
        return False
    message = brief_reason_text(f"Chairman restored review after candidate CI recovered: {chair_reason}", max_length=280)
    # The board transaction re-checks identity, handoff and blocker set under its lock.
    result = run_task_board_command(
        config,
        "resume-blocked",
        [task_id, "in_progress", message],
        environ={
            "AI_NAME": "Supervisor",
            "TASK_RESUME_BASIS": CANDIDATE_CI_RECOVERED,
            "TASK_CLAIM_SNAPSHOT": snapshot,
            "TASK_RESUME_CANDIDATE_IDENTITY_JSON": json.dumps(identity),
            "TASK_RESUME_BLOCKER_FINGERPRINT": fingerprint,
            "TASK_RESUME_CHAIR_PR_URL": str(action["pr_url"]),
            # Dependencies were checked before the GitHub read; the board
            # re-checks this exact list and its completion under its lock.
            "TASK_RESUME_DEPENDS_ON_JSON": json.dumps(list(parent.get("depends_on") or [])),
            "TASK_RESUME_DEPENDENCY_DONE_STATUSES": json.dumps(sorted(dependency_done_statuses)),
            "CANDIDATE_HEAD_SHA": identity["candidate_sha"],
            "CANDIDATE_BRANCH": identity["candidate_branch"],
            "CANDIDATE_CI_STATUS": "success",
            "PR_URL": identity["pr_url"],
            "CI_RUN_URL": ci_url,
        },
    )
    if not result.ok:
        return False
    write_activity_log(
        config,
        {
            "type": "chair_parent_resume_applied",
            "task_id": task_id,
            "resume_basis": CANDIDATE_CI_RECOVERED,
            "candidate_sha": identity["candidate_sha"],
            "candidate_generation": identity["candidate_generation"],
            "resume_status": "review",
            "message": message,
        },
    )
    return True


def merged_acceptance_resume_context(status: dict[str, Any], task: dict[str, Any]) -> dict[str, Any] | None:
    """Structural eligibility for the Supervisor merged-acceptance resume.

    Separate from candidate_ci_recovery_context: the candidate is already
    reviewed, green and merged, so nothing is re-observed on GitHub. The board
    re-checks this snapshot, outstanding evidence and dependencies under lock.
    """
    if task.get("external_gate") or blocked_task_holds_delivery(task):
        return None
    identity = merged_acceptance_resume_identity(task)
    if identity is None:
        return None
    # Mirror the board's locked refusals so the Chair is only shown real routes:
    # outstanding required keys, no live acceptance-review request, no open helper.
    if not set(identity["required_acceptance"]) - set(identity["recorded_acceptance"]):
        return None
    if acceptance_review_request_blocks_resume(task.get("acceptance_review_request"), identity):
        return None
    task_id = str(task.get("id") or "")
    if has_unfinished_unblock_helper(status.get("tasks"), task_id):
        return None
    # Zero or one open blocker: a merged candidate whose runtime evidence has
    # landed may carry no open blocker at all. The exact fingerprint (the
    # empty-set digest for zero) still binds the Chair's view to both rereads;
    # two or more stay rejected for this acceptance route.
    fingerprint, open_count = open_blocker_fingerprint(status.get("blockers"), task_id)
    if open_count > 1:
        return None
    return {
        "identity": identity,
        "blocker_fingerprint": fingerprint,
        "depends_on": sorted(str(value) for value in task.get("depends_on") or []),
        # Display-only, mirroring candidate_ci_recovery_context's open_blockers:
        # lets the Chair prompt distinguish the zero-open row from the
        # one-open row without adding a field to the nine-key observed wire.
        "open_blockers": open_count,
    }


# Scalar identity fields the Chair must echo back exactly. branch/owner/reviewer
# join candidate_sha/candidate_generation/merge_sha so a reassignment or branch
# rename between the Chair's view and either gateway reread is caught the same
# way a stale candidate_sha would be; required_acceptance and depends_on are
# list-valued and compared separately below.
MERGED_ACCEPTANCE_OBSERVED_IDENTITY_KEYS = (
    "candidate_sha", "candidate_generation", "merge_sha", "candidate_branch", "owner", "reviewer",
)


def merged_acceptance_observation_matches(context: dict[str, Any], observed: dict[str, Any]) -> bool:
    identity = context["identity"]
    if any(observed.get(key) != identity[key] for key in MERGED_ACCEPTANCE_OBSERVED_IDENTITY_KEYS):
        return False
    if observed.get("blocker_fingerprint") != context["blocker_fingerprint"]:
        return False
    required = observed.get("required_acceptance")
    if not isinstance(required, list) or sorted(str(v) for v in required) != sorted(
        str(v) for v in identity["required_acceptance"]
    ):
        return False
    depends_on = observed.get("depends_on")
    if not isinstance(depends_on, list) or sorted(str(v) for v in depends_on) != context["depends_on"]:
        return False
    return True


MERGED_ACCEPTANCE_OBSERVATION_KEYS = (
    *MERGED_ACCEPTANCE_OBSERVED_IDENTITY_KEYS, "blocker_fingerprint", "required_acceptance", "depends_on",
)


def apply_chair_merged_acceptance_resume_action(
    config: dict[str, Any],
    status: dict[str, Any],
    parent: dict[str, Any],
    action: dict[str, Any],
    chair_reason: str,
) -> bool:
    """Explicit Chair decision bound to the one existing merged-acceptance gateway.

    Writes nothing itself: the Chair's observed snapshot (full merged
    identity, required_acceptance and depends_on, not just candidate_sha/
    generation/merge_sha) must match the current context here, and is handed
    to the gateway so its own re-read (and the board's locked re-check)
    cannot silently switch to a different branch/owner/reviewer/requiredkeys/
    depends_on tuple just because it reloaded fresh data.
    """
    if action.get("resume_basis") != MERGED_RUNTIME_ACCEPTANCE_READY or any(
        key not in MERGED_ACCEPTANCE_RESUME_ACTION_KEYS for key in action
    ):
        return False
    if action.get("resume_status") != "acceptance":
        return False
    context = merged_acceptance_resume_context(status, parent)
    if context is None or not merged_acceptance_observation_matches(context, action):
        return False
    observed = {key: action[key] for key in MERGED_ACCEPTANCE_OBSERVATION_KEYS}
    return apply_supervisor_merged_acceptance_resume(
        config, str(parent.get("id") or ""), chair_reason, chair_observation=observed
    )


def apply_supervisor_merged_acceptance_resume(
    config: dict[str, Any], task_id: str, reason: str, *, chair_observation: dict[str, Any] | None = None
) -> bool:
    """Supervisor authority: return a blocked, already merged task to acceptance.

    Never invoked by a tick. The only Chair route is an explicit
    resume_parent_task with resume_basis=merged_runtime_acceptance_ready,
    whose observed snapshot (chair_observation) must still match this re-read.
    It only lets the original owner/reviewer record the remaining required
    evidence. A rejected resume leaves no board write and no Supervisor
    activity-log entry.
    """
    task_id = str(task_id or "").strip()
    reason = str(reason or "").strip()
    if not task_id or not reason:
        return False
    status = load_status(config)
    task_map = task_index_from_status(config, status)
    task = task_map.get(task_id)
    if task is None or str(task.get("status") or "").lower() != "blocked":
        return False
    dependency_done_statuses = {
        str(value).lower() for value in ready_dispatch_settings(config).get("dependency_done_statuses", ["done"])
    }
    if not dependencies_satisfied(task, task_map, dependency_done_statuses):
        return False
    context = merged_acceptance_resume_context(status, task)
    if context is None:
        return False
    if chair_observation is not None and not merged_acceptance_observation_matches(context, chair_observation):
        return False
    identity = context["identity"]
    message = brief_reason_text(f"Supervisor resumed merged acceptance: {reason}", max_length=280)
    result = run_task_board_command(
        config,
        "resume-blocked",
        [task_id, "acceptance", message],
        environ={
            "AI_NAME": "Supervisor",
            "TASK_RESUME_BASIS": MERGED_RUNTIME_ACCEPTANCE_READY,
            "TASK_RESUME_ACCEPTANCE_IDENTITY_JSON": json.dumps(identity),
            "TASK_RESUME_BLOCKER_FINGERPRINT": context["blocker_fingerprint"],
            "TASK_RESUME_DEPENDS_ON_JSON": json.dumps(list(task.get("depends_on") or [])),
            "TASK_RESUME_DEPENDENCY_DONE_STATUSES": json.dumps(sorted(dependency_done_statuses)),
            # The Chair route never declares a multi-blocker count; blank any
            # value inherited from the supervisor process so it cannot refuse
            # (or widen) a zero-or-one resume.
            "TASK_RESUME_OPEN_BLOCKER_COUNT": "",
        },
    )
    if not result.ok:
        return False
    write_activity_log(
        config,
        {
            "type": "supervisor_merged_acceptance_resumed",
            "task_id": task_id,
            "resume_basis": MERGED_RUNTIME_ACCEPTANCE_READY,
            "candidate_sha": identity["candidate_sha"],
            "candidate_generation": identity["candidate_generation"],
            "merge_sha": identity["merge_sha"],
            "resume_status": "acceptance",
            "message": message,
        },
    )
    return True


def apply_chair_task_action(
    config: dict[str, Any],
    state: dict[str, Any],
    action: dict[str, Any],
    provider_report: dict[str, Any],
) -> bool:
    task_id = str(action.get("task_id") or "").strip()
    action_name = str(action.get("action") or "").strip()
    chair_reason = str(action.get("reason") or "").strip()
    requested_target = str(action.get("target_agent") or "").strip()
    if action_name == "resume_parent_task":
        return apply_chair_parent_resume_action(config, state, action)
    if action_name == "create_unblock_task":
        return create_chair_unblock_task(config, state, action, provider_report)
    if not task_id or action_name != "dispatch_now" or not chair_reason:
        return False

    status = load_status(config)
    task_map = task_index_from_status(config, status)
    task = task_map.get(task_id)
    if task is None:
        return False

    dispatch_plan = chair_dispatch_action_reason(config, task, task_map)
    if dispatch_plan is None:
        return False
    target_agent, dispatch_reason = dispatch_plan
    if requested_target and requested_target != target_agent:
        return False
    role = task_role_for_dispatch_reason(dispatch_reason)
    streak_key = failure_streak_key(task_id, role) if role else ""
    streak_record = failure_streak_registry(state).get(streak_key) if streak_key else None
    if task_waiting_on_chair_reassignment(state, task, reason=dispatch_reason, target_agent=target_agent):
        if not isinstance(streak_record, dict):
            return False
        # The chair has explicitly approved this dispatch action. Clear the
        # task-scoped guard that exists only to wait for that chair decision.
        streak_record["awaiting_chair"] = False
        streak_record["chair_cleared_at"] = utc_now()
        streak_record["chair_clear_reason"] = chair_reason

    agent_id = normalize_agent_id(target_agent)
    if agent_id not in (config.get("agents", {}) or {}):
        return False
    if is_agent_dispatch_paused(config, state, agent_id, provider_report=provider_report):
        return False

    _active_statuses = {str(value) for value in ready_dispatch_settings(config).get("active_worker_statuses", [])}
    _active_agents, active_task_agents = active_worker_indexes(state, _active_statuses)
    _pending_agents, pending_task_agents, pending_event_keys = outstanding_delivery_indexes(config, state)
    if any(tid == task_id for tid, _ in active_task_agents | pending_task_agents):
        return False
    if not task_is_dispatch_eligible_for_agent(task, target_agent):
        return False

    event = build_dispatch_event(task, target_agent, dispatch_reason, task_map)
    if event["key"] in pending_event_keys:
        return False
    if not queue_delivery_event(config, event):
        return False

    state.setdefault("seen_event_keys", {})[event["key"]] = utc_now()
    write_activity_log(
        config,
        {
            "type": "chair_task_action_applied",
            "task_id": task_id,
            "action": action_name,
            "dispatch_reason": dispatch_reason,
            "target_agent": target_agent,
            "message": f"Chairman triggered {dispatch_reason} for {task_id}: {chair_reason}",
        },
    )
    return True


def apply_chair_task_actions(
    config: dict[str, Any],
    state: dict[str, Any],
    payload: dict[str, Any],
    provider_report: dict[str, Any],
) -> bool:
    changed = False
    for action in payload.get("task_actions", []) or []:
        changed = apply_chair_task_action(config, state, action, provider_report) or changed
    return changed


def apply_chair_provider_action(
    config: dict[str, Any],
    state: dict[str, Any],
    action: dict[str, Any],
) -> bool:
    agent = str(action.get("agent") or "").strip()
    action_name = str(action.get("action") or "").strip()
    if not agent or action_name not in {"pause", "clear_pause"}:
        return False
    agent_id = normalize_agent_id(agent)
    if agent_id not in (config.get("agents", {}) or {}):
        return False
    lane_pauses = {key: entry for key, entry in _lane_pause_items(state) if entry.get("lane_id") == agent_id}
    reason = str(action.get("reason") or "").strip()
    if action_name == "pause":
        kind = str(action.get("kind") or "").strip()
        if kind not in {"auth", "quota", "capacity", "manual"} or not reason:
            return False
        if not chair_provider_pause_reason_is_actionable(kind, reason):
            write_activity_log(
                config,
                {
                    "type": "chair_provider_action_rejected",
                    "action": "pause",
                    "agent": display_name_for(config, agent_id),
                    "provider": agent_id,
                    "kind": kind,
                    "message": f"Rejected non-actionable chair pause reason: {reason}",
                },
            )
            return False
        reset_seconds = action.get("reset_seconds")
        existing = next(iter(lane_pauses.values()), None)
        if (
            isinstance(existing, dict)
            and reset_seconds is None
            and str(existing.get("kind") or "") == kind
            and str(existing.get("reason") or "") == reason
        ):
            return False
        if (
            isinstance(existing, dict)
            and reset_seconds is None
            and kind in {"quota", "capacity"}
            and str(existing.get("kind") or "") == kind
            and existing.get("resume_at") is not None
        ):
            existing["reason"] = reason
            write_activity_log(
                config,
                {
                    "type": "chair_provider_action_applied",
                    "action": "pause",
                    "agent": display_name_for(config, agent_id),
                    "provider": agent_id,
                    "kind": kind,
                    "message": (
                        f"Chairman updated {display_name_for(config, agent_id)} pause reason "
                        "while preserving existing resume_at."
                    ),
                },
            )
            return True
        pause_provider(state, agent_id, reason, kind=kind, reset_seconds=reset_seconds)
        write_activity_log(
            config,
            {
                "type": "chair_provider_action_applied",
                "action": "pause",
                "agent": display_name_for(config, agent_id),
                "provider": agent_id,
                "kind": kind,
                "message": f"Chairman paused {display_name_for(config, agent_id)}: {reason}",
            },
        )
        return True
    # A lane can have both an auth pause and one or more quota deadlines.
    # Check every pause this action would clear, regardless of insertion order.
    for existing in lane_pauses.values():
        resume_at = existing.get("resume_at")
        if resume_at is not None and float(resume_at) > datetime.now(timezone.utc).timestamp():
            write_activity_log(
                config,
                {
                    "type": "chair_provider_action_rejected",
                    "action": "clear_pause",
                    "agent": display_name_for(config, agent_id),
                    "provider": agent_id,
                    "kind": existing.get("kind") or "unknown",
                    "message": (
                        f"Rejected premature clear_pause for {display_name_for(config, agent_id)}; "
                        "resume_at has not passed."
                    ),
                },
            )
            return False
        if str(existing.get("kind") or "") == "auth" and not reason:
            return False
    if lane_pauses:
        clear_provider_pause(state, agent_id, pause_keys=list(lane_pauses))
        write_activity_log(
            config,
            {
                "type": "chair_provider_action_applied",
                "action": "clear_pause",
                "agent": display_name_for(config, agent_id),
                "provider": agent_id,
                "message": reason or f"Chairman cleared provider pause for {display_name_for(config, agent_id)}.",
            },
        )
        return True
    return False


def apply_chair_provider_actions(
    config: dict[str, Any],
    state: dict[str, Any],
    payload: dict[str, Any],
) -> bool:
    changed = False
    for action in payload.get("provider_actions", []) or []:
        changed = apply_chair_provider_action(config, state, action) or changed
    return changed


def _chair_review_active_worker(
    state: dict[str, Any],
    queue_event_id: str | None,
    active_statuses: set[str],
) -> dict[str, Any] | None:
    if not queue_event_id:
        return None
    for worker in state.get("workers", {}).values():
        if worker.get("queue_event_id") != queue_event_id:
            continue
        if str(worker.get("status") or "") in active_statuses:
            return worker
    return None


CHAIR_OWN_APPROVAL_NOTE = (
    "Denied automatically: a chair review cannot wait on its own approval. Only a chair "
    "resolves the approval queue and one chair review runs at a time, so the request would "
    "never be answered. Continue without this command; use read-only tools (Read, Grep, "
    "Glob) or a single plain read command instead."
)


def deny_chair_own_approvals(config: dict[str, Any], state: dict[str, Any], queue_event_id: str) -> int:
    """Deny every pending approval raised by the active chair run.

    Only a chair resolves the approval queue, and only one chair review runs at
    a time, so a chair that asks for approval waits on itself. On 2026-12-08 an
    approval_triage chair asked to run an `ls` / `git status` probe inside a
    worker worktree, sat in waiting_approval, and 24 approvals from ten workers
    queued behind it. Nothing could release it: approvals bound to a worker never
    go stale, and approval_triage is not preempted by newer approvals.

    Deny rather than allow. A request reaches the queue only after the permission
    broker could not certify it as a safe read, and allowing it here would be the
    chair approving its own command -- with a routine-allow scope wide enough to
    include deletes inside the workspace. Denied, the chair learns why and
    carries on with the read-only tools that never need approval.
    """
    if not queue_event_id:
        return 0
    run_ids = {
        str(worker.get("run_id") or key)
        for key, worker in (state.get("workers") or {}).items()
        if isinstance(worker, dict) and str(worker.get("queue_event_id") or "") == queue_event_id
    }
    if not run_ids:
        return 0
    denied = 0
    for item in pending_approval_items(safe_load_approval_state(config)):
        approval_id = str(item.get("approval_id") or "").strip()
        if not approval_id or str(item.get("worker_run_id") or "") not in run_ids:
            continue
        try:
            resolve_approval(config, approval_id, decision="deny", note=CHAIR_OWN_APPROVAL_NOTE, remember=False)
        except KeyError:
            continue
        denied += 1
        write_activity_log(
            config,
            {
                "type": "chair_own_approval_denied",
                "message": CHAIR_OWN_APPROVAL_NOTE,
                "approval_id": approval_id,
                "worker_run_id": item.get("worker_run_id"),
                "queue_event_id": queue_event_id,
            },
        )
    return denied


def record_chair_lane_failure(chair_state: dict[str, Any], agent_id: str, event_type: str) -> None:
    """Remember which lane a failed chair review ran on.

    failure_streak counts failures of the chair as a whole, so it can only slow
    retries down; it cannot steer them. choose_chair_reviewer reads this record
    to stop handing the next review to the lane that just failed one.
    """
    normalized = normalize_agent_id(agent_id) or agent_id.strip()
    if not normalized:
        return
    failures = chair_state.get("lane_failures")
    if not isinstance(failures, dict):
        failures = chair_state["lane_failures"] = {}
    previous = failures.get(normalized) if isinstance(failures.get(normalized), dict) else {}
    failures[normalized] = {
        "count": int(previous.get("count") or 0) + 1,
        "last_failed_at": utc_now(),
        "last_failure": event_type,
    }


def clear_chair_lane_failure(chair_state: dict[str, Any], agent_id: str) -> None:
    failures = chair_state.get("lane_failures")
    if not isinstance(failures, dict):
        return
    failures.pop(normalize_agent_id(agent_id) or agent_id.strip(), None)


def chair_failed_lanes(state: dict[str, Any]) -> set[str]:
    failures = (state.get("chair_review") or {}).get("lane_failures")
    if not isinstance(failures, dict):
        return set()
    return {
        str(lane)
        for lane, record in failures.items()
        if isinstance(record, dict) and int(record.get("count") or 0) > 0
    }


def refresh_chair_review_state(
    config: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any],
) -> bool:
    chair_state = state.setdefault("chair_review", {})
    active = chair_state.get("active_review")
    if not isinstance(active, dict):
        return False
    active_statuses = {str(value) for value in ready_dispatch_settings(config).get("active_worker_statuses", [])}
    queue_event_id = str(active.get("queue_event_id") or "")
    queue_events = state.get("queue", {}).get("events", {}) or {}
    record = queue_events.get(queue_event_id, {})
    active_worker = _chair_review_active_worker(state, queue_event_id, active_statuses)
    markdown_path = Path(str(active.get("markdown_path") or ""))
    json_path = Path(str(active.get("json_path") or ""))
    now = utc_now()

    # First, before anything reads the queue: the chair's own requests are not
    # work waiting for a chair, and must not preempt the review that raised them.
    deny_chair_own_approvals(config, state, queue_event_id)
    current_pending_approvals = pending_approval_items(safe_load_approval_state(config))
    if str(active.get("reason") or "") != "approval_triage" and current_pending_approvals:
        message = "Chair review preempted because pending approvals require immediate approval_triage."
        if active_worker is not None:
            terminate_worker_pid(active_worker.get("pid"))
            active_worker["status"] = "superseded"
            active_worker["last_event_at"] = now
            active_worker["last_error"] = message
        # Preflight and native startup failures leave the review itself as
        # the only owner of the queued event.
        finalize_queue_event_record(config, state, active_worker or active, "completed", message)
        chair_state["active_review"] = None
        chair_state["cooldown_until"] = None
        write_activity_log(
            config,
            {
                "type": "chair_review_preempted",
                "message": message,
                "target_agent": active.get("agent"),
                "queue_event_id": queue_event_id or None,
                "pending_approval_count": len(current_pending_approvals),
            },
        )
        return True

    def invalidate(reason: str, *, event_type: str = "chair_review_invalid_schema") -> bool:
        settings = chair_review_settings(config)
        streak = int(chair_state.get("failure_streak") or 0) + 1
        chair_state["failure_streak"] = streak
        chair_state["active_review"] = None
        record_chair_lane_failure(chair_state, str(active.get("agent_id") or ""), event_type)
        # A failed review still consumed a cadence slot, and the watermark set at
        # dispatch already records that the chair looked. Setting the ordinary
        # cooldown here rather than clearing it is what governs retries: the
        # parallel backoff field this replaces existed only to compensate for an
        # urgency rule that could never be satisfied.
        retry_after = (
            datetime.now(timezone.utc)
            + timedelta(seconds=float(settings.get("cooldown_seconds", 900)))
        ).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        chair_state["cooldown_until"] = retry_after
        write_activity_log(
            config,
            {
                "type": event_type,
                "message": reason,
                "target_agent": active.get("agent"),
                "queue_event_id": queue_event_id or None,
                "failure_streak": streak,
                "retry_after": retry_after,
            },
        )
        if streak >= int(settings.get("failure_streak_threshold", 2)):
            # Escalation signal. Nothing consumed the per-failure events, so a
            # chair stuck in a retry loop was indistinguishable from an idle one
            # in every dashboard and probe that watches this control plane.
            write_activity_log(
                config,
                {
                    "type": "chair_review_failure_streak",
                    "message": (
                        f"Chair review has failed {streak} consecutive times ({event_type}); "
                        f"backing off until {retry_after}."
                    ),
                    "target_agent": active.get("agent"),
                    "failure_streak": streak,
                    "retry_after": retry_after,
                },
            )
        return True

    if json_path.exists():
        # The decision packet is model output, so malformed JSON is an ordinary
        # bad review — the same thing `validate_chair_review_payload` already
        # reports — not a reason to take the supervisor down. Letting the
        # decoder escape here killed the process on startup, and because the
        # file is read again on every restart, systemd exhausted its restart
        # budget and the fleet stopped for nine hours.
        try:
            payload = load_json(json_path, default=None)
        except json.JSONDecodeError as exc:
            payload = None
            malformed_reason: str | None = f"decision packet is not valid JSON: {exc}"
        else:
            malformed_reason = None
        payload = normalize_chair_review_payload_defaults(config, payload)
        payload = normalize_chair_review_payload_for_reason(
            payload,
            reason=str(active.get("reason") or ""),
            config=config,
            status=load_status(config),
        )
        error = malformed_reason or validate_chair_review_payload(payload)
        if not error and isinstance(payload, dict):
            error = validate_chair_review_context(
                payload,
                reason=str(active.get("reason") or ""),
                approval_state=safe_load_approval_state(config),
                config=config,
                status=load_status(config),
                # Absent on reviews queued before this field existed; those keep
                # the old all-pending rule rather than guessing what was shown.
                briefed_approval_ids=active.get("briefed_approval_ids"),
            )
        missing_outputs = missing_declared_outputs(active.get("target_files") or [markdown_path, json_path])
        if missing_outputs:
            error = error or "declared output missing: " + ", ".join(missing_outputs)
        if error:
            if missing_outputs and active_worker is not None and pid_is_alive(active_worker.get("pid")):
                # The decision packet and the Markdown report are two separate
                # writes from one still-running worker; a real review has taken
                # 23+ seconds between them and still produced a valid pair
                # (claude2 121818, JSON 12:19:21.507 -> MD 12:19:44.868, applied
                # 12:19:58). Killing a genuinely alive worker on a fixed
                # JSON-mtime age punished it for not having finished yet. Its
                # own lifecycle -- stall/reap/TTL, pending-approval preemption
                # above -- is what decides whether it is actually stuck.
                # Only an incomplete pair waits: once both files exist, a
                # malformed or invalid packet is final and fails immediately.
                return False
            if active_worker is not None:
                terminate_worker_pid(active_worker.get("pid"))
                active_worker["status"] = "failed"
                active_worker["last_event_at"] = utc_now()
                active_worker["last_error"] = f"Chair review output invalid: {error}"
                finalize_queue_event_record(config, state, active_worker, "failed", active_worker["last_error"])
                write_activity_log(
                    config,
                    {
                        "type": "chair_review_invalid_worker_terminated",
                        "message": active_worker["last_error"],
                        "target_agent": active.get("agent"),
                        "worker_run_id": active_worker.get("run_id"),
                        "queue_event_id": queue_event_id or None,
                    },
                )
            return invalidate(f"Chair review output invalid for {active.get('agent')}: {error}")
        changed = False
        changed = apply_chair_approval_actions(config, payload) or changed
        changed = apply_chair_provider_actions(config, state, payload) or changed
        changed = apply_chair_reassignment_actions(config, state, payload, provider_report) or changed
        changed = apply_chair_task_actions(config, state, payload, provider_report) or changed
        chair_state["last_review_at"] = now
        chair_state["last_reviewer"] = active.get("agent")
        chair_state["last_reason"] = active.get("reason")
        chair_state["last_decision"] = payload
        chair_state["failure_streak"] = 0
        clear_chair_lane_failure(chair_state, str(active.get("agent_id") or ""))
        # Approvals bypass the cooldown as fresh signals, so a successful one must
        # neither extend nor clear it: extending let back-to-back approvals starve
        # an already-due blocked_task_triage, and clearing would drop a live failure backoff.
        if str(active.get("reason") or "") != "approval_triage":
            chair_state["cooldown_until"] = (
                datetime.now(timezone.utc) + timedelta(seconds=float(chair_review_settings(config).get("cooldown_seconds", 900)))
            ).replace(microsecond=0).isoformat().replace("+00:00", "Z")
        chair_state["active_review"] = None
        write_activity_log(
            config,
            {
                "type": "chair_review_applied",
                "message": f"Applied chairman review from {active.get('agent')} ({active.get('reason')}).",
                "target_agent": active.get("agent"),
                "queue_event_id": queue_event_id or None,
            },
        )
        return True or changed

    if active_worker is not None:
        return False
    if not queue_event_id or queue_event_id not in queue_events:
        return invalidate(
            f"Chair review from {active.get('agent')} lost its queue event before completion.",
            event_type="chair_review_lost_queue_event",
        )
    if record.get("status") not in {"completed", "failed"}:
        return False
    return invalidate(
        f"Chair review from {active.get('agent')} finished without producing the required JSON report.",
        event_type="chair_review_missing_output",
    )


def resume_approved_scopes(config: dict[str, Any], board: dict[str, Any], busy: set[str]) -> bool:
    """Use the existing blocked-task transaction. No file grants from free text."""
    for task in board.get("tasks", []):
        if task.get("status") != "blocked" or task["id"] in busy or not task.get("auto_scope_extensions"):
            continue
        path = approved_scope_path(board, task, config_path(config, "status_file").parent.resolve())
        if not path:
            continue
        fingerprint, _ = open_blocker_fingerprint(board["blockers"], task["id"])
        result = run_task_board_command(
            config, "resume-blocked", [task["id"], "in_progress", task["next"]],
            environ={"AI_NAME": "Supervisor", "TASK_RESUME_BASIS": "approved_scope",
                     "TASK_CLAIM_SNAPSHOT": claim_snapshot(task), "TASK_SCOPE_BLOCKER": fingerprint,
                     "TASK_SCOPE_PATH": path},
        )
        if result.ok:
            write_activity_log(config, {"type": "approved_scope_resumed", "task_id": task["id"], "path": path})
            return True  # Reload the committed board on the next tick.
    return False


def _positive_finite_float(value: Any, default: float) -> float:
    if isinstance(value, bool) or value is None:
        return default
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    return parsed if math.isfinite(parsed) and parsed > 0 else default


def held_recheck_settings(config: dict[str, Any]) -> dict[str, Any]:
    raw = ready_dispatch_settings(config).get("held_recheck")
    settings = dict(raw) if isinstance(raw, dict) else {}
    settings["enabled"] = True if settings.get("enabled") is None else bool(settings.get("enabled"))
    # How long a recorded hold stands before its owner looks again, and the
    # minimum gap between two rechecks across the whole board.
    settings["min_age_hours"] = _positive_finite_float(settings.get("min_age_hours"), 72.0)
    settings["interval_minutes"] = _positive_finite_float(settings.get("interval_minutes"), 120.0)
    return settings


def resume_held_task_for_recheck(
    config: dict[str, Any], state: dict[str, Any], board: dict[str, Any], busy: set[str],
    provider_report: dict[str, Any] | None = None,
) -> bool:
    """Give the oldest hold with no remaining chair route one fresh look.

    A task the chair can still act on (a new helper, a CI recovery or a merged
    acceptance) stays with the chair. The owner either finishes the work or
    records a current blocker, which restarts the clock.
    """
    settings = held_recheck_settings(config)
    if not settings["enabled"]:
        return False
    now = datetime.now(timezone.utc)
    # Kept in a section the saved runtime state retains; ready_dispatcher is not.
    recovery = state.setdefault("deadlock_recovery", {})
    last = parse_runtime_timestamp(recovery.get("held_recheck_at"))
    if last is not None and (now - last).total_seconds() < float(settings["interval_minutes"]) * 60:
        return False
    min_age = float(settings["min_age_hours"])
    task_map = task_index_from_status(config, board)
    due = []
    for record in dependency_ready_blocked_task_records(config, board, limit=None, include_held=True):
        task, task_id = record["task"], record["task_id"]
        if (task_id in busy or record["candidate_ci_recovery"] or record["merged_acceptance_resume"]
                or not held_recheck_due(board, task, now=now, min_age_hours=min_age)):
            continue
        if record["action"] != "wait_for_parent_resolution" and not (
            record["action"] == "create_unblock_task"
            and chair_unblock_helper_reserved(board, task_map, task_id, record["kind"])
        ):
            continue
        owner_id = normalize_agent_id(record["owner"])
        owner_agent = (config.get("agents") or {}).get(owner_id)
        owner_name = display_name_for(config, owner_id) if owner_id else ""
        if (
            not owner_agent
            or not owner_name
            or display_name_is_legacy_alias(owner_name)
            or lane_dispatch_disabled(config, owner_id)
            or is_agent_dispatch_paused(
                config,
                state,
                owner_id,
                provider_report=provider_report,
                request_metadata=_new_request_metadata(config, agent_config_for(config, owner_id)),
            )
        ):
            continue
        clock = held_recheck_clock(board, task)
        if clock is None:
            continue
        due.append((clock, task_id, task))
    if not due:
        return False
    _, task_id, task = min(due, key=lambda item: item[:2])
    # One attempt per interval, successful or not, so a refused write cannot
    # repeat on every tick.
    recovery["held_recheck_at"] = utc_now()
    fingerprint, _ = open_blocker_fingerprint(board.get("blockers"), task_id)
    instruction = (
        "Recheck this hold: confirm whether the recorded blocker still exists, using current merges, runs and "
        "environments. If it is cleared, continue the task. Do every part that can be automated first. If a "
        "blocker remains, record it again with what you tried. This recheck grants no new authorization. Previous hold: "
    )
    message = instruction + brief_reason_text(task.get("next"), max_length=2400)
    result = run_task_board_command(
        config, "resume-blocked", [task_id, "in_progress", message],
        environ={"AI_NAME": "Supervisor", "TASK_RESUME_BASIS": HELD_RECHECK,
                 "TASK_CLAIM_SNAPSHOT": claim_snapshot(task), "TASK_HELD_BLOCKER": fingerprint,
                 "TASK_HELD_MIN_AGE_HOURS": str(min_age)},
    )
    write_activity_log(config, {
        "type": "held_recheck_resumed" if result.ok else "held_recheck_failed", "task_id": task_id,
        "message": "Owner asked to verify an old hold again." if result.ok else result.error,
    })
    return result.ok


def offer_tooling_release(config, state, status, approvals):
    """Use the existing release selector and systemd unit, once per reviewed SHA."""
    from control_plane.infra.reviewed_release import idle, reviewed_release
    if (config.get("supervisor", {}).get("auto_activate_reviewed_tooling") is not True
            or not idle(state, approvals)):
        return False
    root = config_path(config, "status_file").parent.resolve()
    if (root / ".artifacts/releases/active").resolve() != REPO_ROOT:
        return False
    recovery = state.setdefault("deadlock_recovery", {})
    attempts = recovery.setdefault("release_attempts", {})
    previous = recovery.pop("release_attempt", None)
    if previous:
        attempts[previous] = None
    for task in status.get("tasks", []):
        sha = reviewed_release(task)
        if not sha or sha in attempts or REPO_ROOT.name == "orchestrator-" + sha[:12]:
            continue
        # A timeout can mean the transient unit already started. A retry
        # for any deferred SHA is coordinated by the operator.
        attempts[sha] = task["id"]
        try:
            subprocess.run([
                "systemd-run", "--user", "--collect", "--quiet", "--unit=drts-tooling-activation",
                "--property=RuntimeMaxSec=900", "--working-directory=" + str(root),
                "--setenv=PATH=" + os.environ["PATH"], sys.executable, "-B",
                str(THIS_DIR / "bin/release-lifecycle.py"), "--repo-root", str(root),
                "reviewed", task["id"], "--pid", str(os.getpid()),
            ], check=True, capture_output=True, timeout=10)
        except (OSError, subprocess.SubprocessError) as exc:
            write_activity_log(config, {"type": "tooling_release_deferred", "task_id": task["id"], "sha": sha,
                                        "message": type(exc).__name__})
            return False
        write_activity_log(config, {"type": "tooling_release_requested", "task_id": task["id"], "sha": sha})
        return True
    return False


def reset_idle_clock(state):
    state.get("deadlock_recovery", {}).pop("idle", None)


def idle_interrupted(state):
    return (state.get("chair_review", {}).get("active_review")
            or state.get("queue", {}).get("events")
            or any(is_active_worker(w) for w in state.get("workers", {}).values())
            or any(v.get("kind") == "maintenance" for v in state.get("provider_pauses", {}).values()))


def idle_recovery(config: dict, state: dict, status: dict, report: dict, *, busy: bool) -> bool:
    """One bounded check on the existing dispatch path, after normal work got first pick."""
    recovery = state.setdefault("deadlock_recovery", {})
    clock = recovery.get("idle")
    settings = config.get("supervisor", {})
    if (busy or idle_interrupted(state)
            or not settings.get("deadlock_breaker_enabled", True)
            or not any(t.get("status") in {"blocked", "backlog", "todo", "acceptance", "in_progress", "review"}
                       for t in status.get("tasks", []))):
        reset_idle_clock(state)
        return False
    now = datetime.now(timezone.utc)
    last = parse_runtime_timestamp(clock.get("checked_at") or clock.get("since")) if clock else None
    if last is None or last > now:
        recovery["idle"] = {"since": utc_now()}
        # Runtime state is saved on every tick. Clock bookkeeping is not a dispatch.
        return False
    if (now - last).total_seconds() < 300:
        return False
    clock["checked_at"] = utc_now()
    approvals = load_approval_state(config)
    if pending_approval_items(approvals):
        reset_idle_clock(state)
        return False
    offered = offer_tooling_release(config, state, status, approvals)
    records = dependency_ready_blocked_task_records(config, status, limit=None)
    eligible = []
    for rec in records:
        if not rec.get("candidate_ci_recovery") or rec["task"].get("helper_parent"):
            continue
        rows = open_task_blockers(status.get("blockers"), rec["task_id"])
        if rows and all(row.get("kind") == "candidate_ci" for row in rows):
            eligible.append(rec)
    # The bus owns CI evidence. Only an explicit Chair action may resume
    # review, and it must observe GitHub again regardless of this result.
    if eligible:
        index = clock.get("ci_cursor", 0) % len(eligible)
        clock["ci_cursor"] = index + 1
        rec = eligible[index]
        identity = rec["candidate_ci_recovery"]
        ci_url = verified_candidate_ci_url(config, rec["task"], identity)
        observed = clock.setdefault("ci_observations", {})
        key = rec["task_id"]
        evidence = [identity["candidate_generation"], identity["blocker_fingerprint"], ci_url]
        if not ci_url:
            observed.pop(key, None)
        elif observed.get(key) != evidence:
            observed[key] = evidence
            write_activity_log(config, {
                "type": "idle_ci_observed", "task_id": key, "ci_run_url": ci_url,
                "candidate_sha": identity["candidate_sha"], "candidate_generation": identity["candidate_generation"],
                "message": "Candidate CI passed. The task remains blocked for Chair review.",
            })

    signature = operational_review_fingerprint(status, approvals, state)
    if signature != clock.get("signature"):
        clock["signature"] = signature
        write_activity_log(config, {
            "type": "idle_recovery_checked", "since": clock["since"],
            "dependency_ready_blocked": len(records), "ci_candidates": len(eligible),
            "task_ids": [r["task_id"] for r in records[:8]],
            "message": "No ready dispatch for five minutes. Rechecked dependencies, scope grants and CI.",
        })
        # Only retry a chair attempt that never found a lane. Do not erase a
        # completed review's cooldown, manufacture helper work or waive quotas.
        chair = state.get("chair_review") or {}
        blocked = chair.get("blocked") or {}
        if (records and blocked.get("reason") == "blocked_task_triage"
                and blocked.get("blocked_at", "") >= str(chair.get("last_attempt_at") or "")
                and choose_chair_reviewer(config, state, status, report, allow_primary_work_fallback=True)):
            chair.pop("cooldown_until", None)
            chair.pop("blocked", None)
            return True
    return offered


def dispatch_ready_tasks(
    config: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any] | None = None,
) -> bool:
    settings = ready_dispatch_settings(config)
    if not settings.get("enabled", True):
        reset_idle_clock(state)
        return False
    if disk_guard_dispatch_blocked(config, state):
        reset_idle_clock(state)
        return note_dispatch_blocked_by_disk_guard(config, state, "ready_dispatcher")

    status = load_status(config)
    schema = config.get("schema", {})
    tasks_path = schema.get("tasks_path", "tasks")
    task_id_field = schema.get("task_id_field", "id")
    owner_field = schema.get("assignee_field", "owner")
    reviewer_field = schema.get("reviewer_field", "reviewer")

    tasks = [task for task in status.get(tasks_path, []) if task.get(task_id_field)]
    task_map = {task.get(task_id_field): task for task in tasks}
    domain_policy = ReadyDispatchPolicy.from_config(config)
    active_statuses = set(ACTIVE_RUNTIME_STATUSES)
    max_dispatches_per_tick = max(1, int(settings.get("max_dispatches_per_tick", 4)))
    provider_report = load_provider_report(config) if provider_report is None else provider_report

    agent_ids = list(config.get("agents", {}).keys())
    dispatcher_state = state.setdefault("ready_dispatcher", {})
    start_cursor = 0
    if agent_ids:
        try:
            start_cursor = int(dispatcher_state.get("next_agent_cursor", 0)) % len(agent_ids)
        except (TypeError, ValueError):
            start_cursor = 0
    ordered_agent_ids = agent_ids[start_cursor:] + agent_ids[:start_cursor]
    _, active_task_agents = active_worker_indexes(state, active_statuses)
    pending_agents, pending_task_agents, pending_event_keys = outstanding_delivery_indexes(config, state)
    active_agent_counts = active_worker_agent_counts(state, active_statuses)
    pending_agent_counts = outstanding_delivery_agent_counts(config, state)
    occupied = {tid for tid, _ in active_task_agents | pending_task_agents if tid}
    agent_loads = agent_dispatch_loads(config, state, active_statuses)
    helper_settings = helper_claim_settings(config)
    claim_statuses = {str(v).lower() for v in helper_settings["task_statuses"]}
    if resume_approved_scopes(config, status, occupied) or resume_held_task_for_recheck(
        config, state, status, occupied, provider_report
    ):
        reset_idle_clock(state)
        return True
    unlocks = immediate_unlock_counts(task_map, domain_policy.dependency_done_statuses)
    priority_order = {"p0": 0, "critical": 0, "p1": 1, "high": 1, "p2": 2, "normal": 2, "p3": 3, "low": 3}
    seen = state.setdefault("seen_event_keys", {})
    changed = False
    dispatches = 0
    last_dispatched_agent_id: str | None = None

    # Ready tasks inherit the lane defaults. A concurrent request can be
    # pinned to a different, paused model without consuming this pool.
    def paused_for_new_work(agent_id: str) -> bool:
        return is_agent_dispatch_paused(
            config, state, agent_id, provider_report=provider_report,
            request_metadata=_new_request_metadata(config, agent_config_for(config, agent_id)),
        )

    def record_pending_dispatch(agent_id: str, target_agent: str, task_id: str, reason: str, event_key: str) -> None:
        seen[event_key] = utc_now()
        pending_event_keys.add(event_key)
        occupied.add(task_id)
        pending_agent_counts[agent_id] = pending_agent_counts.get(agent_id, 0) + 1
        priority = dispatch_reason_priority(reason)
        if priority is not None:
            agent_loads.setdefault(target_agent, []).append(priority)

    # Dispatch in rounds so one busy lane cannot consume the whole tick budget
    # before other eligible lanes get a chance to claim their next review/owner task.
    while dispatches < max_dispatches_per_tick:
        idle_agent_names: list[str] = []
        for agent_id in ordered_agent_ids:
            display_name = display_name_for(config, agent_id)
            lane_capacity = max_tasks_per_agent_for_lane(settings, agent_id)
            lane_load = active_agent_counts.get(agent_id, 0) + pending_agent_counts.get(agent_id, 0)
            if (
                display_name
                and lane_load < lane_capacity
                and not display_name_is_legacy_alias(display_name)
                and not paused_for_new_work(agent_id)
            ):
                idle_agent_names.append(display_name)

        round_progress = False
        for agent_id in ordered_agent_ids:
            if dispatches >= max_dispatches_per_tick:
                break
            lane_capacity = max_tasks_per_agent_for_lane(settings, agent_id)
            lane_load = active_agent_counts.get(agent_id, 0) + pending_agent_counts.get(agent_id, 0)
            if lane_load >= lane_capacity:
                continue
            if paused_for_new_work(agent_id):
                continue

            target_agent = display_name_for(config, agent_id)
            if not target_agent or display_name_is_legacy_alias(target_agent):
                continue
            candidates = []
            for index, task in enumerate(tasks):
                task_id = str(task.get(task_id_field) or "")
                if not task_id or task.get("external_gate") or task.get("waiting_for"):
                    continue
                if redispatch_is_deferred(
                    state.get("workers", {}), task_id, target_agent, config=config, task=task, tasks_by_id=task_map
                ):
                    continue
                task_status = str(task.get("status") or "").lower()
                task_owner = task.get(owner_field)
                task_reviewer = task.get(reviewer_field)

                # Keep one running or queued worker per task, even across role changes.
                if task_id in occupied:
                    continue
                if not task_is_dispatch_eligible_for_agent(task, target_agent):
                    continue

                normalized_task = {
                    **task,
                    "id": task_id,
                    "owner": task_owner,
                    "reviewer": task_reviewer,
                }
                decision = resolve_domain_dispatch_target(
                    normalized_task,
                    task_map,
                    domain_policy,
                )
                if decision is not None and decision.target_agent != target_agent:
                    decision = None
                reason = decision.reason.value if decision is not None else None
                priority = dispatch_reason_priority(reason)

                if reason and task_waiting_on_chair_reassignment(state, task, reason=reason, target_agent=target_agent):
                    continue

                helper_claim_plan = None
                if (
                    reason is None
                    and task_status in claim_statuses
                    and not task_waiting_on_chair_reassignment(state, task, reason=reason or "", target_agent=target_agent)
                ):
                    helper_claim_plan = proactive_claim_plan_for_idle_agent(
                        config,
                        task=task,
                        task_map=task_map,
                        idle_agent_name=target_agent,
                        idle_agent_names=idle_agent_names,
                        agent_loads=agent_loads,
                        helper_settings=helper_settings,
                        state=state,
                    )

                if helper_claim_plan:
                    reason = helper_claim_plan["reason"]
                    priority = dispatch_reason_priority(reason)
                if reason is None or priority is None:
                    continue
                event = build_dispatch_event(task, target_agent, reason, task_map)
                if event["key"] in pending_event_keys:
                    continue

                # Rank before mutating ownership. A helper cannot jump the queue
                # just because its task happened to occur first in the JSON.
                urgency = priority_order.get(str(task.get("priority") or "").lower(), 2)
                # Fill otherwise equivalent helper slots with existing independent
                # verification work. Never mint an extra task for an idle lane.
                verification = (task.get("task_class") == "verification"
                                and task.get("mutates_canonical") is False)
                rank = (priority, urgency, -unlocks.get(task_id, 0), bool(helper_claim_plan),
                        bool(helper_claim_plan) and not verification, index)
                candidates.append((rank, task, reason, helper_claim_plan, event))

            for _, task, reason, plan, event in sorted(candidates, key=lambda item: item[0]):
                task_id = str(task[task_id_field])
                if plan:
                    before_owner, before_reviewer = task.get(owner_field), task.get(reviewer_field)
                    message = (f"Availability-first reassignment: {target_agent} claimed {task_id} "
                               f"while {plan['assigned_agent']} was unavailable or occupied.")
                    if not persist_task_reassignment(
                        config, task_id=task_id, new_owner=plan["new_owner"], new_reviewer=plan["new_reviewer"],
                        message=message, handoff_to=plan["handoff_to"], handoff_from=plan["handoff_from"],
                        observed=task,
                    ):
                        continue
                    task[owner_field], task[reviewer_field] = plan["new_owner"], plan["new_reviewer"]
                    remember_chair_reassignment_guard(
                        config, state, task_id=task_id, role=plan["claim_role"],
                        from_agent=plan["handoff_from"], to_agent=plan["handoff_to"],
                    )
                    changed = True
                    write_activity_log(config, {
                        "type": "task_proactive_rebalanced", "task_id": task_id, "message": message,
                        "from_owner": before_owner, "to_owner": plan["new_owner"],
                        "from_reviewer": before_reviewer, "to_reviewer": plan["new_reviewer"],
                        "claim_role": plan["claim_role"],
                    })
                    event = build_dispatch_event(task, target_agent, reason, task_map)
                if event["key"] not in pending_event_keys and queue_delivery_event(config, event):
                    record_pending_dispatch(agent_id, target_agent, task_id, reason, event["key"])
                    changed = True
                    round_progress = True
                    last_dispatched_agent_id = agent_id
                    dispatches += 1
                    if lane_load + 1 >= lane_capacity and target_agent in idle_agent_names:
                        idle_agent_names.remove(target_agent)
                break

        if not round_progress:
            break

    if agent_ids:
        if last_dispatched_agent_id is not None:
            dispatcher_state["next_agent_cursor"] = (agent_ids.index(last_dispatched_agent_id) + 1) % len(agent_ids)
        else:
            dispatcher_state["next_agent_cursor"] = start_cursor

    busy = bool(changed or occupied or pending_agents or pending_event_keys)
    return idle_recovery(config, state, status, provider_report, busy=busy) or changed


def _has_any_dispatchable_lane(
    config: dict[str, Any],
    state: dict[str, Any],
    provider_report: dict[str, Any] | None = None,
) -> bool:
    settings = ready_dispatch_settings(config)
    report = load_provider_report(config) if provider_report is None else provider_report
    for agent_id, agent in (config.get("agents", {}) or {}).items():
        configured_display_name = str(agent.get("display_name") or agent.get("name") or agent_id).strip()
        if not configured_display_name or display_name_is_legacy_alias(configured_display_name):
            continue
        normalized = normalize_agent_id(agent_id)
        if is_agent_dispatch_paused(config, state, normalized, provider_report=report):
            continue
        if not agent_supports_auto_delivery(config, report, normalized):
            continue
        if max_tasks_per_agent_for_lane(settings, normalized) <= 0:
            continue
        return True
    return False


def break_full_deadlock(
    config: dict[str, Any],
    state: dict[str, Any],
    status: dict[str, Any],
    provider_report: dict[str, Any] | None = None,
) -> bool:
    """Last-resort recovery when no worker occupies a slot and no runnable queue
    event remains (suspended approval bindings are retained), backlog remains, and either
    - chairman review is blocked for lack of a dispatch-capable lane
    - provider pauses are present while no dispatch-capable lane is available.

    Forces a fresh recovery probe and clears auth pauses the probe now reports
    healthy. Login readiness does not establish quota recovery, so quota pauses
    remain. If nothing recovers, raises a loud operator-attention
    escalation instead of sitting silently at zero workers. Rate-limited by a
    cooldown so genuinely dead lanes are not thrashed."""
    settings = config.get("supervisor", {})
    if not settings.get("deadlock_breaker_enabled", True):
        return False
    recovery = state.get("deadlock_recovery", {})
    if recovery.get("operator_attention") and _has_any_dispatchable_lane(
        config, state, provider_report=provider_report
    ):
        recovery.pop("operator_attention")
        write_activity_log(config, {
            "type": "deadlock_recovered",
            "message": "A lane is dispatchable again; cleared stale all-lanes-paused attention.",
        })
        return True
    active_statuses = {str(v) for v in ready_dispatch_settings(config).get("active_worker_statuses", [])}
    active_agents, _ = active_worker_indexes(state, active_statuses & OCCUPIED_WORKER_STATUSES)
    if active_agents:
        return False
    suspended_events = active_worker_queue_event_ids(state, {"suspended_approval"})
    if any(event_id not in suspended_events for event_id in state.get("queue", {}).get("events", {})):
        return False

    chair_blocked = bool(state.get("chair_review", {}).get("blocked"))
    if not chair_blocked:
        if not active_provider_pause_records(state):
            return False
        if _has_any_dispatchable_lane(config, state, provider_report=provider_report):
            return False

    if not _has_dispatchable_backlog(status):
        return False
    rec = state.setdefault("deadlock_recovery", {})
    cooldown = float(settings.get("deadlock_breaker_cooldown_seconds", 1800))
    last_attempt = parse_runtime_timestamp(rec.get("last_attempt_at"))
    now = datetime.now(timezone.utc)
    if last_attempt is not None and (now - last_attempt).total_seconds() < cooldown:
        return False
    rec["last_attempt_at"] = utc_now()
    if chair_blocked:
        console_log(
            "FULL DEADLOCK detected (0 occupied worker slots, no runnable queue event, chair review "
            "blocked, backlog pending) - forcing recovery probe",
            quiet=False,
        )
    else:
        console_log(
            "FULL DEADLOCK detected (0 occupied worker slots, no runnable queue event, paused lanes present, "
            "no chair review blocked marker, backlog pending) - forcing recovery probe",
            quiet=False,
        )
    fresh_report = _force_recovery_probe(config)
    # An auth probe cannot establish that an independent quota has reset.
    paused_lanes = set()
    auth_keys: dict[str, list[str]] = {}
    for key, entry in _lane_pause_items(state):
        lane = str(entry.get("lane_id") or key)
        paused_lanes.add(lane)
        if entry.get("kind") == "auth":
            auth_keys.setdefault(lane, []).append(key)
    paused = sorted(paused_lanes)
    recovered = [lane for lane in sorted(auth_keys) if _lane_probe_healthy(config, fresh_report, lane) is True]
    for agent_id in recovered:
        clear_provider_pause(state, agent_id, pause_keys=auth_keys[agent_id])
    if recovered:
        rec.pop("operator_attention", None)
        console_log(f"deadlock breaker cleared lanes {recovered} via fresh healthy probe", quiet=False)
        write_activity_log(config, {
            "type": "deadlock_recovered",
            "message": f"Full-deadlock recovery cleared paused lanes {recovered} after a healthy probe.",
            "agents": recovered,
        })
        return True
    prior = rec.get("operator_attention") or {}
    rec["operator_attention"] = {
        "since": prior.get("since") or utc_now(),
        "reason": "All lanes paused and none auto-recoverable (probe unhealthy). "
                  "Manual fix needed: re-login auth lanes and/or restore quota.",
        "paused": paused,
    }
    console_log(
        "OPERATOR ATTENTION REQUIRED: full orchestrator deadlock and no lane is "
        f"auto-recoverable. Paused lanes: {paused}",
        quiet=False,
    )
    write_activity_log(config, {
        "type": "operator_attention_required",
        "message": "Full orchestrator deadlock: 0 workers, all lanes paused, none auto-recoverable.",
        "paused": paused,
    })
    return True
def supervisor_tick_ports() -> SupervisorTickPorts:
    return SupervisorTickPorts(
        utc_now=utc_now,
        current_pid=os.getpid,
        notify=_sd_notify,
        load_runtime_state=load_runtime_state,
        save_runtime_state=save_runtime_state,
        refresh_control_plane_summary=refresh_control_plane_summary,
        load_status=load_status,
        load_provider_report=load_provider_report,
        safe_load_approval_state=safe_load_approval_state,
        ensure_candidate_lifecycle_migration=ensure_candidate_lifecycle_migration,
        write_supervisor_pid=write_supervisor_pid,
        write_activity_log=write_activity_log,
        console_log=console_log,
        desired_focus_mode=desired_focus_mode_from_status,
        update_mode_metadata=update_supervisor_mode_metadata,
        reap_finished_children=reap_finished_children,
        maintain_disk_guard=maintain_disk_guard,
        expire_provider_pauses=expire_provider_pauses,
        prune_stale_approvals=prune_stale_approvals,
        run_scan=run_scan,
        poll_workers=poll_workers,
        cleanup_inactive_worker_worktrees=cleanup_inactive_worker_worktrees,
        reconcile_queue_records=reconcile_queue_records,
        prune_event_queue=prune_event_queue,
        prune_completed_dispatch_pauses=prune_completed_dispatch_pauses,
        prune_unmatched_provider_pauses=prune_unmatched_provider_pauses,
        prune_failure_streaks=prune_failure_streaks,
        refresh_chair_review_state=refresh_chair_review_state,
        ensure_planning_baton_dispatch=ensure_planning_baton_dispatch,
        queue_chair_review=queue_chair_review,
        break_full_deadlock=break_full_deadlock,
        dispatch_ready_tasks=dispatch_ready_tasks,
        process_queue=process_queue,
        sync_github_bus=sync_github_bus,
        trim_worker_history=trim_worker_history,
        trim_seen_events=trim_seen_events,
        log_runtime_summary=log_runtime_summary,
    )


class SupervisorTickFailureLimit(Exception):
    """Raised when consecutive ticks fail and the loop should stop deliberately."""


def _record_tick_failure(
    config: dict[str, Any], exc: BaseException, *, consecutive: int, limit: int
) -> None:
    """Log a failed tick loudly enough to diagnose without stopping the fleet."""
    detail = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
    console_log(
        f"supervisor tick failed ({consecutive}/{limit}): {type(exc).__name__}: {exc}",
        quiet=False,
    )
    console_log(detail.rstrip(), quiet=False)
    try:
        write_activity_log(
            config,
            {
                "type": "supervisor_tick_failed",
                "message": f"{type(exc).__name__}: {exc}",
                "consecutive_failures": consecutive,
                "failure_limit": limit,
                "traceback": detail[-4000:],
            },
        )
    except Exception:  # noqa: BLE001 - logging the failure must not mask it
        pass


def run_once(
    config: dict[str, Any],
    *,
    watch: bool,
    replay: bool = False,
    quiet: bool = False,
    verbose: bool = False,
    once: bool = False,
    manage_pid_file: bool = True,
) -> bool:
    result = SupervisorTickRunner(supervisor_tick_ports()).run(
        config,
        SupervisorTickOptions(
            watch=watch,
            replay=replay,
            quiet=quiet,
            verbose=verbose,
            once=once,
            manage_pid_file=manage_pid_file,
        ),
    )
    return result.changed


def _config_revision(paths: tuple[Path, ...]) -> tuple:
    result = []
    for path in paths:
        try:
            info = path.stat()
            result.append((info.st_ino, info.st_mtime_ns, info.st_size))
        except OSError:
            result.append(None)
    return tuple(result)


def _validate_model_reload(current: dict, candidate: dict) -> list[str]:
    # Build the only permitted diff from the trusted running configuration.
    # Never execute a new binary, change accounts or alter permissions on reload.
    expected = deepcopy(current)
    changed = []
    for name, provider in expected.get("providers", {}).items():
        if provider.get("delivery_mode") != "codex" or not isinstance(provider.get("codex"), dict):
            continue
        settings = candidate["providers"][name]["codex"]
        model = settings.get("model")
        if model != provider["codex"].get("model"):
            if not isinstance(model, str) or not model.strip() or model != model.strip():
                raise ValueError("invalid model")
            provider["codex"]["model"] = model
            changed.append(name)
    # Dict equality alone treats 1 as True and 0 as False.
    if json.dumps(expected, sort_keys=True) != json.dumps(candidate, sort_keys=True):
        raise RuntimeError("restart required")
    for name in changed:
        settings = expected["providers"][name]["codex"]
        _, _, _, error = preflight(settings, settings["model"], config_path(current, "status_file").parent)
        if error:
            raise ValueError(error)
    return changed


class ModelReload:
    """Watch the same two inputs as load_config, only between supervisor ticks."""

    def __init__(self, config_file: str | None):
        self.config_file = config_file
        self.paths = (resolve_path(config_file) or DEFAULT_CONFIG_PATH, LOCAL_CONFIG_PATH)
        self.applied = self.observed = _config_revision(self.paths)
        self.retry_at = 0.0
        self.last_error = ""

    def poll(self, current: dict) -> dict:
        revision = _config_revision(self.paths)
        if revision != self.observed:
            self.observed, self.retry_at, self.last_error = revision, 0.0, ""
            return current  # require two stable observations across ticks
        if revision == self.applied or time.monotonic() < self.retry_at:
            return current
        error = ""
        try:
            if any(old and not new for old, new in zip(self.applied, revision)):
                raise ValueError("missing configuration")
            candidate = load_config(self.config_file, strict_document=True)
            changed = _validate_model_reload(current, candidate)
            if revision != _config_revision(self.paths):
                return current
        except RecursionError:
            error = "Invalid or incomplete configuration."
        except RuntimeError:
            error = "Change outside Codex model settings requires supervisor restart."
        except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
            error = str(exc) if str(exc).startswith(PREFLIGHT_PREFIX) else "Invalid or incomplete configuration."
        if error:
            self.retry_at = time.monotonic() + 60
            if error != self.last_error:
                console_log(f"Keeping current configuration. {error}", quiet=False)
                self.last_error = error
            return current
        self.applied = revision
        if changed:
            console_log(f"Reloaded Codex models for future workers on {', '.join(changed)}.", quiet=False)
        return candidate


def main() -> int:
    global SUPERVISOR_LOG_QUIET
    args = parse_args()
    SUPERVISOR_LOG_QUIET = args.quiet
    reload_models = ModelReload(args.config)
    config = load_config(args.config)
    manage_pid_file = not args.once
    if manage_pid_file:
        terminate_older_supervisors(config)
        atexit.register(clear_supervisor_pid, config)
        install_supervisor_signal_handlers()
        write_supervisor_pid(config)
    poll_interval = args.poll_interval or float(config.get("supervisor", {}).get("poll_interval_seconds", 2.0))
    console_log(
        f"starting supervisor pid={os.getpid()} poll_interval={poll_interval:.1f}s config={args.config}",
        quiet=args.quiet,
    )
    # A tick touches every subsystem and reads files written by models, workers
    # and other tools. Letting one unexpected exception leave this loop made the
    # fleet's availability equal to the least robust line on that path: a single
    # malformed decision packet stopped dispatch for nine hours, because the file
    # was re-read on each restart until systemd gave up retrying.
    #
    # Contain a failed tick and keep going, but do not spin in the dark: if
    # nothing has succeeded for `tick_failure_limit` ticks in a row, stop on
    # purpose with a reason, which is diagnosable in a way a crash loop is not.
    failure_limit = max(
        1, int(config.get("supervisor", {}).get("tick_failure_limit", 10))
    )
    consecutive_failures = 0

    def guarded_tick(**kwargs: Any) -> None:
        nonlocal consecutive_failures
        try:
            if manage_pid_file and config.get("supervisor", {}).get("auto_activate_reviewed_tooling", False):
                import fcntl
                # Serialize the last idle observation and stop with the tick
                # that can enqueue and launch work. SIGTERM interrupts flock.
                with (config_path(config, "state_file").parent / "rollover.lock").open("a") as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX)
                    run_once(config, **kwargs)
            else:
                run_once(config, **kwargs)
        except (SupervisorShutdown, KeyboardInterrupt):
            raise
        except Exception as exc:  # noqa: BLE001 - one bad tick must not stop the fleet
            consecutive_failures += 1
            _record_tick_failure(
                config, exc, consecutive=consecutive_failures, limit=failure_limit
            )
            if consecutive_failures >= failure_limit:
                raise SupervisorTickFailureLimit(
                    f"{consecutive_failures} consecutive supervisor ticks failed; "
                    f"last error: {type(exc).__name__}: {exc}"
                ) from exc
        else:
            consecutive_failures = 0

    try:
        guarded_tick(
            watch=not args.no_watch,
            replay=args.replay,
            quiet=args.quiet,
            verbose=args.verbose,
            once=args.once,
            manage_pid_file=manage_pid_file,
        )
        if args.once:
            return 0
        while True:
            time.sleep(poll_interval)
            config = reload_models.poll(config)
            guarded_tick(
                watch=not args.no_watch,
                replay=False,
                quiet=args.quiet,
                verbose=args.verbose,
                once=False,
                manage_pid_file=True,
            )
    except SupervisorShutdown as exc:
        console_log(f"stopping supervisor after {exc.reason}", quiet=args.quiet)
        suspend_supervisor_signal_handlers()
        mark_supervisor_stopped(config, reason=exc.reason, signum=exc.signum, terminate_workers=True)
        return 128 + exc.signum
    except SupervisorTickFailureLimit as exc:
        console_log(f"stopping supervisor: {exc}", quiet=False)
        try:
            write_activity_log(
                config,
                {"type": "supervisor_tick_failure_limit", "message": str(exc)},
            )
        except Exception:  # noqa: BLE001
            pass
        return 1
    finally:
        if manage_pid_file:
            clear_supervisor_pid(config)


if __name__ == "__main__":
    raise SystemExit(main())
