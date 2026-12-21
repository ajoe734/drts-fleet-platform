from __future__ import annotations

import hashlib
import json
import re
from datetime import datetime
from typing import Any, Iterable, Mapping

from .unblock_resolution import MERGED_RUNTIME_ACCEPTANCE_READY, acceptance_review_request_blocks_resume


# Explicit Chair-only resume basis: the original review candidate's own CI has
# recovered at the exact same SHA/generation. Never inferred from CI polling.
CANDIDATE_CI_RECOVERED = "candidate_ci_recovered"
CANDIDATE_CI_RECOVERY_IDENTITY_KEYS = (
    "owner", "reviewer", "candidate_sha", "candidate_branch", "candidate_generation", "pr_url"
)
_FULL_SHA = re.compile(r"[0-9a-f]{40}")
_FINGERPRINT = re.compile(r"[0-9a-f]{64}")
_PR_URL = re.compile(r"https://github\.com/[^/\s]+/[^/\s]+/pull/[1-9][0-9]*")


CHAIR_REVIEW_OUTPUT_KEYS = frozenset(
    {
        "version",
        "decision",
        "approval_ttl_minutes",
        "reason",
        "blocked_by",
        "approval_actions",
        "reassignment_actions",
        "task_actions",
        "provider_actions",
        "recommended_focus",
    }
)


def open_task_blockers(blockers: Iterable[Any] | None, task_id: str) -> list[dict[str, Any]]:
    return [
        row for row in blockers or []
        if isinstance(row, dict)
        and row.get("task_id") == task_id
        and str(row.get("status") or "").lower() == "open"
    ]


def open_blocker_fingerprint(blockers: Iterable[Any] | None, task_id: str) -> tuple[str, int]:
    """Digest the exact open blocker records of one task, order-independently.

    Compares whole structured records (not task.next or any free text), so an
    added, removed, or edited open blocker changes the fingerprint.
    """
    rows = sorted(
        json.dumps(blocker, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
        for blocker in open_task_blockers(blockers, task_id)
    )
    digest = hashlib.sha256(json.dumps(rows, ensure_ascii=False).encode("utf-8")).hexdigest()
    return digest, len(rows)


def _retained_handoff(task: Mapping[str, Any]) -> dict[str, str] | None:
    """Bind identity independently of the route this particular handoff can resume."""
    identity = {key: task.get(key) for key in CANDIDATE_CI_RECOVERY_IDENTITY_KEYS}
    if any(not isinstance(value, str) or not value.strip() for value in identity.values()):
        return None
    if not _FULL_SHA.fullmatch(identity["candidate_sha"]) or identity["owner"] == identity["reviewer"]:
        return None
    if task.get("merge_sha"):
        return None
    handoff = {key: identity[key] for key in identity if key != "pr_url"}
    if task.get("candidate_review_handoff") != handoff:
        return None
    return identity


def candidate_ci_recovery_identity(task: Mapping[str, Any]) -> dict[str, str] | None:
    """The blocked Chair route is still limited to unapproved candidates."""
    return None if task.get("reviewed_sha") else _retained_handoff(task)


def github_actions_run_id(url: Any, *, pr_url: str | None = None) -> int | None:
    """Parse an Actions run or job link, optionally bound to the candidate repository."""
    match = re.fullmatch(
        r"(https://github\.com/[^/\s]+/[^/\s]+)/actions/runs/(\d+)(?:/job/\d+)?(?:\?[^#]*)?",
        url if isinstance(url, str) else "",
    )
    if not match or (pr_url is not None and not pr_url.startswith(match[1] + "/pull/")):
        return None
    return int(match[2])


def _acceptance_review_blocks_retry(task: Mapping[str, Any], identity: dict[str, str]) -> bool:
    request = task.get("acceptance_review_request")
    if request is None:
        return False
    if acceptance_review_request_blocks_resume(request, identity):
        return True
    # This handoff is unmerged. Its missing merge SHA cannot by itself
    # distinguish a historical resolution from a conflict in this generation.
    fields = ("candidate_generation", "candidate_sha", "merge_sha", "reviewer", "request_id",
              "requested_at", "requested_by", "reason", "evidence_ref", "resolved_at", "resolution")
    if any(not isinstance(request.get(key), str) or not request[key].strip() for key in fields):
        return True
    if (request.get("task_id") != task["id"] or request["candidate_generation"] == identity["candidate_generation"]
            or not _FULL_SHA.fullmatch(request["candidate_sha"]) or not _FULL_SHA.fullmatch(request["merge_sha"])
            or request.get("reviewed_sha") != request["candidate_sha"]
            or request.get("resolved_by") != request["reviewer"]):
        return True
    if request["requested_by"] not in {identity["owner"], request["reviewer"], "Supervisor"}:
        previous_owners = task.get("previous_owners")
        if not isinstance(previous_owners, list) or request["requested_by"] not in previous_owners:
            return True
    try:
        requested = datetime.fromisoformat(request["requested_at"].replace("Z", "+00:00"))
        resolved = datetime.fromisoformat(request["resolved_at"].replace("Z", "+00:00"))
    except ValueError:
        return True
    return requested.tzinfo is None or resolved.tzinfo is None or resolved < requested


def retained_ci_retry(state: Mapping[str, Any], task: Mapping[str, Any]) -> bool:
    """Only a failed, unmodified owner handoff awaiting CI, never an independent hold."""
    if task.get("status") != "in_progress" or task.get("ci_status") != "failure":
        return False
    identity = _retained_handoff(task)
    if not identity or task.get("ci_sha") != identity["candidate_sha"] or not _PR_URL.fullmatch(identity["pr_url"]):
        return False
    if task.get("reviewed_sha") and task["reviewed_sha"] != identity["candidate_sha"]:
        return False
    if task.get("mutates_canonical") is False or _acceptance_review_blocks_retry(task, identity):
        return False
    if any(task.get(k) for k in (
        "external_gate", "waiting_for", "non_dispatchable", "dispatch_hold_reason",
        "pending_review_decision", "review_decision_intent",
    )) or open_task_blockers(state.get("blockers"), task["id"]):
        return False
    index = {row["id"]: row for row in state["tasks"]}
    return all(index.get(dep, {}).get("status") == "done" for dep in task.get("depends_on") or ())


def candidate_ci_blockers_recoverable(
    blockers: Iterable[Any] | None, task: Mapping[str, Any], identity: Mapping[str, str],
) -> bool:
    """Keep the explicit single legacy-blocker route and require positive proof for a set.

    Current writers label general blockers explicitly. Every open typed row
    must be a CI blocker bound to the retained candidate on the exact PR.
    """
    rows = open_task_blockers(blockers, str(task.get("id") or ""))
    if len(rows) == 1 and "kind" not in rows[0] and "candidate_ci_identity" not in rows[0]:
        return True
    return bool(rows) and all(
        row.get("kind") == "candidate_ci"
        and row.get("candidate_ci_identity") == identity
        for row in rows
    )


MERGED_ACCEPTANCE_RESUME_ACTION_KEYS = frozenset(
    {
        "task_id", "action", "reason", "resume_basis", "resume_status",
        "candidate_sha", "candidate_generation", "merge_sha", "blocker_fingerprint",
        "candidate_branch", "owner", "reviewer", "required_acceptance", "depends_on",
    }
)


def _merged_acceptance_resume_error(action: Mapping[str, Any]) -> str | None:
    """Exact shape of the Chair's merged-acceptance resume; the Supervisor
    re-binds every observed value (including the identity and dependency
    fields the gateway recomputes on its own reread) to the locked board
    before any write."""
    if "helper_task_id" in action:
        return "merged acceptance resume must not name an unblock helper"
    extra = sorted(str(key) for key in action if key not in MERGED_ACCEPTANCE_RESUME_ACTION_KEYS)
    if extra:
        return f"merged acceptance resume has unexpected fields: {', '.join(extra)}"
    if action.get("resume_status") != "acceptance":
        return "merged acceptance resume only resumes acceptance"
    if not isinstance(action.get("candidate_sha"), str) or not _FULL_SHA.fullmatch(action["candidate_sha"]):
        return "merged acceptance resume requires a full candidate_sha"
    if not isinstance(action.get("candidate_generation"), str) or not action["candidate_generation"].strip():
        return "merged acceptance resume requires candidate_generation"
    if not isinstance(action.get("merge_sha"), str) or not _FULL_SHA.fullmatch(action["merge_sha"]):
        return "merged acceptance resume requires a full merge_sha"
    if not isinstance(action.get("blocker_fingerprint"), str) or not _FINGERPRINT.fullmatch(action["blocker_fingerprint"]):
        return "merged acceptance resume requires the observed blocker_fingerprint"
    if not isinstance(action.get("candidate_branch"), str) or not action["candidate_branch"].strip():
        return "merged acceptance resume requires the observed candidate_branch"
    if not isinstance(action.get("owner"), str) or not action["owner"].strip():
        return "merged acceptance resume requires the observed owner"
    if not isinstance(action.get("reviewer"), str) or not action["reviewer"].strip():
        return "merged acceptance resume requires the observed reviewer"
    if not validate_string_list(action.get("required_acceptance")) or not action.get("required_acceptance"):
        return "merged acceptance resume requires the observed required_acceptance list"
    if not validate_string_list(action.get("depends_on")):
        return "merged acceptance resume requires the observed depends_on list"
    return None


def validate_string_list(value: Any) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def normalize_review_defaults(
    payload: Any, settings: Mapping[str, Any]
) -> Any:
    if not isinstance(payload, dict):
        return payload
    normalized = dict(payload)
    if normalized.get("approval_ttl_minutes") is None:
        normalized["approval_ttl_minutes"] = int(
            settings.get("default_approval_ttl_minutes", 45)
        )
    return normalized


def validate_review_payload(payload: Any) -> str | None:
    if not isinstance(payload, dict):
        return "payload must be an object"
    missing = [key for key in CHAIR_REVIEW_OUTPUT_KEYS if key not in payload]
    if missing:
        return f"missing keys: {', '.join(sorted(missing))}"
    if payload.get("version") != 1:
        return "version must be 1"
    if not isinstance(payload.get("decision"), str):
        return "decision must be a string"
    approval_ttl = payload.get("approval_ttl_minutes")
    if approval_ttl is not None and not isinstance(approval_ttl, int):
        return "approval_ttl_minutes must be an integer or null"
    if not isinstance(payload.get("reason"), str):
        return "reason must be a string"
    if not validate_string_list(payload.get("blocked_by")):
        return "blocked_by must be a string list"
    for key in (
        "approval_actions",
        "reassignment_actions",
        "task_actions",
        "provider_actions",
    ):
        if not isinstance(payload.get(key), list):
            return f"{key} must be a list"
    if not validate_string_list(payload.get("recommended_focus")):
        return "recommended_focus must be a string list"

    for raw in payload.get("approval_actions", []):
        if not isinstance(raw, dict):
            return "approval_actions items must be objects"
        action = raw
        if action.get("decision") not in {"allow", "deny"}:
            return "approval_actions decision must be allow or deny"
        if not isinstance(action.get("approval_id"), str) or not isinstance(
            action.get("reason"), str
        ):
            return "approval_actions require approval_id and reason strings"
        if "remember" in action and not isinstance(action.get("remember"), bool):
            return "approval_actions remember must be a boolean"

    for raw in payload.get("reassignment_actions", []):
        if not isinstance(raw, dict):
            return "reassignment_actions items must be objects"
        action = raw
        if action.get("role") not in {"owner", "reviewer"}:
            return "reassignment_actions role must be owner or reviewer"
        if any(
            not isinstance(action.get(key), str)
            or not str(action.get(key)).strip()
            for key in ("task_id", "from", "to", "reason")
        ):
            return "reassignment_actions require task_id/from/to/reason strings"

    for action in payload.get("task_actions", []):
        if not isinstance(action, dict):
            return "task_actions items must be objects"
        if action.get("action") not in {
            "dispatch_now",
            "create_unblock_task",
            "resume_parent_task",
        }:
            return "task_actions action must be dispatch_now, create_unblock_task, or resume_parent_task"
        if any(
            not isinstance(action.get(key), str)
            or not str(action.get(key)).strip()
            for key in ("task_id", "reason")
        ):
            return "task_actions require task_id/reason strings"
        for key in ("target_agent", "reviewer", "unblock_kind"):
            if key in action and (
                not isinstance(action.get(key), str)
                or not str(action.get(key)).strip()
            ):
                return f"task_actions {key} must be a non-empty string when provided"
        resume_basis = action.get("resume_basis")
        merged_acceptance = resume_basis == MERGED_RUNTIME_ACCEPTANCE_READY
        if "resume_status" in action and not merged_acceptance and str(
            action.get("resume_status") or ""
        ).strip().lower() not in {"backlog", "todo", "in_progress"}:
            return "task_actions resume_status must be backlog, todo, or in_progress when provided"
        if "resume_basis" in action and (
            action.get("action") != "resume_parent_task"
            or not isinstance(resume_basis, str)
            or resume_basis not in {CANDIDATE_CI_RECOVERED, MERGED_RUNTIME_ACCEPTANCE_READY}
        ):
            return (
                f"task_actions resume_basis is only {CANDIDATE_CI_RECOVERED} or "
                f"{MERGED_RUNTIME_ACCEPTANCE_READY} for resume_parent_task"
            )
        if merged_acceptance:
            error = _merged_acceptance_resume_error(action)
            if error:
                return error
        elif "resume_basis" in action:
            if "helper_task_id" in action:
                return "candidate CI recovery must not name an unblock helper"
            if str(action.get("resume_status") or "in_progress").strip().lower() != "in_progress":
                return "candidate CI recovery resumes in_progress before restoring review"
            if not isinstance(action.get("candidate_sha"), str) or not _FULL_SHA.fullmatch(action["candidate_sha"]):
                return "candidate CI recovery requires a full candidate_sha"
            if not isinstance(action.get("candidate_generation"), str) or not action["candidate_generation"].strip():
                return "candidate CI recovery requires candidate_generation"
            if not isinstance(action.get("blocker_fingerprint"), str) or not _FINGERPRINT.fullmatch(action["blocker_fingerprint"]):
                return "candidate CI recovery requires the observed blocker_fingerprint"
            if not isinstance(action.get("pr_url"), str) or not _PR_URL.fullmatch(action["pr_url"]):
                return "candidate CI recovery requires the observed candidate pr_url"

    for action in payload.get("provider_actions", []):
        if not isinstance(action, dict):
            return "provider_actions items must be objects"
        if action.get("action") not in {"pause", "clear_pause"}:
            return "provider_actions action must be pause or clear_pause"
        if not isinstance(action.get("agent"), str) or not str(
            action.get("agent")
        ).strip():
            return "provider_actions require agent string"
        if action.get("action") == "pause":
            if action.get("kind") not in {"auth", "quota", "capacity", "manual"}:
                return "provider_actions pause kind must be auth, quota, capacity, or manual"
            if not isinstance(action.get("reason"), str) or not str(
                action.get("reason")
            ).strip():
                return "provider_actions pause requires reason string"
            if (
                "reset_seconds" in action
                and action.get("reset_seconds") is not None
                and not isinstance(action.get("reset_seconds"), int)
            ):
                return "provider_actions reset_seconds must be an integer or null"
        if (
            action.get("action") == "clear_pause"
            and "reason" in action
            and not isinstance(action.get("reason"), str)
        ):
            return "provider_actions clear_pause reason must be a string when provided"
    return None
