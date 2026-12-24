#!/usr/bin/env python3
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest
from dataclasses import replace
from itertools import product
from pathlib import Path
from unittest import mock

import common
import watch_events
from adapters import codex
from control_plane.infra import runtime_repo, worktree_maintenance
from control_plane.runtime import supervisor_runtime as supervisor
from control_plane.tests.test_supervisor_tick import recording_ports
from control_plane.usecases.supervisor_tick import SupervisorTickOptions, SupervisorTickRunner


def _git(cwd: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        text=True,
        capture_output=True,
        check=True,
    )


class DiskGuardTests(unittest.TestCase):
    def _repo_config(self, root: Path) -> dict:
        (root / "ai-status.json").write_text('{"tasks":[]}\n', encoding="utf-8")
        return {
            "paths": {
                "status_file": str(root / "ai-status.json"),
                "activity_log": str(root / "ai-activity-log.jsonl"),
                "state_file": str(root / ".orchestrator/state.json"),
            },
            "branch_strategy": {
                "worker_worktrees": {
                    "enabled": True,
                    "root": ".artifacts/worktrees/auto",
                }
            },
            "supervisor": {
                "disk_guard": {
                    "enabled": True,
                    "worktree_retention_days": 3,
                    "max_worktrees_removed_per_tick": 20,
                    "remove_dirty_worktrees": False,
                }
            },
        }

    def _init_repo(self, root: Path) -> None:
        _git(root, "init", "-b", "dev")
        _git(root, "config", "user.email", "test@example.com")
        _git(root, "config", "user.name", "Test User")
        (root / "README.md").write_text("test\n", encoding="utf-8")
        _git(root, "add", "README.md")
        _git(root, "commit", "-m", "init")

    def test_prunes_only_stale_clean_inactive_auto_worktrees(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            base = root / ".artifacts/worktrees/auto"
            clean = base / "codex-old-clean"
            dirty = base / "codex-old-dirty"
            active = base / "codex-old-active"
            _git(root, "worktree", "add", "-b", "codex/old-clean", str(clean), "dev")
            _git(root, "worktree", "add", "-b", "codex/old-dirty", str(dirty), "dev")
            _git(root, "worktree", "add", "-b", "codex/old-active", str(active), "dev")
            (dirty / "scratch.txt").write_text("untracked work\n", encoding="utf-8")
            old = time.time() - 4 * 86400
            for path in (clean, dirty, active):
                os.utime(path, (old, old))

            result = supervisor.prune_stale_worker_worktrees(
                self._repo_config(root),
                {
                    "workers": {
                        "active-run": {
                            "status": "running",
                            "workspace_root": str(active),
                        }
                    }
                },
                {
                    "worktree_retention_days": 3,
                    "max_worktrees_removed_per_tick": 20,
                    "remove_dirty_worktrees": False,
                    "archive_dirty_worktrees": False,
                    "force_remove_dirty_worktrees_after_archive": False,
                },
            )

            self.assertEqual(result["removed"], 1)
            self.assertFalse(clean.exists())
            self.assertTrue(dirty.exists())
            self.assertTrue(active.exists())

    def test_prunes_stale_dirty_worktree_after_archiving_changes(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            archive_root = Path(tmpdir) / "archive"
            root.mkdir()
            self._init_repo(root)
            base = root / ".artifacts/worktrees/auto"
            dirty = base / "codex-old-dirty"
            _git(root, "worktree", "add", "-b", "codex/old-dirty", str(dirty), "dev")
            dirty_path = str(dirty.resolve())
            (dirty / "scratch.txt").write_text("untracked work\n", encoding="utf-8")
            old = time.time() - 4 * 86400
            os.utime(dirty, (old, old))

            result = supervisor.prune_stale_worker_worktrees(
                self._repo_config(root),
                {"workers": {}},
                {
                    "worktree_retention_days": 3,
                    "max_worktrees_removed_per_tick": 20,
                    "archive_root": str(archive_root),
                },
            )

            self.assertEqual(result["removed"], 1)
            self.assertEqual(result["archived"], 1)
            self.assertFalse(dirty.exists())
            bundles = sorted(archive_root.iterdir())
            self.assertEqual(len(bundles), 1)
            manifest = json.loads((bundles[0] / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["worktree_path"], dirty_path)
            self.assertEqual((bundles[0] / "files" / "scratch.txt").read_text(encoding="utf-8"), "untracked work\n")

    def test_releases_inactive_auto_worktrees_without_waiting_for_retention(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            archive_root = Path(tmpdir) / "archive"
            root.mkdir()
            self._init_repo(root)
            base = root / ".artifacts/worktrees/auto"
            completed = base / "codex-completed"
            running = base / "codex-running"
            _git(root, "worktree", "add", "-b", "codex/completed", str(completed), "dev")
            _git(root, "worktree", "add", "-b", "codex/running", str(running), "dev")
            (completed / "scratch.txt").write_text("left behind\n", encoding="utf-8")

            result = worktree_maintenance.release_inactive_worker_worktrees(
                self._repo_config(root),
                {
                    "workers": {
                        "completed-run": {
                            "status": "completed",
                            "workspace_root": str(completed),
                        },
                        "running-run": {
                            "status": "running",
                            "workspace_root": str(running),
                        },
                    }
                },
                {"archive_root": str(archive_root)},
            )

            self.assertEqual(result["removed"], 1)
            self.assertEqual(result["archived"], 1)
            self.assertFalse(completed.exists())
            self.assertTrue(running.exists())

    def test_archive_roundtrips_git_bytes_and_literal_untracked_names(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            dirty = root / "dirty"
            _git(root, "worktree", "add", "--detach", str(dirty), "dev")
            staged, final = b"added \xff\r\n", b"edited \xfe\r\n"
            (dirty / "README.md").write_bytes(staged)
            _git(dirty, "add", "README.md")
            (dirty / "README.md").write_bytes(final)
            _git(dirty, "config", "core.quotePath", "false")
            names = ("中文 乘客.txt", " padded ", "two\nlines", 'a"b', os.fsdecode(b"name-\xff"))
            for name in names:
                (dirty / name).write_bytes(os.fsencode(name))
            result = worktree_maintenance._cleanup_registered_worktree(
                root, dirty, {"archive_root": str(Path(tmpdir) / "archive")}
            )
            self.assertTrue(result["removed"], result)
            archive = Path(result["archived"])
            manifest = json.loads((archive / "manifest.json").read_text())
            paths = {item["path"] for item in manifest["copied_files"]}
            for name in names:
                self.assertIn(name, paths)
                self.assertEqual((archive / "files" / name).read_bytes(), os.fsencode(name))
            restored = root / "restore"
            _git(root, "worktree", "add", "--detach", str(restored), "dev")
            _git(restored, "apply", "--whitespace=nowarn", "--index", str(archive / "git-diff-cached.patch"))
            self.assertEqual((restored / "README.md").read_bytes(), staged)
            _git(restored, "apply", "--whitespace=nowarn", str(archive / "git-diff.patch"))
            self.assertEqual((restored / "README.md").read_bytes(), final)
            self.assertEqual(subprocess.check_output(["git", "show", ":README.md"], cwd=restored), staged)

    def test_missing_untracked_payload_prevents_forced_removal(self) -> None:
        for limit in ("max_copied_file_bytes", "max_copied_bytes_per_archive", "max_copied_files_per_archive"):
            with self.subTest(limit=limit), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir) / "repo"
                root.mkdir()
                self._init_repo(root)
                dirty = root / "dirty"
                _git(root, "worktree", "add", "--detach", str(dirty), "dev")
                for name in ("a", "b"):
                    (dirty / name).write_bytes(b"not in Git")
                result = worktree_maintenance._cleanup_registered_worktree(
                    root, dirty, {"archive_root": str(Path(tmpdir) / "archive"), limit: 1}
                )
                self.assertFalse(result["removed"], result)
                self.assertIn("untracked", result["error"])
                self.assertEqual(list((Path(tmpdir) / "archive").iterdir()), [])
                self.assertEqual((dirty / "b").read_bytes(), b"not in Git")

    def test_tracked_deletions_and_budgeted_patch_remain_recoverable(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            dirty = root / "dirty"
            _git(root, "worktree", "add", "--detach", str(dirty), "dev")
            (dirty / "README.md").unlink()
            (dirty / "new").write_bytes(b"staged data")
            (dirty / "gone").mkdir()
            (dirty / "gone/file").write_bytes(b"staged then deleted")
            _git(dirty, "add", "new", "gone/file")
            (dirty / "gone/file").unlink()
            (dirty / "gone").rmdir()
            result = worktree_maintenance._cleanup_registered_worktree(
                root, dirty, {"archive_root": str(Path(tmpdir) / "archive"), "max_copied_file_bytes": 1}
            )
            self.assertTrue(result["removed"], result)
            archive = Path(result["archived"])
            restored = root / "restore"
            _git(root, "worktree", "add", "--detach", str(restored), "dev")
            _git(restored, "apply", "--whitespace=nowarn", "--index", str(archive / "git-diff-cached.patch"))
            self.assertEqual((restored / "gone/file").read_bytes(), b"staged then deleted")
            _git(restored, "apply", "--whitespace=nowarn", str(archive / "git-diff.patch"))
            self.assertFalse((restored / "gone/file").exists())
            self.assertFalse((restored / "README.md").exists())
            self.assertEqual((restored / "new").read_bytes(), b"staged data")

    def test_untracked_replacement_takes_priority_over_optional_tracked_copy(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            dirty = root / "dirty"
            _git(root, "worktree", "add", "--detach", str(dirty), "dev")
            _git(dirty, "rm", "README.md")
            (dirty / "README.md").write_bytes(b"local replacement")
            (dirty / "A").write_bytes(b"staged")
            _git(dirty, "add", "A")
            result = worktree_maintenance._cleanup_registered_worktree(
                root, dirty, {"archive_root": str(Path(tmpdir) / "archive"), "max_copied_files_per_archive": 1}
            )
            self.assertTrue(result["removed"], result)
            archive = Path(result["archived"])
            self.assertEqual((archive / "files" / "README.md").read_bytes(), b"local replacement")
            self.assertIn(b"+staged", (archive / "git-diff-cached.patch").read_bytes())

    def _locked_marker(self, root: Path, worktree: Path) -> Path:
        gitdir = (worktree / ".git").read_text(encoding="utf-8").strip()
        return Path(gitdir[len("gitdir:"):].strip()) / "locked"

    def _age_the_lock(self, root: Path, worktree: Path, seconds: float) -> None:
        marker = self._locked_marker(root, worktree)
        old = time.time() - seconds
        os.utime(marker, (old, old))

    def test_archive_streams_staged_and_unstaged_patch_bytes_verbatim(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            _git(root, "config", "core.autocrlf", "false")
            # Git treats non-NUL bytes as text, even when they are invalid UTF-8.
            (root / "README.md").write_bytes(b"staged \xff\r\n")
            (root / "image").write_bytes(b"binary\x00\xff")
            _git(root, "add", "README.md", "image")
            (root / "README.md").write_bytes(b"unstaged \xfe\r\n")
            archive, warnings = worktree_maintenance._archive_dirty_worktree(
                root, {"archive_root": str(Path(tmpdir) / "archive")},
            )
            self.assertEqual(warnings, [])
            self.assertIsNotNone(archive)
            for flags, filename, marker in [
                ([], "git-diff.patch", b"unstaged \xfe\r\n"),
                (["--cached"], "git-diff-cached.patch", b"staged \xff\r\n"),
            ]:
                expected = subprocess.check_output(["git", "diff", *flags, "--binary", "--full-index"], cwd=root)
                self.assertIn(marker, expected)
                self.assertEqual((archive / filename).read_bytes(), expected)

    def test_failed_archive_keeps_dirty_worktree_and_continues_sweep(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            dirty, clean = root / "dirty", root / "clean"
            for path in (dirty, clean):
                _git(root, "worktree", "add", "--detach", str(path), "dev")
            (dirty / "scratch").write_bytes(b"keep \xff\r\n")
            archive_root = Path(tmpdir) / "archive"
            with mock.patch.object(worktree_maintenance.os, "fsync", side_effect=OSError("disk full")):
                outcome = worktree_maintenance.release_inactive_worker_worktrees(
                    self._repo_config(root), {"workers": {}}, {"archive_root": str(archive_root)},
                )
            self.assertEqual(outcome["failed"], 1)
            self.assertEqual(outcome["removed"], 1)
            self.assertEqual(outcome["archived"], 0)
            self.assertIn("disk full", str(outcome["errors"]))
            self.assertFalse(clean.exists())
            self.assertEqual((dirty / "scratch").read_bytes(), b"keep \xff\r\n")
            self.assertEqual(list(archive_root.iterdir()), [])

    @unittest.skipUnless(os.name == "posix", "requires byte-valued filenames")
    def test_copy_failure_with_non_utf8_name_can_be_logged_during_cleanup(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            dirty, clean = root / "a-dirty", root / "b-clean"
            for path in (dirty, clean):
                _git(root, "worktree", "add", "--detach", str(path), "dev")
            source = dirty / os.fsdecode(b"local-\xff")
            source.write_bytes(b"keep")
            archive_root = Path(tmpdir) / "archive"
            config = self._repo_config(root)
            config["supervisor"]["worker_workspace_cleanup"] = {"archive_root": str(archive_root)}
            state = {"workers": {}}
            with mock.patch.object(worktree_maintenance.shutil, "copy2", side_effect=OSError("disk full")):
                self.assertTrue(worktree_maintenance.cleanup_inactive_worker_worktrees(config, state))

            self.assertEqual(source.read_bytes(), b"keep")
            self.assertFalse(clean.exists())
            self.assertEqual(list(archive_root.iterdir()), [])
            event = json.loads(Path(config["paths"]["activity_log"]).read_text(encoding="utf-8"))
            result = state["maintenance"]["worker_workspace_cleanup"]["last_result"]
            self.assertEqual(event["errors"], result["errors"])
            self.assertIn(r"local-\udcff", event["errors"][0])
            self.assertIn("disk full", event["errors"][0])

    def _archive_tick_fixture(self, tmp: Path) -> tuple[dict, Path, Path, Path]:
        root = tmp / "repo"
        root.mkdir()
        self._init_repo(root)
        dirty, clean = tmp / "a-dirty", tmp / "b-clean"
        for path in (dirty, clean):
            _git(root, "worktree", "add", "--detach", str(path), "dev")
        config = self._repo_config(root)
        settings = {"archive_root": str(tmp / "archive"), "max_copied_file_bytes": 5}
        config["supervisor"]["worker_workspace_cleanup"] = settings
        (dirty / "a").write_bytes(b"prior")
        previous, warnings = worktree_maintenance._archive_dirty_worktree(dirty, settings)
        self.assertEqual(warnings, [])
        self.assertIsNotNone(previous)
        (dirty / "a").unlink()
        return config, dirty, clean, previous

    def _run_archive_tick(self, config: dict) -> dict:
        calls = []
        ports = replace(
            recording_ports(calls, focus_mode="execution"),
            cleanup_inactive_worker_worktrees=worktree_maintenance.cleanup_inactive_worker_worktrees,
        )
        state = ports.load_runtime_state(config)
        tick = SupervisorTickRunner(ports).run(config, SupervisorTickOptions(watch=False, manage_pid_file=False))
        result = state["maintenance"]["worker_workspace_cleanup"]["last_result"]
        event = json.loads(Path(config["paths"]["activity_log"]).read_text(encoding="utf-8"))
        self.assertEqual(event["errors"], result["errors"])
        self.assertTrue(tick.saved)
        self.assertEqual(calls.count("dispatch_ready"), 1)
        self.assertLess(calls.index("dispatch_ready"), calls.index("process_queue"))
        return result

    def _assert_archive_failure_isolated(self, config: dict, dirty: Path, clean: Path, previous: Path) -> str:
        result = self._run_archive_tick(config)
        self.assertEqual((result["failed"], result["removed"], result["archived"]), (1, 1, 0), result)
        self.assertTrue(dirty.is_dir())
        self.assertFalse(clean.exists())
        self.assertEqual(list(previous.parent.iterdir()), [previous])
        self.assertEqual((previous / "files" / "a").read_bytes(), b"prior")
        return result["errors"][0]

    @unittest.skipUnless(os.name == "posix", "requires byte-valued filenames")
    def test_staging_during_archive_keeps_index_and_local_bytes(self) -> None:
        name = os.fsdecode(b"local-\xff")
        staged, edited = b"need to retain\x00\xff", b"new local data\x00\xfe"
        for when in ("first_listing", "after_patches"):
            for rewrite in (False, True):
                with self.subTest(when=when, rewrite=rewrite), tempfile.TemporaryDirectory() as tmpdir:
                    config, dirty, clean, previous = self._archive_tick_fixture(Path(tmpdir))
                    source = dirty / name
                    source.write_bytes(staged)
                    run = subprocess.run
                    added = False

                    def stage_once():
                        nonlocal added
                        added = True
                        _git(dirty, "add", "--", name)
                        if rewrite:
                            source.write_bytes(edited)

                    def run_git(command, **kwargs):
                        if not added and when == "first_listing" and command == [
                            "git", "ls-files", "--others", "--exclude-standard", "-z",
                        ]:
                            stage_once()
                        result = run(command, **kwargs)
                        if not added and when == "after_patches" and command == [
                            "git", "diff", "--cached", "--binary", "--full-index",
                        ]:
                            stage_once()
                        return result

                    with mock.patch.object(subprocess, "run", side_effect=run_git):
                        self._assert_archive_failure_isolated(config, dirty, clean, previous)
                    self.assertTrue(added)
                    self.assertEqual(subprocess.check_output(["git", "show", ":" + name], cwd=dirty), staged)
                    self.assertEqual(source.read_bytes(), edited if rewrite else staged)

    @unittest.skipUnless(os.name == "posix", "requires byte-valued filenames")
    def test_already_staged_oversize_file_replays_both_patches(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            config, dirty, clean, previous = self._archive_tick_fixture(Path(tmpdir))
            name = os.fsdecode(b"local-\xff")
            staged, edited = b"need to retain\x00\xff", b"new local data\x00\xfe"
            (dirty / name).write_bytes(staged)
            _git(dirty, "add", "--", name)
            (dirty / name).write_bytes(edited)
            result = self._run_archive_tick(config)
            self.assertEqual((result["failed"], result["removed"], result["archived"]), (0, 2, 1), result)
            self.assertFalse(clean.exists())
            archive, = set(previous.parent.iterdir()) - {previous}
            restore = Path(tmpdir) / "repo"
            _git(restore, "apply", "--index", str(archive / "git-diff-cached.patch"))
            _git(restore, "apply", str(archive / "git-diff.patch"))
            self.assertEqual(subprocess.check_output(["git", "show", ":" + name], cwd=restore), staged)
            self.assertEqual((restore / name).read_bytes(), edited)

    def _run_disk_guard_tick(self, config: dict) -> dict:
        config["supervisor"]["disk_guard"].update(
            worktree_retention_days=0, block_dispatch_usage_percent=101, min_free_gb=0,
        )
        before = json.dumps(config, sort_keys=True)
        calls = []
        ports = replace(recording_ports(calls, focus_mode="execution"),
                        maintain_disk_guard=supervisor.maintain_disk_guard)
        state = ports.load_runtime_state(config)
        with (mock.patch.object(supervisor, "maintain_resource_guard", return_value=False),
              mock.patch.object(supervisor, "prune_runtime_artifacts", return_value={"removed": 0}),
              mock.patch.object(supervisor, "prune_stale_releases", return_value={"removed": 0})):
            tick = SupervisorTickRunner(ports).run(config, SupervisorTickOptions(watch=False, manage_pid_file=False))
        self.assertTrue(tick.saved)
        self.assertEqual(json.dumps(config, sort_keys=True), before)
        self.assertFalse(state["disk_guard"]["dispatch_blocked"])
        self.assertEqual(calls.count("dispatch_ready"), 1)
        self.assertLess(calls.index("dispatch_ready"), calls.index("process_queue"))
        return state["disk_guard"]

    def _assert_retained_tree(self, repo: Path, tree: Path, source: Path, payload: bytes) -> None:
        self.assertTrue(source.is_file(), source)
        self.assertEqual(source.read_bytes(), payload)
        records = subprocess.check_output(["git", "worktree", "list", "--porcelain", "-z"], cwd=repo)
        self.assertIn(b"worktree " + os.fsencode(tree.resolve()), records.split(b"\0"))
        index = subprocess.check_output(["git", "ls-files", "--stage", "-z"], cwd=tree)
        self.assertIn(b"\tREADME.md\0", index)
        names = subprocess.check_output(["git", "ls-files", "--others", "--exclude-standard", "-z"], cwd=tree)
        self.assertIn(os.fsencode(source.relative_to(tree)), names.split(b"\0"))

    def _run_cleanup_and_delivery(
        self, config: dict, *, review: dict | None = None, reviewer_first: bool = True,
        running: Path | None = None,
    ) -> dict:
        repo = Path(config["paths"]["status_file"]).parent
        config["paths"].update(status_file=str(repo / "board.json"), event_queue=str(repo / "queue.jsonl"))
        task = {"id": "ISOLATED-NEXT", "owner": "Codex", "reviewer": "Claude", "status": "todo", "depends_on": []}
        tasks = [task]
        if review is not None:
            tasks.insert(0 if reviewer_first else 1, review)
        (repo / "board.json").write_text(json.dumps({"tasks": tasks}), encoding="utf-8")
        agents = [t["reviewer"] if t["status"] == "review" else t["owner"] for t in tasks]
        config["agents"] = {
            name.lower(): {"display_name": name, "provider": "codex", "adapter": "codex"} for name in agents
        }
        config["supervisor"]["disk_guard"].update(
            worktree_retention_days=0, block_dispatch_usage_percent=101, min_free_gb=0,
        )
        ports = replace(
            recording_ports([], focus_mode="execution"),
            maintain_disk_guard=supervisor.maintain_disk_guard,
            cleanup_inactive_worker_worktrees=worktree_maintenance.cleanup_inactive_worker_worktrees,
            load_provider_report=lambda _: {"providers": {}},
            dispatch_ready_tasks=supervisor.dispatch_ready_tasks,
            process_queue=supervisor.process_queue,
            save_runtime_state=supervisor.save_runtime_state,
        )
        if running is not None:
            ports.load_runtime_state(config)["workers"]["live"] = {"status": "running", "workspace_root": str(running)}
        with (mock.patch.object(supervisor, "maintain_resource_guard", return_value=False),
              mock.patch.object(supervisor, "prune_runtime_artifacts", return_value={"removed": 0}),
              mock.patch.object(supervisor, "prune_stale_releases", return_value={"removed": 0}),
              mock.patch.object(watch_events, "render_wakeup_message", return_value="wake"),
              mock.patch.object(watch_events, "selected_shared_files", return_value=[repo / "README.md"]),
              mock.patch.object(supervisor, "ensure_task_brief"),
              mock.patch.object(codex, "preflight", return_value=("codex", "key", "1.0.0", "")),
              mock.patch.object(codex, "spawn_background_process", return_value=(mock.Mock(pid=123), None)) as spawn):
            tick = SupervisorTickRunner(ports).run(config, SupervisorTickOptions(watch=False, manage_pid_file=False))

        self.assertTrue(tick.saved)
        events = supervisor.load_event_queue(config)
        self.assertEqual([event["task_id"] for event in events], [t["id"] for t in tasks])
        state = json.loads(Path(config["paths"]["state_file"]).read_text(encoding="utf-8"))
        active = worktree_maintenance.active_worker_workspace_roots(supervisor.load_runtime_state(config))
        with Path(config["paths"]["activity_log"]).open(encoding="utf-8") as log:
            started = [row for row in map(json.loads, log) if row["type"] == "worker_started"]
        self.assertEqual(len(state["workers"]), len(tasks) + int(running is not None))
        if running is not None:
            self.assertEqual(state["workers"]["live"]["status"], "running")
            self.assertIn(str(running), active)
        for event, call, row in zip(events, spawn.call_args_list, started, strict=True):
            self._assert_delivery(repo, state, event, call, row, active)
        return state

    def _assert_delivery(self, repo: Path, state: dict, event: dict, call, started: dict, active: set[str]) -> None:
        workspace = call.kwargs["cwd"]
        command, = call.args
        self.assertEqual(command[command.index("-C") + 1], str(workspace))
        self.assertEqual(call.kwargs["env"]["ORCH_WORKSPACE_ROOT"], str(workspace))
        base = repo / ".artifacts/worktrees/auto"
        self.assertTrue(workspace.is_relative_to(base))
        self.assertTrue(workspace.is_dir(), workspace)
        reviewer = event["task_id"] == "RETRY-REVIEW"
        self.assertEqual(workspace.is_relative_to(base / "review"), reviewer)
        self.assertEqual(_git(workspace, "branch", "--show-current").stdout, "" if reviewer else "codex/isolated-next\n")
        record = state["queue"]["events"][event["event_id"]]
        self.assertEqual((record["status"], record["attempt_count"]), ("started", 1))
        worker = state["workers"][record["run_id"]]
        self.assertEqual(worker["workspace_root"], str(workspace))
        self.assertEqual(worker["command"], command)
        request = supervisor.request_from_snapshot(worker["request_snapshot"])
        self.assertEqual(request.task_id, event["task_id"])
        self.assertEqual(request.metadata["workspace_root"], str(workspace))
        self.assertEqual(request.message, command[-1])
        self.assertIn(str(workspace), active)
        self.assertEqual(started["worker_run_id"], record["run_id"])
        preview = started["command_summary"]["args_preview"]
        self.assertEqual(preview[preview.index("-C") + 1], str(workspace))

    def test_json_writers_escape_only_surrogates_after_serializing(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            config = self._repo_config(root)
            payload = {"工作樹🚐": "owner-\udcff", r"owner-\udcff": "換行\n尾 "}
            document = root / "workspace.json"
            common.write_json(document, payload)
            text = document.read_text(encoding="utf-8")
            self.assertEqual(text, '{\n  "工作樹🚐": "owner-\\udcff",\n  "owner-\\\\udcff": "換行\\n尾 "\n}\n')
            self.assertEqual(json.loads(text), payload)
            self.assertFalse(common.write_json_if_changed(document, payload))

            common.write_activity_log(config, {"type": "workspace", "paths": payload})
            line = Path(config["paths"]["activity_log"]).read_text(encoding="utf-8")
            self.assertEqual(line.count("\n"), 1)
            self.assertTrue(line.endswith("\n"))
            self.assertIn('"工作樹🚐": "owner-\\udcff"', line)
            self.assertEqual(json.loads(line)["paths"], payload)

    @unittest.skipUnless(os.name == "posix", "requires byte-valued names")
    def test_workspace_snapshot_round_trips_bytes_and_literal_escape_through_state(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir)
            config = self._repo_config(repo)
            config["paths"]["event_queue"] = str(repo / "queue.jsonl")
            workers = {}
            paths = {
                "bytes": repo / os.fsdecode(b"owner-\xff"),
                "literal": repo / r"owner-\udcff",
                "utf8": repo / " 中文🚐\n尾 ",
            }
            for run_id, path in paths.items():
                path.mkdir()
                request = supervisor.DeliveryRequest(
                    "codex", "codex", "codex", "wake", "ISOLATED-NEXT", "owned_ready_dispatch",
                    metadata={"mode": "execution"},
                )
                supervisor.attach_workspace_metadata(
                    config, request, path, "codex/isolated-next", "dev", "existing_worktree",
                )
                request.message.encode("utf-8")
                workers[run_id] = {
                    "status": "running", "workspace_root": str(path),
                    "request_snapshot": supervisor.request_snapshot(request),
                }
            supervisor.save_runtime_state(config, {"workers": workers})
            restored = watch_events.load_runtime_state(config)
            self.assertEqual(worktree_maintenance.active_worker_workspace_roots(restored), set(map(str, paths.values())))
            config["schema"] = {"tasks_path": "tasks", "handoffs_path": "handoffs", "task_id_field": "id"}
            watch_events.run_scan(config, restored, replay=False)
            state_file = Path(config["paths"]["state_file"])
            saved = json.loads(state_file.read_text(encoding="utf-8"))
            self.assertTrue(saved["last_scan_at"])
            for run_id, path in paths.items():
                worker = saved["workers"][run_id]
                self.assertEqual(worker["workspace_root"], str(path))
                retry = supervisor.request_from_snapshot(worker["request_snapshot"])
                self.assertEqual(os.fsencode(retry.metadata["workspace_root"]), os.fsencode(path))
            files = (state_file, runtime_repo.state_digest_path(config))
            before = [path.stat().st_ino for path in files]
            watch_events.save_runtime_state(config, watch_events.load_runtime_state(config))
            self.assertEqual([path.stat().st_ino for path in files], before)

    @unittest.skipUnless(os.name == "posix", "requires byte-valued names")
    def test_literal_registrations_survive_both_sweeps_and_worker_delivery(self) -> None:
        byte_name = os.fsdecode(b"owner-\xff")
        for name, reason in ((byte_name, None), (byte_name, "keep"), ("plain", os.fsdecode(b"keep-\xff"))):
            with self.subTest(name=name, reason=reason), tempfile.TemporaryDirectory() as tmpdir:
                tmp = Path(tmpdir)
                config, original, clean, prior = self._archive_tick_fixture(tmp)
                repo, tree = tmp / "repo", tmp / name
                _git(repo, "config", "core.quotePath", "false")
                _git(repo, "worktree", "move", str(original), str(tree))
                if reason:
                    _git(repo, "worktree", "lock", "--reason", reason, str(tree))
                source = tree / os.fsdecode(b"local-\xff")
                source.write_bytes(b"only local copy")

                state = self._run_cleanup_and_delivery(config)
                self._assert_retained_tree(repo, tree, source, b"only local copy")
                self.assertFalse(clean.exists())
                self.assertEqual(list(prior.parent.iterdir()), [prior])
                self.assertEqual(worktree_maintenance._registered_worktrees(repo)[tree], reason)
                for result in (state["disk_guard"]["last_cleanup"],
                               state["maintenance"]["worker_workspace_cleanup"]["last_result"]):
                    self.assertEqual(result["skipped" if reason else "failed"], 1, result)
                    self.assertIn(r"\udcff", result["warnings" if reason else "errors"][0])

    @unittest.skipUnless(os.name == "posix", "requires byte-valued names")
    def test_delivery_reuses_literal_branch_path_outside_reviewer_directory(self) -> None:
        for name in (" 上次 ", "上次🚐\r\n作業 ", os.fsdecode(b"owner-\xff"), r"owner-\udcff", "review/copy "):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as tmpdir:
                tmp = Path(tmpdir)
                config, original, clean, prior = self._archive_tick_fixture(tmp)
                repo = tmp / "repo"
                base = repo / ".artifacts/worktrees/auto"
                tree = base / name
                tree.parent.mkdir(parents=True)
                _git(repo, "config", "core.quotePath", "false")
                _git(original, "switch", "-c", "codex/isolated-next")
                _git(repo, "worktree", "move", str(original), str(tree))
                source = tree / os.fsdecode(b"local-\xff")
                source.write_bytes(b"only local copy")

                state = self._run_cleanup_and_delivery(config)
                worker, = state["workers"].values()
                if tree.is_relative_to(base / "review"):
                    self.assertEqual(worker["workspace_source"], "created_worktree")
                else:
                    self.assertEqual(worker["workspace_source"], "existing_worktree")
                    self.assertEqual(os.fsencode(worker["workspace_root"]), os.fsencode(tree))
                self._assert_retained_tree(repo, tree, source, b"only local copy")
                self.assertFalse(clean.exists())
                self.assertEqual(list(prior.parent.iterdir()), [prior])

    @unittest.skipUnless(os.name == "posix", "requires directory permissions and byte-valued names")
    def test_unsearchable_root_keeps_index_through_cleanup_and_delivery(self) -> None:
        for case in ("active", "inactive", "locked"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmpdir:
                tmp = Path(tmpdir)
                config, tree, clean, prior = self._archive_tick_fixture(tmp)
                repo = tmp / "repo"
                reason = "keep" if case == "locked" else None
                if reason:
                    _git(repo, "worktree", "lock", "--reason", reason, str(tree))
                source = tree / os.fsdecode(b"local-\xff")
                source.write_bytes(b"only local copy")
                tracked = tree / "README.md"
                tracked.write_bytes(b"staged\0\xff")
                _git(tree, "add", tracked.name)
                tracked.write_bytes(b"edited\0\xfe")
                index = Path(_git(tree, "rev-parse", "--absolute-git-dir").stdout.strip()) / "index"
                before = index.read_bytes()
                tree.chmod(0)
                try:
                    if os.access(tree, os.X_OK):
                        self.skipTest("process can search mode 000 directories")
                    state = self._run_cleanup_and_delivery(config, running=tree if case == "active" else None)
                finally:
                    tree.chmod(0o700)

                self.assertEqual(index.read_bytes(), before)
                self.assertEqual(subprocess.check_output(["git", "show", ":README.md"], cwd=tree), b"staged\0\xff")
                self.assertEqual(tracked.read_bytes(), b"edited\0\xfe")
                self._assert_retained_tree(repo, tree, source, b"only local copy")
                self.assertEqual(worktree_maintenance._registered_worktrees(repo)[tree], reason)
                self.assertFalse(clean.exists())
                self.assertEqual(list(prior.parent.iterdir()), [prior])
                for result in (state["disk_guard"]["last_cleanup"],
                               state["maintenance"]["worker_workspace_cleanup"]["last_result"]):
                    self.assertEqual(result["archived"], 0)
                    if case != "active":
                        self.assertEqual(result["failed"], 1, result)
                        self.assertIn(str(tree), result["errors"][0])

    def test_only_missing_unprotected_roots_lose_their_registration(self) -> None:
        for disk in (False, True):
            with self.subTest(disk=disk), tempfile.TemporaryDirectory() as tmpdir:
                tmp = Path(tmpdir)
                config, tree, clean, _ = self._archive_tick_fixture(tmp)
                repo = tmp / "repo"
                gone, locked, active = tmp / "gone", tmp / "locked", tmp / "active"
                for path in (gone, locked, active):
                    _git(repo, "worktree", "add", "--detach", str(path), "dev")
                    if path == locked:
                        _git(repo, "worktree", "lock", str(path))
                    shutil.rmtree(path)
                # A missing pointer in a present checkout also looks prunable to Git.
                index = Path(_git(tree, "rev-parse", "--absolute-git-dir").stdout.strip()) / "index"
                (tree / ".git").unlink()
                state = {"workers": {"live": {"status": "running", "workspace_root": str(active)}}}
                if disk:
                    result = worktree_maintenance.prune_stale_worker_worktrees(config, state, {"worktree_retention_days": 0})
                else:
                    self.assertTrue(worktree_maintenance.cleanup_inactive_worker_worktrees(config, state))
                    result = state["maintenance"]["worker_workspace_cleanup"]["last_result"]
                records = worktree_maintenance._registered_worktrees(repo)
                self.assertNotIn(gone, records)
                self.assertFalse(clean.exists())
                self.assertIn(active, records)
                self.assertEqual(records[locked], "")
                self.assertIn(tree, records)
                self.assertTrue(index.exists())
                self.assertEqual(result["failed"], 1, result)

    def _review_retry_fixture(self, config: dict, repo: Path) -> tuple[dict, Path]:
        review = {
            "id": "RETRY-REVIEW", "status": "review", "owner": "Claude", "reviewer": "Codex2",
            "candidate_sha": _git(repo, "rev-parse", "HEAD").stdout.strip(),
            "candidate_generation": "ab" * 16, "depends_on": [],
        }
        request = supervisor.DeliveryRequest(
            "codex2", "codex2", "codex", "wake", review["id"], "review_ready_dispatch",
            metadata={"mode": "execution", "task": review},
        )
        old, _, _, kind = supervisor.ensure_execution_workspace(config, request, None)
        self.assertEqual(kind, "created_review_worktree")
        return review, old

    @unittest.skipUnless(os.name == "posix", "requires directory permissions and byte-valued names")
    def test_delivery_skips_unrelated_checkouts_at_preferred_paths(self) -> None:
        for case in ("denied", "byte-branch", "review-link"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as tmpdir:
                tmp = Path(tmpdir)
                config, original, clean, _ = self._archive_tick_fixture(tmp)
                repo = tmp / "repo"
                base = repo / ".artifacts/worktrees/auto"
                review = None
                if case == "review-link":
                    review, preferred = self._review_retry_fixture(config, repo)
                    tree = tmp / "other"
                    _git(repo, "worktree", "move", str(preferred), str(tree))
                    preferred.symlink_to(tree)
                else:
                    base.mkdir(parents=True)
                    preferred = tree = base / "codex-isolated-next"
                    _git(repo, "worktree", "move", str(original), str(tree))
                    if case == "byte-branch":
                        _git(tree, "switch", "-q", "-c", os.fsdecode(b"other-\xff"))
                _git(repo, "worktree", "lock", "--reason", "keep", str(tree))
                index = Path(_git(tree, "rev-parse", "--absolute-git-dir").stdout.strip()) / "index"
                before = index.read_bytes()
                try:
                    if case == "denied":
                        tree.chmod(0)
                        if os.access(tree, os.X_OK):
                            self.skipTest("process can search mode 000 directories")
                    state = self._run_cleanup_and_delivery(config, review=review)
                finally:
                    if case == "denied":
                        tree.chmod(0o700)

                task = review["id"] if review else "ISOLATED-NEXT"
                worker, = (w for w in state["workers"].values() if w["task_id"] == task)
                self.assertEqual(Path(worker["workspace_root"]), preferred.with_name(preferred.name + "-2"))
                self.assertEqual(index.read_bytes(), before)
                self.assertEqual(worktree_maintenance._registered_worktrees(repo)[tree], "keep")
                self.assertFalse(clean.exists())

    @unittest.skipUnless(os.name == "posix", "requires directory permissions and byte-valued names")
    def test_review_retry_skips_unsearchable_root_even_without_cleanup(self) -> None:
        for cleanup, first in product((False, True), repeat=2):
            with self.subTest(cleanup=cleanup, reviewer_first=first), tempfile.TemporaryDirectory() as tmpdir:
                tmp = Path(tmpdir)
                config, _, clean, prior = self._archive_tick_fixture(tmp)
                repo = tmp / "repo"
                review, old = self._review_retry_fixture(config, repo)
                source = old / os.fsdecode(b"local-\xff")
                source.write_bytes(b"only local copy")
                for key in ("disk_guard", "worker_workspace_cleanup"):
                    config["supervisor"][key]["enabled"] = cleanup
                old.chmod(0)
                try:
                    if os.access(old, os.X_OK):
                        self.skipTest("process can search mode 000 directories")
                    state = self._run_cleanup_and_delivery(config, review=review, reviewer_first=first)
                finally:
                    old.chmod(0o700)

                self.assertEqual(clean.exists(), not cleanup)
                self.assertEqual(list(prior.parent.iterdir()), [prior])
                self._assert_retained_tree(repo, old, source, b"only local copy")
                worker, = (w for w in state["workers"].values() if w["task_id"] == review["id"])
                workspace = Path(worker["workspace_root"])
                self.assertEqual(workspace, old.with_name(old.name + "-2"))
                self.assertEqual(worker["workspace_source"], "created_review_worktree")
                self.assertEqual(worker["task_branch"], review["candidate_sha"])
                self.assertEqual(_git(workspace, "rev-parse", "HEAD").stdout.strip(), review["candidate_sha"])
                self.assertEqual(_git(workspace, "status", "--porcelain", "--untracked-files=all").stdout, "")

    @unittest.skipUnless(os.name == "posix", "requires byte-valued names and directory permissions")
    def test_review_retry_after_cleanup_delivers_both_tasks_once_in_either_order(self) -> None:
        cases = ("byte", "hidden", "denied", "denied-byte", "plain", "quoted", "archived", "clean-locked")
        for case, first in product(cases, (True, False)):
            with self.subTest(case=case, reviewer_first=first), tempfile.TemporaryDirectory() as tmpdir:
                tmp = Path(tmpdir)
                config, _, clean, prior = self._archive_tick_fixture(tmp)
                repo = tmp / "repo"
                if case == "byte":
                    _git(repo, "config", "core.quotePath", "false")
                if case == "hidden":
                    _git(repo, "config", "status.showUntrackedFiles", "no")
                review, old = self._review_retry_fixture(config, repo)
                sha = review["candidate_sha"]
                parent = old
                if case.startswith("denied"):
                    parent = old / ("hidden" if case == "denied" else os.fsdecode(b"dir-\xff"))
                    parent.mkdir()
                source = parent / ("local" if case == "plain" else os.fsdecode(b"local-\xff"))
                payload = b"yes" if case == "archived" else b"only local copy"
                if case == "clean-locked":
                    _git(repo, "worktree", "lock", "--reason", "keep", str(old))
                else:
                    source.write_bytes(payload)
                try:
                    if parent != old:
                        parent.chmod(0)
                        if os.access(parent, os.R_OK):
                            self.skipTest("process can read mode 000 directories")
                    state = self._run_cleanup_and_delivery(config, review=review, reviewer_first=first)
                finally:
                    if parent != old:
                        parent.chmod(0o700)

                worker, = (w for w in state["workers"].values() if w["task_id"] == review["id"])
                workspace = Path(worker["workspace_root"])
                self.assertEqual(worker["task_branch"], sha)
                self.assertEqual(_git(workspace, "rev-parse", "HEAD").stdout.strip(), sha)
                self.assertFalse(clean.exists())
                guard = state["disk_guard"]["last_cleanup"]
                regular = state["maintenance"]["worker_workspace_cleanup"]["last_result"]
                if case == "clean-locked":
                    self.assertEqual((workspace, worker["workspace_source"]), (old, "existing_review_worktree"))
                    self.assertEqual(worktree_maintenance._registered_worktrees(repo)[old], "keep")
                elif case == "archived":
                    self.assertEqual((workspace, worker["workspace_source"]), (old, "created_review_worktree"))
                    self.assertEqual(guard["archived"] + regular["archived"], 1)
                    archive, = set(prior.parent.iterdir()) - {prior}
                    self.assertEqual((archive / "files" / source.name).read_bytes(), payload)
                else:
                    self.assertEqual((guard["failed"], regular["failed"]), (1, 1))
                    self.assertEqual(list(prior.parent.iterdir()), [prior])
                    self._assert_retained_tree(repo, old, source, payload)
                    self.assertNotEqual(workspace, old)
                    self.assertEqual(worker["workspace_source"], "created_review_worktree")
                self.assertEqual(_git(workspace, "status", "--porcelain", "--untracked-files=all").stdout, "")

    def test_dirty_removal_requires_a_fresh_archive_in_each_sweep(self) -> None:
        for guard_archives, remove_dirty in product((False, True), repeat=2):
            with self.subTest(guard=guard_archives, remove_dirty=remove_dirty), tempfile.TemporaryDirectory() as tmpdir:
                tmp = Path(tmpdir)
                config, dirty, clean, prior = self._archive_tick_fixture(tmp)
                config["supervisor"]["disk_guard"].update(
                    archive_dirty_worktrees=guard_archives, remove_dirty_worktrees=remove_dirty,
                )
                config["supervisor"]["worker_workspace_cleanup"].update(
                    archive_dirty_worktrees=not guard_archives, remove_dirty_worktrees=remove_dirty,
                )
                source = dirty / "local"
                source.write_bytes(b"only local copy")
                with mock.patch.object(subprocess, "run", wraps=subprocess.run) as run:
                    state = self._run_cleanup_and_delivery(config)
                removals = [call.args[0][-1] for call in run.call_args_list
                            if call.args[0][:3] == ["git", "worktree", "remove"]]
                self.assertEqual(removals, [str(clean.resolve())])
                self.assertFalse(clean.exists())
                self._assert_retained_tree(tmp / "repo", dirty, source, b"only local copy")
                self.assertEqual(list(prior.parent.iterdir()), [prior])
                self.assertEqual((prior / "files" / "a").read_bytes(), b"prior")
                guard = state["disk_guard"]["last_cleanup"]
                regular = state["maintenance"]["worker_workspace_cleanup"]["last_result"]
                attempted, disabled = (guard, regular) if guard_archives else (regular, guard)
                self.assertEqual((guard["removed"], regular["removed"]), (1, 0))
                self.assertEqual((attempted["failed"], disabled["skipped"]), (1, 1))
                self.assertIn("file_too_large:15", attempted["errors"][0])
                self.assertEqual(guard["archived"] + regular["archived"], 0)

    @unittest.skipUnless(os.name == "posix", "requires byte-valued names and symbolic links")
    def test_archive_prune_spares_registered_trees_and_their_ancestors(self) -> None:
        for location in ("inner", "group", "outer", "locked", "quota"):
            with self.subTest(location=location), tempfile.TemporaryDirectory() as tmpdir:
                tmp = Path(tmpdir)
                config, _, clean, prior = self._archive_tick_fixture(tmp)
                repo = tmp / "repo"
                inner = prior.parent / "disk"
                inner.mkdir()
                alias = tmp / "alias"
                alias.symlink_to(inner)
                config["supervisor"]["disk_guard"]["archive_root"] = str(alias)
                parent = {"group": inner / "group", "outer": prior.parent}.get(location, inner)
                tree = parent / "restore"
                _git(repo, "worktree", "add", "--detach", str(tree), "dev")
                if location == "locked":
                    _git(repo, "worktree", "lock", "--reason", os.fsdecode(b"keep\nworktree /other\xff"), str(tree))
                source = tree / os.fsdecode(b"local-\xff")
                payload = b"only local copy"
                when = 1
                if location == "quota":
                    config["supervisor"]["worker_workspace_cleanup"]["archive_max_total_bytes"] = 512
                    payload = b"x" * 600
                    when = time.time() - 120
                source.write_bytes(payload)
                os.utime(tree, (when, when))
                if location == "group":
                    os.utime(parent, (1, 1))
                os.utime(prior, (1, 1))

                guard = self._run_disk_guard_tick(config)
                self._assert_retained_tree(repo, tree, source, payload)
                self.assertFalse(clean.exists())
                self.assertFalse(prior.exists())
                self.assertEqual(guard["last_archive_prune"]["removed"], 1)
                result = guard["last_cleanup"]
                self.assertEqual(result["archived"], 0)
                self.assertEqual(result["skipped" if location == "locked" else "failed"], 1, result)
                if location == "locked":
                    self.assertIn(r"\udcff", result["warnings"][0])
                    json.dumps(result, ensure_ascii=False).encode("utf-8")

    @unittest.skipUnless(os.name == "posix", "requires byte-valued names")
    def test_neither_sweep_removes_parent_of_ignored_registered_worktree(self) -> None:
        for guard, claim in product((False, True), ("locked", "session", "dirty")):
            with self.subTest(guard=guard, claim=claim), tempfile.TemporaryDirectory() as tmpdir:
                tmp = Path(tmpdir)
                config, parent, clean, _ = self._archive_tick_fixture(tmp)
                repo = tmp / "repo"
                (repo / ".git/info/exclude").write_text(".artifacts/\n", encoding="utf-8")
                child = parent / ".artifacts/worktrees/nested"
                _git(repo, "worktree", "add", "--detach", str(child), "dev")
                if claim == "locked":
                    _git(repo, "worktree", "lock", "--reason", "retain", str(child))
                elif claim == "session":
                    (child / ".orchestrator-session").touch()
                source = child / os.fsdecode(b"local-\xff")
                source.write_bytes(b"only local copy")
                self.assertEqual(_git(parent, "status", "--porcelain").stdout, "")

                result = (self._run_disk_guard_tick(config)["last_cleanup"] if guard
                          else self._run_archive_tick(config))
                self._assert_retained_tree(repo, child, source, b"only local copy")
                self.assertEqual((result["removed"], result["archived"]), (1, 0), result)
                self.assertFalse(clean.exists())
                self.assertIn("README.md", _git(parent, "ls-files", "--stage").stdout)

    def test_direct_cleanup_and_prune_cannot_bypass_registration_checks(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            config, parent, _, prior = self._archive_tick_fixture(tmp)
            repo = tmp / "repo"
            (repo / ".git/info/exclude").write_text(".artifacts/\n", encoding="utf-8")
            child = parent / ".artifacts/checkout"
            restored = prior.parent / "group" / "checkout"
            for tree in (child, restored):
                _git(repo, "worktree", "add", "--detach", str(tree), "dev")
                (tree / "local").write_bytes(b"keep")
            os.utime(restored.parent, (1, 1))
            os.utime(prior, (1, 1))
            raw = config["supervisor"]["worker_workspace_cleanup"]
            result = worktree_maintenance._cleanup_registered_worktree(repo, parent, raw)
            self.assertFalse(result["removed"], result)
            self._assert_retained_tree(repo, child, child / "local", b"keep")
            # A raw policy cannot identify which repository owns the archive.
            self.assertEqual(worktree_maintenance._prune_worktree_archive(raw)["removed"], 0)
            policy = worktree_maintenance.worktree_cleanup_settings(config)
            self.assertEqual(worktree_maintenance._prune_worktree_archive(policy)["removed"], 1)
            self.assertFalse(prior.exists())
            self._assert_retained_tree(repo, restored, restored / "local", b"keep")

    @unittest.skipUnless(os.name == "posix", "requires byte-valued names")
    def test_registered_names_are_literal_during_cleanup_and_utf8_in_diagnostics(self) -> None:
        for guard, name in product((False, True), (" a ", "a\nb", os.fsdecode(b"a-\xff"))):
            with self.subTest(guard=guard, name=name), tempfile.TemporaryDirectory() as tmpdir:
                tmp = Path(tmpdir)
                config, original, clean, prior = self._archive_tick_fixture(tmp)
                repo, tree = tmp / "repo", tmp / name
                _git(repo, "worktree", "move", str(original), str(tree))
                source = tree / "中文"
                source.write_bytes(b"only local copy")
                run = self._run_disk_guard_tick if guard else self._run_archive_tick
                first = run(config)
                result = first["last_cleanup"] if guard else first
                self._assert_retained_tree(repo, tree, source, b"only local copy")
                self.assertFalse(clean.exists())
                self.assertEqual(result["failed"], 1, result)
                self.assertIn("file_too_large", result["errors"][0])
                json.dumps(result, ensure_ascii=False).encode("utf-8")

                source.write_bytes(b"local")
                Path(config["paths"]["activity_log"]).unlink()
                second = run(config)
                result = second["last_cleanup"] if guard else second
                self.assertEqual((result["removed"], result["archived"]), (1, 1), result)
                self.assertFalse(tree.exists())
                archive, = set(prior.parent.iterdir()) - {prior}
                manifest = json.loads((archive / "manifest.json").read_text(encoding="utf-8"))
                self.assertEqual(manifest["worktree_path"], str(tree))
                self.assertEqual((archive / "files" / source.name).read_bytes(), b"local")

    @unittest.skipUnless(os.name == "posix", "requires byte-valued names")
    def test_archive_root_that_is_a_locked_worktree_keeps_its_contents(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            config, _, clean, prior = self._archive_tick_fixture(tmp)
            repo = tmp / "repo"
            tree = prior.parent / os.fsdecode(b"checkout-\xff\n ")
            _git(repo, "worktree", "add", "--detach", str(tree), "dev")
            _git(repo, "worktree", "lock", "--reason", os.fsdecode(b"keep\nworktree /other\xff"), str(tree))
            config["supervisor"]["disk_guard"]["archive_root"] = str(tree)
            source = tree / "local" / "only"
            source.parent.mkdir()
            source.write_bytes(b"keep")
            os.utime(source.parent, (1, 1))
            os.utime(prior, (1, 1))

            self._run_disk_guard_tick(config)
            self._assert_retained_tree(repo, tree, source, b"keep")
            self.assertFalse(clean.exists())
            self.assertFalse(prior.exists())
            listing = subprocess.check_output(["git", "worktree", "list", "--porcelain", "-z"], cwd=repo)
            self.assertIn(b"locked keep\nworktree /other\xff", listing.split(b"\0"))

    @unittest.skipUnless(os.name == "posix", "requires file permissions")
    def test_unreadable_worktree_registration_prevents_partial_cleanup_and_pruning(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            config, parent, clean, prior = self._archive_tick_fixture(tmp)
            repo = tmp / "repo"
            (repo / ".git/info/exclude").write_text(".artifacts/\n", encoding="utf-8")
            trees = (parent / ".artifacts/child", prior.parent / "restore")
            pointers = []
            for tree in trees:
                _git(repo, "worktree", "add", "--detach", str(tree), "dev")
                (tree / "only").write_bytes(b"only local copy")
                os.utime(tree, (1, 1))
                pointers.append(Path(_git(tree, "rev-parse", "--absolute-git-dir").stdout.strip()) / "gitdir")
            # Git can silently omit a whole record yet return zero and emit
            # well-formed, double-NUL-terminated output for the others.
            try:
                for pointer in pointers:
                    pointer.chmod(0)
                if os.access(pointers[0], os.R_OK):
                    self.skipTest("process can read mode 000 files")
                result = self._run_disk_guard_tick(config)["last_cleanup"]
            finally:
                for pointer in pointers:
                    if pointer.exists():
                        pointer.chmod(0o600)
            for tree in trees:
                self._assert_retained_tree(repo, tree, tree / "only", b"only local copy")
            self.assertTrue(clean.is_dir())
            self.assertIn("worktree list", result["errors"][0])

    def test_incomplete_worktree_listing_suspends_recursive_removals(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            config, parent, clean, prior = self._archive_tick_fixture(Path(tmpdir))
            os.utime(prior, (1, 1))
            run = subprocess.run

            def truncated_listing(command, *args, **kwargs):
                result = run(command, *args, **kwargs)
                if command[:3] == ["git", "worktree", "list"]:
                    result.stdout = result.stdout[:-1]
                return result

            with mock.patch.object(subprocess, "run", side_effect=truncated_listing):
                result = self._run_disk_guard_tick(config)["last_cleanup"]
            self.assertTrue(parent.is_dir())
            self.assertTrue(clean.is_dir())
            self.assertTrue(prior.is_dir())
            self.assertIn("worktree list", result["errors"][0])

    @unittest.skipUnless(os.name == "posix", "requires byte-valued names and symbolic links")
    def test_cleanup_protects_worktree_holding_current_archive(self) -> None:
        name = os.fsdecode(b"local-\xff")
        locations = ("direct", "alias", "new_under_alias")
        for guard, on_source, location in product((False, True), (False, True), locations):
            with (self.subTest(guard=guard, on_source=on_source, location=location),
                  tempfile.TemporaryDirectory() as tmpdir):
                tmp = Path(tmpdir)
                config, dirty, clean, _ = self._archive_tick_fixture(tmp)
                repo = tmp / "repo"
                (repo / ".git/info/exclude").write_text(".local/\n", encoding="utf-8")
                _git(repo, "config", "core.quotePath", "false")
                (dirty / name).write_bytes(b"local")
                host = dirty if on_source else clean
                index = Path(_git(host, "rev-parse", "--absolute-git-dir").stdout.strip()) / "index"
                dest = host / ".local" / "archives"
                alias = tmp / "alias"
                if location == "new_under_alias":
                    # Creating .local during the sweep would refresh the host's
                    # mtime and let the retention check mask a missed host.
                    dest.parent.mkdir()
                    alias.symlink_to(dest.parent)
                    root = alias / "archives"
                else:
                    dest.mkdir(parents=True)
                    alias.symlink_to(dest)
                    root = dest if location == "direct" else alias
                config["supervisor"]["worker_workspace_cleanup"]["archive_root"] = str(root)

                result = (self._run_disk_guard_tick(config)["last_cleanup"] if guard
                          else self._run_archive_tick(config))
                self.assertTrue(index.is_file(), result)
                registered = _git(repo, "worktree", "list", "--porcelain", "-z").stdout.split("\0")
                self.assertIn(f"worktree {host.resolve()}", registered)
                self.assertEqual((result["failed"], result["removed"]), (0, 1), result)
                if on_source:
                    self.assertFalse(clean.exists())
                    self.assertEqual(result["archived"], 0)
                    self.assertEqual((dirty / name).read_bytes(), b"local")
                else:
                    self.assertFalse(dirty.exists())
                    self.assertEqual(result["archived"], 1)
                    archive, = dest.iterdir()
                    self.assertEqual((archive / "files" / name).read_bytes(), b"local")

    @unittest.skipUnless(os.name == "posix", "requires symbolic links")
    def test_both_sweeps_protect_prior_archives_in_either_configured_root(self) -> None:
        for guard, layer in product((False, True), ("worker_workspace_cleanup", "disk_guard")):
            with self.subTest(guard=guard, layer=layer), tempfile.TemporaryDirectory() as tmpdir:
                tmp = Path(tmpdir)
                config, dirty, host, external = self._archive_tick_fixture(tmp)
                repo = tmp / "repo"
                (repo / ".git/info/exclude").write_text(".local/\n", encoding="utf-8")
                other = tmp / "c-unrelated"
                _git(repo, "worktree", "add", "--detach", str(other), "dev")
                dest = host / ".local" / "archives"
                dest.mkdir(parents=True)
                alias = tmp / "alias"
                alias.symlink_to(dest)
                config["supervisor"]["disk_guard"]["archive_root"] = str(external.parent)
                config["supervisor"][layer]["archive_root"] = str(alias)
                (dirty / "a").write_bytes(b"prior")
                prior, warnings = worktree_maintenance._archive_dirty_worktree(dirty, {"archive_root": str(alias)})
                self.assertEqual(warnings, [])
                (dirty / "a").write_bytes(b"unarchivable")

                result = (self._run_disk_guard_tick(config)["last_cleanup"] if guard
                          else self._run_archive_tick(config))
                self.assertTrue(prior.is_dir(), result)
                self.assertEqual((prior / "files" / "a").read_bytes(), b"prior")
                self.assertEqual((external / "files" / "a").read_bytes(), b"prior")
                self.assertEqual((dirty / "a").read_bytes(), b"unarchivable")
                self.assertEqual((result["failed"], result["removed"], result["archived"]), (1, 1, 0), result)
                self.assertFalse(other.exists())

    @unittest.skipUnless(os.name == "posix", "requires byte-valued names and symbolic links")
    def test_disk_guard_prunes_individual_snapshots_in_nested_archive_root(self) -> None:
        name = os.fsdecode(b"local-\xff")
        for policy, depth, link in product(("size", "age"), (1, 2), (False, True)):
            with (self.subTest(policy=policy, depth=depth, link=link),
                  tempfile.TemporaryDirectory() as tmpdir):
                tmp = Path(tmpdir)
                config, dirty, clean, prior = self._archive_tick_fixture(tmp)
                _git(tmp / "repo", "config", "core.quotePath", "false")
                outer = prior.parent
                inner = outer / "disk" if depth == 1 else outer / "disk" / "snapshots"
                (dirty / name).write_bytes(b"older")
                older, warnings = worktree_maintenance._archive_dirty_worktree(
                    dirty, {"archive_root": str(inner)},
                )
                self.assertEqual(warnings, [])
                root = inner
                if link:
                    root = outer / "links" / "alias"
                    root.parent.mkdir()
                    root.symlink_to(inner)
                    os.utime(root.parent, (1, 1))
                    if depth == 2:
                        # The configured link reaches another link under an
                        # expired directory. Both hops must remain usable.
                        (tmp / "guard").symlink_to(root)
                        root = tmp / "guard"
                config["supervisor"]["disk_guard"]["archive_root"] = str(root)
                settings = config["supervisor"]["worker_workspace_cleanup"]
                old_size = sum(p.stat().st_size for p in older.rglob("*") if p.is_file())
                if policy == "size":
                    # Only one snapshot fits. The new one has the same name and length.
                    settings["archive_max_total_bytes"] = old_size
                    earlier = time.time() - 60
                    os.utime(prior, (earlier, earlier))
                    os.utime(older, (earlier, earlier))
                else:
                    os.utime(older, (1, 1))
                    os.utime(outer / "disk", (1, 1))

                (dirty / name).write_bytes(b"local")
                guard = self._run_disk_guard_tick(config)
                result = guard["last_cleanup"]
                self.assertFalse(clean.exists())
                self.assertFalse(dirty.exists())
                self.assertEqual((result["failed"], result["archived"]), (0, 1), result)
                self.assertTrue(inner.is_dir(), guard)
                self.assertFalse(older.exists())
                current, = root.iterdir()
                self.assertEqual((current / "files" / name).read_bytes(), b"local")
                if policy == "size":
                    self.assertFalse(prior.exists())
                    self.assertEqual(guard["last_archive_prune"]["removed"], 2)
                else:
                    self.assertEqual((prior / "files" / "a").read_bytes(), b"prior")
                    self.assertEqual(guard["last_archive_prune"], {"removed": 1, "freed_bytes": old_size})

    def test_disk_guard_reserves_space_for_all_new_snapshots_until_pruning_finishes(self) -> None:
        for policy in ("capacity", "clock_skew", "short_retention"):
            with self.subTest(policy=policy), tempfile.TemporaryDirectory() as tmpdir:
                tmp = Path(tmpdir)
                config, dirty, clean, prior = self._archive_tick_fixture(tmp)
                inner = prior.parent / "disk"
                config["supervisor"]["disk_guard"]["archive_root"] = str(inner)
                settings = config["supervisor"]["worker_workspace_cleanup"]
                settings["archive_max_total_bytes"] = sum(
                    p.stat().st_size for p in prior.rglob("*") if p.is_file()
                )
                (dirty / "a").write_bytes(b"first")
                if policy == "capacity":
                    second = tmp / "b-dirty"
                    _git(tmp / "repo", "worktree", "add", "--detach", str(second), "dev")
                    (second / "a").write_bytes(b"other")
                elif policy == "clock_skew":
                    future = time.time() + 60
                    os.utime(prior, (future, future))
                else:
                    settings["archive_retention_days"] = 1e-9

                guard = self._run_disk_guard_tick(config)
                result = guard["last_cleanup"]
                self.assertFalse(clean.exists())
                self.assertFalse(dirty.exists())
                self.assertFalse(prior.exists(), guard)
                self.assertEqual((result["removed"], result["archived"]), (2, 1), result)
                current, = inner.iterdir()
                self.assertEqual((current / "files" / "a").read_bytes(), b"first")
                if policy == "capacity":
                    self.assertEqual(result["failed"], 1)
                    self.assertEqual((second / "a").read_bytes(), b"other")
                    self.assertIn("README.md", _git(second, "ls-files", "--stage").stdout)
                # A subsequent pass may expire this snapshot normally.
                os.utime(current, (1, 1))
                policy_settings = worktree_maintenance.worktree_cleanup_settings(config)
                worktree_maintenance._prune_worktree_archive(policy_settings)
                self.assertFalse(current.exists())
                self.assertTrue(inner.is_dir())

    def test_missing_guard_archive_does_not_disable_regular_pruning(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            config, _, _, prior = self._archive_tick_fixture(Path(tmpdir))
            inner = prior.parent / "disk" / "new"
            config["supervisor"]["disk_guard"]["archive_root"] = str(inner)
            os.utime(prior, (1, 1))
            guard = self._run_disk_guard_tick(config)
            self.assertFalse(prior.exists(), guard)
            self.assertFalse(inner.exists())

    @unittest.skipUnless(os.name == "posix", "requires byte-valued filenames")
    def test_disk_guard_checks_entire_snapshot_before_removing_source(self) -> None:
        name = os.fsdecode(b"local-\xff")
        big = b"x" * 2048 + b"\n"
        for limit, override, fits in (
            (1024, None, False),
            (1024, 0, False),
            (1024, 16384, False),
            (16384, 512, False),
            (0, 512, False),
            (16384, None, True),
            (0, None, True),
            (0, 0, True),
            (16384, 16384, True),
            ("exact", 0, True),
            ("one_short", None, False),
        ):
            with self.subTest(limit=limit, override=override), tempfile.TemporaryDirectory() as tmpdir:
                tmp = Path(tmpdir)
                config, dirty, clean, previous = self._archive_tick_fixture(tmp)
                (dirty / name).write_bytes(b"local")
                (dirty / "big").write_bytes(big)
                _git(dirty, "add", "big")
                settings = config["supervisor"]["worker_workspace_cleanup"]
                if limit in ("exact", "one_short"):
                    # Measure a complete snapshot independently of the pruning code.
                    sample, warnings = worktree_maintenance._archive_dirty_worktree(
                        dirty, {**settings, "archive_root": str(tmp / "sample")},
                    )
                    self.assertEqual(warnings, [])
                    size = sum(p.stat().st_size for p in sample.rglob("*") if p.is_file())
                    settings["archive_max_total_bytes"] = size if limit == "exact" else size - 1
                else:
                    settings["archive_max_total_bytes"] = limit
                if override is not None:
                    config["supervisor"]["disk_guard"]["archive_max_total_bytes"] = override
                earlier = time.time() - 60
                os.utime(previous, (earlier, earlier))
                guard = self._run_disk_guard_tick(config)
                result = guard["last_cleanup"]
                self.assertFalse(clean.exists())
                if not fits:
                    self.assertEqual((result["failed"], result["removed"], result["archived"]), (1, 1, 0), result)
                    self.assertIn("archive_max_total_bytes", result["errors"][0])
                    self.assertEqual((dirty / name).read_bytes(), b"local")
                    self.assertEqual(subprocess.check_output(["git", "show", ":big"], cwd=dirty), big)
                    self.assertEqual(list(previous.parent.iterdir()), [previous])
                else:
                    self.assertEqual((result["failed"], result["removed"], result["archived"]), (0, 2, 1), result)
                    self.assertFalse(dirty.exists())
                    archive, = set(previous.parent.iterdir()) - {previous}
                    self.assertEqual((archive / "files" / name).read_bytes(), b"local")
                    _git(tmp / "repo", "apply", "--index", str(archive / "git-diff-cached.patch"))
                    self.assertEqual((tmp / "repo" / "big").read_bytes(), big)
                if limit == "exact":
                    self.assertEqual(guard["last_archive_prune"]["removed"], 1)
                    self.assertFalse(previous.exists())
                else:
                    self.assertNotIn("last_archive_prune", guard)
                    self.assertEqual((previous / "files" / "a").read_bytes(), b"prior")

    @unittest.skipUnless(os.name == "posix", "requires directory permissions and byte-valued names")
    def test_unreadable_directory_with_only_untracked_file_preserves_git_worktree(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            config, dirty, clean, previous = self._archive_tick_fixture(tmp)
            directory = dirty / "中文"
            directory.mkdir()
            source = directory / os.fsdecode(b"local-\xff")
            source.write_bytes(b"local")
            index = Path(_git(dirty, "rev-parse", "--absolute-git-dir").stdout.strip()) / "index"
            staged = _git(dirty, "ls-files", "--stage", "-z").stdout

            directory.chmod(0)
            try:
                if os.access(directory, os.R_OK):
                    self.skipTest("process can read mode 000 directories")
                with mock.patch.object(subprocess, "run", wraps=subprocess.run) as run:
                    self._assert_archive_failure_isolated(config, dirty, clean, previous)
            finally:
                directory.chmod(0o700)

            removals = [call.args[0][-1] for call in run.call_args_list
                        if call.args[0][:3] == ["git", "worktree", "remove"]]
            self.assertEqual(removals, [str(clean.resolve())])
            registered = _git(tmp / "repo", "worktree", "list", "--porcelain", "-z").stdout.split("\0")
            self.assertIn(f"worktree {dirty.resolve()}", registered)
            self.assertTrue(index.is_file())
            self.assertEqual(_git(dirty, "ls-files", "--stage", "-z").stdout, staged)
            status = subprocess.check_output(["git", "status", "--porcelain", "-z", "--untracked-files=all"], cwd=dirty)
            self.assertEqual(status, b"?? " + os.fsencode(source.relative_to(dirty)) + b"\0")
            self.assertEqual(source.read_bytes(), b"local")

            guard = self._run_disk_guard_tick(config)
            self.assertEqual(guard["last_cleanup"]["archived"], 1)
            archive, = set(previous.parent.iterdir()) - {previous}
            self.assertEqual((archive / "files" / source.relative_to(dirty)).read_bytes(), b"local")

    @unittest.skipUnless(os.name == "posix", "requires byte-valued filenames")
    def test_untracked_file_created_during_copy_prevents_removal(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            config, dirty, clean, previous = self._archive_tick_fixture(Path(tmpdir))
            (dirty / "a").write_bytes(b"local")
            late = dirty / os.fsdecode(b"late-\xff")
            copyfile = shutil.copyfile

            def add_during_copy(source, destination, **kwargs):
                if source == dirty / "a":
                    late.write_bytes(b"late contents")
                return copyfile(source, destination, **kwargs)

            with mock.patch.object(shutil, "copyfile", side_effect=add_during_copy):
                error = self._assert_archive_failure_isolated(config, dirty, clean, previous)
            self.assertIn("untracked", error)
            self.assertEqual((dirty / "a").read_bytes(), b"local")
            self.assertEqual(late.read_bytes(), b"late contents")

    @unittest.skipUnless(os.name == "posix", "requires byte-valued names and symbolic links")
    def test_untracked_path_changed_after_copy_prevents_removal(self) -> None:
        for change in ("replace", "rewrite", "file_to_link", "retarget", "link_to_file"):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as tmpdir:
                config, dirty, clean, previous = self._archive_tick_fixture(Path(tmpdir))
                first = dirty / os.fsdecode(b"a-\xff")
                if change in ("retarget", "link_to_file"):
                    first.symlink_to("first")
                else:
                    first.write_bytes(b"first")
                (dirty / "b").write_bytes(b"other")
                copyfile = shutil.copyfile

                def change_first(source, destination, **kwargs):
                    if source == dirty / "b":
                        if not first.is_symlink():
                            self.assertEqual((destination.parent / first.name).read_bytes(), b"first")
                        if change == "rewrite":
                            before = first.stat()
                            first.write_bytes(b"later")
                            os.utime(first, ns=(before.st_atime_ns, before.st_mtime_ns))
                        else:
                            replacement = Path(tmpdir) / "replacement"
                            if change in ("file_to_link", "retarget"):
                                replacement.symlink_to("later")
                            else:
                                replacement.write_bytes(b"late contents" if change == "replace" else b"later")
                            replacement.replace(first)
                    return copyfile(source, destination, **kwargs)

                with mock.patch.object(shutil, "copyfile", side_effect=change_first):
                    error = self._assert_archive_failure_isolated(config, dirty, clean, previous)
                self.assertIn("untracked", error)
                if change in ("file_to_link", "retarget"):
                    self.assertEqual(os.readlink(first), "later")
                else:
                    self.assertEqual(first.read_bytes(), b"late contents" if change == "replace" else b"later")
                self.assertEqual((dirty / "b").read_bytes(), b"other")

    def test_damaged_or_missing_archive_copy_prevents_removal(self) -> None:
        for damage in ("overwrite", "unlink"):
            with self.subTest(damage=damage), tempfile.TemporaryDirectory() as tmpdir:
                config, dirty, clean, previous = self._archive_tick_fixture(Path(tmpdir))
                (dirty / "a").write_bytes(b"local")
                copy2 = shutil.copy2

                def damage_copy(source, destination):
                    result = copy2(source, destination)
                    if damage == "overwrite":
                        destination.write_bytes(b"wrong")
                    else:
                        destination.unlink()
                    return result

                with mock.patch.object(shutil, "copy2", side_effect=damage_copy):
                    self._assert_archive_failure_isolated(config, dirty, clean, previous)
                self.assertEqual((dirty / "a").read_bytes(), b"local")

    @unittest.skipUnless(os.name == "posix", "requires symbolic links")
    def test_symlink_target_must_survive_in_saved_manifest(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            config, dirty, clean, previous = self._archive_tick_fixture(Path(tmpdir))
            (dirty / "link").symlink_to("first")
            write_text = Path.write_text

            def corrupt_target(path, data, **kwargs):
                if path.name == "manifest.json":
                    data = data.replace('"target": "first"', '"target": "wrong"')
                return write_text(path, data, **kwargs)

            with mock.patch.object(Path, "write_text", corrupt_target):
                error = self._assert_archive_failure_isolated(config, dirty, clean, previous)
            self.assertIn("manifest.json", error)
            self.assertEqual(os.readlink(dirty / "link"), "first")

    @unittest.skipUnless(os.name == "posix", "requires symbolic links")
    def test_archive_root_loop_does_not_stop_dispatch_or_prune_prior_archive(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            config, dirty, clean, previous = self._archive_tick_fixture(Path(tmpdir))
            (dirty / "a").write_bytes(b"local")
            loop = Path(tmpdir) / "loop"
            loop.symlink_to("loop")
            settings = config["supervisor"]["worker_workspace_cleanup"]
            settings.update(archive_root=str(loop), archive_max_total_bytes=1)
            with self.subTest(operation="cleanup"):
                error = self._assert_archive_failure_isolated(config, dirty, clean, previous)
                self.assertIn("archive root unavailable", error)
            with self.subTest(operation="prune"):
                policy = worktree_maintenance.worktree_cleanup_settings(config)
                self.assertEqual(worktree_maintenance._prune_worktree_archive(policy),
                                 {"removed": 0, "freed_bytes": 0})
            self.assertEqual((dirty / "a").read_bytes(), b"local")
            self.assertEqual((previous / "files" / "a").read_bytes(), b"prior")
            self.assertEqual(os.readlink(loop), "loop")

    @unittest.skipUnless(os.name == "posix", "requires symbolic links")
    def test_archive_root_cannot_normalize_a_loop_away_and_prune_its_parent(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            config, dirty, clean, previous = self._archive_tick_fixture(Path(tmpdir))
            (dirty / "a").write_bytes(b"local")
            unrelated = Path(tmpdir) / "unrelated"
            old = unrelated / "old"
            old.mkdir(parents=True)
            (old / "data").write_bytes(b"keep")
            os.utime(old, (1, 1))
            loop = unrelated / "loop"
            loop.symlink_to("loop")
            settings = config["supervisor"]["worker_workspace_cleanup"]
            settings["archive_root"] = str(loop / "..")
            with self.subTest(operation="cleanup"):
                self._assert_archive_failure_isolated(config, dirty, clean, previous)
            with self.subTest(operation="prune"):
                policy = worktree_maintenance.worktree_cleanup_settings(config)
                self.assertEqual(worktree_maintenance._prune_worktree_archive(policy),
                                 {"removed": 0, "freed_bytes": 0})
                self.assertEqual((old / "data").read_bytes(), b"keep")
                self.assertEqual(set(unrelated.iterdir()), {old, loop})

    @unittest.skipUnless(os.name == "posix", "requires symbolic links")
    def test_valid_archive_root_symlink_supports_cleanup_and_pruning(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            config, dirty, clean, previous = self._archive_tick_fixture(Path(tmpdir))
            (dirty / "a").write_bytes(b"local")
            link = Path(tmpdir) / "link"
            link.symlink_to(previous.parent)
            settings = config["supervisor"]["worker_workspace_cleanup"]
            settings["archive_root"] = str(link)
            result = self._run_archive_tick(config)
            self.assertEqual((result["failed"], result["removed"], result["archived"]), (0, 2, 1), result)
            self.assertFalse(dirty.exists())
            self.assertFalse(clean.exists())
            current, = set(previous.parent.iterdir()) - {previous}
            expired = link / "expired"
            expired.mkdir()
            (expired / "payload").write_bytes(b"old")
            os.utime(expired, (1, 1))
            policy = worktree_maintenance.worktree_cleanup_settings(config)
            self.assertEqual(worktree_maintenance._prune_worktree_archive(policy),
                             {"removed": 1, "freed_bytes": 3})
            self.assertFalse(expired.exists())
            self.assertEqual((current / "files" / "a").read_bytes(), b"local")
            self.assertEqual((previous / "files" / "a").read_bytes(), b"prior")

    @unittest.skipUnless(os.name == "posix", "requires symbolic links")
    def test_symlink_loop_in_staged_file_parent_does_not_stop_dispatch(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            config, dirty, clean, previous = self._archive_tick_fixture(Path(tmpdir))
            parent = dirty / "中文"
            parent.mkdir()
            (parent / "file").write_bytes(b"index")
            _git(dirty, "add", "中文/file")
            (parent / "file").unlink()
            parent.rmdir()
            parent.symlink_to("中文")

            error = self._assert_archive_failure_isolated(config, dirty, clean, previous)
            self.assertIn("archive:", error)
            self.assertIn("中文", error)
            self.assertEqual(os.readlink(parent), "中文")
            self.assertEqual(_git(dirty, "show", ":中文/file").stdout, "index")

    def test_failed_archive_retries_keep_only_the_previous_complete_archive(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            dirty = root / "dirty"
            _git(root, "worktree", "add", "--detach", str(dirty), "dev")
            archive_root = Path(tmpdir) / "archive"
            settings = {"archive_root": str(archive_root), "remove_dirty_worktrees": True}
            (dirty / "scratch").write_bytes(b"previous")
            previous, warnings = worktree_maintenance._archive_dirty_worktree(dirty, settings)
            self.assertEqual(warnings, [])
            self.assertIsNotNone(previous)
            (dirty / "scratch").write_bytes(b"local-only")
            run = subprocess.run

            def fail_git_command(*args, skip=0, partial=None):
                def run_git(command, **kwargs):
                    nonlocal skip
                    if command == ["git", *args]:
                        if skip:
                            skip -= 1
                            return run(command, **kwargs)
                        if partial is not None:
                            return subprocess.CompletedProcess(command, 0, *partial)
                        if kwargs.get("check"):
                            raise subprocess.CalledProcessError(1, command)
                        return subprocess.CompletedProcess(command, 1, "", "failed")
                    return run(command, **kwargs)

                return mock.patch.object(subprocess, "run", side_effect=run_git)

            untracked = ("ls-files", "--others", "--exclude-standard", "-z")
            staged = ("diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z")
            for error, failure in (
                ("git-diff-cached.patch", fail_git_command("diff", "--cached", "--binary", "--full-index")),
                ("--name-only", fail_git_command("diff", "--name-only", "-z")),
                ("--raw", fail_git_command(*staged, skip=1)),
                ("copy failed", mock.patch.object(
                    worktree_maintenance.shutil, "copy2", side_effect=OSError("copy failed"),
                )),
                ("manifest failed", mock.patch.object(Path, "write_text", side_effect=OSError("manifest failed"))),
                ("encode", mock.patch.object(Path, "write_text", side_effect=UnicodeError("encode failed"))),
                ("ls-files", fail_git_command(*untracked, skip=1)),
                ("incomplete", fail_git_command(*untracked, skip=1, partial=(b"scratch", b""))),
                ("unreadable", fail_git_command(*untracked, skip=1, partial=(b"scratch\0", b"warning: unreadable"))),
                ("size unavailable", mock.patch.object(os.path, "getsize", side_effect=OSError("size unavailable"))),
            ):
                with self.subTest(error=error), failure:
                    outcome = worktree_maintenance._cleanup_registered_worktree(root, dirty, settings)
                    self.assertFalse(outcome["removed"])
                    self.assertIsNone(outcome["archived"])
                    self.assertIn(error, outcome["error"])
                    self.assertEqual((dirty / "scratch").read_bytes(), b"local-only")
                    self.assertEqual(list(archive_root.iterdir()), [previous])
                    self.assertEqual((previous / "files" / "scratch").read_bytes(), b"previous")

    def test_archive_name_collision_preserves_the_existing_directory(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            settings = {"archive_root": str(Path(tmpdir) / "archive")}
            with mock.patch.object(worktree_maintenance, "datetime") as clock, \
                    mock.patch.object(worktree_maintenance.time, "time_ns", return_value=42):
                clock.now.return_value.strftime.return_value = "20261213T000000Z"
                (root / "scratch").write_bytes(b"original")
                previous, warnings = worktree_maintenance._archive_dirty_worktree(root, settings)
                self.assertEqual(warnings, [])
                self.assertIsNotNone(previous)
                (root / "scratch").write_bytes(b"retry")
                archive, warnings = worktree_maintenance._archive_dirty_worktree(root, settings)
            self.assertIsNone(archive)
            self.assertIn("archive directory unavailable", warnings[0])
            self.assertEqual((previous / "files" / "scratch").read_bytes(), b"original")
            self.assertEqual((root / "scratch").read_bytes(), b"retry")

    @unittest.skipUnless(os.name == "posix", "requires byte-valued symlink targets")
    def test_manifest_roundtrips_byte_valued_symlink_target(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            dirty = root / "dirty"
            _git(root, "worktree", "add", "--detach", str(dirty), "dev")
            os.symlink(b"target-\xff", dirty / "link")
            archive_root = Path(tmpdir) / "archive"
            outcome = worktree_maintenance._cleanup_registered_worktree(
                root, dirty, {"archive_root": str(archive_root)},
            )
            self.assertTrue(outcome["removed"], outcome)
            manifest = json.loads((Path(outcome["archived"]) / "manifest.json").read_text())
            link, = manifest["copied_files"]
            self.assertEqual((link["path"], link["kind"]), ("link", "symlink"))
            self.assertEqual(os.fsencode(link["target"]), b"target-\xff")
            restored = root / link["path"]
            restored.symlink_to(link["target"])
            self.assertEqual(os.readlink(os.fsencode(restored)), b"target-\xff")

    def test_release_skips_worktree_whose_add_is_still_in_progress(self) -> None:
        """A live `git worktree add` holds `initializing`; do not race it."""
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            archive_root = Path(tmpdir) / "archive"
            root.mkdir()
            self._init_repo(root)
            locked = root / ".artifacts/worktrees/auto/claude-initializing"
            _git(root, "worktree", "add", "--detach", str(locked), "dev")
            _git(root, "worktree", "lock", "--reason", "initializing", str(locked))
            (locked / "scratch.txt").write_text("unfinished\n", encoding="utf-8")

            result = worktree_maintenance.release_inactive_worker_worktrees(
                self._repo_config(root),
                {"workers": {}},
                {"archive_root": str(archive_root)},
            )

            self.assertEqual(result["removed"], 0)
            self.assertEqual(result["archived"], 0)
            self.assertEqual(result["skipped"], 1)
            self.assertEqual(result["unlocked"], 0)
            self.assertTrue(locked.exists())
            self.assertFalse(archive_root.exists())
            self.assertIn("initializing", " ".join(result["warnings"]))

    def test_release_reclaims_worktree_stranded_by_an_interrupted_add(self) -> None:
        """The leak this used to assert as correct behaviour.

        `git worktree add` sets `locked: initializing` and clears it when the
        add finishes. A supervisor SIGKILLed mid-add never clears it, and the
        old unconditional skip meant the worktree was pinned forever: 21 of
        them held 13 GB, the oldest stranded since 2026-08-05, while the disk
        guard reported `{"checked": 23, "removed": 0, "skipped": 23}`.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            archive_root = Path(tmpdir) / "archive"
            root.mkdir()
            self._init_repo(root)
            stranded = root / ".artifacts/worktrees/auto/claude-stranded"
            _git(root, "worktree", "add", "--detach", str(stranded), "dev")
            _git(root, "worktree", "lock", "--reason", "initializing", str(stranded))
            self._age_the_lock(root, stranded, seconds=48 * 3600)

            result = worktree_maintenance.release_inactive_worker_worktrees(
                self._repo_config(root),
                {"workers": {}},
                {"archive_root": str(archive_root)},
            )

            self.assertEqual(result["unlocked"], 1)
            self.assertEqual(result["removed"], 1)
            self.assertFalse(stranded.exists())
            self.assertIn("dead initializing lock", " ".join(result["warnings"]))

    def test_release_respects_a_deliberate_lock_however_old(self) -> None:
        """Only git's own transient reason expires; `lock --reason` means hands off."""
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            archive_root = Path(tmpdir) / "archive"
            root.mkdir()
            self._init_repo(root)
            held = root / ".artifacts/worktrees/auto/claude-held"
            _git(root, "worktree", "add", "--detach", str(held), "dev")
            _git(root, "worktree", "lock", "--reason", "keeping for postmortem", str(held))
            self._age_the_lock(root, held, seconds=90 * 24 * 3600)

            result = worktree_maintenance.release_inactive_worker_worktrees(
                self._repo_config(root),
                {"workers": {}},
                {"archive_root": str(archive_root)},
            )

            self.assertEqual(result["unlocked"], 0)
            self.assertEqual(result["removed"], 0)
            self.assertEqual(result["skipped"], 1)
            self.assertTrue(held.exists())

    def test_inactive_worktree_cleanup_is_throttled_between_ticks(self) -> None:
        state: dict = {}
        result = {
            "checked": 1,
            "removed": 0,
            "skipped": 1,
            "failed": 0,
            "archived": 0,
            "errors": [],
        }
        config = {
            "supervisor": {
                "worker_workspace_cleanup": {"release_interval_seconds": 60}
            }
        }

        with mock.patch.object(
            worktree_maintenance, "release_inactive_worker_worktrees", return_value=result
        ) as release:
            self.assertTrue(supervisor.cleanup_inactive_worker_worktrees(config, state))
            self.assertFalse(supervisor.cleanup_inactive_worker_worktrees(config, state))

        release.assert_called_once()
        self.assertEqual(
            state["maintenance"]["worker_workspace_cleanup"]["last_result"],
            result,
        )


def _claim_filename() -> str:
    """The claim file's name, tolerating a build that has no such concept.

    Written this way so the guard fails on the *behaviour* against a parent
    commit -- the tree gets reclaimed -- rather than erroring on a missing
    attribute, which would prove only that the constant is new.
    """
    return getattr(worktree_maintenance, "SESSION_CLAIM_FILENAME", ".orchestrator-session")


class ReclaimCoversEveryWorktreeTests(unittest.TestCase):
    """Reclamation asks which worktrees are load-bearing, not where they live.

    Scoping it to .artifacts/worktrees/auto meant that of 86 registered
    worktrees exactly one was in scope. Workers create review and verification
    trees wherever they are standing -- .artifacts/worktrees/review/,
    .artifacts/review-tmp/, /tmp/<task>-review -- and none of those could ever
    be reclaimed. Enumerating more paths would only move the boundary; the next
    ad-hoc location escapes it again.
    """

    def _repo_config(self, root: Path) -> dict:
        (root / "ai-status.json").write_text('{"tasks":[]}\n', encoding="utf-8")
        return {
            "paths": {
                "status_file": str(root / "ai-status.json"),
                "activity_log": str(root / "ai-activity-log.jsonl"),
                "state_file": str(root / ".orchestrator/state.json"),
            },
            "branch_strategy": {"worker_worktrees": {"enabled": True}},
        }

    def _init_repo(self, root: Path) -> None:
        _git(root, "init", "--quiet", "--initial-branch=dev")
        _git(root, "config", "user.email", "t@example.com")
        _git(root, "config", "user.name", "t")
        (root / "seed.txt").write_text("seed\n", encoding="utf-8")
        _git(root, "add", "seed.txt")
        _git(root, "commit", "--quiet", "-m", "seed")

    def test_a_worktree_outside_the_managed_directory_is_reclaimed(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            # The shape workers actually produce: a review tree beside the
            # managed directory rather than inside it.
            stray = root / ".artifacts" / "worktrees" / "review" / "task-verify"
            _git(root, "worktree", "add", "--detach", str(stray), "dev")

            result = worktree_maintenance.release_inactive_worker_worktrees(
                self._repo_config(root), {"workers": {}},
                {"archive_root": str(Path(tmpdir) / "archive")},
            )

            self.assertEqual(result["removed"], 1, "a worktree outside auto/ was left forever")
            self.assertFalse(stray.exists())

    def test_a_worktree_a_session_claimed_is_never_reclaimed(self) -> None:
        """A session standing in a tree is load-bearing too.

        Only dispatched workers register a workspace, so an interactive
        session's tree was reclaimed out from under it -- which left the
        canonical checkout as the only place such a session could safely work,
        and that is how four sessions came to share one working tree and move
        each other's HEAD.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            session = root / ".artifacts" / "worktrees" / "session-chatbox"
            _git(root, "worktree", "add", "--detach", str(session), "dev")
            (session / _claim_filename()).write_text(
                "chatbox\n", encoding="utf-8"
            )

            result = worktree_maintenance.release_inactive_worker_worktrees(
                self._repo_config(root), {"workers": {}},
                {"archive_root": str(Path(tmpdir) / "archive")},
            )

            self.assertTrue(session.exists(), "reclamation removed a session's working tree")
            self.assertEqual(result["removed"], 0)

    def test_releasing_the_claim_returns_the_worktree_to_the_sweep(self) -> None:
        """The claim is a file, so giving the tree back needs no bookkeeping."""
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            session = root / ".artifacts" / "worktrees" / "session-done"
            _git(root, "worktree", "add", "--detach", str(session), "dev")
            claim = session / _claim_filename()
            claim.write_text("done\n", encoding="utf-8")
            claim.unlink()

            result = worktree_maintenance.release_inactive_worker_worktrees(
                self._repo_config(root), {"workers": {}},
                {"archive_root": str(Path(tmpdir) / "archive")},
            )

            self.assertEqual(result["removed"], 1)
            self.assertFalse(session.exists())

    def test_a_release_snapshot_is_never_reclaimed(self) -> None:
        """The supervisor executes from one of these."""
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            release = root / ".artifacts" / "releases" / "orchestrator-abc123"
            _git(root, "worktree", "add", "--detach", str(release), "dev")

            result = worktree_maintenance.release_inactive_worker_worktrees(
                self._repo_config(root), {"workers": {}},
                {"archive_root": str(Path(tmpdir) / "archive")},
            )

            self.assertTrue(release.exists(), "reclamation removed the running release")
            self.assertEqual(result["removed"], 0)

    def test_the_canonical_checkout_is_never_reclaimed(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)

            worktree_maintenance.release_inactive_worker_worktrees(
                self._repo_config(root), {"workers": {}},
                {"archive_root": str(Path(tmpdir) / "archive")},
            )

            self.assertTrue((root / "seed.txt").exists())

    def test_an_active_workers_tree_is_never_reclaimed_wherever_it_sits(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            live = root / ".artifacts" / "review-tmp" / "in-use"
            _git(root, "worktree", "add", "--detach", str(live), "dev")
            state = {"workers": {"r1": {"status": "running", "workspace_root": str(live.resolve())}}}

            result = worktree_maintenance.release_inactive_worker_worktrees(
                self._repo_config(root), state,
                {"archive_root": str(Path(tmpdir) / "archive")},
            )

            self.assertTrue(live.exists(), "reclamation removed a tree a worker is using")
            self.assertEqual(result["removed"], 0)


class CanonicalLinksKeepWorktreesTests(unittest.TestCase):
    """A worktree the canonical node_modules still links through is not removed.

    On 2026-12-24 an install in one worktree repointed the canonical packages
    into it. The sweep then removed the worktree, and vitest and tsc stopped
    resolving for every worker that used the canonical install.
    """

    def _repo(self, tmpdir: str) -> tuple[Path, dict, Path, Path]:
        root = Path(tmpdir).resolve() / "repo"
        root.mkdir()
        _git(root, "init", "--quiet", "--initial-branch=dev")
        _git(root, "config", "user.email", "t@example.com")
        _git(root, "config", "user.name", "t")
        (root / ".gitignore").write_text("node_modules\n.artifacts\nai-*\n", encoding="utf-8")
        for package in ("apps/web", "packages/lib"):
            (root / package).mkdir(parents=True)
            (root / package / "package.json").write_text("{}\n", encoding="utf-8")
        _git(root, "add", ".")
        _git(root, "commit", "--quiet", "-m", "seed")
        store = root / "node_modules/.pnpm"
        for package in ("tool", "lib"):
            (store / package).mkdir(parents=True)
        (root / "node_modules/tool").symlink_to(".pnpm/tool")
        for package in ("apps/web", "packages/lib"):
            (root / package / "node_modules/@scope").mkdir(parents=True)
            (root / package / "node_modules/@scope/lib").symlink_to(store / "lib")
        # Sorted before and after "linked", so a stopped sweep would show.
        for name in ("a-idle", "linked", "z-idle"):
            _git(root, "worktree", "add", "--quiet", "--detach", str(root / ".artifacts/worktrees/auto" / name), "dev")
        config = {
            "paths": {
                "status_file": str(root / "ai-status.json"),
                "activity_log": str(root / "ai-activity-log.jsonl"),
            },
            "branch_strategy": {"worker_worktrees": {"enabled": True}},
            "supervisor": {
                "worker_workspace_cleanup": {
                    "archive_root": str(root.parent / "archive"), "worktree_retention_days": 0,
                },
            },
        }
        return root, config, store, root / ".artifacts/worktrees/auto/linked"

    @staticmethod
    def _relink(link: Path, target: Path) -> None:
        if link.is_symlink():
            link.unlink()
        elif link.exists():
            shutil.rmtree(link)
        link.symlink_to(os.path.relpath(target, link.parent))

    def test_a_worktree_canonical_links_pass_through_is_kept_and_the_rest_removed(self) -> None:
        def through_its_own_link(root: Path, store: Path, linked: Path) -> None:
            # The real shape: the worktree's node_modules led back to the
            # canonical one, so these links still end inside the canonical store.
            (linked / "node_modules").symlink_to(root / "node_modules")
            self._relink(root / "node_modules/tool", linked / "node_modules/.pnpm/tool")
            self.assertEqual((root / "node_modules/tool").resolve(), store / "tool")

        def loop_through_it(root: Path, store: Path, linked: Path) -> None:
            self._relink(root / "node_modules/tool", linked / "node_modules")
            (linked / "node_modules").symlink_to("node_modules")

        cases = {
            "root package": ("node_modules/tool", "node_modules/.pnpm/tool"),
            "scoped app package": ("apps/web/node_modules/@scope/lib", "node_modules/.pnpm/lib"),
            "workspace package": ("packages/lib/node_modules/@scope/lib", "packages/lib"),
            "whole node_modules": ("apps/web/node_modules", "apps/web/node_modules"),
            "through its own link": through_its_own_link,
            "loop": loop_through_it,
        }
        sweeps = {
            "release": lambda config: worktree_maintenance.release_inactive_worker_worktrees(config, {}),
            "prune": lambda config: worktree_maintenance.prune_stale_worker_worktrees(config, {}, None),
        }
        for (name, case), (sweep_name, sweep) in product(cases.items(), sweeps.items()):
            with self.subTest(link=name, sweep=sweep_name), tempfile.TemporaryDirectory() as tmpdir:
                root, config, store, linked = self._repo(tmpdir)
                if callable(case):
                    case(root, store, linked)
                else:
                    link, target = case
                    # Dead or alive: nothing exists at some of these targets.
                    self._relink(root / link, linked / target)

                result = sweep(config)

                self.assertEqual(sorted(path.name for path in linked.parent.iterdir()), ["linked"], result)
                self.assertEqual((result["removed"], result["skipped"], result["failed"]), (2, 1, 0), result)
                self.assertEqual(list(result["kept_for_canonical_links"]), [str(linked)])

    def test_kept_worktree_is_reported_once_never_archived_and_released_after_repair(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root, config, store, linked = self._repo(tmpdir)
            (linked / "work.txt").write_text("uncommitted\n", encoding="utf-8")
            self._relink(root / "node_modules/tool", linked / "node_modules/.pnpm/tool")
            state: dict = {}

            def sweep() -> list[dict]:
                state.get("maintenance", {}).get("worker_workspace_cleanup", {}).pop("last_attempt_at", None)
                self.assertTrue(worktree_maintenance.cleanup_inactive_worker_worktrees(config, state))
                log = root / "ai-activity-log.jsonl"
                records = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
                return [record for record in records if record["type"] == "worker_workspace_kept_for_canonical_links"]

            sweep()
            kept = sweep()

            self.assertEqual(len(kept), 1, "expected one report for both sweeps")
            self.assertEqual(kept[0]["workspace"], str(linked))
            self.assertIn("node_modules/tool", kept[0]["message"])
            self.assertEqual((linked / "work.txt").read_text(encoding="utf-8"), "uncommitted\n")
            self.assertFalse((root.parent / "archive").exists(), "each sweep would add another archive")

            self._relink(root / "node_modules/tool", store / "tool")
            sweep()

            self.assertFalse(linked.exists())
            self.assertNotIn("kept_for_canonical_links", state["maintenance"]["worker_workspace_cleanup"]["last_result"])

    def test_direct_cleanup_applies_the_same_check(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root, config, _, linked = self._repo(tmpdir)
            self._relink(root / "node_modules/tool", linked / "node_modules/.pnpm/tool")
            settings = worktree_maintenance.worktree_cleanup_settings(config)

            result = worktree_maintenance._cleanup_registered_worktree(root, linked, settings)

            self.assertFalse(result["removed"])
            self.assertIn("node_modules/tool", result["warning"])
            self.assertTrue(linked.exists())

    def test_worktrees_that_only_link_to_the_canonical_checkout_are_still_removed(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root, config, store, linked = self._repo(tmpdir)
            (linked / "node_modules").mkdir()
            (linked / "node_modules/tool").symlink_to(store / "tool")
            (linked.parent / "a-idle/node_modules").symlink_to(root / "node_modules")
            # Shares the prefix of a worktree's name, but is not inside it.
            self._relink(root / "node_modules/tool", linked.parent / "linked-gone/node_modules/.pnpm/tool")

            result = worktree_maintenance.release_inactive_worker_worktrees(config, {})

            self.assertEqual(result["removed"], 3, result)
            self.assertTrue((store / "tool").is_dir())
