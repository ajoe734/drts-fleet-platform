#!/usr/bin/env python3
"""Run one scratch sweep. Started by the supervisor; a dry run without --apply.

By hand, `scratch-cleanup.py --config .orchestrator/config.json` lists what the
configured policy would remove and changes nothing.
"""
from __future__ import annotations

import argparse
import fcntl
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from common import atomic_write_text, config_path, load_config, utc_now  # noqa: E402
from control_plane.infra.docker_build_cache import docker_build_cache_settings, sweep_docker_build_cache  # noqa: E402
from control_plane.infra.docker_volumes import docker_volume_settings, sweep_docker_volumes  # noqa: E402
from control_plane.infra.scratch_cleanup import (  # noqa: E402
    ARCHIVE_DIR_NAME,
    Sweep,
    SweepLogWriter,
    prune_sweep_logs,
    scratch_cleanup_settings,
    split_board,
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, help="read settings and paths from this config")
    parser.add_argument("--settings", type=json.loads)
    parser.add_argument("--repo-root", type=Path)
    parser.add_argument("--state-file", type=Path)
    parser.add_argument("--status-file", type=Path)
    parser.add_argument("--report-dir", type=Path)
    parser.add_argument("--apply", action="store_true", help="delete; default is dry-run")
    args = parser.parse_args()
    if args.config:
        config = load_config(args.config)
        args.settings = args.settings or scratch_cleanup_settings(config)
        args.state_file = args.state_file or config_path(config, "state_file")
        args.status_file = args.status_file or config_path(config, "status_file")
        args.repo_root = args.repo_root or args.status_file.parent
    if not (args.settings and args.repo_root and args.state_file and args.status_file):
        parser.error("pass --config, or --settings with every path")
    if args.apply and not args.report_dir:
        parser.error("--apply needs --report-dir")
    if args.apply and args.settings.get("enabled") is False:
        parser.error("scratch_cleanup is disabled; refusing --apply")

    lock = None
    log_writer: SweepLogWriter | None = None
    sweep: Sweep | None = None
    volumes: dict | None = None
    build_cache: dict | None = None
    try:
        if args.report_dir:
            args.report_dir.mkdir(parents=True, exist_ok=True)
            lock = (args.report_dir / "sweep.lock").open("w")
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return 0  # The previous sweep is still going.
            log_writer = SweepLogWriter(args.report_dir, applied=args.apply)
        try:
            os.nice(10)
        except OSError:
            pass
        try:
            # An unreadable state would hide which runs are alive, so it is fatal.
            state_text = args.state_file.read_text(encoding="utf-8")
            _open, rest_of_board = split_board(args.status_file.read_text(encoding="utf-8"))

            def open_cards() -> str:
                # Read again during the sweep: cards change while it runs.
                return split_board(args.status_file.read_text(encoding="utf-8"))[0]

            sweep = Sweep(
                args.settings,
                repo_root=args.repo_root,
                state=json.loads(state_text),
                documents=(state_text, rest_of_board),
                open_cards=open_cards,
                apply=args.apply,
                on_entry=log_writer.write if log_writer is not None else None,
                archive_root=args.report_dir / ARCHIVE_DIR_NAME if args.report_dir else None,
            )
            on_docker_entry = log_writer.write if log_writer is not None else lambda entry: print(json.dumps(entry))
            volumes = sweep_docker_volumes(
                docker_volume_settings(args.settings.get("docker_volumes")),
                open_cards=open_cards,
                apply=args.apply,
                on_entry=on_docker_entry,
            )
            build_cache = sweep_docker_build_cache(
                docker_build_cache_settings(args.settings.get("docker_build_cache")),
                apply=args.apply,
                on_entry=on_docker_entry,
            )
            report = {**sweep.run(), "docker_volumes": volumes, "docker_build_cache": build_cache}
        except Exception as exc:
            errors = [*(sweep.errors[:9] if sweep is not None else []), f"{type(exc).__name__}: {exc}"[:240]]
            report = {
                "finished_at": utc_now(),
                "applied": args.apply,
                "removed": sweep.removed if sweep is not None else 0,
                "archived": sweep.archived if sweep is not None else 0,
                "bytes": sweep.bytes if sweep is not None else 0,
                "kept": sweep.kept if sweep is not None else {},
                "truncated": sweep.truncated if sweep is not None else False,
                "error_count": (len(sweep.errors) if sweep is not None else 0) + 1,
                "errors": errors,
                "docker_volumes": volumes,
                "docker_build_cache": build_cache,
            }
            if args.report_dir:
                if log_writer is not None:
                    log_writer.close()
                prune_sweep_logs(args.report_dir, float(args.settings["log_retention_days"]))
                atomic_write_text(args.report_dir / "last-report.json", json.dumps(report))
            print(json.dumps(report), file=sys.stderr)
            return 1
        if args.report_dir:
            if log_writer is not None:
                log_writer.close()
            prune_sweep_logs(args.report_dir, float(args.settings["log_retention_days"]))
            atomic_write_text(args.report_dir / "last-report.json", json.dumps(report))
        else:
            for entry in sweep.entries:
                print(json.dumps(entry))
        print(json.dumps(report, sort_keys=True))
        return 0
    finally:
        if log_writer is not None:
            log_writer.close()
        if lock is not None:
            lock.close()


if __name__ == "__main__":
    raise SystemExit(main())
