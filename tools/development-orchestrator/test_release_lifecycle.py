import argparse
import atexit
import contextlib
import errno
import fcntl
import functools
import importlib.util
import io
import itertools
import json
import math
import os
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock

from control_plane.infra import artifact_retention


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "tools" / "development-orchestrator" / "bin" / "release-lifecycle.py"

# For the cases that have to happen between two steps of one run. It looks at the
# processes of its own session only: the host has hundreds, which takes most of the
# time, and a second run of these tests among them. One whose script or link is gone
# counts for every releases directory there is.
LOAD = f"""
import contextlib, importlib.util, os, sys
spec = importlib.util.spec_from_file_location("release_lifecycle", {str(SCRIPT)!r})
lifecycle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lifecycle)
all_processes = lifecycle.process_ids

def ours():
    found = []
    for pid in all_processes():
        with contextlib.suppress(ProcessLookupError):
            if os.getsid(int(pid)) == os.getsid(0):
                found.append(pid)
    return found
"""
exec(LOAD)
# The same for a prune that is a process of its own. What it is given comes after the script.
COMMAND = LOAD + "lifecycle.process_ids = ours; del sys.argv[1:2]; {}sys.exit(lifecycle.main())"


class ReleaseLifecycleTests(unittest.TestCase):
    def setUp(self) -> None:
        self.patcher = mock.patch.object(lifecycle, "process_ids", side_effect=ours)
        self.patcher.start()
        self.addCleanup(mock.patch.stopall)
        self.processes: list[subprocess.Popen] = []
        self.addCleanup(self._end_processes)

    def _end_processes(self) -> None:
        while self.processes:
            process = self.processes.pop()
            process.kill()
            process.wait()
            for pipe in filter(None, (process.stdin, process.stdout)):
                pipe.close()

    def run_script(self, artifact_root: Path, *args: str, repo: Path = ROOT, **options) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, "-c", COMMAND.format(""), str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root), *args],
                              capture_output=True, text=True, check=False, **options)

    def _python(self, tmpdir: str, change: str = "") -> str:
        """To start in place of Python: a prune that looks at its own session only, after `change`."""
        python = Path(tmpdir) / "python"
        python.write_text(f"#!/bin/bash\nexec {sys.executable} -c {shlex.quote(COMMAND.format(change))} \"$@\"\n", encoding="utf-8")
        python.chmod(0o755)
        return str(python)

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
            result = self.run_script(artifact_root, "--keep", "1", "prune", repo=repo)
            self.assertEqual(result.returncode, 0, result.stderr)
            entry = next(item for item in json.loads(result.stdout)["releases"] if item["release"] == "orchestrator-old")
            self.assertTrue(entry["eligible"])
            self.assertEqual(entry["cleanup_action"], "git_worktree_remove")

    @staticmethod
    @functools.cache
    def _template() -> Path:
        """A repository with one release, made by git once. Every test has a copy, or git would be started a thousand times."""
        directory = tempfile.TemporaryDirectory()
        atexit.register(directory.cleanup)
        repo = Path(directory.name) / "repo"
        subprocess.run(["git", "init", "-q", "--template=", str(repo)], check=True)
        (repo / ".git" / "info").mkdir()
        (repo / "README").write_text("release test\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "README"], check=True)
        subprocess.run(["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.invalid",
                        "commit", "-qm", "initial"], check=True)
        subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach", str(repo / "release"), "HEAD"], check=True)
        return repo

    def _repo_with_old_releases(self, tmpdir: str, locks: dict[str, str | None]) -> tuple[Path, Path]:
        """One live release plus old ones; a lock of None means not locked."""
        repo, template = Path(tmpdir) / "repo", self._template()
        shutil.copytree(template, repo, ignore=lambda directory, names: {"release", "worktrees"} & set(names))
        artifact_root = repo / ".artifacts"
        releases = artifact_root / "releases"
        releases.mkdir(parents=True)
        for age, (name, reason) in enumerate({"orchestrator-live": None, **locks}.items()):
            entry = repo / ".git" / "worktrees" / name
            shutil.copytree(template / ".git" / "worktrees" / "release", entry)
            shutil.copytree(template / "release", releases / name)
            (entry / "gitdir").write_text(f"{(releases / name).resolve()}/.git\n", encoding="utf-8")
            (releases / name / ".git").write_text(f"gitdir: {entry.resolve()}\n", encoding="utf-8")
            if reason is not None:  # As `git worktree add --lock` does.
                (entry / "locked").write_text(f"{reason or 'added with --lock'}\n", encoding="utf-8")
            stamp = (releases / name).stat().st_mtime - age * 2 * 86400
            os.utime(releases / name, (stamp, stamp))
        self._activate(repo, artifact_root, "orchestrator-live")
        return repo, artifact_root

    def _prune(self, repo: Path, artifact_root: Path) -> tuple[subprocess.CompletedProcess, dict[str, dict]]:
        """What the command does, without the time a new Python takes to start."""
        words = [str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root), "--keep", "1", "--apply", "prune"]
        with (mock.patch.object(sys, "argv", words), contextlib.redirect_stdout(io.StringIO()) as out, contextlib.redirect_stderr(io.StringIO()) as err):
            result = subprocess.CompletedProcess(words, lifecycle.main())
        result.stdout, result.stderr = out.getvalue(), err.getvalue()
        return result, {item["release"]: item for item in json.loads(result.stdout)["releases"]}

    def test_prune_removes_releases_locked_when_they_were_prepared(self) -> None:
        """Every reviewed release is created locked, so none was ever removed.

        `git worktree remove` refuses a locked tree. The first one ended the
        pass, and 31 releases, 4.4 GB, sat behind it on 2026-12-30.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {})
            for name, lock in {"a": ["--lock", "--reason", "Reviewed tooling release"], "b": ["--lock"], "c": []}.items():
                release = artifact_root / "releases" / f"orchestrator-{name}"
                subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach", *lock, str(release), "HEAD"], check=True)
                os.utime(release, (time.time() - 5 * 86400,) * 2)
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
            self.patcher.stop()
            process = subprocess.Popen(["sleep", "60"], cwd=served, start_new_session=True)
            try:
                result, entries = self._prune(repo, artifact_root)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(entries["orchestrator-served"]["reason"], "in_use")
                self.assertTrue(served.is_dir())
            finally:
                process.kill()
                process.wait()

            self.patcher.start()  # Another run of these tests may keep every release on the host.
            _, entries = self._prune(repo, artifact_root)
            self.assertTrue(entries["orchestrator-served"]["removed"])

    def test_prune_keeps_the_release_a_process_was_started_from_through_the_pointer(self) -> None:
        """How systemd starts the supervisor: `active` in argv, cwd elsewhere.

        Nothing in /proc names the release then, and three activations without
        a restart used to be enough to delete it under the running process.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            old = [f"orchestrator-{letter}" for letter in "abcde"]
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(old, "Reviewed tooling release"))
            releases = artifact_root.resolve() / "releases"
            for name in old[:2]:
                self._activate(repo, artifact_root, name)
            # Hours ago, as in real use: what was replaced before the start is not kept.
            self._shift_moves(artifact_root, lambda entry: -1)
            process = self._start(["tail", "-f", str(releases / "active" / "README")], cwd=repo)
            for name in (*old[2:], "orchestrator-live"):
                self._activate(repo, artifact_root, name)

            result, entries = self._prune(repo, artifact_root)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(entries["orchestrator-a"]["removed"])
            # The program may have been loaded, or may have looked again, at any time since.
            for name in ("orchestrator-b", "orchestrator-c"):
                self.assertEqual((entries[name]["reason"], entries[name]["used_by"]), ("in_use", [process.pid]))
                self.assertTrue((releases / name / "README").is_file())

            process.kill()
            process.wait()
            _, entries = self._prune(repo, artifact_root)
            self.assertTrue(entries["orchestrator-b"]["removed"] and entries["orchestrator-c"]["removed"])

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
        """Select it for real, without looking at the files first; `recorded=False` is an audit log that cannot be written."""
        args = self._in_process(repo, artifact_root, release=name, skip_verify=True)
        aside = args.audit_log.with_suffix(".aside")
        if not recorded:
            args.audit_log.rename(aside)
            args.audit_log.mkdir()
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()) as warnings:
            self.assertEqual(lifecycle.select_release(args, args.releases_dir / name, verified=False), 0)
        self.assertEqual("could not write audit record" in warnings.getvalue(), not recorded)
        if not recorded:
            args.audit_log.rmdir()
            aside.rename(args.audit_log)

    def _shift_moves(self, artifact_root: Path, hours) -> None:
        """Put time between the recorded moves of the pointer: `hours(entry)` of it."""
        log = artifact_root / ".orchestrator" / "release-lifecycle.jsonl"
        entries = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
        for entry in entries:
            entry["ts"] = (datetime.fromisoformat(entry["ts"]) + timedelta(hours=hours(entry))).isoformat()
        log.write_text("".join(json.dumps(entry) + "\n" for entry in entries), encoding="utf-8")

    def _start(self, command: list[str], **options) -> subprocess.Popen:
        process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **options)
        self.processes.append(process)
        return process

    def _locks(self, repo: Path) -> dict[str, str | None]:
        return {path.name: reason for path, reason in lifecycle.registered_worktrees(repo).items()}

    def _in_process(self, repo: Path, artifact_root: Path, **options) -> argparse.Namespace:
        artifact_root = artifact_root.resolve()
        return argparse.Namespace(**{
            "repo_root": repo.resolve(), "releases_dir": artifact_root / "releases",
            "manifest": artifact_root / "orchestrator-release.json",
            "audit_log": artifact_root / ".orchestrator" / "release-lifecycle.jsonl",
            "keep": 1, "min_age_hours": 24, "apply": True, "time_limit": 270, "clock": lifecycle.TimeLimit(270),
            "created": lifecycle.created_at(lifecycle.release_dirs(artifact_root / "releases")), **options})

    def _prune_in_process(self, args: argparse.Namespace) -> tuple[int, dict[str, dict]]:
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(io.StringIO()):
            code = lifecycle.prune(args)
        return code, {item["release"]: item for item in json.loads(printed.getvalue())["releases"]}

    # For a git shim: does not return while the pass that called it runs, or half a minute.
    HANG = "for i in $(seq 300); do kill -0 $PPID 2>/dev/null || break; sleep 0.1; done"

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
        # A complete record says that `e` was replaced before that.
        cases = {
            "every move recorded": (["e", "a"], ["b", "c", "d", "live"], "a", True),
            "next move not recorded": (["e", "a"], ["b!", "c", "d", "live"], "a", False),
            "away and back not recorded": (["e", "a", "b!"], ["a!", "c", "d", "live"], "b", False),
            "no record left": (["e", "a"], ["b", "c", "d", "live", None], "a", False),
        }
        for label, (before, after, running, complete) in cases.items():
            with self.subTest(label), tempfile.TemporaryDirectory() as tmpdir:
                repo, artifact_root = self._repo_with_old_releases(
                    tmpdir, {f"orchestrator-{letter}": "Reviewed tooling release" for letter in "abcde"})
                releases = artifact_root.resolve() / "releases"

                def activate(steps: list[str | None]) -> None:
                    for step in steps:
                        if step is None:
                            (artifact_root / ".orchestrator" / "release-lifecycle.jsonl").unlink()
                            continue
                        self._activate(repo, artifact_root, f"orchestrator-{step.rstrip('!')}",
                                       recorded=not step.endswith("!"))

                activate(before)
                self._shift_moves(artifact_root, lambda entry: -1)
                # Nothing open: a program closes its own source once it is loaded.
                process = self._start([sys.executable, "-c", "import time; time.sleep(300)", "active/README"], cwd=releases)
                activate(after)
                args = self._in_process(repo, artifact_root)
                manifest = lifecycle.load_manifest(args.manifest)
                used = lifecycle.releases_in_use(args, manifest)
                self.assertEqual(used[f"orchestrator-{running}"], {process.pid})
                self.assertEqual("orchestrator-e" not in used, complete)

                process.kill()
                process.wait()
                self.assertEqual(lifecycle.releases_in_use(args, manifest), {})

    def test_prune_keeps_the_release_of_a_program_that_was_loaded_after_the_pointer_moved(self) -> None:
        """A shell can turn into the program long after it started; the kernel says only when it started."""
        with tempfile.TemporaryDirectory() as tmpdir:
            names = [f"orchestrator-{name}" for name in ("alpha", "using", "b", "c", "spare")]
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names, "Reviewed tooling release"))
            releases = artifact_root.resolve() / "releases"
            self._script_that_reads_twice(repo, releases / "orchestrator-using")
            self._activate(repo, artifact_root, "orchestrator-spare")
            self._activate(repo, artifact_root, "orchestrator-alpha")
            self._shift_moves(artifact_root, lambda entry: -1)
            shell = self._talk_to(["bash"], cwd=repo)
            shell.stdin.write("echo\n")
            shell.stdin.flush()
            shell.stdout.readline()  # It runs.
            self._activate(repo, artifact_root, "orchestrator-using")
            shell.stdin.write(f"exec {sys.executable} {releases}/active/run.py\n")
            shell.stdin.flush()
            self.assertEqual(shell.stdout.readline(), "release test\n")
            for name in ("orchestrator-b", "orchestrator-c", "orchestrator-live"):
                self._activate(repo, artifact_root, name)
            # `using` came an hour after the shell, and the others an hour each after that.
            hours = {f"orchestrator-{name}": hour for hour, name in enumerate(("using", "b", "c"), start=1)}
            self._shift_moves(artifact_root, lambda entry: hours.get(entry["release"], 0) if "spare" not in str(entry) else 0)

            result, entries = self._prune(repo, artifact_root)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(entries["orchestrator-using"]["reason"], "in_use")
            self.assertTrue(entries["orchestrator-spare"]["removed"])
            self.assertEqual(shell.communicate("\n\n", timeout=30)[0], "release test\n")
            self.assertTrue(self._prune(repo, artifact_root)[1]["orchestrator-using"]["removed"])

    def _script_that_reads_twice(self, repo: Path, release: Path, away: str | None = None) -> None:
        """An ignored run.py that knows its release only by its own path, and keeps nothing open."""
        with (repo / ".git" / "info" / "exclude").open("a", encoding="utf-8") as exclude:
            exclude.write("run.py\n")
        (release / "run.py").write_text(
            "import os, pathlib, sys\n"
            "readme = pathlib.Path(__file__).resolve().parent / 'README'\n"
            f"os.chdir({(away or str(repo))!r})\n"
            "for _ in 'ab':\n    print(readme.read_text(), end='', flush=True)\n    sys.stdin.readline()\n",
            encoding="utf-8")
        os.utime(release, (time.time() - 6 * 86400,) * 2)

    def _talk_to(self, command: list[str], **options) -> subprocess.Popen:
        quiet = {key: value for key, value in os.environ.items() if key not in ("PWD", "OLDPWD")}
        process = subprocess.Popen(command, env=quiet, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, **options)
        self.addCleanup(process.stdout.close)
        self.addCleanup(process.stdin.close)
        self.processes.append(process)
        return process

    def test_prune_finds_a_process_started_by_a_link_to_a_script(self) -> None:
        """Its command line says nothing about releases, and the pointer was never used."""
        with tempfile.TemporaryDirectory() as tmpdir:
            names = [f"orchestrator-{name}" for name in ("old", "other", "spare")]
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names, "Reviewed tooling release"))
            releases = artifact_root.resolve() / "releases"
            self._script_that_reads_twice(repo, releases / "orchestrator-old")
            link = repo / "run-old.py"
            link.symlink_to(releases / "orchestrator-old" / "run.py")
            time.sleep(0.05)  # /proc counts in hundredths of a second.
            process = self._talk_to([sys.executable, str(link)], cwd=tmpdir)
            self.assertEqual(process.stdout.readline(), "release test\n")

            result, entries = self._prune(repo, artifact_root)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual((entries["orchestrator-old"]["reason"], entries["orchestrator-old"]["used_by"]),
                             ("in_use", [process.pid]))
            self.assertTrue(entries["orchestrator-spare"]["removed"])

            self.assertEqual(process.communicate("\n\n", timeout=30)[0], "release test\n")
            _, entries = self._prune(repo, artifact_root)
            self.assertTrue(entries["orchestrator-old"]["removed"])

    def test_prune_keeps_what_a_process_was_started_from_when_its_path_leads_elsewhere_now(self) -> None:
        """Nothing says any more which release it was, so all that were there by then stay until it ends."""
        def link_to(target: str, wait: float = 0):
            def change(link: Path, releases: Path) -> None:
                time.sleep(wait)
                new = link.with_name("new")
                new.symlink_to(target.format(releases=releases, repo=link.parent))
                new.replace(link)
            return change

        def script(link: Path, releases: Path) -> None:
            shutil.copy(releases / "orchestrator-other" / "run.py", link.with_name("new"))
            link.with_name("new").replace(link)

        # What becomes of the path right after the script has started, and how it was given.
        cases = {
            "another release, at once": (link_to("{releases}/orchestrator-other/run.py"), "{repo}/entry.py"),
            "outside the releases": (link_to("{repo}/run.py", 0.25), "{repo}/entry.py"),
            "outside the releases, at once": (link_to("{repo}/run.py"), "entry.py"),
            "nowhere": (link_to("{repo}/missing"), "{repo}/entry.py"),
            "gone": (lambda link, releases: link.unlink(), "{repo}/entry.py"),
            "a file of its own": (script, "{repo}/entry.py"),
            "no change, but it left the directory it was started in": (lambda link, releases: None, "entry.py"),
        }

        with tempfile.TemporaryDirectory() as tmpdir:
            names = [f"orchestrator-{name}" for name in ("old", "other", "spare")]
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names, "Reviewed tooling release"))
            releases, link = artifact_root.resolve() / "releases", repo.resolve() / "entry.py"
            args = self._in_process(repo, artifact_root)
            manifest = lifecycle.load_manifest(args.manifest)
            for label, (change, argument) in cases.items():
                with self.subTest(label):
                    for release in names[:2]:
                        self._script_that_reads_twice(repo, releases / release, tmpdir if "left" in label else None)
                    shutil.copy(releases / names[0] / "run.py", repo / "run.py")
                    link.unlink(missing_ok=True)
                    link.symlink_to(releases / names[0] / "run.py")
                    time.sleep(0.05)  # /proc counts in hundredths of a second.
                    process = self._talk_to([sys.executable, argument.format(repo=repo.resolve())], cwd=repo)
                    self.assertEqual(process.stdout.readline(), "release test\n")
                    change(link, releases)
                    used = lifecycle.releases_in_use(args, manifest)
                    self.assertEqual({name: used.get(name) for name in names}, dict.fromkeys(names, {process.pid}))
                    self.assertEqual(process.communicate("\n\n", timeout=30)[0], "release test\n")
                    self.assertEqual(process.returncode, 0)
                    self.assertEqual(lifecycle.releases_in_use(args, manifest), {})
            _, entries = self._prune_in_process(args)
            self.assertTrue(all(entries[name]["removed"] for name in names))

    def test_a_script_that_was_run_as_soon_as_it_was_written_is_as_it_was(self) -> None:
        """Made and run in one command, as most are here. One that came right after the start is not."""
        with tempfile.TemporaryDirectory() as tmpdir:
            script = Path(tmpdir) / "run.py"
            for _ in range(5):
                script.write_text("import sys; print('read', flush=True); sys.stdin.readline()\n", encoding="utf-8")
                process = self._talk_to([sys.executable, str(script)], cwd=tmpdir)
                self.assertEqual(process.stdout.readline(), "read\n")
                with mock.patch.object(lifecycle, "process_ids", return_value=[str(process.pid)]):
                    repo = Path(tmpdir) / f"repo{process.pid}"
                    (repo / "releases" / "orchestrator-old").mkdir(parents=True)
                    args = self._in_process(repo, repo)
                    self.assertEqual(lifecycle.releases_in_use(args, {}), {})
                    os.replace(shutil.copy(script, f"{script}.new"), script)
                    self.assertEqual(lifecycle.releases_in_use(args, {}), {"orchestrator-old": {process.pid}})
                script.unlink()
            script.write_text("", encoding="utf-8")
            written = script.stat().st_ctime
            for read, started, expected in ((0, 0.005, False), (1, 0.005, True), (1, -0.005, True), (1, -0.5, False), (0, 0.5, True)):
                os.utime(script, (script.stat().st_ctime + read, written))  # Which is a change as well.
                self.assertEqual(lifecycle.is_as_it_was(os.fsencode(script), script.stat().st_ctime + started), expected, (read, started))

    def test_a_link_that_was_moved_does_not_keep_releases_made_later(self) -> None:
        """Nor does one that is as it was, or one the process itself did not need."""
        with tempfile.TemporaryDirectory() as tmpdir, mock.patch.object(lifecycle, "CLOCK_SLACK", 0):
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-before": None})
            args = self._in_process(repo, artifact_root)
            link = Path(tmpdir) / "link"
            link.symlink_to("/dev/null")
            time.sleep(0.05)
            wait = [sys.executable, "-c", "import time; time.sleep(300)"]
            self._start(wait, env={**os.environ, "_": str(link)})
            unmoved = self._start([*wait, str(link)])
            self.assertEqual(lifecycle.releases_in_use(args, {}), {})
            link.unlink()
            link.symlink_to("/dev/zero")
            args.created["orchestrator-later"] = time.time() + 1
            (args.releases_dir / "orchestrator-later").mkdir()
            used = lifecycle.releases_in_use(args, {})
            self.assertEqual(used, dict.fromkeys(("orchestrator-before", "orchestrator-live"), {unmoved.pid}))
            (args.releases_dir / "orchestrator-unknown").mkdir()  # Nobody could say when it came.
            self.assertIn("orchestrator-unknown", lifecycle.releases_in_use(args, {}))

    def test_an_unrecorded_start_does_not_keep_releases_made_later(self) -> None:
        """Or one old service would stop retention until somebody restarts it."""
        with tempfile.TemporaryDirectory() as tmpdir, mock.patch.object(lifecycle, "CLOCK_SLACK", 0):
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-before": None})
            releases = artifact_root.resolve() / "releases"
            if not all(lifecycle.created_at(lifecycle.release_dirs(releases)).values()):
                self.skipTest("this filesystem does not record creation times")
            self._start(["tail", "-f", str(releases / "active" / "README")], cwd=repo)
            self._activate(repo, artifact_root, "orchestrator-live")
            (artifact_root / ".orchestrator" / "release-lifecycle.jsonl").unlink()
            time.sleep(1.05 - time.time() % 1)  # Creation times are whole seconds.
            later = releases / "orchestrator-later"
            subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach", "--lock", str(later), "HEAD"],
                           check=True)
            os.utime(later, (time.time() - 5 * 86400,) * 2)

            _, entries = self._prune_in_process(self._in_process(repo, artifact_root))
            self.assertEqual(entries["orchestrator-before"]["reason"], "in_use")
            self.assertTrue(entries["orchestrator-later"]["removed"])

    def test_a_pointer_moved_by_hand_is_not_taken_for_the_recorded_one(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-a": None})
            args = self._in_process(repo, artifact_root)
            pointer = args.releases_dir / "active"
            self._activate(repo, artifact_root, "orchestrator-live")
            manifest = lifecycle.load_manifest(args.manifest)
            self.assertTrue(lifecycle.pointer_as_recorded(manifest, pointer))

            pointer.rename(pointer.with_name("kept"))  # Away, and the same one back at once.
            pointer.with_name("kept").rename(pointer)
            self.assertFalse(lifecycle.pointer_as_recorded(manifest, pointer))
            for name in ("orchestrator-a", "orchestrator-live"):  # Or another.
                pointer.with_name("new").symlink_to(name)
                pointer.with_name("new").replace(pointer)
                self.assertFalse(lifecycle.pointer_as_recorded(manifest, pointer), name)
                self.assertEqual(lifecycle.pointer_moves(manifest, args.audit_log, pointer), ([], math.inf))

    def test_prune_keeps_what_a_pointer_led_to_that_is_gone_or_was_moved_for_a_moment(self) -> None:
        def move(pointer: Path, name: str) -> None:
            pointer.with_name("new").symlink_to(name)
            pointer.with_name("new").replace(pointer)

        def gone(releases: Path) -> tuple[Path, object]:
            (releases / "current").symlink_to("orchestrator-old")
            return releases / "current", lambda: (releases / "current").unlink()

        def flipped(releases: Path) -> tuple[Path, object]:
            move(releases / "active", "orchestrator-old")
            return releases / "active", lambda: move(releases / "active", "orchestrator-live")

        def as_it_was(releases: Path) -> tuple[Path, object]:
            """Recorded by an activation that did not write down which link it made."""
            manifest = releases.parent / "orchestrator-release.json"
            manifest.write_text(json.dumps({"active": "orchestrator-live", "previous": []}), encoding="utf-8")
            return releases / "active", lambda: None

        with tempfile.TemporaryDirectory() as tmpdir:
            names = ("orchestrator-old", "orchestrator-spare")
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names, "Reviewed tooling release"))
            args = self._in_process(repo, artifact_root)
            for release in ("orchestrator-old", "orchestrator-live"):
                self._script_that_reads_twice(repo, args.releases_dir / release)
            os.utime(args.releases_dir / "orchestrator-live")
            for case, kept in ((gone, True), (flipped, True), (as_it_was, False)):
                with self.subTest(case.__name__):
                    pointer, change = case(args.releases_dir)
                    time.sleep(0.05)  # /proc counts in hundredths of a second.
                    process = self._talk_to([sys.executable, str(pointer / "run.py")], cwd=repo)
                    self.assertEqual(process.stdout.readline(), "release test\n")
                    change()
                    used = lifecycle.releases_in_use(args, lifecycle.load_manifest(args.manifest))
                    self.assertEqual([used.get(name) for name in names], [{process.pid} if kept else None] * 2)
                    self.assertEqual(process.communicate("\n\n", timeout=30)[0], "release test\n")
                    self.assertEqual(process.returncode, 0)
                    self.assertEqual(lifecycle.releases_in_use(args, lifecycle.load_manifest(args.manifest)), {})
            _, entries = self._prune_in_process(args)
            self.assertTrue(all(entries[name]["removed"] for name in names))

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
            time.sleep(0.05)  # /proc counts in hundredths of a second.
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

            self._end_processes()
            args = self._in_process(repo, artifact_root)
            self.assertEqual(lifecycle.releases_in_use(args, lifecycle.load_manifest(args.manifest)), {})

    def test_prune_finds_a_process_that_left_the_directory_its_relative_path_starts_from(self) -> None:
        """Started as `../orchestrator-up/run.py`, it works elsewhere and still reads there."""
        # Only the name is left to go by, and another run of this test may be at it too.
        up, bare = f"orchestrator-up{os.getpid()}", f"orchestrator-bare{os.getpid()}"
        names = (up, bare, "orchestrator-free")
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names, "Reviewed tooling release"))
            releases = artifact_root.resolve() / "releases"
            self._script_that_reads_twice(repo, releases / up)
            quiet = {key: value for key, value in os.environ.items() if key not in ("PWD", "OLDPWD")}
            reader = self._talk_to([sys.executable, f"../{up}/run.py"], cwd=releases / "orchestrator-live")
            # A name alone counts where the shell said which directory it was for.
            other = self._start([sys.executable, "-c", "import os, time; os.chdir('/'); time.sleep(300)", bare],
                                cwd=releases, env={**quiet, "PWD": str(releases)})
            self.assertEqual(reader.stdout.readline(), "release test\n")
            while os.readlink(f"/proc/{other.pid}/cwd") != "/":
                time.sleep(0.05)

            result, entries = self._prune(repo, artifact_root)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual([entries[name]["reason"] for name in (up, bare)], ["in_use", "in_use"])
            self.assertTrue(entries["orchestrator-free"]["removed"])
            self.assertEqual(reader.communicate("\n\n", timeout=30)[0], "release test\n")
            self.assertEqual(reader.returncode, 0)

            self._end_processes()
            _, entries = self._prune(repo, artifact_root)
            self.assertTrue(entries[up]["removed"] and entries[bare]["removed"])

    def test_what_a_process_tells_about_the_release_it_uses(self) -> None:
        """Mostly by relative paths that lead nowhere from where it is now.

        Written down as /proc has it. A real process would tell the same to
        every other run of these tests on this host.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            releases = Path(tmpdir).resolve() / "releases"
            (releases / "orchestrator-a").mkdir(parents=True)
            (releases / "active").symlink_to("orchestrator-a")
            (Path(tmpdir) / "other" / "orchestrator-a").mkdir(parents=True)
            names = re.compile(rb"(?<![\w.-])(?:active|orchestrator\-[ab])(?![\w.-])")

            seen: dict[str, set[bytes]] = {}

            def told(argument: str = "", cwd: str = "/", environ: str = "", maps: str = "", opened: str = "/dev/null",
                     root: str = "/") -> set[str]:
                with tempfile.TemporaryDirectory(dir=tmpdir) as process:
                    for name, text in {"cmdline": f"python3\0{argument}\0", "environ": environ, "maps": maps}.items():
                        Path(process, name).write_text(text, encoding="utf-8")
                    Path(process, "fd").mkdir()
                    for name, target in {"cwd": cwd, "exe": "/usr/bin/python3", "fd/0": opened, "root": root}.items():
                        Path(process, name).symlink_to(target)
                    directory = os.fsencode(releases)
                    found, links, scripts = lifecycle.entries_named_by(process, directory, names, {"active"}, lifecycle.Ways(directory))
                    seen.update(links=links, scripts=scripts)
                    return found

            repo = Path(tmpdir) / "repo"
            repo.mkdir()
            for link, target in {"run-old.py": f"{releases}/orchestrator-a/run.py", "again": "run-old.py", "tools": "../releases/orchestrator-a/tools",
                                 "latest": f"{releases}/active", "loop": "loop", "run.py": "/dev/null", "python3": "/dev/null"}.items():
                (repo / link).symlink_to(target)
            release, pointer = {"orchestrator-a"}, {"active"}
            for argument, expected in {
                f"{repo}/run-old.py": release, "run-old.py": release, "./again": release, "tools/run.py": release,
                "--config=run-old.py": release, f"cd / && exec python3 {repo}/again now": release, "latest/run.py": pointer | release,
                "tools/../../orchestrator-b/run.py": {"orchestrator-a", "orchestrator-b"},
                "loop/run.py": set(), "run.py": set(), f"{repo}": set(), "missing/run-old.py": set(),
            }.items():
                self.assertEqual(told(argument, cwd=str(repo)), expected, argument)
            self.assertEqual(told(environ=f"SCRIPT={repo}/again\0"), release)
            self.assertEqual(told("run-old.py", environ=f"PWD={repo}\0"), release)
            self.assertEqual(told("run-old.py"), set())
            for argument, expected in {
                "../orchestrator-a/run.py": release, "../orchestrator-a": release, "./orchestrator-a/run.py": release,
                "../../orchestrator-a/run.py": release, "tools/../../orchestrator-a/run.py": release,
                "../.artifacts/releases/orchestrator-a/run.py": release, "--config=../orchestrator-a/README": release,
                "../active/run.py": pointer, "tools/../../active": pointer, "releases/active/run.py": pointer,
                "active/run.py": pointer, "../releases/active": pointer, "--config=../active/README": pointer,
                f"{releases}/active/run.py": pointer | release, f"cd {releases}/orchestrator-a && true": release,
                # Common words, a text about it, and paths of somebody else.
                "Look at ../orchestrator-a/run.py and active/README": set(), "orchestrator-a": set(),
                "active": set(), "--state=active,failed": set(), "src/active/view.ts": set(),
                "/elsewhere/releases/active/run.py": set(), "/elsewhere/releases/orchestrator-a/run.py": set(),
                f"..{tmpdir}/other/orchestrator-a/run.py": set(),
            }.items():
                self.assertEqual(told(argument), expected, argument)
            for told_otherwise in ({"cwd": f"{releases}/orchestrator-a/tools"}, {"opened": f"{releases}/orchestrator-a/README"},
                                   {"maps": f"7f00-7f01 r-xp 0 08:01 9 {releases}/orchestrator-a/lib.so\n"},
                                   {"cwd": f"{releases}/orchestrator-a (deleted)"},  # Removed and made again.
                                   {"argument": "orchestrator-a", "cwd": str(releases)},
                                   {"argument": "orchestrator-a", "environ": f"PWD={releases}\0"}):
                self.assertEqual(told(**told_otherwise), release, told_otherwise)

            # Links elsewhere count wherever they lead, and a script counts that is nowhere among the releases.
            # Not the link to the program itself: /proc says what that is.
            link, there = os.fsencode(repo / "run.py"), {os.fsencode(repo / "run.py")}
            for given, links, scripts in (
                ({"argument": "run.py", "cwd": str(repo)}, there, there),
                ({"argument": f"--config={repo}/run.py"}, there, set()),
                ({"argument": "-Wignore\0run.py", "environ": f"PWD={repo}\0"}, there, {link, b"/run.py"}),
                ({"argument": "run.py", "cwd": str(repo), "root": tmpdir}, there, set()),  # In a container.
                ({"argument": "again", "cwd": str(repo)}, {os.fsencode(repo / name) for name in ("again", "run-old.py")}, set()),
                ({"argument": "../orchestrator-a/run.py"}, set(), set()),
                ({"argument": "/proc/self/exe"}, set(), {b"/proc/self/exe"}),
                ({"environ": f"SCRIPT={repo}/run.py\0"}, there, set()),
                ({"environ": f"_={repo}/run.py\0SSH_AUTH_SOCK={repo}/run.py\0"}, set(), set()),
                # A name among the releases that is none now, unless it was a directory or may be any word.
                ({"argument": f"{releases}/current/run.py"}, {os.fsencode(releases / "current")}, set()),
                ({"argument": "./current/run.py", "cwd": str(releases)}, {os.fsencode(releases / "current")}, set()),
                ({"argument": "-c\0current", "cwd": str(releases)}, set(), set()),
                ({"argument": "-c\0import os; os.chdir('/')", "cwd": str(releases)}, set(), set()),
                ({"argument": f"-c\0ls {releases}/orch*/README {releases}/$name/README"}, set(), set()),
                ({"environ": f"_={releases}/current/run.py\0"}, set(), set()),
                ({"argument": f"{releases}/current/run.py", "opened": f"{releases}/current/run.py (deleted)"}, set(), set()),
            ):
                told(**given)
                self.assertEqual(seen, {"links": links, "scripts": scripts}, given)

    def test_the_script_an_interpreter_was_started_with(self) -> None:
        for words, script in {
            "python3 run.py -c x": "run.py", "/usr/bin/python3.12 -B -u run.py": "run.py", "python3 -W ignore -Xdev run.py": "run.py",
            "-bash run.sh": "run.sh", "sh -e run.sh": "run.sh", "bash -eo pipefail +O extglob run.sh": "run.sh",
            "python3": None, "python3 -c run.py": None, "python3 -Im unittest": None, "python3 - run.py": None,
            "bash -lc run.sh": None, "bash -s run.sh": None, "node run.py": None, "rm run.py": None, "": None,
        }.items():
            self.assertEqual(lifecycle.script_of([os.fsencode(word) for word in words.split(" ")]), script and os.fsencode(script), words)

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
        second one of the same release, or at the last git call before it is set aside.
        """
        for label in ("while listing", "while looking again", "right before"):
            with self.subTest(label), tempfile.TemporaryDirectory() as tmpdir:
                names = ("orchestrator-relocked", "orchestrator-opened", "orchestrator-old")
                repo, artifact_root = self._repo_with_old_releases(  # The first one is looked at first.
                    tmpdir, dict.fromkeys((*names[1:], names[0]) if label == "right before" else names, "Reviewed tooling release"))
                releases = artifact_root.resolve() / "releases"
                relocked, opened, pid_file = releases / names[0], releases / names[1], Path(tmpdir) / "reader"
                manual = f"""$GIT -C {repo} worktree lock --reason 'manual preserve' {relocked}"""
                reader = f"tail -f {opened}/README </dev/null >/dev/null 2>&1 & echo $! >{pid_file}"
                seen = Path(tmpdir) / "seen"
                if label == "while listing":
                    seen.touch()
                call = "--git-common-dir" if label == "right before" else f"{relocked} status --porcelain"
                script = (f"case \"$*\" in *'{call}') if [ ! -e {seen} ]; then touch {seen}\n"
                          f"elif [ ! -e {pid_file} ]; then {reader}\n"
                          f"$GIT -C {repo} worktree unlock {relocked}; {manual}; fi;; esac")
                try:
                    with self._git_shim(tmpdir, script), mock.patch.object(Path, "rename", autospec=True, side_effect=Path.rename) as renamed:
                        result, entries = self._prune(repo, artifact_root)
                finally:
                    with contextlib.suppress(FileNotFoundError, ProcessLookupError):
                        os.kill(int(pid_file.read_text()), signal.SIGKILL)
                # Not even for a moment.
                self.assertNotIn(opened, [call.args[0] for call in renamed.call_args_list])

                self.assertEqual(entries["orchestrator-opened"]["reason"], "in_use")
                self.assertFalse(entries["orchestrator-relocked"].get("removed"))
                self.assertTrue(entries["orchestrator-old"]["removed"])
                for release in (relocked, opened):
                    self.assertTrue((release / "README").is_file(), release)
                locks = self._locks(repo)
                self.assertEqual(locks["orchestrator-relocked"], "manual preserve")
                self.assertEqual(locks["orchestrator-opened"], "Reviewed tooling release")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(entries["orchestrator-relocked"]["reason"], "held_by_lock")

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

    def test_prune_keeps_a_release_that_holds_work_git_does_not_report(self) -> None:
        """What `git worktree remove` would delete without a word, in one pass with a release it may."""
        def git(place: Path, *words: str) -> None:
            subprocess.run(["git", "-C", str(place), "-c", "user.name=t", "-c", "user.email=t@example.invalid", *words],
                           capture_output=True, text=True, check=True)

        def untracked(release: Path) -> None:
            (release / "local-only").write_text("mine\n", encoding="utf-8")

        def not_compared(release: Path) -> None:
            git(release, "update-index", "--assume-unchanged", "README")
            (release / "README").write_text("mine\n", encoding="utf-8")

        def committed(release: Path) -> None:
            git(release, "commit", "-q", "--allow-empty", "-m", "made here")

        def clone(release: Path) -> None:
            git(release, "clone", "-q", str(release), "scratch/tree")

        def mirror(release: Path) -> None:
            git(release, "clone", "-q", "--mirror", str(release), "scratch/mirror")

        def left_again(release: Path) -> None:
            committed(release)
            git(release, "checkout", "-q", "--detach", "HEAD~1")

        def submodule(release: Path) -> None:
            """A commit in it is in the directory git keeps for the worktree, and nowhere else."""
            git(release, "-c", "protocol.file.allow=always", "submodule", "add", "-q", str(repo), "dep")
            git(release, "commit", "-qm", "dep")
            git(release, "branch", f"of-{release.name}")
            git(release / "dep", "commit", "-q", "--allow-empty", "-m", "made here")
            git(release / "dep", "branch", "local-only")
            git(release, "submodule", "update")
            git(release, "submodule", "deinit", "-q", "--all")

        def submodule_left(release: Path) -> None:
            submodule(release)
            git(release, "checkout", "-q", "--detach", "HEAD~1")

        cases = {untracked: "dirty_git_worktree", not_compared: "dirty_git_worktree", committed: "commits_on_no_branch",
                 clone: "nested_git_worktree", mirror: "nested_git_worktree", left_again: "commits_on_no_branch",
                 submodule: "holds_submodules", submodule_left: "holds_git_data"}
        with tempfile.TemporaryDirectory() as tmpdir:
            names = {case: f"orchestrator-{case.__name__}" for case in cases}
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, dict.fromkeys((*names.values(), "orchestrator-spare"), "Reviewed tooling release"))
            git(repo, "config", "status.showUntrackedFiles", "no")
            (repo / ".git" / "info" / "exclude").write_text("scratch/\n", encoding="utf-8")
            for case, name in names.items():
                release = artifact_root / "releases" / name
                case(release)
                os.utime(release, (time.time() - 6 * 86400,) * 2)
                self.assertEqual(subprocess.run(["git", "-C", str(release), "status", "--porcelain"],
                                                capture_output=True, text=True, check=True).stdout, "")
            result, entries = self._prune(repo, artifact_root)

            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual({name: entries[name]["reason"] for name in names.values()},
                             {names[case]: reason for case, reason in cases.items()})
            self.assertTrue((repo / ".git/worktrees" / names[submodule] / "modules/dep/refs/heads/local-only").is_file())
            for name in names.values():
                self.assertNotIn("removed", entries[name])  # Seen before anything was unlocked.
                self.assertEqual(self._locks(repo)[name], "Reviewed tooling release")
            self.assertTrue(entries["orchestrator-spare"]["removed"])

    @unittest.skipIf(os.geteuid() == 0, "root can read everything")
    def test_prune_removes_nothing_while_git_leaves_a_worktree_out_of_its_list(self) -> None:
        """It does so without a word when it cannot read where one is, and that may be in any release."""
        with tempfile.TemporaryDirectory() as tmpdir:
            names = ("orchestrator-old", "orchestrator-spare")
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names, "Reviewed tooling release"))
            (repo / ".git" / "info" / "exclude").write_text("scratch/\n", encoding="utf-8")
            old = artifact_root.resolve() / "releases" / "orchestrator-old"
            nested = old / "scratch" / "tree"
            subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach", "--lock", "--reason", "manual preserve",
                            str(nested), "HEAD"], check=True)
            (nested / "local-only").write_text("mine\n", encoding="utf-8")
            os.utime(old, (time.time() - 6 * 86400,) * 2)
            (gitdir := repo / ".git" / "worktrees" / "tree" / "gitdir").chmod(0)
            self.addCleanup(lambda: gitdir.exists() and gitdir.chmod(0o644))
            listed = subprocess.run(["git", "-C", str(repo), "worktree", "list", "--porcelain"], capture_output=True, text=True, check=True)
            self.assertEqual((str(nested) in listed.stdout, listed.stderr), (False, ""))

            args = self._in_process(repo, artifact_root)
            with contextlib.redirect_stderr(io.StringIO()) as errors:
                self.assertEqual(lifecycle.prune(args), 1)
            self.assertRegex(errors.getvalue(), "nothing was removed: .* leaves out .*/worktrees/tree: .*Permission denied")
            # Also by what is on disk, whatever the list says.
            self.assertTrue(lifecycle.holds_a_repository(old))

            gitdir.chmod(0o644)
            content = gitdir.read_bytes()
            gitdir.write_bytes(b"")  # As a full disk leaves it.
            with self.assertRaisesRegex(RuntimeError, "leaves out .*empty"):
                lifecycle.registered_worktrees(repo)
            gitdir.write_bytes(content)
            _, entries = self._prune_in_process(args)
            self.assertEqual(entries["orchestrator-old"]["reason"], "nested_git_worktree")
            self.assertEqual((nested / "local-only").read_text(encoding="utf-8"), "mine\n")
            self.assertEqual([self._locks(repo)[name] for name in ("orchestrator-old", "tree")], ["Reviewed tooling release", "manual preserve"])
            self.assertTrue(entries["orchestrator-spare"]["removed"])

    def test_a_worktree_added_after_the_list_was_made_counts(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, _ = self._repo_with_old_releases(tmpdir, {})
            real_git, late = lifecycle.run_git, Path(tmpdir).resolve() / "late"

            def run_git(*command, **options):
                result = real_git(*command, **options)
                if command[2:4] == ("worktree", "list"):
                    (repo / ".git" / "worktrees" / "leftover").mkdir()  # Belongs to no place.
                    real_git("-C", str(repo), "worktree", "add", "-q", "--detach", "--lock", "--reason", "mine", str(late))
                return result

            with mock.patch.object(lifecycle, "run_git", side_effect=run_git):
                self.assertEqual(lifecycle.registered_worktrees(repo)[late], "mine")

    def test_prune_sees_a_worktree_or_a_pointer_that_came_during_its_last_look(self) -> None:
        """At the second `git status` of the release, or at the last git call before it is set aside."""
        for when in ("while looking again", "right before"):
            for what in ("worktree", "pointer"):
                with self.subTest(when=when, what=what), tempfile.TemporaryDirectory() as tmpdir:
                    names = ("orchestrator-old", "orchestrator-other")
                    repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names, "Reviewed tooling release"))
                    (repo / ".git" / "info" / "exclude").write_text("scratch/\n", encoding="utf-8")
                    releases = artifact_root.resolve() / "releases"
                    old, seen, done = releases / "orchestrator-old", Path(tmpdir) / "seen", Path(tmpdir) / "done"
                    nested = old / "scratch" / "tree"
                    nested.parent.mkdir()
                    os.utime(old, (time.time() - 5 * 86400,) * 2)
                    arrive = (f"$GIT -C {repo} worktree add -q --detach --lock --reason 'manual preserve' {nested} HEAD "
                              f">/dev/null 2>&1; echo mine >{nested}/local-only") if what == "worktree" else (
                              f"ln -s orchestrator-old {releases}/current")
                    call = "--git-common-dir" if when == "right before" else f"{old} status --porcelain"
                    script = (f"case \"$*\" in *'{call}') if [ ! -e {seen} ]; then touch {seen}\n"
                              f"elif [ ! -e {done} ]; then touch {done}; {arrive}; fi;; esac")
                    with self._git_shim(tmpdir, script):
                        result, entries = self._prune(repo, artifact_root)

                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(entries["orchestrator-old"]["reason"],
                                     "nested_git_worktree" if what == "worktree" else "retained_by_policy")
                    self.assertTrue((old / "README").is_file())
                    self.assertEqual(self._locks(repo)["orchestrator-old"], "Reviewed tooling release")
                    if what == "worktree":
                        self.assertEqual((nested / "local-only").read_text(encoding="utf-8"), "mine\n")
                        self.assertEqual(self._locks(repo)["tree"], "manual preserve")
                    else:
                        self.assertTrue((releases / "current" / "README").is_file())
                    self.assertTrue(entries["orchestrator-other"]["removed"])

    def test_no_change_gets_lost_between_two_steps_of_a_removal(self) -> None:
        """Made before any git call of it. A change that finds the release keeps it, as it is then."""
        def git(place: Path, *words: str) -> None:
            subprocess.run(["git", "-C", str(place), "-c", "user.name=t", "-c", "user.email=t@example.invalid", *words],
                           capture_output=True, text=True, check=True)

        def relock(repo: Path, release: Path) -> None:
            with contextlib.suppress(subprocess.CalledProcessError):
                git(repo, "worktree", "unlock", str(release))
            git(repo, "worktree", "lock", "--reason", "manual preserve", str(release))

        def edit(repo: Path, release: Path) -> None:
            git(release, "update-index", "--skip-worktree", "README")
            (release / "README").write_text("mine\n", encoding="utf-8")

        def commit(repo: Path, release: Path) -> None:
            (release / "README").write_text("mine\n", encoding="utf-8")
            git(release, "commit", "-qam", "made here")

        def untracked(repo: Path, release: Path) -> None:
            (release / "new").write_text("mine\n", encoding="utf-8")
            os.utime(release, (time.time() - 6 * 86400,) * 2)

        def repository(repo: Path, release: Path) -> None:
            git(release / "logs", "init", "-q", "inner")

        def no_permission(repo: Path, release: Path) -> None:
            (release / "logs").chmod(0o555)

        changes = {relock: "held_by_lock", edit: "dirty_git_worktree", commit: "commits_on_no_branch",
                   untracked: "dirty_git_worktree", repository: "nested_git_worktree"}
        if os.geteuid() != 0:
            changes[no_permission] = None
        # Before which git call of the removal. The first six are made in place, and there are twelve.
        steps = {relock: (1, 5, *range(6, 14)), edit: (1, 4, 6, 7, 10), commit: (6, 11), untracked: (4, 8), repository: (6, 12), no_permission: (4, 6, 12)}
        cases = {f"orchestrator-{change.__name__}-{step}": (change, step) for change in changes for step in steps[change]}
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, dict.fromkeys((*cases, "orchestrator-spare"), "Reviewed tooling release"))
            (repo / ".git" / "info" / "exclude").write_text("logs/\n", encoding="utf-8")
            args = self._in_process(repo, artifact_root)
            for name in cases:
                (args.releases_dir / name / "logs" / "empty").mkdir(parents=True)
                os.utime(args.releases_dir / name, (time.time() - 6 * 86400,) * 2)
            real_git, real_remove, made, name, calls = lifecycle.run_git, lifecycle.remove_release, set(), "", 0

            def run_git(*command, **options):
                nonlocal calls
                calls += 1
                change, step = cases.get(name, (None, 0))
                if calls == step:
                    with contextlib.suppress(OSError, subprocess.CalledProcessError):
                        change(args.repo_root, args.releases_dir / name)
                        made.add(name)
                return real_git(*command, **options)

            def remove_release(args, candidate):
                nonlocal calls, name
                name, calls = candidate["release"], 0
                real_remove(args, candidate)

            with (mock.patch.object(lifecycle, "run_git", side_effect=run_git),
                  mock.patch.object(lifecycle, "remove_release", side_effect=remove_release)):
                _, entries = self._prune_in_process(args)
            # Once it is aside only a lock finds the release, and that until git drops its entry.
            self.assertEqual(made, {name for name, (change, step) in cases.items() if step <= (12 if change is relock else 6)})
            self.assertEqual({path.name for path in args.releases_dir.glob("*orch*")}, made | {"orchestrator-live"})
            locks = self._locks(repo)
            for name, (change, step) in cases.items():
                release = args.releases_dir / name
                with self.subTest(name):
                    self.assertEqual(entries[name].get("removed", False), name not in made)
                    if name not in made:
                        self.assertNotIn(name, locks)
                        continue
                    self.assertEqual(locks[name], "manual preserve" if change is relock else "Reviewed tooling release")
                    self.assertEqual((release / "README").read_text(encoding="utf-8"), "mine\n" if change in (edit, commit) else "release test\n")
                    self.assertTrue((release / "logs" / "empty").is_dir())
                    self.assertTrue(self._head(artifact_root, name))
                    if change is no_permission:
                        # Seen when it was looked at, or when a directory could not be removed.
                        self.assertIn("no permission to delete from" if step == 4 else "Permission denied", entries[name]["error"])
                        self.assertEqual(os.stat(release / "logs").st_mode & 0o777, 0o555)
                        (release / "logs").chmod(0o755)
                    elif (change, step) == (relock, 12):  # Git saw that lock itself.
                        self.assertIn("manual preserve", entries[name]["error"])
                    else:
                        self.assertEqual(entries[name]["reason"], changes[change])
            self.assertTrue(entries["orchestrator-spare"]["removed"])

    def test_a_release_that_was_not_locked_is_not_forgotten_while_it_is_aside(self) -> None:
        """`git worktree prune` drops what is not in its place, and may be run by anybody."""
        for lock in (None, "typed just now"):
            with self.subTest(lock=lock), tempfile.TemporaryDirectory() as tmpdir:
                repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-old": None, "orchestrator-spare": None})
                old = artifact_root.resolve() / "releases" / "orchestrator-old"
                # The lock comes when git was about to drop its entry.
                script = (f"case \"$*\" in *'worktree remove {old}') $GIT -C {repo} worktree lock --reason '{lock}' {old};; esac" if lock else
                          f"case \"$*\" in *'/.removing-orchestrator-old/tree status '*) $GIT -C {repo} worktree prune;; esac")
                with self._git_shim(tmpdir, script):
                    _, entries = self._prune(repo, artifact_root)
                self.assertIn(lock or "unreadable_git_worktree", entries["orchestrator-old"]["error" if lock else "reason"])
                self.assertTrue((old / "README").is_file())
                self.assertEqual(self._locks(repo)["orchestrator-old"], lock)
                self.assertTrue(self._head(artifact_root, "orchestrator-old"))
                self.assertEqual([path.name for path in (repo / ".git" / "worktrees" / "orchestrator-old").glob("locked*")], ["locked"] if lock else [])
                self.assertTrue(entries["orchestrator-spare"]["removed"])
                self.assertEqual(self._prune(repo, artifact_root)[1]["orchestrator-old"].get("removed"), None if lock else True)

    def test_a_release_stays_when_the_plan_for_putting_it_back_cannot_be_written(self) -> None:
        def write_text(path: Path, *_, **__) -> None:
            path.touch()
            raise OSError(errno.ENOSPC, "No space left on device")

        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-old": "Reviewed tooling release"})
            args = self._in_process(repo, artifact_root)
            with mock.patch.object(Path, "write_text", autospec=True, side_effect=write_text):
                code, entries = self._prune_in_process(args)
            self.assertEqual((code, entries["orchestrator-old"]["removed"]), (1, False))
            self.assertIn("No space left", entries["orchestrator-old"]["error"])
            self.assertEqual(self._locks(repo)["orchestrator-old"], "Reviewed tooling release")
            self.assertEqual(sorted(path.name for path in args.releases_dir.glob("*orch*")), ["orchestrator-live", "orchestrator-old"])
            self.assertTrue(self._prune_in_process(args)[1]["orchestrator-old"]["removed"])

    def test_a_removal_that_was_not_decided_never_deletes(self) -> None:
        """Whoever dropped git's entry meanwhile did not mean the files. It comes back with them."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-old": "Reviewed tooling release"})
            old = artifact_root.resolve() / "releases" / "orchestrator-old"
            script = f"case \"$*\" in *'/.removing-orchestrator-old/tree status'*) $GIT -C {repo} worktree remove -f -f {old};; esac"
            with self._git_shim(tmpdir, script):
                _, entries = self._prune(repo, artifact_root)
            self.assertFalse(entries["orchestrator-old"]["removed"])
            self.assertEqual((old / "README").read_text(encoding="utf-8"), "release test\n")
            self.assertEqual(self._locks(repo)["orchestrator-old"], "Reviewed tooling release")

    def _state(self, repo: Path, release: Path) -> dict:
        """All there is of a release: files, directories, what git keeps for it, and how old it looks."""
        entry = repo / ".git" / "worktrees" / release.name
        return {**{f"{kind}/{name}": (facts[0], facts[3] if stat.S_ISDIR(facts[0]) and place == release else None,
                                      (place / name).read_bytes() if stat.S_ISREG(facts[0]) else None)
                   for kind, place in (("files", release), ("git", entry))
                   for name, facts in lifecycle.contents(place).items()}, "age": release.stat().st_mtime_ns}

    def _with_logs(self, repo: Path, *releases: Path) -> None:
        (repo / ".git" / "info" / "exclude").write_text("logs/\n", encoding="utf-8")
        for release in releases:
            (release / "logs" / "empty").mkdir(parents=True)
            (release / "logs" / os.fsdecode(b"\xe9")).write_text("ignored\n", encoding="utf-8")
            (release / "logs" / "link").symlink_to("nowhere")
            (release / "logs" / "empty").chmod(0o700)
            for directory in (release / "logs" / "empty", release / "logs", release):
                os.utime(directory, (time.time() - 6 * 86400,) * 2)

    def _judged_removable(self, patches: contextlib.ExitStack, repo: Path, release: Path) -> None:
        """For what comes after the judgement, which takes most of the time."""
        for name, options in {"survey": {}, "protection": {"return_value": None}, "unclean": {"return_value": None},
                              "registration": {"return_value": repo.resolve() / ".git" / "worktrees" / release.name}}.items():
            patches.enter_context(mock.patch.object(lifecycle, name, **options))

    def test_a_release_whose_files_cannot_be_deleted_is_put_back_whole(self) -> None:
        """At whichever file or directory that shows, before git has dropped its entry or after."""
        steps = [("rename", n) for n in range(4)] + [("rmdir", n) for n in range(2)] + [("unlink", n) for n in range(4)]
        with tempfile.TemporaryDirectory() as tmpdir:
            names = ("orchestrator-old", "orchestrator-spare")
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names, "Reviewed tooling release"))
            args = self._in_process(repo, artifact_root)
            old = args.releases_dir / names[0]
            aside = {str(old.with_name(f".removing-{old.name}") / part) + "/" for part in ("tree", "loose")}

            def failing(operation: str, number: int):
                real, seen = getattr(os, operation), []

                def call(path, *rest, **options):
                    if os.fsdecode(path).startswith(tuple(aside)):
                        seen.append(path)
                        if len(seen) == number + 1:
                            raise OSError(errno.EIO, "Input/output error", os.fsdecode(path))
                    return real(path, *rest, **options)
                return mock.patch.object(os, operation, side_effect=call)

            self._with_logs(repo, old)
            for operation, number in steps:
                with self.subTest(operation=operation, number=number), contextlib.ExitStack() as patches:
                    before, candidate = self._state(repo, old), {"path": str(old)}
                    self._judged_removable(patches, repo, old)
                    with failing(operation, number):
                        lifecycle.remove_release(args, candidate)
                    self.assertFalse(candidate["removed"])
                    self.assertIn("Input/output error", candidate["error"])
                    after = self._state(repo, old)
                    # A file git had not tracked is all that can be lost, once deleting had begun.
                    lost = {name for name in before.keys() - after.keys() if operation == "unlink" and name.startswith("files/logs/")}
                    self.assertEqual(after, {name: value for name, value in before.items() if name not in lost})
                    self.assertEqual(list(args.releases_dir.glob(".removing-*")), [])
                    self.assertEqual(self._locks(repo)[old.name], "Reviewed tooling release")
                    if lost:
                        shutil.rmtree(old / "logs")
                        self._with_logs(repo, old)
            # Git says that it gave the files back, but it did not: it stays aside until they are there.
            real_git, before = lifecycle.run_git, self._state(repo, old)

            def silent(*words, **options):
                return real_git(*(["version"] if "checkout-index" in words else words), **options)

            with contextlib.ExitStack() as patches:
                self._judged_removable(patches, repo, old)
                with failing("unlink", 3), mock.patch.object(lifecycle, "run_git", side_effect=silent):
                    lifecycle.remove_release(args, candidate := {"path": str(old)})
            self.assertRegex(candidate["error"], "left aside at .*: files are missing that git did not give back: README")
            self.assertEqual(lifecycle.settle(args), [])
            after = self._state(repo, old)
            self.assertEqual(after, {name: before[name] for name in after})
            self.assertIn("files/README", after)
            # As for any other, and the next one goes.
            with failing("unlink", 1):
                code, entries = self._prune_in_process(args)
            self.assertEqual((code, [entries[name]["removed"] for name in names]), (1, [False, True]))
            self.assertEqual(self._prune_in_process(args)[1][old.name]["removed"], True)

    def test_a_release_with_deeper_directories_than_files_can_be_open_goes_whole(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-old": "Reviewed tooling release"})
            old = artifact_root / "releases" / "orchestrator-old"
            self._with_logs(repo, old)
            deep = old / "logs" / "/".join("x" * 40)
            deep.mkdir(parents=True)
            (deep / "sample").write_text("ignored\n", encoding="utf-8")
            change = "import resource; resource.setrlimit(resource.RLIMIT_NOFILE, (32, 4096)); "
            with mock.patch.object(artifact_retention.sys, "executable", self._python(tmpdir, change)):
                outcome = artifact_retention.prune_stale_releases(
                    {"paths": {"state_file": str(repo / ".orchestrator" / "state.json")}}, {"release_keep": 1})
            self.assertEqual((outcome["ok"], outcome["removed"]), (True, 1), outcome)
            self.assertEqual([path.name for path in old.parent.glob("*orch*")], ["orchestrator-live"])

    def test_what_changes_while_a_release_is_aside_keeps_it(self) -> None:
        """Git says nothing about an ignored file, and nothing after its last look."""
        with tempfile.TemporaryDirectory() as tmpdir:
            names = ("orchestrator-new", "orchestrator-mode", "orchestrator-late", "orchestrator-spare")
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names, "Reviewed tooling release"))
            releases = artifact_root.resolve() / "releases"
            self._with_logs(repo, *(releases / name for name in names[:3]))
            script = (f"case \"$*\" in *'-new/tree rev-list '*) echo mine >{releases}/.removing-orchestrator-new/tree/logs/mine;;\n"
                      f"*'-mode/tree rev-list '*) chmod 0555 {releases}/.removing-orchestrator-mode/tree/logs;;\n"
                      f"*'worktree remove {releases}/orchestrator-late') echo mine >{releases}/.removing-orchestrator-late/tree/mine;; esac")
            with self._git_shim(tmpdir, script):
                _, entries = self._prune(repo, artifact_root)
            self.assertIn("tree/mine changed while git dropped its entry", entries["orchestrator-late"]["error"])
            self.assertEqual((releases / "orchestrator-late" / "mine").read_text(encoding="utf-8"), "mine\n")
            self.assertLess(lifecycle.age_of(releases / "orchestrator-late"), 3600)  # It is new to the next pass.
            self.assertTrue((releases / "orchestrator-late" / "logs" / "link").is_symlink())  # Nothing had been deleted.
            for name in names[:3]:
                if name != "orchestrator-late":
                    self.assertIn("changed while it was looked at", entries[name]["error"])
                self.assertEqual(self._locks(repo)[name], "Reviewed tooling release")
                self.assertTrue((releases / name / "README").is_file())
            self.assertEqual((releases / names[0] / "logs" / "mine").read_text(encoding="utf-8"), "mine\n")
            self.assertEqual((releases / names[1] / "logs").stat().st_mode & 0o777, 0o555)
            (releases / names[1] / "logs").chmod(0o755)
            self.assertTrue(entries["orchestrator-spare"]["removed"])

    def test_a_pass_killed_at_any_step_loses_nothing(self) -> None:
        """The next one puts the release back, whether this one was removing it or putting it back itself."""
        class Killed(BaseException):
            pass

        operations = ("rename", "unlink", "rmdir", "mkdir", "link", "utime", "chmod", "replace")
        count, limit = 0, math.inf

        def counted(operation: str):
            real = getattr(os, operation)

            def call(*words, **options):
                nonlocal count
                count += 1
                if count > limit:  # Nothing happens after it, not even what a `finally` would do.
                    raise Killed
                return real(*words, **options)
            return mock.patch.object(os, operation, side_effect=call)

        with tempfile.TemporaryDirectory() as tmpdir, contextlib.ExitStack() as patches:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-old": "Reviewed tooling release"})
            args = self._in_process(repo, artifact_root)
            old, real_command = args.releases_dir / "orchestrator-old", lifecycle.worktree_command
            self._with_logs(repo, old)
            before, entry = self._state(repo, old), repo / ".git" / "worktrees" / "orchestrator-old"
            self._judged_removable(patches, repo, old)

            def anew() -> None:
                nonlocal before
                subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach", "--lock", "--reason", "Reviewed tooling release",
                                str(old), "HEAD"], check=True)
                self._with_logs(repo, old)
                before = self._state(repo, old)

            for refused in (False, True):  # By git, so that the pass puts the release back.
                command = (lambda *_, **__: "refused") if refused else real_command
                with mock.patch.object(lifecycle, "worktree_command", side_effect=command):
                    for limit in itertools.count():
                        count, candidate, killed = 0, {"path": str(old)}, False
                        with contextlib.ExitStack() as kills:
                            for operation in operations:
                                kills.enter_context(counted(operation))
                            try:
                                lifecycle.remove_release(args, candidate)
                            except Killed:
                                killed = True
                        if not killed:
                            break
                        with self.subTest(refused=refused, step=limit):
                            self.assertEqual(lifecycle.settle(args), [])
                            if not old.exists():  # It was done but for the empty directory.
                                self.assertFalse(refused or entry.exists())
                                anew()
                            after = self._state(repo, old)
                            # Files that are not in git are gone if deleting them had begun.
                            gone = before.keys() - after.keys()
                            self.assertTrue(not gone or not refused and all(name.startswith("files/logs/") for name in gone), gone)
                            self.assertEqual(after, {name: value for name, value in before.items() if name not in gone})
                            if gone:
                                shutil.rmtree(old / "logs")
                                self._with_logs(repo, old)
                                before = self._state(repo, old)
                            self.assertEqual(list(args.releases_dir.glob(".removing-*")), [])
                self.assertGreater(limit, 15)
                self.assertEqual((candidate["removed"], old.exists(), entry.exists()), (not refused, refused, refused))
                if not refused:
                    anew()

            # Nothing is left but the plan, and the one that puts the release back by it is killed too.
            before = {name: value for name, value in before.items()
                      if not name.startswith("files/logs/") or stat.S_ISDIR(value[0])}
            for limit in itertools.count():
                container, killed, count = lifecycle.write_plan(old, entry), False, 0
                shutil.rmtree(old)
                shutil.rmtree(entry)
                with contextlib.ExitStack() as kills:
                    for operation in operations:
                        kills.enter_context(counted(operation))
                    try:
                        self.assertEqual(lifecycle.settle(args), [])
                    except Killed:
                        killed = True
                with self.subTest(step=limit):
                    # Without a lock, git takes the entry for a leftover while the files are elsewhere.
                    kept = os.listdir(entry) if entry.exists() else []
                    self.assertTrue(not kept or {"locked", "locked.removing"} & set(kept), kept)
                    self.assertEqual(lifecycle.settle(args), [])
                    self.assertEqual((self._state(repo, old), container.exists()), (before, False))
                if not killed:
                    break
            self.assertGreater(limit, 15)

    def test_what_a_killed_pass_left_aside_is_judged_again_by_the_next(self) -> None:
        def killed(call: str) -> None:
            with (tempfile.TemporaryDirectory(dir=tmpdir) as bin_dir, self._git_shim(bin_dir, f"case \"$*\" in {call}) {self.HANG};; esac")):
                process = subprocess.Popen([self._python(bin_dir), str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root), "--keep", "1",
                                            "--apply", "prune"], start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                for _ in range(600):
                    if (hidden / "tree").exists() and (lifted.exists() or "remove" not in call):
                        break
                    time.sleep(0.02)
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
            self.assertTrue(hidden.exists() and not old.exists())

        def set_aside() -> None:
            lifecycle.write_plan(old, entry)
            old.rename(hidden / "tree")

        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-old": "Reviewed tooling release"})
            old = artifact_root.resolve() / "releases" / "orchestrator-old"
            hidden, entry = old.with_name(".removing-orchestrator-old"), repo.resolve() / ".git" / "worktrees" / "orchestrator-old"
            lifted = entry / "locked.removing"
            args = self._in_process(repo, artifact_root)

            killed("*'/.removing-orchestrator-old/tree status'*")
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):  # Also when it is wanted again first.
                self.assertEqual(lifecycle.activate(self._in_process(repo, artifact_root, release="orchestrator-old", skip_verify=True)), 0)
            self._activate(repo, artifact_root, "orchestrator-live")
            self.assertEqual((old / "README").read_text(encoding="utf-8"), "release test\n")
            self.assertEqual(self._locks(repo)["orchestrator-old"], "Reviewed tooling release")
            args.manifest.write_text(json.dumps({**lifecycle.load_manifest(args.manifest), "previous": []}), encoding="utf-8")

            age = lifecycle.age_of(old)
            killed("*'worktree remove'*")
            self.assertEqual(lifecycle.settle(args), [])
            self.assertAlmostEqual(lifecycle.age_of(old), age, delta=600)
            self.assertEqual((self._locks(repo)["orchestrator-old"], lifted.exists()), ("Reviewed tooling release", False))
            self.assertTrue((old / "README").is_file())

            # A lock that somebody put on meanwhile stays.
            set_aside()
            (entry / "locked").rename(lifted)
            (entry / "locked").write_text("manual preserve\n", encoding="utf-8")
            code, entries = self._prune_in_process(args)
            self.assertEqual((code, entries["orchestrator-old"]["reason"]), (0, "held_by_lock"))
            self.assertEqual((self._locks(repo)["orchestrator-old"], lifted.exists()), ("manual preserve", False))
            (entry / "locked").write_text("Reviewed tooling release\n", encoding="utf-8")

            # Nor does it look newer for something that was in it for a while.
            set_aside()
            (hidden / "tree" / "mine").touch()
            self.assertIn("tree/mine in it is not from the removal", lifecycle.settle(args)[0]["error"])
            (hidden / "tree" / "mine").unlink()
            self.assertEqual(lifecycle.settle(args), [])
            self.assertAlmostEqual(lifecycle.age_of(old), age, delta=600)

            # Something else is in its place, its repository is not there, or git has given its name away: nothing is lost.
            set_aside()
            (old / "mine").mkdir(parents=True)
            code, entries = self._prune_in_process(args)
            self.assertEqual((code, sorted(entries)), (1, [".removing-orchestrator-old", "orchestrator-live", "orchestrator-old"]))
            self.assertIn("not empty", entries[".removing-orchestrator-old"]["error"])
            self.assertTrue((hidden / "tree" / "README").is_file() and (old / "mine").is_dir())
            shutil.rmtree(old)
            (repo / ".git").rename(repo / "git")
            self.assertRegex(lifecycle.settle(args)[0]["error"], "left aside: .* its repository is not there")
            (repo / "git").rename(repo / ".git")
            gitdir = (entry / "gitdir").read_bytes()
            (entry / "gitdir").write_text("/elsewhere/.git\n", encoding="utf-8")
            (entry / "ORIG_HEAD").unlink()
            self.assertIn("another worktree of this name", lifecycle.settle(args)[0]["error"])
            self.assertFalse((entry / "ORIG_HEAD").exists())
            self.assertTrue((hidden / "tree" / "README").is_file())

            # Judged as any other once it is back, and counted.
            (entry / "gitdir").write_bytes(gitdir)
            code, entries = self._prune_in_process(args)
            self.assertEqual((code, entries["orchestrator-old"]["removed"]), (0, True))
            self.assertEqual([path.name for path in old.parent.glob("*orch*")], ["orchestrator-live"])

    def test_nothing_is_deleted_from_a_directory_that_looks_like_one_left_aside(self) -> None:
        """Neither from one no removal made, nor from one somebody has worked in since."""
        with tempfile.TemporaryDirectory() as tmpdir:
            names = ("orchestrator-new", "orchestrator-edited", "orchestrator-spare")
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names, "Reviewed tooling release"))
            args = self._in_process(repo, artifact_root)
            for name in names[:2]:
                lifecycle.write_plan(args.releases_dir / name, repo.resolve() / ".git" / "worktrees" / name)
                (args.releases_dir / name).rename(args.releases_dir / f".removing-{name}" / "tree")
                # Git had forgotten it, as after a pass that got that far.
                shutil.rmtree(repo / ".git" / "worktrees" / name)
            (args.releases_dir / ".removing-personal").mkdir()
            (Path(tmpdir) / "empty").mkdir()
            (args.releases_dir / ".removing-link").symlink_to(Path(tmpdir) / "empty")
            places = [args.releases_dir / name for name in (".removing-orchestrator-new/tree", ".removing-personal")]
            for place in places:
                subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach", "--lock", "--reason", "manual preserve",
                                str(place / f"nested{len(place.parts)}"), "HEAD"], check=True)
                (place / "local-only").write_text("mine\n", encoding="utf-8")
            edited = args.releases_dir / ".removing-orchestrator-edited" / "tree" / "README"
            edited.write_text("mine\n", encoding="utf-8")

            # A plan by its name only, and one that was moved, for a release that is at its place.
            (args.releases_dir / ".removing-notes").mkdir()
            (args.releases_dir / ".removing-notes" / "plan.tmp").write_text("mine\n", encoding="utf-8")
            lifecycle.write_plan(args.releases_dir / names[2], repo.resolve() / ".git" / "worktrees" / names[2]).rename(
                args.releases_dir / ".removing-moved")

            missing = self._in_process(repo, artifact_root, release="orchestrator-missing")
            with contextlib.redirect_stderr(io.StringIO()) as errors:
                self.assertEqual(lifecycle.activate(missing), 2)
            self.assertRegex(errors.getvalue(), "WARNING: .removing-orchestrator-edited: left aside, tree/README in it")
            code, entries = self._prune_in_process(args)
            self.assertEqual(code, 1)
            self.assertEqual({name: entry["reason"] for name, entry in entries.items() if name.startswith(".")},
                             {".removing-orchestrator-new": "left_aside", ".removing-orchestrator-edited": "left_aside",
                              ".removing-moved": "left_aside", ".removing-notes": "not_from_a_removal",
                              ".removing-personal": "not_from_a_removal"})
            self.assertIn("its plan is for orchestrator-spare", entries[".removing-moved"]["error"])
            self.assertEqual((args.releases_dir / ".removing-notes" / "plan.tmp").read_text(encoding="utf-8"), "mine\n")
            self.assertRegex(entries[".removing-orchestrator-new"]["error"], "tree/(nested|local-only)")
            self.assertNotIn("error", entries[".removing-personal"])
            self.assertTrue((args.releases_dir / ".removing-link").is_dir())
            self.assertTrue(entries["orchestrator-spare"]["removed"])
            self.assertEqual(edited.read_text(encoding="utf-8"), "mine\n")
            locks = self._locks(repo)
            for place in places:
                self.assertEqual((place / "local-only").read_text(encoding="utf-8"), "mine\n")
                self.assertTrue((place / f"nested{len(place.parts)}" / "README").is_file())
                self.assertEqual(locks[f"nested{len(place.parts)}"], "manual preserve")
            # Git knows them again, by the place they had.
            self.assertEqual([locks[name] for name in names[:2]], ["Reviewed tooling release"] * 2)

    def test_a_process_inside_a_release_that_is_aside_is_found(self) -> None:
        """It came right before the release was renamed, and /proc tells the new name."""
        with tempfile.TemporaryDirectory() as tmpdir:
            names = ("orchestrator-inside", "orchestrator-given", "orchestrator-spare")
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names, "Reviewed tooling release"))
            args = self._in_process(repo, artifact_root)
            wait, real_rename, started = [sys.executable, "-c", "import time; time.sleep(300)"], Path.rename, {}
            def rename(path: Path, target: Path) -> Path:
                if path.name in names[:2] and path.name not in started:
                    inside = path.name == names[0]
                    # Nothing but its directory says where the first one is.
                    command = [sys.executable] if inside else [*wait, f"{path}/README"]
                    process = self._start(command, cwd=path if inside else tmpdir, stdin=subprocess.PIPE)
                    while Path(f"/proc/{process.pid}/cmdline").read_bytes().split(b"\0")[:-1] != [os.fsencode(word) for word in command]:
                        time.sleep(0.01)
                    started[path.name] = process.pid
                return real_rename(path, target)

            with mock.patch.object(Path, "rename", autospec=True, side_effect=rename):
                code, entries = self._prune_in_process(args)
            self.assertEqual(code, 0)
            for name in names[:2]:
                self.assertEqual(entries[name]["reason"], "in_use")
                self.assertTrue((args.releases_dir / name / "README").is_file())
                self.assertEqual(self._locks(repo)[name], "Reviewed tooling release")
            self.assertTrue(entries["orchestrator-spare"]["removed"])

    def test_prune_does_not_go_on_without_the_list_of_worktrees(self) -> None:
        """An empty list would say that nothing is nested in the release."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, {"orchestrator-old": "Reviewed tooling release", "orchestrator-other": None})
            old = artifact_root.resolve() / "releases" / "orchestrator-old"
            hidden = old.with_name(".removing-orchestrator-old")
            script = f"case \"$*\" in *'worktree list --porcelain'*) if [ -e {hidden} ]; then echo broken >&2; exit 128; fi;; esac"
            with self._git_shim(tmpdir, script):
                result, entries = self._prune(repo, artifact_root)
            self.assertEqual(result.returncode, 1)
            self.assertIn("broken", entries["orchestrator-old"]["error"])
            self.assertTrue((old / "README").is_file())
            self.assertEqual(self._locks(repo)["orchestrator-old"], "Reviewed tooling release")
            self.assertTrue(entries["orchestrator-other"]["removed"])

            with self._git_shim(str(Path(tmpdir) / "bin"), "echo broken >&2; exit 128"):
                result = self.run_script(artifact_root, "--keep", "1", "--apply", "prune", repo=repo)
            self.assertEqual(result.returncode, 1)
            self.assertRegex(result.stderr, "^ERROR: nothing was removed: .*broken")

    @unittest.skipIf(os.geteuid() == 0, "root can delete from a read-only directory")
    def test_a_release_whose_registration_cannot_be_deleted_is_left_whole_and_locked(self) -> None:
        """Git deletes the files first and its own entry for the worktree after them."""
        for label in ("logs of one", "all registrations"):
            with self.subTest(label), tempfile.TemporaryDirectory() as tmpdir:
                names = ("orchestrator-stuck", "orchestrator-old")
                repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names, "Reviewed tooling release"))
                stuck = artifact_root / "releases" / "orchestrator-stuck"
                entry = Path(subprocess.run(["git", "-C", str(stuck), "rev-parse", "--absolute-git-dir"],
                                            capture_output=True, text=True, check=True).stdout.strip())
                blocked, kept = (entry / "logs", names[:1]) if label == "logs of one" else (entry.parent, names)
                blocked.chmod(0o555)
                self.addCleanup(lambda path=blocked: path.exists() and path.chmod(0o755))
                heads = {name: self._head(artifact_root, name) for name in kept}
                result, entries = self._prune(repo, artifact_root)

                self.assertEqual(result.returncode, 1)
                for name in kept:
                    self.assertFalse(entries[name]["removed"])
                    self.assertIn(f"no permission to delete from {blocked}", entries[name]["error"])
                    self.assertTrue((artifact_root / "releases" / name / "README").is_file())
                    self.assertEqual(self._head(artifact_root, name), heads[name])
                    self.assertEqual(self._locks(repo)[name], "Reviewed tooling release")
                self.assertEqual(entries["orchestrator-old"]["removed"], label == "logs of one")

                blocked.chmod(0o755)
                result, entries = self._prune(repo, artifact_root)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue(entries["orchestrator-stuck"]["removed"])
                self.assertNotIn("orchestrator-stuck", self._locks(repo))

    def _head(self, artifact_root: Path, name: str) -> str:
        return subprocess.run(["git", "-C", str(artifact_root / "releases" / name), "rev-parse", "HEAD"],
                              capture_output=True, text=True, check=True).stdout.strip()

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
        cases = {"remove": "worktree remove ", "first look": "/orchestrator-first status ", "last look": "/.removing-orchestrator-first/tree status "}
        real_git = lifecycle.run_git
        for label, failing in cases.items():
            with self.subTest(label), tempfile.TemporaryDirectory() as tmpdir:
                repo, artifact_root = self._repo_with_old_releases(
                    tmpdir, {"orchestrator-first": "Reviewed tooling release", "orchestrator-second": "Reviewed tooling release"})
                failures = []

                def run_git(*command, **options):
                    words = " ".join(command)
                    if "orchestrator-first" in words and failing in words and not failures:
                        failures.append(command)
                        raise BlockingIOError(errno.EAGAIN, "Resource temporarily unavailable")
                    return real_git(*command, **options)

                args = self._in_process(repo, artifact_root)
                with mock.patch.object(lifecycle, "run_git", side_effect=run_git):
                    code, entries = self._prune_in_process(args)

                self.assertEqual(len(failures), 1)
                self.assertEqual(code, 1)
                self.assertIn("Resource temporarily unavailable", entries["orchestrator-first"]["error"])
                self.assertFalse(entries["orchestrator-first"].get("removed", False))
                self.assertEqual(self._locks(repo)["orchestrator-first"], "Reviewed tooling release")
                self.assertTrue((args.releases_dir / "orchestrator-first" / "README").is_file())
                self.assertTrue(entries["orchestrator-second"]["removed"])
                last = json.loads(args.audit_log.read_text(encoding="utf-8").splitlines()[-1])
                self.assertEqual(last["mode"], "apply")
                self.assertEqual({item["release"]: item for item in last["releases"]}, entries)

    def test_a_git_that_hangs_costs_its_own_release_only(self) -> None:
        """The caller kills a pass that takes too long, and with it whoever would put the release back."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, dict.fromkeys(("orchestrator-stuck", "orchestrator-old"), "Reviewed tooling release"))
            config = {"paths": {"state_file": str(repo / ".orchestrator" / "state.json")}}
            with (self._git_shim(tmpdir, f"case \"$*\" in *'worktree remove'*orchestrator-stuck) {self.HANG}; exit 128;; esac"),
                  mock.patch.object(artifact_retention.sys, "executable", self._python(tmpdir)),
                  mock.patch.object(artifact_retention, "RELEASE_PRUNE_TIMEOUT", 14)):
                outcome = artifact_retention.prune_stale_releases(config, {"release_keep": 1})

            self.assertFalse(outcome["ok"])
            self.assertRegex(outcome["error"], r"orchestrator-stuck: git worktree remove timed out after \d+ seconds")
            self.assertEqual(outcome["releases"], ["orchestrator-old"])
            self.assertFalse((artifact_root / "releases" / "orchestrator-old").exists())
            self.assertTrue((artifact_root / "releases" / "orchestrator-stuck" / "README").is_file())
            self.assertEqual(self._locks(repo)["orchestrator-stuck"], "Reviewed tooling release")
            last = json.loads((artifact_root / ".orchestrator" / "release-lifecycle.jsonl").read_text(
                encoding="utf-8").splitlines()[-1])
            self.assertEqual({item["release"]: item.get("removed") for item in last["releases"]},
                             {"orchestrator-live": None, "orchestrator-stuck": False, "orchestrator-old": True})

    def test_a_git_that_hangs_after_doing_its_work_is_reported_as_it_left_things(self) -> None:
        real_command = lifecycle.worktree_command
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-old": "Reviewed tooling release"})

            def command(root, *words, seconds):
                self.assertLessEqual(seconds, 270 / 5)
                return real_command(root, *words, seconds=1)

            with (self._git_shim(tmpdir, f"case \"$*\" in *'worktree remove'*) $GIT \"$@\"; {self.HANG}; exit 128;; esac"),
                  mock.patch.object(lifecycle, "worktree_command", side_effect=command)):
                code, entries = self._prune_in_process(self._in_process(repo, artifact_root))
            self.assertEqual(code, 1)
            self.assertIn("timed out", entries["orchestrator-old"]["error"])
            self.assertTrue(entries["orchestrator-old"]["removed"])
            self.assertEqual(sorted(path.name for path in (artifact_root / "releases").glob("*orch*")), ["orchestrator-live"])
            self.assertNotIn("orchestrator-old", self._locks(repo))

    def test_the_time_limit_leaves_a_quarter_whatever_hangs(self) -> None:
        with mock.patch.object(lifecycle.time, "monotonic", return_value=100.0) as clock:
            limit = lifecycle.TimeLimit(270)
            while limit.allows_a_removal():  # The last one starts as late as it can.
                clock.return_value += 0.1
            self.assertGreater(clock.return_value - 100, 270 / 2)
            while limit.call() > 0:
                self.assertLessEqual(limit.call(), 270 / 5)
                clock.return_value += limit.call()
            self.assertLess(clock.return_value - 100, 270 * 0.76)

    def test_prune_starts_no_removal_it_may_have_to_break_off(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, dict.fromkeys(("orchestrator-first", "orchestrator-second"), "Reviewed tooling release"))
            args = self._in_process(repo, artifact_root)
            real_command, late = lifecycle.worktree_command, []

            def command(root, *words, **options):
                if words[0] == "remove" and not late:
                    late.append(words)
                    args.clock.work_ends = time.monotonic() + args.clock.share - 1
                return real_command(root, *words, **options)

            with mock.patch.object(lifecycle, "worktree_command", side_effect=command):
                code, entries = self._prune_in_process(args)
            self.assertEqual(code, 1)
            self.assertTrue(entries["orchestrator-first"]["removed"])
            self.assertFalse(entries["orchestrator-second"]["removed"])
            self.assertIn("no time left", entries["orchestrator-second"]["error"])
            self.assertEqual(self._locks(repo)["orchestrator-second"], "Reviewed tooling release")
            self.assertTrue(self._prune_in_process(args)[1]["orchestrator-second"]["removed"])

    def test_a_pass_that_is_told_to_stop_puts_the_release_back(self) -> None:
        """Restarting the supervisor ends whatever it runs, and a restart follows every activation.

        systemd sends the signal to every process at once. The supervisor raises
        where it waits for the pass, and does not wait long.
        """
        aside = "*'/.removing-orchestrator-stuck/tree {}'*"
        # Where the command hangs that the signal meets, and whether the release is aside by then.
        cases = {
            "git is asked about worktrees": ("*'worktree list'*", True),
            "git is asked for the state": (aside.format("status"), True),
            "git is asked for commits": (aside.format("rev-list"), True),
            "git drops its entry": ("*'worktree remove'*", True),
            "git drops its entry, from the supervisor": ("*'worktree remove'*", True),
            "nothing is aside yet": ("*--format=%W*", False),
            "nothing is aside yet, from the supervisor": ("*--format=%W*", False),
        }
        supervisor = ("import signal, sys; from control_plane.infra import artifact_retention as a\n"
                      "class Stop(BaseException): pass\n"
                      "def stop(*_): raise Stop\n"
                      "signal.signal(signal.SIGTERM, stop)\n"
                      "sys.executable = sys.argv[2]\n"
                      "try: a.prune_stale_releases({'paths': {'state_file': sys.argv[1]}}, {'release_keep': 1})\n"
                      "except Stop: sys.exit(143)")

        def prepare(label: str, tmpdir: Path) -> None:
            tmpdir.mkdir()
            self._repo_with_old_releases(
                str(tmpdir), {"orchestrator-stuck": "Reviewed tooling release", "orchestrator-old": "Reviewed tooling release"})
            hidden = tmpdir / "repo" / ".artifacts" / "releases" / ".removing-orchestrator-stuck"
            bin_dir = tmpdir / "bin"
            bin_dir.mkdir()
            for tool in ("git", "stat"):
                (bin_dir / tool).write_text(
                    # Not sh: dash forgets which signals it was told to hold.
                    f"#!/bin/bash\ncase \"$*\" in {cases[label][0]}) if [ -e {hidden} -o {tool} = stat ]; then\n"
                    f"touch {tmpdir}/begun; {self.HANG}; fi;; esac\nexec {shutil.which(tool)} \"$@\"\n", encoding="utf-8")
                (bin_dir / tool).chmod(0o755)
            self._python(str(tmpdir), "lifecycle.STOP_GRACE = 1; ")

        def stopped(label: str, tmpdir: Path) -> None:
            aside_by_then, repo, artifact_root = cases[label][1], tmpdir / "repo", tmpdir / "repo" / ".artifacts"
            begun, releases, python = tmpdir / "begun", artifact_root.resolve() / "releases", str(tmpdir / "python")
            hidden = releases / ".removing-orchestrator-stuck"
            command = ([sys.executable, "-c", supervisor, str(repo / ".orchestrator" / "state.json"), python] if "supervisor" in label else
                       [python, str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root), "--keep", "1", "--apply", "prune"])
            process = subprocess.Popen(command, cwd=SCRIPT.parents[1], start_new_session=True, stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL, env={**os.environ, "PATH": f"{tmpdir / 'bin'}{os.pathsep}{os.environ['PATH']}"})
            try:
                for _ in range(600):
                    if begun.exists():
                        break
                    time.sleep(0.05)
                self.assertEqual(hidden.exists(), aside_by_then)
                os.killpg(process.pid, signal.SIGTERM)
                asked = time.monotonic()
                code = process.wait(timeout=30)
                self.assertLess(time.monotonic() - asked, artifact_retention.RELEASE_PRUNE_STOP_TIMEOUT)
            finally:
                process.kill()
                process.wait()
            self.assertIn(code, (143, -signal.SIGTERM))
            self.assertFalse(hidden.exists())
            for name in ("orchestrator-stuck", "orchestrator-old"):
                self.assertEqual(self._locks(repo)[name], "Reviewed tooling release")
                self.assertTrue((releases / name / "README").is_file())
            last = json.loads((artifact_root / ".orchestrator" / "release-lifecycle.jsonl").read_text(
                encoding="utf-8").splitlines()[-1])
            if not aside_by_then:
                self.assertEqual(last["mode"], "activate")
                return
            self.assertEqual(last["mode"], "apply")
            entries = {item["release"]: item for item in last["releases"]}
            self.assertIn("timed out after", entries["orchestrator-stuck"]["error"])
            self.assertEqual(entries["orchestrator-old"]["error"], "not started, the pass was told to stop")
            self.assertFalse(entries["orchestrator-stuck"]["removed"] or entries["orchestrator-old"]["removed"])

        with tempfile.TemporaryDirectory() as tmpdir:
            places = {label: Path(tmpdir, str(number)) for number, label in enumerate(cases)}
            # All of them before the threads: a process that is started while another
            # one writes a command holds it open, and nobody can run it then.
            for label, place in places.items():
                prepare(label, place)
            with ThreadPoolExecutor(len(cases)) as pool:  # They mostly wait.
                results = {label: pool.submit(stopped, label, place) for label, place in places.items()}
            for label, result in results.items():
                with self.subTest(label):
                    result.result()

    def test_nothing_is_started_once_the_pass_was_told_to_stop(self) -> None:
        with (tempfile.TemporaryDirectory() as tmpdir, mock.patch.object(lifecycle, "told_to_stop", return_value=True),
              self.assertRaisesRegex(subprocess.SubprocessError, "told to stop")):
            lifecycle.run("touch", f"{tmpdir}/started")

    def test_a_filesystem_that_does_not_answer_stops_the_pass_before_it_begins(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-old": "Reviewed tooling release"})
            args = self._in_process(repo, artifact_root, time_limit=3)
            with self._git_shim(tmpdir, self.HANG):
                (Path(tmpdir) / "bin" / "git").rename(Path(tmpdir) / "bin" / "stat")
                with contextlib.redirect_stderr(io.StringIO()) as errors:
                    self.assertEqual(lifecycle.prune(args), 1)
            self.assertRegex(errors.getvalue(), "nothing was removed: .*'stat'.* timed out")
            self.assertEqual(self._locks(repo)["orchestrator-old"], "Reviewed tooling release")

    def test_a_request_to_stop_waits_for_what_must_not_be_broken_off(self) -> None:
        """In a process of its own, where no other thread can take the signal."""
        code = (f"import importlib.util, os, signal, sys; spec = importlib.util.spec_from_file_location('l', {str(SCRIPT)!r}); "
                "l = importlib.util.module_from_spec(spec); spec.loader.exec_module(l)\n"
                "with l.stop_signals_held():\n"
                "    os.kill(os.getpid(), int(sys.argv[1])); assert l.told_to_stop(); print('done', flush=True)\n"
                "print('not reached')")
        for number in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
            result = subprocess.run([sys.executable, "-c", code, str(int(number))], capture_output=True, text=True, check=False)
            self.assertEqual((result.returncode, result.stdout, result.stderr), (128 + number, "done\n", ""))
        with lifecycle.stop_signals_held():
            self.assertFalse(lifecycle.told_to_stop())
        self.assertFalse(signal.pthread_sigmask(signal.SIG_BLOCK, ()) & lifecycle.STOP_SIGNALS)

    def test_the_reviewed_entry_selects_only_what_was_reviewed(self) -> None:
        """`reviewed_release.py` checks the release itself, hands over no state, and then waits for the lock too."""
        tests = "tools/development-orchestrator/test_stub.py"

        def write(name: str, text: str = "not reviewed\n"):
            return lambda release: (release / name).write_text(text, encoding="utf-8")

        def commit(release: Path) -> None:
            subprocess.run(["git", "-C", str(release), "-c", "user.name=t", "-c", "user.email=t@example.invalid",
                            "commit", "-q", "--allow-empty", "-m", "moved"], check=True)

        def not_compared(flag: str, name: str = tests, text: str = "assert False\n"):
            def change(release: Path) -> None:
                subprocess.run(["git", "-C", str(release), "update-index", flag, name], check=True)
                write(name, text)(release)
                self.assertEqual(subprocess.run(["git", "-C", str(release), "status", "--porcelain"],
                                                capture_output=True, text=True, check=True).stdout, "")
            return change

        def on_a_branch(release: Path) -> None:
            subprocess.run(["git", "-C", str(release), "switch", "-qC", "same-commit"], check=True)

        nothing = lambda release: None  # noqa: E731
        # What happens before the entry is called, and while it waits.
        cases = {
            "unchanged": (nothing, nothing, None),
            "tests changed while it waited": (nothing, write(tests, "assert False\n"), "changed before it could be selected"),
            "tests changed before": (write(tests, "assert False\n"), nothing, "not as it was reviewed"),
            "ignored file among the tooling": (write("tools/development-orchestrator/ignored"), nothing, "not as it was reviewed"),
            "file elsewhere while it waited": (nothing, write("extra"), "changed before it could be selected"),
            "file elsewhere before": (write("ignored"), nothing, None),
            "commit while it waited": (nothing, commit, "changed before it could be selected"),
            "commit before": (commit, nothing, "not as it was reviewed"),
            "assumed unchanged while it waited": (nothing, not_compared("--assume-unchanged"), "changed before it could be selected"),
            "left out while it waited": (nothing, not_compared("--skip-worktree"), "changed before it could be selected"),
            "assumed unchanged before": (not_compared("--assume-unchanged"), nothing, "not as it was reviewed"),
            "left out elsewhere before": (not_compared("--skip-worktree", "README"), nothing, None),
            "left out elsewhere, changed again": (not_compared("--skip-worktree", "README"), write("README"), "changed before it could be selected"),
            "gone and assumed unchanged": (lambda release: (not_compared("--assume-unchanged")(release), (release / tests).unlink()), nothing, "missing 1 of its files"),
            "on a branch while it waited": (nothing, on_a_branch, "changed before it could be selected"),
            "on a branch before": (on_a_branch, nothing, "not as it was reviewed"),
        }
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {})
            args = self._in_process(repo, artifact_root)
            (repo / tests).parent.mkdir(parents=True)
            (repo / tests).write_text("assert True\n", encoding="utf-8")
            (repo / ".git" / "info" / "exclude").write_text("ignored\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", tests], check=True)
            commit(repo)
            head = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout
            target = args.releases_dir / f"orchestrator-{head[:12]}"
            files = args.manifest, args.audit_log
            for label, (before, meanwhile, refusal) in cases.items():
                with self.subTest(label):
                    subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach", str(target), head.strip()], check=True)
                    before(target)
                    contents = [file.read_bytes() for file in files]
                    with (mock.patch.object(lifecycle.fcntl, "flock", side_effect=lambda *_: meanwhile(target)),
                          contextlib.redirect_stdout(io.StringIO())):
                        if refusal is None:
                            lifecycle.select_release(args, target, verified=True, expected="orchestrator-live")
                            self.assertEqual((args.releases_dir / "active").resolve(), target)
                            # The way back asks nothing.
                            write(tests)(target)
                            lifecycle.select_release(args, args.releases_dir / "orchestrator-live", verified=False, expected=target.name)
                            lifecycle.select_release(args, target, verified=False, expected="orchestrator-live")
                            self._activate(repo, artifact_root, "orchestrator-live")
                        else:
                            with self.assertRaisesRegex(RuntimeError, refusal):
                                lifecycle.select_release(args, target, verified=True, expected="orchestrator-live")
                            self.assertEqual([file.read_bytes() for file in files], contents)
                    self.assertEqual((args.releases_dir / "active").resolve().name, "orchestrator-live")
                    subprocess.run(["git", "-C", str(repo), "worktree", "remove", "--force", str(target)], check=True)

    def test_a_selection_that_waits_for_git_or_the_lock_ends(self) -> None:
        """`reviewed_release.py` has stopped the supervisor, and starts the old release again when this fails."""
        with tempfile.TemporaryDirectory() as tmpdir, mock.patch.object(lifecycle, "SELECTION_LIMIT", 0.8):
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {"orchestrator-other": None})
            head = self._head(artifact_root, "orchestrator-other")
            args = self._in_process(repo, artifact_root, release="orchestrator-other", skip_verify=True)
            target = args.releases_dir / f"orchestrator-{head[:12]}"
            subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach", str(target), head], check=True)
            before = args.manifest.read_bytes(), args.audit_log.read_bytes(), lifecycle.identity_of(args.releases_dir / "active")

            def refused(reason: str, call) -> None:
                began = time.monotonic()
                with contextlib.redirect_stderr(io.StringIO()), self.assertRaisesRegex(RuntimeError, reason):
                    call()
                self.assertLess(time.monotonic() - began, 10)
                self.assertEqual((args.manifest.read_bytes(), args.audit_log.read_bytes(), lifecycle.identity_of(args.releases_dir / "active")), before)
                with lifecycle.activation_lock(args.releases_dir) as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)  # It is free again.

            def reviewed() -> None:
                lifecycle.select_release(args, target, verified=True, expected="orchestrator-live")

            for name, call in ((target.name, reviewed), ("orchestrator-other", lambda: lifecycle.activate(args))):
                seen = Path(tmpdir) / f"seen-{name}"
                script = f"case \"$*\" in *'{name} status '*) if [ -e {seen} ]; then {self.HANG}; else touch {seen}; fi;; esac"
                with tempfile.TemporaryDirectory(dir=tmpdir) as bin_dir, self._git_shim(bin_dir, script):
                    refused("git did not answer in time", call)
            with lifecycle.activation_lock(args.releases_dir) as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                began = time.monotonic()
                with self.assertRaisesRegex(RuntimeError, "locked by another activation or a prune"):
                    reviewed()
                self.assertLess(time.monotonic() - began, 10)
            with contextlib.redirect_stdout(io.StringIO()), mock.patch.object(lifecycle, "SELECTION_LIMIT", 60):
                reviewed()
            self.assertEqual((args.releases_dir / "active").resolve(), target)

    def test_activation_compares_what_changed_files_hold(self) -> None:
        """A file that already differed from its commit looks the same to `git status`."""
        def write(name: str, text: str):
            return lambda release: (release / name).write_text(text, encoding="utf-8")

        def bytecode(release: Path, content: bytes) -> None:
            cache = release / "tools" / "development-orchestrator" / "__pycache__"
            cache.mkdir(exist_ok=True)
            (cache / "helper.cpython-312.pyc").write_bytes(content)

        stub = "tools/development-orchestrator/test_stub.py"
        # What was there to verify, and what became of it while activation waited.
        cases = {
            "tracked": (write("README", "v1\n"), write("README", "v2\n"), False),
            "back to the commit": (write("README", "v1\n"), write("README", "base\n"), False),
            "mode": (write("README", "v1\n"), lambda release: (release / "README").chmod(0o755), False),
            "not compared": (lambda release: None, lambda release: (
                subprocess.run(["git", "-C", str(release), "update-index", "--skip-worktree", "README"], check=True),
                write("README", "v2\n")(release)), False),
            "untracked": (write(os.fsdecode(b"\xe9xtra"), "v1\n"), write(os.fsdecode(b"\xe9xtra"), "v2\n"), False),
            "renamed": (lambda release: subprocess.run(["git", "-C", str(release), "mv", "README", "READ"], check=True),
                        write("READ", "v2\n"), False),
            "link": (lambda release: (release / "link").symlink_to("README"),
                     lambda release: ((release / "link").unlink(), (release / "link").symlink_to("tools")), False),
            "repository inside": (lambda release: subprocess.run(["git", "init", "-q", str(release / "inner")], check=True)
                                  and write("inner/file", "v1\n")(release), write("inner/file", "v2\n"), False),
            "new": (lambda release: None, write("extra", "v1\n"), False),
            "ignored tooling": (lambda release: None, write(stub, "raise SystemExit('not this one')\n"), False),
            "same": (write("README", "v1\n"), write("README", "v1\n"), True),
            "same repository inside": (lambda release: subprocess.run(["git", "init", "-q", str(release / "inner")], check=True),
                                       write("inner/.git/description", "of no matter\n"), True),
            # The tests write these two themselves.
            "ignored elsewhere": (lambda release: None, write("ai-status.json", "{}\n"), True),
            # Not left to the verification: a reviewed activation runs without writing any.
            "bytecode": (lambda release: bytecode(release, b"old"), lambda release: bytecode(release, b"new"), True),
        }
        for label, (prepare, change, selected) in cases.items():
            with self.subTest(label), tempfile.TemporaryDirectory() as tmpdir:
                repo, artifact_root = self._repo_with_release(tmpdir, "orchestrator-old")
                (repo / ".git" / "info" / "exclude").write_text("tools/\nai-status.json\n", encoding="utf-8")
                args = self._in_process(repo, artifact_root, release="orchestrator-old",
                                        skip_verify=False, integration_ref="dev")
                subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach",
                                str(args.releases_dir / "orchestrator-live"), "HEAD"], check=True)
                self._activate(repo, artifact_root, "orchestrator-live")
                before = args.manifest.read_bytes(), args.audit_log.read_bytes()
                release = args.releases_dir / "orchestrator-old"
                prepare(release)
                with (mock.patch.object(lifecycle.fcntl, "flock", side_effect=lambda *_: change(release)),
                      mock.patch.object(lifecycle, "verify_release", return_value=(True, "Ran 1 test")),
                      contextlib.redirect_stdout(io.StringIO()) as printed):
                    if selected:
                        self.assertEqual(lifecycle.activate(args), 0)
                    else:
                        with self.assertRaisesRegex(RuntimeError, "changed before it could be selected"):
                            lifecycle.activate(args)
                self.assertIn("verified orchestrator-old: Ran 1 test", printed.getvalue())
                self.assertEqual((args.releases_dir / "active").resolve().name,
                                 "orchestrator-old" if selected else "orchestrator-live")
                if not selected:
                    self.assertEqual((args.manifest.read_bytes(), args.audit_log.read_bytes()), before)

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
