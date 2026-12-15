#!/usr/bin/env python3
from __future__ import annotations

import importlib.util
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


MODULE_PATH = Path(__file__).with_name("classify_change_scope.py")
SPEC = importlib.util.spec_from_file_location("classify_change_scope", MODULE_PATH)
assert SPEC is not None and SPEC.loader is not None
change_scope = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(change_scope)


class ChangeScopeTest(unittest.TestCase):
    def test_tool_only_diff_skips_product_gates(self) -> None:
        result = change_scope.classify_paths(
            [
                "tools/development-orchestrator/github_bus.py",
                "tools/development-orchestrator/test_github_bus.py",
                "tools/task-dispatch/dispatch-stage1-functional-completion-20260808.py",
                ".orchestrator/config.json",
            ]
        )

        self.assertEqual(
            result,
            {"scope": "tool-only", "product": "false", "orchestrator": "true", "e2e": "false"},
        )

    def test_product_diff_runs_product_gates(self) -> None:
        result = change_scope.classify_paths(["apps/api/src/index.ts"])

        self.assertEqual(
            result,
            {"scope": "product", "product": "true", "orchestrator": "false", "e2e": "true"},
        )

    def test_mixed_diff_runs_both_gate_families(self) -> None:
        result = change_scope.classify_paths(
            ["apps/api/src/index.ts", "tools/development-orchestrator/github_bus.py"]
        )

        self.assertEqual(
            result,
            {"scope": "mixed", "product": "true", "orchestrator": "true", "e2e": "true"},
        )

    def test_docs_only_diff_is_non_product(self) -> None:
        result = change_scope.classify_paths(["docs/ops/branch-strategy.md", "README.md"])

        self.assertEqual(
            result,
            {"scope": "non-product", "product": "false", "orchestrator": "false", "e2e": "false"},
        )

    def test_workflow_and_classifier_changes_default_to_product(self) -> None:
        result = change_scope.classify_paths(
            [".github/workflows/ci.yml", "tools/ci/classify_change_scope.py"]
        )

        self.assertEqual(result["scope"], "product")
        self.assertEqual(result["product"], "true")

    def test_full_events_and_empty_diffs_fail_safe(self) -> None:
        expected = {"scope": "full", "product": "true", "orchestrator": "true", "e2e": "true"}

        self.assertEqual(change_scope.classify_paths([], force_full=True), expected)
        self.assertEqual(change_scope.classify_paths([]), expected)

    def test_unknown_paths_keep_product_gates(self) -> None:
        result = change_scope.classify_paths(["new-unclassified-surface/example.py"])
        self.assertEqual(result["product"], "true")
        self.assertEqual(result["e2e"], "true")

    def test_tests_outside_the_e2e_jobs_keep_product_gates_without_e2e(self) -> None:
        for path in (
            "tests/unit/voice-langgeoqa-evidence/evidence.test.ts",
            "tests/integration/voice-customer-service/compose.integration.test.ts",
            "tests/e2e/voice-audio/sip-ua-spike/test_spike.py",
            "tests/e2e/system-remediation/sr-live-driver-001/runner.ts",
            "support/unblock/TASK-1/decision.md",
        ):
            with self.subTest(path=path):
                result = change_scope.classify_paths([path, "docs/04-uat/evidence.md"])
                self.assertEqual(
                    result,
                    {"scope": "product", "product": "true", "orchestrator": "false", "e2e": "false"},
                )

    def test_one_e2e_relevant_path_restores_the_e2e_jobs(self) -> None:
        inert = "tests/unit/voice-langgeoqa-evidence/evidence.test.ts"
        for path in (
            "apps/api/src/index.ts",
            "packages/contracts/src/index.ts",
            "infra/migrations/0001.sql",
            "pnpm-lock.yaml",
            "playwright.passenger-demo.config.ts",
            ".github/workflows/ci-integ.yml",
            "tests/e2e/E2E-001-new-scenario.sh",
            "tests/e2e/agency-portal-business.spec.ts",
            "tests/tenant-localization/tenant-localization.spec.ts",
            "tests/unit/agency-portal-business/four-portal-failure-summary.test.ts",
            "tests/new-suite/example.ts",
        ):
            with self.subTest(path=path):
                self.assertEqual(change_scope.classify_paths([inert, path])["e2e"], "true")


class E2eReferenceTest(unittest.TestCase):
    """Follow what the E2E jobs read, so the inert list cannot go stale.

    Starts from the text of the five jobs in ci-integ.yml and follows
    repository paths, relative paths and Playwright testMatch patterns through
    every tracked file they reach. Comments are ignored.
    """

    ROOT = MODULE_PATH.parents[2]
    JOBS = (
        "cross-surface-e2e",
        "ui-route-e2e",
        "ui-shared-order-e2e",
        "ui-bureau-acceptance-e2e",
        "ui-airport-shared-order-e2e",
    )
    REPO_PATH = re.compile(r"(?:tests|support)/[\w./-]+|playwright\.[\w-]+\.config(?:\.ts)?")
    RELATIVE_PATH = re.compile(r"""["'`](\.{1,2}/[^"'`\n]+)["'`]""")
    TEST_MATCH = re.compile(r"testMatch:(.*?)(?=\n\s*\w+:|\Z)", re.DOTALL)
    REGEX_LITERAL = re.compile(r"/((?:\\.|[^/\n\\])+)/")
    COMMENT = re.compile(r"^\s*(?://|/\*|\*|#).*$", re.MULTILINE)
    SUFFIXES = ("", ".ts", ".tsx", ".mts", ".mjs", ".cjs", ".js", ".json", "/index.ts")

    @classmethod
    def setUpClass(cls) -> None:
        listing = subprocess.run(
            ["git", "ls-files", "-z"], cwd=cls.ROOT, check=True, capture_output=True
        ).stdout
        cls.tracked = {path.decode() for path in listing.split(b"\0") if path}
        cls.workflow = (cls.ROOT / ".github/workflows/ci-integ.yml").read_text()

    def job(self, name: str) -> str:
        match = re.search(rf"^  {name}:\n.*?(?=^  [\w-]+:\n|\Z)", self.workflow, re.M | re.S)
        self.assertIsNotNone(match, f"Missing E2E job: {name}")
        return match.group(0)

    def resolve(self, path: str) -> set[str]:
        path = path.rstrip("./")
        stem = re.sub(r"\.[mc]?js$", "", path)
        found = {base + suffix for base in (path, stem) for suffix in self.SUFFIXES} & self.tracked
        # A directory counts only when it names one suite, not all of tests/e2e.
        if not found and path.count("/") >= 2:
            found = {item for item in self.tracked if item.startswith(path + "/")}
        return found

    def references(self, path: str, text: str) -> set[str]:
        text = self.COMMENT.sub("", text)
        found: set[str] = set()
        for literal in self.REPO_PATH.findall(text):
            found |= self.resolve(literal)
        for literal in self.RELATIVE_PATH.findall(text):
            found |= self.resolve(os.path.normpath(os.path.join(os.path.dirname(path), literal)))
        if path.startswith("playwright."):
            for block in self.TEST_MATCH.findall(text):
                for pattern in self.REGEX_LITERAL.findall(block):
                    found |= {item for item in self.tracked
                              if item.startswith("tests/") and re.search(pattern, item)}
        return found

    def consumed(self) -> dict[str, str]:
        via: dict[str, str] = {}
        for name in self.JOBS:
            for item in self.references("", self.job(name)):
                via.setdefault(item, f"job {name}")
        # run-e2e-hermetic.sh discovers the scenarios with find.
        for item in self.tracked:
            if re.fullmatch(r"tests/e2e/E2E-[^/]*\.sh", item):
                via.setdefault(item, "run-e2e-hermetic.sh")
        pending = list(via)
        while pending:
            path = pending.pop()
            if path.endswith(".md"):
                continue
            try:
                text = (self.ROOT / path).read_text()
            except (UnicodeDecodeError, FileNotFoundError):
                continue
            for item in self.references(path, text):
                if item not in via:
                    via[item] = path
                    pending.append(item)
        return via

    def test_e2e_jobs_read_nothing_classified_as_inert(self) -> None:
        via = self.consumed()
        # Prove the walk reaches each kind of input before trusting its answer.
        for reached in (
            "tests/e2e/run-e2e-hermetic.sh",
            "tests/e2e/pax-bureau-acceptance.spec.ts",
            "tests/unit/agency-portal-business/four-portal-failure-summary.test.ts",
            "tests/unit/sr-prod-full-surface-rail-20261012/production-rail.test.ts",
            "tests/e2e/system-remediation/sr-qa-tenant-001/appmodule-acceptance-seed.ts",
        ):
            self.assertIn(reached, via)
        missed = sorted(f"{path} (read by {source})" for path, source in via.items()
                        if change_scope.is_e2e_inert_path(path))
        self.assertEqual(
            missed, [],
            "The E2E jobs read these paths. Add their directories to E2E_CONSUMED_PREFIXES "
            "in tools/ci/classify_change_scope.py.",
        )

    def test_every_e2e_job_is_followed_and_aggregated(self) -> None:
        gated = set(re.findall(r"^  ([\w-]+):\n(?:(?!^  [\w-]+:\n).)*?needs\.changes\.outputs\.e2e == 'true'",
                               self.workflow, re.M | re.S))
        self.assertEqual(gated, set(self.JOBS))
        for name in self.JOBS:
            self.assertIn(f"needs.{name}.result", self.job("e2e"))


class E2eAggregateTest(unittest.TestCase):
    """Run the shell of the `e2e` aggregate, which required ci-integ depends on."""

    def run_aggregate(self, required: str, changed_job: str, result: str) -> int:
        workflow = (MODULE_PATH.parents[2] / ".github/workflows/ci-integ.yml").read_text()
        job = re.search(r"^  e2e:\n.*?(?=^  [\w-]+:\n|\Z)", workflow, re.M | re.S).group(0)
        self.assertIn("          E2E_REQUIRED: ${{ needs.changes.outputs.e2e }}\n", job)
        script = job.split("        run: |\n", 1)[1]

        def value(match: re.Match[str]) -> str:
            key = match.group(1)
            if key == "needs.candidate.outputs.run_full_ci":
                return "true"
            return result if key == f"needs.{changed_job}.result" else "success"

        rendered = re.sub(r"\$\{\{ (needs\.[\w.-]+) \}\}", value, script)
        return subprocess.run(
            ["bash", "-e", "-c", rendered], capture_output=True,
            env={**os.environ, "E2E_REQUIRED": required},
        ).returncode

    def test_skipped_suite_passes_only_when_the_classifier_excluded_it(self) -> None:
        for name in E2eReferenceTest.JOBS:
            with self.subTest(job=name):
                self.assertEqual(self.run_aggregate("false", name, "skipped"), 0)
                self.assertEqual(self.run_aggregate("true", name, "success"), 0)
                self.assertNotEqual(self.run_aggregate("true", name, "skipped"), 0)
                self.assertNotEqual(self.run_aggregate("", name, "skipped"), 0)
                self.assertNotEqual(self.run_aggregate("true", name, "failure"), 0)
                self.assertNotEqual(self.run_aggregate("false", name, "cancelled"), 0)


class DivergedPrScopeTest(unittest.TestCase):
    """Exercise the CLI against real history, including independent trunk work."""

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="ci-pr-scope-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.git("init", "-q", "-b", "dev")
        self.git("config", "user.name", "Scope regression")
        self.git("config", "user.email", "scope@example.invalid")
        self.write("apps/api/src/index.ts", "export const original = true;\n")
        self.write("tools/development-orchestrator/common.py", "BASELINE = True\n")
        self.base = self.commit("Common base")
        self.write("apps/api/src/trunk-only.ts", "export const unrelatedTrunkFeature = true;\n")
        self.trunk = self.commit("Independent product change on dev")
        self.git("checkout", "-q", "-b", "candidate", self.base)
        self.output_counter = 0

    def git(self, *args: str) -> str:
        return subprocess.run(["git", *args], cwd=self.repo, check=True,
                              capture_output=True, text=True).stdout.strip()

    def write(self, path: str, text: str) -> None:
        target = self.repo / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text)

    def commit(self, message: str) -> str:
        self.git("add", ".")
        self.git("commit", "-qm", message)
        return self.git("rev-parse", "HEAD")

    def classify(self, head: str, event: str = "pull_request", base_ref: str = "dev",
                 base_sha: str | None = None) -> tuple[subprocess.CompletedProcess[str], dict[str, str]]:
        self.output_counter += 1
        output = self.root / f"outputs-{self.output_counter}"
        result = subprocess.run(
            [sys.executable, str(MODULE_PATH), "--event-name", event,
             "--base-ref", base_ref, "--base-sha", self.trunk if base_sha is None else base_sha,
             "--head-sha", head, "--github-output", str(output)],
            cwd=self.repo, capture_output=True, text=True,
        )
        values = dict(line.split("=", 1) for line in output.read_text().splitlines()) if output.exists() else {}
        return result, values

    def test_trunk_product_changes_do_not_expand_a_tool_only_pr(self) -> None:
        self.write("tools/development-orchestrator/common.py", "BASELINE = False\n")
        result, values = self.classify(self.commit("Candidate tooling fix"))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(values, {"scope": "tool-only", "product": "false", "orchestrator": "true", "e2e": "false"})
        self.assertNotIn("apps/api", result.stdout)

    def test_candidate_product_changes_still_require_product_ci(self) -> None:
        self.write("tools/development-orchestrator/common.py", "BASELINE = False\n")
        self.write("apps/api/src/own-feature.ts", "export const candidateFeature = true;\n")
        result, values = self.classify(self.commit("Candidate product and tooling changes"))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(values, {"scope": "mixed", "product": "true", "orchestrator": "true", "e2e": "true"})
        self.assertIn("apps/api/src/own-feature.ts", result.stdout)
        self.assertNotIn("trunk-only.ts", result.stdout)

    def test_product_rename_into_docs_keeps_deleted_product_path(self) -> None:
        (self.repo / "docs").mkdir()
        self.git("mv", "apps/api/src/index.ts", "docs/archived-source.ts")
        result, values = self.classify(self.commit("Move product source into docs"))
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(values["product"], "true")
        self.assertEqual(values["e2e"], "true")
        self.assertIn("apps/api/src/index.ts", result.stdout)
        self.assertIn("docs/archived-source.ts", result.stdout)

    def test_non_pr_main_empty_and_missing_base_still_run_full_ci(self) -> None:
        self.write("tools/development-orchestrator/common.py", "BASELINE = False\n")
        head = self.commit("Candidate tooling fix")
        for args in ((head, "push"), (head, "workflow_dispatch"),
                     (head, "pull_request", "main"), (self.base,)):
            with self.subTest(args=args):
                result, values = self.classify(*args)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(values, {"scope": "full", "product": "true", "orchestrator": "true", "e2e": "true"})
        result, values = self.classify(head, base_sha="")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(values["scope"], "full")

    def test_unavailable_history_does_not_report_a_green_scope(self) -> None:
        result, values = self.classify(self.base, base_sha="f" * 40)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(values, {})

    def test_scope_jobs_fetch_history_for_merge_base(self) -> None:
        workflows = MODULE_PATH.parents[2] / ".github/workflows"
        for file, job in (("ci.yml", "scope"), ("ci-integ.yml", "changes")):
            with self.subTest(workflow=file):
                text = (workflows / file).read_text()
                block = text.split(f"\n  {job}:\n", 1)[1].split("      - name:", 1)[0]
                self.assertIn("uses: actions/checkout@", block)
                self.assertIn("fetch-depth: 0", block)


if __name__ == "__main__":
    unittest.main()
