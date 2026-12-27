#!/usr/bin/env python3
"""Conservative same-version GitHub Actions job reconciliation.

Shared issue: ``github-actions-job-status-reconciliation``
Origin card: ``VOICE-R03-F4-CANDIDATE-REFREEZE-20261211`` (subtask
``VOICE-R03-F4-CANDIDATE-REFREEZE-20261211-DEV-2``, PR #3743, run 49906392531,
attempt 1, job 153807247182).

Wiring:
    ``github_bus.candidate_pr_observation(repo, number)`` calls
    ``reconcile_contradictory_action_checks`` right before returning, once
    ``workflowRuns`` holds only same-head, target-branch runs
    (DEV-FIX-E470FC841BC83344). Every reader of that observation therefore sees
    the same result; there is no second rule elsewhere. This module does not
    import ``github_bus`` at top level, which keeps that import acyclic.

Policy:
    This module does not add credentials, background polling, or a second CI
    classifier, and it only reads from GitHub. It reconciles a contradictory
    check row (in-flight ``status`` paired with a successful ``conclusion``) to
    ``COMPLETED`` when authoritative read-only GitHub Actions endpoints agree
    on all seven identity dimensions (repo, candidate SHA, branch, workflow,
    run, attempt, job), completion status, conclusion, timestamps, and steps,
    with no supersession or sibling/source conflicts. Any mismatch, failure,
    cancellation, rerun, missing field, query error, or unresolved conflict
    leaves the check untouched and unconfirmed.

Job records that stay ``in_progress``/``success``:
    GitHub can leave the job record itself in the same contradiction for good
    (PR #3743 job 153807247182, PR #4447 job 159101057588). Such a job counts
    as finished only when all the checks above hold and, in addition, the
    re-read run and the job both concluded ``success``, every step is completed
    with ``success`` or ``skipped``, and the check is not one of
    ``MANDATORY_SUCCESS_CHECK_NAMES``. It is reported under its own reason,
    ``STUCK_JOB_STATUS_REASON``, with the job's original status. Otherwise the
    row stays unconfirmed as ``UNRESOLVED_JOB_STATUS_REASON`` and
    ``unmet_condition`` names what was missing.
"""

from __future__ import annotations

import copy
import re
from datetime import datetime, timezone
from typing import Any, Callable
from urllib.parse import urlsplit

# Constants aligned with tools/development-orchestrator/github_bus.py.
IN_FLIGHT_WORKFLOW_STATUSES = frozenset(
    {"QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED"}
)
FAILED_WORKFLOW_CONCLUSIONS = frozenset(
    {"FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"}
)
SUCCESSFUL_WORKFLOW_CONCLUSIONS = frozenset({"SUCCESS", "SKIPPED", "NEUTRAL"})
_NON_SUCCESS_PASSING_CONCLUSIONS = frozenset(
    SUCCESSFUL_WORKFLOW_CONCLUSIONS - {"SUCCESS"}
)
DRAFT_CHECKPOINT_CHECK_NAME = "ci-integ (draft checkpoint)"
TRANSITION_BRIDGE_CHECK_NAME = "Await local approval (transition bridge)"
DRAFT_CI_SMOKE_CHECK_NAME = "Smoke acceptance (draft fast check)"
DRAFT_CI_CHECK_NAMES = frozenset(
    {
        "Commit trailers (draft fast check)",
        "Runtime mirror guard (draft fast check)",
        DRAFT_CI_SMOKE_CHECK_NAME,
    }
)
ALL_DRAFT_CHECK_NAMES = frozenset({DRAFT_CHECKPOINT_CHECK_NAME}) | DRAFT_CI_CHECK_NAMES
FULL_CI_CHECK_NAME = "ci-integ"
FULL_CI_WORKFLOW_NAME = "CI (integration trunk)"
FULL_CI_WORKFLOW_PATH = ".github/workflows/ci-integ.yml"
REQUIRED_CI_WORKFLOW_NAME = "CI"
REQUIRED_CI_WORKFLOW_PATH = ".github/workflows/ci.yml"
_CANONICAL_WORKFLOW_NAME_TO_PATH = {
    FULL_CI_WORKFLOW_NAME: FULL_CI_WORKFLOW_PATH,
    REQUIRED_CI_WORKFLOW_NAME: REQUIRED_CI_WORKFLOW_PATH,
}
_CANONICAL_WORKFLOW_PATH_TO_NAME = {
    FULL_CI_WORKFLOW_PATH: FULL_CI_WORKFLOW_NAME,
    REQUIRED_CI_WORKFLOW_PATH: REQUIRED_CI_WORKFLOW_NAME,
}
REQUIRED_CI_CHECK_NAMES = frozenset(
    {
        "Commit trailers",
        "Runtime mirror guard",
        "Smoke acceptance",
    }
)
MANDATORY_SUCCESS_CHECK_NAMES = frozenset({FULL_CI_CHECK_NAME}) | REQUIRED_CI_CHECK_NAMES
STUCK_JOB_STATUS_REASON = "stuck_job_status_with_completed_run_and_steps"
UNRESOLVED_JOB_STATUS_REASON = "unresolved_job_status_conflict"


def _mandatory_check_invalid_conclusion_reason(name: Any) -> str | None:
    if name == FULL_CI_CHECK_NAME:
        return "invalid_full_ci_conclusion"
    if name in REQUIRED_CI_CHECK_NAMES:
        return "invalid_required_check_conclusion"
    return None


def _mandatory_check_expected_workflow(name: Any) -> tuple[str, str] | None:
    if name == FULL_CI_CHECK_NAME:
        return FULL_CI_WORKFLOW_NAME, FULL_CI_WORKFLOW_PATH
    if name in REQUIRED_CI_CHECK_NAMES:
        return REQUIRED_CI_WORKFLOW_NAME, REQUIRED_CI_WORKFLOW_PATH
    return None


def _workflow_identity_conflicts(
    workflow_name: str | None,
    workflow_path: str | None,
) -> bool:
    """True when provided workflow name and path contradict a canonical workflow."""
    if workflow_name is None or workflow_path is None:
        return False
    expected_path = _CANONICAL_WORKFLOW_NAME_TO_PATH.get(workflow_name)
    if expected_path is not None and workflow_path != expected_path:
        return True
    expected_name = _CANONICAL_WORKFLOW_PATH_TO_NAME.get(workflow_path)
    if expected_name is not None and workflow_name != expected_name:
        return True
    return False
def _draft_check_expected_workflow(name: Any) -> tuple[str, str] | None:
    if name == DRAFT_CHECKPOINT_CHECK_NAME:
        return FULL_CI_WORKFLOW_NAME, FULL_CI_WORKFLOW_PATH
    if name in DRAFT_CI_CHECK_NAMES:
        return REQUIRED_CI_WORKFLOW_NAME, REQUIRED_CI_WORKFLOW_PATH
    return None


DRAFT_CHECKPOINT_ALLOWED_EXECUTED_CHECK_NAMES = frozenset(
    {
        "candidate",
        "Await local approval (transition bridge)",
        "changes",
        "Unit tests",
        "Repo classification",
        "e2e",
    }
)
DRAFT_CI_ALLOWED_EXECUTED_CHECK_NAMES = frozenset(
    {
        "Change scope",
        "Spec source archive",
        "Canonical consistency",
        "BFF-only imports",
        "Verify Internal Key Exceptions",
        "No real financial-institution identifiers",
        "Repo classification",
    }
) | DRAFT_CI_CHECK_NAMES

_REPO_SLUG_RE = re.compile(r"[^/\s]+/[^/\s]+")
_FULL_SHA_RE = re.compile(r"[0-9a-f]{40}")
_PR_URL_RE = re.compile(
    r"https://github\.com/(?P<repo>[^/\s]+/[^/\s]+)/pull/(?P<number>\d+)(?:\?[^#]*)?"
)
_JOB_URL_RE = re.compile(
    r"https://github\.com/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)/job/(?P<job_id>\d+)(?:\?[^#]*)?"
)
_RUN_HTML_URL_RE = re.compile(
    r"https://github\.com/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)(?:/attempts/(?P<attempt>\d+))?(?:\?[^#]*)?"
)
_RUN_API_URL_RE = re.compile(
    r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)(?:\?[^#]*)?"
)
_JOB_API_URL_RE = re.compile(
    r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+)/actions/jobs/(?P<job_id>\d+)(?:\?[^#]*)?"
)
_CHECK_RUN_API_URL_RE = re.compile(
    r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+)/check-runs/(?P<job_id>\d+)(?:\?[^#]*)?"
)
_REPO_HTML_URL_RE = re.compile(
    r"https://github\.com/(?P<repo>[^/\s]+/[^/\s]+?)(?:/|\?[^#]*)?"
)
_REPO_API_URL_RE = re.compile(
    r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+?)(?:/|\?[^#]*)?"
)
_OWNER_HTML_URL_RE = re.compile(
    r"https://github\.com/(?P<owner>[^/\s?#]+)(?:/|\?[^#]*)?"
)
_OWNER_API_URL_RE = re.compile(
    r"https://api\.github\.com/(?:users|orgs)/(?P<owner>[^/\s?#]+)(?:/|\?[^#]*)?"
)
_REPO_IDENTITY_KEYS = (
    "repo_id",
    "repo_node_id",
    "owner_id",
    "owner_node_id",
    "owner_type",
)
_RUN_JOBS_API_URL_RE = re.compile(
    r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)(?:/attempts/(?P<attempt>\d+))?/jobs(?:\?[^#]*)?"
)
_RUN_LOGS_API_URL_RE = re.compile(
    r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)(?:/attempts/(?P<attempt>\d+))?/logs(?:\?[^#]*)?"
)
_RUN_PREV_ATTEMPT_API_URL_RE = re.compile(
    r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)/attempts/(?P<attempt>\d+)(?:\?[^#]*)?"
)
_RUN_ACTION_SUB_API_URL_RES = {
    "artifacts_url": re.compile(
        r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)/artifacts(?:\?[^#]*)?"
    ),
    "cancel_url": re.compile(
        r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)/cancel(?:\?[^#]*)?"
    ),
    "rerun_url": re.compile(
        r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)/rerun(?:\?[^#]*)?"
    ),
}
_WORKFLOW_API_URL_RE = re.compile(
    r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+)/actions/workflows/(?P<workflow_id>\d+)(?:\?[^#]*)?"
)
_CHECK_SUITE_API_URL_RE = re.compile(
    r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+)/check-suites/(?P<suite_id>\d+)(?:\?[^#]*)?"
)
_PR_API_URL_RE = re.compile(
    r"https://api\.github\.com/repos/(?P<repo>[^/\s]+/[^/\s]+)/pulls/(?P<number>\d+)(?:\?[^#]*)?"
)
_PR_EVENT_NAMES = frozenset({"pull_request", "pull_request_target"})
_ANY_RUN_URL_RE = re.compile(
    r"https://github\.com/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)(?:/job/(?P<job_id>\d+))?(?:\?[^#]*)?"
)
_GITHUB_WEB_ACTIONS_PATH_RE = re.compile(
    r"^/(?P<repo>[^/\s]+/[^/\s]+)/actions(?:/|$)", re.IGNORECASE
)
_GITHUB_API_ACTIONS_PATH_RE = re.compile(
    r"^/repos/(?P<repo>[^/\s]+/[^/\s]+)/actions(?:/|$)", re.IGNORECASE
)
_ACTIONS_JOB_PATH_RE = re.compile(
    r"^/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)/job/(?P<job_id>\d+)$"
)
_ACTIONS_RUN_PATH_RE = re.compile(
    r"^/(?P<repo>[^/\s]+/[^/\s]+)/actions/runs/(?P<run_id>\d+)(?:/attempts/(?P<attempt>\d+))?$"
)


def _is_positive_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 1


def _is_non_negative_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _parse_positive_int_str(raw: str) -> int | None:
    if not raw or not raw.isascii() or not raw.isdigit():
        return None
    try:
        value = int(raw)
    except ValueError:
        return None
    return value if value >= 1 else None


def _non_empty_str(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _exact_event_str(value: Any) -> str | None:
    if isinstance(value, str) and value and value == value.strip():
        return value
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
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        return None
    try:
        return parsed.astimezone(timezone.utc)
    except (OverflowError, ValueError, OSError):
        return None


def _ends_before_start(
    started: datetime | None, completed: datetime | None, status: Any, conclusion: Any
) -> bool:
    """True when a job that ran reports finishing before it started.

    GitHub stamps a job that was skipped or cancelled before it got a runner
    with a completion a few seconds ahead of its start. Nearly every real PR
    has such rows, so their order says nothing about conflicting sources.
    """
    if started is None or completed is None or completed >= started:
        return False
    return not (
        _norm_upper(status) == "COMPLETED"
        and _norm_upper(conclusion) in {"SKIPPED", "CANCELLED"}
    )


def _is_draft_checkpoint_check(check: Any) -> bool:
    return isinstance(check, dict) and check.get("name") in ALL_DRAFT_CHECK_NAMES


def _normalize_check_name_for_draft_match(name: Any) -> str:
    if not isinstance(name, str):
        return ""
    return " ".join(name.split()).casefold()


_DRAFT_CHECKPOINT_CANONICAL = _normalize_check_name_for_draft_match(
    DRAFT_CHECKPOINT_CHECK_NAME
)
_DRAFT_CANONICAL_TO_EXACT = {
    _normalize_check_name_for_draft_match(name): name
    for name in ALL_DRAFT_CHECK_NAMES
}
_FULL_CI_CANONICAL = _normalize_check_name_for_draft_match(FULL_CI_CHECK_NAME)
_REQUIRED_CI_CANONICAL_TO_EXACT = {
    _normalize_check_name_for_draft_match(name): name
    for name in REQUIRED_CI_CHECK_NAMES
}


def _is_draft_checkpoint_name_variant(name: Any) -> bool:
    """True when name is a draft checkpoint/fast-check name (exact or whitespace/case variant)."""
    return _normalize_check_name_for_draft_match(name) in _DRAFT_CANONICAL_TO_EXACT


def _is_ambiguous_draft_or_full_ci_name(name: Any) -> bool:
    """True when name is a non-exact whitespace/case variant of draft, full ci-integ, or required CI check."""
    if not isinstance(name, str):
        return False
    norm = _normalize_check_name_for_draft_match(name)
    expected_draft = _DRAFT_CANONICAL_TO_EXACT.get(norm)
    if expected_draft is not None and name != expected_draft:
        return True
    if norm == _FULL_CI_CANONICAL and name != FULL_CI_CHECK_NAME:
        return True
    expected_required = _REQUIRED_CI_CANONICAL_TO_EXACT.get(norm)
    if expected_required is not None and name != expected_required:
        return True
    return False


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
    return _parse_positive_int_str(match.group("run_id")) if match else None


def _extract_job_url_parts(details_url: Any) -> tuple[str, int, int] | None:
    if not isinstance(details_url, str):
        return None
    match = _JOB_URL_RE.fullmatch(details_url.strip())
    if not match:
        return None
    run_id = _parse_positive_int_str(match.group("run_id"))
    job_id = _parse_positive_int_str(match.group("job_id"))
    if run_id is None or job_id is None:
        return None
    return match.group("repo"), run_id, job_id


def _parse_github_actions_check_url(url_text: str) -> dict[str, Any] | None:
    """Identify GitHub Actions check URLs (including fragments/non-canonical variants)."""
    try:
        parts = urlsplit(url_text)
    except ValueError:
        lowered = url_text.lower()
        if "github.com" in lowered and "/actions" in lowered:
            return {
                "repo": None,
                "run_id": None,
                "job_id": None,
                "attempt": None,
                "canonical": False,
                "bus_valid": False,
                "bus_run_id": None,
            }
        return None

    host = (parts.hostname or "").lower()
    if host in {"github.com", "www.github.com"}:
        actions_match = _GITHUB_WEB_ACTIONS_PATH_RE.match(parts.path)
    elif host == "api.github.com":
        actions_match = _GITHUB_API_ACTIONS_PATH_RE.match(parts.path)
    else:
        return None
    if not actions_match:
        return None

    repo = actions_match.group("repo")
    try:
        port = parts.port
        port_ok = True
    except ValueError:
        port = None
        port_ok = False
    is_https_web = (
        url_text.startswith("https://github.com/")
        and parts.scheme == "https"
        and parts.netloc == "github.com"
        and port_ok
        and port is None
        and parts.username is None
        and parts.password is None
        and not parts.fragment
        and "#" not in url_text
    )
    job_match = _ACTIONS_JOB_PATH_RE.fullmatch(parts.path)
    if job_match:
        run_id = _parse_positive_int_str(job_match.group("run_id"))
        job_id = _parse_positive_int_str(job_match.group("job_id"))
        canonical = bool(is_https_web and run_id is not None and job_id is not None)
        return {
            "repo": repo,
            "run_id": run_id,
            "job_id": job_id,
            "attempt": None,
            "canonical": canonical,
            "bus_valid": canonical,
            "bus_run_id": run_id if canonical else None,
        }
    run_match = _ACTIONS_RUN_PATH_RE.fullmatch(parts.path)
    if run_match:
        run_id = _parse_positive_int_str(run_match.group("run_id"))
        raw_attempt = run_match.group("attempt")
        attempt = _parse_positive_int_str(raw_attempt) if raw_attempt is not None else None
        bus_valid = bool(is_https_web and raw_attempt is None and run_id is not None)
        return {
            "repo": repo,
            "run_id": run_id,
            "job_id": None,
            "attempt": attempt,
            "canonical": False,
            "bus_valid": bus_valid,
            "bus_run_id": run_id if bus_valid else None,
        }
    return {
        "repo": repo,
        "run_id": None,
        "job_id": None,
        "attempt": None,
        "canonical": False,
        "bus_valid": False,
        "bus_run_id": None,
    }


def _validate_run_timestamps(
    run: dict[str, Any],
    *,
    require_created_at: bool = True,
) -> tuple[datetime | None, datetime | None, datetime | None, str | None]:
    """Parse and validate ordering of created_at, run_started_at, and updated_at."""
    raw_created = run.get("created_at")
    if raw_created is None:
        if require_created_at:
            return None, None, None, "incomplete_workflow_context"
        created_at: datetime | None = None
    else:
        created_at = _parse_iso_utc(raw_created)
        if created_at is None:
            return None, None, None, "missing_or_invalid_run_timestamps"

    started_at: datetime | None = None
    if run.get("run_started_at") is not None:
        started_at = _parse_iso_utc(run.get("run_started_at"))
        if started_at is None or (created_at is not None and started_at < created_at):
            return None, None, None, "missing_or_invalid_run_timestamps"

    updated_at: datetime | None = None
    if run.get("updated_at") is not None:
        updated_at = _parse_iso_utc(run.get("updated_at"))
        if (
            updated_at is None
            or (created_at is not None and updated_at < created_at)
            or (started_at is not None and updated_at < started_at)
        ):
            return None, None, None, "missing_or_invalid_run_timestamps"

    return created_at, started_at, updated_at, None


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
        "ui-route-e2e",
        "ui-shared-order-e2e",
        "ui-bureau-acceptance-e2e",
        "ui-airport-shared-order-e2e",
    }
)


def _is_waiting_transition_bridge_check(check: Any) -> bool:
    """Mirror github_bus._is_waiting_transition_bridge_check."""
    return (
        isinstance(check, dict)
        and check.get("name") == TRANSITION_BRIDGE_CHECK_NAME
        and _norm_upper(check.get("status")) in {"WAITING", "QUEUED", "PENDING", "REQUESTED"}
    )


def _waiting_transition_bridge_run_ids(checks: list[Any]) -> set[int]:
    """Mirror github_bus._waiting_transition_bridge_run_ids."""
    bridge_ids = {
        run_id
        for check in checks
        if _is_waiting_transition_bridge_check(check)
        and (run_id := _extract_run_id(check.get("detailsUrl"))) is not None
    }
    if not bridge_ids:
        return set()
    active_or_failed_ids = {
        run_id
        for check in checks
        if isinstance(check, dict)
        and (run_id := _extract_run_id(check.get("detailsUrl"))) is not None
        and (
            (
                check.get("name") in INTEG_FULL_CI_INDICATOR_NAMES
                and not (
                    _norm_upper(check.get("status")) == "COMPLETED"
                    and _norm_upper(check.get("conclusion")) == "SKIPPED"
                )
            )
            or _norm_upper(check.get("conclusion")) in FAILED_WORKFLOW_CONCLUSIONS
        )
    }
    return bridge_ids - active_or_failed_ids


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
        and check.get("name") in MANDATORY_SUCCESS_CHECK_NAMES
        and (run_id := _extract_run_id(check.get("detailsUrl"))) is not None
    }
    bridge_non_skipped_ids = {
        run_id
        for check in checks
        if isinstance(check, dict)
        and check.get("name") == TRANSITION_BRIDGE_CHECK_NAME
        and not (
            _norm_upper(check.get("status")) == "COMPLETED"
            and _norm_upper(check.get("conclusion")) == "SKIPPED"
        )
        and (run_id := _extract_run_id(check.get("detailsUrl"))) is not None
    }
    return draft_ids - genuine_ids - bridge_non_skipped_ids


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
    raw_event = run.get("event")
    raw_branch = run.get("head_branch")
    pr_numbers = _extract_pr_numbers(run.get("pull_requests"))
    if (
        not _is_positive_int(workflow_id)
        or not isinstance(raw_event, str)
        or not raw_event.strip()
        or not isinstance(raw_branch, str)
        or not raw_branch.strip()
        or pr_numbers is None
    ):
        return None
    return (workflow_id, raw_event, raw_branch, pr_numbers, is_draft)


def _strict_json_equal(a: Any, b: Any) -> bool:
    """Compare JSON-like payloads with strict value types (bool != int != float)."""
    if type(a) is not type(b):
        return False
    if isinstance(a, dict):
        if len(a) != len(b) or {(type(k), k) for k in a} != {(type(k), k) for k in b}:
            return False
        return all(_strict_json_equal(v, b[k]) for k, v in a.items())
    if isinstance(a, (list, tuple)):
        return len(a) == len(b) and all(
            _strict_json_equal(x, y) for x, y in zip(a, b)
        )
    return a == b


def _has_workflow_run_number_conflict(
    records: list[tuple[int, int, datetime | None]],
) -> bool:
    """Reject duplicate or out-of-order run_number values within one workflow."""
    by_run: dict[int, tuple[int, datetime | None]] = {}
    for rid, run_number, created_at in records:
        if rid in by_run:
            prev_num, prev_created = by_run[rid]
            if prev_num != run_number:
                return True
            if (
                prev_created is not None
                and created_at is not None
                and prev_created != created_at
            ):
                return True
            by_run[rid] = (
                prev_num,
                prev_created if prev_created is not None else created_at,
            )
        else:
            by_run[rid] = (run_number, created_at)

    seen_nums: set[int] = set()
    for run_number, _ in by_run.values():
        if run_number in seen_nums:
            return True
        seen_nums.add(run_number)

    last_order_key: tuple[datetime, int] | None = None
    for rid, (_, created_at) in sorted(by_run.items(), key=lambda item: item[1][0]):
        if created_at is None:
            continue
        order_key = (created_at, rid)
        if last_order_key is not None and order_key <= last_order_key:
            return True
        last_order_key = order_key
    return False


def _index_workflow_runs(
    runs: list[Any],
) -> tuple[dict[int, dict[str, Any]] | None, str | None]:
    by_id: dict[int, dict[str, Any]] = {}
    for row in runs:
        if not isinstance(row, dict) or not _is_positive_int(row.get("id")):
            return None, "invalid_workflow_run_metadata"
        run_id = row["id"]
        if run_id in by_id and not _strict_json_equal(row, by_id[run_id]):
            return None, "conflicting_workflow_run_snapshots"
        by_id[run_id] = row
    return by_id, None


def _matches_workflow_spec(run: dict[str, Any], expected_wf_name: str, expected_wf_path: str) -> bool:
    run_path = str(run.get("path") or "").strip()
    run_name = str(run.get("name") or "").strip()
    return (
        (not run_path or run_path == expected_wf_path)
        and (not run_name or run_name == expected_wf_name)
        and (run_path == expected_wf_path or run_name == expected_wf_name)
    )


def _is_supersedable_cancelled_pr_run(run: dict[str, Any], checks: list[dict[str, Any]]) -> bool:
    """Mirror github_bus._is_supersedable_cancelled_pr_run."""
    if (
        run.get("event") != "pull_request"
        or _norm_upper(run.get("status")) != "COMPLETED"
        or _norm_upper(run.get("conclusion")) != "CANCELLED"
    ):
        return False
    run_id = run.get("id")
    run_checks = [
        check for check in checks
        if isinstance(check, dict) and _extract_run_id(check.get("detailsUrl")) == run_id
    ]
    if not run_checks:
        return True
    non_cancelled_failed = FAILED_WORKFLOW_CONCLUSIONS - {"CANCELLED"}
    failing_checks = [
        check for check in run_checks
        if _norm_upper(check.get("conclusion")) in non_cancelled_failed
    ]
    if not failing_checks:
        return True
    if any(_norm_upper(check.get("conclusion")) != "FAILURE" for check in failing_checks):
        return False
    run_path = str(run.get("path") or "").strip()
    run_name = str(run.get("name") or "").strip()
    no_wf_meta = not run_path and not run_name
    if no_wf_meta or _matches_workflow_spec(run, REQUIRED_CI_WORKFLOW_NAME, REQUIRED_CI_WORKFLOW_PATH):
        scope_rows = [check for check in run_checks if check.get("name") == "Change scope"]
        if (
            scope_rows
            and all(
                _norm_upper(check.get("status")) == "COMPLETED"
                and _norm_upper(check.get("conclusion")) == "CANCELLED"
                for check in scope_rows
            )
            and all(check.get("name") in REQUIRED_CI_CHECK_NAMES for check in failing_checks)
        ):
            return True
    if no_wf_meta or _matches_workflow_spec(run, FULL_CI_WORKFLOW_NAME, FULL_CI_WORKFLOW_PATH):
        cand_rows = [check for check in run_checks if check.get("name") == "candidate"]
        if (
            cand_rows
            and all(
                _norm_upper(check.get("status")) == "COMPLETED"
                and _norm_upper(check.get("conclusion")) == "CANCELLED"
                for check in cand_rows
            )
            and all(check.get("name") == FULL_CI_CHECK_NAME for check in failing_checks)
        ):
            return True
    return False


def _has_run_failure_evidence(run: dict[str, Any], checks: list[dict[str, Any]]) -> bool:
    if _norm_upper(run.get("conclusion")) in FAILED_WORKFLOW_CONCLUSIONS:
        return True
    run_id = run.get("id")
    return any(
        isinstance(check, dict)
        and _extract_run_id(check.get("detailsUrl")) == run_id
        and _norm_upper(check.get("conclusion")) in FAILED_WORKFLOW_CONCLUSIONS
        for check in checks
    )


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
    non_draft_runs_by_base: dict[tuple[Any, ...], list[dict[str, Any]]] = {}
    context_incomplete = False

    for run_id in observed_ids:
        run = by_id.get(run_id)
        if not run:
            continue
        if run.get("head_sha") != head_sha or run.get("head_branch") != head_branch:
            continue
        created = _parse_iso_utc(run.get("created_at"))
        is_draft_run = run_id in draft_run_ids
        context = _workflow_context(run, is_draft_run)
        if not created or context is None:
            context_incomplete = True
            continue
        if not is_draft_run:
            non_draft_runs_by_base.setdefault(context[:-1], []).append(run)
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
        is_draft_run = run_id in draft_run_ids
        context = _workflow_context(run, is_draft_run)
        if not created or context is None:
            context_incomplete = True
            continue
        if not is_draft_run:
            non_draft_runs_by_base.setdefault(context[:-1], []).append(run)
        previous = latest.get(context)
        if previous is None and not is_pr_run:
            continue
        if previous is None or (created, run_id) > (
            _parse_iso_utc(previous.get("created_at")),
            previous["id"],
        ):
            latest[context] = run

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
        draft_order = (_parse_iso_utc(draft_run.get("created_at")), draft_run["id"])
        non_draft_order = (_parse_iso_utc(non_draft_run.get("created_at")), non_draft_run["id"])
        if draft_order <= non_draft_order:
            continue
        if not _is_supersedable_cancelled_pr_run(non_draft_run, checks):
            continue
        earlier_runs = sorted(
            (
                r for r in non_draft_runs_by_base.get(base_context, ())
                if (_parse_iso_utc(r.get("created_at")), r["id"]) < draft_order
            ),
            key=lambda r: (_parse_iso_utc(r.get("created_at")), r["id"]),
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

    surviving_ids = {run["id"] for run in latest.values()}
    superseded_ids = {
        run_id
        for run_id, context in contexts.items()
        if (winner := latest.get(context)) is None or winner["id"] != run_id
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


def _is_non_actions_check_type(check: dict[str, Any]) -> bool:
    """True when a check explicitly declares a non-CheckRun typename or StatusContext state."""
    typename = check.get("__typename")
    if typename is not None and typename != "CheckRun":
        return True
    if check.get("state") is not None:
        return True
    return False


def _merge_repo_identity(target: dict[str, Any], incoming: dict[str, Any]) -> bool:
    """Merge non-None repo identity fields; return False on any contradiction."""
    for key in _REPO_IDENTITY_KEYS:
        val = incoming.get(key)
        if val is None:
            continue
        prev = target.get(key)
        if prev is not None and prev != val:
            return False
        target[key] = val
    return True


def _repo_identities_conflict(a: dict[str, Any], b: dict[str, Any]) -> bool:
    return any(
        a.get(key) is not None and b.get(key) is not None and a[key] != b[key]
        for key in _REPO_IDENTITY_KEYS
    )


def _has_sibling_check_conflict(
    checks: list[dict[str, Any]],
    candidate_index: int,
    *,
    repo_slug: str,
    workflow_name: str,
    check_name: str,
    check_conclusion: str,
    run_id: int,
    job_id: int,
    check_started_at: datetime | None,
    check_completed_at: datetime | None,
    surviving_run_ids: set[int],
    valid_prev_attempt_job_ids: set[int] | frozenset[int] = frozenset(),
) -> str | None:
    for other_index, other in enumerate(checks):
        if other_index == candidate_index:
            continue
        other_url = other.get("detailsUrl")
        other_run_id: int | None = None
        if isinstance(other_url, str):
            other_parsed = _parse_github_actions_check_url(other_url.strip())
            if other_parsed is not None:
                parsed_run_id = other_parsed["run_id"]
                other_run_id = parsed_run_id
                if parsed_run_id == run_id:
                    other_repo = other_parsed["repo"]
                    other_jid = other_parsed["job_id"]
                    if other_repo != repo_slug:
                        return "identity_mismatch_repo"
                    if not other_parsed["canonical"] or other_jid is None:
                        return "attempt_job_identity_mismatch"
                    if other_jid == job_id:
                        if (
                            _non_empty_str(other.get("workflowName")) != workflow_name
                            or other.get("name") != check_name
                        ):
                            return "source_conflict_sibling_check"
                        if _norm_upper(other.get("conclusion")) != check_conclusion:
                            return "source_conflict_sibling_check"
                        if _norm_upper(other.get("status")) not in (
                            {"COMPLETED"} | IN_FLIGHT_WORKFLOW_STATUSES
                        ):
                            return "source_conflict_sibling_check"
                        other_started_raw = other.get("startedAt")
                        parsed_other_started: datetime | None = None
                        if other_started_raw not in (None, ""):
                            parsed_other_started = _parse_iso_utc(other_started_raw)
                            if parsed_other_started is None or (
                                check_started_at is not None
                                and parsed_other_started != check_started_at
                            ):
                                return "source_conflict_sibling_check"
                        other_completed_raw = other.get("completedAt")
                        parsed_other_completed: datetime | None = None
                        if other_completed_raw not in (None, ""):
                            parsed_other_completed = _parse_iso_utc(other_completed_raw)
                            if parsed_other_completed is None or (
                                check_completed_at is not None
                                and parsed_other_completed != check_completed_at
                            ):
                                return "source_conflict_sibling_check"
                        if (
                            parsed_other_started is not None
                            and check_completed_at is not None
                            and check_completed_at < parsed_other_started
                        ) or (
                            check_started_at is not None
                            and parsed_other_completed is not None
                            and parsed_other_completed < check_started_at
                        ):
                            return "source_conflict_timestamp"
                        continue
                    if other_jid in valid_prev_attempt_job_ids:
                        continue
        other_workflow = _non_empty_str(other.get("workflowName")) or ""
        other_name = _non_empty_str(other.get("name")) or ""
        if other_workflow != workflow_name or other_name != (_non_empty_str(check_name) or ""):
            continue
        if (
            other_run_id is not None
            and other_run_id != run_id
            and other_run_id not in surviving_run_ids
        ):
            continue
        other_status = _norm_upper(other.get("status"))
        other_conclusion = _norm_upper(other.get("conclusion"))
        if other_conclusion in FAILED_WORKFLOW_CONCLUSIONS:
            return "source_conflict_sibling_check"
        if other_status in IN_FLIGHT_WORKFLOW_STATUSES and not other_conclusion:
            return "source_conflict_sibling_check"
        if other_run_id is None and other_conclusion and other_conclusion != check_conclusion:
            return "source_conflict_sibling_check"
        other_started = _parse_iso_utc(other.get("startedAt"))
        if (
            check_started_at is not None
            and other_started is not None
            and other_started > check_started_at
        ):
            return "source_conflict_sibling_check"
        if other_run_id == run_id:
            other_job_parts = _extract_job_url_parts(other_url)
            if other_job_parts is not None and other_job_parts[2] != job_id:
                return "source_conflict_sibling_check"
    return None


def _validate_pr_entries(
    prs: Any,
    *,
    repo_slug: str,
    head_sha: str | None = None,
    head_branch: str | None = None,
    pr_number: int | None = None,
) -> tuple[tuple[int, ...] | None, dict[int, int], dict[str, Any], str | None]:
    """Validate GitHub pull_requests entries for internal and repo consistency.

    Returns ``(sorted_pr_numbers, pr_ids_by_number, repo_identity, error_reason)``.
    """
    if not isinstance(prs, list):
        return None, {}, {}, None
    numbers: list[int] = []
    pr_ids: dict[int, int] = {}
    pr_numbers_by_id: dict[int, int] = {}
    repo_identity: dict[str, Any] = {}
    all_numbers_valid = True
    for pr in prs:
        if not isinstance(pr, dict):
            all_numbers_valid = False
            continue
        pr_num = pr.get("number")
        has_valid_num = _is_positive_int(pr_num)
        if has_valid_num:
            numbers.append(pr_num)
        else:
            all_numbers_valid = False
        raw_pr_id = pr.get("id")
        if raw_pr_id is not None:
            if not _is_positive_int(raw_pr_id):
                return None, {}, {}, "identity_mismatch_pull_requests"
            if has_valid_num:
                if pr_num in pr_ids and pr_ids[pr_num] != raw_pr_id:
                    return None, {}, {}, "identity_mismatch_pull_requests"
                if raw_pr_id in pr_numbers_by_id and pr_numbers_by_id[raw_pr_id] != pr_num:
                    return None, {}, {}, "identity_mismatch_pull_requests"
                pr_ids[pr_num] = raw_pr_id
                pr_numbers_by_id[raw_pr_id] = pr_num
        pr_url = pr.get("url")
        if pr_url is not None:
            if not isinstance(pr_url, str):
                return None, {}, {}, "identity_mismatch_repo"
            pr_match = _PR_API_URL_RE.fullmatch(pr_url.strip())
            if not pr_match or pr_match.group("repo") != repo_slug:
                return None, {}, {}, "identity_mismatch_repo"
            if _parse_positive_int_str(pr_match.group("number")) != pr_num:
                return None, {}, {}, "identity_mismatch_pull_requests"
        pr_html_url = pr.get("html_url")
        if pr_html_url is not None:
            if not isinstance(pr_html_url, str):
                return None, {}, {}, "identity_mismatch_repo"
            pr_html_match = _PR_URL_RE.fullmatch(pr_html_url.strip())
            if not pr_html_match or pr_html_match.group("repo") != repo_slug:
                return None, {}, {}, "identity_mismatch_repo"
            if _parse_positive_int_str(pr_html_match.group("number")) != pr_num:
                return None, {}, {}, "identity_mismatch_pull_requests"
        pr_head = pr.get("head")
        if pr_head is not None:
            if not isinstance(pr_head, dict):
                return None, {}, {}, "identity_mismatch_pull_requests"
            pr_head_sha = pr_head.get("sha")
            if pr_head_sha is not None and head_sha is not None:
                if not isinstance(pr_head_sha, str) or pr_head_sha != head_sha:
                    return None, {}, {}, "identity_mismatch_pull_requests"
            pr_head_ref = pr_head.get("ref")
            if pr_head_ref is not None and head_branch is not None:
                clean_ref = _non_empty_str(pr_head_ref)
                if clean_ref is None:
                    return None, {}, {}, "identity_mismatch_pull_requests"
                if (pr_number is None or pr_num == pr_number) and clean_ref != head_branch:
                    return None, {}, {}, "identity_mismatch_pull_requests"
            pr_head_repo = pr_head.get("repo")
            if pr_head_repo is not None:
                ok, parsed_repo_identity = _validate_repo_dict(pr_head_repo, repo_slug)
                if not ok or not _merge_repo_identity(repo_identity, parsed_repo_identity):
                    return None, {}, {}, "identity_mismatch_repo"
        pr_base = pr.get("base")
        if pr_base is not None:
            if not isinstance(pr_base, dict):
                return None, {}, {}, "identity_mismatch_pull_requests"
            pr_base_repo = pr_base.get("repo")
            if pr_base_repo is not None:
                ok, parsed_repo_identity = _validate_repo_dict(pr_base_repo, repo_slug)
                if not ok or not _merge_repo_identity(repo_identity, parsed_repo_identity):
                    return None, {}, {}, "identity_mismatch_repo"
    return (
        tuple(sorted(numbers)) if all_numbers_valid else None,
        pr_ids,
        repo_identity,
        None,
    )


def _has_unassociated_pr_run_conflict(
    runs_by_id: dict[int, dict[str, Any]],
    *,
    repo_slug: str,
    pr_number: int | None,
    target_run_id: int,
    target_workflow_id: int,
    target_created_at: datetime,
    head_sha: str,
    head_branch: str,
    draft_run_ids: set[int],
    observed_run_ids: set[int],
) -> str | None:
    """Reject when an unassociated or contradictory PR run cannot be ruled out."""
    for other_id, other_run in runs_by_id.items():
        if other_id == target_run_id or other_id in draft_run_ids:
            continue
        if other_run.get("head_sha") != head_sha or other_run.get("head_branch") != head_branch:
            continue
        raw_other_event = other_run.get("event")
        other_event: str | None = None
        if raw_other_event is not None:
            other_event = _exact_event_str(raw_other_event)
            if other_event is None or (
                other_event.lower() in _PR_EVENT_NAMES
                and other_event not in _PR_EVENT_NAMES
            ):
                return "identity_mismatch_event"
        raw_prs = other_run.get("pull_requests")
        other_prs, _, _, pr_err = _validate_pr_entries(
            raw_prs,
            repo_slug=repo_slug,
            head_sha=head_sha,
            head_branch=head_branch,
            pr_number=pr_number,
        )
        if other_event not in _PR_EVENT_NAMES:
            if raw_prs is not None and pr_err is not None:
                return pr_err
            continue
        if pr_err is not None:
            return pr_err
        if other_prs is None:
            return "unassociated_pull_request_run"
        if other_prs:
            continue
        if other_run.get("workflow_id") == target_workflow_id:
            other_created = _parse_iso_utc(other_run.get("created_at"))
            if other_created is None or (other_created, other_id) > (
                target_created_at,
                target_run_id,
            ):
                return "unassociated_pull_request_run"
        elif other_id not in observed_run_ids:
            if (
                _norm_upper(other_run.get("status")) != "COMPLETED"
                or _norm_upper(other_run.get("conclusion")) not in SUCCESSFUL_WORKFLOW_CONCLUSIONS
            ):
                return "unassociated_pull_request_run"
    return None


def _has_unadopted_associated_pr_run_conflict(
    runs_by_id: dict[int, dict[str, Any]],
    *,
    pr_number: int | None,
    target_run_id: int,
    target_pr_numbers: tuple[int, ...],
    head_sha: str,
    head_branch: str,
    draft_run_ids: set[int],
    surviving_run_ids: set[int],
    superseded_run_ids: set[int],
) -> str | None:
    """Reject when an unadopted _PR_EVENT_NAMES run explicitly linked to this PR is unresolved."""
    surviving_contexts: set[tuple[Any, ...]] = set()
    for surv_id in surviving_run_ids:
        surv_run = runs_by_id.get(surv_id)
        if surv_run is None or surv_id in draft_run_ids:
            continue
        surv_ctx = _workflow_context(surv_run, False)
        if surv_ctx is not None:
            surviving_contexts.add(surv_ctx)

    unadopted_by_context: dict[
        tuple[Any, ...],
        list[tuple[datetime, int, dict[str, Any], datetime | None, datetime | None]],
    ] = {}
    for other_id, other_run in runs_by_id.items():
        if (
            other_id == target_run_id
            or other_id in draft_run_ids
            or other_id in surviving_run_ids
            or other_id in superseded_run_ids
        ):
            continue
        if other_run.get("head_sha") != head_sha or other_run.get("head_branch") != head_branch:
            continue
        raw_other_event = other_run.get("event")
        other_prs = _extract_pr_numbers(other_run.get("pull_requests"))
        associated_with_this_pr = bool(other_prs) and (
            (pr_number is not None and pr_number in other_prs)
            or (pr_number is None and bool(set(other_prs) & set(target_pr_numbers)))
        )
        if raw_other_event is None:
            if associated_with_this_pr:
                return "incomplete_workflow_context"
            continue
        other_event = _exact_event_str(raw_other_event)
        if other_event is None or (
            other_event.lower() in _PR_EVENT_NAMES
            and other_event not in _PR_EVENT_NAMES
        ):
            return "identity_mismatch_event"
        if other_event not in _PR_EVENT_NAMES:
            continue
        if not associated_with_this_pr:
            continue
        context = _workflow_context(other_run, False)
        if context is None:
            return "incomplete_workflow_context"
        if context in surviving_contexts:
            continue
        other_created, other_started, other_updated, ts_err = _validate_run_timestamps(
            other_run,
            require_created_at=True,
        )
        if ts_err is not None or other_created is None:
            return ts_err or "incomplete_workflow_context"
        unadopted_by_context.setdefault(context, []).append(
            (other_created, other_id, other_run, other_started, other_updated)
        )

    for entries in unadopted_by_context.values():
        entries.sort(key=lambda item: (item[0], item[1]))
        latest_created, _, latest_run, latest_started, _ = entries[-1]
        if (
            _norm_upper(latest_run.get("status")) != "COMPLETED"
            or _norm_upper(latest_run.get("conclusion")) not in SUCCESSFUL_WORKFLOW_CONCLUSIONS
        ):
            return "unresolved_pull_request_run"
        latest_attempt = latest_run.get("run_attempt")
        if latest_attempt is not None and not _is_positive_int(latest_attempt):
            return "invalid_workflow_run_metadata"
        latest_effective_start = (
            latest_started
            if (_is_positive_int(latest_attempt) and latest_attempt >= 2 and latest_started is not None)
            else latest_created
        )
        for _, _, earlier_run, earlier_started, earlier_updated in entries[:-1]:
            earlier_attempt = earlier_run.get("run_attempt")
            if earlier_attempt is not None and not _is_positive_int(earlier_attempt):
                return "invalid_workflow_run_metadata"
            if earlier_attempt == 1:
                if earlier_run.get("previous_attempt_url") is not None:
                    return "identity_mismatch_attempt"
                continue
            earlier_completed = _norm_upper(earlier_run.get("status")) == "COMPLETED"
            is_later_rerun = (
                not earlier_completed
                or (earlier_started is not None and earlier_started >= latest_effective_start)
                or earlier_updated is None
                or earlier_updated >= latest_effective_start
            )
            if is_later_rerun and not (
                earlier_completed and _norm_upper(earlier_run.get("conclusion")) == "SUCCESS"
            ):
                return "run_superseded_by_later_rerun"
    return None


def _validate_run_observed_checks(
    check_entries: list[tuple[int, dict[str, Any], int, int | None]],
    *,
    run_name: str | None,
    run_attempt: Any,
    run_created: datetime | None,
    run_started: datetime | None,
    run_updated: datetime | None,
    run_completed: bool,
    run_conclusion: str,
    candidate_index_set: set[int] | frozenset[int] = frozenset(),
    later_rerun_mode: bool = False,
) -> tuple[str | None, set[int], set[int]]:
    """Validate observed Actions checks belonging to a retained run or later rerun."""
    deferred_g1: set[int] = set()
    deferred_ts: set[int] = set()
    by_job_id: dict[
        int,
        list[tuple[int, int, str | None, str | None, str, str, datetime | None, datetime | None]],
    ] = {}
    for chk_idx, chk, chk_job_id, url_attempt in check_entries:
        if (
            url_attempt is not None
            and _is_positive_int(run_attempt)
            and url_attempt != run_attempt
        ):
            return "identity_mismatch_attempt", set(), set()
        chk_wf_raw = chk.get("workflowName")
        if chk_wf_raw is not None:
            if not isinstance(chk_wf_raw, str):
                return "identity_mismatch_workflow", set(), set()
            chk_wf = chk_wf_raw.strip()
            if chk_wf and run_name is not None and chk_wf != run_name:
                return "identity_mismatch_workflow", set(), set()
        chk_started: datetime | None = None
        chk_started_raw = chk.get("startedAt")
        if chk_started_raw not in (None, ""):
            chk_started = _parse_iso_utc(chk_started_raw)
            if chk_started is None:
                return "source_conflict_timestamp", set(), set()
        chk_completed: datetime | None = None
        chk_completed_raw = chk.get("completedAt")
        if chk_completed_raw not in (None, ""):
            chk_completed = _parse_iso_utc(chk_completed_raw)
            if chk_completed is None:
                return "source_conflict_timestamp", set(), set()
        if _ends_before_start(
            chk_started, chk_completed, chk.get("status"), chk.get("conclusion")
        ):
            return "source_conflict_timestamp", set(), set()
        for ts in (chk_started, chk_completed):
            if ts is None:
                continue
            if run_created is not None and ts < run_created:
                return "source_conflict_timestamp", set(), set()
            if run_completed and run_updated is not None and ts > run_updated:
                return "source_conflict_timestamp", set(), set()
        raw_chk_name = chk.get("name")
        if not isinstance(raw_chk_name, str) or not raw_chk_name.strip():
            return "missing_check_identity", set(), set()
        if _is_draft_checkpoint_name_variant(raw_chk_name):
            return "draft_checkpoint_run", set(), set()
        if _is_ambiguous_draft_or_full_ci_name(raw_chk_name):
            return "identity_mismatch_name", set(), set()
        row = (
            chk_idx,
            chk_job_id,
            raw_chk_name,
            _non_empty_str(chk_wf_raw),
            _norm_upper(chk.get("status")),
            _norm_upper(chk.get("conclusion")),
            chk_started,
            chk_completed,
        )
        by_job_id.setdefault(chk_job_id, []).append(row)

    job_agg: dict[
        int,
        tuple[str | None, str | None, set[str], str, datetime | None, datetime | None],
    ] = {}
    for jid, rows in by_job_id.items():
        names = {r[2] for r in rows}
        wf_names = {r[3] for r in rows}
        statuses = {r[4] for r in rows}
        conclusions = {r[5] for r in rows}
        started_set = {r[6] for r in rows if r[6] is not None}
        completed_set = {r[7] for r in rows if r[7] is not None}
        if (
            len(names) > 1
            or len(wf_names) > 1
            or len(conclusions) > 1
            or len(started_set) > 1
            or len(completed_set) > 1
        ):
            return "source_conflict_sibling_check", set(), set()
        agg_started = next(iter(started_set), None)
        agg_completed = next(iter(completed_set), None)
        rep_name = next(iter(names))
        rep_wf = next(iter(wf_names))
        rep_conclusion = next(iter(conclusions))
        if _ends_before_start(
            agg_started,
            agg_completed,
            "COMPLETED" if statuses == {"COMPLETED"} else "",
            rep_conclusion,
        ):
            return "source_conflict_timestamp", set(), set()
        if len(statuses) > 1:
            inflight_indices = {
                r[0] for r in rows if r[4] in IN_FLIGHT_WORKFLOW_STATUSES
            }
            if (
                statuses <= ({"COMPLETED"} | IN_FLIGHT_WORKFLOW_STATUSES)
                and rep_conclusion in SUCCESSFUL_WORKFLOW_CONCLUSIONS
                and inflight_indices
                and inflight_indices.issubset(candidate_index_set)
            ):
                deferred_g1.update(inflight_indices)
            else:
                return "source_conflict_sibling_check", set(), set()
        job_agg[jid] = (
            rep_name,
            rep_wf,
            statuses,
            rep_conclusion,
            agg_started,
            agg_completed,
        )

    by_name_job_ids: dict[
        str, list[tuple[int, str | None, set[str], datetime | None, datetime | None]]
    ] = {}
    for jid, (
        rep_name,
        rep_wf,
        rep_statuses,
        _rep_conclusion,
        agg_started,
        agg_completed,
    ) in job_agg.items():
        by_name_job_ids.setdefault(rep_name or "", []).append(
            (jid, rep_wf, rep_statuses, agg_started, agg_completed)
        )

    valid_prev_attempt_job_ids: set[int] = set()
    for rep_name, summaries in by_name_job_ids.items():
        if len(summaries) <= 1:
            continue
        if not rep_name or not (
            _is_positive_int(run_attempt)
            and run_attempt >= 2
            and len(summaries) <= run_attempt
        ):
            return "source_conflict_sibling_check", set(), set()
        if len({s[1] for s in summaries}) > 1:
            return "source_conflict_sibling_check", set(), set()
        if any(s[3] is None for s in summaries):
            return "source_conflict_sibling_check", set(), set()
        if len({s[3] for s in summaries}) != len(summaries):
            return "source_conflict_sibling_check", set(), set()
        ordered = sorted(summaries, key=lambda s: s[3])
        for i in range(len(ordered) - 1):
            prev_jid, _, prev_statuses, prev_started, prev_completed = ordered[i]
            next_started = ordered[i + 1][3]
            if (
                prev_statuses != {"COMPLETED"}
                or prev_completed is None
                or prev_completed > next_started
                or (
                    run_started is not None
                    and (prev_started >= run_started or prev_completed > run_started)
                )
            ):
                return "source_conflict_sibling_check", set(), set()
            valid_prev_attempt_job_ids.add(prev_jid)

    current_attempt_jids = [
        jid for jid in job_agg if jid not in valid_prev_attempt_job_ids
    ]
    if valid_prev_attempt_job_ids:
        current_starts: list[datetime] = []
        if run_started is not None:
            current_starts.append(run_started)
        for jid in current_attempt_jids:
            _, _, _, _, agg_started, agg_completed = job_agg[jid]
            if agg_started is not None:
                current_starts.append(agg_started)
            elif agg_completed is not None:
                current_starts.append(agg_completed)
        if current_starts:
            earliest_current_start = min(current_starts)
            for prev_jid in valid_prev_attempt_job_ids:
                prev_started, prev_completed = job_agg[prev_jid][4], job_agg[prev_jid][5]
                if (
                    prev_started is None
                    or prev_completed is None
                    or prev_started >= earliest_current_start
                    or prev_completed > earliest_current_start
                ):
                    return "source_conflict_sibling_check", set(), set()

    if later_rerun_mode:
        for jid in current_attempt_jids:
            rep_name, _, _, rep_conclusion, _, _ = job_agg[jid]
            if _mandatory_check_invalid_conclusion_reason(rep_name) is not None:
                if rep_conclusion != "SUCCESS":
                    return "run_superseded_by_later_rerun", set(), set()
                if run_completed and run_conclusion != "SUCCESS":
                    return "run_superseded_by_later_rerun", set(), set()
        if valid_prev_attempt_job_ids and run_started is None:
            for prev_jid in valid_prev_attempt_job_ids:
                rep_name, _, _, rep_conclusion, _, _ = job_agg[prev_jid]
                if (
                    _mandatory_check_invalid_conclusion_reason(rep_name) is not None
                    and rep_conclusion != "SUCCESS"
                ):
                    return "run_superseded_by_later_rerun", set(), set()

    is_rerun = _is_positive_int(run_attempt) and run_attempt >= 2
    needs_attempt_ts_basis = (
        is_rerun or run_attempt is None or run_started is not None
    )
    deferred_ts_jids: set[int] = set()
    for jid in current_attempt_jids:
        _, _, _, rep_conclusion, agg_started, agg_completed = job_agg[jid]
        if run_started is not None:
            for ts in (agg_started, agg_completed):
                if ts is not None and ts < run_started:
                    return "source_conflict_timestamp", set(), set()
        if needs_attempt_ts_basis:
            if rep_conclusion != "SKIPPED" and (
                agg_started is None or agg_completed is None
            ):
                cand_rows = {
                    r[0] for r in by_job_id[jid] if r[0] in candidate_index_set
                }
                if cand_rows:
                    deferred_ts.update(cand_rows)
                    deferred_ts_jids.add(jid)
                else:
                    return "source_conflict_timestamp", set(), set()
    if needs_attempt_ts_basis and current_attempt_jids:
        if not any(
            job_agg[jid][4] is not None
            or job_agg[jid][5] is not None
            or jid in deferred_ts_jids
            for jid in current_attempt_jids
        ):
            return "source_conflict_timestamp", set(), set()

    if not later_rerun_mode:
        for jid in current_attempt_jids:
            rep_name, _, _, rep_conclusion, _, _ = job_agg[jid]
            mandatory_reason = _mandatory_check_invalid_conclusion_reason(rep_name)
            if mandatory_reason is not None:
                if rep_conclusion in _NON_SUCCESS_PASSING_CONCLUSIONS:
                    return mandatory_reason, set(), set()
                if run_completed and run_conclusion in _NON_SUCCESS_PASSING_CONCLUSIONS:
                    return mandatory_reason, set(), set()

    return None, deferred_g1, deferred_ts


def _validate_later_rerun_other_checks(
    other_checks: list[dict[str, Any]],
    *,
    other_id: int,
    other_run: dict[str, Any],
    other_attempt: Any,
    other_created: datetime | None,
    other_started: datetime | None,
    other_updated: datetime | None,
    repo_slug: str | None = None,
) -> str | None:
    """Validate observed checks on an identified later rerun using retained-run checks."""
    if not other_checks:
        return None
    for c in other_checks:
        if (
            _norm_upper(c.get("status")) != "COMPLETED"
            or _norm_upper(c.get("conclusion")) not in SUCCESSFUL_WORKFLOW_CONCLUSIONS
        ):
            return "run_superseded_by_later_rerun"

    raw_run_name = other_run.get("name")
    other_run_name = _non_empty_str(raw_run_name)
    if raw_run_name is not None and other_run_name is None:
        return "identity_mismatch_workflow"
    other_run_raw_path = other_run.get("path")
    other_run_path = _non_empty_str(other_run_raw_path)

    check_entries: list[tuple[int, dict[str, Any], int, int | None]] = []
    for c_idx, c in enumerate(other_checks):
        raw_chk_name = c.get("name")
        if _is_draft_checkpoint_name_variant(raw_chk_name):
            return "draft_checkpoint_run"
        if _is_ambiguous_draft_or_full_ci_name(raw_chk_name):
            return "identity_mismatch_name"
        if _is_non_actions_check_type(c):
            return "non_actions_check_type"
        raw_url = c.get("detailsUrl")
        if not isinstance(raw_url, str) or not raw_url.strip():
            return "invalid_job_details_url"
        parsed = _parse_github_actions_check_url(raw_url.strip())
        if parsed is None or parsed["repo"] is None:
            return "invalid_job_details_url"
        if repo_slug is not None and parsed["repo"] != repo_slug:
            return "identity_mismatch_repo"
        if (
            parsed["attempt"] is not None
            and _is_positive_int(other_attempt)
            and parsed["attempt"] != other_attempt
        ):
            return "identity_mismatch_attempt"
        if (
            not parsed["canonical"]
            or parsed["run_id"] != other_id
            or parsed["job_id"] is None
        ):
            return "invalid_job_details_url"
        expected_wf = _mandatory_check_expected_workflow(raw_chk_name)
        if expected_wf is not None:
            exp_wf_name, exp_wf_path = expected_wf
            chk_wf_raw = c.get("workflowName")
            if (
                not isinstance(chk_wf_raw, str)
                or _non_empty_str(chk_wf_raw) != exp_wf_name
                or other_run_name != exp_wf_name
                or (other_run_raw_path is not None and other_run_path != exp_wf_path)
            ):
                return "identity_mismatch_workflow"
        check_entries.append((c_idx, c, parsed["job_id"], parsed["attempt"]))

    err, _, _ = _validate_run_observed_checks(
        check_entries,
        run_name=other_run_name,
        run_attempt=other_attempt,
        run_created=other_created,
        run_started=other_started,
        run_updated=other_updated,
        run_completed=_norm_upper(other_run.get("status")) == "COMPLETED",
        run_conclusion=_norm_upper(other_run.get("conclusion")),
        candidate_index_set=frozenset(),
        later_rerun_mode=True,
    )
    return err


def _has_later_rerun_conflict(
    runs_by_id: dict[int, dict[str, Any]],
    checks: list[dict[str, Any]],
    *,
    target_run_id: int,
    target_workflow_id: int,
    target_event: str,
    target_pr_numbers: tuple[int, ...],
    target_effective_start: datetime,
    target_updated_ats: tuple[datetime, ...],
    head_sha: str,
    head_branch: str,
    pr_number: int | None,
    draft_run_ids: set[int],
    repo_slug: str | None = None,
) -> str | None:
    """Reject when an earlier-created same-workflow run had a later rerun."""
    checks_by_run_id: dict[int, list[dict[str, Any]]] = {}
    for check in checks:
        raw_url = check.get("detailsUrl")
        if not isinstance(raw_url, str) or not raw_url.strip():
            continue
        parsed = _parse_github_actions_check_url(raw_url.strip())
        if parsed is not None and parsed["run_id"] is not None:
            checks_by_run_id.setdefault(parsed["run_id"], []).append(check)

    for other_id, other_run in runs_by_id.items():
        if other_id == target_run_id or other_id in draft_run_ids:
            continue
        if other_run.get("head_sha") != head_sha or other_run.get("head_branch") != head_branch:
            continue
        if other_run.get("workflow_id") != target_workflow_id:
            continue

        other_event = _exact_event_str(other_run.get("event"))
        other_prs = _extract_pr_numbers(other_run.get("pull_requests"))
        same_context = other_event == target_event and other_prs == target_pr_numbers
        same_pr_stream = other_event in _PR_EVENT_NAMES and (
            other_prs is None
            or not other_prs
            or (pr_number is not None and pr_number in other_prs)
        )
        if not same_context and not same_pr_stream:
            continue

        other_attempt = other_run.get("run_attempt")
        if other_attempt is not None and not _is_positive_int(other_attempt):
            return "invalid_workflow_run_metadata"
        if other_attempt == 1:
            if other_run.get("previous_attempt_url") is not None:
                return "identity_mismatch_attempt"
            continue

        other_created, other_started, other_updated, ts_err = _validate_run_timestamps(
            other_run,
            require_created_at=True,
        )
        if ts_err is not None or other_created is None:
            return ts_err or "incomplete_workflow_context"

        other_checks = checks_by_run_id.get(other_id, [])
        other_check_timestamps: list[datetime] = []
        for c in other_checks:
            c_started: datetime | None = None
            raw_cs = c.get("startedAt")
            if raw_cs not in (None, ""):
                c_started = _parse_iso_utc(raw_cs)
                if c_started is None:
                    return "source_conflict_timestamp"
                other_check_timestamps.append(c_started)
            c_completed: datetime | None = None
            raw_cc = c.get("completedAt")
            if raw_cc not in (None, ""):
                c_completed = _parse_iso_utc(raw_cc)
                if c_completed is None:
                    return "source_conflict_timestamp"
                other_check_timestamps.append(c_completed)
            if _ends_before_start(c_started, c_completed, c.get("status"), c.get("conclusion")):
                return "source_conflict_timestamp"
        latest_other_check_ts = max(other_check_timestamps) if other_check_timestamps else None
        other_run_completed = _norm_upper(other_run.get("status")) == "COMPLETED"
        any_other_check_inflight = any(
            _norm_upper(c.get("status")) in IN_FLIGHT_WORKFLOW_STATUSES
            for c in other_checks
        )
        is_later_rerun = (
            not other_run_completed
            or any_other_check_inflight
            or (other_started is not None and other_started >= target_effective_start)
            or (latest_other_check_ts is not None and latest_other_check_ts >= target_effective_start)
            or other_updated is None
            or other_updated >= target_effective_start
        )

        if not is_later_rerun:
            continue

        if other_event in _PR_EVENT_NAMES and (other_prs is None or not other_prs):
            return "unassociated_pull_request_run"

        other_run_clean_success = (
            _norm_upper(other_run.get("status")) == "COMPLETED"
            and _norm_upper(other_run.get("conclusion")) == "SUCCESS"
        )
        if not other_run_clean_success:
            return "run_superseded_by_later_rerun"
        other_checks_err = _validate_later_rerun_other_checks(
            other_checks,
            other_id=other_id,
            other_run=other_run,
            other_attempt=other_attempt,
            other_created=other_created,
            other_started=other_started,
            other_updated=other_updated,
            repo_slug=repo_slug,
        )
        if other_checks_err is not None:
            return other_checks_err

    return None


def _has_surviving_workflows_later_rerun_conflict(
    runs_by_id: dict[int, dict[str, Any]],
    checks: list[dict[str, Any]],
    *,
    surviving_run_ids: set[int],
    target_run_id: int,
    target_workflow_id: int,
    target_event: str,
    target_pr_numbers: tuple[int, ...],
    target_effective_start: datetime | None,
    target_updated_ats: tuple[datetime, ...],
    head_sha: str,
    head_branch: str,
    pr_number: int | None,
    draft_run_ids: set[int],
    repo_slug: str | None = None,
) -> str | None:
    """Check every retained non-draft workflow run for a later unresolved rerun."""
    for surv_id in sorted(surviving_run_ids):
        if surv_id in draft_run_ids:
            continue
        if surv_id == target_run_id:
            if target_effective_start is None:
                continue
            err = _has_later_rerun_conflict(
                runs_by_id,
                checks,
                target_run_id=target_run_id,
                target_workflow_id=target_workflow_id,
                target_event=target_event,
                target_pr_numbers=target_pr_numbers,
                target_effective_start=target_effective_start,
                target_updated_ats=target_updated_ats,
                head_sha=head_sha,
                head_branch=head_branch,
                pr_number=pr_number,
                draft_run_ids=draft_run_ids,
                repo_slug=repo_slug,
            )
            if err is not None:
                return err
            continue

        surv_run = runs_by_id.get(surv_id)
        if surv_run is None:
            continue
        surv_wf_id = surv_run.get("workflow_id")
        surv_event = _exact_event_str(surv_run.get("event"))
        surv_prs = _extract_pr_numbers(surv_run.get("pull_requests"))
        surv_created, surv_started, surv_updated, ts_err = _validate_run_timestamps(
            surv_run,
            require_created_at=True,
        )
        if (
            ts_err is not None
            or not _is_positive_int(surv_wf_id)
            or surv_event is None
            or surv_prs is None
            or surv_created is None
        ):
            return ts_err or "incomplete_workflow_context"
        surv_attempt = surv_run.get("run_attempt")
        surv_effective_start = (
            surv_started
            if (_is_positive_int(surv_attempt) and surv_attempt >= 2 and surv_started is not None)
            else surv_created
        )
        surv_updated_ats = (surv_updated,) if surv_updated is not None else ()
        err = _has_later_rerun_conflict(
            runs_by_id,
            checks,
            target_run_id=surv_id,
            target_workflow_id=surv_wf_id,
            target_event=surv_event,
            target_pr_numbers=surv_prs,
            target_effective_start=surv_effective_start,
            target_updated_ats=surv_updated_ats,
            head_sha=head_sha,
            head_branch=head_branch,
            pr_number=pr_number,
            draft_run_ids=draft_run_ids,
            repo_slug=repo_slug,
        )
        if err is not None:
            return err
    return None


def _validate_observed_action_links_and_known_runs(
    checks: list[dict[str, Any]],
    runs_by_id: dict[int, dict[str, Any]],
    *,
    repo_slug: str,
    head_sha: str,
    head_branch: str,
    pr_number: int | None,
    target_run_id: int,
    surviving_run_ids: set[int],
    superseded_run_ids: set[int],
    draft_run_ids: set[int],
    candidate_index_set: set[int] | frozenset[int] = frozenset(),
) -> tuple[str | None, dict[str, Any]]:
    """Verify repo, identity, and timestamps for adopted Actions links and known same-head runs."""
    retained_checks_by_run_id: dict[
        int, list[tuple[int, dict[str, Any], int, int | None]]
    ] = {}
    superseded_checks_by_run_id: dict[int, list[dict[str, Any]]] = {}
    seen_job_run_ids: dict[int, int] = {}
    draft_action_links: list[tuple[str | None, int | None, int | None, Any, str]] = []
    draft_non_draft_checks_by_run_id: dict[int, list[dict[str, Any]]] = {}
    for chk_idx, check in enumerate(checks):
        if _is_draft_checkpoint_check(check):
            d_chk_name = check["name"]
            d_expected_wf = _draft_check_expected_workflow(d_chk_name)
            if _is_non_actions_check_type(check):
                return "non_actions_check_type", {}
            d_wf_raw = check.get("workflowName")
            if d_wf_raw is not None and not isinstance(d_wf_raw, str):
                return "identity_mismatch_workflow", {}
            raw_url = check.get("detailsUrl")
            if isinstance(raw_url, str) and raw_url.strip():
                parsed = _parse_github_actions_check_url(raw_url.strip())
                if parsed is not None:
                    if parsed["repo"] is None:
                        return "invalid_job_details_url", {}
                    if parsed["repo"] != repo_slug:
                        return "identity_mismatch_repo", {}
                    if parsed["attempt"] is not None and parsed["run_id"] is not None:
                        linked_run = runs_by_id.get(parsed["run_id"])
                        if linked_run is not None:
                            linked_attempt = linked_run.get("run_attempt")
                            if _is_positive_int(linked_attempt) and parsed["attempt"] != linked_attempt:
                                return "identity_mismatch_attempt", {}
                    if not parsed["bus_valid"] or parsed["bus_run_id"] is None:
                        return "invalid_job_details_url", {}
                    draft_action_links.append(
                        (
                            parsed["repo"],
                            parsed["bus_run_id"],
                            parsed["job_id"],
                            d_wf_raw,
                            d_chk_name,
                        )
                    )
                    continue
            d_wf_name = _non_empty_str(d_wf_raw)
            if d_wf_name is not None and d_expected_wf is not None and d_wf_name != d_expected_wf[0]:
                return "identity_mismatch_workflow", {}
            continue
        raw_chk_name = check.get("name")
        if _is_ambiguous_draft_or_full_ci_name(raw_chk_name):
            return (
                "draft_checkpoint_run"
                if _is_draft_checkpoint_name_variant(raw_chk_name)
                else "identity_mismatch_name"
            ), {}
        expected_wf = _mandatory_check_expected_workflow(raw_chk_name)
        if expected_wf is not None and _is_non_actions_check_type(check):
            return "non_actions_check_type", {}
        raw_url = check.get("detailsUrl")
        if not isinstance(raw_url, str) or not raw_url.strip():
            if expected_wf is not None:
                return "invalid_job_details_url", {}
            if (
                check.get("state") is not None
                and _norm_upper(check.get("status")) == "COMPLETED"
                and _norm_upper(check.get("conclusion")) in SUCCESSFUL_WORKFLOW_CONCLUSIONS
                and _norm_upper(check.get("state")) != "SUCCESS"
            ):
                return "non_actions_check_type", {}
            continue
        url_text = raw_url.strip()
        parsed = _parse_github_actions_check_url(url_text)
        if parsed is None:
            if expected_wf is not None:
                return "invalid_job_details_url", {}
            if (
                check.get("state") is not None
                and _norm_upper(check.get("status")) == "COMPLETED"
                and _norm_upper(check.get("conclusion")) in SUCCESSFUL_WORKFLOW_CONCLUSIONS
                and _norm_upper(check.get("state")) != "SUCCESS"
            ):
                return "non_actions_check_type", {}
            continue
        if parsed["repo"] is not None and parsed["repo"] != repo_slug:
            return "identity_mismatch_repo", {}
        if parsed["repo"] is None:
            return "invalid_job_details_url", {}
        if (
            parsed["bus_run_id"] is not None
            and parsed.get("bus_valid")
            and (parsed["bus_run_id"] in draft_run_ids or parsed["bus_run_id"] in superseded_run_ids)
        ):
            if parsed["attempt"] is not None:
                linked_run = runs_by_id.get(parsed["bus_run_id"])
                if linked_run is not None:
                    linked_attempt = linked_run.get("run_attempt")
                    if _is_positive_int(linked_attempt) and parsed["attempt"] != linked_attempt:
                        return "identity_mismatch_attempt", {}
            if expected_wf is not None:
                exp_wf_name, exp_wf_path = expected_wf
                chk_wf_raw = check.get("workflowName")
                if (
                    not isinstance(chk_wf_raw, str)
                    or _non_empty_str(chk_wf_raw) != exp_wf_name
                ):
                    return "identity_mismatch_workflow", {}
                linked_run = runs_by_id.get(parsed["bus_run_id"])
                if linked_run is not None:
                    if _non_empty_str(linked_run.get("name")) != exp_wf_name:
                        return "identity_mismatch_workflow", {}
                    linked_raw_path = linked_run.get("path")
                    if (
                        linked_raw_path is not None
                        and _non_empty_str(linked_raw_path) != exp_wf_path
                    ):
                        return "identity_mismatch_workflow", {}
            if parsed["run_id"] is not None and parsed["job_id"] is not None:
                c_job_id = parsed["job_id"]
                prev_run_id = seen_job_run_ids.get(c_job_id)
                if prev_run_id is not None and prev_run_id != parsed["run_id"]:
                    return "attempt_job_identity_mismatch", {}
                seen_job_run_ids[c_job_id] = parsed["run_id"]
            if parsed["bus_run_id"] in draft_run_ids:
                if not isinstance(raw_chk_name, str) or not raw_chk_name.strip():
                    return "missing_check_identity", {}
                draft_non_draft_checks_by_run_id.setdefault(
                    parsed["bus_run_id"], []
                ).append(check)
            if (
                parsed["bus_run_id"] in superseded_run_ids
                and parsed["bus_run_id"] not in draft_run_ids
            ):
                superseded_checks_by_run_id.setdefault(parsed["bus_run_id"], []).append(check)
            continue
        c_run_id = parsed["run_id"]
        if parsed["attempt"] is not None and c_run_id is not None:
            linked_run = runs_by_id.get(c_run_id)
            if linked_run is not None:
                linked_attempt = linked_run.get("run_attempt")
                if _is_positive_int(linked_attempt) and parsed["attempt"] != linked_attempt:
                    return "identity_mismatch_attempt", {}
        if not parsed["canonical"] or c_run_id is None or parsed["job_id"] is None:
            return "invalid_job_details_url", {}
        if _is_non_actions_check_type(check):
            return "non_actions_check_type", {}
        c_job_id = parsed["job_id"]
        prev_run_id = seen_job_run_ids.get(c_job_id)
        if prev_run_id is not None and prev_run_id != c_run_id:
            return "attempt_job_identity_mismatch", {}
        seen_job_run_ids[c_job_id] = c_run_id
        if expected_wf is not None:
            exp_wf_name, exp_wf_path = expected_wf
            chk_wf_raw = check.get("workflowName")
            if (
                not isinstance(chk_wf_raw, str)
                or _non_empty_str(chk_wf_raw) != exp_wf_name
            ):
                return "identity_mismatch_workflow", {}
            c_run = runs_by_id.get(c_run_id)
            if c_run is None:
                return "missing_workflow_run", {}
            if c_run.get("head_sha") != head_sha:
                return "identity_mismatch_sha", {}
            if c_run.get("head_branch") != head_branch:
                return "identity_mismatch_branch", {}
            if _non_empty_str(c_run.get("name")) != exp_wf_name:
                return "identity_mismatch_workflow", {}
            c_raw_path = c_run.get("path")
            if (
                c_raw_path is not None
                and _non_empty_str(c_raw_path) != exp_wf_path
            ):
                return "identity_mismatch_workflow", {}
        if (
            c_run_id in surviving_run_ids
            and c_run_id != target_run_id
            and c_run_id not in draft_run_ids
        ):
            retained_checks_by_run_id.setdefault(c_run_id, []).append(
                (chk_idx, check, c_job_id, parsed["attempt"])
            )

    seen_draft_job_runs: dict[int, tuple[str | None, int | None]] = {}
    draft_run_workflows: dict[int, tuple[str, str]] = {}
    for d_repo, d_run_id, d_job_id, d_wf_raw, d_chk_name in draft_action_links:
        d_expected_wf = _draft_check_expected_workflow(d_chk_name)
        if d_expected_wf is None:
            return "identity_mismatch_workflow", {}
        if d_job_id is not None:
            if d_job_id in seen_job_run_ids:
                if d_repo is not None and d_repo != repo_slug:
                    return "identity_mismatch_repo", {}
                if d_run_id != seen_job_run_ids[d_job_id]:
                    return "attempt_job_identity_mismatch", {}
                return "source_conflict_sibling_check", {}
            if d_job_id in seen_draft_job_runs:
                prev_d_repo, prev_d_run_id = seen_draft_job_runs[d_job_id]
                if d_repo is not None and d_repo != repo_slug:
                    return "identity_mismatch_repo", {}
                if prev_d_repo is not None and prev_d_repo != repo_slug:
                    return "identity_mismatch_repo", {}
                if d_run_id != prev_d_run_id:
                    return "attempt_job_identity_mismatch", {}
            else:
                seen_draft_job_runs[d_job_id] = (d_repo, d_run_id)
        if d_run_id is None:
            return "invalid_job_details_url", {}
        d_run = runs_by_id.get(d_run_id)
        if d_run is None:
            return "missing_workflow_run", {}
        if d_run.get("head_sha") != head_sha:
            return "identity_mismatch_sha", {}
        if d_run.get("head_branch") != head_branch:
            return "identity_mismatch_branch", {}
        d_run_name = _non_empty_str(d_run.get("name"))
        if d_run_name != d_expected_wf[0]:
            return "identity_mismatch_workflow", {}
        d_raw_path = d_run.get("path")
        if d_raw_path is not None and _non_empty_str(d_raw_path) != d_expected_wf[1]:
            return "identity_mismatch_workflow", {}
        if d_wf_raw is not None and not isinstance(d_wf_raw, str):
            return "identity_mismatch_workflow", {}
        d_wf = _non_empty_str(d_wf_raw)
        if d_wf is None or d_wf != d_run_name:
            return "identity_mismatch_workflow", {}
        if d_run.get("event") != "pull_request":
            return "identity_mismatch_event", {}
        d_pr_numbers = _extract_pr_numbers(d_run.get("pull_requests"))
        if not d_pr_numbers or (pr_number is not None and pr_number not in d_pr_numbers):
            return "identity_mismatch_pull_requests", {}
        if d_run_id not in draft_run_ids:
            return "source_conflict_sibling_check", {}
        prev_wf = draft_run_workflows.get(d_run_id)
        if prev_wf is not None and prev_wf != d_expected_wf:
            return "identity_mismatch_workflow", {}
        draft_run_workflows[d_run_id] = d_expected_wf

    known_repo_identity: dict[str, Any] = {}
    known_pr_ids: dict[int, int] = {}
    known_pr_numbers_by_id: dict[int, int] = {}
    known_tree_ids: set[str] = set()
    known_run_node_ids: dict[str, int] = {}
    known_check_suite_node_by_id: dict[int, str] = {}
    known_check_suite_id_by_node: dict[str, int] = {}
    known_workflow_run_numbers: dict[int, list[tuple[int, int, datetime | None]]] = {}
    known_workflow_names: dict[int, str] = {}
    known_workflow_paths: dict[int, str] = {}
    known_path_workflows: dict[str, int] = {}
    deferred_g1_indices: set[int] = set()
    deferred_ts_indices: set[int] = set()
    for rid, run in runs_by_id.items():
        if rid == target_run_id:
            continue
        if run.get("head_sha") != head_sha or run.get("head_branch") != head_branch:
            continue

        run_err, run_meta = _validate_run_identity(
            run,
            repo_slug=repo_slug,
            head_sha=head_sha,
            head_branch=head_branch,
            pr_number=pr_number,
            run_id=rid,
            run_attempt=None,
            workflow_id=None,
            require_html_url=False,
        )
        if run_err is not None:
            return run_err, {}
        r_wf_id = run.get("workflow_id")
        r_name = _non_empty_str(run.get("name"))
        r_path = run_meta.get("path")
        if _workflow_identity_conflicts(r_name, r_path):
            return "identity_mismatch_workflow", {}
        if _is_positive_int(r_wf_id):
            if r_name is not None:
                if r_wf_id in known_workflow_names and known_workflow_names[r_wf_id] != r_name:
                    return "identity_mismatch_workflow", {}
                known_workflow_names[r_wf_id] = r_name
            if r_path is not None:
                if r_wf_id in known_workflow_paths and known_workflow_paths[r_wf_id] != r_path:
                    return "identity_mismatch_workflow", {}
                if r_path in known_path_workflows and known_path_workflows[r_path] != r_wf_id:
                    return "identity_mismatch_workflow", {}
                known_workflow_paths[r_wf_id] = r_path
                known_path_workflows[r_path] = r_wf_id
        if not _merge_repo_identity(known_repo_identity, run_meta.get("repo_identity", {})):
            return "identity_mismatch_repo", {}
        for pr_num, pr_id in run_meta.get("pr_ids", {}).items():
            if pr_num in known_pr_ids and known_pr_ids[pr_num] != pr_id:
                return "identity_mismatch_pull_requests", {}
            if pr_id in known_pr_numbers_by_id and known_pr_numbers_by_id[pr_id] != pr_num:
                return "identity_mismatch_pull_requests", {}
            known_pr_ids[pr_num] = pr_id
            known_pr_numbers_by_id[pr_id] = pr_num
        if run_meta.get("head_commit_tree_id") is not None:
            known_tree_ids.add(run_meta["head_commit_tree_id"])
            if len(known_tree_ids) > 1:
                return "identity_mismatch_sha", {}
        if run_meta.get("node_id") is not None:
            r_node_id = run_meta["node_id"]
            if r_node_id in known_run_node_ids and known_run_node_ids[r_node_id] != rid:
                return "identity_mismatch_run", {}
            known_run_node_ids[r_node_id] = rid
        r_cs_id = run_meta.get("check_suite_id")
        r_cs_node = run_meta.get("check_suite_node_id")
        if r_cs_id is not None and r_cs_node is not None:
            if (
                r_cs_id in known_check_suite_node_by_id
                and known_check_suite_node_by_id[r_cs_id] != r_cs_node
            ):
                return "identity_mismatch_run", {}
            if (
                r_cs_node in known_check_suite_id_by_node
                and known_check_suite_id_by_node[r_cs_node] != r_cs_id
            ):
                return "identity_mismatch_run", {}
            known_check_suite_node_by_id[r_cs_id] = r_cs_node
            known_check_suite_id_by_node[r_cs_node] = r_cs_id
        r_run_number = run_meta.get("run_number")
        if _is_positive_int(r_wf_id) and r_run_number is not None:
            wf_records = known_workflow_run_numbers.setdefault(r_wf_id, [])
            wf_records.append((rid, r_run_number, _parse_iso_utc(run.get("created_at"))))
            if _has_workflow_run_number_conflict(wf_records):
                return "identity_mismatch_run", {}

        if rid in draft_run_ids:
            expected_draft_wf = draft_run_workflows.get(rid)
            if expected_draft_wf is None:
                return "identity_mismatch_workflow", {}
            d_run_name = _non_empty_str(run.get("name"))
            if d_run_name != expected_draft_wf[0]:
                return "identity_mismatch_workflow", {}
            if r_path is not None and r_path != expected_draft_wf[1]:
                return "identity_mismatch_workflow", {}
            if run.get("event") != "pull_request":
                return "identity_mismatch_event", {}
            d_pr_numbers = _extract_pr_numbers(run.get("pull_requests"))
            if not d_pr_numbers or (pr_number is not None and pr_number not in d_pr_numbers):
                return "identity_mismatch_pull_requests", {}
            allowed_draft_checks = (
                DRAFT_CHECKPOINT_ALLOWED_EXECUTED_CHECK_NAMES
                if expected_draft_wf[0] == FULL_CI_WORKFLOW_NAME
                else DRAFT_CI_ALLOWED_EXECUTED_CHECK_NAMES
            )
            for chk in draft_non_draft_checks_by_run_id.get(rid, ()):
                chk_wf_raw = chk.get("workflowName")
                if chk_wf_raw is not None:
                    if not isinstance(chk_wf_raw, str):
                        return "identity_mismatch_workflow", {}
                    chk_wf = chk_wf_raw.strip()
                    if chk_wf and chk_wf != d_run_name:
                        return "identity_mismatch_workflow", {}
                chk_name = chk.get("name")
                chk_status = _norm_upper(chk.get("status"))
                chk_conclusion = _norm_upper(chk.get("conclusion"))
                is_skipped = chk_status == "COMPLETED" and chk_conclusion == "SKIPPED"
                # Marking the PR ready cancels the draft run, so its jobs that
                # were still waiting end up cancelled without any duration.
                chk_started = _parse_iso_utc(chk.get("startedAt"))
                chk_completed = _parse_iso_utc(chk.get("completedAt"))
                cancelled_unstarted = (
                    chk_status == "COMPLETED"
                    and chk_conclusion == "CANCELLED"
                    and chk_started is not None
                    and chk_completed is not None
                    and chk_completed <= chk_started
                )
                if (
                    not is_skipped
                    and not cancelled_unstarted
                    and chk_name not in allowed_draft_checks
                ):
                    return "draft_checkpoint_run", {}
            continue

        if rid in surviving_run_ids:
            surv_event = _exact_event_str(run.get("event"))
            surv_pr_numbers = _extract_pr_numbers(run.get("pull_requests"))
            if surv_event is None or surv_pr_numbers is None:
                return "incomplete_workflow_context", {}
            if surv_event in _PR_EVENT_NAMES:
                if not surv_pr_numbers or (pr_number is not None and pr_number not in surv_pr_numbers):
                    return "identity_mismatch_pull_requests", {}
            elif pr_number is not None and surv_pr_numbers and pr_number not in surv_pr_numbers:
                return "identity_mismatch_pull_requests", {}
            raw_run_name = run.get("name")
            surv_run_name = _non_empty_str(raw_run_name)
            if raw_run_name is not None and surv_run_name is None:
                return "identity_mismatch_workflow", {}
            surv_created, surv_started, surv_updated, ts_err = _validate_run_timestamps(
                run,
                require_created_at=True,
            )
            if ts_err is not None:
                return ts_err, {}
            surv_completed = _norm_upper(run.get("status")) == "COMPLETED"
            surv_err, surv_deferred_g1, surv_deferred_ts = _validate_run_observed_checks(
                retained_checks_by_run_id.get(rid, []),
                run_name=surv_run_name,
                run_attempt=run_meta.get("run_attempt"),
                run_created=surv_created,
                run_started=surv_started,
                run_updated=surv_updated,
                run_completed=surv_completed,
                run_conclusion=_norm_upper(run.get("conclusion")),
                candidate_index_set=candidate_index_set,
                later_rerun_mode=False,
            )
            if surv_err is not None:
                return surv_err, {}
            deferred_g1_indices.update(surv_deferred_g1)
            deferred_ts_indices.update(surv_deferred_ts)
        elif rid in superseded_run_ids:
            sup_checks = superseded_checks_by_run_id.get(rid, ())
            if sup_checks:
                sup_created, _, sup_updated, ts_err = _validate_run_timestamps(
                    run,
                    require_created_at=True,
                )
                if ts_err is not None:
                    return ts_err, {}
                sup_completed = _norm_upper(run.get("status")) == "COMPLETED"
                for chk in sup_checks:
                    chk_started: datetime | None = None
                    chk_started_raw = chk.get("startedAt")
                    if chk_started_raw not in (None, ""):
                        chk_started = _parse_iso_utc(chk_started_raw)
                        if chk_started is None:
                            return "source_conflict_timestamp", {}
                    chk_completed: datetime | None = None
                    chk_completed_raw = chk.get("completedAt")
                    if chk_completed_raw not in (None, ""):
                        chk_completed = _parse_iso_utc(chk_completed_raw)
                        if chk_completed is None:
                            return "source_conflict_timestamp", {}
                    if _ends_before_start(
                        chk_started, chk_completed, chk.get("status"), chk.get("conclusion")
                    ):
                        return "source_conflict_timestamp", {}
                    for ts in (chk_started, chk_completed):
                        if ts is None:
                            continue
                        if sup_created is not None and ts < sup_created:
                            return "source_conflict_timestamp", {}
                        if sup_completed and sup_updated is not None and ts > sup_updated:
                            return "source_conflict_timestamp", {}

    return None, {
        "repo_identity": known_repo_identity,
        "pr_ids": known_pr_ids,
        "pr_numbers_by_id": known_pr_numbers_by_id,
        "tree_ids": known_tree_ids,
        "run_node_ids": known_run_node_ids,
        "check_suite_node_by_id": known_check_suite_node_by_id,
        "check_suite_id_by_node": known_check_suite_id_by_node,
        "workflow_run_numbers": known_workflow_run_numbers,
        "workflow_names": known_workflow_names,
        "workflow_paths": known_workflow_paths,
        "path_workflows": known_path_workflows,
        "deferred_g1": deferred_g1_indices,
        "deferred_ts": deferred_ts_indices,
    }


def _validate_target_run_sibling_checks(
    checks: list[dict[str, Any]],
    *,
    repo_slug: str,
    run_id: int,
    workflow_name: str,
    run_attempt: int,
    target_job_id: int,
    run_created_at: datetime | None = None,
    run_started_at: datetime | None = None,
    run_updated_ats: tuple[datetime, ...] = (),
    run_conclusion: str | None = None,
    candidate_index_set: set[int] | frozenset[int] = frozenset(),
) -> tuple[str | None, set[int], set[int]]:
    """Validate target-run siblings, defer G1 duplicates, and identify verified prior-attempt jobs."""
    by_job_id: dict[
        int, list[tuple[int, str | None, str | None, str, str, datetime | None, datetime | None]]
    ] = {}
    for chk_idx, check in enumerate(checks):
        if _is_draft_checkpoint_check(check):
            continue
        raw_url = check.get("detailsUrl")
        if not isinstance(raw_url, str) or not raw_url.strip():
            continue
        parsed = _parse_github_actions_check_url(raw_url.strip())
        if (
            parsed is None
            or parsed["run_id"] != run_id
            or parsed["repo"] != repo_slug
            or not parsed["canonical"]
            or parsed["job_id"] is None
        ):
            continue
        c_job_id = parsed["job_id"]
        if _is_non_actions_check_type(check):
            return "non_actions_check_type", set(), set()
        raw_chk_name = check.get("name")
        if not isinstance(raw_chk_name, str) or not raw_chk_name.strip():
            return "missing_check_identity", set(), set()
        if _is_draft_checkpoint_name_variant(raw_chk_name):
            return "draft_checkpoint_run", set(), set()
        if _is_ambiguous_draft_or_full_ci_name(raw_chk_name):
            return "identity_mismatch_name", set(), set()
        chk_name = raw_chk_name
        chk_wf = _non_empty_str(check.get("workflowName"))
        chk_started: datetime | None = None
        chk_started_raw = check.get("startedAt")
        if chk_started_raw not in (None, ""):
            chk_started = _parse_iso_utc(chk_started_raw)
            if chk_started is None:
                return "source_conflict_timestamp", set(), set()
        chk_completed: datetime | None = None
        chk_completed_raw = check.get("completedAt")
        if chk_completed_raw not in (None, ""):
            chk_completed = _parse_iso_utc(chk_completed_raw)
            if chk_completed is None:
                return "source_conflict_timestamp", set(), set()
        if _ends_before_start(
            chk_started, chk_completed, check.get("status"), check.get("conclusion")
        ):
            return "source_conflict_timestamp", set(), set()
        row = (
            chk_idx,
            chk_name,
            chk_wf,
            _norm_upper(check.get("status")),
            _norm_upper(check.get("conclusion")),
            chk_started,
            chk_completed,
        )
        by_job_id.setdefault(c_job_id, []).append(row)

    deferred_g1: set[int] = set()
    job_agg: dict[
        int, tuple[str | None, str | None, set[str], str, datetime | None, datetime | None]
    ] = {}
    for jid, rows in by_job_id.items():
        names = {r[1] for r in rows}
        wf_names = {r[2] for r in rows}
        statuses = {r[3] for r in rows}
        conclusions = {r[4] for r in rows}
        started_set = {r[5] for r in rows if r[5] is not None}
        completed_set = {r[6] for r in rows if r[6] is not None}
        if (
            len(names) > 1
            or len(wf_names) > 1
            or len(conclusions) > 1
            or len(started_set) > 1
            or len(completed_set) > 1
        ):
            return "source_conflict_sibling_check", set(), set()
        agg_started = next(iter(started_set), None)
        agg_completed = next(iter(completed_set), None)
        rep_name = next(iter(names))
        rep_wf = next(iter(wf_names))
        rep_conclusion = next(iter(conclusions))
        if _ends_before_start(
            agg_started,
            agg_completed,
            "COMPLETED" if statuses == {"COMPLETED"} else "",
            rep_conclusion,
        ):
            return "source_conflict_timestamp", set(), set()
        if len(statuses) > 1:
            inflight_indices = {r[0] for r in rows if r[3] in IN_FLIGHT_WORKFLOW_STATUSES}
            if (
                statuses <= ({"COMPLETED"} | IN_FLIGHT_WORKFLOW_STATUSES)
                and rep_conclusion in SUCCESSFUL_WORKFLOW_CONCLUSIONS
                and inflight_indices
                and inflight_indices.issubset(candidate_index_set)
            ):
                deferred_g1.update(inflight_indices)
            else:
                return "source_conflict_sibling_check", set(), set()
        job_agg[jid] = (rep_name, rep_wf, statuses, rep_conclusion, agg_started, agg_completed)

    by_name_job_ids: dict[
        str, list[tuple[int, str | None, set[str], datetime | None, datetime | None]]
    ] = {}
    for jid, (rep_name, rep_wf, rep_statuses, _rep_conclusion, agg_started, agg_completed) in job_agg.items():
        by_name_job_ids.setdefault(rep_name or "", []).append(
            (jid, rep_wf, rep_statuses, agg_started, agg_completed)
        )

    valid_prev_attempt_job_ids: set[int] = set()
    for rep_name, summaries in by_name_job_ids.items():
        if len(summaries) <= 1:
            continue
        if not rep_name or not (
            _is_positive_int(run_attempt)
            and run_attempt >= 2
            and len(summaries) <= run_attempt
        ):
            return "source_conflict_sibling_check", set(), set()
        if any(s[1] != workflow_name for s in summaries):
            return "source_conflict_sibling_check", set(), set()
        if any(s[3] is None for s in summaries):
            return "source_conflict_sibling_check", set(), set()
        if len({s[3] for s in summaries}) != len(summaries):
            return "source_conflict_sibling_check", set(), set()
        ordered = sorted(summaries, key=lambda s: s[3])
        for i in range(len(ordered) - 1):
            prev_jid, _, prev_statuses, prev_started, prev_completed = ordered[i]
            next_started = ordered[i + 1][3]
            if (
                prev_jid == target_job_id
                or prev_statuses != {"COMPLETED"}
                or prev_completed is None
                or prev_completed > next_started
                or (
                    run_started_at is not None
                    and (prev_started >= run_started_at or prev_completed > run_started_at)
                )
                or (run_created_at is not None and prev_started < run_created_at)
                or any(prev_completed > upd for upd in run_updated_ats)
            ):
                return "source_conflict_sibling_check", set(), set()
            valid_prev_attempt_job_ids.add(prev_jid)

    if valid_prev_attempt_job_ids:
        current_attempt_starts: list[datetime] = []
        if run_started_at is not None:
            current_attempt_starts.append(run_started_at)
        for jid, (_, _, _, _rep_conclusion, agg_started, agg_completed) in job_agg.items():
            if jid in valid_prev_attempt_job_ids:
                continue
            if agg_started is not None:
                current_attempt_starts.append(agg_started)
            elif agg_completed is not None:
                current_attempt_starts.append(agg_completed)
        if current_attempt_starts:
            earliest_current_start = min(current_attempt_starts)
            for prev_jid in valid_prev_attempt_job_ids:
                _, _, _, _, prev_started, prev_completed = job_agg[prev_jid]
                if (
                    prev_started is None
                    or prev_completed is None
                    or prev_started >= earliest_current_start
                    or prev_completed > earliest_current_start
                ):
                    return "source_conflict_sibling_check", set(), set()

    if run_started_at is not None:
        for jid, (_, _, _, _rep_conclusion, agg_started, agg_completed) in job_agg.items():
            if jid in valid_prev_attempt_job_ids:
                continue
            for ts in (agg_started, agg_completed):
                if ts is not None and ts < run_started_at:
                    return "source_conflict_timestamp", set(), set()

    norm_run_conclusion = _norm_upper(run_conclusion)
    for jid, (rep_name, _, _, rep_conclusion, _, _) in job_agg.items():
        rep_expected_wf = _mandatory_check_expected_workflow(rep_name)
        if rep_expected_wf is not None and workflow_name != rep_expected_wf[0]:
            return "identity_mismatch_workflow", set(), set()
        if jid in valid_prev_attempt_job_ids:
            continue
        mandatory_reason = _mandatory_check_invalid_conclusion_reason(rep_name)
        if mandatory_reason is not None:
            if rep_conclusion in _NON_SUCCESS_PASSING_CONCLUSIONS:
                return mandatory_reason, set(), set()
            if norm_run_conclusion in _NON_SUCCESS_PASSING_CONCLUSIONS:
                return mandatory_reason, set(), set()

    return None, deferred_g1, valid_prev_attempt_job_ids


def _validate_repo_dict(repo_obj: Any, repo_slug: str) -> tuple[bool, dict[str, Any]]:
    """Validate any provided fields in a GitHub repository object."""
    if not isinstance(repo_obj, dict):
        return False, {}
    expected_owner, expected_name = repo_slug.split("/", 1)
    identity: dict[str, Any] = {}
    raw_id = repo_obj.get("id")
    if raw_id is not None:
        if not _is_positive_int(raw_id):
            return False, {}
        identity["repo_id"] = raw_id
    raw_node_id = repo_obj.get("node_id")
    if raw_node_id is not None:
        repo_node_id = _non_empty_str(raw_node_id)
        if repo_node_id is None:
            return False, {}
        identity["repo_node_id"] = repo_node_id
    full_name = repo_obj.get("full_name")
    if full_name is not None:
        if not isinstance(full_name, str) or full_name.strip() != repo_slug:
            return False, {}
    repo_html_url = repo_obj.get("html_url")
    if repo_html_url is not None:
        if not isinstance(repo_html_url, str):
            return False, {}
        repo_html_match = _REPO_HTML_URL_RE.fullmatch(repo_html_url.strip())
        if not repo_html_match or repo_html_match.group("repo") != repo_slug:
            return False, {}
    repo_api_url = repo_obj.get("url")
    if repo_api_url is not None:
        if not isinstance(repo_api_url, str):
            return False, {}
        repo_api_match = _REPO_API_URL_RE.fullmatch(repo_api_url.strip())
        if not repo_api_match or repo_api_match.group("repo") != repo_slug:
            return False, {}
    repo_name = repo_obj.get("name")
    if repo_name is not None:
        if not isinstance(repo_name, str) or repo_name.strip() != expected_name:
            return False, {}
    owner = repo_obj.get("owner")
    if owner is not None:
        if not isinstance(owner, dict):
            return False, {}
        owner_login = owner.get("login")
        if owner_login is not None:
            if _non_empty_str(owner_login) != expected_owner:
                return False, {}
        raw_owner_id = owner.get("id")
        if raw_owner_id is not None:
            if not _is_positive_int(raw_owner_id):
                return False, {}
            identity["owner_id"] = raw_owner_id
        raw_owner_node_id = owner.get("node_id")
        if raw_owner_node_id is not None:
            owner_node_id = _non_empty_str(raw_owner_node_id)
            if owner_node_id is None:
                return False, {}
            identity["owner_node_id"] = owner_node_id
        raw_owner_type = owner.get("type")
        if raw_owner_type is not None:
            owner_type = _non_empty_str(raw_owner_type)
            if owner_type is None:
                return False, {}
            identity["owner_type"] = owner_type
        owner_html_url = owner.get("html_url")
        if owner_html_url is not None:
            if not isinstance(owner_html_url, str):
                return False, {}
            owner_html_match = _OWNER_HTML_URL_RE.fullmatch(owner_html_url.strip())
            if not owner_html_match or owner_html_match.group("owner") != expected_owner:
                return False, {}
        owner_api_url = owner.get("url")
        if owner_api_url is not None:
            if not isinstance(owner_api_url, str):
                return False, {}
            owner_api_match = _OWNER_API_URL_RE.fullmatch(owner_api_url.strip())
            if not owner_api_match or owner_api_match.group("owner") != expected_owner:
                return False, {}
    return True, identity


def _validate_run_identity(
    run: dict[str, Any],
    *,
    repo_slug: str,
    head_sha: str,
    head_branch: str,
    pr_number: int | None,
    run_id: int,
    run_attempt: int | None,
    workflow_id: int | None,
    require_html_url: bool,
) -> tuple[str | None, dict[str, Any]]:
    """Reject any contradiction among provided repo/run/attempt/PR identity fields."""
    if run_attempt is None:
        raw_attempt = run.get("run_attempt")
        if raw_attempt is not None:
            if not _is_positive_int(raw_attempt):
                return "identity_mismatch_attempt", {}
            run_attempt = raw_attempt
    if workflow_id is None:
        raw_wf_id = run.get("workflow_id")
        if raw_wf_id is not None:
            if not _is_positive_int(raw_wf_id):
                return "identity_mismatch_workflow", {}
            workflow_id = raw_wf_id

    raw_event = run.get("event")
    if raw_event is not None:
        exact_event = _exact_event_str(raw_event)
        if exact_event is None or (
            exact_event.lower() in _PR_EVENT_NAMES
            and exact_event not in _PR_EVENT_NAMES
        ):
            return "identity_mismatch_event", {}

    attempt_hints: list[int] = []
    html_url = run.get("html_url")
    if require_html_url or html_url is not None:
        if not isinstance(html_url, str):
            return "identity_mismatch_repo", {}
        html_match = _RUN_HTML_URL_RE.fullmatch(html_url.strip())
        if (
            not html_match
            or html_match.group("repo") != repo_slug
            or _parse_positive_int_str(html_match.group("run_id")) != run_id
        ):
            return "identity_mismatch_repo", {}
        html_attempt = html_match.group("attempt")
        if html_attempt is not None:
            parsed_html_attempt = _parse_positive_int_str(html_attempt)
            if parsed_html_attempt is None:
                return "identity_mismatch_attempt", {}
            attempt_hints.append(parsed_html_attempt)

    api_url = run.get("url")
    if api_url is not None:
        if not isinstance(api_url, str):
            return "identity_mismatch_repo", {}
        api_match = _RUN_API_URL_RE.fullmatch(api_url.strip())
        if (
            not api_match
            or api_match.group("repo") != repo_slug
            or _parse_positive_int_str(api_match.group("run_id")) != run_id
        ):
            return "identity_mismatch_repo", {}

    repo_identity: dict[str, Any] = {}
    for repo_field in ("repository", "head_repository"):
        repo_obj = run.get(repo_field)
        if repo_obj is not None:
            ok, parsed_repo_identity = _validate_repo_dict(repo_obj, repo_slug)
            if not ok or not _merge_repo_identity(repo_identity, parsed_repo_identity):
                return "identity_mismatch_repo", {}

    for field, pattern in (
        ("jobs_url", _RUN_JOBS_API_URL_RE),
        ("logs_url", _RUN_LOGS_API_URL_RE),
    ):
        sub_url = run.get(field)
        if sub_url is not None:
            if not isinstance(sub_url, str):
                return "identity_mismatch_repo", {}
            sub_match = pattern.fullmatch(sub_url.strip())
            if not sub_match:
                if f"/actions/runs/{run_id}/attempts/" in sub_url:
                    return "identity_mismatch_attempt", {}
                return "identity_mismatch_repo", {}
            if (
                sub_match.group("repo") != repo_slug
                or _parse_positive_int_str(sub_match.group("run_id")) != run_id
            ):
                return "identity_mismatch_repo", {}
            url_attempt = sub_match.group("attempt")
            if url_attempt is not None:
                parsed_url_attempt = _parse_positive_int_str(url_attempt)
                if parsed_url_attempt is None:
                    return "identity_mismatch_attempt", {}
                attempt_hints.append(parsed_url_attempt)

    prev_attempt_url = run.get("previous_attempt_url")
    if prev_attempt_url is not None:
        if not isinstance(prev_attempt_url, str):
            return "identity_mismatch_attempt", {}
        prev_match = _RUN_PREV_ATTEMPT_API_URL_RE.fullmatch(prev_attempt_url.strip())
        if not prev_match:
            return "identity_mismatch_attempt", {}
        if (
            prev_match.group("repo") != repo_slug
            or _parse_positive_int_str(prev_match.group("run_id")) != run_id
        ):
            return "identity_mismatch_repo", {}
        prev_attempt = _parse_positive_int_str(prev_match.group("attempt"))
        if prev_attempt is None:
            return "identity_mismatch_attempt", {}
        attempt_hints.append(prev_attempt + 1)

    all_attempts = set(attempt_hints)
    if run_attempt is not None:
        all_attempts.add(run_attempt)
    if len(all_attempts) > 1:
        return "identity_mismatch_attempt", {}
    if run_attempt is None and attempt_hints:
        return "missing_run_attempt", {}

    for field, pattern in _RUN_ACTION_SUB_API_URL_RES.items():
        sub_url = run.get(field)
        if sub_url is not None:
            if not isinstance(sub_url, str):
                return "identity_mismatch_repo", {}
            sub_match = pattern.fullmatch(sub_url.strip())
            if (
                not sub_match
                or sub_match.group("repo") != repo_slug
                or _parse_positive_int_str(sub_match.group("run_id")) != run_id
            ):
                return "identity_mismatch_repo", {}

    workflow_url = run.get("workflow_url")
    if workflow_url is not None:
        if not isinstance(workflow_url, str):
            return "identity_mismatch_repo", {}
        wf_match = _WORKFLOW_API_URL_RE.fullmatch(workflow_url.strip())
        if not wf_match or wf_match.group("repo") != repo_slug:
            return "identity_mismatch_repo", {}
        url_wf_id = _parse_positive_int_str(wf_match.group("workflow_id"))
        if url_wf_id is None or (workflow_id is not None and url_wf_id != workflow_id):
            return "identity_mismatch_repo", {}

    check_suite_id: int | None = None
    raw_suite_id = run.get("check_suite_id")
    if raw_suite_id is not None:
        if not _is_positive_int(raw_suite_id):
            return "identity_mismatch_run", {}
        check_suite_id = raw_suite_id

    check_suite_url = run.get("check_suite_url")
    if check_suite_url is not None:
        if not isinstance(check_suite_url, str):
            return "identity_mismatch_repo", {}
        cs_match = _CHECK_SUITE_API_URL_RE.fullmatch(check_suite_url.strip())
        if not cs_match or cs_match.group("repo") != repo_slug:
            return "identity_mismatch_repo", {}
        url_suite_id = _parse_positive_int_str(cs_match.group("suite_id"))
        if url_suite_id is None:
            return "identity_mismatch_run", {}
        if check_suite_id is not None and url_suite_id != check_suite_id:
            return "identity_mismatch_run", {}
        check_suite_id = url_suite_id

    run_number: int | None = None
    raw_run_number = run.get("run_number")
    if raw_run_number is not None:
        if not _is_positive_int(raw_run_number):
            return "identity_mismatch_run", {}
        run_number = raw_run_number

    head_commit_tree_id: str | None = None
    head_commit = run.get("head_commit")
    if head_commit is not None:
        if not isinstance(head_commit, dict):
            return "identity_mismatch_sha", {}
        hc_id = head_commit.get("id")
        if hc_id is not None and (not isinstance(hc_id, str) or hc_id != head_sha):
            return "identity_mismatch_sha", {}
        hc_tree = head_commit.get("tree_id")
        if hc_tree is not None:
            head_commit_tree_id = _non_empty_str(hc_tree)
            if head_commit_tree_id is None:
                return "identity_mismatch_sha", {}

    workflow_path: str | None = None
    raw_path = run.get("path")
    if raw_path is not None:
        workflow_path = _non_empty_str(raw_path)
        if workflow_path is None:
            return "identity_mismatch_workflow", {}

    node_id: str | None = None
    raw_node_id = run.get("node_id")
    if raw_node_id is not None:
        node_id = _non_empty_str(raw_node_id)
        if node_id is None:
            return "identity_mismatch_run", {}

    check_suite_node_id: str | None = None
    raw_cs_node_id = run.get("check_suite_node_id")
    if raw_cs_node_id is not None:
        check_suite_node_id = _non_empty_str(raw_cs_node_id)
        if check_suite_node_id is None:
            return "identity_mismatch_run", {}

    pr_ids: dict[int, int] = {}
    prs = run.get("pull_requests")
    if isinstance(prs, list):
        _, pr_ids, pr_repo_identity, pr_err = _validate_pr_entries(
            prs,
            repo_slug=repo_slug,
            head_sha=head_sha,
            head_branch=head_branch,
            pr_number=pr_number,
        )
        if pr_err is not None:
            return pr_err, {}
        if not _merge_repo_identity(repo_identity, pr_repo_identity):
            return "identity_mismatch_repo", {}

    return None, {
        "repo_identity": repo_identity,
        "run_attempt": run_attempt,
        "check_suite_id": check_suite_id,
        "run_number": run_number,
        "head_commit_tree_id": head_commit_tree_id,
        "path": workflow_path,
        "node_id": node_id,
        "check_suite_node_id": check_suite_node_id,
        "pr_ids": pr_ids,
    }


def _normalize_steps(
    payload: dict[str, Any],
    *,
    job_started: datetime | None = None,
    job_completed: datetime | None = None,
    job_conclusion: str | None = None,
) -> tuple[tuple[Any, ...], ...] | None:
    """Strictly validate and normalize job steps for cross-source equality."""
    if "steps" not in payload or not isinstance(payload["steps"], list):
        return None
    normalized: list[tuple[Any, ...]] = []
    seen_numbers: set[int] = set()
    for step in payload["steps"]:
        if not isinstance(step, dict):
            return None
        number = step.get("number")
        if not _is_positive_int(number) or number in seen_numbers:
            return None
        seen_numbers.add(number)
        name = _non_empty_str(step.get("name"))
        if not name:
            return None
        status = _norm_upper(step.get("status"))
        if status != "COMPLETED":
            return None
        conclusion = _norm_upper(step.get("conclusion"))
        if conclusion not in SUCCESSFUL_WORKFLOW_CONCLUSIONS:
            return None
        started_raw = step.get("started_at")
        completed_raw = step.get("completed_at")
        started: datetime | None = None
        completed: datetime | None = None
        if started_raw is not None:
            started = _parse_iso_utc(started_raw)
            if started is None:
                return None
        if completed_raw is not None:
            completed = _parse_iso_utc(completed_raw)
            if completed is None:
                return None
        if started is not None and completed is not None and completed < started:
            return None
        if job_started is not None:
            if (started is not None and started < job_started) or (
                completed is not None and completed < job_started
            ):
                return None
        if job_completed is not None:
            if (started is not None and started > job_completed) or (
                completed is not None and completed > job_completed
            ):
                return None
        normalized.append((number, name, status, conclusion, started, completed))
    if job_conclusion != "SKIPPED":
        if not normalized or not any(step[3] != "SKIPPED" for step in normalized):
            return None
    prev_max_ts: datetime | None = None
    for _, _, _, _, step_started, step_completed in sorted(
        normalized, key=lambda item: item[0]
    ):
        if step_started is not None:
            if prev_max_ts is not None and step_started < prev_max_ts:
                return None
            prev_max_ts = step_started
        if step_completed is not None:
            if prev_max_ts is not None and step_completed < prev_max_ts:
                return None
            prev_max_ts = step_completed
    return tuple(normalized)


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
    run_conclusion: str,
    check_started_raw: Any,
    check_completed_raw: Any,
    run_created_at: datetime | None = None,
    run_started_at: datetime | None = None,
    run_updated_ats: tuple[datetime, ...] = (),
) -> tuple[dict[str, Any] | None, dict[str, Any], str | None]:
    if not isinstance(job, dict):
        return None, {}, "malformed_job_payload"

    if job.get("id") != job_id or not _is_positive_int(job.get("id")):
        return None, {}, "identity_mismatch_job"
    if job.get("run_id") != run_id or not _is_positive_int(job.get("run_id")):
        return None, {}, "identity_mismatch_run"
    if job.get("run_attempt") != run_attempt or not _is_positive_int(job.get("run_attempt")):
        return None, {}, "identity_mismatch_attempt"
    if job.get("head_sha") != head_sha:
        return None, {}, "identity_mismatch_sha"
    if job.get("head_branch") != head_branch:
        return None, {}, "identity_mismatch_branch"
    if _non_empty_str(job.get("workflow_name")) != workflow_name:
        return None, {}, "identity_mismatch_workflow"
    raw_job_name = job.get("name")
    if (
        not isinstance(raw_job_name, str)
        or not raw_job_name.strip()
        or raw_job_name != check_name
    ):
        return None, {}, "identity_mismatch_name"
    if _is_draft_checkpoint_name_variant(raw_job_name):
        return None, {}, "draft_checkpoint_run"
    if _is_ambiguous_draft_or_full_ci_name(raw_job_name):
        return None, {}, "identity_mismatch_name"

    job_node_id: str | None = None
    raw_node_id = job.get("node_id")
    if raw_node_id is not None:
        job_node_id = _non_empty_str(raw_node_id)
        if job_node_id is None:
            return None, {}, "identity_mismatch_job"

    html_url_parts = _extract_job_url_parts(job.get("html_url"))
    if html_url_parts != (repo_slug, run_id, job_id):
        return None, {}, "identity_mismatch_repo"

    api_url = job.get("url")
    if api_url is not None:
        if not isinstance(api_url, str):
            return None, {}, "identity_mismatch_repo"
        match = _JOB_API_URL_RE.fullmatch(api_url.strip())
        if (
            not match
            or match.group("repo") != repo_slug
            or _parse_positive_int_str(match.group("job_id")) != job_id
        ):
            return None, {}, "identity_mismatch_repo"

    run_url = job.get("run_url")
    if run_url is not None:
        if not isinstance(run_url, str):
            return None, {}, "identity_mismatch_repo"
        match = _RUN_API_URL_RE.fullmatch(run_url.strip())
        if (
            not match
            or match.group("repo") != repo_slug
            or _parse_positive_int_str(match.group("run_id")) != run_id
        ):
            return None, {}, "identity_mismatch_repo"

    check_run_url = job.get("check_run_url")
    if check_run_url is not None:
        if not isinstance(check_run_url, str):
            return None, {}, "identity_mismatch_repo"
        match = _CHECK_RUN_API_URL_RE.fullmatch(check_run_url.strip())
        if (
            not match
            or match.group("repo") != repo_slug
            or _parse_positive_int_str(match.group("job_id")) != job_id
        ):
            return None, {}, "identity_mismatch_repo"

    job_status = _norm_upper(job.get("status"))
    job_conclusion = _norm_upper(job.get("conclusion"))

    if job_conclusion in FAILED_WORKFLOW_CONCLUSIONS:
        return None, {}, "job_failed_or_cancelled"
    if job_status in IN_FLIGHT_WORKFLOW_STATUSES and not job_conclusion:
        return None, {}, "job_still_running"
    stuck_status = job_status == "IN_PROGRESS" and job_conclusion == "SUCCESS"
    rejected: dict[str, Any] = {"stuck_status": stuck_status}
    if stuck_status:
        if raw_job_name in MANDATORY_SUCCESS_CHECK_NAMES:
            return None, rejected, "mandatory_check_name"
        if run_conclusion != "SUCCESS":
            return None, rejected, "run_conclusion_not_success"
    elif job_status in IN_FLIGHT_WORKFLOW_STATUSES and job_conclusion in SUCCESSFUL_WORKFLOW_CONCLUSIONS:
        return None, {}, UNRESOLVED_JOB_STATUS_REASON
    elif job_status != "COMPLETED":
        return None, {}, "job_not_completed"
    if job_conclusion not in SUCCESSFUL_WORKFLOW_CONCLUSIONS:
        return None, rejected, "job_conclusion_unconfirmed"
    mandatory_reason = _mandatory_check_invalid_conclusion_reason(raw_job_name)
    if mandatory_reason is not None and job_conclusion != "SUCCESS":
        return None, rejected, mandatory_reason
    if job_conclusion != expected_conclusion:
        return None, rejected, "source_conflict_conclusion"

    started_at = _parse_iso_utc(job.get("started_at"))
    completed_at = _parse_iso_utc(job.get("completed_at"))
    if started_at is None or completed_at is None or completed_at < started_at:
        return None, rejected, "missing_or_invalid_job_timestamps"

    job_created_at: datetime | None = None
    raw_created_at = job.get("created_at")
    if raw_created_at is not None:
        job_created_at = _parse_iso_utc(raw_created_at)
        if job_created_at is None:
            return None, rejected, "missing_or_invalid_job_timestamps"
        if job_created_at > started_at or job_created_at > completed_at:
            return None, rejected, "source_conflict_timestamp"
        if run_created_at is not None and job_created_at < run_created_at:
            return None, rejected, "source_conflict_timestamp"
        if any(job_created_at > upd for upd in run_updated_ats):
            return None, rejected, "source_conflict_timestamp"

    if run_created_at is not None and started_at < run_created_at:
        return None, rejected, "source_conflict_timestamp"
    if run_started_at is not None and started_at < run_started_at:
        return None, rejected, "source_conflict_timestamp"
    if any(completed_at > upd for upd in run_updated_ats):
        return None, rejected, "source_conflict_timestamp"

    if check_started_raw not in (None, ""):
        check_started_at = _parse_iso_utc(check_started_raw)
        if check_started_at is None or check_started_at != started_at:
            return None, rejected, "source_conflict_timestamp"

    if check_completed_raw not in (None, ""):
        check_completed_at = _parse_iso_utc(check_completed_raw)
        if check_completed_at is None or check_completed_at != completed_at:
            return None, rejected, "source_conflict_timestamp"

    normalized_steps = _normalize_steps(
        job,
        job_started=started_at,
        job_completed=completed_at,
        job_conclusion=job_conclusion,
    )
    if normalized_steps is None:
        return None, rejected, "source_conflict_steps"
    if stuck_status and any(step[3] not in {"SUCCESS", "SKIPPED"} for step in normalized_steps):
        return None, rejected, "source_conflict_steps"

    return (
        {
            "id": job["id"],
            "run_id": job["run_id"],
            "run_attempt": job["run_attempt"],
            "head_sha": job["head_sha"],
            "head_branch": job["head_branch"],
            "workflow_name": job["workflow_name"].strip(),
            "name": raw_job_name,
            "html_url": job["html_url"].strip(),
            "status": job_status,
            "conclusion": job_conclusion,
            "started_at": started_at,
            "completed_at": completed_at,
            "steps": normalized_steps,
        },
        {
            "stuck_status": stuck_status,
            "node_id": job_node_id,
            "created_at": job_created_at,
        },
        None,
    )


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
    by_id: dict[int, dict[str, Any]] = {}
    for entry in all_jobs:
        entry_id = entry["id"]
        if entry_id in by_id and not _strict_json_equal(entry, by_id[entry_id]):
            return None, None, "conflicting_attempt_jobs_snapshot"
        by_id[entry_id] = entry
    if any(count != len(by_id) or count != len(all_jobs) for count in expected_counts):
        return None, None, "incomplete_attempt_jobs_pagination"
    return by_id, list(by_id.values()), None


def _validate_attempt_other_jobs(
    attempt_jobs: list[dict[str, Any]],
    attempt_by_id: dict[int, dict[str, Any]],
    target_job_norm: dict[str, Any],
    checks: list[dict[str, Any]],
    *,
    repo_slug: str,
    head_sha: str,
    head_branch: str,
    workflow_name: str,
    check_name: str,
    run_id: int,
    run_attempt: int,
    job_id: int,
    target_started_at: datetime,
    target_created_at: datetime | None = None,
    target_node_id: str | None = None,
    run_created_at: datetime | None = None,
    run_started_at: datetime | None = None,
    run_updated_ats: tuple[datetime, ...] = (),
    run_conclusion: str | None = None,
    valid_prev_attempt_job_ids: set[int] | frozenset[int] = frozenset(),
) -> str | None:
    """Validate every non-target job and rollup row bidirectionally."""
    norm_run_conclusion = _norm_upper(run_conclusion)
    if any(
        other["id"] != job_id and _norm_upper(other.get("conclusion")) in FAILED_WORKFLOW_CONCLUSIONS
        for other in attempt_jobs
    ):
        return "source_conflict_attempt_failure"
    if any(prev_jid in attempt_by_id for prev_jid in valid_prev_attempt_job_ids):
        return "source_conflict_sibling_check"

    rollup_by_job_id: dict[int, list[dict[str, Any]]] = {}
    for rc in checks:
        rc_url = rc.get("detailsUrl")
        if not isinstance(rc_url, str):
            continue
        rc_parsed = _parse_github_actions_check_url(rc_url.strip())
        if rc_parsed is None:
            continue
        rc_repo = rc_parsed["repo"]
        rc_run_id = rc_parsed["run_id"]
        rc_job_id = rc_parsed["job_id"]
        if rc_run_id == run_id:
            if rc_repo != repo_slug:
                return "identity_mismatch_repo"
            if rc_parsed["attempt"] is not None and rc_parsed["attempt"] != run_attempt:
                return "identity_mismatch_attempt"
            if not rc_parsed["canonical"] or rc_job_id is None:
                return "attempt_job_identity_mismatch"
            rollup_by_job_id.setdefault(rc_job_id, []).append(rc)
        elif rc_job_id is not None and rc_job_id in attempt_by_id:
            if rc_repo != repo_slug:
                return "identity_mismatch_repo"
            return "attempt_job_identity_mismatch"

    exempted_prev_job_ids: list[int] = []
    for rc_job_id in rollup_by_job_id:
        if rc_job_id not in attempt_by_id:
            if rc_job_id in valid_prev_attempt_job_ids:
                exempted_prev_job_ids.append(rc_job_id)
                continue
            return "missing_rollup_job_in_attempt_jobs"

    for rc in rollup_by_job_id.get(job_id, ()):
        if (
            rc.get("name") != target_job_norm["name"]
            or _non_empty_str(rc.get("workflowName")) != target_job_norm["workflow_name"]
        ):
            return "attempt_job_identity_mismatch"
        rc_status = _norm_upper(rc.get("status"))
        rc_conclusion = _norm_upper(rc.get("conclusion"))
        if rc_conclusion in FAILED_WORKFLOW_CONCLUSIONS:
            return "source_conflict_attempt_failure"
        if (
            rc_status not in ({"COMPLETED"} | IN_FLIGHT_WORKFLOW_STATUSES)
            or rc_conclusion != target_job_norm["conclusion"]
        ):
            return "source_conflict_sibling_check"
        rc_started_raw = rc.get("startedAt")
        if rc_started_raw not in (None, ""):
            rc_started = _parse_iso_utc(rc_started_raw)
            if rc_started is None or rc_started != target_job_norm["started_at"]:
                return "source_conflict_timestamp"
        rc_completed_raw = rc.get("completedAt")
        if rc_completed_raw not in (None, ""):
            rc_completed = _parse_iso_utc(rc_completed_raw)
            if rc_completed is None or rc_completed != target_job_norm["completed_at"]:
                return "source_conflict_timestamp"

    seen_node_ids: set[str] = {target_node_id} if target_node_id is not None else set()
    seen_job_names: set[str] = {check_name}
    attempt_start_bounds: list[datetime] = [target_started_at]
    if target_created_at is not None:
        attempt_start_bounds.append(target_created_at)
    if run_started_at is not None:
        attempt_start_bounds.append(run_started_at)
    for other in attempt_jobs:
        other_id = other["id"]
        if other_id == job_id:
            continue

        other_raw_node_id = other.get("node_id")
        if other_raw_node_id is not None:
            other_node_id = _non_empty_str(other_raw_node_id)
            if other_node_id is None or other_node_id in seen_node_ids:
                return "attempt_job_identity_mismatch"
            seen_node_ids.add(other_node_id)

        if (
            other.get("run_id") != run_id
            or not _is_positive_int(other.get("run_id"))
            or other.get("run_attempt") != run_attempt
            or not _is_positive_int(other.get("run_attempt"))
            or other.get("head_sha") != head_sha
            or other.get("head_branch") != head_branch
            or _non_empty_str(other.get("workflow_name")) != workflow_name
        ):
            return "attempt_job_identity_mismatch"
        other_raw_name = other.get("name")
        if not isinstance(other_raw_name, str) or not other_raw_name.strip():
            return "attempt_job_identity_mismatch"
        if _is_draft_checkpoint_name_variant(other_raw_name):
            return "draft_checkpoint_run"
        if _is_ambiguous_draft_or_full_ci_name(other_raw_name):
            return "identity_mismatch_name"
        other_name = other_raw_name
        if other_name in seen_job_names:
            return "source_conflict_sibling_check"
        seen_job_names.add(other_name)
        if _extract_job_url_parts(other.get("html_url")) != (repo_slug, run_id, other_id):
            return "attempt_job_identity_mismatch"
        other_api_url = other.get("url")
        if other_api_url is not None:
            if not isinstance(other_api_url, str):
                return "attempt_job_identity_mismatch"
            api_match = _JOB_API_URL_RE.fullmatch(other_api_url.strip())
            if (
                not api_match
                or api_match.group("repo") != repo_slug
                or _parse_positive_int_str(api_match.group("job_id")) != other_id
            ):
                return "attempt_job_identity_mismatch"
        other_run_url = other.get("run_url")
        if other_run_url is not None:
            if not isinstance(other_run_url, str):
                return "attempt_job_identity_mismatch"
            run_match = _RUN_API_URL_RE.fullmatch(other_run_url.strip())
            if (
                not run_match
                or run_match.group("repo") != repo_slug
                or _parse_positive_int_str(run_match.group("run_id")) != run_id
            ):
                return "attempt_job_identity_mismatch"
        other_check_run_url = other.get("check_run_url")
        if other_check_run_url is not None:
            if not isinstance(other_check_run_url, str):
                return "attempt_job_identity_mismatch"
            cr_match = _CHECK_RUN_API_URL_RE.fullmatch(other_check_run_url.strip())
            if (
                not cr_match
                or cr_match.group("repo") != repo_slug
                or _parse_positive_int_str(cr_match.group("job_id")) != other_id
            ):
                return "attempt_job_identity_mismatch"

        other_status = _norm_upper(other.get("status"))
        other_conclusion = _norm_upper(other.get("conclusion"))
        if other_status != "COMPLETED" or other_conclusion not in SUCCESSFUL_WORKFLOW_CONCLUSIONS:
            return "source_conflict_attempt_sibling_job"
        other_expected_wf = _mandatory_check_expected_workflow(other_name)
        if other_expected_wf is not None and workflow_name != other_expected_wf[0]:
            return "identity_mismatch_workflow"
        other_mandatory_reason = _mandatory_check_invalid_conclusion_reason(other_name)
        if other_mandatory_reason is not None:
            if other_conclusion != "SUCCESS":
                return other_mandatory_reason
            if norm_run_conclusion in _NON_SUCCESS_PASSING_CONCLUSIONS:
                return other_mandatory_reason

        other_started_raw = other.get("started_at")
        other_completed_raw = other.get("completed_at")
        other_started: datetime | None = None
        other_completed: datetime | None = None
        if other_started_raw is not None:
            other_started = _parse_iso_utc(other_started_raw)
            if other_started is None:
                return "source_conflict_attempt_sibling_job"
        if other_completed_raw is not None:
            other_completed = _parse_iso_utc(other_completed_raw)
            if other_completed is None:
                return "source_conflict_attempt_sibling_job"
        if _ends_before_start(other_started, other_completed, other_status, other_conclusion):
            return "source_conflict_attempt_sibling_job"
        if other_conclusion != "SKIPPED" and (other_started is None or other_completed is None):
            return "source_conflict_attempt_sibling_job"
        if other_started is not None:
            if run_created_at is not None and other_started < run_created_at:
                return "source_conflict_attempt_sibling_job"
            if run_started_at is not None and other_started < run_started_at:
                return "source_conflict_attempt_sibling_job"
            if any(other_started > upd for upd in run_updated_ats):
                return "source_conflict_attempt_sibling_job"
        if other_completed is not None:
            if run_created_at is not None and other_completed < run_created_at:
                return "source_conflict_attempt_sibling_job"
            if run_started_at is not None and other_completed < run_started_at:
                return "source_conflict_attempt_sibling_job"
            if any(other_completed > upd for upd in run_updated_ats):
                return "source_conflict_attempt_sibling_job"
        other_created: datetime | None = None
        other_raw_created = other.get("created_at")
        if other_raw_created is not None:
            other_created = _parse_iso_utc(other_raw_created)
            if other_created is None:
                return "source_conflict_attempt_sibling_job"
            if run_created_at is not None and other_created < run_created_at:
                return "source_conflict_attempt_sibling_job"
            if other_started is not None and other_created > other_started:
                return "source_conflict_attempt_sibling_job"
            if _ends_before_start(other_created, other_completed, other_status, other_conclusion):
                return "source_conflict_attempt_sibling_job"
            if any(other_created > upd for upd in run_updated_ats):
                return "source_conflict_attempt_sibling_job"

        if other_created is not None:
            attempt_start_bounds.append(other_created)
        if other_started is not None:
            attempt_start_bounds.append(other_started)
        elif other_completed is not None:
            attempt_start_bounds.append(other_completed)

        if _normalize_steps(
            other,
            job_started=other_started,
            job_completed=other_completed,
            job_conclusion=other_conclusion,
        ) is None:
            return "source_conflict_attempt_sibling_job"

        for rc in rollup_by_job_id.get(other_id, ()):
            if (
                rc.get("name") != other_name
                or _non_empty_str(rc.get("workflowName")) != workflow_name
            ):
                return "attempt_job_identity_mismatch"
            rc_status = _norm_upper(rc.get("status"))
            rc_conclusion = _norm_upper(rc.get("conclusion"))
            if rc_conclusion in FAILED_WORKFLOW_CONCLUSIONS:
                return "source_conflict_attempt_failure"
            if (
                rc_status not in ({"COMPLETED"} | IN_FLIGHT_WORKFLOW_STATUSES)
                or rc_conclusion != other_conclusion
            ):
                return "source_conflict_attempt_sibling_job"
            rc_started_raw = rc.get("startedAt")
            if rc_started_raw not in (None, ""):
                rc_started = _parse_iso_utc(rc_started_raw)
                if rc_started is None or rc_started != other_started:
                    return "source_conflict_attempt_sibling_job"
            rc_completed_raw = rc.get("completedAt")
            if rc_completed_raw not in (None, ""):
                rc_completed = _parse_iso_utc(rc_completed_raw)
                if rc_completed is None or rc_completed != other_completed:
                    return "source_conflict_attempt_sibling_job"

    if exempted_prev_job_ids:
        earliest_attempt_start = min(attempt_start_bounds)
        for prev_jid in exempted_prev_job_ids:
            prev_starts = [
                parsed
                for rc in rollup_by_job_id.get(prev_jid, ())
                if (parsed := _parse_iso_utc(rc.get("startedAt"))) is not None
            ]
            prev_completes = [
                parsed
                for rc in rollup_by_job_id.get(prev_jid, ())
                if (parsed := _parse_iso_utc(rc.get("completedAt"))) is not None
            ]
            prev_started = max(prev_starts) if prev_starts else None
            prev_completed = max(prev_completes) if prev_completes else None
            if (
                prev_started is None
                or prev_completed is None
                or prev_started >= earliest_attempt_start
                or prev_completed > earliest_attempt_start
            ):
                return "source_conflict_sibling_check"

    return None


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
    if pr_number is not None and not _is_positive_int(pr_number):
        return False
    pr_url = observation.get("url")
    if pr_url is not None:
        if not isinstance(pr_url, str):
            return False
        match = _PR_URL_RE.fullmatch(pr_url.strip())
        if not match or match.group("repo") != repo_slug:
            return False
        parsed_pr_number = _parse_positive_int_str(match.group("number"))
        if parsed_pr_number is None:
            return False
        if _is_positive_int(pr_number) and parsed_pr_number != pr_number:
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
    run-attempt jobs list all agree on full 7-tuple identity, matching
    successful conclusion, timestamps, and steps (with no supersession or
    sibling/source conflicts) has its ``status`` updated to ``"COMPLETED"``.
    The job must be ``COMPLETED`` too, or meet the stuck-status rule in the
    module docstring.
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
    pr_number: int | None = None
    if _is_positive_int(result.get("number")):
        pr_number = result["number"]
    elif isinstance(result.get("url"), str):
        pr_url_match = _PR_URL_RE.fullmatch(result["url"].strip())
        if pr_url_match:
            pr_number = _parse_positive_int_str(pr_url_match.group("number"))

    draft_run_ids = _draft_checkpoint_run_ids(checks)
    observed_run_ids = {
        rid
        for check in checks
        if (rid := _extract_run_id(check.get("detailsUrl"))) is not None
    }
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
            draft_run_ids=draft_run_ids | _waiting_transition_bridge_run_ids(checks),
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
    candidate_index_set = set(candidate_indices)
    tentatively_verified: set[int] = set()
    deferred_g1_deps: dict[int, set[int]] = {}
    deferred_ts_deps: dict[int, set[int]] = {}
    diag_pos_by_idx: dict[int, int] = {}
    seen_repo_identities: dict[str, set[Any]] = {k: set() for k in _REPO_IDENTITY_KEYS}

    def _record_repo_identity(identity: dict[str, Any]) -> None:
        for key in _REPO_IDENTITY_KEYS:
            val = identity.get(key)
            if val is not None:
                seen_repo_identities[key].add(val)

    seen_pr_ids: dict[int, set[int]] = {}
    seen_pr_numbers_by_id: dict[int, set[int]] = {}
    seen_tree_ids: set[str] = set()
    seen_run_node_owners: dict[str, set[int]] = {}
    seen_check_suite_nodes_by_id: dict[int, set[str]] = {}
    seen_check_suite_ids_by_node: dict[str, set[int]] = {}
    seen_workflow_run_numbers: dict[int, list[tuple[int, int, datetime | None]]] = {}
    live_job_owners: dict[int, set[tuple[int, int]]] = {}
    live_job_candidates: dict[int, set[int]] = {}
    live_node_owners: dict[str, set[tuple[int, int, int]]] = {}
    live_node_candidates: dict[str, set[int]] = {}

    for idx in candidate_indices:
        check = checks[idx]
        raw_status = str(check.get("status") or "").strip()
        check_status = raw_status.upper()
        check_conclusion = _norm_upper(check.get("conclusion"))
        raw_check_name = check.get("name")
        check_name = (
            raw_check_name
            if isinstance(raw_check_name, str) and raw_check_name.strip()
            else ""
        )
        workflow_name = _non_empty_str(check.get("workflowName")) or ""
        url_parts = _extract_job_url_parts(check.get("detailsUrl"))
        run_id: int | None = url_parts[1] if url_parts else None
        job_id: int | None = url_parts[2] if url_parts else None
        run_attempt: int | None = None
        # Set once a job record is itself in_progress/success. Whatever then
        # keeps the row unconfirmed is reported as the unmet condition.
        stuck_job = False

        def _reject(reason: str) -> None:
            diag = _make_diagnostic(
                run_id=run_id,
                run_attempt=run_attempt,
                job_id=job_id,
                check_name=check_name,
                workflow_name=workflow_name,
                original_status=raw_status or check_status,
                reconciled_status=raw_status or check_status,
                conclusion=check_conclusion,
                verified=False,
                reason=UNRESOLVED_JOB_STATUS_REASON if stuck_job else reason,
            )
            if stuck_job:
                diag["unmet_condition"] = reason
            diagnostics.append(diag)

        if run_index_error is not None or runs_by_id is None:
            _reject(run_index_error or "invalid_workflow_run_metadata")
            continue

        if _is_non_actions_check_type(check):
            _reject("non_actions_check_type")
            continue

        if not check_name or not workflow_name:
            _reject("missing_check_identity")
            continue

        if _is_draft_checkpoint_name_variant(check_name):
            _reject("draft_checkpoint_run")
            continue
        if _is_ambiguous_draft_or_full_ci_name(check_name):
            _reject("identity_mismatch_name")
            continue
        mandatory_reason = _mandatory_check_invalid_conclusion_reason(check_name)
        if mandatory_reason is not None and check_conclusion in _NON_SUCCESS_PASSING_CONCLUSIONS:
            _reject(mandatory_reason)
            continue
        expected_wf = _mandatory_check_expected_workflow(check_name)
        if expected_wf is not None and workflow_name != expected_wf[0]:
            _reject("identity_mismatch_workflow")
            continue

        if url_parts is None:
            details_url = check.get("detailsUrl")
            parsed_url = (
                _parse_github_actions_check_url(details_url.strip())
                if isinstance(details_url, str) and details_url.strip()
                else None
            )
            if (
                parsed_url is not None
                and parsed_url["repo"] is not None
                and parsed_url["repo"] != repo_slug
            ):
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
        obs_identity_err, obs_meta = _validate_run_identity(
            obs_run,
            repo_slug=repo_slug,
            head_sha=head_sha,
            head_branch=head_branch,
            pr_number=pr_number,
            run_id=run_id,
            run_attempt=obs_run_attempt,
            workflow_id=obs_workflow_id,
            require_html_url=False,
        )
        if obs_identity_err is not None:
            _reject(obs_identity_err)
            continue
        obs_repo_identity = obs_meta.get("repo_identity", {})
        _record_repo_identity(obs_repo_identity)
        for num, pid in obs_meta.get("pr_ids", {}).items():
            seen_pr_ids.setdefault(num, set()).add(pid)
            seen_pr_numbers_by_id.setdefault(pid, set()).add(num)
        if obs_meta.get("head_commit_tree_id") is not None:
            seen_tree_ids.add(obs_meta["head_commit_tree_id"])
        if obs_meta.get("node_id") is not None:
            seen_run_node_owners.setdefault(obs_meta["node_id"], set()).add(run_id)
        obs_created_at = _parse_iso_utc(obs_run.get("created_at"))
        if obs_created_at is None:
            _reject("incomplete_workflow_context")
            continue
        obs_event = _exact_event_str(obs_run.get("event"))
        if obs_event is None:
            _reject("incomplete_workflow_context")
            continue
        obs_pr_numbers = _extract_pr_numbers(obs_run.get("pull_requests"))
        if obs_pr_numbers is None:
            _reject("incomplete_workflow_context")
            continue
        if obs_event in _PR_EVENT_NAMES:
            if not obs_pr_numbers or (pr_number is not None and pr_number not in obs_pr_numbers):
                _reject("identity_mismatch_pull_requests")
                continue
        elif pr_number is not None and obs_pr_numbers and pr_number not in obs_pr_numbers:
            _reject("identity_mismatch_pull_requests")
            continue
        if context_incomplete:
            _reject("incomplete_workflow_context")
            continue
        if run_id in superseded_run_ids:
            _reject("run_superseded")
            continue
        pr_run_err = _has_unassociated_pr_run_conflict(
            runs_by_id,
            repo_slug=repo_slug,
            pr_number=pr_number,
            target_run_id=run_id,
            target_workflow_id=obs_workflow_id,
            target_created_at=obs_created_at,
            head_sha=head_sha,
            head_branch=head_branch,
            draft_run_ids=draft_run_ids,
            observed_run_ids=observed_run_ids,
        )
        if pr_run_err is not None:
            _reject(pr_run_err)
            continue
        known_links_err, known_meta = (
            _validate_observed_action_links_and_known_runs(
                checks,
                runs_by_id,
                repo_slug=repo_slug,
                head_sha=head_sha,
                head_branch=head_branch,
                pr_number=pr_number,
                target_run_id=run_id,
                surviving_run_ids=surviving_run_ids,
                superseded_run_ids=superseded_run_ids,
                draft_run_ids=draft_run_ids,
                candidate_index_set=candidate_index_set,
            )
        )
        if known_links_err is not None:
            _reject(known_links_err)
            continue
        known_repo_identity = known_meta["repo_identity"]
        known_pr_ids = known_meta["pr_ids"]
        known_pr_numbers_by_id = known_meta["pr_numbers_by_id"]
        known_tree_ids = known_meta["tree_ids"]
        known_run_node_ids = known_meta["run_node_ids"]
        known_check_suite_node_by_id = known_meta["check_suite_node_by_id"]
        known_check_suite_id_by_node = known_meta["check_suite_id_by_node"]
        known_workflow_run_numbers = known_meta["workflow_run_numbers"]
        known_workflow_names = known_meta["workflow_names"]
        known_workflow_paths = known_meta["workflow_paths"]
        known_path_workflows = known_meta["path_workflows"]
        known_deferred_g1 = known_meta["deferred_g1"]
        known_deferred_ts = known_meta["deferred_ts"]
        _record_repo_identity(known_repo_identity)
        for num, pid in known_pr_ids.items():
            seen_pr_ids.setdefault(num, set()).add(pid)
            seen_pr_numbers_by_id.setdefault(pid, set()).add(num)
        seen_tree_ids.update(known_tree_ids)
        for r_node, r_owner in known_run_node_ids.items():
            seen_run_node_owners.setdefault(r_node, set()).add(r_owner)
        for cs_id, cs_node in known_check_suite_node_by_id.items():
            seen_check_suite_nodes_by_id.setdefault(cs_id, set()).add(cs_node)
        for cs_node, cs_id in known_check_suite_id_by_node.items():
            seen_check_suite_ids_by_node.setdefault(cs_node, set()).add(cs_id)
        for wf_id, wf_entries in known_workflow_run_numbers.items():
            seen_workflow_run_numbers.setdefault(wf_id, []).extend(wf_entries)
        if (
            obs_workflow_id in known_workflow_names
            and known_workflow_names[obs_workflow_id] != workflow_name
        ):
            _reject("identity_mismatch_workflow")
            continue
        obs_path = obs_meta.get("path")
        if (
            _workflow_identity_conflicts(workflow_name, obs_path)
            or (obs_path is not None and obs_workflow_id in known_workflow_paths and known_workflow_paths[obs_workflow_id] != obs_path)
            or (obs_path is not None and obs_path in known_path_workflows and known_path_workflows[obs_path] != obs_workflow_id)
        ):
            _reject("identity_mismatch_workflow")
            continue
        if _repo_identities_conflict(obs_repo_identity, known_repo_identity):
            _reject("identity_mismatch_repo")
            continue
        obs_pr_ids = obs_meta.get("pr_ids", {})
        if any(
            (num in known_pr_ids and obs_pr_ids[num] != known_pr_ids[num])
            or (pid in known_pr_numbers_by_id and known_pr_numbers_by_id[pid] != num)
            for num, pid in obs_pr_ids.items()
        ):
            _reject("identity_mismatch_pull_requests")
            continue
        if (
            obs_meta.get("head_commit_tree_id") is not None
            and known_tree_ids
            and obs_meta["head_commit_tree_id"] not in known_tree_ids
        ):
            _reject("identity_mismatch_sha")
            continue
        if (
            obs_meta.get("node_id") is not None
            and obs_meta["node_id"] in known_run_node_ids
            and known_run_node_ids[obs_meta["node_id"]] != run_id
        ):
            _reject("identity_mismatch_run")
            continue
        obs_cs_id = obs_meta.get("check_suite_id")
        obs_cs_node = obs_meta.get("check_suite_node_id")
        if obs_cs_id is not None and obs_cs_node is not None:
            seen_check_suite_nodes_by_id.setdefault(obs_cs_id, set()).add(obs_cs_node)
            seen_check_suite_ids_by_node.setdefault(obs_cs_node, set()).add(obs_cs_id)
            if (
                (
                    obs_cs_id in known_check_suite_node_by_id
                    and known_check_suite_node_by_id[obs_cs_id] != obs_cs_node
                )
                or (
                    obs_cs_node in known_check_suite_id_by_node
                    and known_check_suite_id_by_node[obs_cs_node] != obs_cs_id
                )
            ):
                _reject("identity_mismatch_run")
                continue
        obs_run_number = obs_meta.get("run_number")
        if obs_run_number is not None:
            seen_workflow_run_numbers.setdefault(obs_workflow_id, []).append(
                (run_id, obs_run_number, obs_created_at)
            )
            if _has_workflow_run_number_conflict(
                known_workflow_run_numbers.get(obs_workflow_id, [])
                + [(run_id, obs_run_number, obs_created_at)]
            ):
                _reject("identity_mismatch_run")
                continue
        unadopted_pr_err = _has_unadopted_associated_pr_run_conflict(
            runs_by_id,
            pr_number=pr_number,
            target_run_id=run_id,
            target_pr_numbers=obs_pr_numbers,
            head_sha=head_sha,
            head_branch=head_branch,
            draft_run_ids=draft_run_ids,
            surviving_run_ids=surviving_run_ids,
            superseded_run_ids=superseded_run_ids,
        )
        if unadopted_pr_err is not None:
            _reject(unadopted_pr_err)
            continue
        obs_run_status = _norm_upper(obs_run.get("status"))
        obs_run_conclusion = _norm_upper(obs_run.get("conclusion"))
        if obs_run_status != "COMPLETED" or obs_run_conclusion not in SUCCESSFUL_WORKFLOW_CONCLUSIONS:
            _reject("run_not_completed_success")
            continue
        if mandatory_reason is not None and obs_run_conclusion != "SUCCESS":
            _reject(mandatory_reason)
            continue
        obs_created_at, obs_run_started_at, obs_updated_at, obs_ts_err = _validate_run_timestamps(
            obs_run,
            require_created_at=True,
        )
        if obs_ts_err is not None or obs_created_at is None:
            _reject(
                "incomplete_workflow_context"
                if obs_created_at is None and obs_ts_err in ("incomplete_workflow_context", "missing_or_invalid_run_timestamps")
                else (obs_ts_err or "missing_or_invalid_run_timestamps")
            )
            continue

        obs_effective_start: datetime | None = None
        if obs_run_attempt == 1 or obs_run_started_at is not None:
            obs_effective_start = (
                obs_run_started_at
                if (obs_run_attempt >= 2 and obs_run_started_at is not None)
                else obs_created_at
            )
        later_rerun_err = _has_surviving_workflows_later_rerun_conflict(
            runs_by_id,
            checks,
            surviving_run_ids=surviving_run_ids,
            target_run_id=run_id,
            target_workflow_id=obs_workflow_id,
            target_event=obs_event,
            target_pr_numbers=obs_pr_numbers,
            target_effective_start=obs_effective_start,
            target_updated_ats=(obs_updated_at,) if obs_updated_at is not None else (),
            head_sha=head_sha,
            head_branch=head_branch,
            pr_number=pr_number,
            draft_run_ids=draft_run_ids,
            repo_slug=repo_slug,
        )
        if later_rerun_err is not None:
            _reject(later_rerun_err)
            continue

        check_started_at = _parse_iso_utc(check.get("startedAt"))
        check_completed_at = _parse_iso_utc(check.get("completedAt"))
        target_sibling_err, target_deferred_g1, target_prev_attempt_job_ids = (
            _validate_target_run_sibling_checks(
                checks,
                repo_slug=repo_slug,
                run_id=run_id,
                workflow_name=workflow_name,
                run_attempt=obs_run_attempt,
                target_job_id=job_id,
                run_started_at=obs_run_started_at,
                run_conclusion=obs_run_conclusion,
                candidate_index_set=candidate_index_set,
            )
        )
        if target_sibling_err is not None:
            _reject(target_sibling_err)
            continue
        sibling_err = _has_sibling_check_conflict(
            checks,
            idx,
            repo_slug=repo_slug,
            workflow_name=workflow_name,
            check_name=check_name,
            check_conclusion=check_conclusion,
            run_id=run_id,
            job_id=job_id,
            check_started_at=check_started_at,
            check_completed_at=check_completed_at,
            surviving_run_ids=surviving_run_ids,
            valid_prev_attempt_job_ids=target_prev_attempt_job_ids,
        )
        if sibling_err is not None:
            _reject(sibling_err)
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
        live_identity_err, live_meta = _validate_run_identity(
            live_run,
            repo_slug=repo_slug,
            head_sha=head_sha,
            head_branch=head_branch,
            pr_number=pr_number,
            run_id=run_id,
            run_attempt=obs_run_attempt,
            workflow_id=obs_workflow_id,
            require_html_url=True,
        )
        if live_identity_err is not None:
            _reject(live_identity_err)
            continue
        live_repo_identity = live_meta.get("repo_identity", {})
        _record_repo_identity(live_repo_identity)
        for num, pid in live_meta.get("pr_ids", {}).items():
            seen_pr_ids.setdefault(num, set()).add(pid)
            seen_pr_numbers_by_id.setdefault(pid, set()).add(num)
        if live_meta.get("head_commit_tree_id") is not None:
            seen_tree_ids.add(live_meta["head_commit_tree_id"])
        if live_meta.get("node_id") is not None:
            seen_run_node_owners.setdefault(live_meta["node_id"], set()).add(run_id)
        if _repo_identities_conflict(obs_repo_identity, live_repo_identity) or _repo_identities_conflict(
            live_repo_identity, known_repo_identity
        ):
            _reject("identity_mismatch_repo")
            continue
        if (
            live_meta.get("head_commit_tree_id") is not None
            and known_tree_ids
            and live_meta["head_commit_tree_id"] not in known_tree_ids
        ):
            _reject("identity_mismatch_sha")
            continue
        if (
            live_meta.get("node_id") is not None
            and live_meta["node_id"] in known_run_node_ids
            and known_run_node_ids[live_meta["node_id"]] != run_id
        ):
            _reject("identity_mismatch_run")
            continue
        if (
            obs_meta.get("check_suite_id") is not None
            and live_meta.get("check_suite_id") is not None
            and obs_meta["check_suite_id"] != live_meta["check_suite_id"]
        ):
            _reject("identity_mismatch_run")
            continue
        if (
            obs_meta.get("run_number") is not None
            and live_meta.get("run_number") is not None
            and obs_meta["run_number"] != live_meta["run_number"]
        ):
            _reject("identity_mismatch_run")
            continue
        if (
            obs_meta.get("head_commit_tree_id") is not None
            and live_meta.get("head_commit_tree_id") is not None
            and obs_meta["head_commit_tree_id"] != live_meta["head_commit_tree_id"]
        ):
            _reject("identity_mismatch_sha")
            continue
        if (
            obs_meta.get("path") is not None
            and live_meta.get("path") is not None
            and obs_meta["path"] != live_meta["path"]
        ):
            _reject("identity_mismatch_workflow")
            continue
        live_path = live_meta.get("path")
        if (
            _workflow_identity_conflicts(workflow_name, live_path)
            or (live_path is not None and obs_workflow_id in known_workflow_paths and known_workflow_paths[obs_workflow_id] != live_path)
            or (live_path is not None and live_path in known_path_workflows and known_path_workflows[live_path] != obs_workflow_id)
        ):
            _reject("identity_mismatch_workflow")
            continue
        if (
            obs_meta.get("node_id") is not None
            and live_meta.get("node_id") is not None
            and obs_meta["node_id"] != live_meta["node_id"]
        ):
            _reject("identity_mismatch_run")
            continue
        if (
            obs_meta.get("check_suite_node_id") is not None
            and live_meta.get("check_suite_node_id") is not None
            and obs_meta["check_suite_node_id"] != live_meta["check_suite_node_id"]
        ):
            _reject("identity_mismatch_run")
            continue
        eff_cs_id = (
            live_meta.get("check_suite_id")
            if live_meta.get("check_suite_id") is not None
            else obs_meta.get("check_suite_id")
        )
        eff_cs_node = (
            live_meta.get("check_suite_node_id")
            if live_meta.get("check_suite_node_id") is not None
            else obs_meta.get("check_suite_node_id")
        )
        if eff_cs_id is not None and eff_cs_node is not None:
            seen_check_suite_nodes_by_id.setdefault(eff_cs_id, set()).add(eff_cs_node)
            seen_check_suite_ids_by_node.setdefault(eff_cs_node, set()).add(eff_cs_id)
            if (
                (
                    eff_cs_id in known_check_suite_node_by_id
                    and known_check_suite_node_by_id[eff_cs_id] != eff_cs_node
                )
                or (
                    eff_cs_node in known_check_suite_id_by_node
                    and known_check_suite_id_by_node[eff_cs_node] != eff_cs_id
                )
            ):
                _reject("identity_mismatch_run")
                continue
        eff_run_number = (
            live_meta.get("run_number")
            if live_meta.get("run_number") is not None
            else obs_meta.get("run_number")
        )
        if eff_run_number is not None:
            seen_workflow_run_numbers.setdefault(obs_workflow_id, []).append(
                (run_id, eff_run_number, obs_created_at)
            )
            if _has_workflow_run_number_conflict(
                known_workflow_run_numbers.get(obs_workflow_id, [])
                + [(run_id, eff_run_number, obs_created_at)]
            ):
                _reject("identity_mismatch_run")
                continue
        live_pr_ids = live_meta.get("pr_ids", {})
        obs_pr_numbers_by_id = {pid: num for num, pid in obs_pr_ids.items()}
        if any(
            num in live_pr_ids and obs_pr_ids[num] != live_pr_ids[num]
            for num in obs_pr_ids
        ) or any(
            (pid in obs_pr_numbers_by_id and obs_pr_numbers_by_id[pid] != num)
            or (num in known_pr_ids and live_pr_ids[num] != known_pr_ids[num])
            or (pid in known_pr_numbers_by_id and known_pr_numbers_by_id[pid] != num)
            for num, pid in live_pr_ids.items()
        ):
            _reject("identity_mismatch_pull_requests")
            continue
        live_event = _exact_event_str(live_run.get("event"))
        if live_event != obs_event:
            _reject("identity_mismatch_event")
            continue
        live_pr_numbers = _extract_pr_numbers(live_run.get("pull_requests"))
        if (
            live_pr_numbers is None
            or live_pr_numbers != obs_pr_numbers
            or (
                live_event in _PR_EVENT_NAMES
                and (not live_pr_numbers or (pr_number is not None and pr_number not in live_pr_numbers))
            )
            or (pr_number is not None and live_pr_numbers and pr_number not in live_pr_numbers)
        ):
            _reject("identity_mismatch_pull_requests")
            continue
        live_created_at, live_run_started_at, live_updated_at, live_ts_err = _validate_run_timestamps(
            live_run,
            require_created_at=True,
        )
        if live_ts_err is not None or live_created_at is None:
            _reject("missing_or_invalid_run_timestamps")
            continue
        if live_created_at != obs_created_at:
            _reject("source_conflict_run_created_at")
            continue
        if (
            obs_run_started_at is not None
            and live_run_started_at is not None
            and obs_run_started_at != live_run_started_at
        ):
            _reject("source_conflict_run_timestamps")
            continue
        effective_run_started_at = (
            live_run_started_at if live_run_started_at is not None else obs_run_started_at
        )
        run_updated_ats = tuple(t for t in (obs_updated_at, live_updated_at) if t is not None)
        live_run_status = _norm_upper(live_run.get("status"))
        live_run_conclusion = _norm_upper(live_run.get("conclusion"))
        if (
            live_run_status != "COMPLETED"
            or live_run_conclusion not in SUCCESSFUL_WORKFLOW_CONCLUSIONS
            or live_run_conclusion != obs_run_conclusion
        ):
            _reject("run_not_completed_success")
            continue
        if mandatory_reason is not None and live_run_conclusion != "SUCCESS":
            _reject(mandatory_reason)
            continue

        target_sibling_err, target_deferred_g1, target_prev_attempt_job_ids = (
            _validate_target_run_sibling_checks(
                checks,
                repo_slug=repo_slug,
                run_id=run_id,
                workflow_name=workflow_name,
                run_attempt=obs_run_attempt,
                target_job_id=job_id,
                run_created_at=live_created_at,
                run_started_at=effective_run_started_at,
                run_updated_ats=run_updated_ats,
                run_conclusion=live_run_conclusion,
                candidate_index_set=candidate_index_set,
            )
        )
        if target_sibling_err is not None:
            _reject(target_sibling_err)
            continue

        live_effective_start = (
            effective_run_started_at
            if (obs_run_attempt >= 2 and effective_run_started_at is not None)
            else live_created_at
        )
        later_rerun_err = _has_later_rerun_conflict(
            runs_by_id,
            checks,
            target_run_id=run_id,
            target_workflow_id=obs_workflow_id,
            target_event=obs_event,
            target_pr_numbers=obs_pr_numbers,
            target_effective_start=live_effective_start,
            target_updated_ats=run_updated_ats,
            head_sha=head_sha,
            head_branch=head_branch,
            pr_number=pr_number,
            draft_run_ids=draft_run_ids,
            repo_slug=repo_slug,
        )
        if later_rerun_err is not None:
            _reject(later_rerun_err)
            continue

        # Endpoint 2: Authoritative single job.
        job_payload, job_err = _call_gh_json(["api", f"repos/{repo_slug}/actions/jobs/{job_id}"])
        if job_err is not None:
            _reject(job_err)
            continue
        job_norm, job_opt_meta, job_validation_err = _validate_job_payload(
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
            run_conclusion=live_run_conclusion,
            check_started_raw=check.get("startedAt"),
            check_completed_raw=check.get("completedAt"),
            run_created_at=live_created_at,
            run_started_at=effective_run_started_at,
            run_updated_ats=run_updated_ats,
        )
        stuck_job = bool(job_opt_meta.get("stuck_status"))
        if job_validation_err is not None or job_norm is None:
            _reject(job_validation_err or "malformed_job_payload")
            continue
        live_job_owners.setdefault(job_id, set()).add((run_id, obs_run_attempt))
        live_job_candidates.setdefault(job_id, set()).add(idx)
        if job_opt_meta.get("node_id") is not None:
            live_node_owners.setdefault(job_opt_meta["node_id"], set()).add(
                (run_id, obs_run_attempt, job_id)
            )
            live_node_candidates.setdefault(job_opt_meta["node_id"], set()).add(idx)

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
        for entry in attempt_jobs:
            if (
                _is_positive_int(entry.get("run_id"))
                and entry.get("run_id") == run_id
                and _is_positive_int(entry.get("run_attempt"))
                and entry.get("run_attempt") == obs_run_attempt
            ):
                eid = entry["id"]
                live_job_owners.setdefault(eid, set()).add((run_id, obs_run_attempt))
                live_job_candidates.setdefault(eid, set()).add(idx)
                enode = _non_empty_str(entry.get("node_id"))
                if enode is not None:
                    live_node_owners.setdefault(enode, set()).add(
                        (run_id, obs_run_attempt, eid)
                    )
                    live_node_candidates.setdefault(enode, set()).add(idx)
        attempt_job_raw = attempt_by_id.get(job_id)
        if attempt_job_raw is None:
            _reject("missing_job_in_attempt_jobs")
            continue
        attempt_job_norm, attempt_job_opt_meta, attempt_job_err = _validate_job_payload(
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
            run_conclusion=live_run_conclusion,
            check_started_raw=check.get("startedAt"),
            check_completed_raw=check.get("completedAt"),
            run_created_at=live_created_at,
            run_started_at=effective_run_started_at,
            run_updated_ats=run_updated_ats,
        )
        stuck_job = stuck_job or bool(attempt_job_opt_meta.get("stuck_status"))
        if attempt_job_err is not None or attempt_job_norm is None:
            _reject(attempt_job_err or "source_conflict_attempt_jobs")
            continue
        if attempt_job_norm != job_norm:
            if attempt_job_norm["steps"] != job_norm["steps"]:
                _reject("source_conflict_steps")
            else:
                _reject("source_conflict_attempt_jobs")
            continue
        if (
            job_opt_meta.get("node_id") is not None
            and attempt_job_opt_meta.get("node_id") is not None
            and job_opt_meta["node_id"] != attempt_job_opt_meta["node_id"]
        ):
            _reject("identity_mismatch_job")
            continue
        if (
            job_opt_meta.get("created_at") is not None
            and attempt_job_opt_meta.get("created_at") is not None
            and job_opt_meta["created_at"] != attempt_job_opt_meta["created_at"]
        ):
            _reject("source_conflict_timestamp")
            continue

        other_jobs_err = _validate_attempt_other_jobs(
            attempt_jobs,
            attempt_by_id,
            job_norm,
            checks,
            repo_slug=repo_slug,
            head_sha=head_sha,
            head_branch=head_branch,
            workflow_name=workflow_name,
            check_name=check_name,
            run_id=run_id,
            run_attempt=obs_run_attempt,
            job_id=job_id,
            target_started_at=job_norm["started_at"],
            target_created_at=(
                job_opt_meta.get("created_at")
                if job_opt_meta.get("created_at") is not None
                else attempt_job_opt_meta.get("created_at")
            ),
            target_node_id=(
                job_opt_meta.get("node_id")
                if job_opt_meta.get("node_id") is not None
                else attempt_job_opt_meta.get("node_id")
            ),
            run_created_at=live_created_at,
            run_started_at=effective_run_started_at,
            run_updated_ats=run_updated_ats,
            run_conclusion=live_run_conclusion,
            valid_prev_attempt_job_ids=target_prev_attempt_job_ids,
        )
        if other_jobs_err is not None:
            _reject(other_jobs_err)
            continue

        # All authoritative checks agreed with full 7-tuple identity.
        # Defer status mutation until every candidate check has been evaluated
        # against the same unmodified observation snapshot.
        diag_pos_by_idx[idx] = len(diagnostics)
        tentatively_verified.add(idx)
        deferred_g1_deps[idx] = known_deferred_g1 | target_deferred_g1
        deferred_ts_deps[idx] = known_deferred_ts
        diag = _make_diagnostic(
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
        if stuck_job:
            diag["reason"] = STUCK_JOB_STATUS_REASON
            diag["job_status"] = job_norm["status"]
        diagnostics.append(diag)

    def _revoke_tentative(target_idx: int, reason: str) -> None:
        if target_idx not in tentatively_verified:
            return
        tentatively_verified.remove(target_idx)
        diag = diagnostics[diag_pos_by_idx[target_idx]]
        diag["reconciled_status"] = diag["original_status"]
        diag["verified"] = False
        diag["reason"] = reason

    if any(len(vals) > 1 for vals in seen_repo_identities.values()):
        for v_idx in list(tentatively_verified):
            _revoke_tentative(v_idx, "identity_mismatch_repo")
    if any(len(ids) > 1 for ids in seen_pr_ids.values()) or any(
        len(nums) > 1 for nums in seen_pr_numbers_by_id.values()
    ):
        for v_idx in list(tentatively_verified):
            _revoke_tentative(v_idx, "identity_mismatch_pull_requests")
    if len(seen_tree_ids) > 1:
        for v_idx in list(tentatively_verified):
            _revoke_tentative(v_idx, "identity_mismatch_sha")
    if any(len(rids) > 1 for rids in seen_run_node_owners.values()):
        for v_idx in list(tentatively_verified):
            _revoke_tentative(v_idx, "identity_mismatch_run")
    if (
        any(len(nodes) > 1 for nodes in seen_check_suite_nodes_by_id.values())
        or any(len(ids) > 1 for ids in seen_check_suite_ids_by_node.values())
        or any(
            _has_workflow_run_number_conflict(entries)
            for entries in seen_workflow_run_numbers.values()
        )
    ):
        for v_idx in list(tentatively_verified):
            _revoke_tentative(v_idx, "identity_mismatch_run")
    conflicting_job_candidates: set[int] = set()
    for jid, owners in live_job_owners.items():
        if len(owners) > 1:
            conflicting_job_candidates.update(live_job_candidates.get(jid, ()))
    for node_id, owners in live_node_owners.items():
        if len(owners) > 1:
            conflicting_job_candidates.update(live_node_candidates.get(node_id, ()))
    for v_idx in sorted(conflicting_job_candidates):
        _revoke_tentative(v_idx, "attempt_job_identity_mismatch")

    changed = True
    while changed:
        changed = False
        for idx in list(tentatively_verified):
            g1_deps = deferred_g1_deps.get(idx)
            if g1_deps and not g1_deps.issubset(tentatively_verified):
                _revoke_tentative(idx, "source_conflict_sibling_check")
                changed = True
                continue
            ts_deps = deferred_ts_deps.get(idx)
            if ts_deps and not ts_deps.issubset(tentatively_verified):
                _revoke_tentative(idx, "source_conflict_timestamp")
                changed = True

    for idx in candidate_indices:
        if idx in tentatively_verified:
            checks[idx]["status"] = "COMPLETED"

    result["jobReconciliation"] = diagnostics
    return result
