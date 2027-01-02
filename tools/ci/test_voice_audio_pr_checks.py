"""Execute the voice-audio workflow guards without a database or PBX."""

import copy
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import textwrap
import unittest


CI = (Path(__file__).resolve().parents[2] / ".github/workflows/ci.yml").read_text()
SPIKE = Path("tests/e2e/voice-audio/sip-ua-spike")
FIXTURE = Path("tests/e2e/voice-audio/api-db/fixture.hosted.test.ts")
SHA = "a" * 40


def step_script(name):
    step = CI.split(f"      - name: {name}\n", 1)[1].split("\n      - ", 1)[0]
    script = step.split("        run: |\n", 1)[1]
    return textwrap.dedent("\n".join(line for line in script.splitlines()
                                     if line.startswith("          ") or not line.strip()))


def job_block(name):
    match = re.search(rf"^  {re.escape(name)}:\n(.*?)(?=^  [A-Za-z0-9_-]+:\s*$|\Z)",
                      CI, re.MULTILINE | re.DOTALL)
    if not match:
        raise AssertionError(f"Missing job: {name}")
    return match.group(1)


def job_steps(job_text):
    parts = re.split(r"^      - ", job_text, flags=re.MULTILINE)[1:]
    steps = []
    for part in parts:
        name_match = re.match(r"name: (.+)", part)
        steps.append((name_match.group(1) if name_match else None, part))
    return steps


def parse_with_map(step_text):
    match = re.search(r"^        with:\n((?:          .*\n?)+)", step_text, re.MULTILINE)
    if not match:
        return {}
    result = {}
    for line in match.group(1).splitlines():
        key, _, value = line.strip().partition(":")
        result[key.strip()] = value.strip()
    return result


class VoiceAudioChecks(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.root = Path(workspace.name)

    def run_step(self, name, **env):
        return subprocess.run(
            ["bash", "-e", "-o", "pipefail", "-c", step_script(name)],
            cwd=self.root, capture_output=True, text=True,
            env={**os.environ, "NO_COLOR": "1", **env}, timeout=15,
        )

    def test_sip_absent_module_and_discovery_results(self):
        step = "Verify SIP audio spike offline"
        self.assertEqual(self.run_step(step).returncode, 0)
        (self.root / SPIKE).mkdir(parents=True)
        self.assertNotEqual(self.run_step(step).returncode, 0)

        source = self.root / SPIKE / "test_spike.py"
        for body, passes in (
            ("def test_bare_function(): pass\n", False),
            ("import a_missing_voice_audio_module\n", False),
            ("class Spike(TestCase):\n    def test_ok(self): pass\n", True),
            ("class Spike(TestCase):\n    def test_skip(self): self.skipTest('skip')\n", False),
            ("class Spike(TestCase):\n    def test_fail(self): self.fail()\n", False),
            ("class Spike(TestCase):\n    @expectedFailure\n    def test_fail(self): self.fail()\n", False),
        ):
            with self.subTest(body=body):
                source.write_text("from unittest import TestCase, expectedFailure\n" + body)
                result = self.run_step(step, PYTHONDONTWRITEBYTECODE="1")
                self.assertEqual(result.returncode == 0, passes, result.stdout + result.stderr)

    def git(self, *args):
        return subprocess.run(
            ["git", "-c", "user.name=CI", "-c", "user.email=ci@example.invalid", *args],
            cwd=self.root, capture_output=True, text=True, check=True, timeout=10,
        ).stdout.strip()

    def test_module_presence_uses_pr_head_and_includes_incomplete_module(self):
        self.git("init", "-q")
        self.git("commit", "--allow-empty", "-qm", "Before API DB module")
        without_module = self.git("rev-parse", "HEAD")
        module = self.root / FIXTURE.parent
        module.mkdir(parents=True)
        (module / "README.md").touch()
        self.git("add", "tests")
        self.git("commit", "-qm", "Partial API DB module")
        with_module = self.git("rev-parse", "HEAD")

        output = self.root / "output"
        step = "Check PR head for the voice audio API DB module"
        for sha, present in ((without_module, "false"), (with_module, "true")):
            with self.subTest(present=present):
                output.write_text("")
                result = self.run_step(step, PR_HEAD_SHA=sha, GITHUB_OUTPUT=str(output))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(output.read_text(), f"present={present}\n")
        self.assertNotEqual(self.run_step(step, PR_HEAD_SHA=SHA, GITHUB_OUTPUT=str(output)).returncode, 0)

    def test_pr_aggregate_requires_postgis_when_applicable(self):
        step = "Require isolated voice audio D1 when the PR head has the module"
        for present, result, passes in (
            ("true", "success", True), ("false", "skipped", True),
            ("true", "skipped", False), ("true", "failure", False),
            ("true", "cancelled", False), ("", "skipped", False),
        ):
            with self.subTest(present=present, result=result):
                check = self.run_step(step, VOICE_AUDIO_PRESENT=present, VOICE_AUDIO_RESULT=result)
                self.assertEqual(check.returncode == 0, passes, check.stdout + check.stderr)

    def test_hosted_report_and_receipt_gate(self):
        # Stand in for the hosted process at its exit-code, JSON reporter and
        # stdout boundaries. Run the workflow's real validation and redaction.
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        pnpm = bin_dir / "pnpm"
        pnpm.write_text(
            '#!/bin/bash\nset -eu\n'
            'report_arg="${!#}"\ncp input-report.json "${report_arg#--outputFile.json=}"\n'
            'cat input.log\nexit "$VITEST_EXIT"\n'
        )
        pnpm.chmod(0o700)
        reported_suite = {
            "name": str(self.root / FIXTURE), "status": "passed", "message": "",
            "assertionResults": [{"status": "passed", "failureMessages": []}],
        }
        passing_report = {
            "success": True, "numTotalTests": 1, "numPassedTests": 1, "numFailedTests": 0,
            "numPendingTests": 0, "numTodoTests": 0, "testResults": [reported_suite],
        }
        receipt = dict.fromkeys((
            "crossRunDenied", "failedPeerRemoved", "survivingRunUnchanged",
            "admissionReplay", "foreignScopeDenied", "earlyAckRejected",
            "bothDatabasesRemoved", "prePlaybackDenied", "confirmedReplayStable",
            "hangupReplayStable", "afterCloseReconciliation",
        ), True)
        receipt.update({
            "sourceSha": SHA, "workflowRunId": "123",
            "mediaAckVersion": 1, "finalHandoffStatus": "connected",
            "dispatchJobCount": 1, "offerCount": 1, "driverTaskCount": 1,
            "bookingReadbackSha256": "b" * 64,
            "schema": {
                "postgres": "16.13 (Debian 16.13-1.pgdg12+1)", "postgis": "3.4.4",
                "migrationCount": 2, "migrationSha256": "c" * 64,
            },
            "untrusted": "private-fixture-value",
        })
        payload = json.dumps(receipt)
        marker = "voice-audio-d1 "
        line = marker + payload + "\n"
        skipped = copy.deepcopy(passing_report)
        skipped["numPassedTests"] = 0
        skipped["numPendingTests"] = 1
        skipped["testResults"][0]["assertionResults"][0]["status"] = "skipped"
        wrong_suite = passing_report | {"testResults": [reported_suite | {"name": "/other/" + str(FIXTURE)}]}
        failed_hook = passing_report | {"testResults": [reported_suite | {"message": "private-fixture-value"}]}
        cases = (
            ("pass", passing_report, line, "0"),
            ("zero", passing_report | {"numTotalTests": 0}, line, "0"),
            ("extra", passing_report | {"numTotalTests": 2}, line, "0"),
            ("skip", skipped, line, "0"),
            ("wrong suite", wrong_suite, line, "0"),
            ("failed hook", failed_hook, line, "0"),
            ("process failure", passing_report, line, "1"),
            ("missing receipt", passing_report, "", "0"),
            ("duplicate receipt", passing_report, line * 2, "0"),
            ("malformed receipt", passing_report, marker + "private-fixture-value\n", "0"),
            ("different SHA", passing_report, marker + json.dumps(receipt | {"sourceSha": "b" * 40}), "0"),
            ("different run", passing_report, marker + json.dumps(receipt | {"workflowRunId": "456"}), "0"),
            ("failed cleanup", passing_report, marker + json.dumps(receipt | {"bothDatabasesRemoved": False}), "0"),
        )
        evidence = self.root / "voice-audio-d1.json"
        for label, report, log, exit_code in cases:
            with self.subTest(case=label):
                (self.root / "input-report.json").write_text(json.dumps(report))
                (self.root / "input.log").write_text("private-fixture-value\n" + log)
                evidence.unlink(missing_ok=True)
                result = self.run_step(
                    "Run hosted voice audio fixture and verify D1 evidence",
                    GITHUB_WORKSPACE=str(self.root), RUNNER_TEMP=str(self.root), VITEST_EXIT=exit_code,
                    PATH=f"{bin_dir}:{os.environ['PATH']}", PR_HEAD_SHA=SHA,
                    VOICE_AUDIO_FIXTURE=str(FIXTURE), GITHUB_RUN_ID="123",
                    GITHUB_RUN_ATTEMPT="1", GITHUB_JOB="voice-audio-d1",
                )
                output = result.stdout + result.stderr
                self.assertNotIn("private-fixture-value", output)
                self.assertEqual(result.returncode == 0, label == "pass", output)
                self.assertEqual(evidence.exists(), label == "pass", output)
                if label == "pass":
                    sanitized_text = evidence.read_text()
                    sanitized = json.loads(sanitized_text)
                    self.assertNotIn("private-fixture-value", sanitized_text)
                    self.assertEqual(
                        set(sanitized.keys()),
                        {
                            "sourceSha",
                            "workflowRunId",
                            "workflowRunAttempt",
                            "job",
                            "passed",
                            "receiptSha256",
                            "schema",
                        },
                    )
                    expected_d1 = {
                        "sourceSha": SHA,
                        "workflowRunId": "123",
                        "workflowRunAttempt": "1",
                        "job": "voice-audio-d1",
                        "passed": 1,
                        "receiptSha256": hashlib.sha256(payload.encode()).hexdigest(),
                        "schema": {
                            "postgres": "16.13",
                            "postgis": "3.4.4",
                            "migrationCount": 2,
                            "migrationSha256": "c" * 64,
                        },
                    }
                    self.assertEqual(sanitized_text, json.dumps(expected_d1, indent=2) + "\n")

    def test_postgis_component_revisions_workflow_contract(self):
        steps = job_steps(job_block("voice-audio-d1"))
        names = [name for name, _ in steps]
        expected_order = [
            "Run hosted voice audio fixture and verify D1 evidence",
            "Measure isolated PostGIS component revisions",
            "Upload sanitized voice audio D1 evidence",
            "Upload isolated PostGIS component revisions",
        ]
        positions = []
        for expected in expected_order:
            self.assertIn(expected, names, f"Missing voice-audio-d1 step: {expected}")
            positions.append(names.index(expected))
        self.assertEqual(positions, sorted(positions), "Unexpected voice-audio-d1 step order")

        uploads = [
            (name, text) for name, text in steps
            if "uses: actions/upload-artifact@v4" in text
        ]
        self.assertEqual(len(uploads), 2, f"Expected exactly 2 upload steps, got {len(uploads)}")
        d1_uploads = []
        rev_uploads = []
        for name, text in uploads:
            self.assertIsNone(re.search(r"^        if:", text, re.MULTILINE),
                              f"Upload step must not override failure condition: {name}")
            config = parse_with_map(text)
            if config.get("name", "").startswith("voice-audio-d1"):
                d1_uploads.append((name, config))
            else:
                rev_uploads.append((name, config))

        self.assertEqual(len(d1_uploads), 1, "Expected exactly one voice-audio-d1 artifact upload")
        self.assertEqual(len(rev_uploads), 1, "Expected exactly one separate component revision upload")

        d1_step_name, d1_cfg = d1_uploads[0]
        self.assertEqual(d1_step_name, "Upload sanitized voice audio D1 evidence")
        self.assertEqual(
            d1_cfg.get("name"),
            "voice-audio-d1-${{ github.event.pull_request.head.sha }}-${{ github.run_id }}-${{ github.run_attempt }}",
        )
        self.assertEqual(d1_cfg.get("path"), "${{ runner.temp }}/voice-audio-d1.json")
        self.assertEqual(d1_cfg.get("if-no-files-found"), "error")
        self.assertEqual(d1_cfg.get("retention-days"), "7")

        rev_step_name, rev_cfg = rev_uploads[0]
        self.assertEqual(rev_step_name, "Upload isolated PostGIS component revisions")
        rev_name = rev_cfg.get("name", "")
        self.assertFalse(rev_name.startswith("voice-audio-d1"))
        self.assertEqual(
            rev_name,
            "postgis-component-revisions-${{ github.event.pull_request.head.sha }}-${{ github.run_id }}-${{ github.run_attempt }}",
        )
        for token in (
            "${{ github.event.pull_request.head.sha }}",
            "${{ github.run_id }}",
            "${{ github.run_attempt }}",
        ):
            self.assertIn(token, rev_name)
        self.assertEqual(rev_cfg.get("path"), "${{ runner.temp }}/postgis-component-revisions.json")
        self.assertEqual(rev_cfg.get("if-no-files-found"), "error")
        self.assertEqual(rev_cfg.get("retention-days"), "7")

    def test_postgis_component_revisions_measurement_and_failures(self):
        step = "Measure isolated PostGIS component revisions"
        out_tmp = tempfile.TemporaryDirectory()
        self.addCleanup(out_tmp.cleanup)
        out_dir = Path(out_tmp.name)
        out_file = out_dir / "postgis-component-revisions.json"

        def git_in(repo, *args):
            return subprocess.run(
                ["git", "-c", "user.name=CI", "-c", "user.email=ci@example.invalid", *args],
                cwd=repo, capture_output=True, text=True, check=True, timeout=10,
            ).stdout

        def make_repo(name, files):
            repo = self.root / name
            repo.mkdir(parents=True)
            git_in(repo, "init", "-q")
            for rel, content in files.items():
                path = repo / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(content, encoding="utf-8")
            git_in(repo, "add", ".")
            git_in(repo, "commit", "-qm", "init")
            return repo, git_in(repo, "rev-parse", "HEAD").strip()

        def run_measure(repo, pr_head_sha, extra_env=None):
            out_file.write_text("stale", encoding="utf-8")
            env = {
                **os.environ,
                "NO_COLOR": "1",
                "GITHUB_WORKSPACE": str(repo),
                "RUNNER_TEMP": str(out_dir),
                "PR_HEAD_SHA": pr_head_sha,
                "GITHUB_RUN_ID": "123",
                "GITHUB_RUN_ATTEMPT": "2",
                "GITHUB_JOB": "voice-audio-d1",
            }
            if extra_env:
                env.update(extra_env)
            return subprocess.run(
                ["bash", "-e", "-o", "pipefail", "-c", step_script(step)],
                cwd=repo, capture_output=True, text=True, env=env, timeout=15,
            )

        base_files = {
            "README.md": "root\n",
            "apps/voice-media-worker/src/index.ts": "export const w = 1;\n",
            "apps/api/src/main.ts": "export const a = 1;\n",
            "infra/migrations/V0001__init.sql": "SELECT 1;\n",
        }
        repo, head_sha = make_repo("clean", base_files)

        # Positive case
        ok = run_measure(repo, head_sha)
        self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
        self.assertTrue(out_file.exists())
        raw = out_file.read_text(encoding="utf-8")
        expected = {
            "checkoutSha": head_sha,
            "workerSha": head_sha,
            "apiSha": head_sha,
            "schemaSha": head_sha,
            "workflowRunId": "123",
            "workflowRunAttempt": "2",
            "job": "voice-audio-d1",
            "workerExecuted": False,
            "workerRevisionScope": "source_only",
            "workerExecutionNote": (
                "This voice-audio-d1 job does not run the worker process; "
                "workerSha records the measured apps/voice-media-worker source revision only."
            ),
            "measuredDirectories": {
                "checkoutSha": ".",
                "workerSha": "apps/voice-media-worker",
                "apiSha": "apps/api",
                "schemaSha": "infra/migrations",
            },
        }
        self.assertEqual(raw, json.dumps(expected, indent=2) + "\n")

        # PR head mismatch and invalid SHA values
        for label, bad_sha in (
            ("mismatch", "b" * 40),
            ("zero", "0" * 40),
            ("malformed", "not-a-sha"),
        ):
            with self.subTest(case=f"pr_head_{label}"):
                res = run_measure(repo, bad_sha)
                self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertFalse(out_file.exists())

        # Unstaged modified tracked files
        for rel in base_files:
            with self.subTest(case=f"modified_{rel}"):
                target = repo / rel
                target.write_text("dirty\n", encoding="utf-8")
                try:
                    res = run_measure(repo, head_sha)
                    self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
                    self.assertFalse(out_file.exists())
                finally:
                    git_in(repo, "checkout", "--", rel)

        # Staged uncommitted modification
        with self.subTest(case="staged_apps/api/src/main.ts"):
            (repo / "apps/api/src/main.ts").write_text("staged\n", encoding="utf-8")
            git_in(repo, "add", "apps/api/src/main.ts")
            try:
                res = run_measure(repo, head_sha)
                self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertFalse(out_file.exists())
            finally:
                git_in(repo, "reset", "--hard", "-q", "HEAD")

        # Untracked files in root and each component directory
        for rel in (
            "untracked.txt",
            "apps/voice-media-worker/untracked.txt",
            "apps/api/untracked.txt",
            "infra/migrations/untracked.sql",
        ):
            with self.subTest(case=f"untracked_{rel}"):
                target = repo / rel
                target.write_text("extra\n", encoding="utf-8")
                try:
                    res = run_measure(repo, head_sha)
                    self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
                    self.assertFalse(out_file.exists())
                finally:
                    target.unlink()

        # Hidden index flags (assume-unchanged / skip-worktree)
        for flag, rel in (
            ("assume-unchanged", "apps/api/src/main.ts"),
            ("skip-worktree", "apps/voice-media-worker/src/index.ts"),
            ("assume-unchanged", "README.md"),
            ("skip-worktree", "infra/migrations/V0001__init.sql"),
        ):
            with self.subTest(case=f"{flag}_{rel}"):
                git_in(repo, "update-index", f"--{flag}", rel)
                try:
                    self.assertEqual(git_in(repo, "status", "--porcelain=v1"), "")
                    res = run_measure(repo, head_sha)
                    self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
                    self.assertFalse(out_file.exists())
                finally:
                    git_in(repo, "update-index", f"--no-{flag}", rel)

        # Missing component directories
        for idx, missing_dir in enumerate(("apps/voice-media-worker", "apps/api", "infra/migrations")):
            with self.subTest(case=f"missing_{missing_dir}"):
                partial_files = {
                    rel: content for rel, content in base_files.items()
                    if not rel.startswith(missing_dir + "/")
                }
                partial_repo, partial_sha = make_repo(f"missing-{idx}", partial_files)
                res = run_measure(partial_repo, partial_sha)
                self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertFalse(out_file.exists())

        # Empty untracked directory and untracked-only directory
        untracked_dir_repo, untracked_dir_sha = make_repo(
            "untracked-dir",
            {k: v for k, v in base_files.items() if not k.startswith("apps/api/")},
        )
        (untracked_dir_repo / "apps/api").mkdir(parents=True)
        with self.subTest(case="empty_untracked_dir"):
            self.assertEqual(git_in(untracked_dir_repo, "status", "--porcelain=v1"), "")
            res = run_measure(untracked_dir_repo, untracked_dir_sha)
            self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
            self.assertFalse(out_file.exists())
        with self.subTest(case="nonempty_untracked_dir"):
            (untracked_dir_repo / "apps/api/new.ts").write_text("x\n", encoding="utf-8")
            res = run_measure(untracked_dir_repo, untracked_dir_sha)
            self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
            self.assertFalse(out_file.exists())

        # Independent per-directory revision mismatch via submodule
        stale_repo, stale_sha = make_repo("stale-component", {"placeholder.txt": "old\n"})
        for field, rel_dir in (
            ("workerSha", "apps/voice-media-worker"),
            ("apiSha", "apps/api"),
            ("schemaSha", "infra/migrations"),
        ):
            with self.subTest(case=f"submodule_mismatch_{field}"):
                sub_files = {
                    rel: content for rel, content in base_files.items()
                    if not rel.startswith(rel_dir + "/")
                }
                sub_repo, _ = make_repo(f"sub-{field}", sub_files)
                git_in(sub_repo, "-c", "protocol.file.allow=always",
                       "submodule", "add", "-q", str(stale_repo), rel_dir)
                git_in(sub_repo, "commit", "-qm", "add stale submodule")
                sub_head = git_in(sub_repo, "rev-parse", "HEAD").strip()
                self.assertNotEqual(sub_head, stale_sha)
                self.assertEqual(
                    git_in(sub_repo, "status", "--porcelain=v1", "--untracked-files=all", "--", "."),
                    "",
                )
                res = run_measure(sub_repo, sub_head)
                output = res.stdout + res.stderr
                self.assertNotEqual(res.returncode, 0, output)
                self.assertIn(field, output)
                self.assertFalse(out_file.exists())

        # GIT_DIR spoofing must be ignored
        with self.subTest(case="git_dir_spoofing_ignored"):
            dirty_file = repo / "spoof-untracked.txt"
            dirty_file.write_text("dirty\n", encoding="utf-8")
            decoy_repo, _ = make_repo("decoy", base_files)
            try:
                res = run_measure(repo, head_sha, extra_env={"GIT_DIR": str(decoy_repo / ".git")})
                self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)
                self.assertFalse(out_file.exists())
            finally:
                dirty_file.unlink()


if __name__ == "__main__":
    unittest.main()
