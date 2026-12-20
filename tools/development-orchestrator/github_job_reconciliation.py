#!/usr/bin/env python3
"""Conservative same-version GitHub Actions job reconciliation.

Shared issue: ``github-actions-job-status-reconciliation``
Origin card: ``VOICE-R03-F4-CANDIDATE-REFREEZE-20261211`` (subtask
``VOICE-R03-F4-CANDIDATE-REFREEZE-20261211-DEV-2``, PR #3743, run 49906392531,
attempt 1, job 153807247182).

Read-only contract:
    Aligned with ``tools/development-orchestrator/github_bus.py`` in active
    release ``6ba8b06cc7`` and latest ``dev`` (``0dbcf0602``). Preserves the
    ``DEV-FIX-036F3F720DAF789A`` write boundary (this module does not modify
    ``github_bus.py`` and does not import ``github_bus`` at module top level so
    ``github_bus.py`` can import this module without circular imports).

Pending Supervisor wiring location:
    ``tools/development-orchestrator/github_bus.py`` inside
    ``candidate_pr_observation(repo, number)``, immediately after
    ``data["workflowRuns"]`` target-branch/head filtering and before
    ``return data``. Delivering this module alone does not unblock F4 until
    wiring, official sync, release rollout, and live #3743 integration checks
    are completed.

Policy:
    This module does not add credentials, background polling, or a second CI
    classifier. It only reconciles a contradictory check row
    (in-flight ``status`` paired with a successful ``conclusion``) to
    ``COMPLETED`` when authoritative read-only GitHub Actions endpoints agree
    on all seven identity dimensions (repo, candidate SHA, branch, workflow,
    run, attempt, job), completion status, conclusion, timestamps, and steps,
    with no supersession or sibling/source conflicts. Any mismatch, failure,
    cancellation, rerun, missing field, query error, or unresolved conflict
    leaves the check untouched and unconfirmed.
"""

from __future__ import annotations

import copy
import re
from datetime import datetime, timezone
from typing import Any, Callable

# Constants aligned with tools/development-orchestrator/github_bus.py.
IN_FLIGHT_WORKFLOW_STATUSES = frozenset(
    {"QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED"}
)
FAILED_WORKFLOW_CONCLUSIONS = frozenset(
    {"FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"}
)
SUCCESSFUL_WORKFLOW_CONCLUSIONS = frozenset({"SUCCESS", "SKIPPED", "NEUTRAL"})
DRAFT_CHECKPOINT_CHECK_NAME = "ci-integ (draft checkpoint)"
FULL_CI_CHECK_NAME = "ci-integ"

_REPO_SLUG_RE = re.compile(r"[^/\s]+/[^/\s]+")
_FULL_SHA_RE = re.compile(r"[0-9a-f]{40}")
_PR_URL_RE = re.compile(
    r"https://github\.com/(?P<repo>[^/\s]+/[^/\s]+)/pull/(?P<number>\d+)(?:\?[^#]*)?"
)
_JOB_URL_RE = re.compile(
    r"https://github\.com/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)/job/(?P<job_id>\d+)(?:\?[^#]*)?"
)
_RUN_HTML_URL_RE = re.compile(
    r"https://github\.com/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)(?:\?[^#]*)?"
)
_RUN_API_URL_RE = re.compile(
    r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)(?:\?[^#]*)?"
)
_JOB_API_URL_RE = re.compile(
    r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+)/actions/jobs/(?P<job_id>\d+)(?:\?[^#]*)?"
)
_ANY_RUN_URL_RE = re.compile(
    r"https://github\.com/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)(?:/job/(?P<job_id>\d+))?(?:\?[^#]*)?"
)


def _is_positive_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 1


def _is_non_negative_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _non_empty_str(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _norm_upper(value: Any) -> str:
    return value.strip().upper() if isinstance(value, str) else ""


def _parse_iso_utc(value: Any) -> datetime | None:
    """Strictly parse a timezone-aware ISO-8601 string into UTC."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    return parsed.astimezone(timezone.utc)


def _is_draft_checkpoint_check(check: Any) -> bool:
    return isinstance(check, dict) and check.get("name") == DRAFT_CHECKPOINT_CHECK_NAME


def _status_check_rollup_malformed(checks: Any) -> bool:
    """Mirror github_bus._status_check_rollup_malformed."""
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


def _extract_run_id(details_url: Any) -> int | None:
    if not isinstance(details_url, str):
        return None
    match = _ANY_RUN_URL_RE.fullmatch(details_url.strip())
    return int(match.group("run_id")) if match else None


def _extract_job_url_parts(details_url: Any) -> tuple[str, int, int] | None:
    if not isinstance(details_url, str):
        return None
    match = _JOB_URL_RE.fullmatch(details_url.strip())
    if not match:
        return None
    return match.group("repo"), int(match.group("run_id")), int(match.group("job_id"))


def _draft_checkpoint_run_ids(checks: list[Any]) -> set[int]:
    """Mirror github_bus._draft_checkpoint_run_ids."""
    draft_ids = {
        run_id
        for check in checks
        if _is_draft_checkpoint_check(check)
        and (run_id := _extract_run_id(check.get("detailsUrl"))) is not None
    }
    genuine_ids = {
        run_id
        for check in checks
        if isinstance(check, dict)
        and check.get("name") == FULL_CI_CHECK_NAME
        and (run_id := _extract_run_id(check.get("detailsUrl"))) is not None
    }
    return draft_ids - genuine_ids


def _extract_pr_numbers(prs: Any) -> tuple[int, ...] | None:
    if not isinstance(prs, list):
        return None
    numbers: list[int] = []
    for pr in prs:
        if not isinstance(pr, dict) or not _is_positive_int(pr.get("number")):
            return None
        numbers.append(pr["number"])
    return tuple(sorted(numbers))


def _workflow_context(run: dict[str, Any], is_draft: bool) -> tuple[Any, ...] | None:
    workflow_id = run.get("workflow_id")
    event = _non_empty_str(run.get("event"))
    branch = _non_empty_str(run.get("head_branch"))
    pr_numbers = _extract_pr_numbers(run.get("pull_requests"))
    if not _is_positive_int(workflow_id) or not event or not branch or pr_numbers is None:
        return None
    return (workflow_id, event, branch, pr_numbers, is_draft)


def _index_workflow_runs(
    runs: list[Any],
) -> tuple[dict[int, dict[str, Any]] | None, str | None]:
    by_id: dict[int, dict[str, Any]] = {}
    for row in runs:
        if not isinstance(row, dict) or not _is_positive_int(row.get("id")):
            return None, "invalid_workflow_run_metadata"
        run_id = row["id"]
        if run_id in by_id and row != by_id[run_id]:
            return None, "conflicting_workflow_run_snapshots"
        by_id[run_id] = row
    return by_id, None


def _compute_surviving_run_ids(
    by_id: dict[int, dict[str, Any]],
    checks: list[dict[str, Any]],
    *,
    head_sha: str,
    head_branch: str,
    pr_number: int | None,
    draft_run_ids: set[int],
) -> tuple[set[int], set[int], bool]:
    """Mirror github_bus.latest_workflow_checks context supersession rules.

    Returns ``(surviving_run_ids, superseded_run_ids, context_incomplete)``.
    """
    observed_ids = {
        run_id
        for check in checks
        if (run_id := _extract_run_id(check.get("detailsUrl"))) is not None
    }
    contexts: dict[int, tuple[Any, ...]] = {}
    latest: dict[tuple[Any, ...], dict[str, Any]] = {}
    context_incomplete = False

    for run_id in observed_ids:
        run = by_id.get(run_id)
        if not run:
            continue
        if run.get("head_sha") != head_sha or run.get("head_branch") != head_branch:
            continue
        created = _parse_iso_utc(run.get("created_at"))
        context = _workflow_context(run, run_id in draft_run_ids)
        if not created or context is None:
            context_incomplete = True
            continue
        contexts[run_id] = context
        previous = latest.get(context)
        if previous is None or (created, run_id) > (
            _parse_iso_utc(previous.get("created_at")),
            previous["id"],
        ):
            latest[context] = run

    observed_workflow_ids = {context[0] for context in latest}
    for run_id, run in by_id.items():
        if (
            run_id in observed_ids
            or run.get("head_sha") != head_sha
            or run.get("head_branch") != head_branch
        ):
            continue
        prs = run.get("pull_requests")
        pr_numbers = _extract_pr_numbers(prs)
        is_pr_run = (
            pr_number is not None
            and run.get("event") == "pull_request"
            and pr_numbers is not None
            and pr_number in pr_numbers
        )
        if not is_pr_run and run.get("workflow_id") not in observed_workflow_ids:
            continue
        created = _parse_iso_utc(run.get("created_at"))
        context = _workflow_context(run, run_id in draft_run_ids)
        if not created or context is None:
            context_incomplete = True
            continue
        previous = latest.get(context)
        if previous is None and not is_pr_run:
            continue
        if previous is None or (created, run_id) > (
            _parse_iso_utc(previous.get("created_at")),
            previous["id"],
        ):
            latest[context] = run

    surviving_ids = {run["id"] for run in latest.values()}
    superseded_ids = {
        run_id
        for run_id, context in contexts.items()
        if latest[context]["id"] != run_id
    }
    return surviving_ids, superseded_ids, context_incomplete


def _is_contradictory_check(check: dict[str, Any]) -> bool:
    if _is_draft_checkpoint_check(check):
        return False
    status = _norm_upper(check.get("status"))
    conclusion = _norm_upper(check.get("conclusion"))
    return (
        status in IN_FLIGHT_WORKFLOW_STATUSES
        and conclusion in SUCCESSFUL_WORKFLOW_CONCLUSIONS
    )


def _has_sibling_check_conflict(
    checks: list[dict[str, Any]],
    candidate_index: int,
    *,
    workflow_name: str,
    check_name: str,
    run_id: int,
    job_id: int,
    check_started_at: datetime | None,
    surviving_run_ids: set[int],
) -> bool:
    for other_index, other in enumerate(checks):
        if other_index == candidate_index:
            continue
        other_workflow = _non_empty_str(other.get("workflowName")) or ""
        other_name = _non_empty_str(other.get("name")) or ""
        if other_workflow != workflow_name or other_name != check_name:
            continue
        other_run_id = _extract_run_id(other.get("detailsUrl"))
        if (
            other_run_id is not None
            and other_run_id != run_id
            and other_run_id not in surviving_run_ids
        ):
            continue
        other_status = _norm_upper(other.get("status"))
        other_conclusion = _norm_upper(other.get("conclusion"))
        if other_conclusion in FAILED_WORKFLOW_CONCLUSIONS:
            return True
        if other_status in IN_FLIGHT_WORKFLOW_STATUSES and not other_conclusion:
            return True
        other_started = _parse_iso_utc(other.get("startedAt"))
        if (
            check_started_at is not None
            and other_started is not None
            and other_started > check_started_at
        ):
            return True
        if other_run_id == run_id:
            other_job_parts = _extract_job_url_parts(other.get("detailsUrl"))
            if other_job_parts is not None and other_job_parts[2] != job_id:
                return True
    return False


def _validate_steps_completed(payload: dict[str, Any]) -> bool:
    if "steps" not in payload or payload["steps"] is None:
        return True
    steps = payload["steps"]
    if not isinstance(steps, list):
        return False
    return all(
        isinstance(step, dict) and _norm_upper(step.get("status")) == "COMPLETED"
        for step in steps
    )


def _validate_job_payload(
    job: Any,
    *,
    repo_slug: str,
    head_sha: str,
    head_branch: str,
    workflow_name: str,
    check_name: str,
    run_id: int,
    run_attempt: int,
    job_id: int,
    expected_conclusion: str,
    check_started_raw: Any,
    check_completed_raw: Any,
) -> tuple[dict[str, Any] | None, str | None]:
    if not isinstance(job, dict):
        return None, "malformed_job_payload"

    if job.get("id") != job_id or not _is_positive_int(job.get("id")):
        return None, "identity_mismatch_job"
    if job.get("run_id") != run_id or not _is_positive_int(job.get("run_id")):
        return None, "identity_mismatch_run"
    if job.get("run_attempt") != run_attempt or not _is_positive_int(job.get("run_attempt")):
        return None, "identity_mismatch_attempt"
    if job.get("head_sha") != head_sha:
        return None, "identity_mismatch_sha"
    if job.get("head_branch") != head_branch:
        return None, "identity_mismatch_branch"
    if _non_empty_str(job.get("workflow_name")) != workflow_name:
        return None, "identity_mismatch_workflow"
    if _non_empty_str(job.get("name")) != check_name:
        return None, "identity_mismatch_name"

    html_url_parts = _extract_job_url_parts(job.get("html_url"))
    if html_url_parts != (repo_slug, run_id, job_id):
        return None, "identity_mismatch_repo"

    api_url = job.get("url")
    if api_url is not None:
        if not isinstance(api_url, str):
            return None, "identity_mismatch_repo"
        match = _JOB_API_URL_RE.fullmatch(api_url.strip())
        if not match or match.group("repo") != repo_slug or int(match.group("job_id")) != job_id:
            return None, "identity_mismatch_repo"

    run_url = job.get("run_url")
    if run_url is not None:
        if not isinstance(run_url, str):
            return None, "identity_mismatch_repo"
        match = _RUN_API_URL_RE.fullmatch(run_url.strip())
        if not match or match.group("repo") != repo_slug or int(match.group("run_id")) != run_id:
            return None, "identity_mismatch_repo"

    job_status = _norm_upper(job.get("status"))
    job_conclusion = _norm_upper(job.get("conclusion"))

    if job_conclusion in FAILED_WORKFLOW_CONCLUSIONS:
        return None, "job_failed_or_cancelled"
    if job_status in IN_FLIGHT_WORKFLOW_STATUSES and not job_conclusion:
        return None, "job_still_running"
    if job_status in IN_FLIGHT_WORKFLOW_STATUSES and job_conclusion in SUCCESSFUL_WORKFLOW_CONCLUSIONS:
        return None, "unresolved_job_status_conflict"
    if job_status != "COMPLETED":
        return None, "job_not_completed"
    if job_conclusion not in SUCCESSFUL_WORKFLOW_CONCLUSIONS:
        return None, "job_conclusion_unconfirmed"
    if job_conclusion != expected_conclusion:
        return None, "source_conflict_conclusion"

    started_at = _parse_iso_utc(job.get("started_at"))
    completed_at = _parse_iso_utc(job.get("completed_at"))
    if started_at is None or completed_at is None or completed_at < started_at:
        return None, "missing_or_invalid_job_timestamps"

    if check_started_raw not in (None, ""):
        check_started_at = _parse_iso_utc(check_started_raw)
        if check_started_at is None or check_started_at != started_at:
            return None, "source_conflict_timestamp"

    if check_completed_raw not in (None, ""):
        check_completed_at = _parse_iso_utc(check_completed_raw)
        if check_completed_at is None or check_completed_at != completed_at:
            return None, "source_conflict_timestamp"

    if not _validate_steps_completed(job):
        return None, "source_conflict_steps"

    return {
        "id": job["id"],
        "run_id": job["run_id"],
        "run_attempt": job["run_attempt"],
        "head_sha": job["head_sha"],
        "head_branch": job["head_branch"],
        "workflow_name": job["workflow_name"].strip(),
        "name": job["name"].strip(),
        "html_url": job["html_url"].strip(),
        "status": job_status,
        "conclusion": job_conclusion,
        "started_at": started_at,
        "completed_at": completed_at,
    }, None


def _validate_attempt_jobs_payload(
    payload: Any,
) -> tuple[dict[int, dict[str, Any]] | None, list[dict[str, Any]] | None, str | None]:
    pages = payload if isinstance(payload, list) else [payload]
    if not pages:
        return None, None, "malformed_attempt_jobs"
    all_jobs: list[dict[str, Any]] = []
    expected_counts: list[int] = []
    for page in pages:
        if (
            not isinstance(page, dict)
            or not _is_non_negative_int(page.get("total_count"))
            or not isinstance(page.get("jobs"), list)
        ):
            return None, None, "malformed_attempt_jobs"
        expected_counts.append(page["total_count"])
        for entry in page["jobs"]:
            if not isinstance(entry, dict) or not _is_positive_int(entry.get("id")):
                return None, None, "malformed_attempt_jobs"
            all_jobs.append(entry)
    if any(count != len(all_jobs) for count in expected_counts):
        return None, None, "incomplete_attempt_jobs_pagination"
    by_id: dict[int, dict[str, Any]] = {}
    for entry in all_jobs:
        entry_id = entry["id"]
        if entry_id in by_id and entry != by_id[entry_id]:
            return None, None, "conflicting_attempt_jobs_snapshot"
        by_id[entry_id] = entry
    return by_id, list(by_id.values()), None


def _make_diagnostic(
    *,
    run_id: int | None,
    run_attempt: int | None,
    job_id: int | None,
    check_name: str,
    workflow_name: str,
    original_status: str,
    reconciled_status: str,
    conclusion: str,
    verified: bool,
    reason: str,
) -> dict[str, Any]:
    return {
        "run_id": run_id,
        "run_attempt": run_attempt,
        "job_id": job_id,
        "check_name": check_name,
        "workflow_name": workflow_name,
        "original_status": original_status,
        "reconciled_status": reconciled_status,
        "conclusion": conclusion,
        "verified": verified,
        "reason": reason,
    }


def _observation_preconditions_ok(repo: str, observation: Any) -> bool:
    if not isinstance(observation, dict):
        return False
    if not isinstance(repo, str) or not _REPO_SLUG_RE.fullmatch(repo.strip()):
        return False
    repo_slug = repo.strip()
    if _norm_upper(observation.get("state")) != "OPEN":
        return False
    if observation.get("workflowRunLookupFailed"):
        return False

    pr_number = observation.get("number")
    pr_url = observation.get("url")
    if pr_url is not None:
        if not isinstance(pr_url, str):
            return False
        match = _PR_URL_RE.fullmatch(pr_url.strip())
        if not match or match.group("repo") != repo_slug:
            return False
        if _is_positive_int(pr_number) and int(match.group("number")) != pr_number:
            return False

    head_sha = observation.get("headRefOid")
    if not isinstance(head_sha, str) or not _FULL_SHA_RE.fullmatch(head_sha):
        return False
    head_branch = observation.get("headRefName")
    if not isinstance(head_branch, str) or not head_branch.strip():
        return False

    checks = observation.get("statusCheckRollup")
    if not isinstance(checks, list) or not checks or _status_check_rollup_malformed(checks):
        return False
    workflow_runs = observation.get("workflowRuns")
    if not isinstance(workflow_runs, list) or not workflow_runs:
        return False
    return True


def reconcile_contradictory_action_checks(
    repo: str,
    observation: dict[str, Any],
    *,
    gh_json_fn: Callable[[list[str]], Any] | None = None,
) -> dict[str, Any]:
    """Reconcile contradictory GitHub Actions check rows conservatively.

    Deep-copies ``observation`` before making any change so callers always
    retain the raw observation intact. Returns the copy unchanged (and performs
    zero API calls) when no contradictory checks exist or top-level observation
    preconditions are not met.

    When one or more contradictory checks are evaluated, attaches
    ``result["jobReconciliation"]`` containing de-identified per-check audit
    entries. Only a check row whose authoritative live run, single job, and
    run-attempt jobs list all agree on full 7-tuple identity, ``COMPLETED``
    status, matching successful conclusion, timestamps, and steps (with no
    supersession or sibling/source conflicts) has its ``status`` updated to
    ``"COMPLETED"``.
    """
    result = copy.deepcopy(observation)
    if not _observation_preconditions_ok(repo, result):
        return result

    checks: list[dict[str, Any]] = result["statusCheckRollup"]
    candidate_indices = [
        idx for idx, check in enumerate(checks) if _is_contradictory_check(check)
    ]
    if not candidate_indices:
        return result

    repo_slug = repo.strip()
    head_sha: str = result["headRefOid"]
    head_branch: str = result["headRefName"]
    pr_number: int | None = result.get("number") if _is_positive_int(result.get("number")) else None

    draft_run_ids = _draft_checkpoint_run_ids(checks)
    runs_by_id, run_index_error = _index_workflow_runs(result["workflowRuns"])
    surviving_run_ids: set[int] = set()
    superseded_run_ids: set[int] = set()
    context_incomplete = False
    if runs_by_id is not None:
        surviving_run_ids, superseded_run_ids, context_incomplete = _compute_surviving_run_ids(
            runs_by_id,
            checks,
            head_sha=head_sha,
            head_branch=head_branch,
            pr_number=pr_number,
            draft_run_ids=draft_run_ids,
        )

    cache: dict[tuple[str, ...], tuple[Any, str | None]] = {}
    active_gh_json: Callable[[list[str]], Any] | None = gh_json_fn

    def _call_gh_json(args: list[str]) -> tuple[Any, str | None]:
        nonlocal active_gh_json
        key = tuple(args)
        if key in cache:
            return cache[key]
        if active_gh_json is None:
            from github_bus import gh_json as default_gh_json

            active_gh_json = default_gh_json
        offline_exc_type: type[BaseException] | None = None
        try:
            from github_bus import GitHubBusOffline

            offline_exc_type = GitHubBusOffline
        except ImportError:
            offline_exc_type = None
        try:
            payload = active_gh_json(args)
        except Exception as exc:
            if offline_exc_type is not None and isinstance(exc, offline_exc_type):
                raise
            outcome = (None, f"query_failed:{exc.__class__.__name__}")
        else:
            outcome = (payload, None)
        cache[key] = outcome
        return outcome

    diagnostics: list[dict[str, Any]] = []

    for idx in candidate_indices:
        check = checks[idx]
        raw_status = str(check.get("status") or "").strip()
        check_status = raw_status.upper()
        check_conclusion = _norm_upper(check.get("conclusion"))
        check_name = _non_empty_str(check.get("name")) or ""
        workflow_name = _non_empty_str(check.get("workflowName")) or ""
        url_parts = _extract_job_url_parts(check.get("detailsUrl"))
        run_id: int | None = url_parts[1] if url_parts else None
        job_id: int | None = url_parts[2] if url_parts else None
        run_attempt: int | None = None

        def _reject(reason: str) -> None:
            diagnostics.append(
                _make_diagnostic(
                    run_id=run_id,
                    run_attempt=run_attempt,
                    job_id=job_id,
                    check_name=check_name,
                    workflow_name=workflow_name,
                    original_status=raw_status or check_status,
                    reconciled_status=raw_status or check_status,
                    conclusion=check_conclusion,
                    verified=False,
                    reason=reason,
                )
            )

        if run_index_error is not None or runs_by_id is None:
            _reject(run_index_error or "invalid_workflow_run_metadata")
            continue

        if not check_name or not workflow_name:
            _reject("missing_check_identity")
            continue

        if url_parts is None:
            details_url = check.get("detailsUrl")
            if isinstance(details_url, str) and _ANY_RUN_URL_RE.fullmatch(details_url.strip()):
                _reject("identity_mismatch_repo")
            else:
                _reject("invalid_job_details_url")
            continue

        url_repo, run_id, job_id = url_parts
        if url_repo != repo_slug:
            _reject("identity_mismatch_repo")
            continue

        if run_id in draft_run_ids:
            _reject("draft_checkpoint_run")
            continue

        obs_run = runs_by_id.get(run_id)
        if obs_run is None:
            _reject("missing_workflow_run")
            continue
        if obs_run.get("head_sha") != head_sha:
            _reject("identity_mismatch_sha")
            continue
        if obs_run.get("head_branch") != head_branch:
            _reject("identity_mismatch_branch")
            continue
        obs_workflow_id = obs_run.get("workflow_id")
        if not _is_positive_int(obs_workflow_id):
            _reject("missing_workflow_identity")
            continue
        if _non_empty_str(obs_run.get("name")) != workflow_name:
            _reject("identity_mismatch_workflow")
            continue
        obs_run_attempt = obs_run.get("run_attempt")
        if not _is_positive_int(obs_run_attempt):
            _reject("missing_run_attempt")
            continue
        run_attempt = obs_run_attempt
        obs_html_url = obs_run.get("html_url")
        if obs_html_url is not None:
            if not isinstance(obs_html_url, str):
                _reject("identity_mismatch_repo")
                continue
            html_match = _RUN_HTML_URL_RE.fullmatch(obs_html_url.strip())
            if (
                not html_match
                or html_match.group("repo") != repo_slug
                or int(html_match.group("run_id")) != run_id
            ):
                _reject("identity_mismatch_repo")
                continue
        if context_incomplete:
            _reject("incomplete_workflow_context")
            continue
        if run_id in superseded_run_ids:
            _reject("run_superseded")
            continue
        obs_run_status = _norm_upper(obs_run.get("status"))
        obs_run_conclusion = _norm_upper(obs_run.get("conclusion"))
        if obs_run_status != "COMPLETED" or obs_run_conclusion not in SUCCESSFUL_WORKFLOW_CONCLUSIONS:
            _reject("run_not_completed_success")
            continue

        check_started_at = _parse_iso_utc(check.get("startedAt"))
        if _has_sibling_check_conflict(
            checks,
            idx,
            workflow_name=workflow_name,
            check_name=check_name,
            run_id=run_id,
            job_id=job_id,
            check_started_at=check_started_at,
            surviving_run_ids=surviving_run_ids,
        ):
            _reject("source_conflict_sibling_check")
            continue

        # Endpoint 1: Authoritative live workflow run.
        live_run, live_run_err = _call_gh_json(["api", f"repos/{repo_slug}/actions/runs/{run_id}"])
        if live_run_err is not None:
            _reject(live_run_err)
            continue
        if not isinstance(live_run, dict):
            _reject("malformed_live_run")
            continue
        if live_run.get("id") != run_id or not _is_positive_int(live_run.get("id")):
            _reject("identity_mismatch_run")
            continue
        if live_run.get("head_sha") != head_sha:
            _reject("identity_mismatch_sha")
            continue
        if live_run.get("head_branch") != head_branch:
            _reject("identity_mismatch_branch")
            continue
        if live_run.get("workflow_id") != obs_workflow_id or not _is_positive_int(live_run.get("workflow_id")):
            _reject("identity_mismatch_workflow")
            continue
        if _non_empty_str(live_run.get("name")) != workflow_name:
            _reject("identity_mismatch_workflow")
            continue
        if live_run.get("run_attempt") != obs_run_attempt or not _is_positive_int(live_run.get("run_attempt")):
            _reject("identity_mismatch_attempt")
            continue
        live_html_url = live_run.get("html_url")
        live_html_match = (
            _RUN_HTML_URL_RE.fullmatch(live_html_url.strip())
            if isinstance(live_html_url, str)
            else None
        )
        if (
            not live_html_match
            or live_html_match.group("repo") != repo_slug
            or int(live_html_match.group("run_id")) != run_id
        ):
            _reject("identity_mismatch_repo")
            continue
        live_api_url = live_run.get("url")
        if live_api_url is not None:
            live_api_match = (
                _RUN_API_URL_RE.fullmatch(live_api_url.strip())
                if isinstance(live_api_url, str)
                else None
            )
            if (
                not live_api_match
                or live_api_match.group("repo") != repo_slug
                or int(live_api_match.group("run_id")) != run_id
            ):
                _reject("identity_mismatch_repo")
                continue
        if _non_empty_str(live_run.get("event")) != _non_empty_str(obs_run.get("event")):
            _reject("identity_mismatch_event")
            continue
        obs_pr_numbers = _extract_pr_numbers(obs_run.get("pull_requests"))
        live_pr_numbers = _extract_pr_numbers(live_run.get("pull_requests"))
        if obs_run.get("pull_requests") is not None and live_run.get("pull_requests") is not None:
            if obs_pr_numbers is None or live_pr_numbers is None or obs_pr_numbers != live_pr_numbers:
                _reject("identity_mismatch_pull_requests")
                continue
        live_run_status = _norm_upper(live_run.get("status"))
        live_run_conclusion = _norm_upper(live_run.get("conclusion"))
        if (
            live_run_status != "COMPLETED"
            or live_run_conclusion not in SUCCESSFUL_WORKFLOW_CONCLUSIONS
            or live_run_conclusion != obs_run_conclusion
        ):
            _reject("run_not_completed_success")
            continue

        # Endpoint 2: Authoritative single job.
        job_payload, job_err = _call_gh_json(["api", f"repos/{repo_slug}/actions/jobs/{job_id}"])
        if job_err is not None:
            _reject(job_err)
            continue
        job_norm, job_validation_err = _validate_job_payload(
            job_payload,
            repo_slug=repo_slug,
            head_sha=head_sha,
            head_branch=head_branch,
            workflow_name=workflow_name,
            check_name=check_name,
            run_id=run_id,
            run_attempt=obs_run_attempt,
            job_id=job_id,
            expected_conclusion=check_conclusion,
            check_started_raw=check.get("startedAt"),
            check_completed_raw=check.get("completedAt"),
        )
        if job_validation_err is not None or job_norm is None:
            _reject(job_validation_err or "malformed_job_payload")
            continue

        # Endpoint 3: Authoritative run-attempt jobs list.
        attempt_payload, attempt_err = _call_gh_json(
            [
                "api",
                f"repos/{repo_slug}/actions/runs/{run_id}/attempts/{obs_run_attempt}/jobs?per_page=100",
                "--paginate",
                "--slurp",
            ]
        )
        if attempt_err is not None:
            _reject(attempt_err)
            continue
        attempt_by_id, attempt_jobs, attempt_parse_err = _validate_attempt_jobs_payload(attempt_payload)
        if attempt_parse_err is not None or attempt_by_id is None or attempt_jobs is None:
            _reject(attempt_parse_err or "malformed_attempt_jobs")
            continue
        attempt_job_raw = attempt_by_id.get(job_id)
        if attempt_job_raw is None:
            _reject("missing_job_in_attempt_jobs")
            continue
        attempt_job_norm, attempt_job_err = _validate_job_payload(
            attempt_job_raw,
            repo_slug=repo_slug,
            head_sha=head_sha,
            head_branch=head_branch,
            workflow_name=workflow_name,
            check_name=check_name,
            run_id=run_id,
            run_attempt=obs_run_attempt,
            job_id=job_id,
            expected_conclusion=check_conclusion,
            check_started_raw=check.get("startedAt"),
            check_completed_raw=check.get("completedAt"),
        )
        if attempt_job_err is not None or attempt_job_norm is None:
            _reject(attempt_job_err or "source_conflict_attempt_jobs")
            continue
        if attempt_job_norm != job_norm:
            _reject("source_conflict_attempt_jobs")
            continue

        if any(_norm_upper(other.get("conclusion")) in FAILED_WORKFLOW_CONCLUSIONS for other in attempt_jobs):
            _reject("source_conflict_attempt_failure")
            continue

        sibling_attempt_conflict = False
        for other in attempt_jobs:
            if other["id"] == job_id:
                continue
            if _non_empty_str(other.get("name")) != check_name:
                continue
            other_status = _norm_upper(other.get("status"))
            other_conclusion = _norm_upper(other.get("conclusion"))
            other_started = _parse_iso_utc(other.get("started_at"))
            if (
                other_status != "COMPLETED"
                or other_conclusion not in SUCCESSFUL_WORKFLOW_CONCLUSIONS
                or (other_started is not None and other_started > job_norm["started_at"])
            ):
                sibling_attempt_conflict = True
                break
        if sibling_attempt_conflict:
            _reject("source_conflict_attempt_sibling_job")
            continue

        # All authoritative checks agreed with full 7-tuple identity.
        check["status"] = "COMPLETED"
        diagnostics.append(
            _make_diagnostic(
                run_id=run_id,
                run_attempt=obs_run_attempt,
                job_id=job_id,
                check_name=check_name,
                workflow_name=workflow_name,
                original_status=raw_status or check_status,
                reconciled_status="COMPLETED",
                conclusion=check_conclusion,
                verified=True,
                reason="authoritative_job_completed",
            )
        )

    result["jobReconciliation"] = diagnostics
    return result
