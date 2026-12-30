#!/usr/bin/env python3
"""Manage immutable orchestrator releases without deleting live evidence."""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path


SOURCE_ROOT = Path(__file__).resolve().parents[3]

# There is exactly one release selector, and systemd reads it. `activate` used
# to take --pointer-name, defaulting to `current` -- the pointer nothing reads.
# So the bare command printed a manifest naming the new release, exited 0, and
# left the running supervisor on the old code. Every real caller already passed
# --pointer-name active to avoid that; the option existed only so its default
# could be wrong. Its last genuine consumer was the Claude Code hook path,
# which ORCH-HOOK-PATH-001 moved off the pointer entirely.
POINTER_NAME = "active"

# Release worktrees are created with `git worktree add --lock` so that generic
# worktree cleanup leaves them alone. Those two reasons -- the one
# reviewed_release.py writes and git's own default -- say nothing about how long
# to keep the release, so retention may lift them. Any other reason was typed by
# someone who wanted that release kept.
ROUTINE_LOCK_REASONS = frozenset({"", "added with --lock", "Reviewed tooling release"})

# Seconds. Boot time, which process start times count from, is whole seconds.
POINTER_CLOCK_SLACK = 5


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def load_manifest(path: Path) -> dict:
    if not path.exists():
        return {"schema_version": 1, "active": None, "previous": []}
    return json.loads(path.read_text(encoding="utf-8"))


def release_dirs(releases_dir: Path) -> list[Path]:
    return sorted(
        # Pointers such as `current` and `active` resolve as directories, but
        # are selectors rather than releasable worktrees.
        (entry for entry in releases_dir.iterdir() if entry.is_dir() and not entry.is_symlink()),
        key=lambda entry: entry.stat().st_mtime,
        reverse=True,
    ) if releases_dir.exists() else []


def registered_worktrees(repo_root: Path) -> dict[Path, str | None]:
    """Every registered worktree with its lock reason, or None when unlocked."""
    result = subprocess.run(
        ["git", "-C", str(repo_root), "worktree", "list", "--porcelain"],
        check=False, capture_output=True, text=True,
    )
    worktrees: dict[Path, str | None] = {}
    current = None
    for line in result.stdout.splitlines():
        if line.startswith("worktree "):
            current = Path(line.removeprefix("worktree ")).resolve()
            worktrees[current] = None
        elif current is not None and (line == "locked" or line.startswith("locked ")):
            worktrees[current] = line.removeprefix("locked").strip()
    return worktrees


def pointer_moves(audit_log: Path) -> list[tuple[float, str]]:
    """When the pointer moved, and the release it left, oldest first."""
    try:
        lines = audit_log.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    moves = []
    for line in lines:
        try:
            entry = json.loads(line)
            if entry["mode"] == "activate" and entry["previous_active"]:
                moves.append((datetime.fromisoformat(entry["ts"]).timestamp(), entry["previous_active"]))
        except (KeyError, TypeError, ValueError):
            continue
    return moves


def pointed_to(started: float, moves: list[tuple[float, str]]) -> set[str]:
    """What the pointer named when a process started: what the next move left.

    A restart follows its activation within the second, and process start times
    are only that exact, so moves that close count on both sides. The cost is
    one more release kept.
    """
    names = set()
    for moved, left in moves:
        if moved >= started - POINTER_CLOCK_SLACK:
            names.add(left)
            if moved > started + POINTER_CLOCK_SLACK:
                break
    return names


def releases_in_use(releases_dir: Path, audit_log: Path, proc: Path = Path("/proc")) -> set[str]:
    """Releases some live process still runs from.

    The pointer moves on activation but running processes do not: on 2026-12-30
    the dashboard was still serving from a release activated twelve days before.
    Its working directory gave it away. The supervisor shows only the pointer it
    was started through, so its release is worked out from when it started.

    Command lines are readable for every process. The other entries are readable
    only for our own, which is who runs releases.
    """
    # The whole path component, so a release is not kept for a longer name.
    needles = {
        release.name: re.compile(rb"/releases/" + re.escape(os.fsencode(release.name)) + rb"(?![\w.-])")
        for release in release_dirs(releases_dir)
    }
    pointer = os.fsencode(releases_dir / POINTER_NAME) + b"/"
    moves = pointer_moves(audit_log)
    booted = int(re.search(rb"^btime (\d+)", (proc / "stat").read_bytes(), re.MULTILINE)[1])
    used: set[str] = set()
    for process in proc.iterdir():
        if not process.name.isdigit():
            continue
        seen = {}
        for entry in ("cwd", "exe"):
            try:
                seen[entry] = os.fsencode(os.readlink(process / entry))
            except OSError:
                pass
        for entry in ("cmdline", "environ", "maps", "stat"):
            try:
                seen[entry] = (process / entry).read_bytes()
            except OSError:
                pass
        used.update(name for name, needle in needles.items() if any(needle.search(text) for text in seen.values()))
        arguments = (os.path.normpath(os.path.join(seen.get("cwd", b""), argument))
                     for argument in seen.get("cmdline", b"").split(b"\0"))
        if "stat" in seen and any(pointer in argument for argument in arguments):
            # Counted from the end of the name, which may hold spaces itself.
            ticks = int(seen["stat"].rpartition(b")")[2].split()[19])
            used |= pointed_to(booted + ticks / os.sysconf("SC_CLK_TCK"), moves)
    return used


def protected_names(manifest: dict, releases_dir: Path, keep: int) -> set[str]:
    names = {name for name in [manifest.get("active"), *manifest.get("previous", [])] if name}
    # Preserve every pointed-to release, not just the one named in the mutable
    # manifest: the manifest is a record, the symlink is what actually runs, and
    # pruning the release a live pointer resolves to would break the service.
    if releases_dir.exists():
        for pointer in releases_dir.iterdir():
            if pointer.is_symlink():
                names.add(pointer.resolve().name)
    names.update(entry.name for entry in release_dirs(releases_dir)[:keep])
    return names


def write_manifest(path: Path, manifest: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(path.suffix + ".tmp")
    temp.write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    temp.replace(path)


def activation_lock(releases_dir: Path):
    releases_dir.mkdir(parents=True, exist_ok=True)
    return (releases_dir / ".activation.lock").open("a+", encoding="utf-8")


def release_is_on_integration_branch(target: Path, repo_root: Path, integration_ref: str) -> tuple[bool, str]:
    """Is the commit this release runs reachable from the branch we review?

    A release is a git worktree pinned at a SHA, and nothing required that SHA
    to be on the integration branch. On 2026-08-15 the pointer walked through a
    local refactor series and stopped on a commit reachable only from a branch
    named chore/backup-before-dev-sync. For two days what ran in production and
    what got reviewed were different code: every control-plane fix had to be
    written twice against structurally different trees, and one port was
    silently mis-merged into the wrong function while git reported success.

    "What runs" and "what is reviewed" have to be one answer, so this asks the
    question at the only moment it can still be cheap -- before activation.
    """
    head = subprocess.run(
        ["git", "-C", str(target), "rev-parse", "HEAD"],
        check=False, capture_output=True, text=True,
    )
    if head.returncode != 0:
        return False, f"release is not a git worktree: {(head.stderr or '').strip()}"
    sha = head.stdout.strip()
    resolved = subprocess.run(
        ["git", "-C", str(repo_root), "rev-parse", "--verify", "--quiet", integration_ref],
        check=False, capture_output=True, text=True,
    )
    if resolved.returncode != 0:
        return False, f"integration ref {integration_ref} could not be resolved"
    reachable = subprocess.run(
        ["git", "-C", str(repo_root), "merge-base", "--is-ancestor", sha, integration_ref],
        check=False, capture_output=True, text=True,
    )
    if reachable.returncode != 0:
        return False, (
            f"release commit {sha[:12]} is not reachable from {integration_ref}; "
            "merge it there first, or pass --skip-verify for an emergency rollback"
        )
    return True, f"{sha[:12]} is on {integration_ref}"


def verify_release(target: Path, repo_root: Path, integration_ref: str, *, env=None) -> tuple[bool, str]:
    """Check a candidate release is fit to activate, before it goes live.

    Activation used to be a pure symlink flip, so a release was only ever as
    good as whatever ran before the worktree was built. That is how a refactor
    that deleted a load-bearing dispatch guard reached production: it was pinned
    from a local branch, and the first thing to exercise the chair-review path
    afterwards was the live control plane, which then spun on it for three days.
    The tests live inside the release tree, so this checks the artifact being
    activated rather than the developer's checkout.
    """
    tests_dir = target / "tools" / "development-orchestrator"
    if not tests_dir.is_dir():
        return False, f"release has no orchestrator tree at {tests_dir}"
    proc = subprocess.run(
        [sys.executable, "-m", "unittest", "discover", "-s", ".", "-p", "test_*.py"],
        cwd=tests_dir, capture_output=True, text=True, timeout=300, env=env,
    )
    if proc.returncode != 0:
        tail = "\n".join((proc.stderr or proc.stdout or "").strip().splitlines()[-15:])
        return False, f"orchestrator tests failed in the candidate release:\n{tail}"
    summary = [ln for ln in (proc.stderr or "").splitlines() if ln.startswith("Ran ")]
    on_branch, branch_detail = release_is_on_integration_branch(target, repo_root, integration_ref)
    if not on_branch:
        return False, branch_detail
    return True, f"{summary[0] if summary else 'tests passed'}; {branch_detail}"


def activate(args: argparse.Namespace) -> int:
    target = args.releases_dir / args.release
    if not target.is_dir() or not target.name.startswith("orchestrator-"):
        print(f"ERROR: release does not exist: {target}", file=sys.stderr)
        return 2
    if args.skip_verify:
        # Kept for emergency rollback: reverting to a known-good release must
        # never be blocked by its test suite failing to run.
        print("WARNING: skipping release verification (--skip-verify)", file=sys.stderr)
    else:
        ok, detail = verify_release(target, args.repo_root, args.integration_ref)
        if not ok:
            print(f"ERROR: refusing to activate {target.name}: {detail}", file=sys.stderr)
            return 3
        print(f"verified {target.name}: {detail}")
    return select_release(args, target, verified=not args.skip_verify)


def select_release(args, target, *, verified, expected=None):
    with activation_lock(args.releases_dir) as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        # The caller looked before waiting; a prune may have held the lock.
        if not target.is_dir():
            raise RuntimeError(f"release was removed before it could be selected: {target.name}")
        manifest = load_manifest(args.manifest)
        old_active = manifest.get("active")
        if expected and (old_active != expected or (args.releases_dir / POINTER_NAME).resolve().name != expected):
            raise RuntimeError("release selector changed")
        previous = [name for name in [old_active, *manifest.get("previous", [])] if name and name != target.name]
        manifest.update({"schema_version": 1, "active": target.name, "previous": previous[:2], "activated_at": now()})
        pointer = args.releases_dir / POINTER_NAME
        temporary = args.releases_dir / f".{POINTER_NAME}.tmp"
        if temporary.exists() or temporary.is_symlink():
            temporary.unlink()
        temporary.symlink_to(target.name)
        temporary.replace(pointer)
        try:
            write_manifest(args.manifest, manifest)
        except OSError:
            if old_active:
                temporary.symlink_to(old_active)
                temporary.replace(pointer)
            else:
                pointer.unlink()
            raise
    # `prune` has always written an audit record; `activate` never did. So the
    # one operation that decides which code runs left no trace of who ran it or
    # what moved, and a 134 KB audit log contained nothing but prunes. Pointer
    # divergence could recur indefinitely with nothing to read afterwards.
    _audit(args, {
        "ts": now(),
        "mode": "activate",
        "release": target.name,
        "pointer": POINTER_NAME,
        "previous_active": old_active,
        "verified": verified,
    })
    print(json.dumps(manifest, indent=2, sort_keys=True))
    return 0


def _audit(args: argparse.Namespace, payload: dict) -> None:
    try:
        args.audit_log.parent.mkdir(parents=True, exist_ok=True)
        with args.audit_log.open("a", encoding="utf-8") as audit:
            audit.write(json.dumps(payload, sort_keys=True) + "\n")
    except OSError as exc:
        # An unwritable audit trail must not stop a rollback.
        print(f"WARNING: could not write audit record: {exc}", file=sys.stderr)


def remove_release(repo_root: Path, path: str, lock_reason: str | None) -> str | None:
    """Remove one release worktree; the error text, or None once it is gone."""
    def git(*command: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["git", "-C", str(repo_root), "worktree", *command],
            check=False, capture_output=True, text=True,
        )

    if lock_reason is not None:
        unlocked = git("unlock", path)
        if unlocked.returncode != 0:
            return unlocked.stderr.strip() or "unlock failed"
    # Never --force: git's own refusal of a modified tree is the last check.
    removed = git("remove", path)
    if removed.returncode == 0:
        return None
    error = removed.stderr.strip() or "remove failed"
    if lock_reason is not None:
        # Git drops the registration even when it could not delete every file,
        # and then there is nothing left to lock. Say so: later passes only see
        # an unregistered directory, which they leave alone.
        locked = git("lock", "--reason", lock_reason, path)
        if locked.returncode != 0:
            error += f"; lock not restored: {locked.stderr.strip() or 'lock failed'}"
    return error


def prune(args: argparse.Namespace) -> int:
    if not args.apply:
        return _prune(args)
    # Activation takes the same lock and looks again once it has it, so it
    # cannot select a release that was judged unused and is being removed.
    with activation_lock(args.releases_dir) as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        return _prune(args)


def _prune(args: argparse.Namespace) -> int:
    manifest = load_manifest(args.manifest)
    protected = protected_names(manifest, args.releases_dir, args.keep)
    worktrees = registered_worktrees(args.repo_root)
    in_use = releases_in_use(args.releases_dir, args.audit_log)
    candidates = []
    for release in release_dirs(args.releases_dir):
        reason = None
        cleanup_action = "none"
        age_seconds = max(0, datetime.now(timezone.utc).timestamp() - release.stat().st_mtime)
        if release.name in protected:
            reason = "retained_by_policy"
        elif age_seconds < args.min_age_hours * 3600:
            reason = "grace_period"
        elif release.name in in_use:
            reason = "in_use"
        else:
            release_path = release.resolve()
            nested_worktrees = [path for path in worktrees if release_path in path.parents]
            is_worktree = release_path in worktrees
            lock_reason = worktrees.get(release_path)
            status = subprocess.run(
                ["git", "-C", str(release), "status", "--porcelain"],
                check=False, capture_output=True, text=True,
            )
            if nested_worktrees:
                reason = "nested_git_worktree"
            elif status.returncode != 0:
                reason = "unreadable_git_worktree"
            elif status.stdout.strip():
                reason = "dirty_git_worktree"
            elif lock_reason is not None and lock_reason not in ROUTINE_LOCK_REASONS:
                reason = "held_by_lock"
            elif is_worktree:
                cleanup_action = "git_worktree_remove"
            else:
                reason = "unregistered_directory"
        candidates.append({"release": release.name, "path": str(release), "age_seconds": int(age_seconds), "eligible": reason is None, "reason": reason, "cleanup_action": cleanup_action})

    payload = {"ts": now(), "mode": "apply" if args.apply else "dry_run", "protected": sorted(protected), "releases": candidates}
    failed = False
    if args.apply:
        # Written first as well, so a pass killed halfway still leaves a trace.
        _audit(args, {"ts": payload["ts"], "mode": "apply_started",
                      "eligible": [item["release"] for item in candidates if item["eligible"]]})
        for candidate in candidates:
            if not candidate["eligible"]:
                continue
            # A release that cannot be removed must not shield the ones after
            # it: one locked worktree used to end the pass, every pass.
            error = remove_release(
                args.repo_root, candidate["path"], worktrees.get(Path(candidate["path"]).resolve())
            )
            candidate["removed"] = error is None
            if error is not None:
                failed = True
                candidate["error"] = error
                print(f"ERROR: failed to remove {candidate['release']}: {error}", file=sys.stderr)
    _audit(args, payload)
    print(json.dumps(payload, indent=2, sort_keys=True))
    return 1 if failed else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo-root", type=Path, default=SOURCE_ROOT)
    parser.add_argument("--artifact-root", type=Path)
    parser.add_argument("--keep", type=int, default=3, help="active/rollback releases retained by recency")
    parser.add_argument("--min-age-hours", type=float, default=24, help="never remove a release newer than this grace period")
    parser.add_argument("--apply", action="store_true", help="delete eligible releases; default is dry-run")
    subparsers = parser.add_subparsers(dest="command", required=True)
    activate_parser = subparsers.add_parser("activate", help="atomically select an existing release")
    activate_parser.add_argument(
        "--integration-ref",
        default="origin/dev",
        help="branch the release must be reachable from; keeps what runs and what is reviewed identical",
    )
    activate_parser.add_argument(
        "--skip-verify",
        action="store_true",
        help="activate without running the candidate release's tests (emergency rollback only)",
    )
    activate_parser.add_argument("release")
    subparsers.add_parser("prune", help="list or remove releases no longer protected")
    reviewed = subparsers.add_parser("reviewed", help="activate an eligible reviewed tooling-only task")
    reviewed.add_argument("task")
    reviewed.add_argument("--pid", type=int, required=True)
    args = parser.parse_args()
    args.repo_root = args.repo_root.resolve()
    args.artifact_root = (args.artifact_root or Path(os.environ.get("ORCH_ARTIFACT_ROOT", args.repo_root / ".artifacts"))).resolve()
    args.releases_dir = args.artifact_root / "releases"
    args.manifest = args.artifact_root / "orchestrator-release.json"
    args.audit_log = args.artifact_root / ".orchestrator" / "release-lifecycle.jsonl"
    if args.keep < 1:
        parser.error("--keep must be at least 1")
    if args.min_age_hours < 0:
        parser.error("--min-age-hours cannot be negative")
    if args.command == "reviewed":
        sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
        from control_plane.infra.reviewed_release import activate_reviewed
        try:
            activate_reviewed(args, sys.modules[__name__])
        except Exception as exc:
            _audit(args, {"ts": now(), "mode": "reviewed_deferred", "task": args.task,
                          "reason": type(exc).__name__, "detail": str(exc)[:350]})
            raise
        return 0
    return activate(args) if args.command == "activate" else prune(args)


if __name__ == "__main__":
    raise SystemExit(main())
