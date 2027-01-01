#!/usr/bin/env python3
from __future__ import annotations

import importlib.util
import json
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


def files(directory: str, names: str) -> list[str]:
    return [directory + name for name in names.split()]


WORKFLOWS = ".github/workflows/"
AGENCY = "tests/e2e/agency-portal-business/"
AGENCY_UNIT = "tests/unit/agency-portal-business/"
BOOKING = "tests/e2e/voice-audio/provider/full-booking/"
LIVE_DOC_UNIT = "tests/unit/system-remediation/sr-live-doc-001/"
SCENARIO = "tests/e2e/voice-audio/scenario/"
SPEECH = "tests/fixtures/voice-audio-e2e/"
VOICE_CI = "tests/e2e/voice-audio/ci/"

# Complete file lists of PRs from 2026-12-24/25 that changed no product code
# and still ran the five E2E jobs, about 100 runner minutes each.
PRS_WITHOUT_E2E_INPUT = {
    4054: files(WORKFLOWS, "voice-full-booking-sim.yml")
    + files("tests/e2e/voice-audio/api-db/", "readback.test.ts readback.ts")
    + files(BOOKING, """
        Containerfile README.md answer-probe.mjs api-boundary.mjs api-preload.mjs caller-lexicon.txt
        caller.mjs caller.py change-scope.mjs clarity.py collect.py conversation.mjs database.ts
        driver-app.mjs durability-probe.mjs entry.sh guard-probe.mjs handoff-observation.mjs
        handoff-probe.mjs keypad.mjs listen.py loader.json maps.mjs media.mjs object-store.mjs
        offline.mjs playback.mjs policy.mjs prior-spend.mjs provider-observation.mjs
        provider-trace.mjs readback-ipc.mjs readback-observation.mjs recorder-probe.mjs recorder.mjs
        run.mjs runtime.mjs settlement.mjs transcript-probe-offline.mjs transcript-probe.mjs
        tsconfig.json""")
    + files(BOOKING + "receipts/", """
        49445262508.json.gz 49450363819.json.gz 49520633316.json.gz 49530499165.json.gz
        49551311968.json.gz 49696507468.json.gz 49702843105.json.gz 49710422019.json.gz
        49733750833.json.gz 49765085017.json.gz 49964927767.json.gz 50703447576.json.gz
        50847171779.json.gz 50866879350.json.gz 50886658598.json.gz 50956886303.json.gz
        51017955639.json.gz 51408490862.json.gz 51474844704.json.gz 51586795933.json.gz
        51619135807.json.gz 51628936344.json.gz 51640650761.json.gz 51658563376.json.gz
        github-history.json""")
    + files(BOOKING + "walkthrough/", """
        Containerfile api-preload.mjs compare.mjs database.mjs dispatch.mjs entry.sh gemini.mjs
        object-store.mjs provider-observation.mjs receipt-script.mjs recording.mjs run.sh shared.mjs
        stand-ins.mjs"""),
    4551: files(WORKFLOWS, "live-document-acceptance.yml")
    + files("docs/04-uat/system-remediation-20260906/",
            "SR-LIVE-DOC-001.md live-document-acceptance-runner.md")
    + files("tests/e2e/system-remediation/sr-live-doc-001/", "live-document-runner.ts")
    + files(LIVE_DOC_UNIT, "live-document-gate.test.ts live-document-runner.test.ts"),
    4564: files("apps/api/tests/unit/", "driver-onboarding-delivery.pg.test.ts")
    + files("docs/04-uat/", "driver-onboarding-dual-channel-acceptance.md"),
    4570: files(WORKFLOWS, "live-invoice-mail-acceptance.yml")
    + files("docs/04-uat/system-remediation-20260906/", "SR-LIVE-INVOICE-MAIL-20261007.md")
    + files("tests/e2e/system-remediation/sr-live-invoice-mail-20261007/", "mailbox_observer.py")
    + files("tests/unit/system-remediation/sr-live-invoice-mail-20261007/", "test_mailbox_observer.py"),
    4575: files(WORKFLOWS, "live-document-acceptance.yml")
    + files("docs/04-uat/system-remediation-20260906/", "live-document-acceptance-runner.md")
    + files("tests/e2e/system-remediation/sr-live-doc-001/", "shared-dev-bank-check.mjs")
    + files(LIVE_DOC_UNIT, "live-document-gate.test.ts shared-dev-bank-check.test.ts"),
    4585: files(SCENARIO, """
        README.md execution-clock-failure.test.mjs execution.md execution.test.mjs timeline.test.mjs""")
    + files(SPEECH, "README.md corpus.test.mjs manifest.json manifest.schema.json seed.mjs")
    + files(SPEECH, "sources.mjs validate.mjs")
    + files(SPEECH + "seeds/", """
        l02-fee-question.ulaw l02-fee-question.wav l02-resume.ulaw l02-resume.wav
        l03-change-not-cancel.ulaw l03-change-not-cancel.wav l05-change-time.ulaw
        l05-change-time.wav l05-lost-item-confirm.ulaw l05-lost-item-confirm.wav l05-lost-item.ulaw
        l05-lost-item.wav l05-resume-confirm.ulaw l05-resume-confirm.wav l06-cancel-later.ulaw
        l06-cancel-later.wav l06-confirm.ulaw l06-confirm.wav l07-driver-cancel-question.ulaw
        l07-driver-cancel-question.wav l08-eta-again.ulaw l08-eta-again.wav l08-eta.ulaw l08-eta.wav
        l09-goodbye.ulaw l09-goodbye.wav"""),
    4597: files(WORKFLOWS, "voice-d2-live-provider-probe.yml")
    + files("docs/04-uat/", "voice-d2-live-provider-harness.md")
    + files("tests/d2/voice-customer-service/",
            "dry-run-verdict.test.mjs workflow-log-privacy.test.mjs"),
    4608: files(WORKFLOWS, "driver-ios-trip-map-simulator.yml")
    + files("tests/e2e/driver-native-ios-map/",
            "README.md local-service.mjs run-simulator.sh trip-flow.yaml")
    + files("tests/unit/driver-native-ios-map-20261225/", "local-service.test.ts"),
    4611: files(WORKFLOWS, "live-document-acceptance.yml")
    + files("docs/04-uat/system-remediation-20260906/", "live-document-acceptance-runner.md")
    + files("tests/e2e/system-remediation/sr-live-doc-001/", "shared-dev-bank-check.mjs")
    + files(LIVE_DOC_UNIT, "live-document-gate.test.ts shared-dev-bank-check.test.ts"),
    4627: files("docs/04-uat/evidence/", "shared-dev-second-tenant-session-20261225.md")
    + files("tests/e2e/shared-dev-second-tenant/", "second-tenant-session.ts")
    + files("tests/unit/shared-dev-second-tenant/", "second-tenant-session.test.ts"),
    4630: files("apps/api/tests/unit/", "driver-push-forwarded-order-dispatch.test.ts"),
    4641: files(WORKFLOWS, "voice-audio-e2e.yml")
    + files(VOICE_CI, """
        README.md hosted-plan.md hosted-plan.test.mjs hosted-workflow.yml.example
        postgis-receipt.md""")
    + files("tests/e2e/voice-audio/compose/", "README.md resource-readback.md"),
    4647: files("tests/e2e/pax-psp-sandbox/", "product-order-stage-flow.test.ts"),
}

# PRs of the same day that changed only tests, but tests the E2E jobs do run.
PRS_WITH_E2E_INPUT = {
    4574: files("tests/e2e/", "tenant-map-booking-ui.spec.ts"),
    4591: files(AGENCY, "shared-dev-password-journey-live.ts shared-dev-password-journey.ts")
    + files(AGENCY_UNIT, """
        shared-dev-password-journey-live.test.ts shared-dev-password-journey.test.ts"""),
    4620: files("docs/04-uat/evidence/", "agency-shared-acceptance-failure-20261225.md")
    + files(AGENCY, "shared-dev-locale.mjs shared-dev-trip-record.mjs")
    + files(AGENCY_UNIT, """
        shared-dev-access-audit.test.ts shared-dev-locale-matrix.test.ts
        shared-dev-login-receipt.test.ts"""),
}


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
            "apps/api/tests/unit/driver-onboarding-delivery.pg.test.ts",
            "tests/d2/voice-customer-service/dry-run-verdict.test.mjs",
            "tests/e2e/driver-native-android-lifecycle/run-emulator.sh",
            "tests/e2e/pax-native-android-return/run-emulator.sh",
            ".github/workflows/live-document-acceptance.yml",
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
            "package.json",
            "pnpm-lock.yaml",
            "playwright.passenger-demo.config.ts",
            "playwright.pax-psp-sandbox.config.ts",
            "vitest.config.ts",
            ".github/workflows/ci-integ.yml",
            ".github/workflows/ci.yml",
            ".github/workflows/deploy-staging.yml",
            ".github/actions/example/action.yml",
            "tools/ci/classify_change_scope.py",
            "tools/ci/test_classify_change_scope.py",
            "tools/voice-d2-live-provider/job-runner.mjs",
            "apps/api/package.json",
            "apps/api/tsconfig.json",
            "apps/api/tests/integration/voice-order-fixture.ts",
            "tests/integration/voice-customer-service/w7-local-postgres.ts",
            "apps/driver-app/tests/unit/example.test.ts",
            "apps/partner-booking-web/tests/integration/example.test.ts",
            "tests/e2e/E2E-001-new-scenario.sh",
            "tests/e2e/agency-portal-business.spec.ts",
            "tests/tenant-localization/tenant-localization.spec.ts",
            "tests/unit/agency-portal-business/four-portal-failure-summary.test.ts",
            "tests/new-suite/example.ts",
            "tests/d2/new-suite/example.test.mjs",
            "tests/e2e/new-suite/example.ts",
            "tests/fixtures/new-suite/example.json",
        ):
            with self.subTest(path=path):
                self.assertEqual(change_scope.classify_paths([inert, path])["e2e"], "true")

    def test_recorded_prs_without_e2e_input_skip_only_the_e2e_jobs(self) -> None:
        for number, paths in PRS_WITHOUT_E2E_INPUT.items():
            with self.subTest(pr=number):
                self.assertEqual(
                    change_scope.classify_paths(paths),
                    {"scope": "product", "product": "true", "orchestrator": "false", "e2e": "false"},
                )

    def test_recorded_prs_with_e2e_input_keep_the_e2e_jobs(self) -> None:
        for number, paths in PRS_WITH_E2E_INPUT.items():
            with self.subTest(pr=number):
                self.assertEqual(change_scope.classify_paths(paths)["e2e"], "true")


class E2eReferenceTest(unittest.TestCase):
    """Follow what the E2E jobs read, so the inert list cannot go stale.

    Starts from the text of the five jobs in ci-integ.yml and follows
    repository paths, relative paths, root package scripts, workspace packages
    and Playwright testMatch patterns through every tracked file they reach.
    Comments are ignored.
    """

    ROOT = MODULE_PATH.parents[2]
    WORKFLOW = ".github/workflows/ci-integ.yml"
    JOBS = (
        "cross-surface-e2e",
        "ui-route-e2e",
        "ui-shared-order-e2e",
        "ui-bureau-acceptance-e2e",
        "ui-airport-shared-order-e2e",
    )
    REPO_PATH = re.compile(
        r"(?:\.github|apps|infra|operations|packages|scripts|support|tests|tools)/[\w./-]+"
        r"|(?:playwright\.[\w-]+|vitest)\.config(?:\.ts)?"
    )
    RELATIVE_PATH = re.compile(r"""["'`](\.{1,2}/[^"'`\n]+)["'`]""")
    # "${SCRIPT_DIR}/lib" and join(__dirname, "lib") both mean "./lib".
    SHELL_DIRECTORY = re.compile(r"\$\{?(?:SCRIPT_DIR|__dirname)\}?(?=/)")
    NODE_DIRECTORY = re.compile(r"""__dirname,\s*(["'`])(?!\.)""")
    # join("tests", "unit") and Path / "tests" / "unit" both mean "tests/unit".
    PATH_PARTS = re.compile(r"""["'`][\w./-]+["'`](?:\s*[,/]\s*["'`][\w./-]+["'`])+""")
    PART_BREAK = re.compile(r"""["'`]\s*[,/]\s*["'`]""")
    ROOT_SCRIPT = re.compile(r"pnpm (?:run )?([\w:-]+)")
    PACKAGE = re.compile(r"(?:@drts|apps|packages)/([\w-]+)")
    TEST_MATCH = re.compile(r"testMatch:(.*?)(?=\n\s*\w+:|\Z)", re.DOTALL)
    REGEX_LITERAL = re.compile(r"/((?:\\.|[^/\n\\])+)/")
    COMMENT = re.compile(r"^\s*(?://|/\*|\*|#).*$", re.MULTILINE)
    SUFFIXES = ("", ".ts", ".tsx", ".mts", ".mjs", ".cjs", ".js", ".json", "/index.ts")
    # Paths held as text and never opened. The bridge lists globs a dispatched
    # task may not write; the bureau job's unit test compares this workflow's
    # commands as strings.
    NOT_READ = {
        ("apps/api/src/modules/platform-admin-assistant/"
         "platform-admin-assistant.orchestrator-bridge.ts", ".github/workflows/"),
        (".github/workflows/shared-dev-password-journey.yml",
         "tests/e2e/system-remediation/sr-live-mail-001/deployment-guard.py"),
    }

    @classmethod
    def setUpClass(cls) -> None:
        listing = subprocess.run(
            ["git", "ls-files", "-z"], cwd=cls.ROOT, check=True, capture_output=True
        ).stdout
        cls.tracked = {path.decode() for path in listing.split(b"\0") if path}
        cls.directories: dict[str, set[str]] = {}
        for path in cls.tracked:
            for parent in Path(path).parents:
                cls.directories.setdefault(str(parent), set()).add(path)
        cls.excludes: dict[str, re.Pattern[str]] = {}
        cls.unedited: dict[str, set[str]] = {}

    def setUp(self) -> None:
        # Text that a test puts in place of a tracked file.
        self.edited: dict[str, str] = {}

    def read(self, path: str) -> str:
        if path in self.edited:
            return self.edited[path]
        try:
            return (self.ROOT / path).read_text()
        except (UnicodeDecodeError, FileNotFoundError):
            return ""

    def job(self, name: str) -> str:
        match = re.search(rf"^  {name}:\n.*?(?=^  [\w-]+:\n|\Z)", self.read(self.WORKFLOW), re.M | re.S)
        self.assertIsNotNone(match, f"Missing E2E job: {name}")
        return match.group(0)

    def resolve(self, path: str) -> set[str]:
        path = path.rstrip("./")
        stem = re.sub(r"\.[mc]?js$", "", path)
        found = {base + suffix for base in (path, stem) for suffix in self.SUFFIXES} & self.tracked
        # A directory counts only when it names one suite, not all of tests/e2e.
        if not found and (path.count("/") >= 2 or path == ".github/workflows"):
            found = self.directories.get(path, set())
        return found

    def package_inputs(self, name: str) -> set[str]:
        """What a build or server of this workspace package can read.

        Only a package built by plain `tsc -p` states its inputs. Next, Expo
        and Tailwind may read anything in the package directory.
        """
        found: set[str] = set()
        for root in (f"apps/{name}", f"packages/{name}"):
            if f"{root}/package.json" not in self.tracked:
                continue
            scripts = json.loads(self.read(f"{root}/package.json")).get("scripts", {})
            compiler = re.fullmatch(r"tsc -p (\S+)", scripts.get("build", ""))
            if not compiler:
                found |= self.directories[root]
                continue
            found |= {f"{root}/package.json", f"{root}/{compiler[1]}"}
            config = json.loads(self.read(f"{root}/{compiler[1]}"))
            included = self.globs(root, config.get("files", []) + config.get("include", ["**/*"]))
            excluded = self.globs(root, config.get("exclude", []))
            found |= {path for path in self.tracked
                      if included.fullmatch(path) and not excluded.fullmatch(path)}
            for stage in ("prebuild", "build", "postbuild", "prestart", "start", "predev", "dev"):
                for word in re.findall(r"[\w./-]+", scripts.get(stage, "")):
                    found |= self.resolve(os.path.normpath(f"{root}/{word}"))
        return found

    def excluded_from_compile(self, path: str) -> bool:
        """A package file that a bundler may scan but whose imports it never follows."""
        root = "/".join(path.split("/")[:2])
        if not root.startswith(("apps/", "packages/")) or f"{root}/tsconfig.json" not in self.tracked:
            return False
        if root not in self.excludes:
            config = json.loads(self.read(f"{root}/tsconfig.json"))
            self.excludes[root] = self.globs(root, config.get("exclude", []))
        return self.excludes[root].fullmatch(path) is not None

    @staticmethod
    def globs(root: str, patterns: list[str]) -> re.Pattern[str]:
        """tsconfig globs of the package at `root`, as one pattern for repository paths."""
        found = []
        for pattern in patterns:
            glob = re.escape(os.path.normpath(f"{root}/{pattern}"))
            for token, regex in ((r"\*\*/", "(?:.*/)?"), (r"\*\*", ".*"), (r"\*", "[^/]*")):
                glob = glob.replace(token, regex)
            # A bare directory name covers everything below it.
            found.append(f"{glob}(?:/.*)?")
        return re.compile("|".join(found) or r"(?!)")

    def references(self, path: str, text: str) -> set[str]:
        """Tracked files, and `package:<name>` nodes, that this text names."""
        text = self.COMMENT.sub("", text)
        for name in self.ROOT_SCRIPT.findall(text):
            text += "\n" + self.root_scripts.get(name, "")
        text = self.NODE_DIRECTORY.sub(r"\1./", self.SHELL_DIRECTORY.sub(".", text))
        for parts in self.PATH_PARTS.findall(text):
            text += "\n" + self.PART_BREAK.sub("/", parts)
        found: set[str] = set()
        for literal in set(self.REPO_PATH.findall(text)):
            if (path, literal) not in self.NOT_READ:
                found |= self.resolve(literal)
        for literal in set(self.RELATIVE_PATH.findall(text)):
            found |= self.resolve(os.path.normpath(os.path.join(os.path.dirname(path), literal)))
        found |= {f"package:{name}" for name in self.PACKAGE.findall(text)}
        if path.startswith("playwright."):
            for block in self.TEST_MATCH.findall(text):
                for pattern in self.REGEX_LITERAL.findall(block):
                    found |= {item for item in self.tracked
                              if item.startswith("tests/") and re.search(pattern, item)}
        return found

    def follow(self, node: str) -> set[str]:
        package = node.removeprefix("package:")
        edited = any(path == node or path.split("/")[1:2] == [package] for path in self.edited)
        if node in self.unedited and not edited:
            return self.unedited[node]
        if package != node:
            found = self.package_inputs(package)
        # No E2E job builds an image.
        elif node.endswith((".md", "Dockerfile")) or self.excluded_from_compile(node):
            found = set()
        else:
            found = self.references(node, self.read(node))
        if not edited:
            self.unedited[node] = found
        return found

    def consumed(self) -> dict[str, str]:
        self.root_scripts = json.loads(self.read("package.json"))["scripts"]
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
            node = pending.pop()
            for item in self.follow(node):
                if item not in via:
                    via[item] = node
                    pending.append(item)
        return via

    def missed(self) -> dict[str, str]:
        return {path: source for path, source in self.consumed().items()
                if change_scope.is_e2e_inert_path(path)}

    def test_e2e_jobs_read_nothing_classified_as_inert(self) -> None:
        via = self.consumed()
        # Prove the walk reaches each kind of input before trusting its answer.
        for reached in (
            "tests/e2e/run-e2e-hermetic.sh",
            "tests/e2e/pax-bureau-acceptance.spec.ts",
            "tests/unit/agency-portal-business/four-portal-failure-summary.test.ts",
            "tests/unit/sr-prod-full-surface-rail-20261012/production-rail.test.ts",
            "tests/e2e/system-remediation/sr-qa-tenant-001/appmodule-acceptance-seed.ts",
            # A workflow file that a scenario opens.
            ".github/workflows/deploy-prod.yml",
            # A tool that Playwright starts, and what that tool imports.
            "tools/dev-ops-enablement/start-hosted-ops.ts",
            "tests/e2e/owned-referral-business-journey/protocol.ts",
            # A root package script.
            "operations/database/db-apply.sh",
            # One API test file, imported by a consumed harness.
            "apps/api/tests/integration/voice-order-fixture.ts",
            "tests/integration/voice-customer-service/w7-local-postgres.ts",
            # The API build compiles src only; `next build` also checks an app's tests.
            "apps/api/src/main.ts",
            *self.directories["apps/tenant-console-web/tests"],
        ):
            self.assertIn(reached, via)
        self.assertEqual(
            sorted(f"{path} (read by {source})" for path, source in self.missed().items()), [],
            "The E2E jobs read these paths. Add their directories to E2E_CONSUMED_PREFIXES "
            "in tools/ci/classify_change_scope.py.",
        )

    def test_shared_order_payment_inputs_individually_require_e2e(self) -> None:
        via = self.consumed()
        for name, required in (
            ("ecpay-browser.ts", True),
            ("evidence.ts", True),
            ("product-order-harness.ts", False),
        ):
            path = f"tests/e2e/pax-psp-sandbox/{name}"
            with self.subTest(path=path):
                self.assertIn(path, self.tracked)
                self.assertEqual(path in via, required)
                self.assertEqual(
                    change_scope.classify_paths([path]),
                    {"scope": "product", "product": "true", "orchestrator": "false",
                     "e2e": "true" if required else "false"},
                )

    def test_a_new_reference_to_an_inert_file_is_reported(self) -> None:
        """Make one E2E input read one inert file, once for each way of naming it."""
        spec = "tests/e2e/pax-functional-demo.spec.ts"
        api_test = "apps/api/tests/unit/driver-onboarding-delivery.pg.test.ts"
        for edited, old, new, target in (
            (self.WORKFLOW, "run: ./tests/e2e/run-e2e-hermetic.sh",
             "run: node tests/e2e/pax-psp-sandbox/product-order-harness.ts",
             "tests/e2e/pax-psp-sandbox/product-order-harness.ts"),
            ("playwright.passenger-demo.config.ts", r"/pax-functional-demo\.spec\.ts/",
             r"/shared-dev-second-tenant\/.*\.ts/",
             "tests/e2e/shared-dev-second-tenant/second-tenant-session.ts"),
            (spec, "", 'import "./pax-native-ios-return/local-service.mjs";\n',
             "tests/e2e/pax-native-ios-return/local-service.mjs"),
            (spec, "", 'readFileSync(".github/workflows/live-document-acceptance.yml");\n',
             ".github/workflows/live-document-acceptance.yml"),
            (spec, "", 'readFileSync("apps/api/tests/unit/driver-onboarding-delivery.pg.test.ts");\n', api_test),
            (spec, "", 'readdirSync(join(root, ".github", "workflows"));\n',
             ".github/workflows/voice-d2-live-provider-probe.yml"),
            (spec, "", 'readFileSync(join(__dirname, "pax-psp-sandbox", "harness.ts"));\n',
             "tests/e2e/pax-psp-sandbox/harness.ts"),
            (spec, "", 'readdirSync(resolve(__dirname, "../d2/voice-customer-service"));\n',
             "tests/d2/voice-customer-service/dry-run-verdict.test.mjs"),
            ("package.json", '"db:migrate": "', '"db:migrate": "node tests/e2e/voice-audio/scenario/execution.mjs && ',
             "tests/e2e/voice-audio/scenario/execution.mjs"),
            ("tests/e2e/run-e2e.sh", "", 'source "${SCRIPT_DIR}/driver-native-ios-map/run-simulator.sh"\n',
             "tests/e2e/driver-native-ios-map/run-simulator.sh"),
            ("tools/dev-ops-enablement/start-hosted-ops.ts", "",
             'join("tests", "fixtures", "voice-audio-e2e", "manifest.json");\n',
             "tests/fixtures/voice-audio-e2e/manifest.json"),
            ("apps/api/src/main.ts", "", 'import "../tests/unit/driver-onboarding-delivery.pg.test";\n', api_test),
            ("apps/api/tsconfig.json", '"src/**/*.ts"', '"src/**/*.ts", "tests/**/*.ts"', api_test),
            ("apps/api/package.json", '"build": "tsc -p tsconfig.json"', '"build": "nest build"', api_test),
            ("apps/api/package.json", '"start": "node dist/main.js"', '"start": "node tests/unit"', api_test),
        ):
            with self.subTest(edited=edited, target=target):
                self.edited = {}
                original = self.read(edited)
                self.assertIn(old, original)
                self.assertNotIn(target, self.missed())
                self.edited = {edited: original.replace(old, new, 1)}
                self.assertIn(target, self.missed())

    def test_ci_workflows_and_the_tools_they_call_keep_the_e2e_jobs(self) -> None:
        self.assertIn(self.WORKFLOW, change_scope.CI_WORKFLOWS)
        for workflow in change_scope.CI_WORKFLOWS:
            called = {path for literal in self.REPO_PATH.findall(self.COMMENT.sub("", self.read(workflow)))
                      for path in self.resolve(literal)}
            self.assertIn("tools/ci/classify_change_scope.py", called)
            # Orchestrator tools never needed E2E, and a test file that these
            # workflows name still runs in the job that names it.
            for path in {workflow, *called}:
                if not change_scope.is_non_product_path(path) and not path.startswith("tests/"):
                    with self.subTest(workflow=workflow, path=path):
                        self.assertEqual(change_scope.classify_paths([path])["e2e"], "true")

    def test_every_e2e_job_is_followed_and_aggregated(self) -> None:
        gated = set(re.findall(r"^  ([\w-]+):\n(?:(?!^  [\w-]+:\n).)*?needs\.changes\.outputs\.e2e == 'true'",
                               self.read(self.WORKFLOW), re.M | re.S))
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
