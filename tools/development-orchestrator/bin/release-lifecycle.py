#!/usr/bin/env python3
"""Manage immutable orchestrator releases without deleting live evidence."""

from __future__ import annotations

import argparse
import base64
import contextlib
import errno
import fcntl
import functools
import hashlib
import json
import math
import os
import re
import shutil
import signal
import stat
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
GIT_DEFAULT_REASON = "added with --lock"
ROUTINE_LOCK_REASONS = frozenset({GIT_DEFAULT_REASON, "Reviewed tooling release"})

# A release that is being removed is set aside in a directory with this prefix.
# It holds the plan for putting everything back, the release as `tree`, and its
# files as `loose` once they were taken out of it. A lock is renamed before it is read.
ASIDE = ".removing-"
PLAN = "plan.json"
UNFINISHED = "plan.tmp"
LIFTED = "locked.removing"

# What git itself keeps for every worktree. Anything else holds somebody's work: the
# repositories of submodules, a merge under way, refs of this worktree alone.
ORDINARY_GIT_FILES = {"HEAD", "ORIG_HEAD", "FETCH_HEAD", "COMMIT_EDITMSG", "commondir", "gitdir", "index",
                      "locked", LIFTED, "logs", "logs/HEAD", "refs"}

# Seconds by which the clock may have been set since a process started or the
# pointer moved. The two times come from different clocks.
CLOCK_SLACK = 60
# The kernel tells the start of a process in hundredths of a second, rounded
# down, and the time a link was made up to as much too early.
TICK = 0.02

PATH_MAX = 4096
# What stands around a path in an option, a list or a script.
SEPARATORS = rb"""[\s'"=:;,()<>|&]"""

TOOLING = "tools/development-orchestrator/"

# The command itself, of which /proc says what it was, and a link that is moved
# at every login. Neither says where a program finds its code.
SAYS_NOTHING = (b"_=", b"SSH_AUTH_SOCK=")

# Whoever set `status.showUntrackedFiles` to `no` did not mean that untracked
# files may be deleted. And a git that only looks leaves no lock when it is killed.
GIT = ("git", "--no-optional-locks", "-c", "status.showUntrackedFiles=all")

STOP_SIGNALS = {signal.SIGHUP, signal.SIGINT, signal.SIGTERM}
# Seconds the command that runs may still take once the pass was told to stop. No
# other one starts then, and systemd waits 30 for everything together.
STOP_GRACE = 5

# Seconds selecting a release may take to look at it. The lock is held then, and
# with `reviewed_release.py` no supervisor runs until it is done or has failed.
SELECTION_LIMIT = 60


@contextlib.contextmanager
def stop_signals_held():
    """Keep a request to stop for the end, where it still ends the program.

    The git calls inherit this, because systemd sends its signal to them too.
    """
    before = signal.pthread_sigmask(signal.SIG_BLOCK, STOP_SIGNALS)
    try:
        yield
    finally:
        received = [signal.sigwait({number}) for number in signal.sigpending() & STOP_SIGNALS]
        signal.pthread_sigmask(signal.SIG_SETMASK, before)
        if received:
            sys.exit(128 + received[0])


def told_to_stop() -> bool:
    return bool(signal.sigpending() & STOP_SIGNALS)


def run(*words: str, seconds: float | None = None) -> subprocess.CompletedProcess:
    """`subprocess.run`, but it ends soon after the pass was told to stop, and starts nothing then.

    Everything the pass waits for goes through here, so that nothing can keep it
    from putting a release back and writing down what happened.
    """
    if told_to_stop():
        raise subprocess.SubprocessError("the pass was told to stop")
    started = time.monotonic()
    ends = math.inf if seconds is None else started + seconds
    stop_noticed = False
    with subprocess.Popen(words, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          encoding="utf-8", errors="surrogateescape") as process:
        try:
            while True:
                try:
                    output, errors = process.communicate(timeout=max(0.0, min(0.2, ends - time.monotonic())))
                    return subprocess.CompletedProcess(words, process.returncode, output, errors)
                except subprocess.TimeoutExpired:
                    if told_to_stop() and not stop_noticed:
                        stop_noticed, ends = True, min(ends, time.monotonic() + STOP_GRACE)
                    if time.monotonic() >= ends:
                        raise subprocess.TimeoutExpired(words, time.monotonic() - started) from None
        except BaseException:
            process.kill()
            raise


def run_git(*command: str, seconds: float | None = None) -> subprocess.CompletedProcess:
    return run(*GIT, *command, seconds=seconds)


class TimeLimit:
    """The seconds a prune has, so that a git that hangs costs its own release only.

    Whoever started the prune kills it in the end. So one call gets a fifth, all
    of them end at three quarters, and no removal starts without its full share
    before that. The rest is for deleting files and writing the record.
    """

    def __init__(self, seconds: float) -> None:
        started = time.monotonic()
        self.share = seconds / 5
        self.work_ends = started + seconds * 0.75

    def call(self) -> float:
        return max(0.0, min(self.share, self.work_ends - time.monotonic()))

    def allows_a_removal(self) -> bool:
        return time.monotonic() + self.share <= self.work_ends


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
        (entry for entry in releases_dir.iterdir()
         if entry.is_dir() and not entry.is_symlink() and not entry.name.startswith(ASIDE)),
        key=lambda entry: entry.stat().st_mtime,
        reverse=True,
    ) if releases_dir.exists() else []


def left_aside(releases_dir: Path) -> list[Path]:
    """The releases a removal has set aside, by the plan that came with each."""
    return sorted(plan.parent for plan in releases_dir.glob(f"{ASIDE}*/{PLAN}") if not plan.parent.is_symlink())


def registrations_of(repo_root: Path, seconds: float | None = None) -> Path:
    """The directory where the repository keeps what it knows of its worktrees."""
    result = run_git("-C", str(repo_root), "rev-parse", "--path-format=absolute", "--git-common-dir", seconds=seconds)
    if result.returncode != 0:
        raise RuntimeError(f"git rev-parse --git-common-dir failed: {result.stderr.strip()}")
    return Path(result.stdout.removesuffix("\n"), "worktrees")


def registered_worktrees(repo_root: Path, seconds: float | None = None) -> dict[Path, str | None]:
    """Every registered worktree with its lock reason, or None when unlocked.

    Raises when one may be missing: no complete list is no proof that a release
    has no worktree in it.
    """
    listed = run_git("-C", str(repo_root), "worktree", "list", "--porcelain", "-z", seconds=seconds)
    if listed.returncode != 0:
        raise RuntimeError(f"git worktree list failed: {listed.stderr.strip()}")
    worktrees: dict[Path, str | None] = {}
    current = None
    # A path or a reason may hold a newline, but no NUL.
    for field in listed.stdout.split("\0"):
        if field.startswith("worktree "):
            current = Path(field.removeprefix("worktree ")).resolve()
            worktrees[current] = None
        elif current is not None and (field == "locked" or field.startswith("locked ")):
            worktrees[current] = field[len("locked "):]

    # Git says nothing about a worktree it cannot find the place of. Compare by
    # place and not by number: others are added and removed all the time.
    with contextlib.suppress(FileNotFoundError), os.scandir(registrations_of(repo_root, seconds)) as registrations:
        for registration in registrations:
            try:
                place = Path(registration.path, "gitdir").read_bytes().rstrip(b"\n")
                if not place:
                    raise OSError(errno.EIO, "its gitdir file is empty")
                path = Path(registration.path, os.fsdecode(place)).parent.resolve()
                if path not in worktrees:  # It has come since.
                    lock = Path(registration.path, "locked")
                    worktrees[path] = os.fsdecode(lock.read_bytes()).rstrip("\n") if lock.exists() else None
            except (FileNotFoundError, NotADirectoryError):
                continue  # Being added or removed just now, or a leftover that belongs to no place.
            except OSError as exc:
                raise RuntimeError(f"git worktree list leaves out {registration.path}: {exc}") from exc
    return worktrees


def timestamp(text: str) -> float:
    return datetime.fromisoformat(text).timestamp()


def pointer_as_recorded(manifest: dict, pointer: Path) -> bool:
    """Is the pointer still the very link the manifest's activation made?

    Someone may have moved it by hand, and have moved it back at once.
    """
    try:
        return manifest["pointer"] == identity_of(pointer) and pointer.resolve().name == manifest["active"]
    except (KeyError, OSError):
        return False


def identity_of(link: Path) -> list[int]:
    status = link.lstat()
    return [status.st_ino, status.st_ctime_ns]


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


def created_at(releases: list[Path], seconds: float | None = None) -> dict[str, float]:
    """When each release was put on disk; 0 where the filesystem does not say."""
    times = run("stat", "--format=%W", "--", *map(str, releases), seconds=seconds).stdout.split()
    if len(times) != len(releases):
        times = ["0"] * len(releases)
    return {release.name: float(stamp) for release, stamp in zip(releases, times)}


class Ways:
    """Where paths lead into a directory, `..` and links followed as the kernel does.

    Each answer is the entries of the directory a path passes through, and the
    links it followed elsewhere, whether they lead there or not: a script can be
    started by a link that says nothing about releases, and that link may lead
    away from them by now. Answers are kept for one look at all processes: they
    were given the same paths for the most part.
    """

    def __init__(self, directory: bytes) -> None:
        self.directory = directory
        self.target_of = functools.lru_cache(maxsize=None)(self._target_of)
        self.of = functools.lru_cache(maxsize=None)(self._of)
        self.in_text = functools.lru_cache(maxsize=None)(self._in_text)

    @staticmethod
    def _target_of(path: bytes) -> bytes | None:
        try:
            return os.readlink(path)
        except OSError:
            return None

    def _of(self, path: bytes) -> tuple[set[bytes], set[bytes]]:
        entries, links, followed, current = set(), set(), 0, b"/"
        ahead = path.split(b"/")[::-1]
        while ahead and followed < 40:  # The kernel gives up there too.
            part = ahead.pop()
            if part in (b"", b"."):
                continue
            if part == b"..":
                current = os.path.dirname(current)
                continue
            if current == self.directory:
                entries.add(part)
            current = os.path.join(current, part)
            target = self.target_of(current)
            if target is not None:
                followed += 1
                # Those of the kernel are made when someone looks at them.
                if not current.startswith((self.directory + b"/", b"/proc/", b"/sys/")):
                    links.add(current)
                current = b"/" if target.startswith(b"/") else os.path.dirname(current)
                ahead += target.split(b"/")[::-1]
        return entries, links

    def _in_text(self, text: bytes, base: bytes | None) -> tuple[set[bytes], set[bytes], set[bytes]]:
        """For every path in it: the text itself, what an option is set to, or a part of a list or a script.

        And which entries are no directories, now at least. Not for a word, a text or a pattern, which name none.
        """
        entries, links, gone = set(), set(), set()
        if len(text) < PATH_MAX:  # The rest are the instructions agents were given.
            for path in {text, text.partition(b"=")[2], *re.split(SEPARATORS, text)} - {b""}:
                if base is not None or path.startswith(b"/"):
                    passed, followed = self.of(os.path.join(base or b"/", path))
                    entries |= passed
                    links |= followed
                    if path.startswith(b"/") or re.fullmatch(rb"[^\s/]+/\S*", path):
                        gone |= {entry for entry in passed if not re.search(rb"[*?$\[{]", entry)
                                 and not os.path.isdir(os.path.join(self.directory, entry))}
        return entries, links, gone


def script_of(arguments: list[bytes]) -> bytes | None:
    """The file a Python or a shell was started with, which is what releases consist of; None for code or a module."""
    program = re.fullmatch(rb"-?(?:(python)|(?:ba|da|k|z)?sh)[\d.]*", os.path.basename(arguments[0]))
    ahead = iter(arguments[1:] if program else ())
    for argument in ahead:
        if argument[:1] not in (b"-", b"+"):
            return argument
        if argument == b"-" or re.match(rb"-[A-Za-z]*[cm]" if program[1] else rb"-[A-Za-z]*[cs]", argument):
            return None
        if re.fullmatch(rb"-[A-Za-z]*[WX]" if program[1] else rb"[-+][A-Za-z]*[oO]", argument):
            next(ahead, None)  # What the option is set to.
    return None


def entries_named_by(process: str, directory: bytes, names: re.Pattern, pointers: set[str],
                     ways: Ways) -> tuple[set[str], set[bytes], set[bytes]]:
    """Entries of the releases directory a process runs from, holds open or was given.

    With the links it was given that say no release: those elsewhere, and names
    in the directory that are neither a release nor a pointer, or are no more.
    And every place its script may be unless it is an entry. The kernel reports the working
    directory, open files and loaded libraries as full paths. Arguments and
    environment come as they were typed, so relative ones are looked up from the
    working directory. A process may have left the one they were typed for: then
    the path leads nowhere, and what it says is all there is to go by.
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
    # A directory that was removed and made again is still the one it was started from.
    found = {os.fsdecode(name.removesuffix(b" (deleted)")).removeprefix(ASIDE) for name in re.findall(
        re.escape(directory) + rb"/([^/\n]+)", b"\n".join([raw["maps"], *links.values()]))}
    typed, environment = raw["cmdline"].split(b"\0"), raw["environ"].split(b"\0")
    arguments = set(typed)
    # A shell says in PWD where it started the process.
    bases = {links.get("cwd", b"/").removesuffix(b" (deleted)"),
             *(item[len(b"PWD="):] for item in environment if item.startswith(b"PWD="))}
    followed: set[bytes] = set()
    for text, base in (*((text, base) for text in arguments for base in bases), *((item, None) for item in environment)):
        entries, outside, gone = ways.in_text(text, base)
        entries = {entry.removeprefix(os.fsencode(ASIDE)) for entry in entries}
        found.update(os.fsdecode(entry) for entry in entries if names.fullmatch(entry))
        if not text.startswith(SAYS_NOTHING) and text != typed[0]:
            # Unless it was a directory, as the kernel says.
            followed |= outside | {os.path.join(directory, entry) for entry in gone
                                   if not names.fullmatch(entry) and os.fsdecode(entry) not in found}
    scripts: set[bytes] = set()
    script = script_of(typed)
    with contextlib.suppress(OSError):
        # In a container the same path is another file, and of a process of someone else nothing can be told.
        if script and os.path.samefile(f"{process}/root", "/"):
            scripts = {os.path.join(base, script) for base in bases}
            if any(ways.of(path)[0] for path in scripts):
                scripts.clear()
    # Nearly every process is done here.
    if not names.search(raw["cmdline"]) and not names.search(raw["environ"]):
        return found, followed, scripts

    for text in {*arguments, *(item.partition(b"=")[2] for item in environment)}:
        for match in names.finditer(text):
            name, before = os.fsdecode(match[0]), text[:match.start()]
            # The text may be the path itself, or hold it.
            parent = re.split(SEPARATORS, before[-PATH_MAX:])[-1]
            leading = [parent, before] if len(before) < PATH_MAX else [parent]
            paths = [os.path.join(base, path) for path in leading for base in bases]
            if any(match[0] in ways.of(path + match[0])[0] for path in paths):
                ours = True
            elif parent.startswith(b"/") or any(os.path.lexists(path + match[0]) for path in paths):
                ours = False  # Of some other directory.
            elif re.search(rb"\s", before):
                ours = False  # In a longer text, such as the instructions an agent was given.
            else:
                # A pointer is a common word, so its path has to look like ours.
                ours = bool(parent or text[match.end():match.end() + 1] == b"/") and (
                    name not in pointers or os.path.basename(os.path.normpath(parent or b".")) in (
                        b".", b"..", os.path.basename(directory)))
            if ours:
                found.add(name)
                if text == script:
                    scripts.clear()
    return found, followed, scripts


def process_ids() -> list[str]:
    return [entry for entry in os.listdir("/proc") if entry.isdigit()]


def changed_at(link: bytes) -> float:
    try:
        return os.lstat(link).st_ctime
    except OSError:
        return math.inf


def is_as_it_was(script: bytes, started: float) -> bool:
    """Is the file still there that a process was started with?"""
    try:
        status = os.stat(script)
    except OSError:
        return False
    if stat.S_ISDIR(status.st_mode) or status.st_ctime <= started - TICK:
        return True
    # Written right before the start, as a script that is made and run at once, or
    # put there right after it. Only the first one has been read since.
    return status.st_ctime <= started + TICK and status.st_atime > status.st_ctime


def releases_in_use(args: argparse.Namespace, manifest: dict) -> dict[str, set[int]]:
    """Releases some live process still runs from, or may, and those processes.

    The pointer moves on activation but running processes do not: on 2026-12-30
    the dashboard was still serving from a release activated twelve days before.
    The supervisor shows only the pointer it was started through. When it looked
    there is written down nowhere: a shell can turn into the program much later,
    and a program can look again at any time. So everything the pointer has named
    since the process started is kept until it ends. A service that is never
    restarted holds every release activated since, and `used_by` says which one.
    Where the record of the moves does not reach back that far, every release
    from before it is kept too: a missing record is no proof that one is unused.

    The same goes for any other link that was moved since the process started,
    wherever it leads now, for a name in the releases directory that is gone, and
    for a script that is gone or was replaced: it may have been such a link.
    Those keep every release that was there by then.

    Command lines are readable for every process. The other entries are readable
    only for our own, which is who runs releases.
    """
    releases = {entry.name.removeprefix(ASIDE) for entry in [*release_dirs(args.releases_dir), *left_aside(args.releases_dir)]}
    if not releases:
        return {}
    pointers = {POINTER_NAME, *(entry.name for entry in args.releases_dir.iterdir() if entry.is_symlink())}
    # Whole path components, so a release is not kept for a longer name.
    names = re.compile(rb"(?<![\w.-])(?:%s)(?![\w.-])" % b"|".join(
        re.escape(os.fsencode(name)) for name in sorted(pointers | releases)))
    directory = os.fsencode(args.releases_dir.resolve())
    pointer = os.path.join(directory, os.fsencode(POINTER_NAME))
    moves, since = pointer_moves(manifest, args.audit_log, args.releases_dir / POINTER_NAME)
    ways = Ways(directory)
    booted = time.time() - time.clock_gettime(time.CLOCK_BOOTTIME)
    used: dict[str, set[int]] = {}
    for pid in process_ids():
        found, links, scripts = entries_named_by(f"/proc/{pid}", directory, names, pointers, ways)
        try:
            # Counted from the end of the name, which may hold spaces itself.
            ticks = int(Path("/proc", pid, "stat").read_bytes().rpartition(b")")[2].split()[19])
        except (IndexError, OSError):
            continue  # It has just ended.
        started = booted + ticks / os.sysconf("SC_CLK_TCK")
        held = found - pointers
        # Until when it may have been led to a release nothing tells of any more.
        unknown = [moved for moved in map(changed_at, links) if moved > started - TICK]
        if scripts and not any(is_as_it_was(script, started) for script in scripts):
            unknown.append(started)
        if found & pointers - {POINTER_NAME}:
            unknown.append(math.inf)  # Nobody writes down where these led before.
        elif POINTER_NAME in found:
            held |= {left for moved, left in moves if moved >= started - CLOCK_SLACK}
            if started < since and changed_at(pointer) > started - TICK:
                unknown.append(since)
        if unknown:
            held |= {name for name in releases if args.created.get(name, 0) <= max(unknown) + CLOCK_SLACK}
        for name in held:
            used.setdefault(name, set()).add(int(pid))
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


def content_of(path: Path):
    if path.is_symlink():
        return os.readlink(path)
    if path.is_dir():  # Git shows a repository inside the release as one entry.
        return {entry.name: content_of(entry) for entry in path.iterdir() if entry.name != ".git"}
    return path.stat().st_mode, hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else None


def checkout_state(release: Path, ends: float) -> tuple[str, str, dict] | None:
    """The commit and the branch a release has checked out, and every file that is not as committed.

    With what the file holds: a file that already differed looks the same to git
    after another change. A file git was told not to compare any more counts as
    one that differs. Of the ignored files only the ones among the tooling count,
    and no bytecode, because verification itself writes others.

    None for a plain directory outside git. Raises for what a removal leaves
    behind when it stops halfway: git has forgotten the worktree, or files are
    missing from it. And when git has not answered by `ends`.
    """
    def git(*command: str) -> subprocess.CompletedProcess:
        try:
            return run_git("-C", str(release), *command, seconds=max(0.0, ends - time.monotonic()))
        except subprocess.TimeoutExpired as exc:
            raise RuntimeError(f"release cannot be read, git did not answer in time: {release.name}") from exc

    top = git("rev-parse", "--show-toplevel")
    if top.returncode != 0 and not os.path.lexists(release / ".git"):
        return None
    # Without its own .git, a release directory answers for the repository around it.
    if top.returncode != 0 or Path(top.stdout.rstrip("\n")).resolve() != release.resolve():
        raise RuntimeError(f"release is not a complete checkout: {release.name}")
    head = git("rev-parse", "HEAD")
    branch = git("rev-parse", "--symbolic-full-name", "HEAD")  # HEAD again when on none.
    listed = git("ls-files", "-v", "-z")
    changes = git("status", "--porcelain", "-z", "--untracked-files=all", "--ignored")
    for result in (head, branch, listed, changes):
        if result.returncode != 0:
            raise RuntimeError(f"release cannot be read by git: {release.name}: {result.stderr.strip()}")
    changed = [entry[2:] for entry in listed.stdout.split("\0")[:-1] if not entry.startswith("H ")]
    missing = sum(not os.path.lexists(release / name) for name in changed)
    entries = iter(changes.stdout.split("\0")[:-1])
    for entry in entries:
        state, name = entry[:2], entry[3:]
        if "R" in state or "C" in state:
            next(entries)  # The name it had before.
        if "D" in state:
            missing += 1
        elif "__pycache__" not in name and (state != "!!" or name.startswith(TOOLING)):
            changed.append(name)
    if missing:
        raise RuntimeError(f"release is missing {missing} of its files, restore them first: {release.name}")
    try:
        return head.stdout.strip(), branch.stdout.strip(), {name: content_of(release / name) for name in changed}
    except OSError as exc:
        raise RuntimeError(f"release cannot be read: {release.name}: {exc}") from exc


def named_commit(release: Path) -> str | None:
    """The commit a release was made for, where its name says so."""
    name = re.fullmatch(r"orchestrator-([0-9a-f]{12,40})", release.name.removeprefix(ASIDE))
    return name and name[1]


def reviewed_state(release: Path, ends: float) -> tuple[str, str, dict]:
    """`checkout_state` of a release that has to be as it was reviewed.

    `reviewed_release.py` verifies a release itself and hands over no state. It
    accepts only the commit in the name, on no branch, and tooling as committed,
    so that is what has to be there now.
    """
    checkout = checkout_state(release, ends)
    if (checkout is None or not checkout[0].startswith(named_commit(release) or "") or checkout[1] != "HEAD"
            or any(name.startswith(TOOLING) for name in checkout[2])):
        raise RuntimeError(f"release is not as it was reviewed: {release.name}")
    return checkout


def activate(args: argparse.Namespace) -> int:
    target = args.releases_dir / args.release
    if not target.is_dir() and args.releases_dir.is_dir():
        with activation_lock(args.releases_dir) as lock:  # A prune may look at it just now, and keep it.
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
            args.clock = TimeLimit(args.time_limit)
            for left in settle(args):
                if "error" in left:
                    print(f"WARNING: {left['release']}: {left['error']}", file=sys.stderr)
    if not target.is_dir() or not target.name.startswith("orchestrator-"):
        print(f"ERROR: release does not exist: {target}", file=sys.stderr)
        return 2
    try:
        # Before verification, so that what was verified is what gets selected.
        checkout = checkout_state(target, time.monotonic() + SELECTION_LIMIT)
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


def lock_by(lock, ends: float) -> None:
    while True:
        try:
            return fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if time.monotonic() >= ends:
                raise RuntimeError("release selector is locked by another activation or a prune") from None
            time.sleep(0.1)


def select_release(args, target, *, verified, expected=None, checkout=None):
    ends = time.monotonic() + SELECTION_LIMIT
    # Not for the way back to the release that ran until just now: a supervisor
    # that is stopped has to get its old release again.
    reviewed = verified and checkout is None
    if reviewed:
        checkout = reviewed_state(target, ends)
    with activation_lock(args.releases_dir) as lock:
        if reviewed:
            # The supervisor is stopped. It gets its old release back when this fails.
            lock_by(lock, ends)
        else:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
            ends = time.monotonic() + SELECTION_LIMIT
        # The caller looked before waiting; a prune may have held the lock.
        if not target.is_dir():
            raise RuntimeError(f"release was removed before it could be selected: {target.name}")
        if checkout is not None and checkout_state(target, ends) != checkout:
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
        manifest["pointer"] = identity_of(pointer)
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


def worktree_command(repo_root: Path, *command: str, seconds: float | None = None) -> str | None:
    """Run `git worktree ...`; the error text, or None when it worked.

    A git that cannot even start, or does not end, is one more error of this
    release. It must not end the pass.
    """
    try:
        return git_error(run_git("-C", str(repo_root), "worktree", *command, seconds=seconds))
    except subprocess.TimeoutExpired as exc:
        return f"git worktree {command[0]} timed out after {exc.timeout:.0f} seconds"
    except (OSError, subprocess.SubprocessError) as exc:
        return f"git worktree {command[0]} did not run: {exc}"


def git_error(result: subprocess.CompletedProcess) -> str | None:
    return None if result.returncode == 0 else result.stderr.strip() or f"git ended with {result.returncode}"


def registration(args: argparse.Namespace, release: Path) -> Path:
    """The directory git keeps for this worktree: its HEAD, index, logs and lock."""
    result = run_git("-C", str(release), "rev-parse", "--absolute-git-dir", seconds=args.clock.call())
    entry = Path(result.stdout.removesuffix("\n"))
    # Each has to name the other, or it is the one of some other worktree.
    if (result.returncode != 0 or entry.parent.name != "worktrees" or not (entry / "gitdir").is_file()
            or Path(entry, os.fsdecode((entry / "gitdir").read_bytes()).rstrip("\n")).resolve() != release.resolve() / ".git"):
        raise RuntimeError(f"not a complete worktree: {release}: {result.stderr.strip()}")
    return entry


def undeletable(tree: Path) -> str | None:
    """Why the tree cannot be deleted whole, or None.

    A removal finds out halfway, and by then files are gone.
    """
    pending = [tree]
    if not os.access(tree.parent, os.W_OK | os.X_OK):
        return f"no permission to delete from {tree.parent}"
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


def holds_a_repository(release: Path) -> bool:
    """Is there another checkout below the release, of whatever repository?

    Git does not report one in an ignored directory, and the list of worktrees
    does not know those of other repositories.
    """
    def fail(exc: OSError) -> None:
        raise exc

    for directory, folders, files in os.walk(release, onerror=fail):
        names = {*folders, *files}
        if (".git" in names and directory != str(release)) or {"HEAD", "objects", "refs"} <= names:
            return True
    return False


def lift_lock(entry: Path) -> str | None:
    """Take the lock of a worktree away and say what was on it; None if there was none.

    In one step, so that it is the lock taken away that is looked at. With `git
    worktree unlock` it may be another one that came in between.
    """
    try:
        (entry / "locked").rename(entry / LIFTED)
    except FileNotFoundError:
        return None
    return os.fsdecode((entry / LIFTED).read_bytes()).rstrip("\n")


def restore_lock(entry: Path) -> None:
    """Undo `lift_lock`. A lock that someone else put on in the meantime stays."""
    with contextlib.suppress(FileNotFoundError):
        with contextlib.suppress(FileExistsError):
            os.link(entry / LIFTED, entry / "locked")
        (entry / LIFTED).unlink()


def contents(directory: Path) -> dict[str, list[int]]:
    """Everything below a directory, parents first: mode, inode, size, and the times of the last changes."""
    found = {}
    pending = [str(directory)]
    while pending:
        with os.scandir(pending.pop()) as entries:
            for entry in entries:
                status = entry.stat(follow_symlinks=False)
                found[entry.path[len(str(directory)) + 1:]] = [
                    status.st_mode, status.st_ino, status.st_size, status.st_mtime_ns, status.st_ctime_ns]
                if stat.S_ISDIR(status.st_mode):
                    pending.append(entry.path)
    return found


def write_plan(release: Path, entry: Path) -> Path:
    """Write down how to put the release back, in the directory it is to be set aside in.

    With what git keeps for the worktree, because git drops that before the files go.
    """
    container = release.with_name(ASIDE + release.name)
    status = release.stat()
    kept = {name: [base64.b64encode((entry / name).read_bytes()).decode(), facts[0], facts[3]]
            for name, facts in contents(entry).items() if stat.S_ISREG(facts[0])}
    plan = {"release": release.name, "entry": str(entry), "registration": kept, "mode": status.st_mode,
            "modified": status.st_mtime_ns, "contents": contents(release), ".git": (release / ".git").read_text(encoding="utf-8")}
    container.mkdir(mode=0o700)
    try:
        save_plan(container, plan)
    except BaseException:
        clear(container)
        raise
    return container


def save_plan(container: Path, plan: dict) -> None:
    (container / UNFINISHED).write_text(json.dumps(plan), encoding="utf-8")
    (container / UNFINISHED).replace(container / PLAN)


def clear(container: Path) -> bool:
    """Take the directory away if there is nothing in it, or only a plan that was not finished.

    Such a plan is from a removal only if the release has not been moved.
    """
    found = os.listdir(container)
    if found and not (found == [UNFINISHED] and container.with_name(container.name.removeprefix(ASIDE)).is_dir()):
        return False
    (container / UNFINISHED).unlink(missing_ok=True)
    container.rmdir()
    return True


def read_plan(container: Path) -> dict:
    plan = json.loads((container / PLAN).read_text(encoding="utf-8"))
    if ASIDE + plan["release"] != container.name:
        raise ValueError(f"its plan is for {plan['release']}")
    return plan


def take_apart(container: Path, plan: dict) -> None:
    """Take every file out of the tree and remove its directories.

    That needs whatever deleting them needs. So if anything stands in the way it
    does so here, while all of it can still be put back.
    """
    tree, loose = container / "tree", container / "loose"
    if contents(tree) != plan["contents"]:
        raise RuntimeError("it changed while it was looked at")
    loose.mkdir()
    for number, (name, facts) in enumerate(plan["contents"].items()):
        if not stat.S_ISDIR(facts[0]):
            os.rename(tree / name, loose / str(number))
    for name, facts in reversed(plan["contents"].items()):
        if stat.S_ISDIR(facts[0]):
            os.rmdir(tree / name)


def discard(container: Path, plan: dict) -> None:
    """Delete the files that were taken out. The plan goes last: as long as it is there, `put_back` works.

    And the tree before the directory of the files, which says that it is not whole.
    """
    changed = changed_since(container, plan)
    if changed is not None:
        raise RuntimeError(f"{changed} changed while git dropped its entry")
    loose = container / "loose"
    loose.chmod(0o700)
    for number, facts in enumerate(plan["contents"].values()):
        if not stat.S_ISDIR(facts[0]):
            os.unlink(loose / str(number))
    (container / "tree").rmdir()
    loose.rmdir()
    (container / PLAN).unlink()


def restore_registration(entry: Path, files: dict[str, list]) -> None:
    """Give back to git what it dropped of the worktree. What is there stays, a lock too."""
    if not entry.parent.parent.is_dir():
        raise FileNotFoundError(errno.ENOENT, "its repository is not there", str(entry.parent.parent))
    with contextlib.suppress(FileNotFoundError):
        if (entry / "gitdir").read_bytes() != base64.b64decode(files["gitdir"][0]):
            raise FileExistsError(errno.EEXIST, "git has another worktree of this name now", str(entry))
    restore_lock(entry)
    # The lock first: with it, git does not take the rest for a leftover.
    for name in sorted(files, key=lambda name: name != "locked"):
        content, mode, modified = files[name]
        if not os.path.lexists(entry / name):
            (entry / name).parent.mkdir(parents=True, exist_ok=True)
            temporary = entry / f"{name}.removing"
            temporary.write_bytes(base64.b64decode(content))
            make_like(temporary, mode, modified)
            temporary.rename(entry / name)


def make_like(path: Path, mode: int, modified: int) -> None:
    """What was made again looks as it did. What was not made again may be of another user, and needs less."""
    status = path.stat()
    if status.st_mode != mode:
        path.chmod(stat.S_IMODE(mode))
    if status.st_mtime_ns != modified:
        with contextlib.suppress(PermissionError):
            os.utime(path, ns=(modified, modified))


def put_back(args: argparse.Namespace, container: Path, plan: dict) -> None:
    """Undo a removal, however far it got, so that the release is as it was: files, registration and lock.

    Every step can be repeated, for a pass that is killed here.
    """
    tree, release = container / "tree", container.with_name(plan["release"])
    restore_registration(Path(plan["entry"]), plan["registration"])
    if tree.exists() or not release.exists():
        # Somebody has worked in it otherwise, and then it counts as new.
        untouched = changed_since(container, plan) is None
        if (container / "loose").exists() or not tree.exists():
            refill(args, container, plan)
        make_like(tree, plan["mode"], plan["modified"] if untouched else tree.stat().st_mtime_ns)
        tree.rename(release)
    (container / PLAN).unlink()
    container.rmdir()


def refill(args: argparse.Namespace, container: Path, plan: dict) -> None:
    """Undo `take_apart`, and `discard` as far as that goes.

    What had been deleted already was as committed or ignored. Git gives back the former.
    """
    tree, loose, lost = container / "tree", container / "loose", []
    loose.mkdir(exist_ok=True)  # First and gone last, because it says that the tree is not whole.
    loose.chmod(0o700)
    tree.mkdir(exist_ok=True)
    for number, (name, facts) in enumerate(plan["contents"].items()):
        if stat.S_ISDIR(facts[0]):
            (tree / name).mkdir(exist_ok=True)
        elif not os.path.lexists(tree / name):
            try:
                os.rename(loose / str(number), tree / name)
            except FileNotFoundError:
                lost.append(name)
    if lost:
        save_plan(container, {**plan, "lost": plan.get("lost", []) + lost})  # They will be other files than these were.
        if not (tree / ".git").exists():
            (tree / ".git").write_text(plan[".git"], encoding="utf-8")
        place = (f"--git-dir={plan['entry']}", f"--work-tree={tree}", "-C", str(tree))
        # It says that the rest is there already, and leaves it alone.
        run_git(*place, "checkout-index", "--all", "--quiet", seconds=args.clock.call())
        missing = run_git(*place, "ls-files", "--deleted", seconds=args.clock.call())
        if missing.returncode != 0 or missing.stdout:
            raise RuntimeError(f"files are missing that git did not give back: {missing.stderr or missing.stdout}"[:300])
    for name, facts in reversed(plan["contents"].items()):
        if stat.S_ISDIR(facts[0]):
            make_like(tree / name, facts[0], facts[3])
    loose.rmdir()


def changed_since(container: Path, plan: dict) -> str | None:
    """Something in there that the removal did not put there, or that is not as it was left; None if there is nothing."""
    known = {PLAN: None, UNFINISHED: None, "tree": None, "loose": None}
    for number, (name, facts) in enumerate(plan["contents"].items()):
        known[f"tree/{name}"] = known[f"loose/{number}"] = facts
    # Git gave these back. It left alone what was there already.
    known.update((f"tree/{name}", None) for name in plan.get("lost", []))
    for name, facts in contents(container).items():
        # Moving a file changes the last of its times, and one in a directory all of the directory's.
        if name not in known or (not stat.S_ISDIR(facts[0]) and known[name] and facts[:4] != known[name][:4]):
            return name
    return None


def settle(args: argparse.Namespace) -> list[dict]:
    """Put back the releases a killed pass left aside, for this pass to judge as any other; what stays aside.

    No file of a release is deleted here. A directory that only has such a name, or
    that somebody has worked in since, is not ours to move either.
    """
    stays = []
    for container in sorted(path for path in args.releases_dir.glob(ASIDE + "*") if path.is_dir() and not path.is_symlink()):
        left = {"release": container.name, "path": str(container), "eligible": False, "reason": "left_aside",
                "cleanup_action": "none"}
        try:
            if clear(container):
                continue
            if not (container / PLAN).exists():
                stays.append({**left, "reason": "not_from_a_removal"})
                continue
            plan = read_plan(container)
            restore_registration(Path(plan["entry"]), plan["registration"])  # In any case, or git forgets it.
            changed = changed_since(container, plan)
            if changed is None:
                put_back(args, container, plan)
                continue
            left["error"] = f"left aside, {changed} in it is not from the removal"
        except (KeyError, OSError, RuntimeError, TypeError, ValueError, subprocess.SubprocessError) as exc:
            left["error"] = f"left aside: {type(exc).__name__}: {exc}"
        stays.append(left)
    return stays


def keep(candidate: dict, reason: str) -> None:
    candidate.update({"eligible": False, "reason": reason, "cleanup_action": "none"})


def too_late(args: argparse.Namespace) -> str | None:
    """Why no more removal may start in this pass, or None."""
    if told_to_stop():
        return "not started, the pass was told to stop"
    return None if args.clock.allows_a_removal() else "not started, no time left in this pass"


def remove_release(args: argparse.Namespace, candidate: dict) -> None:
    """Remove one release worktree, or leave it as it was and record why.

    The list is from before the earlier removals, which take their time, and the
    activation lock binds neither a person at git nor a process that starts now.
    Whatever is checked in place can change before it is acted upon. So a release
    that may still go is set aside first: nobody finds it by the path they know any
    more, and what the last look says stays true. All that can fail comes next and
    can be undone. Git has the last word, and only then a file is deleted.
    """
    release = Path(candidate["path"])
    entry = registration(args, release)
    reason = unclean(args, release, release, entry)
    error = None if reason else undeletable(release) or undeletable(entry)
    reason = protection(args, release, survey(args)) or reason
    if reason is not None:
        keep(candidate, reason)
        return
    error = error or too_late(args)
    if error is not None:
        candidate["error"] = error
        return

    container = write_plan(release, entry)
    plan, tree = read_plan(container), container / "tree"
    removed = False
    try:
        release.rename(tree)
        # Processes first: when none is inside, none gets in, and nothing in it changes.
        reason = protection(args, release, survey(args), tree) or unclean(args, release, tree, entry)
        if reason is None:
            take_apart(container, plan)
            if lift_lock(entry) not in {None, *ROUTINE_LOCK_REASONS}:
                reason = "held_by_lock"
            else:
                # Never --force: git refuses if someone locked the worktree just now.
                # The files are elsewhere, so only its entry for them goes.
                error = worktree_command(args.repo_root, "remove", str(release), seconds=args.clock.call())
                if entry.is_dir():
                    error = error or "git kept its entry for the worktree"
                else:
                    discard(container, plan)
                    removed = True
                    container.rmdir()
    except Exception as exc:
        error = f"{type(exc).__name__}: {exc}"
    finally:
        try:
            if not removed:
                put_back(args, container, plan)
        except (OSError, RuntimeError, subprocess.SubprocessError) as exc:
            error = f"{f'{error}; ' if error else ''}left aside at {container}: {exc}"
        candidate["removed"] = removed
        if reason is not None:
            keep(candidate, reason)
        if error is not None:
            candidate["error"] = error


def prune(args: argparse.Namespace) -> int:
    args.clock = TimeLimit(args.time_limit)
    if not args.apply:
        return _prune(args)
    # Activation takes the same lock and looks again once it has it, so it
    # cannot select a release that was judged unused and is being removed.
    with activation_lock(args.releases_dir) as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        return _prune(args)


def survey(args: argparse.Namespace) -> tuple[set[str], dict[Path, str | None], dict[str, set[int]]]:
    """What decides about every release: kept by policy, registered with git, in use.

    Processes come last, because those that start while git answers count too.
    """
    worktrees = registered_worktrees(args.repo_root, args.clock.call())
    manifest = load_manifest(args.manifest)
    return protected_names(manifest, args.releases_dir, args.keep), worktrees, releases_in_use(args, manifest)


def age_of(release: Path) -> float:
    return max(0, datetime.now(timezone.utc).timestamp() - release.stat().st_mtime)


def protection(args: argparse.Namespace, release: Path, facts: tuple, aside: Path | None = None) -> str | None:
    """Why a release stays whatever its files look like, or None. They may be at `aside` now."""
    protected, worktrees, in_use = facts
    path = release.resolve()
    if release.name in protected:
        return "retained_by_policy"
    if age_of(aside or release) < args.min_age_hours * 3600:
        return "grace_period"
    if release.name in in_use:
        return "in_use"
    if any(path in other.parents for other in worktrees):
        return "nested_git_worktree"
    if path not in worktrees:
        return "unregistered_directory"
    if worktrees[path] is not None and worktrees[path] not in ROUTINE_LOCK_REASONS:
        return "held_by_lock"
    return None


def unclean(args: argparse.Namespace, release: Path, aside: Path | None = None, entry: Path | None = None) -> str | None:
    """Why a release stays because of what is in it, or None. When it is at `aside`, git has to be told its `entry`."""
    place = aside or release
    told = (f"--git-dir={entry}", f"--work-tree={place}") if entry else ()

    def git(*command: str) -> str:
        result = run_git(*told, "-C", str(place), *command, seconds=args.clock.call())
        result.check_returncode()
        return result.stdout

    try:
        entry = entry or registration(args, release)
        # The second lists the files git was told not to compare any more.
        tracked = [] if git("status", "--porcelain") else git("ls-files", "-v", "-s").splitlines()
        if not tracked or any(not line.startswith("H ") for line in tracked):
            return "dirty_git_worktree"
        # `git worktree remove` refuses these, but it does not get to see the files.
        if any(line.startswith("H 160000 ") for line in tracked):
            return "holds_submodules"
        if contents(entry).keys() - ORDINARY_GIT_FILES:
            return "holds_git_data"
        # Nothing else leads to a commit made here on no branch, or left again since.
        made = {name for file in ("HEAD", "ORIG_HEAD", "logs/HEAD") if (entry / file).is_file()
                for name in re.findall(rb"\b[0-9a-f]{40,64}\b", (entry / file).read_bytes())}
        reviewed = named_commit(release)
        if git("rev-list", "--ignore-missing", "--max-count=1", "HEAD", *map(os.fsdecode, sorted(made)), "--not",
               *([reviewed] if reviewed else []), "--branches", "--remotes", "--tags", "--"):
            return "commits_on_no_branch"
    except (RuntimeError, subprocess.CalledProcessError):
        return "unreadable_git_worktree"
    return "nested_git_worktree" if holds_a_repository(place) else None


def judge(args: argparse.Namespace, release: Path, facts: tuple) -> dict:
    """Whether retention may remove a release, and why not."""
    reason = protection(args, release, facts) or unclean(args, release)
    entry = {"release": release.name, "path": str(release), "age_seconds": int(age_of(release)),
             "eligible": reason is None, "reason": reason,
             "cleanup_action": "git_worktree_remove" if reason is None else "none"}
    if reason == "in_use":
        entry["used_by"] = sorted(facts[2][release.name])
    return entry


def remove_eligible(args: argparse.Namespace, payload: dict) -> None:
    """Remove what may go, and record it."""
    eligible = [candidate for candidate in payload["releases"] if candidate["eligible"]]
    # Written first as well, so a pass killed halfway still leaves a trace.
    _audit(args, {"ts": payload["ts"], "mode": "apply_started", "eligible": [item["release"] for item in eligible]})
    try:
        for candidate in eligible:
            candidate["removed"] = False
            error = too_late(args)
            # A release that cannot be removed must not shield the ones after
            # it: one locked worktree used to end the pass, every pass.
            try:
                if error is None:
                    remove_release(args, candidate)
            except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
                error = str(exc)
            if error is not None:
                candidate["error"] = error
    finally:
        _audit(args, payload)


def _prune(args: argparse.Namespace) -> int:
    candidates = []
    if args.apply:
        with stop_signals_held():
            candidates = settle(args)
    try:
        # Once and before anything is touched. A release that comes later has no time, which counts as long ago.
        args.created = created_at(release_dirs(args.releases_dir), args.clock.call())
        facts = survey(args)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
        report_errors(candidates)
        print(f"ERROR: nothing was removed: {exc}", file=sys.stderr)
        return 1
    for release in release_dirs(args.releases_dir):
        try:
            candidates.append(judge(args, release, facts))
        except (OSError, subprocess.SubprocessError) as exc:
            candidates.append({"release": release.name, "path": str(release), "eligible": False,
                               "reason": "check_failed", "cleanup_action": "none", "error": str(exc)})

    payload = {"ts": now(), "mode": "apply" if args.apply else "dry_run", "protected": sorted(facts[0]), "releases": candidates}
    if args.apply:
        with stop_signals_held():
            remove_eligible(args, payload)
    else:
        _audit(args, payload)
    failed = report_errors(candidates)
    print(json.dumps(payload, indent=2, sort_keys=True))
    return 1 if failed else 0


def report_errors(candidates: list[dict]) -> bool:
    failed = [candidate for candidate in candidates if "error" in candidate]
    for candidate in failed:
        print(f"ERROR: {candidate['release']}: {candidate['error']}", file=sys.stderr)
    return bool(failed)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo-root", type=Path, default=SOURCE_ROOT)
    parser.add_argument("--artifact-root", type=Path)
    parser.add_argument("--keep", type=int, default=3, help="active/rollback releases retained by recency")
    parser.add_argument("--min-age-hours", type=float, default=24, help="never remove a release newer than this grace period")
    parser.add_argument("--apply", action="store_true", help="delete eligible releases; default is dry-run")
    parser.add_argument("--time-limit", type=float, default=270, help="seconds after which prune has ended by itself")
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
    if args.time_limit <= 0:
        parser.error("--time-limit must be positive")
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
