"""Offline Cloud Scheduler restart evidence assessor (local JSON exports only).

Recomputes Scheduler attempt outcomes, schedule interval gaps, Cloud Run
revision corroboration, and controlled-restart continuity verdicts from local
exported JSON files. Never calls gcloud, git, the network, or any job trigger.
Output is sanitized and never establishes live acceptance.
"""

import argparse
import datetime as dt
import json
import math
from pathlib import Path
import re
import sys

from restore_drill import PROJECT, REGION, DrillError, iso, obj, require, timestamp, write

SERVICE = "drts-dev-api"
ATTEMPT_FINISHED_TYPE = "type.googleapis.com/google.cloud.scheduler.logging.AttemptFinished"

# Exact recognized non-OK google.rpc.Code names matching
# infra/gcp/dev/scheduler/confirm-job-attempt.sh lines 134-137.
FAILED_RPC_STATUSES = frozenset({
    "CANCELLED",
    "UNKNOWN",
    "INVALID_ARGUMENT",
    "DEADLINE_EXCEEDED",
    "NOT_FOUND",
    "ALREADY_EXISTS",
    "PERMISSION_DENIED",
    "UNAUTHENTICATED",
    "RESOURCE_EXHAUSTED",
    "FAILED_PRECONDITION",
    "ABORTED",
    "OUT_OF_RANGE",
    "UNIMPLEMENTED",
    "INTERNAL",
    "UNAVAILABLE",
    "DATA_LOSS",
})

ALLOWED_RESTART_TYPES = frozenset({
    "controlled_restart",
    "controlled_revision_restart",
    "controlled_instance_restart",
    "deployment_rollout",
})

EPOCH_UTC = dt.datetime(1970, 1, 1, tzinfo=dt.timezone.utc)
GCP_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,62}$")
IDENTIFIER_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")
UNRECOGNIZED_RPC_STATUS = "UNRECOGNIZED_STATUS"

SHA_RE = re.compile(r"^[0-9a-f]{40}$")
DIGEST_RE = re.compile(r"^(?:[^\s@]+@)?(sha256:[0-9a-f]{64})$")
FRAC_RE = re.compile(r"\.(\d+)(?=(?:Z|[+-]\d{2}:?\d{2})$)")
STEP_RE = re.compile(r"^\*/(\d+)$")
INT_RE = re.compile(r"^\d+$")

LIVE_ACCEPTANCE_NOTICE = (
    "Offline recomputation from local JSON exports only; does not establish "
    "live acceptance or satisfy SR-LIVE-OPS-001 external gates."
)


def parse_utc_timestamp(value):
    parsed = timestamp(value)
    match = FRAC_RE.search(value)
    extra_nanos = match.group(1)[6:].rstrip("0") if match else ""
    return parsed.astimezone(dt.timezone.utc), extra_nanos


def format_utc_timestamp(ts_utc, extra_nanos=""):
    if not extra_nanos:
        return iso(ts_utc)
    return ts_utc.strftime("%Y-%m-%dT%H:%M:%S.%f") + extra_nanos + "Z"


def _utc_epoch_seconds(ts_utc):
    delta = ts_utc - EPOCH_UTC
    return delta.days * 86400 + delta.seconds


def generate_window_ticks(win_start_utc, win_start_nanos, win_end_utc, *, interval_seconds, phase_seconds):
    """Return every scheduled UTC tick T with win_start <= T <= win_end."""
    start_sec = _utc_epoch_seconds(win_start_utc)
    if win_start_utc.microsecond > 0 or bool(win_start_nanos):
        start_sec += 1
    end_sec = _utc_epoch_seconds(win_end_utc)
    remainder = (start_sec - phase_seconds) % interval_seconds
    first_sec = start_sec if remainder == 0 else start_sec + (interval_seconds - remainder)
    ticks = []
    tick_sec = first_sec
    while tick_sec <= end_sec:
        ticks.append(EPOCH_UTC + dt.timedelta(seconds=tick_sec))
        tick_sec += interval_seconds
    return ticks


def sanitize_rpc_status(rpc_status):
    if rpc_status is None or rpc_status == "" or rpc_status == "OK" or rpc_status in FAILED_RPC_STATUSES:
        return rpc_status
    return UNRECOGNIZED_RPC_STATUS


def parse_cron_schedule(expr):
    require(isinstance(expr, str) and bool(expr.strip()), "unsupported_or_invalid_schedule")
    parts = expr.strip().split()
    require(len(parts) == 5, "unsupported_or_invalid_schedule")
    minute, hour, dom, month, dow = parts
    require(dom == "*" and month == "*" and dow == "*", "unsupported_or_invalid_schedule")
    if minute == "*" and hour == "*":
        return {"interval_seconds": 60, "phase_seconds": 0}
    minute_step = STEP_RE.fullmatch(minute)
    if minute_step and hour == "*":
        step = int(minute_step.group(1))
        require(1 <= step <= 59 and 60 % step == 0, "unsupported_or_invalid_schedule")
        return {"interval_seconds": step * 60, "phase_seconds": 0}
    if INT_RE.fullmatch(minute):
        minute_val = int(minute)
        require(0 <= minute_val <= 59, "unsupported_or_invalid_schedule")
        if hour == "*":
            return {"interval_seconds": 3600, "phase_seconds": minute_val * 60}
        hour_step = STEP_RE.fullmatch(hour)
        if hour_step:
            step = int(hour_step.group(1))
            require(1 <= step <= 23 and 24 % step == 0, "unsupported_or_invalid_schedule")
            return {"interval_seconds": step * 3600, "phase_seconds": minute_val * 60}
    raise DrillError("unsupported_or_invalid_schedule")


def parse_cron_interval_seconds(expr):
    return parse_cron_schedule(expr)["interval_seconds"]


def parse_schedules(raw):
    require(isinstance(raw, dict), "invalid_schedules")
    require(len(raw) > 0, "empty_schedules")
    normalized = {}
    for job_id in sorted(raw.keys()):
        spec = raw[job_id]
        require(isinstance(job_id, str) and bool(IDENTIFIER_RE.fullmatch(job_id)), "invalid_schedules")
        if isinstance(spec, str):
            schedule_expr = spec
            grace = None
        elif isinstance(spec, dict):
            require(set(spec.keys()) <= {"schedule", "grace_seconds"}, "invalid_schedules")
            schedule_expr = spec.get("schedule")
            grace = spec.get("grace_seconds")
        else:
            raise DrillError("invalid_schedules")
        parsed_cron = parse_cron_schedule(schedule_expr)
        interval_seconds = parsed_cron["interval_seconds"]
        max_grace = interval_seconds // 2
        if grace is None:
            grace_seconds = min(60, max_grace)
        else:
            require(
                type(grace) in (int, float) and math.isfinite(grace) and 0 <= grace <= max_grace,
                "invalid_schedule_grace",
            )
            grace_seconds = grace
        normalized[job_id] = {
            "schedule": schedule_expr.strip(),
            "interval_seconds": interval_seconds,
            "phase_seconds": parsed_cron["phase_seconds"],
            "grace_seconds": grace_seconds,
        }
    return normalized


def classify_attempt(rpc_status, http_status):
    """Classify a single Scheduler AttemptFinished record.

    Matches infra/gcp/dev/scheduler/confirm-job-attempt.sh:
    1. Known non-OK google.rpc.Code fails (even if httpRequest.status is 2xx).
    2. Exact "OK" succeeds.
    3. Empty/absent/unrecognized status falls back to same-record HTTP 2xx;
       otherwise unconfirmed.
    """
    if rpc_status in FAILED_RPC_STATUSES:
        return "failed", "rpc_status_failed"
    if rpc_status == "OK":
        return "succeeded", "rpc_status_ok"
    if http_status is not None and 200 <= http_status <= 299:
        return "succeeded", "http_2xx_fallback"
    return "unconfirmed", "status_and_http_indecisive"


def normalize_scheduler_records(raw_records, *, schedules, project, region, window_start, window_end, limit):
    require(type(limit) is int and limit > 0, "invalid_query_limit")
    require(isinstance(raw_records, list), "export_not_list")
    require(len(raw_records) > 0, "empty_scheduler_export")
    # Check query limit BEFORE deduplication so truncated exports fail even if duplicated.
    require(len(raw_records) < limit, "scheduler_export_limit_reached")

    seen = {}
    records = []
    for record in raw_records:
        require(isinstance(record, dict), "record_not_object")
        insert_id = record.get("insertId")
        require(isinstance(insert_id, str) and bool(insert_id.strip()), "missing_insert_id")
        require(bool(IDENTIFIER_RE.fullmatch(insert_id)), "invalid_insert_id")
        ts_utc, extra_nanos = parse_utc_timestamp(record.get("timestamp"))
        require(window_start <= ts_utc <= window_end, "record_outside_time_window")

        resource = record.get("resource")
        require(isinstance(resource, dict), "invalid_resource")
        if "type" in resource:
            require(resource["type"] == "cloud_scheduler_job", "invalid_resource_type")
        labels = resource.get("labels")
        require(isinstance(labels, dict), "invalid_resource_labels")
        require(labels.get("project_id") == project, "scheduler_project_mismatch")
        require(labels.get("location") == region, "scheduler_region_mismatch")
        job_id = labels.get("job_id")
        require(isinstance(job_id, str) and job_id in schedules, "unexpected_scheduler_job")

        payload = record.get("jsonPayload")
        if payload is None:
            payload = {}
        require(isinstance(payload, dict), "invalid_scheduler_payload")
        if "@type" in payload:
            require(payload["@type"] == ATTEMPT_FINISHED_TYPE, "invalid_scheduler_payload")
        rpc_status = payload.get("status")
        require(rpc_status is None or isinstance(rpc_status, str), "invalid_scheduler_payload")

        http_req = record.get("httpRequest")
        if http_req is None:
            http_req = {}
        require(isinstance(http_req, dict), "invalid_http_request")
        http_status = http_req.get("status")
        if http_status is not None:
            require(type(http_status) is int and 100 <= http_status <= 599, "invalid_http_request")

        fingerprint = (ts_utc, extra_nanos, project, region, job_id, rpc_status, http_status)
        if insert_id in seen:
            require(seen[insert_id] == fingerprint, "conflicting_duplicate_insert_id")
            continue
        seen[insert_id] = fingerprint

        outcome, reason = classify_attempt(rpc_status, http_status)
        records.append({
            "insert_id": insert_id,
            "ts_utc": ts_utc,
            "extra_nanos": extra_nanos,
            "timestamp": format_utc_timestamp(ts_utc, extra_nanos),
            "job_id": job_id,
            "rpc_status": sanitize_rpc_status(rpc_status),
            "http_status": http_status,
            "outcome": outcome,
            "classification_reason": reason,
        })

    records.sort(key=lambda item: (item["ts_utc"], item["extra_nanos"], item["insert_id"]))
    return records


def normalize_run_records(raw_records, *, project, region, service, window_start, window_end, limit):
    require(type(limit) is int and limit > 0, "invalid_query_limit")
    require(isinstance(raw_records, list), "export_not_list")
    require(len(raw_records) > 0, "empty_run_export")
    # Check query limit BEFORE deduplication so truncated exports fail even if duplicated.
    require(len(raw_records) < limit, "run_export_limit_reached")

    seen = {}
    records = []
    for record in raw_records:
        require(isinstance(record, dict), "record_not_object")
        insert_id = record.get("insertId")
        require(isinstance(insert_id, str) and bool(insert_id.strip()), "missing_insert_id")
        require(bool(IDENTIFIER_RE.fullmatch(insert_id)), "invalid_insert_id")
        ts_utc, extra_nanos = parse_utc_timestamp(record.get("timestamp"))
        require(window_start <= ts_utc <= window_end, "record_outside_time_window")

        resource = record.get("resource")
        require(isinstance(resource, dict), "invalid_resource")
        if "type" in resource:
            require(resource["type"] == "cloud_run_revision", "invalid_resource_type")
        labels = resource.get("labels")
        require(isinstance(labels, dict), "invalid_resource_labels")
        require(labels.get("project_id") == project, "run_project_mismatch")
        require(labels.get("location") == region, "run_region_mismatch")
        require(labels.get("service_name") == service, "run_service_mismatch")
        revision = labels.get("revision_name")
        require(isinstance(revision, str) and bool(revision.strip()), "missing_revision_name")
        require(bool(GCP_NAME_RE.fullmatch(revision)), "invalid_revision_name")

        http_req = record.get("httpRequest")
        require(isinstance(http_req, dict), "invalid_run_http_request")
        req_method = http_req.get("requestMethod")
        if req_method is not None:
            require(req_method == "POST", "invalid_run_http_method")
        http_status = http_req.get("status")
        require(type(http_status) is int and 100 <= http_status <= 599, "invalid_run_http_request")
        req_url = http_req.get("requestUrl")
        if req_url is not None:
            require(isinstance(req_url, str), "invalid_run_http_request")

        # Include req_url in conflict fingerprint only; never copy URL into output.
        fingerprint = (ts_utc, extra_nanos, project, region, service, revision, http_status, req_method, req_url)
        if insert_id in seen:
            require(seen[insert_id] == fingerprint, "conflicting_duplicate_insert_id")
            continue
        seen[insert_id] = fingerprint

        records.append({
            "insert_id": insert_id,
            "ts_utc": ts_utc,
            "extra_nanos": extra_nanos,
            "timestamp": format_utc_timestamp(ts_utc, extra_nanos),
            "revision_name": revision,
            "http_status": http_status,
        })

    records.sort(key=lambda item: (item["ts_utc"], item["extra_nanos"], item["insert_id"]))
    return records


def parse_revision_map(raw):
    require(isinstance(raw, dict), "invalid_revision_map")
    parsed = {}
    for rev_name, entry in raw.items():
        require(isinstance(rev_name, str) and bool(rev_name.strip()), "invalid_revision_map")
        require(bool(GCP_NAME_RE.fullmatch(rev_name)), "invalid_revision_name")
        require(isinstance(entry, dict), "invalid_revision_map")

        raw_digest = entry.get("image_digest")
        if raw_digest is None and isinstance(entry.get("status"), dict):
            raw_digest = entry["status"].get("imageDigest")
        image_digest_sha256 = None
        if raw_digest is not None and raw_digest != "":
            require(isinstance(raw_digest, str), "invalid_image_digest")
            match = DIGEST_RE.fullmatch(raw_digest)
            require(match is not None, "invalid_image_digest")
            image_digest_sha256 = match.group(1)

        candidate_sha = entry.get("candidate_sha")
        if candidate_sha is not None and candidate_sha != "":
            require(isinstance(candidate_sha, str) and bool(SHA_RE.fullmatch(candidate_sha)), "invalid_candidate_sha")
        else:
            candidate_sha = None

        parsed[rev_name] = {
            "image_digest_sha256": image_digest_sha256,
            "candidate_sha": candidate_sha,
        }
    return parsed


def parse_restart_receipt(raw, *, project, region, service, schedules, window_start, window_end):
    if raw is None:
        return None
    require(isinstance(raw, dict), "invalid_restart_receipt")
    require(
        raw.get("project") == project and raw.get("region") == region and raw.get("service") == service,
        "restart_receipt_scope_mismatch",
    )
    receipt_id = raw.get("receipt_id")
    require(isinstance(receipt_id, str) and bool(receipt_id.strip()), "invalid_restart_receipt")
    require(bool(IDENTIFIER_RE.fullmatch(receipt_id)), "invalid_receipt_id")
    restart_type = raw.get("restart_type")
    require(restart_type in ALLOWED_RESTART_TYPES, "invalid_restart_type")
    restarted_utc, restarted_nanos = parse_utc_timestamp(raw.get("restarted_at"))
    require(window_start < restarted_utc < window_end, "restart_outside_time_window")

    before_revision = raw.get("before_revision")
    if before_revision is not None:
        require(isinstance(before_revision, str) and bool(before_revision.strip()), "invalid_restart_receipt")
        require(bool(GCP_NAME_RE.fullmatch(before_revision)), "invalid_revision_name")
    after_revision = raw.get("after_revision")
    if after_revision is not None:
        require(isinstance(after_revision, str) and bool(after_revision.strip()), "invalid_restart_receipt")
        require(bool(GCP_NAME_RE.fullmatch(after_revision)), "invalid_revision_name")

    jobs = raw.get("jobs")
    if jobs is None:
        target_jobs = sorted(schedules.keys())
    else:
        require(isinstance(jobs, list) and len(jobs) > 0, "invalid_restart_receipt")
        require(all(isinstance(j, str) and j in schedules for j in jobs), "restart_receipt_job_mismatch")
        target_jobs = sorted(set(jobs))

    return {
        "receipt_id": receipt_id,
        "restart_type": restart_type,
        "restarted_utc": restarted_utc,
        "restarted_at": format_utc_timestamp(restarted_utc, restarted_nanos),
        "before_revision": before_revision,
        "after_revision": after_revision,
        "jobs": target_jobs,
    }


def _public_attempt(attempt):
    return {
        "insert_id": attempt["insert_id"],
        "timestamp": attempt["timestamp"],
        "rpc_status": attempt["rpc_status"],
        "http_status": attempt["http_status"],
        "outcome": attempt["outcome"],
        "classification_reason": attempt["classification_reason"],
    }


def _evaluate_candidate_binding(required_revisions, rev_map):
    revisions_out = {}
    unbound = []
    for rev in sorted(required_revisions):
        entry = rev_map.get(rev)
        if entry is None:
            missing = ["missing_revision_entry"]
            digest = None
            candidate_sha = None
        else:
            missing = []
            digest = entry["image_digest_sha256"]
            candidate_sha = entry["candidate_sha"]
            if not digest:
                missing.append("image_digest_sha256")
            if not candidate_sha:
                missing.append("candidate_sha")
        status = "candidate_unbound" if missing else "candidate_bound"
        if missing:
            unbound.append(rev)
        revisions_out[rev] = {
            "status": status,
            "image_digest_sha256": digest,
            "candidate_sha": candidate_sha,
            "missing_fields": missing,
        }
    overall = "candidate_unbound" if unbound else "candidate_bound"
    return overall, unbound, revisions_out


def assess(
    *,
    scheduler_records,
    run_records,
    schedules,
    revision_map,
    window_start,
    window_end,
    scheduler_limit,
    run_limit=None,
    restart_receipt=None,
    project=PROJECT,
    region=REGION,
    service=SERVICE,
):
    require(isinstance(project, str) and bool(GCP_NAME_RE.fullmatch(project)), "invalid_project")
    require(isinstance(region, str) and bool(GCP_NAME_RE.fullmatch(region)), "invalid_region")
    require(isinstance(service, str) and bool(GCP_NAME_RE.fullmatch(service)), "invalid_service")

    win_start_utc, win_start_nanos = parse_utc_timestamp(window_start)
    win_end_utc, win_end_nanos = parse_utc_timestamp(window_end)
    require(win_start_utc < win_end_utc, "invalid_time_window")

    effective_run_limit = scheduler_limit if run_limit is None else run_limit
    parsed_schedules = parse_schedules(schedules)
    window_seconds = (win_end_utc - win_start_utc).total_seconds()
    for job_cfg in parsed_schedules.values():
        require(window_seconds >= job_cfg["interval_seconds"], "incomplete_time_window")
    parsed_rev_map = parse_revision_map(revision_map)
    parsed_receipt = parse_restart_receipt(
        restart_receipt,
        project=project,
        region=region,
        service=service,
        schedules=parsed_schedules,
        window_start=win_start_utc,
        window_end=win_end_utc,
    )

    sched = normalize_scheduler_records(
        scheduler_records,
        schedules=parsed_schedules,
        project=project,
        region=region,
        window_start=win_start_utc,
        window_end=win_end_utc,
        limit=scheduler_limit,
    )
    runs = normalize_run_records(
        run_records,
        project=project,
        region=region,
        service=service,
        window_start=win_start_utc,
        window_end=win_end_utc,
        limit=effective_run_limit,
    )

    by_rev = {}
    for item in runs:
        rev = item["revision_name"]
        bucket = by_rev.setdefault(
            rev,
            {
                "request_count": 0,
                "status_counts": {},
                "first_timestamp": item["timestamp"],
                "last_timestamp": item["timestamp"],
            },
        )
        bucket["request_count"] += 1
        status_key = str(item["http_status"])
        bucket["status_counts"][status_key] = bucket["status_counts"].get(status_key, 0) + 1
        bucket["last_timestamp"] = item["timestamp"]

    observed_revisions = sorted(by_rev.keys())
    revision_changed = len(observed_revisions) > 1
    by_rev_out = {}
    for rev in observed_revisions:
        bucket = by_rev[rev]
        by_rev_out[rev] = {
            "request_count": bucket["request_count"],
            "status_counts": {k: bucket["status_counts"][k] for k in sorted(bucket["status_counts"].keys())},
            "first_timestamp": bucket["first_timestamp"],
            "last_timestamp": bucket["last_timestamp"],
        }

    required_revisions = set(observed_revisions)
    if parsed_receipt is not None:
        for rev in (parsed_receipt["before_revision"], parsed_receipt["after_revision"]):
            if rev:
                required_revisions.add(rev)

    candidate_binding, unbound_revisions, revision_bindings = _evaluate_candidate_binding(
        required_revisions, parsed_rev_map
    )

    receipt_revision_reasons = []
    before_rev_name = parsed_receipt["before_revision"] if parsed_receipt is not None else None
    after_rev_name = parsed_receipt["after_revision"] if parsed_receipt is not None else None
    before_rev_pre_count = None
    after_rev_post_count = None
    if parsed_receipt is not None and (before_rev_name or after_rev_name):
        restarted_utc = parsed_receipt["restarted_utc"]
        if before_rev_name:
            before_rev_pre_count = sum(
                1 for item in runs if item["revision_name"] == before_rev_name and item["ts_utc"] < restarted_utc
            )
            if before_rev_name not in by_rev:
                receipt_revision_reasons.append("receipt_before_revision_not_observed")
            elif before_rev_pre_count == 0:
                receipt_revision_reasons.append("receipt_before_revision_missing_pre_restart_traffic")
        if after_rev_name:
            after_rev_post_count = sum(
                1 for item in runs if item["revision_name"] == after_rev_name and item["ts_utc"] > restarted_utc
            )
            if after_rev_name not in by_rev:
                receipt_revision_reasons.append("receipt_after_revision_not_observed")
            elif after_rev_post_count == 0:
                receipt_revision_reasons.append("receipt_after_revision_missing_post_restart_traffic")
        corroboration_status = "mismatch" if receipt_revision_reasons else "corroborated"
    else:
        corroboration_status = "not_applicable"

    revision_corroboration = {
        "status": corroboration_status,
        "before_revision": before_rev_name,
        "before_revision_pre_restart_count": before_rev_pre_count,
        "after_revision": after_rev_name,
        "after_revision_post_restart_count": after_rev_post_count,
        "reasons": receipt_revision_reasons,
    }

    jobs_out = {}
    target_job_statuses = []
    for job_id in sorted(parsed_schedules.keys()):
        cfg = parsed_schedules[job_id]
        job_attempts = [item for item in sched if item["job_id"] == job_id]
        require(len(job_attempts) > 0, "missing_job_attempts")

        interval = cfg["interval_seconds"]
        phase = cfg["phase_seconds"]
        grace = cfg["grace_seconds"]

        all_ticks = generate_window_ticks(
            win_start_utc,
            win_start_nanos,
            win_end_utc,
            interval_seconds=interval,
            phase_seconds=phase,
        )
        expected_ticks = [t for t in all_ticks if t + dt.timedelta(seconds=grace) <= win_end_utc]
        tail_ticks = [t for t in all_ticks if t + dt.timedelta(seconds=grace) > win_end_utc]
        require(len(expected_ticks) > 0, "incomplete_time_window")

        attempts_by_tick = {}
        for attempt in job_attempts:
            ts_sec = _utc_epoch_seconds(attempt["ts_utc"])
            tick_sec = ts_sec - ((ts_sec - phase) % interval)
            tick_dt = EPOCH_UTC + dt.timedelta(seconds=tick_sec)
            attempts_by_tick.setdefault(tick_dt, []).append(attempt)

        pending_window_end_ticks = [iso(t) for t in tail_ticks if t not in attempts_by_tick]
        covered_tick_count = sum(1 for t in expected_ticks if t in attempts_by_tick)

        min_interval = None
        max_interval = None
        for prev, curr in zip(job_attempts, job_attempts[1:]):
            delta = (curr["ts_utc"] - prev["ts_utc"]).total_seconds()
            min_interval = delta if min_interval is None else min(min_interval, delta)
            max_interval = delta if max_interval is None else max(max_interval, delta)

        missed_ticks = []
        win_start_fmt = format_utc_timestamp(win_start_utc, win_start_nanos)
        win_end_fmt = format_utc_timestamp(win_end_utc, win_end_nanos)
        for tick_dt in expected_ticks:
            if tick_dt in attempts_by_tick:
                continue
            next_tick_dt = tick_dt + dt.timedelta(seconds=interval)
            prev_a = next((a for a in reversed(job_attempts) if a["ts_utc"] < tick_dt), None)
            next_a = next((a for a in job_attempts if a["ts_utc"] >= next_tick_dt), None)
            if prev_a is None:
                kind = "window_start_missed"
                prev_ts_utc = win_start_utc
                prev_ts_fmt = win_start_fmt
                next_ts_utc = next_a["ts_utc"] if next_a is not None else win_end_utc
                next_ts_fmt = next_a["timestamp"] if next_a is not None else win_end_fmt
            elif next_a is None:
                kind = "window_end_missed"
                prev_ts_utc = prev_a["ts_utc"]
                prev_ts_fmt = prev_a["timestamp"]
                next_ts_utc = win_end_utc
                next_ts_fmt = win_end_fmt
            else:
                kind = "between_attempts_missed"
                prev_ts_utc = prev_a["ts_utc"]
                prev_ts_fmt = prev_a["timestamp"]
                next_ts_utc = next_a["ts_utc"]
                next_ts_fmt = next_a["timestamp"]
            missed_ticks.append({
                "scheduled_tick": iso(tick_dt),
                "kind": kind,
                "previous_insert_id": prev_a["insert_id"] if prev_a is not None else None,
                "previous_timestamp": prev_ts_fmt,
                "next_insert_id": next_a["insert_id"] if next_a is not None else None,
                "next_timestamp": next_ts_fmt,
                "observed_interval_seconds": (next_ts_utc - prev_ts_utc).total_seconds(),
                "expected_interval_seconds": interval,
            })

        failed_attempts = [_public_attempt(a) for a in job_attempts if a["outcome"] == "failed"]
        unconfirmed_attempts = [_public_attempt(a) for a in job_attempts if a["outcome"] == "unconfirmed"]
        succeeded_count = sum(1 for a in job_attempts if a["outcome"] == "succeeded")

        before_info = None
        after_info = None
        if parsed_receipt is None:
            restart_status = "restart_not_established"
            restart_reasons = ["missing_restart_receipt"]
        elif job_id not in parsed_receipt["jobs"]:
            restart_status = "not_targeted"
            restart_reasons = ["job_not_in_restart_receipt"]
        else:
            restarted_utc = parsed_receipt["restarted_utc"]
            before = [a for a in job_attempts if a["ts_utc"] < restarted_utc]
            after = [a for a in job_attempts if a["ts_utc"] > restarted_utc]
            before_succeeded = [a for a in before if a["outcome"] == "succeeded"]
            after_succeeded = [a for a in after if a["outcome"] == "succeeded"]
            before_info = {
                "attempt_count": len(before),
                "succeeded_count": len(before_succeeded),
                "failed_count": sum(1 for a in before if a["outcome"] == "failed"),
                "unconfirmed_count": sum(1 for a in before if a["outcome"] == "unconfirmed"),
                "last_attempt_insert_id": before[-1]["insert_id"] if before else None,
                "last_attempt_timestamp": before[-1]["timestamp"] if before else None,
                "last_attempt_outcome": before[-1]["outcome"] if before else None,
            }
            after_info = {
                "attempt_count": len(after),
                "succeeded_count": len(after_succeeded),
                "failed_count": sum(1 for a in after if a["outcome"] == "failed"),
                "unconfirmed_count": sum(1 for a in after if a["outcome"] == "unconfirmed"),
                "first_attempt_insert_id": after[0]["insert_id"] if after else None,
                "first_attempt_timestamp": after[0]["timestamp"] if after else None,
                "first_attempt_outcome": after[0]["outcome"] if after else None,
            }
            restart_reasons = []
            if not before_succeeded:
                restart_reasons.append("missing_pre_restart_success")
            if not after_succeeded:
                restart_reasons.append("missing_post_restart_success")
            if restart_reasons:
                restart_status = "restart_not_established"
            else:
                if after[0]["outcome"] != "succeeded":
                    restart_reasons.append("first_post_restart_attempt_not_succeeded")
                if failed_attempts:
                    restart_reasons.append("failed_attempts_present")
                if unconfirmed_attempts:
                    restart_reasons.append("unconfirmed_attempts_present")
                if missed_ticks:
                    restart_reasons.append("missed_scheduled_ticks_present")
                restart_status = "restart_degraded" if restart_reasons else "restart_continuity_observed"
            target_job_statuses.append(restart_status)

        jobs_out[job_id] = {
            "job_name": job_id,
            "schedule": cfg["schedule"],
            "expected_interval_seconds": interval,
            "grace_seconds": grace,
            "attempt_count": len(job_attempts),
            "succeeded_count": succeeded_count,
            "failed_count": len(failed_attempts),
            "unconfirmed_count": len(unconfirmed_attempts),
            "expected_tick_count": len(expected_ticks),
            "covered_tick_count": covered_tick_count,
            "pending_window_end_ticks": pending_window_end_ticks,
            "min_interval_seconds": min_interval,
            "max_interval_seconds": max_interval,
            "missed_tick_count": len(missed_ticks),
            "missed_ticks": missed_ticks,
            "failed_attempts": failed_attempts,
            "unconfirmed_attempts": unconfirmed_attempts,
            "before_restart": before_info,
            "after_restart": after_info,
            "restart_status": restart_status,
            "restart_reasons": restart_reasons,
        }

    verdict_reasons = []
    if parsed_receipt is None:
        verdict = "restart_not_established"
        verdict_reasons.append("missing_restart_receipt")
        if revision_changed:
            verdict_reasons.append("revision_change_only_not_controlled_restart")
    elif receipt_revision_reasons or not target_job_statuses or any(s == "restart_not_established" for s in target_job_statuses):
        verdict = "restart_not_established"
        verdict_reasons.extend(receipt_revision_reasons)
        if not target_job_statuses or any(s == "restart_not_established" for s in target_job_statuses):
            verdict_reasons.append("insufficient_before_or_after_success")
        if any(s == "restart_degraded" for s in target_job_statuses):
            verdict_reasons.append("one_or_more_jobs_degraded")
    elif any(s == "restart_degraded" for s in target_job_statuses):
        verdict = "restart_degraded"
        verdict_reasons.append("one_or_more_jobs_degraded")
    else:
        verdict = "restart_continuity_observed"

    receipt_out = None
    if parsed_receipt is not None:
        receipt_out = {
            "receipt_id": parsed_receipt["receipt_id"],
            "restart_type": parsed_receipt["restart_type"],
            "restarted_at": parsed_receipt["restarted_at"],
            "before_revision": parsed_receipt["before_revision"],
            "after_revision": parsed_receipt["after_revision"],
            "jobs": parsed_receipt["jobs"],
        }

    return {
        "schema_version": 1,
        "project": project,
        "region": region,
        "service": service,
        "window_start": format_utc_timestamp(win_start_utc, win_start_nanos),
        "window_end": format_utc_timestamp(win_end_utc, win_end_nanos),
        "scheduler_query_limit": scheduler_limit,
        "run_query_limit": effective_run_limit,
        "scheduler_attempt_count": len(sched),
        "cloud_run": {
            "record_count": len(runs),
            "observed_revisions": observed_revisions,
            "revision_changed": revision_changed,
            "by_revision": by_rev_out,
            "revision_corroboration": revision_corroboration,
            "role": "corroboration_only_not_attempt_outcome",
        },
        "candidate_binding": candidate_binding,
        "unbound_revisions": unbound_revisions,
        "revisions": revision_bindings,
        "restart_receipt": receipt_out,
        "jobs": jobs_out,
        "verdict": verdict,
        "verdict_reasons": verdict_reasons,
        "live_acceptance_status": "not_live_acceptance",
        "live_acceptance_notice": LIVE_ACCEPTANCE_NOTICE,
    }


def assess_files(
    *,
    scheduler_export,
    run_export,
    schedules_file,
    revision_map_file,
    window_start,
    window_end,
    scheduler_limit,
    run_limit=None,
    restart_receipt_file=None,
    project=PROJECT,
    region=REGION,
    service=SERVICE,
):
    scheduler_records = obj(Path(scheduler_export).read_text())
    run_records = obj(Path(run_export).read_text())
    schedules = obj(Path(schedules_file).read_text())
    revision_map = obj(Path(revision_map_file).read_text())
    restart_receipt = obj(Path(restart_receipt_file).read_text()) if restart_receipt_file else None
    return assess(
        scheduler_records=scheduler_records,
        run_records=run_records,
        schedules=schedules,
        revision_map=revision_map,
        window_start=window_start,
        window_end=window_end,
        scheduler_limit=scheduler_limit,
        run_limit=run_limit,
        restart_receipt=restart_receipt,
        project=project,
        region=region,
        service=service,
    )


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Offline recomputation of Cloud Scheduler restart evidence from local JSON exports."
    )
    parser.add_argument("--scheduler-export", required=True)
    parser.add_argument("--run-export", required=True)
    parser.add_argument("--schedules", required=True)
    parser.add_argument("--revision-map", required=True)
    parser.add_argument("--window-start", required=True)
    parser.add_argument("--window-end", required=True)
    parser.add_argument("--scheduler-limit", required=True, type=int)
    parser.add_argument("--run-limit", type=int)
    parser.add_argument("--restart-receipt")
    parser.add_argument("--project", default=PROJECT)
    parser.add_argument("--region", default=REGION)
    parser.add_argument("--service", default=SERVICE)
    parser.add_argument("--output")
    args = parser.parse_args(argv)
    try:
        result = assess_files(
            scheduler_export=args.scheduler_export,
            run_export=args.run_export,
            schedules_file=args.schedules,
            revision_map_file=args.revision_map,
            window_start=args.window_start,
            window_end=args.window_end,
            scheduler_limit=args.scheduler_limit,
            run_limit=args.run_limit,
            restart_receipt_file=args.restart_receipt,
            project=args.project,
            region=args.region,
            service=args.service,
        )
        if args.output:
            write(args.output, result)
        print(json.dumps(result, indent=2, sort_keys=False))
        return 0
    except (DrillError, OSError, ValueError, KeyError, TypeError) as err:
        if args.output:
            out_path = Path(args.output)
            try:
                if out_path.is_file() or out_path.is_symlink():
                    out_path.unlink()
            except OSError:
                pass
        code = str(err) if isinstance(err, DrillError) else "invalid_input_or_io"
        print(f"Scheduler restart assessment failed ({code}); no live acceptance.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
