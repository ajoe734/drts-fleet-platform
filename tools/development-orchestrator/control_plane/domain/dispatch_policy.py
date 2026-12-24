from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from datetime import datetime
from enum import Enum
from typing import Any, Mapping

from .models import TaskRecord


class DispatchReason(str, Enum):
    REVIEW_READY = "review_ready_dispatch"
    OWNED_IN_PROGRESS = "owned_in_progress_dispatch"
    OWNED_READY = "owned_ready_dispatch"
    ACCEPTANCE_READY = "acceptance_ready_dispatch"


@dataclass(frozen=True)
class DispatchDecision:
    task_id: str
    target_agent: str
    reason: DispatchReason


@dataclass(frozen=True)
class ReadyDispatchPolicy:
    """The only worker-dispatch policy for a candidate lifecycle.

    Candidate review is the last code-authoring transition. Acceptance is a
    distinct evidence-collection transition owned by the task owner: it must
    verify and record the exact merged SHA without creating a new candidate.
    Integrating remains evidence-only because a review worker has already
    produced the candidate that is waiting to be merged.
    """

    review_statuses: frozenset[str] = frozenset({"review"})
    acceptance_statuses: frozenset[str] = frozenset({"acceptance"})
    in_progress_statuses: frozenset[str] = frozenset({"in_progress"})
    owned_statuses: frozenset[str] = frozenset({"todo", "backlog"})
    dependency_done_statuses: frozenset[str] = frozenset({"done"})

    @classmethod
    def from_config(cls, config: Mapping[str, Any]) -> "ReadyDispatchPolicy":
        supervisor = config.get("supervisor") or {}
        nested = supervisor.get("ready_dispatch") or {}
        legacy = config.get("ready_dispatcher") or {}
        settings = {**legacy, **nested}

        def values(key: str, defaults: frozenset[str]) -> frozenset[str]:
            raw = settings.get(key)
            if not isinstance(raw, (list, tuple, set)):
                return defaults
            parsed = frozenset(str(value).strip().lower() for value in raw if str(value).strip())
            return parsed or defaults

        defaults = cls()
        return cls(
            review_statuses=values("review_statuses", defaults.review_statuses),
            acceptance_statuses=values("acceptance_statuses", defaults.acceptance_statuses),
            in_progress_statuses=values("in_progress_statuses", defaults.in_progress_statuses),
            owned_statuses=values("owned_statuses", defaults.owned_statuses),
            dependency_done_statuses=values("dependency_done_statuses", defaults.dependency_done_statuses),
        )

    def as_mapping(self) -> dict[str, list[str]]:
        return {
            "review_statuses": sorted(self.review_statuses),
            "acceptance_statuses": sorted(self.acceptance_statuses),
            "in_progress_statuses": sorted(self.in_progress_statuses),
            "owned_statuses": sorted(self.owned_statuses),
            "dependency_done_statuses": sorted(self.dependency_done_statuses),
        }


def _task(value: TaskRecord | Mapping[str, Any]) -> TaskRecord:
    return value if isinstance(value, TaskRecord) else TaskRecord.from_mapping(value)


def claim_snapshot(task: Mapping[str, Any]) -> str:
    """Guard the comparatively rare board transfers against stale decisions."""
    return hashlib.sha256(json.dumps(task, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def immediate_unlock_counts(tasks: Mapping[str, Mapping[str, Any]], done: frozenset[str]) -> dict[str, int]:
    """Count only children whose last outstanding dependency would be cleared."""
    counts: dict[str, int] = {}
    for child in tasks.values():
        if child.get("status") not in {"backlog", "todo"} or child.get("external_gate"):
            continue
        remaining = {dep for dep in child.get("depends_on") or []
                     if isinstance(dep, str) and tasks.get(dep, {}).get("status") not in done}
        if len(remaining) == 1:
            parent = next(iter(remaining))
            if parent != child.get("id") and parent in tasks:
                counts[parent] = counts.get(parent, 0) + 1
    return counts


def acceptance_review_snapshot(task: Mapping[str, Any]) -> dict[str, str] | None:
    """Only a frozen, same-SHA reviewed/green/merged source can be requested."""
    if task.get("status") != "acceptance" or task.get("mutates_canonical") is False:
        return None
    fields = ("candidate_sha", "candidate_generation", "reviewed_sha", "merge_sha", "reviewer")
    if any(not isinstance(task.get(key), str) or not task[key].strip() for key in ("id", *fields)):
        return None
    if not isinstance(task.get("owner"), str) or not task["owner"].strip() or task["owner"] == task["reviewer"]:
        return None
    if any(not re.fullmatch(r"[0-9a-f]{40}", task[key]) for key in ("candidate_sha", "merge_sha")):
        return None
    if task["reviewed_sha"] != task["candidate_sha"] or task.get("ci_sha") != task["candidate_sha"]:
        return None
    if task.get("ci_status") != "success":
        return None
    return {"task_id": task["id"], **{key: task[key] for key in fields}}


def transferable_acceptance(task: Mapping[str, Any]) -> bool:
    """Only the evidence collection step may move after a protected merge."""
    gates = task.get("required_acceptance")
    proofs = task.get("acceptance_evidence") or {}
    return bool(
        acceptance_review_snapshot(task)
        and task.get("task_class", "implementation") == "implementation"
        and not task.get("external_gate") and not task.get("waiting_for")
        and task.get("acceptance_review_request") is None
        and isinstance(gates, list) and isinstance(proofs, dict)
        and any(isinstance(key, str) and key.strip() and not proofs.get(key) for key in gates)
    )


def acceptance_review_transfer(request: Mapping[str, Any], reviewer: str) -> Mapping[str, Any] | None:
    """The complete record of the Supervisor moving this decision to ``reviewer``."""
    transfer = request.get("transfer")
    if not isinstance(transfer, Mapping) or any(
        not isinstance(transfer.get(key), str) or not transfer[key].strip()
        for key in ("from_reviewer", "from_request_id", "reason", "transferred_by", "transferred_at")
    ):
        return None
    if (transfer["transferred_by"] != "Supervisor" or transfer["from_reviewer"] == reviewer
            or transfer["from_request_id"] == request.get("request_id")):
        return None
    return transfer


def pending_acceptance_review(task: Mapping[str, Any]) -> Mapping[str, Any] | None:
    """Fail closed on incomplete, foreign or drifted request metadata."""
    request = task.get("acceptance_review_request")
    snapshot = acceptance_review_snapshot(task)
    if not isinstance(request, Mapping) or request.get("state") != "pending" or snapshot is None:
        return None
    if any(request.get(key) != value for key, value in snapshot.items()):
        return None
    if any(not isinstance(request.get(key), str) or not request[key].strip()
           for key in ("request_id", "requested_at", "reason", "evidence_ref")):
        return None
    if not isinstance(request.get("requested_by"), str) or request["requested_by"] not in {task["owner"], task["reviewer"], "Supervisor"}:
        return None
    if "transfer" in request and acceptance_review_transfer(request, task["reviewer"]) is None:
        return None
    try:
        if datetime.fromisoformat(request["requested_at"].replace("Z", "+00:00")).tzinfo is None:
            return None
    except ValueError:
        return None
    return request


def task_index(tasks: list[Mapping[str, Any]] | tuple[Mapping[str, Any], ...]) -> dict[str, TaskRecord]:
    """Create the shared read model used by dispatch and summary projections."""
    records = (_task(task) for task in tasks)
    return {record.id: record for record in records if record.id}


def dependencies_satisfied(
    task: TaskRecord | Mapping[str, Any],
    tasks_by_id: Mapping[str, TaskRecord | Mapping[str, Any]],
    done_statuses: set[str] | frozenset[str],
) -> bool:
    record = _task(task)
    if not record.depends_on:
        return True
    completed = {str(value).strip().lower() for value in done_statuses}
    # Look up only the dependencies this task names. Converting the whole map
    # first cost a TaskRecord per task in the board on every call, and the
    # dispatcher asks once per (task, agent) pair: 125 tasks x 7 lanes x 125
    # conversions was 110k object constructions per tick, for a board where
    # every task was already done. That was 21% of a core, continuously.
    return all(
        _dependency_status(tasks_by_id, dependency_id) in (None, *completed)
        for dependency_id in record.depends_on
    )


def _dependency_status(
    tasks_by_id: Mapping[str, TaskRecord | Mapping[str, Any]],
    dependency_id: str,
) -> str | None:
    """Status of one dependency, or None when it is no longer on the board."""
    entry = tasks_by_id.get(dependency_id)
    if entry is None:
        return None
    return _task(entry).status


def dependency_signature(
    task: TaskRecord | Mapping[str, Any],
    tasks_by_id: Mapping[str, TaskRecord | Mapping[str, Any]],
) -> str:
    record = _task(task)
    # Same shape as dependencies_satisfied: resolve the named dependencies
    # rather than converting the entire board to find a handful of them.
    return "|".join(
        f"{dependency_id}:{_dependency_status(tasks_by_id, dependency_id) or 'archived'}"
        for dependency_id in record.depends_on
    )


def resolve_dispatch_target(
    task: TaskRecord | Mapping[str, Any],
    tasks_by_id: Mapping[str, TaskRecord | Mapping[str, Any]],
    policy: ReadyDispatchPolicy,
) -> DispatchDecision | None:
    record = _task(task)
    if record.status == "acceptance":
        request = record.raw.get("acceptance_review_request")
        if isinstance(request, Mapping) and request.get("state") == "pending":
            if (pending_acceptance_review(record.raw) is None
                    or record.raw.get("external_gate")
                    or not dependencies_satisfied(record, tasks_by_id, policy.dependency_done_statuses)):
                return None
            return DispatchDecision(record.id, record.reviewer, DispatchReason.REVIEW_READY)
        if request is not None and (not isinstance(request, Mapping)
                                    or request.get("state") not in ("declined", "reopened")):
            return None
    if record.status in policy.review_statuses and record.reviewer:
        return DispatchDecision(record.id, record.reviewer, DispatchReason.REVIEW_READY)
    if not dependencies_satisfied(record, tasks_by_id, policy.dependency_done_statuses):
        return None
    if record.status in policy.acceptance_statuses and record.owner:
        if record.raw.get("external_gate"):
            return None
        return DispatchDecision(record.id, record.owner, DispatchReason.ACCEPTANCE_READY)
    if record.status in policy.in_progress_statuses and record.owner:
        return DispatchDecision(record.id, record.owner, DispatchReason.OWNED_IN_PROGRESS)
    if record.status in policy.owned_statuses and record.owner:
        return DispatchDecision(record.id, record.owner, DispatchReason.OWNED_READY)
    return None


def ready_dispatch_signature(
    task: TaskRecord | Mapping[str, Any],
    reason: DispatchReason | str,
    tasks_by_id: Mapping[str, TaskRecord | Mapping[str, Any]],
) -> str:
    record = _task(task)
    payload = {
        "candidate_sha": record.raw.get("candidate_sha"),
        "dependency_signature": dependency_signature(record, tasks_by_id),
        "last_update": record.last_update,
        "owner": record.owner or None,
        "reason": str(reason.value if isinstance(reason, DispatchReason) else reason),
        "reviewer": record.reviewer or None,
        "status": record.status,
        "task_id": record.id,
    }
    if "acceptance_review_request" in record.raw:
        payload.update({key: record.raw.get(key) for key in (
            "acceptance_review_request", "candidate_generation", "reviewed_sha", "merge_sha"
        )})
    return json.dumps(payload, ensure_ascii=True, sort_keys=True)


def material_task_fingerprint(
    task: TaskRecord | Mapping[str, Any],
    tasks_by_id: Mapping[str, TaskRecord | Mapping[str, Any]],
) -> str:
    """Digest of what a dispatch is about, minus progress bookkeeping.

    ready_dispatch_signature includes last_update, so every write re-arms a
    dispatch. This leaves out last_update, next and worker_outcomes, the
    fields an owner rewrites on every status report, so two progress attempts
    that end with the same fingerprint changed nothing a later attempt could
    act on: same status, candidate, ownership, gates, dependency states,
    CI/merge/acceptance evidence and parent resolution.
    """
    record = _task(task)
    raw = record.raw
    evidence = raw.get("acceptance_evidence")
    payload = {
        "acceptance_evidence": sorted(evidence) if isinstance(evidence, Mapping) else None,
        "candidate_generation": raw.get("candidate_generation"),
        "candidate_sha": raw.get("candidate_sha"),
        "ci_sha": raw.get("ci_sha"),
        "ci_status": raw.get("ci_status"),
        "dependency_signature": dependency_signature(record, tasks_by_id),
        "external_gate": bool(raw.get("external_gate")),
        "execution_branch": raw.get("execution_branch"),
        "write_scopes": sorted(set(map(str, raw.get("write_scopes") or []))),
        "acceptance": raw.get("acceptance"),
        "required_acceptance": raw.get("required_acceptance"),
        "merge_sha": raw.get("merge_sha"),
        "owner": record.owner or None,
        "resolved_parent_next": raw.get("resolved_parent_next"),
        "resolved_parent_status": raw.get("resolved_parent_status"),
        "resolved_parent_waiting_for": raw.get("resolved_parent_waiting_for"),
        "reviewed_sha": raw.get("reviewed_sha"),
        "reviewer": record.reviewer or None,
        "status": record.status,
        "task_id": record.id,
        "waiting_for": raw.get("waiting_for"),
    }
    # An updated receipt for an existing key can unblock a waiting owner.
    # Keep the ordinary task fingerprint stable outside acceptance.
    if record.status == "acceptance" and isinstance(evidence, Mapping) and evidence:
        payload["acceptance_receipts"] = evidence
    if "acceptance_review_request" in raw:
        payload["acceptance_review_request"] = raw["acceptance_review_request"]
    encoded = json.dumps(payload, ensure_ascii=True, sort_keys=True, default=str)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()[:16]


def build_dispatch_event(
    task: TaskRecord | Mapping[str, Any],
    decision: DispatchDecision,
    tasks_by_id: Mapping[str, TaskRecord | Mapping[str, Any]],
    *,
    source: str | None = None,
) -> dict[str, Any]:
    record = _task(task)
    signature = ready_dispatch_signature(record, decision.reason, tasks_by_id)
    task_payload: dict[str, Any] = {"id": record.id, "artifacts": list(record.artifacts), "next": record.next}
    for key in (
        "task_class",
        "auto_generated",
        "helper_parent",
        "helper_kind",
        "mutates_canonical",
        "candidate_generation",
        "task_spec_ref",
        "write_scopes",
        "required_acceptance",
        "eligible_agents",
        "auto_created_by",
        "execution_branch",
        "candidate_sha",
        "candidate_branch",
        "reviewed_sha",
        "merge_sha",
        "acceptance_review_request",
    ):
        if key in record.raw:
            task_payload[key] = record.raw.get(key)
    event = {
        "key": f"dispatcher:{decision.target_agent}:{record.id}:{decision.reason.value}:{signature}",
        "task_id": record.id,
        "target_agent": decision.target_agent,
        "reason": decision.reason.value,
        "task": task_payload,
    }
    if source is not None:
        event["event_id"] = f"evt-{record.id.lower()}-{decision.reason.value}"
        event["metadata"] = {"source": source, "mode": "execution"}
    return event


def dispatch_preview(
    task: TaskRecord | Mapping[str, Any],
    tasks_by_id: Mapping[str, TaskRecord | Mapping[str, Any]],
    policy: ReadyDispatchPolicy,
    *,
    source: str,
) -> dict[str, Any] | None:
    decision = resolve_dispatch_target(task, tasks_by_id, policy)
    if decision is None:
        return None
    return {
        "decision": {"task_id": decision.task_id, "target_agent": decision.target_agent, "reason": decision.reason.value},
        "queue_event": build_dispatch_event(task, decision, tasks_by_id, source=source),
    }
