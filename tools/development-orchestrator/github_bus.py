#!/usr/bin/env python3
from __future__ import annotations

import hashlib
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from common import parse_iso_utc as _parse_iso
from typing import Any, NamedTuple

from common import (
    ROOT,
    SOURCE_ROOT,
    agent_config_for,
    command_exists,
    config_path,
    load_config,
    load_json,
    load_status,
    normalize_agent_id,
    relpath,
    render_template,
    run_command,
    selected_shared_files,
    utc_now,
    write_activity_log,
    write_json,
)
from github_command_parser import GitHubCommand, parse_command
from github_job_reconciliation import (
    _CHECK_RUN_API_URL_RE,
    _JOB_API_URL_RE,
    _RUN_API_URL_RE,
    _is_positive_int,
    _merge_repo_identity,
    _non_empty_str,
    _parse_github_actions_check_url,
    _parse_iso_utc,
    _parse_positive_int_str,
    _validate_attempt_jobs_payload,
    _validate_run_identity,
    _validate_run_timestamps,
    reconcile_contradictory_action_checks,
)
from control_plane.domain.chair_policy import (
    candidate_ci_blockers_recoverable, candidate_ci_recovery_identity, github_actions_run_id, retained_ci_retry,
)
from control_plane.domain.dispatch_policy import claim_snapshot, material_task_fingerprint
from control_plane.domain.task_records import _task_branch, implementation_owners
from control_plane.domain.worker_lifecycle import is_active_worker
from control_plane.infra.queue_repo import enqueue_event
from control_plane.infra.worktree_maintenance import (
    _worktree_archive_path, _worktree_root_stat, worktree_cleanup_settings,
)
from control_plane.usecases.task_board_commands import run_task_board_command
from watch_events import render_wakeup_message

COMMENT_MARKER = "<!-- pantheon-bus -->"
FULL_CI_APPROVAL_MARKER_FMT = "<!-- pantheon-full-ci-approval pr={pr} sha={sha} -->"
FULL_CI_REVOKED_MARKER_FMT = "<!-- pantheon-full-ci-revoked pr={pr} sha={sha} -->"
UI_E2E_WORKFLOW = ".github/workflows/ci-integ.yml"
UI_E2E_ENVIRONMENT = "ui-e2e-after-approval"
MAX_PROCESSED_IDS = 2000
MAX_PRE_APPROVAL_RUN_KEYS = 20


class GitHubBusError(RuntimeError):
    pass


class GitHubBusOffline(GitHubBusError):
    pass


def _iso_now_dt() -> datetime:
    return datetime.now(timezone.utc).replace(microsecond=0)


def default_bus_state() -> dict[str, Any]:
    return {
        "version": 1,
        "repo": None,
        "last_sync_at": None,
        "offline_until": None,
        "last_error": None,
        "processed_review_ids": [],
        "processed_comment_ids": [],
        "processed_webhook_deliveries": [],
        "tasks": {},
    }


def load_bus_state(config: dict[str, Any]) -> dict[str, Any]:
    path = config_path(config, "github_bus_state")
    state = load_json(path, default=default_bus_state()) or {}
    merged = default_bus_state()
    merged.update(state)
    merged.setdefault("tasks", {})
    merged.setdefault("processed_review_ids", [])
    merged.setdefault("processed_comment_ids", [])
    merged.setdefault("processed_webhook_deliveries", [])
    return merged


def save_bus_state(config: dict[str, Any], state: dict[str, Any]) -> None:
    pruned_tasks: dict[str, Any] = {}
    for task_id, entry in (state.get("tasks") or {}).items():
        if any(
            (
                entry.get("review_pr"),
                entry.get("ops_issue"),
                entry.get("last_review_hash"),
                entry.get("last_issue_hash"),
                entry.get("candidate_stall_observation"),
                entry.get("full_ci_trigger"),
                entry.get("full_ci_attested"),
                entry.get("partial_draft_reruns"),
                entry.get("pre_approval_run_ids"),
            )
        ):
            pruned_tasks[task_id] = entry
    state["tasks"] = pruned_tasks
    state["last_sync_at"] = utc_now()
    state["processed_review_ids"] = state.get("processed_review_ids", [])[-MAX_PROCESSED_IDS:]
    state["processed_comment_ids"] = state.get("processed_comment_ids", [])[-MAX_PROCESSED_IDS:]
    state["processed_webhook_deliveries"] = state.get("processed_webhook_deliveries", [])[-MAX_PROCESSED_IDS:]
    write_json(config_path(config, "github_bus_state"), state)


def trim_text(value: str | None, limit: int = 400) -> str:
    if not value:
        return ""
    text = re.sub(r"\s+", " ", value).strip()
    if len(text) <= limit:
        return text
    return text[: limit - 3].rstrip() + "..."


_HTTP_STATUS_IN_TEXT_RE = re.compile(r"\bhttp\s+(\d{3})\b", re.IGNORECASE)


def classify_candidate_read_error(exc: Exception) -> str:
    """A safe, de-identified label for an isolated single-candidate GitHub
    read failure (DEV-FIX-1992273A4B060926).

    Raw `gh` stderr can carry account identifiers, emails, or other repo
    detail that must never land in the activity log. Every per-candidate
    isolation site logs only this classification -- never `str(exc)` -- plus
    the already-structured, safe locating fields (task_id, github_pr).
    """
    text = str(exc)
    match = _HTTP_STATUS_IN_TEXT_RE.search(text)
    if match:
        return f"github_http_{match.group(1)}"
    if "did not return" in text.lower():
        return "malformed_response"
    return "github_read_error"


def note_workflow_run_lookup_failure(
    config: dict[str, Any],
    unverified_candidates: set[str] | None,
    task_id: Any,
    pr_number: int,
) -> None:
    """Record a single candidate's unverifiable CI read (DEV-FIX-1992273A4B060926
    F1/F1d).

    `candidate_pr_observation`/`candidate_ci_status` set
    `workflowRunLookupFailed` on the observation for several distinct reasons
    that all amount to the same thing -- this round's CI evidence for this
    one candidate cannot be trusted: the Actions fetch itself failing, a
    fetch that succeeded but returned data foreign to this head (missing,
    conflicting, or foreign-head workflow runs), or the PR read itself
    reporting a state/check-rollup shape `gh` never legitimately returns.
    Every call site that reads that flag isolates it the same de-identified
    way: mark the task unverified for the rest of this sync cycle (so a
    later, unrelated stage never treats a stale board field as freshly
    reconfirmed) and log only the PR number and task id, never raw GitHub
    response text.
    """
    if unverified_candidates is not None:
        unverified_candidates.add(str(task_id))
    write_activity_log(
        config,
        {
            "type": "github_candidate_workflow_run_lookup_failed",
            "task_id": task_id,
            "message": (
                f"PR #{pr_number} CI evidence unavailable or unverifiable this round; "
                "not trusting CI evidence."
            ),
            "github_pr": pr_number,
        },
    )


def infer_repo_slug(config: dict[str, Any], bus_state: dict[str, Any]) -> str | None:
    configured = (config.get("github_bus", {}) or {}).get("repo")
    if configured:
        return str(configured)
    if bus_state.get("repo"):
        return str(bus_state["repo"])
    proc = run_command(["git", "remote", "get-url", "origin"], cwd=ROOT)
    if proc.returncode != 0:
        return None
    remote = (proc.stdout or "").strip()
    patterns = [
        re.compile(r"github\.com[:/](?P<owner>[^/]+)/(?P<repo>[^/.]+)(?:\.git)?$"),
    ]
    for pattern in patterns:
        match = pattern.search(remote)
        if match:
            return f"{match.group('owner')}/{match.group('repo')}"
    return None


def default_branch(config: dict[str, Any]) -> str:
    bus_cfg = config.get("github_bus", {}) or {}
    configured = bus_cfg.get("default_branch")
    if configured:
        return str(configured)
    proc = run_command(["git", "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd=ROOT)
    if proc.returncode == 0:
        ref = (proc.stdout or "").strip()
        if "/" in ref:
            return ref.rsplit("/", 1)[-1]
    return "main"


def current_branch() -> str | None:
    proc = run_command(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=ROOT)
    if proc.returncode != 0:
        return None
    branch = (proc.stdout or "").strip()
    return branch or None


def branch_exists(branch: str) -> bool:
    proc = run_command(["git", "show-ref", "--verify", f"refs/heads/{branch}"], cwd=ROOT)
    return proc.returncode == 0


def branch_has_diff(base: str, branch: str) -> bool:
    proc = run_command(["git", "rev-list", "--count", f"{base}..{branch}"], cwd=ROOT)
    if proc.returncode != 0:
        return False
    try:
        return int((proc.stdout or '0').strip() or '0') > 0
    except ValueError:
        return False


def run_gh_process(args: list[str], *, timeout_seconds: float) -> subprocess.CompletedProcess[str]:
    # Avoid subprocess.run(..., timeout=...) here: if gh gets wedged in I/O,
    # subprocess.run waits on teardown and can stall the supervisor heartbeat.
    with tempfile.TemporaryFile() as stdout_handle, tempfile.TemporaryFile() as stderr_handle:
        process = subprocess.Popen(
            ["gh", *args],
            cwd=str(ROOT),
            stdout=stdout_handle,
            stderr=stderr_handle,
            start_new_session=True,
        )
        try:
            process.wait(timeout=timeout_seconds)
        except subprocess.TimeoutExpired as exc:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                process.wait(timeout=0.2)
            except subprocess.TimeoutExpired:
                pass
            raise exc

        stdout_handle.seek(0)
        stderr_handle.seek(0)
        stdout = stdout_handle.read().decode("utf-8", errors="replace")
        stderr = stderr_handle.read().decode("utf-8", errors="replace")
        return subprocess.CompletedProcess(["gh", *args], process.returncode or 0, stdout, stderr)


# Connectivity, auth, and rate-limit failures are global: they apply to
# every candidate in this round, not just the one being read when `gh`
# reported them. They must reach the caller's offline backoff rather than
# being isolated as a single candidate's bad read (DEV-FIX-1992273A4B060926).
# Prior rounds only matched specific `gh` phrasings for these failures, which
# missed other equally-valid wordings for the exact same condition (e.g.
# "HTTP 401: Unauthorized" with no "bad credentials"/"requires authentication"
# text at all). Detecting the HTTP status code itself, not just one vendor's
# chosen phrase for it, covers every wording of the same global condition.
_GLOBAL_GITHUB_FAILURE_MARKERS = (
    "error connecting to api.github.com",
    "check your internet connection",
    "dial tcp",
    "no such host",
    "bad credentials",
    "requires authentication",
    "rate limit exceeded",
    "too many requests",
    "exceeded a secondary rate limit",
)
# 401 (auth failure) and 429 (rate limited) are unconditionally global: no
# wording of either ever describes a single candidate's own state. 403 is
# ambiguous -- it is also returned for an ordinary single-resource permission
# denial -- so it only counts as global alongside an explicit rate-limit or
# abuse-detection signal in the same message.
_UNCONDITIONAL_GLOBAL_HTTP_STATUS = frozenset({"401", "429"})
_RATE_LIMIT_SIGNAL_RE = re.compile(r"rate limit|abuse detection", re.IGNORECASE)


def _is_global_github_failure(combined: str) -> bool:
    lowered = combined.lower()
    if any(marker in lowered for marker in _GLOBAL_GITHUB_FAILURE_MARKERS):
        return True
    status_match = _HTTP_STATUS_IN_TEXT_RE.search(combined)
    if not status_match:
        return False
    status = status_match.group(1)
    if status in _UNCONDITIONAL_GLOBAL_HTTP_STATUS:
        return True
    if status == "403" and _RATE_LIMIT_SIGNAL_RE.search(combined):
        return True
    return False


def run_gh(args: list[str], *, allow_offline: bool = True) -> subprocess.CompletedProcess[str]:
    if not command_exists("gh"):
        # A missing `gh` binary fails every candidate's read the same way,
        # not just the one being attempted right now -- it is exactly the
        # kind of global condition the offline backoff exists for, not a
        # per-candidate read error to isolate and retry immediately
        # (DEV-FIX-1992273A4B060926).
        message = "GitHub CLI `gh` is not installed."
        if allow_offline:
            raise GitHubBusOffline(message)
        raise GitHubBusError(message)
    timeout_seconds = 8.0
    try:
        cfg = load_config()
        timeout_seconds = float((cfg.get("github_bus", {}) or {}).get("command_timeout_seconds", 8))
    except Exception:
        timeout_seconds = 8.0
    try:
        proc = run_gh_process(args, timeout_seconds=timeout_seconds)
    except subprocess.TimeoutExpired as exc:
        message = f"GitHub CLI timed out after {int(timeout_seconds)}s while running: gh {' '.join(args)}"
        if allow_offline:
            raise GitHubBusOffline(message) from exc
        raise GitHubBusError(message) from exc
    if proc.returncode == 0:
        return proc
    combined = f"{proc.stdout or ''}\n{proc.stderr or ''}".strip()
    # `gh`'s own exit-code contract (`gh help exit-codes`) reserves 4 for
    # "the command requires authentication" unconditionally -- it is a
    # global identity failure regardless of what wording that particular
    # `gh` version put in stderr, so it must reach the offline backoff
    # the same way the 401/429 status-code and phrase markers below do
    # (DEV-FIX-1992273A4B060926).
    if allow_offline and (proc.returncode == 4 or _is_global_github_failure(combined)):
        raise GitHubBusOffline(trim_text(combined, 600))
    raise GitHubBusError(trim_text(combined, 600))


def gh_json(args: list[str]) -> Any:
    proc = run_gh(args)
    text = (proc.stdout or "").strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        # A single candidate's response being truncated/invalid JSON is that
        # candidate's own bad read, not a global outage -- it must isolate
        # like any other malformed response, never propagate past the
        # per-candidate catch as a raw, unclassified exception
        # (DEV-FIX-1992273A4B060926).
        raise GitHubBusError(f"GitHub did not return parseable JSON ({exc.__class__.__name__})") from exc


def ensure_temp_body(text: str) -> Path:
    handle = tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".md", delete=False)
    handle.write(text)
    handle.flush()
    handle.close()
    return Path(handle.name)


def task_bus_entry(bus_state: dict[str, Any], task_id: str) -> dict[str, Any]:
    return bus_state.setdefault("tasks", {}).setdefault(
        task_id,
        {
            "review_pr": None,
            "ops_issue": None,
            "last_review_hash": None,
            "last_issue_hash": None,
        },
    )


def build_template_body(config: dict[str, Any], template_key: str, variables: dict[str, Any]) -> str:
    template_rel = config.get("github_bus", {}).get("templates", {}).get(template_key)
    if not template_rel:
        raise GitHubBusError(f"Missing github_bus template config for {template_key}")
    template_path = SOURCE_ROOT / template_rel
    return render_template(template_path, variables).strip() + "\n"


def reviewer_handles(config: dict[str, Any], task: dict[str, Any]) -> list[str]:
    mapping = (config.get("github_bus", {}) or {}).get("reviewers", {}) or {}
    return list(mapping.get(task.get("reviewer"), []) or [])


def edit_label_args(labels: list[str]) -> list[str]:
    args: list[str] = []
    for label in labels:
        args.extend(["--add-label", label])
    return args


# repo -> labels this process gave up on, so it stops sending them
_LABELS_UNAVAILABLE: dict[str, set[str]] = {}
_MISSING_LABEL_RE = re.compile(r"'([^']+)' not found")


def usable_labels(repo: str, labels: list[str]) -> list[str]:
    """Drop labels this process already failed to create on `repo`.

    Pure filter, no API calls: the happy path must stay at one `gh` call, which
    is the ordering the bus tests pin -- create the PR or issue first, attach
    optional metadata second.
    """
    blocked = _LABELS_UNAVAILABLE.get(repo, set())
    return [label for label in labels if label not in blocked]


def repair_missing_label(
    config: dict[str, Any], repo: str, labels: list[str], exc: Exception
) -> bool:
    """Create the label `exc` complained about. True if the caller should retry.

    Every configured label was absent from this repository, so each sync failed
    the whole `gh pr edit` call and logged `'pantheon-bus' not found` -- twenty
    times in one hour, while every PR synced fine immediately afterwards without
    its labels. The noise mattered more than the labels did: it was twenty of the
    twenty-one failure events in that window, which is enough to bury a real one.

    So: create the label and retry once. If creation is impossible -- no
    permission, read-only token -- record that once and stop sending the label,
    which degrades to unlabelled PRs instead of a permanent error stream.
    """
    match = _MISSING_LABEL_RE.search(str(exc))
    if not match:
        return False
    label = match.group(1)
    if label not in labels:
        return False

    try:
        run_gh(["label", "create", label, "--repo", repo])
    except GitHubBusOffline:
        # A global outage is not this label's problem to isolate; let the
        # caller apply the usual backoff (DEV-FIX-1992273A4B060926).
        raise
    except GitHubBusError as create_exc:
        _LABELS_UNAVAILABLE.setdefault(repo, set()).add(label)
        write_activity_log(
            config,
            {
                "type": "github_bus_label_unavailable",
                "message": (
                    f"label {label!r} is missing and could not be created; "
                    f"continuing without it: {create_exc}"
                ),
                "github_repo": repo,
            },
        )
        return False

    write_activity_log(
        config,
        {
            "type": "github_bus_label_created",
            "message": f"created missing bus label {label!r}",
            "github_repo": repo,
        },
    )
    return True


def review_branch_for_task(config: dict[str, Any], status: dict[str, Any], task: dict[str, Any]) -> str | None:
    candidate_branch = str(task.get("candidate_branch") or "").strip()
    if candidate_branch and candidate_branch != "not_applicable":
        return candidate_branch
    meta = task.get("github") or {}
    explicit = meta.get("head_branch")
    if explicit and branch_exists(str(explicit)):
        return str(explicit)

    owner = task.get("owner")
    for agent in status.get("agents", []):
        if agent.get("name") == owner:
            branch = agent.get("branch")
            if branch and branch_exists(str(branch)):
                return str(branch)

    branch = current_branch()
    if branch and branch != default_branch(config):
        return branch
    return None


def parse_number_from_url(url: str) -> int | None:
    match = re.search(r"/(issues|pull)/(\d+)$", url)
    if match:
        return int(match.group(2))
    return None


def _coerce_pr_number(value: Any) -> int | None:
    """Validate a PR/issue number from a GitHub read or the board cache.

    A plain truthiness check (the prior behavior) lets a malformed-but-exit-0
    `gh` response -- e.g. `number` coming back as a non-numeric string --
    through to a bare `int()` call. That raises `ValueError`, which is not a
    `GitHubBusError`: it escapes every per-candidate isolation `except
    GitHubBusError` in this module and aborts the whole sync round. Worse, if
    the bad value is cached into `review_pr["number"]` first, every later
    round's cache-hit path re-raises the same `ValueError` with zero GitHub
    requests, so the candidate can never recover even once GitHub is back up
    (DEV-FIX-1992273A4B060926).

    `str.isdigit()` is not a safe guard for this: it returns `True` for
    Unicode digit characters (e.g. the superscript "²") that `int()`
    still cannot parse, which raised the exact same escaping `ValueError`
    this function exists to prevent. Attempt the conversion directly and
    treat any failure as "not a usable number" (DEV-FIX-1992273A4B060926).
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value > 0 else None
    if isinstance(value, str):
        try:
            coerced = int(value.strip())
        except ValueError:
            return None
        return coerced if coerced > 0 else None
    return None


def find_existing_issue(repo: str, task_id: str) -> dict[str, Any] | None:
    data = gh_json(["issue", "list", "--repo", repo, "--state", "open", "--search", f'"[OpsBus] {task_id}" in:title', "--json", "number,title,url,state,labels"])
    if isinstance(data, list) and data:
        return data[0]
    return None


def find_existing_pr(repo: str, branch: str, base: str) -> dict[str, Any] | None:
    args = [
        "pr",
        "list",
        "--repo",
        repo,
        "--state",
        "open",
        "--head",
        branch,
        "--base",
        base,
        "--json",
        "number,title,url,headRefName,headRefOid,state",
    ]
    data = gh_json(args)
    if not isinstance(data, list):
        # `null`/non-array JSON is a malformed read, not evidence the PR
        # doesn't exist -- treating it as "no PR" sent the caller to create
        # a duplicate PR instead of isolating this candidate's bad read
        # (DEV-FIX-1992273A4B060926).
        raise GitHubBusError("GitHub did not return pr list as a JSON array")
    if not data:
        return None
    row = data[0]
    if not isinstance(row, dict) or _coerce_pr_number(row.get("number")) is None:
        # A present-but-invalid `number` (e.g. a non-numeric string) is a
        # malformed read, not a usable PR reference. Raising here keeps it
        # out of the board cache entirely, instead of letting a bare int()
        # downstream raise ValueError and poison review_pr forever.
        raise GitHubBusError("GitHub returned a PR list entry with an invalid number")
    if str(row.get("headRefName") or "") != branch:
        # `--head branch` asks GitHub to filter by head branch; a result
        # for a different branch is not "no PR" (which would send the
        # caller to create a duplicate) nor a usable match -- it is a
        # malformed read. Returning it let the caller cache this task's own
        # `branch` alongside the wrong PR's number, which then looked
        # self-consistent to `cached_pr_matches_candidate` forever: a
        # review for an unrelated PR on the wrong branch could clear this
        # candidate's real signoff, and the cache never fell back to a
        # fresh branch search even once the real PR became findable
        # (DEV-FIX-1992273A4B060926).
        raise GitHubBusError("GitHub returned a PR list entry for a different head branch")
    if str(row.get("state") or "").upper() != "OPEN":
        # `--state open` asked GitHub to filter to only OPEN PRs; a row that
        # still comes back MERGED/CLOSED despite that filter is not "no PR"
        # (which would send the caller to `pr create`, risking a duplicate)
        # and it is not a usable match either -- it is a malformed/stale
        # read. Returning it let the caller adopt a historical PR on this
        # branch/sha as if it were this candidate's own live PR, driving an
        # unbound candidate straight to a fabricated `done`/`closed`
        # transition from a MERGED/CLOSED row the "open" filter was supposed
        # to exclude (DEV-FIX-1992273A4B060926 F1). An already formally
        # bound `pr_url` never reaches this function at all (`bound_task_pr`
        # short-circuits it above its callers), so its own legitimate
        # MERGED/CLOSED transitions are unaffected.
        raise GitHubBusError("GitHub returned a pr list entry that violates the requested open-state filter")
    number = _coerce_pr_number(row.get("number"))
    if str(row.get("url") or "") != f"https://github.com/{repo}/pull/{number}":
        # A `url` that does not name the exact repo/number just matched is a
        # malformed/foreign read, not this PR's real identity --
        # `candidate_pr_observation` already rejects the same shape for
        # `pr view`; `pr list` needs the same guard so a fabricated string
        # cannot reach the board cache or an activity-log `github_url`
        # field as if it were this PR's canonical URL
        # (DEV-FIX-1992273A4B060926 F1/F3).
        raise GitHubBusError("GitHub returned a PR list entry with a mismatched url")
    return row


def bound_task_pr(task: dict[str, Any], branch: str, candidate_sha: str) -> dict[str, Any] | None:
    """Return the immutable PR reference recorded with a candidate handoff."""
    url = str(task.get("pr_url") or "").strip()
    number = parse_number_from_url(url)
    if not number:
        return None
    return {
        "number": number,
        "url": url,
        "branch": branch,
        "head_sha": candidate_sha,
        "state": "bound",
    }


def cached_pr_matches_candidate(review_pr: Any, branch: str, candidate_sha: str) -> bool:
    if not isinstance(review_pr, dict) or _coerce_pr_number(review_pr.get("number")) is None:
        # A cache entry with an invalid number cannot be trusted as a hit --
        # treat it as a miss so the caller clears it and re-queries GitHub
        # instead of raising the same error every round with zero requests
        # (DEV-FIX-1992273A4B060926).
        return False
    return (
        str(review_pr.get("branch") or "") == branch
        and str(review_pr.get("head_sha") or "") == candidate_sha
    )


def sync_optional_pr_metadata(
    config: dict[str, Any],
    repo: str,
    task: dict[str, Any],
    number: int,
    labels: list[str],
) -> None:
    effective_labels = usable_labels(repo, labels)
    args = ["pr", "edit", str(number), "--repo", repo]
    args.extend(edit_label_args(effective_labels))
    if (config.get("github_bus", {}) or {}).get("auto_request_reviewers", True):
        for handle in reviewer_handles(config, task):
            args.extend(["--add-reviewer", handle])
    if len(args) == 5:
        return
    try:
        run_gh(args)
    except GitHubBusOffline:
        # A global outage is not this PR's optional metadata to isolate;
        # let the caller apply the usual backoff instead of logging and
        # swallowing it as an ordinary label/reviewer failure
        # (DEV-FIX-1992273A4B060926). `GitHubBusOffline` is a subclass of
        # `GitHubBusError`, so this must be caught first.
        raise
    except GitHubBusError as exc:
        if repair_missing_label(config, repo, effective_labels, exc):
            try:
                run_gh(args)
                return
            except GitHubBusOffline:
                raise
            except GitHubBusError as retry_exc:
                exc = retry_exc
        write_activity_log(
            config,
            {
                "type": "github_review_pr_metadata_failed",
                "task_id": task["id"],
                "message": str(exc),
                "github_pr": number,
            },
        )


def sync_optional_issue_metadata(
    config: dict[str, Any],
    repo: str,
    task: dict[str, Any],
    number: int,
    labels: list[str],
) -> None:
    effective_labels = usable_labels(repo, labels)
    args = [
        "issue",
        "edit",
        str(number),
        "--repo",
        repo,
        *edit_label_args(effective_labels),
    ]
    if len(args) == 5:
        return
    try:
        run_gh(args)
    except GitHubBusOffline:
        # Same reasoning as `sync_optional_pr_metadata`
        # (DEV-FIX-1992273A4B060926).
        raise
    except GitHubBusError as exc:
        if repair_missing_label(config, repo, effective_labels, exc):
            try:
                run_gh(args)
                return
            except GitHubBusOffline:
                raise
            except GitHubBusError as retry_exc:
                exc = retry_exc
        write_activity_log(
            config,
            {
                "type": "github_ops_issue_metadata_failed",
                "task_id": task["id"],
                "message": str(exc),
                "github_issue": number,
            },
        )


def upsert_ops_issue(config: dict[str, Any], bus_state: dict[str, Any], repo: str, task: dict[str, Any], reason: str, details: str) -> bool:
    entry = task_bus_entry(bus_state, task["id"])
    issue_ref = entry.get("ops_issue")
    labels = list((config.get("github_bus", {}) or {}).get("labels", {}).get("ops", []))
    variables = {
        "marker": COMMENT_MARKER,
        "task_id": task["id"],
        "task_title": task.get("title") or task["id"],
        "task_summary": task.get("summary_zh") or task.get("title") or task["id"],
        "task_status": task.get("status") or "unknown",
        "task_owner": task.get("owner") or "-",
        "task_reviewer": task.get("reviewer") or "-",
        "depends_on": ", ".join(task.get("depends_on", [])) or "-",
        "next_step": task.get("next") or "-",
        "reason": reason,
        "details": details,
    }
    body = build_template_body(config, "ops_issue", variables)
    title = f"[OpsBus] {task['id']} blocked: {trim_text(reason, 60) or task['title']}"
    issue_hash = json.dumps({"title": title, "body": body, "labels": labels}, ensure_ascii=False, sort_keys=True)
    if entry.get("last_issue_hash") == issue_hash and issue_ref:
        return False

    body_file = ensure_temp_body(body)
    try:
        if issue_ref and issue_ref.get("number"):
            number = int(issue_ref["number"])
            run_gh(["issue", "edit", str(number), "--repo", repo, "--title", title, "--body-file", str(body_file)])
            issue = dict(issue_ref)
        else:
            found = find_existing_issue(repo, task["id"])
            if found:
                number = int(found["number"])
                run_gh(["issue", "edit", str(number), "--repo", repo, "--title", title, "--body-file", str(body_file)])
                issue = {"number": number, "url": found.get("url"), "title": title}
            else:
                proc = run_gh(["issue", "create", "--repo", repo, "--title", title, "--body-file", str(body_file)])
                url = (proc.stdout or "").strip().splitlines()[-1]
                issue = {"number": parse_number_from_url(url), "url": url, "title": title}
        if issue.get("number"):
            sync_optional_issue_metadata(config, repo, task, int(issue["number"]), labels)
    finally:
        body_file.unlink(missing_ok=True)

    entry["ops_issue"] = {
        "number": issue.get("number"),
        "url": issue.get("url"),
        "title": title,
        "last_comment_id": (issue_ref or {}).get("last_comment_id"),
        "state": "open",
    }
    entry["last_issue_hash"] = issue_hash
    write_activity_log(
        config,
        {
            "type": "github_ops_issue_synced",
            "task_id": task["id"],
            "message": f"GitHub ops issue synced for {task['id']}",
            "github_url": entry["ops_issue"].get("url"),
        },
    )
    return True


def close_ops_issue(config: dict[str, Any], entry: dict[str, Any], task_id: str, reason: str, repo: str) -> bool:
    issue_ref = entry.get("ops_issue")
    if not issue_ref or not issue_ref.get("number"):
        return False
    if issue_ref.get("state") == "closed":
        return False
    number = int(issue_ref["number"])
    comment = f"{COMMENT_MARKER}\nResolved locally: {reason}".strip()
    run_gh(["issue", "close", str(number), "--repo", repo, "--comment", comment])
    issue_ref["state"] = "closed"
    write_activity_log(
        config,
        {
            "type": "github_ops_issue_closed",
            "task_id": task_id,
            "message": reason,
            "github_url": issue_ref.get("url"),
        },
    )
    return True


def candidate_approved_for_full_ci(task: dict[str, Any]) -> bool:
    """True only after independent same-SHA review approval moved the task to integrating."""
    candidate_sha = str(task.get("candidate_sha") or "").strip()
    return (
        bool(candidate_sha)
        and candidate_sha != "not_applicable"
        and task.get("status") == "integrating"
        and str(task.get("reviewed_sha") or "").strip() == candidate_sha
    )


def _observed_pr_run_ids(observation: dict[str, Any], *, head_sha: str | None = None) -> set[int]:
    """Collect PR workflow run IDs present in an observation for the given head SHA."""
    target_sha = head_sha or str(observation.get("headRefOid") or "").strip()
    non_pr_ids: set[int] = set()
    ids: set[int] = set()
    for run in observation.get("workflowRuns") or []:
        if not isinstance(run, dict):
            continue
        rid = run.get("id")
        if not isinstance(rid, int) or isinstance(rid, bool):
            continue
        if run.get("event") != "pull_request":
            non_pr_ids.add(rid)
            continue
        run_sha = str(run.get("head_sha") or "").strip()
        if not target_sha or not run_sha or run_sha == target_sha:
            ids.add(rid)
    for check in observation.get("statusCheckRollup") or []:
        if not isinstance(check, dict):
            continue
        rid = action_run_id(check)
        if isinstance(rid, int) and not isinstance(rid, bool) and rid not in non_pr_ids:
            ids.add(rid)
    return ids


def _should_record_pre_approval_run_ids(
    task: dict[str, Any], head_sha: str, observation: dict[str, Any],
) -> bool:
    """True only when an observation is verifiable and the task has no retained same-SHA approval."""
    if observation.get("workflowRunLookupFailed"):
        return False
    return not _task_has_retained_same_sha_approval(task, head_sha)


def _record_pre_approval_run_ids(
    entry: dict[str, Any], pr_number: int, head_sha: str, observation: dict[str, Any],
) -> None:
    """Remember PR run IDs observed before same-SHA approval triggers full CI."""
    if (
        observation.get("workflowRunLookupFailed")
        or not isinstance(pr_number, int)
        or isinstance(pr_number, bool)
        or not re.fullmatch(r"[0-9a-f]{40}", head_sha)
    ):
        return
    observed = _observed_pr_run_ids(observation, head_sha=head_sha)
    if not observed:
        return
    store = entry.get("pre_approval_run_ids")
    if not isinstance(store, dict):
        store = {}
    key = f"{pr_number}:{head_sha}"
    existing = store.get(key)
    merged = {
        rid for rid in (existing if isinstance(existing, list) else [])
        if isinstance(rid, int) and not isinstance(rid, bool)
    } | observed
    store.pop(key, None)
    store[key] = sorted(merged)
    while len(store) > MAX_PRE_APPROVAL_RUN_KEYS:
        store.pop(next(iter(store)))
    entry["pre_approval_run_ids"] = store


def _pre_approval_run_ids_for(entry: dict[str, Any], pr_number: int, head_sha: str) -> set[int]:
    store = entry.get("pre_approval_run_ids")
    if not isinstance(store, dict):
        return set()
    raw = store.get(f"{pr_number}:{head_sha}")
    if not isinstance(raw, list):
        return set()
    return {rid for rid in raw if isinstance(rid, int) and not isinstance(rid, bool)}


class _MergedDeliveryProvenance(NamedTuple):
    excluded_run_ids: set[int]
    origin_task_id: str | None
    verify_merge_tree: bool
    missing_reasons: list[str]


def _agent_account_identity(config: dict[str, Any] | None, name: Any) -> str | None:
    """Resolve lane name to account identity using in-memory config, without disk I/O."""
    if not isinstance(config, dict):
        return None
    agents = config.get("agents")
    if not isinstance(agents, dict) or not agents:
        return None
    key = str(name or "").strip().casefold()
    if not key:
        return None
    matches = [
        (lane, agent)
        for lane, agent in agents.items()
        if isinstance(agent, dict)
        and key in (lane.casefold(), str(agent.get("display_name") or "").strip().casefold())
    ]
    if len(matches) != 1:
        return None
    lane, agent = matches[0]
    if agent.get("dispatch_slot_for") or agent.get("slot_id"):
        return None
    provider = agent.get("provider") or lane
    providers = config.get("providers") if isinstance(config.get("providers"), dict) else {}
    provider_cfg = providers.get(provider) if isinstance(providers.get(provider), dict) else {}
    account = provider_cfg.get("account")
    resolved = str(
        agent.get("account_pool")
        or agent.get("account_id")
        or agent.get("account")
        or account
        or provider
    ).strip().casefold()
    return resolved or None


def _matching_full_ci_trigger(
    entry: dict[str, Any], pr_number: Any, head_sha: str, generation: str,
) -> dict[str, Any] | None:
    """Return full_ci_trigger only when it matches the exact (pr, head_sha, candidate_generation)."""
    if (
        not isinstance(entry, dict)
        or not _is_positive_int(pr_number)
        or not re.fullmatch(r"[0-9a-f]{40}", head_sha)
        or not generation
    ):
        return None
    trigger = entry.get("full_ci_trigger")
    if (
        not isinstance(trigger, dict)
        or trigger.get("pr") != pr_number
        or trigger.get("head_sha") != head_sha
        or str(trigger.get("candidate_generation") or "") != generation
    ):
        return None
    pre_existing = trigger.get("pre_existing_run_ids")
    if not isinstance(pre_existing, list) or not all(_is_positive_int(rid) for rid in pre_existing):
        return None
    return trigger


def _matching_full_ci_attested(
    entry: dict[str, Any], pr_number: Any, head_sha: str, generation: str,
) -> bool:
    """True only when full_ci_attested matches the exact (pr, head_sha, candidate_generation)."""
    if (
        not isinstance(entry, dict)
        or not _is_positive_int(pr_number)
        or not re.fullmatch(r"[0-9a-f]{40}", head_sha)
        or not generation
    ):
        return False
    attested = entry.get("full_ci_attested")
    return isinstance(attested, dict) and attested == {
        "pr": pr_number,
        "head_sha": head_sha,
        "candidate_generation": generation,
    }


def _approval_is_revoked(
    task: dict[str, Any],
    *,
    head_sha: str,
    generation: str,
    reviewer: str,
) -> bool:
    """Return True when acceptance reopening or worker outcomes revoke this approval."""
    acceptance_request = task.get("acceptance_review_request")
    if acceptance_request is not None and not isinstance(acceptance_request, dict):
        return True
    if isinstance(acceptance_request, dict) and acceptance_request.get("state") == "reopened":
        raw_gen = acceptance_request.get("candidate_generation")
        req_gen = raw_gen.strip() if isinstance(raw_gen, str) else ""
        if not req_gen or not generation or req_gen == generation:
            return True
    outcomes = task.get("worker_outcomes")
    if not isinstance(outcomes, dict):
        return False
    latest_approve_at: datetime | None = None
    same_sha_reopen_times: list[datetime] = []
    for receipt in outcomes.values():
        if not isinstance(receipt, dict):
            continue
        cmd = receipt.get("command")
        r_gen = str(receipt.get("candidate_generation") or "")
        r_sha = str(receipt.get("candidate_sha") or "").strip()
        r_at = _parse_iso_utc(receipt.get("at"))
        if cmd == "reopen":
            if generation and r_gen == generation:
                return True
            if r_sha == head_sha and r_at is not None:
                same_sha_reopen_times.append(r_at)
        elif cmd == "approve" and generation and r_gen == generation:
            if (
                receipt.get("outcome") != "advanced"
                or receipt.get("role") != "reviewer"
                or receipt.get("agent") != reviewer
                or r_sha != head_sha
            ):
                return True
            if r_at is not None and (latest_approve_at is None or r_at > latest_approve_at):
                latest_approve_at = r_at
    return (
        latest_approve_at is not None
        and any(reopen_at >= latest_approve_at for reopen_at in same_sha_reopen_times)
    )


def _task_has_retained_same_sha_approval(task: dict[str, Any], head_sha: str) -> bool:
    """True when a task still retains an unrevoked same-SHA approval (including retries/holds)."""
    if not isinstance(task, dict) or not re.fullmatch(r"[0-9a-f]{40}", head_sha):
        return False
    if str(task.get("candidate_sha") or "").strip() != head_sha:
        return False
    if str(task.get("reviewed_sha") or "").strip() != head_sha:
        return False
    if task.get("status") not in {"integrating", "in_progress", "blocked", "acceptance", "done"}:
        return False
    return not _approval_is_revoked(
        task,
        head_sha=head_sha,
        generation=str(task.get("candidate_generation") or "").strip(),
        reviewer=str(task.get("reviewer") or "").strip(),
    )


def _task_has_valid_independent_approval(
    task: dict[str, Any],
    *,
    repo: str,
    pr_number: int,
    head_sha: str,
    head_branch: str,
    allowed_statuses: set[str],
    require_owner_match: bool,
    config: dict[str, Any] | None = None,
) -> tuple[bool, list[str]]:
    """Verify a task's independent same-SHA review approval and return missing reasons."""
    missing: list[str] = []
    if not isinstance(task, dict):
        return False, ["valid task record"]
    if task.get("mutates_canonical") is False:
        missing.append("canonical task required")
    if task.get("status") not in allowed_statuses:
        missing.append("valid approval status")
    if not re.fullmatch(r"[0-9a-f]{40}", head_sha) or str(task.get("candidate_sha") or "").strip() != head_sha:
        missing.append("matching candidate SHA")
    if str(task.get("reviewed_sha") or "").strip() != head_sha:
        missing.append("same-SHA review approval")
    if not head_branch or str(task.get("candidate_branch") or "").strip() != head_branch:
        missing.append("matching candidate branch")
    expected_url = f"https://github.com/{repo}/pull/{pr_number}"
    if not repo or not _is_positive_int(pr_number) or str(task.get("pr_url") or "").strip() != expected_url:
        missing.append("matching PR binding")
    generation = str(task.get("candidate_generation") or "").strip()
    if not generation:
        missing.append("candidate generation")
    handoff = task.get("candidate_review_handoff")
    reviewer = str(task.get("reviewer") or "").strip()
    owner = str(task.get("owner") or "").strip()
    handoff_owner = str(handoff.get("owner") or "").strip() if isinstance(handoff, dict) else ""
    if (
        not isinstance(handoff, dict)
        or not reviewer
        or not owner
        or not handoff_owner
        or handoff.get("reviewer") != reviewer
        or handoff.get("candidate_sha") != head_sha
        or handoff.get("candidate_branch") != head_branch
        or handoff.get("candidate_generation") != generation
        or (require_owner_match and handoff_owner != owner)
    ):
        missing.append("current candidate review handoff")
    if reviewer:
        owners = {
            name for name in ({owner, handoff_owner} | {
                str(item).strip() for item in implementation_owners(task)
                if isinstance(item, str) and item.strip()
            })
            if name
        }
        reviewer_account = _agent_account_identity(config, reviewer)
        if reviewer.casefold() in {name.casefold() for name in owners} or (
            reviewer_account is not None
            and any(_agent_account_identity(config, name) == reviewer_account for name in owners)
        ):
            missing.append("independent reviewer")
    if _approval_is_revoked(task, head_sha=head_sha, generation=generation, reviewer=reviewer):
        missing.append("unrevoked approval")
    return (not missing), missing


def _bus_entry_references_pr(entry: dict[str, Any], pr_number: int, head_sha: str) -> bool:
    if not isinstance(entry, dict):
        return False
    review_pr = entry.get("review_pr")
    if isinstance(review_pr, dict) and review_pr.get("number") == pr_number:
        return True
    trigger = entry.get("full_ci_trigger")
    if isinstance(trigger, dict) and trigger.get("pr") == pr_number:
        return True
    attested = entry.get("full_ci_attested")
    if isinstance(attested, dict) and attested.get("pr") == pr_number:
        return True
    return bool(_pre_approval_run_ids_for(entry, pr_number, head_sha))


def _current_generation_approval_at(task: dict[str, Any], *, head_sha: str) -> datetime | None:
    """Return the latest canonical approve receipt timestamp for the current candidate generation."""
    generation = str(task.get("candidate_generation") or "").strip()
    reviewer = str(task.get("reviewer") or "").strip()
    outcomes = task.get("worker_outcomes")
    if not generation or not reviewer or not isinstance(outcomes, dict):
        return None
    latest_approve_at: datetime | None = None
    for receipt in outcomes.values():
        if not isinstance(receipt, dict):
            continue
        if (
            receipt.get("command") != "approve"
            or receipt.get("outcome") != "advanced"
            or receipt.get("role") != "reviewer"
            or receipt.get("agent") != reviewer
            or str(receipt.get("candidate_sha") or "").strip() != head_sha
            or str(receipt.get("candidate_generation") or "").strip() != generation
        ):
            continue
        r_at = _parse_iso_utc(receipt.get("at"))
        if r_at is None:
            return None
        if latest_approve_at is None or r_at > latest_approve_at:
            latest_approve_at = r_at
    return latest_approve_at


def _own_post_approval_exclusions(
    observation: dict[str, Any],
    *,
    head_sha: str,
    head_branch: str,
    hard_excluded: set[int],
    recorded_pre_approval: set[int],
    approved_at: datetime | None,
) -> set[int] | None:
    """Return pre-approval exclusions when both mandatory workflows ran strictly after approval.

    `hard_excluded` (e.g. `full_ci_trigger.pre_existing_run_ids`) and draft-only
    runs are never released. Runs in `recorded_pre_approval` are released only
    when `workflowRuns` positively proves they are post-approval `pull_request`
    runs for this exact SHA, branch, and PR (including non-mandatory workflows
    so failures or cancellations are never masked).
    """
    if approved_at is None:
        return None
    workflow_runs = observation.get("workflowRuns")
    if not isinstance(workflow_runs, list) or not workflow_runs:
        return None
    rollup = observation.get("statusCheckRollup")
    draft_run_ids = _draft_checkpoint_run_ids(rollup) if isinstance(rollup, list) else set()
    pre_approval_by_time: set[int] = set()
    verified_post_approval_ids: set[int] = set()
    post_approval_workflows: set[str] = set()
    for run in workflow_runs:
        if not isinstance(run, dict):
            continue
        rid = run.get("id")
        if not _is_positive_int(rid):
            continue
        if run.get("event") != "pull_request" or str(run.get("head_sha") or "").strip() != head_sha:
            continue
        created_at = _parse_iso_utc(run.get("created_at"))
        if created_at is None or created_at <= approved_at:
            pre_approval_by_time.add(rid)
            continue
        if rid in hard_excluded or rid in draft_run_ids:
            continue
        if run.get("head_branch") != head_branch:
            continue
        pull_requests = run.get("pull_requests")
        if not isinstance(pull_requests, list):
            continue
        if pull_requests and not _matches_dev_pr_link(pull_requests, observation):
            continue
        verified_post_approval_ids.add(rid)
        for wf, path, _, _ in DEV_CI_WORKFLOWS:
            if _matches_workflow_spec(run, wf, path):
                post_approval_workflows.add(wf)
    if post_approval_workflows != {wf for wf, _, _, _ in DEV_CI_WORKFLOWS}:
        return None
    return hard_excluded | pre_approval_by_time | (recorded_pre_approval - verified_post_approval_ids)


def _resolve_merged_pr_ci_provenance(
    config: dict[str, Any] | None,
    bus_state: dict[str, Any],
    status: dict[str, Any] | None,
    repo: str,
    task: dict[str, Any],
    observation: dict[str, Any],
    *,
    extra_pre_approval: set[int] | None = None,
) -> _MergedDeliveryProvenance:
    """Resolve pre-trigger run exclusions and provenance for a merged dev PR.

    Single canonical entrypoint used by both `_excluded_pre_trigger_run_ids` and
    `reconcile_candidate_lifecycle`. Never drops pre-approval filtering or
    copies another task's board status; only verifies an original delivery's
    trigger/attestation records and independent approval chain so its genuine
    post-approval CI runs can be re-verified from GitHub evidence.
    """
    tasks_bus = bus_state.get("tasks") if isinstance(bus_state.get("tasks"), dict) else {}
    task_id = str(task.get("id") or "")
    entry = tasks_bus.get(task_id) if isinstance(tasks_bus.get(task_id), dict) else {}
    pr_number = observation.get("number")
    head_sha = str(observation.get("headRefOid") or "").strip()
    task_gen = str(task.get("candidate_generation") or "").strip()
    is_merged_dev = (
        str(observation.get("state") or "").upper() == "MERGED"
        and observation.get("baseRefName") == "dev"
    )
    own_pre_approval = _pre_approval_run_ids_for(entry, pr_number, head_sha) if is_merged_dev else set()
    if is_merged_dev and extra_pre_approval:
        own_pre_approval = own_pre_approval | extra_pre_approval
    own_trigger = _matching_full_ci_trigger(entry, pr_number, head_sha, task_gen)
    own_trigger_pre = set(own_trigger["pre_existing_run_ids"]) if own_trigger is not None else set()
    own_excluded = own_pre_approval | own_trigger_pre
    if not (is_merged_dev and isinstance(status, dict)):
        return _MergedDeliveryProvenance(own_excluded, None, False, [])

    observed_pr_runs = _observed_pr_run_ids(observation, head_sha=head_sha)
    polluted_own_pre = (own_pre_approval - own_trigger_pre) & observed_pr_runs
    if own_trigger is not None and not polluted_own_pre:
        return _MergedDeliveryProvenance(own_excluded, None, False, [])

    blocked_by_own_pre_approval = bool(own_pre_approval & observed_pr_runs)
    expected_pr_url = (
        f"https://github.com/{repo}/pull/{pr_number}"
        if repo and _is_positive_int(pr_number)
        else ""
    )
    peer_pre_approval: set[int] = set()
    for other_id, other_entry in tasks_bus.items():
        if str(other_id) == task_id or not isinstance(other_entry, dict):
            continue
        peer_pre_approval.update(_pre_approval_run_ids_for(other_entry, pr_number, head_sha))

    board_tasks = [t for t in (status.get("tasks") or []) if isinstance(t, dict) and str(t.get("id") or "") != task_id]
    other_pr_tasks = [
        other for other in board_tasks
        if (expected_pr_url and str(other.get("pr_url") or "").strip() == expected_pr_url)
        or (
            _is_positive_int(pr_number)
            and _bus_entry_references_pr(tasks_bus.get(str(other.get("id") or "")) or {}, pr_number, head_sha)
        )
    ]
    if not blocked_by_own_pre_approval and not other_pr_tasks and not peer_pre_approval:
        return _MergedDeliveryProvenance(own_excluded, None, False, [])

    fail_closed_excluded = own_excluded | peer_pre_approval
    obs_reasons: list[str] = []
    if not repo or not _is_positive_int(pr_number) or observation.get("url") != expected_pr_url:
        obs_reasons.append("matching PR url")
    if observation.get("baseRefName") != "dev":
        obs_reasons.append("dev target branch")
    if observation.get("isDraft") is not False:
        obs_reasons.append("non-draft merged PR")
    if not re.fullmatch(r"[0-9a-f]{40}", head_sha):
        obs_reasons.append("valid head SHA")
    head_branch = str(observation.get("headRefName") or "").strip()
    if not head_branch:
        obs_reasons.append("valid head branch")
    merge_commit = observation.get("mergeCommit") if isinstance(observation.get("mergeCommit"), dict) else {}
    obs_merge_sha = str(merge_commit.get("oid") or "").strip()
    if not re.fullmatch(r"[0-9a-f]{40}", obs_merge_sha):
        obs_reasons.append("valid merge commit SHA")
    if obs_reasons:
        return _MergedDeliveryProvenance(
            fail_closed_excluded, None, False,
            [f"merged PR missing: {', '.join(obs_reasons)}"],
        )

    recv_ok, recv_missing = _task_has_valid_independent_approval(
        task,
        repo=repo,
        pr_number=pr_number,
        head_sha=head_sha,
        head_branch=head_branch,
        allowed_statuses={"integrating"},
        require_owner_match=True,
        config=config,
    )
    if not recv_ok:
        return _MergedDeliveryProvenance(
            fail_closed_excluded, None, False,
            [f"receiving task missing: {', '.join(recv_missing)}"],
        )

    own_approved_at = _current_generation_approval_at(task, head_sha=head_sha)
    own_post_approval_excluded = _own_post_approval_exclusions(
        observation,
        head_sha=head_sha,
        head_branch=head_branch,
        hard_excluded=own_trigger_pre,
        recorded_pre_approval=own_pre_approval,
        approved_at=own_approved_at,
    )
    if own_post_approval_excluded is not None:
        return _MergedDeliveryProvenance(own_post_approval_excluded, None, False, [])

    valid_origins: list[tuple[str, set[int]]] = []
    best_missing: list[str] | None = None
    for orig in other_pr_tasks:
        orig_id = str(orig.get("id") or "")
        orig_gen = str(orig.get("candidate_generation") or "").strip()
        orig_entry = tasks_bus.get(orig_id) if isinstance(tasks_bus.get(orig_id), dict) else {}
        orig_ok, orig_missing = _task_has_valid_independent_approval(
            orig,
            repo=repo,
            pr_number=pr_number,
            head_sha=head_sha,
            head_branch=head_branch,
            allowed_statuses={"integrating", "acceptance", "done"},
            require_owner_match=False,
            config=config,
        )
        missing = list(orig_missing)
        if orig_gen and task_gen and orig_gen == task_gen:
            missing.append("distinct candidate generation")
        orig_status = str(orig.get("status") or "")
        orig_merge_sha = str(orig.get("merge_sha") or "").strip()
        if orig_status in {"acceptance", "done"}:
            if orig_merge_sha != obs_merge_sha:
                missing.append("matching original merge SHA")
            if str(orig.get("ci_sha") or "").strip() != head_sha or orig.get("ci_status") != "success":
                missing.append("original delivery CI success")
            if orig.get("merge_reachability") == "unreachable":
                missing.append("reachable original merge commit")
        elif orig_status == "integrating" and orig_merge_sha and orig_merge_sha != obs_merge_sha:
            missing.append("matching original merge SHA")
        orig_trigger = _matching_full_ci_trigger(orig_entry, pr_number, head_sha, orig_gen)
        if orig_trigger is None:
            missing.append("original delivery trigger record")
        if not _matching_full_ci_attested(orig_entry, pr_number, head_sha, orig_gen):
            missing.append("original delivery approval attestation")
        if orig_ok and not missing and orig_trigger is not None:
            orig_pre_approval = _pre_approval_run_ids_for(orig_entry, pr_number, head_sha)
            orig_trigger_pre = set(orig_trigger["pre_existing_run_ids"])
            orig_excluded = orig_pre_approval | orig_trigger_pre
            if (orig_pre_approval - orig_trigger_pre) & observed_pr_runs:
                orig_resolved = _own_post_approval_exclusions(
                    observation,
                    head_sha=head_sha,
                    head_branch=head_branch,
                    hard_excluded=orig_trigger_pre,
                    recorded_pre_approval=orig_pre_approval,
                    approved_at=_current_generation_approval_at(orig, head_sha=head_sha),
                )
                if orig_resolved is not None:
                    orig_excluded = orig_resolved
            valid_origins.append((orig_id, orig_excluded))
        elif best_missing is None or len(missing) < len(best_missing):
            best_missing = missing

    if valid_origins:
        resolved_excluded = set().union(*(excluded for _, excluded in valid_origins))
        return _MergedDeliveryProvenance(resolved_excluded, valid_origins[0][0], True, [])

    if not other_pr_tasks:
        same_sha_other_pr = any(
            str(other.get("candidate_sha") or "").strip() == head_sha for other in board_tasks
        )
        reason = (
            "original delivery missing: matching PR binding"
            if same_sha_other_pr
            else "original delivery missing: original delivery task for merged PR"
        )
    else:
        deduped = list(dict.fromkeys(best_missing or ["original delivery task for merged PR"]))
        reason = f"original delivery missing: {', '.join(deduped)}"
    return _MergedDeliveryProvenance(fail_closed_excluded, None, False, [reason])


def _excluded_pre_trigger_run_ids(
    bus_state: dict[str, Any],
    task: dict[str, Any],
    observation: dict[str, Any],
    *,
    config: dict[str, Any] | None = None,
    status: dict[str, Any] | None = None,
    repo: str = "",
) -> set[int]:
    """Exclude known pre-approval runs via the single canonical provenance resolver."""
    return _resolve_merged_pr_ci_provenance(
        config, bus_state, status, repo, task, observation,
    ).excluded_run_ids


def _post_full_ci_approval_attestation(
    entry: dict[str, Any], repo: str, task: dict[str, Any], pr_number: int, candidate_sha: str,
) -> None:
    """Post a SHA-bound approval attestation comment before promoting the PR to ready."""
    generation = str(task.get("candidate_generation") or "")
    attested_key = {"pr": pr_number, "head_sha": candidate_sha, "candidate_generation": generation}
    if entry.get("full_ci_attested") == attested_key:
        return
    marker = FULL_CI_APPROVAL_MARKER_FMT.format(pr=pr_number, sha=candidate_sha)
    body = (
        f"{COMMENT_MARKER}\n{marker}\n"
        f"Approved same-SHA candidate `{candidate_sha[:12]}` for full CI."
    )
    post_issue_comment(repo, pr_number, body)
    entry["full_ci_attested"] = attested_key


def _checkpoint_ci_action(config: dict[str, Any], bus_state: dict[str, Any]) -> None:
    """Persist an accepted GitHub write before the remaining sync/board work can be interrupted."""
    if (config.get("paths") or {}).get("github_bus_state"):
        # Keep last_sync_at unchanged until the whole round has completed.
        write_json(config_path(config, "github_bus_state"), bus_state)


def _approved_for_ci_action(
    config: dict[str, Any], repo: str, task: dict[str, Any], number: int, head_sha: str,
    observation: dict[str, Any], *, retained_retry: bool = False,
) -> bool:
    """Check the native handoff and approval before acting on a live PR."""
    if (
        observation.get("workflowRunLookupFailed")
        or _status_check_rollup_malformed(observation.get("statusCheckRollup"))
        or observation.get("state") != "OPEN"
        or observation.get("number") != number
        or observation.get("url") != task.get("pr_url")
        or observation.get("headRefOid") != head_sha
        or not _observation_base_matches(config, observation)
        or not isinstance(task.get("worker_outcomes", {}), dict)
    ):
        return False
    valid, _ = _task_has_valid_independent_approval(
        task, repo=repo, pr_number=number, head_sha=head_sha,
        head_branch=observation.get("headRefName"),
        allowed_statuses={"in_progress"} if retained_retry else {"integrating"},
        require_owner_match=True, config=config,
    )
    return valid and (not retained_retry or _current_generation_approval_at(task, head_sha=head_sha) is not None)


def _post_full_ci_revocation_if_attested(entry: dict[str, Any], repo: str, pr_number: int) -> None:
    """Revoke any prior approval attestation comment when returning a PR to draft."""
    attested = entry.get("full_ci_attested")
    if not isinstance(attested, dict):
        return
    attested_sha = str(attested.get("head_sha") or "").strip()
    if attested.get("pr") != pr_number or not re.fullmatch(r"[0-9a-f]{40}", attested_sha):
        return
    marker = FULL_CI_REVOKED_MARKER_FMT.format(pr=pr_number, sha=attested_sha)
    body = (
        f"{COMMENT_MARKER}\n{marker}\n"
        f"Revoked full CI approval for `{attested_sha[:12]}`; returning to draft until fresh same-SHA review approval."
    )
    post_issue_comment(repo, pr_number, body)
    entry.pop("full_ci_attested", None)


def convert_pr_to_draft_if_needed(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    repo: str,
    task: dict[str, Any],
    number: int,
    *,
    expected_branch: str | None = None,
    observation: dict[str, Any] | None = None,
    revoke_attestation: bool = True,
) -> bool:
    """Convert a ready PR back to draft when rework or post-approval drift occurs."""
    if observation is None:
        observation = candidate_pr_observation(repo, number)
    if (
        str(observation.get("state") or "").upper() != "OPEN"
        or not isinstance(observation.get("isDraft"), bool)
        or not _observation_base_matches(config, observation)
        or (expected_branch and str(observation.get("headRefName") or "") != expected_branch)
    ):
        return False
    entry = task_bus_entry(bus_state, str(task["id"]))
    if observation["isDraft"] is True:
        entry["pr_is_draft"] = True
        entry.pop("full_ci_triggered", None)
        entry.pop("full_ci_trigger", None)
        entry.pop("gate_failure_reruns", None)
        entry.pop("partial_draft_reruns", None)
        if revoke_attestation:
            _post_full_ci_revocation_if_attested(entry, repo, number)
        return False
    if revoke_attestation:
        _post_full_ci_revocation_if_attested(entry, repo, number)
    run_gh(["pr", "ready", str(number), "--undo", "--repo", repo])
    entry["pr_is_draft"] = True
    entry.pop("full_ci_triggered", None)
    entry.pop("full_ci_trigger", None)
    entry.pop("gate_failure_reruns", None)
    if revoke_attestation:
        entry.pop("partial_draft_reruns", None)
    else:
        # The first half of a ready cycle succeeded. Keep the cancellation
        # receipt until promotion, including across a restart before the comment.
        _checkpoint_ci_action(config, bus_state)
    write_activity_log(
        config,
        {
            "type": "github_review_pr_converted_to_draft",
            "task_id": task.get("id"),
            "message": f"Converted PR #{number} back to draft until same-SHA review approval.",
            "github_pr": number,
        },
    )
    return True


def _pr_needs_draft_state_sync(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    task: dict[str, Any],
    pr_number: int,
    candidate_sha: str,
    observation: dict[str, Any],
) -> bool:
    if not isinstance(observation.get("isDraft"), bool):
        return False
    approved = candidate_approved_for_full_ci(task)
    if observation["isDraft"] and approved:
        return True
    if observation["isDraft"] is False and _observation_has_only_draft_checks(observation):
        if approved and _requires_dev_mandatory_checks(config, observation):
            entry = (bus_state.get("tasks") or {}).get(str(task["id"])) or {}
            trigger_key = {
                "pr": pr_number,
                "head_sha": candidate_sha,
                "candidate_generation": str(task.get("candidate_generation") or ""),
            }
            return entry.get("full_ci_triggered") != trigger_key
        return task.get("status") == "review" and not approved
    return False


def _can_restore_ready(observation: dict[str, Any], previous_runs: set[int]) -> bool:
    """Require completed post-trigger CI before risking another ready event."""
    try:
        checks, runs = latest_workflow_checks(observation)
    except (ValueError, TypeError):
        return False
    ignored = previous_runs | _draft_checkpoint_run_ids(checks)
    current = {run["id"]: run for run in runs if run["id"] not in ignored}
    resolved = [
        check for check in latest_check_runs(checks, separate_runs=True)
        if action_run_id(check) not in ignored
    ]
    return (
        all(_check_run_completed_ok(row) for row in [*resolved, *current.values()])
        and not _missing_mandatory_dev_checks(observation, resolved, current)
    )


def _sync_pr_draft_state_for_candidate(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    repo: str,
    task: dict[str, Any],
    pr_number: int,
    candidate_branch: str,
    candidate_sha: str,
    observation: dict[str, Any],
    *,
    cancelled_bridge_ids: set[int] | None = None,
    retained_retry: bool = False,
) -> tuple[bool, bool]:
    """Promote draft->ready, cycle approved synchronize-only ready PRs once, or undo unapproved ready PRs."""
    entry = task_bus_entry(bus_state, str(task["id"]))
    approved = _approved_for_ci_action(
        config, repo, task, pr_number, candidate_sha, observation, retained_retry=retained_retry,
    )
    generation = str(task.get("candidate_generation") or "")
    trigger_key = {"pr": pr_number, "head_sha": candidate_sha, "candidate_generation": generation}
    if _should_record_pre_approval_run_ids(task, candidate_sha, observation):
        _record_pre_approval_run_ids(entry, pr_number, candidate_sha, observation)
    trigger = _matching_full_ci_trigger(entry, pr_number, candidate_sha, generation)
    triggered = trigger is not None or entry.get("full_ci_triggered") == trigger_key
    previous_runs = set(trigger["pre_existing_run_ids"]) if trigger else set()
    # Count consecutive draft observations once per outbound poll, not in
    # both reconciliation passes. A short read-after-write lag is normal.
    if approved and triggered and observation["isDraft"]:
        draft = entry.get("draft_after_ready")
        if (not isinstance(draft, dict) or draft.get("key") != trigger_key
                or not _is_positive_int(draft.get("polls"))):
            draft = entry["draft_after_ready"] = {"key": trigger_key, "polls": 0}
        draft["polls"] = min(draft["polls"] + 1, MAX_GATE_RERUN_PROPAGATION_POLLS + 1)
        if (draft["polls"] <= MAX_GATE_RERUN_PROPAGATION_POLLS or draft.get("retried")
                or not trigger or not _can_restore_ready(observation, previous_runs)):
            return False, False
    else:
        entry.pop("draft_after_ready", None)
        if approved and triggered:
            return False, False
    partial = entry.get("partial_draft_reruns")
    pending = (
        partial.get("cancelled_run_ids")
        if isinstance(partial, dict) and partial.get("key") == trigger_key else None
    )
    # We checkpointed undo but not ready. Reconcile the failure again:
    # a sibling may have failed while the promotion was interrupted.
    if (
        approved and not triggered and pending and not cancelled_bridge_ids
        and entry.get("pr_is_draft") is True
        and candidate_ci_status(observation, require_dev_checks=True)[0] in {"failure", "merge_conflict"}
    ):
        return False, False
    cycle = (
        approved and observation["isDraft"] is False
        and _requires_dev_mandatory_checks(config, observation)
        and _observation_has_only_draft_checks(
            observation, cancelled_bridge_ids=cancelled_bridge_ids, pending_cancellations=pending,
        )
    )
    if approved and (observation["isDraft"] or cycle):
        pre_existing = sorted(
            previous_runs | _pre_approval_run_ids_for(entry, pr_number, candidate_sha)
            | _observed_pr_run_ids(observation, head_sha=candidate_sha)
        )
        if cycle:
            convert_pr_to_draft_if_needed(
                config, bus_state, repo, task, pr_number,
                expected_branch=candidate_branch, observation=observation,
                revoke_attestation=False,
            )
        if entry.get("full_ci_attested") != trigger_key:
            _post_full_ci_approval_attestation(entry, repo, task, pr_number, candidate_sha)
            _checkpoint_ci_action(config, bus_state)
        run_gh(["pr", "ready", str(pr_number), "--repo", repo])
        if triggered:
            entry["draft_after_ready"]["retried"] = True
        entry["pr_is_draft"] = False
        entry["full_ci_triggered"] = trigger_key
        entry["full_ci_trigger"] = {
            **trigger_key,
            "pre_existing_run_ids": pre_existing,
        }
        _checkpoint_ci_action(config, bus_state)
        if not cycle:
            return True, False
        write_activity_log(
            config,
            {
                "type": "github_review_pr_full_ci_retriggered",
                "task_id": task.get("id"),
                "message": (
                    f"Cycled ready PR #{pr_number} draft->ready once to trigger full CI "
                    f"for approved candidate {candidate_sha[:12]}."
                ),
                "github_pr": pr_number,
            },
        )
        return True, False
    if (
        observation["isDraft"] is False
        and task.get("status") == "review"
        and not approved
        and _observation_has_only_draft_checks(observation)
    ):
        converted = convert_pr_to_draft_if_needed(
            config, bus_state, repo, task, pr_number,
            expected_branch=candidate_branch, observation=observation,
        )
        return False, converted
    entry["pr_is_draft"] = observation["isDraft"]
    return False, False


def upsert_review_pr(
    config: dict[str, Any], bus_state: dict[str, Any], status: dict[str, Any], repo: str, task: dict[str, Any],
    *, unverified_candidates: set[str] | None = None,
) -> bool:
    entry = task_bus_entry(bus_state, task["id"])
    pr_ref = entry.get("review_pr")
    candidate_sha = str(task.get("candidate_sha") or "").strip()
    candidate_branch = str(task.get("candidate_branch") or "").strip()
    task_pr = bound_task_pr(task, candidate_branch, candidate_sha)
    if task_pr:
        # A handoff-bound PR is authoritative, even over a stale cached PR.
        # Never fall back to an owner/current branch or another PR when the
        # locked identity is absent or the live observation cannot confirm it.
        if (
            not re.fullmatch(r"[0-9a-f]{40}", candidate_sha)
            or not candidate_branch
            or candidate_branch == "not_applicable"
            or task.get("mutates_canonical") is False
        ):
            return False
        observation = candidate_pr_observation(repo, int(task_pr["number"]))
        if observation.get("workflowRunLookupFailed"):
            # This read's PR identity/readiness fields (state, head,
            # branch, draft) below come from the same `gh pr view` call and
            # are independent of the Actions run-provenance lookup that
            # failed -- they stay trustworthy, so this is not reason to
            # abandon the PR-metadata sync. But this candidate's CI
            # evidence this round is unverifiable the same way any other
            # Actions lookup failure is, and this read happens before
            # `reconcile_candidate_lifecycle` ever runs this cycle -- not
            # recording that here left the auto-merge gate with nothing to
            # block on if a later, unrelated read this same round happened
            # to report success (DEV-FIX-1992273A4B060926 F1d).
            note_workflow_run_lookup_failure(config, unverified_candidates, task["id"], int(task_pr["number"]))
        if (
            observation.get("state") != "OPEN"
            or observation.get("headRefOid") != candidate_sha
            or observation.get("headRefName") != candidate_branch
            or not _observation_base_matches(config, observation)
            or not isinstance(observation.get("isDraft"), bool)
        ):
            # This read disagrees with (or cannot confirm) the handoff-bound
            # identity -- a genuine drift ahead of `candidate_sha`, a
            # transient foreign/malformed field, or a PR that already
            # closed. Returning False here only ever skipped *this*
            # function's own PR-metadata sync; it never told the rest of
            # this same sync cycle not to trust this PR. A later,
            # independent re-read of the identical PR this same round
            # (another reconciliation pass, the auto-merge gate's own
            # re-read) that happened to come back clean went on to report
            # success and request a merge as if this disagreement had never
            # happened (DEV-FIX-1992273A4B060926 F1d).
            if unverified_candidates is not None:
                unverified_candidates.add(str(task["id"]))
            return False
        # Cache equality is not freshness: observe on every tick, including
        # identical warm entries. Errors propagate to the normal outbound
        # defer/log path without overwriting previously valid metadata.
        # Only promote draft -> ready after same-SHA review approval.
        # If an approved ready dev PR only has synchronize draft checks, cycle
        # draft->ready once to trigger full CI without cancelling in-flight runs.
        # If an unapproved review PR is already ready with only draft/fast-check
        # results (e.g. SHA2 pushed and handed off before rework undo ran),
        # convert it back to draft without disturbing full-CI ready PRs.
        readied, converted_to_draft = _sync_pr_draft_state_for_candidate(
            config, bus_state, repo, task, int(task_pr["number"]),
            candidate_branch, candidate_sha, observation,
        )
        changed = entry.get("review_pr") != task_pr or readied or converted_to_draft
        entry["review_pr"] = task_pr
        return changed
    if not candidate_sha or candidate_sha == "not_applicable":
        skip_hash = json.dumps(
            {"state": "skipped_no_candidate", "task_id": task["id"]},
            ensure_ascii=False,
            sort_keys=True,
        )
        if entry.get("last_review_hash") == skip_hash and (pr_ref or {}).get("state") == "skipped_no_candidate":
            return False
        entry["review_pr"] = {
            "number": None,
            "url": None,
            "title": f"[ReviewBus] {task['id']} {task['title']}",
            "branch": None,
            "state": "skipped_no_candidate",
        }
        entry["last_review_hash"] = skip_hash
        write_activity_log(
            config,
            {
                "type": "github_review_pr_skipped",
                "task_id": task["id"],
                "message": "Review task has no canonical candidate SHA; GitHub PR creation is not applicable.",
            },
        )
        return True
    branch = review_branch_for_task(config, status, task)
    if not branch:
        skip_hash = json.dumps({"state": "skipped_no_branch", "task_id": task["id"], "status": task.get("status")}, ensure_ascii=False, sort_keys=True)
        if entry.get("last_review_hash") == skip_hash and (entry.get("review_pr") or {}).get("state") == "skipped_no_branch":
            return False
        entry["review_pr"] = {
            "number": (pr_ref or {}).get("number"),
            "url": (pr_ref or {}).get("url"),
            "title": f"[ReviewBus] {task['id']} {task['title']}",
            "branch": None,
            "state": "skipped_no_branch",
        }
        entry["last_review_hash"] = skip_hash
        write_activity_log(
            config,
            {
                "type": "github_review_pr_skipped",
                "task_id": task["id"],
                "message": "Review task is in review, but no non-default local branch is available for PR creation.",
            },
        )
        return True

    base = default_branch(config)
    title = f"[ReviewBus] {task['id']} {task['title']}"
    head_sha = candidate_sha
    live_obs: dict[str, Any] | None = None
    if not cached_pr_matches_candidate(pr_ref, branch, candidate_sha):
        pr_ref = None
        entry["review_pr"] = None
    elif pr_ref.get("number"):
        # This cache has no `pr_url` binding (the bound-handoff branch above
        # already returned): it is only self-consistent with this task's own
        # branch/sha fields, never re-confirmed against GitHub since it was
        # written. Sending `pr edit`/`--add-reviewer`/`pr ready` straight to
        # it let a stale or wrong-branch number take those actions on a
        # foreign PR before the mismatch was ever noticed -- the identity
        # check below (and the later ready-check re-observation) only ran
        # for PRs this call itself just created or re-discovered
        # (DEV-FIX-1992273A4B060926 F1/F3). A confirmed mismatch is treated
        # exactly like any other cache miss, below.
        live = candidate_pr_observation(repo, int(pr_ref["number"]))
        if live.get("workflowRunLookupFailed"):
            note_workflow_run_lookup_failure(config, unverified_candidates, task["id"], int(pr_ref["number"]))
        live_state = str(live.get("state") or "").upper()
        if live_state not in {"OPEN", "CLOSED", "MERGED"} or not isinstance(live.get("isDraft"), bool):
            # `gh pr view --json state` only ever returns OPEN/CLOSED/MERGED,
            # and `isDraft` is always a real bool when the read itself
            # succeeded -- anything else (a null/missing/other-typed state,
            # or a non-bool `isDraft`) is a malformed read, not evidence the
            # PR actually moved. Evicting the cache below without marking it
            # unverified let a later, independent re-read of the identical
            # PR this same round (another reconciliation pass, the
            # auto-merge gate's own re-read) that happened to come back
            # clean go on to report success and request a merge as if this
            # malformed read had never happened (DEV-FIX-1992273A4B060926
            # F1d-3).
            if unverified_candidates is not None:
                unverified_candidates.add(str(task["id"]))
            pr_ref = None
            entry["review_pr"] = None
        elif (
            live.get("headRefOid") != candidate_sha
            or live.get("headRefName") != branch
            or live_state != "OPEN"
            or not _observation_base_matches(config, live)
        ):
            # A warm cache can be self-consistent on branch/sha alone while
            # GitHub's own read shows the PR already CLOSED/MERGED, or the
            # head/branch/base has genuinely drifted -- treat a missing base
            # (on dev) or non-string base as unverifiable so later passes this
            # round do not trust it either.
            expected_base = _expected_base_branch(config)
            if (
                not _observation_base_matches(config, live)
                and (("baseRefName" not in live and expected_base == "dev")
                     or ("baseRefName" in live and not isinstance(live.get("baseRefName"), str)))
                and unverified_candidates is not None
            ):
                unverified_candidates.add(str(task["id"]))
            pr_ref = None
            entry["review_pr"] = None
        else:
            live_obs = live
    variables = {
        "marker": COMMENT_MARKER,
        "task_id": task["id"],
        "task_title": task.get("title") or task["id"],
        "task_summary": task.get("summary_zh") or task.get("title") or task["id"],
        "task_status": task.get("status") or "review",
        "task_owner": task.get("owner") or "-",
        "task_reviewer": task.get("reviewer") or "-",
        "depends_on": ", ".join(task.get("depends_on", [])) or "-",
        "next_step": task.get("next") or "-",
        "artifacts": "\n".join(f"- `{item}`" for item in (task.get("artifacts") or [])) or "- (none listed)",
        "branch": branch,
        "base_branch": base,
    }
    body = build_template_body(config, "review_pr", variables)
    labels = list((config.get("github_bus", {}) or {}).get("labels", {}).get("review", []))
    ready_for_full_ci = candidate_approved_for_full_ci(task)
    pr_hash = json.dumps({"title": title, "body": body, "labels": labels, "branch": branch, "base": base, "head_sha": head_sha, "ready_for_full_ci": ready_for_full_ci}, ensure_ascii=False, sort_keys=True)
    needs_draft_sync = (
        live_obs is not None
        and bool(pr_ref.get("number"))
        and _pr_needs_draft_state_sync(
            config, bus_state, task, int(pr_ref["number"]), candidate_sha, live_obs,
        )
    ) if pr_ref else False
    if entry.get("last_review_hash") == pr_hash and pr_ref and not needs_draft_sync:
        return False

    if not branch_has_diff(base, branch):
        entry["review_pr"] = {
            "number": (pr_ref or {}).get("number"),
            "url": (pr_ref or {}).get("url"),
            "title": title,
            "branch": branch,
            "state": "skipped_no_commits",
            "head_sha": head_sha,
        }
        entry["last_review_hash"] = pr_hash
        write_activity_log(
            config,
            {
                "type": "github_review_pr_skipped",
                "task_id": task["id"],
                "message": f"Review task is in review, but branch `{branch}` has no commits ahead of `{base}` yet.",
            },
        )
        return True

    body_file = ensure_temp_body(body)
    try:
        if pr_ref and pr_ref.get("number"):
            number = int(pr_ref["number"])
            run_gh(["pr", "edit", str(number), "--repo", repo, "--title", title, "--body-file", str(body_file)])
            # `pr_ref`'s own `url` is an unbound cache field, never
            # independently validated against repo/number the way
            # `find_existing_pr` validates a freshly-listed PR's `url` --
            # reusing it verbatim here let a stale or fabricated cached url
            # reach `review_pr`/the `github_review_pr_synced` activity log
            # as if it were this PR's real, canonical address
            # (DEV-FIX-1992273A4B060926 F1/F3).
            pr = {"number": number, "url": f"https://github.com/{repo}/pull/{number}"}
        else:
            found = find_existing_pr(repo, branch, base)
            if found:
                number = int(found["number"])
                # `found` is a `pr list` row, read at an earlier moment and
                # missing `isDraft` entirely. Editing on its word alone let a
                # PR that had since moved (wrong branch/sha, no longer OPEN)
                # or whose draft status this function could not even
                # determine the type of take a mutating `pr edit` +
                # `--add-reviewer` write before any mismatch was noticed --
                # re-confirm identity, open state, and a real draft boolean
                # with a fresh `pr view` first (DEV-FIX-1992273A4B060926 F1).
                live = candidate_pr_observation(repo, number)
                if live.get("workflowRunLookupFailed"):
                    note_workflow_run_lookup_failure(config, unverified_candidates, task["id"], number)
                if (
                    live.get("headRefOid") != candidate_sha
                    or live.get("headRefName") != branch
                    or str(live.get("state") or "").upper() != "OPEN"
                    or not _observation_base_matches(config, live)
                    or not isinstance(live.get("isDraft"), bool)
                ):
                    # This candidate has no `pr_url` binding -- `found` came
                    # from a branch search this round, written speculatively
                    # before this `live` re-read could confirm it. Returning
                    # False here only ever skipped this function's own
                    # edit/create write; it never told the rest of this same
                    # sync cycle not to trust this PR, so a later,
                    # independent re-read of the identical PR this same
                    # round (another reconciliation pass, the auto-merge
                    # gate's own re-read) that happened to come back clean
                    # went on to report success and request a merge as if
                    # this disagreement had never happened
                    # (DEV-FIX-1992273A4B060926 F1d-3).
                    if unverified_candidates is not None:
                        unverified_candidates.add(str(task["id"]))
                    return False
                run_gh(["pr", "edit", str(number), "--repo", repo, "--title", title, "--body-file", str(body_file)])
                pr = {"number": number, "url": found.get("url"), "title": title, "headRefName": branch}
            else:
                create_args = ["pr", "create", "--repo", repo, "--draft", "--title", title, "--body-file", str(body_file), "--base", base, "--head", branch]
                proc = run_gh(create_args)
                url = (proc.stdout or "").strip().splitlines()[-1]
                pr = {"number": parse_number_from_url(url), "url": url, "title": title, "headRefName": branch}
    finally:
        body_file.unlink(missing_ok=True)

    # A PR stays draft during review (fast checks only) and becomes ready only
    # after independent same-SHA review approval (`candidate_approved_for_full_ci`).
    if pr.get("number"):
        sync_optional_pr_metadata(config, repo, task, int(pr["number"]), labels)
        observation = candidate_pr_observation(repo, int(pr["number"]))
        if observation.get("workflowRunLookupFailed"):
            note_workflow_run_lookup_failure(config, unverified_candidates, task["id"], int(pr["number"]))
        # The edit/create above, and any live check before it, read the PR
        # at an earlier moment -- a push (or a stale earlier read) can still
        # move it before this observation. Trusting a drifted PR here would
        # either start full CI on a commit/branch this task never handed
        # off (if marked ready) or cache this task's own branch/sha as a
        # self-consistent hit for a PR that is not actually confirmed to be
        # it (the `review_pr` write below) (DEV-FIX-1992273A4B060926 F1/F3).
        if (
            observation.get("headRefOid") != candidate_sha
            or observation.get("headRefName") != branch
            or str(observation.get("state") or "").upper() != "OPEN"
            or not _observation_base_matches(config, observation)
            or not isinstance(observation.get("isDraft"), bool)
        ):
            # A non-boolean `isDraft` (missing, null, or a truthy-but-wrong
            # type like the string "false") is as unusable as a head/branch/
            # state mismatch: a plain truthiness check below would otherwise
            # call `pr ready` on an unverified draft flag and this function
            # would still record the sync as successful
            # (DEV-FIX-1992273A4B060926 F1).
            raise GitHubBusError(
                f"PR #{pr['number']} head/branch/state/draft no longer matches the handed-off candidate"
            )
        _sync_pr_draft_state_for_candidate(
            config, bus_state, repo, task, int(pr["number"]),
            branch, candidate_sha, observation,
        )

    entry["review_pr"] = {
        "number": pr.get("number"),
        "url": pr.get("url"),
        "title": title,
        "branch": branch,
        "head_sha": candidate_sha,
        "state": "open",
    }
    entry["last_review_hash"] = pr_hash
    write_activity_log(
        config,
        {
            "type": "github_review_pr_synced",
            "task_id": task["id"],
            "message": f"GitHub review PR synced for {task['id']}",
            "github_url": entry["review_pr"].get("url"),
        },
    )
    return True


def run_ai_status(
    config: dict[str, Any],
    command: str,
    target: str,
    message: str,
    *,
    actor: str | None = None,
    extra_env: dict[str, str] | None = None,
) -> None:
    env: dict[str, str] = {}
    if actor:
        env["AI_NAME"] = actor
    # An explicit empty observation must mask any inherited CI or merge evidence.
    env.update(extra_env or {})
    result = run_task_board_command(
        config,
        command,
        [target, message],
        environ=env,
    )
    if not result.ok:
        raise GitHubBusError(trim_text(result.error, 600))


def recover_workflow_runs(
    repo: str,
    head: str,
    runs: list[dict[str, Any]],
    missing_run_ids: set[int],
) -> list[dict[str, Any]]:
    """Resolve omitted jobs without overlooking a newer, unobserved Actions suite."""
    recovered = list(runs)
    for run_id in sorted(missing_run_ids):
        entry = gh_json(["api", f"repos/{repo}/actions/runs/{run_id}"])
        if not isinstance(entry, dict) or entry.get("id") != run_id or entry.get("head_sha") != head:
            raise GitHubBusError("Missing or foreign-head workflow run")
        recovered.append(entry)

    payload = gh_json([
        "api", f"repos/{repo}/commits/{head}/check-suites?per_page=100",
        "--paginate", "--slurp",
    ])
    pages = payload if isinstance(payload, list) else [payload]
    if not pages or any(not isinstance(page, dict) or not isinstance(page.get("check_suites"), list) for page in pages):
        raise GitHubBusError("GitHub did not return check-suite metadata")
    suites = [suite for page in pages for suite in page["check_suites"]]
    if (
        any(page.get("total_count") != len(suites) for page in pages)
        or any(
            not isinstance(suite, dict)
            or not isinstance(suite.get("id"), int)
            or suite.get("head_sha") != head
            or not isinstance(suite.get("app"), dict)
            or not suite["app"].get("slug")
            for suite in suites
        )
        or len({suite["id"] for suite in suites}) != len(suites)
    ):
        raise GitHubBusError("Check-suite metadata is incomplete")

    actions_suite_ids = {suite["id"] for suite in suites if suite["app"]["slug"] == "github-actions"}
    if any(
        not isinstance(run, dict)
        or run.get("head_sha") != head
        or not isinstance(run.get("check_suite_id"), int)
        for run in recovered
    ) or {run["check_suite_id"] for run in recovered} != actions_suite_ids:
        raise GitHubBusError("Workflow runs do not account for every GitHub Actions check suite")
    return recovered


def _status_check_rollup_malformed(checks: Any) -> bool:
    """True iff `checks` -- already reduced via `data.get("statusCheckRollup")
    or []` -- is neither a legitimately absent/empty rollup nor a
    well-formed list of check dicts.

    `gh pr view --json statusCheckRollup` never legitimately returns
    anything else. A non-list, non-empty value (e.g. an object), a list
    entry that is not a check dict at all (e.g. `None`), or a dict entry
    whose `name`/`status`/`conclusion`/`detailsUrl` is some other JSON type,
    is exactly as unverifiable as a failed Actions-run lookup. Sharing this
    one predicate between `candidate_pr_observation` (fetch-time isolation)
    and `candidate_ci_status` (classification-time isolation, also exercised
    directly with hand-built observations that skip the fetch boundary)
    keeps both call sites flagging the same malformed shapes instead of one
    of them silently resolving a non-list rollup to "queued"/"running" with
    no diagnostic and no `unverified_candidates` mark
    (DEV-FIX-1992273A4B060926 F1-2).
    """
    if not checks:
        return False
    if not isinstance(checks, list):
        return True
    for check in checks:
        if not isinstance(check, dict):
            return True
        name = check.get("name")
        if name is not None and not isinstance(name, str):
            return True
        if not isinstance(check.get("status") or "", str):
            return True
        if not isinstance(check.get("conclusion") or "", str):
            return True
        details_url = check.get("detailsUrl")
        if details_url is not None and not isinstance(details_url, str):
            return True
    return False


def note_job_row_checks(
    config: dict[str, Any], entry: dict[str, Any], task_id: Any, pr_number: int, observation: dict[str, Any],
) -> None:
    """Log how contradictory check rows were judged, once per distinct result.

    GitHub can leave such a row unresolved for days, so logging every sync
    would only repeat the same line.
    """
    results = observation.get("jobReconciliation")
    if not results:
        entry.pop("job_row_checks", None)
        return
    noted = {"head_sha": observation.get("headRefOid"), "results": results}
    if entry.get("job_row_checks") == noted:
        return
    entry["job_row_checks"] = noted
    write_activity_log(
        config,
        {
            "type": "github_candidate_job_row_checked",
            "task_id": task_id,
            "message": f"PR #{pr_number} has check rows in flight with a passing conclusion: " + "; ".join(
                f"run {row['run_id']} job {row['job_id']} {'settled' if row['verified'] else 'kept'}, {row['reason']}"
                + (f" ({row['unmet_condition']})" if row.get("unmet_condition") else "")
                for row in results
            ),
            "github_pr": pr_number,
        },
    )


CANDIDATE_STALL_REASON_THRESHOLD = 2
CANDIDATE_SYNC_DEFERRED_STALL_THRESHOLD = 4
# The longest job limit in ci.yml and ci-integ.yml is 48 minutes, so a healthy
# job always changes some check or run before this much time has passed.
CANDIDATE_CI_UNCHANGED_STALL_SECONDS = 60 * 60
CANDIDATE_CI_WAITING_LIMIT = 10
# The approval gate identifies the PR. Only its workflow's required jobs
# can satisfy the dev checks. Gate failure recovery uses the same boundary.
DEV_CI_WORKFLOWS = (
    ("CI", ".github/workflows/ci.yml", "Change scope", ("Commit trailers", "Runtime mirror guard", "Smoke acceptance")),
    ("CI (integration trunk)", UI_E2E_WORKFLOW, "candidate", ("ci-integ",)),
)
MANDATORY_DEV_CHECK_WORKFLOWS = {
    name: (wf, path) for wf, path, _, required in DEV_CI_WORKFLOWS for name in required
}
MAX_GATE_RERUN_PROPAGATION_POLLS = 6


def _recover_failed_approval_gate_runs(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    repo: str,
    task: dict[str, Any],
    number: int,
    head_sha: str,
    observation: dict[str, Any],
    *,
    excluded_run_ids: set[int] | None = None,
) -> tuple[bool, bool]:
    """Retry a gate-only `run_attempt == 1` failure on the failed workflow once.

    In-flight attempt-1 gate-only runs wait to settle before issuing the single
    rerun. Returns ``(should_defer_failure, changed)``. Never masks real test
    failures, never retries a completed sibling workflow, and never toggles PR
    draft state.
    """
    if (
        not candidate_approved_for_full_ci(task)
        or str(observation.get("state") or "").upper() != "OPEN"
        or observation.get("isDraft") is not False
        or not _requires_dev_mandatory_checks(config, observation)
    ):
        return False, False
    try:
        checks, workflow_runs = latest_workflow_checks(observation)
    except (ValueError, TypeError):
        return False, False
    excluded = {
        rid for rid in (excluded_run_ids or set())
        if isinstance(rid, int) and not isinstance(rid, bool)
    }
    draft_run_ids = _draft_checkpoint_run_ids(checks)
    ignored_run_ids = excluded | draft_run_ids
    active_checks = [
        check for check in latest_check_runs(checks, separate_runs=bool(workflow_runs))
        if isinstance(check, dict)
        and not _is_draft_checkpoint_check(check)
        and action_run_id(check) not in ignored_run_ids
    ]
    checks_by_run: dict[int | None, list[dict[str, Any]]] = {}
    for check in active_checks:
        checks_by_run.setdefault(action_run_id(check), []).append(check)

    target_branch = str(observation.get("headRefName") or "")
    candidate_runs: dict[int, dict[str, Any]] = {}
    for run in workflow_runs:
        if not isinstance(run, dict):
            continue
        rid = run.get("id")
        if not isinstance(rid, int) or isinstance(rid, bool) or rid in ignored_run_ids:
            continue
        if (
            run.get("event") != "pull_request"
            or run.get("head_sha") != head_sha
            or (target_branch and run.get("head_branch") != target_branch)
        ):
            continue
        prs = run.get("pull_requests")
        if not (isinstance(prs, list) and any(isinstance(p, dict) and p.get("number") == number for p in prs)):
            continue
        candidate_runs[rid] = run

    failed_run_ids: set[int | None] = set()
    for rid, run in candidate_runs.items():
        if str(run.get("conclusion") or "").upper() in FAILED_WORKFLOW_CONCLUSIONS:
            failed_run_ids.add(rid)
    for rid, run_checks in checks_by_run.items():
        if any(str(c.get("conclusion") or "").upper() in FAILED_WORKFLOW_CONCLUSIONS for c in run_checks):
            failed_run_ids.add(rid)
    if not failed_run_ids:
        return False, False

    entry = task_bus_entry(bus_state, str(task["id"]))
    generation = str(task.get("candidate_generation") or "")
    trigger_key = {"pr": number, "head_sha": head_sha, "candidate_generation": generation}
    trigger = entry.get("full_ci_trigger")
    trigger_matches = (
        isinstance(trigger, dict)
        and trigger.get("pr") == number
        and trigger.get("head_sha") == head_sha
        and str(trigger.get("candidate_generation") or "") == generation
    )
    mandatory_specs = set(MANDATORY_DEV_CHECK_WORKFLOWS.values())
    has_non_failing_sibling = any(
        rid not in failed_run_ids
        and any(_matches_workflow_spec(run, wf_name, wf_path) for wf_name, wf_path in mandatory_specs)
        for rid, run in candidate_runs.items()
    )
    if not (trigger_matches or has_non_failing_sibling):
        return False, False

    recoverable_ids: list[int] = []
    settling_ids: list[int] = []
    for rid in sorted(failed_run_ids, key=lambda v: -1 if v is None else v):
        if rid is None or rid not in candidate_runs:
            return False, False
        run = candidate_runs[rid]
        if run.get("run_attempt") != 1:
            return False, False
        run_status = str(run.get("status") or "").upper()
        run_conclusion = str(run.get("conclusion") or "").upper()
        is_completed_failure = run_status == "COMPLETED" and run_conclusion == "FAILURE"
        is_settling = _is_inflight_workflow_run(run)
        if not (is_completed_failure or is_settling):
            return False, False
        matched_spec = next(
            (spec for spec in DEV_CI_WORKFLOWS if _matches_workflow_spec(run, spec[0], spec[1])),
            None,
        )
        if matched_spec is None:
            return False, False
        _, _, gate_job_name, required_names = matched_spec
        allowed_failed_names = {gate_job_name, *required_names}
        run_checks = checks_by_run.get(rid) or []
        gate_failed = any(
            c.get("name") == gate_job_name
            and str(c.get("status") or "").upper() == "COMPLETED"
            and str(c.get("conclusion") or "").upper() == "FAILURE"
            for c in run_checks
        )
        if not gate_failed:
            return False, False
        failed_checks = [
            c for c in run_checks
            if str(c.get("conclusion") or "").upper() in FAILED_WORKFLOW_CONCLUSIONS
        ]
        if any(c.get("name") not in allowed_failed_names for c in failed_checks):
            return False, False
        if is_completed_failure:
            recoverable_ids.append(rid)
        else:
            settling_ids.append(rid)

    stored = entry.get("gate_failure_reruns")
    if (
        not isinstance(stored, dict)
        or stored.get("key") != trigger_key
        or not isinstance(stored.get("retried_run_ids"), list)
        or not isinstance(stored.get("propagation_polls"), dict)
    ):
        stored = {
            "key": trigger_key,
            "retried_run_ids": [],
            "propagation_polls": {},
        }
    retried_run_ids = [
        rid for rid in stored["retried_run_ids"]
        if isinstance(rid, int) and not isinstance(rid, bool)
    ]
    propagation_polls = {
        str(k): int(v) for k, v in stored["propagation_polls"].items()
        if isinstance(v, int) and not isinstance(v, bool)
    }

    changed = False
    deferred = False
    for rid in settling_ids:
        if rid not in retried_run_ids:
            deferred = True
        else:
            polls = propagation_polls.get(str(rid), 0) + 1
            if polls <= MAX_GATE_RERUN_PROPAGATION_POLLS:
                propagation_polls[str(rid)] = polls
                stored["retried_run_ids"] = retried_run_ids
                stored["propagation_polls"] = propagation_polls
                entry["gate_failure_reruns"] = stored
                deferred = True
            else:
                return False, changed
    for rid in recoverable_ids:
        if rid not in retried_run_ids:
            try:
                run_gh(["api", "--method", "POST", f"repos/{repo}/actions/runs/{rid}/rerun-failed-jobs"])
            except GitHubBusOffline:
                raise
            except GitHubBusError as exc:
                write_activity_log(
                    config,
                    {
                        "type": "github_candidate_gate_rerun_failed",
                        "task_id": task.get("id"),
                        "message": (
                            f"Failed to rerun approval gate for PR #{number} run {rid}: "
                            f"{classify_candidate_read_error(exc)}"
                        ),
                        "github_pr": number,
                        "github_run": rid,
                    },
                )
                return False, changed
            retried_run_ids.append(rid)
            propagation_polls[str(rid)] = 0
            stored["retried_run_ids"] = retried_run_ids
            stored["propagation_polls"] = propagation_polls
            entry["gate_failure_reruns"] = stored
            write_activity_log(
                config,
                {
                    "type": "github_candidate_gate_rerun_requested",
                    "task_id": task.get("id"),
                    "message": (
                        f"Requested single rerun of failed approval gate on PR #{number} "
                        f"run {rid} for candidate {head_sha[:12]}."
                    ),
                    "github_pr": number,
                    "github_run": rid,
                },
            )
            changed = True
            deferred = True
        else:
            polls = propagation_polls.get(str(rid), 0) + 1
            if polls <= MAX_GATE_RERUN_PROPAGATION_POLLS:
                propagation_polls[str(rid)] = polls
                stored["retried_run_ids"] = retried_run_ids
                stored["propagation_polls"] = propagation_polls
                entry["gate_failure_reruns"] = stored
                deferred = True
            else:
                return False, changed
    return deferred, changed


def _recover_partial_draft_only_runs(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    repo: str,
    task: dict[str, Any],
    number: int,
    head_sha: str,
    observation: dict[str, Any],
    *,
    excluded_run_ids: set[int] | None = None,
    cancelled_bridge_ids: set[int] | None = None,
) -> bool:
    """Recover a single-side draft-only workflow run after post-approval promotion.

    When read-after-write lag lets one workflow miss the approval attestation
    comment while the sibling runs full CI, rerun only the draft-only workflow
    run once via `/rerun` (cancelling a waiting `approval-bridge` draft run
    first without approving the bridge or touching the completed sibling).
    """
    if (
        not _approved_for_ci_action(config, repo, task, number, head_sha, observation)
        or observation.get("isDraft") is not False
        or not _requires_dev_mandatory_checks(config, observation)
    ):
        return False
    try:
        checks, workflow_runs = latest_workflow_checks(observation)
    except (ValueError, TypeError):
        return False
    excluded = {
        rid for rid in (excluded_run_ids or set())
        if isinstance(rid, int) and not isinstance(rid, bool)
    }
    waiting_bridge_ids = _waiting_transition_bridge_run_ids(checks)
    draft_run_ids = _draft_checkpoint_run_ids(checks) | waiting_bridge_ids
    target_branch = str(observation.get("headRefName") or "")
    mandatory_specs = sorted(set(MANDATORY_DEV_CHECK_WORKFLOWS.values()))
    post_trigger_pr_runs = [
        run for run in workflow_runs
        if isinstance(run, dict)
        and isinstance(run.get("id"), int)
        and not isinstance(run.get("id"), bool)
        and run["id"] not in excluded
        and run.get("event") == "pull_request"
        and run.get("head_sha") == head_sha
        and (not target_branch or run.get("head_branch") == target_branch)
        and isinstance(run.get("pull_requests"), list)
        and any(isinstance(p, dict) and p.get("number") == number for p in run["pull_requests"])
        and any(_matches_workflow_spec(run, wf_name, wf_path) for wf_name, wf_path in mandatory_specs)
    ]
    entry = task_bus_entry(bus_state, str(task["id"]))
    generation = str(task.get("candidate_generation") or "")
    trigger_key = {"pr": number, "head_sha": head_sha, "candidate_generation": generation}
    trigger_matches = _matching_full_ci_trigger(entry, number, head_sha, generation) is not None
    stored = entry.get("partial_draft_reruns")
    if (
        not isinstance(stored, dict)
        or stored.get("key") != trigger_key
        or not isinstance(stored.get("retried_run_ids"), list)
        or not isinstance(stored.get("cancelled_run_ids"), list)
    ):
        stored = {
            "key": trigger_key,
            "retried_run_ids": [],
            "cancelled_run_ids": [],
        }
    retried_run_ids = [
        rid for rid in stored["retried_run_ids"]
        if isinstance(rid, int) and not isinstance(rid, bool)
    ]
    cancelled_run_ids = [
        rid for rid in stored["cancelled_run_ids"]
        if isinstance(rid, int) and not isinstance(rid, bool)
    ]
    # A receipt alone cannot turn a cancellation into a draft. Only the
    # failure path verifies the completed attempt and all sibling results.
    verified = set(cancelled_run_ids) & (cancelled_bridge_ids or set())
    recoverable_run_ids = draft_run_ids | verified
    has_non_draft_sibling = any(
        run["id"] not in recoverable_run_ids
        and any(
            action_run_id(check) == run["id"]
            and check.get("name") in MANDATORY_SUCCESS_CHECK_NAMES
            for check in checks
        )
        for run in post_trigger_pr_runs
    )
    if not (trigger_matches or has_non_draft_sibling) or any(
        run["id"] not in verified and _has_run_failure_evidence(run, checks)
        for run in post_trigger_pr_runs
    ):
        return False

    changed = False
    pre_approval = _pre_approval_run_ids_for(entry, number, head_sha)
    for wf_name, wf_path in mandatory_specs:
        wf_runs = [run for run in post_trigger_pr_runs if _matches_workflow_spec(run, wf_name, wf_path)]
        if not wf_runs or any(run["id"] not in recoverable_run_ids for run in wf_runs):
            continue
        latest_run = max(wf_runs, key=lambda r: int(r["id"]))
        if type(latest_run.get("run_attempt")) is not int or latest_run["run_attempt"] != 1:
            continue
        rid = latest_run["id"]
        if rid in pre_approval or rid in retried_run_ids or (verified and rid not in verified):
            continue
        run_status = str(latest_run.get("status") or "").upper()
        rerun = run_status == "COMPLETED" and (
            rid in verified or str(latest_run.get("conclusion") or "").upper() == "SUCCESS"
        )
        cancel = (
            run_status == "WAITING" and rid in waiting_bridge_ids and rid not in cancelled_run_ids
            and wf_path == UI_E2E_WORKFLOW
        )
        if not (rerun or cancel):
            continue
        if not _matching_full_ci_attested(entry, number, head_sha, generation):
            if _current_generation_approval_at(task, head_sha=head_sha) is None:
                return False
            _post_full_ci_approval_attestation(entry, repo, task, number, head_sha)
            _checkpoint_ci_action(config, bus_state)
        action = "rerun" if rerun else "cancel"
        try:
            run_gh(["api", "--method", "POST", f"repos/{repo}/actions/runs/{rid}/{action}"])
        except GitHubBusOffline:
            raise
        except GitHubBusError as exc:
            write_activity_log(
                config,
                {
                    "type": f"github_candidate_partial_draft_{action}_failed",
                    "task_id": task.get("id"),
                    "message": (
                        f"Failed to {action} partial draft-only workflow for PR #{number} run {rid}: "
                        f"{classify_candidate_read_error(exc)}"
                    ),
                    "github_pr": number,
                    "github_run": rid,
                },
            )
            continue
        if rerun:
            retried_run_ids.append(rid)
        else:
            cancelled_run_ids.append(rid)
        stored["retried_run_ids"] = retried_run_ids
        stored["cancelled_run_ids"] = cancelled_run_ids
        entry["partial_draft_reruns"] = stored
        _checkpoint_ci_action(config, bus_state)
        write_activity_log(
            config,
            {
                "type": f"github_candidate_partial_draft_{action}_requested",
                "task_id": task.get("id"),
                "message": (
                    f"Requested {action} of partial draft-only workflow on PR #{number} "
                    f"run {rid} for candidate {head_sha[:12]}."
                ),
                "github_pr": number,
                "github_run": rid,
            },
        )
        changed = True
    return changed


def _cancelled_bridge_jobs_only(rows: list[dict[str, Any]], *, rollup: bool = False) -> bool:
    """The gate passed, the bridge never released and no full job ran."""
    results: dict[str, str] = {}
    for row in rows:
        name = row.get("name")
        result = str(row.get("conclusion") or "").upper()
        if rollup and name == "changes" and _is_inflight_workflow_run(row):
            # The rollup can lag the terminal workflow while changes stops.
            continue
        if (
            not isinstance(name, str) or not name or results.get(name, result) != result
            or str(row.get("status") or "").upper() != "COMPLETED"
            or result not in {"SUCCESS", "SKIPPED", "CANCELLED"}
            or (result == "SUCCESS" and name not in {"candidate", "Repo classification", "changes"})
        ):
            return False
        # changes can be interrupted while the independent bridge waits.
        # A runner executing the bridge or a downstream job contradicts that wait.
        steps = row.get("steps", [])
        if not isinstance(steps, list) or (steps and result == "CANCELLED" and name != "changes"):
            return False
        if any(
            not isinstance(step, dict)
            or str(step.get("conclusion") or "").upper() not in {"SUCCESS", "SKIPPED", "CANCELLED"}
            for step in steps
        ):
            return False
        results[name] = result
    return results.get("candidate") == "SUCCESS" and results.get(TRANSITION_BRIDGE_CHECK_NAME) == "CANCELLED"


def _verified_bridge_cancellation(
    repo: str, number: int, run: dict[str, Any], checks: list[dict[str, Any]],
) -> bool:
    """Confirm a cancelled dependency cascade against this run's attempt, not just its rollup."""
    rid = run["id"]
    error, _ = _validate_run_identity(
        run, repo_slug=repo, head_sha=run["head_sha"], head_branch=run["head_branch"],
        pr_number=number, run_id=rid, run_attempt=1, workflow_id=None, require_html_url=True,
    )
    if error or not _cancelled_bridge_jobs_only(checks, rollup=True):
        return False
    run_url = f"https://github.com/{repo}/actions/runs/{rid}"
    if any(
        not _is_positive_int(job_id := _merged_rollup_job_id(check))
        or check.get("detailsUrl") != f"{run_url}/job/{job_id}"
        or check.get("workflowName") != run.get("name")
        for check in checks
    ):
        return False
    if not any(
        check["name"] != TRANSITION_BRIDGE_CHECK_NAME
        and str(check.get("conclusion")).upper() == "CANCELLED"
        for check in checks
    ):
        # Original skipped-checkpoint shape: no cancelled dependent to disambiguate.
        return True
    try:
        payload = gh_json([
            "api", f"repos/{repo}/actions/runs/{rid}/attempts/1/jobs?per_page=100",
            "--paginate", "--slurp",
        ])
    except GitHubBusOffline:
        raise
    except GitHubBusError:
        return False
    by_id, jobs, error = _validate_attempt_jobs_payload(payload)
    if error or not by_id or not jobs or not _cancelled_bridge_jobs_only(jobs):
        return False
    for job in jobs:
        if (
            type(job.get("run_id")) is not int or job["run_id"] != rid
            or type(job.get("run_attempt")) is not int or job["run_attempt"] != 1
            or job.get("head_sha") != run["head_sha"] or job.get("head_branch") != run["head_branch"]
            or job.get("workflow_name") != run.get("name")
            or job.get("html_url") != f"{run_url}/job/{job['id']}"
            or not _merged_job_identity_matches(repo, rid, job)
        ):
            return False
    return all(
        (job := by_id.get(_merged_rollup_job_id(check))) is not None
        and job["name"] == check["name"]
        and (
            str(job["conclusion"]).upper() == str(check.get("conclusion") or "").upper()
            or (job["name"] == "changes" and _is_inflight_workflow_run(check))
        )
        for check in checks
    )


def _recover_self_cancelled_bridge_runs(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    repo: str,
    task: dict[str, Any],
    number: int,
    head_sha: str,
    observation: dict[str, Any],
    *,
    excluded_run_ids: set[int] | None = None,
    retry_runtime: dict[str, Any] | None = None,
) -> tuple[bool, bool]:
    """Recover a waiting transition-bridge run cancelled by this bus on an earlier sync.

    Returns ``(deferred_as_running, bus_state_changed)``. Never masks any
    external cancellation, non-cancelled failure, or genuine sibling failure.
    """
    entry = task_bus_entry(bus_state, str(task["id"]))
    retained = retry_runtime is not None
    if (
        not _approved_for_ci_action(config, repo, task, number, head_sha, observation, retained_retry=retained)
        or not isinstance(observation.get("isDraft"), bool)
        or (observation["isDraft"] and entry.get("pr_is_draft") is not True)
        or not _requires_dev_mandatory_checks(config, observation)
    ):
        return False, False
    generation = str(task.get("candidate_generation") or "")
    trigger_key = {"pr": number, "head_sha": head_sha, "candidate_generation": generation}
    stored = entry.get("partial_draft_reruns")
    if (
        not isinstance(stored, dict)
        or stored.get("key") != trigger_key
        or not isinstance(stored.get("cancelled_run_ids"), list)
        or not isinstance(stored.get("retried_run_ids"), list)
        or not all(_is_positive_int(rid) for rid in stored["cancelled_run_ids"] + stored["retried_run_ids"])
    ):
        return False, False
    cancelled_run_ids = set(stored["cancelled_run_ids"])
    if not cancelled_run_ids:
        return False, False
    try:
        checks, workflow_runs = latest_workflow_checks(observation)
    except (ValueError, TypeError):
        return False, False
    excluded = {
        rid for rid in (excluded_run_ids or set())
        if isinstance(rid, int) and not isinstance(rid, bool)
    }
    target_branch = str(observation.get("headRefName") or "")
    matching = []
    for run in workflow_runs:
        if (
            not isinstance(run, dict)
            or not isinstance(run.get("id"), int)
            or isinstance(run.get("id"), bool)
        ):
            continue
        rid = run["id"]
        if (
            rid not in cancelled_run_ids
            or rid in excluded
            or run.get("event") != "pull_request"
            or run.get("head_sha") != head_sha
            or run.get("head_branch") != target_branch
            or not isinstance(run.get("pull_requests"), list)
            or not any(isinstance(p, dict) and p.get("number") == number for p in run["pull_requests"])
            or not _matches_workflow_spec(run, *MANDATORY_DEV_CHECK_WORKFLOWS[FULL_CI_CHECK_NAME])
            or type(run.get("run_attempt")) is not int or run["run_attempt"] != 1
            or str(run.get("status") or "").upper() != "COMPLETED"
            or str(run.get("conclusion") or "").upper() != "CANCELLED"
        ):
            continue
        matching.append(run)
    if len(matching) != 1:
        return False, False
    bridge = matching[0]
    rid = bridge["id"]
    if retained and (
        rid != github_actions_run_id(task.get("ci_run_url"), pr_url=task["pr_url"])
        or rid in stored["retried_run_ids"]
        or entry.get("full_ci_triggered") == trigger_key
        or _matching_full_ci_trigger(entry, number, head_sha, generation)
        or candidate_ci_status(observation, require_dev_checks=True, excluded_run_ids=excluded)[0] != "failure"
    ):
        return False, False
    # Drop the bridge *before* supersession: otherwise it can evict a genuine
    # failure in an earlier run of this workflow. Also check draft siblings,
    # whose failures aren't normally candidate CI evidence.
    others = {
        **observation,
        "workflowRuns": [row for row in observation["workflowRuns"] if row["id"] != rid],
        "statusCheckRollup": [
            row for row in observation.get("statusCheckRollup") or [] if action_run_id(row) != rid
        ],
    }
    other_status, _ = candidate_ci_status(others, require_dev_checks=True, excluded_run_ids=excluded)
    if others.get("workflowRunLookupFailed") or other_status == "failure" or any(
        run["id"] != rid and run["id"] not in excluded and _has_run_failure_evidence(run, checks)
        for run in workflow_runs
    ):
        return False, False
    run_checks = [check for check in checks if action_run_id(check) == rid]
    if not _verified_bridge_cancellation(repo, number, bridge, run_checks):
        return False, False
    retried_run_ids = set(stored["retried_run_ids"])
    raw_polls = stored.get("propagation_polls")
    propagation_polls = (
        {
            str(k): int(v)
            for k, v in raw_polls.items()
            if isinstance(v, int) and not isinstance(v, bool)
        }
        if isinstance(raw_polls, dict)
        else {}
    )
    # After an acknowledged undo, GitHub can briefly return the old ready
    # state. Use the same bounded propagation wait as a delayed rerun.
    awaiting_draft = entry.get("pr_is_draft") is True and observation["isDraft"] is False
    if rid not in retried_run_ids and not awaiting_draft:
        if (
            not _matching_full_ci_attested(entry, number, head_sha, generation)
            and _current_generation_approval_at(task, head_sha=head_sha) is None
        ):
            return False, False
        # Rerunning a synchronize event would park at the same bridge again.
        # When neither side ran full CI, trigger one fresh ready_for_review
        # event and exclude both pre-approval runs from candidate evidence.
        if (
            not _matching_full_ci_trigger(entry, number, head_sha, generation)
            and _observation_has_only_draft_checks(
                observation, cancelled_bridge_ids={rid}, pending_cancellations=stored["cancelled_run_ids"],
            )
        ):
            if retry_runtime is not None and (
                _has_active_worker(retry_runtime, task["id"]) or _retry_has_local_work(config, task, retry_runtime)
            ):
                return False, False
            triggered, _ = _sync_pr_draft_state_for_candidate(
                config, bus_state, repo, task, number, target_branch, head_sha, observation,
                cancelled_bridge_ids={rid}, retained_retry=retained,
            )
            return triggered, triggered
        if retained:
            return False, False
        if not _recover_partial_draft_only_runs(
            config, bus_state, repo, task, number, head_sha, observation,
            excluded_run_ids=excluded_run_ids, cancelled_bridge_ids={rid},
        ):
            return False, False
        propagation_polls[str(rid)] = 0
        stored["propagation_polls"] = propagation_polls
        return True, True
    polls = propagation_polls.get(str(rid), 0) + 1
    if polls > MAX_GATE_RERUN_PROPAGATION_POLLS:
        return False, False
    propagation_polls[str(rid)] = polls
    stored["propagation_polls"] = propagation_polls
    entry["partial_draft_reruns"] = stored
    return True, False


# Stall codes with this prefix belong to the merge gate, so reconciliation
# leaves them alone while the candidate is still integrating.
MERGE_STALL_CODE_PREFIX = "merge:"


def _running_stall_reason(
    observation: dict[str, Any], *, awaiting_review: bool = False, waiting_on: list[dict[str, Any]] | None = None,
) -> tuple[str, str] | None:
    """Return a structured, de-identified stall (code, detail) when CI remains
    ``running`` for a non-ordinary reason rather than genuinely in-flight work.
    """
    unsettled = [
        row for row in (observation.get("jobReconciliation") or [])
        if isinstance(row, dict) and not row.get("verified")
    ]
    if unsettled:
        parts = [
            f"run {row.get('run_id')} job {row.get('job_id')} {row.get('reason')}"
            + (f" ({row['unmet_condition']})" if row.get("unmet_condition") else "")
            for row in unsettled
        ]
        return (
            "unresolved_job_status:" + "|".join(parts),
            "unresolved contradictory job status (" + "; ".join(parts) + ")",
        )
    if str(observation.get("state") or "").upper() == "MERGED":
        missing = [
            f"{name} ({path})" for name, (_, path) in MANDATORY_DEV_CHECK_WORKFLOWS.items()
            if any(row.get("name") == name for row in waiting_on or [])
        ]
        gates = [
            f"run {rid} requires {gate} PR evidence"
            for _, _, gate, required in DEV_CI_WORKFLOWS
            for rid in sorted({
                row["unverified_pr_run"] for row in waiting_on or []
                if row.get("name") in required and type(row.get("unverified_pr_run")) is int
            })
        ]
        extra: list[str] = []
        for row in waiting_on or []:
            if not isinstance(row, dict):
                continue
            name = row.get("name")
            detail_text = str(row.get("detail") or "").strip()
            if name == "actual merge tree" and detail_text:
                item = f"actual merge tree ({detail_text})"
            elif name == "merged delivery provenance" and detail_text:
                item = detail_text
            elif name == "post-approval full CI":
                item = "post-approval full CI"
            else:
                continue
            if item not in extra:
                extra.append(item)
        detail = ", ".join(missing + gates + extra)
        return (
            f"merged_without_mandatory_dev_ci:{detail}",
            "PR is merged without verified mandatory dev CI checks"
            + (f" for {detail}" if detail else "")
            + "; awaiting successful jobs and matching pull_request evidence before recording merge",
        )
    if awaiting_review:
        return None
    try:
        checks, workflow_runs = latest_workflow_checks(observation)
    except (ValueError, TypeError):
        return None
    check_names = {check.get("name") for check in checks if isinstance(check, dict)}
    missing_ci_integ = DRAFT_CHECKPOINT_CHECK_NAME in check_names and FULL_CI_CHECK_NAME not in check_names
    missing_ci = bool(check_names & DRAFT_CI_CHECK_NAMES) and FULL_SMOKE_CHECK_NAME not in check_names
    if missing_ci_integ or missing_ci:
        draft_run_ids = _draft_checkpoint_run_ids(checks)
        for check in latest_check_runs(checks, separate_runs=bool(workflow_runs)):
            if _is_draft_checkpoint_check(check) or action_run_id(check) in draft_run_ids:
                continue
            status = str(check.get("status") or "").upper()
            if status != "COMPLETED" or not _check_conclusion_passed(check):
                return None
        for run in workflow_runs:
            if not isinstance(run, dict) or run.get("id") in draft_run_ids:
                continue
            status = str(run.get("status") or "").upper()
            conclusion = str(run.get("conclusion") or "").upper()
            if status != "COMPLETED" or conclusion not in SUCCESSFUL_WORKFLOW_CONCLUSIONS:
                return None
        if missing_ci_integ:
            return (
                "draft_checkpoint_only",
                "only draft checkpoint checks observed; awaiting full ci-integ",
            )
        return (
            "draft_ci_only",
            "only draft CI fast checks observed; awaiting full CI",
        )
    return None


def _plain_check_name(value: Any) -> str:
    """Return a quoted check name, or "" unless it has the plain shape of a
    job name: a check name is outside input."""
    name = str(value or "")
    return f'"{name}"' if re.fullmatch(r"[\w .:/(){}$-]{1,80}", name) else ""


def _describe_waiting_ci(row: dict[str, Any]) -> str:
    """Name one unfinished check or workflow run by its GitHub ids."""
    state = "/".join(
        str(row[field]).lower() for field in ("status", "conclusion", "state") if row.get(field)
    ) or "no status"
    if isinstance(row.get("id"), int):
        # A finished run is only listed when it left no check row behind.
        passed = str(row.get("conclusion") or "").upper() in SUCCESSFUL_WORKFLOW_CONCLUSIONS
        return f"run {row['id']} ({state}{', no check reported' if passed else ''})"
    parts = [
        f"run {run_id}" if (run_id := action_run_id(row)) else "",
        f"job {job_id}" if (job_id := _check_run_job_id(row)) > 0 else "",
        _plain_check_name(row.get("name") or row.get("context")),
    ]
    return f"{' '.join(filter(None, parts)) or 'unnamed check'} ({state})"


def _unchanged_ci_stall_reason(
    entry: dict[str, Any], task: dict[str, Any], observation: dict[str, Any], waiting: list[dict[str, Any]],
) -> tuple[str, str] | None:
    """Return a stall (code, detail) once a running candidate's checks and runs
    have all stayed the same for ``CANDIDATE_CI_UNCHANGED_STALL_SECONDS``.

    The first sighting of the current state is kept on the bus entry. Any
    change to a check or run starts the time again.
    """
    held_for_review = task.get("status") == "review" and (
        (observation.get("isDraft") is True and task.get("reviewed_sha") != task.get("candidate_sha"))
        or all(str(row.get("status") or "").upper() == "WAITING" for row in waiting)
    )
    # ci-integ holds the UI E2E jobs until the review is approved
    # (`release_ui_e2e`), so that wait belongs to the review, not to CI.
    if not waiting or held_for_review or task.get("status") not in {"review", "integrating"}:
        entry.pop("ci_unchanged", None)
        return None
    checks, workflow_runs = latest_workflow_checks(observation)
    rows = sorted(
        json.dumps([row.get(field) for field in fields])
        for group, fields in (
            (checks, ("detailsUrl", "targetUrl", "name", "context", "status", "conclusion", "state",
                      "startedAt", "completedAt")),
            (workflow_runs, ("id", "run_attempt", "status", "conclusion")),
        )
        for row in group
    )
    fingerprint = hashlib.sha256(json.dumps([observation.get("headRefOid"), rows]).encode()).hexdigest()
    now = _iso_now_dt()
    seen = entry.get("ci_unchanged")
    since = _parse_iso(seen.get("since")) if isinstance(seen, dict) and seen.get("fingerprint") == fingerprint else None
    if since is None:
        since = now
        entry["ci_unchanged"] = {"fingerprint": fingerprint, "since": now.isoformat().replace("+00:00", "Z")}
    if (now - since).total_seconds() < CANDIDATE_CI_UNCHANGED_STALL_SECONDS:
        return None
    items = sorted({_describe_waiting_ci(row) for row in waiting})
    listed = "; ".join(items[:CANDIDATE_CI_WAITING_LIMIT])
    if len(items) > CANDIDATE_CI_WAITING_LIMIT:
        listed += f"; and {len(items) - CANDIDATE_CI_WAITING_LIMIT} more"
    return (
        f"ci_unchanged:{fingerprint}",
        f"no check or workflow run has changed since {entry['ci_unchanged']['since']}; still waiting on {listed}",
    )


def _record_candidate_stall_reason(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    task: dict[str, Any],
    *,
    code: str,
    message: str,
    pr_number: int | None = None,
    threshold: int = CANDIDATE_STALL_REASON_THRESHOLD,
) -> bool:
    """Persist a de-identified observation stall reason onto the card once per
    distinct stall condition via ``ai_status``'s ``note`` transaction.
    """
    if task.get("status") not in {"review", "integrating"}:
        return False
    candidate_sha = str(task.get("candidate_sha") or "").strip()
    if not candidate_sha or candidate_sha == "not_applicable":
        return False
    entry = task_bus_entry(bus_state, str(task["id"]))
    key = {"candidate_sha": candidate_sha, "pr": pr_number, "code": code}
    previous = entry.get("candidate_stall_observation")
    if (
        isinstance(previous, dict)
        and all(previous.get(field) == value for field, value in key.items())
    ):
        count = int(previous.get("count") or 0) + 1
        noted = bool(previous.get("noted"))
    else:
        count = 1
        noted = False
    state = {**key, "count": count, "noted": noted}
    entry["candidate_stall_observation"] = state
    if noted or count < threshold:
        return False
    if str(task.get("next") or "").strip() == message:
        state["noted"] = True
        return False
    run_ai_status(config, "note", str(task["id"]), message, actor="Supervisor")
    state["noted"] = True
    return True


def candidate_pr_observation(repo: str, number: int) -> dict[str, Any]:
    data = gh_json(
        [
            "pr",
            "view",
            str(number),
            "--repo",
            repo,
            "--json",
            "url,state,isDraft,baseRefName,headRefName,headRefOid,mergeStateStatus,mergeCommit,mergedAt,autoMergeRequest,statusCheckRollup",
        ]
    )
    if not isinstance(data, dict):
        raise GitHubBusError(f"GitHub did not return PR #{number} metadata")
    raw_url = data.get("url")
    # A missing, blank, or wrongly-typed `url` (None, "", whitespace-only, or
    # a list) previously collapsed through `str(... or "").strip()` into an
    # empty string, and the mismatch check below only fired when `url` was
    # truthy -- so an invalid url silently skipped the check entirely instead
    # of being isolated like any other malformed response. That let every
    # caller of this function (`upsert_review_pr`'s bound-PR, cache-hit, and
    # cold-search branches) keep treating the rest of a single bad read as
    # trustworthy and send `pr edit`/`--add-reviewer`/`pr ready`/`pr merge`
    # for a PR this function never actually confirmed the identity of
    # (DEV-FIX-1992273A4B060926 F1).
    if not isinstance(raw_url, str):
        raise GitHubBusError(f"GitHub did not return a url for PR #{number}")
    url = raw_url.strip()
    # A present `url` that does not name the exact PR just requested is not
    # this PR's metadata at all -- e.g. a malformed/foreign response for
    # `pr view <number>` reporting some other PR's url. Trusting it let a
    # caller rewrite the task's bound `pr_url` to point at the wrong PR and
    # keep reading/merging that PR for every later round, since the board
    # cache has no other way to notice the switch (DEV-FIX-1992273A4B060926).
    if url != f"https://github.com/{repo}/pull/{number}":
        raise GitHubBusError(f"GitHub returned PR #{number} metadata with a mismatched url")
    # Only the stripped `url` above was ever validated -- returning the raw,
    # un-normalized field left incidental whitespace (observed from GitHub on
    # a noisy read) flowing straight into `PR_URL`/`pr_url` comparisons. The
    # board always stores the stripped value (bin/ai_status.py's own
    # `.strip()` on `PR_URL`), so an unstripped observation never matched the
    # value already on the task and kept re-triggering a redundant
    # `candidate_reconciled` transaction every single round even though
    # nothing had actually changed (DEV-FIX-1992273A4B060926 F1/F1c).
    data["url"] = url
    data["number"] = number
    checks = data.get("statusCheckRollup") or []
    if _status_check_rollup_malformed(checks):
        # A rollup this ill-shaped (e.g. GitHub returning an object instead
        # of an array, or a list containing a bare `None`/a dict with a
        # non-string `name`) is not "no checks yet" -- `... or []` above
        # only normalizes an absent/empty field, and the `isinstance(checks,
        # list)` guard just below silently skips all per-item validation
        # whenever this field is not a list at all. Every caller of this
        # function already isolates `workflowRunLookupFailed` the moment it
        # is set (DEV-FIX-1992273A4B060926 F1d) -- some of them (e.g.
        # `upsert_review_pr`'s bound-PR branch) never look at
        # `statusCheckRollup` themselves and would otherwise treat this read
        # as a clean, fully-confirmed observation. Flagging it here, at the
        # read boundary, isolates this one candidate's malformed response
        # for every caller instead of only the ones that happen to also call
        # `candidate_ci_status` this same round (DEV-FIX-1992273A4B060926
        # F1-2).
        data["workflowRunLookupFailed"] = True
    if isinstance(checks, list):
        # A check's own `detailsUrl` feeds `action_run_id`/`github_actions_run_id`
        # (chair_policy.py), which requires an exact `re.fullmatch` and therefore
        # silently fails to parse a run id out of an otherwise-valid link that
        # merely carries incidental whitespace. That parse failure suppressed
        # `observed_run_ids` below, which skipped the Actions-run lookup
        # entirely and let a genuinely failed run's check row be trusted at
        # face value as a completed success. Normalizing once here, before any
        # parsing or comparison, keeps every downstream read and the raw
        # committed link's genuine wording consistent (DEV-FIX-1992273A4B060926
        # F1/F1c).
        for check in checks:
            if not isinstance(check, dict):
                continue
            details_url = check.get("detailsUrl")
            if details_url is None:
                # A legitimate external check reports no Actions link at
                # all; that is ordinary, already-handled evidence, not a
                # malformed field.
                continue
            if not isinstance(details_url, str):
                # `detailsUrl` is some other JSON type (e.g. GitHub ever
                # wrapping it in an array). `action_run_id`'s `isinstance`
                # guard silently treats that exactly like a legitimate
                # external check with no Actions link at all, so this
                # check's own status/conclusion gets trusted at face value
                # with zero Actions queries -- and a later
                # `str(check.get("detailsUrl") or "")` stringifies the
                # malformed value into a URL-shaped string that gets
                # written straight into `ci_run_url` as if it were a real
                # link. Rejecting it here, at the read boundary and before
                # any parsing or comparison, isolates only this one
                # candidate's read this round instead of mistaking
                # malformed data for a passing, unlinked check
                # (DEV-FIX-1992273A4B060926 F1).
                raise GitHubBusError(f"GitHub returned PR #{number} with a malformed check detailsUrl")
            check["detailsUrl"] = details_url.strip()
    observed_run_ids = {
        run_id for check in checks
        if isinstance(check, dict) and (run_id := action_run_id(check)) is not None
    } if isinstance(checks, list) else set()
    if str(data.get("state") or "").upper() in {"OPEN", "MERGED"} and observed_run_ids:
        head = str(data.get("headRefOid") or "")
        target_branch = data.get("headRefName")
        if not re.fullmatch(r"[0-9a-f]{40}", head) or not isinstance(target_branch, str) or not target_branch.strip():
            data["workflowRunLookupFailed"] = True
            return data
        try:
            payload = gh_json([
                "api", f"repos/{repo}/actions/runs?head_sha={head}&per_page=100",
                "--paginate", "--slurp",
            ])
            pages = payload if isinstance(payload, list) else [payload]
            if not pages or any(not isinstance(page, dict) or not isinstance(page.get("workflow_runs"), list) for page in pages):
                raise GitHubBusError("GitHub did not return workflow run metadata")
            runs = [run for page in pages for run in page["workflow_runs"]]
            known_ids = {
                run["id"] for run in runs
                if isinstance(run, dict) and isinstance(run.get("id"), int) and not isinstance(run.get("id"), bool)
            }
            missing_run_ids = observed_run_ids - known_ids
            all_runs = recover_workflow_runs(repo, head, runs, missing_run_ids) if missing_run_ids else runs
            data["workflowRuns"] = all_runs
            # The fetch above can succeed (a well-formed JSON list) while the
            # run data itself is unusable as evidence: a run id this
            # observation's own checks reference reports a `head_sha` foreign
            # to `headRefOid`, two pages disagree about the same run id, or a
            # run is missing required workflow context. `latest_workflow_checks`
            # already contains exactly that validation, but every existing
            # caller only reaches it later this same cycle -- often via a
            # second, independently-fetched observation of the identical PR
            # (another reconciliation pass, the auto-merge gate's own re-read)
            # that happens to come back clean. Validating this fetch's own
            # result against this fetch's own checks immediately, at the read
            # boundary, lets *this* read flag itself before any caller ever
            # inspects it -- instead of the flag only ever landing on
            # whichever unrelated read happened to hit `candidate_ci_status`
            # (DEV-FIX-1992273A4B060926 F1d).
            try:
                latest_workflow_checks(data)
            except (ValueError, TypeError):
                data["workflowRunLookupFailed"] = True
            else:
                # Drop CheckRuns belonging to foreign branches (e.g. a sibling
                # PR sharing the same head commit) once target-branch
                # provenance is verified.
                foreign_run_ids = {
                    run["id"] for run in all_runs
                    if isinstance(run, dict)
                    and isinstance(run.get("id"), int)
                    and not isinstance(run.get("id"), bool)
                    and run.get("head_sha") == head
                    and isinstance(run.get("head_branch"), str)
                    and run["head_branch"]
                    and run["head_branch"] != target_branch
                }
                if foreign_run_ids and isinstance(data.get("statusCheckRollup"), list):
                    if data.get("baseRefName") == "dev" and str(data.get("state")).upper() == "MERGED":
                        # Foreign results cannot vote on this PR. Retain only
                        # their job IDs to detect a second owner after filtering.
                        data["foreignBranchJobIds"] = [
                            job_id for check in checks
                            if isinstance(check, dict) and action_run_id(check) in foreign_run_ids
                            and (job_id := _merged_rollup_job_id(check)) is not None
                        ]
                    data["statusCheckRollup"] = [
                        check for check in data["statusCheckRollup"]
                        if not isinstance(check, dict) or action_run_id(check) not in foreign_run_ids
                    ]
            # Filter workflowRuns to same-head, target-branch runs regardless
            # of validation outcome so foreign runs never leak downstream,
            # while preserving all same-branch runs for failed_run_id recovery.
            data["workflowRuns"] = [
                run for run in all_runs
                if isinstance(run, dict)
                and run.get("head_sha") == head
                and run.get("head_branch") == target_branch
            ]
        except GitHubBusOffline:
            # Connectivity/global-outage signals are not this PR's problem
            # to isolate; let the caller apply the usual backoff.
            raise
        except GitHubBusError:
            # Missing provenance cannot prove either supersession or a pass.
            data["workflowRunLookupFailed"] = True
    # The only place a row in flight with a SUCCESS conclusion can be settled:
    # `candidate_ci_status` and the recovery check both read this result
    # (DEV-FIX-E470FC841BC83344).
    return reconcile_contradictory_action_checks(repo, data, gh_json_fn=gh_json)


def action_run_id(check: dict[str, Any]) -> int | None:
    return github_actions_run_id(check.get("detailsUrl"))


def _workflow_context(run: dict[str, Any]) -> tuple[Any, ...]:
    return (run.get("workflow_id"), run.get("event"), run.get("head_branch"),
            tuple(sorted(pr["number"] for pr in run["pull_requests"])))


def _is_supersedable_cancelled_pr_run(run: dict[str, Any], checks: list[Any]) -> bool:
    """True for a completed/cancelled pull_request run with no real full-CI failure.

    Allows a newer same-context draft/bridge pull_request run to supersede an
    earlier concurrency-cancelled run that either produced zero jobs or only
    failed in required aggregate/gate-dependent jobs strictly because its own
    gate job (`Change scope` or `candidate`) was cancelled.
    """
    if (
        run.get("event") != "pull_request"
        or str(run.get("status") or "").upper() != "COMPLETED"
        or str(run.get("conclusion") or "").upper() != "CANCELLED"
    ):
        return False
    run_id = run.get("id")
    run_checks = [
        check for check in checks
        if isinstance(check, dict) and action_run_id(check) == run_id
    ]
    if not run_checks:
        return True
    non_cancelled_failed = FAILED_WORKFLOW_CONCLUSIONS - {"CANCELLED"}
    failing_checks = [
        check for check in run_checks
        if str(check.get("conclusion") or "").upper() in non_cancelled_failed
    ]
    if not failing_checks:
        return True
    if any(str(check.get("conclusion") or "").upper() != "FAILURE" for check in failing_checks):
        return False
    run_path = str(run.get("path") or "").strip()
    run_name = str(run.get("name") or "").strip()
    no_wf_meta = not run_path and not run_name
    if no_wf_meta or _matches_workflow_spec(run, "CI", ".github/workflows/ci.yml"):
        scope_rows = [check for check in run_checks if check.get("name") == "Change scope"]
        if (
            scope_rows
            and all(
                str(check.get("status") or "").upper() == "COMPLETED"
                and str(check.get("conclusion") or "").upper() == "CANCELLED"
                for check in scope_rows
            )
            and all(check.get("name") in REQUIRED_CI_CHECK_NAMES for check in failing_checks)
        ):
            return True
    if no_wf_meta or _matches_workflow_spec(run, "CI (integration trunk)", ".github/workflows/ci-integ.yml"):
        cand_rows = [check for check in run_checks if check.get("name") == "candidate"]
        if (
            cand_rows
            and all(
                str(check.get("status") or "").upper() == "COMPLETED"
                and str(check.get("conclusion") or "").upper() == "CANCELLED"
                for check in cand_rows
            )
            and all(check.get("name") == FULL_CI_CHECK_NAME for check in failing_checks)
        ):
            return True
    return False


def _has_run_failure_evidence(run: dict[str, Any], checks: list[Any]) -> bool:
    if str(run.get("conclusion") or "").upper() in FAILED_WORKFLOW_CONCLUSIONS:
        return True
    run_id = run.get("id")
    return any(
        isinstance(check, dict)
        and action_run_id(check) == run_id
        and str(check.get("conclusion") or "").upper() in FAILED_WORKFLOW_CONCLUSIONS
        for check in checks
    )


def latest_workflow_checks(
    observation: dict[str, Any], *, required_run_id: int | None = None,
) -> tuple[list[Any], list[dict[str, Any]]]:
    """Discard an older run only with matching head and workflow context."""
    checks = observation.get("statusCheckRollup") or []
    if observation.get("workflowRunLookupFailed"):
        raise ValueError("Workflow run provenance unavailable")
    if "workflowRuns" not in observation:
        return checks, []
    rows = observation["workflowRuns"]
    if not isinstance(rows, list):
        raise ValueError("Invalid workflow run provenance")
    target_branch = observation.get("headRefName")
    if not isinstance(target_branch, str) or not target_branch.strip():
        raise ValueError("Missing target branch")
    observed_ids = {action_run_id(check) for check in checks if isinstance(check, dict)} - {None}
    # A draft-checkpoint run is a different, lesser kind of evidence than a
    # genuine full-CI run even when both share the same workflow file and
    # therefore the same (workflow_id, event, head_branch, pr_numbers)
    # context -- the draft shortcut reports under DRAFT_CHECKPOINT_CHECK_NAME
    # in place of FULL_CI_CHECK_NAME while the PR is a draft. Folding both
    # into the same supersession bucket let a later draft-checkpoint run
    # silently discard an earlier genuine run's checks (including a real
    # failure) just for being newer, resolving a never-fully-tested
    # candidate as success (DEV-FIX-1992273A4B060926 F1). Keying each run's
    # context on whether it reported the draft-checkpoint check keeps the
    # two kinds of run in separate supersession buckets so neither can
    # silently stand in for the other. Using `_draft_checkpoint_run_ids`
    # here (rather than matching the draft-named check alone) matters: a
    # run that reports *both* the draft-checkpoint shortcut and a genuine
    # `ci-integ` check for the same run id is contradictory data, not a
    # pure draft-checkpoint run. Classifying it as draft anyway put it in
    # the same supersession bucket as a later, truly-draft-only run, which
    # then evicted the earlier run's genuine failure before
    # `candidate_ci_status` ever got a chance to isolate it -- recomputing
    # the draft/genuine split downstream, after supersession already
    # discarded the evicted run's checks, was too late to recover them
    # (DEV-FIX-1992273A4B060926 F1a).
    draft_run_ids = _draft_checkpoint_run_ids(checks) | _waiting_transition_bridge_run_ids(checks)
    # A partial rollup may omit the original failure. Require its metadata
    # and apply the same head, branch and supersession rules as visible jobs.
    if required_run_id is not None:
        observed_ids.add(required_run_id)
    by_id: dict[int, dict[str, Any]] = {}
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("id"), int) or isinstance(row.get("id"), bool):
            raise ValueError("Invalid workflow run identity")
        if row["id"] in by_id and row != by_id[row["id"]]:
            raise ValueError("Conflicting workflow run snapshots")
        by_id[row["id"]] = row
    contexts: dict[int, tuple[Any, ...]] = {}
    latest: dict[tuple[Any, ...], dict[str, Any]] = {}
    non_draft_runs_by_base: dict[tuple[Any, ...], list[dict[str, Any]]] = {}
    foreign_branch_run_ids: set[int] = set()
    for run_id in observed_ids:
        run = by_id.get(run_id)
        if not run or not run.get("head_sha") or run.get("head_sha") != observation.get("headRefOid"):
            raise ValueError("Missing or foreign-head workflow run")
        run_branch = run.get("head_branch")
        if not isinstance(run_branch, str) or not run_branch.strip():
            raise ValueError("Incomplete workflow context")
        if run_branch != target_branch:
            if run_id == required_run_id:
                raise ValueError("Foreign-branch workflow run")
            foreign_branch_run_ids.add(run_id)
            continue
        created = _parse_iso(run.get("created_at"))
        prs = run.get("pull_requests")
        if not created or not run.get("workflow_id") or not run.get("event") or not isinstance(prs, list):
            raise ValueError("Incomplete workflow context")
        if any(not isinstance(pr, dict) or not isinstance(pr.get("number"), int) for pr in prs):
            raise ValueError("Incomplete pull-request context")
        base_context = _workflow_context(run)
        is_draft_run = run_id in draft_run_ids
        if not is_draft_run:
            non_draft_runs_by_base.setdefault(base_context, []).append(run)
        context = base_context + (is_draft_run,)
        contexts[run_id] = context
        previous = latest.get(context)
        if previous is None or (created, run_id) > (_parse_iso(previous["created_at"]), previous["id"]):
            latest[context] = run
    # Newly queued workflows and reruns can exist before their CheckRuns appear.
    observed_workflow_ids = {context[0] for context in latest}
    pr_number = observation.get("number")
    for run_id, run in by_id.items():
        if (
            run_id in observed_ids
            or run.get("head_sha") != observation.get("headRefOid")
            or run.get("head_branch") != target_branch
        ):
            continue
        prs = run.get("pull_requests")
        is_pr_run = (
            isinstance(pr_number, int)
            and run.get("event") == "pull_request"
            and isinstance(prs, list)
            and any(isinstance(pr, dict) and pr.get("number") == pr_number for pr in prs)
        )
        if not is_pr_run and run.get("workflow_id") not in observed_workflow_ids:
            continue
        created = _parse_iso(run.get("created_at"))
        if (
            not created
            or not run.get("workflow_id")
            or not isinstance(prs, list)
            or any(not isinstance(pr, dict) or not isinstance(pr.get("number"), int) for pr in prs)
        ):
            raise ValueError("Incomplete newer workflow context")
        base_context = _workflow_context(run)
        is_draft_run = run_id in draft_run_ids
        if not is_draft_run:
            non_draft_runs_by_base.setdefault(base_context, []).append(run)
        context = base_context + (is_draft_run,)
        previous = latest.get(context)
        if previous is None and not is_pr_run:
            continue
        if previous is None or (created, run_id) > (_parse_iso(previous["created_at"]), previous["id"]):
            latest[context] = run
    # A newer same-context draft/bridge pull_request run supersedes an earlier
    # completed/cancelled run that has no genuine non-cancelled full-CI failure
    # (for example, a 0-job cancelled run or a cancelled-scope cascade before a
    # draft/bridge run existed), while never masking an earlier genuine failure.
    for draft_key in list(latest):
        if draft_key[-1] is not True:
            continue
        base_context = draft_key[:-1]
        if base_context[1] != "pull_request":
            continue
        non_draft_key = base_context + (False,)
        if non_draft_key not in latest:
            continue
        draft_run = latest[draft_key]
        non_draft_run = latest[non_draft_key]
        draft_order = (_parse_iso(draft_run["created_at"]), draft_run["id"])
        non_draft_order = (_parse_iso(non_draft_run["created_at"]), non_draft_run["id"])
        if draft_order <= non_draft_order:
            continue
        if not _is_supersedable_cancelled_pr_run(non_draft_run, checks):
            continue
        earlier_runs = sorted(
            (
                r for r in non_draft_runs_by_base.get(base_context, ())
                if (_parse_iso(r["created_at"]), r["id"]) < draft_order
            ),
            key=lambda r: (_parse_iso(r["created_at"]), r["id"]),
            reverse=True,
        )
        has_unmasked_prior_failure = False
        for prev in earlier_runs:
            if _is_supersedable_cancelled_pr_run(prev, checks):
                continue
            has_unmasked_prior_failure = _has_run_failure_evidence(prev, checks)
            break
        if not has_unmasked_prior_failure:
            del latest[non_draft_key]
    if foreign_branch_run_ids and not latest:
        raise ValueError("Foreign-branch workflow run")
    retained = [
        check for check in checks
        if not isinstance(check, dict)
        or (run_id := action_run_id(check)) is None
        or (
            run_id in contexts
            and (winner := latest.get(contexts[run_id])) is not None
            and winner["id"] == run_id
        )
    ]
    return retained, list(latest.values())


def _check_run_job_id(check: dict[str, Any]) -> int:
    """A job's numeric id from its own `detailsUrl`, or -1 if unparsable.

    GitHub assigns job ids as a strictly increasing sequence, so a higher
    id is always the later-created job even when two rows report an
    identical `startedAt` (second-granularity timestamps can genuinely
    tie for two jobs within the same run). Used only to break such ties
    deterministically below; it is not candidate identity.
    """
    match = re.search(r"/job/(\d+)", str(check.get("detailsUrl") or ""))
    return int(match[1]) if match else -1


def _check_run_completed_ok(check: dict[str, Any]) -> bool:
    """Only a row GitHub itself reports COMPLETED is resolved, trustworthy
    evidence. A row that already carries a successful `conclusion` while
    `status` is something else (e.g. still in flight, or simply null) is
    not actually resolved -- conclusion alone previously let such a row
    count as "ok" in the tie below, so a genuine tie between it and an
    actually-COMPLETED row flip-flopped between "running" and "success"
    purely by processing order instead of always surfacing the unresolved
    state (DEV-FIX-1992273A4B060926 F1 round 21).
    """
    return (
        str(check.get("status") or "").upper() == "COMPLETED"
        and _check_conclusion_passed(check)
    )


def _check_tie_rank(check: dict[str, Any]) -> tuple[int, str]:
    """A deterministic, order-independent rank for two rows that already
    agree on outcome and whose `startedAt` cannot be used to order them.

    Job id is a property of the data (GitHub assigns it as a strictly
    increasing sequence), so it ranks first and reproduces the existing
    round-19/20 behavior. It is not enough on its own: two rows can share
    no parseable job id at all (e.g. two plain external checks, or the
    same `.../job/10` link reported twice with only a differing query
    string) and still disagree only in `detailsUrl`. Falling through to
    rollup order for that remaining tie let the exact same two rows pick a
    different URL every round depending on which happened to be read
    first, writing a redundant `candidate_reconciled` transaction each
    time even though nothing had actually changed. Ranking by the URL
    string itself instead is, like job id, a property of the data, so the
    same pair always resolves to the same winner regardless of input
    order (DEV-FIX-1992273A4B060926 F1c round 21).
    """
    return (_check_run_job_id(check), str(check.get("detailsUrl") or ""))


def _check_outcome_bucket(check: dict[str, Any]) -> int:
    """Priority rank for which row represents a (workflow, job, run) group:
    failure (2) outranks incomplete/in-flight (1), which outranks a
    resolved success (0).

    A resolved GitHub failure is itself trustworthy, completed evidence --
    the same standard `_check_run_completed_ok` already applies to success
    -- so it must win a group's representative slot over a success it
    cannot be proven to supersede, and an incomplete/in-flight row (no
    resolved outcome at all) must likewise not be silently out-ranked by a
    success it cannot be proven to supersede either. Picking the
    representative by job id alone let a later-created, still-unresolved
    or still-failing job (e.g. a rerun whose real start time is unknown)
    lose to an earlier, already-known-time success purely because an
    intervening row with a provable later time had meanwhile displaced it
    as "the" non-ok row to compare against that success -- resolving the
    exact same three rows to "success" in some orderings and not others
    (DEV-FIX-1992273A4B060926 F1 round 22).
    """
    if _check_run_completed_ok(check):
        return 0
    if str(check.get("conclusion") or "").upper() in FAILED_WORKFLOW_CONCLUSIONS:
        return 2
    return 1


_EPOCH = datetime.min.replace(tzinfo=timezone.utc)


def _check_selection_key(check: dict[str, Any]) -> tuple[Any, ...]:
    """Full, data-only ranking key for picking one representative row out of
    a group of rows that all survived `latest_check_runs`' dominance filter
    (see there). Every field here is a property of the row's own data, not
    of rollup or processing order, so the same set of rows always resolves
    to the same representative regardless of the order they are read in.

    After `_check_outcome_bucket`, a row with a provable `startedAt` is
    preferred over one with none: among rows that cannot be proven to
    supersede each other by time, a known, later timestamp is still better
    evidence of which successful rerun actually recovered than a row this
    function has no time for at all (DEV-FIX-1992273A4B060926 F1c round
    22). `_check_tie_rank` and the raw conclusion/status strings settle any
    remaining tie.
    """
    started = _parse_iso(check.get("startedAt"))
    return (
        _check_outcome_bucket(check),
        started is not None,
        started or _EPOCH,
        _check_tie_rank(check),
        str(check.get("conclusion") or ""),
        str(check.get("status") or ""),
    )


def latest_check_runs(checks: list[Any], *, separate_runs: bool = False) -> list[dict[str, Any]]:
    """Collapse GitHub's check rollup to one entry per (workflow, job) name.

    A concurrency-cancelled rerun leaves its CANCELLED entry in
    statusCheckRollup alongside the superseding run's entry for the same
    job name. Evaluating every entry treats that stale CANCELLED row as a
    real candidate failure even though the job that actually determines
    the outcome completed successfully. Keep only the most recently
    started entry per name so a superseded run cannot outvote its
    replacement.

    `startedAt` is compared as parsed time, not raw text: GitHub can
    report the exact same instant in more than one valid ISO-8601 spelling
    (a `Z`/`+00:00` suffix, with or without fractional seconds), and a
    plain string comparison disagrees with real time whenever the two
    rows' spellings differ in length before they diverge -- it can even
    rank a genuinely *later*, millisecond-precision timestamp as earlier
    than an earlier, second-precision one. That let a genuinely later
    rerun's result get silently dropped (or a stale result win) depending
    only on incidental formatting, not on which row was actually newer
    (DEV-FIX-1992273A4B060926 F1 round 21).

    A row is only ever dropped from a group when some *other* row in that
    same group has a strictly later, provably-parsed `startedAt` -- i.e. it
    is provably superseded. A row with a missing or unparseable
    `startedAt` can never be proven earlier than anything, so it is never
    dropped by this step, and rows tied for the latest known time are all
    kept too. This is a whole-group, order-independent computation (every
    row is compared against every other row in its group at once), not a
    left-to-right fold: folding one incoming row at a time against only
    the single survivor-so-far let an earlier non-ok row with an unknown
    time lose a tie-break to an intervening row that merely happened to
    have a *provable* (if earlier) time, after which that intervening
    row's provable time let a later success legitimately outvote it --
    silently discarding the original unknown-time row's veto on an
    unrelated technicality of fold order, and resolving the exact same
    three rows to "success" in some processing orders and "running"/
    "failure" in others (DEV-FIX-1992273A4B060926 F1 round 22).

    Once a group's survivors are known, `_check_selection_key` -- itself
    built entirely from each row's own data, never from rollup or fold
    order -- picks exactly one of them to represent the group, favoring an
    unresolved or failing survivor over a success it was never proven to
    supersede (DEV-FIX-1992273A4B060926 F1 round 20, extended round 21 to
    cover status as well as conclusion, and round 22 to make that
    preference whole-group rather than pairwise-fold-order-dependent), and
    otherwise favoring a provable, later `startedAt` and then stable
    evidence so the same group always resolves to the same URL
    (DEV-FIX-1992273A4B060926 F1c round 21, round 22).
    """
    groups: dict[tuple[str, str, int | None], list[dict[str, Any]]] = {}
    order: list[tuple[str, str, int | None]] = []
    for check in checks:
        if not isinstance(check, dict):
            continue
        key = (str(check.get("workflowName") or ""), str(check.get("name") or ""), action_run_id(check) if separate_runs else None)
        if key not in groups:
            groups[key] = []
            order.append(key)
        groups[key].append(check)

    representatives = []
    for key in order:
        rows = groups[key]
        started_at = [_parse_iso(row.get("startedAt")) for row in rows]
        survivors = [
            row for row, own_started in zip(rows, started_at)
            if own_started is None
            or not any(other is not None and other > own_started for other in started_at)
        ]
        representatives.append(max(survivors, key=_check_selection_key))
    return representatives


IN_FLIGHT_WORKFLOW_STATUSES = frozenset({"QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED"})
FAILED_WORKFLOW_CONCLUSIONS = frozenset({"FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"})
# Only these conclusions are a resolved, non-failing pass. Any other value --
# including GitHub's own "STALE" (the check ran against a commit that is no
# longer this PR's head) or an unrecognized future conclusion -- must not be
# treated as proof of success; it isolates to "running"/pending until GitHub
# reports one of these or an explicit failure (DEV-FIX-1992273A4B060926).
SUCCESSFUL_WORKFLOW_CONCLUSIONS = frozenset({"SUCCESS", "SKIPPED", "NEUTRAL"})
# skills/candidate-lifecycle.md step 1: a draft PR's `ci-integ` aggregate
# check short-circuits to a cheap owner-checkpoint pass and is reported
# under this literal name -- it is not candidate CI, even though the
# workflow run it belongs to genuinely completes with conclusion SUCCESS
# (the run's own status/conclusion cannot distinguish a real full run from
# this shortcut; only this check's name can). The real aggregate check,
# once full CI actually runs, reports plainly as `ci-integ`
# (DEV-FIX-1992273A4B060926 F1).
DRAFT_CHECKPOINT_CHECK_NAME = "ci-integ (draft checkpoint)"
TRANSITION_BRIDGE_CHECK_NAME = "Await local approval (transition bridge)"
UI_E2E_JOB_NAMES = frozenset(
    {
        "ui-route-e2e",
        "ui-shared-order-e2e",
        "ui-bureau-acceptance-e2e",
        "ui-airport-shared-order-e2e",
    }
)
DRAFT_CI_SMOKE_CHECK_NAME = "Smoke acceptance (draft fast check)"
FULL_SMOKE_CHECK_NAME = "Smoke acceptance"
DRAFT_CI_CHECK_NAMES = frozenset(
    {
        "Commit trailers (draft fast check)",
        "Runtime mirror guard (draft fast check)",
        DRAFT_CI_SMOKE_CHECK_NAME,
    }
)
ALL_DRAFT_CHECK_NAMES = frozenset({DRAFT_CHECKPOINT_CHECK_NAME}) | DRAFT_CI_CHECK_NAMES
REQUIRED_CI_CHECK_NAMES = frozenset(
    {
        "Commit trailers",
        "Runtime mirror guard",
        FULL_SMOKE_CHECK_NAME,
    }
)
FULL_CI_CHECK_NAME = "ci-integ"
INTEG_FULL_CI_INDICATOR_NAMES = frozenset(
    {
        FULL_CI_CHECK_NAME,
        "lint",
        "typecheck",
        "Unit test API image",
        "Unit tests (shard 1)",
        "Unit tests (shard 2)",
        "Unit tests (shard 3)",
        "Unit tests (shard 4)",
        "Unit tests (shard 1/4)",
        "Unit tests (shard 2/4)",
        "Unit tests (shard 3/4)",
        "Unit tests (shard 4/4)",
        "integration",
        "iam-negative-matrix",
        "build",
        "i18n-guard",
        "dependency-security",
        "orchestrator-tests",
        "cross-surface-e2e",
    }
) | UI_E2E_JOB_NAMES
MANDATORY_SUCCESS_CHECK_NAMES = frozenset(MANDATORY_DEV_CHECK_WORKFLOWS)


def _check_conclusion_passed(check: dict[str, Any]) -> bool:
    """Mandatory checks require explicit SUCCESS; optional checks may also be SKIPPED/NEUTRAL."""
    conclusion = str(check.get("conclusion") or "").upper()
    if check.get("name") in MANDATORY_SUCCESS_CHECK_NAMES:
        return conclusion == "SUCCESS"
    return conclusion in SUCCESSFUL_WORKFLOW_CONCLUSIONS


def _matches_workflow_spec(run: dict[str, Any], expected_wf_name: str, expected_wf_path: str) -> bool:
    run_path = str(run.get("path") or "").strip()
    run_name = str(run.get("name") or "").strip()
    return (
        (not run_path or run_path == expected_wf_path)
        and (not run_name or run_name == expected_wf_name)
        and (run_path == expected_wf_path or run_name == expected_wf_name)
    )


def _observation_has_only_draft_checks(
    observation: dict[str, Any], *, cancelled_bridge_ids: set[int] | None = None,
    pending_cancellations: list[int] | None = None,
) -> bool:
    """True when an observation's PR workflow runs report only draft fast/checkpoint checks."""
    if observation.get("workflowRunLookupFailed"):
        return False
    checks = observation.get("statusCheckRollup")
    if not isinstance(checks, list) or not checks:
        return False
    try:
        resolved_checks, workflow_runs = latest_workflow_checks(observation)
    except (ValueError, TypeError):
        return False
    # Check before filtering by linked PR: a current bridge with a missing PR
    # link would otherwise leave only the fast sibling. Older superseded runs
    # in the raw rollup cannot veto a new draft-only cycle.
    verified = cancelled_bridge_ids or set()
    if any(
        isinstance(check, dict) and check.get("name") == TRANSITION_BRIDGE_CHECK_NAME
        and str(check.get("conclusion") or "").upper() == "CANCELLED"
        and action_run_id(check) not in verified
        for check in resolved_checks
    ):
        return False
    if "workflowRuns" in observation:
        pr_number = observation.get("number")
        head_sha = observation.get("headRefOid")
        target_branch = observation.get("headRefName")
        mandatory_specs = set(MANDATORY_DEV_CHECK_WORKFLOWS.values())
        pr_runs = [
            run for run in workflow_runs
            if isinstance(run, dict)
            and isinstance(run.get("id"), int)
            and not isinstance(run.get("id"), bool)
            and run.get("event") == "pull_request"
            and run.get("head_sha") == head_sha
            and run.get("head_branch") == target_branch
            and isinstance(pr_number, int)
            and isinstance(run.get("pull_requests"), list)
            and any(isinstance(pr, dict) and pr.get("number") == pr_number for pr in run["pull_requests"])
            and any(_matches_workflow_spec(run, wf_name, wf_path) for wf_name, wf_path in mandatory_specs)
        ]
        pr_run_ids = {run["id"] for run in pr_runs}
        if pending_cancellations:
            # An omitted run is not proof of supersession. Require its
            # replacement in the same head, branch, PR and workflow context.
            if not isinstance(pending_cancellations, list) or not all(map(_is_positive_int, pending_cancellations)):
                return False
            contexts = {_workflow_context(run) for run in pr_runs}
            current_ids = {run["id"] for run in workflow_runs}
            superseded = {
                run["id"] for run in observation["workflowRuns"]
                if run["id"] in pending_cancellations and run["id"] not in current_ids
                and run.get("event") == "pull_request"
                and run.get("head_sha") == head_sha and run.get("head_branch") == target_branch
                and isinstance(run.get("pull_requests"), list)
                and _matches_dev_pr_link(run["pull_requests"], observation)
                and _workflow_context(run) in contexts
            }
            if set(pending_cancellations) - superseded - verified:
                return False
        pr_checks = [
            check for check in resolved_checks
            if isinstance(check, dict) and action_run_id(check) in pr_run_ids
        ]
        pr_draft_run_ids = _draft_checkpoint_run_ids(pr_checks) | _waiting_transition_bridge_run_ids(pr_checks)
        # Only recovery can supply locally attributed cancellations. Never
        # classify an arbitrary CANCELLED row as a draft in CI/merge evidence.
        if cancelled_bridge_ids and not any(
            run["id"] in pr_draft_run_ids
            and _matches_workflow_spec(run, *MANDATORY_DEV_CHECK_WORKFLOWS[FULL_SMOKE_CHECK_NAME])
            and str(run.get("conclusion") or "").upper() == "SUCCESS"
            and DRAFT_CI_CHECK_NAMES.issubset({
                check.get("name") for check in pr_checks
                if action_run_id(check) == run["id"]
                and str(check.get("status") or "").upper() == "COMPLETED"
                and str(check.get("conclusion") or "").upper() == "SUCCESS"
            })
            for run in pr_runs
        ):
            return False
        pr_draft_run_ids.update(pr_run_ids & (cancelled_bridge_ids or set()))
        non_draft_pr_runs = [run for run in pr_runs if run["id"] not in pr_draft_run_ids]
        return bool(pr_draft_run_ids) and not non_draft_pr_runs
    if pending_cancellations:
        return False
    check_names = {check.get("name") for check in checks if isinstance(check, dict)}
    has_waiting_bridge = any(_is_waiting_transition_bridge_check(check) for check in checks)
    return (
        bool(check_names & ALL_DRAFT_CHECK_NAMES) or has_waiting_bridge
    ) and not bool(check_names & MANDATORY_SUCCESS_CHECK_NAMES)


def _expected_base_branch(config: dict[str, Any] | None) -> str:
    """Return the configured/default target branch for PR verification."""
    if not isinstance(config, dict):
        return ""
    configured = str((config.get("github_bus") or {}).get("default_branch") or "").strip()
    if configured:
        return configured
    return default_branch(config)


def _observation_base_matches(config: dict[str, Any] | None, observation: dict[str, Any]) -> bool:
    """True when the observed PR base branch matches the expected target branch.

    On `dev` targets, a missing or non-string `baseRefName` fails closed.
    Legacy non-dev fixtures that omit `baseRefName` continue to pass, while
    an explicitly present mismatched or non-string `baseRefName` always fails.
    """
    expected = _expected_base_branch(config)
    if not expected:
        return True
    if "baseRefName" not in observation:
        return expected != "dev"
    raw = observation.get("baseRefName")
    if not isinstance(raw, str):
        return False
    return raw.strip() == expected


def _requires_dev_mandatory_checks(config: dict[str, Any] | None, observation: dict[str, Any]) -> bool:
    """True when the expected target branch is `dev` and must prove all 4 mandatory checks.

    Never lets an observed `baseRefName` (e.g. retargeted to `main`) override
    the task's configured expected target branch.
    """
    expected = _expected_base_branch(config)
    if expected:
        return expected == "dev"
    raw = observation.get("baseRefName")
    return isinstance(raw, str) and raw.strip() == "dev"


class _ReadyEvent(NamedTuple):
    updated_at: datetime
    test_merge_sha: str


def _verified_ready_event(
    log: str,
    expected: dict[str, str],
    *,
    allowed_run_attempts: set[str] | None = None,
) -> _ReadyEvent | None:
    """Read the ready event time and test merge SHA only from the verified first gate."""
    # Both dev workflows run their approval gate first. Never search later
    # output (which can include arbitrary text from the candidate's tests).
    rows = (
        line.partition(" ")[2] for line in log.splitlines()
        if re.match(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d+Z ", line)
    )
    if not any(row.startswith("##[group]Run ") for row in rows):
        return None
    for row in rows:
        if row == "env:":
            break
        if row.startswith(("##[endgroup]", "##[group]")):
            return None
    else:
        return None
    found = {}
    for row in rows:
        if row == "##[endgroup]":
            break
        if not row.startswith("  "):
            return None
        key, _, value = row[2:].partition(": ")
        if key in expected or key in ("PR_UPDATED_AT", "GITHUB_SHA") or (
            allowed_run_attempts is not None and key == "RUN_ATTEMPT"
        ):
            if key in found:
                return None
            found[key] = value
    ready_at = _parse_iso_utc(found.pop("PR_UPDATED_AT", None))
    test_merge_sha = found.pop("GITHUB_SHA", "")
    if not ready_at or not re.fullmatch(r"[0-9a-f]{40}", test_merge_sha):
        return None
    if allowed_run_attempts is not None:
        found_attempt = found.pop("RUN_ATTEMPT", "")
        if found_attempt not in allowed_run_attempts:
            return None
    if found != expected or next(rows, "") != (
        f"Same-SHA approval verified for PR #{expected['PR_NUMBER']} head {expected['PR_HEAD_SHA']}: running full CI."
    ):
        return None
    return _ReadyEvent(ready_at, test_merge_sha)


def _unverified_merged_workflows(
    repo: str, observation: dict[str, Any], selected: dict[str, dict[str, Any]],
) -> set[str]:
    """Check the selected Actions runs before reading either attempt's jobs."""
    invalid: set[str] = set()
    repo_identity: dict[str, Any] = {}
    shared: dict[str, Any] = {}
    distinct: set[tuple[str, Any]] = set()
    for wf, run in selected.items():
        # A missing link can be proved by the gate. An explicit association
        # with multiple PRs does not uniquely identify this candidate.
        links = run["pull_requests"]
        if (
            len(links) > 1
            or not all(_is_positive_int(run.get(key)) for key in ("id", "run_attempt", "workflow_id"))
            or run.get("html_url") != f"https://github.com/{repo}/actions/runs/{run['id']}"
        ):
            invalid.add(wf)
            continue
        error, meta = _validate_run_identity(
            run, repo_slug=repo, head_sha=observation["headRefOid"], head_branch=observation["headRefName"],
            pr_number=observation["number"], run_id=run["id"], run_attempt=run["run_attempt"],
            workflow_id=run["workflow_id"], require_html_url=True,
        )
        if error:
            invalid.add(wf)
            continue

        # The two workflow files have separate runs and check suites, but
        # must describe the same repository, head commit and pull request.
        if not _merge_repo_identity(repo_identity, meta["repo_identity"]):
            return set(selected)
        run_keys = {("workflow_id", run["workflow_id"])}
        run_keys.update(
            (key, meta[key]) for key in ("node_id", "check_suite_id", "check_suite_node_id") if meta[key] is not None
        )
        if distinct.intersection(run_keys):
            return set(selected)
        distinct.update(run_keys)
        pr = links[0] if links else {}
        pr_node, base_sha = pr.get("node_id"), pr.get("base", {}).get("sha")
        if any(value is not None and not _non_empty_str(value) for value in (pr_node, base_sha)):
            invalid.add(wf)
            continue
        for key, value in (
            ("tree", meta["head_commit_tree_id"]), ("pr_id", meta["pr_ids"].get(observation["number"])),
            ("pr_node", pr_node), ("base_sha", base_sha),
        ):
            if value is not None and shared.setdefault(key, value) != value:
                return set(selected)
    return invalid


def _merged_job_identity_matches(repo: str, run_id: int, job: dict[str, Any]) -> bool:
    # Attempt lists can omit steps and optional API links. Apply the same
    # URL rules as _validate_job_payload to every link that is present.
    for field, pattern, group, expected in (
        ("url", _JOB_API_URL_RE, "job_id", job["id"]),
        ("check_run_url", _CHECK_RUN_API_URL_RE, "job_id", job["id"]),
        ("run_url", _RUN_API_URL_RE, "run_id", run_id),
    ):
        url = job.get(field)
        if url is None:
            continue
        match = pattern.fullmatch(url.strip()) if isinstance(url, str) else None
        if not match or match["repo"] != repo or _parse_positive_int_str(match[group]) != expected:
            return False
    return job.get("node_id") is None or _non_empty_str(job["node_id"]) is not None


def _merged_rollup_job_id(row: dict[str, Any]) -> int | None:
    """Identify a claim on a job, even if the link cannot itself prove success."""
    url = row.get("detailsUrl")
    if not isinstance(url, str):
        return None
    url = url.strip()
    api = _JOB_API_URL_RE.fullmatch(url) or _CHECK_RUN_API_URL_RE.fullmatch(url)
    if api:
        return _parse_positive_int_str(api["job_id"])
    parsed = _parse_github_actions_check_url(url)
    return parsed["job_id"] if parsed else None


def _merged_job_snapshots(observation: dict[str, Any]) -> dict[int, list[dict[str, Any]]]:
    """Index the original rollup independently of name, draft and retry selection."""
    snapshots: dict[int, list[dict[str, Any]]] = {}
    foreign_ids = set(observation.get("foreignBranchJobIds", ()))
    for row in observation.get("statusCheckRollup") or []:
        job_id = _merged_rollup_job_id(row)
        # A job claimed by a filtered branch has no unambiguous source.
        # Group all other claims by ID regardless of their repo or run.
        if job_id is not None and job_id not in foreign_ids:
            snapshots.setdefault(job_id, []).append(row)
    return snapshots


def _merged_run_pr_checks(
    repo: str, observation: dict[str, Any], run: dict[str, Any], gate: str | None,
    checks: dict[str, dict[str, Any]], job_claims: dict[int | str, bool],
    snapshots: dict[int, list[dict[str, Any]]],
) -> tuple[dict[str, int], _ReadyEvent | None]:
    """Bind each rollup job to this attempt. A PR link alone does not identify its jobs."""
    rid, attempt = run["id"], run.get("run_attempt")
    created, started, finished, error = _validate_run_timestamps(run)
    merged = _parse_iso_utc(observation.get("mergedAt"))
    run_url = f"https://github.com/{repo}/actions/runs/{rid}"
    if (
        error or not created or not finished or not merged or finished > merged
        or not checks or (gate and gate not in checks)
    ):
        return {}, None
    try:
        payload = gh_json([
            "api", f"repos/{repo}/actions/runs/{rid}/attempts/{attempt}/jobs?per_page=100",
            "--paginate", "--slurp",
        ])
        _, jobs, error = _validate_attempt_jobs_payload(payload)
        if error or not jobs:
            return {}, None
        seen: set[str] = set()
        verified: dict[str, int] = {}
        reused_jobs: set[str] = set()
        for job in jobs:
            name = job.get("name")
            if not isinstance(name, str) or name in seen or name in ALL_DRAFT_CHECK_NAMES:
                return {}, None
            # Numeric IDs and opaque node IDs identify jobs across both
            # attempts. Even an unused job cannot also own a required ID.
            for identity in (job["id"], _non_empty_str(job.get("node_id"))):
                if identity is None:
                    continue
                if identity in job_claims and (job_claims[identity] or name in checks):
                    return {}, None
                job_claims[identity] = name in checks
            if name not in checks:
                continue
            seen.add(name)
            url = f"{run_url}/job/{job['id']}"
            job_start = _parse_iso_utc(job.get("started_at"))
            job_end = _parse_iso_utc(job.get("completed_at"))
            if not job_start or not job_end:
                continue
            job_created = _parse_iso_utc(job["created_at"]) if job.get("created_at") is not None else None
            if job.get("created_at") is not None and not job_created:
                continue
            normal_timing = (
                (started or created) <= job_start <= job_end <= finished
                and (job_created is None or created <= job_created <= job_start)
            )
            reused_timing = (
                not normal_timing
                and attempt >= 2
                and started is not None
                and created < started
                and created <= job_start <= job_end <= started <= finished
                and (job_created is None or started <= job_created <= finished or created <= job_created <= job_start)
            )
            if not (normal_timing or reused_timing):
                continue
            if reused_timing:
                reused_jobs.add(name)
            if (
                type(job.get("run_id")) is not int or job["run_id"] != rid
                or type(job.get("run_attempt")) is not int or job["run_attempt"] != attempt
                or job.get("head_sha") != run["head_sha"] or job.get("head_branch") != run["head_branch"]
                or job.get("workflow_name") != run["name"]
                or job.get("html_url") != url or checks[name].get("detailsUrl") != url
                or not _merged_job_identity_matches(repo, rid, job)
                or job.get("status") != "completed" or job.get("conclusion") != "success"
            ):
                continue
            # A retry can supersede a different job, never another snapshot
            # of this job. Every such row must agree with the attempt.
            rows = snapshots.get(job["id"])
            if not rows or any(
                row.get("__typename") != "CheckRun" or row.get("state") is not None
                or row.get("detailsUrl") != url or row.get("workflowName") != run["name"]
                or row.get("name") != name or str(row.get("status")).upper() != "COMPLETED"
                or str(row.get("conclusion")).upper() != "SUCCESS"
                or _parse_iso_utc(row.get("startedAt")) != job_start
                or _parse_iso_utc(row.get("completedAt")) != job_end
                for row in rows
            ):
                continue
            verified[name] = job["id"]
        if not gate:
            return verified, None
        if gate not in verified:
            return {}, None
        # gh captures stdout privately. Never print, persist or forward log contents.
        log = run_gh(["api", f"repos/{repo}/actions/jobs/{verified[gate]}/logs", "--allow-escape-sequences"])
    except GitHubBusOffline:
        raise GitHubBusOffline("GitHub Actions attempt evidence unavailable") from None
    except GitHubBusError:
        return {}, None
    expected = {
        "EVENT_NAME": "pull_request", "EVENT_ACTION": "ready_for_review", "BASE_REF": "dev",
        "PR_DRAFT": "false", "PR_NUMBER": str(observation["number"]),
        "PR_HEAD_SHA": run["head_sha"], "PR_HEAD_REF": run["head_branch"], "PR_HEAD_REPO": repo,
        "REPO": repo, "RUN_ID": str(rid), "CURRENT_WORKFLOW_PATH": run["path"],
    }
    allowed_run_attempts: set[str] | None = None
    if gate in reused_jobs:
        allowed_run_attempts = {str(n) for n in range(1, attempt)}
    else:
        expected["RUN_ATTEMPT"] = str(attempt)
    event = _verified_ready_event(log.stdout, expected, allowed_run_attempts=allowed_run_attempts)
    if event is None or event.updated_at > created:
        return {}, None
    return verified, event


def _matches_dev_pr_link(links: list[Any], observation: dict[str, Any]) -> bool:
    """GitHub can return just the PR number. Any supplied refs must agree too."""
    matching = [
        pr for pr in links if isinstance(pr, dict) and type(pr.get("number")) is int
        and pr["number"] == observation["number"]
    ]
    if len(matching) != 1:
        return False
    head = matching[0].get("head", {})
    base = matching[0].get("base", {})
    return (
        isinstance(head, dict) and isinstance(base, dict)
        and ("sha" not in head or head["sha"] == observation.get("headRefOid"))
        and ("ref" not in head or head["ref"] == observation.get("headRefName"))
        and ("ref" not in base or base["ref"] == "dev")
    )


def _fetch_commit_tree_and_parents(repo: str, sha: str) -> tuple[str, list[str]] | None:
    """Fetch a commit's tree SHA and parent SHAs from GitHub, propagating offline failures."""
    try:
        payload = gh_json(["api", f"repos/{repo}/commits/{sha}"])
    except GitHubBusOffline:
        raise
    except GitHubBusError:
        return None
    if not isinstance(payload, dict) or payload.get("sha") != sha:
        return None
    commit_obj = payload.get("commit")
    tree_obj = commit_obj.get("tree") if isinstance(commit_obj, dict) else None
    tree_sha = str(tree_obj.get("sha") or "").strip() if isinstance(tree_obj, dict) else ""
    if not re.fullmatch(r"[0-9a-f]{40}", tree_sha):
        return None
    raw_parents = payload.get("parents")
    if not isinstance(raw_parents, list):
        return None
    parents: list[str] = []
    for parent in raw_parents:
        parent_sha = str(parent.get("sha") or "").strip() if isinstance(parent, dict) else ""
        if not re.fullmatch(r"[0-9a-f]{40}", parent_sha):
            return None
        parents.append(parent_sha)
    return tree_sha, parents


def _local_git_commit_tree(git_root: Path | None, sha: str) -> str | None:
    """Return the local git tree SHA for `sha` if present in `git_root`, else None."""
    if git_root is None or not re.fullmatch(r"[0-9a-f]{40}", sha):
        return None
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "--verify", "--quiet", f"{sha}^{{tree}}"],
            cwd=str(git_root), capture_output=True, text=True, check=False, timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    tree = proc.stdout.strip()
    return tree if re.fullmatch(r"[0-9a-f]{40}", tree) else None


def _local_git_merge_tree(git_root: Path | None, base_sha: str, head_sha: str) -> str | None:
    """Compute git merge-tree --write-tree locally if both commits exist and merge cleanly."""
    if (
        git_root is None
        or not re.fullmatch(r"[0-9a-f]{40}", base_sha)
        or not re.fullmatch(r"[0-9a-f]{40}", head_sha)
    ):
        return None
    if _local_git_commit_tree(git_root, base_sha) is None or _local_git_commit_tree(git_root, head_sha) is None:
        return None
    try:
        proc = subprocess.run(
            ["git", "merge-tree", "--write-tree", base_sha, head_sha],
            cwd=str(git_root), capture_output=True, text=True, check=False, timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    first_line = proc.stdout.splitlines()[0].strip() if proc.stdout else ""
    return first_line if re.fullmatch(r"[0-9a-f]{40}", first_line) else None


def _verify_merged_pr_commit_tree(
    repo: str,
    head_sha: str,
    merge_sha: str,
    *,
    test_merge_sha: str = "",
    git_root: Path | None = None,
    run_head_trees: set[str] | None = None,
) -> tuple[bool, str]:
    """Verify the merged commit tree matches the candidate commit and/or CI test merge tree."""
    if not re.fullmatch(r"[0-9a-f]{40}", head_sha) or not re.fullmatch(r"[0-9a-f]{40}", merge_sha):
        return False, "invalid candidate or merge commit SHA"
    merge_info = _fetch_commit_tree_and_parents(repo, merge_sha)
    if merge_info is None:
        return False, "merge commit metadata unavailable"
    merge_tree, merge_parents = merge_info
    if len(merge_parents) not in (1, 2):
        return False, "unexpected merge commit parent count"
    if len(merge_parents) == 2 and merge_parents[1] != head_sha:
        return False, "merge commit second parent does not match candidate head"
    head_info = _fetch_commit_tree_and_parents(repo, head_sha)
    if head_info is None:
        return False, "candidate commit metadata unavailable"
    head_tree, _ = head_info
    if run_head_trees and any(tree != head_tree for tree in run_head_trees):
        return False, "workflow run head commit tree mismatch"
    local_merge_tree = _local_git_commit_tree(git_root, merge_sha)
    if local_merge_tree is not None and local_merge_tree != merge_tree:
        return False, "local git merge tree mismatch"
    local_head_tree = _local_git_commit_tree(git_root, head_sha)
    if local_head_tree is not None and local_head_tree != head_tree:
        return False, "local git head tree mismatch"
    if test_merge_sha:
        if not re.fullmatch(r"[0-9a-f]{40}", test_merge_sha):
            return False, "invalid CI test merge commit SHA"
        test_info = _fetch_commit_tree_and_parents(repo, test_merge_sha)
        if test_info is None:
            return False, "CI test merge commit metadata unavailable"
        test_tree, test_parents = test_info
        valid_test_commit = (
            (len(test_parents) == 2 and test_parents[1] == head_sha)
            or (test_merge_sha == head_sha and test_tree == head_tree)
        )
        if not valid_test_commit:
            return False, "CI test merge commit does not match candidate head"
        if len(test_parents) == 2 and test_parents[0] == merge_parents[0]:
            if merge_tree == test_tree:
                return True, ""
            return False, "merge tree differs from verified CI test merge tree"
    if merge_tree == head_tree:
        return True, ""
    if _local_git_merge_tree(git_root, merge_parents[0], head_sha) == merge_tree:
        return True, ""
    return False, "merge tree does not match candidate or CI test merge tree"


def _missing_mandatory_dev_checks(
    observation: dict[str, Any],
    resolved_checks: list[dict[str, Any]],
    runs_by_id: dict[int, dict[str, Any]],
    *,
    merged_pr_repo: str = "",
    unverified_pr_runs: dict[str, int] | None = None,
    verify_merge_tree: bool = False,
    git_root: Path | None = None,
    merge_tree_errors: list[str] | None = None,
) -> list[str]:
    """Require one complete, PR-bound source per workflow after draft and run selection."""
    pr_number = observation.get("number")
    head_sha = observation.get("headRefOid")
    target_branch = observation.get("headRefName")
    merged = str(observation.get("state") or "").upper() == "MERGED"
    if type(pr_number) is not int or pr_number < 1:
        return list(MANDATORY_DEV_CHECK_WORKFLOWS)
    if merged and (
        not merged_pr_repo or observation.get("url") != f"https://github.com/{merged_pr_repo}/pull/{pr_number}"
        or observation.get("baseRefName") != "dev" or observation.get("isDraft") is not False
    ):
        return list(MANDATORY_DEV_CHECK_WORKFLOWS)
    selected = {}
    for wf, path, _, _ in DEV_CI_WORKFLOWS:
        # A surviving linked run and one with an empty PR list have different
        # supersession contexts. Never splice their jobs or pick a stale pass.
        sources = [
            run for run in runs_by_id.values()
            if run.get("event") == "pull_request" and run.get("head_sha") == head_sha
            and run.get("head_branch") == target_branch and _matches_workflow_spec(run, wf, path)
            and isinstance(run.get("pull_requests"), list)
            and ((merged and not run["pull_requests"]) or _matches_dev_pr_link(run["pull_requests"], observation))
        ]
        if len(sources) == 1:
            run = sources[0]
            if str(run.get("status")).upper() == "COMPLETED" and str(run.get("conclusion")).upper() == "SUCCESS":
                selected[wf] = run

    # If either PR link disappeared, both workflows must prove the ready event.
    # With both links intact, only the attempt job lists are needed after merge.
    if merged:
        invalid = _unverified_merged_workflows(merged_pr_repo, observation, selected)
        if invalid or len(selected) != len(DEV_CI_WORKFLOWS):
            return [name for name, (wf, _) in MANDATORY_DEV_CHECK_WORKFLOWS.items() if wf not in selected or wf in invalid]
        snapshots = _merged_job_snapshots(observation)
    recover_links = any(not run["pull_requests"] for run in selected.values())
    ready_events: set[_ReadyEvent] = set()
    satisfied: set[str] = set()
    job_claims: dict[int | str, bool] = {}
    for wf, path, gate, required in DEV_CI_WORKFLOWS:
        run = selected.get(wf)
        if not run:
            continue
        names = {gate, *required} if recover_links else set(required)
        checks = {
            check["name"]: check for check in resolved_checks
            if check.get("name") in names and action_run_id(check) == run["id"]
            and str(check.get("status")).upper() == "COMPLETED" and str(check.get("conclusion")).upper() == "SUCCESS"
            and str(check.get("workflowName") or "").strip() in ("", wf)
        }
        if not merged:
            satisfied.update(name for name in required if name in checks)
            continue
        if run.get("path") != path or run.get("name") != wf:
            continue
        verified, event = _merged_run_pr_checks(
            merged_pr_repo, observation, run, gate if recover_links else None, checks, job_claims, snapshots,
        )
        if event:
            ready_events.add(event)
        if recover_links and gate not in verified and unverified_pr_runs is not None:
            unverified_pr_runs.update({name: run["id"] for name in required if name in checks})
        satisfied.update(verified)
    # A sibling retry keeps the original event but has its own run ID and attempt.
    if len(ready_events) > 1:
        if unverified_pr_runs is not None:
            unverified_pr_runs.update({
                name: selected[wf]["id"] for name, (wf, _) in MANDATORY_DEV_CHECK_WORKFLOWS.items()
            })
        return list(MANDATORY_DEV_CHECK_WORKFLOWS)
    missing = [name for name in MANDATORY_DEV_CHECK_WORKFLOWS if name not in satisfied]
    if not missing and merged and verify_merge_tree:
        merge_commit = observation.get("mergeCommit") if isinstance(observation.get("mergeCommit"), dict) else {}
        obs_merge_sha = str(merge_commit.get("oid") or "").strip()
        test_merge_sha = next(iter(ready_events)).test_merge_sha if len(ready_events) == 1 else ""
        run_head_trees = {
            str((run.get("head_commit") or {}).get("tree_id") or "").strip()
            for run in selected.values()
            if isinstance(run.get("head_commit"), dict) and run["head_commit"].get("tree_id")
        }
        tree_ok, tree_reason = _verify_merged_pr_commit_tree(
            merged_pr_repo,
            str(head_sha or "").strip(),
            obs_merge_sha,
            test_merge_sha=test_merge_sha,
            git_root=git_root,
            run_head_trees=run_head_trees,
        )
        if not tree_ok and merge_tree_errors is not None:
            merge_tree_errors.append(tree_reason)
    return missing


def _is_draft_checkpoint_check(check: Any) -> bool:
    return isinstance(check, dict) and check.get("name") in ALL_DRAFT_CHECK_NAMES


def _is_waiting_transition_bridge_check(check: Any) -> bool:
    return (
        isinstance(check, dict)
        and check.get("name") == TRANSITION_BRIDGE_CHECK_NAME
        and str(check.get("status") or "").upper() in {"WAITING", "QUEUED", "PENDING", "REQUESTED"}
    )


def _waiting_transition_bridge_run_ids(checks: list[Any]) -> set[int]:
    """Run ids holding a waiting transition bridge without full-CI or failure evidence."""
    bridge_ids = {
        action_run_id(check)
        for check in checks
        if _is_waiting_transition_bridge_check(check)
    } - {None}
    if not bridge_ids:
        return set()
    active_or_failed_ids = {
        action_run_id(check)
        for check in checks
        if isinstance(check, dict)
        and (
            (
                check.get("name") in INTEG_FULL_CI_INDICATOR_NAMES
                and not (
                    str(check.get("status") or "").upper() == "COMPLETED"
                    and str(check.get("conclusion") or "").upper() == "SKIPPED"
                )
            )
            or str(check.get("conclusion") or "").upper() in FAILED_WORKFLOW_CONCLUSIONS
        )
    } - {None}
    return bridge_ids - active_or_failed_ids


def _draft_checkpoint_run_ids(checks: list[Any]) -> set[int]:
    """Run ids that reported only draft checkpoint/fast-check shortcuts,
    never a genuine required check.

    Matching a draft-checkpoint check by run id alone let a draft check whose
    own `detailsUrl` is empty or otherwise unparsable -- and therefore has no
    run id of its own (`action_run_id` returns None) -- escape every
    run-id-keyed exclusion entirely, letting that unlinked stale draft veto a
    newer genuine success as an ordinary, unlinked failure
    (DEV-FIX-1992273A4B060926 F1b). Callers must also exclude a check
    directly by `_is_draft_checkpoint_check`; this run-id set only widens
    that exclusion to a run's *other*, non-draft-named rows, and only once
    the run has no genuine required check to contradict it -- a run id
    reporting both a draft-checkpoint check and a genuine required check is
    contradictory data, not a pure draft-checkpoint run, and excluding it
    wholesale previously let a genuine same-run failure check get silently
    skipped alongside the draft row it happened to share a run id with
    (DEV-FIX-1992273A4B060926 F1a).
    """
    draft_ids = {
        action_run_id(check) for check in checks if _is_draft_checkpoint_check(check)
    } - {None}
    genuine_ids = {
        action_run_id(check) for check in checks
        if isinstance(check, dict) and check.get("name") in MANDATORY_SUCCESS_CHECK_NAMES
    } - {None}
    bridge_non_skipped_ids = {
        action_run_id(check) for check in checks
        if isinstance(check, dict)
        and check.get("name") == TRANSITION_BRIDGE_CHECK_NAME
        and not (
            str(check.get("status") or "").upper() == "COMPLETED"
            and str(check.get("conclusion") or "").upper() == "SKIPPED"
        )
    } - {None}
    return draft_ids - genuine_ids - bridge_non_skipped_ids


def _ci_evidence_sort_key(check: dict[str, Any]) -> tuple[bool, str, int]:
    """Order candidate evidence so the genuine ci-integ aggregate check always
    wins ties over any other job name sharing its workflow run.

    Picking a URL by raw rollup order -- an accident of GitHub's own JSON
    ordering, not evidence -- previously let two otherwise-identical
    observations of the same two-successful-job run (e.g. an aggregate
    `ci-integ` check plus a per-job `candidate` check) resolve to two
    different URLs. Worse, the ordinary reconciliation path (first entry
    wins) and the CI-recovery path (last entry wins) disagreed with each
    other on the exact same observation, so a single retry's recovery
    transaction and the very next, unrelated reconciliation pass over the
    identical data wrote two different `ci_run_url` values for the same
    candidate generation (DEV-FIX-1992273A4B060926 F1c).
    """
    return (check.get("name") != FULL_CI_CHECK_NAME, str(check.get("name") or ""), action_run_id(check) or 0)


def _is_inflight_workflow_run(run: dict[str, Any] | None) -> bool:
    """Return True when a provenance-matched workflow run has no final conclusion yet."""
    if not isinstance(run, dict):
        return False
    status = str(run.get("status") or "").upper()
    conclusion = str(run.get("conclusion") or "").upper()
    return status in IN_FLIGHT_WORKFLOW_STATUSES and not conclusion


def candidate_ci_status(
    observation: dict[str, Any], *, preferred_url: str = "", waiting_on: list[dict[str, Any]] | None = None,
    failed_attempts: set[str] | None = None, require_dev_checks: bool = False,
    excluded_run_ids: set[int] | None = None, merged_pr_repo: str = "",
    verify_merge_tree: bool = False, git_root: Path | None = None,
) -> tuple[str, str]:
    """Map GitHub's check rollup to the small lifecycle vocabulary.

    `waiting_on`, when given, collects every check and workflow run that keeps
    the candidate from success, so the caller names exactly what this function
    waited for instead of judging the rows a second time.

    `failed_attempts`, when given, collects "run id:attempt" for every failure
    behind a "failure" result. A rerun keeps the run id, so the id alone cannot
    tell a new failure from the previous one.

    Only reconciliation of an approved, bound candidate supplies `merged_pr_repo`.
    It enables read-only verification of the merged PR's attempt jobs and,
    when Actions loses a PR link, the two workflows' approval gates.

    `preferred_url`: the caller's own already-recorded `ci_run_url` for this
    exact candidate head, if any. When the candidate still resolves to
    "success" and `preferred_url` still names one of this observation's
    currently successful checks, keep reporting that same URL instead of
    whichever check the ordinary (name, then run id) ordering would have
    picked. A candidate can legitimately have more than one passing
    workflow (e.g. the workflow a prior retry recovered, plus an unrelated
    sibling); re-selecting a different one of them on every ordinary sync
    of unchanged data -- or a merely SKIPPED job over the one that actually
    recovered -- made still-valid recovery evidence look like a fresh
    result and write a duplicate `candidate_reconciled` transaction with
    nothing new to report (DEV-FIX-1992273A4B060926 F1c).
    """
    state = str(observation.get("state") or "").upper()
    enforce_dev_checks = require_dev_checks or str(observation.get("baseRefName") or "").strip() == "dev"
    if state == "MERGED" and not enforce_dev_checks:
        return "success", ""
    if state == "CLOSED":
        return "closed", ""
    if state not in {"OPEN", "MERGED"}:
        # `gh pr view --json state` only ever returns OPEN/CLOSED/MERGED.
        # Anything else (missing, null, or some other value) is a malformed
        # read, not evidence the PR was closed -- the caller writes "closed"
        # straight through run_ai_status as a revert-to-in_progress signal,
        # so misreading null as closed on one bad read silently abandoned
        # review tracking for the candidate (DEV-FIX-1992273A4B060926).
        # Returning plain "running" here previously left this read
        # indistinguishable from a genuinely still-open, still-pending PR:
        # the caller recorded it (or skipped recording only because nothing
        # had changed) with no diagnostic and no `unverified_candidates`
        # mark, so a later, unrelated read of the same candidate this same
        # round that happened to come back clean went on to report success
        # and request a merge as if this malformed read had never happened
        # (DEV-FIX-1992273A4B060926 F1). Setting the same flag used for an
        # Actions-provenance failure isolates it the same de-identified way.
        observation["workflowRunLookupFailed"] = True
        return "running", ""
    if state == "OPEN" and str(observation.get("mergeStateStatus") or "").upper() == "DIRTY":
        return "merge_conflict", ""

    checks = observation.get("statusCheckRollup") or []
    if _status_check_rollup_malformed(checks):
        # A malformed rollup is not "no check for that job" -- a non-list,
        # non-empty value (e.g. GitHub returning an object instead of an
        # array) previously fell through the old `not isinstance(checks,
        # list) or not checks` guard into plain "queued" with no diagnostic
        # and no `unverified_candidates` mark, and the dict-only filtering
        # that used to live directly below would otherwise silently drop a
        # malformed list entry and let an empty remaining rollup read as a
        # false "success" instead of unresolved CI
        # (DEV-FIX-1992273A4B060926 F1/F1-2). The same applies when an entry
        # is a dict but `status`/`conclusion` is some other JSON type (e.g.
        # an object): `str(check.get("conclusion") or "")` would stringify
        # it into a non-empty, non-matching value that reads as a completed,
        # non-failing check instead of an unresolved one. A `name` that is
        # some other JSON type (e.g. `{}` or `[]`) is unhashable -- building
        # the name set below before validating it raised a bare `TypeError`
        # that escaped every per-candidate isolation point above this
        # function, reaching only the top-level bus handler, which treated
        # one candidate's malformed field as a global outage and backed off
        # every other candidate this cycle (DEV-FIX-1992273A4B060926 F1).
        # `detailsUrl` being some other JSON type (e.g. an array) is this
        # same shape of bug: `candidate_pr_observation` already rejects it
        # at the read boundary, but this function is also exercised with
        # hand-built observations that skip that boundary entirely, so it
        # must not trust a malformed `detailsUrl` either (DEV-FIX-1992273A4B060926
        # F1). As with the malformed-`state` case above, plain "running" is
        # indistinguishable from genuinely incomplete CI -- without the same
        # flag, a later read of the same candidate this same round that
        # happened to come back clean could still report success and
        # request a merge as if this malformed rollup had never happened
        # (DEV-FIX-1992273A4B060926 F1).
        observation["workflowRunLookupFailed"] = True
        return "running", ""
    if not checks and not observation.get("workflowRuns"):
        if state == "MERGED" and enforce_dev_checks:
            missing_mandatory = [
                {"name": name, "status": "MISSING", "conclusion": None}
                for name in MANDATORY_DEV_CHECK_WORKFLOWS
            ]
            if waiting_on is not None:
                waiting_on.extend(missing_mandatory)
            return "running", ""
        return "queued", ""
    details_url = ""
    preferred_match = ""
    failures: dict[int | None, str] = {}
    waiting: list[dict[str, Any]] = []
    try:
        checks, workflow_runs = latest_workflow_checks(observation)
    except (ValueError, TypeError):
        # Not just an ordinary still-running workflow: the Actions
        # provenance for this read is missing, conflicting, or foreign to
        # this observation's own head (e.g. a run whose `head_sha` does not
        # match `headRefOid`) -- `latest_workflow_checks` only ever raises
        # for exactly those cases, never for genuinely incomplete CI (that
        # reads through to the `pending`/`failures` evaluation below
        # instead). Setting the same flag `candidate_pr_observation` uses
        # for its own fetch failures lets every caller that already checks
        # `observation.get("workflowRunLookupFailed")` isolate this read
        # the same way, instead of this "running" value being written
        # through as if it were ordinary CI progress
        # (DEV-FIX-1992273A4B060926 F1d).
        observation["workflowRunLookupFailed"] = True
        return "running", ""
    excluded = {
        rid for rid in (excluded_run_ids or set())
        if isinstance(rid, int) and not isinstance(rid, bool)
    }
    if excluded:
        had_evidence = bool(checks or workflow_runs)
        checks = [
            check for check in checks
            if not isinstance(check, dict) or action_run_id(check) not in excluded
        ]
        workflow_runs = [
            run for run in workflow_runs
            if not isinstance(run, dict) or run.get("id") not in excluded
        ]
        if had_evidence and not checks and not workflow_runs:
            if waiting_on is not None:
                waiting_on.append({"name": "post-approval full CI", "status": "QUEUED", "conclusion": None})
            return "running", ""
    # Recompute the draft-vs-full-CI name set from what actually survived
    # supersession, not the raw pre-supersession rollup: a genuine failing
    # run can itself be evicted by a newer, unrelated run sharing its exact
    # (workflow_id, event, head_branch, pr_numbers) context -- e.g. a
    # still-queued rerun with no check rows yet -- leaving only an
    # unrelated draft-checkpoint check behind. Checking the raw rollup's
    # names here still saw the now-evicted genuine check and concluded
    # draft_only=False, letting the surviving draft-only evidence resolve
    # to "success" even though no genuine ci-integ check actually passed
    # (DEV-FIX-1992273A4B060926 F1).
    check_names = {check.get("name") for check in checks if isinstance(check, dict)}
    # Only the draft-checkpoint shortcut may have reported for the ci-integ
    # workflow so far -- full CI may not have actually run on this head yet.
    # Do not act on this signal until the failure/pending evaluation below
    # has run: short-circuiting here before that evaluation would also
    # swallow a genuine failure reported by a *different*, unrelated
    # workflow (e.g. CI/lint) alongside an unrelated draft checkpoint,
    # masking it as "running" forever instead of surfacing it
    # (DEV-FIX-1992273A4B060926 F1).
    draft_only = (
        observation.get("isDraft") is True
        or (DRAFT_CHECKPOINT_CHECK_NAME in check_names and FULL_CI_CHECK_NAME not in check_names)
        or (any(_is_waiting_transition_bridge_check(check) for check in checks) and FULL_CI_CHECK_NAME not in check_names)
        or (bool(check_names & DRAFT_CI_CHECK_NAMES) and FULL_SMOKE_CHECK_NAME not in check_names)
    )
    # A draft-checkpoint run's own check/run-level outcome is never
    # candidate evidence -- not a pass, not a failure, and not an evidence
    # URL. It is kept in its own supersession context above precisely so a
    # later draft run cannot discard an earlier genuine run's checks; but
    # once a stale draft context and a genuine context are both retained
    # side by side, folding the draft's own terminal conclusion (e.g. an
    # old CANCELLED) into `failures` let that stale draft veto a newer,
    # genuine SUCCESS on the same candidate, and letting its URL win
    # `details_url or check_url` on pure rollup-ordering made the reported
    # ci_run_url flip between the draft and the genuine job across
    # otherwise-identical observations of the same head
    # (DEV-FIX-1992273A4B060926 F1). See `_draft_checkpoint_run_ids` for why
    # exclusion is keyed on the check's own name first, and only widened to
    # its run id when that run id has no genuine ci-integ check of its own
    # (F1a, F1b).
    draft_run_ids = _draft_checkpoint_run_ids(checks)
    runs_by_id = {
        run["id"]: run
        for run in workflow_runs
        if isinstance(run, dict) and isinstance(run.get("id"), int)
    }
    non_draft_resolved_checks: list[dict[str, Any]] = []
    for check in sorted(
        latest_check_runs(checks, separate_runs=bool(workflow_runs)), key=_ci_evidence_sort_key,
    ):
        if _is_draft_checkpoint_check(check):
            continue
        run_id = action_run_id(check)
        if run_id in draft_run_ids:
            continue
        non_draft_resolved_checks.append(check)
        conclusion = str(check.get("conclusion") or "").upper()
        status = str(check.get("status") or "").upper()
        check_url = str(check.get("detailsUrl") or "")
        details_url = details_url or check_url
        if (preferred_url and check_url == preferred_url and status == "COMPLETED"
                and _check_conclusion_passed(check)):
            preferred_match = check_url
        if conclusion in FAILED_WORKFLOW_CONCLUSIONS:
            # Before GitHub publishes a replacement run or final workflow
            # conclusion, a completed CANCELLED job within an exact matched
            # workflow still queued/in progress is incomplete CI.
            if conclusion == "CANCELLED" and _is_inflight_workflow_run(runs_by_id.get(run_id)):
                waiting.append(check)
                continue
            failures.setdefault(run_id, check_url)
        if status != "COMPLETED" or not _check_conclusion_passed(check):
            waiting.append(check)
    for run in workflow_runs:
        if run.get("id") in draft_run_ids:
            continue
        conclusion = str(run.get("conclusion") or "").upper()
        if conclusion in FAILED_WORKFLOW_CONCLUSIONS:
            url = str(run.get("html_url") or "")
            failures.setdefault(run["id"], url if github_actions_run_id(url) == run["id"] else "")
        # New dependent jobs may not have check rows yet. The workflow itself
        # must finish before its partial set of successful jobs can prove CI.
        if str(run.get("status") or "").upper() != "COMPLETED" or conclusion not in {"SUCCESS", "SKIPPED", "NEUTRAL"}:
            waiting.append(run)
    if waiting_on is not None:
        # Finished runs without a single check row are still missing evidence.
        waiting_on.extend(waiting or ([] if checks else workflow_runs))
    if enforce_dev_checks and checks and not waiting and (not draft_only or state == "MERGED"):
        non_draft_runs_by_id = {rid: run for rid, run in runs_by_id.items() if rid not in draft_run_ids}
        unverified_pr_runs: dict[str, int] = {}
        merge_tree_errors: list[str] = []
        for name in _missing_mandatory_dev_checks(
            observation, non_draft_resolved_checks, non_draft_runs_by_id,
            merged_pr_repo=merged_pr_repo, unverified_pr_runs=unverified_pr_runs,
            verify_merge_tree=verify_merge_tree, git_root=git_root,
            merge_tree_errors=merge_tree_errors,
        ):
            missing = {"name": name, "status": "MISSING", "conclusion": None}
            if name in unverified_pr_runs:
                missing["unverified_pr_run"] = unverified_pr_runs[name]
            waiting.append(missing)
            if waiting_on is not None:
                waiting_on.append(missing)
        for reason in merge_tree_errors:
            tree_missing = {"name": "actual merge tree", "status": "MISSING", "conclusion": None, "detail": reason}
            waiting.append(tree_missing)
            if waiting_on is not None:
                waiting_on.append(tree_missing)
    if failed_attempts is not None:
        failed_attempts.update(
            f"{run_id}:{(runs_by_id.get(run_id) or {}).get('run_attempt')}" for run_id in failures)
    if failures:
        # The board stores one run. Never attribute an unlinked failure or
        # failures from distinct workflows to an arbitrary visible job.
        return "failure", next(iter(failures.values())) if len(failures) == 1 else ""
    if not checks:
        if state == "MERGED" and enforce_dev_checks:
            if waiting_on is not None and not waiting:
                waiting_on.extend(
                    {"name": name, "status": "MISSING", "conclusion": None}
                    for name in MANDATORY_DEV_CHECK_WORKFLOWS
                )
            return "running", ""
        return ("running" if workflow_runs else "queued"), ""
    if draft_only:
        # Nothing failed, but the only evidence for the ci-integ workflow
        # itself is still the draft-checkpoint shortcut -- that is never
        # candidate evidence (skills/candidate-lifecycle.md,
        # ci-integ.yml), so this cannot resolve to "success" even though
        # nothing failed (DEV-FIX-1992273A4B060926 F1).
        return "running", ""
    return ("running" if waiting else "success"), (preferred_match or details_url)


def candidate_ci_recovery_observation_succeeded(
    observation: dict[str, Any], *, failed_run_id: int | None = None, require_dev_checks: bool = False,
    excluded_run_ids: set[int] | None = None,
) -> tuple[bool, str]:
    """Stricter than candidate_ci_status, for explicit CI recovery only.

    candidate_ci_status maps MERGED to success and accepts SKIPPED/NEUTRAL
    workflow runs; it also passes when no Actions run exists at all. Recovery
    needs an OPEN PR, successful workflow runs with successful jobs for this
    head, and Actions provenance linking the proof to the observed PR.
    """
    pr_number = observation.get("number")
    if str(observation.get("state") or "").upper() != "OPEN" or not isinstance(pr_number, int):
        return False, ""
    ci_status, _ = candidate_ci_status(
        observation, require_dev_checks=require_dev_checks, excluded_run_ids=excluded_run_ids,
    )
    if ci_status != "success":
        return False, ""
    try:
        checks, workflow_runs = latest_workflow_checks(observation, required_run_id=failed_run_id)
    except (ValueError, TypeError):
        return False, ""
    if not workflow_runs:
        return False, ""
    # A draft-checkpoint run is never candidate evidence, for recovery any
    # more than for `candidate_ci_status` -- it must not stand in for the
    # genuine full-CI job this recovery is verifying, nor block recovery
    # by itself being incomplete/non-success (DEV-FIX-1992273A4B060926 F1).
    # Excluded the same way as `candidate_ci_status`: by the check's own
    # name first (a draft check's own `detailsUrl` may be empty and
    # therefore have no run id to match on, F1b), widened to its run id
    # only once that run id has no genuine ci-integ check to contradict it
    # (F1a).
    draft_run_ids = _draft_checkpoint_run_ids(checks)
    checks = [
        check for check in checks
        if not _is_draft_checkpoint_check(check) and action_run_id(check) not in draft_run_ids
    ]
    workflow_runs = [run for run in workflow_runs if run.get("id") not in draft_run_ids]
    if not workflow_runs:
        return False, ""
    failed_context = None
    if failed_run_id is not None:
        failed = next(run for run in observation["workflowRuns"] if run["id"] == failed_run_id)
        # Even a superseded URL may have been inherited from a green sibling.
        # Require an actual failed run or evidence that it was rerun.
        attempt = failed.get("run_attempt")
        conclusion = str(failed.get("conclusion") or "").upper()
        if str(failed.get("status") or "").upper() != "COMPLETED" or not (
            conclusion in FAILED_WORKFLOW_CONCLUSIONS
            or (conclusion == "SUCCESS" and isinstance(attempt, int) and attempt >= 2)
        ):
            return False, ""
        failed_context = _workflow_context(failed)
    successful_jobs: dict[int, str] = {}
    # Sorted the same way as `candidate_ci_status` so both paths pick the
    # same job's URL when a run reports more than one successful check
    # (e.g. a per-job `candidate` check alongside the aggregate `ci-integ`
    # check) -- previously this loop's plain dict assignment kept whichever
    # row happened to be last in rollup order while `candidate_ci_status`
    # kept the first, so a retry's recovery transaction and the very next
    # ordinary reconciliation pass over the identical observation recorded
    # two different `ci_run_url` values for the same candidate generation
    # (DEV-FIX-1992273A4B060926 F1c).
    for row in sorted(latest_check_runs(checks, separate_runs=True), key=_ci_evidence_sort_key):
        conclusion = str(row.get("conclusion") or "").upper()
        if (
            str(row.get("status") or "").upper() != "COMPLETED"
            or not _check_conclusion_passed(row)
        ):
            return False, ""
        run_id = action_run_id(row)
        if conclusion == "SUCCESS" and run_id is not None:
            successful_jobs.setdefault(run_id, row["detailsUrl"])
    recovery_url = ""
    for run in workflow_runs:
        job_url = successful_jobs.get(run["id"])
        if str(run.get("status") or "").upper() != "COMPLETED" or str(run.get("conclusion") or "").upper() != "SUCCESS":
            return False, ""
        if not job_url:
            return False, ""
        if failed_context is not None and _workflow_context(run) != failed_context:
            continue
        if not recovery_url and any(pr["number"] == pr_number for pr in run["pull_requests"]):
            recovery_url = job_url
    return bool(recovery_url), recovery_url


def candidate_pr_for_task(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    repo: str,
    task: dict[str, Any],
) -> int | None:
    entry = task_bus_entry(bus_state, str(task.get("id") or ""))
    branch = str(task.get("candidate_branch") or "").strip()
    candidate_sha = str(task.get("candidate_sha") or "").strip()
    task_pr = bound_task_pr(task, branch, candidate_sha)
    if task_pr:
        entry["review_pr"] = task_pr
        return task_pr["number"]

    review_pr = entry.get("review_pr")
    if cached_pr_matches_candidate(review_pr, branch, candidate_sha):
        return _coerce_pr_number(review_pr["number"])
    if review_pr:
        # A task can be re-handed-off with a new candidate. Never let the
        # previous PR's head invalidate the replacement candidate.
        entry["review_pr"] = None

    if not branch or branch == "not_applicable":
        return None
    found = find_existing_pr(repo, branch, default_branch(config))
    if not found or str(found.get("headRefOid") or "") != candidate_sha:
        return None
    number = _coerce_pr_number(found.get("number"))
    if number is None:
        # find_existing_pr already validates this, but never cache or trust
        # a number that somehow still fails to coerce.
        return None
    entry["review_pr"] = {
        "number": number,
        "url": found.get("url"),
        "branch": branch,
        "head_sha": candidate_sha,
        "state": "open",
    }
    return number


def _has_active_worker(runtime_state: dict[str, Any], task_id: str) -> bool:
    return any(w.get("task_id") == task_id and is_active_worker(w)
               for w in runtime_state.get("workers", {}).values())


def _has_archived_work(config: dict[str, Any], branches: dict[str, set[str]], since: float) -> bool:
    """Did cleanup save uncommitted work from these checkouts after `since`?

    Cleanup finishes a snapshot before it removes a dirty worktree. The
    snapshot records the path and, unless detached, the branch. Match either:
    a supervisor restart drops the finished worker that names the path.
    """
    # Without overrides this call would consume the disk guard's reservations.
    settings = worktree_cleanup_settings(config, {})
    roots = {_worktree_archive_path(settings)}
    if "_disk_guard_archive_root" in settings:
        roots.add(_worktree_archive_path({"archive_root": settings["_disk_guard_archive_root"]}))
    # The default root is named after the running release, so snapshots from
    # before a release switch are in a sibling directory.
    with os.scandir(tempfile.gettempdir()) as entries:
        roots.update(Path(entry.path) for entry in entries if entry.name.endswith("-worktree-archive"))
    paths = {os.path.realpath(path) for recorded in branches.values() for path in recorded}
    names = {os.fsencode(branch) for branch in branches}
    for root in roots:
        try:
            snapshots = list(os.scandir(root))
        except FileNotFoundError:
            continue
        for snapshot in snapshots:
            if snapshot.stat(follow_symlinks=False).st_mtime < since:
                continue
            try:
                manifest = json.loads(Path(snapshot.path, "manifest.json").read_bytes())
                header = Path(snapshot.path, "git-status.txt").read_bytes().partition(b"\n")[0]
            except (FileNotFoundError, NotADirectoryError):
                continue  # Not a finished snapshot, so it did not remove a worktree.
            # "## branch...upstream [ahead 1]"; a branch name cannot contain "..".
            if manifest["worktree_path"] in paths or header.removeprefix(b"## ").partition(b"...")[0] in names:
                return True
    return False


def _retry_has_local_work(
    config: dict[str, Any], task: dict[str, Any], runtime_state: dict[str, Any],
) -> bool:
    """Check the published branch, where the owner actually worked, and what
    cleanup archived from there. Anything that cannot be confirmed counts."""
    if not config.get("paths", {}).get("status_file"):
        return False
    root = config_path(config, "status_file").parent
    owner = normalize_agent_id(task["owner"])
    override = str(task.get("execution_branch") or "").strip()
    branches: dict[str, set[str]] = {
        task["candidate_branch"]: set(),
        override or _task_branch(owner, task["id"]): set(),
    }
    # Worker history can outlive a branch override. Ignore reviewer worktrees
    # and dispatches fenced to older candidates, even on the same task.
    for worker in runtime_state.get("workers", {}).values():
        if worker.get("task_id") != task["id"] or normalize_agent_id(worker.get("agent_id")) != owner:
            continue
        metadata = (worker.get("request_snapshot") or {}).get("metadata") or {}
        if metadata.get("dispatch_role", "owner") != "owner" or any(
            metadata.get(f"dispatch_{key}", task[key]) != task[key]
            for key in ("candidate_sha", "candidate_generation")
        ):
            continue
        branch = worker.get("task_branch") or metadata.get("task_branch")
        workspace = worker.get("workspace_root") or metadata.get("workspace_root")
        if branch:
            paths = branches.setdefault(branch, set())
            if workspace:
                paths.add(workspace)

    committed = 0.0
    try:
        for branch, paths in branches.items():
            ref = f"refs/heads/{branch}"
            result = subprocess.check_output(
                ["git", "for-each-ref",
                 "--format=%(refname)%00%(objectname)%00%(committerdate:unix)%00%(worktreepath)", ref],
                cwd=root, stderr=subprocess.PIPE, timeout=5,
            )
            if not result.startswith(ref.encode() + b"\0"):
                if paths or branch == override:
                    return True
                continue  # No local ref for a remote candidate or unused default.
            _, tip, date, workspace = result.removesuffix(b"\n").split(b"\0", 3)
            if tip != task["candidate_sha"].encode():
                return True
            committed = float(date)
            # Never run Git in an arbitrary worker-supplied directory. A
            # detached or switched workspace is not evidence of a clean retry.
            # Cleanup removes an idle worktree but keeps its branch, so a path
            # that is certainly absent (ENOENT, nothing else) holds no work.
            if any(
                os.fsencode(path) != workspace
                and (workspace or not os.path.isabs(path) or _worktree_root_stat(Path(path)) is not None)
                for path in paths
            ):
                return True
            if workspace and subprocess.check_output(
                ["git", "--no-optional-locks", "status", "--porcelain", "-z", "--untracked-files=normal"],
                cwd=workspace, stderr=subprocess.PIPE, timeout=5,
            ):
                return True
        # Work archived before the candidate commit predates this candidate.
        return _has_archived_work(config, branches, since=committed)
    except (OSError, LookupError, RuntimeError, TypeError, ValueError, subprocess.SubprocessError):
        return True


# Covers more than two gaps between syncs (about 210 s each on 2026-12-25), so a
# pending run keeps the owner waiting. After the last read that showed a pending
# run, the owner waits at most this long.
RETRY_CI_WAIT_STEP_SECONDS = 10 * 60
# The slowest of 40 full CI runs on 2026-12-25 took 132 minutes.
RETRY_CI_WAIT_LIMIT_SECONDS = 4 * 60 * 60


def _follow_retry_ci(
    config: dict[str, Any], entry: dict[str, Any], task: dict[str, Any], runtime_state: dict[str, Any],
    attempt: dict[str, Any] | None, observation: dict[str, Any], failed_run_id: int,
) -> bool:
    """Move the owner's next dispatch to when the retried CI needs the owner.

    The task returns to its route by itself once CI is green. Until then a
    dispatch can only report that CI is pending, so a pending run extends the
    wait of the owner's last progress `attempt`, up to a limit. A new failure
    ends that wait at once. Anything else leaves the retry time as it is.
    Only runtime state changes here, never the board.
    """
    waiting: list[dict[str, Any]] = []
    failed: set[str] = set()
    ci_status, _ = candidate_ci_status(
        observation, waiting_on=waiting, failed_attempts=failed,
        require_dev_checks=_requires_dev_mandatory_checks(config, observation),
    )
    if observation.get("workflowRunLookupFailed") or _has_active_worker(runtime_state, task["id"]):
        return False
    if ci_status == "failure":
        known = entry.get("ci_failures_known")
        if known is None:
            # Sent back by a release that did not record the attempts yet.
            known = [key for key in failed if key.startswith(f"{failed_run_id}:")]
        entry["ci_failures_known"] = sorted(failed.union(known))
        if failed.issubset(known):
            return False
        if attempt:
            attempt.pop("redispatch_after", None)
        write_activity_log(
            config,
            {
                "type": "candidate_retry_ci_failed",
                "task_id": task["id"],
                "message": (
                    f"CI failed again for candidate {task['candidate_sha'][:12]}; "
                    "the owner no longer waits for the retry time."
                ),
                "github_pr": observation["number"],
                "github_runs": sorted(failed.difference(known)),
            },
        )
        return True
    if not attempt or not any(map(_is_inflight_workflow_run, waiting)):
        return False
    completed = _parse_iso(attempt.get("completed_at"))
    resume = _parse_iso(attempt.get("redispatch_after"))
    if not completed or not resume:
        return False
    poll = int((config.get("github_bus", {}) or {}).get("poll_interval_seconds", 30))
    until = min(
        _iso_now_dt() + timedelta(seconds=max(RETRY_CI_WAIT_STEP_SECONDS, 3 * poll)),
        completed + timedelta(seconds=RETRY_CI_WAIT_LIMIT_SECONDS),
    )
    # Unpublished work stops the automatic return, so only the owner can go on.
    if until <= resume or _retry_has_local_work(config, task, runtime_state):
        return False
    attempt["redispatch_after"] = until.isoformat().replace("+00:00", "Z")
    return True


def release_ui_e2e(
    config: dict[str, Any],
    entry: dict[str, Any],
    repo: str,
    task: dict[str, Any],
    observation: dict[str, Any],
) -> bool:
    """Start the UI E2E jobs that wait for this exact candidate's approval.

    ci-integ holds them on a GitHub environment, so a candidate that review
    sends back never uses their runner time. Approving the environment resumes
    the same run on the same SHA. CI recovery needs the whole run to finish
    before the task can return to review, so it releases them as well.
    """
    if task.get("status") == "review" or (
        task.get("status") == "integrating" and task.get("reviewed_sha") != task.get("candidate_sha")
    ):
        return False
    task_branch = str(task.get("candidate_branch") or "").strip()
    obs_branch = str(observation.get("headRefName") or "").strip()
    if task_branch and obs_branch and obs_branch != task_branch:
        return False
    target_branch = task_branch or obs_branch
    checks = observation.get("statusCheckRollup") or []
    draft_run_ids = _draft_checkpoint_run_ids(checks) | _waiting_transition_bridge_run_ids(checks)
    for run in observation.get("workflowRuns") or []:
        if (
            run.get("head_sha") != task.get("candidate_sha")
            or (target_branch and run.get("head_branch") != target_branch)
            or run.get("event") != "pull_request"
            or not str(run.get("path") or "").startswith(UI_E2E_WORKFLOW)
            or str(run.get("status") or "").lower() == "completed"
            or (draft_run_ids and run.get("id") in draft_run_ids)
        ):
            continue
        run_checks = [
            check for check in checks
            if isinstance(check, dict) and action_run_id(check) == run.get("id")
        ]
        # Legacy ui-*-e2e jobs all `needs: [candidate, changes]`, whereas the
        # transition `approval-bridge` only `needs: candidate`. Wait if `changes`
        # is visible for this run and has not completed with SUCCESS yet.
        if any(
            check.get("name") == "changes"
            and (
                str(check.get("status") or "").upper() != "COMPLETED"
                or str(check.get("conclusion") or "").upper() != "SUCCESS"
            )
            for check in run_checks
        ):
            continue
        if any(
            check.get("name") == TRANSITION_BRIDGE_CHECK_NAME
            and not (
                str(check.get("status") or "").upper() == "COMPLETED"
                and str(check.get("conclusion") or "").upper() == "SKIPPED"
            )
            for check in run_checks
        ):
            continue
        has_confirmed_full_or_ui_e2e = any(
            check.get("name") in INTEG_FULL_CI_INDICATOR_NAMES
            and not (
                str(check.get("status") or "").upper() == "COMPLETED"
                and str(check.get("conclusion") or "").upper() == "SKIPPED"
            )
            for check in run_checks
        )
        # A rerun asks for approval again, so remember the attempt as well.
        attempt = f"{run['id']}:{run.get('run_attempt')}"
        if entry.get("ui_e2e_released") == attempt:
            continue
        path = f"repos/{repo}/actions/runs/{run['id']}/pending_deployments"
        try:
            waiting = [
                row["environment"]["id"] for row in gh_json(["api", path]) or []
                if row["environment"]["name"] == UI_E2E_ENVIRONMENT
            ]
            if not waiting:
                continue
            if not has_confirmed_full_or_ui_e2e:
                jobs_payload = gh_json(["api", f"repos/{repo}/actions/runs/{run['id']}/jobs?per_page=100"])
                jobs_list: list[Any] | None = None
                if isinstance(jobs_payload, dict) and isinstance(jobs_payload.get("jobs"), list):
                    jobs_list = jobs_payload["jobs"]
                elif isinstance(jobs_payload, list):
                    collected: list[Any] = []
                    valid_pages = True
                    for page in jobs_payload:
                        if isinstance(page, dict) and isinstance(page.get("jobs"), list):
                            collected.extend(page["jobs"])
                        elif isinstance(page, dict) and "name" in page and "status" in page:
                            collected.append(page)
                        else:
                            valid_pages = False
                            break
                    if valid_pages:
                        jobs_list = collected
                if not isinstance(jobs_list, list):
                    continue
                non_skipped_jobs = [
                    job for job in jobs_list
                    if isinstance(job, dict)
                    and not (
                        str(job.get("status") or "").lower() == "completed"
                        and str(job.get("conclusion") or "").lower() == "skipped"
                    )
                ]
                if any(
                    job.get("name") in ALL_DRAFT_CHECK_NAMES
                    or job.get("name") == TRANSITION_BRIDGE_CHECK_NAME
                    for job in non_skipped_jobs
                ):
                    continue
                if not any(
                    job.get("name") in UI_E2E_JOB_NAMES
                    and str(job.get("status") or "").lower() in {"waiting", "queued", "in_progress"}
                    for job in non_skipped_jobs
                ):
                    continue
            run_gh([
                "api", "--method", "POST", path, "-f", "state=approved",
                "-f", f"comment=Released by the GitHub bus for {task['id']}",
                *(arg for environment_id in waiting for arg in ("-F", f"environment_ids[]={environment_id}")),
            ])
        except GitHubBusOffline:
            raise
        except GitHubBusError as exc:
            # One candidate must not stop the bus. The next sync tries again.
            if entry.get("ui_e2e_release_failed") != attempt:
                entry["ui_e2e_release_failed"] = attempt
                write_activity_log(
                    config,
                    {
                        "type": "candidate_ui_e2e_release_failed",
                        "task_id": task.get("id"),
                        "message": trim_text(str(exc), 600),
                        "github_run": run["id"],
                    },
                )
            continue
        entry["ui_e2e_released"] = attempt
        write_activity_log(
            config,
            {
                "type": "candidate_ui_e2e_released",
                "task_id": task.get("id"),
                "message": f"Released UI E2E for candidate {str(task['candidate_sha'])[:12]}.",
                "github_run": run["id"],
            },
        )
        return True
    return False


def reconcile_candidate_lifecycle(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    status: dict[str, Any],
    repo: str,
    *,
    runtime_state: dict[str, Any] | None = None,
    unverified_candidates: set[str] | None = None,
    observations: dict[str, dict[str, Any]] | None = None,
    rework_draft_targets: list[tuple[dict[str, Any], int, dict[str, Any]]] | None = None,
) -> bool:
    """Write GitHub CI/merge evidence only through ai-status' candidate transaction.

    `observations`, when given, collects each candidate's verified PR read so
    the merge gate can follow up on a requested merge without reading again.

    `unverified_candidates`, when given, collects the id of every task whose
    GitHub read was isolated this round (DEV-FIX-1992273A4B060926): the
    caller must not let a later stage of the same sync cycle (auto-merge)
    act on that task's possibly-stale board fields as if they had just been
    reconfirmed.
    """
    if not (config.get("github_bus", {}) or {}).get("candidate_reconcile_enabled", True):
        return False

    changed = False
    indexed = {row["id"]: row for row in status.get("tasks", []) if row.get("id")}
    for task in status.get("tasks", []):
        blocked = task.get("status") == "blocked"
        retry = runtime_state is not None and retained_ci_retry(status, task)
        if retry:
            if (not re.fullmatch(rf"https://github\.com/{re.escape(repo)}/pull/[1-9][0-9]*", task["pr_url"])
                    or _has_active_worker(runtime_state, task["id"])):
                continue
            failed_run_id = github_actions_run_id(task.get("ci_run_url"), pr_url=task["pr_url"])
            if not failed_run_id:
                continue
            retry_snapshot = claim_snapshot(task)
        elif blocked:
            # Refresh eligible waits outside the Chair window as well. The
            # board stays blocked until Chair verification.
            identity = candidate_ci_recovery_identity(task)
            if (task.get("external_gate") or task.get("mutates_canonical") is False or not identity
                    or not candidate_ci_blockers_recoverable(status.get("blockers"), task, identity)):
                continue
        elif task.get("status") not in {"review", "integrating"}:
            continue
        candidate_sha = str(task.get("candidate_sha") or "").strip()
        if not candidate_sha or candidate_sha == "not_applicable":
            continue
        try:
            number = candidate_pr_for_task(config, bus_state, repo, task)
            if not number:
                continue
            observation = candidate_pr_observation(repo, number)
        except GitHubBusOffline:
            # Connectivity/global-outage signals still apply to every
            # candidate this round; let the caller apply the usual backoff.
            raise
        except GitHubBusError as exc:
            # A single candidate's malformed or missing GitHub read must not
            # abort reconciliation for every other candidate in this round.
            if unverified_candidates is not None:
                unverified_candidates.add(str(task.get("id")))
            if not str(task.get("pr_url") or "").strip():
                # `candidate_pr_for_task` already wrote this number into the
                # cache (from a branch search or a prior round) before this
                # observation could confirm it -- for an unbound candidate
                # that cache has no standing of its own once GitHub's `pr
                # view` of exactly that number fails. Keeping it would make
                # `cached_pr_matches_candidate` treat it as a self-consistent
                # hit forever (it only compares this task's own branch/sha,
                # never GitHub's), repeating the same unverifiable number
                # every future round instead of falling back to a fresh
                # branch search once this round's failure clears
                # (DEV-FIX-1992273A4B060926 F1).
                task_bus_entry(bus_state, str(task["id"])).pop("review_pr", None)
            error_code = classify_candidate_read_error(exc)
            write_activity_log(
                config,
                {
                    "type": "github_candidate_sync_deferred",
                    "task_id": task.get("id"),
                    "message": f"Cannot verify candidate PR: {error_code}",
                },
            )
            _record_candidate_stall_reason(
                config,
                bus_state,
                task,
                code=f"sync_deferred:{error_code}",
                message=(
                    f"Candidate {candidate_sha[:12]} PR verification deferred ({error_code}); "
                    "awaiting verifiable GitHub read."
                ),
                pr_number=None,
                threshold=CANDIDATE_SYNC_DEFERRED_STALL_THRESHOLD,
            )
            continue
        head_sha = str(observation.get("headRefOid") or "").strip()
        if head_sha == candidate_sha and _observation_base_matches(config, observation):
            entry = task_bus_entry(bus_state, str(task["id"]))
            changed = release_ui_e2e(config, entry, repo, task, observation) or changed
        if retry:
            # Failure sent the task to its owner. Only the same, strictly verified
            # open PR can return to its previous route. No merge or new approval.
            if (retry_snapshot != claim_snapshot(task) or head_sha != candidate_sha
                    or observation.get("url") != task["pr_url"]
                    or observation.get("headRefName") != task["candidate_branch"]
                    or not _observation_base_matches(config, observation)
                    or observation.get("number") != number or not isinstance(observation.get("isDraft"), bool)
                    or observation.get("mergeCommit")):
                continue
            excluded_run_ids = _excluded_pre_trigger_run_ids(
                bus_state, task, observation, config=config, status=status, repo=repo,
            )
            # A previous bus may already have sent its own bridge cancellation
            # back to the owner. After Supervisor resumes the retained handoff,
            # start the missing CI only. Keep the board's failure until the
            # ordinary fenced retry below proves success on the new runs.
            if entry.get("partial_draft_reruns") and failed_run_id not in excluded_run_ids:
                _, started = _recover_self_cancelled_bridge_runs(
                    config, bus_state, repo, task, number, head_sha, observation,
                    excluded_run_ids=excluded_run_ids, retry_runtime=runtime_state,
                )
                if started:
                    changed = True
                    continue
            if observation["isDraft"] is not False:
                continue
            recovered, recovery_url = candidate_ci_recovery_observation_succeeded(
                observation,
                failed_run_id=failed_run_id,
                require_dev_checks=_requires_dev_mandatory_checks(config, observation),
                excluded_run_ids=excluded_run_ids,
            )
            if not recovered or not github_actions_run_id(recovery_url, pr_url=task["pr_url"]):
                changed = _follow_retry_ci(
                    config, entry, task, runtime_state, _last_owner_progress(runtime_state, task, indexed),
                    observation, failed_run_id) or changed
                continue
        if blocked and (
            head_sha != candidate_sha or observation.get("url") != task["pr_url"]
            or observation.get("headRefName") != task["candidate_branch"]
            or not _observation_base_matches(config, observation)
            or observation.get("state") != "OPEN"
        ):
            if task.get("ci_recovery_generation"):
                # Withdraw the cached readiness without recording CI or merge
                # evidence from a PR that no longer matches the open candidate.
                run_ai_status(
                    config, "reconcile-candidate", str(task["id"]),
                    f"GitHub no longer verifies the open CI recovery candidate for PR #{number}.",
                    actor="Supervisor", extra_env={
                        "CANDIDATE_HEAD_SHA": candidate_sha,
                        "CANDIDATE_BRANCH": task["candidate_branch"],
                        "PR_URL": task["pr_url"],
                        "OBSERVED_CANDIDATE_GENERATION": task["candidate_generation"],
                        "OBSERVED_BLOCKED_CI": "1",
                        "OBSERVED_CI_RECOVERY_SUCCESS": "0",
                    },
                )
                changed = True
            continue
        if not _observation_base_matches(config, observation):
            if unverified_candidates is not None:
                unverified_candidates.add(str(task.get("id")))
            if not str(task.get("pr_url") or "").strip():
                task_bus_entry(bus_state, str(task["id"])).pop("review_pr", None)
            expected_base = _expected_base_branch(config)
            write_activity_log(
                config,
                {
                    "type": "github_candidate_base_mismatch",
                    "task_id": task.get("id"),
                    "message": (
                        f"PR #{number} base branch does not match expected target branch "
                        f"{expected_base}; not trusting this read."
                    ),
                    "github_pr": number,
                },
            )
            _record_candidate_stall_reason(
                config,
                bus_state,
                task,
                code="base_mismatch",
                message=(
                    f"PR #{number} base branch does not match expected target branch "
                    f"{expected_base}; awaiting matching target branch."
                ),
                pr_number=number,
            )
            continue
        if head_sha != candidate_sha:
            # A push after approval invalidates prior review and CI evidence
            # immediately via the native board transaction and queues the PR
            # to be converted back to draft until a fresh same-SHA approval.
            task_branch = str(task.get("candidate_branch") or "").strip()
            if (
                candidate_approved_for_full_ci(task)
                and str(observation.get("state") or "").upper() == "OPEN"
                and re.fullmatch(r"[0-9a-f]{40}", head_sha)
                and (not task_branch or str(observation.get("headRefName") or "") == task_branch)
                and isinstance(observation.get("isDraft"), bool)
            ):
                if unverified_candidates is not None:
                    unverified_candidates.add(str(task["id"]))
                entry = task_bus_entry(bus_state, str(task["id"]))
                if not observation.get("workflowRunLookupFailed"):
                    _record_pre_approval_run_ids(entry, number, head_sha, observation)
                entry["review_pr"] = {
                    "number": number,
                    "url": observation.get("url") or task.get("pr_url"),
                    "branch": observation.get("headRefName") or task_branch,
                    "head_sha": head_sha,
                    "state": "open",
                }
                entry["pr_is_draft"] = observation["isDraft"]
                env = {"CANDIDATE_HEAD_SHA": head_sha}
                if task.get("candidate_generation"):
                    env["OBSERVED_CANDIDATE_GENERATION"] = task["candidate_generation"]
                run_ai_status(
                    config,
                    "reconcile-candidate",
                    str(task["id"]),
                    f"PR #{number} head changed after approval; previous review and CI evidence were invalidated.",
                    actor="Supervisor",
                    extra_env=env,
                )
                if rework_draft_targets is not None and observation["isDraft"] is False:
                    rework_draft_targets.append((task, number, observation))
                changed = True
                continue
            # A PR branch remains mutable after handoff.  Its next ordinary
            # push is an owner checkpoint, not a new candidate: candidate
            # lineage changes only through a fresh handoff transaction.
            # Otherwise a WIP anchor can silently replace a reviewed SHA and
            # cause CI or auto-merge to describe the wrong commit.
            #
            # This observation itself is also not yet reconfirmed identity
            # for review/merge purposes this round -- a null/garbled
            # `headRefOid` lands here exactly like a legitimate drift ahead,
            # and previously let `poll_pr_reviews`/`request_candidate_auto_merge`
            # keep acting on a bound PR's cached number as if this round had
            # just reconfirmed it. Mark it unverified like any other bad
            # read so this round's review/dedup/merge stages leave it alone;
            # the formal `pr_url` binding (if any) is still preserved below,
            # and normal processing resumes once a round reconfirms the head
            # (DEV-FIX-1992273A4B060926 F1).
            if unverified_candidates is not None:
                unverified_candidates.add(str(task.get("id")))
            entry = task_bus_entry(bus_state, str(task["id"]))
            if not str(task.get("pr_url") or "").strip():
                # This candidate's PR identity came from the mutable
                # cache/branch-search path (`candidate_pr_for_task`), not an
                # immutable `pr_url` binding. A bound PR legitimately drifts
                # ahead of `candidate_sha` between handoffs (the comment
                # above), but an unbound cache has no such standing -- once
                # GitHub's head no longer matches, keeping the cached number
                # would let `cached_pr_matches_candidate` keep treating it as
                # a self-consistent hit (it stores this task's own
                # branch/sha, not GitHub's) forever, repeating the same
                # wrong-or-stale PR read every future round instead of
                # falling back to a fresh branch search
                # (DEV-FIX-1992273A4B060926).
                entry.pop("review_pr", None)
            mismatch = {"candidate_sha": candidate_sha, "head_sha": head_sha, "pr": number}
            if entry.get("candidate_head_mismatch") != mismatch:
                entry["candidate_head_mismatch"] = mismatch
                write_activity_log(
                    config,
                    {
                        "type": "github_candidate_head_mismatch",
                        "task_id": task.get("id"),
                        "candidate_sha": candidate_sha,
                        # `head_sha` is GitHub/external input (observed
                        # `headRefOid`); it must not be written to the log
                        # verbatim, even truncated -- the PR number plus
                        # this task's own known candidate_sha already
                        # locate the event without it
                        # (DEV-FIX-1992273A4B060926 F3).
                        "message": (
                            f"PR #{number} head no longer matches handoff "
                            f"candidate {candidate_sha[:12]}; awaiting a fresh handoff."
                        ),
                        "github_pr": number,
                    },
                )
                changed = True
            _record_candidate_stall_reason(
                config,
                bus_state,
                task,
                code="head_mismatch",
                message=(
                    f"PR #{number} head no longer matches handoff candidate "
                    f"{candidate_sha[:12]}; awaiting a fresh handoff."
                ),
                pr_number=number,
            )
            continue
        task_branch = str(task.get("candidate_branch") or "").strip()
        if task_branch and str(observation.get("headRefName") or "") != task_branch:
            # Same head SHA but a different branch name than the task's own
            # candidate_branch (e.g. a bound PR's branch was renamed on
            # GitHub, or a stale cache/lookup resolved to the wrong PR) is
            # not a confirmed match for this candidate. Committing
            # CANDIDATE_BRANCH from this observation would silently
            # overwrite the task's branch record with an unverified value
            # instead of isolating the mismatch like any other bad read
            # (DEV-FIX-1992273A4B060926).
            if unverified_candidates is not None:
                unverified_candidates.add(str(task.get("id")))
            if not str(task.get("pr_url") or "").strip():
                # This candidate's PR identity came from the mutable
                # cache/branch-search path (`candidate_pr_for_task`), not
                # the task's own immutable `pr_url` binding. Once an
                # observation proves that cached number is for the wrong
                # branch, keeping it would make `cached_pr_matches_candidate`
                # keep treating it as a self-consistent hit (it cached the
                # task's own branch name alongside the wrong PR's number)
                # forever, repeating the same wrong PR every future round
                # instead of falling back to a fresh branch search. A task
                # with an officially bound `pr_url` keeps its binding as-is
                # (DEV-FIX-1992273A4B060926).
                task_bus_entry(bus_state, str(task["id"])).pop("review_pr", None)
            write_activity_log(
                config,
                {
                    "type": "github_candidate_branch_mismatch",
                    "task_id": task.get("id"),
                    # Only the task's own known branch name (not GitHub's
                    # externally-sourced `headRefName` value) is safe to
                    # record here -- the latter is attacker/foreign-input
                    # controlled and must never be written to the activity
                    # log verbatim (DEV-FIX-1992273A4B060926 F3).
                    "message": (
                        f"PR #{number} branch no longer matches handoff candidate branch "
                        f"{task_branch}; not trusting this read."
                    ),
                    "github_pr": number,
                },
            )
            _record_candidate_stall_reason(
                config,
                bus_state,
                task,
                code="branch_mismatch",
                message=(
                    f"PR #{number} branch no longer matches handoff candidate branch "
                    f"{task_branch}; awaiting matching PR branch."
                ),
                pr_number=number,
            )
            continue
        # The head matches the handoff again: the drift marker, if any, is stale.
        task_bus_entry(bus_state, str(task["id"])).pop("candidate_head_mismatch", None)
        if (not str(task.get("pr_url") or "").strip()
                and str(observation.get("state") or "").upper() != "OPEN"):
            # This candidate has no formal `pr_url` binding yet -- `number`
            # just came from `candidate_pr_for_task`'s branch search or an
            # as-yet-unconfirmed cache entry, written speculatively before
            # this observation could confirm it. The branch and head above
            # already match, but `pr list --state open` (and a warm cache)
            # only ever claims the PR *should* be OPEN -- trusting the rest
            # of this `pr view` without first confirming that claim (a
            # null/missing state, or a historical MERGED/CLOSED PR that
            # happens to share this branch/sha) previously let a single bad
            # or stale read permanently bind this candidate to the wrong
            # PR: writing its `pr_url` through the native transaction
            # below, then polling and acting on *that* PR's reviews (even
            # reopening the task on a review attached to an unconfirmed
            # PR), or recording a speculative/stale MERGED oid as this
            # candidate's own completion evidence. Isolate it like any
            # other unverifiable read instead of adopting it
            # (DEV-FIX-1992273A4B060926 F1).
            if unverified_candidates is not None:
                unverified_candidates.add(str(task.get("id")))
            task_bus_entry(bus_state, str(task["id"])).pop("review_pr", None)
            write_activity_log(
                config,
                {
                    "type": "github_candidate_pr_identity_unconfirmed",
                    "task_id": task.get("id"),
                    "message": (
                        f"PR #{number} is not confirmed open for this unbound "
                        "candidate; not trusting this read."
                    ),
                    "github_pr": number,
                },
            )
            _record_candidate_stall_reason(
                config,
                bus_state,
                task,
                code="pr_identity_unconfirmed",
                message=(
                    f"PR #{number} is not confirmed open for unbound candidate "
                    f"{candidate_sha[:12]}; awaiting open PR verification."
                ),
                pr_number=number,
            )
            continue
        # An ordinary (non-retry) pass over this same candidate head should
        # not manufacture a new transaction merely because some other
        # passing check now sorts ahead of the one this task's board
        # record already settled on -- pass that recorded URL through so
        # still-valid evidence stays stable (DEV-FIX-1992273A4B060926 F1c).
        #
        # `workflowRunLookupFailed` is checked *after* calling
        # `candidate_ci_status` below, not before, because the flag can be
        # set two different ways: `candidate_pr_observation` sets it itself
        # when the Actions run-list fetch fails outright, but a fetch that
        # succeeds can still return a run whose own `head_sha` is foreign to
        # this observation's `headRefOid` -- `latest_workflow_checks` only
        # discovers that mismatch by raising `ValueError`, deep inside this
        # same `candidate_ci_status` call. Checking the flag only
        # beforehand caught the first case but not the second: an
        # unverifiable-but-not-yet-fetch-failed read fell through to the
        # plain "running" `except` branch below with no flag set, so this
        # round's write proceeded and `unverified_candidates` stayed empty,
        # leaving `request_candidate_auto_merge`'s gate nothing to block a
        # same-round merge on once some other read this round happened to
        # report success (DEV-FIX-1992273A4B060926 F1d). Calling
        # `candidate_ci_status` unconditionally first is safe even when the
        # flag was already set by the fetch itself: `latest_workflow_checks`
        # re-raises on the already-true flag and `candidate_ci_status`
        # re-sets it to the same value, so this costs one redundant
        # evaluation and changes nothing else.
        entry = task_bus_entry(bus_state, str(task["id"]))
        is_merged = str(observation.get("state") or "").upper() == "MERGED"
        pending_pre_approval = (
            _observed_pr_run_ids(observation, head_sha=head_sha)
            if is_merged
            and observation.get("baseRefName") == "dev"
            and _should_record_pre_approval_run_ids(task, head_sha, observation)
            else None
        )
        provenance = _resolve_merged_pr_ci_provenance(
            config, bus_state, status, repo, task, observation,
            extra_pre_approval=pending_pre_approval,
        )
        excluded_run_ids = provenance.excluded_run_ids
        git_root = config_path(config, "status_file").parent if config.get("paths", {}).get("status_file") else ROOT
        waiting_on: list[dict[str, Any]] = []
        failed_attempts: set[str] = set()
        verify_merged_pr = (
            is_merged and candidate_approved_for_full_ci(task)
            and task.get("pr_url") == observation.get("url") and task_branch == observation.get("headRefName")
        )
        ci_status, ci_run_url = candidate_ci_status(
            observation, preferred_url=str(task.get("ci_run_url") or ""), waiting_on=waiting_on,
            failed_attempts=failed_attempts,
            require_dev_checks=_requires_dev_mandatory_checks(config, observation),
            merged_pr_repo=repo if verify_merged_pr else "",
            excluded_run_ids=excluded_run_ids,
            verify_merge_tree=provenance.verify_merge_tree,
            git_root=git_root)
        if observation.get("workflowRunLookupFailed"):
            # Isolate it exactly like any other single-candidate read
            # failure: leave the board's existing CI/merge fields untouched
            # and let the next round's fresh read confirm or refute them
            # (DEV-FIX-1992273A4B060926 F1d).
            note_workflow_run_lookup_failure(config, unverified_candidates, task.get("id"), number)
            _record_candidate_stall_reason(
                config,
                bus_state,
                task,
                code="workflow_run_lookup_failed",
                message=(
                    f"PR #{number} CI workflow run lookup failed or returned unverifiable evidence "
                    f"for candidate {candidate_sha[:12]}; awaiting verifiable CI."
                ),
                pr_number=number,
            )
            continue
        if _should_record_pre_approval_run_ids(task, head_sha, observation):
            _record_pre_approval_run_ids(entry, number, head_sha, observation)
        if provenance.missing_reasons and ci_status != "failure":
            ci_status = "running"
            ci_run_url = ""
            for reason in provenance.missing_reasons:
                waiting_on.append({
                    "name": "merged delivery provenance",
                    "status": "MISSING",
                    "conclusion": None,
                    "detail": reason,
                })
        note_job_row_checks(
            config, task_bus_entry(bus_state, str(task["id"])), task["id"], number, observation)
        if ci_status == "failure":
            deferred_gate_failure, rerun_changed = _recover_failed_approval_gate_runs(
                config, bus_state, repo, task, number, head_sha, observation,
                excluded_run_ids=excluded_run_ids,
            )
            if rerun_changed:
                changed = True
            if deferred_gate_failure:
                if unverified_candidates is not None:
                    unverified_candidates.add(str(task["id"]))
                ci_status = "running"
                ci_run_url = str(task.get("ci_run_url") or "")
            else:
                deferred_bridge_cancel, partial_changed = _recover_self_cancelled_bridge_runs(
                    config, bus_state, repo, task, number, head_sha, observation,
                    excluded_run_ids=excluded_run_ids,
                )
                if partial_changed:
                    changed = True
                if deferred_bridge_cancel:
                    if unverified_candidates is not None:
                        unverified_candidates.add(str(task["id"]))
                    ci_status = "running"
                    ci_run_url = str(task.get("ci_run_url") or "")
        elif ci_status == "success":
            trigger_key = {
                "pr": number,
                "head_sha": head_sha,
                "candidate_generation": str(task.get("candidate_generation") or ""),
            }
            stored_reruns = entry.get("gate_failure_reruns")
            if isinstance(stored_reruns, dict) and stored_reruns.get("key") == trigger_key:
                entry.pop("gate_failure_reruns", None)
            stored_partial = entry.get("partial_draft_reruns")
            if isinstance(stored_partial, dict) and stored_partial.get("key") == trigger_key:
                # Keep the per-generation action receipts: even a successful
                # second attempt can be followed by a stale attempt-1 read.
                stored_partial.pop("propagation_polls", None)
        else:
            stored_reruns = entry.get("gate_failure_reruns")
            if isinstance(stored_reruns, dict) and isinstance(stored_reruns.get("propagation_polls"), dict):
                attempt2_ids = {
                    str(run["id"])
                    for run in (observation.get("workflowRuns") or [])
                    if isinstance(run, dict)
                    and isinstance(run.get("id"), int)
                    and not isinstance(run.get("id"), bool)
                    and isinstance(run.get("run_attempt"), int)
                    and run["run_attempt"] >= 2
                }
                for rid_str in list(stored_reruns["propagation_polls"]):
                    if rid_str in attempt2_ids:
                        stored_reruns["propagation_polls"].pop(rid_str, None)
            stored_partial = entry.get("partial_draft_reruns")
            if isinstance(stored_partial, dict) and isinstance(stored_partial.get("propagation_polls"), dict):
                attempt2_ids = {
                    str(run["id"])
                    for run in (observation.get("workflowRuns") or [])
                    if isinstance(run, dict)
                    and isinstance(run.get("id"), int)
                    and not isinstance(run.get("id"), bool)
                    and isinstance(run.get("run_attempt"), int)
                    and run["run_attempt"] >= 2
                }
                for rid_str in list(stored_partial["propagation_polls"]):
                    if rid_str in attempt2_ids:
                        stored_partial["propagation_polls"].pop(rid_str, None)
            if ci_status == "running":
                if _recover_partial_draft_only_runs(
                    config, bus_state, repo, task, number, head_sha, observation,
                    excluded_run_ids=excluded_run_ids,
                ):
                    changed = True
        if observations is not None:
            observations[str(task["id"])] = observation
        merge = observation.get("mergeCommit") or {}
        merge_oid = str(merge.get("oid") or "").strip() if isinstance(merge, dict) else ""
        # Only an actually-MERGED PR with a well-formed commit oid is merge
        # evidence. An OPEN PR can carry a speculative/stale `mergeCommit`
        # preview from GitHub, and a malformed oid proves nothing -- writing
        # either straight through as `merge_sha` let `command_reconcile_candidate`
        # record the task `done` with a fabricated merge SHA before any real
        # merge happened (DEV-FIX-1992273A4B060926).
        merge_sha = merge_oid if is_merged and re.fullmatch(r"[0-9a-f]{40}", merge_oid) else ""
        if is_merged and not merge_sha:
            # `candidate_ci_status` maps any MERGED state straight to
            # "success" -- a separate, deliberately permissive classifier
            # also used for CI *recovery* checks elsewhere, which already
            # layer their own stricter verification on top of it. This
            # write path has no such extra layer: recording
            # ci_status=success/ci_sha=<this candidate> from the exact
            # same malformed oid that `merge_sha` above just refused to
            # trust would still confirm half of the same unprovable merge
            # evidence -- a MERGED PR without a well-formed oid must stay
            # unresolved here, like any other unverifiable observation
            # (DEV-FIX-1992273A4B060926). Previously this only degraded
            # `ci_status` to "running" in place and fell through to the
            # ordinary write below -- with no diagnostic and no
            # `unverified_candidates` mark, so a later, unrelated read of
            # the same candidate this same cycle's second reconciliation
            # pass (or the auto-merge gate's own re-read) that happened to
            # come back clean went on to report "success" and request a
            # merge as if this malformed MERGED/oid read had never happened.
            # Isolating it exactly like any other single-candidate read
            # failure -- note it and skip this candidate entirely this
            # round -- lets the next round's fresh read confirm or refute
            # it instead (DEV-FIX-1992273A4B060926 F1-1).
            note_workflow_run_lookup_failure(config, unverified_candidates, task.get("id"), number)
            _record_candidate_stall_reason(
                config,
                bus_state,
                task,
                code="workflow_run_lookup_failed",
                message=(
                    f"PR #{number} CI workflow run lookup failed or returned unverifiable evidence "
                    f"for candidate {candidate_sha[:12]}; awaiting verifiable CI."
                ),
                pr_number=number,
            )
            continue
        effective_merge_sha = merge_sha if ci_status == "success" else ""
        if is_merged and ci_status != "success" and unverified_candidates is not None:
            unverified_candidates.add(str(task["id"]))
        env = {
            "CANDIDATE_HEAD_SHA": head_sha,
            "CANDIDATE_CI_STATUS": ci_status,
            "CANDIDATE_BRANCH": str(observation.get("headRefName") or task.get("candidate_branch") or ""),
            "PR_URL": str(observation.get("url") or ""),
            "CI_RUN_URL": ci_run_url,
            "MERGE_SHA": effective_merge_sha,
        }
        if task.get("candidate_generation"):
            env["OBSERVED_CANDIDATE_GENERATION"] = task["candidate_generation"]
        if retry:
            if _retry_has_local_work(config, task, runtime_state) or _has_active_worker(runtime_state, task["id"]):
                continue
            env["OBSERVED_RETRY_SNAPSHOT"] = retry_snapshot
            env["CI_RUN_URL"] = recovery_url
        if blocked:
            env["OBSERVED_BLOCKED_CI"] = "1"
            recovered, recovery_url = candidate_ci_recovery_observation_succeeded(
                observation,
                require_dev_checks=_requires_dev_mandatory_checks(config, observation),
                excluded_run_ids=excluded_run_ids,
            )
            env["OBSERVED_CI_RECOVERY_SUCCESS"] = "1" if recovered else "0"
            if recovered:
                env["CI_RUN_URL"] = recovery_url
        # A fresh failure supersedes the previous URL even when it has no link.
        observed_fields = {
            "ci_sha": head_sha,
            "ci_status": ci_status,
        }
        if blocked:
            observed_fields["ci_recovery_generation"] = task["candidate_generation"] if recovered else ""
        for env_name, field in (("CANDIDATE_BRANCH", "candidate_branch"), ("PR_URL", "pr_url"),
                                ("CI_RUN_URL", "ci_run_url")):
            if env[env_name] or (field == "ci_run_url" and ci_status == "failure"):
                observed_fields[field] = env[env_name]
        if task.get("status") == "integrating" and effective_merge_sha:
            observed_fields["merge_sha"] = effective_merge_sha
        entry = task_bus_entry(bus_state, str(task["id"]))
        if ci_status == "running":
            unchanged_stall = _unchanged_ci_stall_reason(entry, task, observation, waiting_on)
            awaiting_review = (
                task.get("status") == "review"
                and str(task.get("reviewed_sha") or "").strip() != candidate_sha
            )
            running_stall = _running_stall_reason(
                observation, awaiting_review=awaiting_review, waiting_on=waiting_on,
            ) or unchanged_stall
        else:
            entry.pop("ci_unchanged", None)
            running_stall = None
        draft = entry.get("draft_after_ready")
        if (
            ci_status in {"queued", "running"} and observation.get("isDraft") is True
            and isinstance(draft, dict) and draft.get("key") == {
                "pr": number, "head_sha": head_sha, "candidate_generation": task.get("candidate_generation"),
            }
            and draft.get("polls") == MAX_GATE_RERUN_PROPAGATION_POLLS + 1
        ):
            running_stall = ("draft_after_ready", "PR is still a draft after full CI was triggered")
        base_message = f"GitHub reconciled candidate {candidate_sha[:12]} from PR #{number}."
        reconcile_message = (
            f"GitHub reconciled candidate {candidate_sha[:12]} from PR #{number}; "
            f"CI remains {ci_status}: {running_stall[1]}."
            if running_stall
            else base_message
        )
        if all(str(task.get(field) or "") == value for field, value in observed_fields.items()):
            if running_stall:
                _record_candidate_stall_reason(
                    config,
                    bus_state,
                    task,
                    code=running_stall[0],
                    message=reconcile_message,
                    pr_number=number,
                    threshold=1,
                )
            else:
                prev_stall = entry.get("candidate_stall_observation")
                merge_stall = isinstance(prev_stall, dict) and str(
                    prev_stall.get("code") or "").startswith(MERGE_STALL_CODE_PREFIX)
                if not merge_stall or task.get("status") != "integrating":
                    entry.pop("candidate_stall_observation", None)
                if (
                    isinstance(prev_stall, dict)
                    and not merge_stall
                    and prev_stall.get("noted")
                    and task.get("status") in {"review", "integrating"}
                    and str(task.get("next") or "").strip() != base_message
                ):
                    run_ai_status(config, "note", str(task["id"]), base_message, actor="Supervisor")
            continue
        # Every GitHub read that could legitimately differ per candidate (a
        # wrong branch, a stale/mismatched SHA, an unverified PR identity) is
        # already isolated above, before this point -- the board transaction
        # is only ever asked to record an observation this function has
        # already confirmed matches the handoff. A `GitHubBusError` surfacing
        # from here is therefore not a per-candidate read problem to isolate;
        # it is the native transaction itself rejecting (or failing to
        # commit) a write this function believed was valid, which must reach
        # the caller's top-level stop-and-backoff the same way any other
        # unexpected failure does -- not be swallowed and retried/merged this
        # same round (DEV-FIX-1992273A4B060926).
        run_ai_status(
            config,
            "reconcile-candidate",
            str(task["id"]),
            reconcile_message,
            actor="Supervisor",
            extra_env=env,
        )
        if ci_status == "failure":
            # This write sends the candidate to its owner, who then knows these.
            entry["ci_failures_known"] = sorted(failed_attempts)
        elif retry and (attempt := _last_owner_progress(runtime_state, task, indexed)):
            # The wait is over. It must not hide a later failure of this candidate.
            attempt.pop("redispatch_after", None)
        if running_stall:
            entry["candidate_stall_observation"] = {
                "candidate_sha": candidate_sha,
                "pr": number,
                "code": running_stall[0],
                "count": 1,
                "noted": True,
            }
        else:
            entry.pop("candidate_stall_observation", None)
        entry["review_pr"] = {
            "number": number,
            "url": observation.get("url"),
            "branch": observation.get("headRefName"),
            "head_sha": head_sha,
            "state": str(observation.get("state") or "").lower(),
        }
        changed = True
    return changed


# Known `gh pr merge --auto` refusals. The raw text can carry account or
# repository detail, so the card names only these fixed descriptions.
_MERGE_REJECTIONS = (
    ("clean status", "the PR was already mergeable when auto-merge was requested"),
    ("not allowed for this repository", "auto-merge is not allowed for this repository"),
    ("protected branch rules not configured", "the base branch has no protection rules"),
    ("not mergeable", "GitHub reports the PR as not mergeable"),
)


def _merge_rejection_reason(exc: Exception) -> str:
    text = str(exc).lower()
    known = next((reason for marker, reason in _MERGE_REJECTIONS if marker in text), "")
    error = classify_candidate_read_error(exc)
    return known or (error if error.startswith("github_http_") else "unrecognized reason, see the activity log")


def _auto_merge_state(observation: dict[str, Any]) -> str:
    """Return "on", "off" or "unknown" for the PR's own auto-merge request.

    `gh pr view` always reports the field and uses null for "off", so a
    missing or malformed value is not evidence that a request has lapsed.
    """
    value = observation.get("autoMergeRequest", "")
    if value is None:
        return "off"
    return "on" if isinstance(value, dict) and value.get("enabledAt") else "unknown"


def _missing_required_checks(config: dict[str, Any], repo: str, observation: dict[str, Any]) -> list[str]:
    """Describe each required check the PR's newest workflow runs do not pass.

    `latest_workflow_checks` keeps a draft checkpoint run apart from the full
    run of the same workflow. Here the two are compared, because a required
    check that passed only in the older one can leave auto-merge waiting while
    the candidate's CI reads as success.
    """
    payload = gh_json(["api", f"repos/{repo}/branches/{default_branch(config)}/protection/required_status_checks"])
    names = payload.get("contexts") if isinstance(payload, dict) else None
    if not isinstance(names, list) or not all(isinstance(name, str) for name in names):
        raise GitHubBusError("GitHub did not return the required status checks")
    checks, latest_runs = latest_workflow_checks(observation)
    contexts = {run["id"]: _workflow_context(run) for run in latest_runs}
    newest: dict[tuple[Any, ...], int] = {}
    for run in sorted(latest_runs, key=lambda run: (_parse_iso(run["created_at"]), run["id"])):
        newest[contexts[run["id"]]] = run["id"]
    missing = []
    for name in names:
        label = _plain_check_name(name) or "a required check"
        rows = [(row, action_run_id(row)) for row in checks if (row.get("name") or row.get("context")) == name]
        current = [row for row, run_id in rows if run_id not in contexts or newest[contexts[run_id]] == run_id]
        if not rows:
            missing.append(f"{label} is not reported by the newest workflow runs")
        elif not current:
            older = rows[0][1]
            missing.append(
                f"{label} is reported by run {older} but not by run {newest[contexts[older]]}, "
                "the newest run of that workflow"
            )
        missing.extend(
            _describe_waiting_ci(row) for row in current
            if (
                str(row.get("conclusion") or row.get("state") or "").upper() != "SUCCESS"
                or (row.get("status") is not None and str(row.get("status") or "").upper() != "COMPLETED")
            )
        )
    return missing


def _defer_candidate_merge(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    task: dict[str, Any],
    pr_number: int | None,
    code: str,
    message: str,
    *,
    log_type: str = "candidate_auto_merge_deferred",
    log_message: str = "",
    threshold: int = CANDIDATE_STALL_REASON_THRESHOLD,
) -> None:
    """Explain an unmerged candidate once per distinct reason, in the activity
    log at once and on the card after `threshold` rounds in a row."""
    code = MERGE_STALL_CODE_PREFIX + code
    previous = task_bus_entry(bus_state, str(task["id"])).get("candidate_stall_observation") or {}
    if any(previous.get(field) != value for field, value in (
            ("candidate_sha", task["candidate_sha"]), ("pr", pr_number), ("code", code))):
        event = {"type": log_type, "task_id": task["id"], "message": log_message or message}
        if pr_number:
            event["github_pr"] = pr_number
        write_activity_log(config, event)
    _record_candidate_stall_reason(
        config, bus_state, task, code=code, message=message, pr_number=pr_number, threshold=threshold)


def request_candidate_auto_merge(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    status: dict[str, Any],
    repo: str,
    *,
    unverified_candidates: set[str] | None = None,
    observations: dict[str, dict[str, Any]] | None = None,
) -> bool:
    """Request each approved, green candidate's merge and follow it until GitHub
    merges the PR.

    A candidate that stays unmerged gets its reason on the card. A request
    GitHub has dropped is sent once more, after every gate has passed again.

    `unverified_candidates`: task ids whose GitHub read was isolated to a
    single-candidate failure earlier this same sync cycle (DEV-FIX-1992273A4B060926).
    Their `ci_sha`/`ci_status` fields may be an unverified, stale green light
    from a previous round -- never request a merge for them this round.

    `observations`: this cycle's reconciliation reads. They are enough to
    follow a merge already requested; sending a request always reads afresh."""
    settings = (config.get("github_bus", {}) or {}).get("auto_merge", {}) or {}
    if not settings.get("enabled", False):
        return False
    changed = False
    for task in status.get("tasks", []):
        if task.get("status") != "integrating":
            continue
        if unverified_candidates and str(task.get("id")) in unverified_candidates:
            continue
        candidate_sha = str(task.get("candidate_sha") or "")
        if not candidate_sha or task.get("reviewed_sha") != candidate_sha:
            continue
        if task.get("ci_sha") != candidate_sha or task.get("ci_status") != "success":
            continue

        def defer(code: str, message: str, **options: Any) -> None:
            _defer_candidate_merge(config, bus_state, task, number, code, message, **options)

        number = None
        try:
            number = candidate_pr_for_task(config, bus_state, repo, task)
        except GitHubBusOffline:
            raise
        except GitHubBusError as exc:
            error = classify_candidate_read_error(exc)
            defer(f"pr_lookup:{error}", f"Cannot resolve candidate PR: {error}")
            continue
        if not number:
            continue
        entry = task_bus_entry(bus_state, str(task["id"]))
        requested = entry.get("auto_merge_candidate_sha") == candidate_sha
        observation = (observations or {}).get(str(task["id"]))
        auto_merge = _auto_merge_state(observation) if observation else "off"
        if auto_merge == "off" or (auto_merge == "unknown" and not requested):
            try:
                observation = candidate_pr_observation(repo, number)
            except GitHubBusOffline:
                raise
            except GitHubBusError as exc:
                error = classify_candidate_read_error(exc)
                defer(f"pr_read:{error}", f"Cannot verify PR head: {error}")
                continue
            auto_merge = _auto_merge_state(observation)
        if str(observation.get("state") or "").upper() != "OPEN":
            # Only a still-OPEN PR is a candidate for *requesting* a merge.
            # A PR already MERGED or CLOSED must be reconciled through
            # `reconcile_candidate_lifecycle`'s own strict MERGED/oid check,
            # not treated as a green light to ask GitHub to merge it again --
            # that let a MERGED observation with a malformed `mergeCommit.oid`
            # still pass the live-CI check below and request a redundant
            # merge, recording `auto_merge_candidate_sha` for evidence this
            # function never actually verified (DEV-FIX-1992273A4B060926).
            defer("pr_not_open", f"PR #{number} is no longer open; not requesting another merge.")
            continue
        if observation.get("isDraft") is not False:
            # A merge must only be requested once the PR's draft flag is
            # verified exactly boolean False. A still-True draft (even after
            # a failed `pr ready` elsewhere this cycle), a missing key, or a
            # non-boolean value is not evidence it is ready -- requesting
            # `--auto --squash` anyway and recording `auto_merge_candidate_sha`
            # would still claim merge-readiness evidence this function never
            # actually confirmed (DEV-FIX-1992273A4B060926 F1).
            defer("draft", f"PR #{number} draft status is not confirmed false; not requesting another merge.")
            continue
        task_branch = str(task.get("candidate_branch") or "").strip()
        head_matches = str(observation.get("headRefOid") or "") == candidate_sha
        # `candidate_pr_observation` always requests `headRefName` and an
        # OPEN PR always reports it, so a missing key here is itself a
        # malformed read -- not evidence this observation has "no opinion"
        # on the branch to exempt from the check.
        branch_matches = not task_branch or str(observation.get("headRefName") or "") == task_branch
        if not head_matches or not branch_matches:
            # A same-SHA PR on a different branch than the reviewed
            # candidate's own `candidate_branch` is not the reviewed
            # candidate -- requesting a merge for it, or recording its oid as
            # `auto_merge_candidate_sha`, would act on the wrong PR entirely
            # (DEV-FIX-1992273A4B060926).
            defer("head_mismatch", (
                f"PR #{number} head/branch no longer matches reviewed candidate "
                f"{candidate_sha[:12]} on {task_branch or '-'}; awaiting a fresh handoff."
            ))
            continue
        if not _observation_base_matches(config, observation):
            expected_base = _expected_base_branch(config)
            defer("base_mismatch", (
                f"PR #{number} base branch no longer matches expected target branch "
                f"{expected_base}; not requesting merge."
            ))
            continue
        # The board's cached `ci_status` can be stale: it may have been set by
        # an earlier reconciliation pass this same cycle, before CI finished
        # re-running on this same head and came back failing. The head match
        # above only proves the PR has not moved; it says nothing about
        # whether that head is still green right now (DEV-FIX-1992273A4B060926).
        live_ci_status, _ = candidate_ci_status(
            observation, require_dev_checks=_requires_dev_mandatory_checks(config, observation),
            excluded_run_ids=_excluded_pre_trigger_run_ids(
                bus_state, task, observation, config=config, status=status, repo=repo,
            ),
        )
        if live_ci_status != "success":
            defer(f"live_ci:{live_ci_status}", (
                f"PR #{number} head {candidate_sha[:12]} no longer reports success "
                f"CI ({live_ci_status}); not trusting this cycle's cached CI status."
            ))
            continue
        if auto_merge == "on":
            try:
                missing = _missing_required_checks(config, repo, observation)
            except GitHubBusOffline:
                raise
            except GitHubBusError as exc:
                missing = [f"the required checks could not be read ({classify_candidate_read_error(exc)})"]
            state = str(observation.get("mergeStateStatus") or "")
            defer("waiting:" + "|".join(missing), (
                f"Auto-merge is on for candidate {candidate_sha[:12]}, but GitHub has not merged PR #{number} "
                f"(merge state {state if re.fullmatch('[A-Z_]{1,30}', state) else 'unknown'}): "
                f"{'; '.join(missing) or 'no required check is missing, so the cause is not a status check'}."
            ))
            continue
        if requested and auto_merge == "unknown":
            # A read without the field at all says nothing about the request.
            if "autoMergeRequest" in observation:
                defer("auto_merge_unknown", (
                    f"Merge of candidate {candidate_sha[:12]} was requested, but PR #{number} does not report "
                    "whether auto-merge is still on; not requesting it again."
                ))
            continue
        # Reviewed evidence for one handoff earns one repeated request. If that
        # is dropped too, something outside this gate keeps turning it off.
        repeat = {"candidate_sha": candidate_sha, "candidate_generation": task.get("candidate_generation")}
        if requested and entry.get("auto_merge_repeated") == repeat:
            defer("auto_merge_dropped", (
                f"Auto-merge for candidate {candidate_sha[:12]} was turned off again on PR #{number} after one "
                "repeated request; not requesting it again. Check who or what turns it off, then hand off again."
            ))
            continue
        # Everything above establishes that the candidate was green on its own
        # head. This asks the question those gates cannot: is it still green on
        # top of the dev it is about to land on?
        integrates, detail = integrates_cleanly_with_dev(config, candidate_sha)
        if not integrates:
            # The rest of `detail` is raw test output and stays in the log.
            summary = detail.splitlines()[0].rstrip(":") if detail else "no detail"
            defer(
                f"premerge:{summary}",
                f"Pre-merge check blocks candidate {candidate_sha[:12]} on PR #{number}: {trim_text(summary, 200)}.",
                log_type="candidate_premerge_check_failed",
                log_message=trim_text(detail, 600),
                threshold=1,
            )
            continue
        try:
            run_gh(["pr", "merge", str(number), "--repo", repo, "--auto", "--squash"])
        except GitHubBusOffline:
            # A global outage while requesting the merge is not this
            # candidate's problem to isolate; let the caller back off.
            raise
        except GitHubBusError as exc:
            reason = _merge_rejection_reason(exc)
            defer(
                f"rejected:{reason}",
                f"GitHub refused the merge request for candidate {candidate_sha[:12]} on PR #{number}: {reason}.",
                log_message=trim_text(str(exc), 600),
            )
            continue
        entry["auto_merge_candidate_sha"] = candidate_sha
        if requested:
            entry["auto_merge_repeated"] = repeat
        message = f"Requested auto-merge for reviewed, same-SHA candidate {candidate_sha[:12]}."
        write_activity_log(
            config,
            {
                "type": "candidate_auto_merge_requested",
                "task_id": task.get("id"),
                "message": message,
                "github_pr": number,
            },
        )
        stall = entry.pop("candidate_stall_observation", None)
        if isinstance(stall, dict) and stall.get("noted"):
            # The card still shows the reason this request has just resolved.
            run_ai_status(config, "note", str(task["id"]), message, actor="Supervisor")
        changed = True
    return changed


def post_issue_comment(repo: str, issue_number: int, body: str) -> None:
    run_gh(["issue", "comment", str(issue_number), "--repo", repo, "--body", body])


def allowed_logins(config: dict[str, Any], task: dict[str, Any] | None = None) -> set[str]:
    mapping = (config.get("github_bus", {}) or {}).get("reviewers", {}) or {}
    values: set[str] = set()
    for handles in mapping.values():
        for handle in handles or []:
            values.add(handle)
    if task:
        for handle in mapping.get(task.get("reviewer"), []) or []:
            values.add(handle)
    return values


def comment_key(kind: str, item_id: int | str) -> str:
    return f"{kind}:{item_id}"


def resolve_task(
    status: dict[str, Any],
    task_id: str | None,
    fallback_task: dict[str, Any] | None = None,
) -> tuple[str | None, dict[str, Any] | None]:
    if task_id:
        normalized = task_id.strip()
        for item in status.get("tasks", []):
            if str(item.get("id")) == normalized:
                return str(item.get("id")), item
        lowered = normalized.lower()
        for item in status.get("tasks", []):
            if str(item.get("id") or "").lower() == lowered:
                return str(item.get("id")), item
    if fallback_task:
        return str(fallback_task.get("id")), fallback_task
    return task_id, None


def apply_bus_command(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    status: dict[str, Any],
    repo: str,
    command: GitHubCommand,
    actor: str,
    *,
    task: dict[str, Any] | None = None,
    issue_number: int | None = None,
) -> tuple[bool, str]:
    task_id, target_task = resolve_task(status, command.target or (task or {}).get("id"), fallback_task=task)
    changed = False
    reply = ""
    owner = str((target_task or task or {}).get("owner") or "").strip() or None
    reviewer = str((target_task or task or {}).get("reviewer") or "").strip() or None

    if command.verb == "approve" and target_task:
        if target_task.get("status") == "review":
            run_ai_status(
                config,
                "approve",
                task_id,
                f"GitHub approval bus approved via {'issue #' + str(issue_number) if issue_number else 'relay/webhook'} by @{actor}.",
                actor=reviewer,
                extra_env={"REVIEWED_SHA": str(target_task.get("candidate_sha") or "")},
            )
        else:
            run_ai_status(
                config,
                "reopen",
                task_id,
                f"GitHub approval bus approved via {'issue #' + str(issue_number) if issue_number else 'relay/webhook'} by @{actor}; resuming work.",
                actor=owner or reviewer,
            )
        reply = f"Applied `/approve` to `{task_id}`."
        changed = True
    elif command.verb == "deny" and target_task:
        if target_task.get("status") == "review":
            run_ai_status(
                config,
                "reopen",
                task_id,
                f"GitHub approval bus denied via {'issue #' + str(issue_number) if issue_number else 'relay/webhook'} by @{actor}; returning to implementation.",
                actor=reviewer or owner,
            )
        else:
            run_ai_status(
                config,
                "note",
                task_id,
                f"GitHub approval bus denial noted via {'issue #' + str(issue_number) if issue_number else 'relay/webhook'} by @{actor}.",
                actor=owner or reviewer,
            )
        reply = f"Recorded `/deny` for `{task_id}`."
        changed = True
    elif command.verb == "retry" and target_task:
        run_ai_status(
            config,
            "reopen",
            task_id,
            f"GitHub retry requested via {'issue #' + str(issue_number) if issue_number else 'relay/webhook'} by @{actor}.",
            actor=owner or reviewer,
        )
        queue_resume_for_task(config, target_task)
        reply = f"Queued retry for `{task_id}`."
        changed = True
    elif command.verb == "resume" and command.target:
        changed = queue_resume_for_agent(config, status, command.target)
        reply = f"Queued resume for `{command.target}`." if changed else f"No resumable task found for `{command.target}`."
    elif command.verb == "recheck" and target_task:
        entry = task_bus_entry(bus_state, task_id)
        entry["last_issue_hash"] = None
        entry["last_review_hash"] = None
        reply = f"Cleared cached GitHub sync hashes for `{task_id}`; it will be re-synced on the next poll."
        changed = True
    elif command.verb == "status":
        reply = task_summary_line(target_task or task or {"id": task_id or "-", "status": "unknown", "owner": "-", "reviewer": "-", "next": "-"})
    else:
        reply = f"Unsupported or incomplete command `{command.raw}`."

    if changed:
        write_activity_log(
            config,
            {
                "type": "github_issue_command_applied" if issue_number else "github_remote_command_applied",
                "task_id": task_id if target_task else (task or {}).get("id"),
                "message": f"Applied GitHub command `{command.raw}` from @{actor}.",
                "github_issue": issue_number,
            },
        )
    return changed, reply


def process_issue_command(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    status: dict[str, Any],
    repo: str,
    issue_number: int,
    task: dict[str, Any],
    command: GitHubCommand,
    actor: str,
    *,
    processed_key: str,
) -> bool:
    changed, reply_text = apply_bus_command(
        config,
        bus_state,
        status,
        repo,
        command,
        actor,
        task=task,
        issue_number=issue_number,
    )
    # The board command has completed even if GitHub cannot receive its reply.
    bus_state.setdefault("processed_comment_ids", []).append(processed_key)
    reply = f"{COMMENT_MARKER}\n{reply_text}"

    if reply:
        post_issue_comment(repo, issue_number, reply)
    return changed


def task_summary_line(task: dict[str, Any]) -> str:
    return (
        f"Task `{task.get('id')}` is `{task.get('status')}`; "
        f"owner=`{task.get('owner')}`, reviewer=`{task.get('reviewer')}`, next={trim_text(task.get('next') or '-', 120)}"
    )


def queue_resume_for_task(config: dict[str, Any], task: dict[str, Any]) -> bool:
    target_agent = task.get("owner")
    if not target_agent:
        return False
    event = {
        "key": f"github-resume:{task['id']}:{target_agent}:{utc_now()}",
        "task_id": task.get("id"),
        "target_agent": target_agent,
        "reason": "github_retry",
        "task": {
            "id": task.get("id"),
            "artifacts": task.get("artifacts") or [],
            "next": task.get("next"),
        },
    }
    message = render_wakeup_message(config, event, target_agent)
    payload = {
        "event_id": f"github-{task['id']}-{_iso_now_dt().strftime('%Y%m%dT%H%M%SZ')}",
        "created_at": utc_now(),
        "event_key": event["key"],
        "task_id": task.get("id"),
        "target_agent": agent_config_for(config, target_agent)["id"],
        "target_display_name": target_agent,
        "provider": agent_config_for(config, target_agent).get("provider", target_agent),
        "reason": "github_retry",
        "message": message,
        "context_files": [relpath(path) for path in selected_shared_files(config)],
        "target_files": task.get("artifacts") or [],
        "metadata": {"task": {"id": task.get("id")}},
    }
    enqueue_event(config, payload)
    write_activity_log(
        config,
        {
            "type": "github_resume_queued",
            "task_id": task.get("id"),
            "target_agent": target_agent,
            "message": "Queued resume wake-up from GitHub approval bus.",
            "queue_event_id": payload["event_id"],
        },
    )
    return True


def queue_resume_for_agent(config: dict[str, Any], status: dict[str, Any], agent_name: str) -> bool:
    target = agent_name.strip().title()
    candidates = [
        task
        for task in status.get("tasks", [])
        if task.get("owner") == target and task.get("status") in {"todo", "in_progress", "review", "blocked"}
    ]
    if not candidates:
        return False
    prioritized = sorted(candidates, key=lambda task: (task.get("status") != "in_progress", task.get("last_update") or ""), reverse=False)
    return queue_resume_for_task(config, prioritized[0])


# A PR review can only move a task that is still inside the candidate
# lifecycle: approve needs `review`, reopen and notes act on a live candidate.
# Polling every PR the bus has ever tracked meant one serial `gh api
# .../pulls/<n>/reviews` per board task -- 147 of them for done tasks alone on
# 2026-09-22, ~2s each, inside the supervisor tick. That was the 104s stall the
# loop showed every poll interval, with nothing to act on at the end of it.
REVIEW_POLL_STATUSES = frozenset({"review", "integrating", "acceptance"})


COMMENT_POLL_SINCE_MARGIN = timedelta(minutes=10)


def comment_poll_since(bus_state: dict[str, Any]) -> str | None:
    """Return the comment-specific watermark with a margin for overlap."""
    last = _parse_iso(bus_state.get("last_issue_comments_sync_at", bus_state.get("last_sync_at")))
    if last is None:
        return None
    return (last - COMMENT_POLL_SINCE_MARGIN).strftime("%Y-%m-%dT%H:%M:%SZ")


def poll_issue_comments(config: dict[str, Any], bus_state: dict[str, Any], status: dict[str, Any], repo: str) -> bool:
    changed = False
    seen = set(bus_state.get("processed_comment_ids", []))
    poll_started_at = utc_now()
    bus_state.setdefault("last_issue_comments_sync_at", bus_state.get("last_sync_at"))
    since = comment_poll_since(bus_state)
    entries = bus_state.get("tasks") or {}
    targets = []
    for task in status.get("tasks", []):
        # A done task's issue thread is history.
        if str(task.get("status") or "").lower() == "done":
            continue
        issue_ref = (entries.get(task["id"]) or {}).get("ops_issue") or {}
        if number := issue_ref.get("number"):
            targets.append((task, str(number)))

    comments_by_issue: dict[str, list[dict[str, Any]]] = {number: [] for _, number in targets}
    if since and targets:
        # GitHub returns all issue/PR comments for the window, in comment-ID
        # order. Group them by tracked issue, preserving per-issue order.
        pages = gh_json([
            "api", "--paginate", "--slurp",
            f"repos/{repo}/issues/comments?per_page=100&since={since}",
        ])
        if not isinstance(pages, list) or not all(isinstance(page, list) for page in pages):
            raise GitHubBusError("Repository issue comment response was not paginated JSON.")
        issue_prefix = f"/repos/{repo.casefold()}"
        for page in pages:
            for comment in page:
                repo_url, _, number = (comment.get("issue_url") or "").casefold().rpartition("/issues/")
                if repo_url.endswith(issue_prefix) and number in comments_by_issue:
                    comments_by_issue[number].append(comment)

    for task, number in targets:
        if since:
            comments = comments_by_issue[number]
        else:
            comments = gh_json(["api", f"repos/{repo}/issues/{number}/comments?per_page=100"])
        if not isinstance(comments, list):
            continue
        allowed = allowed_logins(config, task)
        for comment in comments:
            comment_id = comment.get("id")
            if comment_id is None:
                continue
            key = comment_key("issue", comment_id)
            if key in seen:
                continue
            body = comment.get("body") or ""
            if COMMENT_MARKER in body:
                seen.add(key)
                continue
            actor = ((comment.get("user") or {}).get("login") or "").strip()
            if allowed and actor not in allowed:
                seen.add(key)
                continue
            command = parse_command(body)
            if not command:
                seen.add(key)
                continue
            process_issue_command(
                config, bus_state, status, repo, int(number), task, command, actor,
                processed_key=key,
            )
            seen.add(key)
            changed = True
    bus_state["processed_comment_ids"] = list(seen)
    bus_state["last_issue_comments_sync_at"] = poll_started_at
    return changed


def _review_entry_is_well_formed(review: Any) -> bool:
    """A review entry this module can safely act on or safely ignore.

    `id` is required and must be an actual integer: GitHub's review `id` is
    always an int. Before this check, anything merely non-`None` passed --
    a string shaped like an email address was then written into the
    `github_pr_review_state_unrecognized`/commit-mismatch diagnostics
    verbatim, and a non-hashable value like `{}` was still used as the
    de-duplication key and, on a matching-commit `APPROVED` state, could
    sign off and request a merge for the candidate on data this module
    never actually confirmed identifies a real review
    (DEV-FIX-1992273A4B060926 F3). `user`, when present, must be a dict so
    `.get("login")` below cannot raise AttributeError on a malformed entry.
    `login`, `state` and `body`, when present, must each be a string: a
    non-string `login` reached `.strip()` below and a non-string `body`
    reached `trim_text()`'s `re.sub()`, both raising uncaught
    `AttributeError`/`TypeError` that escaped this module's per-candidate
    isolation and aborted every remaining candidate's review poll in the
    same round (DEV-FIX-1992273A4B060926).
    """
    if not isinstance(review, dict):
        return False
    review_id = review.get("id")
    if not isinstance(review_id, int) or isinstance(review_id, bool):
        return False
    user = review.get("user")
    if user is not None:
        if not isinstance(user, dict):
            return False
        login = user.get("login")
        if login is not None and not isinstance(login, str):
            return False
    state = review.get("state")
    if state is not None and not isinstance(state, str):
        return False
    body = review.get("body")
    return body is None or isinstance(body, str)


def poll_pr_reviews(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    status: dict[str, Any],
    repo: str,
    *,
    unverified_candidates: set[str] | None = None,
    approved_tasks: list[str] | None = None,
    reopened_tasks: list[tuple[dict[str, Any], int]] | None = None,
) -> bool:
    """`unverified_candidates`: see `reconcile_candidate_lifecycle`. A PR whose
    reviews could not be fetched this cycle is not confirmed clean either, so
    the later auto-merge pass must not trust this round's board fields for it
    (DEV-FIX-1992273A4B060926)."""
    changed = False
    seen = set(bus_state.get("processed_review_ids", []))
    for task in status.get("tasks", []):
        if str(task.get("status") or "").lower() not in REVIEW_POLL_STATUSES:
            continue
        if unverified_candidates is not None and str(task.get("id")) in unverified_candidates:
            # An earlier reconciliation pass this same cycle could not
            # confirm this candidate's PR identity (e.g. its `pr view` read
            # was malformed, or its cached number no longer matched GitHub's
            # observed branch/head). The board's cached `review_pr` number
            # is exactly the value that reconciliation just failed to
            # confirm -- querying its reviews and acting on them (approve/
            # reopen) here would trust that same unconfirmed identity a
            # second time in the same round, instead of leaving this
            # candidate's reviews genuinely unchecked until identity is
            # reconfirmed (DEV-FIX-1992273A4B060926).
            continue
        entry = (bus_state.get("tasks", {}) or {}).get(task["id"]) or {}
        pr_ref = entry.get("review_pr") or {}
        number = pr_ref.get("number")
        if not number:
            # This candidate's PR identity has not been resolved yet this
            # round (e.g. a transient gap earlier this cycle, or a just-
            # discarded bad cache). Its reviews genuinely were not checked
            # this round -- if a later reconciliation pass this same cycle
            # resolves the number and the board's cached CI fields happen
            # to already read green, the auto-merge pass must not treat
            # that as "reviews were clean this round" and merge on a
            # review check that never actually ran (DEV-FIX-1992273A4B060926).
            if unverified_candidates is not None:
                unverified_candidates.add(str(task.get("id")))
            continue
        try:
            reviews = gh_json(["api", f"repos/{repo}/pulls/{number}/reviews?per_page=100"])
        except GitHubBusOffline:
            raise
        except GitHubBusError as exc:
            if unverified_candidates is not None:
                unverified_candidates.add(str(task.get("id")))
            write_activity_log(
                config,
                {
                    "type": "github_pr_reviews_sync_deferred",
                    "task_id": task.get("id"),
                    "message": f"Cannot fetch PR reviews: {classify_candidate_read_error(exc)}",
                    "github_pr": number,
                },
            )
            continue
        if not isinstance(reviews, list) or any(not _review_entry_is_well_formed(review) for review in reviews):
            # `gh` exited 0 but returned a shape that is not a valid reviews
            # list (e.g. `null`/`{}`, or a list with a malformed entry). This
            # is not "no reviews yet" -- it is an unverified read that must
            # not let the next stage trust this round's cached board fields
            # (DEV-FIX-1992273A4B060926). A review missing `id` was
            # previously just skipped below with the read otherwise treated
            # as clean -- a CHANGES_REQUESTED review silently dropped for a
            # bad `id` let auto-merge see no objection this round. A `user`
            # that isn't a dict used to raise AttributeError on
            # `.get("login")` below, which isn't a GitHubBusError: it
            # escaped this function's per-candidate isolation and skipped
            # every later task's review poll in the same round, too.
            if unverified_candidates is not None:
                unverified_candidates.add(str(task.get("id")))
            write_activity_log(
                config,
                {
                    "type": "github_pr_reviews_sync_deferred",
                    "task_id": task.get("id"),
                    "message": "Cannot fetch PR reviews: malformed_response",
                    "github_pr": number,
                },
            )
            continue
        allowed = allowed_logins(config, task)
        candidate_sha = str(task.get("candidate_sha") or "")
        for review in reviews:
            review_id = review.get("id")
            if review_id is None:
                continue
            key = comment_key("review", review_id)
            if key in seen:
                continue
            actor = ((review.get("user") or {}).get("login") or "").strip()
            if not actor:
                # An empty/unresolvable login (e.g. `user: {}`) is not the
                # same thing as a real, identified non-reviewer account --
                # permanently deduping it here would mean that if GitHub
                # later resolves the SAME review id to an allowed reviewer's
                # login, it is silently skipped forever instead of acted on
                # (DEV-FIX-1992273A4B060926). Leave it unprocessed and retry
                # next round; don't trust this round's cached fields either.
                if unverified_candidates is not None:
                    unverified_candidates.add(str(task.get("id")))
                write_activity_log(
                    config,
                    {
                        "type": "github_pr_review_actor_unresolved",
                        "task_id": task["id"],
                        "message": f"PR #{number} review {review_id} has no resolvable reviewer login; leaving unprocessed.",
                        "github_pr": number,
                    },
                )
                continue
            if allowed and actor not in allowed:
                seen.add(key)
                continue
            state_value = str(review.get("state") or "").upper()
            body = trim_text(review.get("body"), 240)
            review_sha = review.get("commit_id")
            review_sha = review_sha.strip() if isinstance(review_sha, str) else ""
            if review_sha and review_sha != candidate_sha:
                if not re.fullmatch(r"[0-9a-f]{40}", review_sha):
                    # A `commit_id` that is present but not a well-formed
                    # 40-hex SHA carries no real commit identity -- it is
                    # genuinely ambiguous, exactly like a missing commit_id
                    # below, never a *definite* other commit. Treating it as
                    # settled history (the branch below) previously let a
                    # real CHANGES_REQUESTED silently drop as permanently
                    # moot on malformed data, clearing the way for
                    # auto-merge to treat the candidate as clean
                    # (DEV-FIX-1992273A4B060926). Don't submit an
                    # inapplicable transaction, and don't dedupe it away --
                    # retry once GitHub reports a well-formed `commit_id`.
                    if unverified_candidates is not None:
                        unverified_candidates.add(str(task.get("id")))
                    write_activity_log(
                        config,
                        {
                            "type": "github_pr_review_commit_mismatch",
                            "task_id": task["id"],
                            "message": f"PR #{number} review {review_id} commit does not match the current candidate; not acting on it.",
                            "github_pr": number,
                        },
                    )
                    continue
                # A well-formed `commit_id` naming a definite, present
                # commit other than the current candidate is not applicable
                # to it right now -- but it is not necessarily permanently
                # moot either: a later handoff can promote this exact same
                # commit to be the new candidate_sha (e.g. the owner pushed
                # it before an out-of-band handoff, or it becomes the next
                # generation's SHA). Permanently deduping by `review_id`
                # alone here discarded that generation's legitimate signoff
                # the moment `candidate_sha` caught up to it, because this
                # same key was already marked `seen` while an earlier
                # candidate held the branch (DEV-FIX-1992273A4B060926).
                # Leave it unprocessed and don't dedupe; only act on it (and
                # dedupe) once it genuinely matches the current candidate,
                # below. This applies regardless of `state_value`
                # (APPROVED/CHANGES_REQUESTED/DISMISSED/anything else): none
                # of them are applicable to a different commit.
                write_activity_log(
                    config,
                    {
                        "type": "github_pr_review_commit_mismatch",
                        "task_id": task["id"],
                        "message": f"PR #{number} review {review_id} commit does not match the current candidate; not acting on it.",
                        "github_pr": number,
                    },
                )
                continue
            if state_value in {"APPROVED", "CHANGES_REQUESTED"} and not review_sha and candidate_sha:
                # A missing `commit_id` must never be silently backfilled
                # with the current `candidate_sha` -- that would fabricate a
                # signoff/objection GitHub never actually attached to any
                # commit. Unlike a definite other-commit mismatch above,
                # this is genuinely ambiguous: don't submit an inapplicable
                # transaction, and don't dedupe it away -- leave the
                # existing signoff/state untouched and retry once GitHub
                # reports a `commit_id` (DEV-FIX-1992273A4B060926).
                if unverified_candidates is not None:
                    unverified_candidates.add(str(task.get("id")))
                write_activity_log(
                    config,
                    {
                        "type": "github_pr_review_commit_mismatch",
                        "task_id": task["id"],
                        "message": f"PR #{number} review {review_id} commit does not match the current candidate; not acting on it.",
                        "github_pr": number,
                    },
                )
                continue
            if state_value == "APPROVED":
                if task.get("status") != "review":
                    # Approval only applies while the task is awaiting
                    # review. A duplicate/late APPROVED for a task already
                    # `integrating` (or moved on) on the same commit is not
                    # new information -- resubmitting it would just have the
                    # native transaction reject it as inapplicable, which is
                    # not this round's global outage to back off from
                    # (DEV-FIX-1992273A4B060926).
                    seen.add(key)
                    continue
                run_ai_status(
                    config,
                    "approve",
                    task["id"],
                    f"GitHub PR approved via PR #{number} by @{actor}.",
                    actor=str(task.get("reviewer") or "").strip() or None,
                    extra_env={"REVIEWED_SHA": review_sha},
                )
                write_activity_log(config, {"type": "github_candidate_approved", "task_id": task["id"], "message": f"PR #{number} approved by @{actor}.", "github_pr": number})
                if approved_tasks is not None:
                    approved_tasks.append(str(task["id"]))
                changed = True
                # A second review in this SAME batch (e.g. a duplicate
                # APPROVED from another account) must be checked against
                # what this transaction just actually did, not the stale
                # snapshot taken before this loop started -- otherwise the
                # next iteration's `task.get("status") != "review"` check
                # above still reads "review" and resubmits an approve the
                # native command now rejects as inapplicable, which
                # escapes uncaught and aborts the whole round instead of
                # being a harmless no-op (DEV-FIX-1992273A4B060926). This
                # mirrors exactly what `command_approve` itself just did,
                # without re-reading the board from disk.
                task = {**task, "status": "integrating", "reviewed_sha": review_sha}
            elif state_value == "CHANGES_REQUESTED":
                if str(task.get("status") or "").lower() not in REVIEW_POLL_STATUSES:
                    # Already reopened (or otherwise moved on) earlier in
                    # this same batch; a second CHANGES_REQUESTED for the
                    # same task is not new information -- resubmitting it
                    # would just have the native transaction reject it as
                    # inapplicable (DEV-FIX-1992273A4B060926).
                    seen.add(key)
                    continue
                detail = f"GitHub PR requested changes via PR #{number} by @{actor}."
                if body:
                    detail += f" {body}"
                run_ai_status(
                    config,
                    "reopen",
                    task["id"],
                    detail,
                    actor=str(task.get("reviewer") or task.get("owner") or "").strip() or None,
                    extra_env={"REVIEWED_SHA": review_sha},
                )
                write_activity_log(config, {"type": "github_review_changes_requested", "task_id": task["id"], "message": detail, "github_pr": number})
                task_bus_entry(bus_state, str(task["id"]))["pr_is_draft"] = False
                if reopened_tasks is not None:
                    reopened_tasks.append((task, int(number)))
                changed = True
                # Same reasoning as the APPROVED branch above: mirror
                # `command_reopen`'s own transition locally so a second
                # CHANGES_REQUESTED later in this batch is gated correctly
                # (DEV-FIX-1992273A4B060926).
                task = {**task, "status": "in_progress"}
            elif state_value == "COMMENTED":
                note = f"GitHub PR comment via PR #{number} by @{actor}."
                if body:
                    note += f" {body}"
                run_ai_status(
                    config,
                    "note",
                    task["id"],
                    note,
                    actor=str(task.get("reviewer") or task.get("owner") or "").strip() or None,
                )
                changed = True
            else:
                # An unrecognized or missing `state` (e.g. `PENDING`,
                # `DISMISSED`, or a future GitHub review state this module
                # does not act on) is not equivalent to "nothing to do" --
                # marking this id processed here would permanently dedupe
                # away a later poll where GitHub resolves the SAME review id
                # to `CHANGES_REQUESTED`/`APPROVED`, leaving the candidate
                # stuck with no signoff and no way to ever see that review
                # again (DEV-FIX-1992273A4B060926). Leave it unprocessed so
                # the next poll re-evaluates it, and don't let auto-merge
                # trust this round's cached fields for the task either.
                if unverified_candidates is not None:
                    unverified_candidates.add(str(task.get("id")))
                write_activity_log(
                    config,
                    {
                        "type": "github_pr_review_state_unrecognized",
                        "task_id": task["id"],
                        # The raw `state` text is GitHub/external input and
                        # must not be written to the log verbatim; the type
                        # above plus the PR/review id already locate this
                        # event without it (DEV-FIX-1992273A4B060926 F3).
                        "message": f"PR #{number} review {review_id} has an unrecognized state; leaving unprocessed.",
                        "github_pr": number,
                    },
                )
                continue
            seen.add(key)
    bus_state["processed_review_ids"] = list(seen)
    return changed


def sync_outbound(
    config: dict[str, Any],
    bus_state: dict[str, Any],
    status: dict[str, Any],
    runtime_state: dict[str, Any],
    repo: str,
    *,
    unverified_candidates: set[str] | None = None,
) -> bool:
    """`unverified_candidates`: see `reconcile_candidate_lifecycle`. A PR edit/
    ready write that fails here (e.g. `pr ready` rejected with HTTP 422 while
    genuinely still a draft) leaves no cache update behind, but the later
    reconciliation/review/auto-merge passes this same cycle each take their
    own fresh `candidate_pr_observation` read independently -- that read can
    legitimately disagree with the failed write (GitHub lagging, a retry
    racing this one, etc). Trusting that later read as proof the write's
    failure no longer matters let a round whose own `pr ready` call this
    task just failed still request `pr merge --auto --squash` for it
    (DEV-FIX-1992273A4B060926 F1). Marking the task unverified instead defers
    the merge decision to the next ordinary round, once a read is not
    following this round's own failed write."""
    changed = False
    blocked_tasks = {task.get("id"): task for task in status.get("tasks", []) if task.get("status") == "blocked"}
    candidate_tasks = [
        task for task in status.get("tasks", []) if task.get("status") in {"review", "integrating"}
    ]

    blocker_by_task = {item.get("task_id"): item for item in status.get("blockers", []) if item.get("status") == "open"}

    for task in candidate_tasks:
        try:
            changed = upsert_review_pr(
                config, bus_state, status, repo, task, unverified_candidates=unverified_candidates,
            ) or changed
        except GitHubBusOffline:
            # A global outage surfaced while reading/writing this candidate's
            # PR is not this candidate's problem to isolate; let the caller
            # apply the usual backoff instead of treating every other
            # candidate as reachable this round (DEV-FIX-1992273A4B060926).
            raise
        except GitHubBusError as exc:
            if unverified_candidates is not None:
                unverified_candidates.add(str(task.get("id")))
            write_activity_log(
                config,
                {
                    "type": "github_review_pr_failed",
                    "task_id": task.get("id"),
                    "message": f"Cannot sync candidate PR: {classify_candidate_read_error(exc)}",
                    "github_repo": repo,
                },
            )

    in_progress_tasks = [
        task for task in status.get("tasks", [])
        if task.get("status") == "in_progress"
        and task.get("mutates_canonical") is not False
    ]
    for task in in_progress_tasks:
        if retained_ci_retry(status, task) or (
            task.get("candidate_sha") and task.get("reviewed_sha") == task.get("candidate_sha")
        ):
            continue
        entry = (bus_state.get("tasks") or {}).get(task.get("id")) or {}
        if entry.get("pr_is_draft") is True:
            continue
        pr_ref = entry.get("review_pr") or {}
        if str(pr_ref.get("state") or "").lower() in {
            "closed", "merged", "skipped_no_candidate", "skipped_no_branch", "skipped_no_commits",
        }:
            continue
        number = _coerce_pr_number(pr_ref.get("number")) or parse_number_from_url(str(task.get("pr_url") or ""))
        if not number:
            continue
        expected_branch = str(pr_ref.get("branch") or task.get("candidate_branch") or "").strip() or None
        if expected_branch == "not_applicable":
            expected_branch = None
        try:
            changed = convert_pr_to_draft_if_needed(
                config, bus_state, repo, task, number, expected_branch=expected_branch,
            ) or changed
        except GitHubBusOffline:
            raise
        except GitHubBusError as exc:
            write_activity_log(
                config,
                {
                    "type": "github_review_pr_draft_failed",
                    "task_id": task.get("id"),
                    "message": f"Cannot convert PR #{number} to draft: {classify_candidate_read_error(exc)}",
                    "github_repo": repo,
                    "github_pr": number,
                },
            )

    for task_id, task in blocked_tasks.items():
        blocker = blocker_by_task.get(task_id)
        reason = blocker.get("message") if blocker else (task.get("next") or "Task is blocked")
        details = f"Waiting for: {blocker.get('waiting_for')}" if blocker else (task.get("waiting_for") or "-")
        try:
            changed = upsert_ops_issue(config, bus_state, repo, task, reason, details) or changed
        except GitHubBusOffline:
            # Same reasoning as the candidate PR sync loop above: a global
            # outage surfaced while syncing one blocked task's ops issue is
            # not that task's problem to isolate. `GitHubBusOffline` is a
            # `GitHubBusError` subclass, so without this the parent-class
            # catch below swallowed it as an ordinary per-task failure and
            # let every other blocked/candidate task in the round proceed as
            # if GitHub were reachable (DEV-FIX-1992273A4B060926).
            raise
        except GitHubBusError as exc:
            write_activity_log(
                config,
                {
                    "type": "github_ops_issue_failed",
                    "task_id": task.get("id"),
                    "message": trim_text(str(exc), 600),
                    "github_repo": repo,
                },
            )

    if (config.get("github_bus", {}) or {}).get("close_resolved_issues", True):
        for task_id, entry in bus_state.get("tasks", {}).items():
            if task_id in blocked_tasks:
                continue
            if entry.get("ops_issue") and entry["ops_issue"].get("state") != "closed":
                task = next((item for item in status.get("tasks", []) if item.get("id") == task_id), None)
                reason = f"Task status is now `{task.get('status')}`." if task else "Task no longer requires an ops issue."
                changed = close_ops_issue(config, entry, task_id, reason, repo) or changed

    return changed


def should_skip_for_offline_backoff(config: dict[str, Any], bus_state: dict[str, Any]) -> bool:
    offline_until = _parse_iso(bus_state.get("offline_until"))
    if not offline_until:
        return False
    return _iso_now_dt() < offline_until


def mark_offline(config: dict[str, Any], bus_state: dict[str, Any], error: str) -> None:
    backoff = int((config.get("github_bus", {}) or {}).get("offline_backoff_seconds", 300))
    bus_state["offline_until"] = (_iso_now_dt() + timedelta(seconds=backoff)).isoformat().replace("+00:00", "Z")
    if bus_state.get("last_error") != error:
        write_activity_log(config, {"type": "github_bus_offline", "message": error})
    bus_state["last_error"] = error


def integrates_cleanly_with_dev(
    config: dict[str, Any], candidate_sha: str, integration_ref: str = "origin/dev"
) -> tuple[bool, str]:
    """Does this candidate still pass once it sits on top of current dev?

    The green CI recorded against a candidate describes that candidate's own
    head. dev moves underneath it, and the gates above cannot see that: on
    2026-08-17, #1461 (permission_broker.py) and #1462 (common.py) shared no
    changed file at all, each merged green 45 seconds apart, and together broke
    dev -- one's new test called a function whose contract the other had
    changed. No file-overlap heuristic sees that shape; only running the suite
    with both changes applied does.

    Reconstructed, it costs 13 seconds locally and no GitHub CI quota at all,
    which is why this is done here rather than by requiring every branch to be
    up to date -- that re-runs the full product suite per rebase, and this repo
    is already being rate-limited on action downloads.

    Scope is the orchestrator suite. Product changes are not covered and do not
    need to be: they go through the full pipeline on GitHub. This closes the
    tool-only fast path, which is where the collision happened.
    """
    try:
        repo_root = config_path(config, "status_file").parent
    except KeyError as exc:
        # A gate must never be the reason something else fails. If this check
        # cannot even locate the repository, it abstains rather than blocking.
        return True, f"pre-merge check skipped: {exc}"
    tools_dir = "tools/development-orchestrator"
    with tempfile.TemporaryDirectory(prefix="premerge-") as tmpdir:
        tree = Path(tmpdir) / "candidate"
        add = _git(repo_root, "worktree", "add", "--detach", str(tree), integration_ref)
        if add.returncode != 0:
            # Never block a merge because the check itself could not run.
            return True, f"pre-merge check skipped: {trim_text(add.stderr, 200)}"
        try:
            # core.hooksPath=/dev/null: this merge exists only to answer "does
            # the candidate integrate," inside a scratch worktree nobody pushes
            # from. The real merge to GitHub is `gh pr merge --squash`, which
            # runs server-side and never sees this repo's hooks at all. Without
            # this, the auto-generated "Merge <sha> into HEAD" commit message
            # (no Task-ID trailer) trips the repo's own commit-msg hook, and a
            # hook rejection reads back as "candidate does not merge cleanly" --
            # a false conflict on a candidate that never actually conflicted.
            merged = _git(tree, "-c", "core.hooksPath=/dev/null", "merge", "--no-edit", candidate_sha)
            if merged.returncode != 0:
                merge_output = f"{merged.stdout}\n{merged.stderr}"
                if "CONFLICT" in merge_output:
                    return False, f"candidate does not merge into {integration_ref} cleanly"
                # Some other failure (bad ref, git internal error, etc). This
                # is not evidence of a conflict, so the gate abstains rather
                # than reporting one that was never found.
                return True, f"pre-merge check skipped: merge into {integration_ref} failed: {trim_text(merge_output, 200)}"
            proc = subprocess.run(
                [sys.executable, "-m", "unittest", "discover", "-s", ".", "-p", "test_*.py"],
                cwd=str(tree / tools_dir),
                capture_output=True,
                text=True,
                timeout=900,
                env={**os.environ, "ORCH_STATUS_ROOT": str(tree)},
            )
            if proc.returncode != 0:
                tail = "\n".join((proc.stderr or proc.stdout or "").strip().splitlines()[-8:])
                return False, f"orchestrator suite fails on top of {integration_ref}:\n{tail}"
            summary = next(
                (ln for ln in (proc.stderr or "").splitlines() if ln.startswith("Ran ")), "suite passed"
            )
            return True, f"{summary} on top of {integration_ref}"
        except (OSError, subprocess.SubprocessError) as exc:
            return True, f"pre-merge check skipped: {type(exc).__name__}: {exc}"
        finally:
            _git(repo_root, "worktree", "remove", "--force", str(tree))


def _git(cwd: Path, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args], cwd=str(cwd), capture_output=True, text=True, check=False, timeout=180
    )


def _last_owner_progress(
    runtime_state: dict[str, Any], task: dict[str, Any], indexed: dict[str, dict[str, Any]],
) -> dict[str, Any] | None:
    """The owner's latest attempt, if it reported progress and nothing material changed since."""
    owner = str(task.get("owner") or "").lower()
    attempts = [w for w in runtime_state.get("workers", {}).values() if w.get("task_id") == task.get("id")
                and owner and str(w.get("agent_id") or "").lower() == owner]
    if not attempts:
        return None
    attempt = max(attempts, key=lambda w: str(w.get("completed_at") or w.get("last_event_at") or ""))
    metadata = (attempt.get("request_snapshot") or {}).get("metadata") or {}
    if (attempt.get("status") != "completed" or attempt.get("terminal_outcome") != "progress"
            or metadata.get("dispatch_role") != "owner"
            or attempt.get("progress_fingerprint") != material_task_fingerprint(task, indexed)):
        return None
    return attempt


def wake_progress_on_ci(runtime_state: dict[str, Any], status: dict[str, Any], repo: str) -> bool:
    """Expire only the last owner's progress delay. Never hand off from prose."""
    now = _iso_now_dt()
    workers = runtime_state.get("workers", {})
    active = {w.get("task_id") for w in workers.values() if is_active_worker(w)}
    indexed = {t["id"]: t for t in status.get("tasks", []) if t.get("id")}
    changed = False
    for task in indexed.values():
        if (task.get("status") != "in_progress" or task.get("id") in active
                or task.get("candidate_sha") or task.get("external_gate") or task.get("waiting_for")
                or task.get("non_dispatchable") or task.get("dispatch_hold_reason")):
            continue
        attempt = _last_owner_progress(runtime_state, task, indexed)
        if not attempt or not attempt.get("task_branch"):
            continue
        end = _parse_iso(attempt.get("completed_at"))
        resume = _parse_iso(attempt.get("redispatch_after"))
        match = re.match(rf"https://github\.com/{re.escape(repo)}/pull/([1-9][0-9]*)\b", str(attempt.get("pr_url") or ""))
        if not match or not end or not resume or not end < now < resume:
            continue
        number = int(match[1])
        try:
            observed = candidate_pr_observation(repo, number)
            head = str(observed.get("headRefOid") or "")
            if (observed.get("state") != "OPEN" or observed.get("url") != match[0]
                    or observed.get("number") != number or observed.get("headRefName") != attempt["task_branch"]
                    or not re.fullmatch("[0-9a-f]{40}", head)
                    or not re.search(rf"(?<![0-9a-f]){head}(?![0-9a-f])", str(task.get("next") or ""))):
                continue
            _, runs = latest_workflow_checks(observed)
            for run in runs:
                updated = _parse_iso(run.get("updated_at"))
                if (run.get("event") != "pull_request" or run.get("status") != "completed"
                        or run.get("conclusion") not in {"success", "failure", "cancelled", "timed_out", "action_required"}
                        or not any(pr["number"] == number for pr in run["pull_requests"])
                        or not updated or not end < updated <= now):
                    continue
                attempt["progress_ci_wakeup"] = {
                    "head_sha": head, "run_id": run["id"], "updated_at": run["updated_at"],
                    "previous_redispatch_after": attempt.pop("redispatch_after"),
                }
                changed = True
                break
        except GitHubBusOffline:
            raise
        except (GitHubBusError, ValueError, TypeError, KeyError):
            # Malformed or unavailable optional evidence leaves the original timer in force.
            continue
    return changed


def sync_github_bus(config: dict[str, Any], runtime_state: dict[str, Any]) -> bool:
    bus_cfg = config.get("github_bus", {}) or {}
    if not bus_cfg.get("enabled", False):
        return False

    bus_state = load_bus_state(config)
    if should_skip_for_offline_backoff(config, bus_state):
        return False

    last_sync = _parse_iso(bus_state.get("last_sync_at"))
    interval = int(bus_cfg.get("poll_interval_seconds", 30))
    if last_sync and (_iso_now_dt() - last_sync).total_seconds() < interval:
        return False

    repo = infer_repo_slug(config, bus_state)
    if not repo:
        mark_offline(config, bus_state, "Could not infer GitHub repo slug from config or git remote.")
        save_bus_state(config, bus_state)
        return False

    status = load_status(config)
    bus_state["repo"] = repo

    try:
        changed = False
        # Collects task ids whose GitHub read was isolated to a single-candidate
        # failure anywhere in this cycle's two reconciliation passes, so the
        # auto-merge pass below never acts on their possibly-stale board
        # fields as if they had just been reconfirmed (DEV-FIX-1992273A4B060926).
        unverified_candidates: set[str] = set()
        rework_draft_targets: list[tuple[dict[str, Any], int, dict[str, Any]]] = []
        approved_tasks: list[str] = []
        reopened_tasks: list[tuple[dict[str, Any], int]] = []
        pre_review_observations: dict[str, dict[str, Any]] = {}
        changed = sync_outbound(
            config, bus_state, status, runtime_state, repo,
            unverified_candidates=unverified_candidates,
        ) or changed
        status = load_status(config)
        changed = reconcile_candidate_lifecycle(
            config, bus_state, status, repo, runtime_state=runtime_state,
            unverified_candidates=unverified_candidates,
            observations=pre_review_observations,
            rework_draft_targets=rework_draft_targets,
        ) or changed
        status = load_status(config)
        changed = poll_pr_reviews(
            config, bus_state, status, repo, unverified_candidates=unverified_candidates,
            approved_tasks=approved_tasks,
            reopened_tasks=reopened_tasks,
        ) or changed
        status = load_status(config)
        if approved_tasks:
            tasks_by_id = {str(task.get("id")): task for task in status.get("tasks", [])}
            for task_id in dict.fromkeys(approved_tasks):
                approved_task = tasks_by_id.get(task_id)
                if not approved_task or not candidate_approved_for_full_ci(approved_task):
                    continue
                try:
                    changed = upsert_review_pr(
                        config, bus_state, status, repo, approved_task,
                        unverified_candidates=unverified_candidates,
                    ) or changed
                except GitHubBusOffline:
                    raise
                except GitHubBusError as exc:
                    unverified_candidates.add(task_id)
                    write_activity_log(
                        config,
                        {
                            "type": "github_review_pr_failed",
                            "task_id": task_id,
                            "message": f"Cannot sync candidate PR: {classify_candidate_read_error(exc)}",
                            "github_repo": repo,
                        },
                    )
        observations: dict[str, dict[str, Any]] = {}
        changed = reconcile_candidate_lifecycle(
            config, bus_state, status, repo, unverified_candidates=unverified_candidates,
            observations=observations,
            rework_draft_targets=rework_draft_targets,
        ) or changed
        status = load_status(config)
        drafted_task_ids: set[str] = set()
        for target_task, target_number, target_obs in rework_draft_targets:
            target_id = str(target_task.get("id"))
            if target_id in drafted_task_ids:
                continue
            drafted_task_ids.add(target_id)
            try:
                changed = convert_pr_to_draft_if_needed(
                    config, bus_state, repo, target_task, target_number,
                    expected_branch=str(target_task.get("candidate_branch") or "").strip() or None,
                    observation=target_obs,
                ) or changed
            except GitHubBusOffline:
                raise
            except GitHubBusError as exc:
                write_activity_log(
                    config,
                    {
                        "type": "github_review_pr_draft_failed",
                        "task_id": target_id,
                        "message": f"Cannot convert PR #{target_number} to draft: {classify_candidate_read_error(exc)}",
                        "github_repo": repo,
                        "github_pr": target_number,
                    },
                )
        for target_task, target_number in reopened_tasks:
            target_id = str(target_task.get("id"))
            if target_id in drafted_task_ids:
                continue
            target_obs = observations.get(target_id) or pre_review_observations.get(target_id)
            if target_obs is None:
                continue
            drafted_task_ids.add(target_id)
            try:
                changed = convert_pr_to_draft_if_needed(
                    config, bus_state, repo, target_task, target_number,
                    expected_branch=str(target_task.get("candidate_branch") or "").strip() or None,
                    observation=target_obs,
                ) or changed
            except GitHubBusOffline:
                raise
            except GitHubBusError as exc:
                write_activity_log(
                    config,
                    {
                        "type": "github_review_pr_draft_failed",
                        "task_id": target_id,
                        "message": f"Cannot convert PR #{target_number} to draft: {classify_candidate_read_error(exc)}",
                        "github_repo": repo,
                        "github_pr": target_number,
                    },
                )
        changed = request_candidate_auto_merge(
            config, bus_state, status, repo, unverified_candidates=unverified_candidates,
            observations=observations,
        ) or changed
        status = load_status(config)
        changed = poll_issue_comments(config, bus_state, status, repo) or changed
        status = load_status(config)
        if bus_cfg.get("candidate_reconcile_enabled", True):
            changed = wake_progress_on_ci(runtime_state, status, repo) or changed
        bus_state["offline_until"] = None
        bus_state["last_error"] = None
        save_bus_state(config, bus_state)
        return changed
    except GitHubBusOffline as exc:
        mark_offline(config, bus_state, str(exc))
        save_bus_state(config, bus_state)
        return False
    except Exception as exc:  # pragma: no cover - defensive bus isolation
        mark_offline(config, bus_state, f"GitHub bus error: {trim_text(str(exc), 600)}")
        save_bus_state(config, bus_state)
        return False


if __name__ == "__main__":
    raise SystemExit("Use sync_github_bus() from tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py")
