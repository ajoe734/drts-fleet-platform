"""Reclaim the unnamed Docker volumes that removed containers leave behind.

A database image declares a volume for its data directory. `docker rm -f`
without `-v` removes the container and keeps that volume under a generated
name, so nothing can find its way back to it. Test databases left about 10 GB
of them per day on one development host.

A volume is removed only when all of this holds:

- Docker itself marked it as unnamed, and nobody added a label or a driver.
  A named volume, such as one from a compose file, is never a candidate.
- No container refers to it, running or stopped. Docker checks this again
  while removing, so a volume taken into use meanwhile is refused.
- It was created at least `min_age_hours` ago.
- No open card names it and no `exclude` pattern matches it.

Driven by `supervisor.scratch_cleanup.docker_volumes` and run by the same child
process as the scratch sweep. Off unless the section is present.
"""
from __future__ import annotations

import fnmatch
import json
import re
import subprocess
from datetime import datetime, timezone
from typing import Any, Callable, Iterable

from common import parse_iso_utc

UNNAMED_LABEL = "com.docker.volume.anonymous"
DEFAULTS: dict[str, Any] = {"min_age_hours": 24.0}
_SHORT_ID = 12
SIZE_PATTERN = r"[\d.]+[kMGT]?B"
_UNITS = {"B": 1, "kB": 10 ** 3, "MB": 10 ** 6, "GB": 10 ** 9, "TB": 10 ** 12}


def docker_volume_settings(raw: Any) -> dict[str, Any]:
    settings = dict(raw) if isinstance(raw, dict) else {}
    settings.setdefault("enabled", bool(settings))
    for key, value in DEFAULTS.items():
        settings.setdefault(key, value)
    exclude = settings.get("exclude")
    if isinstance(exclude, str):
        exclude = [exclude]
    settings["exclude"] = [str(item) for item in exclude] if isinstance(exclude, Iterable) else []
    return settings


def run_docker(*args: str, timeout: float = 60.0) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["docker", *args], capture_output=True, text=True, check=False, timeout=timeout)


def checked(result: subprocess.CompletedProcess[str]) -> str:
    if result.returncode != 0:
        raise RuntimeError(f"docker {' '.join(result.args[1:3])} failed: {result.stderr.strip()[:160]}")
    return result.stdout


def parse_size(text: Any) -> int | None:
    """Bytes from what Docker prints, such as `150.5MB`."""
    match = re.fullmatch(r"([\d.]+)([kMGT]?B)", str(text or ""))
    return int(float(match[1]) * _UNITS[match[2]]) if match else None


def _unused_volumes() -> list[dict[str, Any]]:
    names = checked(run_docker("volume", "ls", "--quiet", "--filter", "dangling=true")).split()
    if not names:
        return []
    result = run_docker("volume", "inspect", *names)
    # One that disappeared since the listing fails the call but not the others.
    if "no such volume" not in result.stderr.lower():
        checked(result)
    return json.loads(result.stdout)


def _sizes() -> dict[str, int]:
    """Bytes by volume name. Docker measures every volume for this, which takes a while."""
    listed = json.loads(checked(run_docker("system", "df", "-v", "--format", "{{json .Volumes}}", timeout=600.0)))
    sizes: dict[str, int] = {}
    for volume in listed or []:
        size = parse_size(volume.get("Size"))
        if size is not None:
            sizes[volume["Name"]] = size
    return sizes


def sweep_docker_volumes(
    settings: dict[str, Any],
    *,
    open_cards: Callable[[], str],
    on_entry: Callable[[dict[str, Any]], None],
    apply: bool = False,
) -> dict[str, Any] | None:
    """Remove what qualifies and report it. Without `apply`, only list it.

    Never raises: the scratch sweep that follows must run either way.
    """
    if not settings["enabled"]:
        return None
    kept: dict[str, int] = {}
    errors: list[str] = []
    report: dict[str, Any] = {"removed": 0, "bytes": 0, "kept": kept, "errors": errors}

    def keep(reason: str) -> None:
        kept[reason] = kept.get(reason, 0) + 1

    try:
        min_age = float(settings["min_age_hours"])
        now = datetime.now(timezone.utc)
        due: list[tuple[str, dict[str, Any]]] = []
        for volume in _unused_volumes():
            name = volume["Name"]
            created = parse_iso_utc(volume.get("CreatedAt"))
            age = (now - created).total_seconds() / 3600.0 if created else None
            if volume.get("Driver") != "local" or set(volume.get("Labels") or {}) != {UNNAMED_LABEL}:
                keep("named")
            elif any(fnmatch.fnmatchcase(name, pattern) for pattern in settings["exclude"]):
                keep("excluded")
            elif age is None or not age >= min_age:
                keep("recent")
            else:
                due.append((name, {"created_at": volume["CreatedAt"], "age_hours": round(age, 1)}))
        if not due:
            return report
        try:
            sizes = _sizes()
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
            sizes = {}  # Knowing the size is not a condition for removing.
            errors.append(f"sizes unknown: {exc}"[:240])
        cards = open_cards()
        for name, details in due:
            # People and Docker's own output shorten the generated name.
            if name[:_SHORT_ID] in cards:
                keep("open_task")
                continue
            if apply:
                result = run_docker("volume", "rm", name)
                refusal = result.stderr.strip()
                if result.returncode != 0:
                    if "volume is in use" in refusal.lower():
                        keep("in_use")
                    elif "no such volume" not in refusal.lower():
                        keep("failed")
                        errors.append(f"{name[:_SHORT_ID]}: {refusal}"[:240])
                    continue
            size = sizes.get(name)
            on_entry({"event": "docker_volume", "name": name, "bytes": size, **details})
            report["removed"] += 1
            report["bytes"] += size or 0
    except Exception as exc:
        errors.append(f"{type(exc).__name__}: {exc}"[:240])
    finally:
        report["error_count"] = len(errors)
        del errors[10:]
    return report
