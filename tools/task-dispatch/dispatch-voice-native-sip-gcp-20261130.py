#!/usr/bin/env python3
"""Validate and atomically register the PR #3502 execution wave."""

from __future__ import annotations

import argparse
from dataclasses import replace
from hashlib import sha256
import importlib.util
import json
from pathlib import Path, PurePosixPath
import re
import sys
from types import ModuleType
from typing import Any


REPO = Path(__file__).resolve().parents[2]
SCRIPT_REF = "tools/task-dispatch/dispatch-voice-native-sip-gcp-20261130.py"
MANIFEST_REF = "tools/task-dispatch/manifests/voice-native-sip-gcp-20261130.json"
PREVIOUS_DISPATCHER = "tools/task-dispatch/dispatch-unattended-voice-booking-20260906.py"
EXECUTION_REF = "docs/03-runbooks/voice-native-sip-gcp-execution-tasks-20261130.md"
WAVE_ID = "UV-NATIVE-SIP-GCP-20261130"
SOURCE_PR = 3502
SOURCE_HEAD = "abcf338b646fece884647c396a51e9271786ce1e"
SOURCE_REFS = frozenset({
    "docs/02-architecture/voice-native-sip-gcp-architecture-20261130.md",
    "docs/02-architecture/voice-rag-and-dialogue-governance-20261130.md",
    "docs/03-runbooks/voice-native-sip-gcp-implementation-plan-20261130.md",
    "docs/03-runbooks/voice-sip-trunk-gcp-provisioning-runbook-20261130.md",
    "docs/04-uat/voice-native-sip-gcp-architecture-review-20261130.md",
})
SOURCE_FIELDS = ("wave_id", "source_pr", "source_head", "source_refs", "execution_ref")
TASK_FIELDS = (
    "title", "summary_zh", "depends_on", "artifacts", "acceptance", "aligns_with",
    "workstream", "external_gate", "required_acceptance", "task_class",
    "mutates_canonical", "priority", "test_commands", "write_scopes", "prompt_zh",
)


def load_module(name: str, path: Path) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None or not path.is_file():
        raise ValueError(f"Cannot load {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


# Reuse the previous wave's generic helpers. Its coverage contract and
# registration logic remain scoped to the original UV-EXEC wave.
previous = load_module("_uv_exec_20260906", REPO / PREVIOUS_DISPATCHER)
git = previous.git
safe_file = previous.safe_file
string_list = previous.string_list
ROLE_ELIGIBILITY = {"owner": previous.INITIAL_OWNERS, "reviewer": previous.INITIAL_REVIEWERS}


def task_spec_ref(task: dict[str, Any]) -> str:
    return task.get("task_spec_ref", f"{EXECUTION_REF}#{task['id'].lower()}")


def validate_manifest(manifest: dict[str, Any], repo: Path) -> list[dict[str, Any]]:
    if not isinstance(manifest, dict) or manifest.get("wave_id") != WAVE_ID:
        raise ValueError(f"Expected wave_id {WAVE_ID}")
    if manifest.get("source_pr") != SOURCE_PR or manifest.get("source_head") != SOURCE_HEAD:
        raise ValueError(f"Expected the reviewed PR #{SOURCE_PR} head {SOURCE_HEAD}")
    if set(string_list(manifest, "source_refs", nonempty=True)) != SOURCE_REFS:
        raise ValueError(f"Expected all five reviewed PR #{SOURCE_PR} document paths")
    if manifest.get("execution_ref") != EXECUTION_REF:
        raise ValueError(f"Expected execution_ref {EXECUTION_REF}")
    execution_doc = safe_file(repo, EXECUTION_REF).read_text(encoding="utf-8")
    anchors = {heading.lower() for heading in re.findall(r"^#{1,6} +(UV-[A-Z-]+-\d{3})\s*$", execution_doc, re.MULTILINE)}
    tasks = manifest.get("tasks")
    if not isinstance(tasks, list) or not tasks:
        raise ValueError("Manifest requires a nonempty tasks array")

    by_id: dict[str, dict[str, Any]] = {}
    for task in tasks:
        if not isinstance(task, dict) or not re.fullmatch(r"UV-(?!EXEC-)[A-Z]+(?:-[A-Z]+)*-\d{3}", str(task.get("id", ""))):
            raise ValueError("Every task requires a new UV workstream id")
        task_id = task["id"]
        if task_id in by_id:
            raise ValueError(f"Duplicate task id: {task_id}")
        by_id[task_id] = task
        for key in ("title", "summary_zh", "workstream", "priority", "prompt_zh"):
            if not isinstance(task.get(key), str) or not task[key].strip():
                raise ValueError(f"{task_id}: missing {key}")
        if any(task.get(role) not in allowed for role, allowed in ROLE_ELIGIBILITY.items()):
            raise ValueError(f"{task_id}: initial Claude/Gemini owner and Codex reviewer required")
        if task.get("eligible_agents", ROLE_ELIGIBILITY) != ROLE_ELIGIBILITY:
            raise ValueError(f"{task_id}: eligible_agents must match the wave lanes")
        for key in ("depends_on", "aligns_with"):
            string_list(task, key)
        if any(not re.fullmatch(r"UV-EXEC-0(?:0[1-9]|[12][0-9]|3[0-2])", item) for item in task["aligns_with"]):
            raise ValueError(f"{task_id}: aligns_with must reference the original UV-EXEC wave")
        for key in ("artifacts", "acceptance", "test_commands", "write_scopes", "required_acceptance"):
            string_list(task, key, nonempty=True)
        for key in ("external_gate", "mutates_canonical"):
            if not isinstance(task.get(key), bool):
                raise ValueError(f"{task_id}: {key} must be boolean")
        if task.get("task_class") not in {"implementation", "verification", "documentation", "release"}:
            raise ValueError(f"{task_id}: unsupported task_class")
        if task["task_class"] == "documentation" and not task["mutates_canonical"]:
            raise ValueError(f"{task_id}: documentation task must use the candidate lifecycle")
        wanted_status = "blocked" if task["external_gate"] else "backlog"
        if task.get("initial_status") != wanted_status:
            raise ValueError(f"{task_id}: initial_status must be {wanted_status}")
        if task["external_gate"] and (not isinstance(task.get("gate_reason"), str) or not task["gate_reason"].strip()):
            raise ValueError(f"{task_id}: concrete external gate_reason required")
        if task.get("waiting_for", task["owner"]) not in previous.ELIGIBLE_AGENTS:
            raise ValueError(f"{task_id}: waiting_for must name an eligible worker")
        validate_paths(task, anchors)

    visiting: set[str] = set()
    visited: set[str] = set()
    ordered: list[dict[str, Any]] = []

    def visit(task_id: str) -> None:
        if task_id in visiting:
            raise ValueError(f"Dependency cycle at {task_id}")
        if task_id in visited:
            return
        task = by_id.get(task_id)
        if task is None:
            raise ValueError(f"Missing in-wave dependency: {task_id}")
        visiting.add(task_id)
        for dependency in task["depends_on"]:
            visit(dependency)
        visiting.remove(task_id)
        visited.add(task_id)
        ordered.append(task)

    for task_id in by_id:
        visit(task_id)
    return ordered


def validate_paths(task: dict[str, Any], anchors: set[str]) -> None:
    task_id = task["id"]
    reference = task_spec_ref(task)
    if not isinstance(reference, str) or reference != f"{EXECUTION_REF}#{task_id.lower()}" or task_id.lower() not in anchors:
        raise ValueError(f"{task_id}: task_spec_ref requires a matching heading in {EXECUTION_REF}")
    for relative in task["write_scopes"]:
        path = PurePosixPath(relative)
        normalized = path.as_posix()
        if (
            path.is_absolute() or not path.parts or ".." in path.parts
            or relative not in {normalized, normalized + "/"}
            or re.search(r"[\\\x00\r\n]", relative)
        ):
            raise ValueError(f"{task_id}: invalid write scope {relative!r}")
        if normalized in {"ai-status.json", "ai-activity-log.jsonl", "ai-task-archive.json", "ai-task-archive.jsonl", "current-work.md"}:
            raise ValueError(f"{task_id}: cannot write canonical board state via task artifacts")


def verify_source(repo: Path, manifest_path: Path, manifest: dict[str, Any], source: str) -> None:
    if not re.fullmatch(r"[0-9a-f]{40}", source):
        raise ValueError("--source-ref must be the full merged commit SHA")
    git(repo, "cat-file", "-e", f"{source}^{{commit}}")
    remote_lines = git(repo, "ls-remote", "--exit-code", "origin", "refs/heads/dev").splitlines()
    advertised = remote_lines[0].split()[0] if len(remote_lines) == 1 else ""
    tracked = git(repo, "rev-parse", "--verify", "refs/remotes/origin/dev")
    if tracked != advertised:
        raise ValueError("origin/dev is stale; fetch origin dev and retry")
    try:
        git(repo, "merge-base", "--is-ancestor", source, tracked)
    except ValueError as exc:
        raise ValueError(f"Task source {source} has not merged into origin/dev") from exc
    if manifest_path != (repo / MANIFEST_REF).resolve():
        raise ValueError(f"Registration requires the canonical manifest at {MANIFEST_REF}")
    for relative in (SCRIPT_REF, MANIFEST_REF, PREVIOUS_DISPATCHER, EXECUTION_REF):
        local_blob = git(repo, "hash-object", "--", str(safe_file(repo, relative)))
        if local_blob != git(repo, "rev-parse", "--verify", f"{source}:{relative}"):
            raise ValueError(f"Local source blob differs from merged commit {source}: {relative}")
    try:
        git(repo, "cat-file", "-e", f"{manifest['source_head']}^{{commit}}")
    except ValueError as exc:
        raise ValueError(f"Reviewed PR #{SOURCE_PR} head is unavailable locally; fetch it before retrying") from exc
    for relative in manifest["source_refs"]:
        reviewed_blob = git(repo, "rev-parse", "--verify", f"{manifest['source_head']}:{relative}")
        try:
            tracked_blob = git(repo, "rev-parse", "--verify", f"{tracked}:{relative}")
        except ValueError as exc:
            raise ValueError(f"Reviewed PR #{SOURCE_PR} document is missing on origin/dev: {relative}") from exc
        if tracked_blob != reviewed_blob:
            raise ValueError(f"origin/dev differs from reviewed PR #{SOURCE_PR} document: {relative}")


def immutable_fields(manifest: dict[str, Any], task: dict[str, Any], source: str) -> dict[str, Any]:
    provenance = {key: manifest[key] for key in SOURCE_FIELDS}
    contract = {**provenance, "task": task}
    digest = sha256(json.dumps(contract, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
    return {
        **{key: task[key] for key in TASK_FIELDS},
        **provenance,
        "phase": WAVE_ID,
        "planning_ref": EXECUTION_REF,
        "task_spec_ref": task_spec_ref(task),
        "eligible_agents": ROLE_ELIGIBILITY,
        "registered_by": SCRIPT_REF,
        "task_spec_sha256": digest,
        "source_commit": source,
    }


def archived_conflicts(board: Any, state: dict[str, Any], task_ids: set[str]) -> set[str]:
    found = task_ids.intersection(state.get("archived_task_ids") or [])
    legacy_archive = board.ROOT / "ai-task-archive.json"
    if legacy_archive.is_file():
        records = json.loads(legacy_archive.read_text(encoding="utf-8"))["tasks"]
        found.update(task_ids.intersection(record["id"] for record in records))
    if board.TASK_ARCHIVE_FILE.is_file():
        with board.TASK_ARCHIVE_FILE.open(encoding="utf-8") as archive:
            found.update(task_ids.intersection(json.loads(line)["id"] for line in archive if line.strip()))
    return found


def verify_materialized(
    board: Any, manifest: dict[str, Any], state: dict[str, Any], source: str, *, require_all: bool = True,
) -> list[str]:
    tasks = previous.tasks_by_id(state)
    expected_ids = {task["id"] for task in manifest["tasks"]}
    conflicts = archived_conflicts(board, state, expected_ids)
    if conflicts:
        raise ValueError(f"Task IDs already archived; refusing to reuse: {', '.join(sorted(conflicts))}")
    existing = []
    for expected in manifest["tasks"]:
        task_id = expected["id"]
        actual = tasks.get(task_id)
        if actual is None:
            if require_all:
                raise ValueError(f"Missing materialized task: {task_id}")
            continue
        for key, value in immutable_fields(manifest, expected, source).items():
            if actual.get(key) != value:
                raise ValueError(f"Existing task {task_id} has conflicting {key}")
        if any(actual.get(role) not in allowed for role, allowed in ROLE_ELIGIBILITY.items()):
            raise ValueError(f"Existing task {task_id} has unsupported assignment")
        existing.append(task_id)
    return existing


def apply_wave(board: Any, manifest: dict[str, Any], ordered: list[dict[str, Any]], source: str) -> dict[str, list[str]]:
    def register(state: dict[str, Any], _args: list[str]) -> dict[str, list[str]]:
        if state.get("execution_mode") != "supervisor_managed_execution":
            raise ValueError("Canonical board must already use supervisor_managed_execution")
        preserved = verify_materialized(board, manifest, state, source, require_all=False)
        created = []
        for task in ordered:
            if task["id"] in preserved:
                continue
            metadata = immutable_fields(manifest, task, source)
            metadata["status"] = task["initial_status"]
            metadata["next"] = f"Read {metadata['task_spec_ref']} and run the specified checks."
            if task["external_gate"]:
                metadata.update(
                    gate_reason=task["gate_reason"],
                    waiting_for=task.get("waiting_for", task["owner"]),
                    next=task["gate_reason"],
                )
            with previous.task_environment({
                "AI_NAME": "Supervisor",
                "TASK_METADATA_JSON": json.dumps(metadata, ensure_ascii=False),
            }):
                board.command_assign(state, [task["id"], task["owner"], task["reviewer"], task["title"]])
            created.append(task["id"])
        verify_materialized(board, manifest, state, source)
        return {"created": created, "preserved": preserved}

    runtime = board._command_runtime()
    commands = {**runtime.mutation_commands, "register-native-sip-gcp-wave": register}
    return board.TaskBoardCommandExecutor(replace(runtime, mutation_commands=commands)).execute_with_result(
        "register-native-sip-gcp-wave", [],
    )


def load_board(status_root: Path) -> ModuleType:
    if not (status_root / "ai-status.json").is_file():
        raise ValueError(f"Existing canonical ai-status.json required at {status_root}")
    script = status_root / ".artifacts/releases/active/tools/development-orchestrator/bin/ai_status.py"
    if not script.is_file():
        raise ValueError(f"Active supervisor task-board runtime is unavailable: {script}")
    with previous.task_environment({"AI_STATUS_ROOT": str(status_root), "ORCH_STATUS_ROOT": str(status_root)}):
        module = load_module("_uv_native_sip_gcp_board", script)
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
        print(f"DRY RUN: {len(ordered)} tasks from reviewed PR #{SOURCE_PR} ({SOURCE_HEAD})")
        for task in ordered:
            dependencies = ",".join(task["depends_on"]) or "<root>"
            print(f"{task['id']} {task['owner']} -> {task['reviewer']} {task['initial_status']} deps={dependencies}")
        return 0

    verify_source(REPO, manifest_path, manifest, args.source_ref)
    status_root = args.status_root.expanduser().resolve() if args.status_root else previous.default_status_root(REPO)
    board = load_board(status_root)
    if args.apply:
        result = apply_wave(board, manifest, ordered, args.source_ref)
        print(json.dumps(result, ensure_ascii=False))
    runtime = board._command_runtime()
    persisted = verify_materialized(board, manifest, runtime.load_state(), args.source_ref)
    print(f"Verified {len(persisted)} materialized task spec hashes and source SHA {args.source_ref}.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, OSError, KeyError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        raise SystemExit(1)
