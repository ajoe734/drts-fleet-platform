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
import json
import os
import subprocess
import sys
import time
import unittest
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
            "supervisor": {"scratch_cleanup": {"root": str(self.root)}},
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


if __name__ == "__main__":
    unittest.main()
