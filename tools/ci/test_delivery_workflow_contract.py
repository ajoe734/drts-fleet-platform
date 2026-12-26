"""Exercise CI ownership and image-build contracts without runners or cloud access."""
from __future__ import annotations

import ast
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

from tools.ci.test_workflow_unit_partitioning import job_block


ROOT = Path(__file__).resolve().parents[2]
CI = (ROOT / ".github/workflows/ci.yml").read_text()
INTEG = (ROOT / ".github/workflows/ci-integ.yml").read_text()
DEPLOY = (ROOT / ".github/workflows/deploy-dev.yml").read_text()
# Read from the bus, which approves this environment, so the two cannot differ.
UI_E2E_ENVIRONMENT = re.search(
    r'^UI_E2E_ENVIRONMENT = "(.+)"$',
    (ROOT / "tools/development-orchestrator/github_bus.py").read_text(), re.MULTILINE).group(1)


def step_block(job: str, name: str) -> str:
    match = re.search(rf"^      - name: {re.escape(name)}\n(.*?)(?=^      - |\Z)",
                      job, re.MULTILINE | re.DOTALL)
    if not match:
        raise AssertionError(f"Missing step: {name}")
    return match.group(1)


def scalar(block: str, key: str, indent: int) -> str:
    match = re.search(rf"^{' ' * indent}{re.escape(key)}: (.+)$", block, re.MULTILINE)
    if not match:
        raise AssertionError(f"Missing {key}")
    return match.group(1)


def expression(text: str, context: dict[str, object]) -> object:
    """Evaluate only the boolean/comparison subset used by these jobs."""
    text = text.removeprefix("${{").removesuffix("}}").strip()
    text = re.sub(r"\b(?:github|needs|matrix|steps)\.[\w.-]+",
                  lambda match: repr(context[match.group()]), text)
    text = text.replace("&&", " and ").replace("||", " or ")
    text = re.sub(r"(?<!['\"])\btrue\b(?!['\"])", "True", text)
    text = re.sub(r"(?<!['\"])\bfalse\b(?!['\"])", "False", text)
    tree = ast.parse(text, mode="eval")
    allowed = (ast.Expression, ast.BoolOp, ast.And, ast.Or, ast.Compare,
               ast.Eq, ast.NotEq, ast.Constant)
    for node in ast.walk(tree):
        if not isinstance(node, allowed):
            raise AssertionError(f"Unsupported expression: {text}")
    return eval(compile(tree, "<workflow expression>", "eval"), {"__builtins__": {}})


def eval_template(template: str, context: dict[str, object]) -> str:
    """Render a workflow string containing one or more `${{ ... }}` expressions."""
    return re.sub(
        r"\$\{\{\s*(.*?)\s*\}\}",
        lambda match: str(expression(match.group(1), context)),
        template,
    )


def extract_gate_script(workflow_text: str, job_name: str) -> str:
    """Extract the exact shell script of the `id: gate` step in `job_name`."""
    block = job_block(workflow_text, job_name)
    match = re.search(
        r"^      - id: gate\n(?:        [^\n]*\n)*?        run: \|\n((?:          [^\n]*\n)+)",
        block,
        re.MULTILINE,
    )
    if not match:
        raise AssertionError(f"Missing id: gate run script in {job_name}")
    return "\n".join(line[10:] for line in match.group(1).splitlines())


def run_workflow_gate(
    workflow: str,
    *,
    event_name: str,
    event_action: str = "",
    base_ref: str = "",
    pr_draft: bool | None = None,
) -> dict[str, str]:
    """Execute the real `ci.yml` or `ci-integ.yml` `id: gate` script with bash -e."""
    if workflow == "ci.yml":
        script = extract_gate_script(CI, "scope")
    elif workflow == "ci-integ.yml":
        script = extract_gate_script(INTEG, "candidate")
    else:
        raise ValueError(f"Unknown workflow: {workflow}")
    with tempfile.TemporaryDirectory(prefix="workflow-gate-") as tmp:
        output_path = Path(tmp) / "github-output"
        env = {
            **os.environ,
            "EVENT_NAME": event_name,
            "EVENT_ACTION": event_action,
            "BASE_REF": base_ref,
            "PR_DRAFT": "" if pr_draft is None else str(pr_draft).lower(),
            "GITHUB_OUTPUT": str(output_path),
        }
        result = subprocess.run(["bash", "-e", "-c", script], capture_output=True, text=True, env=env)
        if result.returncode != 0:
            raise AssertionError(f"{workflow} gate failed ({result.returncode}): {result.stdout}{result.stderr}")
        outputs: dict[str, str] = {}
        for line in output_path.read_text(encoding="utf-8").splitlines():
            if "=" in line:
                key, value = line.split("=", 1)
                outputs[key] = value
        return outputs


def simulate_concurrency(
    events: list[tuple[str, dict[str, object]]],
    group_template: str,
    cancel_expr: str,
) -> list[str]:
    """Simulate GitHub Actions concurrency (max 1 running + 1 pending per group).

    Per GitHub Docs, `cancel-in-progress: false` protects only the running run;
    a third queued run in the same group cancels/replaces the pending run.
    Returns the ordered list of cancelled run labels.
    """
    groups: dict[str, dict[str, str | None]] = {}
    cancelled: list[str] = []
    for label, ctx in events:
        group = eval_template(group_template, ctx)
        cancel_in_progress = bool(expression(cancel_expr, ctx))
        slot = groups.setdefault(group, {"running": None, "pending": None})
        if cancel_in_progress:
            if slot["pending"] is not None:
                cancelled.append(slot["pending"])
                slot["pending"] = None
            if slot["running"] is not None:
                cancelled.append(slot["running"])
            slot["running"] = label
        else:
            if slot["running"] is None:
                slot["running"] = label
            else:
                if slot["pending"] is not None:
                    cancelled.append(slot["pending"])
                slot["pending"] = label
    return cancelled


def enabled(block: str, indent: int, context: dict[str, object]) -> bool:
    if not re.search(rf"^{' ' * indent}if:", block, re.MULTILINE):
        return True
    return bool(expression(scalar(block, "if", indent), context))


# Workspace packages delegated from ci.yml product_fast_checks to ci-integ.yml
# typecheck on ready dev PRs (identical command, Node/pnpm, --maxWorkers=1).
DELEGATED_WORKSPACE_PACKAGES = (
    "@drts/agency-portal-web",
    "@drts/channel-partner-portal-web",
    "@drts/driver-app",
    "@drts/enterprise-dispatch-web",
    "@drts/fleet-partner-portal-web",
    "@drts/ops-console-web",
    "@drts/partner-booking-web",
    "@drts/platform-admin-web",
    "@drts/referral-embed-web",
    "@drts/tenant-console-web",
    "@drts/shared-test-fixtures",
    "@drts/ui-web",
    "@drts/passenger-client",
)
REQUIRED_CHECK_SPECS = {
    "commit-trailers": ("Commit trailers", "Commit trailers (draft fast check)"),
    "runtime-mirror-guard": ("Runtime mirror guard", "Runtime mirror guard (draft fast check)"),
    "smoke-acceptance": ("Smoke acceptance", "Smoke acceptance (draft fast check)"),
}


def top_level_concurrency(text: str) -> str:
    match = re.search(r"^concurrency:\n((?:  [^\n]*\n)+)", text, re.MULTILINE)
    if not match:
        raise AssertionError("Missing top-level concurrency block")
    return match.group(1)


class StaticCheckOwnershipTests(unittest.TestCase):
    def owners(self, event: str, base: str, draft: bool, product: bool) -> dict[str, int]:
        context = {
            "github.event_name": event,
            "github.base_ref": base,
            "github.event.pull_request.draft": draft,
            "needs.scope.outputs.product": str(product).lower(),
            "needs.scope.outputs.run_full_ci": str(not draft).lower(),
            "needs.changes.outputs.product": str(product).lower(),
            "needs.candidate.outputs.run_full_ci": str(not draft).lower(),
        }
        checks = ("lint", "typecheck", "i18n-guard", "dependency-security", "repo-classification")
        result = {}
        for check in checks:
            if check in ("lint", "typecheck"):
                fast = job_block(CI, "product_fast_checks")
                ci_enabled = enabled(fast, 4, context) and enabled(
                    step_block(fast, check.capitalize()), 8, context)
            else:
                ci_enabled = enabled(job_block(CI, check), 4, context)
            # Only dev PRs automatically trigger both workflows. A dispatch of
            # CI is independent of an explicit dispatch of ci-integ.
            integ_triggered = event == "pull_request" and base == "dev"
            integ_enabled = integ_triggered and enabled(job_block(INTEG, check), 4, context)
            result[check] = int(ci_enabled) + int(integ_enabled)
        return result

    def test_ready_dev_product_prs_execute_each_static_check_once(self) -> None:
        self.assertEqual(set(self.owners("pull_request", "dev", False, True).values()), {1})

    def test_draft_dev_prs_run_fast_checks_only(self) -> None:
        for product in (True, False):
            with self.subTest(product=product):
                self.assertEqual(self.owners("pull_request", "dev", True, product), {
                    "lint": 0, "typecheck": 0, "i18n-guard": 0,
                    "dependency-security": 0, "repo-classification": 1,
                })
                context = {
                    "github.event_name": "pull_request",
                    "github.base_ref": "dev",
                    "github.event.pull_request.draft": True,
                    "needs.scope.outputs.product": str(product).lower(),
                    "needs.scope.outputs.run_full_ci": "false",
                    "needs.scope.outputs.voice_audio_api_db": "true",
                }
                for heavy_job in ("product_fast_checks", "product_root_unit", "product_api_unit", "voice-audio-d1"):
                    self.assertFalse(enabled(job_block(CI, heavy_job), 4, context), heavy_job)
                # `!cancelled()` is evaluated with the same run_full_ci guard.
                smoke_if = scalar(job_block(CI, "product_smoke_acceptance"), "if", 4)
                self.assertIn("needs.scope.outputs.run_full_ci == 'true'", smoke_if)
                for fast_job in (
                    "scope", "commit-trailers", "runtime-mirror-guard", "spec-source-archive",
                    "canonical-consistency", "bff-only-imports", "verify-internal-key-exceptions",
                    "no-real-institutions",
                ):
                    self.assertTrue(enabled(job_block(CI, fast_job), 4, context), fast_job)

    def test_tool_only_ready_dev_prs_keep_unscoped_security_and_classification(self) -> None:
        self.assertEqual(self.owners("pull_request", "dev", False, False), {
            "lint": 0, "typecheck": 0, "i18n-guard": 0,
            "dependency-security": 1, "repo-classification": 1,
        })

    def test_main_and_manual_ci_keep_their_own_checks(self) -> None:
        for event, base in (("pull_request", "main"), ("push", ""), ("workflow_dispatch", "")):
            with self.subTest(event=event):
                self.assertEqual(set(self.owners(event, base, False, True).values()), {1})

    def test_integration_runs_for_every_dev_pr_candidate_event(self) -> None:
        trigger = re.search(r"^  pull_request:\n(.*?)(?=^  \w|\Z)", INTEG,
                            re.MULTILINE | re.DOTALL).group(1)
        self.assertIn('- "dev"', trigger)
        for event in ("opened", "synchronize", "reopened", "ready_for_review"):
            self.assertIn(event, trigger)
        self.assertNotIn("paths", trigger)

    def test_push_and_manual_dispatch_runs_are_never_cancelled(self) -> None:
        for workflow_name, text, push_ref in (
            ("ci.yml", CI, "refs/heads/main"),
            ("ci-integ.yml", INTEG, "refs/heads/dev"),
        ):
            block = top_level_concurrency(text)
            group_template = scalar(block, "group", 2)
            cancel_expr = scalar(block, "cancel-in-progress", 2)
            with self.subTest(workflow=workflow_name, scenario="three_pushes_same_ref"):
                events = [
                    (f"push-{i}", {
                        "github.workflow": workflow_name,
                        "github.event_name": "push",
                        "github.ref": push_ref,
                        "github.run_id": str(1000 + i),
                    })
                    for i in (1, 2, 3)
                ]
                self.assertEqual(simulate_concurrency(events, group_template, cancel_expr), [])
                groups = [eval_template(group_template, ctx) for _, ctx in events]
                self.assertEqual(len(set(groups)), 3)
            with self.subTest(workflow=workflow_name, scenario="mixed_push_and_dispatch_same_ref"):
                events = [
                    ("push-1", {"github.workflow": workflow_name, "github.event_name": "push",
                                "github.ref": push_ref, "github.run_id": "2001"}),
                    ("dispatch-2", {"github.workflow": workflow_name, "github.event_name": "workflow_dispatch",
                                    "github.ref": push_ref, "github.run_id": "2002"}),
                    ("dispatch-3", {"github.workflow": workflow_name, "github.event_name": "workflow_dispatch",
                                    "github.ref": push_ref, "github.run_id": "2003"}),
                ]
                self.assertEqual(simulate_concurrency(events, group_template, cancel_expr), [])
            with self.subTest(workflow=workflow_name, scenario="dispatch_does_not_collide_with_pr"):
                events = [
                    ("pr-1", {"github.workflow": workflow_name, "github.event_name": "pull_request",
                              "github.ref": "refs/pull/4799/merge", "github.run_id": "3001"}),
                    ("dispatch-1", {"github.workflow": workflow_name, "github.event_name": "workflow_dispatch",
                                    "github.ref": "refs/heads/feature", "github.run_id": "3002"}),
                ]
                self.assertEqual(simulate_concurrency(events, group_template, cancel_expr), [])
            with self.subTest(workflow=workflow_name, scenario="pr_runs_share_group_and_cancel_stale"):
                events = [
                    ("pr-1", {"github.workflow": workflow_name, "github.event_name": "pull_request",
                              "github.ref": "refs/pull/4799/merge", "github.run_id": "4001"}),
                    ("pr-2", {"github.workflow": workflow_name, "github.event_name": "pull_request",
                              "github.ref": "refs/pull/4799/merge", "github.run_id": "4002"}),
                ]
                self.assertEqual(simulate_concurrency(events, group_template, cancel_expr), ["pr-1"])
            for event, expected in (("pull_request", True), ("push", False), ("workflow_dispatch", False)):
                with self.subTest(workflow=workflow_name, event=event):
                    self.assertEqual(expression(cancel_expr, {"github.event_name": event}), expected)

        # Shared-environment mutual exclusion stays intact on all 5 mutating dispatch jobs.
        expected_shared_groups = {
            "dev-ops-enablement": "shared-dev-owned-referral-business-journey",
            "owned-referral-business-journey": "shared-dev-owned-referral-business-journey",
            "shared-agency-acceptance": "shared-dev-agency-role-trip-locale",
            "fleet-human-role-hosted": "shared-dev-fleet-human-role-hosted",
            "shared-bureau-acceptance": "shared-dev-pax-bureau-acceptance",
        }
        for job, expected_group in expected_shared_groups.items():
            with self.subTest(shared_env_job=job):
                block = job_block(INTEG, job)
                self.assertIn(f"group: {expected_group}", block)
                self.assertIn("cancel-in-progress: false", block)

    def test_event_entry_gates_restrict_unapproved_dev_pr_events_to_fast_checks(self) -> None:
        matrix = (
            # (workflow, event_name, action, base_ref, draft, expected_full)
            ("ci.yml", "pull_request", "opened", "dev", True, "false"),
            ("ci.yml", "pull_request", "synchronize", "dev", True, "false"),
            ("ci.yml", "pull_request", "reopened", "dev", True, "false"),
            ("ci.yml", "pull_request", "opened", "dev", False, "false"),
            ("ci.yml", "pull_request", "synchronize", "dev", False, "false"),
            ("ci.yml", "pull_request", "reopened", "dev", False, "false"),
            ("ci.yml", "pull_request", "ready_for_review", "dev", False, "true"),
            ("ci.yml", "pull_request", "opened", "main", True, "false"),
            ("ci.yml", "pull_request", "opened", "main", False, "true"),
            ("ci.yml", "pull_request", "reopened", "main", False, "true"),
            ("ci.yml", "pull_request", "synchronize", "main", False, "true"),
            ("ci.yml", "pull_request", "ready_for_review", "main", False, "true"),
            ("ci.yml", "push", "", "main", None, "true"),
            ("ci.yml", "workflow_dispatch", "", "dev", None, "true"),
            ("ci-integ.yml", "pull_request", "opened", "dev", True, "false"),
            ("ci-integ.yml", "pull_request", "synchronize", "dev", True, "false"),
            ("ci-integ.yml", "pull_request", "reopened", "dev", True, "false"),
            ("ci-integ.yml", "pull_request", "opened", "dev", False, "false"),
            ("ci-integ.yml", "pull_request", "synchronize", "dev", False, "false"),
            ("ci-integ.yml", "pull_request", "reopened", "dev", False, "false"),
            ("ci-integ.yml", "pull_request", "ready_for_review", "dev", False, "true"),
            ("ci-integ.yml", "push", "", "dev", None, "true"),
            ("ci-integ.yml", "workflow_dispatch", "", "dev", None, "true"),
        )
        for workflow, event, action, base_ref, draft, expected_full in matrix:
            with self.subTest(workflow=workflow, event=event, action=action, base=base_ref, draft=draft):
                outputs = run_workflow_gate(
                    workflow, event_name=event, event_action=action, base_ref=base_ref, pr_draft=draft,
                )
                self.assertEqual(outputs.get("run_full_ci"), expected_full)
                ctx = {
                    "github.event_name": event,
                    "github.event.action": action,
                    "github.base_ref": base_ref,
                    "github.event.pull_request.draft": draft,
                }
                if workflow == "ci.yml":
                    for job, (required_name, draft_name) in REQUIRED_CHECK_SPECS.items():
                        name_expr = scalar(job_block(CI, job), "name", 4)
                        expected_name = required_name if expected_full == "true" else draft_name
                        self.assertEqual(expression(name_expr, ctx), expected_name, job)
                else:
                    name_expr = scalar(job_block(INTEG, "ci-integ"), "name", 4)
                    expected_name = "ci-integ" if expected_full == "true" else "ci-integ (draft checkpoint)"
                    self.assertEqual(expression(name_expr, ctx), expected_name)

    def test_workspace_package_deduplication_preserves_full_coverage(self) -> None:
        ci_fast = job_block(CI, "product_fast_checks")
        integ_typecheck = job_block(INTEG, "typecheck")
        self.assertNotIn("continue-on-error", integ_typecheck)
        self.assertIn("--maxWorkers=1", integ_typecheck)
        for pkg in DELEGATED_WORKSPACE_PACKAGES:
            with self.subTest(package=pkg):
                self.assertIn(pkg, integ_typecheck)
        agency_step = step_block(ci_fast, "Agency portal unit tests")
        ws_step = step_block(ci_fast, "Run existing workspace package unit tests")
        for event, base, expected in (("pull_request", "dev", False),
                                      ("pull_request", "main", True),
                                      ("push", "", True),
                                      ("workflow_dispatch", "", True)):
            ctx = {"github.event_name": event, "github.base_ref": base}
            with self.subTest(event=event, base=base):
                self.assertEqual(enabled(agency_step, 8, ctx), expected)
                self.assertEqual(enabled(ws_step, 8, ctx), expected)
        # Bank console (strict vitest without --passWithNoTests) and native
        # passenger (typecheck + artifact consumed by product_smoke_acceptance)
        # stay enabled in ci.yml.
        bank_step = step_block(ci_fast, "Bank console unit tests")
        native_step = step_block(ci_fast, "Native passenger App typecheck and unit tests")
        ready_dev = {"github.event_name": "pull_request", "github.base_ref": "dev"}
        self.assertTrue(enabled(bank_step, 8, ready_dev))
        self.assertTrue(enabled(native_step, 8, ready_dev))

    def test_integration_owner_runs_the_same_static_commands(self) -> None:
        for job, command in {
            "lint": "pnpm run lint", "typecheck": "pnpm run typecheck",
            "i18n-guard": "pnpm run i18n:guard",
            "dependency-security": "python3 tools/ci/dependency_security.py",
            "repo-classification": "node tools/ci/check-repo-classification.mjs",
        }.items():
            with self.subTest(job=job):
                self.assertIn(f"run: {command}", job_block(INTEG, job))
                self.assertNotIn("continue-on-error", job_block(INTEG, job))

    def test_required_integration_aggregate_rejects_each_failed_static_check(self) -> None:
        block = job_block(INTEG, "ci-integ")
        self.assertEqual(scalar(block, "if", 4), "always()")
        script = step_block(block, "Aggregate").split("        run: |\n", 1)[1]
        # Exercise the actual aggregate shell, including its handling of a
        # failed static job, instead of merely checking that needs lists it.
        for failed in (None, "lint", "typecheck", "i18n-guard", "dependency-security", "repo-classification"):
            values = {key: "success" for key in re.findall(r"\$\{\{ ([\w.-]+) \}\}", script)}
            values.update({
                "needs.candidate.outputs.run_full_ci": "true",
                "needs.changes.outputs.product": "true",
                "needs.changes.outputs.orchestrator": "false",
                "needs.changes.outputs.scope": "product",
                "github.event_name": "pull_request",
                "github.event.action": "ready_for_review",
                "github.event.pull_request.draft": "false",
            })
            if failed:
                values[f"needs.{failed}.result"] = "failure"
            rendered = re.sub(r"\$\{\{ ([\w.-]+) \}\}", lambda m: values[m.group(1)], script)
            with self.subTest(failed=failed):
                result = subprocess.run(["bash", "-e", "-c", rendered], capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, failed is None, result.stdout + result.stderr)

    def test_required_aggregates_fail_closed_when_full_ci_skipped_on_non_draft(self) -> None:
        integ_block = job_block(INTEG, "ci-integ")
        self.assertEqual(scalar(integ_block, "if", 4), "always()")
        integ_script = step_block(integ_block, "Aggregate").split("        run: |\n", 1)[1]
        for event, action, draft, run_full_ci, should_pass in (
            ("pull_request", "opened", "true", "false", True),
            ("pull_request", "opened", "false", "false", True),
            ("pull_request", "synchronize", "false", "false", True),
            ("pull_request", "reopened", "false", "false", True),
            ("pull_request", "ready_for_review", "false", "false", False),
            ("push", "", "", "false", False),
            ("workflow_dispatch", "", "", "false", False),
            ("pull_request", "ready_for_review", "false", "", False),
        ):
            values = {key: "success" for key in re.findall(r"\$\{\{ ([\w.-]+) \}\}", integ_script)}
            values.update({
                "needs.candidate.outputs.run_full_ci": run_full_ci,
                "needs.changes.outputs.product": "true",
                "needs.changes.outputs.orchestrator": "false",
                "needs.changes.outputs.scope": "product",
                "github.event_name": event,
                "github.event.action": action,
                "github.event.pull_request.draft": draft,
            })
            rendered = re.sub(r"\$\{\{ ([\w.-]+) \}\}", lambda m: values[m.group(1)], integ_script)
            with self.subTest(workflow="ci-integ", event=event, action=action, draft=draft, run_full_ci=run_full_ci):
                result = subprocess.run(["bash", "-e", "-c", rendered], capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, should_pass, result.stdout + result.stderr)

        smoke_block = job_block(CI, "smoke-acceptance")
        self.assertEqual(scalar(smoke_block, "if", 4), "always()")
        smoke_script = step_block(smoke_block, "Aggregate scoped smoke gate").split("        run: |\n", 1)[1]
        for event, action, base_ref, draft, run_full_ci, smoke_result, should_pass in (
            ("pull_request", "opened", "dev", "true", "false", "skipped", True),
            ("pull_request", "opened", "dev", "false", "false", "skipped", True),
            ("pull_request", "synchronize", "dev", "false", "false", "skipped", True),
            ("pull_request", "reopened", "dev", "false", "false", "skipped", True),
            ("pull_request", "opened", "main", "false", "false", "skipped", False),
            ("pull_request", "reopened", "main", "false", "false", "skipped", False),
            ("pull_request", "synchronize", "main", "false", "false", "skipped", False),
            ("pull_request", "ready_for_review", "dev", "false", "false", "skipped", False),
            ("push", "", "main", "", "false", "skipped", False),
            ("workflow_dispatch", "", "dev", "", "false", "skipped", False),
            ("pull_request", "ready_for_review", "dev", "false", "", "skipped", False),
            ("pull_request", "ready_for_review", "dev", "false", "true", "cancelled", False),
            ("pull_request", "ready_for_review", "dev", "false", "true", "skipped", False),
            ("pull_request", "ready_for_review", "dev", "false", "true", "failure", False),
            ("pull_request", "ready_for_review", "dev", "false", "true", "success", True),
        ):
            env = {
                **os.environ,
                "SCOPE_RESULT": "success",
                "RUN_FULL_CI": run_full_ci,
                "EVENT_NAME": event,
                "EVENT_ACTION": action,
                "BASE_REF": base_ref,
                "PR_DRAFT": draft,
                "PRODUCT_REQUIRED": "true",
                "PRODUCT_SMOKE_RESULT": smoke_result,
            }
            with self.subTest(workflow="ci.yml", event=event, action=action, base=base_ref, draft=draft,
                              run_full_ci=run_full_ci, smoke_result=smoke_result):
                result = subprocess.run(["bash", "-e", "-c", smoke_script], capture_output=True, text=True, env=env)
                self.assertEqual(result.returncode == 0, should_pass, result.stdout + result.stderr)

    def test_draft_checkpoint_never_reports_the_required_integration_name(self) -> None:
        # Draft and unapproved non-ready_for_review dev PR runs exit 0 without running the suite.
        name = scalar(job_block(INTEG, "ci-integ"), "name", 4)
        for event, action, draft, expected in (
            ("pull_request", "opened", True, "ci-integ (draft checkpoint)"),
            ("pull_request", "opened", False, "ci-integ (draft checkpoint)"),
            ("pull_request", "synchronize", False, "ci-integ (draft checkpoint)"),
            ("pull_request", "reopened", False, "ci-integ (draft checkpoint)"),
            ("pull_request", "ready_for_review", False, "ci-integ"),
            ("push", "", None, "ci-integ"),
            ("workflow_dispatch", "", None, "ci-integ"),
        ):
            ctx = {
                "github.event_name": event,
                "github.event.action": action,
                "github.event.pull_request.draft": draft,
            }
            with self.subTest(event=event, action=action, draft=draft):
                self.assertEqual(expression(name, ctx), expected)

    def test_ui_e2e_jobs_gate_on_post_approval_full_ci_without_double_wait(self) -> None:
        ui_jobs = re.findall(r"^  (ui-[\w-]+):$", INTEG, re.MULTILINE)
        self.assertEqual(len(ui_jobs), 4)
        self.assertNotIn("environment: ${{ github.event_name == 'pull_request' && 'ui-e2e-after-approval'", INTEG)
        for job in ui_jobs:
            block = job_block(INTEG, job)
            self.assertIn("needs.candidate.outputs.run_full_ci == 'true' && needs.changes.outputs.e2e == 'true'", block)
            self.assertNotIn(UI_E2E_ENVIRONMENT, block)
            # The required check must not pass while these jobs are waiting.
            self.assertIn(job, job_block(INTEG, "e2e").split("runs-on:", 1)[0])
        self.assertIn("e2e", job_block(INTEG, "ci-integ").split("runs-on:", 1)[0])

    def test_required_names_and_environment_distinct_suites_remain(self) -> None:
        for job, (required_name, draft_name) in REQUIRED_CHECK_SPECS.items():
            expr = scalar(job_block(CI, job), "name", 4)
            for event, action, base_ref, draft, expected in (
                ("pull_request", "opened", "dev", True, draft_name),
                ("pull_request", "opened", "dev", False, draft_name),
                ("pull_request", "synchronize", "dev", False, draft_name),
                ("pull_request", "reopened", "dev", False, draft_name),
                ("pull_request", "ready_for_review", "dev", False, required_name),
                ("pull_request", "opened", "main", False, required_name),
                ("pull_request", "reopened", "main", False, required_name),
                ("pull_request", "synchronize", "main", False, required_name),
                ("pull_request", "ready_for_review", "main", False, required_name),
                ("push", "", "main", None, required_name),
                ("workflow_dispatch", "", "dev", None, required_name),
            ):
                ctx = {
                    "github.event_name": event,
                    "github.event.action": action,
                    "github.base_ref": base_ref,
                    "github.event.pull_request.draft": draft,
                }
                with self.subTest(job=job, event=event, action=action, base=base_ref, draft=draft):
                    self.assertEqual(expression(expr, ctx), expected)
        for workflow, jobs in ((CI, ("product_root_unit", "product_api_unit", "product_smoke_acceptance")),
                               (INTEG, ("unit-image", "unit-shard", "unit", "integration", "iam-negative-matrix", "ci-integ"))):
            for job in jobs:
                self.assertTrue(job_block(workflow, job))

    def test_unapproved_ready_dev_pr_event_converts_pr_back_to_draft_safely(self) -> None:
        self.assertIn("permissions:\n  contents: read\n", INTEG)
        candidate = job_block(INTEG, "candidate")
        self.assertIn("      pull-requests: write\n", candidate)
        self.assertNotIn("actions/checkout", candidate)
        step = step_block(candidate, "Return ready dev PR to draft on unapproved PR event")
        cond = scalar(step, "if", 8)
        for event, action, draft, head_repo, expected in (
            ("pull_request", "opened", False, "org/repo", True),
            ("pull_request", "synchronize", False, "org/repo", True),
            ("pull_request", "reopened", False, "org/repo", True),
            ("pull_request", "opened", True, "org/repo", False),
            ("pull_request", "synchronize", True, "org/repo", False),
            ("pull_request", "reopened", True, "org/repo", False),
            ("pull_request", "ready_for_review", False, "org/repo", False),
            ("pull_request", "opened", False, "fork/repo", False),
            ("pull_request", "synchronize", False, "fork/repo", False),
            ("pull_request", "reopened", False, "fork/repo", False),
            ("push", "", False, "org/repo", False),
            ("workflow_dispatch", "", False, "org/repo", False),
        ):
            ctx = {
                "github.event_name": event,
                "github.event.action": action,
                "github.event.pull_request.draft": draft,
                "github.event.pull_request.head.repo.full_name": head_repo,
                "github.repository": "org/repo",
            }
            with self.subTest(event=event, action=action, draft=draft, head_repo=head_repo):
                self.assertEqual(bool(expression(cond, ctx)), expected)

        run_lines = step.split("        run: |\n", 1)[1].splitlines()
        script_lines = []
        for line in run_lines:
            if line and not line.startswith("          "):
                break
            script_lines.append(line[10:])
        script = "\n".join(script_lines)
        head_sha = "a" * 40
        moved_sha = "b" * 40
        for label, state, is_draft, actual_sha, expect_mutation in (
            ("ready_same_head", "OPEN", False, head_sha, True),
            ("already_draft", "OPEN", True, head_sha, False),
            ("head_moved", "OPEN", False, moved_sha, False),
            ("closed_pr", "CLOSED", False, head_sha, False),
        ):
            with self.subTest(label=label), tempfile.TemporaryDirectory(prefix="sync-undo-") as tmp:
                log_path = Path(tmp) / "gh.log"
                gh_bin = Path(tmp) / "gh"
                draft_json = "true" if is_draft else "false"
                gh_bin.write_text(
                    f"#!/usr/bin/env bash\n"
                    f"echo \"$*\" >> {log_path}\n"
                    f"if [ \"$1\" = \"pr\" ] && [ \"$2\" = \"view\" ]; then\n"
                    f"  printf '{{\"state\":\"{state}\",\"isDraft\":{draft_json},\"headRefOid\":\"{actual_sha}\"}}'\n"
                    f"  exit 0\n"
                    f"fi\n"
                    f"if [ \"$1\" = \"api\" ] && [ \"$2\" = \"graphql\" ]; then\n"
                    f"  printf '{{\"data\":{{\"convertPullRequestToDraft\":{{\"pullRequest\":{{\"isDraft\":true}}}}}}}}'\n"
                    f"  exit 0\n"
                    f"fi\n"
                    f"exit 9\n",
                    encoding="utf-8",
                )
                gh_bin.chmod(0o755)
                env = {
                    **os.environ,
                    "PATH": f"{tmp}:{os.environ['PATH']}",
                    "GH_TOKEN": "stub-token",
                    "EVENT_ACTION": "opened",
                    "PR_NUMBER": "4799",
                    "PR_NODE_ID": "PR_node_4799",
                    "EXPECTED_HEAD_SHA": head_sha,
                    "REPO": "org/repo",
                }
                result = subprocess.run(["bash", "-e", "-c", script], capture_output=True, text=True, env=env)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                calls = log_path.read_text(encoding="utf-8")
                self.assertEqual("convertPullRequestToDraft" in calls, expect_mutation, calls)


class ParallelImageBuildTests(unittest.TestCase):
    def setUp(self) -> None:
        self.build = job_block(DEPLOY, "build-push")

    def test_every_active_image_keeps_its_dockerfile_candidate_arg_tag_and_cache(self) -> None:
        match = re.search(r"image:\s*\[([^]]+)\]", self.build)
        self.assertIsNotNone(match)
        images = [item.strip() for item in match.group(1).split(",") if item.strip()]
        expected = {"api", "migrate", "platform-admin-web", "ops-console-web",
                    "fleet-partner-portal-web", "tenant-console-web", "bank-console-web",
                    "referral-embed-web", "enterprise-dispatch-web", "channel-partner-portal-web",
                    "passenger-app-web", "agency-portal-web", "partner-booking-web",
                    "voice-media-worker"}
        self.assertEqual(set(images), expected)
        self.assertEqual(len(images), len(expected))
        for image in images:
            action = step_block(self.build, f"Build & push — {image}")
            with self.subTest(image=image):
                self.assertEqual(scalar(action, "file", 10),
                                 "Dockerfile.migrate" if image == "migrate" else f"apps/{image}/Dockerfile")
                if image in ("api", "migrate", "voice-media-worker"):
                    self.assertNotIn("build-args:", action)
                else:
                    self.assertEqual(scalar(action, "build-args", 10),
                                     "DRTS_CANDIDATE_SHA=${{ steps.tag.outputs.candidate_sha }}")
                self.assertIn("${{ needs.prepare.outputs.registry }}/" + image + ":${{ steps.tag.outputs.tag }}", action)
                self.assertEqual(scalar(action, "cache-from", 10), f"type=gha,scope={image}")
                self.assertEqual(scalar(action, "cache-to", 10), f"type=gha,scope={image},mode=min")
                self.assertEqual(scalar(action, "push", 10), "true")
                context = {"matrix.image": image, **{f"steps.existing.outputs.{item}": "false" for item in images}}
                self.assertEqual(sum(enabled(step_block(self.build, f"Build & push — {item}"), 8, context)
                                     for item in images), 1)
                context[f"steps.existing.outputs.{image}"] = "true"
                self.assertFalse(any(enabled(step_block(self.build, f"Build & push — {item}"), 8, context)
                                     for item in images))

    def test_existing_image_is_skipped_and_missing_image_is_built(self) -> None:
        step = step_block(self.build, "Check whether the registry already has this image")
        script = step.split("        run: |\n", 1)[1]
        action = step_block(self.build, "Build & push — api")
        for exists in (True, False):
            with self.subTest(exists=exists), tempfile.TemporaryDirectory() as tmp:
                output = Path(tmp) / "output"
                # Stub the sole registry read; no network or container is used.
                stub = ('gcloud() { test "$*" = "container images describe registry/api:abcdef123456" || exit 9; '
                        f'return {0 if exists else 1}; }}\n')
                result = subprocess.run(["bash", "-e", "-c", stub + script], capture_output=True, text=True,
                                        env={**os.environ, "IMAGE": "api", "REGISTRY": "registry",
                                             "IMAGE_TAG": "abcdef123456", "GITHUB_OUTPUT": str(output)})
                self.assertEqual(result.returncode, 0, result.stderr)
                present = output.read_text().strip().split("=", 1)[1]
                self.assertEqual(present, str(exists).lower())
                self.assertEqual(enabled(action, 8, {"matrix.image": "api", "steps.existing.outputs.api": present}), not exists)

    def test_parallelism_is_bounded_and_migration_waits_for_all_images(self) -> None:
        images = self.build.split("matrix:", 1)[1].split("]", 1)[0]
        image_count = len([line for line in images.splitlines() if line.strip().rstrip(",") and line.strip() != "["
                           and not line.strip().startswith("image:")])
        # Bounded by the matrix itself: every image builds in a single wave.
        self.assertEqual(scalar(self.build, "max-parallel", 6), str(image_count))
        self.assertEqual(scalar(self.build, "fail-fast", 6), "false")
        self.assertNotIn("continue-on-error", self.build)
        self.assertEqual(scalar(job_block(DEPLOY, "migrate"), "needs", 4), "[prepare, build-push]")
        self.assertEqual(scalar(job_block(DEPLOY, "deploy"), "needs", 4), "[prepare, build-push, migrate]")
        self.assertIn("ref: ${{ needs.prepare.outputs.source_ref }}", self.build)
        self.assertIn('git rev-parse --short=12 HEAD', self.build)
        self.assertIn('candidate_sha=$(git rev-parse HEAD)', self.build)
        self.assertEqual(scalar(self.build, "image_tag", 6), "${{ steps.tag.outputs.tag }}")
        self.assertEqual(scalar(self.build, "candidate_sha", 6), "${{ steps.tag.outputs.candidate_sha }}")


if __name__ == "__main__":
    unittest.main()
