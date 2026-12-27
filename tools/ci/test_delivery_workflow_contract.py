"""Exercise CI ownership and image-build contracts without runners or cloud access."""
from __future__ import annotations

import ast
import json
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
    text = re.sub(r"\b(?:github|needs|matrix|steps|inputs)\.[\w.-]+",
                  lambda match: repr(context[match.group()]), text)
    text = text.replace("&&", " and ").replace("||", " or ")
    text = re.sub(r"\bcancelled\(\)", repr(bool(context.get("cancelled()", False))), text)
    text = re.sub(r"\balways\(\)", "True", text)
    text = re.sub(r"!(?!=)", " not ", text).strip()
    text = re.sub(r"(?<!['\"])\btrue\b(?!['\"])", "True", text)
    text = re.sub(r"(?<!['\"])\bfalse\b(?!['\"])", "False", text)
    tree = ast.parse(text, mode="eval")
    allowed = (ast.Expression, ast.BoolOp, ast.And, ast.Or, ast.UnaryOp, ast.Not,
               ast.Compare, ast.Eq, ast.NotEq, ast.Constant)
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
        r"^      - id: gate\n(?:        [^\n]*\n)*?        run: \|\n((?:(?:          [^\n]*|)\n)+)",
        block,
        re.MULTILINE,
    )
    if not match:
        raise AssertionError(f"Missing id: gate run script in {job_name}")
    return "\n".join(line[10:] if len(line) >= 10 else "" for line in match.group(1).splitlines())


def run_workflow_gate(
    workflow: str,
    *,
    event_name: str,
    event_action: str = "",
    base_ref: str = "",
    pr_draft: bool | None = None,
    pr_number: int = 4799,
    head_sha: str = "a" * 40,
    head_repo: str = "org/repo",
    repo: str = "org/repo",
    reviews: list[dict[str, object]] | None = None,
    comments: list[dict[str, object]] | None = None,
    workflow_runs: list[dict[str, object]] | None = None,
    run_approvals: dict[int, list[dict[str, object]]] | None = None,
    run_jobs: dict[int, list[dict[str, object]]] | None = None,
    run_id: int | None = None,
    run_created_at: str | None = None,
    pr_updated_at: str | None = None,
    run_attempt: int = 1,
    run_started_at: str | None = None,
    github_sha: str | None = None,
    expected_sha: str = "",
    input_ref: str = "dev",
    gh_fail: bool = False,
    gh_raw_output: str | None = None,
    expect_rc: int = 0,
) -> dict[str, str]:
    """Execute the real `ci.yml` or `ci-integ.yml` `id: gate` script with bash -e."""
    if workflow == "ci.yml":
        script = extract_gate_script(CI, "scope")
        wf_path = ".github/workflows/ci.yml"
    elif workflow == "ci-integ.yml":
        script = extract_gate_script(INTEG, "candidate")
        wf_path = ".github/workflows/ci-integ.yml"
    else:
        raise ValueError(f"Unknown workflow: {workflow}")
    runs_list = list(workflow_runs or [])
    if run_id is not None:
        effective_run_id = run_id
    else:
        in_progress_same_wf = [
            int(r["id"]) for r in runs_list
            if isinstance(r, dict)
            and isinstance(r.get("id"), int)
            and not isinstance(r.get("id"), bool)
            and r.get("path") == wf_path
            and str(r.get("status") or "").lower() != "completed"
        ]
        if in_progress_same_wf:
            effective_run_id = max(in_progress_same_wf)
        else:
            all_ids = [
                int(r["id"]) for r in runs_list
                if isinstance(r, dict) and isinstance(r.get("id"), int) and not isinstance(r.get("id"), bool)
            ]
            effective_run_id = max(all_ids, default=9000) + 100
    if run_created_at is not None:
        effective_created_at = run_created_at
    else:
        timestamps = [
            str(r[k]) for r in runs_list
            if isinstance(r, dict)
            for k in ("created_at", "updated_at")
            if isinstance(r.get(k), str) and r.get(k)
        ]
        if timestamps:
            from datetime import datetime, timedelta
            parsed = []
            for ts in timestamps:
                norm = ts[:-1] + "+00:00" if ts.endswith("Z") else ts
                try:
                    dt = datetime.fromisoformat(norm)
                except ValueError:
                    continue
                if dt.tzinfo is not None:
                    parsed.append(dt)
            if parsed:
                effective_created_at = (max(parsed) + timedelta(seconds=60)).isoformat().replace("+00:00", "Z")
            else:
                effective_created_at = "2026-12-26T17:19:00Z"
        else:
            effective_created_at = "2026-12-26T17:19:00Z"
    with tempfile.TemporaryDirectory(prefix="workflow-gate-") as tmp:
        output_path = Path(tmp) / "github-output"
        reviews_path = Path(tmp) / "reviews.json"
        comments_path = Path(tmp) / "comments.json"
        runs_path = Path(tmp) / "runs.json"
        current_run_path = Path(tmp) / "current_run.json"
        approvals_dir = Path(tmp) / "approvals"
        jobs_dir = Path(tmp) / "jobs"
        approvals_dir.mkdir()
        jobs_dir.mkdir()
        reviews_path.write_text(json.dumps([reviews or []]), encoding="utf-8")
        comments_path.write_text(json.dumps([comments or []]), encoding="utf-8")
        runs_path.write_text(json.dumps([{"workflow_runs": runs_list}]), encoding="utf-8")
        current_run_obj: dict[str, object] = {
            "id": effective_run_id,
            "created_at": effective_created_at,
            "path": wf_path,
            "run_attempt": run_attempt,
        }
        if run_started_at is not None:
            current_run_obj["run_started_at"] = run_started_at
        current_run_path.write_text(
            json.dumps(current_run_obj),
            encoding="utf-8",
        )
        for rid, items in (run_approvals or {}).items():
            (approvals_dir / f"{rid}.json").write_text(json.dumps([items]), encoding="utf-8")
        for rid, items in (run_jobs or {}).items():
            (jobs_dir / f"{rid}.json").write_text(json.dumps([{"jobs": items}]), encoding="utf-8")
        gh_bin = Path(tmp) / "gh"
        if gh_fail:
            gh_script = "#!/usr/bin/env bash\necho 'gh error' >&2\nexit 1\n"
        elif gh_raw_output is not None:
            raw_path = Path(tmp) / "raw.txt"
            raw_path.write_text(gh_raw_output, encoding="utf-8")
            gh_script = f"#!/usr/bin/env bash\ncat {raw_path}\n"
        else:
            gh_script = (
                "#!/usr/bin/env bash\n"
                "if [ \"$1\" = \"api\" ]; then\n"
                "  case \"$2\" in\n"
                f"    */pulls/*/reviews*) cat {reviews_path} ;;\n"
                f"    */issues/*/comments*) cat {comments_path} ;;\n"
                f"    */actions/runs\\?head_sha=*) cat {runs_path} ;;\n"
                "    */actions/runs/*/approvals*)\n"
                "      rid=$(echo \"$2\" | sed -E 's#.*/actions/runs/([0-9]+)/approvals.*#\\1#')\n"
                f"      if [ -f {approvals_dir}/$rid.json ]; then cat {approvals_dir}/$rid.json; else echo '[[]]'; fi\n"
                "      ;;\n"
                "    */actions/runs/*/jobs*)\n"
                "      rid=$(echo \"$2\" | sed -E 's#.*/actions/runs/([0-9]+)/jobs.*#\\1#')\n"
                f"      if [ -f {jobs_dir}/$rid.json ]; then cat {jobs_dir}/$rid.json; else echo '[{{\"jobs\":[]}}]'; fi\n"
                "      ;;\n"
                f"    */actions/runs/[0-9]*) cat {current_run_path} ;;\n"
                "    *) echo '[]' ;;\n"
                "  esac\n"
                "  exit 0\n"
                "fi\n"
                "exit 9\n"
            )
        gh_bin.write_text(gh_script, encoding="utf-8")
        gh_bin.chmod(0o755)
        env = {
            **os.environ,
            "PATH": f"{tmp}:{os.environ['PATH']}",
            "GH_TOKEN": "stub-token",
            "EVENT_NAME": event_name,
            "EVENT_ACTION": event_action,
            "BASE_REF": base_ref,
            "PR_DRAFT": "" if pr_draft is None else str(pr_draft).lower(),
            "PR_NUMBER": str(pr_number),
            "PR_HEAD_SHA": head_sha,
            "PR_HEAD_REPO": head_repo,
            "PR_UPDATED_AT": pr_updated_at or "",
            "REPO": repo,
            "RUN_ID": str(effective_run_id),
            "RUN_ATTEMPT": str(run_attempt),
            "CURRENT_WORKFLOW_PATH": wf_path,
            "GITHUB_SHA": github_sha if github_sha is not None else head_sha,
            "EXPECTED_SHA": expected_sha,
            "INPUT_REF": input_ref,
            "GITHUB_OUTPUT": str(output_path),
        }
        result = subprocess.run(["bash", "-e", "-c", script], capture_output=True, text=True, env=env)
        if result.returncode != expect_rc:
            raise AssertionError(
                f"{workflow} gate exited {result.returncode} (expected {expect_rc}): {result.stdout}{result.stderr}"
            )
        if expect_rc != 0:
            return {"_stdout": result.stdout, "_stderr": result.stderr}
        outputs: dict[str, str] = {}
        if output_path.exists():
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
                    "github.event.action": "synchronize",
                    "github.base_ref": "dev",
                    "github.event.pull_request.draft": True,
                    "needs.scope.outputs.product": str(product).lower(),
                    "needs.scope.outputs.run_full_ci": "false",
                    "needs.scope.outputs.voice_audio_api_db": "true",
                    "cancelled()": False,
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
        head_sha = "a" * 40
        approved_review = [{
            "id": 1, "state": "APPROVED", "commit_id": head_sha,
            "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:14:00Z",
            "user": {"login": "Codex"},
        }]
        matrix = (
            # (workflow, event_name, action, base_ref, draft, reviews, expected_full)
            ("ci.yml", "pull_request", "opened", "dev", True, None, "false"),
            ("ci.yml", "pull_request", "synchronize", "dev", True, None, "false"),
            ("ci.yml", "pull_request", "reopened", "dev", True, None, "false"),
            ("ci.yml", "pull_request", "opened", "dev", False, None, "false"),
            ("ci.yml", "pull_request", "synchronize", "dev", False, None, "false"),
            ("ci.yml", "pull_request", "reopened", "dev", False, None, "false"),
            ("ci.yml", "pull_request", "ready_for_review", "dev", False, None, "false"),
            ("ci.yml", "pull_request", "ready_for_review", "dev", False, approved_review, "true"),
            ("ci.yml", "pull_request", "opened", "main", True, None, "false"),
            ("ci.yml", "pull_request", "opened", "main", False, None, "true"),
            ("ci.yml", "pull_request", "reopened", "main", False, None, "true"),
            ("ci.yml", "pull_request", "synchronize", "main", False, None, "true"),
            ("ci.yml", "pull_request", "ready_for_review", "main", False, None, "true"),
            ("ci.yml", "push", "", "main", None, None, "true"),
            ("ci.yml", "workflow_dispatch", "", "dev", None, None, "true"),
            ("ci-integ.yml", "pull_request", "opened", "dev", True, None, "false"),
            ("ci-integ.yml", "pull_request", "synchronize", "dev", True, None, "false"),
            ("ci-integ.yml", "pull_request", "reopened", "dev", True, None, "false"),
            ("ci-integ.yml", "pull_request", "opened", "dev", False, None, "false"),
            ("ci-integ.yml", "pull_request", "synchronize", "dev", False, None, "false"),
            ("ci-integ.yml", "pull_request", "reopened", "dev", False, None, "false"),
            ("ci-integ.yml", "pull_request", "ready_for_review", "dev", False, None, "false"),
            ("ci-integ.yml", "pull_request", "ready_for_review", "dev", False, approved_review, "true"),
            ("ci-integ.yml", "push", "", "dev", None, None, "true"),
            ("ci-integ.yml", "workflow_dispatch", "", "dev", None, None, "true"),
        )
        for workflow, event, action, base_ref, draft, reviews, expected_full in matrix:
            with self.subTest(workflow=workflow, event=event, action=action, base=base_ref, draft=draft,
                              approved=bool(reviews)):
                outputs = run_workflow_gate(
                    workflow, event_name=event, event_action=action, base_ref=base_ref,
                    pr_draft=draft, head_sha=head_sha, reviews=reviews,
                )
                self.assertEqual(outputs.get("run_full_ci"), expected_full)
                ctx = {
                    "github.event_name": event,
                    "github.event.action": action,
                    "github.base_ref": base_ref,
                    "github.event.pull_request.draft": draft,
                    "needs.scope.outputs.run_full_ci": outputs.get("run_full_ci"),
                    "needs.candidate.outputs.run_full_ci": outputs.get("run_full_ci"),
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

    def test_ready_for_review_requires_same_sha_approval_or_trusted_attestation(self) -> None:
        sha1 = "a" * 40
        sha2 = "b" * 40
        approved_sha1 = [{
            "id": 1, "state": "APPROVED", "commit_id": sha1,
            "author_association": "OWNER", "submitted_at": "2026-12-26T17:14:00Z",
            "user": {"login": "ajoe734"},
        }]
        approved_then_changes = approved_sha1 + [{
            "id": 2, "state": "CHANGES_REQUESTED", "commit_id": sha1,
            "author_association": "OWNER", "submitted_at": "2026-12-26T17:15:00Z",
            "user": {"login": "ajoe734"},
        }]
        untrusted_review = [{
            "id": 3, "state": "APPROVED", "commit_id": sha1,
            "author_association": "CONTRIBUTOR", "submitted_at": "2026-12-26T17:14:00Z",
            "user": {"login": "outsider"},
        }]
        trusted_attest_sha1 = [{
            "id": 10, "author_association": "OWNER", "created_at": "2026-12-26T17:14:00Z",
            "body": f"<!-- pantheon-bus -->\n<!-- pantheon-full-ci-approval pr=4799 sha={sha1} -->\nApproved.",
        }]
        revoked_attest_sha1 = trusted_attest_sha1 + [{
            "id": 11, "author_association": "OWNER", "created_at": "2026-12-26T17:15:00Z",
            "body": f"<!-- pantheon-bus -->\n<!-- pantheon-full-ci-revoked pr=4799 sha={sha1} -->\nRevoked.",
        }]
        untrusted_attest_sha1 = [{
            "id": 12, "author_association": "NONE", "created_at": "2026-12-26T17:14:00Z",
            "body": f"<!-- pantheon-full-ci-approval pr=4799 sha={sha1} -->",
        }]
        def make_integ_run(
            rid: int = 8101,
            *,
            pr: int = 4799,
            sha: str = sha1,
            path: str = ".github/workflows/ci-integ.yml",
            name: str = "CI (integration trunk)",
            status: str = "completed",
            conclusion: str | None = "success",
            created_at: str | None = "2026-12-26T17:15:00Z",
            updated_at: str | None = "2026-12-26T17:18:00Z",
        ) -> dict[str, object]:
            return {
                "id": rid, "name": name, "path": path, "event": "pull_request",
                "head_sha": sha, "pull_requests": [{"number": pr}],
                "status": status, "conclusion": conclusion,
                "created_at": created_at, "updated_at": updated_at,
            }

        def make_approval(*, state: str = "approved", env_name: str = "ui-e2e-after-approval", login: str = "ajoe734") -> dict[str, object]:
            return {
                "state": state, "user": {"login": login},
                "environments": [{"name": env_name}],
            }

        scope_block = job_block(CI, "scope")
        self.assertLess(
            scope_block.index("      - id: gate\n"),
            scope_block.index("      - uses: actions/checkout@v4"),
            "ci.yml scope must evaluate id: gate before checkout and unit tests",
        )
        ci_gate_py = re.search(r"python3 - <<'PY'\n(.*?)\nPY", extract_gate_script(CI, "scope"), re.DOTALL)
        integ_gate_py = re.search(r"python3 - <<'PY'\n(.*?)\nPY", extract_gate_script(INTEG, "candidate"), re.DOTALL)
        self.assertIsNotNone(ci_gate_py)
        self.assertIsNotNone(integ_gate_py)
        self.assertEqual(ci_gate_py.group(1), integ_gate_py.group(1), "ci.yml and ci-integ.yml gate Python must match byte-for-byte")

        review_late_after_run = [{
            "id": 21, "state": "APPROVED", "commit_id": sha1,
            "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:16:00Z",
            "user": {"login": "Codex"},
        }]
        review_missing_ts = [{
            "id": 22, "state": "APPROVED", "commit_id": sha1,
            "author_association": "COLLABORATOR", "submitted_at": None,
            "user": {"login": "Codex"},
        }]
        review_before_and_reapproved_after = approved_sha1 + [{
            "id": 23, "state": "APPROVED", "commit_id": sha1,
            "author_association": "OWNER", "submitted_at": "2026-12-26T17:16:00Z",
            "user": {"login": "ajoe734"},
        }]
        review_before_then_changes_after = approved_sha1 + [{
            "id": 24, "state": "CHANGES_REQUESTED", "commit_id": sha1,
            "author_association": "OWNER", "submitted_at": "2026-12-26T17:16:00Z",
            "user": {"login": "ajoe734"},
        }]
        review_before_then_dismissed_after = approved_sha1 + [{
            "id": 25, "state": "DISMISSED", "commit_id": sha1,
            "author_association": "OWNER", "submitted_at": "2026-12-26T17:16:00Z",
            "user": {"login": "ajoe734"},
        }]
        attest_late_after_run = [{
            "id": 31, "author_association": "OWNER", "created_at": "2026-12-26T17:16:00Z",
            "body": f"<!-- pantheon-bus -->\n<!-- pantheon-full-ci-approval pr=4799 sha={sha1} -->\nApproved.",
        }]
        attest_edited_after_run = [{
            "id": 32, "author_association": "OWNER",
            "created_at": "2026-12-26T17:10:00Z", "updated_at": "2026-12-26T17:16:00Z",
            "body": f"<!-- pantheon-bus -->\n<!-- pantheon-full-ci-approval pr=4799 sha={sha1} -->\nApproved.",
        }]
        attest_missing_ts = [{
            "id": 33, "author_association": "OWNER",
            "body": f"<!-- pantheon-bus -->\n<!-- pantheon-full-ci-approval pr=4799 sha={sha1} -->\nApproved.",
        }]
        attest_before_then_revoked_after = trusted_attest_sha1 + [{
            "id": 34, "author_association": "OWNER", "created_at": "2026-12-26T17:16:00Z",
            "body": f"<!-- pantheon-bus -->\n<!-- pantheon-full-ci-revoked pr=4799 sha={sha1} -->\nRevoked.",
        }]

        cancelled_bridge_jobs = {
            8101: [{
                "name": "Await local approval (transition bridge)",
                "status": "completed",
                "conclusion": "success",
                "started_at": "2026-12-26T17:16:00Z",
            }],
        }
        cases = (
            ("no_approval", sha1, "org/repo", [], [], None, None, None, None, None, False, None, 0, "false", "false"),
            ("approved_same_sha", sha1, "org/repo", approved_sha1, [], None, None, None, None, None, False, None, 0, "true", "true"),
            ("approved_sha1_head_sha2_race", sha2, "org/repo", approved_sha1, [], None, None, None, None, None, False, None, 0, "false", "false"),
            ("changes_requested_supersedes", sha1, "org/repo", approved_then_changes, [], None, None, None, None, None, False, None, 0, "false", "false"),
            ("untrusted_review", sha1, "org/repo", untrusted_review, [], None, None, None, None, None, False, None, 0, "false", "false"),
            ("trusted_attest_same_sha", sha1, "org/repo", [], trusted_attest_sha1, None, None, None, None, None, False, None, 0, "true", "true"),
            ("attest_sha1_head_sha2_race", sha2, "org/repo", [], trusted_attest_sha1, None, None, None, None, None, False, None, 0, "false", "false"),
            ("attest_revoked", sha1, "org/repo", [], revoked_attest_sha1, None, None, None, None, None, False, None, 0, "false", "false"),
            ("attest_fork_rejected", sha1, "fork/repo", [], trusted_attest_sha1, None, None, None, None, None, False, None, 0, "false", "false"),
            ("attest_untrusted_author", sha1, "org/repo", [], untrusted_attest_sha1, None, None, None, None, None, False, None, 0, "false", "false"),
            ("attest_blocked_by_changes_req", sha1, "org/repo", approved_then_changes, trusted_attest_sha1, None, None, None, None, None, False, None, 0, "false", "false"),
            ("bridge_approved_same_sha", sha1, "org/repo", [], [], [make_integ_run()], {8101: [make_approval()]}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "true", "true"),
            ("bridge_still_waiting", sha1, "org/repo", [], [], [make_integ_run(status="waiting", conclusion=None)], {8101: [make_approval()]}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_still_in_progress", sha1, "org/repo", [], [], [make_integ_run(status="in_progress", conclusion=None)], {8101: [make_approval()]}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_failed", sha1, "org/repo", [], [], [make_integ_run(status="completed", conclusion="failure")], {8101: [make_approval()]}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_same_ready_newer_or_equal_id", sha1, "org/repo", [], [], [make_integ_run(rid=9500)], {9500: [make_approval()]}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_same_ready_completed_after_current_created", sha1, "org/repo", [], [], [make_integ_run(rid=9300, updated_at="2026-12-26T17:18:00Z")], {9300: [make_approval()]}, None, 9301, "2026-12-26T17:15:00Z", False, None, 0, "false", "false"),
            ("bridge_cancelled_after_bridge_started_before_current", sha1, "org/repo", [], [], [make_integ_run(status="completed", conclusion="cancelled")], {8101: [make_approval()]}, cancelled_bridge_jobs, 9301, "2026-12-26T17:19:00Z", False, None, 0, "true", "true"),
            ("bridge_cancelled_without_bridge_job_start", sha1, "org/repo", [], [], [make_integ_run(status="completed", conclusion="cancelled")], {8101: [make_approval()]}, {8101: []}, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_in_progress_with_completed_bridge_job_before_current", sha1, "org/repo", [], [], [make_integ_run(status="in_progress", conclusion=None)], {8101: [make_approval()]}, {8101: [{"name": "Await local approval (transition bridge)", "status": "completed", "conclusion": "success", "started_at": "2026-12-26T17:17:00Z"}]}, 9301, "2026-12-26T17:19:00Z", False, None, 0, "true", "true"),
            ("bridge_in_progress_with_in_progress_bridge_job_before_current", sha1, "org/repo", [], [], [make_integ_run(status="in_progress", conclusion=None)], {8101: [make_approval()]}, {8101: [{"name": "Await local approval (transition bridge)", "status": "in_progress", "conclusion": None, "started_at": "2026-12-26T17:17:00Z"}]}, 9301, "2026-12-26T17:19:00Z", False, None, 0, "true", "true"),
            ("bridge_in_progress_with_waiting_bridge_job", sha1, "org/repo", [], [], [make_integ_run(status="in_progress", conclusion=None)], {8101: [make_approval()]}, {8101: [{"name": "Await local approval (transition bridge)", "status": "waiting", "conclusion": None, "started_at": None}]}, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_in_progress_with_bridge_job_after_current_created", sha1, "org/repo", [], [], [make_integ_run(status="in_progress", conclusion=None)], {8101: [make_approval()]}, {8101: [{"name": "Await local approval (transition bridge)", "status": "completed", "conclusion": "success", "started_at": "2026-12-26T17:17:00Z"}]}, 9301, "2026-12-26T17:15:00Z", False, None, 0, "false", "false"),
            ("bridge_in_progress_with_failed_bridge_job", sha1, "org/repo", [], [], [make_integ_run(status="in_progress", conclusion=None)], {8101: [make_approval()]}, {8101: [{"name": "Await local approval (transition bridge)", "status": "completed", "conclusion": "failure", "started_at": "2026-12-26T17:17:00Z"}]}, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_completed_success_after_current_with_bridge_job_before_current", sha1, "org/repo", [], [], [make_integ_run(status="completed", conclusion="success", updated_at="2026-12-26T17:19:06Z")], {8101: [make_approval()]}, {8101: [{"name": "Await local approval (transition bridge)", "status": "completed", "conclusion": "success", "started_at": "2026-12-26T17:17:00Z"}]}, 9301, "2026-12-26T17:19:00Z", False, None, 0, "true", "true"),
            ("bridge_completed_failure_with_succeeded_bridge_job_before_current", sha1, "org/repo", [], [], [make_integ_run(status="completed", conclusion="failure")], {8101: [make_approval()]}, {8101: [{"name": "Await local approval (transition bridge)", "status": "completed", "conclusion": "success", "started_at": "2026-12-26T17:17:00Z"}]}, 9301, "2026-12-26T17:19:00Z", False, None, 0, "true", "true"),
            ("bridge_completed_failure_with_failed_bridge_job", sha1, "org/repo", [], [], [make_integ_run(status="completed", conclusion="failure")], {8101: [make_approval()]}, {8101: [{"name": "Await local approval (transition bridge)", "status": "completed", "conclusion": "failure", "started_at": "2026-12-26T17:17:00Z"}]}, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_missing_timestamps", sha1, "org/repo", [], [], [make_integ_run(updated_at=None)], {8101: [make_approval()]}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_wrong_pr", sha1, "org/repo", [], [], [make_integ_run(pr=9999)], {8101: [make_approval()]}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_sha1_head_sha2_race", sha2, "org/repo", [], [], [make_integ_run(sha=sha1)], {8101: [make_approval()]}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_wrong_workflow", sha1, "org/repo", [], [], [make_integ_run(path=".github/workflows/other.yml", name="Other")], {8101: [make_approval()]}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_wrong_environment", sha1, "org/repo", [], [], [make_integ_run()], {8101: [make_approval(env_name="other-env")]}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_rejected", sha1, "org/repo", [], [], [make_integ_run()], {8101: [make_approval(state="rejected")]}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_fork_rejected", sha1, "fork/repo", [], [], [make_integ_run()], {8101: [make_approval()]}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_blocked_by_changes_req", sha1, "org/repo", approved_then_changes, [], [make_integ_run()], {8101: [make_approval()]}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_blocked_by_revoked_attest", sha1, "org/repo", [], revoked_attest_sha1, [make_integ_run()], {8101: [make_approval()]}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_empty_approvals_unapproved", sha1, "org/repo", [], [], [make_integ_run()], {8101: []}, None, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("review_submitted_after_current_run_rejected", sha1, "org/repo", review_late_after_run, [], None, None, None, 9301, "2026-12-26T17:15:00Z", False, None, 0, "false", "false"),
            ("review_missing_submitted_at_rejected", sha1, "org/repo", review_missing_ts, [], None, None, None, 9301, "2026-12-26T17:15:00Z", False, None, 0, "false", "false"),
            ("review_approved_before_and_reapproved_after_still_approved", sha1, "org/repo", review_before_and_reapproved_after, [], None, None, None, 9301, "2026-12-26T17:15:00Z", False, None, 0, "true", "true"),
            ("review_approved_before_then_changes_requested_after_rejected", sha1, "org/repo", review_before_then_changes_after, [], None, None, None, 9301, "2026-12-26T17:15:00Z", False, None, 0, "false", "false"),
            ("review_approved_before_then_dismissed_after_rejected", sha1, "org/repo", review_before_then_dismissed_after, [], None, None, None, 9301, "2026-12-26T17:15:00Z", False, None, 0, "false", "false"),
            ("attest_created_after_current_run_rejected", sha1, "org/repo", [], attest_late_after_run, None, None, None, 9301, "2026-12-26T17:15:00Z", False, None, 0, "false", "false"),
            ("attest_edited_after_current_run_rejected", sha1, "org/repo", [], attest_edited_after_run, None, None, None, 9301, "2026-12-26T17:15:00Z", False, None, 0, "false", "false"),
            ("attest_missing_created_at_rejected", sha1, "org/repo", [], attest_missing_ts, None, None, None, 9301, "2026-12-26T17:15:00Z", False, None, 0, "false", "false"),
            ("attest_created_before_then_revoked_after_rejected", sha1, "org/repo", [], attest_before_then_revoked_after, None, None, None, 9301, "2026-12-26T17:15:00Z", False, None, 0, "false", "false"),
            ("gh_api_failure_fails_gate_explicitly", sha1, "org/repo", [], [], None, None, None, None, None, True, None, 1, None, None),
            ("malformed_json_fails_gate_explicitly", sha1, "org/repo", [], [], None, None, None, None, None, False, "{not-json", 1, None, None),
        )
        for workflow in ("ci.yml", "ci-integ.yml"):
            for label, head_sha, head_repo, reviews, comments, wf_runs, approvals, r_jobs, r_id, r_created, gh_fail, raw, expect_rc, exp_full, exp_auth in cases:
                with self.subTest(workflow=workflow, case=label):
                    out = run_workflow_gate(
                        workflow,
                        event_name="pull_request",
                        event_action="ready_for_review",
                        base_ref="dev",
                        pr_draft=False,
                        pr_number=4799,
                        head_sha=head_sha,
                        head_repo=head_repo,
                        repo="org/repo",
                        reviews=reviews,
                        comments=comments,
                        workflow_runs=wf_runs,
                        run_approvals=approvals,
                        run_jobs=r_jobs,
                        run_id=r_id,
                        run_created_at=r_created,
                        gh_fail=gh_fail,
                        gh_raw_output=raw,
                        expect_rc=expect_rc,
                    )
                    if expect_rc == 0:
                        self.assertEqual(out.get("run_full_ci"), exp_full)
                        self.assertEqual(out.get("approval_verified"), exp_auth)
                    else:
                        self.assertIn("approval query error:", out.get("_stderr", ""))

        # Gate query failure (run_full_ci == '') must keep REQUIRED check names
        # (never draft names) and fail closed in both aggregate scripts.
        gate_fail_ctx = {
            "github.event_name": "pull_request",
            "github.event.action": "ready_for_review",
            "github.base_ref": "dev",
            "github.event.pull_request.draft": False,
            "needs.scope.outputs.run_full_ci": "",
            "needs.candidate.outputs.run_full_ci": "",
        }
        for job, (required_name, _) in REQUIRED_CHECK_SPECS.items():
            self.assertEqual(expression(scalar(job_block(CI, job), "name", 4), gate_fail_ctx), required_name)
        self.assertEqual(expression(scalar(job_block(INTEG, "ci-integ"), "name", 4), gate_fail_ctx), "ci-integ")

        for req_job in ("commit-trailers", "runtime-mirror-guard"):
            blk = job_block(CI, req_job)
            self._assert_required_job_if_matrix(blk, req_job)
            verify_step = step_block(blk, "Verify scope gate")
            self.assertEqual(scalar(verify_step, "if", 8), "always()", req_job)
            verify_script = verify_step.split("        run: |\n", 1)[1]
            verify_cases = (
                ("failure", "", "", "pull_request", "dev", "false", False),
                ("cancelled", "", "", "pull_request", "dev", "false", False),
                ("skipped", "", "", "pull_request", "dev", "false", False),
                ("success", "", "", "pull_request", "dev", "false", False),
                ("success", "unexpected", "", "pull_request", "dev", "false", False),
                ("success", "false", "", "push", "main", "", False),
                ("success", "false", "", "workflow_dispatch", "dev", "", False),
                ("success", "false", "", "pull_request", "main", "false", False),
                ("success", "false", "true", "pull_request", "dev", "false", False),
                ("success", "false", "false", "pull_request", "dev", "true", True),
                ("success", "false", "false", "pull_request", "dev", "false", True),
                ("success", "true", "true", "pull_request", "dev", "false", True),
                ("success", "true", "not_applicable", "pull_request", "main", "false", True),
                ("success", "true", "not_applicable", "push", "main", "", True),
                ("success", "true", "not_applicable", "workflow_dispatch", "dev", "", True),
            )
            for scope_res, run_full, approval_ver, ev_name, b_ref, pr_draft, should_pass in verify_cases:
                with self.subTest(job=req_job, scope_res=scope_res, run_full=run_full, approval_ver=approval_ver, ev_name=ev_name, b_ref=b_ref, pr_draft=pr_draft):
                    res = subprocess.run(
                        ["bash", "-e", "-c", verify_script], capture_output=True, text=True,
                        env={
                            **os.environ,
                            "SCOPE_RESULT": scope_res,
                            "RUN_FULL_CI": run_full,
                            "APPROVAL_VERIFIED": approval_ver,
                            "EVENT_NAME": ev_name,
                            "BASE_REF": b_ref,
                            "PR_DRAFT": pr_draft,
                        },
                    )
                    self.assertEqual(res.returncode == 0, should_pass, res.stdout + res.stderr)

        smoke_script = step_block(job_block(CI, "smoke-acceptance"), "Aggregate scoped smoke gate").split("        run: |\n", 1)[1]
        smoke_res = subprocess.run(
            ["bash", "-e", "-c", smoke_script], capture_output=True, text=True,
            env={
                **os.environ, "SCOPE_RESULT": "failure", "RUN_FULL_CI": "",
                "APPROVAL_VERIFIED": "", "EVENT_NAME": "pull_request",
                "EVENT_ACTION": "ready_for_review", "BASE_REF": "dev",
                "PR_DRAFT": "false", "PRODUCT_REQUIRED": "true",
                "PRODUCT_SMOKE_RESULT": "skipped",
            },
        )
        self.assertNotEqual(smoke_res.returncode, 0)

        integ_script = step_block(job_block(INTEG, "ci-integ"), "Aggregate").split("        run: |\n", 1)[1]
        integ_vals = {key: "skipped" for key in re.findall(r"\$\{\{ ([\w.-]+) \}\}", integ_script)}
        integ_vals.update({
            "needs.candidate.result": "failure",
            "needs.candidate.outputs.run_full_ci": "",
            "needs.candidate.outputs.approval_verified": "",
            "github.event_name": "pull_request",
            "github.event.action": "ready_for_review",
            "github.event.pull_request.draft": "false",
        })
        integ_rendered = re.sub(r"\$\{\{ ([\w.-]+) \}\}", lambda m: integ_vals[m.group(1)], integ_script)
        integ_res = subprocess.run(["bash", "-e", "-c", integ_rendered], capture_output=True, text=True)
        self.assertNotEqual(integ_res.returncode, 0)

    def test_manual_dispatch_supports_dev_base_expected_sha_and_postgis_voice_audio(self) -> None:
        self.assertIn("base_ref:", CI)
        self.assertIn("expected_sha:", CI)
        for option in ("- main", "- dev"):
            self.assertIn(option, CI.split("workflow_dispatch:", 1)[1].split("permissions:", 1)[0])

        head_sha = "c" * 40
        other_sha = "d" * 40
        # ci.yml expected_sha check + ci-integ.yml 40-hex inputs.ref check.
        self.assertEqual(
            run_workflow_gate("ci.yml", event_name="workflow_dispatch", github_sha=head_sha, expected_sha=head_sha)["run_full_ci"],
            "true",
        )
        self.assertEqual(
            run_workflow_gate("ci.yml", event_name="workflow_dispatch", github_sha=head_sha, expected_sha="")["run_full_ci"],
            "true",
        )
        run_workflow_gate("ci.yml", event_name="workflow_dispatch", github_sha=head_sha, expected_sha=other_sha, expect_rc=1)
        run_workflow_gate("ci.yml", event_name="workflow_dispatch", github_sha=head_sha, expected_sha="not-a-sha", expect_rc=1)
        self.assertEqual(
            run_workflow_gate("ci-integ.yml", event_name="workflow_dispatch", github_sha=head_sha, input_ref="dev")["run_full_ci"],
            "true",
        )
        self.assertEqual(
            run_workflow_gate("ci-integ.yml", event_name="workflow_dispatch", github_sha=head_sha, input_ref=head_sha)["run_full_ci"],
            "true",
        )
        run_workflow_gate("ci-integ.yml", event_name="workflow_dispatch", github_sha=head_sha, input_ref=other_sha, expect_rc=1)

        # Base selection in commit-trailers, canonical-consistency, and runtime-mirror-guard.
        for job_name, step_name, expected_key in (
            ("commit-trailers", "Determine base ref + auto-publish exception", "base=origin/"),
            ("runtime-mirror-guard", "Determine base ref", "ref=origin/"),
        ):
            script = step_block(job_block(CI, job_name), step_name).split("        run: |\n", 1)[1]
            script_body = "\n".join(line[10:] for line in script.splitlines() if line.startswith("          ") or not line.strip())
            for pr_base, input_base, want_base, want_rc in (
                ("", "dev", "dev", 0),
                ("", "main", "main", 0),
                ("", "", "main", 0),
                ("dev", "main", "dev", 0),
                ("", "bad-ref", "", 1),
            ):
                with self.subTest(job=job_name, pr_base=pr_base, input_base=input_base), tempfile.TemporaryDirectory() as tmp:
                    out_file = Path(tmp) / "out"
                    rendered = (
                        script_body
                        .replace("${{ github.event.pull_request.base.ref || inputs.base_ref || 'main' }}", pr_base or input_base or "main")
                        .replace("${{ github.event.pull_request.number }}", "")
                    )
                    res = subprocess.run(
                        ["bash", "-e", "-c", rendered],
                        capture_output=True, text=True,
                        env={**os.environ, "GITHUB_OUTPUT": str(out_file)},
                    )
                    self.assertEqual(res.returncode, want_rc, res.stdout + res.stderr)
                    if want_rc == 0:
                        text = out_file.read_text(encoding="utf-8")
                        self.assertIn(f"base_ref={want_base}", text)
                        self.assertIn(f"{expected_key}{want_base}", text)

        canon_step = step_block(job_block(CI, "canonical-consistency"), "Check what this change asserts against what is there")
        self.assertIn("${{ github.event.pull_request.base.ref || inputs.base_ref || 'main' }}", canon_step)
        self.assertIn('main|dev) ;;', canon_step)

        # PostGIS voice-audio-d1 + scope check + smoke-acceptance gate run on workflow_dispatch AND PRs.
        va_step_if = scalar(step_block(job_block(CI, "scope"), "Check PR head for the voice audio API DB module"), "if", 8)
        va_job_if = scalar(job_block(CI, "voice-audio-d1"), "if", 4)
        va_smoke_if = scalar(step_block(job_block(CI, "smoke-acceptance"), "Require isolated voice audio D1 when the PR head has the module"), "if", 8)
        for event, run_full, present, expect_step, expect_job, expect_smoke in (
            ("workflow_dispatch", "true", "true", True, True, True),
            ("workflow_dispatch", "true", "false", True, False, True),
            ("pull_request", "true", "true", True, True, True),
            ("pull_request", "false", "true", True, False, False),
            ("push", "true", "true", False, False, False),
        ):
            ctx = {
                "github.event_name": event,
                "needs.scope.outputs.run_full_ci": run_full,
                "needs.scope.outputs.voice_audio_api_db": present,
            }
            with self.subTest(event=event, run_full=run_full, present=present):
                self.assertEqual(bool(expression(va_step_if, ctx)), expect_step)
                self.assertEqual(bool(expression(va_job_if, ctx)), expect_job)
                self.assertEqual(bool(expression(va_smoke_if, ctx)), expect_smoke)
        va_job = job_block(CI, "voice-audio-d1")
        self.assertIn("PR_HEAD_SHA: ${{ github.event.pull_request.head.sha || github.sha }}", va_job)
        self.assertIn("ref: ${{ github.event.pull_request.head.sha || github.sha }}", va_job)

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

    def _assert_required_job_if_matrix(self, blk: str, label: str) -> None:
        cases = (
            # (event_name, action, base_ref, draft, cancelled, expected_enabled)
            ("pull_request", "opened", "dev", True, False, True),
            ("pull_request", "opened", "dev", True, True, False),
            ("pull_request", "synchronize", "dev", True, True, False),
            ("pull_request", "reopened", "dev", True, True, False),
            ("pull_request", "opened", "dev", False, True, False),
            ("pull_request", "synchronize", "dev", False, True, False),
            ("pull_request", "reopened", "dev", False, True, False),
            ("pull_request", "opened", "main", True, True, False),
            ("pull_request", "ready_for_review", "dev", False, False, True),
            ("pull_request", "ready_for_review", "dev", False, True, True),
            ("pull_request", "synchronize", "main", False, True, True),
            ("pull_request", "ready_for_review", "main", False, True, True),
            ("push", "", "main", None, True, True),
            ("workflow_dispatch", "", "dev", None, True, True),
        )
        for ev_name, action, b_ref, draft, cancelled, expected in cases:
            with self.subTest(job=label, event=ev_name, action=action, base=b_ref, draft=draft, cancelled=cancelled):
                ctx = {
                    "github.event_name": ev_name,
                    "github.event.action": action,
                    "github.base_ref": b_ref,
                    "github.event.pull_request.draft": draft,
                    "cancelled()": cancelled,
                }
                self.assertEqual(enabled(blk, 4, ctx), expected)

    def test_required_integration_aggregate_rejects_each_failed_static_check(self) -> None:
        block = job_block(INTEG, "ci-integ")
        self._assert_required_job_if_matrix(block, "ci-integ")
        script = step_block(block, "Aggregate").split("        run: |\n", 1)[1]
        # Exercise the actual aggregate shell, including its handling of a
        # failed static job, instead of merely checking that needs lists it.
        for failed in (None, "lint", "typecheck", "i18n-guard", "dependency-security", "repo-classification"):
            values = {key: "success" for key in re.findall(r"\$\{\{ ([\w.-]+) \}\}", script)}
            values.update({
                "needs.candidate.outputs.run_full_ci": "true",
                "needs.candidate.outputs.approval_verified": "true",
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
        self._assert_required_job_if_matrix(integ_block, "ci-integ")
        integ_script = step_block(integ_block, "Aggregate").split("        run: |\n", 1)[1]
        for event, action, draft, run_full_ci, approval_verified, should_pass in (
            ("pull_request", "opened", "true", "false", "false", True),
            ("pull_request", "opened", "false", "false", "false", True),
            ("pull_request", "synchronize", "false", "false", "false", True),
            ("pull_request", "reopened", "false", "false", "false", True),
            ("pull_request", "ready_for_review", "false", "false", "false", True),
            ("pull_request", "ready_for_review", "false", "false", "true", False),
            ("push", "", "", "false", "not_applicable", False),
            ("workflow_dispatch", "", "", "false", "not_applicable", False),
            ("pull_request", "ready_for_review", "false", "", "false", False),
        ):
            values = {key: "success" for key in re.findall(r"\$\{\{ ([\w.-]+) \}\}", integ_script)}
            values.update({
                "needs.candidate.outputs.run_full_ci": run_full_ci,
                "needs.candidate.outputs.approval_verified": approval_verified,
                "needs.changes.outputs.product": "true",
                "needs.changes.outputs.orchestrator": "false",
                "needs.changes.outputs.scope": "product",
                "github.event_name": event,
                "github.event.action": action,
                "github.event.pull_request.draft": draft,
            })
            rendered = re.sub(r"\$\{\{ ([\w.-]+) \}\}", lambda m: values[m.group(1)], integ_script)
            with self.subTest(workflow="ci-integ", event=event, action=action, draft=draft,
                              run_full_ci=run_full_ci, approval_verified=approval_verified):
                result = subprocess.run(["bash", "-e", "-c", rendered], capture_output=True, text=True)
                self.assertEqual(result.returncode == 0, should_pass, result.stdout + result.stderr)

        smoke_block = job_block(CI, "smoke-acceptance")
        self._assert_required_job_if_matrix(smoke_block, "smoke-acceptance")
        smoke_script = step_block(smoke_block, "Aggregate scoped smoke gate").split("        run: |\n", 1)[1]
        for event, action, base_ref, draft, run_full_ci, approval_verified, smoke_result, should_pass in (
            ("pull_request", "opened", "dev", "true", "false", "false", "skipped", True),
            ("pull_request", "opened", "dev", "false", "false", "false", "skipped", True),
            ("pull_request", "synchronize", "dev", "false", "false", "false", "skipped", True),
            ("pull_request", "reopened", "dev", "false", "false", "false", "skipped", True),
            ("pull_request", "ready_for_review", "dev", "false", "false", "false", "skipped", True),
            ("pull_request", "ready_for_review", "dev", "false", "false", "true", "skipped", False),
            ("pull_request", "opened", "main", "false", "false", "not_applicable", "skipped", False),
            ("pull_request", "reopened", "main", "false", "false", "not_applicable", "skipped", False),
            ("pull_request", "synchronize", "main", "false", "false", "not_applicable", "skipped", False),
            ("push", "", "main", "", "false", "not_applicable", "skipped", False),
            ("workflow_dispatch", "", "dev", "", "false", "not_applicable", "skipped", False),
            ("pull_request", "ready_for_review", "dev", "false", "", "false", "skipped", False),
            ("pull_request", "ready_for_review", "dev", "false", "true", "true", "cancelled", False),
            ("pull_request", "ready_for_review", "dev", "false", "true", "true", "skipped", False),
            ("pull_request", "ready_for_review", "dev", "false", "true", "true", "failure", False),
            ("pull_request", "ready_for_review", "dev", "false", "true", "true", "success", True),
        ):
            env = {
                **os.environ,
                "SCOPE_RESULT": "success",
                "RUN_FULL_CI": run_full_ci,
                "APPROVAL_VERIFIED": approval_verified,
                "EVENT_NAME": event,
                "EVENT_ACTION": action,
                "BASE_REF": base_ref,
                "PR_DRAFT": draft,
                "PRODUCT_REQUIRED": "true",
                "PRODUCT_SMOKE_RESULT": smoke_result,
            }
            with self.subTest(workflow="ci.yml", event=event, action=action, base=base_ref, draft=draft,
                              run_full_ci=run_full_ci, approval_verified=approval_verified, smoke_result=smoke_result):
                result = subprocess.run(["bash", "-e", "-c", smoke_script], capture_output=True, text=True, env=env)
                self.assertEqual(result.returncode == 0, should_pass, result.stdout + result.stderr)

    def test_draft_checkpoint_never_reports_the_required_integration_name(self) -> None:
        # Draft and unapproved dev PR runs exit 0 without running the suite.
        name = scalar(job_block(INTEG, "ci-integ"), "name", 4)
        for event, action, draft, run_full_ci, expected in (
            ("pull_request", "opened", True, "false", "ci-integ (draft checkpoint)"),
            ("pull_request", "opened", False, "false", "ci-integ (draft checkpoint)"),
            ("pull_request", "synchronize", False, "false", "ci-integ (draft checkpoint)"),
            ("pull_request", "reopened", False, "false", "ci-integ (draft checkpoint)"),
            ("pull_request", "ready_for_review", False, "false", "ci-integ (draft checkpoint)"),
            ("pull_request", "ready_for_review", False, "true", "ci-integ"),
            ("push", "", None, "true", "ci-integ"),
            ("workflow_dispatch", "", None, "true", "ci-integ"),
        ):
            ctx = {
                "github.event_name": event,
                "github.event.action": action,
                "github.base_ref": "dev" if event == "pull_request" else "",
                "github.event.pull_request.draft": draft,
                "needs.candidate.outputs.run_full_ci": run_full_ci,
            }
            with self.subTest(event=event, action=action, draft=draft, run_full_ci=run_full_ci):
                self.assertEqual(expression(name, ctx), expected)

        # Even when the gate job is cancelled/empty (run_full_ci=""), static
        # pre-approval events still emit draft-only names while full-CI events
        # keep the required check name.
        for event, action, base_ref, draft, expected in (
            ("pull_request", "opened", "dev", True, "ci-integ (draft checkpoint)"),
            ("pull_request", "synchronize", "dev", True, "ci-integ (draft checkpoint)"),
            ("pull_request", "synchronize", "dev", False, "ci-integ (draft checkpoint)"),
            ("pull_request", "reopened", "dev", False, "ci-integ (draft checkpoint)"),
            ("pull_request", "ready_for_review", "dev", False, "ci-integ"),
            ("pull_request", "synchronize", "main", False, "ci-integ"),
            ("push", "", "dev", None, "ci-integ"),
            ("workflow_dispatch", "", "dev", None, "ci-integ"),
        ):
            ctx = {
                "github.event_name": event,
                "github.event.action": action,
                "github.base_ref": base_ref,
                "github.event.pull_request.draft": draft,
                "needs.candidate.outputs.run_full_ci": "",
            }
            with self.subTest(empty_gate=True, event=event, action=action, base=base_ref, draft=draft):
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
            for event, action, base_ref, draft, run_full_ci, expected in (
                ("pull_request", "opened", "dev", True, "false", draft_name),
                ("pull_request", "opened", "dev", False, "false", draft_name),
                ("pull_request", "synchronize", "dev", False, "false", draft_name),
                ("pull_request", "reopened", "dev", False, "false", draft_name),
                ("pull_request", "ready_for_review", "dev", False, "false", draft_name),
                ("pull_request", "ready_for_review", "dev", False, "true", required_name),
                ("pull_request", "opened", "main", False, "true", required_name),
                ("pull_request", "reopened", "main", False, "true", required_name),
                ("pull_request", "synchronize", "main", False, "true", required_name),
                ("pull_request", "ready_for_review", "main", False, "true", required_name),
                ("push", "", "main", None, "true", required_name),
                ("workflow_dispatch", "", "dev", None, "true", required_name),
            ):
                ctx = {
                    "github.event_name": event,
                    "github.event.action": action,
                    "github.base_ref": base_ref,
                    "github.event.pull_request.draft": draft,
                    "needs.scope.outputs.run_full_ci": run_full_ci,
                }
                with self.subTest(job=job, event=event, action=action, base=base_ref, draft=draft, run_full_ci=run_full_ci):
                    self.assertEqual(expression(expr, ctx), expected)
            for event, action, base_ref, draft, expected in (
                ("pull_request", "opened", "dev", True, draft_name),
                ("pull_request", "synchronize", "dev", True, draft_name),
                ("pull_request", "synchronize", "dev", False, draft_name),
                ("pull_request", "reopened", "dev", False, draft_name),
                ("pull_request", "opened", "main", True, draft_name),
                ("pull_request", "ready_for_review", "dev", False, required_name),
                ("pull_request", "synchronize", "main", False, required_name),
                ("push", "", "main", None, required_name),
                ("workflow_dispatch", "", "dev", None, required_name),
            ):
                ctx = {
                    "github.event_name": event,
                    "github.event.action": action,
                    "github.base_ref": base_ref,
                    "github.event.pull_request.draft": draft,
                    "needs.scope.outputs.run_full_ci": "",
                }
                with self.subTest(job=job, empty_gate=True, event=event, action=action, base=base_ref, draft=draft):
                    self.assertEqual(expression(expr, ctx), expected)
        for workflow, jobs in ((CI, ("product_root_unit", "product_api_unit", "product_smoke_acceptance")),
                               (INTEG, ("unit-image", "unit-shard", "unit", "integration", "iam-negative-matrix", "ci-integ"))):
            for job in jobs:
                self.assertTrue(job_block(workflow, job))

    def test_unapproved_ready_dev_pr_event_converts_pr_back_to_draft_safely(self) -> None:
        self.assertIn("permissions:\n  contents: read\n", INTEG)
        candidate = job_block(INTEG, "candidate")
        self.assertIn("      actions: read\n", candidate)
        self.assertIn("      pull-requests: write\n", candidate)
        self.assertIn("      issues: read\n", candidate)
        self.assertNotIn("actions/checkout", candidate)
        step = step_block(candidate, "Return ready dev PR to draft on unapproved PR event")
        cond = scalar(step, "if", 8)
        for event, action, draft, run_full_ci, head_repo, expected in (
            ("pull_request", "opened", False, "false", "org/repo", True),
            ("pull_request", "synchronize", False, "false", "org/repo", True),
            ("pull_request", "reopened", False, "false", "org/repo", True),
            ("pull_request", "ready_for_review", False, "false", "org/repo", False),
            ("pull_request", "ready_for_review", False, "", "org/repo", False),
            ("pull_request", "ready_for_review", False, "true", "org/repo", False),
            ("pull_request", "opened", True, "false", "org/repo", False),
            ("pull_request", "synchronize", True, "false", "org/repo", False),
            ("pull_request", "reopened", True, "false", "org/repo", False),
            ("pull_request", "opened", False, "false", "fork/repo", False),
            ("pull_request", "synchronize", False, "false", "fork/repo", False),
            ("pull_request", "reopened", False, "false", "fork/repo", False),
            ("pull_request", "ready_for_review", False, "false", "fork/repo", False),
            ("push", "", False, "true", "org/repo", False),
            ("workflow_dispatch", "", False, "true", "org/repo", False),
        ):
            ctx = {
                "github.event_name": event,
                "github.event.action": action,
                "github.event.pull_request.draft": draft,
                "steps.gate.outputs.run_full_ci": run_full_ci,
                "github.event.pull_request.head.repo.full_name": head_repo,
                "github.repository": "org/repo",
            }
            with self.subTest(event=event, action=action, draft=draft, run_full_ci=run_full_ci, head_repo=head_repo):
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

        # Retry, pre-retry PR/head/draft verification, and fail-loud behavior
        # for convert-unapproved-pr-to-draft across synchronize/opened/reopened.
        ready_view = f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}'
        draft_view = f'{{"state":"OPEN","isDraft":true,"headRefOid":"{head_sha}"}}'
        moved_view = f'{{"state":"OPEN","isDraft":false,"headRefOid":"{moved_sha}"}}'
        closed_view = f'{{"state":"CLOSED","isDraft":false,"headRefOid":"{head_sha}"}}'
        ok_gql = ('0', '{"data":{"convertPullRequestToDraft":{"pullRequest":{"isDraft":true}}}}')
        err_503 = ('1', 'HTTP 503')
        err_gql = ('0', '{"errors":[{"message":"transient"}]}')
        false_gql = ('0', '{"data":{"convertPullRequestToDraft":{"pullRequest":{"isDraft":false}}}}')

        unapproved_retry_cases = (
            # (label, event_action, view_seq, gql_seq, expect_rc, expect_out, expect_err, expect_view_calls, expect_gql_calls)
            ("pr_view_503_once_then_succeeds", "synchronize", [('1', 'HTTP 503'), ('0', ready_view)], [ok_gql], 0, "Converted ready dev PR #4799 back to draft", "", 2, 1),
            ("pr_view_503_persistent_fails_loud", "synchronize", [('1', 'HTTP 503')] * 3, [ok_gql], 1, "", "::error::", 3, 0),
            ("graphql_503_once_then_succeeds", "synchronize", [('0', ready_view)] * 2, [err_503, ok_gql], 0, "Converted ready dev PR #4799 back to draft", "", 2, 2),
            ("graphql_is_draft_false_then_succeeds", "opened", [('0', ready_view)] * 2, [false_gql, ok_gql], 0, "Converted ready dev PR #4799 back to draft", "", 2, 2),
            ("graphql_errors_then_succeeds", "reopened", [('0', ready_view)] * 2, [err_gql, ok_gql], 0, "Converted ready dev PR #4799 back to draft", "", 2, 2),
            ("graphql_fail_then_server_already_draft", "synchronize", [('0', ready_view), ('0', draft_view)], [err_503], 0, "verified on retry attempt 2", "", 2, 1),
            ("graphql_fail_then_head_moved", "synchronize", [('0', ready_view), ('0', moved_view)], [err_503], 0, "Skipping draft conversion retry", "", 2, 1),
            ("graphql_fail_then_pr_closed", "reopened", [('0', ready_view), ('0', closed_view)], [err_503], 0, "Skipping draft conversion retry", "", 2, 1),
            ("graphql_503_persistent_fails_loud", "synchronize", [('0', ready_view)] * 4, [err_503] * 3, 1, "", "::error::Failed to convert unapproved ready dev PR #4799", 4, 3),
            ("graphql_persistent_errors_fails_loud", "opened", [('0', ready_view)] * 4, [err_gql] * 3, 1, "", "returned GraphQL errors", 4, 3),
            ("graphql_persistent_fail_then_final_check_draft", "synchronize", [('0', ready_view)] * 3 + [('0', draft_view)], [err_503] * 3, 0, "verified after final check", "", 4, 3),
            ("graphql_persistent_fail_then_final_check_head_moved", "reopened", [('0', ready_view)] * 3 + [('0', moved_view)], [err_503] * 3, 0, "Skipping draft conversion after head move or close", "", 4, 3),
        )
        for label, ev_action, view_seq, gql_seq, expect_rc, expect_out, expect_err, expect_view_calls, expect_gql_calls in unapproved_retry_cases:
            with self.subTest(unapproved_retry=label), tempfile.TemporaryDirectory(prefix="sync-undo-retry-") as tmp:
                tmp_path = Path(tmp)
                log_path = tmp_path / "gh.log"
                view_count_path = tmp_path / "view.count"
                gql_count_path = tmp_path / "gql.count"
                for i, (rc, payload) in enumerate(view_seq):
                    (tmp_path / f"view_{i}.rc").write_text(rc, encoding="utf-8")
                    (tmp_path / f"view_{i}.out").write_text(payload, encoding="utf-8")
                for i, (rc, payload) in enumerate(gql_seq):
                    (tmp_path / f"gql_{i}.rc").write_text(rc, encoding="utf-8")
                    (tmp_path / f"gql_{i}.out").write_text(payload, encoding="utf-8")
                gh_bin = tmp_path / "gh"
                gh_bin.write_text(
                    f"#!/usr/bin/env bash\n"
                    f"echo \"$*\" >> {log_path}\n"
                    f"if [ \"$1\" = \"pr\" ] && [ \"$2\" = \"view\" ]; then\n"
                    f"  n=$(cat {view_count_path} 2>/dev/null || echo 0)\n"
                    f"  echo $((n + 1)) > {view_count_path}\n"
                    f"  rc=$(cat {tmp_path}/view_${{n}}.rc 2>/dev/null || cat {tmp_path}/view_{len(view_seq)-1}.rc)\n"
                    f"  out=$(cat {tmp_path}/view_${{n}}.out 2>/dev/null || cat {tmp_path}/view_{len(view_seq)-1}.out)\n"
                    f"  if [ \"$rc\" -eq 0 ]; then printf '%s' \"$out\"; else printf '%s\\n' \"$out\" >&2; fi\n"
                    f"  exit \"$rc\"\n"
                    f"fi\n"
                    f"if [ \"$1\" = \"api\" ] && [ \"$2\" = \"graphql\" ]; then\n"
                    f"  n=$(cat {gql_count_path} 2>/dev/null || echo 0)\n"
                    f"  echo $((n + 1)) > {gql_count_path}\n"
                    f"  rc=$(cat {tmp_path}/gql_${{n}}.rc 2>/dev/null || cat {tmp_path}/gql_{len(gql_seq)-1}.rc)\n"
                    f"  out=$(cat {tmp_path}/gql_${{n}}.out 2>/dev/null || cat {tmp_path}/gql_{len(gql_seq)-1}.out)\n"
                    f"  if [ \"$rc\" -eq 0 ]; then printf '%s' \"$out\"; else printf '%s\\n' \"$out\" >&2; fi\n"
                    f"  exit \"$rc\"\n"
                    f"fi\n"
                    f"exit 9\n",
                    encoding="utf-8",
                )
                gh_bin.chmod(0o755)
                env = {
                    **os.environ,
                    "PATH": f"{tmp}:{os.environ['PATH']}",
                    "GH_TOKEN": "stub-token",
                    "EVENT_ACTION": ev_action,
                    "PR_NUMBER": "4799",
                    "PR_NODE_ID": "PR_node_4799",
                    "EXPECTED_HEAD_SHA": head_sha,
                    "REPO": "org/repo",
                }
                result = subprocess.run(["bash", "-e", "-c", script], capture_output=True, text=True, env=env)
                self.assertEqual(result.returncode, expect_rc, result.stdout + result.stderr)
                if expect_out:
                    self.assertIn(expect_out, result.stdout)
                if expect_err:
                    self.assertIn(expect_err, result.stderr)
                calls = log_path.read_text(encoding="utf-8") if log_path.exists() else ""
                self.assertEqual(calls.count("pr view"), expect_view_calls, calls)
                self.assertEqual(calls.count("api graphql"), expect_gql_calls, calls)

        # approval-bridge transition job handles ready_for_review cleanly without
        # blocking `ci-integ (draft checkpoint)` or gating `ui-*-e2e` jobs.
        bridge = job_block(INTEG, "approval-bridge")
        self.assertIn("    environment: ui-e2e-after-approval\n", bridge)
        self.assertIn("    timeout-minutes: 10\n", bridge)
        self.assertIn("      actions: read\n", bridge)
        self.assertIn("      contents: read\n", bridge)
        self.assertIn("      pull-requests: write\n", bridge)
        self.assertNotIn("actions/checkout", bridge)
        self.assertNotIn("approval-bridge", job_block(INTEG, "ci-integ").split("runs-on:", 1)[0])
        bridge_if = scalar(bridge, "if", 4)
        for event, action, draft, run_full_ci, head_repo, expected in (
            ("pull_request", "ready_for_review", False, "false", "org/repo", True),
            ("pull_request", "ready_for_review", False, "", "org/repo", False),
            ("pull_request", "ready_for_review", False, "true", "org/repo", False),
            ("pull_request", "synchronize", False, "false", "org/repo", False),
            ("pull_request", "ready_for_review", True, "false", "org/repo", False),
            ("pull_request", "ready_for_review", False, "false", "fork/repo", False),
        ):
            ctx = {
                "github.event_name": event,
                "github.event.action": action,
                "github.event.pull_request.draft": draft,
                "needs.candidate.outputs.run_full_ci": run_full_ci,
                "github.event.pull_request.head.repo.full_name": head_repo,
                "github.repository": "org/repo",
            }
            with self.subTest(bridge_if=True, event=event, action=action, draft=draft, run_full_ci=run_full_ci, head_repo=head_repo):
                self.assertEqual(bool(expression(bridge_if, ctx)), expected)

        bridge_step = step_block(bridge, "Return ready dev PR to draft after transition bridge approval")
        bridge_run_lines = bridge_step.split("        run: |\n", 1)[1].splitlines()
        bridge_script_lines = []
        for line in bridge_run_lines:
            if line and not line.startswith("          "):
                break
            bridge_script_lines.append(line[10:])
        bridge_script = "\n".join(bridge_script_lines)
        approved_json = '[[{"state":"approved","user":{"login":"ajoe734"},"environments":[{"name":"ui-e2e-after-approval"}]}]]'
        for label, approvals_json, state, is_draft, actual_sha, expect_mutation, expect_msg in (
            ("bridge_approved", approved_json, "OPEN", False, head_sha, True, "bridge_state=approved"),
            ("bridge_unapproved", "[[]]", "OPEN", False, head_sha, False, "bridge_state=unapproved"),
            ("bridge_already_draft", approved_json, "OPEN", True, head_sha, False, "Skipping draft conversion"),
            ("bridge_head_moved", approved_json, "OPEN", False, moved_sha, False, "Skipping draft conversion"),
            ("bridge_closed_pr", approved_json, "CLOSED", False, head_sha, False, "Skipping draft conversion"),
        ):
            with self.subTest(label=label), tempfile.TemporaryDirectory(prefix="bridge-undo-") as tmp:
                log_path = Path(tmp) / "gh.log"
                approvals_path = Path(tmp) / "approvals.json"
                approvals_path.write_text(approvals_json, encoding="utf-8")
                gh_bin = Path(tmp) / "gh"
                draft_json = "true" if is_draft else "false"
                gh_bin.write_text(
                    f"#!/usr/bin/env bash\n"
                    f"echo \"$*\" >> {log_path}\n"
                    f"if [ \"$1\" = \"api\" ] && [[ \"$2\" == */approvals ]]; then\n"
                    f"  cat {approvals_path}\n"
                    f"  exit 0\n"
                    f"fi\n"
                    f"if [ \"$1\" = \"api\" ] && [[ \"$2\" == */actions/runs\\?* ]]; then\n"
                    f"  echo '[{{\"workflow_runs\":[]}}]'\n"
                    f"  exit 0\n"
                    f"fi\n"
                    f"if [ \"$1\" = \"api\" ] && [[ \"$2\" == */jobs* ]]; then\n"
                    f"  echo '[{{\"jobs\":[]}}]'\n"
                    f"  exit 0\n"
                    f"fi\n"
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
                    "PR_NUMBER": "4799",
                    "PR_NODE_ID": "PR_node_4799",
                    "EXPECTED_HEAD_SHA": head_sha,
                    "REPO": "org/repo",
                    "RUN_ID": "8101",
                }
                result = subprocess.run(["bash", "-e", "-c", bridge_script], capture_output=True, text=True, env=env)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn(expect_msg, result.stdout)
                calls = log_path.read_text(encoding="utf-8")
                self.assertEqual("convertPullRequestToDraft" in calls, expect_mutation, calls)
                if label == "bridge_unapproved":
                    self.assertEqual(calls.count("/approvals"), 1, calls)

        # Retry, verification, and fail-loud behavior for approval-bridge transient/persistent failures.
        recovery_cases = (
            # (label, approvals_mode, view_seq, gql_seq, expect_rc, expect_out, expect_err, expect_gql_calls)
            (
                "approvals_503_once_then_approved",
                "fail_once",
                [f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}'],
                [('0', '{"data":{"convertPullRequestToDraft":{"pullRequest":{"isDraft":true}}}}')],
                0, "bridge_state=approved", "", 1,
            ),
            (
                "approvals_503_persistent_fails_loud",
                "fail_always",
                [f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}'],
                [('0', '{"data":{"convertPullRequestToDraft":{"pullRequest":{"isDraft":true}}}}')],
                1, "", "::error::", 0,
            ),
            (
                "graphql_fail_once_then_succeeds",
                "ok",
                [
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                ],
                [
                    ('1', 'HTTP 503'),
                    ('0', '{"data":{"convertPullRequestToDraft":{"pullRequest":{"isDraft":true}}}}'),
                ],
                0, "Converted ready dev PR #4799 back to draft", "", 2,
            ),
            (
                "graphql_is_draft_false_then_succeeds",
                "ok",
                [
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                ],
                [
                    ('0', '{"data":{"convertPullRequestToDraft":{"pullRequest":{"isDraft":false}}}}'),
                    ('0', '{"data":{"convertPullRequestToDraft":{"pullRequest":{"isDraft":true}}}}'),
                ],
                0, "Converted ready dev PR #4799 back to draft", "", 2,
            ),
            (
                "graphql_errors_then_succeeds",
                "ok",
                [
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                ],
                [
                    ('0', '{"errors":[{"message":"transient"}]}'),
                    ('0', '{"data":{"convertPullRequestToDraft":{"pullRequest":{"isDraft":true}}}}'),
                ],
                0, "Converted ready dev PR #4799 back to draft", "", 2,
            ),
            (
                "graphql_fail_then_server_already_draft",
                "ok",
                [
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                    f'{{"state":"OPEN","isDraft":true,"headRefOid":"{head_sha}"}}',
                ],
                [('1', 'timeout')],
                0, "verified on retry attempt 2", "", 1,
            ),
            (
                "graphql_fail_then_head_moved",
                "ok",
                [
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{moved_sha}"}}',
                ],
                [('1', 'timeout')],
                0, "Skipping draft conversion retry", "", 1,
            ),
            (
                "graphql_fail_persistent_fails_loud",
                "ok",
                [
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                ],
                [('1', 'HTTP 503'), ('1', 'HTTP 503'), ('1', 'HTTP 503')],
                1, "", "::error::Failed to convert approved ready dev PR #4799", 3,
            ),
            (
                "graphql_is_draft_false_persistent_fails_loud",
                "ok",
                [
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                ],
                [
                    ('0', '{"data":{"convertPullRequestToDraft":{"pullRequest":{"isDraft":false}}}}'),
                    ('0', '{"data":{"convertPullRequestToDraft":{"pullRequest":{"isDraft":false}}}}'),
                    ('0', '{"data":{"convertPullRequestToDraft":{"pullRequest":{"isDraft":false}}}}'),
                ],
                1, "", "did not confirm isDraft=true", 3,
            ),
        )
        for label, app_mode, view_seq, gql_seq, expect_rc, expect_out, expect_err, expect_gql_calls in recovery_cases:
            with self.subTest(label=label), tempfile.TemporaryDirectory(prefix="bridge-retry-") as tmp:
                tmp_path = Path(tmp)
                log_path = tmp_path / "gh.log"
                app_count_path = tmp_path / "app.count"
                view_count_path = tmp_path / "view.count"
                gql_count_path = tmp_path / "gql.count"
                (tmp_path / "approvals.json").write_text(approved_json, encoding="utf-8")
                for i, payload in enumerate(view_seq):
                    (tmp_path / f"view_{i}.json").write_text(payload, encoding="utf-8")
                for i, (rc, payload) in enumerate(gql_seq):
                    (tmp_path / f"gql_{i}.rc").write_text(rc, encoding="utf-8")
                    (tmp_path / f"gql_{i}.out").write_text(payload, encoding="utf-8")
                gh_bin = tmp_path / "gh"
                gh_bin.write_text(
                    f"#!/usr/bin/env bash\n"
                    f"echo \"$*\" >> {log_path}\n"
                    f"if [ \"$1\" = \"api\" ] && [[ \"$2\" == */approvals ]]; then\n"
                    f"  n=$(cat {app_count_path} 2>/dev/null || echo 0)\n"
                    f"  echo $((n + 1)) > {app_count_path}\n"
                    f"  if [ \"{app_mode}\" = \"fail_always\" ] || ([ \"{app_mode}\" = \"fail_once\" ] && [ \"$n\" -eq 0 ]); then\n"
                    f"    echo 'HTTP 503' >&2; exit 1\n"
                    f"  fi\n"
                    f"  cat {tmp_path}/approvals.json; exit 0\n"
                    f"fi\n"
                    f"if [ \"$1\" = \"api\" ] && [[ \"$2\" == */actions/runs\\?* ]]; then\n"
                    f"  echo '[{{\"workflow_runs\":[]}}]'; exit 0\n"
                    f"fi\n"
                    f"if [ \"$1\" = \"api\" ] && [[ \"$2\" == */jobs* ]]; then\n"
                    f"  echo '[{{\"jobs\":[]}}]'; exit 0\n"
                    f"fi\n"
                    f"if [ \"$1\" = \"pr\" ] && [ \"$2\" = \"view\" ]; then\n"
                    f"  n=$(cat {view_count_path} 2>/dev/null || echo 0)\n"
                    f"  echo $((n + 1)) > {view_count_path}\n"
                    f"  f=\"{tmp_path}/view_${{n}}.json\"\n"
                    f"  if [ ! -f \"$f\" ]; then f=\"{tmp_path}/view_$(( {len(view_seq)} - 1 )).json\"; fi\n"
                    f"  cat \"$f\"; exit 0\n"
                    f"fi\n"
                    f"if [ \"$1\" = \"api\" ] && [ \"$2\" = \"graphql\" ]; then\n"
                    f"  n=$(cat {gql_count_path} 2>/dev/null || echo 0)\n"
                    f"  echo $((n + 1)) > {gql_count_path}\n"
                    f"  rc=$(cat \"{tmp_path}/gql_${{n}}.rc\")\n"
                    f"  if [ \"$rc\" != \"0\" ]; then cat \"{tmp_path}/gql_${{n}}.out\" >&2; exit \"$rc\"; fi\n"
                    f"  cat \"{tmp_path}/gql_${{n}}.out\"; exit 0\n"
                    f"fi\n"
                    f"exit 9\n",
                    encoding="utf-8",
                )
                gh_bin.chmod(0o755)
                env = {
                    **os.environ,
                    "PATH": f"{tmp}:{os.environ['PATH']}",
                    "GH_TOKEN": "stub-token",
                    "PR_NUMBER": "4799",
                    "PR_NODE_ID": "PR_node_4799",
                    "EXPECTED_HEAD_SHA": head_sha,
                    "REPO": "org/repo",
                    "RUN_ID": "8101",
                }
                result = subprocess.run(["bash", "-e", "-c", bridge_script], capture_output=True, text=True, env=env)
                self.assertEqual(result.returncode, expect_rc, result.stdout + result.stderr)
                if expect_out:
                    self.assertIn(expect_out, result.stdout)
                if expect_err:
                    self.assertIn(expect_err, result.stderr)
                    self.assertNotIn("bridge_state=unapproved", result.stdout)
                calls = log_path.read_text(encoding="utf-8") if log_path.exists() else ""
                self.assertEqual(calls.count("convertPullRequestToDraft"), expect_gql_calls, calls)

        # approval-bridge skips draft conversion when sibling ci.yml full-CI run is already active
        # with Change scope completed/success, while still converting when sibling ci.yml is
        # draft-only or has a cancelled/failed/in_progress/missing Change scope gate.
        for label, sib_jobs, expect_mutation, expect_marker in (
            (
                "bridge_skips_when_ci_full_active",
                [
                    {"name": "Change scope", "status": "completed", "conclusion": "success"},
                    {"name": "Product fast checks (lint/typecheck/native passenger)", "status": "in_progress", "conclusion": None},
                ],
                False,
                "bridge_state=sibling_full_ci_active",
            ),
            (
                "bridge_converts_when_ci_draft_only",
                [
                    {"name": "Change scope", "status": "completed", "conclusion": "success"},
                    {"name": "Commit trailers (draft fast check)", "status": "completed", "conclusion": "success"},
                    {"name": "Product fast checks (lint/typecheck/native passenger)", "status": "completed", "conclusion": "skipped"},
                ],
                True,
                "Converted ready dev PR #4799 back to draft",
            ),
            (
                "bridge_converts_when_scope_cancelled_with_required_names",
                [
                    {"name": "Change scope", "status": "completed", "conclusion": "cancelled"},
                    {"name": "Commit trailers", "status": "completed", "conclusion": "failure"},
                    {"name": "Runtime mirror guard", "status": "completed", "conclusion": "failure"},
                    {"name": "Smoke acceptance", "status": "completed", "conclusion": "failure"},
                ],
                True,
                "Converted ready dev PR #4799 back to draft",
            ),
            (
                "bridge_converts_when_scope_failed_with_required_names",
                [
                    {"name": "Change scope", "status": "completed", "conclusion": "failure"},
                    {"name": "Commit trailers", "status": "in_progress", "conclusion": None},
                ],
                True,
                "Converted ready dev PR #4799 back to draft",
            ),
            (
                "bridge_converts_when_scope_in_progress",
                [
                    {"name": "Change scope", "status": "in_progress", "conclusion": None},
                    {"name": "Commit trailers", "status": "in_progress", "conclusion": None},
                ],
                True,
                "Converted ready dev PR #4799 back to draft",
            ),
            (
                "bridge_converts_when_scope_missing",
                [
                    {"name": "Commit trailers", "status": "in_progress", "conclusion": None},
                ],
                True,
                "Converted ready dev PR #4799 back to draft",
            ),
        ):
            with self.subTest(label=label), tempfile.TemporaryDirectory(prefix="bridge-sib-") as tmp:
                tp = Path(tmp)
                log_path = tp / "gh.log"
                (tp / "approvals.json").write_text(approved_json, encoding="utf-8")
                (tp / "runs.json").write_text(json.dumps([{"workflow_runs": [{
                    "id": 9401, "name": "CI", "path": ".github/workflows/ci.yml",
                    "event": "pull_request", "head_sha": head_sha,
                    "pull_requests": [{"number": 4799}],
                    "status": "in_progress", "conclusion": None,
                }]}]), encoding="utf-8")
                (tp / "jobs.json").write_text(json.dumps([{"jobs": sib_jobs}]), encoding="utf-8")
                gh_bin = tp / "gh"
                gh_bin.write_text(
                    f"#!/usr/bin/env bash\n"
                    f"echo \"$*\" >> {log_path}\n"
                    f"if [ \"$1\" = \"api\" ] && [[ \"$2\" == */approvals ]]; then cat {tp}/approvals.json; exit 0; fi\n"
                    f"if [ \"$1\" = \"api\" ] && [[ \"$2\" == */actions/runs\\?* ]]; then cat {tp}/runs.json; exit 0; fi\n"
                    f"if [ \"$1\" = \"api\" ] && [[ \"$2\" == */jobs* ]]; then cat {tp}/jobs.json; exit 0; fi\n"
                    f"if [ \"$1\" = \"pr\" ] && [ \"$2\" = \"view\" ]; then printf '{{\"state\":\"OPEN\",\"isDraft\":false,\"headRefOid\":\"{head_sha}\"}}'; exit 0; fi\n"
                    f"if [ \"$1\" = \"api\" ] && [ \"$2\" = \"graphql\" ]; then printf '{{\"data\":{{\"convertPullRequestToDraft\":{{\"pullRequest\":{{\"isDraft\":true}}}}}}}}'; exit 0; fi\n"
                    f"exit 9\n",
                    encoding="utf-8",
                )
                gh_bin.chmod(0o755)
                result = subprocess.run(["bash", "-e", "-c", bridge_script], capture_output=True, text=True, env={
                    **os.environ, "PATH": f"{tmp}:{os.environ['PATH']}", "GH_TOKEN": "stub-token",
                    "PR_NUMBER": "4799", "PR_NODE_ID": "PR_node_4799",
                    "EXPECTED_HEAD_SHA": head_sha, "REPO": "org/repo", "RUN_ID": "8101",
                })
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn(expect_marker, result.stdout)
                calls = log_path.read_text(encoding="utf-8")
                self.assertEqual("convertPullRequestToDraft" in calls, expect_mutation, calls)

    def test_gate_shared_cutoff_rerun_and_sibling_authorization(self) -> None:
        sha1 = "a" * 40
        sha2 = "b" * 40
        late_review = [{
            "id": 7, "state": "APPROVED", "commit_id": sha1,
            "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:15:01Z",
            "user": {"login": "Codex"},
        }]
        changes_req = late_review + [{
            "id": 8, "state": "CHANGES_REQUESTED", "commit_id": sha1,
            "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:15:02Z",
            "user": {"login": "Codex"},
        }]
        # Shared PR_UPDATED_AT=17:15:00Z keeps both gates false even when run B starts at 17:15:01Z.
        ci_out = run_workflow_gate(
            "ci.yml", event_name="pull_request", event_action="ready_for_review", base_ref="dev",
            pr_draft=False, head_sha=sha1, reviews=late_review,
            run_created_at="2026-12-26T17:15:00Z", pr_updated_at="2026-12-26T17:15:00Z",
        )
        integ_out = run_workflow_gate(
            "ci-integ.yml", event_name="pull_request", event_action="ready_for_review", base_ref="dev",
            pr_draft=False, head_sha=sha1, reviews=late_review,
            run_created_at="2026-12-26T17:15:01Z", pr_updated_at="2026-12-26T17:15:00Z",
        )
        self.assertEqual((ci_out["run_full_ci"], integ_out["run_full_ci"]), ("false", "false"))

        # run_attempt=2 authorizes late same-SHA approval, rejects SHA2 / CHANGES_REQUESTED / unapproved.
        for wf in ("ci.yml", "ci-integ.yml"):
            self.assertEqual(run_workflow_gate(
                wf, event_name="pull_request", event_action="ready_for_review", base_ref="dev",
                pr_draft=False, head_sha=sha1, reviews=late_review,
                run_created_at="2026-12-26T17:15:00Z", run_attempt=2, run_started_at="2026-12-26T17:16:00Z",
            )["run_full_ci"], "true")
            self.assertEqual(run_workflow_gate(
                wf, event_name="pull_request", event_action="ready_for_review", base_ref="dev",
                pr_draft=False, head_sha=sha2, reviews=late_review,
                run_created_at="2026-12-26T17:15:00Z", run_attempt=2, run_started_at="2026-12-26T17:16:00Z",
            )["run_full_ci"], "false")
            self.assertEqual(run_workflow_gate(
                wf, event_name="pull_request", event_action="ready_for_review", base_ref="dev",
                pr_draft=False, head_sha=sha1, reviews=changes_req,
                run_created_at="2026-12-26T17:15:00Z", run_attempt=2, run_started_at="2026-12-26T17:16:00Z",
            )["run_full_ci"], "false")
            self.assertEqual(run_workflow_gate(
                wf, event_name="pull_request", event_action="ready_for_review", base_ref="dev",
                pr_draft=False, head_sha=sha1, reviews=[],
                run_created_at="2026-12-26T17:15:00Z", run_attempt=2, run_started_at="2026-12-26T17:16:00Z",
            )["run_full_ci"], "false")

        # sibling_authorized: when sibling gate is completed/success AND has non-skipped full-CI jobs
        # and review is approved now, authorize; cancelled/failed/in_progress/missing gate,
        # skipped full-job names, unapproved, or CHANGES_REQUESTED stay false.
        sib_integ_run = {
            "id": 9402, "name": "CI (integration trunk)", "path": ".github/workflows/ci-integ.yml",
            "event": "pull_request", "head_sha": sha1, "pull_requests": [{"number": 4799}],
            "status": "in_progress", "conclusion": None,
        }
        sib_ci_run = {
            "id": 9401, "name": "CI", "path": ".github/workflows/ci.yml",
            "event": "pull_request", "head_sha": sha1, "pull_requests": [{"number": 4799}],
            "status": "in_progress", "conclusion": None,
        }
        self.assertEqual(run_workflow_gate(
            "ci.yml", event_name="pull_request", event_action="ready_for_review", base_ref="dev",
            pr_draft=False, head_sha=sha1, reviews=late_review,
            workflow_runs=[sib_integ_run],
            run_jobs={9402: [
                {"name": "candidate", "status": "completed", "conclusion": "success"},
                {"name": "lint", "status": "in_progress", "conclusion": None},
            ]},
            run_id=9301, run_created_at="2026-12-26T17:15:00Z",
        )["run_full_ci"], "true")
        self.assertEqual(run_workflow_gate(
            "ci-integ.yml", event_name="pull_request", event_action="ready_for_review", base_ref="dev",
            pr_draft=False, head_sha=sha1, reviews=late_review,
            workflow_runs=[sib_ci_run],
            run_jobs={9401: [
                {"name": "Change scope", "status": "completed", "conclusion": "success"},
                {"name": "Commit trailers", "status": "in_progress", "conclusion": None},
            ]},
            run_id=9302, run_created_at="2026-12-26T17:15:00Z",
        )["run_full_ci"], "true")
        for wf, sib_run, gate_name, full_job in (
            ("ci.yml", sib_integ_run, "candidate", "lint"),
            ("ci-integ.yml", sib_ci_run, "Change scope", "Commit trailers"),
        ):
            for bad_label, gate_jobs in (
                ("cancelled", [{"name": gate_name, "status": "completed", "conclusion": "cancelled"}]),
                ("failed", [{"name": gate_name, "status": "completed", "conclusion": "failure"}]),
                ("in_progress", [{"name": gate_name, "status": "in_progress", "conclusion": None}]),
                ("missing", []),
            ):
                with self.subTest(sibling_auth_bad_gate=f"{wf}:{bad_label}"):
                    self.assertEqual(run_workflow_gate(
                        wf, event_name="pull_request", event_action="ready_for_review", base_ref="dev",
                        pr_draft=False, head_sha=sha1, reviews=late_review,
                        workflow_runs=[sib_run],
                        run_jobs={sib_run["id"]: gate_jobs + [{"name": full_job, "status": "in_progress", "conclusion": None}]},
                        run_id=9301 if wf == "ci.yml" else 9302,
                        run_created_at="2026-12-26T17:15:00Z",
                    )["run_full_ci"], "false")
        self.assertEqual(run_workflow_gate(
            "ci.yml", event_name="pull_request", event_action="ready_for_review", base_ref="dev",
            pr_draft=False, head_sha=sha1, reviews=late_review,
            workflow_runs=[sib_integ_run],
            run_jobs={9402: [
                {"name": "candidate", "status": "completed", "conclusion": "success"},
                {"name": "lint", "status": "completed", "conclusion": "skipped"},
            ]},
            run_id=9301, run_created_at="2026-12-26T17:15:00Z",
        )["run_full_ci"], "false")
        self.assertEqual(run_workflow_gate(
            "ci.yml", event_name="pull_request", event_action="ready_for_review", base_ref="dev",
            pr_draft=False, head_sha=sha1, reviews=changes_req,
            workflow_runs=[sib_integ_run],
            run_jobs={9402: [
                {"name": "candidate", "status": "completed", "conclusion": "success"},
                {"name": "lint", "status": "in_progress", "conclusion": None},
            ]},
            run_id=9301, run_created_at="2026-12-26T17:15:00Z",
        )["run_full_ci"], "false")

    def test_sync_sibling_full_ci_job_contract_and_execution(self) -> None:
        head_sha = "a" * 40
        moved_sha = "b" * 40
        ci_sync = job_block(CI, "sync-sibling-full-ci")
        integ_sync = job_block(INTEG, "sync-sibling-full-ci")
        self.assertIn("    timeout-minutes: 10\n", ci_sync)
        self.assertIn("    timeout-minutes: 10\n", integ_sync)
        self.assertIn("      actions: write\n", ci_sync)
        self.assertIn("      actions: write\n", integ_sync)
        self.assertNotIn("actions/checkout", ci_sync)
        self.assertNotIn("actions/checkout", integ_sync)
        self.assertNotIn("sync-sibling-full-ci", job_block(CI, "smoke-acceptance").split("runs-on:", 1)[0])
        self.assertNotIn("sync-sibling-full-ci", job_block(INTEG, "ci-integ").split("runs-on:", 1)[0])

        ci_py = re.search(r"python3 - <<'PY'\n(.*?)\n          PY", ci_sync, re.DOTALL)
        integ_py = re.search(r"python3 - <<'PY'\n(.*?)\n          PY", integ_sync, re.DOTALL)
        self.assertIsNotNone(ci_py)
        self.assertIsNotNone(integ_py)
        self.assertEqual(ci_py.group(1), integ_py.group(1), "sync-sibling-full-ci Python must match byte-for-byte")

        for wf_blk, needs_key, wf_if_expected in (
            (ci_sync, "needs.scope.outputs.run_full_ci", True),
            (integ_sync, "needs.candidate.outputs.run_full_ci", True),
        ):
            cond = scalar(wf_blk, "if", 4)
            for event, action, draft, base, head_repo, run_full, exp in (
                ("pull_request", "ready_for_review", False, "dev", "org/repo", "true", wf_if_expected),
                ("pull_request", "ready_for_review", False, "dev", "org/repo", "false", False),
                ("pull_request", "synchronize", False, "dev", "org/repo", "true", False),
                ("pull_request", "ready_for_review", True, "dev", "org/repo", "true", False),
                ("pull_request", "ready_for_review", False, "main", "org/repo", "true", False),
                ("pull_request", "ready_for_review", False, "dev", "fork/repo", "true", False),
            ):
                ctx = {
                    "github.event_name": event, "github.event.action": action,
                    "github.event.pull_request.draft": draft, "github.base_ref": base,
                    "github.event.pull_request.head.repo.full_name": head_repo,
                    "github.repository": "org/repo", needs_key: run_full,
                }
                self.assertEqual(bool(expression(cond, ctx)), exp, (needs_key, event, action, draft, base, head_repo, run_full))

        step = step_block(ci_sync, "Rerun draft-only sibling workflow once if asymmetric ready_for_review occurred")
        run_lines = step.split("        run: |\n", 1)[1].splitlines()
        script = "\n".join(line[10:] for line in run_lines if not line or line.startswith("          "))

        def exec_sync(
            current_wf: str,
            runs: list[dict[str, object]],
            jobs_by_id: dict[int, list[dict[str, object]]],
            *,
            view_seq: list[str] | None = None,
            run_seq: list[dict[str, object]] | None = None,
            cancel_rc: int = 0,
            rerun_rc: int = 0,
        ) -> tuple[subprocess.CompletedProcess[str], str]:
            with tempfile.TemporaryDirectory(prefix="sync-sib-") as tmp:
                tp = Path(tmp)
                log_path = tp / "gh.log"
                (tp / "runs.json").write_text(json.dumps([{"workflow_runs": runs}]), encoding="utf-8")
                jdir = tp / "jobs"
                jdir.mkdir()
                for rid, jobs in jobs_by_id.items():
                    (jdir / f"{rid}.json").write_text(json.dumps([{"jobs": jobs}]), encoding="utf-8")
                vseq = view_seq or [f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}']
                for i, v in enumerate(vseq):
                    (tp / f"v_{i}.json").write_text(v, encoding="utf-8")
                rseq = run_seq or [{"id": 9302, "status": "completed", "run_attempt": 1}]
                for i, r in enumerate(rseq):
                    (tp / f"r_{i}.json").write_text(json.dumps(r), encoding="utf-8")
                gh_bin = tp / "gh"
                gh_bin.write_text(
                    f"#!/usr/bin/env bash\n"
                    f"echo \"$*\" >> {log_path}\n"
                    f"if [ \"$1\" = \"api\" ] && [[ \"$2\" == */actions/runs\\?* ]]; then cat {tp}/runs.json; exit 0; fi\n"
                    f"if [ \"$1\" = \"api\" ] && [[ \"$2\" == */jobs* ]]; then\n"
                    f"  rid=$(echo \"$2\" | sed -E 's#.*/actions/runs/([0-9]+)/jobs.*#\\1#')\n"
                    f"  if [ -f {jdir}/$rid.json ]; then cat {jdir}/$rid.json; else echo '[{{\"jobs\":[]}}]'; fi; exit 0\n"
                    f"fi\n"
                    f"if [ \"$1\" = \"api\" ] && [ \"$2\" = \"--method\" ] && [ \"$3\" = \"POST\" ] && [[ \"$4\" == */cancel ]]; then\n"
                    f"  if [ \"{cancel_rc}\" -ne 0 ]; then echo 'HTTP 503' >&2; fi; exit {cancel_rc}\n"
                    f"fi\n"
                    f"if [ \"$1\" = \"api\" ] && [ \"$2\" = \"--method\" ] && [ \"$3\" = \"POST\" ] && [[ \"$4\" == */rerun ]]; then\n"
                    f"  if [ \"{rerun_rc}\" -ne 0 ]; then echo 'HTTP 503' >&2; fi; exit {rerun_rc}\n"
                    f"fi\n"
                    f"if [ \"$1\" = \"api\" ] && [[ \"$2\" == */actions/runs/[0-9]* ]]; then\n"
                    f"  n=$(cat {tp}/r.n 2>/dev/null || echo 0); echo $((n+1)) > {tp}/r.n\n"
                    f"  f=\"{tp}/r_${{n}}.json\"\n"
                    f"  if [ ! -f \"$f\" ]; then f=\"{tp}/r_$(( {len(rseq)} - 1 )).json\"; fi\n"
                    f"  cat \"$f\"; exit 0\n"
                    f"fi\n"
                    f"if [ \"$1\" = \"pr\" ] && [ \"$2\" = \"view\" ]; then\n"
                    f"  n=$(cat {tp}/v.n 2>/dev/null || echo 0); echo $((n+1)) > {tp}/v.n\n"
                    f"  f=\"{tp}/v_${{n}}.json\"\n"
                    f"  if [ ! -f \"$f\" ]; then f=\"{tp}/v_$(( {len(vseq)} - 1 )).json\"; fi\n"
                    f"  cat \"$f\"; exit 0\n"
                    f"fi\n"
                    f"exit 9\n",
                    encoding="utf-8",
                )
                gh_bin.chmod(0o755)
                proc = subprocess.run(["bash", "-e", "-c", script], capture_output=True, text=True, env={
                    **os.environ, "PATH": f"{tmp}:{os.environ['PATH']}", "GH_TOKEN": "stub",
                    "REPO": "org/repo", "PR_NUMBER": "4799", "EXPECTED_HEAD_SHA": head_sha,
                    "CURRENT_WORKFLOW_PATH": current_wf,
                    "SIBLING_RECONCILE_RETRY_DELAYS": "0",
                    "SIBLING_RECONCILE_POLL_ATTEMPTS": "3",
                    "SIBLING_RECONCILE_POLL_DELAY": "0",
                })
                return proc, log_path.read_text(encoding="utf-8") if log_path.exists() else ""

        ci_draft_run = {"id": 9301, "name": "CI", "path": ".github/workflows/ci.yml", "event": "pull_request", "head_sha": head_sha, "pull_requests": [{"number": 4799}], "status": "completed", "conclusion": "success", "run_attempt": 1}
        ci_draft_jobs = {9301: [{"name": "Smoke acceptance (draft fast check)", "status": "completed", "conclusion": "success"}]}
        integ_wait_run = {"id": 9302, "name": "CI (integration trunk)", "path": ".github/workflows/ci-integ.yml", "event": "pull_request", "head_sha": head_sha, "pull_requests": [{"number": 4799}], "status": "waiting", "conclusion": None, "run_attempt": 1}
        integ_wait_jobs = {9302: [{"name": "Await local approval (transition bridge)", "status": "waiting", "conclusion": None}]}

        with self.subTest(case="completed_draft_ci_reruns_once"):
            proc, log = exec_sync(".github/workflows/ci-integ.yml", [ci_draft_run], ci_draft_jobs)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(log.count("/rerun"), 1, log)
            self.assertEqual(log.count("/cancel"), 0, log)

        with self.subTest(case="waiting_draft_integ_cancels_polls_reruns_once"):
            proc, log = exec_sync(
                ".github/workflows/ci.yml", [integ_wait_run], integ_wait_jobs,
                run_seq=[{"id": 9302, "status": "in_progress", "run_attempt": 1}, {"id": 9302, "status": "completed", "run_attempt": 1}],
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(log.count("/cancel"), 1, log)
            self.assertEqual(log.count("/rerun"), 1, log)

        with self.subTest(case="already_full_sibling_noop"):
            proc, log = exec_sync(
                ".github/workflows/ci-integ.yml",
                [ci_draft_run],
                {9301: [
                    {"name": "Change scope", "status": "completed", "conclusion": "success"},
                    {"name": "Smoke acceptance", "status": "completed", "conclusion": "success"},
                ]},
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(log.count("/rerun"), 0, log)

        with self.subTest(case="stale_in_progress_ci_cancelled_scope_does_not_skip_newer_draft"):
            stale_ci = {**ci_draft_run, "id": 9201, "status": "in_progress", "conclusion": None}
            proc, log = exec_sync(
                ".github/workflows/ci-integ.yml",
                [stale_ci, ci_draft_run],
                {
                    9201: [
                        {"name": "Change scope", "status": "completed", "conclusion": "cancelled"},
                        {"name": "Commit trailers", "status": "completed", "conclusion": "failure"},
                        {"name": "Runtime mirror guard", "status": "completed", "conclusion": "failure"},
                        {"name": "Smoke acceptance", "status": "completed", "conclusion": "failure"},
                    ],
                    9301: ci_draft_jobs[9301],
                },
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(log.count("runs/9301/rerun"), 1, log)

        with self.subTest(case="stale_in_progress_integ_failed_candidate_does_not_skip_newer_draft"):
            stale_integ = {**integ_wait_run, "id": 9202, "status": "in_progress", "conclusion": None}
            proc, log = exec_sync(
                ".github/workflows/ci.yml",
                [stale_integ, integ_wait_run],
                {
                    9202: [
                        {"name": "candidate", "status": "completed", "conclusion": "failure"},
                        {"name": "ci-integ", "status": "completed", "conclusion": "failure"},
                    ],
                    9302: integ_wait_jobs[9302],
                },
                run_seq=[{"id": 9302, "status": "completed", "run_attempt": 1}],
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(log.count("runs/9302/cancel"), 1, log)
            self.assertEqual(log.count("runs/9302/rerun"), 1, log)

        with self.subTest(case="attempt2_noop"):
            proc, log = exec_sync(".github/workflows/ci-integ.yml", [{**ci_draft_run, "run_attempt": 2}], ci_draft_jobs)
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(log.count("/rerun"), 0, log)

        with self.subTest(case="head_moved_initially_noop"):
            proc, log = exec_sync(".github/workflows/ci-integ.yml", [ci_draft_run], ci_draft_jobs, view_seq=[f'{{"state":"OPEN","isDraft":false,"headRefOid":"{moved_sha}"}}'])
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(log.count("/rerun"), 0, log)

        with self.subTest(case="head_moved_mid_cancel_noop"):
            proc, log = exec_sync(
                ".github/workflows/ci.yml", [integ_wait_run], integ_wait_jobs,
                view_seq=[
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{head_sha}"}}',
                    f'{{"state":"OPEN","isDraft":false,"headRefOid":"{moved_sha}"}}',
                ],
                run_seq=[{"id": 9302, "status": "completed", "run_attempt": 1}],
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(log.count("/cancel"), 1, log)
            self.assertEqual(log.count("/rerun"), 0, log)

        with self.subTest(case="concurrent_rerun_attempt2_exits_0"):
            proc, log = exec_sync(
                ".github/workflows/ci-integ.yml", [ci_draft_run], ci_draft_jobs,
                rerun_rc=1, run_seq=[{"id": 9301, "status": "completed", "run_attempt": 2}],
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertIn("concurrently", proc.stdout)

        with self.subTest(case="persistent_rerun_error_fails_loud"):
            proc, log = exec_sync(
                ".github/workflows/ci-integ.yml", [ci_draft_run], ci_draft_jobs,
                rerun_rc=1, run_seq=[{"id": 9301, "status": "completed", "run_attempt": 1}],
            )
            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            self.assertIn("::error::", proc.stderr)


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
