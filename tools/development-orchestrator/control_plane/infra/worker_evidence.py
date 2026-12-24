"""Persist concise evidence for terminal worker failures."""
from __future__ import annotations

import re
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from common import evidence_path, load_json, new_runtime_id, relpath, utc_now, write_json
from control_plane.domain.failure_policy import classify_failure

UNKNOWN_PROVENANCE = "unknown"


def brief_reason_text(text: str | None, max_length: int = 240) -> str:
    raw = re.sub(r"\s+", " ", str(text or "")).strip()
    if len(raw) <= max_length:
        return raw
    clipped = raw[: max_length - 1].rstrip()
    if " " in clipped:
        clipped = clipped.rsplit(" ", 1)[0]
    return clipped + "..."


def normalize_signal_provenance(
    signal_source: str | None,
    provider_pause_authorized: bool | None,
) -> tuple[str, bool]:
    """Normalize signal provenance fail-closed.

    Missing, blank, or 'unknown' signal_source is recorded explicitly as
    'unknown' and can never be inferred as provider_pause_authorized=True.
    """
    source = str(signal_source or "").strip()
    if not source or source.lower() == UNKNOWN_PROVENANCE:
        return UNKNOWN_PROVENANCE, False
    return source, provider_pause_authorized is True


def format_worker_failure_summary(
    failure: Mapping[str, Any] | str | None,
    reason: str,
) -> tuple[str, str]:
    if isinstance(failure, Mapping):
        label = str(failure.get("label") or failure.get("kind") or "worker failure").strip()
    else:
        label = str(failure or "worker failure").strip()
    label = label or "worker failure"
    summary = brief_reason_text(reason, max_length=220)
    if label and label.lower() not in summary.lower():
        summary = f"{label}: {summary}"
    return label, summary


def summarize_worker_failure(
    config: dict[str, Any],
    worker: dict[str, Any],
    reason: str,
    *,
    authorized: bool = False,
) -> tuple[str, str]:
    failure = classify_failure(config, worker, reason, authorized=authorized).as_mapping()
    return format_worker_failure_summary(failure, reason)


def record_worker_evidence(
    config: dict[str, Any],
    worker: dict[str, Any],
    reason: str,
    *,
    failure_kind: str,
    signal_source: str | None,
    provider_pause_authorized: bool | None,
    failure_summary: str | None = None,
) -> str:
    run_id = str(worker.get("run_id") or new_runtime_id("worker")).strip()
    path = evidence_path(run_id, config)
    label, default_summary = format_worker_failure_summary(failure_kind, reason)
    summary = (
        str(failure_summary).strip()
        if failure_summary is not None and str(failure_summary).strip()
        else default_summary
    )
    normalized_source, normalized_authorized = normalize_signal_provenance(
        signal_source,
        provider_pause_authorized,
    )
    payload = {
        "created_at": utc_now(),
        "provider": worker.get("provider"),
        "task_id": worker.get("task_id"),
        "worker_run_id": run_id,
        "queue_event_id": worker.get("queue_event_id"),
        "kind": label,
        "summary": summary,
        "signal_source": normalized_source,
        "provider_pause_authorized": normalized_authorized,
        "log_path": worker.get("log_path"),
        "payload_path": worker.get("payload_path"),
        "raw_message": reason,
    }
    write_json(path, payload)
    return relpath(path)


def read_record_provenance(record: Mapping[str, Any] | None) -> dict[str, Any]:
    source_record = record if isinstance(record, Mapping) else {}
    worker_run_id = str(source_record.get("worker_run_id") or "").strip() or UNKNOWN_PROVENANCE
    evidence_ref = str(source_record.get("evidence_ref") or "").strip() or UNKNOWN_PROVENANCE
    raw_source = str(source_record.get("signal_source") or "").strip()
    signal_source = (
        UNKNOWN_PROVENANCE
        if not raw_source or raw_source.lower() == UNKNOWN_PROVENANCE
        else raw_source
    )
    raw_auth = source_record.get("provider_pause_authorized")
    if signal_source == UNKNOWN_PROVENANCE:
        authorized: bool | str = False if raw_auth is False else UNKNOWN_PROVENANCE
    elif isinstance(raw_auth, bool):
        authorized = raw_auth
    else:
        authorized = UNKNOWN_PROVENANCE
    return {
        "worker_run_id": worker_run_id,
        "evidence_ref": evidence_ref,
        "signal_source": signal_source,
        "provider_pause_authorized": authorized,
    }


def read_worker_evidence(path: Path | str) -> dict[str, Any]:
    raw = load_json(Path(path), default={})
    payload = dict(raw) if isinstance(raw, dict) else {}
    provenance = read_record_provenance(payload)
    return {
        **payload,
        "worker_run_id": provenance["worker_run_id"],
        "signal_source": provenance["signal_source"],
        "provider_pause_authorized": provenance["provider_pause_authorized"],
    }
