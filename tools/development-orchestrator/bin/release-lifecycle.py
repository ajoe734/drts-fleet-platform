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
import time
from collections.abc import Iterable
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


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def load_manifest(path: Path) -> dict:
    if not path.exists():
        return {"schema_version": 1, "active": None, "previous": []}
    return json.loads(path.read_text(encoding="utf-8"))


def survey(releases_dir: Path, worktrees: dict[Path, bool]) -> tuple[dict[Path, float], set[str] | None, dict[Path, str]]:
    """The releases, newest first, and their times; the names that pointers lead to; what could not be read, and why.

    Every entry is read once and on its own: one that failed used to end the pass
    before any release was judged. When it may be a pointer, nobody can say which
    release it selects, and there are no names. A registered worktree is not one.
    """
    releases: dict[Path, float] = {}
    names: set[str] = set()
    unread: dict[Path, str] = {}
    lost_pointer, folder = False, releases_dir.resolve()
    for entry in releases_dir.iterdir() if releases_dir.exists() else ():
        # Pointers such as `current` and `active` resolve as directories, but
        # are selectors rather than releasable worktrees.
        pointer = folder / entry.name not in worktrees
        try:
            pointer = entry.is_symlink()
            if pointer:
                names.add(entry.resolve(strict=True).name)
            elif entry.is_dir():
                releases[entry] = entry.stat().st_mtime
        except FileNotFoundError:
            pass  # A pointer to nothing, or an entry that has just gone.
        except (OSError, RuntimeError) as exc:  # A loop of links is a RuntimeError.
            unread[entry] = str(exc)
            lost_pointer |= pointer
    newest_first = sorted(releases, key=releases.__getitem__, reverse=True)
    return {release: releases[release] for release in newest_first}, None if lost_pointer else names, unread


def registered_worktrees(repo_root: Path) -> dict[Path, bool]:
    """Every registered worktree, and whether it is locked."""
    result = subprocess.run(
        ["git", "-C", str(repo_root), "worktree", "list", "--porcelain"],
        # A path need not be UTF-8; this is how Python spells one that is not.
        check=False, capture_output=True, text=True, errors="surrogateescape",
    )
    worktrees: dict[Path, bool] = {}
    for line in result.stdout.splitlines():
        if line.startswith("worktree "):
            current = Path(line.removeprefix("worktree ")).resolve()
            worktrees[current] = False
        elif line == "locked" or line.startswith("locked "):
            worktrees[current] = True
    return worktrees


def host_clock() -> list:
    """Which run of the host this is, and how many seconds it has lasted: what /proc dates processes by.

    The time of day will not do. It can be set, and then a service looks as if it
    had been started after a move of the pointer that it was there to see.
    """
    return [Path("/proc/sys/kernel/random/boot_id").read_text(encoding="utf-8").strip(), time.clock_gettime(time.CLOCK_BOOTTIME)]


def shown_by(process: Path) -> tuple[float, dict[str, bytes]] | None:
    """The earliest a process can have loaded what it runs, and what it shows of the files it uses. None if it is dead.

    That time is only a lower limit: our services come up through scripts that end
    in `exec`, and a process keeps the time the first of them began.
    """
    # The command name may hold spaces and brackets, and the kernel cuts it at 15
    # bytes, which can be the middle of a character. So count from its end.
    fields = (process / "stat").read_bytes().rpartition(b")")[2].split()
    if fields[0] in (b"Z", b"X") and int(fields[17]) < 2:
        return None  # Nobody has collected it yet.
    # PF_FORKNOEXEC: it runs what its parent had loaded, whenever that was.
    began = 0.0 if int(fields[6]) & 0x40 else int(fields[19]) / os.sysconf("SC_CLK_TCK")
    shown = {"cmdline": (process / "cmdline").read_bytes()}
    refused: dict[str, OSError] = {}
    names = ["environ", "maps", "cwd", "exe", "fd"]
    for name in names:
        path = process / name
        try:
            if name == "fd":
                names.extend(f"fd/{number}" for number in os.listdir(path))
            elif name in ("environ", "maps"):
                shown[name] = path.read_bytes()
            else:
                shown[name] = os.fsencode(os.readlink(path))
        except PermissionError as exc:
            refused[name] = exc
        except FileNotFoundError:
            if not name.startswith("fd/"):  # That is a file it has just closed.
                raise
    # A login session and other users' processes hide these three together, and are
    # always there. They still show their command line, as our services do. A read
    # that failed in any other way does not show that a release is unused, and nor
    # does the empty command line of one that is just turning into another program.
    if refused.keys() >= {"environ", "cwd", "exe"}:
        return began, shown
    if refused:
        raise next(iter(refused.values()))
    if not shown["cmdline"]:
        raise OSError("its command line is empty")
    return began, shown


def read_process(process: Path) -> tuple[float, dict[str, bytes]] | None:
    """What `shown_by` says, asked again for as long as a process needs to start or to end. None if it is dead or gone."""
    for wait in (0.01, 0.02, 0.04, 0.08, None):
        try:
            return shown_by(process)
        except OSError:
            if not process.exists():
                return None
            if wait is None:
                raise
            time.sleep(wait)


def pending_manifest(path: Path) -> Path:
    """The next manifest, for as long as the pointer moves. It stays if the move was undone or cut short."""
    return path.with_suffix(path.suffix + ".tmp")


def pointer_moves(path: Path) -> list[dict]:
    """What the pointer was moved to, oldest first, as far back as that is known without a gap.

    The manifest holds it: the pointer does not move unless that can be written,
    and the audit log can miss a move. A tool from before this list, in a rollback,
    does not add its own moves, but it does change `activated_at`.
    """
    pending = pending_manifest(path)
    try:
        manifest = json.loads((pending if pending.exists() else path).read_text(encoding="utf-8"))
        moves = manifest["moves"]
        return moves if moves[-1]["activated_at"] == manifest["activated_at"] else []
    except (OSError, ValueError, LookupError, TypeError):
        return []


def named_since(moves: list[dict], boot: str, began: float) -> set[str] | None:
    """The releases the pointer may have named since a process of this run of the host began, or None if that is not known."""
    names = set()
    for move in reversed(moves):
        names.add(move["release"])
        # Only a move that is known to have been made, and before the process began, rules out what came before it.
        if move["made"] and (move["made"][0] != boot or move["made"][1] <= began):
            return names
    return None


def releases_in_use(releases_dir: Path, releases: Iterable[Path], moves: list[dict]) -> tuple[set[str], str | None]:
    """Releases a live process runs from, or may run from; and why that is not known for some process.

    Activation moves the pointer, not the processes already running: on
    2026-12-30 the dashboard was still serving from a release several
    activations old when retention deleted it, and every page became a 404.
    """
    # As a path component, whatever follows it: a colon in a list of paths, a quote,
    # or `(deleted)` in the links of a process whose release was removed and put
    # back. A worker's prompt is part of its command line, so one that names a path
    # into a release keeps it too, for as long as that worker runs.
    patterns = {
        release.name: re.compile(rb"(?:^|[\0/=:])" + re.escape(os.fsencode(release.name)) + rb"(?![\w.-])")
        for release in releases
    }
    folder = os.fsencode(releases_dir.resolve())
    pointer = os.path.join(folder, os.fsencode(POINTER_NAME))
    through_pointer = re.compile(re.escape(pointer) + rb"(?![\w.-])")
    used: set[str] = set()
    unread, boot = None, host_clock()[0]
    for process in Path("/proc").iterdir():
        if not process.name.isdigit() or int(process.name) == os.getpid():
            continue
        try:
            found = read_process(process)
        except OSError as exc:
            unread = unread or f"what process {process.name} uses could not be read: {exc}"
            continue
        if found is None:
            continue
        began, shown = found
        here = shown.get("cwd", b"")
        # A relative path is read from where the process is.
        paths = re.split(rb"[\0=:]", shown["cmdline"] + b"\0" + shown.get("environ", b""))
        relative = [os.path.normpath(os.path.join(here, path)) for path in paths if here and b"/" in path]
        text = b"\0".join([*shown.values(), *relative])
        used.update(name for name, pattern in patterns.items() if pattern.search(text))
        if not through_pointer.search(text):
            continue
        # The pointer does not say which release it named when the process went
        # through it, and nothing does: the dashboard enters a release, may wait for a
        # lock, and only then looks for its folder. So it is any of those named since.
        named = named_since(moves, boot, began)
        used.update(patterns if named is None else named)
    return used, unread


def protected_names(manifest: dict, pointed: Iterable[str], releases: Iterable[Path], keep: int) -> set[str]:
    names = {name for name in [manifest.get("active"), *manifest.get("previous", [])] if name}
    # Preserve every pointed-to release, not just the one named in the mutable
    # manifest: the manifest is a record, the symlink is what actually runs, and
    # pruning the release a live pointer resolves to would break the service.
    names.update(pointed)
    names.update(entry.name for entry in list(releases)[:keep])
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
        manifest = load_manifest(args.manifest)
        old_active = manifest.get("active")
        if expected and (old_active != expected or (args.releases_dir / POINTER_NAME).resolve().name != expected):
            raise RuntimeError("release selector changed")
        previous = [name for name in [old_active, *manifest.get("previous", [])] if name and name != target.name]
        manifest.update({"schema_version": 1, "active": target.name, "previous": previous[:2], "activated_at": now()})
        move = {"release": target.name, "activated_at": manifest["activated_at"], "made": None}
        manifest["moves"] = [*pointer_moves(args.manifest), move][-100:]
        # First, because a service may start from this release even if the move is
        # undone, and because a full disk shows here, before anything has moved.
        pending = pending_manifest(args.manifest)
        write_manifest(pending, manifest)
        pointer = args.releases_dir / POINTER_NAME
        temporary = args.releases_dir / f".{POINTER_NAME}.tmp"
        if temporary.exists() or temporary.is_symlink():
            temporary.unlink()
        temporary.symlink_to(target.name)
        temporary.replace(pointer)
        try:
            pending.replace(args.manifest)
        except OSError:
            if old_active:
                temporary.symlink_to(old_active)
                temporary.replace(pointer)
            else:
                pointer.unlink()
            raise
        try:
            move["made"] = host_clock()
            write_manifest(pending, manifest)
            pending.replace(args.manifest)
        except OSError as exc:
            # The release is selected. Retention keeps the one before it for longer.
            print(f"WARNING: could not record when the pointer moved: {exc}", file=sys.stderr)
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
    # The kernel dates a process to a hundredth of a second, rounded down. One that
    # is started once this returns should not look older than the move.
    time.sleep(0.02)
    print(json.dumps({key: value for key, value in manifest.items() if key != "moves"}, indent=2, sort_keys=True))
    return 0


def _audit(args: argparse.Namespace, payload: dict) -> None:
    try:
        args.audit_log.parent.mkdir(parents=True, exist_ok=True)
        with args.audit_log.open("a", encoding="utf-8") as audit:
            audit.write(json.dumps(payload, sort_keys=True) + "\n")
    except OSError as exc:
        # An unwritable audit trail must not stop a rollback.
        print(f"WARNING: could not write audit record: {exc}", file=sys.stderr)


def prune(args: argparse.Namespace) -> int:
    manifest = load_manifest(args.manifest)
    worktrees = registered_worktrees(args.repo_root)
    releases, pointed, unread = survey(args.releases_dir, worktrees)
    protected = protected_names(manifest, pointed or (), releases, args.keep)
    in_use, unread_process = releases_in_use(args.releases_dir, releases, pointer_moves(args.manifest))
    candidates = []
    # What could not be read or checked stays, and the rest get their turn.
    for release in [*releases, *unread]:
        reason, error = None, unread.get(release)
        cleanup_action = "none"
        age_seconds = max(0, time.time() - releases.get(release, time.time()))
        try:
            if error is not None:
                reason = "check_failed"
            elif release.name in protected:
                reason = "retained_by_policy"
            elif age_seconds < args.min_age_hours * 3600:
                reason = "grace_period"
            elif worktrees.get(release.resolve()):
                reason = "locked"
            elif release.name in in_use:
                reason = "in_use"
            elif pointed is None:
                reason = "pointer_unreadable"
            elif unread_process:
                reason, error = "process_unreadable", unread_process
            else:
                release_path = release.resolve()
                nested_worktrees = [path for path in worktrees if release_path in path.parents]
                is_worktree = release_path in worktrees
                status = subprocess.run(
                    ["git", "-C", str(release), "status", "--porcelain"],
                    check=False, capture_output=True, text=True, errors="backslashreplace",
                )
                if nested_worktrees:
                    reason = "nested_git_worktree"
                elif status.returncode != 0:
                    reason = "unreadable_git_worktree"
                elif status.stdout.strip():
                    reason = "dirty_git_worktree"
                elif is_worktree:
                    cleanup_action = "git_worktree_remove"
                else:
                    reason = "unregistered_directory"
        except OSError as exc:
            reason, error = "check_failed", str(exc)
        candidates.append({"release": release.name, "path": str(release), "age_seconds": int(age_seconds), "eligible": reason is None, "reason": reason, "cleanup_action": cleanup_action})
        if error is not None:
            candidates[-1]["error"] = error
            print(f"ERROR: failed to check {release.name}: {error}", file=sys.stderr)

    payload = {"ts": now(), "mode": "apply" if args.apply else "dry_run", "protected": sorted(protected), "releases": candidates}
    _audit(args, payload)
    if args.apply:
        for candidate in candidates:
            if not candidate["eligible"]:
                continue
            # One release that cannot be removed must not shield the ones after
            # it: a single refusal used to end the pass, every pass. Nor may a
            # message that is not valid text, whether git then removed it or not.
            try:
                result = subprocess.run(
                    ["git", "-C", str(args.repo_root), "worktree", "remove", candidate["path"]],
                    check=False, capture_output=True, text=True, errors="backslashreplace",
                )
                error = None if result.returncode == 0 else result.stderr.strip() or f"exit {result.returncode}"
            except OSError as exc:
                error = str(exc)
            candidate["removed"] = error is None
            if error is not None:
                candidate["error"] = error
                print(f"ERROR: failed to remove {candidate['release']}: {error}", file=sys.stderr)
        _audit(args, {"ts": now(), "mode": "apply_result", "releases": [
            {key: item[key] for key in ("release", "removed", "error") if key in item}
            for item in candidates if item["eligible"] or "error" in item
        ]})
    print(json.dumps(payload, indent=2, sort_keys=True))
    return 1 if any("error" in item for item in candidates) else 0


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
