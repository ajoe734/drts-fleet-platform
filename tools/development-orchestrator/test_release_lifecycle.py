import contextlib
import errno
import importlib.util
import io
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock


ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "tools" / "development-orchestrator" / "bin" / "release-lifecycle.py"
_spec = importlib.util.spec_from_file_location("release_lifecycle", SCRIPT)
LIFECYCLE = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(LIFECYCLE)


def release_name(name: str) -> str:
    """Retention looks for names host-wide, and other runs of this suite share the host."""
    return f"orchestrator-{name}-{os.getpid()}"


def showing(*processes: Path):
    """Let retention see only these: a command anyone runs on the host may quote `releases/active`."""
    real = Path.iterdir
    return mock.patch.object(Path, "iterdir", lambda path: iter(processes) if path == Path("/proc") else real(path))


def children() -> list[Path]:
    found = []
    for stat in Path("/proc").glob("[0-9]*/stat"):
        try:
            if int(stat.read_bytes().rpartition(b")")[2].split()[1]) == os.getpid():
                found.append(stat.parent)
        except OSError:
            pass
    return found


def prune(repo: Path, artifact_root: Path, *options: str) -> tuple[subprocess.CompletedProcess, dict[str, dict]]:
    """The command itself, run here so that `showing` applies."""
    argv = [str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root), "--keep", "1", *options, "prune"]
    out, err = io.StringIO(), io.StringIO()
    with mock.patch.object(sys, "argv", argv), showing(*children()), \
            contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = LIFECYCLE.main()
    result = subprocess.CompletedProcess(argv, code, out.getvalue(), err.getvalue())
    return result, {item["release"]: item for item in json.loads(result.stdout)["releases"]}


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
            release = artifact_root / "releases" / release_name("old")
            active_release = artifact_root / "releases" / release_name("new")
            release.parent.mkdir(parents=True)
            subprocess.run(["git", "-C", str(repo), "worktree", "add", "--detach", str(release), "HEAD"], check=True)
            subprocess.run(["git", "-C", str(repo), "worktree", "add", "--detach", str(active_release), "HEAD"], check=True)
            old_timestamp = release.stat().st_mtime - 2 * 86400
            os.utime(release, (old_timestamp, old_timestamp))
            subprocess.run([str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root), "activate", "--skip-verify", release_name("new")], check=True)
            result, entries = prune(repo, artifact_root)
            self.assertEqual(result.returncode, 0, result.stderr)
            entry = entries[release_name("old")]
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
        for age, (name, reason) in enumerate({release_name("live"): None, **locks}.items()):
            lock = [] if reason is None else ["--lock", "--reason", reason] if reason else ["--lock"]
            subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach", *lock,
                            str(releases / name), "HEAD"], check=True)
            stamp = (releases / name).stat().st_mtime - age * 2 * 86400
            os.utime(releases / name, (stamp, stamp))
        activated = subprocess.run([str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root),
                                    "activate", "--skip-verify", release_name("live")],
                                   capture_output=True, text=True, check=False)
        self.assertEqual(activated.returncode, 0, activated.stderr)
        return repo, artifact_root

    def test_prune_keeps_every_locked_release_and_still_removes_the_rest(self) -> None:
        """`git worktree remove` refuses a locked tree.

        The first one ended the pass, and 31 releases, 4.4 GB, sat behind it
        on 2026-12-30. A lock means keep, whatever reason it carries.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            locks = {release_name("a"): "Reviewed tooling release", release_name("b"): "", release_name("c"): "keep"}
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {**locks, release_name("old"): None})
            result, entries = prune(repo, artifact_root, "--apply")

            self.assertEqual(result.returncode, 0, result.stderr)
            for name in locks:
                self.assertEqual(entries[name]["reason"], "locked")
                self.assertTrue((artifact_root / "releases" / name / "README").is_file(), name)
            listed = subprocess.run(["git", "-C", str(repo), "worktree", "list", "--porcelain"],
                                    capture_output=True, text=True, check=True).stdout
            self.assertEqual(listed.count("\nlocked"), 3)
            self.assertTrue(entries[release_name("old")]["removed"])
            self.assertFalse((artifact_root / "releases" / release_name("old")).exists())

    def test_prune_keeps_a_release_a_process_still_runs_from(self) -> None:
        """On 2026-12-30 this deleted the tree under the live dashboard."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, {release_name("served"): None})
            served = artifact_root / "releases" / release_name("served")
            process = subprocess.Popen(["sleep", "60"], cwd=served)
            try:
                result, entries = prune(repo, artifact_root, "--apply")
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(entries[release_name("served")]["reason"], "in_use")
                self.assertTrue(served.is_dir())
            finally:
                process.kill()
                process.wait()

            _, entries = prune(repo, artifact_root, "--apply")
            self.assertTrue(entries[release_name("served")]["removed"])

    def test_prune_keeps_what_a_process_started_through_the_pointer_may_use(self) -> None:
        """Both services name only `releases/active`, which has moved on since.

        They come up through scripts that end in `exec`, so the pid tells when
        the script began and not which release was there when the service did.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            service = Path(tmpdir) / "repo" / ".artifacts" / "releases" / "active" / "service.py"
            process = subprocess.Popen(
                ["sh", "-c", 'echo ready; read _; exec "$@"', "sh", sys.executable, "-c",
                 "import sys; print('up', flush=True); sys.stdin.read()", str(service)],
                cwd="/", stdin=subprocess.PIPE, stdout=subprocess.PIPE)
            try:
                process.stdout.readline()
                repo, artifact_root = self._repo_with_old_releases(tmpdir, {release_name("old"): None})
                releases = artifact_root / "releases"
                process.stdin.write(b"\n")
                process.stdin.flush()
                self.assertEqual(process.stdout.readline(), b"up\n")
                for name in (release_name("later"), release_name("new")):
                    subprocess.run(["git", "-C", str(repo), "worktree", "add", "-q", "--detach",
                                    str(releases / name), "HEAD"], check=True)
                for _ in range(2):  # Twice, so the first release is no longer the rollback target.
                    for name in (release_name("later"), release_name("new")):
                        subprocess.run([str(SCRIPT), "--repo-root", str(repo), "--artifact-root", str(artifact_root),
                                        "activate", "--skip-verify", name], capture_output=True, check=True)
                manifest = artifact_root / "orchestrator-release.json"
                state = json.loads(manifest.read_text(encoding="utf-8"))
                manifest.write_text(json.dumps({**state, "previous": []}), encoding="utf-8")
                unused = [release_name("live"), release_name("old"), release_name("later")]
                _, entries = prune(repo, artifact_root, "--min-age-hours", "0", "--apply")
                self.assertEqual([entries[name]["reason"] for name in unused], ["in_use"] * 3)
            finally:
                process.kill()
                process.communicate()

            _, entries = prune(repo, artifact_root, "--min-age-hours", "0", "--apply")
            self.assertTrue(all(entries[name]["removed"] for name in unused))

    def test_every_way_to_start_from_a_release_counts_as_using_it(self) -> None:
        """Each of these served pages until retention took the release away.

        Only the text a process was started with tells them apart: a path relative
        to somewhere, through a link kept elsewhere, one entry in a list, in quotes
        inside a program, or a command name the kernel cut short.
        """
        old, spare = release_name("old"), release_name("spare")
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {old: None, spare: None})
            releases = artifact_root / "releases"
            alias = Path(tmpdir) / "alias"
            alias.symlink_to(releases)
            other = Path(tmpdir) / "other"
            (other / "active").mkdir(parents=True)
            links = Path(tmpdir) / "links"
            links.mkdir()
            exited = f"/proc/{int(Path('/proc/sys/kernel/pid_max').read_text()) + 1}"
            for name, target in {"old": releases / old, "it's a:b=c": releases / old, "a=b": releases / old, "file": releases / old / "README", "line\nbreak": releases / old, "two words": releases / old,
                                 "active": "../repo/.artifacts/releases/active", "again": "active",
                                 "through": "/proc/self/cwd/old", "thread": "/proc/thread-self/cwd/old",
                                 "mine": "/proc/self/cwd", "process": "/proc/self", "first": "process/./cwd", "round": "/proc/self/cwd/round/on",
                                 "left": f"{exited}/cwd", "way": "left/old", "was\nthere": "active/gone", "opened": "/proc/self/fd/3/old",
                                 "elsewhere": repo, "loop": "loop"}.items():
                (links / name).symlink_to(target)
            for name in ("no where\nconfig=1", "old:here", "old,here", "way:here"):
                (links / name).mkdir()
            shut = Path(tmpdir) / "shut"
            shut.mkdir()
            (shut / "old").symlink_to(releases / old)
            shut.chmod(0o111)  # Its names lead on, but nobody can list them.
            ours = os.open(other, os.O_RDONLY)  # Not open in the processes below.
            self.addCleanup(os.close, ours)
            fooled = Path(tmpdir) / "fooled"
            (fooled / "active").mkdir(parents=True)
            (fooled / "releases").symlink_to(f"/proc/self/fd/{ours}")
            odd_name = Path(tmpdir) / "python3-儀表板"  # Cut at 15 bytes, inside the last character.
            odd_name.symlink_to(shutil.which("sh"))

            def in_use(argument: str = "", cwd: Path = Path("/"), paths: str = "", shell: str = "sh",
                       moved: bool | Path | None = False, program: str = "", argv: tuple[str, ...] = ()) -> set[str]:
                process = subprocess.Popen(
                    argv or [shell, "-c", program + "echo ready; read _", "sh", argument],
                    cwd=cwd, env={"PATH": os.environ["PATH"], "PYTHONPATH": paths},
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE)

                shown = Path("/proc") / str(process.pid)
                try:
                    said = process.stdout.readline().decode().strip()
                    if said.isdigit():
                        shown = shown.parent / said
                    if moved is not False:  # One that really moved would count as a user of every other run's releases.
                        real, shown = shown, Path(tmpdir) / "moved" / shown.name
                        shown.mkdir(parents=True)
                        if moved:
                            (shown / "cwd").symlink_to("/" if moved is True else moved)
                        for name in ("cmdline", "environ", "stat"):
                            (shown / name).symlink_to(real / name)
                    with showing(shown):
                        used, unread = LIFECYCLE.releases_in_use(releases, LIFECYCLE.survey(releases, {})[0], manifest)
                    self.assertIsNone(unread)
                    return used & {old, spare}
                finally:
                    process.communicate()

            either, service, odd = {old, spare}, "tools/service.py", f"{links}/it's a:b=c"
            attached = "-cimport sys; print('ready', flush=True); sys.stdin.read()\n"
            manifest: dict = {}  # The last activation is later than any start.
            for label, expected, start in [
                ("relative to the repository", either, {"argument": f".artifacts/releases/active/{service}", "cwd": repo}),
                ("relative to the releases", either, {"argument": f"active/{service}", "cwd": releases}),
                ("relative, up and down again", either, {"argument": f"../../.artifacts/releases/active/{service}", "cwd": releases}),
                ("relative, and has left since", either, {"argument": f"releases/active/{service}", "cwd": artifact_root, "moved": True}),
                ("relative to the releases, and has left since", either, {"argument": f"active/{service}", "cwd": releases, "moved": True}),
                ("relative, and nobody knows to what", either, {"argument": f"releases/active/{service}", "cwd": artifact_root, "moved": None}),
                ("relative, has left since, and only we find it there", either, {"argument": f"releases/active/{service}", "cwd": artifact_root, "moved": fooled}),
                ("by another path", either, {"argument": f"{alias}/active/{service}"}),
                ("a list of paths, relative", either, {"paths": "/nowhere:releases/active:/also", "cwd": artifact_root}),
                ("a list of paths, first", {old}, {"paths": f"{releases / old}:{repo}"}),
                ("a list of paths, last", {old}, {"paths": f"{repo}:{releases / old}"}),
                ("a list of paths, relative to a release", {old}, {"paths": f"releases/{old}:/also", "cwd": artifact_root}),
                ("a list of paths, before a line break", either, {"paths": ".artifacts/releases/active:/nowhere\n", "cwd": repo}),
                ("a list of paths, after a line break", either, {"paths": "no where\n:.artifacts/releases/active", "cwd": repo}),
                ("a list of paths with a line break, a link", {old}, {"paths": f"{links}/it's a:/nowhere\n:{links}/a=b"}),
                ("a list of paths with a line break, and has left since", either, {"paths": "releases/active:/nowhere\n", "cwd": artifact_root, "moved": True}),
                ("a list of paths with a line break, below a name", either, {"paths": "/no where\nold=/nowhere:.artifacts/releases/active", "cwd": repo}),
                ("a list of paths, and a folder has the name of two", {old}, {"paths": "old:here", "cwd": links}),
                ("a list of paths with a line break, and a folder has the name of two", {old}, {"paths": "/nowhere\n:old:here", "cwd": links}),
                ("a list with a line break, and a folder has the name of two", {old}, {"argument": "no where\nconfig=1:old:here", "cwd": links}),
                ("a list with commas, and a folder has the name of two", {old}, {"argument": f"--directories={links}/old,here"}),
                ("a list with a line break, as an option", either, {"argument": "--directories=/no where\n,.artifacts/releases/active", "cwd": repo}),
                ("a list with a line break, of plain names", {old}, {"argument": "links/old:nowhere\n", "cwd": Path(tmpdir)}),
                ("a list with a line break, in a short option", {old}, {"argument": f"-I{links}/old:/nowhere\n"}),
                ("a list with a line break, beside words", either, {"argument": "no where\n:.artifacts/releases/active", "cwd": repo}),
                ("a list with a line break, between words", either, {"argument": "see\nhere:.artifacts/releases/active:or\nthere", "cwd": repo}),
                ("a list with a line break, a link of two words", {old}, {"argument": "/nowhere\n:links/two words", "cwd": Path(tmpdir)}),
                ("a list with a line break, of named values", either, {"argument": "name=our pages\n,source=.artifacts/releases/active", "cwd": repo}),
                ("a list with a line break, and has left since", either, {"argument": "no where\n:releases/active", "cwd": artifact_root, "moved": True}),
                ("a list with a line break, in a short option, and has left since", either, {"argument": "-Ireleases/active:no where\n", "cwd": artifact_root, "moved": True}),
                ("a short option, and has left since", either, {"argument": "-Ireleases/active", "cwd": artifact_root, "moved": True}),
                ("a list with a line break, in a name like a value", {old}, {"argument": "no where\nconfig=1:old", "cwd": links}),
                ("a list with a line break, in a name like a value, further on", {old}, {"argument": "nowhere\nkey=v,old,./no where\nconfig=1", "cwd": links}),
                ("a list with a line break, below a name like a value", {old}, {"argument": "no where\nconfig=1/gone:old", "cwd": links}),
                ("a list with a line break, after a path", either, {"argument": "--directories=old:no\nkey=v:active", "cwd": links}),
                ("a list with a line break, after a path in a short option", either, {"argument": "-Iold:no\nkey=v:active", "cwd": links}),
                ("a link with a line break", {old}, {"argument": f"{links}/line\nbreak"}),
                ("a link with a line break, on the way", {old}, {"argument": f"--set=script={links}/line\nbreak/{service}"}),
                ("a link with a line break, in a short option", {old}, {"argument": f"-d{links}/line\nbreak"}),
                ("a link with a line break, in a list", {old}, {"argument": f"/nowhere,{links}/line\nbreak:/also"}),
                ("a link with a line break, to what is gone by now", either, {"argument": f"{links}/was\nthere"}),
                ("a link with a line break, in its own folder", {old}, {"argument": "/proc/self/./cwd/line\nbreak", "cwd": links}),
                ("a link with a line break, in the folder of its first thread", {old}, {"argument": f"--directory=/proc/thread-self/../../cwd/line\nbreak/{service}", "cwd": links}),
                ("a link with a line break, through a link to its own folder", {old}, {"argument": f"{links}/mine/line\nbreak", "cwd": links}),
                ("a link with a line break, through two links to its own folder", {old}, {"paths": f"/nowhere:{links}/first/line\nbreak", "cwd": links}),
                ("a link with a line break, through a relative link to its own folder", {old}, {"argument": "mine/line\nbreak", "cwd": links}),
                ("a link with a line break, in an open folder", {old}, {"argument": "/proc/self/fd/3/line\nbreak", "program": f"exec 3<{links}; "}),
                ("a link with a line break, in an open folder, by its other name", {old}, {"argument": "/dev/fd/3/line\nbreak", "program": f"exec 3<{links}; "}),
                ("a link with a line break, in the folder of a process that has exited", {old}, {"argument": f"{exited}/./cwd/line\nbreak", "cwd": links}),
                ("its own folder", either, {"argument": f"/proc/self/cwd/.artifacts/releases/active/{service}", "cwd": repo}),
                ("the folder of its first thread", {old}, {"argument": "--directory=/proc/thread-self/cwd/old", "cwd": links}),
                ("an open folder of its first thread", {old}, {"argument": "/proc/thread-self/fd/3/old", "program": f"exec 3<{links}; "}),
                ("a link through its own folder", {old}, {"argument": f"{links}/through", "cwd": links}),
                ("a link through the folder of its first thread", {old}, {"argument": f"{links}/thread", "cwd": links}),
                ("the folder of a process that has exited", {old}, {"argument": f"{exited}/cwd/old", "cwd": links}),
                ("the folder of a thread that has exited", {old}, {"argument": f"{exited}/task/1/cwd/old", "cwd": links}),
                ("the root of a process that has exited", {old}, {"argument": f"{exited}/root{links}/old"}),
                ("the root of a process that has exited, from elsewhere", {old}, {"argument": f"{exited}/root{links}/old", "cwd": repo}),
                ("the folder of a process that has exited, in other words", {old}, {"argument": f"{exited}/task/../cwd//./old", "cwd": links}),
                ("a link to the folder of a process that has exited", either, {"argument": f"{links}/left/releases/active/{service}", "cwd": artifact_root}),
                ("a link to the folder of a process that has exited, and has left since", either, {"argument": f"{links}/left/releases/active/{service}", "cwd": artifact_root, "moved": True}),
                ("a link through the folder of a process that has exited, and a folder has the name of two", {old}, {"argument": f"{links}/way:here", "cwd": links}),
                ("a list of paths, in the folder of a process that has exited, and has left since", either, {"paths": f"{exited}/cwd/releases/active:/also", "cwd": artifact_root, "moved": True}),
                ("an open folder of a process that has exited", {old}, {"argument": f"{exited}/fd/3/old", "cwd": links}),
                ("an open folder that is closed now", {old}, {"paths": "/nowhere:/dev/fd/99/old", "cwd": links}),
                ("the folder of a process that has exited, and has left since", either, {"argument": f"{exited}/cwd/releases/active/{service}", "cwd": artifact_root, "moved": True}),
                ("inside quotes", {old}, {"argument": f"sys.path.insert(0, '{releases / old}')"}),
                ("a link to a release", {old}, {"argument": f"{links}/old/{service}"}),
                ("a link to a release, relative", {old}, {"argument": f"links/old/{service}", "cwd": Path(tmpdir)}),
                ("a link to a release, in a list", {old}, {"paths": f"/nowhere:{links}/a=b"}),
                ("a link into a release, as an option", {old}, {"argument": f"--directory={links}/file"}),
                ("a link into a release, as part of an option", {old}, {"argument": f"--set=pages={links}/file"}),
                ("a link with an odd name", {old}, {"argument": f"--directory={links}/it's a:b=c"}),
                ("a link to the pointer", either, {"argument": f"{links}/active/{service}"}),
                ("a link to a link to the pointer", either, {"argument": f"{links}/again"}),
                ("a link in quotes", either, {"argument": f"sys.path.insert(0, '{links}/active')"}),
                ("a link with an odd name, in quotes", {old}, {"argument": f"open('{links}/a=b')"}),
                ("relative, in quotes", either, {"argument": f"run_path('.artifacts/releases/active/{service}')", "cwd": repo}),
                ("relative to a release, in quotes", {old}, {"argument": f'sys.path.insert(0, ".artifacts/releases/{old}")', "cwd": repo}),
                ("relative to the releases, in quotes", {old}, {"argument": f"sys.path.insert(0, '{old}')", "cwd": releases}),
                ("relative, in quotes, and has left since", either, {"argument": "sys.path.insert(0, 'releases/active')", "cwd": artifact_root, "moved": True}),
                ("a release in quotes, and has left since", {old}, {"argument": f"sys.path.insert(0, 'releases/{old}')", "cwd": artifact_root, "moved": True}),
                ("a list of paths, in quotes", either, {"argument": "path = '/nowhere:.artifacts/releases/active'", "cwd": repo}),
                ("in a program of many lines", either, {"program": f"# it's\n: '.artifacts/releases/active/{service}'\n", "cwd": repo}),
                ("in a program that is part of the option", either, {"argv": (sys.executable, "-S", attached + f"'.artifacts/releases/active/{service}'"), "cwd": repo}),
                ("an apostrophe between double quotes", {old}, {"program": f': "{odd}/{service}"\n'}),
                ("an apostrophe between double quotes, at the end", {old}, {"argument": f'sys.path.insert(0, "{odd}")'}),
                ("an apostrophe after a backslash", {old}, {"program": ': "' + odd.replace("'", "\\'") + '"\n'}),
                ("without quotes, in a program", {old}, {"program": f": {links}/file; "}),
                ("a link by its name alone, in a program", {old}, {"program": ": old; ", "cwd": links}),
                ("in a directory that cannot be listed", {old}, {"argument": f"sys.path.insert(0, '{shut}/old')"}),
                ("a list with commas", {old}, {"argument": f"--directories=/nowhere,{links}/old,/also"}),
                ("the value of a short option", {old}, {"argument": f"-d{links}/old"}),
                ("a link elsewhere", set(), {"argument": f"{links}/elsewhere/{service}"}),
                ("a link that leads nowhere", set(), {"argument": f"{links}/loop/{service}"}),
                ("a path below a file", set(), {"argument": f"{repo}/README/{service}"}),
                ("a name that is too long", set(), {"argument": f"{repo}/{'long' * 100}/{service}"}),
                ("a link that leads nowhere, before a line break", set(), {"argument": f"{links}/loop/line\nbreak"}),
                ("a sentence", set(), {"argument": "note='see .artifacts/releases/active first'", "cwd": repo}),
                ("a command name that is not UTF-8", either, {"argument": f"{releases}/active/{service}", "shell": str(odd_name)}),
                ("a pointer elsewhere", set(), {"argument": f"active/{service}", "cwd": other}),
                ("another folder, and has left since", set(), {"argument": f"jobs/active/{service}", "cwd": Path(tmpdir), "moved": True}),
                ("the word alone", set(), {"argument": "active"}),
                ("a prompt", set(), {"argument": f"argv=active/{service}\nplease check"}),
                ("a prompt that begins with a list", set(), {"argument": f"- run_path('.artifacts/releases/active/{service}')\n- fails", "cwd": repo}),
                ("a prompt that begins with a path", set(), {"argument": f".artifacts/releases/active/{service} fails\nplease check", "cwd": repo}),
                ("a prompt that quotes a list", set(), {"argument": "please check\nPATH=/nowhere:.artifacts/releases/active:/also\nthanks", "cwd": repo}),
                ("a prompt that quotes a list, and a folder has the name of two", set(), {"argument": "please check\nPATH=/nowhere:old:here\nthanks", "cwd": links}),
                ("a prompt that quotes the folder of a process", set(), {"argument": "run /proc/self/cwd/.artifacts/releases/active, then\nsee '/proc/self/cwd/.artifacts/releases/active/x'", "cwd": repo}),
                ("a prompt that begins with the folder of a process", set(), {"argument": "'/proc/self/./cwd/.artifacts/releases/active' fails\nsee /proc/self/./cwd/.artifacts/releases/active, too", "cwd": repo}),
                ("a prompt that begins with the folder of a process that has exited", set(), {"argument": f"{exited}/./cwd/.artifacts/releases/active fails\nplease check", "cwd": repo}),
                ("a link that leads through its own folder to itself", set(), {"argument": "round/line\nbreak", "cwd": links}),
                ("a prompt that quotes an option", set(), {"argument": "please run\n  --path=/nowhere:.artifacts/releases/active:/also\nthanks", "cwd": repo}),
                ("a prompt that quotes a variable", set(), {"argument": "see no where\nconfig=1:old", "cwd": links}),
                ("a prompt that names a path, then quotes a list", set(), {"argument": "fails at:elsewhere:12\nPATH=/nowhere:old", "cwd": links}),
                ("a prompt with a path among words", set(), {"argument": "two things, please: see .artifacts/releases/active, then\nsay why", "cwd": repo}),
                ("a prompt with a path to a line", set(), {"argument": "--prompt=see .artifacts/releases/active:12,\n.artifacts/releases/active, and so on", "cwd": repo}),
                ("a variable with quotes", set(), {"paths": f"run_path('.artifacts/releases/active/{service}')\nfails", "cwd": repo}),
                ("a prompt with quotes", set(), {"argument": f"run_path('.artifacts/releases/active/{service}')\nfails", "cwd": repo}),
            ]:
                with self.subTest(label):
                    self.assertEqual(in_use(**start), expected)

            (other / "old").symlink_to(releases / spare)
            both = [subprocess.Popen(["sh", "-c", f"exec 3<{folder}; echo ready; read _", "sh", f"{links}/opened"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) for folder in (links, other)]
            try:
                self.assertEqual([process.stdout.readline() for process in both], [b"ready\n"] * 2)
                with showing(*(Path("/proc") / str(process.pid) for process in both)):
                    used, unread = LIFECYCLE.releases_in_use(releases, LIFECYCLE.survey(releases, {})[0], manifest)
                self.assertEqual((used & either, unread), (either, None), "one path, and each goes through its own folder")
            finally:
                for process in both:
                    process.communicate()

            through_pointer = {"argument": f"{releases}/active/{service}"}
            with mock.patch.object(LIFECYCLE, "loaded_since", side_effect=ValueError):
                self.assertEqual(in_use(**through_pointer), either, "alive, but its start is unknown")
            with mock.patch.object(LIFECYCLE, "loaded_since", side_effect=ProcessLookupError):
                self.assertEqual(in_use(**through_pointer), set(), "it has exited")
            manifest["activated_at"] = "2020-01-01T00:00:00+00:00"
            self.assertEqual(in_use(**through_pointer, shell=str(odd_name)), set(), "started after the last activation")
            fork = "import os, sys\nchild = os.fork()\nif child: print(child, flush=True); os.wait()\nelse: sys.stdin.read()"
            self.assertEqual(in_use(argv=(sys.executable, "-S", "-c", fork, through_pointer["argument"])), either,
                             "a fork that never turned into another program runs what its parent had loaded")

    def test_a_dashboard_keeps_serving_until_it_stops(self) -> None:
        """It finds its folder once, at the start, so a removed release is a 404 for every page."""
        dashboard = str(ROOT / "tools" / "development-orchestrator" / "bin" / "dashboard_server.py")
        linked, quoted, broken, spare = names = [release_name(name) for name in ("linked", "quoted", "broken", "spare")]
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names))
            link = Path(tmpdir) / "pages" / "link"
            link.parent.mkdir()
            link.symlink_to(artifact_root / "releases" / linked)
            (repo / "pages\npreview").symlink_to(artifact_root / "releases" / broken)
            program = (f"import runpy, sys; sys.argv += ['--directory', '.artifacts/releases/{quoted}']; "
                       f"runpy.run_path({dashboard!r}, run_name='__main__')")
            servers = {}
            try:
                for name, start in {linked: [dashboard, "--directory", str(link)], quoted: ["-c", program],
                                    broken: [dashboard, "--directory", "/proc/self/./cwd/pages\npreview"]}.items():
                    with socket.socket() as free:
                        free.bind(("127.0.0.1", 0))
                        port = free.getsockname()[1]
                    server = subprocess.Popen([sys.executable, "-B", *start, "--port", str(port)],
                                              cwd=repo, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    servers[name] = (server, f"http://127.0.0.1:{port}/README")

                def page(name: str) -> bytes:
                    for _ in range(200):
                        try:
                            with urllib.request.urlopen(servers[name][1], timeout=5) as response:
                                return response.read()
                        except urllib.error.HTTPError as error:
                            return str(error).encode()
                        except OSError:
                            time.sleep(0.05)  # Not listening yet.
                    return b"no answer"

                for name in servers:
                    self.assertEqual(page(name), b"release test\n", name)
                if os.geteuid():  # Nothing is closed to root.
                    for mode in (0o400, 0):
                        link.parent.chmod(mode)
                        result, entries = prune(repo, artifact_root, "--apply")
                        self.assertEqual((result.returncode, entries[quoted]["reason"], entries[broken]["reason"]), (1, "in_use", "in_use"))
                        self.assertEqual([entries[name]["reason"] for name in (linked, spare)], ["process_unreadable"] * 2)
                        self.assertEqual(page(linked), b"release test\n")
                link.parent.chmod(0o100)  # It cannot be listed, but the link can be read.
                _, entries = prune(repo, artifact_root, "--apply")
                for name, (server, _) in servers.items():
                    self.assertEqual(entries[name]["reason"], "in_use", name)
                    self.assertIsNone(server.poll(), name)
                    self.assertEqual(page(name), b"release test\n", name)
                self.assertTrue(entries[spare]["removed"])
            finally:
                for server, _ in servers.values():
                    server.kill()
                    server.wait()

            _, entries = prune(repo, artifact_root, "--apply")
            self.assertTrue(all(entries[name]["removed"] for name in servers))

    def test_a_failed_read_does_not_show_that_a_release_is_unused(self) -> None:
        """Each of these processes shows its release in one place only, and that read fails.

        Being refused is a failure too, unless the process refuses everything and
        belongs to a login: that is always there, and must not hold every release.
        """
        dashboard = str(ROOT / "tools" / "development-orchestrator" / "bin" / "dashboard_server.py")
        named, listed, linked, opened, inside, spare = names = [
            release_name(name) for name in ("named", "listed", "linked", "opened", "inside", "spare")]
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names))
            releases, link = artifact_root / "releases", Path(tmpdir) / "line\nbreak"
            link.symlink_to(releases / linked)
            pages = f"import os, runpy, sys; sys.argv += ['--directory', os.environ['PAGES'].split(':')[0]]; runpy.run_path({dashboard!r}, run_name='__main__')"
            ports, running = {}, {}

            def page(name: str) -> bytes:
                for _ in range(200):
                    try:
                        with urllib.request.urlopen(f"http://127.0.0.1:{ports[name]}/README", timeout=5) as response:
                            return response.read()
                    except urllib.error.HTTPError as error:
                        return str(error).encode()
                    except OSError:
                        time.sleep(0.05)  # Not listening yet.
                return b"no answer"

            try:
                for name, start, paths in [
                    (named, [dashboard, "--directory", f".artifacts/releases/{named}"], ""),
                    (listed, ["-c", pages], f".artifacts/releases/{listed}:/nowhere\n"),
                    (linked, [dashboard, "--directory", str(link)], ""),
                ]:
                    with socket.socket() as free:
                        free.bind(("127.0.0.1", 0))
                        ports[name] = free.getsockname()[1]
                    running[name] = subprocess.Popen([sys.executable, "-B", *start, "--port", str(ports[name])], cwd=repo,
                                                     env={**os.environ, "PAGES": paths}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                with open(releases / opened / "README", encoding="utf-8") as text:
                    running[opened] = subprocess.Popen(["sleep", "120"], cwd=repo, stdin=text)
                running[inside] = subprocess.Popen(["sleep", "120"], cwd=releases / inside)
                running["other"] = subprocess.Popen(["sleep", "120"], cwd="/")
                proc = {name: Path("/proc") / str(process.pid) for name, process in running.items()}
                for name in ports:
                    self.assertEqual(page(name), b"release test\n", name)

                def judge(faults: list[tuple], times: int, code: int = errno.EIO, *options: str) -> tuple[subprocess.CompletedProcess, dict]:
                    """Retention, while reading these fails so many times."""
                    failed: dict[tuple, int] = {}
                    with contextlib.ExitStack() as patches:
                        for owner, method in ((Path, "read_bytes"), (Path, "iterdir"), (os, "readlink")):
                            def read(path, *args, real=getattr(owner, method), method=method, **options):
                                fault = (method, Path(os.fsdecode(path)))
                                if fault in faults and failed.get(fault, 0) < times:
                                    failed[fault] = failed.get(fault, 0) + 1
                                    raise OSError(code, os.strerror(code), str(path))
                                return real(path, *args, **options)
                            patches.enter_context(mock.patch.object(owner, method, read))
                        judged = prune(repo, artifact_root, *options)
                    self.assertEqual(set(failed), set(faults))
                    return judged

                evidence = [("read_bytes", proc[named] / "cmdline"), ("read_bytes", proc[listed] / "environ"), ("readlink", link),
                            ("iterdir", proc[opened] / "fd"), ("readlink", proc[opened] / "fd" / "0"), ("readlink", proc[inside] / "cwd")]
                for fault, code in [*((fault, errno.EIO) for fault in evidence), *((fault, errno.EACCES) for fault in evidence)]:
                    with self.subTest(fault[0], path=fault[1].name, code=errno.errorcode[code]):
                        result, entries = judge([fault], 99, code, "--apply")
                        self.assertEqual(result.returncode, 1)
                        self.assertIn(f"failed to check {spare}: what process ", result.stderr)
                        self.assertIn(f"[Errno {code}]", entries[spare]["error"])
                        self.assertLessEqual({entries[name]["reason"] for name in names}, {"in_use", "process_unreadable"})
                        self.assertEqual(entries[spare]["reason"], "process_unreadable")
                        self.assertTrue(all((releases / name / "README").is_file() for name in names))

                def guarded(process: Path) -> list[tuple]:
                    return [("readlink", process / "cwd"), ("readlink", process / "exe"), ("read_bytes", process / "environ")]

                gone = [("read_bytes", proc["other"] / name) for name in ("cmdline", "maps")] + [("iterdir", proc["other"] / "fd"), *guarded(proc["other"])]
                result, entries = judge(gone, 99, errno.ESRCH)
                self.assertEqual((result.returncode, entries[spare]["eligible"]), (0, True))
                for code in (errno.EACCES, errno.EPERM):
                    result, entries = judge(guarded(proc["other"]), 99, code)
                    self.assertEqual((result.returncode, entries[spare]["reason"]), (1, "process_unreadable"), errno.errorcode[code])
                    with mock.patch.object(LIFECYCLE, "signs_us_in", return_value=True):
                        result, entries = judge(guarded(proc["other"]), 99, code)
                    self.assertEqual((result.returncode, entries[spare]["eligible"]), (0, True), errno.errorcode[code])
                    result, entries = judge(evidence, 1, code)
                    self.assertEqual((result.returncode, entries[spare]["eligible"]), (0, True), errno.errorcode[code])
                    self.assertEqual({name for name in names if entries[name]["reason"] == "in_use"}, set(names) - {spare})

                result, entries = judge(evidence, 1, errno.EIO, "--apply")
                self.assertEqual((result.returncode, result.stderr), (0, ""))
                self.assertEqual({name for name in names if entries[name]["reason"] == "in_use"}, set(names) - {spare})
                self.assertTrue(entries[spare]["removed"])
                for name, process in running.items():
                    self.assertIsNone(process.poll(), name)
                for name in ports:
                    self.assertEqual(page(name), b"release test\n", name)
                self.assertEqual(os.readlink(proc[opened] / "fd" / "0"), str(releases / opened / "README"))
            finally:
                for process in running.values():
                    process.kill()
                    process.wait()

            _, entries = prune(repo, artifact_root, "--apply")
            self.assertTrue(all(entries[name]["removed"] for name in names if name != spare))

    @unittest.skipIf(os.geteuid() == 0, "nothing is closed to root")
    def test_a_process_of_ours_that_refuses_us_may_use_any_release(self) -> None:
        """The kernel itself refuses here, as it does for a login. That the parent refuses as well says nothing."""
        named, inside, spare = names = [release_name(name) for name in ("named", "inside", "spare")]
        code = ("import ctypes, os, sys\nctypes.CDLL(None).prctl(4, 0, 0, 0, 0)\npid = os.fork()\n"  # PR_SET_DUMPABLE
                "if pid: print(pid, flush=True)\nsys.stdin.read()")
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, dict.fromkeys(names))
            releases, link = artifact_root / "releases", Path(tmpdir) / "link"
            link.symlink_to(releases / named)
            closed = Path("/proc/1/cwd")  # That process refuses all of ours, so it leads nowhere for them.

            def judge(process: int) -> tuple[set[str], str | None]:
                with showing(Path("/proc") / str(process)):
                    return LIFECYCLE.releases_in_use(releases, LIFECYCLE.survey(releases, {})[0], {})

            parent = subprocess.Popen([sys.executable, "-S", "-c", code, str(link), str(closed)],
                                      cwd=releases / inside, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
            try:
                child = int(parent.stdout.readline())
                for process in (parent.pid, child):
                    used, unread = judge(process)
                    self.assertEqual(used, {named})
                    self.assertIn(f"what process {process} uses could not be read", unread)
                result, entries = prune(repo, artifact_root, "--apply")
                self.assertEqual(result.returncode, 1)
                self.assertEqual([entries[name]["reason"] for name in names], ["in_use", "process_unreadable", "process_unreadable"])
            finally:
                parent.kill()
                self.assertEqual(self._state_after(parent, b"Z"), b"Z")
                self.assertEqual(judge(parent.pid), (set(), None), "it is still listed and still refuses, but uses nothing")
                self.assertIn(f"what process {child} uses could not be read", judge(child)[1], "whoever is its parent now")
                parent.communicate()

            threads = ("import ctypes, sys, threading\nthreading.Thread(target=sys.stdin.read).start()\n"
                       "print('ready', flush=True)\nctypes.CDLL(None).pthread_exit(None)")
            for label, argv in {"threads": [sys.executable, "-S", "-c", threads], "one": ["sh", "-c", "echo ready; read _"]}.items():
                process = subprocess.Popen([*argv, "sh", str(closed)], cwd=releases / inside, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
                try:
                    self.assertEqual(process.stdout.readline(), b"ready\n")
                    if label == "threads":  # Its first thread has ended, and only that one answers for it.
                        self.assertEqual(self._state_after(process, b"Z"), b"Z")
                        self.assertIsNotNone(judge(process.pid)[1])

                        def ending(seconds: float, wait=time.sleep) -> None:
                            os.kill(process.pid, signal.SIGKILL)
                            wait(seconds)

                        with mock.patch.object(time, "sleep", ending):  # The others follow while it is being judged.
                            self.assertEqual(judge(process.pid), (set(), None))
                    else:
                        self.assertEqual(judge(process.pid), ({inside}, None))
                finally:
                    os.kill(process.pid, signal.SIGKILL)  # Popen.kill would wait for it.
                    self.assertEqual(self._state_after(process, b"Z", threads=1), b"Z")
                    self.assertEqual(judge(process.pid), (set(), None), label)
                    process.communicate()

    @unittest.skipIf(os.geteuid() == 0, "nothing is closed to root")
    def test_only_the_system_can_make_a_process_part_of_a_login(self) -> None:
        """These are as the kernel shows them, except for the numbers. Everything else that refuses and runs as us may be a service."""
        us, group = os.geteuid(), os.getegid()
        user = f"0::/user.slice/user-{us}.slice/user@{us}.service"
        root_sshd, forked = ("sshd", 0), 0x400140
        with tempfile.TemporaryDirectory() as tmpdir:
            process, parent = Path(tmpdir) / "20", Path(tmpdir) / "10"
            process.mkdir()
            parent.mkdir()
            (parent / "cwd").symlink_to("/")

            def show(folder: Path, name: str, uid: int, above: int, saved_group: int = group) -> None:
                (folder / "status").write_text(f"Name:\t{name}\nPPid:\t{above}\nUid:\t{uid}\t{uid}\t{uid}\t{uid}\nGid:\t{group}\t{group}\t{saved_group}\t{group}\n")

            for expected, label, name, place, flags, saved_group, above in [
                (False, "systemd for the user", "systemd", f"{user}/init.scope", 0x400100, group, ("systemd", 0)),
                (False, "systemd for the user, with an older kernel", "systemd", f"1:name=systemd:/user@{us}.service/init.scope\n0::/", 0x400100, group, ("systemd", 0)),
                (True, "a service of the user", "python3", f"{user}/app.slice/x.service", 0x400100, group, ("systemd", us)),
                (True, "a service of the user that has forked", "python3", f"{user}/app.slice/x.service", forked, group, ("systemd", us)),
                (True, "a service of the system that runs as us", "python3", "0::/system.slice/x.service", forked, group, ("python3", 0)),
                (False, "our half of sshd", "sshd", "0::/user.slice/session-1.scope", forked, group, root_sshd),
                (False, "our half of sshd, in newer versions", "sshd-session", "0::/user.slice/session-1.scope", forked, group, ("sshd-session", 0)),
                (True, "a program that root's sshd turned into", "sshd", "0::/user.slice/session-1.scope", 0x400100, group, root_sshd),
                (True, "a fork of ours that is called sshd", "sshd", "0::/user.slice/session-1.scope", forked, group, ("sshd", us)),
                (False, "an ssh-agent", "ssh-agent", f"{user}/app.slice/x.service", forked, group + 1, ("systemd", us)),
                (True, "a program that is called ssh-agent", "ssh-agent", f"{user}/app.slice/x.service", forked, group, ("systemd", us)),
                (True, "a service with a foreign group", "python3", "0::/system.slice/x.service", 0x400100, group + 1, ("systemd", 0)),
            ]:
                with self.subTest(label):
                    show(process, name, us, 10, saved_group)
                    show(parent, *above, 1)
                    (process / "stat").write_text(f"20 ({name}) S 10 20 20 0 -1 {flags} 0\n")
                    (process / "cgroup").write_text(place + "\n")
                    self.assertEqual(LIFECYCLE.may_use_a_release(process), expected)
            show(process, "sudo", us + 1, 10)
            self.assertTrue(LIFECYCLE.may_use_a_release(process), "of another user, with a parent of ours that lets us look")
            parent.chmod(0)
            self.assertFalse(LIFECYCLE.may_use_a_release(process), "of another user, and so is its parent")
            parent.chmod(0o700)
            show(process, "containerd", us + 1, 0)
            self.assertFalse(LIFECYCLE.may_use_a_release(process), "of another user, started by the system")
            shutil.rmtree(process)
            self.assertFalse(LIFECYCLE.may_use_a_release(process), "it has exited")

    @unittest.skipIf(os.geteuid() == 0, "nothing is closed to root")
    def test_a_refused_path_leads_nowhere_only_if_its_folder_is_closed_to_all_of_ours(self) -> None:
        def refused(path: bytes) -> None:
            raise PermissionError(errno.EACCES, os.strerror(errno.EACCES), path)

        with tempfile.TemporaryDirectory() as tmpdir:
            closed = os.fsencode(tmpdir) + b"/closed"
            os.mkdir(closed, 0)
            for leads_nowhere, label, path, us in [
                (False, "in a folder of root that everybody can go through", b"/link", os.geteuid()),
                (False, "in a closed folder of our own", closed + b"/below/link", os.geteuid()),
                (True, "in a closed folder of another user", closed + b"/below/link", os.geteuid() + 1),
                (False, "in a process that lets us look", b"/proc/%d/cwd" % os.getpid(), os.geteuid()),
                (True, "in a process that refuses", b"/proc/1/cwd", os.geteuid()),
                (True, "in the open files of a process that refuses", b"/proc/1/fd/3", os.geteuid()),
            ]:
                with self.subTest(label), mock.patch.object(os, "geteuid", return_value=us):
                    if leads_nowhere:
                        self.assertIsNone(LIFECYCLE.look_along(refused, path))
                    else:
                        self.assertRaises(PermissionError, LIFECYCLE.look_along, refused, path)

    def _state_after(self, process: subprocess.Popen, state: bytes, threads: int | None = None) -> bytes:
        """The state of a process nobody has waited for, once it is the one expected."""
        for _ in range(200):
            fields = LIFECYCLE.stat_fields(Path("/proc") / str(process.pid))
            if fields[0] == state and threads in (None, int(fields[17])):
                break
            time.sleep(0.05)
        return fields[0]

    def test_one_release_that_cannot_be_removed_does_not_stop_the_rest(self) -> None:
        """Git's messages quote paths and hooks, so they need not be valid text."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, {release_name("first"): None, release_name("stuck"): None, release_name("old"): None})
            shim = Path(tmpdir) / "bin" / "git"
            shim.parent.mkdir()
            shim.write_text(
                "#!/bin/sh\nprintf 'refused \\377\\n' >&2\n"
                "case \"$*\" in *'worktree remove'*orchestrator-stuck-*) exit 128;; esac\n"
                f"exec {shutil.which('git')} \"$@\"\n", encoding="utf-8")
            shim.chmod(0o755)
            with mock.patch.dict(os.environ, {"PATH": f"{shim.parent}{os.pathsep}{os.environ['PATH']}"}):
                result, entries = prune(repo, artifact_root, "--apply")

            self.assertEqual(result.returncode, 1)
            self.assertIn(release_name("stuck") + ": refused \\xff", result.stderr)
            self.assertEqual(entries[release_name("stuck")]["error"], "refused \\xff")
            self.assertFalse(entries[release_name("stuck")]["removed"])
            self.assertTrue(entries[release_name("first")]["removed"])
            self.assertTrue(entries[release_name("old")]["removed"])
            self.assertFalse((artifact_root / "releases" / release_name("old")).exists())
            self.assertTrue((artifact_root / "releases" / release_name("stuck") / "README").is_file())
            results = [json.loads(line) for line in
                       (artifact_root / ".orchestrator" / "release-lifecycle.jsonl").read_text().splitlines()]
            self.assertEqual(results[-1]["mode"], "apply_result")
            self.assertEqual({item["release"]: item["removed"] for item in results[-1]["releases"]},
                             {release_name("first"): True, release_name("stuck"): False, release_name("old"): True})

    def test_one_release_that_cannot_be_checked_does_not_stop_the_rest(self) -> None:
        """Starting git fails for a moment when the host is out of processes."""
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(
                tmpdir, {release_name("first"): None, release_name("stuck"): None, release_name("old"): None})
            stuck, real = artifact_root / "releases" / release_name("stuck"), subprocess.run

            def run(argv, *args, **options):
                if argv[2:4] == [str(stuck), "status"]:
                    raise BlockingIOError(errno.EAGAIN, "no more processes")
                return real(argv, *args, **options)

            with mock.patch.object(subprocess, "run", run):
                result, entries = prune(repo, artifact_root, "--apply")

            self.assertEqual(result.returncode, 1)
            self.assertIn(f"failed to check {stuck.name}: [Errno 11] no more processes", result.stderr)
            self.assertEqual(entries[stuck.name]["reason"], "check_failed")
            self.assertIn("no more processes", entries[stuck.name]["error"])
            self.assertNotIn("removed", entries[stuck.name])
            self.assertTrue((stuck / "README").is_file())
            for name in (release_name("first"), release_name("old")):
                self.assertTrue(entries[name]["removed"])
                self.assertFalse((artifact_root / "releases" / name).exists())
            last = json.loads((artifact_root / ".orchestrator" / "release-lifecycle.jsonl").read_text().splitlines()[-1])
            self.assertEqual({item["release"]: item.get("removed") for item in last["releases"]},
                             {release_name("first"): True, stuck.name: None, release_name("old"): True})

    def test_one_entry_that_cannot_be_read_does_not_stop_the_rest(self) -> None:
        """Reading a directory entry can fail for a moment, and this came before any release was judged."""
        first, stuck, old = (release_name(name) for name in ("first", "stuck", "old"))
        for method, broken, removed in [("is_symlink", stuck, {first, old}), ("is_dir", stuck, {first, old}),
                                        ("stat", stuck, {first, old}), ("is_symlink", "current", set()),
                                        ("resolve", "current", set())]:
            with self.subTest(method, broken=broken), tempfile.TemporaryDirectory() as tmpdir:
                repo, artifact_root = self._repo_with_old_releases(tmpdir, {first: None, stuck: None, old: None})
                releases = artifact_root / "releases"
                (releases / "current").symlink_to(old if broken == "current" else release_name("live"))
                real, is_dir, faults = getattr(Path, method), Path.is_dir, []

                def fail(path, *args, **options):
                    if path == releases / broken and not faults and (method != "stat" or looked):
                        faults.append(path)
                        raise OSError(errno.EIO, os.strerror(errno.EIO), str(path))
                    return real(path, *args, **options)

                def look(path):
                    try:
                        return is_dir(path)
                    finally:
                        if path == releases / broken:
                            looked.append(path)  # The next call reads its time.

                looked: list[Path] = []
                with mock.patch.object(Path, "is_dir", look), mock.patch.object(Path, method, fail):
                    result, entries = prune(repo, artifact_root, "--apply")

                self.assertEqual(len(faults), 1)
                self.assertEqual(result.returncode, 1)
                self.assertIn(f"failed to check {broken}: [Errno 5]", result.stderr)
                self.assertEqual(entries[broken]["reason"], "check_failed")
                self.assertIn("[Errno 5]", entries[broken]["error"])
                self.assertEqual({name for name in entries if entries[name].get("removed")}, removed)
                self.assertEqual({name for name in (first, stuck, old) if not (releases / name).exists()}, removed)
                last = json.loads((artifact_root / ".orchestrator" / "release-lifecycle.jsonl").read_text().splitlines()[-1])
                self.assertEqual({item["release"]: item.get("removed") for item in last["releases"]},
                                 {broken: None, **dict.fromkeys(removed, True)})
                if broken == "current":  # Which release it selects is not known, so it may be any of them.
                    self.assertEqual({entries[name]["reason"] for name in (first, stuck, old)}, {"pointer_unreadable"})
                    result, entries = prune(repo, artifact_root, "--apply")
                    self.assertEqual(entries[old]["reason"], "retained_by_policy")
                    self.assertTrue(entries[first]["removed"] and entries[stuck]["removed"])

        with tempfile.TemporaryDirectory() as tmpdir:
            loop, gone = Path(tmpdir) / "loop", Path(tmpdir) / "gone"
            gone.symlink_to("nowhere")
            self.assertEqual(LIFECYCLE.survey(Path(tmpdir), {}), ({}, set(), {}), "it selects nothing")
            loop.symlink_to("loop")
            releases, pointed, unread = LIFECYCLE.survey(Path(tmpdir), {})
            self.assertEqual((releases, pointed, set(unread)), ({}, None, {loop}))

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
