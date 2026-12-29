#!/usr/bin/env python3
"""Acceptance tests for reclaiming idle Docker build cache.

Every case runs the command the supervisor starts, against a stand-in `docker`
that refuses any call other than the ones expected here.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

from control_plane.infra import scratch_cleanup as scratch

# Behaves like Docker 29 for the calls the sweep makes, errors included.
FAKE_DOCKER = r'''#!%s
import json, os, sys
path = os.environ["FAKE_DOCKER_STATE"]
state = json.load(open(path))
args = sys.argv[1:]
state["calls"].append(args)
json.dump(state, open(path, "w"))
if state.get("refusal"):
    print("Error response from daemon: " + state["refusal"], file=sys.stderr)
    raise SystemExit(1)
if args[:4] == ["builder", "prune", "--all", "--force"] and args[4] == "--filter" and len(args) == 6:
    print(state["output"])
elif args == ["system", "df", "-v", "--format", "{{json .BuildCache}}"]:
    print(json.dumps(state["cache"]))
else:
    print("unexpected call: %%r" %% (args,), file=sys.stderr)
    raise SystemExit(1)
''' % sys.executable

PRUNED = """ID\t\t\t\t\tRECLAIMABLE\tSIZE\t\tLAST ACCESSED
slxdyo5m82jrv5brzh886lv83*\ttrue\t\t1.009GB\t\t7 hours ago
k3t2i8lhia424un2hx0urchqt\ttrue\t\t991MB\t\t7 hours ago
Total:\t2GB
"""


class DockerBuildCacheTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        base = Path(tmp.name).resolve()
        self.repo, self.root, tools = base / "repo", base / "scratch", base / "bin"
        for path in (self.repo / ".orchestrator", self.root, tools):
            path.mkdir(parents=True)
        subprocess.run(["git", "init", "-q", str(self.repo)], check=True)
        (tools / "docker").write_text(FAKE_DOCKER, encoding="utf-8")
        (tools / "docker").chmod(0o755)
        self.fake = base / "docker.json"
        self.docker: dict = {"calls": [], "cache": [], "output": PRUNED}
        self.env = {
            **os.environ,
            "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}",
            "FAKE_DOCKER_STATE": str(self.fake),
        }
        self.report_dir = self.repo / ".orchestrator/scratch-cleanup"
        (self.repo / ".orchestrator/state.json").write_text("{}", encoding="utf-8")
        (self.repo / "ai-status.json").write_text('{"tasks": []}', encoding="utf-8")
        self.config = {
            "paths": {
                "state_file": str(self.repo / ".orchestrator/state.json"),
                "status_file": str(self.repo / "ai-status.json"),
                "activity_log": str(self.repo / "ai-activity-log.jsonl"),
            },
            "supervisor": {"scratch_cleanup": {
                "root": str(self.root), "docker_build_cache": {"min_idle_hours": 6},
            }},
        }

    def sweep(self, *, apply: bool = True, code: int = 0, **settings) -> dict:
        self.config["supervisor"]["scratch_cleanup"]["docker_build_cache"].update(settings)
        self.fake.write_text(json.dumps(self.docker), encoding="utf-8")
        result = subprocess.run(
            [
                sys.executable, str(scratch.LAUNCHER),
                "--settings", json.dumps(scratch.scratch_cleanup_settings(self.config)),
                "--repo-root", str(self.repo),
                "--state-file", str(self.repo / ".orchestrator/state.json"),
                "--status-file", str(self.repo / "ai-status.json"),
                "--report-dir", str(self.report_dir),
                *(["--apply"] if apply else []),
            ],
            env=self.env, capture_output=True, text=True, check=False, timeout=60,
        )
        self.assertEqual(result.returncode, code, result.stderr)
        self.docker = json.loads(self.fake.read_text(encoding="utf-8"))
        return json.loads((self.report_dir / "last-report.json").read_text(encoding="utf-8"))

    def log(self) -> list[dict]:
        return [
            json.loads(line)
            for path in self.report_dir.glob("[0-9]*.jsonl")
            for line in path.read_text(encoding="utf-8").splitlines()
        ]

    def test_only_idle_build_cache_is_pruned_and_logged(self) -> None:
        report = self.sweep()["docker_build_cache"]
        self.assertEqual(
            self.docker["calls"], [["builder", "prune", "--all", "--force", "--filter", "until=21600s"]]
        )
        self.assertEqual(report, {"bytes": 2 * 10 ** 9, "errors": [], "error_count": 0})
        (entry,) = self.log()
        self.assertEqual((entry["event"], entry["bytes"], entry["applied"]), ("docker_build_cache", 2 * 10 ** 9, True))

    def test_idle_time_comes_from_the_config(self) -> None:
        self.sweep(min_idle_hours=1.5)
        self.assertEqual(self.docker["calls"][0][-1], "until=5400s")

    def test_idle_time_that_would_drop_everything_never_reaches_docker(self) -> None:
        for value in (0, -1, "nan", "soon", None):
            report = self.sweep(min_idle_hours=value)["docker_build_cache"]
            self.assertEqual((report["bytes"], report["error_count"]), (0, 1), value)
        self.assertEqual(self.docker["calls"], [])

    def test_nothing_idle_leaves_no_log_entry(self) -> None:
        self.docker["output"] = "Total:\t0B"
        self.assertEqual(self.sweep()["docker_build_cache"]["bytes"], 0)
        self.assertEqual(self.log(), [])

    def test_unexpected_output_is_reported(self) -> None:
        self.docker["output"] = "done"
        self.assertIn("did not report a total", self.sweep()["docker_build_cache"]["errors"][0])

    def test_docker_error_is_reported_and_scratch_is_still_swept(self) -> None:
        self.docker["refusal"] = "a prune operation is already running"
        old = self.root / "round-1"
        old.write_text("x", encoding="utf-8")
        self.config["supervisor"]["scratch_cleanup"].update(idle_hours=0, protected_idle_hours=0)
        report = self.sweep()
        self.assertFalse(old.exists())
        self.assertEqual((report["removed"], report["errors"]), (1, []))
        self.assertIn("already running", report["docker_build_cache"]["errors"][0])

    def test_pruned_cache_is_reported_when_the_scratch_sweep_fails(self) -> None:
        self.config["supervisor"]["scratch_cleanup"]["root"] = str(self.repo)
        report = self.sweep(code=1)
        self.assertEqual((report["docker_build_cache"]["bytes"], report["error_count"]), (2 * 10 ** 9, 1))

    def test_dry_run_measures_without_pruning(self) -> None:
        def record(hours: float | None, size: str, in_use: str = "false") -> dict:
            used = datetime.now(timezone.utc) - timedelta(hours=hours or 0)
            stamp = f"{used:%Y-%m-%d %H:%M:%S}.617565503 +0000 UTC" if hours is not None else ""
            return {"InUse": in_use, "LastUsedAt": stamp, "Size": size}

        self.docker["cache"] = [
            record(7, "1.5GB"), record(30, "500MB"), record(5, "4GB"), record(9, "8GB", "true"), record(None, "16GB"),
        ]
        self.assertEqual(self.sweep(apply=False)["docker_build_cache"]["bytes"], 2 * 10 ** 9)
        self.assertFalse([call for call in self.docker["calls"] if "prune" in call])
        self.assertIs(self.log()[0]["applied"], False)

    def test_docker_is_not_called_unless_configured(self) -> None:
        for section in ({}, {"enabled": False, "min_idle_hours": 6}):
            self.config["supervisor"]["scratch_cleanup"]["docker_build_cache"] = section
            self.assertIsNone(self.sweep()["docker_build_cache"])
        self.assertEqual(self.docker["calls"], [])
        example = json.loads((scratch.LAUNCHER.parents[1] / "config/config.example.json").read_text(encoding="utf-8"))
        self.assertFalse(scratch.scratch_cleanup_settings(example)["docker_build_cache"]["enabled"])

    def test_activity_log_records_what_the_supervisor_collected(self) -> None:
        self.sweep()
        state: dict = {}
        with mock.patch.object(scratch.subprocess, "Popen"):
            self.assertTrue(scratch.maintain_scratch_cleanup(self.config, state))
        event = json.loads((self.repo / "ai-activity-log.jsonl").read_text(encoding="utf-8").splitlines()[-1])
        self.assertIn("Docker build cache, 1.9 GB", event["message"])
        self.assertEqual(event["docker_build_cache"]["bytes"], 2 * 10 ** 9)


if __name__ == "__main__":
    unittest.main()
