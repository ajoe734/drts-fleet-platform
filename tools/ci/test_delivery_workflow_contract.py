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
    text = re.sub(r"\bfailure\(\)", repr(bool(context.get("failure()", False))), text)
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
    head_ref: str = "gemini2/task",
    head_repo: str = "org/repo",
    repo: str = "org/repo",
    reviews: list[dict[str, object]] | None = None,
    comments: list[dict[str, object]] | None = None,
    workflow_runs: list[dict[str, object]] | None = None,
    run_approvals: dict[int, list[dict[str, object]]] | None = None,
    run_jobs: dict[int, list[dict[str, object]]] | None = None,
    pr_obj: dict[str, object] | None = None,
    open_issues: list[dict[str, object]] | None = None,
    run_attempt_1: dict[str, object] | None = None,
    run_attempt_1_jobs: list[dict[str, object]] | None = None,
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
        pr_path = Path(tmp) / "pr.json"
        issues_path = Path(tmp) / "open_issues.json"
        att1_path = Path(tmp) / "att1.json"
        att1_jobs_path = Path(tmp) / "att1_jobs.json"
        approvals_dir = Path(tmp) / "approvals"
        jobs_dir = Path(tmp) / "jobs"
        approvals_dir.mkdir()
        jobs_dir.mkdir()
        reviews_path.write_text(json.dumps([reviews or []]), encoding="utf-8")
        comments_path.write_text(json.dumps([comments or []]), encoding="utf-8")
        normalized_runs = [
            {**r, "head_branch": r.get("head_branch", head_ref)} if isinstance(r, dict) else r
            for r in runs_list
        ]
        runs_path.write_text(json.dumps([{"workflow_runs": normalized_runs}]), encoding="utf-8")
        effective_pr = pr_obj if pr_obj is not None else {
            "number": pr_number,
            "state": "open",
            "draft": bool(pr_draft),
            "title": "[ReviewBus] TEST-TASK Sample task",
            "body": "<!-- pantheon-bus -->\n- ID: `TEST-TASK`\n",
            "base": {"ref": base_ref or "dev"},
            "head": {"sha": head_sha, "ref": head_ref, "repo": {"full_name": head_repo}},
        }
        pr_path.write_text(json.dumps(effective_pr), encoding="utf-8")
        issues_path.write_text(json.dumps([open_issues or []]), encoding="utf-8")
        att1_path.write_text(json.dumps(run_attempt_1 or {"id": effective_run_id, "conclusion": "cancelled"}), encoding="utf-8")
        att1_jobs_path.write_text(json.dumps([{"jobs": run_attempt_1_jobs or []}]), encoding="utf-8")
        current_run_obj: dict[str, object] = {
            "id": effective_run_id,
            "created_at": effective_created_at,
            "path": wf_path,
            "head_branch": head_ref,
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
                f"    */pulls/[0-9]*) cat {pr_path} ;;\n"
                f"    */issues\\?state=open*) cat {issues_path} ;;\n"
                f"    */issues/*/comments*) cat {comments_path} ;;\n"
                f"    */actions/runs\\?head_sha=*) cat {runs_path} ;;\n"
                f"    */actions/runs/*/attempts/1/jobs*) cat {att1_jobs_path} ;;\n"
                f"    */actions/runs/*/attempts/1*) cat {att1_path} ;;\n"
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
            "PR_HEAD_REF": head_ref,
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
            "needs.changes.result": "success",
            "needs.candidate.result": "success",
            "needs.candidate.outputs.run_full_ci": str(not draft).lower(),
            "needs.approval-bridge.result": "skipped",
            "needs.approval-bridge.outputs.run_full_ci": "",
            "failure()": False,
            "cancelled()": False,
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
                    "needs.scope.result": "success",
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
                    "needs.scope.result": "success",
                    "needs.scope.outputs.run_full_ci": outputs.get("run_full_ci"),
                    "needs.candidate.result": "success",
                    "needs.candidate.outputs.run_full_ci": outputs.get("run_full_ci"),
                    "needs.candidate.outputs.needs_approval_wait": outputs.get("needs_approval_wait", "false"),
                    "needs.approval-bridge.outputs.run_full_ci": "",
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

        def make_approval(*, state: str = "approved", env_name: str = "ui-e2e-after-approval", login: str = "ajoe734", comment: str = "Released by the GitHub bus for TEST-TASK") -> dict[str, object]:
            return {
                "state": state, "user": {"login": login}, "comment": comment,
                "environments": [{"name": env_name}],
            }

        scope_block = job_block(CI, "scope")
        self.assertLess(
            scope_block.index("      - id: gate\n"),
            scope_block.index("      - uses: actions/checkout@v4"),
            "ci.yml scope must evaluate id: gate before checkout and unit tests",
        )
        self.assertNotIn("convertPullRequestToDraft", CI)
        self.assertNotIn("convertPullRequestToDraft", INTEG)
        self.assertNotIn("pull-requests: write", CI)
        self.assertNotIn("pull-requests: write", INTEG)
        self.assertIn("      pull-requests: read\n", job_block(INTEG, "candidate"))
        self.assertIn("      pull-requests: read\n", job_block(INTEG, "approval-bridge"))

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
        # Bridge authorization is evaluated in `ci.yml` `scope` (only after the
        # same-run `approval-bridge` job completed with `success` on the latest
        # non-cancelled `ci-integ.yml` run). In `ci-integ.yml` `candidate`, bridge
        # waits run inside the same run via `needs_approval_wait=true`.
        common_cases = (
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
        ci_bridge_cases = (
            ("bridge_approved_same_sha", sha1, "org/repo", [], [], [make_integ_run()], {8101: [make_approval()]}, cancelled_bridge_jobs, 9301, "2026-12-26T17:19:00Z", False, None, 0, "true", "true"),
            ("bridge_without_bridge_job_rejected", sha1, "org/repo", [], [], [make_integ_run()], {8101: [make_approval()]}, {8101: []}, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_still_waiting", sha1, "org/repo", [], [], [make_integ_run(status="in_progress", conclusion=None)], {8101: [make_approval()]}, {8101: [{"name": "Await local approval (transition bridge)", "status": "waiting", "conclusion": None, "started_at": None}]}, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_in_progress_rejected", sha1, "org/repo", [], [], [make_integ_run(status="in_progress", conclusion=None)], {8101: [make_approval()]}, {8101: [{"name": "Await local approval (transition bridge)", "status": "in_progress", "conclusion": None, "started_at": "2026-12-26T17:17:00Z"}]}, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_completed_success_after_current_created_allowed", sha1, "org/repo", [], [], [make_integ_run(status="in_progress", conclusion=None)], {8101: [make_approval()]}, {8101: [{"name": "Await local approval (transition bridge)", "status": "completed", "conclusion": "success", "started_at": "2026-12-26T17:17:00Z"}]}, 9301, "2026-12-26T17:15:00Z", False, None, 0, "true", "true"),
            ("bridge_in_progress_with_failed_bridge_job", sha1, "org/repo", [], [], [make_integ_run(status="in_progress", conclusion=None)], {8101: [make_approval()]}, {8101: [{"name": "Await local approval (transition bridge)", "status": "completed", "conclusion": "failure", "started_at": "2026-12-26T17:17:00Z"}]}, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_cancelled_run_rejected", sha1, "org/repo", [], [], [make_integ_run(status="completed", conclusion="cancelled")], {8101: [make_approval()]}, cancelled_bridge_jobs, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_superseded_by_newer_integ_rejected", sha1, "org/repo", [], [], [make_integ_run(rid=8101), make_integ_run(rid=8102, status="waiting", conclusion=None)], {8101: [make_approval()]}, {8101: cancelled_bridge_jobs[8101], 8102: [{"name": "Await local approval (transition bridge)", "status": "waiting", "conclusion": None}]}, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_failed_run_rejected", sha1, "org/repo", [], [], [make_integ_run(status="completed", conclusion="failure")], {8101: [make_approval()]}, cancelled_bridge_jobs, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_wrong_pr", sha1, "org/repo", [], [], [make_integ_run(pr=9999)], {8101: [make_approval()]}, cancelled_bridge_jobs, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_sha1_head_sha2_race", sha2, "org/repo", [], [], [make_integ_run(sha=sha1)], {8101: [make_approval()]}, cancelled_bridge_jobs, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_wrong_workflow", sha1, "org/repo", [], [], [make_integ_run(path=".github/workflows/other.yml", name="Other")], {8101: [make_approval()]}, cancelled_bridge_jobs, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_wrong_environment", sha1, "org/repo", [], [], [make_integ_run()], {8101: [make_approval(env_name="other-env")]}, cancelled_bridge_jobs, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_rejected", sha1, "org/repo", [], [], [make_integ_run()], {8101: [make_approval(state="rejected")]}, cancelled_bridge_jobs, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_wrong_comment_rejected", sha1, "org/repo", [], [], [make_integ_run()], {8101: [make_approval(comment="Released by the GitHub bus for OTHER-TASK")]}, cancelled_bridge_jobs, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_fork_rejected", sha1, "fork/repo", [], [], [make_integ_run()], {8101: [make_approval()]}, cancelled_bridge_jobs, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_blocked_by_changes_req", sha1, "org/repo", approved_then_changes, [], [make_integ_run()], {8101: [make_approval()]}, cancelled_bridge_jobs, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_blocked_by_revoked_attest", sha1, "org/repo", [], revoked_attest_sha1, [make_integ_run()], {8101: [make_approval()]}, cancelled_bridge_jobs, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
            ("bridge_empty_approvals_unapproved", sha1, "org/repo", [], [], [make_integ_run()], {8101: []}, cancelled_bridge_jobs, 9301, "2026-12-26T17:19:00Z", False, None, 0, "false", "false"),
        )
        run_matrix = [("ci.yml", c) for c in (*common_cases, *ci_bridge_cases)] + [("ci-integ.yml", c) for c in common_cases]
        for workflow, case in run_matrix:
            label, head_sha, head_repo, reviews, comments, wf_runs, approvals, r_jobs, r_id, r_created, gh_fail, raw, expect_rc, exp_full, exp_auth = case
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
            "needs.scope.result": "failure",
            "needs.scope.outputs.run_full_ci": "",
            "needs.candidate.result": "failure",
            "needs.candidate.outputs.run_full_ci": "",
            "needs.candidate.outputs.needs_approval_wait": "",
            "needs.approval-bridge.outputs.run_full_ci": "",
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
            "needs.candidate.outputs.needs_approval_wait": "",
            "needs.candidate.outputs.approval_verified": "",
            "needs.approval-bridge.result": "skipped",
            "needs.approval-bridge.outputs.run_full_ci": "",
            "github.event_name": "pull_request",
            "github.event.action": "ready_for_review",
            "github.event.pull_request.draft": "false",
        })
        integ_rendered = re.sub(r"\$\{\{ ([\w.-]+) \}\}", lambda m: integ_vals[m.group(1)], integ_script)
        integ_res = subprocess.run(
            ["bash", "-e", "-c", integ_rendered], capture_output=True, text=True,
            env={**os.environ, "CANDIDATE_FULL_CI": "", "NEEDS_APPROVAL_WAIT": "", "APPROVAL_VERIFIED": "", "BRIDGE_RESULT": "skipped", "BRIDGE_FULL_CI": ""},
        )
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
            # (event_name, action, base_ref, draft, gate_result, run_full_ci, bridge_full_ci, cancelled, expected_enabled)
            ("pull_request", "opened", "dev", True, "success", "false", "", False, True),
            ("pull_request", "opened", "dev", True, "success", "false", "", True, False),
            ("pull_request", "synchronize", "dev", True, "success", "false", "", True, False),
            ("pull_request", "reopened", "dev", True, "success", "false", "", True, False),
            ("pull_request", "opened", "dev", False, "", "", "", True, False),
            ("pull_request", "synchronize", "dev", False, "", "", "", True, False),
            ("pull_request", "reopened", "dev", False, "", "", "", True, False),
            ("pull_request", "opened", "main", True, "", "", "", True, False),
            ("pull_request", "ready_for_review", "dev", False, "success", "false", "", False, True),
            ("pull_request", "ready_for_review", "dev", False, "success", "false", "", True, False),
            ("pull_request", "ready_for_review", "dev", False, "failure", "", "", True, True),
            ("pull_request", "ready_for_review", "dev", False, "cancelled", "", "", True, True),
            ("pull_request", "ready_for_review", "dev", False, "success", "", "", True, True),
            ("pull_request", "ready_for_review", "dev", False, "success", "true", "", True, True),
            ("pull_request", "ready_for_review", "dev", False, "success", "false", "true", True, True if label == "ci-integ" else False),
            ("pull_request", "synchronize", "dev", False, "success", "false", "true", True, True if label == "ci-integ" else False),
            ("pull_request", "synchronize", "main", False, "success", "false", "", True, True),
            ("pull_request", "ready_for_review", "main", False, "success", "false", "", True, True),
            ("push", "", "main", None, "success", "false", "", True, True),
            ("workflow_dispatch", "", "dev", None, "success", "false", "", True, True),
        )
        for ev_name, action, b_ref, draft, gate_res, run_full, bridge_full, cancelled, expected in cases:
            with self.subTest(
                job=label, event=ev_name, action=action, base=b_ref, draft=draft,
                gate_res=gate_res, run_full=run_full, bridge_full=bridge_full, cancelled=cancelled,
            ):
                ctx = {
                    "github.event_name": ev_name,
                    "github.event.action": action,
                    "github.base_ref": b_ref,
                    "github.event.pull_request.draft": draft,
                    "needs.scope.result": gate_res,
                    "needs.scope.outputs.run_full_ci": run_full,
                    "needs.candidate.result": gate_res,
                    "needs.candidate.outputs.run_full_ci": run_full,
                    "needs.approval-bridge.outputs.run_full_ci": bridge_full,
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
                "needs.candidate.outputs.needs_approval_wait": "false",
                "needs.candidate.outputs.approval_verified": "true",
                "needs.approval-bridge.result": "skipped",
                "needs.approval-bridge.outputs.run_full_ci": "",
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
                result = subprocess.run(
                    ["bash", "-e", "-c", rendered], capture_output=True, text=True,
                    env={
                        **os.environ,
                        "CANDIDATE_FULL_CI": "true",
                        "NEEDS_APPROVAL_WAIT": "false",
                        "APPROVAL_VERIFIED": "true",
                        "BRIDGE_RESULT": "skipped",
                        "BRIDGE_FULL_CI": "",
                    },
                )
                self.assertEqual(result.returncode == 0, failed is None, result.stdout + result.stderr)

    def test_required_aggregates_fail_closed_when_full_ci_skipped_on_non_draft(self) -> None:
        integ_block = job_block(INTEG, "ci-integ")
        self._assert_required_job_if_matrix(integ_block, "ci-integ")
        integ_script = step_block(integ_block, "Aggregate").split("        run: |\n", 1)[1]
        for event, action, draft, run_full_ci, needs_wait, approval_verified, bridge_result, bridge_full, should_pass in (
            ("pull_request", "opened", "true", "false", "false", "false", "skipped", "", True),
            ("pull_request", "opened", "false", "false", "false", "false", "skipped", "", True),
            ("pull_request", "synchronize", "false", "false", "false", "false", "skipped", "", True),
            ("pull_request", "reopened", "false", "false", "false", "false", "skipped", "", True),
            ("pull_request", "ready_for_review", "false", "false", "false", "false", "skipped", "", True),
            ("pull_request", "ready_for_review", "false", "false", "true", "false", "failure", "", False),
            ("pull_request", "ready_for_review", "false", "false", "true", "false", "cancelled", "", False),
            ("pull_request", "ready_for_review", "false", "false", "true", "false", "skipped", "", False),
            ("pull_request", "synchronize", "false", "false", "true", "false", "failure", "", False),
            ("pull_request", "ready_for_review", "false", "false", "true", "false", "success", "true", True),
            ("pull_request", "synchronize", "false", "false", "true", "false", "success", "true", True),
            ("pull_request", "ready_for_review", "false", "false", "false", "true", "skipped", "", False),
            ("push", "", "", "false", "false", "not_applicable", "skipped", "", False),
            ("workflow_dispatch", "", "", "false", "false", "not_applicable", "skipped", "", False),
            ("pull_request", "ready_for_review", "false", "", "false", "false", "skipped", "", False),
        ):
            values = {key: "success" for key in re.findall(r"\$\{\{ ([\w.-]+) \}\}", integ_script)}
            values.update({
                "needs.candidate.outputs.run_full_ci": run_full_ci,
                "needs.candidate.outputs.needs_approval_wait": needs_wait,
                "needs.candidate.outputs.approval_verified": approval_verified,
                "needs.approval-bridge.result": bridge_result,
                "needs.approval-bridge.outputs.run_full_ci": bridge_full,
                "needs.changes.outputs.product": "true",
                "needs.changes.outputs.orchestrator": "false",
                "needs.changes.outputs.scope": "product",
                "github.event_name": event,
                "github.event.action": action,
                "github.event.pull_request.draft": draft,
            })
            rendered = re.sub(r"\$\{\{ ([\w.-]+) \}\}", lambda m: values[m.group(1)], integ_script)
            env = {
                **os.environ,
                "CANDIDATE_FULL_CI": run_full_ci,
                "NEEDS_APPROVAL_WAIT": needs_wait,
                "APPROVAL_VERIFIED": approval_verified,
                "BRIDGE_RESULT": bridge_result,
                "BRIDGE_FULL_CI": bridge_full,
            }
            with self.subTest(workflow="ci-integ", event=event, action=action, draft=draft,
                              run_full_ci=run_full_ci, needs_wait=needs_wait, bridge_result=bridge_result):
                result = subprocess.run(["bash", "-e", "-c", rendered], capture_output=True, text=True, env=env)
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
        for event, action, base_ref, draft, cand_res, run_full_ci, needs_wait, bridge_full, expected in (
            ("pull_request", "opened", "dev", True, "success", "false", "false", "", "ci-integ (draft checkpoint)"),
            ("pull_request", "opened", "dev", False, "success", "false", "false", "", "ci-integ (draft checkpoint)"),
            ("pull_request", "synchronize", "dev", False, "success", "false", "false", "", "ci-integ (draft checkpoint)"),
            ("pull_request", "synchronize", "dev", False, "success", "false", "true", "", "ci-integ (draft checkpoint)"),
            ("pull_request", "synchronize", "dev", False, "success", "false", "true", "true", "ci-integ"),
            ("pull_request", "reopened", "dev", False, "success", "false", "false", "", "ci-integ (draft checkpoint)"),
            ("pull_request", "ready_for_review", "dev", False, "success", "false", "false", "", "ci-integ (draft checkpoint)"),
            ("pull_request", "ready_for_review", "dev", False, "success", "false", "true", "", "ci-integ (draft checkpoint)"),
            ("pull_request", "ready_for_review", "dev", False, "success", "false", "true", "true", "ci-integ"),
            ("pull_request", "ready_for_review", "dev", False, "success", "true", "false", "", "ci-integ"),
            ("pull_request", "ready_for_review", "dev", False, "failure", "false", "true", "", "ci-integ"),
            ("pull_request", "ready_for_review", "dev", False, "cancelled", "false", "true", "", "ci-integ"),
            ("pull_request", "synchronize", "main", False, "success", "false", "false", "", "ci-integ"),
            ("pull_request", "ready_for_review", "main", False, "success", "false", "false", "", "ci-integ"),
            ("push", "", "", None, "success", "false", "false", "", "ci-integ"),
            ("push", "", "", None, "success", "true", "false", "", "ci-integ"),
            ("workflow_dispatch", "", "", None, "success", "false", "false", "", "ci-integ"),
            ("workflow_dispatch", "", "", None, "success", "true", "false", "", "ci-integ"),
        ):
            ctx = {
                "github.event_name": event,
                "github.event.action": action,
                "github.base_ref": base_ref,
                "github.event.pull_request.draft": draft,
                "needs.candidate.result": cand_res,
                "needs.candidate.outputs.run_full_ci": run_full_ci,
                "needs.candidate.outputs.needs_approval_wait": needs_wait,
                "needs.approval-bridge.outputs.run_full_ci": bridge_full,
            }
            with self.subTest(
                event=event, action=action, base=base_ref, draft=draft,
                cand_res=cand_res, run_full_ci=run_full_ci, needs_wait=needs_wait, bridge_full=bridge_full,
            ):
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
                "needs.candidate.result": "cancelled",
                "needs.candidate.outputs.run_full_ci": "",
                "needs.candidate.outputs.needs_approval_wait": "",
                "needs.approval-bridge.outputs.run_full_ci": "",
            }
            with self.subTest(empty_gate=True, event=event, action=action, base=base_ref, draft=draft):
                self.assertEqual(expression(name, ctx), expected)

        # Non-cancelled bridge failure with candidate success & run_full_ci=false still
        # executes Aggregate (`!cancelled()`) and exits 1 (required name 'ci-integ' absent).
        integ_blk = job_block(INTEG, "ci-integ")
        fail_ctx = {
            "github.event_name": "pull_request",
            "github.event.action": "ready_for_review",
            "github.base_ref": "dev",
            "github.event.pull_request.draft": False,
            "needs.candidate.result": "success",
            "needs.candidate.outputs.run_full_ci": "false",
            "needs.candidate.outputs.needs_approval_wait": "true",
            "needs.approval-bridge.outputs.run_full_ci": "",
            "cancelled()": False,
        }
        self.assertTrue(enabled(integ_blk, 4, fail_ctx))
        self.assertEqual(expression(name, fail_ctx), "ci-integ (draft checkpoint)")
        agg_script = step_block(integ_blk, "Aggregate").split("        run: |\n", 1)[1]
        vals = {key: "skipped" for key in re.findall(r"\$\{\{ ([\w.-]+) \}\}", agg_script)}
        vals.update({
            "needs.candidate.result": "success",
            "needs.candidate.outputs.run_full_ci": "false",
            "needs.candidate.outputs.needs_approval_wait": "true",
            "needs.candidate.outputs.approval_verified": "false",
            "needs.approval-bridge.result": "failure",
            "needs.approval-bridge.outputs.run_full_ci": "",
            "github.event_name": "pull_request",
            "github.event.action": "ready_for_review",
            "github.event.pull_request.draft": "false",
        })
        rendered = re.sub(r"\$\{\{ ([\w.-]+) \}\}", lambda m: vals[m.group(1)], agg_script)
        res = subprocess.run(
            ["bash", "-e", "-c", rendered], capture_output=True, text=True,
            env={
                **os.environ, "CANDIDATE_FULL_CI": "false", "NEEDS_APPROVAL_WAIT": "true",
                "APPROVAL_VERIFIED": "false", "BRIDGE_RESULT": "failure", "BRIDGE_FULL_CI": "",
            },
        )
        self.assertNotEqual(res.returncode, 0, res.stdout + res.stderr)

    def test_ui_e2e_jobs_gate_on_post_approval_full_ci_without_double_wait(self) -> None:
        ui_jobs = re.findall(r"^  (ui-[\w-]+):$", INTEG, re.MULTILINE)
        self.assertEqual(len(ui_jobs), 4)
        self.assertNotIn("environment: ${{ github.event_name == 'pull_request' && 'ui-e2e-after-approval'", INTEG)
        for job in ui_jobs:
            block = job_block(INTEG, job)
            self.assertIn("needs.approval-bridge.result == 'success' && needs.approval-bridge.outputs.run_full_ci == 'true'", block)
            self.assertIn("needs.changes.outputs.e2e == 'true'", block)
            self.assertNotIn(UI_E2E_ENVIRONMENT, block)
            # The required check must not pass while these jobs are waiting.
            self.assertIn(job, job_block(INTEG, "e2e").split("runs-on:", 1)[0])
        self.assertIn("e2e", job_block(INTEG, "ci-integ").split("runs-on:", 1)[0])

    def test_required_names_and_environment_distinct_suites_remain(self) -> None:
        for job, (required_name, draft_name) in REQUIRED_CHECK_SPECS.items():
            expr = scalar(job_block(CI, job), "name", 4)
            for event, action, base_ref, draft, scope_res, run_full_ci, expected in (
                ("pull_request", "opened", "dev", True, "success", "false", draft_name),
                ("pull_request", "opened", "dev", False, "success", "false", draft_name),
                ("pull_request", "synchronize", "dev", False, "success", "false", draft_name),
                ("pull_request", "reopened", "dev", False, "success", "false", draft_name),
                ("pull_request", "ready_for_review", "dev", False, "success", "false", draft_name),
                ("pull_request", "ready_for_review", "dev", False, "failure", "false", required_name),
                ("pull_request", "ready_for_review", "dev", False, "cancelled", "false", required_name),
                ("pull_request", "ready_for_review", "dev", False, "success", "true", required_name),
                ("pull_request", "opened", "main", False, "success", "true", required_name),
                ("pull_request", "opened", "main", False, "success", "false", required_name),
                ("pull_request", "reopened", "main", False, "success", "true", required_name),
                ("pull_request", "synchronize", "main", False, "success", "true", required_name),
                ("pull_request", "ready_for_review", "main", False, "success", "true", required_name),
                ("push", "", "main", None, "success", "false", required_name),
                ("push", "", "main", None, "success", "true", required_name),
                ("workflow_dispatch", "", "dev", None, "success", "false", required_name),
                ("workflow_dispatch", "", "dev", None, "success", "true", required_name),
            ):
                ctx = {
                    "github.event_name": event,
                    "github.event.action": action,
                    "github.base_ref": base_ref,
                    "github.event.pull_request.draft": draft,
                    "needs.scope.result": scope_res,
                    "needs.scope.outputs.run_full_ci": run_full_ci,
                }
                with self.subTest(job=job, event=event, action=action, base=base_ref, draft=draft, scope_res=scope_res, run_full_ci=run_full_ci):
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
                    "needs.scope.result": "cancelled",
                    "needs.scope.outputs.run_full_ci": "",
                }
                with self.subTest(job=job, empty_gate=True, event=event, action=action, base=base_ref, draft=draft):
                    self.assertEqual(expression(expr, ctx), expected)
        for workflow, jobs in ((CI, ("product_root_unit", "product_api_unit", "product_smoke_acceptance")),
                               (INTEG, ("unit-image", "unit-shard", "unit", "integration", "iam-negative-matrix", "ci-integ"))):
            for job in jobs:
                self.assertTrue(job_block(workflow, job))

    def test_same_run_approval_bridge_and_ci_recovery_guards(self) -> None:
        self.assertIn("permissions:\n  contents: read\n", INTEG)
        self.assertNotIn("convertPullRequestToDraft", CI)
        self.assertNotIn("convertPullRequestToDraft", INTEG)
        self.assertNotIn("pull-requests: write", CI)
        self.assertNotIn("pull-requests: write", INTEG)

        candidate = job_block(INTEG, "candidate")
        bridge = job_block(INTEG, "approval-bridge")
        for blk in (candidate, bridge):
            self.assertIn("      actions: read\n", blk)
            self.assertIn("      contents: read\n", blk)
            self.assertIn("      pull-requests: read\n", blk)
            self.assertIn("      issues: read\n", blk)
            self.assertNotIn("actions/checkout", blk)
        self.assertIn(f"    environment: {UI_E2E_ENVIRONMENT}\n", bridge)

        bridge_cond = scalar(bridge, "if", 4)
        for event, draft, needs_wait, head_repo, expected in (
            ("pull_request", False, "true", "org/repo", True),
            ("pull_request", False, "false", "org/repo", False),
            ("pull_request", True, "true", "org/repo", False),
            ("pull_request", False, "true", "fork/repo", False),
            ("push", False, "true", "org/repo", False),
            ("workflow_dispatch", False, "true", "org/repo", False),
        ):
            ctx = {
                "github.event_name": event,
                "github.event.pull_request.draft": draft,
                "needs.candidate.outputs.needs_approval_wait": needs_wait,
                "github.event.pull_request.head.repo.full_name": head_repo,
                "github.repository": "org/repo",
            }
            with self.subTest(bridge_if=True, event=event, draft=draft, needs_wait=needs_wait, head_repo=head_repo):
                self.assertEqual(bool(expression(bridge_cond, ctx)), expected)

        verify_step = step_block(bridge, "Verify same-SHA transition approval after environment release")
        run_lines = verify_step.split("        run: |\n", 1)[1].splitlines()
        bridge_script = "\n".join(line[10:] for line in run_lines if not line or line.startswith("          "))

        sha1 = "a" * 40
        sha2 = "b" * 40
        head_ref = "gemini2/task"
        task_id = "TEST-TASK"

        def make_pr(*, state: str = "open", draft: bool = False, base: str = "dev", sha: str = sha1, ref: str = head_ref, head_repo: str = "org/repo", title: str = f"[ReviewBus] {task_id} Sample", body: str = f"<!-- pantheon-bus -->\n- ID: `{task_id}`\n") -> dict[str, object]:
            return {
                "number": 4799, "state": state, "draft": draft, "title": title, "body": body,
                "base": {"ref": base}, "head": {"sha": sha, "ref": ref, "repo": {"full_name": head_repo}},
            }

        def make_run(rid: int, *, wf_path: str = ".github/workflows/ci-integ.yml", wf_name: str = "CI (integration trunk)", sha: str = sha1, ref: str = head_ref, pr: int = 4799, status: str = "in_progress", conclusion: str | None = None, run_attempt: int = 1) -> dict[str, object]:
            return {
                "id": rid, "path": wf_path, "name": wf_name, "event": "pull_request",
                "head_sha": sha, "head_branch": ref, "pull_requests": [{"number": pr}],
                "status": status, "conclusion": conclusion, "run_attempt": run_attempt,
            }

        def make_env_approval(*, state: str = "approved", env_name: str = UI_E2E_ENVIRONMENT, login: str = "ajoe734", comment: str = f"Released by the GitHub bus for {task_id}") -> dict[str, object]:
            return {"state": state, "user": {"login": login}, "comment": comment, "environments": [{"name": env_name}]}

        def exec_bridge(
            *,
            current_run: dict[str, object] | None = None,
            pr_obj: dict[str, object] | None = None,
            reviews: list[dict[str, object]] | None = None,
            comments: list[dict[str, object]] | None = None,
            approvals: list[dict[str, object]] | None = None,
            runs: list[dict[str, object]] | None = None,
            jobs_by_id: dict[int, list[dict[str, object]]] | None = None,
            open_issues: list[dict[str, object]] | None = None,
            run_attempt: int = 1,
        ) -> tuple[subprocess.CompletedProcess[str], dict[str, str]]:
            with tempfile.TemporaryDirectory(prefix="verify-bridge-") as tmp:
                tp = Path(tmp)
                out_file = tp / "gh_out"
                (tp / "cur.json").write_text(json.dumps(current_run or make_run(8101, run_attempt=run_attempt)), encoding="utf-8")
                (tp / "pr.json").write_text(json.dumps(pr_obj or make_pr()), encoding="utf-8")
                (tp / "reviews.json").write_text(json.dumps([reviews or []]), encoding="utf-8")
                (tp / "comments.json").write_text(json.dumps([comments or []]), encoding="utf-8")
                (tp / "approvals.json").write_text(json.dumps([approvals if approvals is not None else [make_env_approval()]]), encoding="utf-8")
                (tp / "runs.json").write_text(json.dumps([{"workflow_runs": runs if runs is not None else [make_run(8101)]}]), encoding="utf-8")
                (tp / "issues.json").write_text(json.dumps([open_issues or []]), encoding="utf-8")
                jdir = tp / "jobs"
                jdir.mkdir()
                for rid, jobs in (jobs_by_id or {}).items():
                    (jdir / f"{rid}.json").write_text(json.dumps([{"jobs": jobs}]), encoding="utf-8")
                gh_bin = tp / "gh"
                gh_bin.write_text(
                    "#!/usr/bin/env bash\n"
                    "if [ \"$1\" = \"api\" ]; then\n"
                    "  case \"$2\" in\n"
                    f"    */pulls/*/reviews*) cat {tp}/reviews.json ;;\n"
                    f"    */pulls/[0-9]*) cat {tp}/pr.json ;;\n"
                    f"    */issues\\?state=open*) cat {tp}/issues.json ;;\n"
                    f"    */issues/*/comments*) cat {tp}/comments.json ;;\n"
                    f"    */actions/runs\\?head_sha=*) cat {tp}/runs.json ;;\n"
                    f"    */actions/runs/*/approvals*) cat {tp}/approvals.json ;;\n"
                    "    */actions/runs/*/jobs*)\n"
                    "      rid=$(echo \"$2\" | sed -E 's#.*/actions/runs/([0-9]+)/jobs.*#\\1#')\n"
                    f"      if [ -f {jdir}/$rid.json ]; then cat {jdir}/$rid.json; else echo '[{{\"jobs\":[]}}]'; fi ;;\n"
                    f"    */actions/runs/[0-9]*) cat {tp}/cur.json ;;\n"
                    "    *) echo '[]' ;;\n"
                    "  esac\n"
                    "  exit 0\n"
                    "fi\n"
                    "exit 9\n",
                    encoding="utf-8",
                )
                gh_bin.chmod(0o755)
                proc = subprocess.run(
                    ["bash", "-e", "-c", bridge_script],
                    capture_output=True, text=True,
                    env={
                        **os.environ,
                        "PATH": f"{tmp}:{os.environ['PATH']}",
                        "GH_TOKEN": "stub",
                        "REPO": "org/repo",
                        "RUN_ID": "8101",
                        "RUN_ATTEMPT": str(run_attempt),
                        "PR_NUMBER": "4799",
                        "EXPECTED_HEAD_SHA": sha1,
                        "EXPECTED_HEAD_REF": head_ref,
                        "GITHUB_OUTPUT": str(out_file),
                    },
                )
                outputs: dict[str, str] = {}
                if out_file.exists():
                    for line in out_file.read_text(encoding="utf-8").splitlines():
                        if "=" in line:
                            k, v = line.split("=", 1)
                            outputs[k] = v
                return proc, outputs

        approved_review = [{
            "id": 1, "state": "APPROVED", "commit_id": sha1,
            "author_association": "OWNER", "submitted_at": "2026-12-26T17:14:00Z",
            "user": {"login": "ajoe734"},
        }]
        changes_req = [{
            "id": 2, "state": "CHANGES_REQUESTED", "commit_id": sha1,
            "author_association": "OWNER", "submitted_at": "2026-12-26T17:15:00Z",
            "user": {"login": "ajoe734"},
        }]
        revoked_comment = [{
            "id": 3, "author_association": "OWNER", "created_at": "2026-12-26T17:15:00Z",
            "body": f"<!-- pantheon-full-ci-revoked pr=4799 sha={sha1} -->",
        }]
        open_ops_issue = [{"title": f"[OpsBus] {task_id}: CI failed", "body": "<!-- pantheon-bus -->"}]
        open_ops_body_issue = [{"title": "Followup", "body": f"<!-- pantheon-bus -->\n- ID: `{task_id}`\n"}]
        open_ops_pr_ignored = [{"title": f"[OpsBus] {task_id}", "pull_request": {"url": "x"}}]

        bridge_cases = (
            ("happy_implicit_bus_release", {}, True),
            ("happy_closed_ops_issue_absent_and_pr_ignored", {"open_issues": open_ops_pr_ignored}, True),
            ("happy_explicit_review_even_with_ops_issue", {"reviews": approved_review, "open_issues": open_ops_issue, "approvals": [make_env_approval(comment="manual")]}, True),
            ("reject_missing_env_approval", {"approvals": []}, False),
            ("reject_wrong_env_name", {"approvals": [make_env_approval(env_name="other")]}, False),
            ("reject_wrong_task_comment", {"approvals": [make_env_approval(comment="Released by the GitHub bus for OTHER-TASK")]}, False),
            ("reject_arbitrary_comment_without_review", {"approvals": [make_env_approval(comment="looks good")]}, False),
            ("reject_non_reviewbus_title", {"pr_obj": make_pr(title="Regular PR")}, False),
            ("reject_mismatched_title_body_task_id", {"pr_obj": make_pr(body="<!-- pantheon-bus -->\n- ID: `OTHER-TASK`\n")}, False),
            ("reject_pr_closed", {"pr_obj": make_pr(state="closed")}, False),
            ("reject_pr_draft", {"pr_obj": make_pr(draft=True)}, False),
            ("reject_pr_retargeted_main", {"pr_obj": make_pr(base="main")}, False),
            ("reject_pr_head_moved", {"pr_obj": make_pr(sha=sha2)}, False),
            ("reject_pr_head_ref_changed", {"pr_obj": make_pr(ref="other/branch")}, False),
            ("reject_pr_fork", {"pr_obj": make_pr(head_repo="fork/repo")}, False),
            ("reject_changes_requested", {"reviews": changes_req}, False),
            ("reject_revoked_marker", {"comments": revoked_comment}, False),
            ("reject_superseded_newer_integ", {"runs": [make_run(8101), make_run(8102)]}, False),
            ("reject_ci_recovery_current_attempt_2", {"run_attempt": 2}, False),
            ("reject_ci_recovery_other_run_attempt_2", {"runs": [make_run(8101), make_run(8090, wf_path=".github/workflows/ci.yml", wf_name="CI", run_attempt=2)]}, False),
            ("reject_ci_recovery_failed_run", {"runs": [make_run(8101), make_run(8090, wf_path=".github/workflows/ci.yml", wf_name="CI", status="completed", conclusion="failure")]}, False),
            ("reject_ci_recovery_timed_out_run", {"runs": [make_run(8101), make_run(8090, status="completed", conclusion="timed_out")]}, False),
            ("reject_ci_recovery_failed_job", {"runs": [make_run(8101), make_run(8090, wf_path=".github/workflows/ci.yml", wf_name="CI", status="completed", conclusion="cancelled")], "jobs_by_id": {8090: [{"name": "Commit trailers", "status": "completed", "conclusion": "failure"}]}}, False),
            ("reject_ci_recovery_open_ops_issue_title", {"open_issues": open_ops_issue}, False),
            ("reject_ci_recovery_open_ops_issue_body", {"open_issues": open_ops_body_issue}, False),
        )
        for label, kwargs, should_pass in bridge_cases:
            with self.subTest(verify_bridge=label):
                proc, out = exec_bridge(**kwargs)
                if should_pass:
                    self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                    self.assertEqual(out.get("run_full_ci"), "true")
                    self.assertEqual(out.get("approval_verified"), "true")
                else:
                    self.assertNotEqual(proc.returncode, 0, f"expected fail for {label}: {proc.stdout}")
                    self.assertEqual(out.get("run_full_ci"), None)

        # Verify ci.yml scope bridge_approved enforces the exact same CI-recovery
        # guards on both synchronize and ready_for_review, while allowing a clean
        # Attempt-2 rerun after Attempt 1 was cancelled with zero failed jobs.
        succeeded_bridge_jobs = {8101: [{"name": "Await local approval (transition bridge)", "status": "completed", "conclusion": "success"}]}
        ci_bridge_base_run = make_run(8101, status="in_progress", conclusion=None)
        ci_recovery_cases = (
            ("sync_attempt1_happy", "synchronize", 1, [ci_bridge_base_run], succeeded_bridge_jobs, [], None, [], "true"),
            ("sync_attempt2_clean_att1_cancelled_happy", "synchronize", 2, [ci_bridge_base_run], succeeded_bridge_jobs, [], {"id": 9301, "conclusion": "cancelled"}, [{"name": "Commit trailers (draft fast check)", "conclusion": "cancelled"}], "true"),
            ("sync_attempt2_failed_att1_rejected", "synchronize", 2, [ci_bridge_base_run], succeeded_bridge_jobs, [], {"id": 9301, "conclusion": "failure"}, [], "false"),
            ("sync_attempt2_failed_att1_job_rejected", "synchronize", 2, [ci_bridge_base_run], succeeded_bridge_jobs, [], {"id": 9301, "conclusion": "cancelled"}, [{"name": "Canonical consistency", "conclusion": "failure"}], "false"),
            ("sync_attempt3_rejected", "synchronize", 3, [ci_bridge_base_run], succeeded_bridge_jobs, [], {"id": 9301, "conclusion": "cancelled"}, [], "false"),
            ("sync_other_run_failed_rejected", "synchronize", 1, [ci_bridge_base_run, make_run(8090, status="completed", conclusion="failure")], succeeded_bridge_jobs, [], None, [], "false"),
            ("sync_other_run_failed_job_rejected", "synchronize", 1, [ci_bridge_base_run, make_run(8090, status="completed", conclusion="cancelled")], {**succeeded_bridge_jobs, 8090: [{"name": "lint", "conclusion": "failure"}]}, [], None, [], "false"),
            ("sync_open_ops_issue_rejected", "synchronize", 1, [ci_bridge_base_run], succeeded_bridge_jobs, open_ops_issue, None, [], "false"),
            ("ready_open_ops_issue_rejected", "ready_for_review", 1, [ci_bridge_base_run], succeeded_bridge_jobs, open_ops_issue, None, [], "false"),
        )
        for label, action, attempt, wf_runs, r_jobs, issues, att1, att1_jobs, exp in ci_recovery_cases:
            with self.subTest(ci_bridge_recovery=label):
                out = run_workflow_gate(
                    "ci.yml", event_name="pull_request", event_action=action, base_ref="dev",
                    pr_draft=False, pr_number=4799, head_sha=sha1, head_ref=head_ref, head_repo="org/repo",
                    repo="org/repo", workflow_runs=wf_runs, run_approvals={8101: [make_env_approval()]},
                    run_jobs=r_jobs, open_issues=issues, run_id=9301, run_attempt=attempt,
                    run_attempt_1=att1, run_attempt_1_jobs=att1_jobs,
                    run_created_at="2026-12-26T17:19:00Z",
                )
                self.assertEqual(out.get("run_full_ci"), exp, (label, out))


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
        self.assertIn('or "61"', ci_py.group(1))
        self.assertIn('or "5.0"', ci_py.group(1))
        self.assertIn('or "300.0"', ci_py.group(1))
        self.assertIn("is_gate_not_started", ci_py.group(1))
        self.assertIn("GATE_WAIT_SECONDS", ci_py.group(1))

        ci_cond = scalar(ci_sync, "if", 4)
        for event, action, draft, base, head_repo, run_full, exp in (
            ("pull_request", "ready_for_review", False, "dev", "org/repo", "true", True),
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
                "github.repository": "org/repo", "needs.scope.outputs.run_full_ci": run_full,
            }
            self.assertEqual(bool(expression(ci_cond, ctx)), exp, ("ci", event, action, draft, base, head_repo, run_full))

        self.assertIn("needs: [candidate, approval-bridge]", integ_sync)
        integ_cond = scalar(integ_sync, "if", 4)
        for event, action, draft, base, head_repo, cand_full, br_res, br_full, exp in (
            ("pull_request", "ready_for_review", False, "dev", "org/repo", "true", "skipped", "", True),
            ("pull_request", "ready_for_review", False, "dev", "org/repo", "false", "success", "true", True),
            ("pull_request", "synchronize", False, "dev", "org/repo", "false", "success", "true", True),
            ("pull_request", "synchronize", False, "dev", "org/repo", "false", "failure", "", False),
            ("pull_request", "synchronize", False, "dev", "org/repo", "false", "skipped", "", False),
            ("pull_request", "ready_for_review", False, "dev", "org/repo", "false", "failure", "", False),
            ("pull_request", "ready_for_review", True, "dev", "org/repo", "true", "skipped", "", False),
            ("pull_request", "ready_for_review", False, "main", "org/repo", "true", "skipped", "", False),
            ("pull_request", "ready_for_review", False, "dev", "fork/repo", "true", "skipped", "", False),
        ):
            ctx = {
                "failure()": False, "cancelled()": False,
                "github.event_name": event, "github.event.action": action,
                "github.event.pull_request.draft": draft, "github.base_ref": base,
                "github.event.pull_request.head.repo.full_name": head_repo,
                "github.repository": "org/repo",
                "needs.candidate.result": "success",
                "needs.candidate.outputs.run_full_ci": cand_full,
                "needs.approval-bridge.result": br_res,
                "needs.approval-bridge.outputs.run_full_ci": br_full,
            }
            self.assertEqual(bool(expression(integ_cond, ctx)), exp, ("integ", event, action, cand_full, br_res, br_full))

        step = step_block(ci_sync, "Rerun draft-only sibling workflow once if asymmetric ready_for_review occurred")
        run_lines = step.split("        run: |\n", 1)[1].splitlines()
        script = "\n".join(line[10:] for line in run_lines if not line or line.startswith("          "))

        def exec_sync(
            current_wf: str,
            runs: list[dict[str, object]],
            jobs_by_id: dict[int, list[dict[str, object]]],
            *,
            jobs_seq_by_id: dict[int, list[list[dict[str, object]]]] | None = None,
            view_seq: list[str] | None = None,
            run_seq: list[dict[str, object]] | None = None,
            cancel_rc: int = 0,
            rerun_rc: int = 0,
            gate_poll_attempts: int = 3,
        ) -> tuple[subprocess.CompletedProcess[str], str]:
            with tempfile.TemporaryDirectory(prefix="sync-sib-") as tmp:
                tp = Path(tmp)
                log_path = tp / "gh.log"
                (tp / "runs.json").write_text(json.dumps([{"workflow_runs": runs}]), encoding="utf-8")
                jdir = tp / "jobs"
                jdir.mkdir()
                for rid, jobs in jobs_by_id.items():
                    (jdir / f"{rid}.json").write_text(json.dumps([{"jobs": jobs}]), encoding="utf-8")
                for rid, jseq in (jobs_seq_by_id or {}).items():
                    for idx, jobs in enumerate(jseq):
                        (jdir / f"{rid}_s{idx}.json").write_text(json.dumps([{"jobs": jobs}]), encoding="utf-8")
                    (jdir / f"{rid}.len").write_text(str(len(jseq)), encoding="utf-8")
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
                    f"  if [ -f {jdir}/$rid.len ]; then\n"
                    f"    n=$(cat {jdir}/$rid.n 2>/dev/null || echo 0); echo $((n+1)) > {jdir}/$rid.n\n"
                    f"    max=$(cat {jdir}/$rid.len)\n"
                    f"    idx=$n; if [ \"$idx\" -ge \"$max\" ]; then idx=$((max-1)); fi\n"
                    f"    cat {jdir}/${{rid}}_s${{idx}}.json; exit 0\n"
                    f"  fi\n"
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
                    "SIBLING_RECONCILE_GATE_POLL_ATTEMPTS": str(gate_poll_attempts),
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

        with self.subTest(case="queued_sibling_attempt1_skips_rerun"):
            ci_queued = {**ci_draft_run, "status": "queued", "conclusion": None}
            proc, log = exec_sync(".github/workflows/ci-integ.yml", [ci_queued], {9301: []})
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(log.count("/cancel"), 0, log)
            self.assertEqual(log.count("/rerun"), 0, log)

        with self.subTest(case="docs_only_integ_dependency_security_never_cancelled"):
            integ_docs = {**integ_wait_run, "status": "in_progress", "conclusion": None}
            proc, log = exec_sync(
                ".github/workflows/ci.yml", [integ_docs],
                {9302: [
                    {"name": "candidate", "status": "completed", "conclusion": "success"},
                    {"name": "Await local approval (transition bridge)", "status": "completed", "conclusion": "success"},
                    {"name": "dependency-security", "status": "queued", "conclusion": None},
                ]},
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(log.count("/cancel"), 0, log)
            self.assertEqual(log.count("/rerun"), 0, log)

        with self.subTest(case="succeeded_bridge_without_full_job_yet_never_cancelled"):
            integ_br_done = {**integ_wait_run, "status": "in_progress", "conclusion": None}
            proc, log = exec_sync(
                ".github/workflows/ci.yml", [integ_br_done],
                {9302: [
                    {"name": "candidate", "status": "completed", "conclusion": "success"},
                    {"name": "Await local approval (transition bridge)", "status": "completed", "conclusion": "success"},
                ]},
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(log.count("/cancel"), 0, log)
            self.assertEqual(log.count("/rerun"), 0, log)

        # Gate queued vs slow in_progress matrix for BOTH directions (ci-integ->ci, ci->ci-integ).
        for current_wf, sib_id, sib_name, sib_path, gate_name, other_job, draft_job, full_job in (
            (
                ".github/workflows/ci-integ.yml", 9101, "CI", ".github/workflows/ci.yml",
                "Change scope", "Spec source archive", "Smoke acceptance (draft fast check)", "Smoke acceptance",
            ),
            (
                ".github/workflows/ci.yml", 9102, "CI (integration trunk)", ".github/workflows/ci-integ.yml",
                "candidate", "Repo classification", "ci-integ (draft checkpoint)", "ci-integ",
            ),
        ):
            sib_inprog = {
                "id": sib_id, "name": sib_name, "path": sib_path, "event": "pull_request",
                "head_sha": head_sha, "pull_requests": [{"number": 4799}],
                "status": "in_progress", "conclusion": None, "run_attempt": 1,
            }
            with self.subTest(case="in_progress_run_with_queued_gate_skips", current_wf=current_wf):
                proc, log = exec_sync(
                    current_wf, [sib_inprog],
                    {sib_id: [
                        {"name": gate_name, "status": "queued", "conclusion": None},
                        {"name": other_job, "status": "completed", "conclusion": "success"},
                    ]},
                )
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertIn("has not started yet", proc.stdout)
                self.assertEqual(log.count("/cancel"), 0, log)
                self.assertEqual(log.count("/rerun"), 0, log)

            with self.subTest(case="slow_gate_turns_draft_cancels_and_reruns_once", current_wf=current_wf):
                inprog_jobs = [
                    {"name": gate_name, "status": "in_progress", "conclusion": None},
                    {"name": other_job, "status": "completed", "conclusion": "success"},
                ]
                draft_jobs = [
                    {"name": gate_name, "status": "completed", "conclusion": "success"},
                    {"name": draft_job, "status": "queued", "conclusion": None},
                ]
                proc, log = exec_sync(
                    current_wf, [sib_inprog], {},
                    jobs_seq_by_id={sib_id: [inprog_jobs, inprog_jobs, inprog_jobs, draft_jobs]},
                    run_seq=[
                        {"id": sib_id, "status": "in_progress", "run_attempt": 1},
                        {"id": sib_id, "status": "in_progress", "run_attempt": 1},
                        {"id": sib_id, "status": "in_progress", "run_attempt": 1},
                        {"id": sib_id, "status": "completed", "conclusion": "cancelled", "run_attempt": 1},
                    ],
                    gate_poll_attempts=5,
                )
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertEqual(log.count(f"runs/{sib_id}/cancel"), 1, log)
                self.assertEqual(log.count(f"runs/{sib_id}/rerun"), 1, log)

            with self.subTest(case="slow_gate_turns_full_skips_without_rerun", current_wf=current_wf):
                inprog_jobs = [
                    {"name": gate_name, "status": "in_progress", "conclusion": None},
                    {"name": other_job, "status": "completed", "conclusion": "success"},
                ]
                full_jobs = [
                    {"name": gate_name, "status": "completed", "conclusion": "success"},
                    {"name": full_job, "status": "queued", "conclusion": None},
                ]
                proc, log = exec_sync(
                    current_wf, [sib_inprog], {},
                    jobs_seq_by_id={sib_id: [inprog_jobs, inprog_jobs, full_jobs]},
                    run_seq=[{"id": sib_id, "status": "in_progress", "run_attempt": 1}],
                    gate_poll_attempts=5,
                )
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertEqual(log.count("/cancel"), 0, log)
                self.assertEqual(log.count("/rerun"), 0, log)

            with self.subTest(case="slow_gate_reaches_attempt2_mid_wait_skips", current_wf=current_wf):
                inprog_jobs = [{"name": gate_name, "status": "in_progress", "conclusion": None}]
                proc, log = exec_sync(
                    current_wf, [sib_inprog], {sib_id: inprog_jobs},
                    run_seq=[
                        {"id": sib_id, "status": "in_progress", "run_attempt": 1},
                        {"id": sib_id, "status": "in_progress", "run_attempt": 2},
                    ],
                    gate_poll_attempts=5,
                )
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertEqual(log.count("/cancel"), 0, log)
                self.assertEqual(log.count("/rerun"), 0, log)

            with self.subTest(case="slow_gate_exhausted_unclassified_fails_loud", current_wf=current_wf):
                inprog_jobs = [
                    {"name": gate_name, "status": "in_progress", "conclusion": None},
                    {"name": other_job, "status": "completed", "conclusion": "success"},
                ]
                proc, log = exec_sync(
                    current_wf, [sib_inprog], {sib_id: inprog_jobs},
                    run_seq=[{"id": sib_id, "status": "in_progress", "run_attempt": 1}],
                    gate_poll_attempts=4,
                )
                self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
                self.assertIn("::error::", proc.stderr)
                self.assertEqual(log.count("/cancel"), 0, log)
                self.assertEqual(log.count("/rerun"), 0, log)

            with self.subTest(case="slow_gate_exhausted_head_moved_exits_0", current_wf=current_wf):
                inprog_jobs = [{"name": gate_name, "status": "in_progress", "conclusion": None}]
                proc, log = exec_sync(
                    current_wf, [sib_inprog], {sib_id: inprog_jobs},
                    run_seq=[{"id": sib_id, "status": "in_progress", "run_attempt": 1}],
                    view_seq=[f'{{"state":"OPEN","isDraft":false,"headRefOid":"{moved_sha}"}}'],
                    gate_poll_attempts=3,
                )
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertEqual(log.count("/cancel"), 0, log)
                self.assertEqual(log.count("/rerun"), 0, log)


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
