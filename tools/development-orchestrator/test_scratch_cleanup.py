#!/usr/bin/env python3
"""Acceptance tests for reclaiming worker scratch space.

/tmp filled three development hosts because nothing in the supervisor owned
it. The cases that matter are the ways a sweep does damage: deleting what a
live process, an active run or a registered worktree still uses, or deleting
commits that exist nowhere else.
"""
from __future__ import annotations

import getpass
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import time
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

from common import apply_worker_unit_env
from control_plane.infra import scratch_cleanup as scratch

GIT_ENV = {
    **{key: value for key, value in os.environ.items() if not key.startswith("GIT_")},
    "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
    "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid",
}


def git(cwd: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, env=GIT_ENV)


class ScratchCase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        base = Path(self._tmp.name).resolve()
        self.root = base / "scratch"
        self.repo = base / "repo"
        self.proc = base / "proc"
        for path in (self.root, self.repo, self.proc):
            path.mkdir()
        git(self.repo, "init", "-q", "-b", "main")
        git(self.repo, "commit", "-q", "--allow-empty", "-m", "seed")
        # Entries are created now; the clock moves instead, because a ctime
        # cannot be set back and the sweep honours ctime.
        self.offset = 0.0
        real = time.time
        patcher = mock.patch.object(scratch.time, "time", lambda: real() + self.offset)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.config = {
            "paths": {
                "state_file": str(self.repo / ".orchestrator/state.json"),
                "status_file": str(self.repo / "ai-status.json"),
                "activity_log": str(self.repo / "ai-activity-log.jsonl"),
            },
            # The host's real free space must not decide a test.
            "supervisor": {"scratch_cleanup": {"root": str(self.root), "archive_min_free_gb": 0}},
        }

    def entry(self, name: str) -> Path:
        path = self.root / name
        path.mkdir(parents=True)
        (path / "file").write_text("x" * 128, encoding="utf-8")
        return path

    def sweep(self, *, hours: float = 30.0, state=None, documents=(), apply=True, **settings):
        self.offset = hours * 3600.0
        self.config["supervisor"]["scratch_cleanup"].update(settings)
        sweep = scratch.Sweep(
            scratch.scratch_cleanup_settings(self.config),
            repo_root=self.repo, state=state or {}, documents=documents, apply=apply, proc=self.proc,
            archive_root=self.repo.parent / "archives",
        )
        report = sweep.run()
        self.assertEqual(report["errors"], [])
        return report


class SweepTests(ScratchCase):
    def test_idle_entry_is_removed_and_reported(self) -> None:
        path = self.entry("round-1")
        loose = self.root / "notes.txt"
        loose.write_text("x", encoding="utf-8")
        report = self.sweep()
        self.assertFalse(path.exists() or loose.exists())
        self.assertEqual(report["removed"], 2)
        self.assertGreater(report["bytes"], 0)

    def test_recent_entry_is_kept(self) -> None:
        path = self.entry("round-1")
        self.assertEqual(self.sweep(hours=23)["kept"], {"recent": 1})
        self.assertTrue(path.exists())

    def test_old_mtimes_from_an_unpacked_archive_do_not_make_it_idle(self) -> None:
        path = self.entry("unpacked")
        for item in (path / "file", path):
            os.utime(item, (1, 1))
        self.assertEqual(self.sweep(hours=1)["kept"], {"recent": 1})

    def test_dry_run_reports_without_deleting(self) -> None:
        path = self.entry("round-1")
        report = self.sweep(apply=False)
        self.assertEqual((report["removed"], report["applied"]), (1, False))
        self.assertTrue(path.exists())

    def test_thresholds_come_from_the_config(self) -> None:
        path = self.entry("round-1")
        self.sweep(hours=30, idle_hours=48)
        self.assertTrue(path.exists())
        self.sweep(hours=30, idle_hours=24, exclude=["round-*"])
        self.assertTrue(path.exists())

    def test_excluded_names_and_special_files_are_kept(self) -> None:
        names = ("claude-1001", ".X11-unix", "tmux-1001", "repo-worktree-archive", "refresh.lock")
        paths = [self.entry(name) for name in names]
        fifo = self.root / "pipe"
        os.mkfifo(fifo)
        self.assertEqual(self.sweep(hours=999)["removed"], 0)
        self.assertTrue(all(path.exists() for path in [*paths, fifo]))

    def test_named_worker_copies_are_not_mistaken_for_the_cli_session_store(self) -> None:
        path = self.entry("claude-pax-sms-review")
        self.sweep()
        self.assertFalse(path.exists())

    def test_entries_used_by_a_process_are_kept(self) -> None:
        process = self.proc / "4242"
        (process / "fd").mkdir(parents=True)
        for name in ("by-cwd", "by fd", "by-argv", "by-env"):
            self.entry(name)
        (process / "cwd").symlink_to(self.root / "by-cwd")
        (process / "fd" / "3").symlink_to(self.root / "by fd" / "file")
        (process / "cmdline").write_bytes(b"node\0" + str(self.root / "by-argv/x.js").encode() + b"\0")
        (process / "environ").write_bytes(b"TMPDIR=" + str(self.root / "by-env").encode() + b"\0A=b\0")
        self.assertEqual(self.sweep(hours=999)["kept"], {"in_use": 4})

    def test_real_process_table_is_understood(self) -> None:
        path = self.entry("live")
        child = subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.read()"], cwd=path, stdin=subprocess.PIPE)
        self.addCleanup(child.wait)
        self.addCleanup(child.stdin.close)
        self.proc = Path("/proc")
        self.assertEqual(self.sweep(hours=999)["kept"], {"in_use": 1})

    def test_registered_worktree_is_kept_however_old(self) -> None:
        nested = self.root / "holder" / "tree"
        git(self.repo, "worktree", "add", "-q", "--detach", str(nested))
        self.assertEqual(self.sweep(hours=9999)["removed"], 0)
        self.assertTrue(nested.exists())

    def test_worktree_of_another_repository_is_kept(self) -> None:
        other = self.repo.parent / "other"
        git(self.repo, "clone", "-q", str(self.repo), str(other))
        git(other, "worktree", "add", "-q", "--detach", str(self.root / "tree"))
        self.assertEqual(self.sweep(hours=9999)["kept"], {"git_worktree": 1})

    def test_deep_worktree_of_another_repository_is_kept(self) -> None:
        other = self.repo.parent / "other"
        git(self.repo, "clone", "-q", str(self.repo), str(other))
        for rel in ("h/a/b/tree", "h/a/b/c/tree"):
            with self.subTest(rel=rel):
                tree = self.root / rel
                tree.parent.mkdir(parents=True)
                git(other, "worktree", "add", "-q", "--detach", str(tree))
                self.assertEqual(self.sweep(hours=9999)["kept"], {"git_worktree": 1})
                self.assertTrue(tree.exists())
                git(other, "worktree", "remove", "--force", str(tree))
                top = self.root / Path(rel).parts[0]
                if top.exists():
                    import shutil
                    shutil.rmtree(top)

    def test_unreadable_worktree_list_stops_the_sweep(self) -> None:
        path = self.entry("round-1")
        (self.repo / ".git" / "HEAD").unlink()
        with self.assertRaises(RuntimeError):
            self.sweep()
        self.assertTrue(path.exists())

    def test_unsaved_git_work_gets_the_longer_period(self) -> None:
        clone = self.root / "clone"
        git(self.repo, "clone", "-q", str(self.repo), str(clone))
        dirty = self.root / "dirty"
        git(self.repo, "clone", "-q", str(self.repo), str(dirty))
        (dirty / "new.txt").write_text("x", encoding="utf-8")
        ahead = self.root / "ahead"
        git(self.repo, "clone", "-q", str(self.repo), str(ahead))
        git(ahead, "commit", "-q", "--allow-empty", "-m", "local only")
        self.assertEqual(self.sweep(hours=30)["kept"], {"unsaved_git": 2})
        self.assertFalse(clone.exists())
        self.assertEqual(self.sweep(hours=80)["removed"], 2)

    def test_path_mentioned_by_the_board_gets_the_longer_period(self) -> None:
        path = self.entry("evidence")
        note = json.dumps({"next": f"see {path}/file."})
        self.assertEqual(self.sweep(hours=30, documents=[note])["kept"], {"mentioned": 1})
        self.assertEqual(self.sweep(hours=80, documents=[note])["removed"], 1)

    def test_symlink_is_removed_without_touching_its_target(self) -> None:
        target = self.repo.parent / "target"
        target.mkdir()
        (target / "keep").write_text("x", encoding="utf-8")
        (self.root / "link").symlink_to(target)
        self.assertEqual(self.sweep()["removed"], 1)
        self.assertTrue((target / "keep").exists())

    def test_read_only_directories_are_removed(self) -> None:
        path = self.entry("modcache")
        path.chmod(0o500)
        self.sweep()
        self.assertFalse(path.exists())

    def test_newest_pytest_runs_are_kept(self) -> None:
        base = f"pytest-of-{getpass.getuser()}"
        for number in (1, 2, 9, 10, 11):
            self.entry(f"{base}/pytest-{number}")
        self.assertEqual(self.sweep(hours=30)["removed"], 2)
        left = sorted(path.name for path in (self.root / base).iterdir())
        self.assertEqual(left, ["pytest-10", "pytest-11", "pytest-9"])

    def test_run_out_of_time_is_reported(self) -> None:
        path = self.entry("round-1")
        self.assertTrue(self.sweep(max_runtime_seconds=0)["truncated"])
        self.assertTrue(path.exists())

    def test_root_that_holds_the_repository_or_home_is_refused(self) -> None:
        for root in ("/", str(self.repo.parent), str(self.repo), str(Path.home())):
            with self.subTest(root=root), self.assertRaises(RuntimeError):
                self.sweep(root=root)

    def test_unremovable_entry_records_error_without_aborting_sweep(self) -> None:
        stuck = self.entry("aaa-stuck")
        ok = self.entry("zzz-ok")
        os.utime(stuck, (1000, 1000))
        os.utime(ok, (2000, 2000))
        stuck_ino = os.stat(stuck).st_ino
        real_unlink = os.unlink

        def deny_stuck(target, *, dir_fd=None):
            if dir_fd is not None and os.fstat(dir_fd).st_ino == stuck_ino:
                raise PermissionError("denied")
            if dir_fd is None and str(target).startswith(str(stuck) + os.sep):
                raise PermissionError("denied")
            return real_unlink(target, dir_fd=dir_fd) if dir_fd is not None else real_unlink(target)

        self.offset = 30.0 * 3600.0
        sweep = scratch.Sweep(
            scratch.scratch_cleanup_settings(self.config),
            repo_root=self.repo, state={}, apply=True, proc=self.proc,
        )
        with mock.patch("os.unlink", side_effect=deny_stuck):
            report = sweep.run()
        self.assertEqual(report["error_count"], 1)
        self.assertIn("aaa-stuck", report["errors"][0])
        self.assertEqual(report["kept"].get("failed"), 1)
        self.assertEqual(report["removed"], 1)
        self.assertTrue(stuck.exists())
        self.assertFalse(ok.exists())

    def test_nested_read_only_directories_are_removed_by_run(self) -> None:
        mod2 = self.root / "mod2"
        (mod2 / "a" / "b").mkdir(parents=True)
        (mod2 / "a" / "b" / "f").write_text("x", encoding="utf-8")

        def restore_perms() -> None:
            for item in (mod2, mod2 / "a", mod2 / "a" / "b", mod2 / "a" / "b" / "f"):
                if item.exists():
                    try:
                        item.chmod(0o700)
                    except OSError:
                        pass

        self.addCleanup(restore_perms)
        (mod2 / "a" / "b").chmod(0o500)
        (mod2 / "a").chmod(0o500)
        report = self.sweep()
        self.assertEqual(report["removed"], 1)
        self.assertFalse(mod2.exists())

    def test_unreadable_nested_directory_fails_safely_in_run_while_remove_helper_handles_000(self) -> None:
        mod2 = self.root / "mod2"
        (mod2 / "a" / "b").mkdir(parents=True)
        (mod2 / "a" / "b" / "f").write_text("x", encoding="utf-8")

        def restore_perms() -> None:
            for item in (mod2, mod2 / "a", mod2 / "a" / "b", mod2 / "a" / "b" / "f"):
                if item.exists():
                    try:
                        item.chmod(0o700)
                    except OSError:
                        pass

        self.addCleanup(restore_perms)
        (mod2 / "a" / "b").chmod(0o500)
        (mod2 / "a").chmod(0o000)
        self.offset = 30.0 * 3600.0
        sweep = scratch.Sweep(
            scratch.scratch_cleanup_settings(self.config),
            repo_root=self.repo, state={}, apply=True, proc=self.proc,
        )
        report = sweep.run()
        self.assertEqual(report["error_count"], 1)
        self.assertEqual(report["kept"], {"failed": 1})
        self.assertTrue(mod2.exists())
        scratch.Sweep._remove(mod2)
        self.assertFalse(mod2.exists())

    def test_registered_worktree_with_spaces_is_kept(self) -> None:
        nested = self.root / "my worktree" / "a" / "b" / "c" / "d" / "tree"
        nested.parent.mkdir(parents=True)
        git(self.repo, "worktree", "add", "-q", "--detach", str(nested))
        report = self.sweep(hours=9999)
        self.assertEqual(report["removed"], 0)
        self.assertEqual(report["kept"], {"in_use": 1})
        self.assertTrue(nested.exists())

    def test_repo_with_relative_external_worktree_link_is_kept(self) -> None:
        main_repo = self.root / "main-repo"
        main_repo.mkdir()
        git(main_repo, "init", "-q", "-b", "main")
        git(main_repo, "commit", "-q", "--allow-empty", "-m", "seed")
        ext_wt = self.repo.parent / "ext-wt"
        git(main_repo, "worktree", "add", "-q", "--detach", str(ext_wt))
        gitdir_file = main_repo / ".git" / "worktrees" / "ext-wt" / "gitdir"
        gitdir_file.write_text(
            os.path.relpath(ext_wt / ".git", gitdir_file.parent) + "\n",
            encoding="utf-8",
        )
        self.assertEqual(self.sweep(hours=9999)["kept"], {"git_worktree": 1})
        self.assertTrue(main_repo.exists())

    def test_stashed_git_work_gets_the_longer_period(self) -> None:
        stashed = self.root / "stashed"
        git(self.repo, "clone", "-q", str(self.repo), str(stashed))
        (stashed / "wip.txt").write_text("wip", encoding="utf-8")
        git(stashed, "stash", "push", "-u", "-m", "wip")
        status = subprocess.run(
            ["git", "-C", str(stashed), "status", "--porcelain"],
            check=True, capture_output=True, text=True,
        ).stdout
        self.assertEqual(status.strip(), "")
        self.assertEqual(self.sweep(hours=30)["kept"], {"unsaved_git": 1})
        self.assertTrue(stashed.exists())
        self.assertEqual(self.sweep(hours=80)["removed"], 1)
        self.assertFalse(stashed.exists())

    def test_mentioned_pytest_run_gets_the_longer_period(self) -> None:
        base = f"pytest-of-{getpass.getuser()}"
        for number in (1, 2, 3, 4):
            self.entry(f"{base}/pytest-{number}")
        note = json.dumps({"next": f"see {self.root}/{base}/pytest-1/out.log"})
        self.assertEqual(self.sweep(hours=30, documents=[note])["kept"], {"mentioned": 1})
        self.assertTrue((self.root / base / "pytest-1").exists())
        self.assertEqual(self.sweep(hours=80, documents=[note])["removed"], 1)
        self.assertFalse((self.root / base / "pytest-1").exists())

    def test_mentioned_paths_followed_by_punctuation_get_the_longer_period(self) -> None:
        tails = (
            ("space", " 交接後查看"),
            ("fullwidth_comma", "，交接後查看"),
            ("fullwidth_paren", "（2.2G）"),
            ("fullwidth_stop", "。"),
            ("ideographic_comma", "、/tmp/other"),
            ("ascii_stop", "."),
        )
        for label, tail in tails:
            with self.subTest(label=label, tail=tail):
                path = self.entry(f"evidence-{label}")
                note = json.dumps({"next": f"見 {path}{tail}"}, ensure_ascii=False)
                self.assertEqual(self.sweep(hours=30, documents=[note])["kept"], {"mentioned": 1})
                self.assertTrue(path.exists())
                self.assertEqual(self.sweep(hours=80, documents=[note])["removed"], 1)
                self.assertFalse(path.exists())

    def test_mentioned_pytest_runs_followed_by_punctuation_get_the_longer_period(self) -> None:
        base = f"pytest-of-{getpass.getuser()}"
        for number in (2, 3, 4):
            self.entry(f"{base}/pytest-{number}")
        tails = (
            ("space", " 交接後查看"),
            ("fullwidth_comma", "，交接後查看"),
            ("fullwidth_paren", "（2.2G）"),
            ("fullwidth_stop", "。"),
            ("ideographic_comma", "、/tmp/other"),
            ("ascii_stop", "."),
        )
        for label, tail in tails:
            with self.subTest(label=label, tail=tail):
                run_dir = self.entry(f"{base}/pytest-1")
                note = json.dumps({"next": f"見 {run_dir}{tail}"}, ensure_ascii=False)
                self.assertEqual(self.sweep(hours=30, documents=[note])["kept"], {"mentioned": 1})
                self.assertTrue(run_dir.exists())
                self.assertEqual(self.sweep(hours=80, documents=[note])["removed"], 1)
                self.assertFalse(run_dir.exists())

    def test_busy_process_paths_followed_by_punctuation_are_kept(self) -> None:
        base = f"pytest-of-{getpass.getuser()}"
        for number in (1, 2, 3, 4):
            self.entry(f"{base}/pytest-{number}")
        for idx in range(1, 7):
            self.entry(f"entry{idx}")
        process = self.proc / "5151"
        process.mkdir(parents=True)
        cmdline = "\0".join([
            "tool",
            f"見 {self.root}/entry1，說明",
            f"見 {self.root}/entry2（2.2G）",
            f"見 {self.root}/entry3。",
            f"見 {self.root}/entry4、",
            f"見 {self.root}/entry5.",
            f"見 {self.root}/{base}/pytest-1，說明",
        ]) + "\0"
        environ = f"NOTE=見 {self.root}/entry6 說明\0"
        (process / "cmdline").write_bytes(cmdline.encode("utf-8"))
        (process / "environ").write_bytes(environ.encode("utf-8"))
        self.assertEqual(self.sweep(hours=999)["kept"], {"in_use": 7})


class RunDirectoryTests(ScratchCase):
    def test_worker_env_points_at_a_private_directory(self) -> None:
        env = {"TMPDIR": "/elsewhere"}
        apply_worker_unit_env(env, self.config, "claude-1", {})
        path = Path(env["TMPDIR"])
        self.assertEqual(path.parent, self.root)
        self.assertEqual(path.stat().st_mode & 0o777, 0o700)
        self.assertEqual((env["TMP"], env["TEMP"]), (str(path), str(path)))
        self.assertLessEqual(len(path.name), 15)

    def test_env_is_untouched_when_disabled_or_unavailable(self) -> None:
        for change in ({"enabled": False}, {"enabled": True, "run_dirs": False},
                       {"run_dirs": True, "root": str(self.root / "missing")}):
            self.config["supervisor"]["scratch_cleanup"].update(change)
            env: dict[str, str] = {}
            self.assertIsNone(scratch.apply_run_scratch_env(env, self.config, "claude-1"))
            self.assertEqual(env, {})

    def test_a_planted_symlink_is_not_used(self) -> None:
        scratch.run_scratch_dir(self.root, "claude-1").symlink_to(self.repo)
        env: dict[str, str] = {}
        self.assertIsNone(scratch.apply_run_scratch_env(env, self.config, "claude-1"))
        self.assertEqual(env, {})

    def test_directory_outlives_the_run_only_by_the_grace_period(self) -> None:
        path = scratch.apply_run_scratch_env({}, self.config, "claude-1")
        running = {"workers": {"claude-1": {"status": "running"}}}
        ended = {"workers": {"claude-1": {"status": "completed"}}}
        self.assertEqual(self.sweep(hours=999, state=running)["kept"], {"active_run": 1})
        self.assertEqual(self.sweep(hours=5, state=ended)["kept"], {"recent": 1})
        self.assertEqual(self.sweep(hours=7, state=ended)["removed"], 1)
        self.assertFalse(path.exists())

    def test_settings_defaults_unwrap_run_dir_tmpdir_and_handle_malformed_fields(self) -> None:
        run_dir = str(self.root / "orch-0123456789")
        with mock.patch.object(scratch.tempfile, "gettempdir", return_value=run_dir):
            settings = scratch.scratch_cleanup_settings({"supervisor": {"scratch_cleanup": {"enabled": True}}})
        self.assertEqual(settings["root"], str(self.root))
        malformed = scratch.scratch_cleanup_settings({"supervisor": {"scratch_cleanup": "yes"}})
        self.assertFalse(malformed["enabled"])
        str_exclude = scratch.scratch_cleanup_settings(
            {"supervisor": {"scratch_cleanup": {"enabled": True, "exclude": "foo*"}}}
        )
        self.assertIn("foo*", str_exclude["exclude"])
        self.assertNotIn("*", str_exclude["exclude"])


class SupervisorTests(ScratchCase):
    def setUp(self) -> None:
        super().setUp()
        (self.repo / ".orchestrator").mkdir()
        (self.repo / ".orchestrator/state.json").write_text("{}", encoding="utf-8")
        (self.repo / "ai-status.json").write_text("{}", encoding="utf-8")

    def test_unconfigured_supervisor_never_sweeps(self) -> None:
        state: dict = {}
        with mock.patch.object(scratch.subprocess, "Popen") as popen:
            self.assertFalse(scratch.maintain_scratch_cleanup({"supervisor": {}}, state))
        popen.assert_not_called()
        self.assertEqual(state, {})

    def test_sweep_is_started_once_per_interval(self) -> None:
        state: dict = {}
        with mock.patch.object(scratch.subprocess, "Popen") as popen:
            self.assertTrue(scratch.maintain_scratch_cleanup(self.config, state))
            self.assertFalse(scratch.maintain_scratch_cleanup(self.config, state))
            self.assertEqual(popen.call_count, 1)
            state["disk_guard"]["scratch_cleanup"]["last_started_at"] = "2026-01-01T00:00:00Z"
            self.assertTrue(scratch.maintain_scratch_cleanup(self.config, state))
        self.assertEqual(popen.call_count, 2)

    def test_launch_failure_is_recorded_and_not_retried_every_tick(self) -> None:
        state: dict = {}
        with mock.patch.object(scratch.subprocess, "Popen", side_effect=OSError("no fork")) as popen:
            scratch.maintain_scratch_cleanup(self.config, state)
            scratch.maintain_scratch_cleanup(self.config, state)
        self.assertEqual(popen.call_count, 1)
        self.assertIn("no fork", state["disk_guard"]["scratch_cleanup"]["last_error"])

    def test_child_process_sweeps_and_the_next_tick_collects_its_report(self) -> None:
        old = self.entry("round-1")
        self.config["supervisor"]["scratch_cleanup"].update(idle_hours=0, protected_idle_hours=0)
        started: list[subprocess.Popen] = []
        real = subprocess.Popen

        def launch(*args, **kwargs):
            started.append(real(*args, **kwargs))
            return started[-1]

        state: dict = {}
        with mock.patch.object(scratch.subprocess, "Popen", side_effect=launch):
            scratch.maintain_scratch_cleanup(self.config, state)
        report_dir = self.repo / ".orchestrator/scratch-cleanup"
        self.assertEqual(started[0].wait(timeout=60), 0, (report_dir / "stderr.log").read_text())
        self.assertFalse(old.exists())
        self.assertTrue(scratch.maintain_scratch_cleanup(self.config, state))
        self.assertEqual(state["disk_guard"]["scratch_cleanup"]["last_report"]["removed"], 1)
        self.assertFalse(scratch.maintain_scratch_cleanup(self.config, state))
        self.assertIn("scratch_cleanup", (self.repo / "ai-activity-log.jsonl").read_text())
        self.assertIn("round-1", next(report_dir.glob("[0-9]*.jsonl")).read_text())

    def test_cli_refuses_apply_when_config_disables_scratch_cleanup(self) -> None:
        entry = self.entry("round-1")
        cfg = {
            **self.config,
            "supervisor": {
                "scratch_cleanup": {
                    "enabled": False,
                    "root": str(self.root),
                    "idle_hours": 0,
                    "protected_idle_hours": 0,
                }
            },
        }
        cfg_path = self.repo / ".orchestrator/config.json"
        cfg_path.write_text(json.dumps(cfg), encoding="utf-8")
        report_dir = self.repo / ".orchestrator/scratch-cleanup"
        env = {**os.environ, "ORCH_STATUS_ROOT": str(self.repo)}
        result = subprocess.run(
            [
                sys.executable,
                str(scratch.LAUNCHER),
                "--config", str(cfg_path),
                "--report-dir", str(report_dir),
                "--apply",
            ],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(entry.exists())

    def test_cli_preserves_audit_log_and_counts_when_sweep_aborts_mid_run(self) -> None:
        first = self.entry("aaa-first")
        second = self.entry("zzz-second")
        os.utime(first, (1000, 1000))
        os.utime(second, (2000, 2000))
        self.config["supervisor"]["scratch_cleanup"].update(idle_hours=0, protected_idle_hours=0)
        settings = scratch.scratch_cleanup_settings(self.config)
        report_dir = self.repo / ".orchestrator/scratch-cleanup"
        spec = importlib.util.spec_from_file_location("scratch_cleanup_cli", scratch.LAUNCHER)
        assert spec is not None and spec.loader is not None
        cli = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cli)

        calls = 0

        def flaky_busy(_self):
            nonlocal calls
            calls += 1
            if calls >= 3:
                raise RuntimeError("worktree list broke")
            return set()

        argv = [
            str(scratch.LAUNCHER),
            "--settings", json.dumps(settings),
            "--repo-root", str(self.repo),
            "--state-file", str(self.repo / ".orchestrator/state.json"),
            "--status-file", str(self.repo / "ai-status.json"),
            "--report-dir", str(report_dir),
            "--apply",
        ]
        with mock.patch.object(sys, "argv", argv), \
             mock.patch.object(cli.os, "nice", return_value=0), \
             mock.patch.object(scratch.Sweep, "busy", flaky_busy):
            rc = cli.main()
        self.assertEqual(rc, 1)
        self.assertFalse(first.exists())
        self.assertTrue(second.exists())
        report = json.loads((report_dir / "last-report.json").read_text(encoding="utf-8"))
        self.assertEqual(report["removed"], 1)
        self.assertGreater(report["bytes"], 0)
        self.assertIn("worktree list broke", " ".join(report["errors"]))
        log_files = list(report_dir.glob("[0-9]*.jsonl"))
        self.assertTrue(log_files)
        self.assertIn("aaa-first", log_files[0].read_text(encoding="utf-8"))

    def _run_and_signal(self, signal_fn) -> tuple[int, int, int]:
        total = 4000
        for i in range(total):
            (self.root / f"e{i:04d}").write_text("x", encoding="utf-8")
        self.config["supervisor"]["scratch_cleanup"].update(idle_hours=0, protected_idle_hours=0)
        time.sleep(0.05)
        report_dir = self.repo / ".orchestrator/scratch-cleanup"
        child = subprocess.Popen(
            [
                sys.executable,
                str(scratch.LAUNCHER),
                "--settings", json.dumps(scratch.scratch_cleanup_settings(self.config)),
                "--repo-root", str(self.repo),
                "--state-file", str(self.repo / ".orchestrator/state.json"),
                "--status-file", str(self.repo / "ai-status.json"),
                "--report-dir", str(report_dir),
                "--apply",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        while child.poll() is None and len(os.listdir(self.root)) > total - 200:
            time.sleep(0.001)
        signal_fn(child)
        rc = child.wait(timeout=30)
        gone = total - len(os.listdir(self.root))
        records = []
        for log_file in report_dir.glob("[0-9]*.jsonl"):
            for line in log_file.read_text(encoding="utf-8").splitlines():
                record = json.loads(line)
                self.assertTrue(record.get("applied"))
                self.assertTrue(record.get("name"))
                records.append(record)
        self.assertGreater(gone, 0)
        self.assertLess(gone, total, "child finished before signal arrived")
        self.assertGreaterEqual(len(records), gone)
        return rc, gone, len(records)

    def test_cli_sigterm_preserves_audit_trail(self) -> None:
        rc, gone, logged = self._run_and_signal(lambda child: child.terminate())
        self.assertLess(rc, 0)
        self.assertGreaterEqual(logged, gone)

    def test_cli_sigkill_preserves_audit_trail(self) -> None:
        rc, gone, logged = self._run_and_signal(lambda child: child.kill())
        self.assertLess(rc, 0)
        self.assertGreaterEqual(logged, gone)

    def test_cli_records_partially_removed_failed_entry_in_audit_log(self) -> None:
        stuck = self.entry("aaa-stuck")
        ok = self.entry("zzz-ok")
        os.utime(stuck, (1000, 1000))
        os.utime(ok, (2000, 2000))
        stuck_ino = os.stat(stuck).st_ino
        real_unlink = os.unlink

        def deny_stuck(target, *, dir_fd=None):
            if dir_fd is not None and os.fstat(dir_fd).st_ino == stuck_ino:
                raise PermissionError("denied")
            if dir_fd is None and str(target).startswith(str(stuck) + os.sep):
                raise PermissionError("denied")
            return real_unlink(target, dir_fd=dir_fd) if dir_fd is not None else real_unlink(target)

        self.config["supervisor"]["scratch_cleanup"].update(idle_hours=0, protected_idle_hours=0)
        settings = scratch.scratch_cleanup_settings(self.config)
        report_dir = self.repo / ".orchestrator/scratch-cleanup"
        spec = importlib.util.spec_from_file_location("scratch_cleanup_cli_partial", scratch.LAUNCHER)
        assert spec is not None and spec.loader is not None
        cli = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cli)

        argv = [
            str(scratch.LAUNCHER),
            "--settings", json.dumps(settings),
            "--repo-root", str(self.repo),
            "--state-file", str(self.repo / ".orchestrator/state.json"),
            "--status-file", str(self.repo / "ai-status.json"),
            "--report-dir", str(report_dir),
            "--apply",
        ]
        with mock.patch.object(sys, "argv", argv), \
             mock.patch.object(cli.os, "nice", return_value=0), \
             mock.patch("os.unlink", side_effect=deny_stuck):
            rc = cli.main()
        self.assertEqual(rc, 0)
        self.assertTrue(stuck.exists())
        self.assertFalse(ok.exists())
        report = json.loads((report_dir / "last-report.json").read_text(encoding="utf-8"))
        self.assertEqual(report["kept"].get("failed"), 1)
        self.assertEqual(report["removed"], 1)
        log_files = list(report_dir.glob("[0-9]*.jsonl"))
        self.assertTrue(log_files)
        logged_names = {
            json.loads(line)["name"]
            for line in log_files[0].read_text(encoding="utf-8").splitlines()
        }
        self.assertEqual(logged_names, {"aaa-stuck", "zzz-ok"})


class KeepUnsavedTests(ScratchCase):
    """What no amount of idling may cost, checked through the command the supervisor runs."""

    def setUp(self) -> None:
        super().setUp()
        self.report_dir = self.repo / ".orchestrator/scratch-cleanup"
        self.archives = self.report_dir / "unsaved-git-archives"
        self.report_dir.mkdir(parents=True)
        (self.repo / ".orchestrator/state.json").write_text("{}", encoding="utf-8")
        self.board({})
        # The moved clock must not expire the log these tests read.
        self.config["supervisor"]["scratch_cleanup"]["log_retention_days"] = 9999
        spec = importlib.util.spec_from_file_location("scratch_cleanup_cli_keep", scratch.LAUNCHER)
        assert spec is not None and spec.loader is not None
        self.cli = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.cli)

    def board(self, status: dict) -> None:
        (self.repo / "ai-status.json").write_text(json.dumps(status, ensure_ascii=False), encoding="utf-8")

    def card(self, text: str, status: str = "in_progress") -> None:
        self.board({"tasks": [{"id": "T-1", "status": status, "next": text}]})

    def clean(self, *, hours: float = 9999.0, apply: bool = True, code: int = 0, **settings) -> dict:
        self.offset = hours * 3600.0
        self.config["supervisor"]["scratch_cleanup"].update(settings)
        argv = [
            str(scratch.LAUNCHER),
            "--settings", json.dumps(scratch.scratch_cleanup_settings(self.config)),
            "--repo-root", str(self.repo),
            "--state-file", str(self.repo / ".orchestrator/state.json"),
            "--status-file", str(self.repo / "ai-status.json"),
            "--report-dir", str(self.report_dir),
            *(["--apply"] if apply else []),
        ]
        with mock.patch.object(sys, "argv", argv), \
             mock.patch.object(self.cli.os, "nice", return_value=0), \
             redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            self.assertEqual(self.cli.main(), code)
        return json.loads((self.report_dir / "last-report.json").read_text(encoding="utf-8"))

    def log(self) -> list[dict]:
        return [
            json.loads(line)
            for path in sorted(self.report_dir.glob("[0-9]*.jsonl"))
            for line in path.read_text(encoding="utf-8").splitlines()
        ]

    def clone(self, name: str, *args: str, dirty: bool = True) -> Path:
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        git(self.repo, "clone", "-q", *args, str(self.repo), str(path))
        if dirty:
            (path / "precious.txt").write_text("precious\n", encoding="utf-8")
        return path

    def assert_kept(self, path: Path, report: dict, reason: str) -> None:
        """The original is whole and nothing half-finished was left behind."""
        self.assertTrue((path / "precious.txt").exists(), report)
        self.assertEqual((report["removed"], report["kept"]), (0, {reason: 1}))
        self.assertEqual(sorted(self.archives.glob("*")) if self.archives.exists() else [], [])

    # -- 1. paths an open card refers to

    def test_open_card_path_never_expires_and_closed_card_path_does(self) -> None:
        statuses = {
            **dict.fromkeys(("backlog", "todo", "in_progress", "review", "integrating",
                             "acceptance", "blocked", "a-status-added-later"), True),
            "done": False,
            "superseded": False,
        }
        board: dict = {"tasks": [], "handoffs": [], "blockers": [], "archived_task_ids": ["T-archived"]}
        expected: dict[Path, bool] = {}
        for status, stays in statuses.items():
            tid = f"T-{status}"
            for kind, record in (
                ("tasks", {"id": tid, "status": status}),
                # A finished handoff or blocker still belongs to its open card.
                ("handoffs", {"task_id": tid, "status": "done"}),
                ("handoffs", {"task_id": tid, "status": "pending"}),
                ("blockers", {"task_id": tid, "status": "resolved"}),
                ("blockers", {"task_id": tid, "status": "open"}),
            ):
                path = self.entry(f"{kind}-{record['status']}-of-{status}")
                board[kind].append({**record, "message": f"證據見 {path}/file"})
                expected[path] = stays
        for tid, status, stays in (("T-archived", "pending", False), ("T-unknown", "pending", True),
                                   ("T-unknown", "done", False)):
            path = self.entry(f"{tid}-{status}")
            board["handoffs"].append({"task_id": tid, "status": status, "message": str(path)})
            expected[path] = stays
        self.board(board)
        self.assertEqual(self.clean(hours=30, protected_idle_hours=72)["removed"], 0)
        report = self.clean(hours=9999, protected_idle_hours=72)
        self.assertEqual({path.name: path.exists() for path in expected},
                         {path.name: stays for path, stays in expected.items()})
        self.assertEqual(report["kept"], {"open_task": sum(expected.values())})
        self.assertEqual(report["errors"], [])

    def test_open_card_path_is_recognised_however_the_card_writes_it(self) -> None:
        base = f"pytest-of-{getpass.getuser()}"
        cases = {
            "cjk-follows": "證據在{root}/cjk-follows裡，請保留",
            "my evidence": "see {root}/my evidence/log.txt",
            "a,b(c)[d]": "see {root}/a,b(c)[d]/log.txt",
            'say "hi"': 'see {root}/say "hi"/log.txt',
            "dotted.v2": "**{root}/dotted.v2**.",
            "round-07": "see {root}/round-*/log.txt",
            "brace-b": "see {root}/brace-{{a,b}}/log.txt",
            f"{base}/pytest-1": "see {root}/" + base + "/ for the runs",
        }
        for name, text in cases.items():
            with self.subTest(name=name):
                path = self.entry(name)
                for number in (2, 3, 4) if name.startswith(base) else ():
                    self.entry(f"{base}/pytest-{number}")
                self.card(text.format(root=self.root))
                self.assertEqual(self.clean()["kept"], {"open_task": 1})
                self.assertTrue(path.exists())
                shutil.rmtree(self.root / Path(name).parts[0])

    def test_open_card_does_not_hold_on_to_what_it_does_not_name(self) -> None:
        run_dir = scratch.run_scratch_dir(self.root, "claude-1")
        run_dir.mkdir()
        others = [self.entry("round-1"), self.entry("other"), run_dir]
        named = self.entry("round-10")
        self.card(f"see {named} and {self.root}/* and {self.root}/orch-* in {self.root}/")
        self.assertEqual(self.clean()["removed"], 3)
        self.assertEqual([path.exists() for path in (*others, named)], [False, False, False, True])

    def test_card_that_starts_naming_a_path_during_the_sweep_counts(self) -> None:
        clone = self.clone("late-reference")
        real = scratch.Sweep.unsaved_git

        def cite_meanwhile(checkout: Path) -> bool:
            self.card(f"接手時用到 {clone}")
            return real(checkout)

        with mock.patch.object(scratch.Sweep, "unsaved_git", staticmethod(cite_meanwhile)):
            self.assert_kept(clone, self.clean(), "open_task")

    def test_checkout_an_open_card_names_is_not_archived_over_and_over(self) -> None:
        clone = self.clone("work", "--shared")  # An attempt would fail and be reported.
        self.card(f"see {clone}")
        report = self.clean()
        self.assert_kept(clone, report, "open_task")
        self.assertEqual(report["errors"], [])

    def test_unreadable_board_stops_the_sweep(self) -> None:
        path = self.entry("round-1")
        (self.repo / "ai-status.json").write_text("{", encoding="utf-8")
        self.assertEqual(self.clean(code=1)["removed"], 0)
        self.assertTrue(path.exists())

    # -- 2. Git work that exists nowhere else

    @staticmethod
    def git_state(repo: Path) -> dict[str, bytes]:
        def out(*args: str) -> bytes:
            return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, env=GIT_ENV).stdout

        return {
            "head": out("symbolic-ref", "HEAD"),
            "refs": out("for-each-ref"),
            "log": out("log", "--format=%H %s", "--all"),
            "stashes": out("stash", "list", "--format=%gd %H"),
            "stash": out("stash", "show", "-p", "--include-untracked", "stash@{0}"),
            "older stash": out("stash", "show", "-p", "stash@{1}"),
            "staged": out("diff", "--cached", "--binary"),
            "unstaged": out("diff", "--binary"),
            "status": out("status", "--porcelain", "-z", "-uall"),
        }

    def test_expired_unsaved_work_is_archived_whole_before_removal(self) -> None:
        for name in ("tracked.txt", "partial.txt", "gone.txt", "removed.txt"):
            (self.repo / name).write_text("base\n", encoding="utf-8")
        (self.repo / ".gitignore").write_text("node_modules/\n.env\n", encoding="utf-8")
        git(self.repo, "add", "*.txt", ".gitignore")
        git(self.repo, "commit", "-q", "-m", "files")
        work = self.clone("work", dirty=False)
        git(work, "commit", "-q", "--allow-empty", "-m", "unpushed on main")
        git(work, "checkout", "-q", "-b", "local-only")
        git(work, "commit", "-q", "--allow-empty", "-m", "unpushed on a branch")
        git(work, "checkout", "-q", "main")
        (work / "tracked.txt").write_text("first stash\n", encoding="utf-8")
        git(work, "stash", "push")
        (work / "stashed-new.txt").write_text("second stash\n", encoding="utf-8")
        git(work, "stash", "push", "-u")
        (work / "partial.txt").write_text("staged\n", encoding="utf-8")
        (work / "staged-new.txt").write_text("staged\n", encoding="utf-8")
        git(work, "add", "partial.txt", "staged-new.txt")
        git(work, "rm", "-q", "removed.txt")
        (work / "partial.txt").write_text("not staged\n", encoding="utf-8")
        (work / "gone.txt").unlink()
        (work / "deep/er").mkdir(parents=True)
        (work / "deep/er/報告 終.bin").write_bytes(b"\x00\xff\n")
        (work / "deep/run.sh").write_text("#!/bin/sh\n", encoding="utf-8")
        (work / "deep/run.sh").chmod(0o750)
        (work / "link").symlink_to("deep/er")
        (work / ".env").write_text("ignored, but not rebuildable\n", encoding="utf-8")
        (work / "node_modules/pkg").mkdir(parents=True)
        (work / "node_modules/pkg/index.js").write_text("x" * 4096, encoding="utf-8")
        before = self.git_state(work)
        self.assertIn(b"unpushed on a branch", before["log"])

        report = self.clean()
        self.assertFalse(work.exists())
        self.assertTrue(self.archives.exists(), "removed without a copy")
        self.assertEqual((report["removed"], report["archived"], report["errors"]), (1, 1, []))
        [entry] = self.log()
        archive = Path(entry["archived_to"])
        self.assertEqual([archive], list(self.archives.iterdir()))
        self.assertEqual((archive.parent, archive.stat().st_mode & 0o777), (self.archives, 0o700))
        manifest = json.loads((archive / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["source"], str(work))
        [checkout] = manifest["checkouts"]
        self.assertEqual(checkout["omitted"], ["node_modules"])

        # Restored with the manifest's own command, as whoever needs it back will do. Workers run
        # under umask 0077, which plain `tar -x` applies to the restored modes.
        restored = self.repo.parent / "restored"
        subprocess.run(
            ["sh", "-c", re.sub(r"\b(DIR|FILE)\b", r'"$\1"', manifest["restore"])],
            env={**os.environ, "DIR": str(restored), "FILE": str(archive / checkout["file"])},
            umask=0o077,
            check=True,
        )
        self.assertEqual((restored / "deep/run.sh").stat().st_mode & 0o777, 0o750)
        self.assertEqual(scratch._tree_digest(scratch._members(restored)), checkout["tree_sha256"])
        self.assertEqual(self.git_state(restored), before)
        self.assertEqual((restored / "deep/er/報告 終.bin").read_bytes(), b"\x00\xff\n")
        self.assertEqual(os.readlink(restored / "link"), "deep/er")
        self.assertEqual((restored / ".env").read_text(encoding="utf-8"), "ignored, but not rebuildable\n")
        self.assertFalse((restored / "node_modules").exists())

    def test_every_unsaved_checkout_below_an_entry_is_archived(self) -> None:
        self.clone("round/a/b/ahead", dirty=False)
        git(self.root / "round/a/b/ahead", "commit", "-q", "--allow-empty", "-m", "local only")
        outer = self.clone("round/outer")
        (outer / ".gitignore").write_text("node_modules/\n", encoding="utf-8")
        self.clone("round/outer/node_modules/patched")
        self.clone("round/clean", dirty=False)
        unborn = self.root / "round/unborn"
        unborn.mkdir()
        git(unborn, "init", "-q", "-b", "main")
        (unborn / "precious.txt").write_text("precious\n", encoding="utf-8")
        git(unborn, "add", "precious.txt")

        report = self.clean()
        self.assertTrue(self.archives.exists(), "removed without a copy")
        self.assertEqual((report["removed"], report["archived"], report["errors"]), (1, 1, []))
        [archive] = self.archives.iterdir()
        restored = self.repo.parent / "restored"
        scratch.restore_archive(archive, restored)
        self.assertEqual(
            sorted(str(path.parent.relative_to(restored)) for path in restored.rglob(".git")),
            ["a/b/ahead", "outer", "outer/node_modules/patched", "unborn"],
        )
        self.assertEqual((restored / "outer/node_modules/patched/precious.txt").read_text(), "precious\n")
        log = subprocess.run(["git", "-C", str(restored / "a/b/ahead"), "log", "-1", "--format=%s"],
                             check=True, capture_output=True, text=True, env=GIT_ENV).stdout
        self.assertEqual(log, "local only\n")
        self.assertTrue(scratch.Sweep.unsaved_git(restored / "unborn"))

    def test_dry_run_neither_archives_nor_removes(self) -> None:
        clone = self.clone("work")
        report = self.clean(apply=False)
        self.assertTrue((clone / "precious.txt").exists())
        self.assertFalse(self.archives.exists())
        self.assertTrue(self.log()[0].get("needs_archive"))
        self.assertEqual((report["removed"], report["archived"]), (1, 0))

    def test_original_stays_when_the_archive_cannot_be_made(self) -> None:
        real_add = tarfile.TarFile.add
        real_extract = tarfile.TarFile.extractall

        def full(*_args, **_kwargs):
            raise OSError(28, "No space left on device")

        def add_without_the_file(archive, name, *args, **kwargs):
            if Path(name).name != "precious.txt":
                real_add(archive, name, *args, **kwargs)

        def damage(archive, path, *args, **kwargs):
            real_extract(archive, path, *args, **kwargs)
            (Path(path) / "precious.txt").write_text("damaged!\n", encoding="utf-8")

        def without_space():
            return mock.patch.object(scratch.shutil, "disk_usage",
                                     return_value=mock.Mock(free=20 * 1024 ** 3 + 1000))

        cases = {
            "write fails": (lambda: mock.patch.object(tarfile.TarFile, "add", full), {}, "No space left"),
            "file missing": (lambda: mock.patch.object(tarfile.TarFile, "add", add_without_the_file), {},
                             "does not match"),
            "file damaged": (lambda: mock.patch.object(tarfile.TarFile, "extractall", damage), {},
                             "does not match"),
            "below reserve": (without_space, {"archive_min_free_gb": 20}, "disk space"),
            "unwritable": (lambda: mock.patch.object(scratch.tempfile, "mkdtemp", full), {}, "No space left"),
        }
        for label, (patch, settings, reason) in cases.items():
            with self.subTest(label=label):
                clone = self.clone("work")
                with patch():
                    report = self.clean(**settings)
                self.config["supervisor"]["scratch_cleanup"]["archive_min_free_gb"] = 0
                self.assert_kept(clone, report, "archive_failed")
                self.assertIn(reason, report["errors"][0])
                shutil.rmtree(clone)

    def test_original_stays_when_the_checkout_does_not_stand_alone(self) -> None:
        outside = self.repo.parent / "outside"
        outside.mkdir()

        def shared(name: str) -> Path:
            return self.clone(name, "--shared")

        def broken_head(name: str) -> Path:
            clone = self.clone(name)
            (clone / ".git/HEAD").write_text("garbage\n", encoding="utf-8")
            return clone

        def objects_elsewhere(name: str) -> Path:
            clone = self.clone(name)
            (clone / ".git/objects").rename(outside / "objects")
            (clone / ".git/objects").symlink_to(outside / "objects")
            return clone

        def files_elsewhere(name: str) -> Path:
            clone = self.clone(name)
            git(clone, "commit", "-q", "--allow-empty", "-m", "local only")
            (outside / "tree").mkdir()
            git(clone, "config", "core.worktree", str(outside / "tree"))
            return clone

        def bound_to_its_path(name: str) -> Path:
            # Works here, but every copy would read this checkout instead of itself.
            clone = self.clone(name)
            git(clone, "config", "core.worktree", str(clone))
            return clone

        def linked_worktree(name: str) -> Path:
            clone = self.clone(f"{name}/main", dirty=False)
            git(clone, "worktree", "add", "-q", "--detach", str(self.root / name / "tree"))
            for path in (self.root / name, self.root / name / "tree"):
                (path / "precious.txt").write_text("precious\n", encoding="utf-8")
            return self.root / name

        def broken_inside_a_clean_one(name: str) -> Path:
            clone = self.clone(name, dirty=False)
            (clone / ".git/info/exclude").write_text("*\n", encoding="utf-8")
            (clone / "inner/.git").mkdir(parents=True)
            (clone / "precious.txt").write_text("precious\n", encoding="utf-8")
            return clone

        def object_lost(name: str) -> Path:
            clone = self.clone(name)
            git(clone, "add", "precious.txt")
            git(clone, "commit", "-q", "-m", "local only")
            blob = subprocess.run(["git", "-C", str(clone), "rev-parse", "HEAD:precious.txt"],
                                  check=True, capture_output=True, text=True, env=GIT_ENV).stdout.strip()
            (clone / ".git/objects" / blob[:2] / blob[2:]).unlink()
            return clone

        for make in (shared, broken_head, objects_elsewhere, files_elsewhere, bound_to_its_path,
                     linked_worktree, broken_inside_a_clean_one, object_lost):
            with self.subTest(make=make.__name__):
                clone = make("work")
                self.assert_kept(clone, self.clean(), "archive_failed")
                shutil.rmtree(clone)

    def test_original_stays_when_anything_changes_before_removal(self) -> None:
        real_state = scratch.Sweep.unsaved_git

        def write(clone: Path) -> None:
            (clone / "late.txt").write_text("late\n", encoding="utf-8")

        def commit(clone: Path) -> None:
            git(clone, "commit", "-q", "--allow-empty", "-m", "late")

        def enter(clone: Path) -> None:
            child = subprocess.Popen([sys.executable, "-c", "import sys; sys.stdin.read()"],
                                     cwd=clone, stdin=subprocess.PIPE)
            self.addCleanup(child.wait)
            self.addCleanup(child.stdin.close)

        def after_extract(clone, act):
            real = tarfile.TarFile.extractall

            def extract(archive, *args, **kwargs):
                real(archive, *args, **kwargs)
                act(clone)
            return mock.patch.object(tarfile.TarFile, "extractall", extract)

        def after_git_check(clone, act):
            def check(checkout: Path) -> bool:
                result = real_state(checkout)
                act(clone)
                return result
            return mock.patch.object(scratch.Sweep, "unsaved_git", staticmethod(check))

        # A checkout with nothing unsaved is not archived, so work that lands
        # in it after the check has no copy at all.
        for dirty, during in ((True, after_extract), (False, after_git_check)):
            for act, reason in ((write, "recent"), (commit, "recent"), (enter, "in_use")):
                with self.subTest(dirty=dirty, act=act.__name__):
                    clone = self.clone(f"work-{dirty}-{act.__name__}", dirty=dirty)
                    with during(clone, act):
                        report = self.clean()
                    self.assertTrue(clone.exists())
                    self.assertEqual((report["removed"], report["kept"]), (0, {reason: 1}))
                    self.assertEqual(report["archived"], 0)
                    self.assertEqual(list(self.archives.glob("*")), [])
                    shutil.rmtree(clone)

    def test_original_stays_when_the_archive_would_be_scratch_itself(self) -> None:
        clone = self.clone("work")
        self.report_dir = self.entry("report")
        report = self.clean(exclude=["report"])
        self.assertTrue((clone / "precious.txt").exists())
        self.assertEqual(report["kept"], {"excluded": 1, "archive_failed": 1})

    def test_inherited_git_location_does_not_answer_for_the_checkout(self) -> None:
        clone = self.clone("work")
        with mock.patch.dict(os.environ, {"GIT_DIR": str(self.repo / ".git"), "GIT_WORK_TREE": str(self.repo)}):
            self.clean()
        self.assertFalse(clone.exists())
        self.assertEqual(len(list(self.archives.glob("*"))), 1)

    def test_every_archive_failure_is_logged_with_its_reason(self) -> None:
        names = {f"shared-{number:02d}" for number in range(12)}
        for name in names:
            self.clone(name, "--shared")
        report = self.clean()
        self.assertEqual((report["removed"], report["kept"], report["error_count"]), (0, {"archive_failed": 12}, 12))
        failures = [entry for entry in self.log() if entry.get("event") == "archive_failed"]
        self.assertEqual({entry["name"] for entry in failures}, names)
        self.assertTrue(all("alternates" in entry["reason"] for entry in failures))

    def test_leftovers_of_an_interrupted_archive_are_cleared(self) -> None:
        self.clone("work")
        with mock.patch.object(scratch.Sweep, "_remove", side_effect=KeyboardInterrupt), \
             self.assertRaises(KeyboardInterrupt):
            self.clean()
        (self.archives / ".staging-abandoned").mkdir(parents=True)
        self.clone("other")
        self.clean()
        self.assertEqual(list(self.archives.glob(".*")), [])

    # -- 3. the example config

    def test_example_config_does_not_start_a_sweep(self) -> None:
        example = json.loads((scratch.LAUNCHER.parents[1] / "config/config.example.json").read_text(encoding="utf-8"))
        example["paths"].update(self.config["paths"])
        example["supervisor"]["scratch_cleanup"]["root"] = str(self.root)
        with mock.patch.object(scratch.subprocess, "Popen") as popen:
            scratch.maintain_scratch_cleanup(example, {})
        popen.assert_not_called()
        self.assertIsNone(scratch.apply_run_scratch_env({}, example, "claude-1"))


if __name__ == "__main__":
    unittest.main()
