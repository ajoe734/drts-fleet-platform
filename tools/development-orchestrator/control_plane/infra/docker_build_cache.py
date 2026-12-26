"""Reclaim Docker build cache that no build has used for a while.

Every image build leaves its layers in the build cache, about 13 GB within four
hours on one development host. Dropping them costs the next build some time and
nothing else: images, containers and volumes are not part of the cache, and
Docker keeps whatever an image or a running build still holds.

Driven by `supervisor.scratch_cleanup.docker_build_cache` and run by the same
child process as the scratch sweep. Off unless the section is present.
"""
from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone
from typing import Any, Callable

from control_plane.infra.docker_volumes import SIZE_PATTERN, checked, parse_size, run_docker

DEFAULTS: dict[str, Any] = {"min_idle_hours": 6.0}


def docker_build_cache_settings(raw: Any) -> dict[str, Any]:
    settings = dict(raw) if isinstance(raw, dict) else {}
    settings.setdefault("enabled", bool(settings))
    for key, value in DEFAULTS.items():
        settings.setdefault(key, value)
    return settings


def _idle_bytes(idle: timedelta) -> int:
    """What a removal would roughly free. A record without a last use is in use."""
    cutoff = (datetime.now(timezone.utc) - idle).strftime("%Y-%m-%d %H:%M:%S")
    listed = json.loads(checked(run_docker("system", "df", "-v", "--format", "{{json .BuildCache}}", timeout=600.0)))
    return sum(
        parse_size(record.get("Size")) or 0
        for record in listed or []
        if record.get("InUse") != "true" and "" < str(record.get("LastUsedAt") or "")[:19] < cutoff
    )


def sweep_docker_build_cache(
    settings: dict[str, Any],
    *,
    on_entry: Callable[[dict[str, Any]], None],
    apply: bool = False,
) -> dict[str, Any] | None:
    """Drop idle build cache and report the bytes. Without `apply`, only measure it.

    Never raises: the scratch sweep that follows must run either way.
    """
    if not settings["enabled"]:
        return None
    errors: list[str] = []
    report: dict[str, Any] = {"bytes": 0, "errors": errors}
    try:
        hours = float(settings["min_idle_hours"])
        if not hours > 0:  # Docker reads zero as "no limit" and would drop everything.
            raise ValueError(f"min_idle_hours must be above zero, not {hours}")
        idle = timedelta(hours=hours)
        if apply:
            seconds = max(1, round(idle.total_seconds()))
            output = checked(run_docker(
                "builder", "prune", "--all", "--force", "--filter", f"until={seconds}s", timeout=900.0,
            ))
            total = re.search(rf"^Total[^:\n]*:\s*({SIZE_PATTERN})\s*$", output, re.MULTILINE)
            if total is None:
                raise ValueError("docker builder prune did not report a total")
            report["bytes"] = parse_size(total[1]) or 0
        else:
            report["bytes"] = _idle_bytes(idle)
        if report["bytes"]:
            on_entry({"event": "docker_build_cache", "bytes": report["bytes"], "min_idle_hours": hours})
    except Exception as exc:
        errors.append(f"{type(exc).__name__}: {exc}"[:240])
    report["error_count"] = len(errors)
    return report
