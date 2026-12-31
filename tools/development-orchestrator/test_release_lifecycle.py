import contextlib
import errno
import importlib.util
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timezone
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
            with open(stat, "rb") as fields:
                parent = int(fields.read().rpartition(b")")[2].split()[1])
            if parent == os.getpid():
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

    def _repo_with_old_releases(self, tmpdir: str, locks: dict[str, str | None], files: dict[Path, str] | None = None) -> tuple[Path, Path]:
        """One live release plus old ones; a lock of None means not locked."""
        repo = Path(tmpdir) / "repo"
        subprocess.run(["git", "init", "-q", str(repo)], check=True)
        for path, text in {Path("README"): "release test\n", **(files or {})}.items():
            (repo / path).parent.mkdir(parents=True, exist_ok=True)
            (repo / path).write_text(text, encoding="utf-8")
        subprocess.run(["git", "-C", str(repo), "add", "."], check=True)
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

    def test_every_way_our_services_start_from_a_release_counts_as_using_it(self) -> None:
        """Units, scripts and workers name a release or `active` in their arguments or variables, or run inside one.

        Through `active` it can be any release the pointer has named since the process
        began, unless the process also shows which one it entered.
        """
        before, old, later, live, spare = names = [release_name(name) for name in ("before", "old", "later", "live", "spare")]
        with tempfile.TemporaryDirectory() as tmpdir:
            repo = Path(tmpdir).resolve() / "repo"
            releases = repo / ".artifacts" / "releases"
            for name in names:
                (releases / name).mkdir(parents=True)
            pointer = releases / "active"
            pointer.symlink_to(live)
            other = Path(tmpdir) / "other"
            (other / "active").mkdir(parents=True)
            (other / old).mkdir()
            odd_name = Path(tmpdir) / "python3-儀表板"  # Cut at 15 bytes, inside the last character.
            odd_name.symlink_to(shutil.which("sh"))

            began = time.time()
            moves = [(name, began + hours * 3600, True) for name, hours in [(live, 2), (later, 0.5), (old, -1), (before, -2)]]

            def in_use(argument: object = "", cwd: Path = repo, shell: Path | str = "sh", argv: tuple[str, ...] = (),
                       restored: bool = False, **variables: object) -> set[str]:
                process = subprocess.Popen(argv or [str(shell), "-c", "echo ready; read _", "sh", str(argument)], cwd=cwd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                           env={"PATH": os.environ["PATH"], **{name: str(value) for name, value in variables.items()}})
                try:
                    said = process.stdout.readline().decode().strip()
                    if restored:
                        cwd.rmdir()
                        cwd.mkdir()
                    with showing(Path("/proc") / (said if said.isdigit() else str(process.pid))):
                        used, unread = LIFECYCLE.releases_in_use(releases, [releases / name for name in names], moves)
                    self.assertIsNone(unread)
                    return used
                finally:
                    process.communicate()

            service, since = "tools/service.py", {old, later, live}
            for label, expected, start in [
                ("a script, through the pointer", since, {"argument": pointer / service}),
                ("a script, through the pointer, from the repository", since, {"argument": f".artifacts/releases/active/{service}"}),
                ("a script, through the pointer, from the releases", since, {"argument": f"active/{service}", "cwd": releases}),
                ("an option, through the pointer", since, {"argument": f"--directory={pointer}/dashboard"}),
                ("an option, through the pointer, from the repository", since, {"argument": "--directory=.artifacts/releases/active/dashboard"}),
                ("a variable, through the pointer", since, {"PYTHONPATH": f"/nowhere:{pointer}"}),
                ("the settings of a worker, through the pointer", since, {"argument": json.dumps({"args": [f"{pointer}/{service}"]})}),
                ("a command name that is not UTF-8", since, {"argument": pointer / service, "shell": odd_name}),
                ("a script of a release", {old}, {"argument": releases / old / service}),
                ("a script of a release, from the repository", {old}, {"argument": f".artifacts/releases/{old}/{service}"}),
                ("a script of a release, from where it is no longer", {old}, {"argument": f".artifacts/releases/{old}/{service}", "cwd": other}),
                ("a program that quotes a script of a release", {old}, {"argument": f"run_path('.artifacts/releases/{old}/{service}')"}),
                ("a program that quotes a release", {old}, {"argument": f"sys.path.insert(0, 'releases/{old}')", "cwd": other}),
                ("a variable, from where it is no longer", {old}, {"PYTHONPATH": f"releases/{old}:/nowhere", "cwd": other}),
                ("a variable, first in a list", {old}, {"PYTHONPATH": f"{releases / old}:/nowhere"}),
                ("a variable, last in a list", {old}, {"PYTHONPATH": f"/nowhere:{releases / old}"}),
                ("the settings of a worker, at the end", {old}, {"argument": json.dumps({"cwd": str(releases / old)})}),
                ("inside a release", {old}, {"cwd": releases / old}),
                ("inside a release that was removed and put back", {old}, {"cwd": releases / old, "restored": True}),
                # The pointer moved to `later` within the time that a start may take, and to `live` after it.
                ("run-dashboard.sh, which enters the pointer first", {old, later}, {"argument": pointer / service, "cwd": releases / old, "PWD": pointer}),
                ("run-dashboard.sh, after its release was removed and put back", {old, later}, {"argument": pointer / service, "cwd": releases / old, "PWD": pointer, "restored": True}),
                ("a shell that entered it before the pointer moved", {before, *since}, {"argument": pointer / service, "cwd": releases / before, "PWD": pointer}),
                ("one that entered a release by its own name", since, {"argument": pointer / service, "cwd": releases / old, "PWD": releases / old}),
                ("one that has left", since, {"argument": pointer / service, "PWD": pointer}),
                ("one that has left for a folder of that name", since, {"argument": pointer / service, "cwd": other / old, "PWD": pointer}),
                ("another pointer of that name", set(), {"argument": f"active/{service}", "cwd": other}),
                ("a longer name", set(), {"argument": f"{pointer}-not/{service}", "PYTHONPATH": f"{releases / old}-not"}),
                ("a prompt that quotes a relative path", set(), {"argument": f"please check .artifacts/releases/active/{service}\nand `.artifacts/releases/active`, and {old}"}),
            ]:
                with self.subTest(label):
                    self.assertEqual(in_use(**start), expected)

            fork = "import os, sys\nchild = os.fork()\nif child: print(child, flush=True); os.wait()\nelse: sys.stdin.read()"
            self.assertEqual(in_use(argv=(sys.executable, "-S", "-c", fork, str(pointer / service))), set(names),
                             "a fork that never turned into another program runs what its parent had loaded")
            dashboard = {"argument": pointer / service, "cwd": releases / old, "PWD": pointer}
            for label, log, expected in [
                ("it began before the log does", moves[:2], set(names)),
                ("a move begun before it, and never made", [(later, began - 1, False), *moves[2:]], {later, old}),
                ("a move begun while it started, and made much later", [(live, began + 7200, True), (live, began + 60, False), *moves[2:]], {live, old}),
            ]:
                moves = log
                with self.subTest(label):
                    self.assertEqual(in_use(pointer / service), expected)
                    self.assertEqual(in_use(**dashboard), expected)

    def test_a_wait_between_two_clocks_does_not_make_a_process_older(self) -> None:
        """It once put a worker before the activation it came after, and then every release was kept."""
        clock, waits = {"now": 1000.0}, iter([0.13, 0, 0.02, 0.05, 0.13])

        def boot_time(_: int) -> float:
            clock["now"] += next(waits)
            return clock["now"] - 900

        with mock.patch.object(time, "time", lambda: clock["now"]), mock.patch.object(time, "clock_gettime", boot_time):
            self.assertAlmostEqual(LIFECYCLE.booted_at(), 900)

    def test_a_move_of_the_pointer_is_logged_before_it_and_after_it(self) -> None:
        """A service may start in between, and a move may be undone. Both releases can then be in use."""
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir).resolve()
            log, pointer = root / ".orchestrator" / "release-lifecycle.jsonl", root / "releases" / "active"
            a, b, c = names = [f"orchestrator-{name}" for name in "abc"]
            for name in names:
                (root / "releases" / name).mkdir(parents=True)

            def moves(active: str) -> list[tuple[str, bool]]:
                return [(name, made) for name, _, made in LIFECYCLE.pointer_moves(log, active)]

            def activate(name: str, broken: str = "") -> tuple[list, list[float]]:
                """What the pointer and the log said at each step, and when the pointer moved. One step may fail."""
                steps, times = [], []
                real_replace, real_write = Path.replace, Path.write_text

                def replace(path: Path, target: Path) -> Path:
                    steps.append((target.name, os.path.exists(pointer) and pointer.resolve().name, moves(a)[:1]))
                    if target.name == broken:
                        raise OSError(errno.ENOSPC, "No space left on device")
                    times.append(time.time())
                    return real_replace(path, target)

                def write(path: Path, *args: str, **options: str) -> int:
                    if broken == "disk full":
                        raise OSError(errno.ENOSPC, "No space left on device")
                    return real_write(path, *args, **options)

                argv = [str(SCRIPT), "--repo-root", str(root), "--artifact-root", str(root), "activate", "--skip-verify", name]
                with mock.patch.object(sys, "argv", argv), mock.patch.object(Path, "replace", replace), mock.patch.object(Path, "write_text", write), \
                        contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                    if broken:
                        self.assertRaises(OSError, LIFECYCLE.main)
                    else:
                        self.assertEqual(LIFECYCLE.main(), 0)
                return steps, times

            _, (moved, _) = activate(a)
            (_, made, _), (_, begun, _) = LIFECYCLE.pointer_moves(log, a)
            self.assertLessEqual(begun, moved)
            self.assertLessEqual(moved, made)

            steps, _ = activate(b, "orchestrator-release.json")
            self.assertEqual(steps, [("active", a, [(b, False)]), ("orchestrator-release.json", b, [(b, False)]), ("active", b, [(b, False)])])
            self.assertEqual((pointer.resolve().name, moves(a)), (a, [(b, False), (a, True), (a, False)]))
            self.assertEqual(activate(c, "disk full"), ([], []))
            self.assertEqual((pointer.resolve().name, len(moves(a))), (a, 3))

            activate(c)
            service = subprocess.Popen(["sh", "-c", "echo ready; read _"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
            try:
                service.stdout.readline()
                started = LIFECYCLE.started_at(Path("/proc") / str(service.pid), LIFECYCLE.booted_at())
                self.assertGreaterEqual(started, LIFECYCLE.pointer_moves(log, c)[0][1], "it was started after the move")
            finally:
                service.communicate()
            known = [(c, True), (c, False), (b, False), (a, True), (a, False)]
            self.assertEqual(moves(c), known)
            self.assertEqual(moves(b), [], "a move to b is not in the log")
            text = log.read_text(encoding="utf-8")
            for label, broken in [("a move is not in the log", text.replace(f'"previous_active": "{a}", "release": "{c}"', f'"previous_active": "{b}", "release": "{c}"')),
                                  ("half a line", text.replace('"mode": "activate", "pointer": "active", "previous_active": null', '"mode": "activate"{'))]:
                with self.subTest(label):
                    self.assertNotEqual(broken, text)
                    log.write_text(broken, encoding="utf-8")
                    self.assertEqual(moves(c), known[:3])
            log.unlink()
            self.assertEqual(moves(c), [])

    def test_services_keep_their_release_and_do_not_hold_the_others(self) -> None:
        """The dashboard finds its folder once, at the start, so a removed release is a 404 for every page.

        It also outlives many activations. While it kept every release there was,
        retention removed nothing at all.
        """
        tools = Path("tools/development-orchestrator")
        scripts = [tools / "bin" / name for name in ("run-dashboard.sh", "launch-dashboard.sh", "dashboard_server.py", "lib/orch-roots.sh")]
        old, spare = release_name("old"), release_name("spare")
        with tempfile.TemporaryDirectory() as tmpdir:
            files = {path: (ROOT / path).read_text(encoding="utf-8") for path in scripts}
            # Rebuilding the board is not under test. It takes as long as this file is there.
            files[tools / "bin" / "ai-status.sh"] = 'if [ -n "$HOLD" ]; then echo > "$HOLD"; while [ -e "$HOLD" ]; do sleep 0.05; done; fi\n'
            files[tools / "dashboard" / "index.html"] = "the page\n"
            files[tools / "worker_service.py"] = "import sys\nprint('ready', flush=True)\nsys.stdin.read()\n"
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {release_name("next"): None, old: None, spare: None}, files)
            releases, hold = artifact_root / "releases", Path(tmpdir) / "hold"

            def activate(name: str) -> None:
                self.assertEqual(subprocess.run([str(SCRIPT), "--repo-root", str(repo), "activate", "--skip-verify", name], capture_output=True).returncode, 0)

            def page(address: str) -> bytes:
                for _ in range(200):
                    try:
                        with urllib.request.urlopen(address, timeout=5) as response:
                            return response.read()
                    except urllib.error.HTTPError as error:
                        return str(error).encode()
                    except OSError:
                        time.sleep(0.05)  # Not listening yet.
                return b"no answer"

            activate(old)
            running, pages = [], []
            environment = {key: value for key, value in os.environ.items() if not key.startswith(("ORCH_", "AI_"))}
            try:
                for script, held in [(scripts[0], ""), (scripts[1], ""), (scripts[0], str(hold))]:
                    with socket.socket() as free:
                        free.bind(("127.0.0.1", 0))
                        port = free.getsockname()[1]
                    pages.append(f"http://127.0.0.1:{port}/index.html")
                    # As the unit does.
                    running.append(subprocess.Popen(["/usr/bin/env", "bash", str(releases / "active" / script)], cwd=repo, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                                    stderr=subprocess.DEVNULL, env={**environment, "PORT": str(port), "PYTHONDONTWRITEBYTECODE": "1", "HOLD": held}))
                running.append(subprocess.Popen([sys.executable, "-B", str(releases / "active" / tools / "worker_service.py")], cwd=tmpdir, stdin=subprocess.PIPE, stdout=subprocess.PIPE))
                self.assertEqual(running[-1].stdout.readline(), b"ready\n")
                self.assertEqual([page(address) for address in pages[:2]], [b"the page\n"] * 2)
                while not hold.exists():
                    self.assertIsNone(running[2].poll())
                    time.sleep(0.05)
                activate(release_name("next"))  # The third has entered `old`, and serves the pages of this one.
                hold.unlink()
                self.assertEqual(page(pages[2]), b"the page\n")
                activate(release_name("live"))
                manifest = artifact_root / "orchestrator-release.json"  # `old` is no longer the one to go back to.
                manifest.write_text(json.dumps({**json.loads(manifest.read_text(encoding="utf-8")), "previous": []}), encoding="utf-8")

                result, entries = prune(repo, artifact_root, "--apply")
                self.assertEqual((result.returncode, result.stderr), (0, ""))
                self.assertEqual([entries[name]["reason"] for name in (old, release_name("next"))], ["in_use"] * 2)
                self.assertTrue(entries[spare]["removed"])
                self.assertEqual([process.poll() for process in running], [None] * 4)
                self.assertEqual([page(address) for address in pages], [b"the page\n"] * 3)

                def leave_only(*remaining: subprocess.Popen) -> dict[str, dict]:
                    for process in running:
                        if process not in remaining:
                            process.kill()
                            process.communicate()
                    return prune(repo, artifact_root, "--apply")[1]

                entries = leave_only(running[0], running[2])
                self.assertEqual([entries[name]["reason"] for name in (old, release_name("next"))], ["in_use"] * 2)
                self.assertEqual([page(pages[0]), page(pages[2])], [b"the page\n"] * 2)

                # The first has run for hours when the pointer moves, so it cannot have found its folder in `next`.
                log = artifact_root / ".orchestrator" / "release-lifecycle.jsonl"
                records = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
                for record in records:
                    if record.get("release") in (release_name("next"), release_name("live")):
                        record["ts"] = datetime.fromtimestamp(time.time() + 7200, timezone.utc).isoformat()
                log.write_text("".join(json.dumps(record) + "\n" for record in records), encoding="utf-8")
                entries = leave_only(running[0])
                self.assertEqual(entries[old]["reason"], "in_use")
                self.assertTrue(entries[release_name("next")]["removed"])
                self.assertEqual(page(pages[0]), b"the page\n")
            finally:
                for process in running:
                    process.kill()
                    process.communicate()

            _, entries = prune(repo, artifact_root, "--apply")
            self.assertTrue(entries[old]["removed"])

    def test_a_failed_read_does_not_show_that_a_release_is_unused(self) -> None:
        """A login session hides the same things and is always there, so being refused must not hold every release."""
        named, spare = release_name("named"), release_name("spare")
        with tempfile.TemporaryDirectory() as tmpdir:
            repo, artifact_root = self._repo_with_old_releases(tmpdir, {named: None, spare: None})
            process = subprocess.Popen(["sh", "-c", "read _", "sh", str(artifact_root / "releases" / named)], cwd=tmpdir, stdin=subprocess.PIPE)
            proc = Path("/proc") / str(process.pid)
            try:
                for owner, method, path in [(Path, "read_bytes", proc / "cmdline"), (Path, "read_bytes", proc / "environ"), (Path, "read_bytes", proc / "stat"),
                                            (os, "readlink", proc / "cwd"), (os, "listdir", proc / "fd"), (os, "readlink", proc / "fd" / "0")]:
                    for code in (errno.EIO, errno.EACCES, errno.ENOENT):
                        def read(asked, *args, real=getattr(owner, method), **options):
                            if Path(os.fsdecode(asked)) == path:
                                raise OSError(code, os.strerror(code), str(path))
                            return real(asked, *args, **options)

                        with self.subTest(path.name, code=errno.errorcode[code]), mock.patch.object(owner, method, read):
                            result, entries = prune(repo, artifact_root)
                            unknown = code == errno.EIO or (code, path.name) == (errno.EACCES, "stat")
                            self.assertEqual((result.returncode, entries[spare]["reason"]), (1, "process_unreadable") if unknown else (0, None))
                            if unknown:
                                self.assertIn(f"failed to check {spare}: what process {process.pid} uses could not be read: [Errno {code}]", result.stderr)
                                self.assertIn(entries[named]["reason"], ("in_use", "process_unreadable"))
            finally:
                process.communicate()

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
