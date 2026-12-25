"""Worktree cleanup, archival, and disk-maintenance operations."""
from __future__ import annotations

import json
import os
import re
import shutil
import stat
import subprocess
import tempfile
import time
from collections.abc import Iterable
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from common import config_path, parse_iso_utc, utc_now, write_activity_log
from control_plane.domain.worker_lifecycle import ACTIVE_WORKER_STATUSES as ACTIVE_RUNTIME_STATUSES

REPO_ROOT = Path(__file__).resolve().parents[4]
DEFAULT_ARCHIVE_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024


def _git_capture(repo_root: Path, args: list[str], *, timeout: float = 30.0) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=str(repo_root),
        text=True,
        errors="surrogateescape",
        capture_output=True,
        check=False,
        timeout=timeout,
    )


def _path_is_within(path: Path, parent: Path) -> bool:
    try:
        path.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def _worker_worktrees_enabled(config: dict[str, Any]) -> bool:
    strategy = config.get("branch_strategy", {}) if isinstance(config.get("branch_strategy"), dict) else {}
    settings = strategy.get("worker_worktrees", {}) if isinstance(strategy.get("worker_worktrees"), dict) else {}
    return bool(settings.get("enabled", False))


def _pid_is_alive(pid: int | None) -> bool:
    if not pid:
        return False
    try:
        os.kill(int(pid), 0)
    except (OSError, ValueError, TypeError):
        return False
    return True


def disk_guard_settings(config: dict[str, Any]) -> dict[str, Any]:
    supervisor_settings = config.get("supervisor", {}) if isinstance(config.get("supervisor"), dict) else {}
    raw = supervisor_settings.get("disk_guard")
    settings = dict(raw) if isinstance(raw, dict) else {}
    # Keep disabled unless the deployment config opts in, so small unit-test
    # configs and ad-hoc local runs are not coupled to host disk pressure.
    settings.setdefault("enabled", bool(raw))
    settings.setdefault("path", ".")
    settings.setdefault("warn_usage_percent", 80.0)
    settings.setdefault("cleanup_usage_percent", 85.0)
    settings.setdefault("block_dispatch_usage_percent", 85.0)
    settings.setdefault("min_free_gb", 5.0)
    settings.setdefault("cleanup_interval_seconds", 3600.0)
    settings.setdefault("worktree_retention_days", 3.0)
    settings.setdefault("max_worktrees_removed_per_tick", 200)
    settings.setdefault("remove_dirty_worktrees", False)
    return settings

def worktree_cleanup_settings(config: dict[str, Any], overrides: dict[str, Any] | None = None) -> dict[str, Any]:
    supervisor_settings = config.get("supervisor", {}) if isinstance(config.get("supervisor"), dict) else {}
    raw = supervisor_settings.get("worker_workspace_cleanup")
    settings = dict(raw) if isinstance(raw, dict) else {}
    if isinstance(overrides, dict):
        # maintain_disk_guard prunes with the original settings immediately
        # after cleanup. An override may tighten that limit, never waive it.
        prune_limit = _archive_retention_limit(settings)
        settings.update(overrides)
        cleanup_limit = _archive_retention_limit(settings)
        if prune_limit and (not cleanup_limit or cleanup_limit > prune_limit):
            settings["archive_max_total_bytes"] = prune_limit
    settings.setdefault("enabled", True)
    settings.setdefault("archive_dirty_worktrees", True)
    settings.setdefault("force_remove_dirty_worktrees_after_archive", True)
    settings.setdefault("archive_root", str(Path(tempfile.gettempdir()) / f"{REPO_ROOT.name}-worktree-archive"))
    # maintain_disk_guard asks for the original policy again after the sweep.
    # Keep the writer's location available without overriding that policy.
    guard = disk_guard_settings(config)
    if "archive_root" in guard:
        settings["_disk_guard_archive_root"] = guard["archive_root"]
    # Pruning runs separately, even when worktree cleanup is disabled.
    # The checkout owning the status file may differ from the running release.
    try:
        settings["_worktree_repo_root"] = str(config_path(config, "status_file").parent)
    except KeyError:
        settings["_worktree_repo_root"] = None
    if overrides is None and "_pending_worktree_archives" in config:
        # The guard passes only config between its cleanup and prune calls.
        # Consume this sweep's reservations once, before the next regular cleanup.
        settings["_reserved_archives"] = config.pop("_pending_worktree_archives")
    settings.setdefault("max_worktrees_removed_per_tick", 200)
    settings.setdefault("worktree_retention_days", 3.0)
    settings.setdefault("remove_dirty_worktrees", False)
    settings.setdefault("max_copied_files_per_archive", 200)
    settings.setdefault("max_copied_file_bytes", 2 * 1024 * 1024)
    settings.setdefault("max_copied_bytes_per_archive", 20 * 1024 * 1024)
    # Bound the dirty-worktree archive so it cannot grow without limit and fill
    # the disk (which would trip the disk guard and block ALL dispatch).
    settings.setdefault("archive_retention_days", 1.0)
    settings.setdefault("archive_max_total_bytes", DEFAULT_ARCHIVE_MAX_TOTAL_BYTES)
    settings.setdefault("release_interval_seconds", 60.0)
    # `git worktree add` holds its own `locked: initializing` marker only for
    # the duration of the add, which this codebase caps at 90s. Anything still
    # wearing that marker an hour later is residue from an add that died.
    settings.setdefault("initializing_lock_stale_seconds", 3600.0)
    return settings


def _disk_guard_path(config: dict[str, Any], settings: dict[str, Any]) -> Path:
    raw_path = Path(str(settings.get("path") or ".")).expanduser()
    if raw_path.is_absolute():
        return raw_path
    try:
        root = config_path(config, "status_file").parent
    except KeyError:
        root = REPO_ROOT
    return (root / raw_path).resolve()


def disk_usage_snapshot(path: Path) -> dict[str, Any] | None:
    try:
        usage = shutil.disk_usage(path)
    except OSError:
        return None
    usage_percent = (usage.used / usage.total * 100.0) if usage.total else 0.0
    return {
        "path": str(path),
        "total_bytes": usage.total,
        "used_bytes": usage.used,
        "free_bytes": usage.free,
        "usage_percent": round(usage_percent, 2),
        "free_gb": round(usage.free / (1024**3), 2),
    }


def active_worker_workspace_roots(state: dict[str, Any]) -> set[str]:
    active_statuses = ACTIVE_RUNTIME_STATUSES
    roots: set[str] = set()
    for worker in (state.get("workers", {}) or {}).values():
        if not isinstance(worker, dict):
            continue
        if str(worker.get("status") or "") not in active_statuses and not _pid_is_alive(worker.get("pid")):
            continue
        for key in ("workspace_root", "cwd", "worktree", "worktree_path"):
            value = worker.get(key)
            if value:
                roots.add(str(Path(str(value)).expanduser().resolve()))
        command = worker.get("command") or []
        if isinstance(command, list):
            for index, token in enumerate(command[:-1]):
                if token == "-C":
                    roots.add(str(Path(str(command[index + 1])).expanduser().resolve()))
    return roots


def _diagnostic(message: str) -> str:
    # Only escape at the log/state boundary. Filesystem operations and the
    # JSON manifest need the original, reversible os.fsdecode spelling.
    return message.encode("utf-8", errors="backslashreplace").decode("utf-8")


def _worktree_admin_root(repo_root: Path) -> Path:
    common = subprocess.check_output(
        ["git", "rev-parse", "--git-common-dir"], cwd=repo_root, stderr=subprocess.PIPE, timeout=10.0,
    )
    return repo_root / os.fsdecode(common.removesuffix(b"\n")) / "worktrees"


def worktree_entries(repo_root: Path) -> list[dict[str, str]]:
    """Read Git's literal fields for both dispatch and cleanup.

    Only NULs delimit fields and records. A path or lock reason can contain
    newlines and arbitrary filesystem bytes. Flags such as a reasonless lock
    have an empty value, distinct from an absent field.
    """
    result = subprocess.run(
        ["git", "worktree", "list", "--porcelain", "-z"], cwd=repo_root,
        capture_output=True, check=True, timeout=30.0,
    )
    if result.stderr or not result.stdout.endswith(b"\0\0"):
        raise OSError(f"incomplete worktree list: {os.fsdecode(result.stderr)[:160]}")
    entries = []
    for record in result.stdout[:-2].split(b"\0\0"):
        entry: dict[str, str] = {}
        for field in record.split(b"\0"):
            key, _, value = os.fsdecode(field).partition(" ")
            if not key or key in entry or (not entry and key != "worktree"):
                raise ValueError(f"ambiguous worktree field: {field!r}")
            entry[key] = value
        if not Path(entry["worktree"]).is_absolute():
            raise ValueError(f"invalid worktree path: {entry['worktree']!r}")
        entries.append(entry)
    return entries


def _registered_worktrees(repo_root: Path) -> dict[Path, str | None]:
    """Require a complete, unambiguous inventory before recursive removal."""
    records: dict[Path, str | None] = {}
    for entry in worktree_entries(repo_root):
        path = Path(entry["worktree"])
        if path.resolve() != path or path in records:
            raise ValueError(f"ambiguous worktree registration: {path!r}")
        records[path] = entry.get("locked")
    if repo_root not in records:
        raise ValueError("worktree list missing canonical checkout")
    # Git silently omits a linked checkout when it cannot read its gitdir
    # pointer. Expect one record per admin directory plus the main checkout.
    admin_root = _worktree_admin_root(repo_root)
    try:
        with os.scandir(admin_root) as entries:
            linked = sum(entry.is_dir() for entry in entries)
    except FileNotFoundError:
        linked = 0
    if len(records) != linked + 1:
        raise ValueError(f"incomplete worktree list: expected {linked + 1}, got {len(records)}")
    return records


def _ancestors(paths: Iterable[Path]) -> set[Path]:
    return {parent for path in paths for parent in path.parents}


GIT_INITIALIZING_LOCK_REASON = "initializing"


def _worktree_admin_dir(repo_root: Path, worktree: Path) -> Path | None:
    """Locate git's per-worktree admin directory (.git/worktrees/<name>)."""
    pointer = worktree / ".git"
    try:
        text = os.fsdecode(pointer.read_bytes()).removesuffix("\n")
    except OSError:
        text = ""
    if text.startswith("gitdir: "):
        return worktree / text[len("gitdir: "):]
    # The worktree directory may already be gone while git still lists it.
    try:
        candidate = _worktree_admin_root(repo_root) / worktree.name
    except (OSError, subprocess.SubprocessError):
        return None
    return candidate if candidate.is_dir() else None


def _initializing_lock_age_seconds(repo_root: Path, worktree: Path) -> float | None:
    """Seconds since git wrote the `locked` marker, or None if unknowable."""
    admin = _worktree_admin_dir(repo_root, worktree)
    if admin is None:
        return None
    try:
        return max(0.0, time.time() - (admin / "locked").stat().st_mtime)
    except OSError:
        return None


def _release_dead_initializing_lock(
    repo_root: Path,
    worktree: Path,
    reason: str,
    settings: dict[str, Any],
) -> tuple[bool, str | None]:
    """Unlock a worktree stranded by an interrupted `git worktree add`.

    A lock is normally an explicit ownership signal and must be respected. But
    git sets `locked: initializing` itself, for the duration of the add only,
    and a supervisor killed mid-add leaves it behind forever. This skip had no
    age bound, so 21 such worktrees accumulated 13 GB, the oldest stranded on
    2026-08-05. Only git's own transient reason is eligible, and only once it
    is far older than an add could possibly take -- a human `git worktree lock
    --reason ...` still means hands off.

    Returns (released, detail-for-logging).
    """
    if reason != GIT_INITIALIZING_LOCK_REASON:
        return False, None
    threshold = max(0.0, float(settings.get("initializing_lock_stale_seconds", 3600.0)))
    age = _initializing_lock_age_seconds(repo_root, worktree)
    if age is None or age < threshold:
        return False, None
    result = _git_capture(repo_root, ["worktree", "unlock", str(worktree)], timeout=30.0)
    if result.returncode != 0:
        detail = (result.stderr or result.stdout or "").strip().replace("\n", " | ")
        return False, f"unlock failed: {detail[:160]}"
    return True, f"released dead initializing lock after {age / 3600.0:.1f}h"


def _worktree_archive_path(settings: dict[str, Any]) -> Path:
    raw_value = settings.get("archive_root")
    if raw_value:
        root = Path(str(raw_value)).expanduser()
    else:
        root = Path(tempfile.gettempdir()) / f"{REPO_ROOT.name}-worktree-archive"
    if not root.is_absolute():
        root = Path(tempfile.gettempdir()) / root
    return root


def _worktree_archive_root(settings: dict[str, Any], *, create: bool = False) -> Path:
    root = _worktree_archive_path(settings)
    # Non-strict resolution can silently collapse "loop/.." to an unrelated
    # parent. Only the writer may create a missing root, before resolving it.
    if create:
        root.mkdir(parents=True, exist_ok=True)
    return root.resolve(strict=True)


def _path_locations(path: Path) -> set[Path]:
    # Veto removal both at the target (including a not-yet-created suffix)
    # and at links needed to reach it through the given path.
    locations = {path.resolve(strict=False)}
    pending = [path]
    while pending:
        current = pending.pop()
        for part in (current, *current.parents):
            if part.name == "..":
                # Traversing x/.. still requires x to exist.
                locations.add(part.parent.resolve(strict=False))
            if part.is_symlink():
                link = part.parent.resolve(strict=True) / part.name
                if link not in locations:
                    locations.add(link)
                    pending.append(link.parent / link.readlink())
    return locations


def _protected_archive_roots(config: dict[str, Any], cleanup_settings: dict[str, Any]) -> set[Path]:
    # Either sweep can remove a tree holding the other sweep's snapshots.
    # Include the current caller's overrides as well as both configured roots.
    roots: set[Path] = set()
    for settings in (worktree_cleanup_settings(config), disk_guard_settings(config), cleanup_settings):
        if "archive_root" not in settings:
            continue
        try:
            roots.update(_path_locations(_worktree_archive_path(settings)))
        except (OSError, RuntimeError, ValueError):
            # The writer and pruner handle invalid roots with strict resolution.
            continue
    return roots


def _archive_retention_limit(settings: dict[str, Any]) -> int:
    return max(0, int(settings.get("archive_max_total_bytes", DEFAULT_ARCHIVE_MAX_TOTAL_BYTES) or 0))


def _archive_size_bytes(path: Path, *, strict: bool) -> int:
    # Pruning tolerates old files disappearing. Before removing a worktree,
    # a partial count cannot establish that its snapshot fits.
    def on_error(exc: OSError) -> None:
        if strict:
            raise exc

    total = 0
    for dirpath, _dirs, files in os.walk(path, onerror=on_error):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(dirpath, name))
            except OSError as exc:
                on_error(exc)
    return total


def _archive_snapshot_dirs(settings: dict[str, Any]) -> list[Path]:
    """Enumerate snapshots at each configured level inside the pruning root."""
    root = _worktree_archive_root(settings)
    roots = [root]
    protected = _path_locations(_worktree_archive_path(settings))
    if "_disk_guard_archive_root" in settings:
        guard = {"archive_root": settings["_disk_guard_archive_root"]}
        protected.update(_path_locations(_worktree_archive_path(guard)))
        try:
            nested = _worktree_archive_root(guard)
        except FileNotFoundError:
            pass  # The first guard snapshot has not created its root yet.
        else:
            if root in nested.parents:
                roots.append(nested)

    # Take a fresh inventory after cleanup. A retained checkout can look
    # exactly like an expired snapshot, including under a grouping directory.
    repo_root = settings.get("_worktree_repo_root")
    if not repo_root:
        return []
    registered = _registered_worktrees(Path(repo_root).resolve())
    # Also protect the actual writer's root if an alias became unavailable.
    protected.update(Path(name).parent for name in settings.get("_reserved_archives", {}))
    # Precompute membership once, independent of the number of snapshots.
    protected.update(registered)
    protected.update(_ancestors(protected))
    # A directory containing the other root is never a snapshot. Do not
    # recurse into arbitrary directories (in particular, snapshot payloads).
    return [
        child
        for parent in roots
        if parent not in registered
        for child in parent.iterdir()
        if child not in protected
    ]


def _prune_worktree_archive(settings: dict[str, Any]) -> dict[str, Any]:
    """Keep the dirty-worktree archive bounded.

    Each disk-guard cleanup archives dirty worktrees into a timestamped subdir
    under the archive root, but nothing ever removed those subdirs, so the
    archive grew without limit (observed at 90GB) and eventually filled the
    disk — which trips the disk guard and blocks ALL dispatch. The archived
    snapshots are only a best-effort recovery aid (the real work lives on the
    pushed branches/PRs), so we cap them by age then by total size.
    """
    try:
        children = _archive_snapshot_dirs(settings)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
        # Neither an unresolvable root nor an uncertain worktree inventory
        # permits recursive deletion. Continue the rest of the disk guard.
        return {"removed": 0, "freed_bytes": 0}
    retention_days = max(0.0, float(settings.get("archive_retention_days", 1.0) or 0.0))
    max_total_bytes = _archive_retention_limit(settings)

    reserved = settings.get("_reserved_archives", {})
    reserved_bytes = 0
    entries: list[tuple[Path, float, int]] = []
    for child in children:
        # A just-removed tree must survive this prune even under clock skew
        # or a retention period shorter than the sweep itself.
        if str(child) in reserved:
            reserved_bytes += reserved[str(child)]
            continue
        try:
            info = child.lstat()
        except OSError:
            continue
        # An alias can point at a whole root or at an unrelated directory.
        if stat.S_ISDIR(info.st_mode):
            entries.append((child, info.st_mtime, _archive_size_bytes(child, strict=False)))

    removed = 0
    freed = 0
    now = time.time()
    cutoff = now - retention_days * 86400.0
    survivors: list[tuple[Path, float, int]] = []
    for child, mtime, size in entries:
        if retention_days > 0 and mtime < cutoff:
            shutil.rmtree(child, ignore_errors=True)
            removed += 1
            freed += size
        else:
            survivors.append((child, mtime, size))

    if max_total_bytes > 0:
        total = reserved_bytes + sum(size for _child, _mtime, size in survivors)
        survivors.sort(key=lambda item: item[1])  # oldest first
        for child, _mtime, size in survivors:
            if total <= max_total_bytes:
                break
            shutil.rmtree(child, ignore_errors=True)
            removed += 1
            freed += size
            total -= size
    return {"removed": removed, "freed_bytes": freed}


_UNTRACKED_ARGS = ("ls-files", "--others", "--exclude-standard")


def _git_archive_paths(worktree: Path, args: tuple[str, ...]) -> list[str]:
    result = subprocess.run(
        ["git", *args, "-z"], cwd=worktree, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, timeout=30.0, check=True,
    )
    # Git can warn about unreadable directories and still exit successfully.
    if args == _UNTRACKED_ARGS and result.stderr:
        raise OSError(f"git ls-files: {os.fsdecode(result.stderr).strip()}")
    if result.stdout and not result.stdout.endswith(b"\0"):
        raise OSError(f"incomplete git {args[0]} -z output")
    return [os.fsdecode(name) for name in result.stdout.split(b"\0") if name]


def _worktree_changed_paths_for_archive(worktree: Path) -> dict[str, bool]:
    # Spend the copy budget on untracked files first. Git patches cannot
    # restore them, even when a staged deletion also lists the same path.
    paths = dict.fromkeys(_git_archive_paths(worktree, _UNTRACKED_ARGS), True)
    for args in (("diff", "--name-only"), ("diff", "--cached", "--name-only")):
        for name in _git_archive_paths(worktree, args):
            paths.setdefault(name, False)
    return paths


def _staged_archive_state(worktree: Path) -> bytes:
    # Include modes and full object IDs so staging different bytes at the
    # same path is visible without reading a second copy of the patch.
    return subprocess.check_output(
        ["git", "diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z"],
        cwd=worktree, stderr=subprocess.PIPE, timeout=30.0,
    )


def _resolve_archive_path(path: Path) -> Path:
    # Strict resolution reports link loops even on versions of pathlib that
    # otherwise return an unresolved path. Older versions raise RuntimeError.
    try:
        return path.resolve(strict=True)
    except RuntimeError as exc:
        raise OSError(str(exc)) from exc


def _archive_dirty_worktree(
    worktree: Path, settings: dict[str, Any], *, batch: dict[str, int] | None = None,
) -> tuple[Path | None, list[str]]:
    try:
        archive_root = _worktree_archive_root(settings, create=True)
    except (OSError, RuntimeError, ValueError) as exc:
        return None, [f"archive root unavailable: {exc}"]

    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    slug = re.sub(r"[^a-zA-Z0-9._-]+", "-", worktree.name).strip("-") or "worktree"
    archive_dir = archive_root / f"{stamp}-{slug}-{time.time_ns()}"
    try:
        archive_dir.mkdir(parents=True, exist_ok=False)
    except OSError as exc:
        return None, [f"archive directory unavailable: {exc}"]

    # Only this attempt's directory belongs to us. A failed retry must not
    # consume the retention budget of earlier, recoverable archives.
    complete = False
    try:
        warnings = _write_worktree_archive(worktree, archive_dir, settings, batch=batch)
        if warnings:
            return None, warnings
        complete = True
        return archive_dir, warnings
    finally:
        if not complete:
            shutil.rmtree(archive_dir, ignore_errors=True)


def _matches_archived_entry(worktree_root: Path, files_root: Path, entry: dict[str, Any]) -> bool:
    source = worktree_root / entry["path"]
    if not _resolve_archive_path(source.parent).is_relative_to(worktree_root):
        return False
    current = source.lstat()
    if entry["kind"] == "symlink":
        return stat.S_ISLNK(current.st_mode) and os.readlink(source) == entry["target"]

    if not stat.S_ISREG(current.st_mode) or current.st_size != entry["size"]:
        return False
    destination = files_root / entry["path"]
    saved = destination.lstat()
    if saved.st_mode != current.st_mode or saved.st_size != current.st_size:
        return False
    # A rewrite can preserve both length and mtime. Compare actual bytes
    # without buffering the whole file, even when copy limits are disabled.
    with source.open("rb") as live, destination.open("rb") as copy:
        while chunk := live.read(128 * 1024):
            if copy.read(len(chunk)) != chunk:
                return False
        return not copy.read(1)


def _write_worktree_archive(
    worktree: Path, archive_dir: Path, settings: dict[str, Any], *, batch: dict[str, int] | None = None,
) -> list[str]:
    warnings: list[str] = []
    # Classify before either patch. A later git add must never turn a
    # required copy into an optional one. Check the index across the listing
    # too, since an add can race the very first ls-files.
    staged = _staged_archive_state(worktree)
    paths = _worktree_changed_paths_for_archive(worktree)
    snapshots = (
        (["status", "--short", "--branch", "--untracked-files=all"], "git-status.txt"),
        (["diff", "--binary", "--full-index"], "git-diff.patch"),
        (["diff", "--cached", "--binary", "--full-index"], "git-diff-cached.patch"),
        (_UNTRACKED_ARGS, "untracked.txt"),
    )
    for args, filename in snapshots:
        # A Git text hunk may contain arbitrary bytes and CRLF. Route the
        # subprocess directly to disk, without buffering a tree-sized patch.
        try:
            with (archive_dir / filename).open("xb") as snapshot:
                subprocess.run(
                    ["git", *args], cwd=worktree, stdout=snapshot, stderr=subprocess.DEVNULL,
                    timeout=60.0, check=True,
                )
                os.fsync(snapshot.fileno())
        except (OSError, subprocess.SubprocessError) as exc:
            return [f"{filename}: {exc}"]

    max_files = max(0, int(settings.get("max_copied_files_per_archive", 200)))
    max_file_bytes = max(0, int(settings.get("max_copied_file_bytes", 2 * 1024 * 1024)))
    max_total_bytes = max(0, int(settings.get("max_copied_bytes_per_archive", 20 * 1024 * 1024)))
    copied_entries = 0
    copied_bytes = 0
    manifest: dict[str, Any] = {
        "worktree_path": str(worktree),
        "archived_at": utc_now(),
        "copied_files": [],
        "skipped_files": [],
        "warnings": warnings,
    }
    files_root = archive_dir / "files"

    worktree_root = _resolve_archive_path(worktree)
    for rel_path in paths:
        source = worktree / rel_path
        # Check the parent first so a leaf symlink is archived as a link.
        try:
            parent = _resolve_archive_path(source.parent)
        except (FileNotFoundError, NotADirectoryError):
            # A tracked deletion can remove the entire directory.
            manifest["skipped_files"].append({"path": rel_path, "reason": "missing"})
            continue
        if not parent.is_relative_to(worktree_root):
            manifest["skipped_files"].append({"path": rel_path, "reason": "outside_worktree"})
            continue
        if source.is_symlink():
            try:
                target = os.readlink(source)
            except OSError as exc:
                return [f"readlink {rel_path}: {exc}"]
            manifest["copied_files"].append({"path": rel_path, "kind": "symlink", "target": target})
            copied_entries += 1
            continue
        if not source.exists():
            manifest["skipped_files"].append({"path": rel_path, "reason": "missing"})
            continue
        if not source.is_file():
            manifest["skipped_files"].append({"path": rel_path, "reason": "not_regular_file"})
            continue
        if not _resolve_archive_path(source).is_relative_to(worktree_root):
            manifest["skipped_files"].append({"path": rel_path, "reason": "outside_worktree"})
            continue
        if max_files and copied_entries >= max_files:
            manifest["skipped_files"].append({"path": rel_path, "reason": "max_files"})
            continue
        try:
            size = source.stat().st_size
        except OSError as exc:
            return [f"stat {rel_path}: {exc}"]
        if max_file_bytes and size > max_file_bytes:
            manifest["skipped_files"].append({"path": rel_path, "reason": f"file_too_large:{size}"})
            continue
        if max_total_bytes and copied_bytes + size > max_total_bytes:
            manifest["skipped_files"].append({"path": rel_path, "reason": "archive_budget_exceeded"})
            continue
        destination = files_root / rel_path
        try:
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, destination)
        except OSError as exc:
            return [f"copy {rel_path}: {exc}"]
        manifest["copied_files"].append({"path": rel_path, "kind": "file", "size": size})
        copied_entries += 1
        copied_bytes += size

    missed = [entry for entry in manifest["skipped_files"] if paths[entry["path"]]]
    if missed:
        return [f"{len(missed)} untracked paths not archived ({missed[0]['reason']})"]

    manifest["copied_bytes"] = copied_bytes
    manifest_path = archive_dir / "manifest.json"
    manifest_text = json.dumps(manifest, ensure_ascii=True, indent=2) + "\n"
    try:
        manifest_path.write_text(manifest_text, encoding="utf-8")
    except OSError as exc:
        return [f"manifest.json: {exc}"]

    # The disk guard prunes immediately after cleanup. Count the whole
    # snapshot, including both patches and metadata, against its own limit.
    # Older snapshots may be evicted, but not earlier copies from this sweep.
    retention_limit = _archive_retention_limit(settings)
    size = 0
    if retention_limit:
        size = _archive_size_bytes(archive_dir, strict=True)
        reserved = sum(batch.values()) if batch else 0
        if reserved + size > retention_limit:
            detail = f" plus {reserved} reserved" if reserved else ""
            return [f"snapshot size {size}{detail} exceeds archive_max_total_bytes {retention_limit}"]

    # Untracked files have no patch to fall back on. Verify both membership
    # and contents while the caller can still roll back this attempt.
    archived = {entry["path"]: entry for entry in manifest["copied_files"] if paths[entry["path"]]}
    if set(_git_archive_paths(worktree, _UNTRACKED_ARGS)) != archived.keys():
        return ["untracked paths changed during archive"]
    for name, entry in archived.items():
        try:
            if not _matches_archived_entry(worktree_root, files_root, entry):
                return [f"untracked path differs from archive: {name!r}"]
        except OSError as exc:
            return [f"cannot verify untracked path {name!r}: {exc}"]
    # Symlink targets are recoverable only from this file.
    if manifest_path.read_text(encoding="utf-8") != manifest_text:
        return ["manifest.json differs from the recorded archive"]
    if _staged_archive_state(worktree) != staged:
        return ["Git index changed during archive"]
    if batch is not None:
        batch[str(archive_dir)] = size
    return warnings


WORKSPACE_PACKAGE_PARENTS = ("apps", "packages")


def node_modules_dirs(checkout: Path) -> list[Path]:
    """Where pnpm installs in this checkout: its root, each app and each package."""
    owners = [checkout]
    for parent in WORKSPACE_PACKAGE_PARENTS:
        if (checkout / parent).is_dir():
            owners.extend(entry for entry in sorted((checkout / parent).iterdir()) if entry.is_dir())
    return [owner / "node_modules" for owner in owners if os.path.lexists(owner / "node_modules")]


def node_modules_packages(node_modules: Path) -> list[Path]:
    """The package entries of one node_modules, including those inside @scopes.

    Dot entries (.pnpm, .bin, .modules.yaml, tool caches) are not packages.
    """
    packages: list[Path] = []
    for entry in sorted(node_modules.iterdir()):
        if entry.name.startswith("@") and entry.is_dir() and not entry.is_symlink():
            packages.extend(sorted(entry.iterdir()))
        elif not entry.name.startswith("."):
            packages.append(entry)
    return packages


def _canonical_links_through(repo_root: Path, worktree: Path) -> list[Path]:
    """Canonical node_modules links that stop resolving if `worktree` goes away.

    An install that ran through a worktree whose node_modules was a link to the
    canonical one leaves links such as `../.artifacts/.../<worktree>/
    node_modules/.pnpm/x`. While the worktree exists they resolve back into the
    canonical store, so where a link ends says nothing. Every step it passes
    through counts, and so does a link that is already dead.
    """
    links: list[Path] = []
    for node_modules in node_modules_dirs(repo_root):
        if node_modules.is_symlink():
            links.append(node_modules)
        try:
            links.extend(entry for entry in node_modules_packages(node_modules) if entry.is_symlink())
        except FileNotFoundError:
            continue  # A dead node_modules link, or an install replacing it now.
    through = []
    for link in links:
        try:
            locations = _path_locations(link)
        except FileNotFoundError:
            continue
        except (OSError, RuntimeError):
            # A loop leads nowhere, but may still be spelled through the tree.
            locations = {Path(os.path.normpath(link.parent / os.readlink(link)))}
        if any(location.is_relative_to(worktree) for location in locations):
            through.append(link)
    return through


def _cleanup_registered_worktree(
    repo_root: Path,
    worktree: Path,
    settings: dict[str, Any],
    *,
    batch: dict[str, int] | None = None,
    ancestors: set[Path] | None = None,
) -> dict[str, Any]:
    try:
        # The sweep shares one inventory. Standalone calls must establish
        # the same boundary before Git can recursively remove a directory.
        if ancestors is None:
            registered = _registered_worktrees(repo_root.resolve())
            worktree = worktree.resolve()
            if worktree not in registered:
                raise ValueError("unknown worktree")
            ancestors = _ancestors(registered)
        if worktree in ancestors:
            raise ValueError("contains another registered worktree")
        # A surviving directory with a missing .git file is not a missing
        # checkout. Git might otherwise report the enclosing repo's status.
        if worktree != repo_root and not stat.S_ISREG((worktree / ".git").lstat().st_mode):
            raise ValueError("expected a linked worktree .git file")
        # Read this per removal, not once per sweep: an install can repoint the
        # canonical links while earlier worktrees are being archived.
        links = _canonical_links_through(repo_root.resolve(), worktree)
        if links:
            names = ", ".join(str(link.relative_to(repo_root.resolve())) for link in links[:3])
            more = f" and {len(links) - 3} more" if len(links) > 3 else ""
            return {
                "removed": False, "archived": None, "skipped": True, "error": None,
                "warning": f"kept: canonical node_modules still links through it ({names}{more})",
                "canonical_links": len(links),
            }
        status = _git_capture(
            worktree, ["-c", "core.quotePath=true", "status", "--porcelain", "--untracked-files=all"],
            timeout=30.0,
        )
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
        return {"removed": False, "archived": None, "warning": None, "error": _diagnostic(str(exc))[:240]}
    dirty = bool((status.stdout or "").strip())
    # Git can report an empty status and exit zero after failing to read a
    # directory. Even a non-forced remove can then discard the worktree index.
    if status.returncode != 0 or (not dirty and status.stderr):
        message = (status.stderr or status.stdout or "").strip().replace("\n", " | ")
        return {"removed": False, "archived": None, "warning": None, "error": _diagnostic(message)[:240]}

    archive_dir: Path | None = None
    if dirty:
        # The two sweeps can have different policies. Never let one discard
        # work that the other could not archive, even with removal enabled.
        if not settings.get("archive_dirty_worktrees", True):
            return {"removed": False, "archived": None, "skipped": True, "warning": None, "error": None}
        try:
            archive_dir, warnings = _archive_dirty_worktree(worktree, settings, batch=batch)
        except (OSError, subprocess.SubprocessError, UnicodeError) as exc:
            archive_dir, warnings = None, [str(exc)]
        if archive_dir is None or warnings:
            # No removal, even with force enabled. Other worktrees can still be checked.
            message = " | ".join(warnings[:2]) or "incomplete archive"
            error = _diagnostic(f"archive: {message}")[:240]
            return {"removed": False, "archived": None, "warning": None, "error": error}

    return _remove_worktree(repo_root, worktree, settings, archive_dir)


def _remove_worktree(
    repo_root: Path, worktree: Path, settings: dict[str, Any], archive_dir: Path | None,
) -> dict[str, Any]:
    command = ["worktree", "remove"]
    force_remove = bool(
        settings.get("force_remove_dirty_worktrees_after_archive", True)
        or settings.get("remove_dirty_worktrees", False)
    )
    if archive_dir is not None and force_remove:
        command.append("--force")
    command.append(str(worktree))
    error = None
    try:
        result = _git_capture(repo_root, command, timeout=60.0)
        if result.returncode != 0:
            error = (result.stderr or result.stdout or "git worktree remove failed").strip().replace("\n", " | ")
    except (OSError, subprocess.SubprocessError) as exc:
        error = str(exc)
    return {
        "removed": error is None,
        "archived": str(archive_dir) if archive_dir else None,
        "warning": None,
        "error": _diagnostic(error)[:240] if error is not None else None,
    }


SESSION_CLAIM_FILENAME = ".orchestrator-session"


def _protected_worktree(
    path: Path, repo_root: Path, active_roots: set[str], archive_roots: set[Path],
) -> str | None:
    """Why this worktree must not be reclaimed, or None if it may be.

    Reclamation used to ask "is this under .artifacts/worktrees/auto?" and skip
    everything else. Workers create review and verification worktrees wherever
    they happen to be standing -- .artifacts/worktrees/review/,
    .artifacts/review-tmp/, /tmp/<task>-review -- so of 86 registered worktrees
    exactly one was in scope, and 80 could never be reclaimed at all.

    Asking the inverse question covers every one of them without enumerating
    paths that the next ad-hoc location would escape anyway. git already knows
    where every worktree is; the only thing worth writing down is which ones
    are load-bearing.

    The protected set stays small because removal is not destructive to
    history: `git worktree remove` keeps the branch and its commits, so only
    uncommitted work is at stake, and that is archived before removal.
    """
    if path == repo_root:
        return "canonical checkout"
    if str(path) in active_roots:
        return "active worker workspace"
    # Even a clean worktree can contain the only copy under an ignored path.
    if any(root.is_relative_to(path) for root in archive_roots):
        return "worktree archive"
    # The supervisor executes from a release worktree. Removing one pulls the
    # code out from under the running process.
    if _path_is_within(path, repo_root / ".artifacts" / "releases"):
        return "release snapshot"
    # Nothing here knew that a session -- a person, or an agent working
    # interactively -- can be standing in a worktree. Only dispatched workers
    # register a workspace, so any tree an interactive session opened was
    # reclaimed out from under it, which left the canonical checkout as the
    # only place such a session could safely work. That is precisely how four
    # sessions ended up sharing one working tree and moving each other's HEAD.
    #
    # The claim is a file the session writes in the tree it is using, so the
    # answer stays with the thing being protected rather than in a list here
    # that the next location would escape. Removing the file gives the tree
    # back; the sweep needs no further knowledge of who claimed it.
    try:
        (path / SESSION_CLAIM_FILENAME).lstat()
    except FileNotFoundError:
        return None
    return "claimed by a session"


def _worktree_root_stat(path: Path) -> os.stat_result | None:
    # Git marks even an existing checkout "prunable" on EACCES. Only ENOENT
    # on the root itself permits removal of a stale registration.
    try:
        return path.lstat()
    except FileNotFoundError:
        return None


def _cleanup_registered_worker_worktrees(
    config: dict[str, Any],
    state: dict[str, Any],
    settings: dict[str, Any] | None,
    *,
    respect_retention: bool,
) -> dict[str, Any]:
    try:
        repo_root = config_path(config, "status_file").parent.resolve()
    except KeyError:
        return {
            "checked": 0,
            "removed": 0,
            "skipped": 0,
            "failed": 0,
            "archived": 0,
            "unlocked": 0,
            "errors": ["missing status_file path"],
        }
    if not _worker_worktrees_enabled(config):
        return {
            "checked": 0,
            "removed": 0,
            "skipped": 0,
            "failed": 0,
            "archived": 0,
            "unlocked": 0,
            "errors": ["worker worktrees disabled"],
        }

    cleanup_settings = worktree_cleanup_settings(config, settings)
    if not cleanup_settings.get("enabled", True):
        return {
            "checked": 0,
            "removed": 0,
            "skipped": 0,
            "failed": 0,
            "archived": 0,
            "unlocked": 0,
            "errors": ["worker workspace cleanup disabled"],
        }

    cutoff = None
    if respect_retention:
        retention_seconds = max(0.0, float(cleanup_settings.get("worktree_retention_days", 3.0))) * 86400.0
        cutoff = time.time() - retention_seconds

    max_removed = max(0, int(cleanup_settings.get("max_worktrees_removed_per_tick", 200)))
    active_roots = active_worker_workspace_roots(state)
    archive_roots = _protected_archive_roots(config, cleanup_settings)
    batch: dict[str, int] | None = {} if respect_retention else None
    checked = removed = skipped = failed = archived = unlocked = 0
    errors: list[str] = []
    warnings: list[str] = []
    linked: dict[str, str] = {}

    try:
        records = _registered_worktrees(repo_root)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
        # Never prune Git metadata or remove a tree using a partial inventory.
        return {
            "checked": 0, "removed": 0, "skipped": 0, "failed": 1, "archived": 0, "unlocked": 0,
            "errors": [_diagnostic(f"git worktree list: {exc}")[:240]],
        }

    # Git can remove an entire ignored directory without noticing a second
    # checkout inside it. Protect parents before lock, age or status checks,
    # including when a child is itself ineligible for this sweep.
    ancestors = _ancestors(records)
    for path, lock_reason in sorted(records.items(), key=lambda item: str(item[0])):
        if max_removed and removed >= max_removed:
            break
        try:
            if path in ancestors or _protected_worktree(path, repo_root, active_roots, archive_roots) is not None:
                continue
            root_stat = _worktree_root_stat(path)
        except (OSError, RuntimeError) as exc:
            checked += 1
            failed += 1
            if len(errors) < 10:
                errors.append(f"{path}: {exc}")
            continue
        checked += 1
        # A lock is an explicit ownership signal from Git, so it is respected --
        # except for git's own `initializing` marker, which only ever means "an
        # add is in progress" and outlives the add when the supervisor is killed
        # mid-worktree-add. Reclaim those once they are far too old to be real.
        if lock_reason is not None:
            released, detail = _release_dead_initializing_lock(
                repo_root, path, lock_reason, cleanup_settings
            )
            if released:
                unlocked += 1
                if len(warnings) < 10:
                    warnings.append(f"{path}: {detail}")
            else:
                skipped += 1
                if len(warnings) < 10:
                    warnings.append(f"{path}: skipped locked worktree ({lock_reason or 'locked'})")
                    if detail:
                        warnings[-1] += f" [{detail}]"
                continue
        if root_stat is None:
            # Repository-wide prune can discard an inaccessible or active
            # sibling's index. Ask Git to drop just this absent checkout.
            outcome = _remove_worktree(repo_root, path, cleanup_settings, archive_dir=None)
        elif cutoff is not None and root_stat.st_mtime > cutoff:
            skipped += 1
            continue
        else:
            outcome = _cleanup_registered_worktree(repo_root, path, cleanup_settings, batch=batch, ancestors=ancestors)
        if outcome.get("skipped"):
            skipped += 1
            if outcome.get("canonical_links"):
                linked[_diagnostic(str(path))] = outcome["warning"]
            continue
        if outcome.get("removed"):
            removed += 1
            if outcome.get("archived"):
                archived += 1
            warning = outcome.get("warning")
            if warning and len(warnings) < 10:
                warnings.append(f"{path}: {warning}")
            continue
        failed += 1
        if len(errors) < 10:
            errors.append(f"{path}: {outcome.get('error') or 'cleanup failed'}")

    result = {
        "checked": checked,
        "removed": removed,
        "skipped": skipped,
        "failed": failed,
        "archived": archived,
        # Surfaced so a reclaim that only ever unlocks (and never removes) is
        # visible in the disk-guard record instead of reading as "did nothing".
        "unlocked": unlocked,
        "errors": [_diagnostic(error) for error in errors],
    }
    if warnings:
        result["warnings"] = [_diagnostic(warning) for warning in warnings]
    if linked:
        result["kept_for_canonical_links"] = linked
    if batch:
        # Only the stale-worktree sweep is immediately followed by pruning.
        config["_pending_worktree_archives"] = batch
    return result


def prune_stale_worker_worktrees(
    config: dict[str, Any],
    state: dict[str, Any],
    settings: dict[str, Any] | None,
) -> dict[str, Any]:
    return _cleanup_registered_worker_worktrees(
        config,
        state,
        settings,
        respect_retention=True,
    )


def release_inactive_worker_worktrees(
    config: dict[str, Any],
    state: dict[str, Any],
    settings: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return _cleanup_registered_worker_worktrees(
        config,
        state,
        settings,
        respect_retention=False,
    )


def cleanup_inactive_worker_worktrees(
    config: dict[str, Any],
    state: dict[str, Any],
) -> bool:
    """Run inactive-worktree cleanup as throttled maintenance, not per poll."""
    settings = worktree_cleanup_settings(config)
    interval = max(1.0, float(settings.get("release_interval_seconds", 60.0)))
    maintenance = state.setdefault("maintenance", {}).setdefault(
        "worker_workspace_cleanup", {}
    )
    now = datetime.now(timezone.utc)
    last_attempt = parse_iso_utc(maintenance.get("last_attempt_at"))
    if last_attempt is not None and (now - last_attempt).total_seconds() < interval:
        return False

    maintenance["last_attempt_at"] = now.replace(microsecond=0).isoformat().replace(
        "+00:00", "Z"
    )
    reported = (maintenance.get("last_result") or {}).get("kept_for_canonical_links") or {}
    cleanup_result = release_inactive_worker_worktrees(config, state, settings)
    maintenance["last_result"] = cleanup_result
    # This sweep repeats every minute; say it once per worktree, not per sweep.
    for path, reason in (cleanup_result.get("kept_for_canonical_links") or {}).items():
        if path not in reported:
            write_activity_log(
                config,
                {
                    "type": "worker_workspace_kept_for_canonical_links",
                    "message": f"{path}: {reason}. Repair the canonical node_modules to release it.",
                    "workspace": path,
                },
            )
    unlocked = int(cleanup_result.get("unlocked") or 0)
    if int(cleanup_result.get("removed") or 0) > 0 or unlocked > 0:
        archived = int(cleanup_result.get("archived") or 0)
        message = f"Released {cleanup_result.get('removed')} inactive auto worktree(s)"
        if archived > 0:
            message += f" after archiving {archived} dirty worktree(s)"
        if unlocked > 0:
            message += (
                f"; reclaimed {unlocked} worktree(s) stranded by an interrupted "
                "`git worktree add`"
            )
        if int(cleanup_result.get("failed") or 0) > 0:
            message += f"; {cleanup_result.get('failed')} cleanup failure(s) remain"
        write_activity_log(
            config,
            {
                "type": "worker_workspace_cleanup",
                "message": message,
                "checked": cleanup_result.get("checked"),
                "removed": cleanup_result.get("removed"),
                "skipped": cleanup_result.get("skipped"),
                "failed": cleanup_result.get("failed"),
                "archived": cleanup_result.get("archived"),
                "unlocked": cleanup_result.get("unlocked"),
                "errors": cleanup_result.get("errors"),
            },
        )
    return True


def _disk_guard_should_cleanup(record: dict[str, Any], settings: dict[str, Any], snapshot: dict[str, Any]) -> bool:
    if float(snapshot.get("usage_percent") or 0.0) >= float(settings.get("cleanup_usage_percent", 85.0)):
        return True
    last_cleanup = parse_iso_utc(record.get("last_cleanup_at"))
    if last_cleanup is None:
        return True
    return (datetime.now(timezone.utc) - last_cleanup).total_seconds() >= float(
        settings.get("cleanup_interval_seconds", 3600.0)
    )
