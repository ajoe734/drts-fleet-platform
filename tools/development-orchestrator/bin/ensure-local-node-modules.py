#!/usr/bin/env python3
from __future__ import annotations

import argparse
import hashlib
import os
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]
MODULES_YAML = Path("node_modules/.modules.yaml")
DEPENDENCY_MARKER = Path("node_modules/.drts-dependency-inputs.sha256")
WORKSPACE_IMPORTER_DIRS = ("apps", "packages")


@dataclass
class HealthCheck:
    healthy: bool
    status: str
    details: list[str]


@dataclass
class CorruptionReport:
    empty_package_dirs: list[str]
    empty_scope_dirs: list[str]
    broken_symlinks: list[str]
    symlinked_dot_entries: list[str]
    symlinked_scope_dirs: list[str]
    symlinked_pnpm_entries: list[str]
    corrupted_roots: set[Path]


def _dependency_input_paths(root: Path) -> list[Path]:
    """Return the files that determine a workspace's installed dependency graph."""
    paths = [
        root / "package.json",
        root / "pnpm-lock.yaml",
        root / "pnpm-workspace.yaml",
        root / ".npmrc",
    ]
    for importer_dir in WORKSPACE_IMPORTER_DIRS:
        base = root / importer_dir
        if base.is_dir():
            paths.extend(entry / "package.json" for entry in sorted(base.iterdir()) if entry.is_dir())
    return [path for path in paths if path.is_file()]


def dependency_input_digest(root: Path) -> str:
    digest = hashlib.sha256()
    for path in _dependency_input_paths(root):
        digest.update(path.relative_to(root).as_posix().encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()


def _dependency_marker_matches(root: Path) -> bool:
    try:
        return (root / DEPENDENCY_MARKER).read_text(encoding="utf-8").strip() == dependency_input_digest(root)
    except FileNotFoundError:
        return False


def write_dependency_marker(root: Path) -> None:
    marker = root / DEPENDENCY_MARKER
    if not marker.parent.is_dir():
        return
    marker.write_text(f"{dependency_input_digest(root)}\n", encoding="utf-8")


def _parse_virtual_store_dir(modules_yaml: Path) -> str | None:
    try:
        text = modules_yaml.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None
    for pattern in (
        re.compile(r'"virtualStoreDir"\s*:\s*"([^"]+)"'),
        re.compile(r"virtualStoreDir:\s*([^\n]+)"),
    ):
        match = pattern.search(text)
        if match:
            return match.group(1).strip().strip('"').strip("'")
    return None


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
    except ValueError:
        return False
    return True


def _workspace_node_modules_candidates(root: Path) -> list[Path]:
    candidates: list[Path] = [root / "node_modules"]
    for importer_dir in WORKSPACE_IMPORTER_DIRS:
        base = root / importer_dir
        if base.is_symlink() or not base.is_dir():
            continue
        for entry in sorted(base.iterdir()):
            if entry.is_symlink() or not entry.is_dir():
                continue
            candidates.append(entry / "node_modules")
    return candidates


def _has_no_symlink_ancestors(target: Path, root: Path) -> bool:
    """Return True iff target is strictly inside root with no symlinked ancestors."""
    try:
        rel = target.relative_to(root)
    except ValueError:
        return False
    if not rel.parts:
        return False
    current = root
    for part in rel.parts[:-1]:
        current = current / part
        if current.is_symlink() or not current.is_dir():
            return False
    root_resolved = root.resolve(strict=False)
    return _is_within(current.resolve(strict=False), root_resolved)


def _unlink_if_regular_within(path: Path, root: Path) -> None:
    if not _has_no_symlink_ancestors(path, root):
        raise ValueError(f"refusing to unlink path outside root or through symlink: {path}")
    if os.path.lexists(path) and not path.is_symlink() and path.is_file():
        path.unlink()


def _safe_remove_tree_within(target: Path, root: Path) -> None:
    """Remove target strictly within root without following any symlinks."""
    if not _has_no_symlink_ancestors(target, root):
        raise ValueError(f"refusing to remove path outside root or through symlink: {target}")
    if not os.path.lexists(target):
        return
    if target.is_symlink() or not target.is_dir():
        target.unlink()
        return

    def _remove_dir(path: Path) -> None:
        try:
            with os.scandir(path) as it:
                entries = list(it)
        except PermissionError:
            os.chmod(path, 0o700)
            with os.scandir(path) as it:
                entries = list(it)
        for entry in entries:
            entry_path = Path(entry.path)
            if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                try:
                    os.unlink(entry_path)
                except PermissionError:
                    os.chmod(path, 0o700)
                    os.unlink(entry_path)
            else:
                _remove_dir(entry_path)
        os.rmdir(path)

    _remove_dir(target)


def _dir_is_empty(path: str | Path) -> bool:
    with os.scandir(path) as it:
        return next(it, None) is None


def _read_link_target(path: str | Path) -> str:
    try:
        return os.readlink(path)
    except OSError:
        return "<unreadable>"


def _scan_single_node_modules(
    nm: Path,
    owner_nm: Path,
    root: Path,
    report: CorruptionReport,
) -> None:
    try:
        with os.scandir(nm) as it:
            entries = sorted(it, key=lambda e: e.name)
    except OSError:
        return
    for entry in entries:
        if entry.name.startswith("."):
            if entry.is_symlink():
                rel = str(Path(entry.path).relative_to(root))
                report.symlinked_dot_entries.append(f"{rel} -> {_read_link_target(entry.path)}")
                report.corrupted_roots.add(owner_nm)
            continue
        entry_path = Path(entry.path)
        rel = str(entry_path.relative_to(root))
        if entry.name.startswith("@"):
            if entry.is_symlink():
                report.symlinked_scope_dirs.append(f"{rel} -> {_read_link_target(entry.path)}")
                report.corrupted_roots.add(owner_nm)
            elif entry.is_dir(follow_symlinks=False):
                try:
                    with os.scandir(entry.path) as sub_it:
                        children = sorted(sub_it, key=lambda e: e.name)
                except OSError:
                    continue
                if not children:
                    report.empty_scope_dirs.append(rel)
                    report.corrupted_roots.add(owner_nm)
                    continue
                for child in children:
                    if child.name.startswith("."):
                        continue
                    child_rel = str(Path(child.path).relative_to(root))
                    if child.is_symlink():
                        if not os.path.exists(child.path):
                            report.broken_symlinks.append(f"{child_rel} -> {_read_link_target(child.path)}")
                            report.corrupted_roots.add(owner_nm)
                    elif child.is_dir(follow_symlinks=False):
                        if _dir_is_empty(child.path):
                            report.empty_package_dirs.append(child_rel)
                            report.corrupted_roots.add(owner_nm)
        else:
            if entry.is_symlink():
                if not os.path.exists(entry.path):
                    report.broken_symlinks.append(f"{rel} -> {_read_link_target(entry.path)}")
                    report.corrupted_roots.add(owner_nm)
            elif entry.is_dir(follow_symlinks=False):
                if _dir_is_empty(entry.path):
                    report.empty_package_dirs.append(rel)
                    report.corrupted_roots.add(owner_nm)


def _scan_node_modules_corruption(root: Path) -> CorruptionReport:
    report = CorruptionReport([], [], [], [], [], [], set())
    for candidate in _workspace_node_modules_candidates(root):
        if candidate.is_symlink():
            if not candidate.exists():
                report.broken_symlinks.append(
                    f"{candidate.relative_to(root)} -> {_read_link_target(candidate)}"
                )
        elif candidate.is_dir():
            _scan_single_node_modules(candidate, candidate, root, report)

    root_nm = root / "node_modules"
    pnpm_dir = root_nm / ".pnpm"
    if not root_nm.is_symlink() and root_nm.is_dir() and not pnpm_dir.is_symlink() and pnpm_dir.is_dir():
        hoisted_nm = pnpm_dir / "node_modules"
        if not hoisted_nm.is_symlink() and hoisted_nm.is_dir():
            _scan_single_node_modules(hoisted_nm, root_nm, root, report)
        try:
            with os.scandir(pnpm_dir) as it:
                pkg_entries = sorted(it, key=lambda e: e.name)
        except OSError:
            pkg_entries = []
        for pkg_entry in pkg_entries:
            if pkg_entry.is_symlink():
                report.symlinked_pnpm_entries.append(
                    f"{Path(pkg_entry.path).relative_to(root)} -> {_read_link_target(pkg_entry.path)}"
                )
                report.corrupted_roots.add(root_nm)
                continue
            if pkg_entry.name == "node_modules" or not pkg_entry.is_dir(follow_symlinks=False):
                continue
            inner_nm = Path(pkg_entry.path) / "node_modules"
            if inner_nm.is_symlink():
                if not inner_nm.exists():
                    report.broken_symlinks.append(
                        f"{inner_nm.relative_to(root)} -> {_read_link_target(inner_nm)}"
                    )
                else:
                    report.symlinked_pnpm_entries.append(
                        f"{inner_nm.relative_to(root)} -> {_read_link_target(inner_nm)}"
                    )
                report.corrupted_roots.add(root_nm)
            elif inner_nm.is_dir():
                _scan_single_node_modules(inner_nm, root_nm, root, report)
    return report


def _format_preview(items: list[str], limit: int = 5) -> str:
    preview = "; ".join(items[:limit])
    suffix = f" (+{len(items) - limit} more)" if len(items) > limit else ""
    return f"{preview}{suffix}"


def _workspace_node_modules_symlink_offenders(root: Path) -> list[str]:
    offenders: list[str] = []
    for candidate in _workspace_node_modules_candidates(root):
        if not candidate.is_symlink():
            continue
        try:
            resolved = candidate.resolve(strict=False)
        except OSError:
            resolved = candidate
        offenders.append(f"{candidate.relative_to(root)} -> {resolved}")
    return offenders


def _external_node_modules_symlink_offenders(root: Path) -> list[str]:
    offenders: list[str] = []
    for candidate in _workspace_node_modules_candidates(root):
        if not candidate.is_symlink():
            continue
        try:
            resolved = candidate.resolve(strict=False)
        except OSError:
            continue
        if _is_within(resolved, root):
            continue
        offenders.append(f"{candidate.relative_to(root)} -> {resolved}")
    return offenders


def _candidate_pnpm_symlinks(root: Path) -> list[Path]:
    candidates: list[Path] = []
    for node_modules in _workspace_node_modules_candidates(root):
        if node_modules.is_symlink() or not node_modules.is_dir():
            continue
        for entry in node_modules.iterdir():
            if entry.name == ".pnpm":
                continue
            if entry.is_symlink():
                candidates.append(entry)
                continue
            if entry.is_dir() and entry.name.startswith("@"):
                for scoped_entry in entry.iterdir():
                    if scoped_entry.is_symlink():
                        candidates.append(scoped_entry)
    return candidates


def _external_virtual_store_links(root: Path) -> dict[Path, Path]:
    """Package links that lead to a store other than this root's own."""
    local_virtual_store = root.resolve(strict=False) / "node_modules" / ".pnpm"
    offenders: dict[Path, Path] = {}
    for candidate in _candidate_pnpm_symlinks(root):
        try:
            resolved = candidate.resolve(strict=False)
        except (OSError, RuntimeError):
            continue
        if ".pnpm" in resolved.parts and not _is_within(resolved, local_virtual_store):
            offenders[candidate] = resolved
    return offenders


def _virtual_store_is_local(root: Path, virtual_store_dir: str | None) -> bool:
    if virtual_store_dir is None:
        return False

    expected = root.resolve(strict=False) / "node_modules" / ".pnpm"
    actual = (root / "node_modules" / virtual_store_dir).resolve(strict=False)
    return actual == expected


def check_node_modules_health(root: Path) -> HealthCheck:
    node_modules = root / "node_modules"
    modules_yaml = root / MODULES_YAML
    if node_modules.is_symlink() and not node_modules.exists():
        return HealthCheck(
            False,
            "polluted",
            [f"broken symlinks found in node_modules: node_modules -> {_read_link_target(node_modules)}"],
        )
    if not node_modules.exists():
        return HealthCheck(False, "missing", ["node_modules directory is missing"])
    if not modules_yaml.exists():
        return HealthCheck(False, "missing", [f"{MODULES_YAML} is missing"])

    details: list[str] = []
    workspace_node_modules_symlinks = _workspace_node_modules_symlink_offenders(root)
    if workspace_node_modules_symlinks:
        preview = "; ".join(workspace_node_modules_symlinks[:5])
        suffix = (
            f" (+{len(workspace_node_modules_symlinks) - 5} more)"
            if len(workspace_node_modules_symlinks) > 5
            else ""
        )
        details.append(
            "workspace node_modules directories are symlinked instead of local: "
            f"{preview}{suffix}"
        )

    virtual_store_dir = _parse_virtual_store_dir(modules_yaml)
    if not _virtual_store_is_local(root, virtual_store_dir):
        details.append(
            "node_modules/.modules.yaml does not point virtualStoreDir at the "
            f"local .pnpm store (got {virtual_store_dir or '<missing>'})"
        )

    external_node_modules_links = _external_node_modules_symlink_offenders(root)
    if external_node_modules_links:
        preview = "; ".join(external_node_modules_links[:5])
        suffix = (
            f" (+{len(external_node_modules_links) - 5} more)"
            if len(external_node_modules_links) > 5
            else ""
        )
        details.append(
            "workspace importer node_modules symlinks escape the local "
            f"workspace root: {preview}{suffix}"
        )

    external_links = [
        f"{link.relative_to(root)} -> {resolved}" for link, resolved in _external_virtual_store_links(root).items()
    ]
    if external_links:
        preview = "; ".join(external_links[:5])
        suffix = f" (+{len(external_links) - 5} more)" if len(external_links) > 5 else ""
        details.append(f"node_modules symlinks escape the local virtual store: {preview}{suffix}")

    corruption = _scan_node_modules_corruption(root)
    if corruption.empty_package_dirs:
        details.append(
            f"empty package directories found in node_modules: {_format_preview(corruption.empty_package_dirs)}"
        )
    if corruption.empty_scope_dirs:
        details.append(
            f"empty @scope directories found in node_modules: {_format_preview(corruption.empty_scope_dirs)}"
        )
    if corruption.broken_symlinks:
        details.append(
            f"broken symlinks found in node_modules: {_format_preview(corruption.broken_symlinks)}"
        )
    if corruption.symlinked_dot_entries:
        details.append(
            f"symlinked dot entries found in node_modules: {_format_preview(corruption.symlinked_dot_entries)}"
        )
    if corruption.symlinked_scope_dirs:
        details.append(
            f"symlinked @scope directories found in node_modules: {_format_preview(corruption.symlinked_scope_dirs)}"
        )
    if corruption.symlinked_pnpm_entries:
        details.append(
            f"symlinked .pnpm entries found in node_modules: {_format_preview(corruption.symlinked_pnpm_entries)}"
        )

    if not _dependency_marker_matches(root):
        details.append("installed dependencies do not match the workspace dependency inputs")

    if details:
        status = "stale" if len(details) == 1 and details[0].startswith("installed dependencies") else "polluted"
        return HealthCheck(False, status, details)
    return HealthCheck(True, "healthy", ["node_modules uses the local .pnpm virtual store"])


def _unlink_symlinked_node_modules_dirs(root: Path) -> list[str]:
    removed: list[str] = []
    for candidate in _workspace_node_modules_candidates(root):
        if not candidate.is_symlink():
            continue
        candidate.unlink()
        removed.append(str(candidate.relative_to(root)))
    return removed


def repair_node_modules(root: Path) -> int:
    removed = _unlink_symlinked_node_modules_dirs(root)
    if removed:
        print(
            "[node-modules-health] Removing symlinked node_modules directories: "
            + ", ".join(removed),
            file=sys.stderr,
        )
    corruption = _scan_node_modules_corruption(root)
    if corruption.corrupted_roots:
        corrupted_list = sorted(corruption.corrupted_roots)
        print(
            "[node-modules-health] Removing corrupted local node_modules directories: "
            + ", ".join(str(path.relative_to(root)) for path in corrupted_list),
            file=sys.stderr,
        )
        for corrupted_dir in corrupted_list:
            _safe_remove_tree_within(corrupted_dir, root)
        root_nm = root / "node_modules"
        if root_nm not in corruption.corrupted_roots and not root_nm.is_symlink() and root_nm.is_dir():
            # Invalidate pnpm's install state markers so it does not short-circuit
            # as "Already up to date" when only a workspace node_modules was purged.
            _unlink_if_regular_within(root / MODULES_YAML, root)
            pnpm_dir = root_nm / ".pnpm"
            if not pnpm_dir.is_symlink() and pnpm_dir.is_dir():
                _unlink_if_regular_within(pnpm_dir / "lock.yaml", root)
    env = dict(os.environ)
    env["CI"] = "true"
    result = subprocess.run(
        ["pnpm", "install", "--frozen-lockfile", "--prefer-offline"],
        cwd=root,
        env=env,
        check=False,
    )
    if result.returncode == 0:
        # A task worktree starts with links into the canonical store. pnpm
        # replaced those this checkout declares; the rest are not its packages.
        for link in _external_virtual_store_links(root):
            link.unlink()
            parent = link.parent
            if parent.name.startswith("@") and not parent.is_symlink() and parent.is_dir() and _dir_is_empty(parent):
                parent.rmdir()
        write_dependency_marker(root)
    return result.returncode


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Check or repair canonical-root node_modules so its virtual store stays local."
    )
    parser.add_argument(
        "mode",
        choices=("check", "repair"),
        nargs="?",
        default="check",
        help="check reports drift; repair re-runs `CI=true pnpm install --frozen-lockfile --prefer-offline` when unhealthy",
    )
    parser.add_argument(
        "--root",
        default=str(ROOT),
        help="workspace root to inspect (defaults to this repository root)",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    root = Path(args.root).resolve()

    health = check_node_modules_health(root)
    if health.healthy:
        print(f"[node-modules-health] OK: {health.details[0]}")
        return 0

    for detail in health.details:
        print(f"[node-modules-health] WARN: {detail}", file=sys.stderr)

    if args.mode == "check":
        return 1

    print("[node-modules-health] Repairing with `CI=true pnpm install --frozen-lockfile --prefer-offline`...", file=sys.stderr)
    exit_code = repair_node_modules(root)
    if exit_code != 0:
        print(f"[node-modules-health] ERROR: pnpm install failed with exit code {exit_code}", file=sys.stderr)
        return exit_code

    healed = check_node_modules_health(root)
    if not healed.healthy:
        for detail in healed.details:
            print(f"[node-modules-health] ERROR: {detail}", file=sys.stderr)
        return 1

    print(f"[node-modules-health] OK: {healed.details[0]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
