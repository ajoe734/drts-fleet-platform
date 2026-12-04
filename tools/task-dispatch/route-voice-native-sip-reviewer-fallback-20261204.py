#!/usr/bin/env python3
"""Narrow, auditable cross-family reviewer fallback routing for PR #3502 voice tasks.

Default is read-only --dry-run. Never mutates the original 17 PR #3502 task spec
digests, initial registrations, source SHA, dependencies, write scopes, or
acceptance contracts. Only permits widening reviewer eligibility to Claude/Claude2
and reassigning the reviewer on the five still-open internal wave tasks when both
Codex reviewer lanes have active quota pauses and both the original wave source
commit and the merged fallback router commit are verified on fresh origin/dev.
"""

from __future__ import annotations

import argparse
from copy import deepcopy
from dataclasses import dataclass, replace
from datetime import datetime, timezone
import importlib.util
import json
import math
from pathlib import Path
import re
import sys
from types import ModuleType
from typing import Any


REPO = Path(__file__).resolve().parents[2]
POLICY_ID = "UV-CI-REVIEWER-FALLBACK-20261204"
DISPATCHER_REF = "tools/task-dispatch/dispatch-voice-native-sip-gcp-20261130.py"
ROUTE_SCRIPT_REF = "tools/task-dispatch/route-voice-native-sip-reviewer-fallback-20261204.py"
ROUTE_TEST_REF = "tools/development-orchestrator/test_voice_native_sip_reviewer_fallback.py"

# Strict allowlist of open internal PR #3502 wave tasks eligible for cross-family
# Claude/Claude2 fallback review during simultaneous Codex + Codex2 quota pause.
FALLBACK_ALLOWED_TASK_IDS: tuple[str, ...] = (
    "UV-RAG-003",
    "UV-RAG-004",
    "UV-PBX-003",
    "UV-PBX-004",
    "UV-NATIVE-004",
)
FALLBACK_ALLOWED_SET = frozenset(FALLBACK_ALLOWED_TASK_IDS)

PRIMARY_REVIEWERS: tuple[str, ...] = ("Codex", "Codex2")
FALLBACK_REVIEWERS: tuple[str, ...] = ("Claude", "Claude2")
FALLBACK_ELIGIBLE_REVIEWERS: list[str] = [*PRIMARY_REVIEWERS, *FALLBACK_REVIEWERS]
OPEN_ROUTABLE_STATUSES = frozenset({"backlog", "todo", "in_progress", "review"})
FULL_SHA_RE = re.compile(r"[0-9a-f]{40}")

AGENT_MODEL_FAMILY: dict[str, str] = {
    "codex": "codex",
    "codex2": "codex",
    "claude": "claude",
    "claude2": "claude",
    "gemini": "gemini",
    "gemini2": "gemini",
}

# Fields from dispatcher.immutable_fields that Supervisor may legitimately extend
# monotonically during execution (never shrink or drop manifest entries, and never
# mutated by fallback routing).
SUPERVISOR_EXTENSIBLE_LIST_FIELDS = frozenset({
    "depends_on",
    "write_scopes",
    "artifacts",
    "test_commands",
})

# Candidate/CI/evidence keys that reviewer-only fallback routing must preserve verbatim.
PRESERVED_CANDIDATE_KEYS: tuple[str, ...] = (
    "candidate_sha",
    "candidate_branch",
    "candidate_generation",
    "ci_sha",
    "ci_status",
    "ci_run_url",
    "pr_url",
    "worker_outcomes",
)

# Board keys that must never change during a fallback routing transaction across all 17 tasks.
PRESERVED_BOARD_SPEC_KEYS: tuple[str, ...] = (
    "depends_on",
    "write_scopes",
    "artifacts",
    "test_commands",
    "acceptance",
    "required_acceptance",
    "task_spec_sha256",
    "source_commit",
    "registered_by",
    "external_gate",
    "mutates_canonical",
    "task_class",
    "priority",
    "workstream",
    "phase",
    "wave_id",
    "source_pr",
    "source_head",
    "source_refs",
    "execution_ref",
    "planning_ref",
    "task_spec_ref",
    "aligns_with",
    "title",
    "summary_zh",
    "prompt_zh",
)


def _load_module(name: str, path: Path) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None or not path.is_file():
        raise ValueError(f"Cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


dispatcher = _load_module("_uv_native_sip_gcp_dispatcher_20261130", REPO / DISPATCHER_REF)
previous = dispatcher.previous
git = dispatcher.git
safe_file = dispatcher.safe_file


@dataclass(frozen=True)
class FallbackRouteRequest:
    task_id: str
    target_reviewer: str
    expected_status: str
    expected_owner: str
    expected_reviewer: str
    expected_candidate_sha: str = ""
    expected_candidate_generation: str | None = None
    message: str | None = None


def model_family(agent_name: str | None) -> str:
    normalized = str(agent_name or "").strip().lower()
    family = AGENT_MODEL_FAMILY.get(normalized)
    if not family:
        raise ValueError(f"Unsupported agent for model-family check: {agent_name!r}")
    return family


def fallback_eligible_agents() -> dict[str, list[str]]:
    return {
        "owner": list(dispatcher.ROLE_ELIGIBILITY["owner"]),
        "reviewer": list(FALLBACK_ELIGIBLE_REVIEWERS),
    }


def validate_allowlist_against_manifest(manifest: dict[str, Any]) -> dict[str, dict[str, Any]]:
    by_id = {task["id"]: task for task in manifest["tasks"]}
    for task_id in FALLBACK_ALLOWED_TASK_IDS:
        task = by_id.get(task_id)
        if task is None:
            raise ValueError(f"Allowlisted fallback task missing from manifest: {task_id}")
        if task.get("external_gate") is not False:
            raise ValueError(f"Allowlisted fallback task cannot be an external gate: {task_id}")
    return by_id


def verify_route_source(repo: Path, route_source: str) -> None:
    """Fail closed unless route_source is a full SHA merged into fresh origin/dev with matching blobs."""
    if not FULL_SHA_RE.fullmatch(route_source):
        raise ValueError("--route-source-ref must be the full merged commit SHA")
    git(repo, "cat-file", "-e", f"{route_source}^{{commit}}")
    remote_lines = git(repo, "ls-remote", "--exit-code", "origin", "refs/heads/dev").splitlines()
    advertised = remote_lines[0].split()[0] if len(remote_lines) == 1 else ""
    tracked = git(repo, "rev-parse", "--verify", "refs/remotes/origin/dev")
    if tracked != advertised:
        raise ValueError("origin/dev is stale; fetch origin dev and retry")
    try:
        git(repo, "merge-base", "--is-ancestor", route_source, tracked)
    except ValueError as exc:
        raise ValueError(f"Fallback route source {route_source} has not merged into origin/dev") from exc
    for relative in (ROUTE_SCRIPT_REF, ROUTE_TEST_REF, DISPATCHER_REF):
        local_blob = git(repo, "hash-object", "--", str(safe_file(repo, relative)))
        if local_blob != git(repo, "rev-parse", "--verify", f"{route_source}:{relative}"):
            raise ValueError(f"Local fallback source blob differs from merged commit {route_source}: {relative}")


def _parse_resume_at(value: Any) -> float | None:
    if value is None:
        return None
    if isinstance(value, bool):
        raise ValueError("Malformed boolean resume_at in provider pause")
    if isinstance(value, (int, float)):
        parsed = float(value)
        if not math.isfinite(parsed):
            raise ValueError("Non-finite resume_at in provider pause")
        return parsed
    if isinstance(value, str) and value.strip():
        text = value.strip()
        try:
            parsed = float(text)
            if math.isfinite(parsed):
                return parsed
        except ValueError:
            pass
        iso = text[:-1] + "+00:00" if text.endswith("Z") else text
        try:
            dt = datetime.fromisoformat(iso)
        except ValueError as exc:
            raise ValueError(f"Unparseable resume_at timestamp: {value!r}") from exc
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    raise ValueError(f"Malformed resume_at in provider pause: {value!r}")


def _provider_entry(provider_capabilities: dict[str, Any] | None, lane: str) -> dict[str, Any]:
    if not isinstance(provider_capabilities, dict):
        return {}
    providers = provider_capabilities.get("providers")
    if not isinstance(providers, dict):
        return {}
    entry = providers.get(lane)
    return entry if isinstance(entry, dict) else {}


def _pause_covers_lane(
    pause_key: str,
    pause: dict[str, Any],
    identity: dict[str, Any] | None,
    lane: str,
) -> bool:
    scope = str(pause.get("scope") or "lane").strip().lower()
    recorded_lane = str(pause.get("lane_id") or "").strip().lower()
    key_lower = str(pause_key or "").strip().lower()
    if scope == "lane":
        if recorded_lane:
            return recorded_lane == lane
        return key_lower == lane
    if scope == "identity":
        if isinstance(identity, dict) and identity.get("fingerprint"):
            return pause.get("identity_fingerprint") == identity.get("fingerprint")
        return recorded_lane == lane
    if scope == "quota_pool":
        if isinstance(identity, dict) and identity.get("quota_pool"):
            return pause.get("quota_pool") == identity.get("quota_pool")
        return recorded_lane == lane
    return False


def _active_pauses_for_lane(
    runtime_state: dict[str, Any],
    provider_capabilities: dict[str, Any] | None,
    lane: str,
    *,
    now_ts: float,
    kind_filter: str | None = None,
) -> list[dict[str, Any]]:
    pauses = runtime_state.get("provider_pauses")
    if not isinstance(pauses, dict):
        return []
    provider_info = _provider_entry(provider_capabilities, lane)
    identity = provider_info.get("identity") if isinstance(provider_info.get("identity"), dict) else None
    matches: list[dict[str, Any]] = []
    for pause_key, entry in sorted(pauses.items()):
        if not isinstance(entry, dict):
            continue
        kind = str(entry.get("kind") or "").strip().lower()
        if kind_filter is not None and kind != kind_filter:
            continue
        if not _pause_covers_lane(pause_key, entry, identity, lane):
            continue
        if kind != "auth":
            try:
                resume_at = _parse_resume_at(entry.get("resume_at"))
            except ValueError:
                continue
            if resume_at is not None and resume_at <= now_ts:
                continue
        else:
            resume_at = None
        matches.append({
            "pause_key": str(pause_key),
            "kind": kind,
            "scope": str(entry.get("scope") or "lane"),
            "lane_id": entry.get("lane_id"),
            "quota_pool": entry.get("quota_pool"),
            "paused_at": entry.get("paused_at"),
            "resume_at": resume_at,
        })
    return matches


def verify_codex_quota_pauses(
    runtime_state: dict[str, Any],
    provider_capabilities: dict[str, Any] | None = None,
    *,
    now: datetime | None = None,
) -> dict[str, dict[str, Any]]:
    """Require active kind=quota pauses on BOTH codex and codex2 reviewer lanes."""
    if not isinstance(runtime_state, dict):
        raise ValueError("Orchestrator runtime state is missing or malformed")
    now_ts = (now or datetime.now(timezone.utc)).timestamp()
    evidence: dict[str, dict[str, Any]] = {}
    missing: list[str] = []
    for lane in ("codex", "codex2"):
        active = _active_pauses_for_lane(
            runtime_state, provider_capabilities, lane, now_ts=now_ts, kind_filter="quota",
        )
        if not active:
            missing.append(lane)
        else:
            evidence[lane] = active[0]
    if missing:
        raise ValueError(
            f"Both Codex reviewer lanes must have active quota pauses; missing active quota pause for: {', '.join(missing)}"
        )
    return evidence


def verify_fallback_reviewer_available(
    runtime_state: dict[str, Any],
    provider_capabilities: dict[str, Any] | None,
    reviewer: str,
    *,
    now: datetime | None = None,
) -> None:
    lane = reviewer.strip().lower()
    provider_info = _provider_entry(provider_capabilities, lane)
    if provider_info.get("auth_ready") is False:
        raise ValueError(f"Fallback reviewer {reviewer} is not auth_ready")
    now_ts = (now or datetime.now(timezone.utc)).timestamp()
    active = _active_pauses_for_lane(runtime_state, provider_capabilities, lane, now_ts=now_ts)
    if active:
        raise ValueError(
            f"Fallback reviewer {reviewer} currently has an active provider pause ({active[0]['kind']}: {active[0]['pause_key']})"
        )


def load_orchestrator_runtime(
    status_root: Path,
    *,
    runtime_state_path: Path | None = None,
    provider_capabilities_path: Path | None = None,
) -> tuple[dict[str, Any], dict[str, Any] | None]:
    state_file = runtime_state_path or (status_root / ".orchestrator/state.json")
    if not state_file.is_file():
        raise ValueError(f"Orchestrator runtime state is required to verify Codex quota pauses: {state_file}")
    try:
        runtime_state = json.loads(state_file.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ValueError(f"Unable to read orchestrator runtime state {state_file}: {exc}") from exc
    if not isinstance(runtime_state, dict):
        raise ValueError(f"Malformed orchestrator runtime state: {state_file}")

    cap_file = provider_capabilities_path or (status_root / ".orchestrator/provider_capabilities.json")
    capabilities: dict[str, Any] | None = None
    if cap_file.is_file():
        try:
            parsed = json.loads(cap_file.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise ValueError(f"Unable to read provider capability report {cap_file}: {exc}") from exc
        if not isinstance(parsed, dict):
            raise ValueError(f"Malformed provider capability report: {cap_file}")
        capabilities = parsed
    return runtime_state, capabilities


def _candidate_handoff_identity(task: dict[str, Any]) -> dict[str, str] | None:
    identity = {
        key: task.get(key)
        for key in ("owner", "reviewer", "candidate_sha", "candidate_branch", "candidate_generation")
    }
    if any(not isinstance(value, str) or not value.strip() for value in identity.values()):
        return None
    return identity


def _validate_override_record(
    task: dict[str, Any],
    override: Any,
    source_ref: str,
    route_source_ref: str | None,
) -> None:
    task_id = task["id"]
    if not isinstance(override, dict):
        raise ValueError(f"{task_id}: malformed reviewer_fallback_routing record")
    if override.get("policy_id") != POLICY_ID:
        raise ValueError(f"{task_id}: unexpected fallback policy_id {override.get('policy_id')!r}")
    if override.get("routed_by") != ROUTE_SCRIPT_REF:
        raise ValueError(f"{task_id}: unexpected fallback routed_by {override.get('routed_by')!r}")
    if override.get("wave_id") != dispatcher.WAVE_ID:
        raise ValueError(f"{task_id}: fallback record wave_id mismatch")
    if override.get("wave_source_commit") != source_ref:
        raise ValueError(f"{task_id}: fallback record wave_source_commit mismatch")
    if override.get("task_spec_sha256") != task.get("task_spec_sha256"):
        raise ValueError(f"{task_id}: fallback record task_spec_sha256 mismatch")
    recorded_route_sha = str(override.get("route_source_commit") or "")
    if not FULL_SHA_RE.fullmatch(recorded_route_sha):
        raise ValueError(f"{task_id}: fallback record missing full route_source_commit")
    if route_source_ref is not None and recorded_route_sha != route_source_ref:
        raise ValueError(f"{task_id}: fallback record route_source_commit differs from {route_source_ref}")
    if override.get("initial_reviewer") not in PRIMARY_REVIEWERS:
        raise ValueError(f"{task_id}: fallback record initial_reviewer must be Codex or Codex2")
    if override.get("fallback_reviewer") not in FALLBACK_REVIEWERS:
        raise ValueError(f"{task_id}: fallback record fallback_reviewer must be Claude or Claude2")
    if override.get("added_eligible_reviewers") != list(FALLBACK_REVIEWERS):
        raise ValueError(f"{task_id}: fallback record added_eligible_reviewers must be ['Claude', 'Claude2']")
    owner_at_routing = override.get("owner_at_routing")
    if owner_at_routing not in dispatcher.ROLE_ELIGIBILITY["owner"]:
        raise ValueError(f"{task_id}: fallback record has unsupported owner_at_routing {owner_at_routing!r}")
    if owner_at_routing == override.get("fallback_reviewer"):
        raise ValueError(f"{task_id}: fallback record owner_at_routing equals fallback_reviewer")
    owner_family = override.get("owner_model_family")
    reviewer_family = override.get("reviewer_model_family")
    if (
        owner_family != model_family(owner_at_routing)
        or reviewer_family != model_family(override.get("fallback_reviewer"))
        or owner_family == reviewer_family
    ):
        raise ValueError(f"{task_id}: fallback record violates cross-family independence")
    pauses = override.get("codex_quota_pauses")
    if not isinstance(pauses, dict) or set(pauses) != {"codex", "codex2"}:
        raise ValueError(f"{task_id}: fallback record must document active quota pauses for both codex and codex2")
    for lane in ("codex", "codex2"):
        entry = pauses.get(lane)
        if not isinstance(entry, dict) or entry.get("kind") != "quota" or not str(entry.get("pause_key") or "").strip():
            raise ValueError(f"{task_id}: fallback record has invalid quota pause evidence for {lane}")


def verify_fallback_board(
    board: Any,
    manifest: dict[str, Any],
    state: dict[str, Any],
    source_ref: str,
    *,
    route_source_ref: str | None = None,
    require_routed: set[str] | None = None,
) -> dict[str, Any]:
    """Verify all 17 PR #3502 tasks preserve original specs while validating narrow fallback overrides."""
    tasks = previous.tasks_by_id(state)
    expected_ids = {task["id"] for task in manifest["tasks"]}
    conflicts = dispatcher.archived_conflicts(board, state, expected_ids)
    if conflicts:
        raise ValueError(f"Task IDs already archived; refusing to reuse: {', '.join(sorted(conflicts))}")

    original_routing_tasks: list[str] = []
    fallback_routed_tasks: list[dict[str, Any]] = []
    routed_ids: set[str] = set()

    for expected in manifest["tasks"]:
        task_id = expected["id"]
        actual = tasks.get(task_id)
        if actual is None:
            raise ValueError(f"Missing materialized task: {task_id}")

        # Verify every immutable original spec/provenance field from PR #3502 dispatcher.
        expected_fields = dispatcher.immutable_fields(manifest, expected, source_ref)
        for key, wanted in expected_fields.items():
            if key == "eligible_agents":
                continue
            if key in SUPERVISOR_EXTENSIBLE_LIST_FIELDS:
                actual_list = actual.get(key)
                if not isinstance(actual_list, list) or not set(wanted).issubset(set(actual_list)):
                    raise ValueError(f"Existing task {task_id} dropped original {key} entries")
                continue
            if actual.get(key) != wanted:
                raise ValueError(f"Existing task {task_id} has conflicting {key}")

        owner = actual.get("owner")
        reviewer = actual.get("reviewer")
        if owner not in dispatcher.ROLE_ELIGIBILITY["owner"]:
            raise ValueError(f"Existing task {task_id} has unsupported owner {owner!r}")
        if owner == reviewer:
            raise ValueError(f"Existing task {task_id} violates reviewer independence: owner equals reviewer ({owner})")

        override = actual.get("reviewer_fallback_routing")
        eligible = actual.get("eligible_agents")
        has_fallback_eligibility = eligible == fallback_eligible_agents()
        has_original_eligibility = eligible == dispatcher.ROLE_ELIGIBILITY

        if not has_original_eligibility and not has_fallback_eligibility:
            raise ValueError(f"Existing task {task_id} has unsupported eligible_agents override")

        if override is not None or has_fallback_eligibility or reviewer not in PRIMARY_REVIEWERS:
            if task_id not in FALLBACK_ALLOWED_SET:
                raise ValueError(f"Task {task_id} is outside the allowed narrow reviewer fallback scope")
            if expected["external_gate"] or actual.get("external_gate"):
                raise ValueError(f"External gate task {task_id} cannot use reviewer fallback routing")
            if not has_fallback_eligibility:
                raise ValueError(f"{task_id}: fallback override requires exact fallback eligible_agents")
            if override is None:
                raise ValueError(f"{task_id}: fallback eligibility/reviewer requires auditable reviewer_fallback_routing record")
            if reviewer not in FALLBACK_ELIGIBLE_REVIEWERS:
                raise ValueError(f"{task_id}: unsupported fallback reviewer {reviewer!r}")
            if model_family(owner) == model_family(reviewer):
                raise ValueError(
                    f"{task_id}: reviewer {reviewer} shares model family {model_family(owner)} with owner {owner}"
                )
            _validate_override_record(actual, override, source_ref, route_source_ref)
            if actual.get("status") == "review" and actual.get("candidate_sha") and isinstance(actual.get("candidate_review_handoff"), dict):
                expected_identity = _candidate_handoff_identity(actual)
                if expected_identity is None or actual["candidate_review_handoff"] != expected_identity:
                    raise ValueError(f"{task_id}: candidate_review_handoff does not match current candidate/reviewer identity")
            routed_ids.add(task_id)
            fallback_routed_tasks.append({
                "task_id": task_id,
                "status": actual.get("status"),
                "owner": owner,
                "reviewer": reviewer,
                "initial_reviewer": override["initial_reviewer"],
                "candidate_sha": actual.get("candidate_sha"),
                "ci_status": actual.get("ci_status"),
                "ci_sha": actual.get("ci_sha"),
                "pr_url": actual.get("pr_url"),
                "route_source_commit": override["route_source_commit"],
                "codex_quota_pause_keys": {
                    lane: override["codex_quota_pauses"][lane]["pause_key"]
                    for lane in ("codex", "codex2")
                },
            })
        else:
            if reviewer not in PRIMARY_REVIEWERS:
                raise ValueError(f"Existing task {task_id} has unsupported assignment")
            if model_family(owner) == model_family(reviewer):
                raise ValueError(f"Existing task {task_id} violates cross-family reviewer independence")
            original_routing_tasks.append(task_id)

    if require_routed:
        unknown = sorted(require_routed - FALLBACK_ALLOWED_SET)
        if unknown:
            raise ValueError(f"--require-routed includes tasks outside fallback scope: {', '.join(unknown)}")
        missing = sorted(require_routed - routed_ids)
        if missing:
            raise ValueError(f"Expected fallback routing not applied for: {', '.join(missing)}")

    return {
        "policy_id": POLICY_ID,
        "wave_id": dispatcher.WAVE_ID,
        "wave_source_commit": source_ref,
        "route_source_commit": route_source_ref,
        "verified_wave_tasks": len(manifest["tasks"]),
        "original_routing_tasks": original_routing_tasks,
        "fallback_routed_tasks": fallback_routed_tasks,
    }


def _default_reassign_message(
    task: dict[str, Any],
    old_reviewer: str,
    new_reviewer: str,
    route_source_ref: str,
) -> str:
    short_route = route_source_ref[:12]
    status = str(task.get("status") or "").lower()
    if status == "review":
        candidate_sha = str(task.get("candidate_sha") or "")
        ci_status = str(task.get("ci_status") or "unknown")
        pr_url = str(task.get("pr_url") or "")
        pr_note = f", PR {pr_url}" if pr_url else ""
        return (
            f"Cross-family reviewer fallback ({POLICY_ID}, route_source={short_route}): "
            f"Codex/Codex2 quota paused; reassigned reviewer {old_reviewer} -> {new_reviewer} "
            f"for locked candidate {candidate_sha[:12]} (CI {ci_status}{pr_note}). "
            "Original owner delivery, candidate SHA, and CI evidence preserved."
        )
    return (
        f"Cross-family reviewer fallback ({POLICY_ID}, route_source={short_route}): "
        f"Codex/Codex2 quota paused; widened reviewer eligibility to Codex/Codex2/Claude/Claude2 "
        f"and reassigned reviewer {old_reviewer} -> {new_reviewer}. "
        "Original task spec digest, source SHA, dependencies, and acceptance preserved."
    )


def apply_fallback_routing(
    board: Any,
    manifest: dict[str, Any],
    source_ref: str,
    route_source_ref: str,
    requests: list[FallbackRouteRequest],
    runtime_state: dict[str, Any],
    provider_capabilities: dict[str, Any] | None = None,
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Atomically apply narrow cross-family reviewer fallback routing via TaskBoardCommandExecutor."""
    if not requests:
        raise ValueError("At least one fallback route request is required")
    seen_ids: set[str] = set()
    for req in requests:
        if req.task_id in seen_ids:
            raise ValueError(f"Duplicate fallback route request for {req.task_id}")
        seen_ids.add(req.task_id)

    manifest_by_id = validate_allowlist_against_manifest(manifest)
    quota_evidence = verify_codex_quota_pauses(runtime_state, provider_capabilities, now=now)
    for req in requests:
        if req.target_reviewer not in FALLBACK_REVIEWERS:
            raise ValueError(
                f"{req.task_id}: fallback reviewer must be one of {', '.join(FALLBACK_REVIEWERS)}; got {req.target_reviewer!r}"
            )
        verify_fallback_reviewer_available(runtime_state, provider_capabilities, req.target_reviewer, now=now)

    def route_transaction(state: dict[str, Any], _args: list[str]) -> dict[str, Any]:
        if state.get("execution_mode") != "supervisor_managed_execution":
            raise ValueError("Canonical board must already use supervisor_managed_execution")

        # Validate entire 17-task wave integrity before mutating anything.
        verify_fallback_board(board, manifest, state, source_ref, route_source_ref=None)

        tasks = previous.tasks_by_id(state)
        spec_snapshots = {
            tid: {key: deepcopy(tasks[tid].get(key)) for key in PRESERVED_BOARD_SPEC_KEYS}
            for tid in manifest_by_id
        }
        untouched_snapshots = {
            tid: deepcopy(tasks[tid])
            for tid in manifest_by_id
            if tid not in seen_ids
        }
        candidate_snapshots = {
            req.task_id: {key: deepcopy(tasks[req.task_id].get(key)) for key in PRESERVED_CANDIDATE_KEYS}
            for req in requests
            if req.task_id in tasks
        }

        # Validate every request strictly against the live locked board BEFORE mutating any task.
        prepared: list[tuple[FallbackRouteRequest, dict[str, Any], str, str, str, bool]] = []
        for req in requests:
            if req.task_id not in FALLBACK_ALLOWED_SET:
                raise ValueError(
                    f"Task {req.task_id} is outside the allowed narrow reviewer fallback list: {', '.join(FALLBACK_ALLOWED_TASK_IDS)}"
                )
            task = tasks.get(req.task_id)
            if task is None:
                raise ValueError(f"Unknown wave task on board: {req.task_id}")
            if manifest_by_id[req.task_id].get("external_gate") or task.get("external_gate"):
                raise ValueError(f"External gate task {req.task_id} cannot use reviewer fallback routing")

            status = str(task.get("status") or "").strip().lower()
            if status not in OPEN_ROUTABLE_STATUSES:
                raise ValueError(
                    f"Task {req.task_id} status {status!r} is not open for reviewer fallback routing"
                )
            if task.get("reviewed_sha"):
                raise ValueError(f"Task {req.task_id} already has reviewed_sha; refusing fallback reroute")
            if task.get("merge_sha"):
                raise ValueError(f"Task {req.task_id} already has merge_sha; refusing fallback reroute")
            if task.get("acceptance_evidence"):
                raise ValueError(f"Task {req.task_id} already has acceptance_evidence; refusing fallback reroute")
            if task.get("acceptance_review_request"):
                raise ValueError(f"Task {req.task_id} already has acceptance_review_request; refusing fallback reroute")

            if status != req.expected_status.strip().lower():
                raise ValueError(
                    f"{req.task_id} status changed before fallback routing: expected {req.expected_status!r}, found {status!r}"
                )
            actual_owner = str(task.get("owner") or "").strip()
            actual_reviewer = str(task.get("reviewer") or "").strip()
            if actual_owner != req.expected_owner.strip():
                raise ValueError(
                    f"{req.task_id} owner changed before fallback routing: expected {req.expected_owner!r}, found {actual_owner!r}"
                )
            if actual_reviewer != req.expected_reviewer.strip():
                raise ValueError(
                    f"{req.task_id} reviewer changed before fallback routing: expected {req.expected_reviewer!r}, found {actual_reviewer!r}"
                )

            actual_sha = str(task.get("candidate_sha") or "").strip()
            expected_sha = req.expected_candidate_sha.strip()
            if status == "review":
                if not FULL_SHA_RE.fullmatch(actual_sha):
                    raise ValueError(f"{req.task_id} in review requires a locked full 40-char candidate_sha")
                if not expected_sha or expected_sha != actual_sha:
                    raise ValueError(
                        f"{req.task_id} candidate_sha changed before fallback routing: expected {expected_sha!r}, found {actual_sha!r}"
                    )
            else:
                if expected_sha != actual_sha:
                    raise ValueError(
                        f"{req.task_id} candidate_sha changed before fallback routing: expected {expected_sha!r}, found {actual_sha!r}"
                    )
            if req.expected_candidate_generation is not None:
                actual_gen = str(task.get("candidate_generation") or "").strip()
                if req.expected_candidate_generation.strip() != actual_gen:
                    raise ValueError(
                        f"{req.task_id} candidate_generation changed before fallback routing: "
                        f"expected {req.expected_candidate_generation!r}, found {actual_gen!r}"
                    )

            if actual_owner not in dispatcher.ROLE_ELIGIBILITY["owner"]:
                raise ValueError(f"{req.task_id}: unsupported owner {actual_owner!r}")
            if actual_owner == req.target_reviewer:
                raise ValueError(f"{req.task_id}: owner and fallback reviewer cannot be the same ({actual_owner})")
            if model_family(actual_owner) == model_family(req.target_reviewer):
                raise ValueError(
                    f"{req.task_id}: fallback reviewer {req.target_reviewer} must be cross-family from owner {actual_owner}"
                )

            existing_override = task.get("reviewer_fallback_routing")
            if existing_override is not None:
                initial_reviewer = str(existing_override.get("initial_reviewer") or "")
                if initial_reviewer not in PRIMARY_REVIEWERS:
                    raise ValueError(f"{req.task_id}: corrupted existing fallback initial_reviewer")
                if (
                    actual_reviewer == req.target_reviewer
                    and task.get("eligible_agents") == fallback_eligible_agents()
                    and existing_override.get("route_source_commit") == route_source_ref
                ):
                    raise ValueError(
                        f"{req.task_id} is already routed to fallback reviewer {req.target_reviewer} under {route_source_ref}"
                    )
            else:
                if actual_reviewer not in PRIMARY_REVIEWERS:
                    raise ValueError(
                        f"{req.task_id}: expected original Codex/Codex2 reviewer before initial fallback; found {actual_reviewer!r}"
                    )
                initial_reviewer = actual_reviewer

            pre_identity = _candidate_handoff_identity(task) if status == "review" else None
            pre_handoff_current = (
                pre_identity is not None
                and isinstance(task.get("candidate_review_handoff"), dict)
                and task["candidate_review_handoff"] == pre_identity
            )
            prepared.append((req, task, actual_owner, actual_reviewer, initial_reviewer, pre_handoff_current))

        routed_summary: list[dict[str, Any]] = []
        for req, task, actual_owner, actual_reviewer, initial_reviewer, pre_handoff_current in prepared:
            status = str(task.get("status") or "").strip().lower()
            message = (req.message or "").strip() or _default_reassign_message(
                task, actual_reviewer, req.target_reviewer, route_source_ref,
            )

            # Widen ONLY reviewer eligibility before invoking official board.command_reassign.
            task["eligible_agents"] = fallback_eligible_agents()

            env = {
                "AI_NAME": "Supervisor",
                "TASK_EXPECTED_OWNER": actual_owner,
                "TASK_EXPECTED_REVIEWER": actual_reviewer,
            }
            if status == "review":
                env["TASK_HANDOFF_FROM"] = actual_owner
                env["TASK_HANDOFF_TO"] = req.target_reviewer

            with previous.task_environment(env):
                board.command_reassign(state, [req.task_id, actual_owner, req.target_reviewer, message])

            if status == "review" and pre_handoff_current:
                # Preserve an already-current live owner review handoff for the exact same
                # owner/candidate_sha/candidate_branch/candidate_generation. Never resurrect
                # a previously invalidated (None/stale) handoff.
                task["candidate_review_handoff"] = {
                    **task["candidate_review_handoff"],
                    "reviewer": req.target_reviewer,
                }

            task["reviewer_fallback_routing"] = {
                "policy_id": POLICY_ID,
                "routed_by": ROUTE_SCRIPT_REF,
                "route_source_commit": route_source_ref,
                "wave_id": dispatcher.WAVE_ID,
                "wave_source_commit": source_ref,
                "task_spec_sha256": task["task_spec_sha256"],
                "initial_reviewer": initial_reviewer,
                "previous_reviewer": actual_reviewer,
                "fallback_reviewer": req.target_reviewer,
                "owner_at_routing": actual_owner,
                "owner_model_family": model_family(actual_owner),
                "reviewer_model_family": model_family(req.target_reviewer),
                "status_at_routing": status,
                "candidate_sha_at_routing": task.get("candidate_sha") or None,
                "candidate_generation_at_routing": task.get("candidate_generation") if status == "review" else None,
                "ci_sha_at_routing": task.get("ci_sha") if status == "review" else None,
                "ci_status_at_routing": task.get("ci_status") if status == "review" else None,
                "pr_url_at_routing": task.get("pr_url") if status == "review" else None,
                "added_eligible_reviewers": list(FALLBACK_REVIEWERS),
                "codex_quota_pauses": deepcopy(quota_evidence),
                "applied_at": task.get("last_update"),
            }

            routed_summary.append({
                "task_id": req.task_id,
                "status": task.get("status"),
                "owner": task.get("owner"),
                "previous_reviewer": actual_reviewer,
                "reviewer": task.get("reviewer"),
                "candidate_sha": task.get("candidate_sha"),
                "ci_status": task.get("ci_status"),
                "ci_sha": task.get("ci_sha"),
            })

        # Post-mutation transactional invariant checks before commit.
        for tid, expected_snapshot in spec_snapshots.items():
            for key, before_value in expected_snapshot.items():
                if tasks[tid].get(key) != before_value:
                    raise ValueError(f"Transaction invariant failed: {tid}.{key} was unexpectedly modified")
        for tid, before_task in untouched_snapshots.items():
            if tasks[tid] != before_task:
                raise ValueError(f"Transaction invariant failed: non-target task {tid} was unexpectedly modified")
        for tid, before_cand in candidate_snapshots.items():
            for key, before_value in before_cand.items():
                if tasks[tid].get(key) != before_value:
                    raise ValueError(f"Transaction invariant failed: candidate evidence {tid}.{key} was modified")

        verification = verify_fallback_board(
            board, manifest, state, source_ref, route_source_ref=route_source_ref, require_routed=seen_ids,
        )
        return {
            "policy_id": POLICY_ID,
            "wave_source_commit": source_ref,
            "route_source_commit": route_source_ref,
            "codex_quota_pauses": quota_evidence,
            "routed": routed_summary,
            "verified_wave_tasks": verification["verified_wave_tasks"],
        }

    runtime = board._command_runtime()
    commands = {**runtime.mutation_commands, "route-native-sip-reviewer-fallback": route_transaction}
    return board.TaskBoardCommandExecutor(replace(runtime, mutation_commands=commands)).execute_with_result(
        "route-native-sip-reviewer-fallback", [],
    )


def verify_board_readonly(
    board: Any,
    manifest: dict[str, Any],
    source_ref: str,
    *,
    route_source_ref: str | None = None,
    require_routed: set[str] | None = None,
) -> dict[str, Any]:
    runtime = board._command_runtime()
    readers = {
        **getattr(runtime, "read_only_commands", {}),
        "verify-native-sip-reviewer-fallback": lambda state, _args: verify_fallback_board(
            board,
            manifest,
            state,
            source_ref,
            route_source_ref=route_source_ref,
            require_routed=require_routed,
        ),
    }
    return board.TaskBoardCommandExecutor(replace(runtime, read_only_commands=readers)).execute_with_result(
        "verify-native-sip-reviewer-fallback", [],
    )


def _parse_route_requests(args: argparse.Namespace) -> list[FallbackRouteRequest]:
    if args.plan_json:
        raw = json.loads(Path(args.plan_json).expanduser().read_text(encoding="utf-8"))
        if not isinstance(raw, list) or not raw:
            raise ValueError("--plan-json must contain a nonempty JSON array of route requests")
        requests: list[FallbackRouteRequest] = []
        for item in raw:
            if not isinstance(item, dict):
                raise ValueError("Each entry in --plan-json must be a JSON object")
            for required in ("task_id", "reviewer", "expected_status", "expected_owner", "expected_reviewer"):
                if not isinstance(item.get(required), str) or not item[required].strip():
                    raise ValueError(f"--plan-json entry missing required string field: {required}")
            requests.append(
                FallbackRouteRequest(
                    task_id=item["task_id"].strip(),
                    target_reviewer=item["reviewer"].strip(),
                    expected_status=item["expected_status"].strip(),
                    expected_owner=item["expected_owner"].strip(),
                    expected_reviewer=item["expected_reviewer"].strip(),
                    expected_candidate_sha=str(item.get("expected_candidate_sha") or "").strip(),
                    expected_candidate_generation=(
                        str(item["expected_candidate_generation"]).strip()
                        if item.get("expected_candidate_generation") is not None
                        else None
                    ),
                    message=str(item["message"]).strip() if item.get("message") else None,
                )
            )
        return requests

    missing = [
        flag
        for flag, value in (
            ("--task", args.task),
            ("--reviewer", args.reviewer),
            ("--expected-status", args.expected_status),
            ("--expected-owner", args.expected_owner),
            ("--expected-reviewer", args.expected_reviewer),
        )
        if not value
    ]
    if missing:
        raise ValueError(f"--apply requires {', '.join(missing)} (or --plan-json)")
    return [
        FallbackRouteRequest(
            task_id=args.task.strip(),
            target_reviewer=args.reviewer.strip(),
            expected_status=args.expected_status.strip(),
            expected_owner=args.expected_owner.strip(),
            expected_reviewer=args.expected_reviewer.strip(),
            expected_candidate_sha=(args.expected_candidate_sha or "").strip(),
            expected_candidate_generation=(
                args.expected_candidate_generation.strip()
                if args.expected_candidate_generation is not None
                else None
            ),
            message=args.message.strip() if args.message else None,
        )
    ]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate original PR #3502 manifest and print narrow fallback contract without accessing the board (default)",
    )
    actions.add_argument(
        "--apply",
        action="store_true",
        help="Atomically apply narrow cross-family reviewer fallback routing via TaskBoardCommandExecutor",
    )
    actions.add_argument(
        "--verify",
        action="store_true",
        help="Read-only verification of all 17 PR #3502 task specs and any applied narrow fallback overrides",
    )
    parser.add_argument("--manifest", type=Path, default=REPO / dispatcher.MANIFEST_REF)
    parser.add_argument("--source-ref", help="Original merged PR #3502 wave commit SHA (required for --apply and --verify)")
    parser.add_argument("--route-source-ref", help="Merged fallback router commit SHA (required for --apply and --verify)")
    parser.add_argument("--status-root", type=Path, help="Canonical status root, defaults to the common Git worktree root")
    parser.add_argument("--runtime-state", type=Path, help="Override path to .orchestrator/state.json for quota pause verification")
    parser.add_argument("--provider-capabilities", type=Path, help="Override path to .orchestrator/provider_capabilities.json")
    parser.add_argument("--task", help="Allowlisted task ID to route in --apply mode")
    parser.add_argument("--reviewer", choices=FALLBACK_REVIEWERS, help="Cross-family fallback reviewer lane (Claude or Claude2)")
    parser.add_argument("--expected-status", help="Race-guard precondition: expected current task status")
    parser.add_argument("--expected-owner", help="Race-guard precondition: expected current task owner")
    parser.add_argument("--expected-reviewer", help="Race-guard precondition: expected current task reviewer")
    parser.add_argument("--expected-candidate-sha", default="", help="Race-guard precondition: expected current candidate SHA (required for review)")
    parser.add_argument("--expected-candidate-generation", help="Optional race-guard precondition: expected candidate_generation")
    parser.add_argument("--message", help="Optional custom board reassignment note")
    parser.add_argument("--plan-json", type=Path, help="JSON array of route requests for atomic multi-task --apply")
    parser.add_argument(
        "--require-routed",
        action="append",
        default=[],
        help="Repeatable task ID that --verify must confirm carries a valid narrow fallback override",
    )
    args = parser.parse_args(argv)

    manifest_path = args.manifest.expanduser().resolve()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    ordered = dispatcher.validate_manifest(manifest, REPO)
    validate_allowlist_against_manifest(manifest)

    if not (args.apply or args.verify):
        print(
            f"DRY RUN ({POLICY_ID}): validated {len(ordered)} original PR #{dispatcher.SOURCE_PR} tasks "
            f"({dispatcher.SOURCE_HEAD})"
        )
        print(f"Allowed open internal fallback tasks ({len(FALLBACK_ALLOWED_TASK_IDS)}): {', '.join(FALLBACK_ALLOWED_TASK_IDS)}")
        print(f"Primary reviewers: {', '.join(PRIMARY_REVIEWERS)} | Authorized cross-family fallback: {', '.join(FALLBACK_REVIEWERS)}")
        print(
            "Verify applied narrow overrides:\n"
            f"  python3 {ROUTE_SCRIPT_REF} --verify "
            "--source-ref <WAVE_SOURCE_SHA> --route-source-ref <MERGED_FALLBACK_SHA> --status-root <STATUS_ROOT>"
        )
        return 0

    if not args.source_ref or not args.route_source_ref:
        parser.error("--apply and --verify require both --source-ref and --route-source-ref")

    dispatcher.verify_source(REPO, manifest_path, manifest, args.source_ref)
    verify_route_source(REPO, args.route_source_ref)

    status_root = args.status_root.expanduser().resolve() if args.status_root else previous.default_status_root(REPO)
    board = dispatcher.load_board(status_root)

    if args.apply:
        requests = _parse_route_requests(args)
        runtime_state, capabilities = load_orchestrator_runtime(
            status_root,
            runtime_state_path=args.runtime_state.expanduser().resolve() if args.runtime_state else None,
            provider_capabilities_path=args.provider_capabilities.expanduser().resolve() if args.provider_capabilities else None,
        )
        result = apply_fallback_routing(
            board,
            manifest,
            args.source_ref,
            args.route_source_ref,
            requests,
            runtime_state,
            capabilities,
        )
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    report = verify_board_readonly(
        board,
        manifest,
        args.source_ref,
        route_source_ref=args.route_source_ref,
        require_routed=set(args.require_routed),
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, OSError, KeyError, json.JSONDecodeError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        raise SystemExit(1)
