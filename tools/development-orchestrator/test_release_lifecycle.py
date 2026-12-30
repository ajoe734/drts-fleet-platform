import argparse
import contextlib
import errno
import fcntl
import importlib.util
import io
import json
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "tools" / "development-orchestrator" / "bin" / "release-lifecycle.py"

# For the cases that have to happen between two steps of one run.
_spec = importlib.util.spec_from_file_location("release_lifecycle", SCRIPT)
lifecycle = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(lifecycle)


class ReleaseLifecycleTests(unittest.TestCase):
    def run_script(self, artifact_root: Path, *args: str) -> subprocess.CompletedProcess:
        return subprocess.run([str(SCRIPT), "--repo-root", str(ROOT), "--artifact-root", str(artifact_root), *args], capture_output=True, text=True, check=False)

    def test_bare_activate_moves_the_pointer_systemd_reads(self) -> None:
        """The default has to be the pointer that decides what runs.

        `activate` used to take --pointer-name defaulting to `current`, so the
        bare command printed a manifest naming the new release and exited 0
        while systemd -- which reads `active` -- stayed on the old code. A
        deploy could be reported complete without changing anything running.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "releases" / "orchestrator-one").mkdir(parents=True)
            result = self.run_script(root, "activate", "--skip-verify", "orchestrator-one")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((root / "releases" / "active").resolve().name, "orchestrator-one")
            self.assertFalse((root / "releases" / "current").exists())
            self.assertEqual(json.loads((root / "orchestrator-release.json").read_text())["active"], "orchestrator-one")
            self.assertEqual(json.loads(result.stdout)["active"], "orchestrator-one")

    def test_pointer_name_option_is_gone(self) -> None:
        """A second selector cannot come back by way of the old flag."""
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            (root / "releases" / "orchestrator-one").mkdir(parents=True)
            result = self.run_script(root, "activate", "--skip-verify", "--pointer-name", "current", "orchestrator-one")
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("--pointer-name", result.stderr)
            self.assertFalse((root / "releases" / "current").exists())
            self.assertFalse((root / "releases" / "active").exists())

    def test_prune_protects_whatever_a_live_pointer_resolves_to(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            for name in ("orchestrator-old", "orchestrator-live"):
                (root / "releases" / name).mkdir(parents=True)
            activated = self.run_script(root, "activate", "--skip-verify", "orchestrator-live")
            self.assertEqual(activated.returncode, 0, activated.stderr)

            result = self.run_script(root, "--keep", "1", "prune")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("orchestrator-live", json.loads(result.stdout)["protected"])

    def test_prune_defaults_to_dry_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            for name in ("orchestrator-old", "orchestrator-new"):
                (root / "releases" / name).mkdir(parents=True)
            self.run_script(root, "activate", "--skip-verify", "orchestrator-new")
            result = self.run_script(root, "--keep", "1", "prune")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue((root / "releases" / "orchestrator-old").exists())
            self.assertEqual(json.loads(result.stdout)["mode"], "dry_run")

    def test_registered_worktree_is_reported_as_safe_removal_candidate(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir) / "repo"
            subprocess.run(["git", "init", "-q", str(repo)], check=True)
            (repo / "README").write_text("release test\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "README"], check=True)
            subprocess.run(["git", "-C", str(repo), "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "initial"], check=True)
            artifact_root = repo / ".artifacts"
            release = artifact_root / "releases" / "orchestrator-old"
            active_release = artifact_root / "releases" / "orchestrator-new"
            release.parent.mkdir(parents=True)
            subprocess.run(["git", "-C", str(repo), "worktree", "add", "--detach", str(release), "HEAD"], check=True)
            subprocess.run(["git", "-C", str(repo), "worktree", "add", "--detach", str(active_release), "HEAD"], check=True)
            old_timestamp = release.stat().st_mtime - 2 * 86400
            os.utime(release, (old_timestamp, old_timestamp))
            subprocess.run([str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root), "activate", "--skip-verify", "orchestrator-new"], check=True)
            result = subprocess.run([str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root), "--keep", "1", "prune"], capture_output=True, text=True, check=False)
            self.assertEqual(result.returncode, 0, result.stderr)
            entry = next(item for item in json.loads(result.stdout)["releases"] if item["release"] == "orchestrator-old")
            self.assertTrue(entry["eligible"])
            self.assertEqual(entry["cleanup_action"], "git_worktree_remove")

    def _repo_with_old_releases(self, tmpdir: str, locks: dict[str, str | None]) -> tuple[Path, Path]:
        """One live release plus old ones; a lock of None means not locked."""
        repo = Path(tmpdir) / "repo"
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        (repo / "README").write_text("release test\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "README"], check=True)
        subprocess.run(["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.invalid",
                        "commit", "-qm", "initial"], check=True)
        artifact_root = repo / ".artifacts"
        releases = artifact_root / "releases"
        releases.mkdir(parents=True)
        for age, (name, reason) in enumerate({"orchestrator-live": None, **locks}.items()):
            lock = [] if reason is None else ["--lock", "--reason", reason] if reason else ["--lock"]
            subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach", *lock,
                            str(releases / name), "HEAD"], check=True)
            stamp = (releases / name).stat().st_mtime - age * 2 * 86400
            os.utime(releases / name, (stamp, stamp))
        activated = subprocess.run([str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root),
                                    "activate", "--skip-verify", "orchestrator-live"],
                                   capture_output=True, text=True, check=False)
        self.assertEqual(activated.returncode, 0, activated.stderr)
        return repo, artifact_root

    def _prune(self, repo: Path, artifact_root: Path) -> tuple[subprocess.CompletedProcess, dict[str, dict]]:
        result = subprocess.run([str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root),
                                 "--keep", "1", "--apply", "prune"], capture_output=True, text=True, check=False)
        return result, {item["release"]: item for item in json.loads(result.stdout)["releases"]}

    def test_prune_removes_releases_locked_when_they_were_prepared(self) -> None:
        """Every reviewed release is created locked, so none was ever removed.

        `git worktree remove` refuses a locked tree. The first one ended the
        pass, and 31 releases, 4.4 GB, sat behind it on 2026-12-30.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, {"orchestrator-a": "Reviewed tooling release", "orchestrator-b": "", "orchestrator-c": None})
            result, entries = self._prune(repo, artifact_root)

            self.assertEqual(result.returncode, 0, result.stderr)
            for name in ("orchestrator-a", "orchestrator-b", "orchestrator-c"):
                self.assertTrue(entries[name]["removed"], name)
                self.assertFalse((artifact_root / "releases" / name).exists(), name)
            self.assertTrue((artifact_root / "releases" / "orchestrator-live").is_dir())

    def test_prune_keeps_a_release_someone_locked_on_purpose(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, {"orchestrator-held": "preserve until operator decides", "orchestrator-old": None})
            result, entries = self._prune(repo, artifact_root)

            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(entries["orchestrator-held"]["reason"], "held_by_lock")
            self.assertTrue((artifact_root / "releases" / "orchestrator-held").is_dir())
            self.assertFalse((artifact_root / "releases" / "orchestrator-old").exists())

    def test_prune_keeps_a_release_a_process_still_runs_from(self) -> None:
        """Unlocking alone would have deleted the tree under the live dashboard."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, {"orchestrator-served": "Reviewed tooling release"})
            served = artifact_root / "releases" / "orchestrator-served"
            process = subprocess.Popen(["sleep", "60"], cwd=served)
            try:
                result, entries = self._prune(repo, artifact_root)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(entries["orchestrator-served"]["reason"], "in_use")
                self.assertTrue(served.is_dir())
            finally:
                process.kill()
                process.wait()

            _, entries = self._prune(repo, artifact_root)
            self.assertTrue(entries["orchestrator-served"]["removed"])

    def test_prune_keeps_the_release_a_process_was_started_from_through_the_pointer(self) -> None:
        """How systemd starts the supervisor: `active` in argv, cwd elsewhere.

        Nothing in /proc names the release then, and three activations without
        a restart used to be enough to delete it under the running process.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            old = [f"orchestrator-{letter}" for letter in "abcd"]
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(old, "Reviewed tooling release"))
            releases = artifact_root.resolve() / "releases"

            def activate(name: str) -> None:
                subprocess.run([str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root),
                                "activate", "--skip-verify", name], capture_output=True, text=True, check=True)

            activate("orchestrator-a")
            process = subprocess.Popen(["tail", "-f", str(releases / "active" / "README")], cwd=repo,
                                       stdout=subprocess.DEVNULL)
            try:
                for name in (*old[1:], "orchestrator-live"):
                    activate(name)
                # Put hours between the later activations, as in real use: only
                # the release the process started from is kept, not each one since.
                audit_log = artifact_root / ".orchestrator" / "release-lifecycle.jsonl"
                entries = [json.loads(line) for line in audit_log.read_text(encoding="utf-8").splitlines()]
                for hours, entry in enumerate(entries[2:], start=1):
                    entry["ts"] = (datetime.fromisoformat(entry["ts"]) + timedelta(hours=hours)).isoformat()
                audit_log.write_text("".join(json.dumps(entry) + "\n" for entry in entries), encoding="utf-8")

                result, entries = self._prune(repo, artifact_root)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(entries["orchestrator-a"]["reason"], "in_use")
                self.assertTrue((releases / "orchestrator-a").is_dir())
                self.assertTrue(entries["orchestrator-b"]["removed"])
            finally:
                process.kill()
                process.wait()

            _, entries = self._prune(repo, artifact_root)
            self.assertTrue(entries["orchestrator-a"]["removed"])

    @unittest.skipIf(os.geteuid() == 0, "root can delete from a read-only directory")
    def test_a_lock_that_cannot_be_put_back_is_reported(self) -> None:
        """Git forgets a worktree even when it could not delete all of it."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, {"orchestrator-stuck": "Reviewed tooling release", "orchestrator-old": None})
            stuck = artifact_root / "releases" / "orchestrator-stuck"
            stuck.chmod(0o555)
            try:
                result, entries = self._prune(repo, artifact_root)
            finally:
                stuck.chmod(0o755)

            self.assertEqual(result.returncode, 1)
            self.assertFalse(entries["orchestrator-stuck"]["removed"])
            self.assertTrue(entries["orchestrator-old"]["removed"])
            listed = subprocess.run(["git", "-C", str(repo), "worktree", "list", "--porcelain"],
                                    capture_output=True, text=True, check=True).stdout
            self.assertTrue("lock not restored" in entries["orchestrator-stuck"]["error"]
                            or "locked Reviewed tooling release" in listed, entries["orchestrator-stuck"])

    def test_activation_does_not_select_a_release_removed_while_it_waited(self) -> None:
        """A prune holds the activation lock; its target can be gone afterwards."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-old": None})
            releases = artifact_root / "releases"
            with (releases / ".activation.lock").open("a+") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                activation = subprocess.Popen(
                    [str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root),
                     "activate", "--skip-verify", "orchestrator-old"],
                    stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
                # Printed after the first look at the release, before the lock.
                self.assertIn("skipping release verification", activation.stderr.readline())
                subprocess.run(["git", "-C", str(repo), "worktree", "remove", str(releases / "orchestrator-old")],
                               check=True)
            _, stderr = activation.communicate(timeout=60)

            self.assertNotEqual(activation.returncode, 0)
            self.assertIn("removed before it could be selected: orchestrator-old", stderr)
            self.assertEqual((releases / "active").resolve().name, "orchestrator-live")

    def test_one_release_that_cannot_be_removed_does_not_stop_the_rest(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, {"orchestrator-stuck": "Reviewed tooling release", "orchestrator-old": None})
            shim = Path(tmpdir) / "bin" / "git"
            shim.parent.mkdir()
            shim.write_text(
                "#!/bin/sh\ncase \"$*\" in *'worktree remove'*orchestrator-stuck) echo refused >&2; exit 128;; esac\n"
                f"exec {shutil.which('git')} \"$@\"\n", encoding="utf-8")
            shim.chmod(0o755)
            with mock.patch.dict(os.environ, {"PATH": f"{shim.parent}{os.pathsep}{os.environ['PATH']}"}):
                result, entries = self._prune(repo, artifact_root)

            self.assertEqual(result.returncode, 1)
            self.assertIn("orchestrator-stuck: refused", result.stderr)
            self.assertFalse(entries["orchestrator-stuck"]["removed"])
            self.assertTrue(entries["orchestrator-old"]["removed"])
            self.assertFalse((artifact_root / "releases" / "orchestrator-old").exists())
            listed = subprocess.run(["git", "-C", str(repo), "worktree", "list", "--porcelain"],
                                    capture_output=True, text=True, check=True).stdout
            self.assertIn("locked Reviewed tooling release", listed)

    def _activate(self, repo: Path, artifact_root: Path, name: str, *, recorded: bool = True) -> None:
        """Activate for real; `recorded=False` is an audit log that cannot be written."""
        args = self._in_process(repo, artifact_root, release=name, skip_verify=True)
        aside = args.audit_log.with_suffix(".aside")
        if not recorded:
            args.audit_log.rename(aside)
            args.audit_log.mkdir()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as warnings:
            self.assertEqual(lifecycle.activate(args), 0)
        self.assertEqual("could not write audit record" in warnings.getvalue(), not recorded)
        if not recorded:
            args.audit_log.rmdir()
            aside.rename(args.audit_log)

    def _start(self, command: list[str], **options) -> subprocess.Popen:
        process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **options)
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        return process

    def _locks(self, repo: Path) -> dict[str, str | None]:
        return {path.name: reason for path, reason in lifecycle.registered_worktrees(repo).items()}

    def _in_process(self, repo: Path, artifact_root: Path, **options) -> argparse.Namespace:
        artifact_root = artifact_root.resolve()
        return argparse.Namespace(**{
            "repo_root": repo.resolve(), "releases_dir": artifact_root / "releases",
            "manifest": artifact_root / "orchestrator-release.json",
            "audit_log": artifact_root / ".orchestrator" / "release-lifecycle.jsonl",
            "keep": 1, "min_age_hours": 24, "apply": True, **options})

    def _prune_in_process(self, args: argparse.Namespace) -> tuple[int, dict[str, dict]]:
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(io.StringIO()):
            code = lifecycle.prune(args)
        return code, {item["release"]: item for item in json.loads(printed.getvalue())["releases"]}

    def _git_shim(self, tmpdir: str, script: str):
        """A git on PATH that runs `script` first; `$GIT` there is the real one."""
        shim = Path(tmpdir) / "bin" / "git"
        shim.parent.mkdir()
        shim.write_text(f"#!/bin/sh\nGIT={shutil.which('git')}\n{script}\nexec \"$GIT\" \"$@\"\n", encoding="utf-8")
        shim.chmod(0o755)
        return mock.patch.dict(os.environ, {"PATH": f"{shim.parent}{os.pathsep}{os.environ['PATH']}"})

    def test_prune_keeps_what_an_incomplete_activation_record_cannot_rule_out(self) -> None:
        """The audit log may miss a move: activation goes on without it.

        A process started through the pointer then ran from a release the log
        never names for that time, and the next one named was kept instead.
        """
        # What happens before and after the process starts; "!" is not recorded.
        cases = {
            "every move recorded": (["a"], ["b", "c", "d", "live"], "a", True),
            "next move not recorded": (["a"], ["b!", "c", "d", "live"], "a", False),
            "away and back not recorded": (["a", "b!"], ["a!", "c", "d", "live"], "b", False),
            "no record left": (["a"], ["b", "c", "d", "live", None], "a", False),
        }
        for label, (before, after, running, complete) in cases.items():
            with self.subTest(label), tempfile.TemporaryDirectory() as tmpdir:
                repo, artifact_root = self._repo_with_old_releases(
                    tmpdir, {f"orchestrator-{letter}": "Reviewed tooling release" for letter in "abcd"})
                releases = artifact_root.resolve() / "releases"
                log = artifact_root / ".orchestrator" / "release-lifecycle.jsonl"

                def activate(steps: list[str | None]) -> None:
                    for step in steps:
                        if step is None:
                            log.unlink()
                            continue
                        self._activate(repo, artifact_root, f"orchestrator-{step.rstrip('!')}",
                                       recorded=not step.endswith("!"))

                activate(before)
                # Nothing open: a program closes its own source once it is loaded.
                process = self._start([sys.executable, "-c", "import time; time.sleep(300)", "active/README"], cwd=releases)
                activate(after)
                # Hours apart, so that closeness in time does not keep anything.
                if log.exists():
                    entries = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
                    for entry in entries[1:]:
                        hours = "abcd".find(entry["release"][-1]) % 5
                        entry["ts"] = (datetime.fromisoformat(entry["ts"]) + timedelta(hours=hours)).isoformat()
                    log.write_text("".join(json.dumps(entry) + "\n" for entry in entries), encoding="utf-8")

                result, entries = self._prune(repo, artifact_root)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(entries[f"orchestrator-{running}"]["reason"], "in_use")
                self.assertTrue((releases / f"orchestrator-{running}" / "README").is_file())
                self.assertEqual(entries["orchestrator-b"].get("removed", False), complete)

                process.kill()
                process.wait()
                result, _ = self._prune(repo, artifact_root)
                self.assertEqual(result.returncode, 0, result.stderr)
                left = {path.name for path in lifecycle.release_dirs(releases)}
                self.assertFalse(left & {"orchestrator-a", "orchestrator-b"})

    def test_an_unrecorded_start_does_not_keep_releases_made_later(self) -> None:
        """Or one old service would stop retention until somebody restarts it."""
        with tempfile.TemporaryDirectory() as tmpdir, mock.patch.object(lifecycle, "POINTER_START_SLACK", 0):
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-before": None})
            releases = artifact_root.resolve() / "releases"
            if not all(lifecycle.created_at(lifecycle.release_dirs(releases)).values()):
                self.skipTest("this filesystem does not record creation times")
            self._start(["tail", "-f", str(releases / "active" / "README")], cwd=repo)
            time.sleep(1.1)  # Creation times are whole seconds.
            later = releases / "orchestrator-later"
            subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach", "--lock", str(later), "HEAD"],
                           check=True)
            os.utime(later, (time.time() - 5 * 86400,) * 2)
            self._activate(repo, artifact_root, "orchestrator-live")
            (artifact_root / ".orchestrator" / "release-lifecycle.jsonl").unlink()

            _, entries = self._prune_in_process(self._in_process(repo, artifact_root))
            self.assertEqual(entries["orchestrator-before"]["reason"], "in_use")
            self.assertTrue(entries["orchestrator-later"]["removed"])

    def test_a_pointer_moved_by_hand_is_not_taken_for_the_recorded_one(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-a": None})
            args = self._in_process(repo, artifact_root)
            pointer = args.releases_dir / "active"
            manifest = lifecycle.load_manifest(args.manifest)
            self.assertTrue(lifecycle.pointer_as_recorded(manifest, pointer))
            self.assertEqual(lifecycle.pointer_moves(manifest, args.audit_log, pointer), ([], -float("inf")))

            for name, days_later in (("orchestrator-a", 0), ("orchestrator-live", 1)):  # Away, and back.
                pointer.unlink()
                pointer.symlink_to(name)
                stamp = time.time() + days_later * 86400
                os.utime(pointer, (stamp, stamp), follow_symlinks=False)
                self.assertFalse(lifecycle.pointer_as_recorded(manifest, pointer), name)
                self.assertEqual(lifecycle.pointer_moves(manifest, args.audit_log, pointer), ([], float("inf")))

    def test_prune_finds_a_process_by_relative_paths_and_open_files(self) -> None:
        # Only its name is left to go by, and another run of this test may be at it too.
        left_name = f"left{os.getpid()}"
        names = ["relative", "open", "mapped", left_name, "option", "script", "linked", "free"]
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, {f"orchestrator-{name}": "Reviewed tooling release" for name in names})
            releases = artifact_root.resolve() / "releases"
            quiet = {key: value for key, value in os.environ.items() if key not in ("PWD", "OLDPWD")}
            wait = "import time; time.sleep(300)"
            self._start([sys.executable, "-c", wait, "orchestrator-relative/README"], cwd=releases, env=quiet)
            with (releases / "orchestrator-open" / "README").open() as opened:
                self._start(["sleep", "300"], cwd=repo, stdin=opened)
            with (releases / "orchestrator-mapped" / "README").open() as opened:  # As a library is.
                mapped = self._start(
                    [sys.executable, "-c", "import ctypes as c, os; c.CDLL(None).mmap(None, c.c_size_t(1), 1, 2, 0, c.c_long(0)); "
                     f"os.close(0); os.chdir('/'); {wait}"], cwd=repo, stdin=opened)
            # Started with a relative path, then left the directory it was relative to.
            left = self._start([sys.executable, "-c", f"import os; os.chdir('/'); {wait}",
                                f"orchestrator-{left_name}/README"], cwd=releases, env=quiet)
            self._start([sys.executable, "-c", wait, f"--config={releases}/orchestrator-option/README"], cwd=repo)
            self._start([sys.executable, "-c", wait, f"cd {releases}/orchestrator-script && true"], cwd=repo)
            (Path(tmpdir) / "elsewhere").symlink_to(releases)
            self._start([sys.executable, "-c", wait, f"{tmpdir}/elsewhere/orchestrator-linked/README"], cwd=repo)
            for _ in range(100):
                if all(os.readlink(f"/proc/{process.pid}/cwd") == "/" for process in (left, mapped)):
                    break
                time.sleep(0.1)

            result, entries = self._prune(repo, artifact_root)
            self.assertEqual(result.returncode, 0, result.stderr)
            for name in names[:-1]:
                self.assertEqual(entries[f"orchestrator-{name}"]["reason"], "in_use", name)
                self.assertTrue((releases / f"orchestrator-{name}" / "README").is_file(), name)
            self.assertTrue(entries["orchestrator-free"]["removed"])

            self.doCleanups()
            _, entries = self._prune(repo, artifact_root)
            for name in names[:-1]:
                self.assertTrue(entries[f"orchestrator-{name}"]["removed"], name)

    def test_prune_keeps_a_release_locked_without_a_reason(self) -> None:
        """`git worktree add --lock` states a reason. A bare lock was typed by someone."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, {"orchestrator-held": None, "orchestrator-old": ""})
            held = artifact_root / "releases" / "orchestrator-held"
            subprocess.run(["git", "-C", str(repo), "worktree", "lock", str(held)], check=True)
            result, entries = self._prune(repo, artifact_root)

            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(entries["orchestrator-held"]["reason"], "held_by_lock")
            self.assertTrue(entries["orchestrator-old"]["removed"])
            self.assertEqual(self._locks(repo)["orchestrator-held"], "")

    def test_prune_looks_again_before_each_removal(self) -> None:
        """Neither git nor a new process waits for the activation lock.

        Both arrive after the list was made: at the first `git status`, at the
        second one of the same release, or only once the routine lock is off.
        """
        for label in ("while listing", "while looking again", "after unlocking"):
            with self.subTest(label), tempfile.TemporaryDirectory() as tmpdir:
                names = ("orchestrator-relocked", "orchestrator-opened", "orchestrator-old")
                repo, artifact_root = self._repo_with_old_releases(
                    tmpdir, dict.fromkeys(names, "Reviewed tooling release"))
                releases = artifact_root.resolve() / "releases"
                relocked, opened, pid_file = releases / names[0], releases / names[1], Path(tmpdir) / "reader"
                manual = f"""$GIT -C {repo} worktree lock --reason 'manual preserve' {relocked}"""
                reader = f"tail -f {opened}/README </dev/null >/dev/null 2>&1 & echo $! >{pid_file}"
                if label == "after unlocking":
                    script = (f"case \"$*\" in\n*'worktree unlock {relocked}') $GIT \"$@\"; {manual}; exit;;\n"
                              f"*'worktree unlock {opened}') {reader};;\nesac")
                else:
                    seen = Path(tmpdir) / "seen"
                    if label == "while listing":
                        seen.touch()
                    script = (f"case \"$*\" in *'{relocked} status --porcelain') if [ ! -e {seen} ]; then touch {seen}\n"
                              f"elif [ ! -e {pid_file} ]; then {reader}\n"
                              f"$GIT -C {repo} worktree unlock {relocked}; {manual}; fi;; esac")
                try:
                    with self._git_shim(tmpdir, script):
                        result, entries = self._prune(repo, artifact_root)
                finally:
                    with contextlib.suppress(FileNotFoundError, ProcessLookupError):
                        os.kill(int(pid_file.read_text()), signal.SIGKILL)

                self.assertEqual(entries["orchestrator-opened"]["reason"], "in_use")
                self.assertFalse(entries["orchestrator-relocked"]["removed"])
                self.assertTrue(entries["orchestrator-old"]["removed"])
                for release in (relocked, opened):
                    self.assertTrue((release / "README").is_file(), release)
                locks = self._locks(repo)
                self.assertEqual(locks["orchestrator-relocked"], "manual preserve")
                self.assertEqual(locks["orchestrator-opened"], "Reviewed tooling release")
                if label != "after unlocking":
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(entries["orchestrator-relocked"]["reason"], "held_by_lock")
                else:
                    self.assertIn("manual preserve", entries["orchestrator-relocked"]["error"])
                    self.assertNotIn("lock not restored", result.stderr)

    def test_prune_keeps_a_release_that_got_a_worktree_inside_it(self) -> None:
        """Git would delete it along with the release when it sits in an ignored directory."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-old": "Reviewed tooling release"})
            (repo / ".git" / "info" / "exclude").write_text("scratch/\n", encoding="utf-8")
            old = artifact_root.resolve() / "releases" / "orchestrator-old"
            nested = old / "scratch" / "tree"
            nested.parent.mkdir()
            os.utime(old, (time.time() - 5 * 86400,) * 2)
            script = (f"case \"$*\" in *'{old} status --porcelain') [ -e {nested} ] ||\n"
                      f"$GIT -C {repo} worktree add -q --detach {nested} >/dev/null 2>&1;; esac")
            with self._git_shim(tmpdir, script):
                _, entries = self._prune(repo, artifact_root)
            self.assertEqual(entries["orchestrator-old"]["reason"], "nested_git_worktree")
            self.assertTrue((nested / "README").is_file())
            self.assertEqual(self._locks(repo)["orchestrator-old"], "Reviewed tooling release")

    @unittest.skipIf(os.geteuid() == 0, "root can delete from a read-only directory")
    def test_a_release_that_cannot_be_deleted_whole_is_left_whole_and_locked(self) -> None:
        """Git deletes what it can, forgets the worktree, and only then reports.

        An empty directory does not show in `git status`, so nothing refused.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, {"orchestrator-stuck": "Reviewed tooling release", "orchestrator-old": "Reviewed tooling release"})
            stuck = artifact_root / "releases" / "orchestrator-stuck"
            (stuck / "state" / "empty").mkdir(parents=True)
            os.utime(stuck, (time.time() - 6 * 86400,) * 2)
            (stuck / "state").chmod(0o555)
            self.addCleanup(lambda: stuck.exists() and (stuck / "state").chmod(0o755))
            result, entries = self._prune(repo, artifact_root)

            self.assertEqual(result.returncode, 1)
            self.assertFalse(entries["orchestrator-stuck"]["removed"])
            self.assertIn("no permission to delete from", entries["orchestrator-stuck"]["error"])
            self.assertTrue(entries["orchestrator-old"]["removed"])
            self.assertEqual(self._locks(repo)["orchestrator-stuck"], "Reviewed tooling release")
            for name in (".git", "README", "state/empty"):
                self.assertTrue((stuck / name).exists(), name)
            self._activate(repo, artifact_root, "orchestrator-stuck")

            (stuck / "state").chmod(0o755)
            self._activate(repo, artifact_root, "orchestrator-live")
            args = self._in_process(repo, artifact_root)
            manifest = lifecycle.load_manifest(args.manifest)
            args.manifest.write_text(json.dumps({**manifest, "previous": []}), encoding="utf-8")
            os.utime(stuck, (time.time() - 6 * 86400,) * 2)
            self.assertTrue(self._prune_in_process(args)[1]["orchestrator-stuck"]["removed"])

    def test_activation_does_not_select_a_release_damaged_while_it_waited(self) -> None:
        """The directory can still be there with nothing left to run in it."""
        def removed_halfway(repo: Path, release: Path) -> None:
            (release / "state" / "empty").mkdir(parents=True)
            (release / "state").chmod(0o555)
            result = subprocess.run(["git", "-C", str(repo), "worktree", "remove", str(release)],
                                    capture_output=True, text=True, check=False)
            (release / "state").chmod(0o755)
            self.assertIn("Permission denied", result.stderr)
            self.assertFalse((release / ".git").exists())

        def file_missing(repo: Path, release: Path) -> None:
            (release / "README").unlink()

        def another_commit(repo: Path, release: Path) -> None:
            subprocess.run(["git", "-C", str(release), "-c", "user.name=t", "-c", "user.email=t@example.invalid",
                            "commit", "-q", "--allow-empty", "-m", "moved"], check=True)

        def file_changed(repo: Path, release: Path) -> None:
            (release / "README").write_text("not what was verified\n", encoding="utf-8")

        cases = [(file_missing, True), (another_commit, True), (file_changed, False)]
        if os.geteuid() != 0:
            cases += [(removed_halfway, True), (removed_halfway, False)]
        for damage, skip_verify in cases:
            with self.subTest(damage=damage.__name__, skip_verify=skip_verify), tempfile.TemporaryDirectory() as tmpdir:
                repo, artifact_root = self._repo_with_release(tmpdir, "orchestrator-old")
                (repo / ".git" / "info" / "exclude").write_text("tools/\n", encoding="utf-8")
                args = self._in_process(repo, artifact_root, release="orchestrator-old",
                                        skip_verify=skip_verify, integration_ref="dev")
                subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach",
                                str(args.releases_dir / "orchestrator-live"), "HEAD"], check=True)
                self._activate(repo, artifact_root, "orchestrator-live")
                before = args.manifest.read_bytes(), args.audit_log.read_bytes()

                def wait(*_) -> None:
                    damage(repo, args.releases_dir / "orchestrator-old")

                with (mock.patch.object(lifecycle.fcntl, "flock", side_effect=wait),
                      contextlib.redirect_stdout(io.StringIO()) as printed, contextlib.redirect_stderr(io.StringIO()),
                      self.assertRaises(RuntimeError)):
                    lifecycle.activate(args)
                self.assertEqual("verified orchestrator-old: Ran 1 test" in printed.getvalue(), not skip_verify)
                self.assertTrue((args.releases_dir / "orchestrator-old").is_dir())
                self.assertEqual((args.releases_dir / "active").resolve().name, "orchestrator-live")
                self.assertEqual((args.manifest.read_bytes(), args.audit_log.read_bytes()), before)

    def test_the_release_that_ran_until_now_can_always_be_selected_again(self) -> None:
        """reviewed_release.py goes back to it with the supervisor stopped."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-ran": None})
            args = self._in_process(repo, artifact_root)
            ran = args.releases_dir / "orchestrator-ran"
            (ran / "README").unlink()
            with contextlib.redirect_stdout(io.StringIO()):
                with self.assertRaisesRegex(RuntimeError, "missing 1 of its files"):
                    lifecycle.select_release(args, ran, verified=True, expected="orchestrator-live")
                self.assertEqual((args.releases_dir / "active").resolve().name, "orchestrator-live")
                lifecycle.select_release(args, ran, verified=False, expected="orchestrator-live")
            self.assertEqual((args.releases_dir / "active").resolve().name, "orchestrator-ran")

    def test_activate_refuses_what_an_earlier_removal_left_behind(self) -> None:
        """Its directory answers git for the repository around it."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {})
            (artifact_root / "releases" / "orchestrator-rest" / "state").mkdir(parents=True)
            result = subprocess.run([str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root),
                                     "activate", "--skip-verify", "orchestrator-rest"],
                                    capture_output=True, text=True, check=False)

            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertIn("not a complete checkout: orchestrator-rest", result.stderr)
            self.assertEqual((artifact_root / "releases" / "active").resolve().name, "orchestrator-live")

    def test_a_git_that_cannot_start_only_stops_its_own_release(self) -> None:
        """The error used to end the pass with the first release unlocked."""
        # The git call that fails once for orchestrator-first.
        cases = {"remove": ["worktree", "remove"], "first look": ["status", "--porcelain"],
                 "relock once": ["worktree", "lock"]}
        real_run = subprocess.run
        for label, failing in cases.items():
            with self.subTest(label), tempfile.TemporaryDirectory() as tmpdir:
                repo, artifact_root = self._repo_with_old_releases(
                    tmpdir, {"orchestrator-first": "Reviewed tooling release", "orchestrator-second": "Reviewed tooling release"})
                failures = []

                def run(command, *args, **options):
                    ours = command[0] == "git" and any("orchestrator-first" in part for part in command)
                    if ours and label == "relock once" and command[3:5] == ["worktree", "remove"]:
                        return subprocess.CompletedProcess(command, 128, "", "refused")
                    if ours and command[3:5] == failing and not failures:
                        failures.append(command)
                        raise BlockingIOError(errno.EAGAIN, "Resource temporarily unavailable")
                    return real_run(command, *args, **options)

                args = self._in_process(repo, artifact_root)
                with mock.patch.object(lifecycle.subprocess, "run", side_effect=run):
                    code, entries = self._prune_in_process(args)

                self.assertEqual(len(failures), 1)
                self.assertEqual(code, 1)
                self.assertIn("refused" if label == "relock once" else "Resource temporarily unavailable",
                              entries["orchestrator-first"]["error"])
                self.assertFalse(entries["orchestrator-first"].get("removed", False))
                self.assertEqual(self._locks(repo)["orchestrator-first"], "Reviewed tooling release")
                self.assertTrue((args.releases_dir / "orchestrator-first" / "README").is_file())
                self.assertTrue(entries["orchestrator-second"]["removed"])
                last = json.loads(args.audit_log.read_text(encoding="utf-8").splitlines()[-1])
                self.assertEqual(last["mode"], "apply")
                self.assertEqual({item["release"]: item for item in last["releases"]}, entries)

    def _repo_with_release(self, tmpdir: str, name: str, *, on_integration_branch: bool = True,
                           tests_pass: bool = True) -> tuple[Path, Path]:
        """A real repo whose release worktree is on, or off, the integration branch."""
        repo = Path(tmpdir) / "repo"
        git = ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.invalid"]
        subprocess.run(["git", "init", "-q", "-b", "dev", str(repo)], check=True)
        (repo / "README").write_text("base\n", encoding="utf-8")
        subprocess.run([*git, "add", "README"], check=True)
        subprocess.run([*git, "commit", "-qm", "base"], check=True)
        if not on_integration_branch:
            # The production shape: a local refactor branch that was pinned as a
            # release and never merged back.
            subprocess.run([*git, "checkout", "-q", "-b", "chore/local-refactor"], check=True)
            (repo / "README").write_text("diverged\n", encoding="utf-8")
            subprocess.run([*git, "commit", "-qam", "local refactor"], check=True)
            subprocess.run([*git, "checkout", "-q", "dev"], check=True)
            target_ref = "chore/local-refactor"
        else:
            target_ref = "dev"
        artifact_root = repo / ".artifacts"
        release = artifact_root / "releases" / name
        release.parent.mkdir(parents=True)
        subprocess.run([*git, "worktree", "add", "-q", "--detach", str(release), target_ref], check=True)
        tests_dir = release / "tools" / "development-orchestrator"
        tests_dir.mkdir(parents=True, exist_ok=True)
        body = "self.assertTrue(True)" if tests_pass else "self.assertTrue(False)"
        (tests_dir / "test_stub.py").write_text(
            "import unittest\n\n\nclass StubTests(unittest.TestCase):\n"
            f"    def test_stub(self) -> None:\n        {body}\n",
            encoding="utf-8")
        return repo, artifact_root

    def test_activate_refuses_a_release_that_is_not_on_the_integration_branch(self) -> None:
        """The release pointer walked off dev and nobody could see it.

        On 2026-08-15 the pointer moved through a local refactor series and
        stopped on a commit reachable only from a branch named
        chore/backup-before-dev-sync. For two days what ran in production and
        what was reviewed were different code, every fix had to be written
        twice, and one port was silently mis-merged. Nothing checked.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_release(tmpdir, "orchestrator-offdev", on_integration_branch=False)
            result = subprocess.run(
                [str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root),
                 "activate", "--integration-ref", "dev", "orchestrator-offdev"],
                capture_output=True, text=True, check=False)

            self.assertEqual(result.returncode, 3, result.stdout)
            self.assertIn("not reachable from", result.stderr)
            self.assertFalse((artifact_root / "releases" / "active").exists())

    def test_activate_accepts_a_release_on_the_integration_branch(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_release(tmpdir, "orchestrator-ondev", on_integration_branch=True)
            result = subprocess.run(
                [str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root),
                 "activate", "--integration-ref", "dev", "orchestrator-ondev"],
                capture_output=True, text=True, check=False)

            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((artifact_root / "releases" / "active").resolve().name, "orchestrator-ondev")

    def test_skip_verify_still_allows_an_off_branch_rollback(self) -> None:
        """One gate, one bypass: emergency rollback to an older pinned release
        must not be blocked by either check."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_release(tmpdir, "orchestrator-offdev", on_integration_branch=False)
            result = subprocess.run(
                [str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root),
                 "activate", "--skip-verify", "orchestrator-offdev"],
                capture_output=True, text=True, check=False)

            self.assertEqual(result.returncode, 0, result.stderr)

    def test_activate_refuses_a_release_whose_tests_fail(self) -> None:
        """Activation was a pure symlink flip, so nothing stood between a broken
        refactor and the live control plane. Verification is the gate that the
        chair-review spin outage went through unimpeded."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_release(tmpdir, "orchestrator-broken", tests_pass=False)
            result = subprocess.run(
                [str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root),
                 "activate", "--integration-ref", "dev", "orchestrator-broken"],
                capture_output=True, text=True, check=False)

            self.assertEqual(result.returncode, 3, result.stdout)
            self.assertIn("orchestrator tests failed", result.stderr)
            self.assertFalse((artifact_root / "releases" / "active").exists())

    def test_skip_verify_allows_rollback_to_a_release_that_cannot_be_verified(self) -> None:
        """Emergency rollback must never be blocked by a failing test suite."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_release(tmpdir, "orchestrator-broken", tests_pass=False)
            result = subprocess.run(
                [str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root),
                 "activate", "--skip-verify", "orchestrator-broken"],
                capture_output=True, text=True, check=False)

            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((artifact_root / "releases" / "active").resolve().name, "orchestrator-broken")


if __name__ == "__main__":
    unittest.main()
