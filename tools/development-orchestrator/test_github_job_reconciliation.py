#!/usr/bin/env python3
"""Isolated unit and multi-round regression tests for github_job_reconciliation.

Fixtures are de-identified replicas of PR #3743 / run 49906392531 / attempt 1 /
job 153807247182 ("Verify Internal Key Exceptions" in workflow "CI").
"""

from __future__ import annotations

import ast
import copy
import sys
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

TOOL_ROOT = Path(__file__).resolve().parent
if str(TOOL_ROOT) not in sys.path:
    sys.path.insert(0, str(TOOL_ROOT))

import github_bus  # noqa: E402
from github_job_reconciliation import reconcile_contradictory_action_checks  # noqa: E402

REPO = "example-org/example-repo"
FOREIGN_REPO = "other-org/other-repo"
BRANCH = "feature/example-response-doc"
FOREIGN_BRANCH = "feature/other-branch"
HEAD_SHA = "d" * 40
FOREIGN_SHA = "e" * 40
PR_NUMBER = 3743
PR_URL = f"https://github.com/{REPO}/pull/{PR_NUMBER}"

CI_WORKFLOW_ID = 259608992
CI_WORKFLOW_NAME = "CI"
CI_RUN_ID = 49906392531
CI_RUN_ATTEMPT = 1
CONTRADICTORY_JOB_ID = 153807247182
CONTRADICTORY_JOB_NAME = "Verify Internal Key Exceptions"
OTHER_CI_JOB_ID = 153807246482
OTHER_CI_JOB_NAME = "Canonical consistency"

INTEG_WORKFLOW_ID = 278133575
INTEG_WORKFLOW_NAME = "CI (integration trunk)"
INTEG_RUN_ID = 49906392582
INTEG_JOB_ID = 153809124327

CREATED_AT = "2026-12-16T21:13:56Z"
UPDATED_AT = "2026-12-16T21:15:03Z"
STARTED_AT = "2026-12-16T21:13:59Z"
COMPLETED_AT = "2026-12-16T21:14:07Z"


def _completed_steps() -> list[dict[str, Any]]:
    return [
        {
            "name": "Set up job",
            "status": "completed",
            "conclusion": "success",
            "number": 1,
            "started_at": "2026-12-16T21:14:00Z",
            "completed_at": "2026-12-16T21:14:01Z",
        },
        {
            "name": "Checkout",
            "status": "completed",
            "conclusion": "success",
            "number": 2,
            "started_at": "2026-12-16T21:14:01Z",
            "completed_at": "2026-12-16T21:14:05Z",
        },
        {
            "name": "Verify policy registry",
            "status": "completed",
            "conclusion": "success",
            "number": 3,
            "started_at": "2026-12-16T21:14:05Z",
            "completed_at": "2026-12-16T21:14:06Z",
        },
        {
            "name": "Post Checkout",
            "status": "completed",
            "conclusion": "success",
            "number": 6,
            "started_at": "2026-12-16T21:14:06Z",
            "completed_at": "2026-12-16T21:14:06Z",
        },
        {
            "name": "Complete job",
            "status": "completed",
            "conclusion": "success",
            "number": 7,
            "started_at": "2026-12-16T21:14:06Z",
            "completed_at": "2026-12-16T21:14:06Z",
        },
    ]


def _make_job_url(repo: str = REPO, run_id: int = CI_RUN_ID, job_id: int = CONTRADICTORY_JOB_ID) -> str:
    return f"https://github.com/{repo}/actions/runs/{run_id}/job/{job_id}"


def _make_run_payload(
    *,
    repo: str = REPO,
    run_id: int = CI_RUN_ID,
    workflow_id: int = CI_WORKFLOW_ID,
    name: str = CI_WORKFLOW_NAME,
    head_branch: str = BRANCH,
    head_sha: str = HEAD_SHA,
    run_attempt: int = CI_RUN_ATTEMPT,
    status: str = "completed",
    conclusion: str | None = "success",
    event: str = "pull_request",
    pr_number: int = PR_NUMBER,
    created_at: str = CREATED_AT,
    updated_at: str = UPDATED_AT,
) -> dict[str, Any]:
    return {
        "id": run_id,
        "name": name,
        "workflow_id": workflow_id,
        "head_branch": head_branch,
        "head_sha": head_sha,
        "run_attempt": run_attempt,
        "status": status,
        "conclusion": conclusion,
        "event": event,
        "url": f"https://api.github.com/repos/{repo}/actions/runs/{run_id}",
        "html_url": f"https://github.com/{repo}/actions/runs/{run_id}",
        "created_at": created_at,
        "updated_at": updated_at,
        "pull_requests": [{"number": pr_number}],
    }


def _make_job_payload(
    *,
    repo: str = REPO,
    job_id: int = CONTRADICTORY_JOB_ID,
    run_id: int = CI_RUN_ID,
    run_attempt: int = CI_RUN_ATTEMPT,
    workflow_name: str = CI_WORKFLOW_NAME,
    name: str = CONTRADICTORY_JOB_NAME,
    head_branch: str = BRANCH,
    head_sha: str = HEAD_SHA,
    status: str = "completed",
    conclusion: str | None = "success",
    started_at: str | None = STARTED_AT,
    completed_at: str | None = COMPLETED_AT,
    steps: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    return {
        "id": job_id,
        "run_id": run_id,
        "run_attempt": run_attempt,
        "workflow_name": workflow_name,
        "name": name,
        "head_branch": head_branch,
        "head_sha": head_sha,
        "url": f"https://api.github.com/repos/{repo}/actions/jobs/{job_id}",
        "run_url": f"https://api.github.com/repos/{repo}/actions/runs/{run_id}",
        "html_url": _make_job_url(repo, run_id, job_id),
        "status": status,
        "conclusion": conclusion,
        "started_at": started_at,
        "completed_at": completed_at,
        "steps": _completed_steps() if steps is None else steps,
    }


def _make_pr_view_payload(
    *,
    check_status: str = "IN_PROGRESS",
    check_conclusion: str | None = "SUCCESS",
    extra_checks: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    checks: list[dict[str, Any]] = [
        {
            "__typename": "CheckRun",
            "name": CONTRADICTORY_JOB_NAME,
            "workflowName": CI_WORKFLOW_NAME,
            "status": check_status,
            "conclusion": check_conclusion,
            "startedAt": STARTED_AT,
            "completedAt": COMPLETED_AT,
            "detailsUrl": _make_job_url(REPO, CI_RUN_ID, CONTRADICTORY_JOB_ID),
        },
        {
            "__typename": "CheckRun",
            "name": OTHER_CI_JOB_NAME,
            "workflowName": CI_WORKFLOW_NAME,
            "status": "COMPLETED",
            "conclusion": "SUCCESS",
            "startedAt": "2026-12-16T21:14:00Z",
            "completedAt": "2026-12-16T21:14:17Z",
            "detailsUrl": _make_job_url(REPO, CI_RUN_ID, OTHER_CI_JOB_ID),
        },
        {
            "__typename": "CheckRun",
            "name": "ci-integ",
            "workflowName": INTEG_WORKFLOW_NAME,
            "status": "COMPLETED",
            "conclusion": "SUCCESS",
            "startedAt": "2026-12-16T21:16:32Z",
            "completedAt": "2026-12-16T21:16:35Z",
            "detailsUrl": _make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID),
        },
    ]
    if extra_checks:
        checks.extend(extra_checks)
    return {
        "url": PR_URL,
        "state": "OPEN",
        "isDraft": False,
        "headRefName": BRANCH,
        "headRefOid": HEAD_SHA,
        "mergeStateStatus": "CLEAN",
        "mergeCommit": None,
        "statusCheckRollup": checks,
    }


def _make_observation(
    *,
    check_status: str = "IN_PROGRESS",
    check_conclusion: str | None = "SUCCESS",
    extra_checks: list[dict[str, Any]] | None = None,
    ci_run: dict[str, Any] | None = None,
    extra_runs: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    obs = _make_pr_view_payload(
        check_status=check_status,
        check_conclusion=check_conclusion,
        extra_checks=extra_checks,
    )
    obs["number"] = PR_NUMBER
    runs = [
        _make_run_payload() if ci_run is None else ci_run,
        _make_run_payload(
            run_id=INTEG_RUN_ID,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:13:57Z",
            updated_at="2026-12-16T21:16:35Z",
        ),
    ]
    if extra_runs:
        runs.extend(extra_runs)
    obs["workflowRuns"] = runs
    return obs


def _make_fake_gh_json(
    *,
    live_run: Any = None,
    job: Any = None,
    attempt_jobs: Any = None,
    attempt_number: int = CI_RUN_ATTEMPT,
    run_id: int = CI_RUN_ID,
    job_id: int = CONTRADICTORY_JOB_ID,
    repo: str = REPO,
    errors: dict[str, Exception] | None = None,
) -> tuple[Any, list[tuple[str, ...]]]:
    calls: list[tuple[str, ...]] = []
    run_path = f"repos/{repo}/actions/runs/{run_id}"
    job_path = f"repos/{repo}/actions/jobs/{job_id}"
    attempt_path = f"repos/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs?per_page=100"

    default_job = _make_job_payload(repo=repo, run_id=run_id, run_attempt=attempt_number, job_id=job_id)
    other_job = _make_job_payload(
        repo=repo,
        job_id=OTHER_CI_JOB_ID,
        run_id=run_id,
        run_attempt=attempt_number,
        name=OTHER_CI_JOB_NAME,
        started_at="2026-12-16T21:14:00Z",
        completed_at="2026-12-16T21:14:17Z",
    )
    resolved_run = _make_run_payload(repo=repo, run_id=run_id, run_attempt=attempt_number) if live_run is None else live_run
    resolved_job = default_job if job is None else job
    resolved_attempt = (
        [{"total_count": 2, "jobs": [copy.deepcopy(resolved_job if isinstance(resolved_job, dict) else default_job), other_job]}]
        if attempt_jobs is None
        else attempt_jobs
    )

    error_map = errors or {}

    def fake(args: list[str]) -> Any:
        calls.append(tuple(args))
        endpoint = args[1]
        if endpoint in error_map:
            raise error_map[endpoint]
        if endpoint == run_path:
            return copy.deepcopy(resolved_run)
        if endpoint == job_path:
            return copy.deepcopy(resolved_job)
        if endpoint == attempt_path:
            return copy.deepcopy(resolved_attempt)
        raise AssertionError(f"Unexpected gh_json call: {args!r}")

    return fake, calls


class GitHubJobReconciliationTests(unittest.TestCase):
    def test_module_does_not_import_github_bus_at_top_level(self) -> None:
        source = (TOOL_ROOT / "github_job_reconciliation.py").read_text(encoding="utf-8")
        tree = ast.parse(source)
        for node in tree.body:
            if isinstance(node, ast.Import):
                self.assertNotIn("github_bus", [alias.name for alias in node.names])
            elif isinstance(node, ast.ImportFrom):
                self.assertNotEqual(node.module, "github_bus")

    # ── Acceptance #1: reproduce native pending bug ────────────────────────

    def test_reproduces_native_candidate_pr_observation_pending_loop(self) -> None:
        pr_view = _make_pr_view_payload()
        runs_payload = [
            {
                "workflow_runs": [
                    _make_run_payload(),
                    _make_run_payload(
                        run_id=INTEG_RUN_ID,
                        workflow_id=INTEG_WORKFLOW_ID,
                        name=INTEG_WORKFLOW_NAME,
                    ),
                ]
            }
        ]

        def fake_bus_gh_json(args: list[str]) -> Any:
            if args[:2] == ["pr", "view"]:
                return copy.deepcopy(pr_view)
            if args[:1] == ["api"] and "actions/runs?head_sha=" in args[1]:
                return copy.deepcopy(runs_payload)
            raise AssertionError(f"Unexpected gh_json call: {args!r}")

        with mock.patch.object(github_bus, "gh_json", side_effect=fake_bus_gh_json):
            for _ in range(3):
                obs = github_bus.candidate_pr_observation(REPO, PR_NUMBER)
                contradictory = [
                    c for c in obs["statusCheckRollup"] if c["name"] == CONTRADICTORY_JOB_NAME
                ]
                self.assertEqual(len(contradictory), 1)
                self.assertEqual(contradictory[0]["status"], "IN_PROGRESS")
                self.assertEqual(contradictory[0]["conclusion"], "SUCCESS")
                self.assertEqual(github_bus.candidate_ci_status(obs), ("running", _make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID)))

    # ── Acceptance #2: authoritative completion & 7-tuple identity ─────────

    def test_reconciles_authoritative_completed_job_with_pagination_and_equivalent_timestamps(self) -> None:
        obs = _make_observation()
        obs["statusCheckRollup"][0]["startedAt"] = "2026-12-16T21:13:59+00:00"
        obs["statusCheckRollup"][0]["completedAt"] = "2026-12-16T21:14:07+00:00"
        raw_snapshot = copy.deepcopy(obs)

        job_payload = _make_job_payload()
        other_job = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:17Z",
        )
        attempt_pages = [
            {"total_count": 2, "jobs": [other_job]},
            {"total_count": 2, "jobs": [copy.deepcopy(job_payload)]},
        ]
        fake_gh, calls = _make_fake_gh_json(job=job_payload, attempt_jobs=attempt_pages)

        before_status, before_url = github_bus.candidate_ci_status(obs)
        before_recovery, _ = github_bus.candidate_ci_recovery_observation_succeeded(obs)
        self.assertEqual(before_status, "running")
        self.assertFalse(before_recovery)

        reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)

        self.assertEqual(obs, raw_snapshot)
        self.assertEqual(len(calls), 3)
        after_status, after_url = github_bus.candidate_ci_status(reconciled)
        after_recovery, recovery_url = github_bus.candidate_ci_recovery_observation_succeeded(reconciled)
        self.assertEqual(after_status, "success")
        self.assertEqual(after_url, before_url)
        self.assertTrue(after_recovery)
        self.assertEqual(recovery_url, _make_job_url(REPO, CI_RUN_ID, OTHER_CI_JOB_ID))
        self.assertEqual(
            reconciled["jobReconciliation"],
            [
                {
                    "run_id": CI_RUN_ID,
                    "run_attempt": CI_RUN_ATTEMPT,
                    "job_id": CONTRADICTORY_JOB_ID,
                    "check_name": CONTRADICTORY_JOB_NAME,
                    "workflow_name": CI_WORKFLOW_NAME,
                    "original_status": "IN_PROGRESS",
                    "reconciled_status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "verified": True,
                    "reason": "authoritative_job_completed",
                }
            ],
        )

    def test_reconciles_contradictory_skipped_check_when_authoritative_completed_skipped(self) -> None:
        obs = _make_observation(check_status="IN_PROGRESS", check_conclusion="SKIPPED")
        skipped_job = _make_job_payload(status="completed", conclusion="skipped")
        fake_gh, _ = _make_fake_gh_json(job=skipped_job)

        self.assertEqual(github_bus.candidate_ci_status(obs)[0], "running")
        reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
        self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "success")
        self.assertTrue(reconciled["jobReconciliation"][0]["verified"])
        self.assertEqual(reconciled["jobReconciliation"][0]["reason"], "authoritative_job_completed")

    def test_rejects_identity_mismatches_across_all_seven_dimensions(self) -> None:
        cases: list[tuple[str, dict[str, Any], str]] = []

        # Wrong repo in detailsUrl
        obs_bad_repo_url = _make_observation()
        obs_bad_repo_url["statusCheckRollup"][0]["detailsUrl"] = _make_job_url(FOREIGN_REPO)
        cases.append(("details_url_repo", {"obs": obs_bad_repo_url}, "identity_mismatch_repo"))

        # Wrong repo in live run html_url
        cases.append(
            (
                "live_run_repo",
                {"live_run": _make_run_payload(repo=FOREIGN_REPO)},
                "identity_mismatch_repo",
            )
        )
        # Wrong repo in job html_url / url / run_url
        job_bad_html = _make_job_payload()
        job_bad_html["html_url"] = _make_job_url(FOREIGN_REPO)
        cases.append(("job_html_url_repo", {"job": job_bad_html}, "identity_mismatch_repo"))

        job_bad_api_url = _make_job_payload()
        job_bad_api_url["url"] = f"https://api.github.com/repos/{FOREIGN_REPO}/actions/jobs/{CONTRADICTORY_JOB_ID}"
        cases.append(("job_api_url_repo", {"job": job_bad_api_url}, "identity_mismatch_repo"))

        job_bad_run_url = _make_job_payload()
        job_bad_run_url["run_url"] = f"https://api.github.com/repos/{FOREIGN_REPO}/actions/runs/{CI_RUN_ID}"
        cases.append(("job_run_url_repo", {"job": job_bad_run_url}, "identity_mismatch_repo"))

        # Wrong repo in attempt job html_url
        good_job = _make_job_payload()
        attempt_bad_repo = _make_job_payload()
        attempt_bad_repo["html_url"] = _make_job_url(FOREIGN_REPO)
        cases.append(
            (
                "attempt_job_repo",
                {"job": good_job, "attempt_jobs": [{"total_count": 1, "jobs": [attempt_bad_repo]}]},
                "identity_mismatch_repo",
            )
        )

        # Wrong SHA in obs_run, live_run, job, attempt_job
        cases.append(
            (
                "obs_run_sha",
                {"obs": _make_observation(ci_run=_make_run_payload(head_sha=FOREIGN_SHA))},
                "identity_mismatch_sha",
            )
        )
        cases.append(
            ("live_run_sha", {"live_run": _make_run_payload(head_sha=FOREIGN_SHA)}, "identity_mismatch_sha")
        )
        cases.append(("job_sha", {"job": _make_job_payload(head_sha=FOREIGN_SHA)}, "identity_mismatch_sha"))
        cases.append(
            (
                "attempt_job_sha",
                {
                    "job": good_job,
                    "attempt_jobs": [{"total_count": 1, "jobs": [_make_job_payload(head_sha=FOREIGN_SHA)]}],
                },
                "identity_mismatch_sha",
            )
        )

        # Wrong branch in obs_run, live_run, job, attempt_job
        cases.append(
            (
                "obs_run_branch",
                {"obs": _make_observation(ci_run=_make_run_payload(head_branch=FOREIGN_BRANCH))},
                "identity_mismatch_branch",
            )
        )
        cases.append(
            (
                "live_run_branch",
                {"live_run": _make_run_payload(head_branch=FOREIGN_BRANCH)},
                "identity_mismatch_branch",
            )
        )
        cases.append(
            ("job_branch", {"job": _make_job_payload(head_branch=FOREIGN_BRANCH)}, "identity_mismatch_branch")
        )
        cases.append(
            (
                "attempt_job_branch",
                {
                    "job": good_job,
                    "attempt_jobs": [{"total_count": 1, "jobs": [_make_job_payload(head_branch=FOREIGN_BRANCH)]}],
                },
                "identity_mismatch_branch",
            )
        )

        # Wrong workflow id / name
        cases.append(
            (
                "live_run_workflow_id",
                {"live_run": _make_run_payload(workflow_id=999999)},
                "identity_mismatch_workflow",
            )
        )
        cases.append(
            (
                "obs_run_workflow_name",
                {"obs": _make_observation(ci_run=_make_run_payload(name="Other CI"))},
                "identity_mismatch_workflow",
            )
        )
        cases.append(
            (
                "job_workflow_name",
                {"job": _make_job_payload(workflow_name="Other CI")},
                "identity_mismatch_workflow",
            )
        )

        # Wrong run_id, run_attempt, job_id, name
        cases.append(("live_run_id", {"live_run": _make_run_payload(run_id=CI_RUN_ID + 1)}, "identity_mismatch_run"))
        cases.append(("job_run_id", {"job": _make_job_payload(run_id=CI_RUN_ID + 1)}, "identity_mismatch_run"))
        cases.append(
            (
                "live_run_attempt",
                {"live_run": _make_run_payload(run_attempt=2)},
                "identity_mismatch_attempt",
            )
        )
        cases.append(("job_attempt", {"job": _make_job_payload(run_attempt=2)}, "identity_mismatch_attempt"))
        cases.append(
            ("job_id", {"job": _make_job_payload(job_id=CONTRADICTORY_JOB_ID + 1)}, "identity_mismatch_job")
        )
        cases.append(("job_name", {"job": _make_job_payload(name="Different check")}, "identity_mismatch_name"))

        for label, cfg, expected_reason in cases:
            with self.subTest(case=label):
                obs = cfg.get("obs", _make_observation())
                fake_gh, _ = _make_fake_gh_json(
                    live_run=cfg.get("live_run"),
                    job=cfg.get("job"),
                    attempt_jobs=cfg.get("attempt_jobs"),
                )
                reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
                self.assertEqual(reconciled["statusCheckRollup"][0]["status"], "IN_PROGRESS")
                diag = reconciled["jobReconciliation"][0]
                self.assertFalse(diag["verified"])
                self.assertEqual(diag["reason"], expected_reason)
                if label == "obs_run_branch":
                    # With a valid same-branch sibling run present, github_bus
                    # drops the foreign-branch run (DEV-FIX-3E3178F52AB28C45);
                    # verify single-run foreign-branch stays "running".
                    single = copy.deepcopy(obs)
                    single["statusCheckRollup"] = [single["statusCheckRollup"][0]]
                    single["workflowRuns"] = [single["workflowRuns"][0]]
                    single_rec = reconcile_contradictory_action_checks(REPO, single, gh_json_fn=fake_gh)
                    self.assertEqual(single_rec["statusCheckRollup"][0]["status"], "IN_PROGRESS")
                    self.assertEqual(single_rec["jobReconciliation"][0]["reason"], "identity_mismatch_branch")
                    self.assertEqual(github_bus.candidate_ci_status(single_rec)[0], "running")
                else:
                    self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "running")

    def test_observation_url_wrong_repo_makes_no_calls_and_stays_unconfirmed(self) -> None:
        obs = _make_observation()
        obs["url"] = f"https://github.com/{FOREIGN_REPO}/pull/{PR_NUMBER}"
        fake_gh, calls = _make_fake_gh_json()
        reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
        self.assertEqual(calls, [])
        self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "running")
        self.assertNotIn("jobReconciliation", reconciled)

    # ── Acceptance #3: query errors, missing data, running, conflicts ──────

    def test_query_errors_stay_unconfirmed_and_offline_propagates(self) -> None:
        run_ep = f"repos/{REPO}/actions/runs/{CI_RUN_ID}"
        job_ep = f"repos/{REPO}/actions/jobs/{CONTRADICTORY_JOB_ID}"
        attempt_ep = f"repos/{REPO}/actions/runs/{CI_RUN_ID}/attempts/{CI_RUN_ATTEMPT}/jobs?per_page=100"

        for endpoint in (run_ep, job_ep, attempt_ep):
            with self.subTest(endpoint=endpoint):
                obs = _make_observation()
                fake_gh, _ = _make_fake_gh_json(errors={endpoint: github_bus.GitHubBusError("boom")})
                reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
                self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "running")
                diag = reconciled["jobReconciliation"][0]
                self.assertFalse(diag["verified"])
                self.assertEqual(diag["reason"], "query_failed:GitHubBusError")

        obs = _make_observation()
        fake_offline, _ = _make_fake_gh_json(errors={run_ep: github_bus.GitHubBusOffline("rate limited")})
        with self.assertRaises(github_bus.GitHubBusOffline):
            reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_offline)

    def test_missing_or_malformed_data_remains_unconfirmed(self) -> None:
        # Missing run_attempt
        obs_no_attempt = _make_observation()
        del obs_no_attempt["workflowRuns"][0]["run_attempt"]
        # Boolean run_attempt (subclass of int!)
        obs_bool_attempt = _make_observation()
        obs_bool_attempt["workflowRuns"][0]["run_attempt"] = True
        # Missing workflow_id
        obs_no_wf_id = _make_observation()
        del obs_no_wf_id["workflowRuns"][0]["workflow_id"]
        # Missing workflowName on check
        obs_no_wf_name = _make_observation()
        del obs_no_wf_name["statusCheckRollup"][0]["workflowName"]

        cases: list[tuple[str, dict[str, Any], str]] = [
            ("missing_run_attempt", {"obs": obs_no_attempt}, "missing_run_attempt"),
            ("bool_run_attempt", {"obs": obs_bool_attempt}, "missing_run_attempt"),
            ("missing_workflow_id", {"obs": obs_no_wf_id}, "missing_workflow_identity"),
            ("missing_workflow_name", {"obs": obs_no_wf_name}, "missing_check_identity"),
            (
                "missing_job_timestamps",
                {"job": _make_job_payload(started_at=None, completed_at=None)},
                "missing_or_invalid_job_timestamps",
            ),
            (
                "job_omitted_from_attempt_jobs",
                {
                    "attempt_jobs": [
                        {
                            "total_count": 1,
                            "jobs": [_make_job_payload(job_id=OTHER_CI_JOB_ID, name=OTHER_CI_JOB_NAME)],
                        }
                    ]
                },
                "missing_job_in_attempt_jobs",
            ),
            (
                "truncated_attempt_jobs_pagination",
                {"attempt_jobs": [{"total_count": 17, "jobs": [_make_job_payload()]}]},
                "incomplete_attempt_jobs_pagination",
            ),
            ("malformed_job_json", {"job": ["not-a-dict"]}, "malformed_job_payload"),
        ]

        for label, cfg, expected_reason in cases:
            with self.subTest(case=label):
                obs = cfg.get("obs", _make_observation())
                fake_gh, _ = _make_fake_gh_json(job=cfg.get("job"), attempt_jobs=cfg.get("attempt_jobs"))
                reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
                self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "running")
                diag = reconciled["jobReconciliation"][0]
                self.assertFalse(diag["verified"])
                self.assertEqual(diag["reason"], expected_reason)

    def test_exact_live_3743_unresolved_job_conflict_remains_pending(self) -> None:
        """Models the real GitHub API state on PR #3743 job 153807247182:
        run is completed/success, all 5 steps are completed/success, completed_at
        is populated, conclusion is success — yet the job status itself is STILL
        in_progress. Must NOT pass on conclusion, steps, or overall run."""
        obs = _make_observation()
        raw_snapshot = copy.deepcopy(obs)
        unresolved_job = _make_job_payload(
            status="in_progress",
            conclusion="success",
            completed_at=COMPLETED_AT,
            steps=_completed_steps(),
        )
        fake_gh, calls = _make_fake_gh_json(
            job=unresolved_job,
            attempt_jobs=[{"total_count": 1, "jobs": [copy.deepcopy(unresolved_job)]}],
        )

        reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
        self.assertEqual(obs, raw_snapshot)
        self.assertEqual(len(calls), 2)
        self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "running")
        diag = reconciled["jobReconciliation"][0]
        self.assertFalse(diag["verified"])
        self.assertEqual(diag["reconciled_status"], "IN_PROGRESS")
        self.assertEqual(diag["reason"], "unresolved_job_status_conflict")

    def test_genuinely_running_and_source_conflicts_remain_unconfirmed(self) -> None:
        # Genuinely running job
        running_job = _make_job_payload(status="in_progress", conclusion=None, completed_at=None, steps=[])
        # Genuinely running live run
        running_run = _make_run_payload(status="in_progress", conclusion=None)
        # Cross-source conflict: single job completed/success, attempt job in_progress/success
        attempt_still_in_progress = _make_job_payload(status="in_progress", conclusion="success")
        # Timestamp conflict
        bad_time_job = _make_job_payload(started_at="2026-12-16T21:14:00Z")
        inverted_time_job = _make_job_payload(started_at="2026-12-16T21:14:10Z", completed_at="2026-12-16T21:14:07Z")
        # Steps conflict
        incomplete_steps = _completed_steps()
        incomplete_steps[-1]["status"] = "in_progress"
        incomplete_steps_job = _make_job_payload(steps=incomplete_steps)

        cases: list[tuple[str, dict[str, Any], str]] = [
            ("job_still_running", {"job": running_job}, "job_still_running"),
            ("live_run_still_running", {"live_run": running_run}, "run_not_completed_success"),
            (
                "cross_source_attempt_conflict",
                {"attempt_jobs": [{"total_count": 1, "jobs": [attempt_still_in_progress]}]},
                "unresolved_job_status_conflict",
            ),
            (
                "conclusion_conflict",
                {"job": _make_job_payload(status="completed", conclusion="skipped")},
                "source_conflict_conclusion",
            ),
            ("timestamp_mismatch", {"job": bad_time_job}, "source_conflict_timestamp"),
            ("inverted_timestamps", {"job": inverted_time_job}, "missing_or_invalid_job_timestamps"),
            ("incomplete_step", {"job": incomplete_steps_job}, "source_conflict_steps"),
        ]

        for label, cfg, expected_reason in cases:
            with self.subTest(case=label):
                obs = _make_observation()
                fake_gh, _ = _make_fake_gh_json(
                    live_run=cfg.get("live_run"),
                    job=cfg.get("job"),
                    attempt_jobs=cfg.get("attempt_jobs"),
                )
                reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
                self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "running")
                diag = reconciled["jobReconciliation"][0]
                self.assertFalse(diag["verified"])
                self.assertEqual(diag["reason"], expected_reason)

    def test_draft_checkpoint_check_and_draft_run_are_never_reconciled(self) -> None:
        # Direct draft checkpoint check
        draft_obs = _make_observation(
            extra_checks=[
                {
                    "__typename": "CheckRun",
                    "name": "ci-integ (draft checkpoint)",
                    "workflowName": INTEG_WORKFLOW_NAME,
                    "status": "IN_PROGRESS",
                    "conclusion": "SUCCESS",
                    "startedAt": STARTED_AT,
                    "completedAt": COMPLETED_AT,
                    "detailsUrl": _make_job_url(REPO, 49906399999, 153809999999),
                }
            ],
            extra_runs=[_make_run_payload(run_id=49906399999, workflow_id=INTEG_WORKFLOW_ID, name=INTEG_WORKFLOW_NAME)],
        )
        fake_gh, _ = _make_fake_gh_json()
        reconciled = reconcile_contradictory_action_checks(REPO, draft_obs, gh_json_fn=fake_gh)
        # Only the genuine contradictory check was reconciled, never the draft check.
        self.assertEqual([d["check_name"] for d in reconciled["jobReconciliation"]], [CONTRADICTORY_JOB_NAME])

        # Non-draft check belonging to a pure draft-checkpoint run
        pure_draft_obs = _make_observation(
            extra_checks=[
                {
                    "__typename": "CheckRun",
                    "name": "ci-integ (draft checkpoint)",
                    "workflowName": CI_WORKFLOW_NAME,
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": STARTED_AT,
                    "completedAt": COMPLETED_AT,
                    "detailsUrl": _make_job_url(REPO, CI_RUN_ID, 153807999999),
                }
            ]
        )
        fake_gh_2, calls_2 = _make_fake_gh_json()
        reconciled_2 = reconcile_contradictory_action_checks(REPO, pure_draft_obs, gh_json_fn=fake_gh_2)
        self.assertEqual(calls_2, [])
        self.assertFalse(reconciled_2["jobReconciliation"][0]["verified"])
        self.assertEqual(reconciled_2["jobReconciliation"][0]["reason"], "draft_checkpoint_run")

    # ── Acceptance #4: failure, cancellation, and rerun protection ─────────

    def test_failure_and_cancellation_are_never_overwritten_by_success(self) -> None:
        # Co-occurring failed check stays failure
        obs_with_failure = _make_observation(
            extra_checks=[
                {
                    "__typename": "CheckRun",
                    "name": "Lint",
                    "workflowName": CI_WORKFLOW_NAME,
                    "status": "COMPLETED",
                    "conclusion": "FAILURE",
                    "startedAt": STARTED_AT,
                    "completedAt": COMPLETED_AT,
                    "detailsUrl": _make_job_url(REPO, CI_RUN_ID, 153807249999),
                }
            ]
        )
        fake_gh, _ = _make_fake_gh_json()
        reconciled = reconcile_contradictory_action_checks(REPO, obs_with_failure, gh_json_fn=fake_gh)
        self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "failure")

        # Authoritative job reports failure or cancelled
        for conclusion in ("failure", "cancelled"):
            with self.subTest(job_conclusion=conclusion):
                obs = _make_observation()
                fake_gh_c, _ = _make_fake_gh_json(job=_make_job_payload(status="completed", conclusion=conclusion))
                reconciled_c = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh_c)
                self.assertFalse(reconciled_c["jobReconciliation"][0]["verified"])
                self.assertEqual(reconciled_c["jobReconciliation"][0]["reason"], "job_failed_or_cancelled")
                self.assertEqual(github_bus.candidate_ci_status(reconciled_c)[0], "running")

        # Another job in the same attempt failed
        obs_attempt_fail = _make_observation()
        attempt_with_fail = [
            {
                "total_count": 2,
                "jobs": [
                    _make_job_payload(),
                    _make_job_payload(job_id=OTHER_CI_JOB_ID, name=OTHER_CI_JOB_NAME, conclusion="cancelled"),
                ],
            }
        ]
        fake_gh_af, _ = _make_fake_gh_json(attempt_jobs=attempt_with_fail)
        reconciled_af = reconcile_contradictory_action_checks(REPO, obs_attempt_fail, gh_json_fn=fake_gh_af)
        self.assertFalse(reconciled_af["jobReconciliation"][0]["verified"])
        self.assertEqual(reconciled_af["jobReconciliation"][0]["reason"], "source_conflict_attempt_failure")
        self.assertEqual(github_bus.candidate_ci_status(reconciled_af)[0], "running")

        # Cancelled check in completed run stays failure
        obs_cancelled = _make_observation(
            extra_checks=[
                {
                    "__typename": "CheckRun",
                    "name": "Smoke",
                    "workflowName": CI_WORKFLOW_NAME,
                    "status": "COMPLETED",
                    "conclusion": "CANCELLED",
                    "startedAt": STARTED_AT,
                    "completedAt": COMPLETED_AT,
                    "detailsUrl": _make_job_url(REPO, CI_RUN_ID, 153807248888),
                }
            ]
        )
        fake_gh_canc, _ = _make_fake_gh_json()
        reconciled_canc = reconcile_contradictory_action_checks(REPO, obs_cancelled, gh_json_fn=fake_gh_canc)
        self.assertEqual(github_bus.candidate_ci_status(reconciled_canc)[0], "failure")

        # Cancelled check in inflight run stays running
        obs_inflight_canc = _make_observation(
            ci_run=_make_run_payload(status="in_progress", conclusion=None),
            extra_checks=[
                {
                    "__typename": "CheckRun",
                    "name": "Smoke",
                    "workflowName": CI_WORKFLOW_NAME,
                    "status": "COMPLETED",
                    "conclusion": "CANCELLED",
                    "startedAt": STARTED_AT,
                    "completedAt": COMPLETED_AT,
                    "detailsUrl": _make_job_url(REPO, CI_RUN_ID, 153807248888),
                }
            ],
        )
        fake_gh_ic, calls_ic = _make_fake_gh_json()
        reconciled_ic = reconcile_contradictory_action_checks(REPO, obs_inflight_canc, gh_json_fn=fake_gh_ic)
        self.assertEqual(calls_ic, [])
        self.assertEqual(github_bus.candidate_ci_status(reconciled_ic)[0], "running")
        self.assertEqual(reconciled_ic["jobReconciliation"][0]["reason"], "run_not_completed_success")

    def test_in_place_rerun_new_run_rerun_and_sibling_check_conflicts(self) -> None:
        # In-place rerun: live run moved to attempt 2 while attempt 1 job is completed/success
        obs_inplace = _make_observation()
        fake_inplace, _ = _make_fake_gh_json(
            live_run=_make_run_payload(run_attempt=2, status="completed", conclusion="success"),
            job=_make_job_payload(run_attempt=1, status="completed", conclusion="success"),
        )
        rec_inplace = reconcile_contradictory_action_checks(REPO, obs_inplace, gh_json_fn=fake_inplace)
        self.assertFalse(rec_inplace["jobReconciliation"][0]["verified"])
        self.assertEqual(rec_inplace["jobReconciliation"][0]["reason"], "identity_mismatch_attempt")
        self.assertEqual(github_bus.candidate_ci_status(rec_inplace)[0], "running")

        # New-run rerun still in progress supersedes older run
        obs_new_running = _make_observation(
            extra_runs=[
                _make_run_payload(
                    run_id=CI_RUN_ID + 100,
                    status="in_progress",
                    conclusion=None,
                    created_at="2026-12-16T21:20:00Z",
                    updated_at="2026-12-16T21:20:05Z",
                )
            ]
        )
        fake_new_run, calls_new_run = _make_fake_gh_json()
        rec_new_running = reconcile_contradictory_action_checks(REPO, obs_new_running, gh_json_fn=fake_new_run)
        self.assertEqual(calls_new_run, [])
        self.assertEqual(rec_new_running["jobReconciliation"][0]["reason"], "run_superseded")
        self.assertEqual(github_bus.candidate_ci_status(rec_new_running)[0], "running")

        # New-run rerun failed supersedes older run
        obs_new_failed = _make_observation(
            extra_runs=[
                _make_run_payload(
                    run_id=CI_RUN_ID + 101,
                    status="completed",
                    conclusion="failure",
                    created_at="2026-12-16T21:20:00Z",
                    updated_at="2026-12-16T21:21:00Z",
                )
            ]
        )
        fake_new_fail, calls_new_fail = _make_fake_gh_json()
        rec_new_failed = reconcile_contradictory_action_checks(REPO, obs_new_failed, gh_json_fn=fake_new_fail)
        self.assertEqual(calls_new_fail, [])
        self.assertEqual(rec_new_failed["jobReconciliation"][0]["reason"], "run_superseded")
        self.assertEqual(github_bus.candidate_ci_status(rec_new_failed)[0], "failure")

        # Sibling check in same run for same (workflowName, name) failed
        obs_sibling = _make_observation(
            extra_checks=[
                {
                    "__typename": "CheckRun",
                    "name": CONTRADICTORY_JOB_NAME,
                    "workflowName": CI_WORKFLOW_NAME,
                    "status": "COMPLETED",
                    "conclusion": "FAILURE",
                    "startedAt": "2026-12-16T21:14:02Z",
                    "completedAt": "2026-12-16T21:14:09Z",
                    "detailsUrl": _make_job_url(REPO, CI_RUN_ID, CONTRADICTORY_JOB_ID + 5),
                }
            ]
        )
        fake_sib, calls_sib = _make_fake_gh_json()
        rec_sib = reconcile_contradictory_action_checks(REPO, obs_sibling, gh_json_fn=fake_sib)
        self.assertEqual(calls_sib, [])
        self.assertEqual(rec_sib["jobReconciliation"][0]["reason"], "source_conflict_sibling_check")
        self.assertEqual(github_bus.candidate_ci_status(rec_sib)[0], "failure")

    # ── Acceptance #5: multi-round isolation & raw preservation ────────────

    def test_multi_round_steady_state_and_raw_observation_preservation(self) -> None:
        obs = _make_observation()
        raw_snapshot = copy.deepcopy(obs)
        expected_url = _make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID)

        # Authoritative-completed variant across 4 consecutive rounds
        fake_ok, _ = _make_fake_gh_json()
        for _ in range(4):
            before = github_bus.candidate_ci_status(obs)
            reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_ok)
            after = github_bus.candidate_ci_status(reconciled)
            self.assertEqual(obs, raw_snapshot)
            self.assertEqual(before, ("running", expected_url))
            self.assertEqual(after, ("success", expected_url))

        # Unresolved-conflict variant across 4 consecutive rounds
        unresolved = _make_job_payload(status="in_progress", conclusion="success")
        fake_unresolved, _ = _make_fake_gh_json(
            job=unresolved,
            attempt_jobs=[{"total_count": 1, "jobs": [copy.deepcopy(unresolved)]}],
        )
        for _ in range(4):
            before = github_bus.candidate_ci_status(obs)
            reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_unresolved)
            after = github_bus.candidate_ci_status(reconciled)
            self.assertEqual(obs, raw_snapshot)
            self.assertEqual(before, ("running", expected_url))
            self.assertEqual(after, ("running", expected_url))
            self.assertEqual(reconciled["jobReconciliation"][0]["reason"], "unresolved_job_status_conflict")

    def test_multi_round_lifecycle_transitions_preserve_raw_observations(self) -> None:
        # Round 1: contradictory -> authoritative completed -> success
        r1_obs = _make_observation()
        r1_raw = copy.deepcopy(r1_obs)
        r1_gh, _ = _make_fake_gh_json()
        r1_rec = reconcile_contradictory_action_checks(REPO, r1_obs, gh_json_fn=r1_gh)
        self.assertEqual(r1_obs, r1_raw)
        self.assertEqual(github_bus.candidate_ci_status(r1_rec)[0], "success")

        # Round 2: in-place rerun attempt 2 running -> running
        r2_obs = _make_observation(ci_run=_make_run_payload(run_attempt=2, status="in_progress", conclusion=None))
        r2_raw = copy.deepcopy(r2_obs)
        r2_gh, _ = _make_fake_gh_json(attempt_number=2)
        r2_rec = reconcile_contradictory_action_checks(REPO, r2_obs, gh_json_fn=r2_gh)
        self.assertEqual(r2_obs, r2_raw)
        self.assertEqual(github_bus.candidate_ci_status(r2_rec)[0], "running")

        # Round 3: in-place rerun attempt 2 failed -> failure
        r3_obs = _make_observation(ci_run=_make_run_payload(run_attempt=2, status="completed", conclusion="failure"))
        r3_raw = copy.deepcopy(r3_obs)
        r3_gh, _ = _make_fake_gh_json(attempt_number=2)
        r3_rec = reconcile_contradictory_action_checks(REPO, r3_obs, gh_json_fn=r3_gh)
        self.assertEqual(r3_obs, r3_raw)
        self.assertEqual(github_bus.candidate_ci_status(r3_rec)[0], "failure")

        # Round 4: new run with contradictory check -> authoritative completed -> success
        new_run_id = CI_RUN_ID + 200
        new_job_id = CONTRADICTORY_JOB_ID + 200
        r4_obs = _make_observation(ci_run=_make_run_payload(run_id=new_run_id))
        r4_obs["statusCheckRollup"][0]["detailsUrl"] = _make_job_url(REPO, new_run_id, new_job_id)
        r4_obs["statusCheckRollup"][1]["detailsUrl"] = _make_job_url(REPO, new_run_id, OTHER_CI_JOB_ID)
        r4_raw = copy.deepcopy(r4_obs)
        r4_gh, _ = _make_fake_gh_json(run_id=new_run_id, job_id=new_job_id)
        r4_rec = reconcile_contradictory_action_checks(REPO, r4_obs, gh_json_fn=r4_gh)
        self.assertEqual(r4_obs, r4_raw)
        self.assertEqual(github_bus.candidate_ci_status(r4_rec)[0], "success")

    def test_non_contradictory_observation_makes_zero_calls_and_omits_audit_key(self) -> None:
        obs = _make_observation(check_status="COMPLETED", check_conclusion="SUCCESS")
        raw_snapshot = copy.deepcopy(obs)
        fake_gh, calls = _make_fake_gh_json()
        reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
        self.assertEqual(calls, [])
        self.assertEqual(obs, raw_snapshot)
        self.assertEqual(reconciled, raw_snapshot)
        self.assertNotIn("jobReconciliation", reconciled)

    def test_lazy_default_gh_json_delegates_to_github_bus(self) -> None:
        obs = _make_observation()
        fake_gh, calls = _make_fake_gh_json()
        with mock.patch.object(github_bus, "gh_json", side_effect=fake_gh):
            reconciled = reconcile_contradictory_action_checks(REPO, obs)
        self.assertEqual(len(calls), 3)
        self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "success")


if __name__ == "__main__":
    unittest.main()
