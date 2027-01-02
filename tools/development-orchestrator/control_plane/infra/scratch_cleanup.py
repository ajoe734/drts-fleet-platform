"""Reclaim the scratch space workers leave behind in the shared temp directory.

Workers and their test runs copy whole checkouts into /tmp and exit without
removing them. The disk guard only knows about registered worktrees and files
under `.orchestrator/`, so nothing here owned that space, and it was patched
with per-machine cron scripts that lived outside the repository.

Two mechanisms, both driven by `supervisor.scratch_cleanup` in the config:

1. Each worker launch gets its own TMPDIR, `<root>/orch-<digest of run id>`.
   Whatever honours TMPDIR (pytest, mktemp, tempfile, node) lands there, and
   the directory is reclaimed once the run is over.
2. Workers also write literal `/tmp/<name>` paths, which TMPDIR cannot
   redirect. A periodic sweep removes those once they are idle and unused.

Two things no idle period expires: a path that a card still open on the board
refers to, and Git work that exists nowhere else. The first is never removed.
The second is removed only after a copy in `<report dir>/unsaved-git-archives/`
has been restored and compared with the original; without such a copy it stays.
Nothing deletes those copies, and none is made that would leave less than
`archive_min_free_gb` free.

The sweep walks hundreds of thousands of files, which takes far longer than a
supervisor tick may. It therefore runs as a child process
(bin/scratch-cleanup.py) and the supervisor only starts it and reads its report.
"""
from __future__ import annotations

import fnmatch
import getpass
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Iterable

from common import canonical_workspace_root, config_path, parse_iso_utc, utc_now, write_activity_log
from control_plane.domain.task_records import _task_is_open
from control_plane.domain.worker_lifecycle import ACTIVE_WORKER_STATUSES
from control_plane.infra.docker_build_cache import docker_build_cache_settings
from control_plane.infra.docker_volumes import docker_volume_settings

RUN_DIR_PREFIX = "orch-"
RUN_DIR_PATTERN = re.compile(r"orch-[0-9a-f]{10}")
_CJK_FULLWIDTH_PUNCT = re.compile(
    r"[\u3000-\u303f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]"
)

# Owned by something else: the desktop, the login session, an agent CLI's live
# session store, or the worktree maintenance in this package.
DEFAULT_EXCLUDE: tuple[str, ...] = (
    ".*",
    "*.lock",
    "claude-[0-9]*",
    "claude-*-cwd",
    "node-compile-cache*",
    "vscode-*",
    "code-*",
    "tmux-*",
    "ssh-*",
    "systemd-private-*",
    "snap-private-tmp",
    "*-worktree-archive",
    "*-worker-worktrees",
)

DEFAULTS: dict[str, Any] = {
    "interval_seconds": 3600.0,
    "run_dirs": True,
    "run_dir_idle_hours": 6.0,
    "idle_hours": 24.0,
    # For paths only a closed card mentions, and before unsaved Git work is
    # archived and removed. Paths an open card mentions have no limit.
    "protected_idle_hours": 72.0,
    "archive_min_free_gb": 20.0,
    "pytest_idle_hours": 24.0,
    "pytest_keep_runs": 3,
    "max_runtime_seconds": 1800.0,
    "log_retention_days": 14.0,
}

LAUNCHER = Path(__file__).resolve().parents[2] / "bin" / "scratch-cleanup.py"


def _default_scratch_root() -> str:
    root = Path(tempfile.gettempdir())
    if RUN_DIR_PATTERN.fullmatch(root.name):
        return str(root.parent)
    return str(root)


def scratch_cleanup_settings(config: dict[str, Any]) -> dict[str, Any]:
    supervisor = config.get("supervisor") if isinstance(config.get("supervisor"), dict) else {}
    raw = supervisor.get("scratch_cleanup")
    settings = dict(raw) if isinstance(raw, dict) else {}
    # Opt-in like the disk guard: a unit-test config must never sweep the
    # host's real temp directory.
    settings.setdefault("enabled", bool(settings))
    for key, value in DEFAULTS.items():
        settings.setdefault(key, value)
    settings.setdefault("root", _default_scratch_root())
    extra_exclude = settings.get("exclude")
    if isinstance(extra_exclude, str):
        extra_list = [extra_exclude]
    elif isinstance(extra_exclude, Iterable):
        extra_list = [str(item) for item in extra_exclude]
    else:
        extra_list = []
    settings["exclude"] = [*DEFAULT_EXCLUDE, *extra_list]
    settings["docker_volumes"] = docker_volume_settings(settings.get("docker_volumes"))
    settings["docker_build_cache"] = docker_build_cache_settings(settings.get("docker_build_cache"))
    return settings


# --- per-run TMPDIR --------------------------------------------------------


def run_scratch_dir(root: str | Path, run_id: str) -> Path:
    """Short on purpose: unix socket paths below it are capped at 108 bytes."""
    digest = hashlib.sha256(str(run_id).encode("utf-8")).hexdigest()[:10]
    return Path(root) / f"{RUN_DIR_PREFIX}{digest}"


def apply_run_scratch_env(env: dict[str, str], config: dict[str, Any], run_id: str) -> Path | None:
    """Point the worker's temp variables at a directory owned by its run."""
    settings = scratch_cleanup_settings(config)
    if not settings["enabled"] or not settings["run_dirs"]:
        return None
    path = run_scratch_dir(settings["root"], run_id)
    try:
        path.mkdir(mode=0o700, exist_ok=True)
        info = path.lstat()
    except OSError:
        return None  # A worker with the shared temp directory beats no worker.
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        return None  # Someone else pre-created the name in a world-writable root.
    for key in ("TMPDIR", "TMP", "TEMP"):
        env[key] = str(path)
    return path


# --- supervisor side -------------------------------------------------------


def _report_dir(config: dict[str, Any]) -> Path:
    return config_path(config, "state_file").parent / "scratch-cleanup"


def maintain_scratch_cleanup(config: dict[str, Any], state: dict[str, Any]) -> bool:
    """Collect a finished sweep's report and start the next one when it is due.

    Never raises: housekeeping must not take down a tick.
    """
    settings = scratch_cleanup_settings(config)
    if not settings["enabled"]:
        return False
    guard = state.setdefault("disk_guard", {})
    # Kept inside disk_guard because the tick carries that record across its
    # state reload; a new top-level key would be dropped there.
    record = guard.setdefault("scratch_cleanup", {})
    try:
        changed = _collect_report(config, record)
        started = parse_iso_utc(record.get("last_started_at"))
        due = started is None or (
            datetime.now(timezone.utc) - started
        ).total_seconds() >= max(60.0, float(settings["interval_seconds"]))
        if not due:
            return changed
        record["last_started_at"] = utc_now()
        _start_sweep(config, settings)
        record.pop("last_error", None)
        return True
    except (KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError) as exc:
        record["last_started_at"] = record.get("last_started_at") or utc_now()
        record["last_error"] = f"{type(exc).__name__}: {exc}"[:240]
        return True


def _collect_report(config: dict[str, Any], record: dict[str, Any]) -> bool:
    path = _report_dir(config) / "last-report.json"
    try:
        stamp = path.stat().st_mtime_ns
    except FileNotFoundError:
        return False
    if record.get("report_stamp") == stamp:
        return False
    record["report_stamp"] = stamp
    report = json.loads(path.read_text(encoding="utf-8"))
    record["last_report"] = report
    volumes = report.get("docker_volumes") or {}
    build_cache = report.get("docker_build_cache") or {}
    if (
        report.get("removed") or report.get("errors")
        or volumes.get("removed") or volumes.get("errors")
        or build_cache.get("bytes") or build_cache.get("errors")
    ):
        message = (
            f"Reclaimed {report.get('removed')} leftover scratch entr(ies), "
            f"{int(report.get('bytes') or 0) / (1024 ** 3):.1f} GB"
        )
        if volumes:
            message += (
                f"; {volumes.get('removed')} unnamed Docker volume(s), "
                f"{int(volumes.get('bytes') or 0) / (1024 ** 3):.1f} GB"
            )
        if build_cache:
            message += f"; Docker build cache, {int(build_cache.get('bytes') or 0) / (1024 ** 3):.1f} GB"
        write_activity_log(
            config,
            {
                "type": "scratch_cleanup",
                "message": message,
                "removed": report.get("removed"),
                "archived": report.get("archived"),
                "bytes": report.get("bytes"),
                "kept": report.get("kept"),
                "errors": report.get("errors"),
                "truncated": report.get("truncated"),
                "docker_volumes": report.get("docker_volumes"),
                "docker_build_cache": report.get("docker_build_cache"),
            },
        )
    return True


def _start_sweep(config: dict[str, Any], settings: dict[str, Any]) -> None:
    state_file = config_path(config, "state_file")
    report_dir = _report_dir(config)
    report_dir.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    for key in ("NOTIFY_SOCKET", "WATCHDOG_USEC", "WATCHDOG_PID"):
        env.pop(key, None)
    with (report_dir / "stderr.log").open("w", encoding="utf-8") as stderr:
        # The tick's reap_finished_children collects the exit status.
        subprocess.Popen(
            [
                sys.executable,
                str(LAUNCHER),
                "--settings", json.dumps(settings),
                "--repo-root", str(canonical_workspace_root(config)),
                "--state-file", str(state_file),
                "--status-file", str(config_path(config, "status_file")),
                "--report-dir", str(report_dir),
                "--apply",
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=stderr,
            env=env,
            start_new_session=True,
        )


# --- sweep (child process) -------------------------------------------------


def _unsafe_root(root: Path, protected: Iterable[Path]) -> str | None:
    """The sweep deletes top-level entries, so the root must be a temp directory."""
    if not root.is_absolute() or root == Path(root.anchor) or not root.is_dir():
        return f"scratch root is not a usable directory: {root}"
    for path in protected:
        resolved = path.resolve(strict=False)
        if resolved == root or root in resolved.parents or resolved in root.parents:
            return f"scratch root {root} overlaps {resolved}"
    return None


# --- the board --------------------------------------------------------------


def _strings(node: Any) -> Iterable[str]:
    if isinstance(node, str):
        yield node
    elif isinstance(node, dict):
        for key, value in node.items():
            yield str(key)
            yield from _strings(value)
    elif isinstance(node, list):
        for value in node:
            yield from _strings(value)


def split_board(status_text: str) -> tuple[str, str]:
    """(what open cards say, everything else on the board).

    A handoff or blocker follows its card, so a finished handoff of an open
    card still counts as open. Only without a card does its own status decide.
    """
    board = json.loads(status_text)
    if not isinstance(board, dict):
        raise ValueError("the status file does not hold an object")
    is_open: dict[Any, bool] = dict.fromkeys(_strings(board.get("archived_task_ids")), False)
    texts: tuple[list[str], list[str]] = ([], [])
    for section in ("tasks", "handoffs", "blockers"):
        records = board.pop(section, None)
        for record in records if isinstance(records, list) else [records]:
            if not isinstance(record, dict):
                still_open = True
            elif section == "tasks":
                still_open = is_open[str(record.get("id"))] = _task_is_open(record)
            else:
                still_open = is_open.get(
                    str(record.get("task_id")),
                    str(record.get("status") or "").lower() not in {"done", "resolved"},
                )
            texts[0 if still_open else 1].extend(_strings(record))
    texts[1].extend(_strings(board))
    return "\n".join(texts[0]), "\n".join(texts[1])


# --- copies of unsaved Git work ---------------------------------------------

ARCHIVE_DIR_NAME = "unsaved-git-archives"
_STAGING_PREFIX = ".staging-"
_GIT_LOCATION_ENV = (
    "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_NAMESPACE",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
)
# (path, name inside the archive, lstat result)
Member = tuple[Path, str, os.stat_result]


def _run_git(checkout: Path, *args: str) -> subprocess.CompletedProcess[bytes]:
    """Ask `checkout` itself: no repository above it and no inherited GIT_DIR may answer."""
    env = {key: value for key, value in os.environ.items() if key not in _GIT_LOCATION_ENV}
    env["GIT_CEILING_DIRECTORIES"] = str(checkout.parent)
    return subprocess.run(
        ["git", "--no-optional-locks", "-C", str(checkout), *args],
        capture_output=True, check=False, timeout=120, env=env,
    )


def _git(checkout: Path, *args: str) -> str:
    result = _run_git(checkout, *args)
    if result.returncode != 0:
        detail = result.stderr.decode("utf-8", "replace").strip()[:160]
        raise RuntimeError(f"git {args[0]} failed in {checkout}: {detail}")
    return os.fsdecode(result.stdout)


def _rebuildable(checkout: Path) -> set[Path]:
    """Installed packages that Git ignores: most of a checkout's size, and no one's work."""
    listed = _git(checkout, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z")
    return {
        checkout / item.rstrip("/")
        for item in listed.split("\0")
        if item.endswith("/") and Path(item).name == "node_modules"
    }


def _members(top: Path, omit: Iterable[Path] = ()) -> list[Member]:
    """Everything below `top` in a fixed order, or an error if a copy could not hold it."""
    skipped = set(omit)
    device = top.lstat().st_dev
    found: list[Member] = []
    pending = [top]
    while pending:
        for child in os.scandir(pending.pop()):
            path = Path(child.path)
            if path in skipped:
                continue
            info = child.stat(follow_symlinks=False)
            relative = path.relative_to(top)
            if info.st_dev != device:
                raise RuntimeError(f"{relative} is on another file system")
            if stat.S_ISDIR(info.st_mode):
                pending.append(path)
            elif stat.S_ISLNK(info.st_mode):
                if ".git" in relative.parts and not path.resolve(strict=False).is_relative_to(top):
                    raise RuntimeError(f"{relative} links to Git data outside the checkout")
            elif not stat.S_ISREG(info.st_mode):
                raise RuntimeError(f"{relative} is not a file, directory or link")
            found.append((path, str(relative), info))
    return sorted(found, key=lambda member: member[1])


def _file_digest(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def _tree_digest(members: Iterable[Member]) -> str:
    """One value for the names, types, modes, link targets and contents of a tree."""
    digest = hashlib.sha256()
    for path, relative, info in members:
        if stat.S_ISLNK(info.st_mode):
            record = [relative, "link", os.readlink(path)]
        elif stat.S_ISREG(info.st_mode):
            record = [relative, stat.S_IMODE(info.st_mode), _file_digest(path)]
        else:
            record = [relative, stat.S_IMODE(info.st_mode)]
        digest.update(json.dumps(record).encode("ascii") + b"\n")
    return digest.hexdigest()


def _git_state(checkout: Path, boundary: Path) -> dict[str, Any]:
    """What Git finds in a checkout, provided it needs nothing outside `boundary`.

    Two trees can be identical and still unusable as a backup: a copied
    `.git` file, `core.worktree` or alternates entry keeps pointing at the
    original, which would then answer for its own copy.
    """
    git_dir, common_dir, top = (
        Path(line).resolve(strict=False)
        for line in _git(
            checkout, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir", "--show-toplevel",
        ).splitlines()
    )
    boundary = boundary.resolve(strict=False)
    if top != checkout.resolve(strict=False) or not all(
        path.is_relative_to(boundary) for path in (git_dir, common_dir)
    ):
        raise RuntimeError(f"{checkout} depends on files outside it")
    if (common_dir / "objects/info/alternates").exists():
        raise RuntimeError(f"{checkout} borrows objects through alternates")
    head = _run_git(checkout, "rev-parse", "--verify", "--quiet", "HEAD").stdout.decode().strip()
    # Lists every object that no remote has, stashes included, and fails when
    # one of them is missing.
    objects = _git(
        checkout, "rev-list", "--objects", "--all", "--reflog", *([head] if head else []), "--not", "--remotes",
    )
    return {
        "head": head,
        "branch": _run_git(checkout, "symbolic-ref", "--quiet", "HEAD").stdout.decode("utf-8", "replace").strip(),
        "refs": _git(checkout, "for-each-ref", "--format=%(objectname) %(refname)").splitlines(),
        "stashes": _git(checkout, "stash", "list").splitlines(),
        "status": _git(checkout, "status", "--porcelain", "-uall").splitlines(),
        "unsaved_objects": hashlib.sha256(os.fsencode(objects)).hexdigest(),
    }


def _fsync(path: Path) -> None:
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def restore_archive(archive: Path, destination: Path) -> None:
    """Unpack every checkout of `archive` at its old relative place in `destination`."""
    manifest = json.loads((archive / "manifest.json").read_text(encoding="utf-8"))
    for checkout in manifest["checkouts"]:
        target = destination / checkout["path"]
        target.mkdir(parents=True, exist_ok=True)
        with tarfile.open(archive / checkout["file"]) as handle:
            handle.extractall(target, filter="fully_trusted")


class Sweep:
    def __init__(
        self,
        settings: dict[str, Any],
        *,
        repo_root: Path,
        state: dict[str, Any],
        documents: Iterable[str] = (),
        open_cards: Callable[[], str] = lambda: "",
        apply: bool = False,
        proc: Path = Path("/proc"),
        on_entry: Callable[[dict[str, Any]], None] | None = None,
        archive_root: Path | None = None,
    ) -> None:
        self.settings = settings
        self.root = Path(settings["root"]).resolve()
        self.repo_root = repo_root
        self.apply = apply
        self.proc = proc
        self._on_entry = on_entry
        self._read_open_cards = open_cards
        self.archive_root = archive_root
        self.uid = os.getuid()
        self.deadline = time.monotonic() + float(settings["max_runtime_seconds"])
        self._name = re.compile(re.escape(str(self.root)) + r"/([^/\s\"'`:,;)\]}>\\\x00]+)")
        self._run_name = re.compile(
            re.escape(str(self.root)) + r"/(pytest-of-[^/\s\"'`:,;)\]}>\\\x00]+/pytest-\d+)"
        )
        self.mentioned = {
            name
            for text in documents
            for name in self._extract_names(text)
        }
        self.active_runs = {
            run_scratch_dir(self.root, run_id).name
            for run_id, worker in (state.get("workers") or {}).items()
            if isinstance(worker, dict)
            and str(worker.get("status") or "").strip().lower() in ACTIVE_WORKER_STATUSES
        }
        self._forget()
        self.entries: list[dict[str, Any]] = []
        self.kept: dict[str, int] = {}
        self.errors: list[str] = []
        self.removed = 0
        self.archived = 0
        self.bytes = 0
        self.truncated = False

    def _forget(self) -> None:
        """Make the next busy() and cited() look again."""
        self._busy: tuple[float, set[str]] = (float("-inf"), set())
        self._open: tuple[float, str] = (float("-inf"), "")

    # -- evidence that something still needs an entry

    def _extract_names(self, text: str) -> set[str]:
        """Extract entry and pytest-run names, keeping raw matches and punctuation-trimmed forms."""
        names: set[str] = set()
        for match in self._name.findall(text):
            names.add(match)
            stripped = match.rstrip(".")
            if stripped:
                names.add(stripped)
            trimmed = _CJK_FULLWIDTH_PUNCT.split(match, 1)[0]
            if trimmed:
                names.add(trimmed)
                trimmed_stripped = trimmed.rstrip(".")
                if trimmed_stripped:
                    names.add(trimmed_stripped)
        names.update(self._run_name.findall(text))
        return names

    def _emit_entry(self, entry: dict[str, Any]) -> None:
        if self._on_entry is not None:
            self._on_entry(entry)

    def busy(self) -> set[str]:
        """Names under the root that a live process refers to, at most 30s old."""
        taken, names = self._busy
        if time.monotonic() - taken < 30.0:
            return names
        names = set()
        own = str(os.getpid())
        for process in self.proc.iterdir():
            if not process.name.isdigit() or process.name == own:
                continue
            texts: list[str] = []
            for name in ("cmdline", "environ"):
                try:
                    texts.append((process / name).read_bytes().decode("utf-8", "replace"))
                except OSError:
                    pass
            links = [process / "cwd", process / "exe"]
            try:
                links.extend((process / "fd").iterdir())
            except OSError:
                pass
            for link in links:
                try:
                    target = os.readlink(link)
                except OSError:
                    continue
                texts.append(target)
                if target.startswith(f"{self.root}/"):
                    # A real path, so unlike free text it may contain spaces.
                    names.add(target[len(str(self.root)) + 1:].split("/", 1)[0])
            for text in texts:
                names.update(self._extract_names(text))
        names |= self._registered_worktrees()
        self._busy = (time.monotonic(), names)
        return names

    def cited(self, name: str) -> bool:
        """True when an open card refers to `name`, by a board at most 30s old.

        Looks for the name in the text rather than for names in it: only that
        finds a path with spaces, or one that Chinese text follows directly.
        """
        taken, text = self._open
        if time.monotonic() - taken >= 30.0:
            text = self._read_open_cards()
            self._open = (time.monotonic(), text)
        root = re.escape(f"{self.root}/")
        whole = r"(?![A-Za-z0-9_-])"
        forms = [re.escape(name) + whole]
        parent = os.path.dirname(name)
        if parent:  # A pytest run: naming the directory of all runs names each.
            forms.append(re.escape(parent) + r"/?(?![A-Za-z0-9_/-])")
        if re.search(f"{root}(?:{'|'.join(forms)})", text):
            return True
        # `/tmp/round-*` names every round, but `/tmp/*` names nothing in
        # particular, and a pattern cannot mean one run's hashed directory.
        return not RUN_DIR_PATTERN.fullmatch(name) and any(
            name.startswith(prefix) for prefix in re.findall(root + r"([^\s\"'`*?{]+)[*?{]", text)
        )

    def _registered_worktrees(self) -> set[str]:
        result = subprocess.run(
            ["git", "-C", str(self.repo_root), "worktree", "list", "--porcelain"],
            capture_output=True, text=True, check=False, timeout=60,
        )
        if result.returncode != 0:
            # Without the list a live worktree looks like litter. Stop.
            raise RuntimeError(f"cannot list worktrees: {result.stderr.strip()[:160]}")
        names: set[str] = set()
        for line in result.stdout.splitlines():
            if not line.startswith("worktree "):
                continue
            raw_path = line.removeprefix("worktree ")
            for candidate in (Path(raw_path), Path(raw_path).resolve(strict=False)):
                if candidate != self.root and candidate.is_relative_to(self.root):
                    parts = candidate.relative_to(self.root).parts
                    if parts:
                        names.add(parts[0])
                        if (
                            len(parts) >= 2
                            and parts[0].startswith("pytest-of-")
                            and re.fullmatch(r"pytest-\d+", parts[1])
                        ):
                            names.add(f"{parts[0]}/{parts[1]}")
        return names

    def inspect(self, path: Path, cutoff: float) -> tuple[float, int, list[Path], bool]:
        """(newest change, bytes, git entries, holds a mount), stopping at `cutoff`.

        Uses ctime as well as mtime: a freshly unpacked archive carries the
        old mtimes of its contents.
        """
        info = path.lstat()
        newest = max(info.st_mtime, info.st_ctime)
        size = info.st_blocks * 512
        repos: list[Path] = []
        if not stat.S_ISDIR(info.st_mode):
            return newest, size, repos, False
        pending = [path]
        while pending and newest <= cutoff:
            directory = pending.pop()
            try:
                children = list(os.scandir(directory))
            except FileNotFoundError:
                continue
            for child in children:
                try:
                    child_info = child.stat(follow_symlinks=False)
                except FileNotFoundError:
                    continue
                if child_info.st_dev != info.st_dev:
                    return newest, size, repos, True
                newest = max(newest, child_info.st_mtime, child_info.st_ctime)
                size += child_info.st_blocks * 512
                if child.name == ".git":
                    repos.append(Path(child.path))
                if stat.S_ISDIR(child_info.st_mode):
                    pending.append(Path(child.path))
        return newest, size, repos, False

    def linked_worktree(self, git_entry: Path, entry: Path) -> bool:
        """True when removing `entry` would break a worktree link that leaves it."""
        def outside(target: Path) -> bool:
            resolved = target.resolve(strict=False)
            return resolved.exists() and resolved != entry and entry not in resolved.parents

        try:
            if git_entry.is_file():
                text = git_entry.read_text(encoding="utf-8", errors="replace").strip()
                return text.startswith("gitdir:") and outside(
                    git_entry.parent / text.partition(":")[2].strip()
                )
            return any(
                bool(target) and outside(link.parent / target)
                for link in (git_entry / "worktrees").glob("*/gitdir")
                for target in (link.read_text(encoding="utf-8", errors="replace").strip(),)
            )
        except OSError:
            return True

    @staticmethod
    def unsaved_git(checkout: Path) -> bool:
        """Work that exists nowhere else, or a repository that cannot tell us."""
        for args in (
            ["status", "--porcelain"],
            ["log", "--oneline", "-1", "HEAD", "--branches", "--not", "--remotes"],
            ["stash", "list"],
        ):
            try:
                result = _run_git(checkout, *args)
            except (OSError, subprocess.SubprocessError):
                return True
            if result.returncode != 0 or result.stdout.strip():
                return True
        return False

    # -- copies of unsaved work

    def _archive(self, path: Path, name: str, unsaved: list[Path]) -> Path:
        """Copy the `unsaved` checkouts in `path` and prove the copy, or raise.

        Returns a staging directory whose `archive` child is that copy. The
        caller moves it into place or drops it.
        """
        if self.archive_root is None:
            raise RuntimeError("no archive directory is configured")
        if self.archive_root.resolve(strict=False).is_relative_to(self.root):
            raise RuntimeError(f"archive directory {self.archive_root} is itself scratch space")
        self.archive_root.mkdir(mode=0o700, parents=True, exist_ok=True)
        tops = [
            checkout for checkout in unsaved
            if not any(other != checkout and checkout.is_relative_to(other) for other in unsaved)
        ]
        omit = {
            directory
            for checkout in unsaved
            for directory in _rebuildable(checkout)
            if not any(other.is_relative_to(directory) for other in unsaved)
        }
        trees = {top: _members(top, omit) for top in tops}
        size = sum(info.st_size for members in trees.values() for _path, _name, info in members)
        # The copy and its trial restore exist side by side.
        needed = 2 * size + int(float(self.settings["archive_min_free_gb"]) * 1024 ** 3)
        free = shutil.disk_usage(self.archive_root).free
        if free < needed:
            raise RuntimeError(f"not enough disk space: {free} bytes free, {needed} needed")

        staging = Path(tempfile.mkdtemp(prefix=_STAGING_PREFIX, dir=self.archive_root))
        try:
            archive = staging / "archive"
            archive.mkdir(mode=0o700)
            checkouts: list[dict[str, Any]] = []
            for number, (top, members) in enumerate(trees.items()):
                states = {
                    str(checkout.relative_to(top)): _git_state(checkout, top)
                    for checkout in unsaved if checkout.is_relative_to(top)
                }
                file = archive / f"checkout-{number}.tar.gz"
                with tarfile.open(file, "w:gz", compresslevel=6) as handle:
                    for member, relative, _info in members:
                        handle.add(member, arcname=relative, recursive=False)
                _fsync(file)
                checkouts.append({
                    "path": str(top.relative_to(path)),
                    "file": file.name,
                    "sha256": _file_digest(file),
                    "tree_sha256": _tree_digest(members),
                    "omitted": sorted(str(item.relative_to(top)) for item in omit if item.is_relative_to(top)),
                    "repositories": states,
                })
            manifest = archive / "manifest.json"
            manifest.write_text(json.dumps({
                "source": str(path),
                "archived_at": utc_now(),
                "restore": "mkdir -p DIR && tar -xzpf FILE -C DIR",
                "checkouts": checkouts,
            }, indent=2) + "\n", encoding="utf-8")
            _fsync(manifest)
            _fsync(archive)

            restored = staging / "restored"
            restore_archive(archive, restored)
            for checkout in checkouts:
                top = restored / checkout["path"]
                states = {name: _git_state(top / name, top) for name in checkout["repositories"]}
                if _tree_digest(_members(top)) != checkout["tree_sha256"] or states != checkout["repositories"]:
                    raise RuntimeError(f"the restored copy of {checkout['path']} does not match the original")
            self._remove(restored)
            return staging
        except BaseException:
            self._remove(staging)
            raise

    def _publish(self, staging: Path, name: str) -> Path:
        label = re.sub(r"[^A-Za-z0-9._-]+", "_", name)[:80]
        suffix = staging.name.removeprefix(_STAGING_PREFIX)
        final = staging.parent / f"{datetime.now(timezone.utc):%Y%m%dT%H%M%SZ}-{label}-{suffix}"
        (staging / "archive").rename(final)
        _fsync(final.parent)
        return final

    # -- decisions

    def keep(self, reason: str) -> None:
        self.kept[reason] = self.kept.get(reason, 0) + 1

    def consider(self, path: Path, name: str, idle_hours: float) -> None:
        """Remove `path` when nothing needs it. `name` is relative to the root."""
        now = time.time()
        if name in self.busy():
            return self.keep("in_use")
        cutoff = now - idle_hours * 3600.0
        newest, size, repos, mounted = self.inspect(path, cutoff)
        if newest > cutoff:
            return self.keep("recent")
        if mounted:
            return self.keep("mount")
        if any(self.linked_worktree(repo, path) for repo in repos):
            return self.keep("git_worktree")
        if self.cited(name):
            return self.keep("open_task")
        unsaved: list[Path] = []
        if newest > now - float(self.settings["protected_idle_hours"]) * 3600.0:
            if name in self.mentioned:
                return self.keep("mentioned")
            if any(self.unsaved_git(repo.parent) for repo in repos):
                return self.keep("unsaved_git")
        else:
            unsaved = [repo.parent for repo in repos if self.unsaved_git(repo.parent)]
        entry = {"name": name, "bytes": size, "idle_hours": round((now - newest) / 3600, 1)}
        staging: Path | None = None
        try:
            if unsaved and not self.apply:
                entry["needs_archive"] = True
            elif unsaved:
                try:
                    staging = self._archive(path, name, unsaved)
                except Exception as exc:
                    reason = f"archive failed: {type(exc).__name__}: {exc}"[:400]
                    self.errors.append(f"{name}: {reason}")
                    self._emit_entry({"event": "archive_failed", "name": name, "reason": reason})
                    return self.keep("archive_failed")
            if repos:
                # Asking Git and archiving can take minutes, and nothing learned
                # before that shows what happened to the original meanwhile.
                self._forget()
            if name in self.busy():
                return self.keep("in_use")
            if self.cited(name):
                return self.keep("open_task")
            if repos:
                latest, _size, _repos, mounted = self.inspect(path, newest)
                if mounted:
                    return self.keep("mount")
                if latest > newest:
                    return self.keep("recent")
            if staging is not None:
                entry["archived_to"] = str(self._publish(staging, name))
                self.archived += 1
            self._emit_entry(entry)
            if self.apply:
                self._remove(path)
                if os.path.lexists(path):
                    self.errors.append(f"{name}: not fully removed")
                    return self.keep("failed")
        finally:
            if staging is not None:
                self._remove(staging)
        self.removed += 1
        self.bytes += size
        self.entries.append(entry)

    @staticmethod
    def _remove(path: Path) -> None:
        if path.is_symlink() or not path.is_dir():
            path.unlink(missing_ok=True)
            return

        root_str = os.fspath(path)
        root_prefix = root_str + os.sep
        retried: set[tuple[Any, str]] = set()

        def retry(function: Any, failed: str | os.PathLike[str], exc: BaseException) -> None:
            # Module caches and pytest leave read-only directories behind.
            if isinstance(exc, FileNotFoundError):
                return
            failed_str = os.fspath(failed)
            key = (function, failed_str)
            if key in retried:
                return
            retried.add(key)
            try:
                for target in (os.path.dirname(failed_str), failed_str):
                    if (target == root_str or target.startswith(root_prefix)) and not os.path.islink(target):
                        os.chmod(target, 0o700)
                if function in (os.unlink, os.rmdir):
                    function(failed_str)
                else:
                    shutil.rmtree(failed_str, onexc=retry)
            except OSError:
                pass  # Reported by the caller's existence check.

        shutil.rmtree(root_str, onexc=retry)

    def _pytest_runs(self, base: Path) -> None:
        runs = sorted(
            (path for path in base.iterdir()
             if re.fullmatch(r"pytest-\d+", path.name) and path.is_dir() and not path.is_symlink()),
            key=lambda path: int(path.name.partition("-")[2]),
            reverse=True,
        )
        for path in runs[max(1, int(self.settings["pytest_keep_runs"])):]:
            if self._out_of_time():
                return
            self._guarded(path, f"{base.name}/{path.name}", float(self.settings["pytest_idle_hours"]))

    def _guarded(self, path: Path, name: str, idle_hours: float) -> None:
        try:
            self.consider(path, name, idle_hours)
        except FileNotFoundError:
            pass
        except OSError as exc:
            self.errors.append(f"{name}: {exc}")
            self.keep("failed")

    def _out_of_time(self) -> bool:
        if time.monotonic() >= self.deadline:
            self.truncated = True
        return self.truncated

    def run(self) -> dict[str, Any]:
        problem = _unsafe_root(self.root, [Path.home(), self.repo_root])
        if problem:
            raise RuntimeError(problem)
        if self.apply and self.archive_root is not None:
            # A sweep killed while archiving leaves its staging directory.
            for stale in self.archive_root.glob(f"{_STAGING_PREFIX}*"):
                self._remove(stale)
        # Oldest first, so a sweep that runs out of time still makes progress.
        found: list[tuple[float, Path]] = []
        for child in os.scandir(self.root):
            try:
                info = child.stat(follow_symlinks=False)
            except FileNotFoundError:
                continue
            if info.st_uid != self.uid or not (
                stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)
            ):
                continue
            found.append((info.st_mtime, Path(child.path)))
        pytest_base = f"pytest-of-{getpass.getuser()}"
        for _mtime, path in sorted(found):
            if self._out_of_time():
                break
            name = path.name
            if name == pytest_base:
                if path.is_dir() and not path.is_symlink():
                    self._pytest_runs(path)
                continue
            if any(fnmatch.fnmatchcase(name, pattern) for pattern in self.settings["exclude"]):
                self.keep("excluded")
            elif RUN_DIR_PATTERN.fullmatch(name):
                if name in self.active_runs:
                    self.keep("active_run")
                else:
                    self._guarded(path, name, float(self.settings["run_dir_idle_hours"]))
            else:
                self._guarded(path, name, float(self.settings["idle_hours"]))
        return {
            "finished_at": utc_now(),
            "applied": self.apply,
            "removed": self.removed,
            "archived": self.archived,
            "bytes": self.bytes,
            "kept": self.kept,
            "truncated": self.truncated,
            "error_count": len(self.errors),
            "errors": self.errors[:10],
        }


class SweepLogWriter:
    """Append-only unbuffered JSONL writer so entries survive SIGTERM/SIGKILL."""

    def __init__(self, report_dir: Path, *, applied: bool) -> None:
        self.report_dir = report_dir
        self.applied = applied
        self._day: str | None = None
        self._handle: Any = None

    def write(self, entry: dict[str, Any]) -> None:
        day = f"{datetime.now(timezone.utc):%Y%m%d}"
        if self._handle is None or self._day != day:
            self.close()
            self._day = day
            self._handle = (self.report_dir / f"{day}.jsonl").open("ab", buffering=0)
        payload = (json.dumps({"ts": utc_now(), "applied": self.applied, **entry}) + "\n").encode("utf-8")
        view = memoryview(payload)
        while view:
            written = self._handle.write(view)
            view = view[written:]

    def close(self) -> None:
        if self._handle is not None:
            self._handle.close()
            self._handle = None


def prune_sweep_logs(report_dir: Path, retention_days: float) -> None:
    cutoff = time.time() - retention_days * 86400.0
    for old in report_dir.glob("[0-9]*.jsonl"):
        try:
            if old.stat().st_mtime < cutoff:
                old.unlink(missing_ok=True)
        except FileNotFoundError:
            pass


def write_sweep_log(report_dir: Path, sweep: Sweep, retention_days: float) -> None:
    """One JSON line per removed entry, so a missing file can be explained later."""
    log = report_dir / f"{datetime.now(timezone.utc):%Y%m%d}.jsonl"
    with log.open("a", encoding="utf-8") as handle:
        for entry in sweep.entries:
            handle.write(json.dumps({"ts": utc_now(), "applied": sweep.apply, **entry}) + "\n")
    prune_sweep_logs(report_dir, retention_days)
