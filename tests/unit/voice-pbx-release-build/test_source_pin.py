"""Offline source selection on tiny local Git repositories, without building Asterisk."""

import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "operations/verification/voice-pbx-release-build"))
from build import SOURCE_PATHS, export_source

MODULE = SOURCE_PATHS[0] + "/fixtures/input.c"
FILES = {MODULE: b"int value;\n", SOURCE_PATHS[1]: b"catalog\n", SOURCE_PATHS[2]: b"manifest\n"}


def git(repo, *args):
    env = dict(os.environ, GIT_ALLOW_PROTOCOL="file", GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
    return subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                           "-c", "core.hooksPath=/dev/null", *args],
                          env=env, cwd=repo, check=True, timeout=10, stdout=subprocess.PIPE).stdout.decode().strip()


class SourcePinTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="pbx-source-test-")
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.output = root / "export"
        self.repo = root / "fixture"
        self.shallow = root / "shallow"
        self.repo.mkdir()
        git(self.repo, "init", "-q", "--object-format=sha1")
        for path, data in FILES.items():
            target = self.repo / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            target.chmod(0o644)
        self.pin = self.commit(self.repo)
        self.lock = {
            "sourceCommit": self.pin,
            "sourceFileMode": "100644",
            "sourceBytes": sum(map(len, FILES.values())),
            "sourceFileSha256": {path: hashlib.sha256(data).hexdigest() for path, data in FILES.items()},
        }

    def commit(self, repo):
        git(repo, "add", "-A")
        git(repo, "commit", "-qm", "fixture")
        return git(repo, "rev-parse", "HEAD")

    def clone_tip(self):
        # Only local transport, no external Git remote or dependency downloads.
        (self.repo / "outside-source").write_text("unrelated change")
        tip = self.commit(self.repo)
        git(self.repo, "clone", "-q", "--depth=1", "--no-local", str(self.repo), str(self.shallow))
        self.assertEqual(git(self.shallow, "rev-parse", "--is-shallow-repository"), "true")
        self.assertEqual(git(self.shallow, "rev-list", "--all"), tip)
        git(self.shallow, "remote", "remove", "origin")
        return tip

    def assert_export(self, repo, expected):
        self.assertEqual(export_source(self.output, repo=repo, lock=self.lock), expected)
        paths = {str(p.relative_to(self.output)): p for p in self.output.rglob("*") if p.is_file()}
        self.assertEqual({path: p.read_bytes() for path, p in paths.items()}, FILES)
        self.assertTrue(all(p.stat().st_mode & 0o777 == 0o644 for p in paths.values()))

    def test_local_pin_precedes_changed_head_and_worktree(self):
        (self.repo / MODULE).write_bytes(b"other version")
        self.commit(self.repo)
        (self.repo / MODULE).write_bytes(b"dirty version")
        self.assert_export(self.repo, self.pin)

    def test_shallow_identical_inputs_ignore_filters_and_dirty_worktree(self):
        (self.repo / ".gitattributes").write_text("*.c export-ignore\n")
        tip = self.clone_tip()
        (self.shallow / MODULE).write_bytes(b"dirty version")
        self.assert_export(self.shallow, tip)

    def test_shallow_refuses_content_size_mode_extra_missing_and_symlink(self):
        self.clone_tip()
        target = self.shallow / MODULE
        for change, reason in [
            ("same-size-content", "digest mismatch"), ("different-size", "size differs"),
            ("executable", "mode or type"), ("extra", "Unexpected PBX source path"),
            ("missing", "Missing PBX source paths"), ("symlink", "mode or type"),
        ]:
            with self.subTest(change=change):
                if target.is_symlink():
                    target.unlink()
                target.write_bytes(FILES[MODULE])
                target.chmod(0o644)
                other = target.with_name("extra.c")
                other.unlink(missing_ok=True)
                if change == "same-size-content":
                    target.write_bytes(b"int VALUE;\n")
                elif change == "different-size":
                    target.write_bytes(b"short")
                elif change == "executable":
                    target.chmod(0o755)
                elif change == "extra":
                    other.write_bytes(b"")
                elif change == "missing":
                    target.unlink()
                elif change == "symlink":
                    target.unlink()
                    target.symlink_to("../Makefile")
                self.commit(self.shallow)
                with self.assertRaisesRegex(ValueError, reason):
                    export_source(self.output, repo=self.shallow, lock=self.lock)
                self.assertFalse(self.output.exists())

    def test_available_but_wrong_pin_never_falls_back_to_good_tip(self):
        (self.repo / MODULE).write_bytes(b"int VALUE;\n")
        self.lock["sourceCommit"] = self.commit(self.repo)
        (self.repo / MODULE).write_bytes(FILES[MODULE])
        self.commit(self.repo)
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            export_source(self.output, repo=self.repo, lock=self.lock)
        self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
