"""Execute the voice-audio workflow guards without a database or PBX."""

import copy
import hashlib
import json
import os
from pathlib import Path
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
                    sanitized = json.loads(evidence.read_text())
                    self.assertNotIn("private-fixture-value", evidence.read_text())
                    self.assertEqual(sanitized["sourceSha"], SHA)
                    self.assertEqual(sanitized["schema"]["postgres"], "16.13")
                    self.assertEqual(sanitized["receiptSha256"], hashlib.sha256(payload.encode()).hexdigest())


if __name__ == "__main__":
    unittest.main()
