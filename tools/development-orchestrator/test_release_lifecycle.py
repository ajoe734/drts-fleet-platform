import fcntl
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest import mock


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "tools" / "development-orchestrator" / "bin" / "release-lifecycle.py"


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
