#!/usr/bin/env python3
"""Manage immutable orchestrator releases without deleting live evidence."""

from __future__ import annotations

import argparse
import errno
import fcntl
import functools
import json
import os
import re
import subprocess
import sys
import time
from collections.abc import Callable, Iterable, Iterator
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


def stat_fields(process: Path) -> list[bytes]:
    """The fields of a process's status, from its state on."""
    # The command name may hold spaces and brackets, so count from its end. The
    # kernel cuts it at 15 bytes, which can be the middle of a character.
    return (process / "stat").read_bytes().rpartition(b")")[2].split()


def is_fork(fields: list) -> bool:
    """Whether a process never turned into another program: it still runs what its parent had loaded, whenever that was."""
    return bool(int(fields[6]) & 0x40)  # PF_FORKNOEXEC


def loaded_since(process: Path) -> float:
    """The earliest a process can have loaded the program it runs, as a wall-clock timestamp.

    Only a lower limit: a process keeps the time it was born when it turns into
    another program, so it may be older than the release it runs from.
    """
    fields = stat_fields(process)
    if is_fork(fields):
        return 0.0
    return time.time() - time.clock_gettime(time.CLOCK_BOOTTIME) + int(fields[19]) / os.sysconf("SC_CLK_TCK")


# What may stand before or after a path within an argument: the name of an
# option or a variable, the next entry in a list, a quote. In a program, more.
# With each, how a path begins: its first name up to such a mark.
MARKS, HEAD = re.compile(rb"[:=,'\"]"), re.compile(rb"/*([^/:=,'\"]*)")
PROGRAM_MARKS, PROGRAM_HEAD = re.compile(rb"[^\w./-]"), re.compile(rb"/*([\w.-]*)")
# The option that the text of a program follows, or is part of.
PROGRAM_OPTION = re.compile(rb"-\w*[ceE]|--eval\b")
SHORT_OPTION = re.compile(rb"-\w")  # Its value may follow it directly.
# What separates the entries in a list of paths, and how a line begins that
# quotes one: `PATH=/one:/two` below the first line is part of a prompt.
LIST_MARKS, QUOTED_LIST = re.compile(rb"[:,]"), re.compile(rb"\s*-*[\w.-]+=")
# The way to a folder that a process has open, and that folder. The way is the
# same when the process has exited, or has another folder open by now.
WAY_TO_OPEN_FOLDER = re.compile(rb"/proc/\d+(?:/task(?:/\d+)?)?(?:/fd)?")
OPEN_FOLDER = re.compile(rb"/proc/\d+(?:/task/\d+)?/(?:cwd|root|fd/\d+)")

# Reading that fails like this has found nothing: the process has exited, or the
# path leads nowhere. Being refused is no such answer: it may well lead somewhere.
NOTHING = {errno.ENOENT, errno.ENOTDIR, errno.ESRCH, errno.ELOOP, errno.ENAMETOOLONG}


def look(read: Callable, *args):
    """What a read gives, or None if there is nothing to read.

    Any other failure is not an answer. It is tried again, and then raised: a
    release is unused only when all that could say otherwise has been read.
    """
    for tries_left in (2, 1, 0):
        try:
            return read(*args)
        except OSError as exc:
            if exc.errno in NOTHING:
                return None
            if exc.errno == errno.EINVAL or not tries_left:  # EINVAL: it is not a link.
                raise


def look_along(read: Callable, path: bytes):
    """What reading a path that a process names gives, or None if it leads nowhere.

    A folder of another user that is closed to us is closed to our processes too,
    and so is a process that refuses. One of our own may have been open when the
    process went through it, and one that lets us through did not refuse the path.
    """
    try:
        return look(read, path)
    except PermissionError:
        folder = os.path.dirname(path)
        while not os.path.exists(folder):  # Closed above it.
            folder = os.path.dirname(folder)
        if of_process := re.match(rb"/proc/\d+", folder):
            closed = refuses(Path(os.fsdecode(of_process[0])))
        else:
            closed = os.stat(folder).st_uid != os.geteuid() and not os.access(folder, os.X_OK)
        if not closed:
            raise
        return None


def refuses(process: Path) -> bool:
    """Whether a process shows us its command line and nothing else.

    The kernel decides once for its variables, its memory and all its links, so
    another user's process or a login session refuses every one of them. If one
    can be read, we may look, and any other that is refused is a failed read.
    """
    for read, name in ((os.readlink, "cwd"), (os.readlink, "exe"), (Path.read_bytes, "environ")):
        try:
            look(read, process / name)
            return False
        except PermissionError:
            pass
    return True


def has_exited(process: Path) -> bool:
    """Whether a process uses nothing any more. While it ends, and until somebody has waited for it, it still refuses some reads.

    Its first thread answers for all of them. When that one has ended, the others
    mostly are about to, so they get half a second; if they stay, it is alive.
    """
    try:
        for _ in range(10):
            fields = look(stat_fields, process)
            if not fields or not int(fields[6]) & 0x4:  # PF_EXITING
                return not fields
            if int(fields[17]) < 2:
                return True
            time.sleep(0.05)
    except OSError:
        pass
    return False


def public_status(process: Path) -> dict[bytes, list[bytes]]:
    """What a process shows to everybody: its name, its parent, its users and groups. Nothing when it has exited."""
    lines = (look((process / "status").read_bytes) or b"").splitlines()
    return {name: value.split() for name, _, value in (line.partition(b":") for line in lines)}


def parent_of(process: Path) -> Path:
    return process.parent / os.fsdecode(public_status(process).get(b"PPid", [b"0"])[0])


def signs_us_in(process: Path) -> bool:
    """Whether a process that runs as us belongs to a login: systemd for the user, our half of sshd, or an ssh-agent.

    They refuse, stay for as long as somebody is logged in, and run no release. A
    service may have any name and any parent, so each has to show what only the
    system can have given it: its place, a parent that is root, a foreign group.
    """
    if re.search(rb"/user@\d+\.service/init\.scope$", look((process / "cgroup").read_bytes) or b"", re.M):
        return True  # Only systemd itself is there. What it starts has a place of its own.
    own, parent = public_status(process), public_status(parent_of(process))
    if own.get(b"Name") == [b"ssh-agent"]:  # Its file is installed with a group of its own, and that one is kept.
        return own[b"Gid"][2] != str(os.getegid()).encode()
    if parent.get(b"Name") in ([b"sshd"], [b"sshd-session"]) and parent[b"Uid"][1] == b"0":
        return is_fork(look(stat_fields, process) or [0] * 7)
    return False


def started_by_ours(process: Path) -> bool:
    """Whether the parent of a process lets us look: that of a login session, a service or a container does not."""
    parent = parent_of(process)
    return parent.name != "0" and not refuses(parent)


def may_use_a_release(process: Path) -> bool:
    """Whether a process that refuses may do so. Of other users' only one we started: the rest are the system's, and always there."""
    if str(os.geteuid()).encode() in public_status(process).get(b"Uid", ()):
        return not signs_us_in(process)
    return started_by_ours(process)


@functools.lru_cache(maxsize=None)
def entries(folder: bytes, head: re.Pattern | None = None) -> frozenset[bytes] | None:
    """The names in a directory, or how they begin, if it can be listed.

    Read once per pass: a long program has thousands of places where a path may
    begin or end, and hardly any of them is one.
    """
    try:
        return frozenset(head.match(name)[1] if head else name for name in [b".", b"..", *os.listdir(folder)])
    except OSError:
        return None


def steps(path: bytes, here: bytes | None, links: dict[bytes, bytes | None]) -> Iterator[tuple[bytes, bytes, bytes | None, list[bytes]]]:
    """What a path leads through: each folder and the name in it, where that name leads, and what is left after it, last first.

    Goes link by link, as the kernel does. Resolving the path at once would only
    tell where it leads today, and not that it went through the pointer; and the
    kernel answers `/proc/self` for whoever asks, which is not the process that
    names the path. A name that is no link leads to None, one that is not there
    to an empty path. A relative path leads through nothing if the process does
    not say where it is.
    """
    at, left, followed = b"/" if path.startswith(b"/") else here, path.split(b"/")[::-1], 0
    while left and at:
        part = left.pop()
        if part in (b"", b"."):
            continue
        if part == b"..":
            at = os.path.dirname(at)
            continue
        folder, at = at, os.path.join(at, part)
        if at not in links:
            try:
                links[at] = look_along(os.readlink, at) or b""
            except OSError as exc:
                if exc.errno != errno.EINVAL:
                    raise
                links[at] = None
        target = links[at]
        yield folder, part, target, left
        if target is None or WAY_TO_OPEN_FOLDER.fullmatch(at):
            continue
        followed += 1
        if not target or followed > 40:
            break
        at = b"/" if target.startswith(b"/") else folder
        left.extend(target.split(b"/")[::-1])


def is_there(path: bytes, here: bytes | None, links: dict[bytes, bytes | None]) -> bool:
    """Whether a path is there for the process that names it. A link is, wherever it leads."""
    step = None
    for step in steps(path, here, links):
        if step[2] != b"" and not {*step[3]} - {b"", b".", b".."}:
            return True
    return step is None and (path.startswith(b"/") or here is not None)


def readings(path: bytes, here: bytes | None, links: dict[bytes, bytes | None]) -> list[bytes]:
    """A path, and what it says after each folder on its way that a process has open.

    That process has another folder open by now, or it has exited, and then the
    link does not say what the path meant. What follows it is read like any path
    that is relative to a folder.
    """
    found = [path]
    for path in found:  # Grows as it goes. Links may lead back to the start, so no more than the kernel follows.
        for folder, name, _, left in steps(path, here, links):
            if len(found) < 40 and OPEN_FOLDER.fullmatch(os.path.join(folder, name)):
                rest = b"/".join(left[::-1]).lstrip(b"/")
                if rest:
                    found.append(b"/" + rest if name == b"root" else rest)
    return found


def names_followed(text: bytes, here: bytes | None, releases_dir: bytes, known: set[bytes], links: dict[bytes, bytes | None], marks: re.Pattern | None) -> set[bytes]:
    """The known names in the releases directory that the path at the start of a text leads through.

    Any mark may be part of a name or end the path, and both may be there: a
    folder `a:b` beside a link `a` says nothing about what `a:b` meant to the
    process.
    """
    names = set()
    for number, path in enumerate(readings(text, here, links)):
        if number:
            names |= names_spelled(path, here, releases_dir, known, links, marks)
        for folder, name, _, _ in steps(path, here, links):
            if folder == releases_dir:
                names.add(name)
            for mark in marks.finditer(name[:256]) if marks else ():  # No name is longer.
                inside = entries(folder)
                if inside is None or name[:mark.start()] in inside:
                    names |= names_followed(os.path.join(folder, name[:mark.start()]), here, releases_dir, known, links, None)
    return names & known


def names_spelled(path: bytes, here: bytes | None, releases_dir: bytes, known: set[bytes], links: dict[bytes, bytes | None], marks: re.Pattern | None) -> set[bytes]:
    """The known names in a relative path that leads nowhere, but is spelled like the end of the path to them.

    The process has moved since, or its directory is not known.
    """
    parts, names = os.path.normpath(path).split(b"/"), set()
    for index, part in enumerate(parts):
        for name in known & {part, *(part[:mark.start()] for mark in (marks.finditer(part[:256]) if marks else ()))}:
            above = b"".join(b"/" + parent for parent in parts[:index] if parent != b"..")
            if releases_dir.endswith(above) and not is_there(b"/".join([*parts[:index], name]), here, links):
                names.add(name)
    return names


def paths_in_lines(text: bytes, starts: set[int], here: bytes | None, links: dict[bytes, bytes | None], variable: bool) -> tuple[set[int], set[bytes]]:
    """Where paths start in an argument or a variable of many lines, and those that are entries in a list.

    A worker's prompt is one argument of many lines, and what it quotes is not a
    use. A path whose own name has a line break is there under that name. In a
    list of paths the break is in one entry, and the others are paths as usual,
    whatever that one looks like. Only a line that begins like a variable may be
    a prompt that quotes one, unless the text begins with a path that is there,
    or holds a name with a line break that is: then it is a list to its end.
    """
    def there(start: int, end: int) -> bool:
        return any(is_there(path, here, links) for path in readings(text[start:end], here, links))

    found, listed = set(), set()
    for start in starts:
        line = text.find(b"\n", start, start + 4096)
        if line < 0:
            continue
        end = re.compile(rb"[^/]{,256}").match(text, line).end()  # No name is longer.
        ends = [end, *(mark.start() for mark in MARKS.finditer(text, line, end))]
        if any(there(start, end) for end in ends):
            found.add(start)
    at, quoted, is_list = 0, None, variable or bool(found)
    for entry in LIST_MARKS.split(text):
        if b"\n" in entry:
            quoted = None if is_list else QUOTED_LIST.match(entry, entry.rindex(b"\n") + 1)
        elif not quoted:
            values = {at, *(at + mark.end() for mark in re.finditer(b"=", entry))}
            if at == 0 and SHORT_OPTION.match(text):
                values.add(2)
            is_list |= at == 0 and any(there(value, len(entry)) for value in values)
            found |= values
            listed |= {entry, *(entry[value - at:] for value in values)}
        at += len(entry) + 1
    return found, listed


def names_used(arguments: bytes, variables: bytes, cwd: Path | None, releases_dir: Path, known: set[bytes], links: dict[bytes, bytes | None]) -> set[bytes]:
    """The known names in the releases directory that arguments or variables lead to.

    A relative path is read from the process's working directory.
    """
    here = cwd and look(os.readlink, cwd)
    here = os.fsencode(here) if here else None
    target = os.fsencode(releases_dir)
    used: set[bytes] = set()
    words, before = arguments.split(b"\0"), b""
    for number, word in enumerate([*words, *variables.split(b"\0")]):
        program = PROGRAM_OPTION.fullmatch(before) or PROGRAM_OPTION.match(word)
        before = word
        marks, head = (PROGRAM_MARKS, PROGRAM_HEAD) if program else (MARKS, HEAD)
        # In a program a backslash may keep the next character from being a mark.
        texts = {word, re.sub(rb"\\(.)", rb"\1", word)} if program else {word}
        for text in texts:
            starts, paths = {0, *(mark.end() for mark in marks.finditer(text))}, {text, *MARKS.split(text)}
            if SHORT_OPTION.match(text):
                starts.add(2)
                paths.add(MARKS.split(text[2:], 1)[0])
            if b"\n" in text and not program:
                starts, paths = paths_in_lines(text, starts, here, links, number >= len(words))
            for start in starts:
                folder = b"/" if text.startswith(b"/", start) else here
                if folder is None:
                    continue
                begins = entries(folder, head)
                if begins is not None and head.match(text, start)[1] not in begins:
                    continue
                used |= names_followed(text[start:start + 4096], here, target, known, links, marks)
            for path in paths:
                if b"/" in path and not path.startswith(b"/"):
                    used |= names_spelled(path, here, target, known, links, None)
    return used


def releases_in_use(releases_dir: Path, releases: Iterable[Path], manifest: dict) -> tuple[set[str], str | None]:
    """Releases a live process runs from, or may run from; and why that is not known for some process.

    Activation moves the pointer, not the processes already running: on
    2026-12-30 the dashboard was still serving from a release several
    activations old when retention deleted it, and every page became a 404.
    """
    # As a path component, absolute or relative, alone or in a list of paths. A
    # worker's prompt is part of its command line, and prose that names a release
    # is not a use of it; its full path is, even inside quotes. A release restored
    # under a running process still shows as deleted in its links.
    patterns = {
        release.name: re.compile(rb"(?:^|[\0/=:])" + re.escape(os.fsencode(release.name))
                                 + rb"(?: \(deleted\))?(?:[\0/:]|$)|"
                                 + re.escape(os.fsencode(release.resolve())) + rb"(?![\w.-])")
        for release in releases
    }
    releases_dir = releases_dir.resolve()
    pointer = os.fsencode(releases_dir / POINTER_NAME)
    known = {os.fsencode(name) for name in (POINTER_NAME, *patterns)}
    followed: dict[bytes, bytes | None] = {}
    entries.cache_clear()
    activated = manifest.get("activated_at")
    activated_at = datetime.fromisoformat(activated).timestamp() if activated else float("inf")
    used: set[str] = set()
    unread = None
    for process in Path("/proc").iterdir():
        if not process.name.isdigit() or int(process.name) == os.getpid():
            continue
        try:
            # Of one that refuses, only the command line can be judged. If it may
            # still use a release, nobody can say which.
            shut = refuses(process)
            seen = [look((process / name).read_bytes) or b"" for name in (("cmdline",) if shut else ("cmdline", "environ", "maps"))]
            own = os.fsencode(process.name)  # The kernel answers these for whoever asks, and that must not be us.
            followed.update({b"/proc/self": own, b"/proc/thread-self": own + b"/task/" + own})
            names = names_used(seen[0], b"" if shut else seen[1], None if shut else process / "cwd", releases_dir, known, followed)
            links = [] if shut else [process / "cwd", process / "exe", *(look(lambda: list((process / "fd").iterdir())) or ())]
            seen.extend(os.fsencode(look(os.readlink, link) or b"") for link in links)
            if shut and may_use_a_release(process) and not has_exited(process):
                unread = unread or f"what process {process.name} uses could not be read: it refuses"
        except OSError as exc:
            if not has_exited(process):
                unread = unread or f"what process {process.name} uses could not be read: {exc}"
            continue
        text = b"\0".join(seen)
        used.update(name for name, pattern in patterns.items() if os.fsencode(name) in names or pattern.search(text))
        # Services are started through the pointer, which does not say which
        # release that was. After the last activation it is the active one,
        # already kept. Before it, it may be any of them.
        if pointer in text or os.fsencode(POINTER_NAME) in names:
            try:
                since = loaded_since(process)
            except (FileNotFoundError, ProcessLookupError):
                continue  # It has exited.
            except (OSError, ValueError, IndexError):
                since = 0.0  # Alive, and it may use any of them.
            if since < activated_at:
                used.update(patterns)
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


def prune(args: argparse.Namespace) -> int:
    manifest = load_manifest(args.manifest)
    worktrees = registered_worktrees(args.repo_root)
    releases, pointed, unread = survey(args.releases_dir, worktrees)
    protected = protected_names(manifest, pointed or (), releases, args.keep)
    in_use, unread_process = releases_in_use(args.releases_dir, releases, manifest)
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
