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

    # ── Codex2 PR #4107 review regressions (F1–F6) ─────────────────────────

    def _run_e2e_four_rounds(
        self,
        *,
        ci_run: dict[str, Any] | None = None,
        extra_runs: list[dict[str, Any]] | None = None,
        extra_checks: list[dict[str, Any]] | None = None,
        live_run: Any = None,
        job: Any = None,
        attempt_jobs: Any = None,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        """Mock only github_bus.gh_json across 4 consecutive observation rounds."""
        pr_view = _make_pr_view_payload(extra_checks=extra_checks)
        runs_list = [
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
            runs_list.extend(extra_runs)
        runs_payload = [{"workflow_runs": runs_list}]
        action_fake, _ = _make_fake_gh_json(
            live_run=live_run,
            job=job,
            attempt_jobs=attempt_jobs,
        )

        def fake_bus_gh_json(args: list[str]) -> Any:
            if args[:2] == ["pr", "view"]:
                return copy.deepcopy(pr_view)
            if args[:1] == ["api"] and "actions/runs?head_sha=" in args[1]:
                return copy.deepcopy(runs_payload)
            return action_fake(args)

        last_obs: dict[str, Any] = {}
        last_rec: dict[str, Any] = {}
        with mock.patch.object(github_bus, "gh_json", side_effect=fake_bus_gh_json):
            for _ in range(4):
                obs = github_bus.candidate_pr_observation(REPO, PR_NUMBER)
                raw = copy.deepcopy(obs)
                rec = reconcile_contradictory_action_checks(REPO, obs)
                self.assertEqual(obs, raw)
                last_obs = obs
                last_rec = rec
        return last_obs, last_rec

    def test_f1_attempt_other_jobs_strictly_validated_and_skipped_preserved(self) -> None:
        target = _make_job_payload()
        sibling = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:17Z",
        )

        def page(*jobs: dict[str, Any]) -> list[dict[str, Any]]:
            return [{"total_count": len(jobs), "jobs": list(jobs)}]

        # 4-round e2e: different-name sibling still in_progress
        obs, rec = self._run_e2e_four_rounds(
            attempt_jobs=page(
                target,
                dict(sibling, status="in_progress", conclusion=None, completed_at=None, steps=[]),
            )
        )
        self.assertEqual(rec["statusCheckRollup"][0]["status"], "IN_PROGRESS")
        self.assertEqual(github_bus.candidate_ci_status(obs)[0], "running")
        self.assertEqual(github_bus.candidate_ci_status(rec)[0], "running")
        self.assertFalse(github_bus.candidate_ci_recovery_observation_succeeded(rec)[0])
        self.assertFalse(rec["jobReconciliation"][0]["verified"])
        self.assertEqual(rec["jobReconciliation"][0]["reason"], "source_conflict_attempt_sibling_job")

        # Additional F1 variants
        cases = [
            (
                "sibling_in_progress_success",
                page(target, dict(sibling, status="in_progress", conclusion="success")),
                "source_conflict_attempt_sibling_job",
            ),
            (
                "sibling_id_only",
                page(target, {"id": OTHER_CI_JOB_ID}),
                "attempt_job_identity_mismatch",
            ),
            (
                "sibling_wrong_attempt",
                page(target, dict(sibling, run_attempt=2)),
                "attempt_job_identity_mismatch",
            ),
            (
                "sibling_foreign_repo_url",
                page(target, dict(sibling, html_url=_make_job_url(FOREIGN_REPO, CI_RUN_ID, OTHER_CI_JOB_ID))),
                "attempt_job_identity_mismatch",
            ),
            (
                "sibling_rollup_conclusion_mismatch",
                page(target, dict(sibling, status="completed", conclusion="skipped", steps=[])),
                "source_conflict_attempt_sibling_job",
            ),
        ]
        for label, attempt_pages, expected_reason in cases:
            with self.subTest(case=label):
                _, case_rec = self._run_e2e_four_rounds(attempt_jobs=attempt_pages)
                self.assertEqual(case_rec["statusCheckRollup"][0]["status"], "IN_PROGRESS")
                self.assertEqual(github_bus.candidate_ci_status(case_rec)[0], "running")
                self.assertFalse(github_bus.candidate_ci_recovery_observation_succeeded(case_rec)[0])
                self.assertFalse(case_rec["jobReconciliation"][0]["verified"])
                self.assertEqual(case_rec["jobReconciliation"][0]["reason"], expected_reason)

        # Positive control 1: legitimate skipped sibling job matching rollup COMPLETED/SKIPPED
        skipped_job_id = 153807247999
        skipped_sibling = _make_job_payload(
            job_id=skipped_job_id,
            name="Optional check",
            status="completed",
            conclusion="skipped",
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:00Z",
            steps=[],
        )
        _, ok_rec = self._run_e2e_four_rounds(
            extra_checks=[
                {
                    "__typename": "CheckRun",
                    "name": "Optional check",
                    "workflowName": CI_WORKFLOW_NAME,
                    "status": "COMPLETED",
                    "conclusion": "SKIPPED",
                    "startedAt": "2026-12-16T21:14:00Z",
                    "completedAt": "2026-12-16T21:14:00Z",
                    "detailsUrl": _make_job_url(REPO, CI_RUN_ID, skipped_job_id),
                }
            ],
            attempt_jobs=page(target, sibling, skipped_sibling),
        )
        self.assertEqual(github_bus.candidate_ci_status(ok_rec)[0], "success")
        self.assertTrue(github_bus.candidate_ci_recovery_observation_succeeded(ok_rec)[0])
        self.assertTrue(ok_rec["jobReconciliation"][0]["verified"])

        # Positive control 2: legitimate skipped sibling job omitted from rollup with null timestamps
        skipped_no_ts = _make_job_payload(
            job_id=skipped_job_id,
            name="Optional check",
            status="completed",
            conclusion="skipped",
            started_at=None,
            completed_at=None,
            steps=[],
        )
        _, ok_rec_2 = self._run_e2e_four_rounds(
            attempt_jobs=page(target, sibling, skipped_no_ts),
        )
        self.assertEqual(github_bus.candidate_ci_status(ok_rec_2)[0], "success")
        self.assertTrue(github_bus.candidate_ci_recovery_observation_succeeded(ok_rec_2)[0])
        self.assertTrue(ok_rec_2["jobReconciliation"][0]["verified"])

    def test_f2_attempt_jobs_pagination_checks_unique_ids_and_duplicates(self) -> None:
        target = _make_job_payload()
        sibling = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:17Z",
        )

        # 4-round e2e: two pages repeating the identical target job while hiding the second job
        obs, rec = self._run_e2e_four_rounds(
            attempt_jobs=[
                {"total_count": 2, "jobs": [copy.deepcopy(target)]},
                {"total_count": 2, "jobs": [copy.deepcopy(target)]},
            ]
        )
        self.assertEqual(rec["statusCheckRollup"][0]["status"], "IN_PROGRESS")
        self.assertEqual(github_bus.candidate_ci_status(obs)[0], "running")
        self.assertEqual(github_bus.candidate_ci_status(rec)[0], "running")
        self.assertFalse(github_bus.candidate_ci_recovery_observation_succeeded(rec)[0])
        self.assertFalse(rec["jobReconciliation"][0]["verified"])
        self.assertEqual(rec["jobReconciliation"][0]["reason"], "incomplete_attempt_jobs_pagination")

        # Extra duplicate job across pages
        _, extra_dup_rec = self._run_e2e_four_rounds(
            attempt_jobs=[
                {"total_count": 2, "jobs": [copy.deepcopy(target), copy.deepcopy(sibling)]},
                {"total_count": 2, "jobs": [copy.deepcopy(target)]},
            ]
        )
        self.assertEqual(extra_dup_rec["statusCheckRollup"][0]["status"], "IN_PROGRESS")
        self.assertFalse(extra_dup_rec["jobReconciliation"][0]["verified"])
        self.assertEqual(extra_dup_rec["jobReconciliation"][0]["reason"], "incomplete_attempt_jobs_pagination")

        # Conflicting duplicate ID across pages
        conflicting = copy.deepcopy(target)
        conflicting["steps"][2]["conclusion"] = "failure"
        _, conflict_rec = self._run_e2e_four_rounds(
            attempt_jobs=[
                {"total_count": 2, "jobs": [copy.deepcopy(target)]},
                {"total_count": 2, "jobs": [conflicting]},
            ]
        )
        self.assertEqual(conflict_rec["statusCheckRollup"][0]["status"], "IN_PROGRESS")
        self.assertFalse(conflict_rec["jobReconciliation"][0]["verified"])
        self.assertEqual(conflict_rec["jobReconciliation"][0]["reason"], "conflicting_attempt_jobs_snapshot")

    def test_f3_job_steps_normalized_and_cross_checked(self) -> None:
        target = _make_job_payload()
        sibling = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:17Z",
        )

        # 4-round e2e: attempt job step 3 conclusion=failure while status=completed
        failed_step_attempt = copy.deepcopy(target)
        failed_step_attempt["steps"][2]["conclusion"] = "failure"
        obs, rec = self._run_e2e_four_rounds(
            job=target,
            attempt_jobs=[{"total_count": 2, "jobs": [failed_step_attempt, sibling]}],
        )
        self.assertEqual(rec["statusCheckRollup"][0]["status"], "IN_PROGRESS")
        self.assertEqual(github_bus.candidate_ci_status(obs)[0], "running")
        self.assertEqual(github_bus.candidate_ci_status(rec)[0], "running")
        self.assertFalse(github_bus.candidate_ci_recovery_observation_succeeded(rec)[0])
        self.assertFalse(rec["jobReconciliation"][0]["verified"])
        self.assertEqual(rec["jobReconciliation"][0]["reason"], "source_conflict_steps")

        skipped_step_attempt = copy.deepcopy(target)
        skipped_step_attempt["steps"][2]["conclusion"] = "skipped"

        fewer_steps_attempt = copy.deepcopy(target)
        fewer_steps_attempt["steps"] = fewer_steps_attempt["steps"][:-1]

        no_steps_key_job = copy.deepcopy(target)
        del no_steps_key_job["steps"]

        null_steps_job = copy.deepcopy(target)
        null_steps_job["steps"] = None

        no_steps_key_attempt = copy.deepcopy(target)
        del no_steps_key_attempt["steps"]

        null_steps_attempt = copy.deepcopy(target)
        null_steps_attempt["steps"] = None

        cases = [
            ("attempt_step_conclusion_skipped", target, skipped_step_attempt),
            ("attempt_fewer_steps", target, fewer_steps_attempt),
            ("single_job_missing_steps_key", no_steps_key_job, target),
            ("single_job_null_steps", null_steps_job, target),
            ("attempt_missing_steps_key", target, no_steps_key_attempt),
            ("attempt_null_steps", target, null_steps_attempt),
        ]
        for label, single_job, attempt_job in cases:
            with self.subTest(case=label):
                _, case_rec = self._run_e2e_four_rounds(
                    job=single_job,
                    attempt_jobs=[{"total_count": 2, "jobs": [attempt_job, sibling]}],
                )
                self.assertEqual(case_rec["statusCheckRollup"][0]["status"], "IN_PROGRESS")
                self.assertEqual(github_bus.candidate_ci_status(case_rec)[0], "running")
                self.assertFalse(github_bus.candidate_ci_recovery_observation_succeeded(case_rec)[0])
                self.assertFalse(case_rec["jobReconciliation"][0]["verified"])
                self.assertEqual(case_rec["jobReconciliation"][0]["reason"], "source_conflict_steps")

        # Positive control: equivalent timezone offsets on step timestamps and identical skipped step
        steps_z = _completed_steps()
        steps_z.append(
            {
                "name": "Optional step",
                "status": "completed",
                "conclusion": "skipped",
                "number": 8,
                "started_at": None,
                "completed_at": None,
            }
        )
        steps_offset = copy.deepcopy(steps_z)
        for st in steps_offset:
            if st["started_at"]:
                st["started_at"] = st["started_at"].replace("Z", "+00:00")
            if st["completed_at"]:
                st["completed_at"] = st["completed_at"].replace("Z", "+00:00")
        ok_single = _make_job_payload(steps=steps_z)
        ok_attempt = _make_job_payload(steps=steps_offset)
        _, ok_rec = self._run_e2e_four_rounds(
            job=ok_single,
            attempt_jobs=[{"total_count": 2, "jobs": [ok_attempt, sibling]}],
        )
        self.assertEqual(github_bus.candidate_ci_status(ok_rec)[0], "success")
        self.assertTrue(github_bus.candidate_ci_recovery_observation_succeeded(ok_rec)[0])
        self.assertTrue(ok_rec["jobReconciliation"][0]["verified"])

    def test_f4_repo_run_identity_and_pr_association_contradictions(self) -> None:
        base_run = _make_run_payload()
        foreign_api_url = _make_run_payload(repo=FOREIGN_REPO)["url"]

        # 4-round e2e: obs_run.url pointing to foreign repo
        obs_a, rec_a = self._run_e2e_four_rounds(ci_run=dict(base_run, url=foreign_api_url))
        self.assertEqual(rec_a["statusCheckRollup"][0]["status"], "IN_PROGRESS")
        self.assertEqual(github_bus.candidate_ci_status(obs_a)[0], "running")
        self.assertEqual(github_bus.candidate_ci_status(rec_a)[0], "running")
        self.assertFalse(github_bus.candidate_ci_recovery_observation_succeeded(rec_a)[0])
        self.assertFalse(rec_a["jobReconciliation"][0]["verified"])
        self.assertEqual(rec_a["jobReconciliation"][0]["reason"], "identity_mismatch_repo")

        # 4-round e2e: live_run.repository.full_name pointing to foreign repo while html_url matches
        obs_b, rec_b = self._run_e2e_four_rounds(
            live_run=dict(base_run, repository={"full_name": FOREIGN_REPO})
        )
        self.assertEqual(rec_b["statusCheckRollup"][0]["status"], "IN_PROGRESS")
        self.assertEqual(github_bus.candidate_ci_status(obs_b)[0], "running")
        self.assertEqual(github_bus.candidate_ci_status(rec_b)[0], "running")
        self.assertFalse(github_bus.candidate_ci_recovery_observation_succeeded(rec_b)[0])
        self.assertFalse(rec_b["jobReconciliation"][0]["verified"])
        self.assertEqual(rec_b["jobReconciliation"][0]["reason"], "identity_mismatch_repo")

        # obs_run.repository.full_name and live_run.jobs_url foreign repo
        for label, ci_run_override, live_override in [
            ("obs_repository_foreign", dict(base_run, repository={"full_name": FOREIGN_REPO}), None),
            (
                "live_jobs_url_foreign",
                None,
                dict(base_run, jobs_url=f"https://api.github.com/repos/{FOREIGN_REPO}/actions/runs/{CI_RUN_ID}/jobs"),
            ),
        ]:
            with self.subTest(case=label):
                _, case_rec = self._run_e2e_four_rounds(
                    ci_run=ci_run_override,
                    live_run=live_override,
                )
                self.assertEqual(case_rec["statusCheckRollup"][0]["status"], "IN_PROGRESS")
                self.assertFalse(case_rec["jobReconciliation"][0]["verified"])
                self.assertEqual(case_rec["jobReconciliation"][0]["reason"], "identity_mismatch_repo")

        # 4-round e2e: mutually exclusive PR association (#3744 only on PR #3743)
        pr_3744_run = dict(base_run, event="pull_request", pull_requests=[{"number": PR_NUMBER + 1}])
        obs_pr, rec_pr = self._run_e2e_four_rounds(ci_run=pr_3744_run, live_run=pr_3744_run)
        self.assertEqual(rec_pr["statusCheckRollup"][0]["status"], "IN_PROGRESS")
        self.assertEqual(github_bus.candidate_ci_status(obs_pr)[0], "running")
        self.assertEqual(github_bus.candidate_ci_status(rec_pr)[0], "running")
        self.assertFalse(github_bus.candidate_ci_recovery_observation_succeeded(rec_pr)[0])
        self.assertFalse(rec_pr["jobReconciliation"][0]["verified"])
        self.assertEqual(rec_pr["jobReconciliation"][0]["reason"], "identity_mismatch_pull_requests")

        # live_run omits pull_requests while obs_run lists #3743
        live_no_prs = copy.deepcopy(base_run)
        del live_no_prs["pull_requests"]
        _, rec_no_prs = self._run_e2e_four_rounds(live_run=live_no_prs)
        self.assertEqual(rec_no_prs["statusCheckRollup"][0]["status"], "IN_PROGRESS")
        self.assertFalse(rec_no_prs["jobReconciliation"][0]["verified"])
        self.assertEqual(rec_no_prs["jobReconciliation"][0]["reason"], "identity_mismatch_pull_requests")

        # Positive control: valid repository full_name and pull_requests
        valid_repo_run = dict(base_run, repository={"full_name": REPO})
        _, ok_rec = self._run_e2e_four_rounds(ci_run=valid_repo_run, live_run=valid_repo_run)
        self.assertEqual(github_bus.candidate_ci_status(ok_rec)[0], "success")
        self.assertTrue(github_bus.candidate_ci_recovery_observation_succeeded(ok_rec)[0])
        self.assertTrue(ok_rec["jobReconciliation"][0]["verified"])

        # Positive control: push event with empty pull_requests on both sources
        push_run = dict(base_run, event="push", pull_requests=[])
        _, push_rec = self._run_e2e_four_rounds(ci_run=push_run, live_run=push_run)
        self.assertEqual(github_bus.candidate_ci_status(push_rec)[0], "success")
        self.assertTrue(push_rec["jobReconciliation"][0]["verified"])

    def test_f5_run_created_at_cross_check_prevents_old_success_overriding_newer_failure(self) -> None:
        base_run = _make_run_payload()

        for bad_conclusion in ("failure", "cancelled"):
            with self.subTest(other_conclusion=bad_conclusion):
                newer_bad = _make_run_payload(
                    run_id=CI_RUN_ID - 1,
                    created_at="2026-12-16T21:13:50Z",
                    updated_at="2026-12-16T21:13:54Z",
                    conclusion=bad_conclusion,
                )
                # 4-round e2e: obs created_at=:56Z vs live created_at=:45Z
                obs, rec = self._run_e2e_four_rounds(
                    extra_runs=[newer_bad],
                    live_run=dict(base_run, created_at="2026-12-16T21:13:45Z"),
                )
                self.assertEqual(rec["statusCheckRollup"][0]["status"], "IN_PROGRESS")
                self.assertEqual(github_bus.candidate_ci_status(obs)[0], "running")
                self.assertEqual(github_bus.candidate_ci_status(rec)[0], "running")
                self.assertFalse(github_bus.candidate_ci_recovery_observation_succeeded(rec)[0])
                self.assertFalse(rec["jobReconciliation"][0]["verified"])
                self.assertEqual(rec["jobReconciliation"][0]["reason"], "source_conflict_run_created_at")

                # Control A: both sources report :45Z -> superseded, native failure
                run_45 = dict(base_run, created_at="2026-12-16T21:13:45Z")
                obs_45, rec_45 = self._run_e2e_four_rounds(
                    ci_run=run_45,
                    extra_runs=[newer_bad],
                    live_run=run_45,
                )
                self.assertEqual(github_bus.candidate_ci_status(obs_45)[0], "failure")
                self.assertEqual(github_bus.candidate_ci_status(rec_45)[0], "failure")
                self.assertFalse(github_bus.candidate_ci_recovery_observation_succeeded(rec_45)[0])
                self.assertFalse(rec_45["jobReconciliation"][0]["verified"])
                self.assertEqual(rec_45["jobReconciliation"][0]["reason"], "run_superseded")

                # Control B: both sources report :56Z (equivalent +08:00 tz on live) -> success
                live_56_tz = dict(base_run, created_at="2026-12-17T05:13:56+08:00")
                _, rec_56 = self._run_e2e_four_rounds(
                    extra_runs=[newer_bad],
                    live_run=live_56_tz,
                )
                self.assertEqual(github_bus.candidate_ci_status(rec_56)[0], "success")
                self.assertTrue(github_bus.candidate_ci_recovery_observation_succeeded(rec_56)[0])
                self.assertTrue(rec_56["jobReconciliation"][0]["verified"])

    def test_f6_overflowing_iso_timestamps_handled_as_invalid(self) -> None:
        base_run = _make_run_payload()
        for overflow_ts in ("0001-01-01T00:00:00+01:00", "9999-12-31T23:59:59-01:00"):
            step_overflow = _completed_steps()
            step_overflow[0]["started_at"] = overflow_ts

            obs_check_overflow = _make_observation()
            obs_check_overflow["statusCheckRollup"][0]["startedAt"] = overflow_ts

            cases = [
                ("job_started_at", _make_observation(), {"job": _make_job_payload(started_at=overflow_ts)}, "missing_or_invalid_job_timestamps"),
                ("job_completed_at", _make_observation(), {"job": _make_job_payload(completed_at=overflow_ts)}, "missing_or_invalid_job_timestamps"),
                ("check_started_at", obs_check_overflow, {}, "source_conflict_timestamp"),
                ("live_run_created_at", _make_observation(), {"live_run": dict(base_run, created_at=overflow_ts)}, "missing_or_invalid_run_timestamps"),
                ("step_started_at", _make_observation(), {"job": _make_job_payload(steps=step_overflow)}, "source_conflict_steps"),
            ]
            for label, obs, kw, expected_reason in cases:
                with self.subTest(overflow_ts=overflow_ts, case=label):
                    raw = copy.deepcopy(obs)
                    fake_gh, _ = _make_fake_gh_json(**kw)
                    rec = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
                    self.assertEqual(obs, raw)
                    self.assertEqual(rec["statusCheckRollup"][0]["status"], "IN_PROGRESS")
                    self.assertEqual(github_bus.candidate_ci_status(rec)[0], "running")
                    self.assertFalse(github_bus.candidate_ci_recovery_observation_succeeded(rec)[0])
                    self.assertFalse(rec["jobReconciliation"][0]["verified"])
                    self.assertEqual(rec["jobReconciliation"][0]["reason"], expected_reason)


if __name__ == "__main__":
    unittest.main()
