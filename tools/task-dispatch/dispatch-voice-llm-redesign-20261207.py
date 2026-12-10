#!/usr/bin/env python3
"""Validate and atomically register the VOICE-LLM-REDESIGN-20261207 wave."""

from __future__ import annotations

import argparse
from dataclasses import replace
from hashlib import sha256
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import sys
from types import ModuleType
from typing import Any


REPO = Path(__file__).resolve().parents[2]
SCRIPT_REF = "tools/task-dispatch/dispatch-voice-llm-redesign-20261207.py"
MANIFEST_REF = "docs/03-runbooks/target-voice-customer-service-task-manifest.json"
EXECUTION_REF = "docs/03-runbooks/target-voice-customer-service-execution-tasks.md"
PREVIOUS_DISPATCHER = "tools/task-dispatch/dispatch-unattended-voice-booking-20260906.py"
WAVE_ID = "VOICE-LLM-REDESIGN-20261207"
BOOTSTRAP_TASK_ID = "VCS-REGISTER-001"
DESIGN_SOURCE_PR = 3623
DESIGN_SOURCE_SHA = "64a9a9c255e5bbb62f642638f5275581ad2cbc48"
DESIGN_SOURCE_MERGED_SHA = "4d9d98c68b2c35ae2487e30187b1e14ce87b4f30"
FORBIDDEN_RUNTIME_FIELDS = frozenset({"begin_after", "merge_after", "per_task_integration_branch"})
CANONICAL_BOARD_FILES = frozenset({
    "ai-status.json",
    "ai-activity-log.jsonl",
    "ai-task-archive.json",
    "ai-task-archive.jsonl",
    "current-work.md",
})
ALL_LANES = ["Claude", "Claude2", "Gemini", "Gemini2", "Codex", "Codex2", "Pi"]
ROLE_ELIGIBILITY = {"owner": list(ALL_LANES), "reviewer": list(ALL_LANES)}

# Initial lane pairings for the 32 tasks registered by this adapter.
# Every pair keeps owner != reviewer and balances active lanes while allowing
# supervisor reassignment/helper_claim across all eligible lanes.
DEFAULT_LANE_ASSIGNMENTS: dict[str, tuple[str, str]] = {
    "VCS-CONTRACT-001": ("Gemini", "Claude2"),
    "VCS-READINESS-001": ("Claude", "Claude2"),
    "VCS-EVAL-001": ("Claude2", "Claude"),
    "VCS-STATE-001": ("Claude", "Claude2"),
    "VCS-AUTH-001": ("Claude2", "Claude"),
    "VCS-CONFIRM-001": ("Claude", "Claude2"),
    "VCS-ORDERCORE-001": ("Claude2", "Claude"),
    "VCS-BOOK-001": ("Claude", "Claude2"),
    "VCS-QUERY-001": ("Claude2", "Claude"),
    "VCS-CHANGE-001": ("Claude", "Claude2"),
    "VCS-CASE-001": ("Claude2", "Claude"),
    "VCS-REFUND-001": ("Claude", "Claude2"),
    "VCS-HANDOFF-001": ("Claude2", "Claude"),
    "VCS-CALLBACK-001": ("Claude", "Claude2"),
    "VCS-OPENAI-001": ("Claude2", "Claude"),
    "VCS-GEMINI-001": ("Claude", "Claude2"),
    "VCS-TRANSPORT-001": ("Claude2", "Claude"),
    "VCS-AUDIO-001": ("Claude", "Claude2"),
    "VCS-GEO-001": ("Claude2", "Claude"),
    "VCS-LANGUAGE-001": ("Claude", "Claude2"),
    "VCS-RAG-001": ("Claude2", "Claude"),
    "VCS-PBX-001": ("Claude", "Claude2"),
    "VCS-RECORDING-001": ("Claude2", "Claude"),
    "VCS-UI-001": ("Claude", "Claude2"),
    "VCS-COMPOSE-001": ("Claude2", "Claude"),
    "VCS-CLEANUP-001": ("Claude", "Claude2"),
    "VCS-DBQA-001": ("Claude2", "Claude"),
    "VCS-INTEGRATION-001": ("Claude", "Claude2"),
    "VCS-JOURNEYQA-001": ("Claude2", "Claude"),
    "VCS-TELEPHONY-001": ("Claude", "Claude2"),
    "VCS-LANGGEOQA-001": ("Claude2", "Claude"),
    "VCS-RELEASE-001": ("Claude", "Claude2"),
}

RUNTIME_SPEC_FIELDS = (
    "title",
    "depends_on",
    "write_scopes",
    "artifacts",
    "acceptance",
    "required_acceptance",
    "task_class",
    "mutates_canonical",
    "priority",
    "external_gate",
    "task_spec_ref",
)


def load_module(name: str, path: Path) -> ModuleType:
    """Dynamically load a Python module from an explicit file path."""
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None or not path.is_file():
        raise ValueError(f"Cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


previous = load_module("_uv_exec_20260906_for_vcs", REPO / PREVIOUS_DISPATCHER)
git = previous.git
safe_file = previous.safe_file
string_list = previous.string_list


def _validate_relative_path(task_id: str, field_name: str, relative: str) -> None:
    path = PurePosixPath(relative)
    normalized = path.as_posix()
    if (
        path.is_absolute()
        or not path.parts
        or ".." in path.parts
        or relative not in {normalized, normalized + "/"}
        or re.search(r"[\\\x00\r\n]", relative)
    ):
        raise ValueError(f"{task_id}: invalid {field_name} path {relative!r}")
    if normalized in CANONICAL_BOARD_FILES:
        raise ValueError(f"{task_id}: cannot write canonical board state via {field_name}: {relative!r}")


def _scopes_overlap(left: str, right: str) -> bool:
    left_norm = left.rstrip("/")
    right_norm = right.rstrip("/")
    if left_norm == right_norm:
        return True
    if left.endswith("/") and right_norm.startswith(left_norm + "/"):
        return True
    if right.endswith("/") and left_norm.startswith(right_norm + "/"):
        return True
    return False


def validate_manifest(
    manifest: dict[str, Any],
    repo: Path,
    assignments: dict[str, tuple[str, str]] | None = None,
) -> list[dict[str, Any]]:
    """Validate manifest structure, DAG dependencies, and parallel write_scope isolation."""
    if not isinstance(manifest, dict) or manifest.get("wave_id") != WAVE_ID:
        raise ValueError(f"Expected wave_id {WAVE_ID}")
    if manifest.get("design_source_pr") != DESIGN_SOURCE_PR or manifest.get("design_source_sha") != DESIGN_SOURCE_SHA:
        raise ValueError(f"Expected design source PR #{DESIGN_SOURCE_PR} SHA {DESIGN_SOURCE_SHA}")
    if manifest.get("execution_ref") != EXECUTION_REF:
        raise ValueError(f"Expected execution_ref {EXECUTION_REF}")

    execution_doc = safe_file(repo, EXECUTION_REF).read_text(encoding="utf-8")
    anchors = {
        heading.lower()
        for heading in re.findall(r"^#{1,6} +(VCS-[A-Z]+-\d{3})\s*$", execution_doc, re.MULTILINE)
    }

    tasks = manifest.get("tasks")
    if not isinstance(tasks, list) or not tasks:
        raise ValueError("Manifest requires a nonempty tasks array")

    lane_map = assignments if assignments is not None else DEFAULT_LANE_ASSIGNMENTS
    by_id: dict[str, dict[str, Any]] = {}
    for task in tasks:
        if not isinstance(task, dict):
            raise ValueError("Manifest task entry must be an object")
        task_id = str(task.get("id", ""))
        if not re.fullmatch(r"VCS-[A-Z]+-\d{3}", task_id):
            raise ValueError(f"Invalid VCS task id: {task_id!r}")
        if task_id in by_id:
            raise ValueError(f"Duplicate task id: {task_id}")
        by_id[task_id] = task

        for key in ("title", "work_package", "priority", "owner_role", "reviewer_role", "task_spec_ref"):
            if not isinstance(task.get(key), str) or not task[key].strip():
                raise ValueError(f"{task_id}: missing {key}")

        expected_ref = f"{EXECUTION_REF}#{task_id.lower()}"
        if task["task_spec_ref"] != expected_ref or task_id.lower() not in anchors:
            raise ValueError(f"{task_id}: task_spec_ref must match heading in {EXECUTION_REF}")

        if task.get("task_class") not in {"implementation", "verification", "documentation", "release"}:
            raise ValueError(f"{task_id}: unsupported task_class")
        for key in ("external_gate", "mutates_canonical"):
            if not isinstance(task.get(key), bool):
                raise ValueError(f"{task_id}: {key} must be boolean")
        if task["task_class"] == "documentation" and not task["mutates_canonical"]:
            raise ValueError(f"{task_id}: documentation task must set mutates_canonical=true")

        string_list(task, "depends_on")
        for key in ("artifacts", "acceptance", "required_acceptance", "test_commands", "deliverables"):
            string_list(task, key, nonempty=True)

        write_scopes = string_list(task, "write_scopes", nonempty=task["mutates_canonical"])
        if not task["mutates_canonical"] and write_scopes:
            raise ValueError(f"{task_id}: non-canonical verification task must have empty write_scopes")
        for path_str in write_scopes:
            _validate_relative_path(task_id, "write_scopes", path_str)
        for path_str in task["artifacts"]:
            _validate_relative_path(task_id, "artifacts", path_str)

        wanted_status = "blocked" if task["external_gate"] else "backlog"
        if task.get("initial_status") != wanted_status:
            raise ValueError(f"{task_id}: initial_status must be {wanted_status}")
        if task["external_gate"]:
            gate_reason = task.get("gate_reason")
            if not isinstance(gate_reason, str) or not gate_reason.strip():
                raise ValueError(f"{task_id}: concrete external gate_reason required")

        if task_id != BOOTSTRAP_TASK_ID:
            pair = lane_map.get(task_id)
            if not pair or len(pair) != 2:
                raise ValueError(f"{task_id}: missing concrete owner/reviewer lane mapping")
            owner, reviewer = pair
            if owner not in ROLE_ELIGIBILITY["owner"] or reviewer not in ROLE_ELIGIBILITY["reviewer"]:
                raise ValueError(f"{task_id}: lane assignment outside eligible agents")
            if owner == reviewer:
                raise ValueError(f"{task_id}: owner and reviewer must be distinct")

    if BOOTSTRAP_TASK_ID not in by_id:
        raise ValueError(f"Manifest must include bootstrap task {BOOTSTRAP_TASK_ID}")

    visiting: set[str] = set()
    visited: set[str] = set()
    ordered: list[dict[str, Any]] = []

    def visit(tid: str) -> None:
        if tid in visiting:
            raise ValueError(f"Dependency cycle at {tid}")
        if tid in visited:
            return
        entry = by_id.get(tid)
        if entry is None:
            raise ValueError(f"Missing in-wave dependency: {tid}")
        visiting.add(tid)
        for dep in entry["depends_on"]:
            visit(dep)
        visiting.remove(tid)
        visited.add(tid)
        ordered.append(entry)

    for tid in by_id:
        visit(tid)

    ancestors: dict[str, set[str]] = {}
    for entry in ordered:
        tid = entry["id"]
        anc: set[str] = set()
        for dep in entry["depends_on"]:
            anc.add(dep)
            anc.update(ancestors[dep])
        ancestors[tid] = anc

    task_ids = [entry["id"] for entry in ordered]
    for i, left_id in enumerate(task_ids):
        left_scopes = by_id[left_id]["write_scopes"]
        if not left_scopes:
            continue
        for right_id in task_ids[i + 1 :]:
            if left_id in ancestors[right_id] or right_id in ancestors[left_id]:
                continue
            for left_scope in left_scopes:
                for right_scope in by_id[right_id]["write_scopes"]:
                    if _scopes_overlap(left_scope, right_scope):
                        raise ValueError(
                            f"Parallel write_scope conflict between {left_id} ({left_scope}) "
                            f"and {right_id} ({right_scope})"
                        )

    return ordered


def verify_source(repo: Path, manifest_path: Path, source: str) -> None:
    """Verify source commit SHA is merged into live origin/dev and matches local canonical files."""
    if not re.fullmatch(r"[0-9a-f]{40}", source):
        raise ValueError("--source-ref must be the full merged commit SHA")
    git(repo, "cat-file", "-e", f"{source}^{{commit}}")
    git(repo, "cat-file", "-e", f"{DESIGN_SOURCE_MERGED_SHA}^{{commit}}")

    remote_lines = git(repo, "ls-remote", "--exit-code", "origin", "refs/heads/dev").splitlines()
    advertised = remote_lines[0].split()[0] if len(remote_lines) == 1 else ""
    tracked = git(repo, "rev-parse", "--verify", "refs/remotes/origin/dev")
    if tracked != advertised:
        raise ValueError("origin/dev is stale; fetch origin dev and retry")
    try:
        git(repo, "merge-base", "--is-ancestor", source, tracked)
    except ValueError as exc:
        raise ValueError(f"Task source {source} has not merged into origin/dev") from exc
    try:
        git(repo, "merge-base", "--is-ancestor", DESIGN_SOURCE_MERGED_SHA, tracked)
    except ValueError as exc:
        raise ValueError(
            f"Design source merged commit {DESIGN_SOURCE_MERGED_SHA} (PR #{DESIGN_SOURCE_PR}) is not an ancestor of origin/dev"
        ) from exc

    if manifest_path != (repo / MANIFEST_REF).resolve():
        raise ValueError(f"Registration requires the canonical manifest at {MANIFEST_REF}")
    for relative in (SCRIPT_REF, MANIFEST_REF, EXECUTION_REF, PREVIOUS_DISPATCHER):
        local_blob = git(repo, "hash-object", "--", str(safe_file(repo, relative)))
        if local_blob != git(repo, "rev-parse", "--verify", f"{source}:{relative}"):
            raise ValueError(f"Local source blob differs from merged commit {source}: {relative}")


def immutable_fields(manifest: dict[str, Any], task: dict[str, Any], source: str) -> dict[str, Any]:
    """Compute canonical runtime metadata and spec SHA-256 for a wave task."""
    provenance = {
        "wave_id": manifest["wave_id"],
        "design_source_pr": manifest["design_source_pr"],
        "design_source_sha": manifest["design_source_sha"],
        "execution_ref": manifest["execution_ref"],
    }
    digest_payload = {**provenance, "task": task}
    digest = sha256(
        json.dumps(digest_payload, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    return {
        **{key: task[key] for key in RUNTIME_SPEC_FIELDS},
        **provenance,
        "phase": WAVE_ID,
        "planning_ref": EXECUTION_REF,
        "eligible_agents": ROLE_ELIGIBILITY,
        "registered_by": SCRIPT_REF,
        "task_spec_sha256": digest,
        "source_commit": source,
    }


def archived_conflicts(board: Any, state: dict[str, Any], task_ids: set[str]) -> set[str]:
    """Return any wave task IDs that already exist in canonical archives."""
    found = task_ids.intersection(state.get("archived_task_ids") or [])
    legacy_archive = board.ROOT / "ai-task-archive.json"
    if legacy_archive.is_file():
        records = json.loads(legacy_archive.read_text(encoding="utf-8")).get("tasks", [])
        found.update(task_ids.intersection(record["id"] for record in records if isinstance(record, dict) and "id" in record))
    if board.TASK_ARCHIVE_FILE.is_file():
        with board.TASK_ARCHIVE_FILE.open(encoding="utf-8") as archive:
            for line in archive:
                if line.strip():
                    record = json.loads(line)
                    if isinstance(record, dict) and "id" in record and record["id"] in task_ids:
                        found.add(record["id"])
    return found


def verify_materialized(
    board: Any,
    manifest: dict[str, Any],
    state: dict[str, Any],
    source: str,
    *,
    require_all: bool = True,
) -> list[str]:
    """Verify bootstrap and all registered wave tasks without mutating lifecycle state."""
    tasks = previous.tasks_by_id(state)
    wave_tasks = [task for task in manifest["tasks"] if task["id"] != BOOTSTRAP_TASK_ID]
    expected_ids = {task["id"] for task in wave_tasks}
    conflicts = archived_conflicts(board, state, expected_ids)
    if conflicts:
        raise ValueError(f"Task IDs already archived; refusing to reuse: {', '.join(sorted(conflicts))}")

    if require_all and BOOTSTRAP_TASK_ID not in tasks:
        raise ValueError(f"Bootstrap task {BOOTSTRAP_TASK_ID} is missing from task board")

    existing: list[str] = []
    for expected in wave_tasks:
        task_id = expected["id"]
        actual = tasks.get(task_id)
        if actual is None:
            if require_all:
                raise ValueError(f"Missing materialized task: {task_id}")
            continue
        for key in FORBIDDEN_RUNTIME_FIELDS:
            if key in actual:
                raise ValueError(f"Task {task_id} contains forbidden runtime field {key}")
        for key, value in immutable_fields(manifest, expected, source).items():
            if actual.get(key) != value:
                raise ValueError(f"Existing task {task_id} has conflicting {key}")
        owner = actual.get("owner")
        reviewer = actual.get("reviewer")
        if owner not in ROLE_ELIGIBILITY["owner"] or reviewer not in ROLE_ELIGIBILITY["reviewer"] or owner == reviewer:
            raise ValueError(f"Existing task {task_id} has unsupported assignment")
        existing.append(task_id)
    return existing


def apply_wave(
    board: Any,
    manifest: dict[str, Any],
    ordered: list[dict[str, Any]],
    source: str,
    assignments: dict[str, tuple[str, str]] | None = None,
) -> dict[str, list[str]]:
    """Atomically register all remaining wave tasks in one TaskBoardCommandExecutor transaction."""
    if str(os.environ.get("ORCH_DISPATCH") or "").strip():
        raise ValueError("Refusing --apply inside an ORCH_DISPATCH worker environment")

    lane_map = assignments if assignments is not None else DEFAULT_LANE_ASSIGNMENTS

    def register(state: dict[str, Any], _args: list[str]) -> dict[str, list[str]]:
        if state.get("execution_mode") != "supervisor_managed_execution":
            raise ValueError("Canonical board must already use supervisor_managed_execution")
        tasks = previous.tasks_by_id(state)
        if BOOTSTRAP_TASK_ID not in tasks:
            raise ValueError(f"Bootstrap task {BOOTSTRAP_TASK_ID} must be registered before applying the wave")

        preserved = verify_materialized(board, manifest, state, source, require_all=False)
        created: list[str] = []
        for task in ordered:
            task_id = task["id"]
            if task_id == BOOTSTRAP_TASK_ID or task_id in preserved:
                continue
            owner, reviewer = lane_map[task_id]
            metadata = immutable_fields(manifest, task, source)
            metadata["status"] = task["initial_status"]
            metadata["next"] = f"Read {metadata['task_spec_ref']} and run the specified checks."
            if task["external_gate"]:
                metadata.update(
                    gate_reason=task["gate_reason"],
                    waiting_for=owner,
                    next=task["gate_reason"],
                )
            with previous.task_environment({
                "AI_NAME": "Supervisor",
                "TASK_METADATA_JSON": json.dumps(metadata, ensure_ascii=False),
            }):
                board.command_assign(state, [task_id, owner, reviewer, task["title"]])
            created.append(task_id)

        verify_materialized(board, manifest, state, source, require_all=True)
        return {"created": created, "preserved": preserved}

    runtime = board._command_runtime()
    commands = {**runtime.mutation_commands, "register-voice-llm-redesign-wave": register}
    return board.TaskBoardCommandExecutor(replace(runtime, mutation_commands=commands)).execute_with_result(
        "register-voice-llm-redesign-wave", [],
    )


def load_board(status_root: Path) -> ModuleType:
    """Load the active supervisor ai_status module bound strictly to status_root."""
    if not (status_root / "ai-status.json").is_file():
        raise ValueError(f"Existing canonical ai-status.json required at {status_root}")
    script = status_root / ".artifacts/releases/active/tools/development-orchestrator/bin/ai_status.py"
    if not script.is_file():
        raise ValueError(f"Active supervisor task-board runtime is unavailable: {script}")
    with previous.task_environment({"AI_STATUS_ROOT": str(status_root), "ORCH_STATUS_ROOT": str(status_root)}):
        module = load_module("_vcs_redesign_board", script)
    if module.STATUS_FILE != status_root / "ai-status.json":
        raise ValueError("Active task-board runtime resolved a different status root")
    return module


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_mutually_exclusive_group()
    actions.add_argument("--dry-run", action="store_true", help="Validate the manifest without accessing the board (default)")
    actions.add_argument("--apply", action="store_true", help="Atomically register the reviewed wave on the canonical board")
    actions.add_argument("--verify", action="store_true", help="Read back registered specifications and source SHA")
    parser.add_argument("--manifest", type=Path, default=REPO / MANIFEST_REF)
    parser.add_argument("--source-ref", help="Full merged commit SHA, required for --apply and --verify")
    parser.add_argument("--status-root", type=Path, help="Canonical status root, defaults to the common Git worktree root")
    args = parser.parse_args(argv)
    if (args.apply or args.verify) and not args.source_ref:
        parser.error("--apply and --verify require --source-ref with the same full merged commit SHA")

    manifest_path = args.manifest.expanduser().resolve()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    ordered = validate_manifest(manifest, REPO)

    if not (args.apply or args.verify):
        print(f"DRY RUN: {len(ordered)} tasks for {WAVE_ID} (design PR #{DESIGN_SOURCE_PR} @ {DESIGN_SOURCE_SHA})")
        for task in ordered:
            deps = ",".join(task["depends_on"]) or "<root>"
            if task["id"] == BOOTSTRAP_TASK_ID:
                lane_info = "<bootstrap>"
            else:
                owner, reviewer = DEFAULT_LANE_ASSIGNMENTS[task["id"]]
                lane_info = f"{owner} -> {reviewer}"
            print(f"{task['id']} {lane_info} {task['initial_status']} deps={deps}")
        return 0

    verify_source(REPO, manifest_path, args.source_ref)
    status_root = args.status_root.expanduser().resolve() if args.status_root else previous.default_status_root(REPO)
    board = load_board(status_root)
    if args.apply:
        result = apply_wave(board, manifest, ordered, args.source_ref)
        print(json.dumps(result, ensure_ascii=False))
    runtime = board._command_runtime()
    persisted = verify_materialized(board, manifest, runtime.load_state(), args.source_ref, require_all=True)
    print(f"Verified {len(persisted)} materialized tasks (excluding bootstrap {BOOTSTRAP_TASK_ID}) and source SHA {args.source_ref}.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, OSError, KeyError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        raise SystemExit(1)
