#!/usr/bin/env python3
"""Manage immutable orchestrator releases without deleting live evidence."""

from __future__ import annotations

import argparse
import fcntl
import json
import math
import os
import re
import subprocess
import sys
import time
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
# to keep the release, so retention may lift them. Any other lock was put there
# by someone who wanted that release kept, a bare `git worktree lock` included:
# git records that one with no reason at all.
ROUTINE_LOCK_REASONS = frozenset({"added with --lock", "Reviewed tooling release"})

# Seconds. A process opens the pointer some time after it starts: systemd runs a
# shell script first, and a loaded host makes that slow.
POINTER_START_SLACK = 60

PATH_MAX = 4096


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
            worktrees[current] = line[len("locked "):]
    return worktrees


def timestamp(text: str) -> float:
    return datetime.fromisoformat(text).timestamp()


def pointer_as_recorded(manifest: dict, pointer: Path) -> bool:
    """Is the pointer still the one the manifest's activation made?

    Someone may have moved it by hand, and may have moved it back.
    """
    try:
        return (pointer.resolve().name == manifest["active"]
                and pointer.lstat().st_mtime <= timestamp(manifest["activated_at"]) + 1)
    except (KeyError, OSError, TypeError, ValueError):
        return False


def pointer_moves(manifest: dict, audit_log: Path, pointer: Path) -> tuple[list[tuple[float, str]], float]:
    """The moves of the pointer, oldest first, and since when none is missing.

    Each move is its time and the release it left. The audit log alone cannot
    say that it is complete: activation goes on when the log cannot be written.
    The manifest is always written with the pointer, so start there, follow
    each record to the activation it replaced, and stop where one is missing.
    """
    if not pointer_as_recorded(manifest, pointer):
        return [], math.inf
    try:
        # Prune records make up nearly all of this file, and it is large.
        with audit_log.open("rb") as audit:
            lines = [line for line in audit if b'"activate"' in line]
    except OSError:
        lines = []
    moves: list[tuple[float, str]] = []
    release, activated_at = manifest["active"], manifest["activated_at"]
    since = timestamp(activated_at)
    for line in reversed(lines):
        try:
            entry = json.loads(line)
            if entry.get("mode") != "activate":
                continue
            if (entry["release"], entry.get("activated_at")) != (release, activated_at):
                break
            release, activated_at = entry["previous_active"], entry["previous_activated_at"]
            if release is None:
                since = -math.inf
                break
            moves.insert(0, (timestamp(entry["ts"]), release))
            if activated_at is None:
                break
            since = timestamp(activated_at)
        except (AttributeError, KeyError, TypeError, ValueError):
            break
    return moves, since


def pointed_to(started: float, moves: list[tuple[float, str]]) -> set[str]:
    """What the pointer named when a process started: what the next move left.

    Moves close to the start count on both sides, because the process looked at
    the pointer at some moment after it started. The cost is one more release
    kept.
    """
    names = set()
    for moved, left in moves:
        if moved >= started - POINTER_START_SLACK:
            names.add(left)
            if moved > started + POINTER_START_SLACK:
                break
    return names


def created_at(releases: list[Path]) -> dict[str, float]:
    """When each release was put on disk; 0 where the filesystem does not say."""
    result = subprocess.run(
        ["stat", "--format=%W", "--", *map(str, releases)], check=False, capture_output=True, text=True,
    )
    times = result.stdout.split()
    if len(times) != len(releases):
        times = ["0"] * len(releases)
    return {release.name: float(stamp) for release, stamp in zip(releases, times)}


def entries_named_by(process: str, releases_dir: Path, names: re.Pattern) -> set[str]:
    """Entries of the releases directory a process runs from, holds open or was given.

    The kernel reports the working directory, open files and loaded libraries as
    full paths. Arguments and environment come as they were typed, so relative
    ones are looked up from the working directory.
    """
    raw = {}
    for entry in ("cmdline", "environ", "maps"):
        try:
            with open(f"{process}/{entry}", "rb") as file:
                raw[entry] = file.read()
        except OSError:
            raw[entry] = b""
    links = {}
    try:
        opened = [f"fd/{number}" for number in os.listdir(f"{process}/fd")]
    except OSError:
        opened = []
    for entry in ("cwd", "exe", *opened):
        try:
            links[entry] = os.fsencode(os.readlink(f"{process}/{entry}"))
        except OSError:
            pass
    texts = {text for text in links.values() if names.search(text)}
    # Nearly every process is done here.
    if not texts and not any(names.search(text) for text in raw.values()):
        return set()
    texts.update(raw["cmdline"].split(b"\0"), (item.partition(b"=")[2] for item in raw["environ"].split(b"\0")))
    texts.update(line[line.index(b"/"):] for line in raw["maps"].splitlines() if b"/" in line)
    directory = links.get("cwd", b"/")
    wanted = os.path.realpath(os.fsencode(releases_dir))

    found = set()
    for text in texts:
        for match in names.finditer(text):
            before = text[:match.start()]
            # The text may be the path itself, or hold it: an option, a list, a script.
            leading = {re.split(rb"""[\s'"=:;,()<>|&]""", before[-PATH_MAX:])[-1]}
            if len(before) < PATH_MAX:
                leading.add(before)
            paths = [os.path.join(directory, path) for path in leading]
            if any(os.path.realpath(path) == wanted for path in paths):
                found.add(os.fsdecode(match[0]))
            elif (re.fullmatch(rb"(?:[^\s/][^\s]*/)?releases/|(?:\./)?", before) and text[match.end():match.end() + 1] == b"/"
                    and not any(os.path.lexists(path + match[0]) for path in paths)):
                # A relative path that leads nowhere from here: the process has
                # changed directory since, so its word is all there is.
                found.add(os.fsdecode(match[0]))
    return found


def releases_in_use(args: argparse.Namespace, manifest: dict) -> set[str]:
    """Releases some live process still runs from, or may.

    The pointer moves on activation but running processes do not: on 2026-12-30
    the dashboard was still serving from a release activated twelve days before.
    The supervisor shows only the pointer it was started through, so its release
    is worked out from when it started. Where the record does not reach back
    that far, every release that existed by then is kept until the process ends:
    a missing record is no proof that a release is unused.

    Command lines are readable for every process. The other entries are readable
    only for our own, which is who runs releases.
    """
    releases = release_dirs(args.releases_dir)
    if not releases:
        return set()
    pointers = {POINTER_NAME, *(entry.name for entry in args.releases_dir.iterdir() if entry.is_symlink())}
    # Whole path components, so a release is not kept for a longer name.
    names = re.compile(rb"(?<![\w.-])(?:%s)(?![\w.-])" % b"|".join(
        re.escape(os.fsencode(name)) for name in sorted({*pointers, *(release.name for release in releases)})))
    moves, since = pointer_moves(manifest, args.audit_log, args.releases_dir / POINTER_NAME)
    created = created_at(releases)
    booted = time.time() - time.clock_gettime(time.CLOCK_BOOTTIME)
    used: set[str] = set()
    for process in (f"/proc/{entry}" for entry in os.listdir("/proc") if entry.isdigit()):
        found = entries_named_by(process, args.releases_dir, names)
        used |= found - pointers
        if not found & pointers:
            continue
        try:
            # Counted from the end of the name, which may hold spaces itself.
            ticks = int(Path(process, "stat").read_bytes().rpartition(b")")[2].split()[19])
        except (IndexError, OSError):
            continue  # It has just ended.
        started = booted + ticks / os.sysconf("SC_CLK_TCK")
        if found & pointers == {POINTER_NAME} and started >= since:
            used |= pointed_to(started, moves)
        else:
            used |= {name for name, stamp in created.items() if stamp <= started + POINTER_START_SLACK}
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


def checkout_state(release: Path) -> tuple[str, str] | None:
    """The commit a release has checked out and how its tracked files differ.

    None for a plain directory outside git. Raises for what a removal leaves
    behind when it stops halfway: git has forgotten the worktree, or files are
    missing from it.
    """
    def git(*command: str) -> subprocess.CompletedProcess:
        return subprocess.run(
            ["git", "-C", str(release), *command], check=False, capture_output=True, text=True,
        )

    top = git("rev-parse", "--show-toplevel")
    if top.returncode != 0 and not os.path.lexists(release / ".git"):
        return None
    # Without its own .git, a release directory answers for the repository around it.
    if top.returncode != 0 or Path(top.stdout.rstrip("\n")).resolve() != release.resolve():
        raise RuntimeError(f"release is not a complete checkout: {release.name}")
    head = git("rev-parse", "HEAD")
    changes = git("status", "--porcelain", "--untracked-files=no")
    if head.returncode != 0 or changes.returncode != 0:
        raise RuntimeError(f"release cannot be read by git: {release.name}: {(head.stderr or changes.stderr).strip()}")
    missing = [line for line in changes.stdout.splitlines() if "D" in line[:2]]
    if missing:
        raise RuntimeError(f"release is missing {len(missing)} of its files, restore them first: {release.name}")
    return head.stdout.strip(), changes.stdout


def activate(args: argparse.Namespace) -> int:
    target = args.releases_dir / args.release
    if not target.is_dir() or not target.name.startswith("orchestrator-"):
        print(f"ERROR: release does not exist: {target}", file=sys.stderr)
        return 2
    try:
        # Before verification, so that what was verified is what gets selected.
        checkout = checkout_state(target)
    except RuntimeError as exc:
        print(f"ERROR: refusing to activate {target.name}: {exc}", file=sys.stderr)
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
    return select_release(args, target, verified=not args.skip_verify, checkout=checkout)


def select_release(args, target, *, verified, expected=None, checkout=None):
    with activation_lock(args.releases_dir) as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        # The caller looked before waiting; a prune may have held the lock.
        if not target.is_dir():
            raise RuntimeError(f"release was removed before it could be selected: {target.name}")
        # Not for the way back to the release that ran until just now: a
        # supervisor that is stopped has to get its old release again.
        if verified or checkout is not None:
            found = checkout_state(target)
            if checkout is not None and found != checkout:
                raise RuntimeError(f"release changed before it could be selected: {target.name}")
        manifest = load_manifest(args.manifest)
        old_active = manifest.get("active")
        pointer = args.releases_dir / POINTER_NAME
        # What this activation replaces, for `pointer_moves`. No time where the
        # pointer was not where the manifest had put it.
        replaced = {
            "previous_active": old_active or (pointer.resolve().name if pointer.is_symlink() else None),
            "previous_activated_at": manifest["activated_at"] if pointer_as_recorded(manifest, pointer) else None,
        }
        if expected and (old_active != expected or (args.releases_dir / POINTER_NAME).resolve().name != expected):
            raise RuntimeError("release selector changed")
        previous = [name for name in [old_active, *manifest.get("previous", [])] if name and name != target.name]
        manifest.update({"schema_version": 1, "active": target.name, "previous": previous[:2], "activated_at": now()})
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
        # Written under the lock, so the records are in the order of the moves.
        _audit(args, {
            "ts": now(),
            "mode": "activate",
            "release": target.name,
            "pointer": POINTER_NAME,
            "activated_at": manifest["activated_at"],
            **replaced,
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


def worktree_command(repo_root: Path, *command: str) -> str | None:
    """Run `git worktree ...`; the error text, or None when it worked.

    A git that cannot even start is one more error of this release. It must not
    end the pass, least of all between an unlock and the matching lock.
    """
    try:
        result = subprocess.run(
            ["git", "-C", str(repo_root), "worktree", *command],
            check=False, capture_output=True, text=True,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return f"git worktree {command[0]} did not run: {exc}"
    return None if result.returncode == 0 else result.stderr.strip() or f"git worktree {command[0]} failed"


def undeletable(release: Path) -> str | None:
    """Why the tree cannot be deleted whole, or None.

    Git finds out halfway. By then files are gone, and it drops the worktree's
    registration anyway, and the lock with it.
    """
    pending = [release]
    if not os.access(release.parent, os.W_OK | os.X_OK):
        return f"no permission to delete from {release.parent}"
    while pending:
        directory = pending.pop()
        try:
            with os.scandir(directory) as entries:
                children = list(entries)
        except OSError as exc:
            return f"cannot read {directory}: {exc.strerror}"
        if children and not os.access(directory, os.W_OK | os.X_OK):
            return f"no permission to delete from {directory}"
        pending.extend(Path(child.path) for child in children if child.is_dir(follow_symlinks=False))
    return None


def put_lock_back(repo_root: Path, release: Path, reason: str) -> str | None:
    """Lock a release that stays after all; the error text, or None once it is locked."""
    error = None
    for attempt in range(3):
        if attempt:
            time.sleep(0.5)
        error = worktree_command(repo_root, "lock", "--reason", reason, str(release))
        try:
            # Also when someone else locked it in the meantime; that lock stays.
            if error is None or registered_worktrees(repo_root).get(release.resolve()) is not None:
                return None
        except OSError:
            pass
    return error


def keep(candidate: dict, reason: str) -> None:
    candidate.update({"eligible": False, "reason": reason, "cleanup_action": "none"})


def remove_release(args: argparse.Namespace, candidate: dict) -> None:
    """Remove one release worktree, or leave it as it was and record why.

    The list is from before the earlier removals, which take their time, and the
    activation lock binds neither a person's `git worktree lock` nor a process
    that starts now. So decide again here: the lock last of all before lifting
    it, and the processes last of all before the removal.
    """
    release = Path(candidate["path"])
    candidate["removed"] = False
    candidate.update(judge(args, release, survey(args)))
    if not candidate["eligible"]:
        return
    error = undeletable(release)
    if error is None:
        lock_reason = registered_worktrees(args.repo_root).get(release.resolve())
        if lock_reason is not None:
            if lock_reason not in ROUTINE_LOCK_REASONS:
                keep(candidate, "held_by_lock")
                return
            error = worktree_command(args.repo_root, "unlock", str(release))
    if error is not None:
        candidate["error"] = error
        return
    try:
        if release.name in releases_in_use(args, load_manifest(args.manifest)):
            keep(candidate, "in_use")
        else:
            # Never --force: git's own refusal of a modified tree is the last check.
            error = worktree_command(args.repo_root, "remove", str(release))
            if error is None:
                candidate["removed"] = True
                return
    except Exception as exc:  # Whatever it was, the lock has to go back on.
        error = f"{type(exc).__name__}: {exc}"
    if lock_reason is not None:
        not_locked = put_lock_back(args.repo_root, release, lock_reason)
        if not_locked is not None:
            error = f"{error or 'came into use'}; lock not restored: {not_locked}"
    if error is not None:
        candidate["error"] = error


def prune(args: argparse.Namespace) -> int:
    if not args.apply:
        return _prune(args)
    # Activation takes the same lock and looks again once it has it, so it
    # cannot select a release that was judged unused and is being removed.
    with activation_lock(args.releases_dir) as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        return _prune(args)


def survey(args: argparse.Namespace) -> tuple[set[str], dict[Path, str | None], set[str]]:
    """What decides about every release: kept by policy, registered with git, in use."""
    manifest = load_manifest(args.manifest)
    return (
        protected_names(manifest, args.releases_dir, args.keep),
        registered_worktrees(args.repo_root),
        releases_in_use(args, manifest),
    )


def judge(args: argparse.Namespace, release: Path, facts: tuple) -> dict:
    """Whether retention may remove a release, and why not."""
    protected, worktrees, in_use = facts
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
    return {"release": release.name, "path": str(release), "age_seconds": int(age_seconds), "eligible": reason is None, "reason": reason, "cleanup_action": cleanup_action}


def _prune(args: argparse.Namespace) -> int:
    facts = survey(args)
    candidates = []
    for release in release_dirs(args.releases_dir):
        try:
            candidates.append(judge(args, release, facts))
        except OSError as exc:
            candidates.append({"release": release.name, "path": str(release), "eligible": False,
                               "reason": "check_failed", "cleanup_action": "none", "error": str(exc)})

    payload = {"ts": now(), "mode": "apply" if args.apply else "dry_run", "protected": sorted(facts[0]), "releases": candidates}
    if args.apply:
        # Written first as well, so a pass killed halfway still leaves a trace.
        _audit(args, {"ts": payload["ts"], "mode": "apply_started",
                      "eligible": [item["release"] for item in candidates if item["eligible"]]})
        for candidate in candidates:
            if not candidate["eligible"]:
                continue
            # A release that cannot be removed must not shield the ones after
            # it: one locked worktree used to end the pass, every pass.
            try:
                remove_release(args, candidate)
            except (OSError, ValueError, subprocess.SubprocessError) as exc:
                candidate["error"] = str(exc)
    failed = [candidate for candidate in candidates if "error" in candidate]
    for candidate in failed:
        print(f"ERROR: {candidate['release']}: {candidate['error']}", file=sys.stderr)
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
