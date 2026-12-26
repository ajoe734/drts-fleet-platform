#!/usr/bin/env python3
"""Acceptance tests for reclaiming unnamed Docker volumes.

What matters is what a sweep must not delete: a volume somebody named, one a
container still refers to, a fresh one, and one an open card mentions. Every
case runs the command the supervisor starts, against a stand-in `docker`.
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

from control_plane.infra import docker_volumes, scratch_cleanup as scratch

UNNAMED = {docker_volumes.UNNAMED_LABEL: ""}

# Behaves like Docker 29 for the calls the sweep makes, errors included.
FAKE_DOCKER = r'''#!%s
import json, os, sys
path = os.environ["FAKE_DOCKER_STATE"]
state = json.load(open(path))
args = sys.argv[1:]
state["calls"].append(args)
json.dump(state, open(path, "w"))
volumes = state["volumes"]
def fail(text):
    print("Error response from daemon: " + text, file=sys.stderr)
    raise SystemExit(1)
if state.get("down"):
    fail("Cannot connect to the Docker daemon")
if args == ["volume", "ls", "--quiet", "--filter", "dangling=true"]:
    print("\n".join(name for name, volume in volumes.items() if not volume["used"]))
elif args[:2] == ["volume", "inspect"]:
    gone = [name for name in args[2:] if name in state["vanishing"]]
    print(json.dumps([dict(volumes[name]["inspect"], Name=name) for name in args[2:] if name not in gone]))
    if gone:
        fail("get %%s: no such volume" %% gone[0])
elif args[:3] == ["system", "df", "-v"]:
    if state.get("df_broken"):
        fail("disk usage operation is already running")
    print(json.dumps([{"Name": name, "Size": volume["size"]} for name, volume in volumes.items()]))
elif args[:2] == ["volume", "rm"] and len(args) == 3:
    refusal = volumes[args[2]].get("refusal")
    if refusal:
        fail("remove %%s: %%s" %% (args[2], refusal))
    del volumes[args[2]]
    json.dump(state, open(path, "w"))
    print(args[2])
else:
    fail("unexpected call: %%r" %% (args,))
''' % sys.executable


class DockerVolumeTests(unittest.TestCase):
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
        self.docker: dict = {"volumes": {}, "vanishing": [], "calls": []}
        self.env = {
            **os.environ,
            "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}",
            "FAKE_DOCKER_STATE": str(self.fake),
        }
        self.report_dir = self.repo / ".orchestrator/scratch-cleanup"
        (self.repo / ".orchestrator/state.json").write_text("{}", encoding="utf-8")
        self.cards()
        self.config = {
            "paths": {
                "state_file": str(self.repo / ".orchestrator/state.json"),
                "status_file": str(self.repo / "ai-status.json"),
                "activity_log": str(self.repo / "ai-activity-log.jsonl"),
            },
            "supervisor": {"scratch_cleanup": {
                "root": str(self.root), "docker_volumes": {"min_age_hours": 24},
            }},
        }

    def cards(self, text: str = "", status: str = "in_progress") -> None:
        board = {"tasks": [{"id": "T-1", "status": status, "next": text}]}
        (self.repo / "ai-status.json").write_text(json.dumps(board, ensure_ascii=False), encoding="utf-8")

    def volume(self, seed: str, *, hours: float = 30.0, labels=UNNAMED, driver="local", used=False,
               size="150.5MB", name: str | None = None, **extra) -> str:
        name = name or (seed * 64)[:64]
        # Docker prints the host's zone, which is not always UTC.
        created = datetime.now(timezone(timedelta(hours=8))) - timedelta(hours=hours)
        self.docker["volumes"][name] = {
            "inspect": {"CreatedAt": created.isoformat(timespec="seconds"), "Driver": driver, "Labels": labels},
            "size": size, "used": used, **extra,
        }
        return name

    def sweep(self, *, apply: bool = True, code: int = 0, **settings) -> dict:
        section = self.config["supervisor"]["scratch_cleanup"]
        section["docker_volumes"].update(settings)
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

    def left(self) -> set[str]:
        return set(self.docker["volumes"])

    def log(self) -> list[dict]:
        return [
            json.loads(line)
            for path in self.report_dir.glob("[0-9]*.jsonl")
            for line in path.read_text(encoding="utf-8").splitlines()
        ]

    def test_old_unnamed_unused_volume_is_removed_and_logged(self) -> None:
        name = self.volume("a")
        report = self.sweep()["docker_volumes"]
        self.assertEqual(self.left(), set())
        self.assertEqual((report["removed"], report["bytes"], report["errors"]), (1, 150_500_000, []))
        (entry,) = self.log()
        self.assertEqual((entry["event"], entry["name"], entry["applied"]), ("docker_volume", name, True))
        self.assertGreaterEqual(entry["age_hours"], 29.9)

    def test_everything_that_may_still_matter_is_kept(self) -> None:
        compose = {"com.docker.compose.project": "app", "com.docker.compose.volume": "postgres-data"}
        named = {
            self.volume("b", name="app_postgres-data", labels=compose),
            self.volume("c", name="by-hand", labels=None),
            self.volume("d", labels={**UNNAMED, "keep": "yes"}),
            self.volume("e", driver="nfs"),
        }
        others = {
            self.volume("f", used=True),  # Also when its container is stopped.
            self.volume("1", hours=23),
            self.volume("2"),
        }
        report = self.sweep(exclude=["2222*"])["docker_volumes"]
        self.assertEqual(self.left(), named | others)
        self.assertEqual(report["kept"], {"named": 4, "recent": 1, "excluded": 1})
        self.assertEqual((report["removed"], self.log()), (0, []))
        self.assertFalse([call for call in self.docker["calls"] if call[:2] == ["volume", "rm"]])

    def test_age_comes_from_the_config_and_an_unreadable_one_counts_as_recent(self) -> None:
        self.volume("a", hours=30)
        broken = self.volume("b")
        self.docker["volumes"][broken]["inspect"]["CreatedAt"] = "0001"
        self.assertEqual(self.sweep(min_age_hours=48)["docker_volumes"]["kept"], {"recent": 2})
        self.sweep(min_age_hours=24)
        self.assertEqual(self.left(), {broken})

    def test_open_card_keeps_a_volume_by_full_or_short_name(self) -> None:
        name = self.volume("ab")
        for text in (f"資料在 {name}。", f"volume {name[:12]} 待查"):
            self.cards(text)
            self.assertEqual(self.sweep()["docker_volumes"]["kept"], {"open_task": 1})
        self.cards(text, status="done")
        self.assertEqual(self.sweep()["docker_volumes"]["removed"], 1)

    def test_volume_taken_into_use_meanwhile_stays_and_is_not_an_error(self) -> None:
        name = self.volume("a", refusal="volume is in use - [0123]")
        self.volume("b")
        report = self.sweep()["docker_volumes"]
        self.assertEqual((report["removed"], report["kept"], report["errors"]), (1, {"in_use": 1}, []))
        self.assertEqual(self.left(), {name})

    def test_volume_that_disappears_meanwhile_does_not_stop_the_others(self) -> None:
        self.docker["vanishing"] = [self.volume("a")]
        self.volume("b")
        self.volume("c", refusal="no such volume")
        report = self.sweep()["docker_volumes"]
        self.assertEqual((report["removed"], report["kept"], report["errors"]), (1, {}, []))

    def test_refused_removal_is_reported_and_the_rest_goes_on(self) -> None:
        self.volume("a", refusal="permission denied")
        self.volume("b")
        report = self.sweep()["docker_volumes"]
        self.assertEqual((report["removed"], report["kept"], report["error_count"]), (1, {"failed": 1}, 1))
        self.assertIn("permission denied", report["errors"][0])

    def test_unknown_size_does_not_prevent_removal(self) -> None:
        self.docker["df_broken"] = True
        self.volume("a")
        report = self.sweep()["docker_volumes"]
        self.assertEqual((report["removed"], report["bytes"], self.left()), (1, 0, set()))
        self.assertIn("already running", report["errors"][0])

    def test_unreachable_docker_is_reported_and_scratch_is_still_swept(self) -> None:
        self.docker["down"] = True
        old = self.root / "round-1"
        old.write_text("x", encoding="utf-8")
        self.config["supervisor"]["scratch_cleanup"].update(idle_hours=0, protected_idle_hours=0)
        report = self.sweep()
        self.assertFalse(old.exists())
        self.assertEqual((report["removed"], report["errors"]), (1, []))
        self.assertIn("Cannot connect", report["docker_volumes"]["errors"][0])

    def test_removed_volumes_are_reported_when_the_scratch_sweep_fails(self) -> None:
        self.volume("a")
        self.config["supervisor"]["scratch_cleanup"]["root"] = str(self.repo)
        report = self.sweep(code=1)
        self.assertEqual((report["docker_volumes"]["removed"], report["error_count"]), (1, 1))

    def test_unreadable_board_stops_before_any_volume_is_touched(self) -> None:
        name = self.volume("a")
        (self.repo / "ai-status.json").write_text("{", encoding="utf-8")
        self.assertIsNone(self.sweep(code=1)["docker_volumes"])
        self.assertEqual((self.left(), self.docker["calls"]), ({name}, []))

    def test_dry_run_lists_without_removing(self) -> None:
        name = self.volume("a")
        self.assertEqual(self.sweep(apply=False)["docker_volumes"]["removed"], 1)
        self.assertEqual(self.left(), {name})
        self.assertIs(self.log()[0]["applied"], False)

    def test_docker_is_not_called_unless_configured(self) -> None:
        self.volume("a")
        for section in ({}, {"enabled": False, "min_age_hours": 24}):
            self.config["supervisor"]["scratch_cleanup"]["docker_volumes"] = section
            self.assertIsNone(self.sweep()["docker_volumes"])
        self.assertEqual(self.docker["calls"], [])
        example = json.loads((scratch.LAUNCHER.parents[1] / "config/config.example.json").read_text(encoding="utf-8"))
        self.assertFalse(scratch.scratch_cleanup_settings(example)["docker_volumes"]["enabled"])

    def test_activity_log_records_what_the_supervisor_collected(self) -> None:
        self.volume("a", size="2GB")
        self.sweep()
        state: dict = {}
        with mock.patch.object(scratch.subprocess, "Popen"):
            self.assertTrue(scratch.maintain_scratch_cleanup(self.config, state))
        event = json.loads((self.repo / "ai-activity-log.jsonl").read_text(encoding="utf-8").splitlines()[-1])
        self.assertIn("1 unnamed Docker volume(s), 1.9 GB", event["message"])
        self.assertEqual(event["docker_volumes"]["removed"], 1)
        self.assertEqual(state["disk_guard"]["scratch_cleanup"]["last_report"]["docker_volumes"]["removed"], 1)


if __name__ == "__main__":
    unittest.main()
