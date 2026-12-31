#!/usr/bin/env python3
"""Read-only Cloud Scheduler restart evidence exporter.

Reads actual Cloud Scheduler job configurations, Cloud Run revision metadata,
a completed GitHub Actions deployment run, and Cloud Logging records using
strictly allowlisted read-only CLI commands. Projects all output to allowlisted
sanitized fields compatible with ``assess_scheduler_restart.py``.

Never triggers jobs, restarts services, deploys, mutates IAM/variables, or
establishes live acceptance.
"""

import argparse
import datetime as dt
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import urllib.parse

_THIS_DIR = str(Path(__file__).resolve().parent)
if _THIS_DIR not in sys.path:
    sys.path.insert(0, _THIS_DIR)

from restore_drill import PROJECT, REGION, DrillError, iso, require, write  # noqa: E402
from assess_scheduler_restart import (  # noqa: E402
    ATTEMPT_FINISHED_TYPE,
    DIGEST_RE,
    GCP_NAME_RE,
    IDENTIFIER_RE,
    LIVE_ACCEPTANCE_NOTICE,
    SERVICE,
    SHA_RE,
    format_utc_timestamp,
    parse_cron_schedule,
    parse_utc_timestamp,
    sanitize_rpc_status,
)

DEFAULT_REPO = "ajoe734/drts-fleet-platform"
DEFAULT_WORKFLOW_NAME = "Deploy — Dev"
DEFAULT_SCHEDULER_LIMIT = 2500
DEFAULT_RUN_LIMIT = 2500
DEFAULT_MIN_INTERVALS_EACH_SIDE = 2
DEPLOY_CLOCK_SKEW_SECONDS = 30
SUSPENDED_PROJECT = "nodal-alloy-503700-s3"

UTC_TIMEZONES = frozenset({"UTC", "Etc/UTC", "GMT", "Etc/GMT"})
SCHEDULER_USER_AGENT = "Google-Cloud-Scheduler"
SCHEDULED_TASK_PATH_PREFIXES = (
    "/api/internal/scheduled-tasks/",
    "/internal/scheduled-tasks/",
)
ROUTE_PATH_RE = re.compile(r"^/[A-Za-z0-9/_-]{1,256}$")
RUN_ID_RE = re.compile(r"^[0-9]{1,20}$")
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")

ALLOWED_GCLOUD_PREFIXES = frozenset({
    ("scheduler", "jobs", "list"),
    ("run", "revisions", "list"),
    ("run", "revisions", "describe"),
    ("logging", "read"),
})

KNOWN_GCP_ERROR_CODES = (
    "PERMISSION_DENIED",
    "UNAUTHENTICATED",
    "NOT_FOUND",
    "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
    "SERVICE_DISABLED",
    "INVALID_ARGUMENT",
    "RESOURCE_EXHAUSTED",
    "DEADLINE_EXCEEDED",
    "UNAVAILABLE",
)
GCP_ERROR_CODE_RE = re.compile(r"\b(?:" + "|".join(KNOWN_GCP_ERROR_CODES) + r")\b")
GCP_PERMISSION_RE = re.compile(
    r"(?<![@A-Za-z0-9_.-])"
    r"(?:cloudscheduler|logging|run|iam|resourcemanager)"
    r"\.[a-z][a-zA-Z0-9_]*\.[a-z][a-zA-Z0-9_]*"
    r"(?![@A-Za-z0-9_.-])"
)
_EXCLUDED_DOMAIN_SUFFIXES = (".com", ".net", ".org", ".io", ".dev", ".app")


def _extract_gcp_permissions(text):
    return sorted({
        perm
        for perm in GCP_PERMISSION_RE.findall(text)
        if not perm.lower().endswith(_EXCLUDED_DOMAIN_SUFFIXES)
    })
GCLOUD_PERMISSION_HINT_RE = re.compile(
    r"(?i)does not have permission|permission\s+['\"][^'\"]+['\"]\s+denied|forbidden|\b403\b"
)
GH_NOT_FOUND_RE = re.compile(r"(?i)\b404\b|not found|could not find")
GH_PERMISSION_RE = re.compile(
    r"(?i)\b403\b|\b401\b|permission|forbidden|authentication|not logged into|bad credentials"
)

GH_RUN_FIELDS = "databaseId,headSha,status,conclusion,createdAt,updatedAt,workflowName,event,jobs"

SCHEDULER_EXPORT_FILENAME = "scheduler-attempts.json"
RUN_EXPORT_FILENAME = "run-requests.json"
SCHEDULES_FILENAME = "schedules.json"
REVISION_MAP_FILENAME = "revision-map.json"
RESTART_RECEIPT_FILENAME = "restart-receipt.json"
ASSESSMENT_FILENAME = "assessment.json"
MANIFEST_FILENAME = "export-manifest.json"
STALE_DATA_FILENAMES = (
    SCHEDULER_EXPORT_FILENAME,
    RUN_EXPORT_FILENAME,
    SCHEDULES_FILENAME,
    REVISION_MAP_FILENAME,
    RESTART_RECEIPT_FILENAME,
    ASSESSMENT_FILENAME,
)


class ExportFailure(DrillError):
    """Sanitized failure carrying no raw stderr, URLs, credentials, or PII."""

    def __init__(
        self,
        code,
        *,
        denied_command=None,
        gcp_error_codes=None,
        denied_permissions=None,
        required_permission=None,
        ineligible_scheduler_jobs=None,
    ):
        super().__init__(code)
        self.code = code
        self.denied_command = denied_command
        self.gcp_error_codes = sorted(set(gcp_error_codes or ()))
        self.denied_permissions = sorted(set(denied_permissions or ()))
        self.required_permission = required_permission
        self.ineligible_scheduler_jobs = list(ineligible_scheduler_jobs or ())


def _fail(condition, code, **kwargs):
    if not condition:
        raise ExportFailure(code, **kwargs)


def _run_readonly_gcloud(args, *, required_permission, sanitized_command, timeout=90):
    prefix = tuple(args[:3]) if len(args) >= 3 else tuple(args)
    if prefix not in ALLOWED_GCLOUD_PREFIXES and tuple(args[:2]) not in ALLOWED_GCLOUD_PREFIXES:
        raise ExportFailure("disallowed_command", denied_command="disallowed_gcloud_command")
    try:
        result = subprocess.run(
            ["gcloud", *args],
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        raise ExportFailure(
            "command_timeout",
            denied_command=sanitized_command,
            required_permission=required_permission,
        ) from None
    except OSError:
        raise ExportFailure(
            "cli_unavailable",
            denied_command=sanitized_command,
            required_permission=required_permission,
        ) from None

    if result.returncode != 0:
        stderr = result.stderr or ""
        codes = sorted(set(GCP_ERROR_CODE_RE.findall(stderr)))
        reported_perms = _extract_gcp_permissions(stderr)
        is_perm_denied = (
            "PERMISSION_DENIED" in codes
            or "ACCESS_TOKEN_SCOPE_INSUFFICIENT" in codes
            or "UNAUTHENTICATED" in codes
            or bool(GCLOUD_PERMISSION_HINT_RE.search(stderr))
            or bool(reported_perms)
        )
        if is_perm_denied:
            denied_perms = sorted(
                set(reported_perms) | ({required_permission} if required_permission else set())
            )
            raise ExportFailure(
                "permission_denied",
                denied_command=sanitized_command,
                gcp_error_codes=codes,
                denied_permissions=denied_perms,
                required_permission=required_permission,
            )
        raise ExportFailure(
            "command_failed",
            denied_command=sanitized_command,
            gcp_error_codes=codes,
            required_permission=required_permission,
        )

    try:
        return json.loads(result.stdout)
    except (ValueError, TypeError):
        raise ExportFailure(
            "invalid_command_json",
            denied_command=sanitized_command,
            required_permission=required_permission,
        ) from None


def _run_readonly_gh(args, *, sanitized_command, timeout=60):
    if tuple(args[:2]) != ("run", "view"):
        raise ExportFailure("disallowed_command", denied_command="disallowed_gh_command")
    try:
        result = subprocess.run(
            ["gh", *args],
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        raise ExportFailure("command_timeout", denied_command=sanitized_command) from None
    except OSError:
        raise ExportFailure("cli_unavailable", denied_command=sanitized_command) from None

    if result.returncode != 0:
        stderr = result.stderr or ""
        if GH_PERMISSION_RE.search(stderr):
            raise ExportFailure(
                "permission_denied",
                denied_command=sanitized_command,
                denied_permissions=["actions:read"],
                required_permission="actions:read",
            )
        if GH_NOT_FOUND_RE.search(stderr):
            raise ExportFailure(
                "missing_deploy_run_record",
                denied_command=sanitized_command,
            )
        raise ExportFailure(
            "missing_deploy_run_record",
            denied_command=sanitized_command,
        )

    try:
        return json.loads(result.stdout)
    except (ValueError, TypeError):
        raise ExportFailure(
            "invalid_command_json",
            denied_command=sanitized_command,
        ) from None


def _validate_inputs(
    *,
    project,
    region,
    service,
    deploy_run_id,
    expected_deploy_sha,
    repo,
    scheduler_limit,
    run_limit,
    min_intervals_each_side,
):
    _fail(isinstance(project, str) and project != SUSPENDED_PROJECT, "suspended_project_refused")
    _fail(isinstance(project, str) and bool(GCP_NAME_RE.fullmatch(project)), "invalid_project")
    _fail(isinstance(region, str) and bool(GCP_NAME_RE.fullmatch(region)), "invalid_region")
    _fail(isinstance(service, str) and bool(GCP_NAME_RE.fullmatch(service)), "invalid_service")
    _fail(isinstance(deploy_run_id, str) and bool(RUN_ID_RE.fullmatch(deploy_run_id)), "invalid_deploy_run_id")
    _fail(
        isinstance(expected_deploy_sha, str) and bool(SHA_RE.fullmatch(expected_deploy_sha)),
        "invalid_expected_deploy_sha",
    )
    _fail(isinstance(repo, str) and bool(REPO_RE.fullmatch(repo)), "invalid_repo")
    _fail(type(scheduler_limit) is int and scheduler_limit > 0, "invalid_query_limit")
    _fail(type(run_limit) is int and run_limit > 0, "invalid_query_limit")
    _fail(type(min_intervals_each_side) is int and min_intervals_each_side >= 1, "invalid_window_margin")
    if os.environ.get("GITHUB_ACTIONS") == "true":
        env_project = os.environ.get("DEV_GCP_PROJECT_ID")
        env_region = os.environ.get("DEV_GCP_REGION")
        if env_project is not None:
            _fail(env_project == project, "live_variables_changed")
        if env_region is not None:
            _fail(env_region == region, "live_variables_changed")


def _extract_route_path(uri):
    if not isinstance(uri, str) or not uri:
        return None
    parsed = urllib.parse.urlsplit(uri)
    path = parsed.path
    if not path or not ROUTE_PATH_RE.fullmatch(path):
        return None
    if not any(path.startswith(prefix) for prefix in SCHEDULED_TASK_PATH_PREFIXES):
        return None
    return path.rstrip("/")


def _read_schedules(*, project, region):
    sanitized_cmd = f"gcloud scheduler jobs list --location={region} --project={project} --quiet --format=json"
    raw_jobs = _run_readonly_gcloud(
        ["scheduler", "jobs", "list", f"--location={region}", f"--project={project}", "--quiet", "--format=json"],
        required_permission="cloudscheduler.jobs.list",
        sanitized_command=sanitized_cmd,
    )
    _fail(isinstance(raw_jobs, list), "invalid_scheduler_jobs_response", denied_command=sanitized_cmd)

    name_prefix_re = re.compile(
        r"^projects/" + re.escape(project) + r"/locations/" + re.escape(region) + r"/jobs/([A-Za-z0-9][A-Za-z0-9_-]{0,127})$"
    )
    schedules = {}
    route_paths = set()
    intervals = []
    ineligible_jobs = []
    for entry in raw_jobs:
        _fail(isinstance(entry, dict), "invalid_scheduler_jobs_response", denied_command=sanitized_cmd)
        raw_name = entry.get("name")
        match = name_prefix_re.fullmatch(raw_name) if isinstance(raw_name, str) else None
        _fail(match is not None, "invalid_scheduler_job_name", denied_command=sanitized_cmd)
        job_id = match.group(1)
        http_target = entry.get("httpTarget")
        if not isinstance(http_target, dict):
            continue
        route_path = _extract_route_path(http_target.get("uri"))
        if route_path is None:
            continue
        raw_state = entry.get("state")
        raw_method = http_target.get("httpMethod")
        if raw_state != "ENABLED" or raw_method != "POST":
            safe_state = (
                raw_state
                if isinstance(raw_state, str) and IDENTIFIER_RE.fullmatch(raw_state)
                else "UNKNOWN_STATE"
            )
            safe_method = (
                raw_method
                if isinstance(raw_method, str) and IDENTIFIER_RE.fullmatch(raw_method)
                else "UNKNOWN_METHOD"
            )
            reasons = []
            if raw_state != "ENABLED":
                reasons.append("not_enabled")
            if raw_method != "POST":
                reasons.append("not_post")
            ineligible_jobs.append({
                "job_id": job_id,
                "state": safe_state,
                "http_method": safe_method,
                "reasons": reasons,
            })
            continue
        time_zone = entry.get("timeZone")
        _fail(time_zone in UTC_TIMEZONES, "unsupported_schedule_timezone", denied_command=sanitized_cmd)
        schedule_expr = entry.get("schedule")
        try:
            parsed_cron = parse_cron_schedule(schedule_expr)
        except DrillError:
            raise ExportFailure("unsupported_or_invalid_schedule", denied_command=sanitized_cmd) from None
        schedules[job_id] = schedule_expr.strip()
        route_paths.add(route_path)
        intervals.append(parsed_cron["interval_seconds"])

    if ineligible_jobs:
        ineligible_jobs.sort(key=lambda item: item["job_id"])
        failure_code = (
            "scheduler_job_not_enabled"
            if any("not_enabled" in item["reasons"] for item in ineligible_jobs)
            else "scheduler_job_not_post"
        )
        raise ExportFailure(
            failure_code,
            denied_command=sanitized_cmd,
            ineligible_scheduler_jobs=ineligible_jobs,
        )

    _fail(len(schedules) > 0, "empty_scheduler_jobs", denied_command=sanitized_cmd)
    ordered_schedules = {job_id: schedules[job_id] for job_id in sorted(schedules.keys())}
    max_interval_seconds = max(intervals)
    return ordered_schedules, sorted(route_paths), max_interval_seconds


def _read_deploy_run(*, deploy_run_id, repo, expected_workflow_name):
    _fail(
        isinstance(expected_workflow_name, str) and bool(expected_workflow_name.strip()),
        "invalid_expected_workflow_name",
    )
    sanitized_cmd = f"gh run view {deploy_run_id} --repo {repo} --json {GH_RUN_FIELDS}"
    run_data = _run_readonly_gh(
        ["run", "view", deploy_run_id, "--repo", repo, "--json", GH_RUN_FIELDS],
        sanitized_command=sanitized_cmd,
    )
    _fail(isinstance(run_data, dict), "missing_deploy_run_record", denied_command=sanitized_cmd)
    _fail(str(run_data.get("databaseId")) == deploy_run_id, "missing_deploy_run_record", denied_command=sanitized_cmd)
    _fail(run_data.get("workflowName") == expected_workflow_name, "unexpected_deploy_workflow", denied_command=sanitized_cmd)
    _fail(
        run_data.get("status") == "completed" and run_data.get("conclusion") == "success",
        "deploy_run_not_succeeded",
        denied_command=sanitized_cmd,
    )
    # headSha is the commit the workflow was started from. deploy-dev.yml can build
    # another commit (its source_ref input), so this is not the deployed SHA. The
    # deployed SHA is matched against the revisions in _select_deploy_revisions.
    definition_sha = run_data.get("headSha")
    _fail(
        isinstance(definition_sha, str) and bool(SHA_RE.fullmatch(definition_sha)),
        "missing_deploy_definition_sha",
        denied_command=sanitized_cmd,
    )

    jobs = run_data.get("jobs")
    _fail(isinstance(jobs, list) and len(jobs) > 0, "missing_deploy_job_record", denied_command=sanitized_cmd)

    deploy_job = None
    for job in jobs:
        if not isinstance(job, dict):
            continue
        steps = job.get("steps")
        has_api_step = isinstance(steps, list) and any(
            isinstance(s, dict) and s.get("name") == "Deploy — api" for s in steps
        )
        if job.get("name") == "Deploy services" or has_api_step:
            deploy_job = job
            break
    _fail(deploy_job is not None, "missing_deploy_job_record", denied_command=sanitized_cmd)
    _fail(deploy_job.get("conclusion") == "success", "deploy_job_not_succeeded", denied_command=sanitized_cmd)

    try:
        job_started_utc, job_started_nanos = parse_utc_timestamp(deploy_job.get("startedAt"))
        job_completed_utc, job_completed_nanos = parse_utc_timestamp(deploy_job.get("completedAt"))
    except DrillError:
        raise ExportFailure("missing_deploy_job_record", denied_command=sanitized_cmd) from None

    steps = deploy_job.get("steps")
    _fail(isinstance(steps, list) and len(steps) > 0, "missing_deploy_job_steps", denied_command=sanitized_cmd)
    api_step = next(
        (s for s in steps if isinstance(s, dict) and s.get("name") == "Deploy — api"),
        None,
    )
    _fail(api_step is not None, "deploy_api_step_missing_or_failed", denied_command=sanitized_cmd)
    _fail(api_step.get("conclusion") == "success", "deploy_api_step_missing_or_failed", denied_command=sanitized_cmd)
    try:
        deploy_start_utc, deploy_start_nanos = parse_utc_timestamp(api_step.get("startedAt"))
    except DrillError:
        raise ExportFailure("deploy_api_step_missing_or_failed", denied_command=sanitized_cmd) from None

    _fail(deploy_start_utc <= job_completed_utc, "invalid_deploy_window", denied_command=sanitized_cmd)
    return {
        "deploy_run_id": deploy_run_id,
        "definition_sha": definition_sha,
        "workflow_name": run_data.get("workflowName"),
        "deploy_window_start_utc": deploy_start_utc,
        "deploy_window_start": format_utc_timestamp(deploy_start_utc, deploy_start_nanos),
        "deploy_window_end_utc": job_completed_utc,
        "deploy_window_end": format_utc_timestamp(job_completed_utc, job_completed_nanos),
    }


def _extract_canonical_digest(raw_value):
    if not isinstance(raw_value, str) or not raw_value:
        return None
    match = DIGEST_RE.fullmatch(raw_value)
    return match.group(1) if match else None


def _parse_revision_object(raw_rev, *, service):
    if not isinstance(raw_rev, dict):
        raise ExportFailure("invalid_revision_record")
    metadata = raw_rev.get("metadata")
    if not isinstance(metadata, dict):
        raise ExportFailure("invalid_revision_record")
    name = metadata.get("name")
    _fail(isinstance(name, str) and bool(GCP_NAME_RE.fullmatch(name)), "invalid_revision_name")
    _fail(name.startswith(service + "-"), "revision_service_mismatch")

    try:
        created_utc, created_nanos = parse_utc_timestamp(metadata.get("creationTimestamp"))
    except DrillError:
        raise ExportFailure("invalid_revision_timestamp") from None

    status = raw_rev.get("status") if isinstance(raw_rev.get("status"), dict) else {}
    conditions = status.get("conditions") if isinstance(status.get("conditions"), list) else []
    ready_cond = next(
        (c for c in conditions if isinstance(c, dict) and c.get("type") == "Ready"),
        None,
    )
    healthy_cond = next(
        (c for c in conditions if isinstance(c, dict) and c.get("type") == "ContainerHealthy"),
        None,
    )
    is_ready = bool(ready_cond and ready_cond.get("status") == "True")
    ready_reason = ready_cond.get("reason") if isinstance(ready_cond, dict) else None
    ready_utc = None
    ready_nanos = ""
    ready_time_source = None
    if is_ready:
        if ready_reason == "Retired":
            if healthy_cond and healthy_cond.get("status") == "True":
                ltt = healthy_cond.get("lastTransitionTime")
                if isinstance(ltt, str) and ltt:
                    try:
                        ready_utc, ready_nanos = parse_utc_timestamp(ltt)
                        ready_time_source = "ContainerHealthy"
                    except DrillError:
                        ready_utc, ready_nanos = None, ""
        else:
            ltt = ready_cond.get("lastTransitionTime")
            if isinstance(ltt, str) and ltt:
                try:
                    ready_utc, ready_nanos = parse_utc_timestamp(ltt)
                    ready_time_source = "Ready"
                except DrillError:
                    ready_utc, ready_nanos = None, ""

    spec = raw_rev.get("spec") if isinstance(raw_rev.get("spec"), dict) else {}
    containers = spec.get("containers") if isinstance(spec.get("containers"), list) else []
    primary = containers[0] if containers and isinstance(containers[0], dict) else {}

    image_digest = _extract_canonical_digest(status.get("imageDigest"))
    if image_digest is None:
        c_statuses = status.get("containerStatuses")
        if isinstance(c_statuses, list) and c_statuses and isinstance(c_statuses[0], dict):
            image_digest = _extract_canonical_digest(c_statuses[0].get("imageDigest"))
    if image_digest is None:
        image_digest = _extract_canonical_digest(primary.get("image"))

    candidate_sha = None
    env_entries = primary.get("env")
    if isinstance(env_entries, list):
        for entry in env_entries:
            if isinstance(entry, dict) and entry.get("name") == "DRTS_CANDIDATE_SHA":
                val = entry.get("value")
                if isinstance(val, str) and SHA_RE.fullmatch(val):
                    candidate_sha = val
                break

    return {
        "name": name,
        "created_utc": created_utc,
        "created_nanos": created_nanos,
        "is_ready": is_ready,
        "ready_utc": ready_utc,
        "ready_nanos": ready_nanos,
        "ready_time_source": ready_time_source,
        "image_digest": image_digest,
        "candidate_sha": candidate_sha,
    }


def _describe_revision(*, rev_name, project, region, service):
    _fail(isinstance(rev_name, str) and bool(GCP_NAME_RE.fullmatch(rev_name)), "invalid_revision_name")
    _fail(rev_name.startswith(service + "-"), "revision_service_mismatch")
    sanitized_cmd = (
        f"gcloud run revisions describe {rev_name} --region={region} --project={project} --quiet --format=json"
    )
    raw_rev = _run_readonly_gcloud(
        [
            "run",
            "revisions",
            "describe",
            rev_name,
            f"--region={region}",
            f"--project={project}",
            "--quiet",
            "--format=json",
        ],
        required_permission="run.revisions.get",
        sanitized_command=sanitized_cmd,
    )
    return _parse_revision_object(raw_rev, service=service)


def _read_revisions(*, project, region, service):
    sanitized_cmd = (
        f"gcloud run revisions list --service={service} --region={region} --project={project} --quiet --format=json"
    )
    raw_revs = _run_readonly_gcloud(
        [
            "run",
            "revisions",
            "list",
            f"--service={service}",
            f"--region={region}",
            f"--project={project}",
            "--quiet",
            "--format=json",
        ],
        required_permission="run.revisions.list",
        sanitized_command=sanitized_cmd,
    )
    _fail(isinstance(raw_revs, list), "invalid_revisions_response", denied_command=sanitized_cmd)
    _fail(len(raw_revs) > 0, "empty_revisions_list", denied_command=sanitized_cmd)

    revisions = [_parse_revision_object(item, service=service) for item in raw_revs]
    revisions.sort(key=lambda r: (r["created_utc"], r["created_nanos"], r["name"]))
    return revisions


def _select_deploy_revisions(revisions, deploy_info, *, expected_deploy_sha, project, region, service):
    skew = dt.timedelta(seconds=DEPLOY_CLOCK_SKEW_SECONDS)
    start_bound = deploy_info["deploy_window_start_utc"] - skew
    end_bound = deploy_info["deploy_window_end_utc"] + skew

    deploy_revisions = [
        rev
        for rev in revisions
        if rev["is_ready"]
        and start_bound <= rev["created_utc"] <= end_bound
        and rev["candidate_sha"] == expected_deploy_sha
    ]
    _fail(len(deploy_revisions) >= 1, "missing_after_revision_for_deploy")
    after_rev = deploy_revisions[-1]

    pre_revisions = [
        rev
        for rev in revisions
        if rev["is_ready"]
        and rev["created_utc"] < deploy_info["deploy_window_start_utc"]
        and rev["created_utc"] < deploy_revisions[0]["created_utc"]
        and rev["name"] != after_rev["name"]
    ]
    _fail(len(pre_revisions) >= 1, "missing_before_revision_for_deploy")
    before_rev = pre_revisions[-1]

    # Populate missing metadata from read-only describe if list omitted it; never fabricate.
    rev_by_name = {r["name"]: r for r in revisions}
    for target in (before_rev, after_rev):
        if target["image_digest"] is None or target["candidate_sha"] is None:
            described = _describe_revision(
                rev_name=target["name"], project=project, region=region, service=service
            )
            rev_by_name[target["name"]] = described
    before_rev = rev_by_name[before_rev["name"]]
    after_rev = rev_by_name[after_rev["name"]]

    _fail(before_rev["is_ready"], "missing_before_revision_for_deploy")
    _fail(
        after_rev["is_ready"] and after_rev["candidate_sha"] == expected_deploy_sha,
        "missing_after_revision_for_deploy",
    )
    _fail(after_rev["ready_utc"] is not None, "missing_revision_ready_timestamp")
    restarted_utc, restarted_nanos = after_rev["ready_utc"], after_rev["ready_nanos"]
    _fail(
        after_rev["created_utc"] <= restarted_utc <= deploy_info["deploy_window_end_utc"],
        "revision_ready_outside_deploy_window",
    )

    return before_rev, after_rev, restarted_utc, restarted_nanos, rev_by_name, [r["name"] for r in deploy_revisions]


def _read_and_sanitize_scheduler_logs(
    *, project, region, schedules, window_start_utc, window_end_utc, window_start_iso, window_end_iso, limit
):
    job_clauses = " OR ".join(f'resource.labels.job_id="{job_id}"' for job_id in sorted(schedules.keys()))
    log_filter = (
        f'resource.type="cloud_scheduler_job" '
        f'AND resource.labels.location="{region}" '
        f'AND ({job_clauses}) '
        f'AND jsonPayload."@type"="{ATTEMPT_FINISHED_TYPE}" '
        f'AND timestamp>="{window_start_iso}" '
        f'AND timestamp<="{window_end_iso}"'
    )
    sanitized_cmd = (
        f"gcloud logging read <scheduler-attempt-filter> --project={project} "
        f"--limit={limit} --order=asc --format=json --quiet"
    )
    raw_records = _run_readonly_gcloud(
        [
            "logging",
            "read",
            log_filter,
            f"--project={project}",
            f"--limit={limit}",
            "--order=asc",
            "--format=json",
            "--quiet",
        ],
        required_permission="logging.logEntries.list",
        sanitized_command=sanitized_cmd,
    )
    _fail(isinstance(raw_records, list), "export_not_list", denied_command=sanitized_cmd)
    _fail(len(raw_records) > 0, "empty_scheduler_export", denied_command=sanitized_cmd)
    # Check raw record count BEFORE deduplication or projection so truncation always fails closed.
    _fail(len(raw_records) < limit, "scheduler_export_limit_reached", denied_command=sanitized_cmd)

    seen = {}
    sanitized = []
    for record in raw_records:
        _fail(isinstance(record, dict), "record_not_object", denied_command=sanitized_cmd)
        insert_id = record.get("insertId")
        _fail(
            isinstance(insert_id, str) and bool(insert_id.strip()) and bool(IDENTIFIER_RE.fullmatch(insert_id)),
            "invalid_insert_id",
            denied_command=sanitized_cmd,
        )
        try:
            ts_utc, extra_nanos = parse_utc_timestamp(record.get("timestamp"))
        except DrillError:
            raise ExportFailure("invalid_timestamp", denied_command=sanitized_cmd) from None
        _fail(window_start_utc <= ts_utc <= window_end_utc, "record_outside_time_window", denied_command=sanitized_cmd)

        resource = record.get("resource")
        _fail(isinstance(resource, dict), "invalid_resource", denied_command=sanitized_cmd)
        if "type" in resource:
            _fail(resource["type"] == "cloud_scheduler_job", "invalid_resource_type", denied_command=sanitized_cmd)
        labels = resource.get("labels")
        _fail(isinstance(labels, dict), "invalid_resource_labels", denied_command=sanitized_cmd)
        _fail(labels.get("project_id") == project, "scheduler_project_mismatch", denied_command=sanitized_cmd)
        _fail(labels.get("location") == region, "scheduler_region_mismatch", denied_command=sanitized_cmd)
        job_id = labels.get("job_id")
        _fail(isinstance(job_id, str) and job_id in schedules, "unexpected_scheduler_job", denied_command=sanitized_cmd)

        payload = record.get("jsonPayload")
        if payload is None:
            payload = {}
        _fail(isinstance(payload, dict), "invalid_scheduler_payload", denied_command=sanitized_cmd)
        if "@type" in payload:
            _fail(payload["@type"] == ATTEMPT_FINISHED_TYPE, "invalid_scheduler_payload", denied_command=sanitized_cmd)
        raw_rpc_status = payload.get("status")
        _fail(raw_rpc_status is None or isinstance(raw_rpc_status, str), "invalid_scheduler_payload", denied_command=sanitized_cmd)

        http_req = record.get("httpRequest")
        if http_req is None:
            http_req = {}
        _fail(isinstance(http_req, dict), "invalid_http_request", denied_command=sanitized_cmd)
        http_status = http_req.get("status")
        if http_status is not None:
            _fail(type(http_status) is int and 100 <= http_status <= 599, "invalid_http_request", denied_command=sanitized_cmd)

        # Detect duplicate insertId conflicts using raw status before masking unrecognized values.
        fingerprint = (ts_utc, extra_nanos, project, region, job_id, raw_rpc_status, http_status)
        if insert_id in seen:
            _fail(seen[insert_id] == fingerprint, "conflicting_duplicate_insert_id", denied_command=sanitized_cmd)
            continue
        seen[insert_id] = fingerprint

        out_payload = {"@type": ATTEMPT_FINISHED_TYPE}
        if raw_rpc_status is not None:
            out_payload["status"] = sanitize_rpc_status(raw_rpc_status)
        out_http = {"status": http_status} if http_status is not None else {}

        sanitized.append((
            (ts_utc, extra_nanos, insert_id),
            {
                "insertId": insert_id,
                "timestamp": format_utc_timestamp(ts_utc, extra_nanos),
                "resource": {
                    "type": "cloud_scheduler_job",
                    "labels": {
                        "project_id": project,
                        "location": region,
                        "job_id": job_id,
                    },
                },
                "jsonPayload": out_payload,
                "httpRequest": out_http,
            },
        ))

    sanitized.sort(key=lambda item: item[0])
    return [item[1] for item in sanitized]


def _read_and_sanitize_run_logs(
    *, project, region, service, route_paths, window_start_utc, window_end_utc, window_start_iso, window_end_iso, limit
):
    route_clauses = " OR ".join(f'httpRequest.requestUrl:"{path}"' for path in sorted(route_paths))
    log_filter = (
        f'resource.type="cloud_run_revision" '
        f'AND resource.labels.service_name="{service}" '
        f'AND resource.labels.location="{region}" '
        f'AND httpRequest.requestMethod="POST" '
        f'AND httpRequest.userAgent="{SCHEDULER_USER_AGENT}" '
        f'AND ({route_clauses}) '
        f'AND timestamp>="{window_start_iso}" '
        f'AND timestamp<="{window_end_iso}"'
    )
    sanitized_cmd = (
        f"gcloud logging read <cloud-run-post-filter> --project={project} "
        f"--limit={limit} --order=asc --format=json --quiet"
    )
    raw_records = _run_readonly_gcloud(
        [
            "logging",
            "read",
            log_filter,
            f"--project={project}",
            f"--limit={limit}",
            "--order=asc",
            "--format=json",
            "--quiet",
        ],
        required_permission="logging.logEntries.list",
        sanitized_command=sanitized_cmd,
    )
    _fail(isinstance(raw_records, list), "export_not_list", denied_command=sanitized_cmd)
    _fail(len(raw_records) > 0, "empty_run_export", denied_command=sanitized_cmd)
    # Check raw record count BEFORE route filtering or deduplication so truncation always fails closed.
    _fail(len(raw_records) < limit, "run_export_limit_reached", denied_command=sanitized_cmd)

    allowed_paths = frozenset(p.rstrip("/") for p in route_paths)
    seen = {}
    sanitized = []
    observed_revisions = set()

    for record in raw_records:
        _fail(isinstance(record, dict), "record_not_object", denied_command=sanitized_cmd)
        http_req = record.get("httpRequest")
        _fail(isinstance(http_req, dict), "invalid_run_http_request", denied_command=sanitized_cmd)
        if http_req.get("requestMethod") != "POST":
            continue
        if http_req.get("userAgent") != SCHEDULER_USER_AGENT:
            continue
        req_url = http_req.get("requestUrl")
        if not isinstance(req_url, str) or not req_url:
            continue
        req_path = urllib.parse.urlsplit(req_url).path.rstrip("/")
        if req_path not in allowed_paths:
            continue

        insert_id = record.get("insertId")
        _fail(
            isinstance(insert_id, str) and bool(insert_id.strip()) and bool(IDENTIFIER_RE.fullmatch(insert_id)),
            "invalid_insert_id",
            denied_command=sanitized_cmd,
        )
        try:
            ts_utc, extra_nanos = parse_utc_timestamp(record.get("timestamp"))
        except DrillError:
            raise ExportFailure("invalid_timestamp", denied_command=sanitized_cmd) from None
        _fail(window_start_utc <= ts_utc <= window_end_utc, "record_outside_time_window", denied_command=sanitized_cmd)

        resource = record.get("resource")
        _fail(isinstance(resource, dict), "invalid_resource", denied_command=sanitized_cmd)
        if "type" in resource:
            _fail(resource["type"] == "cloud_run_revision", "invalid_resource_type", denied_command=sanitized_cmd)
        labels = resource.get("labels")
        _fail(isinstance(labels, dict), "invalid_resource_labels", denied_command=sanitized_cmd)
        _fail(labels.get("project_id") == project, "run_project_mismatch", denied_command=sanitized_cmd)
        _fail(labels.get("location") == region, "run_region_mismatch", denied_command=sanitized_cmd)
        _fail(labels.get("service_name") == service, "run_service_mismatch", denied_command=sanitized_cmd)
        revision = labels.get("revision_name")
        _fail(
            isinstance(revision, str) and bool(GCP_NAME_RE.fullmatch(revision)),
            "invalid_revision_name",
            denied_command=sanitized_cmd,
        )

        http_status = http_req.get("status")
        _fail(type(http_status) is int and 100 <= http_status <= 599, "invalid_run_http_request", denied_command=sanitized_cmd)

        # Keep req_url in conflict fingerprint in memory only; never persist it.
        fingerprint = (ts_utc, extra_nanos, project, region, service, revision, http_status, "POST", req_url)
        if insert_id in seen:
            _fail(seen[insert_id] == fingerprint, "conflicting_duplicate_insert_id", denied_command=sanitized_cmd)
            continue
        seen[insert_id] = fingerprint
        observed_revisions.add(revision)

        sanitized.append((
            (ts_utc, extra_nanos, insert_id),
            {
                "insertId": insert_id,
                "timestamp": format_utc_timestamp(ts_utc, extra_nanos),
                "resource": {
                    "type": "cloud_run_revision",
                    "labels": {
                        "project_id": project,
                        "location": region,
                        "service_name": service,
                        "revision_name": revision,
                    },
                },
                "httpRequest": {
                    "requestMethod": "POST",
                    "status": http_status,
                },
            },
        ))

    _fail(len(sanitized) > 0, "empty_run_export", denied_command=sanitized_cmd)
    sanitized.sort(key=lambda item: item[0])
    return [item[1] for item in sanitized], sorted(observed_revisions)


def _remove_stale_data_files(output_dir):
    out_dir = Path(output_dir)
    for filename in STALE_DATA_FILENAMES:
        path = out_dir / filename
        try:
            if path.is_file() or path.is_symlink():
                path.unlink()
        except OSError:
            pass


def export_scheduler_restart(
    *,
    deploy_run_id,
    output_dir,
    expected_deploy_sha,
    project=PROJECT,
    region=REGION,
    service=SERVICE,
    repo=DEFAULT_REPO,
    expected_workflow_name=DEFAULT_WORKFLOW_NAME,
    scheduler_limit=DEFAULT_SCHEDULER_LIMIT,
    run_limit=DEFAULT_RUN_LIMIT,
    min_intervals_each_side=DEFAULT_MIN_INTERVALS_EACH_SIDE,
):
    _validate_inputs(
        project=project,
        region=region,
        service=service,
        deploy_run_id=deploy_run_id,
        expected_deploy_sha=expected_deploy_sha,
        repo=repo,
        scheduler_limit=scheduler_limit,
        run_limit=run_limit,
        min_intervals_each_side=min_intervals_each_side,
    )

    schedules, route_paths, max_interval_seconds = _read_schedules(project=project, region=region)
    deploy_info = _read_deploy_run(
        deploy_run_id=deploy_run_id,
        repo=repo,
        expected_workflow_name=expected_workflow_name,
    )
    revisions = _read_revisions(project=project, region=region, service=service)
    before_rev, after_rev, restarted_utc, restarted_nanos, rev_by_name, deploy_revision_names = _select_deploy_revisions(
        revisions,
        deploy_info,
        expected_deploy_sha=expected_deploy_sha,
        project=project,
        region=region,
        service=service,
    )

    max_grace_seconds = min(60, max_interval_seconds // 2)
    span_seconds = max(min_intervals_each_side * max_interval_seconds + max_grace_seconds, 1800)
    pre_anchor = min(deploy_info["deploy_window_start_utc"], restarted_utc).replace(microsecond=0)
    window_start_utc = pre_anchor - dt.timedelta(seconds=span_seconds)
    window_end_utc = restarted_utc.replace(microsecond=0) + dt.timedelta(seconds=span_seconds)
    _fail(window_start_utc < restarted_utc < window_end_utc, "invalid_time_window")

    window_start_iso = iso(window_start_utc)
    window_end_iso = iso(window_end_utc)
    restarted_at_iso = format_utc_timestamp(restarted_utc, restarted_nanos)

    scheduler_records = _read_and_sanitize_scheduler_logs(
        project=project,
        region=region,
        schedules=schedules,
        window_start_utc=window_start_utc,
        window_end_utc=window_end_utc,
        window_start_iso=window_start_iso,
        window_end_iso=window_end_iso,
        limit=scheduler_limit,
    )
    run_records, observed_revisions = _read_and_sanitize_run_logs(
        project=project,
        region=region,
        service=service,
        route_paths=route_paths,
        window_start_utc=window_start_utc,
        window_end_utc=window_end_utc,
        window_start_iso=window_start_iso,
        window_end_iso=window_end_iso,
        limit=run_limit,
    )

    required_revs = sorted(set(observed_revisions) | {before_rev["name"], after_rev["name"]})
    revision_map = {}
    for rev_name in required_revs:
        info = rev_by_name.get(rev_name)
        if info is None:
            info = _describe_revision(rev_name=rev_name, project=project, region=region, service=service)
            rev_by_name[rev_name] = info
        revision_map[rev_name] = {
            "image_digest": info["image_digest"],
            "candidate_sha": info["candidate_sha"],
        }

    restart_receipt = {
        "receipt_id": f"deploy-run-{deploy_run_id}",
        "restart_type": "deployment_rollout",
        "project": project,
        "region": region,
        "service": service,
        "restarted_at": restarted_at_iso,
        "before_revision": before_rev["name"],
        "after_revision": after_rev["name"],
        "jobs": sorted(schedules.keys()),
    }

    manifest = {
        "schema_version": 1,
        "status": "exported",
        "project": project,
        "region": region,
        "service": service,
        "deploy_run_id": deploy_run_id,
        "deploy_definition_sha": deploy_info["definition_sha"],
        "deployed_candidate_sha": after_rev["candidate_sha"],
        "deploy_workflow_name": deploy_info["workflow_name"],
        "deploy_window_start": deploy_info["deploy_window_start"],
        "deploy_window_end": deploy_info["deploy_window_end"],
        "restarted_at": restarted_at_iso,
        "restarted_at_source": after_rev["ready_time_source"],
        "before_revision": before_rev["name"],
        "after_revision": after_rev["name"],
        "deploy_revisions": deploy_revision_names,
        "window_start": window_start_iso,
        "window_end": window_end_iso,
        "scheduler_limit": scheduler_limit,
        "run_limit": run_limit,
        "scheduler_record_count": len(scheduler_records),
        "run_record_count": len(run_records),
        "job_ids": sorted(schedules.keys()),
        "observed_revisions": observed_revisions,
        "files": {
            "scheduler_export": SCHEDULER_EXPORT_FILENAME,
            "run_export": RUN_EXPORT_FILENAME,
            "schedules": SCHEDULES_FILENAME,
            "revision_map": REVISION_MAP_FILENAME,
            "restart_receipt": RESTART_RECEIPT_FILENAME,
        },
        "read_only_commands_only": True,
        "live_acceptance_status": "not_live_acceptance",
        "live_acceptance_notice": LIVE_ACCEPTANCE_NOTICE,
    }

    out_dir = Path(output_dir)
    write(out_dir / SCHEDULER_EXPORT_FILENAME, scheduler_records)
    write(out_dir / RUN_EXPORT_FILENAME, run_records)
    write(out_dir / SCHEDULES_FILENAME, schedules)
    write(out_dir / REVISION_MAP_FILENAME, revision_map)
    write(out_dir / RESTART_RECEIPT_FILENAME, restart_receipt)
    write(out_dir / MANIFEST_FILENAME, manifest)
    return manifest


def _build_failure_manifest(err, *, project, region, service, deploy_run_id):
    code = err.code if isinstance(err, ExportFailure) else (str(err) if isinstance(err, DrillError) else "export_io_error")
    return {
        "schema_version": 1,
        "status": "failed",
        "project": project if isinstance(project, str) and GCP_NAME_RE.fullmatch(project) else None,
        "region": region if isinstance(region, str) and GCP_NAME_RE.fullmatch(region) else None,
        "service": service if isinstance(service, str) and GCP_NAME_RE.fullmatch(service) else None,
        "deploy_run_id": deploy_run_id if isinstance(deploy_run_id, str) and RUN_ID_RE.fullmatch(deploy_run_id) else None,
        "failure_code": code,
        "denied_command": err.denied_command if isinstance(err, ExportFailure) else None,
        "gcp_error_codes": err.gcp_error_codes if isinstance(err, ExportFailure) else [],
        "denied_permissions": err.denied_permissions if isinstance(err, ExportFailure) else [],
        "required_permission": err.required_permission if isinstance(err, ExportFailure) else None,
        "ineligible_scheduler_jobs": err.ineligible_scheduler_jobs if isinstance(err, ExportFailure) else [],
        "read_only_commands_only": True,
        "live_acceptance_status": "not_live_acceptance",
        "live_acceptance_notice": LIVE_ACCEPTANCE_NOTICE,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Read-only export of Cloud Scheduler restart evidence for assess_scheduler_restart.py."
    )
    parser.add_argument("--deploy-run-id", required=True)
    parser.add_argument(
        "--expected-deploy-sha",
        required=True,
        help="Full SHA actually deployed (DRTS_CANDIDATE_SHA on the revision), not the workflow run headSha",
    )
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--project", default=PROJECT)
    parser.add_argument("--region", default=REGION)
    parser.add_argument("--service", default=SERVICE)
    parser.add_argument("--repo", default=DEFAULT_REPO)
    parser.add_argument("--expected-workflow-name", default=DEFAULT_WORKFLOW_NAME)
    parser.add_argument("--scheduler-limit", type=int, default=DEFAULT_SCHEDULER_LIMIT)
    parser.add_argument("--run-limit", type=int, default=DEFAULT_RUN_LIMIT)
    parser.add_argument("--min-intervals-each-side", type=int, default=DEFAULT_MIN_INTERVALS_EACH_SIDE)
    args = parser.parse_args(argv)

    try:
        manifest = export_scheduler_restart(
            deploy_run_id=args.deploy_run_id,
            expected_deploy_sha=args.expected_deploy_sha,
            output_dir=args.output_dir,
            project=args.project,
            region=args.region,
            service=args.service,
            repo=args.repo,
            expected_workflow_name=args.expected_workflow_name,
            scheduler_limit=args.scheduler_limit,
            run_limit=args.run_limit,
            min_intervals_each_side=args.min_intervals_each_side,
        )
        print(json.dumps(manifest, indent=2, sort_keys=False))
        return 0
    except (ExportFailure, DrillError, OSError, ValueError, KeyError, TypeError) as err:
        _remove_stale_data_files(args.output_dir)
        failure = _build_failure_manifest(
            err,
            project=args.project,
            region=args.region,
            service=args.service,
            deploy_run_id=args.deploy_run_id,
        )
        try:
            write(args.output_dir / MANIFEST_FILENAME, failure)
        except OSError:
            pass
        parts = [f"Scheduler restart export failed ({failure['failure_code']})"]
        if failure["denied_command"]:
            parts.append(f"command={failure['denied_command']}")
        if failure["denied_permissions"]:
            parts.append(f"permissions={','.join(failure['denied_permissions'])}")
        if failure["ineligible_scheduler_jobs"]:
            job_desc = ",".join(
                f"{item['job_id']}(state={item['state']},http_method={item['http_method']})"
                for item in failure["ineligible_scheduler_jobs"]
            )
            parts.append(f"ineligible_jobs={job_desc}")
        print("; ".join(parts) + "; no live acceptance.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
