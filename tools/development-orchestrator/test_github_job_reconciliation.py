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
from typing import Any, Callable
from unittest import mock

TOOL_ROOT = Path(__file__).resolve().parent
if str(TOOL_ROOT) not in sys.path:
    sys.path.insert(0, str(TOOL_ROOT))

import github_bus  # noqa: E402
import github_job_reconciliation as reconciliation  # noqa: E402
from github_job_reconciliation import (  # noqa: E402
    MANDATORY_SUCCESS_CHECK_NAMES,
    reconcile_contradictory_action_checks,
)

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


def _raw_candidate_observation() -> dict[str, Any]:
    """`candidate_pr_observation` as it is before the wired reconciliation."""
    with mock.patch.object(
        github_bus,
        "reconcile_contradictory_action_checks",
        side_effect=lambda repo, observation, **_: observation,
    ):
        return github_bus.candidate_pr_observation(REPO, PR_NUMBER)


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
                obs = _raw_candidate_observation()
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

    def test_exact_live_3743_stuck_job_settles_on_completed_run_and_steps(self) -> None:
        """Models the real GitHub API state on PR #3743 job 153807247182:
        run is completed/success, all 5 steps are completed/success, completed_at
        is populated, conclusion is success, yet the job status itself is STILL
        in_progress and never changes. Until DEV-FIX-E470FC841BC83344 this had to
        stay pending; the run, both job endpoints, the timestamps and the steps
        together now settle it, under a reason of its own."""
        obs = _make_observation()
        raw_snapshot = copy.deepcopy(obs)
        fake_gh, calls = _make_fake_gh_json(job=_make_job_payload(status="in_progress"))

        reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
        self.assertEqual(obs, raw_snapshot)
        self.assertEqual(len(calls), 3)
        self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "success")
        diag = reconciled["jobReconciliation"][0]
        self.assertTrue(diag["verified"])
        self.assertEqual(diag["original_status"], "IN_PROGRESS")
        self.assertEqual(diag["job_status"], "IN_PROGRESS")
        self.assertEqual(diag["reconciled_status"], "COMPLETED")
        self.assertEqual(diag["reason"], "stuck_job_status_with_completed_run_and_steps")

    def _assert_stuck_job(
        self, expected_unmet: str | None, *, obs: dict[str, Any] | None = None, reason: str | None = None, **responses: Any
    ) -> None:
        """Reconcile a stuck job; `expected_unmet=None` means it settles."""
        fake_gh, _ = _make_fake_gh_json(**{"job": _make_job_payload(status="in_progress"), **responses})
        obs = _make_observation() if obs is None else obs
        reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
        diag = reconciled["jobReconciliation"][0]
        settled = expected_unmet is None and reason is None
        self.assertEqual(diag["verified"], settled)
        self.assertEqual(diag.get("unmet_condition"), expected_unmet)
        self.assertEqual(
            diag["reason"],
            reason or ("stuck_job_status_with_completed_run_and_steps" if settled else "unresolved_job_status_conflict"),
        )
        self.assertEqual(reconciled["statusCheckRollup"][0]["status"], "COMPLETED" if settled else "IN_PROGRESS")
        self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "success" if settled else "running")

    def test_stuck_job_stays_pending_when_any_condition_is_missing(self) -> None:
        other_job = _make_job_payload(
            job_id=OTHER_CI_JOB_ID, name=OTHER_CI_JOB_NAME,
            started_at="2026-12-16T21:14:00Z", completed_at="2026-12-16T21:14:17Z",
        )

        def stuck(**updates: Any) -> dict[str, Any]:
            return {**_make_job_payload(status="in_progress"), **updates}

        def with_last_step(**updates: Any) -> dict[str, Any]:
            steps = _completed_steps()
            steps[-1].update(updates)
            return stuck(steps=steps)

        def listed(*jobs: dict[str, Any]) -> list[dict[str, Any]]:
            return [{"total_count": len(jobs), "jobs": list(jobs)}]

        skipped_steps = [dict(step, conclusion="skipped") for step in _completed_steps()]
        cases: list[tuple[str, dict[str, Any], str]] = [
            ("no_completed_at", {"job": stuck(completed_at=None)}, "missing_or_invalid_job_timestamps"),
            ("completed_before_start", {"job": stuck(completed_at="2026-12-16T21:13:58Z")},
             "missing_or_invalid_job_timestamps"),
            ("completed_after_the_run", {"job": stuck(completed_at="2026-12-16T21:15:04Z")}, "source_conflict_timestamp"),
            ("differs_from_the_row", {"job": stuck(completed_at="2026-12-16T21:14:08Z")}, "source_conflict_timestamp"),
            ("step_unfinished", {"job": with_last_step(status="in_progress", conclusion=None)}, "source_conflict_steps"),
            ("step_failed", {"job": with_last_step(conclusion="failure")}, "source_conflict_steps"),
            ("step_neutral", {"job": with_last_step(conclusion="neutral")}, "source_conflict_steps"),
            ("no_steps", {"job": stuck(steps=[])}, "source_conflict_steps"),
            ("only_skipped_steps", {"job": stuck(steps=skipped_steps)}, "source_conflict_steps"),
            ("list_says_completed", {"attempt_jobs": listed(_make_job_payload(), other_job)},
             "source_conflict_attempt_jobs"),
            ("only_the_list_is_stuck", {"job": _make_job_payload(), "attempt_jobs": listed(stuck(), other_job)},
             "source_conflict_attempt_jobs"),
            ("list_has_other_steps", {"attempt_jobs": listed(stuck(steps=_completed_steps()[:-1]), other_job)},
             "source_conflict_steps"),
            ("missing_from_the_list", {"attempt_jobs": listed(other_job)}, "missing_job_in_attempt_jobs"),
            ("list_lacks_another_row", {"attempt_jobs": listed(stuck())}, "missing_rollup_job_in_attempt_jobs"),
            ("another_job_is_stuck_too", {"attempt_jobs": listed(stuck(), dict(other_job, status="in_progress"))},
             "source_conflict_attempt_sibling_job"),
            ("another_job_failed", {"attempt_jobs": listed(stuck(), dict(other_job, conclusion="failure"))},
             "source_conflict_attempt_failure"),
        ]
        for label, responses, expected_unmet in cases:
            with self.subTest(label):
                self._assert_stuck_job(expected_unmet, **responses)

        # Controls: the untouched stuck job settles, also with a skipped step.
        self._assert_stuck_job(None)
        self._assert_stuck_job(None, job=with_last_step(conclusion="skipped"))

    def test_stuck_job_is_refused_before_its_status_is_considered(self) -> None:
        """An unfinished or newer run, or a job of something else, is reported
        as such; the stuck status never gets a say."""
        def stuck(**updates: Any) -> dict[str, Any]:
            return {**_make_job_payload(status="in_progress"), **updates}

        def observed(**updates: Any) -> dict[str, Any]:
            return _make_observation(ci_run=_make_run_payload(**updates))

        rerun = _make_run_payload(
            run_id=CI_RUN_ID + 1, status="in_progress", conclusion=None,
            created_at="2026-12-16T21:14:30Z", updated_at="2026-12-16T21:15:30Z",
        )
        cases: list[tuple[str, dict[str, Any], str]] = [
            ("run_unfinished", {"obs": observed(status="in_progress", conclusion=None)}, "run_not_completed_success"),
            ("re_read_run_unfinished", {"live_run": _make_run_payload(status="in_progress", conclusion=None)},
             "run_not_completed_success"),
            ("re_read_run_is_a_newer_attempt", {"live_run": _make_run_payload(run_attempt=2)}, "identity_mismatch_attempt"),
            ("newer_run", {"obs": _make_observation(extra_runs=[rerun])}, "run_superseded"),
            ("job_id", {"job": stuck(id=CONTRADICTORY_JOB_ID + 1)}, "identity_mismatch_job"),
            ("job_run", {"job": stuck(run_id=CI_RUN_ID + 1)}, "identity_mismatch_run"),
            ("job_attempt", {"job": stuck(run_attempt=2)}, "identity_mismatch_attempt"),
            ("job_head", {"job": stuck(head_sha=FOREIGN_SHA)}, "identity_mismatch_sha"),
            ("job_branch", {"job": stuck(head_branch=FOREIGN_BRANCH)}, "identity_mismatch_branch"),
            ("job_name", {"job": stuck(name="Something else")}, "identity_mismatch_name"),
            ("job_without_conclusion", {"job": stuck(conclusion=None)}, "job_still_running"),
            ("job_failed", {"job": stuck(conclusion="failure")}, "job_failed_or_cancelled"),
            # Only in_progress/success was approved; other pairs stay unresolved.
            ("job_queued", {"job": stuck(status="queued")}, "unresolved_job_status_conflict"),
            ("job_skipped", {"job": stuck(conclusion="skipped")}, "unresolved_job_status_conflict"),
        ]
        for label, config, expected_reason in cases:
            with self.subTest(label):
                self._assert_stuck_job(None, reason=expected_reason, **config)

    def test_stuck_job_needs_a_run_that_itself_concluded_success(self) -> None:
        for conclusion in ("neutral", "skipped"):
            with self.subTest(conclusion):
                run = _make_run_payload(conclusion=conclusion)
                self._assert_stuck_job("run_conclusion_not_success", obs=_make_observation(ci_run=run), live_run=run)

    def test_stuck_mandatory_checks_stay_pending(self) -> None:
        """The same job settles once GitHub reports it completed, so its name
        is the only thing that keeps it pending here."""
        self.assertEqual(
            MANDATORY_SUCCESS_CHECK_NAMES,
            {"ci-integ", "Commit trailers", "Runtime mirror guard", "Smoke acceptance"},
        )
        integ_job = _make_job_payload(
            run_id=INTEG_RUN_ID, job_id=INTEG_JOB_ID, name="ci-integ", workflow_name=INTEG_WORKFLOW_NAME,
            started_at="2026-12-16T21:16:32Z", completed_at="2026-12-16T21:16:35Z",
            steps=[{"number": 1, "name": "Aggregate", "status": "completed", "conclusion": "success"}],
        )
        integ_run = _make_observation()["workflowRuns"][1]
        for name in sorted(MANDATORY_SUCCESS_CHECK_NAMES):
            for job_status in ("in_progress", "completed"):
                with self.subTest(name=name, job_status=job_status):
                    obs = _make_observation()
                    first, _, integ_row = obs["statusCheckRollup"]
                    if name == "ci-integ":
                        first["status"], integ_row["status"] = "COMPLETED", "IN_PROGRESS"
                        fake_gh, _ = _make_fake_gh_json(
                            live_run=integ_run, run_id=INTEG_RUN_ID, job_id=INTEG_JOB_ID,
                            job=dict(integ_job, status=job_status),
                            attempt_jobs=[{"total_count": 1, "jobs": [dict(integ_job, status=job_status)]}],
                        )
                    else:
                        first["name"] = name
                        fake_gh, _ = _make_fake_gh_json(job=_make_job_payload(name=name, status=job_status))
                    reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
                    diag = reconciled["jobReconciliation"][0]
                    if job_status == "completed":
                        self.assertEqual(diag["reason"], "authoritative_job_completed")
                        self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "success")
                    else:
                        self.assertEqual(diag["reason"], "unresolved_job_status_conflict")
                        self.assertEqual(diag["unmet_condition"], "mandatory_check_name")
                        self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "running")

    def test_jobs_that_never_ran_do_not_count_as_timestamp_conflicts(self) -> None:
        """GitHub stamps a job skipped or cancelled before it got a runner with
        a completion ahead of its start. Every recent PR of this repo has such
        rows, in the target run, in the other workflow and in superseded runs."""
        prefix = "2026-12-16T21:"
        early, late = prefix + "14:20Z", prefix + "14:27Z"
        old_run = _make_run_payload(
            run_id=CI_RUN_ID - 1, conclusion="cancelled",
            created_at=prefix + "13:00Z", updated_at=prefix + "13:50Z",
        )
        draft_run = _make_run_payload(
            run_id=INTEG_RUN_ID - 100, workflow_id=INTEG_WORKFLOW_ID, name=INTEG_WORKFLOW_NAME, conclusion="cancelled",
            created_at=prefix + "13:00Z", updated_at=prefix + "13:50Z",
        )

        def row(run: dict[str, Any], name: str, job_id: int, started: str, completed: str, conclusion: str) -> dict[str, Any]:
            return {
                "__typename": "CheckRun", "name": name, "workflowName": run["name"], "status": "COMPLETED",
                "conclusion": conclusion, "startedAt": started, "completedAt": completed,
                "detailsUrl": _make_job_url(REPO, run["id"], job_id),
            }

        ci_run, integ_run = _make_observation()["workflowRuns"]
        draft_checkpoint = row(
            draft_run, "ci-integ (draft checkpoint)", 703, prefix + "13:30Z", prefix + "13:31Z", "SUCCESS")

        def reconcile(rows: list[dict[str, Any]], runs: list[dict[str, Any]], target_jobs: list[dict[str, Any]]) -> dict[str, Any]:
            target = _make_job_payload(status="in_progress")
            other = _make_job_payload(
                job_id=OTHER_CI_JOB_ID, name=OTHER_CI_JOB_NAME,
                started_at="2026-12-16T21:14:00Z", completed_at="2026-12-16T21:14:17Z",
            )
            jobs = [target, other, *target_jobs]
            fake_gh, _ = _make_fake_gh_json(job=target, attempt_jobs=[{"total_count": len(jobs), "jobs": jobs}])
            return reconcile_contradictory_action_checks(
                REPO, _make_observation(extra_checks=rows, extra_runs=runs), gh_json_fn=fake_gh)

        def target_job(conclusion: str, **updates: Any) -> dict[str, Any]:
            return {
                **_make_job_payload(
                    job_id=700, name="Optional job", conclusion=conclusion, started_at=late, completed_at=early, steps=[]),
                "created_at": late, **updates,
            }

        settles = [
            ("target_run", [row(ci_run, "Optional job", 700, late, early, "SKIPPED")], [], [target_job("skipped")]),
            ("other_workflow", [row(integ_run, "Optional job", 701, late, early, "SKIPPED")], [], []),
            ("superseded_run",
             [row(old_run, "Optional job", 702, prefix + "13:41Z", prefix + "13:40Z", "CANCELLED")], [old_run], []),
            ("draft_run_cancelled_while_waiting",
             [draft_checkpoint, row(draft_run, "lint", 704, prefix + "13:40Z", prefix + "13:40Z", "CANCELLED")],
             [draft_run], []),
        ]
        for label, rows, runs, target_jobs in settles:
            with self.subTest(label):
                reconciled = reconcile(rows, runs, target_jobs)
                self.assertTrue(reconciled["jobReconciliation"][0]["verified"], reconciled["jobReconciliation"])
                self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "success")

        refused = [
            ("a_job_that_ran_ends_before_it_starts",
             [row(integ_run, "Optional job", 701, late, early, "SUCCESS")], [], "source_conflict_timestamp"),
            ("skipped_outside_its_run",
             [row(integ_run, "Optional job", 701, late, prefix + "13:00Z", "SKIPPED")], [], "source_conflict_timestamp"),
            ("draft_run_really_ran_lint",
             [draft_checkpoint, row(draft_run, "lint", 704, prefix + "13:40Z", prefix + "13:41Z", "CANCELLED")],
             [draft_run], "draft_checkpoint_run"),
        ]
        for label, rows, runs, expected_reason in refused:
            with self.subTest(label):
                reconciled = reconcile(rows, runs, [])
                self.assertEqual(reconciled["jobReconciliation"][0]["reason"], expected_reason)
                self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "running")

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
        integ_run: dict[str, Any] | None = None,
        extra_checks: list[dict[str, Any]] | None = None,
        live_run: Any = None,
        job: Any = None,
        attempt_jobs: Any = None,
        attempt_number: int = CI_RUN_ATTEMPT,
        pr_view_mutator: Callable[[dict[str, Any]], None] | None = None,
    ) -> list[tuple[dict[str, Any], dict[str, Any]]]:
        """Mock only github_bus.gh_json across 4 consecutive observation rounds."""
        pr_view = _make_pr_view_payload(extra_checks=extra_checks)
        if pr_view_mutator is not None:
            pr_view_mutator(pr_view)
        runs_list = [
            _make_run_payload() if ci_run is None else ci_run,
            (
                _make_run_payload(
                    run_id=INTEG_RUN_ID,
                    workflow_id=INTEG_WORKFLOW_ID,
                    name=INTEG_WORKFLOW_NAME,
                    created_at="2026-12-16T21:13:57Z",
                    updated_at="2026-12-16T21:16:35Z",
                )
                if integ_run is None
                else integ_run
            ),
        ]
        if extra_runs:
            runs_list.extend(extra_runs)
        runs_payload = [{"workflow_runs": runs_list}]
        action_fake, _ = _make_fake_gh_json(
            live_run=live_run,
            job=job,
            attempt_jobs=attempt_jobs,
            attempt_number=attempt_number,
        )

        def fake_bus_gh_json(args: list[str]) -> Any:
            if args[:2] == ["pr", "view"]:
                return copy.deepcopy(pr_view)
            if args[:1] == ["api"] and "actions/runs?head_sha=" in args[1]:
                return copy.deepcopy(runs_payload)
            return action_fake(args)

        rounds: list[tuple[dict[str, Any], dict[str, Any]]] = []
        with mock.patch.object(github_bus, "gh_json", side_effect=fake_bus_gh_json):
            for _ in range(4):
                obs = _raw_candidate_observation()
                raw = copy.deepcopy(obs)
                rec = reconcile_contradictory_action_checks(REPO, obs)
                self.assertEqual(obs, raw)
                rounds.append((obs, rec))
            # What the bus itself returns is this same result.
            self.assertEqual(github_bus.candidate_pr_observation(REPO, PR_NUMBER), rec)
        return rounds

    def _assert_e2e_four_rounds(
        self,
        *,
        expected_before_status: str = "running",
        expected_after_status: str,
        expected_recovery: bool,
        expected_verified: bool,
        expected_check_status: str,
        expected_reason: str | None = None,
        failed_run_id: int | None = None,
        **kwargs: Any,
    ) -> list[tuple[dict[str, Any], dict[str, Any]]]:
        rounds = self._run_e2e_four_rounds(**kwargs)
        self.assertEqual(len(rounds), 4)
        for round_idx, (obs, rec) in enumerate(rounds, start=1):
            raw_obs = copy.deepcopy(obs)
            with self.subTest(round=round_idx):
                self.assertEqual(github_bus.candidate_ci_status(obs)[0], expected_before_status)
                self.assertEqual(github_bus.candidate_ci_status(rec)[0], expected_after_status)
                self.assertEqual(
                    github_bus.candidate_ci_recovery_observation_succeeded(
                        rec, failed_run_id=failed_run_id
                    )[0],
                    expected_recovery,
                )
                self.assertEqual(rec["statusCheckRollup"][0]["status"], expected_check_status)
                diag = rec["jobReconciliation"][0]
                self.assertEqual(diag["verified"], expected_verified)
                if expected_reason is not None:
                    self.assertEqual(diag["reason"], expected_reason)
                self.assertEqual(obs, raw_obs)
        return rounds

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
        self._assert_e2e_four_rounds(
            attempt_jobs=page(
                target,
                dict(sibling, status="in_progress", conclusion=None, completed_at=None, steps=[]),
            ),
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="source_conflict_attempt_sibling_job",
        )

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
                self._assert_e2e_four_rounds(
                    attempt_jobs=attempt_pages,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason=expected_reason,
                )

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
        self._assert_e2e_four_rounds(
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
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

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
        self._assert_e2e_four_rounds(
            attempt_jobs=page(target, sibling, skipped_no_ts),
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

    def test_f2_attempt_jobs_pagination_checks_unique_ids_and_duplicates(self) -> None:
        target = _make_job_payload()
        sibling = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:17Z",
        )

        # 4-round e2e: two pages repeating the identical target job while hiding the second job
        self._assert_e2e_four_rounds(
            attempt_jobs=[
                {"total_count": 2, "jobs": [copy.deepcopy(target)]},
                {"total_count": 2, "jobs": [copy.deepcopy(target)]},
            ],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="incomplete_attempt_jobs_pagination",
        )

        # Extra duplicate job across pages
        self._assert_e2e_four_rounds(
            attempt_jobs=[
                {"total_count": 2, "jobs": [copy.deepcopy(target), copy.deepcopy(sibling)]},
                {"total_count": 2, "jobs": [copy.deepcopy(target)]},
            ],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="incomplete_attempt_jobs_pagination",
        )

        # Conflicting duplicate ID across pages
        conflicting = copy.deepcopy(target)
        conflicting["steps"][2]["conclusion"] = "failure"
        self._assert_e2e_four_rounds(
            attempt_jobs=[
                {"total_count": 2, "jobs": [copy.deepcopy(target)]},
                {"total_count": 2, "jobs": [conflicting]},
            ],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="conflicting_attempt_jobs_snapshot",
        )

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
        self._assert_e2e_four_rounds(
            job=target,
            attempt_jobs=[{"total_count": 2, "jobs": [failed_step_attempt, sibling]}],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="source_conflict_steps",
        )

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
                self._assert_e2e_four_rounds(
                    job=single_job,
                    attempt_jobs=[{"total_count": 2, "jobs": [attempt_job, sibling]}],
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="source_conflict_steps",
                )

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
        self._assert_e2e_four_rounds(
            job=ok_single,
            attempt_jobs=[{"total_count": 2, "jobs": [ok_attempt, sibling]}],
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

    def test_f4_repo_run_identity_and_pr_association_contradictions(self) -> None:
        base_run = _make_run_payload()
        foreign_api_url = _make_run_payload(repo=FOREIGN_REPO)["url"]

        # 4-round e2e: obs_run.url pointing to foreign repo
        self._assert_e2e_four_rounds(
            ci_run=dict(base_run, url=foreign_api_url),
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="identity_mismatch_repo",
        )

        # 4-round e2e: live_run.repository.full_name pointing to foreign repo while html_url matches
        self._assert_e2e_four_rounds(
            live_run=dict(base_run, repository={"full_name": FOREIGN_REPO}),
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="identity_mismatch_repo",
        )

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
                self._assert_e2e_four_rounds(
                    ci_run=ci_run_override,
                    live_run=live_override,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="identity_mismatch_repo",
                )

        # 4-round e2e: mutually exclusive PR association (#3744 only on PR #3743)
        pr_3744_run = dict(base_run, event="pull_request", pull_requests=[{"number": PR_NUMBER + 1}])
        self._assert_e2e_four_rounds(
            ci_run=pr_3744_run,
            live_run=pr_3744_run,
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="identity_mismatch_pull_requests",
        )

        # live_run omits pull_requests while obs_run lists #3743
        live_no_prs = copy.deepcopy(base_run)
        del live_no_prs["pull_requests"]
        self._assert_e2e_four_rounds(
            live_run=live_no_prs,
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="identity_mismatch_pull_requests",
        )

        # Positive control: valid repository full_name and pull_requests
        valid_repo_run = dict(base_run, repository={"full_name": REPO})
        self._assert_e2e_four_rounds(
            ci_run=valid_repo_run,
            live_run=valid_repo_run,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

        # Positive control: push event with empty pull_requests on both sources
        # (recovery remains True here because sibling INTEG_RUN_ID still carries PR_NUMBER)
        push_run = dict(base_run, event="push", pull_requests=[])
        self._assert_e2e_four_rounds(
            ci_run=push_run,
            live_run=push_run,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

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
                self._assert_e2e_four_rounds(
                    extra_runs=[newer_bad],
                    live_run=dict(base_run, created_at="2026-12-16T21:13:45Z"),
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="source_conflict_run_created_at",
                )

                # Control A: both sources report :45Z -> superseded, native failure
                run_45 = dict(base_run, created_at="2026-12-16T21:13:45Z")
                self._assert_e2e_four_rounds(
                    ci_run=run_45,
                    extra_runs=[newer_bad],
                    live_run=run_45,
                    expected_before_status="failure",
                    expected_after_status="failure",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="run_superseded",
                )

                # Control B: both sources report :56Z (equivalent +08:00 tz on live) -> success
                live_56_tz = dict(base_run, created_at="2026-12-17T05:13:56+08:00")
                self._assert_e2e_four_rounds(
                    extra_runs=[newer_bad],
                    live_run=live_56_tz,
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=True,
                    expected_check_status="COMPLETED",
                    expected_reason="authoritative_job_completed",
                )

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

    # ── Codex2 PR #4107 review round 2 regressions (G1–G5) ────────────────

    def test_g1_bidirectional_run_job_rollup_validation_and_consistent_duplicates(self) -> None:
        target = _make_job_payload()
        sibling = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:17Z",
        )

        # G1a: sibling check in same run points to foreign repo
        def foreign_sibling_url(pr_view: dict[str, Any]) -> None:
            pr_view["statusCheckRollup"][1]["detailsUrl"] = _make_job_url(
                FOREIGN_REPO, CI_RUN_ID, OTHER_CI_JOB_ID
            )

        self._assert_e2e_four_rounds(
            pr_view_mutator=foreign_sibling_url,
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="identity_mismatch_repo",
        )

        # G1b: attempt jobs list claims total_count=1 and omits observed sibling job
        self._assert_e2e_four_rounds(
            attempt_jobs=[{"total_count": 1, "jobs": [copy.deepcopy(target)]}],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="missing_rollup_job_in_attempt_jobs",
        )

        # G1c: duplicate rollup row for same target job_id with conflicting conclusion or identity
        base_target_row = _make_pr_view_payload()["statusCheckRollup"][0]
        for label, extra_row in [
            ("conflicting_skipped", dict(base_target_row, status="COMPLETED", conclusion="SKIPPED")),
            ("different_name", dict(base_target_row, status="COMPLETED", conclusion="SUCCESS", name="Different check")),
            ("different_workflow", dict(base_target_row, status="COMPLETED", conclusion="SUCCESS", workflowName="Other CI")),
        ]:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    extra_checks=[extra_row],
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="source_conflict_sibling_check",
                )

        # Positive control 1: consistent duplicate rollup row for target job_id
        for label, dup_status in [
            ("duplicate_in_progress_success", "IN_PROGRESS"),
            ("duplicate_completed_success", "COMPLETED"),
        ]:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    extra_checks=[dict(base_target_row, status=dup_status, conclusion="SUCCESS")],
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=True,
                    expected_check_status="COMPLETED",
                    expected_reason="authoritative_job_completed",
                )

        # Positive control 2: legitimate skipped sibling job omitted from rollup
        skipped_sibling = _make_job_payload(
            job_id=153807247999,
            name="Optional skipped check",
            status="completed",
            conclusion="skipped",
            started_at=None,
            completed_at=None,
            steps=[],
        )
        self._assert_e2e_four_rounds(
            attempt_jobs=[{"total_count": 3, "jobs": [copy.deepcopy(target), copy.deepcopy(sibling), skipped_sibling]}],
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

    def test_g2_pr_head_repo_id_and_attempt_url_contradictions(self) -> None:
        base_run = _make_run_payload()

        # G2a: PR head sha/ref contradictions
        for label, ci_override, live_override, expected_reason in [
            (
                "live_pr_head_sha_foreign",
                None,
                dict(base_run, pull_requests=[{"number": PR_NUMBER, "head": {"sha": FOREIGN_SHA}}]),
                "identity_mismatch_pull_requests",
            ),
            (
                "obs_pr_head_sha_foreign",
                dict(base_run, pull_requests=[{"number": PR_NUMBER, "head": {"sha": FOREIGN_SHA}}]),
                None,
                "identity_mismatch_pull_requests",
            ),
            (
                "live_pr_head_ref_foreign",
                None,
                dict(base_run, pull_requests=[{"number": PR_NUMBER, "head": {"ref": FOREIGN_BRANCH}}]),
                "identity_mismatch_pull_requests",
            ),
            (
                "obs_vs_live_repository_id_mismatch",
                dict(base_run, repository={"id": 1001, "full_name": REPO}),
                dict(base_run, repository={"id": 2002, "full_name": REPO}),
                "identity_mismatch_repo",
            ),
            # G2b: attempt URL contradictions
            (
                "attempt_1_jobs_url_points_to_2",
                None,
                dict(base_run, jobs_url=f"{base_run['url']}/attempts/2/jobs"),
                "identity_mismatch_attempt",
            ),
            (
                "attempt_1_previous_attempt_url_points_to_2",
                None,
                dict(base_run, previous_attempt_url=f"{base_run['url']}/attempts/2"),
                "identity_mismatch_attempt",
            ),
            (
                "attempt_1_previous_attempt_url_points_to_1",
                None,
                dict(base_run, previous_attempt_url=f"{base_run['url']}/attempts/1"),
                "identity_mismatch_attempt",
            ),
        ]:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    ci_run=ci_override,
                    live_run=live_override,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason=expected_reason,
                )

        # attempt 2 previous_attempt_url pointing to 2 (self)
        r2_bad = _make_run_payload(run_attempt=2)
        r2_bad["previous_attempt_url"] = f"{r2_bad['url']}/attempts/2"
        self._assert_e2e_four_rounds(
            ci_run=r2_bad,
            live_run=r2_bad,
            job=_make_job_payload(run_attempt=2),
            attempt_number=2,
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="identity_mismatch_attempt",
        )

        # Positive control: valid attempt 2 pointing previous_attempt_url to 1, matching repo id & PR head
        r2_ok = _make_run_payload(run_attempt=2)
        r2_ok["jobs_url"] = f"{r2_ok['url']}/attempts/2/jobs"
        r2_ok["previous_attempt_url"] = f"{r2_ok['url']}/attempts/1"
        r2_ok["repository"] = {"id": 1001, "full_name": REPO}
        r2_ok["pull_requests"] = [
            {
                "number": PR_NUMBER,
                "head": {
                    "sha": HEAD_SHA,
                    "ref": BRANCH,
                    "repo": {
                        "id": 1001,
                        "name": "example-repo",
                        "url": f"https://api.github.com/repos/{REPO}",
                    },
                },
            }
        ]
        self._assert_e2e_four_rounds(
            ci_run=r2_ok,
            live_run=r2_ok,
            job=_make_job_payload(run_attempt=2),
            attempt_number=2,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

    def test_g3_unassociated_pull_request_runs_and_empty_target_prs(self) -> None:
        base_run = _make_run_payload()

        variants = [
            ("failure", "completed", "failure", "failure"),
            ("cancelled", "completed", "cancelled", "failure"),
            ("in_progress", "in_progress", None, "running"),
        ]
        for label, status, conclusion, restored_status in variants:
            newer_run = _make_run_payload(
                run_id=CI_RUN_ID + 1,
                created_at="2026-12-16T21:14:18Z",
                updated_at="2026-12-16T21:14:21Z",
                status=status,
                conclusion=conclusion,
            )
            with self.subTest(case=f"unassociated_{label}"):
                self._assert_e2e_four_rounds(
                    extra_runs=[dict(newer_run, pull_requests=[])],
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="unassociated_pull_request_run",
                )
            with self.subTest(case=f"restored_{label}"):
                self._assert_e2e_four_rounds(
                    extra_runs=[newer_run],
                    expected_before_status=restored_status,
                    expected_after_status=restored_status,
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="run_superseded",
                )

        # Target PR run itself with pull_requests=[] on both obs and live
        empty_pr_target = dict(base_run, event="pull_request", pull_requests=[])
        self._assert_e2e_four_rounds(
            ci_run=empty_pr_target,
            live_run=empty_pr_target,
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="identity_mismatch_pull_requests",
        )

        # Positive control 1: target push event with pull_requests=[]
        # (recovery remains True here because sibling INTEG_RUN_ID still carries PR_NUMBER)
        push_target = dict(base_run, event="push", pull_requests=[])
        self._assert_e2e_four_rounds(
            ci_run=push_target,
            live_run=push_target,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

        # Positive control 2: extra newer push run with pull_requests=[] alongside target PR run
        newer_push = _make_run_payload(
            run_id=CI_RUN_ID + 2,
            event="push",
            created_at="2026-12-16T21:14:18Z",
            updated_at="2026-12-16T21:14:21Z",
            status="completed",
            conclusion="failure",
        )
        newer_push["pull_requests"] = []
        self._assert_e2e_four_rounds(
            extra_runs=[newer_push],
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

        # Positive control 3: extra newer pull_request run explicitly belonging to another PR
        other_pr_failed = _make_run_payload(
            run_id=CI_RUN_ID + 3,
            event="pull_request",
            pr_number=PR_NUMBER + 1,
            created_at="2026-12-16T21:14:18Z",
            updated_at="2026-12-16T21:14:21Z",
            status="completed",
            conclusion="failure",
        )
        self._assert_e2e_four_rounds(
            extra_runs=[other_pr_failed],
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

    def test_g4_temporal_ordering_across_run_job_and_steps(self) -> None:
        base_run = _make_run_payload()

        # Both created_at=21:14:25Z while job completed_at=21:14:07Z with newer failure/cancelled runs
        for bad_conclusion in ("failure", "cancelled"):
            with self.subTest(case=f"late_created_at_{bad_conclusion}"):
                bad_run = _make_run_payload(
                    run_id=CI_RUN_ID + 1,
                    created_at="2026-12-16T21:14:18Z",
                    updated_at="2026-12-16T21:14:21Z",
                    conclusion=bad_conclusion,
                )
                late_run = dict(base_run, created_at="2026-12-16T21:14:25Z")
                self._assert_e2e_four_rounds(
                    ci_run=late_run,
                    extra_runs=[bad_run],
                    live_run=late_run,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="source_conflict_timestamp",
                )

        # Attempt 2 run_started_at later than job completed_at
        r2_late_start = _make_run_payload(
            run_attempt=2,
            created_at=CREATED_AT,
            updated_at="2026-12-16T21:21:00Z",
        )
        r2_late_start["run_started_at"] = "2026-12-16T21:20:00Z"
        self._assert_e2e_four_rounds(
            ci_run=r2_late_start,
            live_run=r2_late_start,
            job=_make_job_payload(run_attempt=2),
            attempt_number=2,
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="source_conflict_timestamp",
        )

        # Both single job and attempt job have last step completed at 22:15:10Z (> job completed_at)
        late_steps = _completed_steps()
        late_steps[-1]["completed_at"] = "2026-12-16T22:15:10Z"
        late_step_job = _make_job_payload(steps=late_steps)
        sibling = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:17Z",
        )
        self._assert_e2e_four_rounds(
            job=late_step_job,
            attempt_jobs=[{"total_count": 2, "jobs": [copy.deepcopy(late_step_job), sibling]}],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="source_conflict_steps",
        )

        # Step started_at earlier than job started_at
        early_steps = _completed_steps()
        early_steps[0]["started_at"] = "2026-12-16T21:13:58Z"
        early_step_job = _make_job_payload(steps=early_steps)
        self._assert_e2e_four_rounds(
            job=early_step_job,
            attempt_jobs=[{"total_count": 2, "jobs": [copy.deepcopy(early_step_job), sibling]}],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="source_conflict_steps",
        )

        # Positive control 1: equivalent UTC offsets across run, job, and steps
        tz_run = dict(base_run, created_at="2026-12-17T05:13:56+08:00", updated_at="2026-12-17T05:15:03+08:00")
        tz_steps = _completed_steps()
        for step in tz_steps:
            step["started_at"] = step["started_at"].replace("Z", "+00:00")
            step["completed_at"] = step["completed_at"].replace("Z", "+00:00")
        tz_job = _make_job_payload(
            started_at="2026-12-17T05:13:59+08:00",
            completed_at="2026-12-17T05:14:07+08:00",
            steps=tz_steps,
        )
        self._assert_e2e_four_rounds(
            ci_run=tz_run,
            live_run=dict(base_run, created_at=CREATED_AT, updated_at=UPDATED_AT),
            job=tz_job,
            attempt_jobs=[{"total_count": 2, "jobs": [_make_job_payload(), sibling]}],
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

        # Positive control 2: normal attempt 2 rerun with consistent timestamps and attempt URLs
        rerun_run = _make_run_payload(
            run_attempt=2,
            created_at=CREATED_AT,
            updated_at="2026-12-16T21:21:00Z",
        )
        rerun_run["run_started_at"] = "2026-12-16T21:20:00Z"
        rerun_run["jobs_url"] = f"{rerun_run['url']}/attempts/2/jobs"
        rerun_run["previous_attempt_url"] = f"{rerun_run['url']}/attempts/1"
        rerun_steps = [
            {
                "name": "Set up job",
                "status": "completed",
                "conclusion": "success",
                "number": 1,
                "started_at": "2026-12-16T21:20:03Z",
                "completed_at": "2026-12-16T21:20:05Z",
            },
            {
                "name": "Complete job",
                "status": "completed",
                "conclusion": "success",
                "number": 2,
                "started_at": "2026-12-16T21:20:06Z",
                "completed_at": "2026-12-16T21:20:15Z",
            },
        ]
        rerun_target = _make_job_payload(
            run_attempt=2,
            started_at="2026-12-16T21:20:02Z",
            completed_at="2026-12-16T21:20:20Z",
            steps=rerun_steps,
        )
        rerun_sibling = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            run_attempt=2,
            started_at="2026-12-16T21:20:02Z",
            completed_at="2026-12-16T21:20:18Z",
            steps=[dict(rerun_steps[0]), dict(rerun_steps[1])],
        )

        def update_rerun_checks(pr_view: dict[str, Any]) -> None:
            pr_view["statusCheckRollup"][0]["startedAt"] = "2026-12-16T21:20:02Z"
            pr_view["statusCheckRollup"][0]["completedAt"] = "2026-12-16T21:20:20Z"
            pr_view["statusCheckRollup"][1]["startedAt"] = "2026-12-16T21:20:02Z"
            pr_view["statusCheckRollup"][1]["completedAt"] = "2026-12-16T21:20:18Z"

        self._assert_e2e_four_rounds(
            ci_run=rerun_run,
            live_run=rerun_run,
            job=rerun_target,
            attempt_jobs=[{"total_count": 2, "jobs": [copy.deepcopy(rerun_target), rerun_sibling]}],
            attempt_number=2,
            pr_view_mutator=update_rerun_checks,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

    def test_g5_overlong_numeric_ids_in_urls_rejected_without_raising(self) -> None:
        huge = "9" * 4301
        base_run = _make_run_payload()
        base_job = _make_job_payload()

        cases = [
            ("job_check_run_url", None, dict(base_job, check_run_url=f"https://api.github.com/repos/{REPO}/check-runs/{huge}")),
            ("job_api_url", None, dict(base_job, url=f"https://api.github.com/repos/{REPO}/actions/jobs/{huge}")),
            ("job_run_url", None, dict(base_job, run_url=f"https://api.github.com/repos/{REPO}/actions/runs/{huge}")),
            ("job_html_url", None, dict(base_job, html_url=f"https://github.com/{REPO}/actions/runs/{CI_RUN_ID}/job/{huge}")),
            ("live_run_jobs_url", dict(base_run, jobs_url=f"https://api.github.com/repos/{REPO}/actions/runs/{huge}/jobs"), None),
            ("live_run_workflow_url", dict(base_run, workflow_url=f"https://api.github.com/repos/{REPO}/actions/workflows/{huge}"), None),
            ("live_run_pr_url", dict(base_run, pull_requests=[{"number": PR_NUMBER, "url": f"https://api.github.com/repos/{REPO}/pulls/{huge}"}]), None),
        ]
        for label, live_override, job_override in cases:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    live_run=live_override,
                    job=job_override,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                )

        # Direct call with 4301-digit detailsUrl on target check.
        # Note: read-only github_bus._check_run_job_id (L1557) does unguarded int(match[1]),
        # so assert reconciler output directly here and record that gap for Supervisor wiring.
        obs = _make_observation()
        obs["statusCheckRollup"][0]["detailsUrl"] = (
            f"https://github.com/{REPO}/actions/runs/{CI_RUN_ID}/job/{huge}"
        )
        raw = copy.deepcopy(obs)
        fake_gh, calls = _make_fake_gh_json()
        rec = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
        self.assertEqual(obs, raw)
        self.assertEqual(calls, [])
        self.assertEqual(rec["statusCheckRollup"][0]["status"], "IN_PROGRESS")
        self.assertFalse(rec["jobReconciliation"][0]["verified"])
        self.assertEqual(rec["jobReconciliation"][0]["reason"], "invalid_job_details_url")

    # ── Codex2 PR #4107 review round 3 regressions (H1–H4) ────────────────

    def test_h1_later_in_place_rerun_blocks_old_success_while_preserving_controls(self) -> None:
        earlier_id = CI_RUN_ID - 1
        base_run = _make_run_payload()

        # 1. Earlier-created run rerun in-place at attempt 2 after target finished
        #    with failure / cancelled / in_progress, with and without same-name check.
        for label, status, conclusion in [
            ("failure", "completed", "failure"),
            ("cancelled", "completed", "cancelled"),
            ("in_progress", "in_progress", None),
        ]:
            rerun = _make_run_payload(
                run_id=earlier_id,
                created_at="2026-12-16T21:13:50Z",
                updated_at="2026-12-16T21:21:00Z",
                run_attempt=2,
                status=status,
                conclusion=conclusion,
            )
            rerun["run_started_at"] = "2026-12-16T21:20:00Z"
            failed_id = earlier_id if conclusion in ("failure", "cancelled") else None
            with self.subTest(case=f"no_check_{label}"):
                self._assert_e2e_four_rounds(
                    extra_runs=[rerun],
                    failed_run_id=failed_id,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="run_superseded_by_later_rerun",
                )
            with self.subTest(case=f"with_same_name_check_{label}"):
                same_name_check = {
                    "__typename": "CheckRun",
                    "name": CONTRADICTORY_JOB_NAME,
                    "workflowName": CI_WORKFLOW_NAME,
                    "status": "COMPLETED" if status == "completed" else "IN_PROGRESS",
                    "conclusion": conclusion.upper() if conclusion else None,
                    "startedAt": "2026-12-16T21:20:05Z",
                    "completedAt": "2026-12-16T21:20:55Z" if status == "completed" else None,
                    "detailsUrl": _make_job_url(REPO, earlier_id, CONTRADICTORY_JOB_ID - 10),
                }
                self._assert_e2e_four_rounds(
                    extra_runs=[rerun],
                    extra_checks=[same_name_check],
                    failed_run_id=failed_id,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="run_superseded_by_later_rerun",
                )

        # 2. Attempt-2 later rerun with run_started_at omitted and updated_at after target
        no_start_rerun = _make_run_payload(
            run_id=earlier_id,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:21:00Z",
            run_attempt=2,
            status="completed",
            conclusion="failure",
        )
        self._assert_e2e_four_rounds(
            extra_runs=[no_start_rerun],
            failed_run_id=earlier_id,
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="run_superseded_by_later_rerun",
        )

        # 3. Unassociated PR run (pull_requests=[]) with earlier created_at and later attempt-2 rerun
        unassoc_rerun = _make_run_payload(
            run_id=earlier_id,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:21:00Z",
            run_attempt=2,
            status="completed",
            conclusion="failure",
        )
        unassoc_rerun["run_started_at"] = "2026-12-16T21:20:00Z"
        unassoc_rerun["pull_requests"] = []
        self._assert_e2e_four_rounds(
            extra_runs=[unassoc_rerun],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="unassociated_pull_request_run",
        )

        # 4. Positive controls: genuinely earlier finished failures (attempt 1 and attempt 2)
        old_attempt1_fail = _make_run_payload(
            run_id=earlier_id,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:13:54Z",
            run_attempt=1,
            status="completed",
            conclusion="failure",
        )
        self._assert_e2e_four_rounds(
            extra_runs=[old_attempt1_fail],
            failed_run_id=earlier_id,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

        old_attempt2_fail = _make_run_payload(
            run_id=earlier_id,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:13:54Z",
            run_attempt=2,
            status="completed",
            conclusion="failure",
        )
        old_attempt2_fail["run_started_at"] = "2026-12-16T21:13:52Z"
        self._assert_e2e_four_rounds(
            extra_runs=[old_attempt2_fail],
            failed_run_id=earlier_id,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

        # 5. Positive control: old attempt-1 run whose job merely started late must NOT overturn target
        old_late_job_run = _make_run_payload(
            run_id=earlier_id,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:16:00Z",
            run_attempt=1,
            status="completed",
            conclusion="failure",
        )
        old_late_job_check = {
            "__typename": "CheckRun",
            "name": CONTRADICTORY_JOB_NAME,
            "workflowName": CI_WORKFLOW_NAME,
            "status": "COMPLETED",
            "conclusion": "FAILURE",
            "startedAt": "2026-12-16T21:15:30Z",
            "completedAt": "2026-12-16T21:15:55Z",
            "detailsUrl": _make_job_url(REPO, earlier_id, CONTRADICTORY_JOB_ID - 11),
        }
        self._assert_e2e_four_rounds(
            extra_runs=[old_late_job_run],
            extra_checks=[old_late_job_check],
            failed_run_id=earlier_id,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

        # 6a. Positive control: target itself is a normal successful attempt-2 rerun starting after earlier attempt-2 failure
        earlier_a2_fail = _make_run_payload(
            run_id=earlier_id,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:21:00Z",
            run_attempt=2,
            status="completed",
            conclusion="failure",
        )
        earlier_a2_fail["run_started_at"] = "2026-12-16T21:20:00Z"
        target_a2_ok = _make_run_payload(
            run_attempt=2,
            created_at=CREATED_AT,
            updated_at="2026-12-16T21:26:00Z",
            status="completed",
            conclusion="success",
        )
        target_a2_ok["run_started_at"] = "2026-12-16T21:25:00Z"
        target_a2_ok["jobs_url"] = f"{target_a2_ok['url']}/attempts/2/jobs"
        target_a2_ok["previous_attempt_url"] = f"{target_a2_ok['url']}/attempts/1"
        a2_steps = [
            {
                "name": "Set up job",
                "status": "completed",
                "conclusion": "success",
                "number": 1,
                "started_at": "2026-12-16T21:25:03Z",
                "completed_at": "2026-12-16T21:25:05Z",
            },
            {
                "name": "Complete job",
                "status": "completed",
                "conclusion": "success",
                "number": 2,
                "started_at": "2026-12-16T21:25:06Z",
                "completed_at": "2026-12-16T21:25:15Z",
            },
        ]
        target_a2_job = _make_job_payload(
            run_attempt=2,
            started_at="2026-12-16T21:25:02Z",
            completed_at="2026-12-16T21:25:20Z",
            steps=a2_steps,
        )
        sibling_a2_job = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            run_attempt=2,
            started_at="2026-12-16T21:25:02Z",
            completed_at="2026-12-16T21:25:18Z",
            steps=[dict(a2_steps[0]), dict(a2_steps[1])],
        )

        def mutate_a2(pr_view: dict[str, Any]) -> None:
            pr_view["statusCheckRollup"][0]["startedAt"] = "2026-12-16T21:25:02Z"
            pr_view["statusCheckRollup"][0]["completedAt"] = "2026-12-16T21:25:20Z"
            pr_view["statusCheckRollup"][1]["startedAt"] = "2026-12-16T21:25:02Z"
            pr_view["statusCheckRollup"][1]["completedAt"] = "2026-12-16T21:25:18Z"

        self._assert_e2e_four_rounds(
            ci_run=target_a2_ok,
            extra_runs=[earlier_a2_fail],
            live_run=target_a2_ok,
            job=target_a2_job,
            attempt_jobs=[{"total_count": 2, "jobs": [copy.deepcopy(target_a2_job), sibling_a2_job]}],
            attempt_number=2,
            pr_view_mutator=mutate_a2,
            failed_run_id=earlier_id,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

        # 6b. Positive control: earlier-created run with attempt 2 finishing cleanly completed/success
        earlier_a2_success = _make_run_payload(
            run_id=earlier_id,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:21:00Z",
            run_attempt=2,
            status="completed",
            conclusion="success",
        )
        earlier_a2_success["run_started_at"] = "2026-12-16T21:20:00Z"
        self._assert_e2e_four_rounds(
            extra_runs=[earlier_a2_success],
            failed_run_id=earlier_id,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )
        self.assertIsNotNone(base_run)

    def test_h2_other_run_pr_association_contradictions(self) -> None:
        # 1. Exact H2 reproducer: number=3744 vs api url pointing to #3743
        h2_bad = _make_run_payload(
            run_id=CI_RUN_ID + 1,
            created_at="2026-12-16T21:14:18Z",
            conclusion="failure",
            pr_number=PR_NUMBER + 1,
        )
        h2_bad["pull_requests"][0]["url"] = f"https://api.github.com/repos/{REPO}/pulls/{PR_NUMBER}"
        self._assert_e2e_four_rounds(
            extra_runs=[h2_bad],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="identity_mismatch_pull_requests",
        )

        # 2. Contradictory html_url (number=3744 vs html_url pointing to #3743)
        h2_html_bad = _make_run_payload(
            run_id=CI_RUN_ID + 1,
            created_at="2026-12-16T21:14:18Z",
            conclusion="failure",
            pr_number=PR_NUMBER + 1,
        )
        h2_html_bad["pull_requests"][0]["html_url"] = f"https://github.com/{REPO}/pull/{PR_NUMBER}"
        self._assert_e2e_four_rounds(
            extra_runs=[h2_html_bad],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="identity_mismatch_pull_requests",
        )

        # 3. Foreign repo PR url on other run
        h2_foreign_repo = _make_run_payload(
            run_id=CI_RUN_ID + 1,
            created_at="2026-12-16T21:14:18Z",
            conclusion="failure",
            pr_number=PR_NUMBER + 1,
        )
        h2_foreign_repo["pull_requests"][0]["url"] = (
            f"https://api.github.com/repos/{FOREIGN_REPO}/pulls/{PR_NUMBER + 1}"
        )
        self._assert_e2e_four_rounds(
            extra_runs=[h2_foreign_repo],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="identity_mismatch_repo",
        )

        # 4. Positive control: both number and url point to #3744
        h2_other_pr = _make_run_payload(
            run_id=CI_RUN_ID + 1,
            created_at="2026-12-16T21:14:18Z",
            conclusion="failure",
            pr_number=PR_NUMBER + 1,
        )
        h2_other_pr["pull_requests"][0]["url"] = (
            f"https://api.github.com/repos/{REPO}/pulls/{PR_NUMBER + 1}"
        )
        self._assert_e2e_four_rounds(
            extra_runs=[h2_other_pr],
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

        # 5. Control: both number and url point to #3743 -> native failure
        h2_same_pr = _make_run_payload(
            run_id=CI_RUN_ID + 1,
            created_at="2026-12-16T21:14:18Z",
            conclusion="failure",
            pr_number=PR_NUMBER,
        )
        h2_same_pr["pull_requests"][0]["url"] = (
            f"https://api.github.com/repos/{REPO}/pulls/{PR_NUMBER}"
        )
        self._assert_e2e_four_rounds(
            extra_runs=[h2_same_pr],
            expected_before_status="failure",
            expected_after_status="failure",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="run_superseded",
        )

    def test_h3_adopted_actions_links_and_known_runs_repo_identity(self) -> None:
        base_integ = _make_run_payload(
            run_id=INTEG_RUN_ID,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:13:57Z",
            updated_at="2026-12-16T21:16:35Z",
        )

        # 1. Exact H3 reproducer: ci-integ detailsUrl points to FOREIGN_REPO while run.html_url matches REPO
        def foreign_integ_details(pr_view: dict[str, Any]) -> None:
            pr_view["statusCheckRollup"][2]["detailsUrl"] = _make_job_url(
                FOREIGN_REPO, INTEG_RUN_ID, INTEG_JOB_ID
            )

        self._assert_e2e_four_rounds(
            integ_run=dict(base_integ, run_attempt=2),
            pr_view_mutator=foreign_integ_details,
            failed_run_id=INTEG_RUN_ID,
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="identity_mismatch_repo",
        )

        # 2. Same-repo detailsUrl but integ run html_url / repository points to FOREIGN_REPO
        for label, bad_integ in [
            (
                "integ_html_url_foreign",
                dict(base_integ, html_url=f"https://github.com/{FOREIGN_REPO}/actions/runs/{INTEG_RUN_ID}"),
            ),
            (
                "integ_repository_foreign",
                dict(base_integ, repository={"full_name": FOREIGN_REPO}),
            ),
        ]:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    integ_run=bad_integ,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="identity_mismatch_repo",
                )

        # 3. Retained other-workflow check with run-level foreign Actions URLs
        sec_run_id = INTEG_RUN_ID + 50
        sec_run = _make_run_payload(
            run_id=sec_run_id,
            workflow_id=INTEG_WORKFLOW_ID + 50,
            name="Security",
            created_at="2026-12-16T21:13:58Z",
            updated_at="2026-12-16T21:16:30Z",
        )
        for label, foreign_url in [
            ("run_level_url", f"https://github.com/{FOREIGN_REPO}/actions/runs/{sec_run_id}"),
            ("attempt_level_url", f"https://github.com/{FOREIGN_REPO}/actions/runs/{sec_run_id}/attempts/2"),
        ]:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    extra_runs=[sec_run],
                    extra_checks=[
                        {
                            "__typename": "CheckRun",
                            "name": "Security scan",
                            "workflowName": "Security",
                            "status": "COMPLETED",
                            "conclusion": "SUCCESS",
                            "startedAt": "2026-12-16T21:14:00Z",
                            "completedAt": "2026-12-16T21:16:20Z",
                            "detailsUrl": foreign_url,
                        }
                    ],
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="identity_mismatch_repo",
                )

        # 4. Positive control: normal same-repo workflow + external non-Actions checks + empty detailsUrl
        self._assert_e2e_four_rounds(
            extra_runs=[sec_run],
            extra_checks=[
                {
                    "__typename": "CheckRun",
                    "name": "Security scan",
                    "workflowName": "Security",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-12-16T21:14:00Z",
                    "completedAt": "2026-12-16T21:16:20Z",
                    "detailsUrl": _make_job_url(REPO, sec_run_id, INTEG_JOB_ID + 50),
                },
                {
                    "__typename": "StatusContext",
                    "name": "codecov/project",
                    "workflowName": "",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-12-16T21:14:00Z",
                    "completedAt": "2026-12-16T21:16:20Z",
                    "detailsUrl": f"https://app.codecov.io/gh/{FOREIGN_REPO}/pull/{PR_NUMBER}",
                },
                {
                    "__typename": "CheckRun",
                    "name": "External CI",
                    "workflowName": "External",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-12-16T21:14:00Z",
                    "completedAt": "2026-12-16T21:16:20Z",
                    "detailsUrl": "https://ci.external.example/build/1",
                },
                {
                    "__typename": "CheckRun",
                    "name": "No-URL Check",
                    "workflowName": "Manual",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-12-16T21:14:00Z",
                    "completedAt": "2026-12-16T21:16:20Z",
                    "detailsUrl": "",
                },
            ],
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

    def test_h4_optional_run_job_identity_and_created_at_contradictions(self) -> None:
        base_run = _make_run_payload()
        base_job = _make_job_payload()
        sibling = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:17Z",
        )

        # 1. H4a: obs/live head_commit.id mismatch and obs head_commit.id foreign
        for label, ci_ov, live_ov in [
            (
                "live_head_commit_foreign",
                dict(base_run, head_commit={"id": HEAD_SHA}),
                dict(base_run, head_commit={"id": FOREIGN_SHA}),
            ),
            (
                "obs_head_commit_foreign",
                dict(base_run, head_commit={"id": FOREIGN_SHA}),
                None,
            ),
        ]:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    ci_run=ci_ov,
                    live_run=live_ov,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="identity_mismatch_sha",
                )

        # 2. H4b: job created_at > completed_at on both sources, < run.created_at,
        #    between started_at and completed_at, and single vs attempt mismatch
        for label, single_job, attempt_job in [
            (
                "both_created_after_completed",
                dict(base_job, created_at="2026-12-16T21:40:00Z"),
                dict(base_job, created_at="2026-12-16T21:40:00Z"),
            ),
            (
                "created_before_run_created",
                dict(base_job, created_at="2026-12-16T21:13:50Z"),
                dict(base_job, created_at="2026-12-16T21:13:50Z"),
            ),
            (
                "created_between_started_and_completed",
                dict(base_job, created_at="2026-12-16T21:14:03Z"),
                dict(base_job, created_at="2026-12-16T21:14:03Z"),
            ),
            (
                "single_vs_attempt_created_mismatch",
                dict(base_job, created_at="2026-12-16T21:13:57Z"),
                dict(base_job, created_at="2026-12-16T21:13:58Z"),
            ),
        ]:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    job=single_job,
                    attempt_jobs=[{"total_count": 2, "jobs": [attempt_job, sibling]}],
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="source_conflict_timestamp",
                )

        # 3 & 4. obs/live path and node_id contradictions
        for label, ci_ov, live_ov, expected_reason in [
            (
                "obs_vs_live_path",
                dict(base_run, path=".github/workflows/ci.yml"),
                dict(base_run, path=".github/workflows/other.yml"),
                "identity_mismatch_workflow",
            ),
            (
                "obs_vs_live_node_id",
                dict(base_run, node_id="WFR_run_a"),
                dict(base_run, node_id="WFR_run_b"),
                "identity_mismatch_run",
            ),
        ]:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    ci_run=ci_ov,
                    live_run=live_ov,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason=expected_reason,
                )

        # 5. Single job vs attempt job node_id mismatch
        self._assert_e2e_four_rounds(
            job=dict(base_job, node_id="CR_job_a"),
            attempt_jobs=[{"total_count": 2, "jobs": [dict(base_job, node_id="CR_job_b"), sibling]}],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="identity_mismatch_job",
        )

        # 6. Sibling job created_at > completed_at and colliding node_id
        self._assert_e2e_four_rounds(
            job=base_job,
            attempt_jobs=[
                {
                    "total_count": 2,
                    "jobs": [base_job, dict(sibling, created_at="2026-12-16T21:40:00Z")],
                }
            ],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="source_conflict_attempt_sibling_job",
        )
        self._assert_e2e_four_rounds(
            job=dict(base_job, node_id="CR_same"),
            attempt_jobs=[
                {
                    "total_count": 2,
                    "jobs": [dict(base_job, node_id="CR_same"), dict(sibling, node_id="CR_same")],
                }
            ],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="attempt_job_identity_mismatch",
        )

        # 7a. Positive control: optional fields present on only one source
        self._assert_e2e_four_rounds(
            live_run=dict(
                base_run,
                head_commit={"id": HEAD_SHA, "tree_id": "a" * 40},
                path=".github/workflows/ci.yml",
                node_id="WFR_run_ok",
            ),
            job=dict(base_job, node_id="CR_job_ok", created_at="2026-12-16T21:13:58Z"),
            attempt_jobs=[{"total_count": 2, "jobs": [base_job, sibling]}],
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

        # 7b. Positive control: matching optional fields on both sources (equivalent UTC offset on created_at)
        matched_run = dict(
            base_run,
            head_commit={"id": HEAD_SHA, "tree_id": "a" * 40},
            path=".github/workflows/ci.yml",
            node_id="WFR_run_ok",
        )
        self._assert_e2e_four_rounds(
            ci_run=matched_run,
            live_run=matched_run,
            job=dict(base_job, node_id="CR_job_ok", created_at="2026-12-17T05:13:58+08:00"),
            attempt_jobs=[
                {
                    "total_count": 2,
                    "jobs": [
                        dict(base_job, node_id="CR_job_ok", created_at="2026-12-16T21:13:58Z"),
                        dict(sibling, node_id="CR_sibling_ok", created_at="2026-12-16T21:13:58Z"),
                    ],
                }
            ],
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

    # ── Codex2 PR #4107 review round 4 regressions (I1–I4) ────────────────

    def test_i1_later_rerun_on_other_retained_workflow_blocks_old_success_and_preserves_controls(self) -> None:
        earlier_integ_id = INTEG_RUN_ID - 1
        base_integ = _make_run_payload(
            run_id=INTEG_RUN_ID,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:13:57Z",
            updated_at="2026-12-16T21:16:35Z",
        )

        # 1. Earlier-created ci-integ run rerun in-place at attempt 2 after target ci-integ succeeded
        #    with failure / cancelled / in_progress, both without and with a same-name check.
        for label, status, conclusion in [
            ("failure", "completed", "failure"),
            ("cancelled", "completed", "cancelled"),
            ("in_progress", "in_progress", None),
        ]:
            rerun = _make_run_payload(
                run_id=earlier_integ_id,
                workflow_id=INTEG_WORKFLOW_ID,
                name=INTEG_WORKFLOW_NAME,
                created_at="2026-12-16T21:13:50Z",
                updated_at="2026-12-16T21:21:00Z",
                run_attempt=2,
                status=status,
                conclusion=conclusion,
            )
            rerun["run_started_at"] = "2026-12-16T21:20:00Z"
            failed_id = earlier_integ_id if conclusion in ("failure", "cancelled") else None
            with self.subTest(case=f"no_check_{label}"):
                self._assert_e2e_four_rounds(
                    extra_runs=[rerun],
                    failed_run_id=failed_id,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="run_superseded_by_later_rerun",
                )
            with self.subTest(case=f"with_same_name_check_{label}"):
                same_name_check = {
                    "__typename": "CheckRun",
                    "name": "ci-integ",
                    "workflowName": INTEG_WORKFLOW_NAME,
                    "status": "COMPLETED" if status == "completed" else "IN_PROGRESS",
                    "conclusion": conclusion.upper() if conclusion else None,
                    "startedAt": "2026-12-16T21:20:05Z",
                    "completedAt": "2026-12-16T21:20:55Z" if status == "completed" else None,
                    "detailsUrl": _make_job_url(REPO, earlier_integ_id, INTEG_JOB_ID - 10),
                }
                self._assert_e2e_four_rounds(
                    extra_runs=[rerun],
                    extra_checks=[same_name_check],
                    failed_run_id=failed_id,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="run_superseded_by_later_rerun",
                )

        # 2. Unassociated PR run (pull_requests=[]) on ci-integ with earlier created_at and later rerun
        unassoc_integ_rerun = _make_run_payload(
            run_id=earlier_integ_id,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:21:00Z",
            run_attempt=2,
            status="completed",
            conclusion="failure",
        )
        unassoc_integ_rerun["run_started_at"] = "2026-12-16T21:20:00Z"
        unassoc_integ_rerun["pull_requests"] = []
        self._assert_e2e_four_rounds(
            extra_runs=[unassoc_integ_rerun],
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="unassociated_pull_request_run",
        )

        # 3. Positive controls: genuinely earlier finished failures on ci-integ (attempt 1 and attempt 2)
        old_integ_a1 = _make_run_payload(
            run_id=earlier_integ_id,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:13:54Z",
            run_attempt=1,
            status="completed",
            conclusion="failure",
        )
        self._assert_e2e_four_rounds(
            extra_runs=[old_integ_a1],
            failed_run_id=earlier_integ_id,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

        old_integ_a2 = _make_run_payload(
            run_id=earlier_integ_id,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:13:54Z",
            run_attempt=2,
            status="completed",
            conclusion="failure",
        )
        old_integ_a2["run_started_at"] = "2026-12-16T21:13:52Z"
        self._assert_e2e_four_rounds(
            extra_runs=[old_integ_a2],
            failed_run_id=earlier_integ_id,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

        # 4. Positive control: old attempt-1 ci-integ run whose job started late must NOT overturn target
        old_integ_late_job = _make_run_payload(
            run_id=earlier_integ_id,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:17:00Z",
            run_attempt=1,
            status="completed",
            conclusion="failure",
        )
        old_integ_late_check = {
            "__typename": "CheckRun",
            "name": "ci-integ",
            "workflowName": INTEG_WORKFLOW_NAME,
            "status": "COMPLETED",
            "conclusion": "FAILURE",
            "startedAt": "2026-12-16T21:16:50Z",
            "completedAt": "2026-12-16T21:17:00Z",
            "detailsUrl": _make_job_url(REPO, earlier_integ_id, INTEG_JOB_ID - 11),
        }
        self._assert_e2e_four_rounds(
            extra_runs=[old_integ_late_job],
            extra_checks=[old_integ_late_check],
            failed_run_id=earlier_integ_id,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

        # 5a. Positive control: earlier-created ci-integ attempt 2 finished cleanly completed/success
        earlier_integ_a2_ok = _make_run_payload(
            run_id=earlier_integ_id,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:21:00Z",
            run_attempt=2,
            status="completed",
            conclusion="success",
        )
        earlier_integ_a2_ok["run_started_at"] = "2026-12-16T21:20:00Z"
        self._assert_e2e_four_rounds(
            extra_runs=[earlier_integ_a2_ok],
            failed_run_id=earlier_integ_id,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

        # 5b. Positive control: surviving ci-integ run itself is a normal successful attempt-2 rerun
        #     starting after earlier attempt-2 failure
        earlier_integ_a2_fail = _make_run_payload(
            run_id=earlier_integ_id,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:21:00Z",
            run_attempt=2,
            status="completed",
            conclusion="failure",
        )
        earlier_integ_a2_fail["run_started_at"] = "2026-12-16T21:20:00Z"
        integ_a2_ok = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:25:00Z",
            updated_at="2026-12-16T21:26:00Z",
            jobs_url=f"{base_integ['url']}/attempts/2/jobs",
            previous_attempt_url=f"{base_integ['url']}/attempts/1",
        )

        def update_integ_a2_check(pr_view: dict[str, Any]) -> None:
            pr_view["statusCheckRollup"][2]["startedAt"] = "2026-12-16T21:25:03Z"
            pr_view["statusCheckRollup"][2]["completedAt"] = "2026-12-16T21:25:15Z"

        self._assert_e2e_four_rounds(
            integ_run=integ_a2_ok,
            extra_runs=[earlier_integ_a2_fail],
            pr_view_mutator=update_integ_a2_check,
            failed_run_id=earlier_integ_id,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

    def test_i2_missing_or_conflicting_rerun_identity_rejected(self) -> None:
        earlier_ci_id = CI_RUN_ID - 1
        earlier_integ_id = INTEG_RUN_ID - 1

        # 1. Exact I2 reproducer: missing run_attempt with jobs_url pointing to attempts/2/jobs
        d = _make_run_payload(
            run_id=earlier_ci_id,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:21:00Z",
            conclusion="failure",
        )
        del d["run_attempt"]
        d["jobs_url"] = d["url"] + "/attempts/2/jobs"
        self._assert_e2e_four_rounds(
            extra_runs=[d],
            failed_run_id=earlier_ci_id,
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="missing_run_attempt",
        )

        # 2. Missing run_attempt WITHOUT attempt URL, updated after target
        d_no_url = _make_run_payload(
            run_id=earlier_ci_id,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:21:00Z",
            conclusion="failure",
        )
        del d_no_url["run_attempt"]
        self._assert_e2e_four_rounds(
            extra_runs=[d_no_url],
            failed_run_id=earlier_ci_id,
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="run_superseded_by_later_rerun",
        )

        # 3. I2-confirmed: explicit run_attempt=2
        self._assert_e2e_four_rounds(
            extra_runs=[dict(d, run_attempt=2)],
            failed_run_id=earlier_ci_id,
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="run_superseded_by_later_rerun",
        )

        # 4. Conflicting attempt identity cases
        conflict_a1 = dict(d, run_attempt=1)
        conflict_urls = dict(d, logs_url=d["url"] + "/attempts/3/logs")
        conflict_zero = dict(d, run_attempt=0)
        for label, bad_run in [
            ("run_attempt_1_vs_jobs_url_2", conflict_a1),
            ("missing_run_attempt_jobs_2_vs_logs_3", conflict_urls),
            ("run_attempt_0", conflict_zero),
        ]:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    extra_runs=[bad_run],
                    failed_run_id=earlier_ci_id,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="identity_mismatch_attempt",
                )

        # 5. Same missing run_attempt + jobs_url attempts/2/jobs on ci-integ
        d_integ = _make_run_payload(
            run_id=earlier_integ_id,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:21:00Z",
            conclusion="failure",
        )
        del d_integ["run_attempt"]
        d_integ["jobs_url"] = d_integ["url"] + "/attempts/2/jobs"
        self._assert_e2e_four_rounds(
            extra_runs=[d_integ],
            failed_run_id=earlier_integ_id,
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="missing_run_attempt",
        )

        # 6. Positive control: earlier failed run with explicit run_attempt=1 and non-attempt jobs_url
        old_a1_ok = _make_run_payload(
            run_id=earlier_ci_id,
            created_at="2026-12-16T21:13:50Z",
            updated_at="2026-12-16T21:13:54Z",
            run_attempt=1,
            conclusion="failure",
        )
        old_a1_ok["jobs_url"] = old_a1_ok["url"] + "/jobs"
        self._assert_e2e_four_rounds(
            extra_runs=[old_a1_ok],
            failed_run_id=earlier_ci_id,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

    def test_i3_surviving_other_workflow_identity_and_timestamp_contradictions(self) -> None:
        base_integ = _make_run_payload(
            run_id=INTEG_RUN_ID,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:13:57Z",
            updated_at="2026-12-16T21:16:35Z",
            run_attempt=2,
        )

        # 1. Exact I3 reproducers on surviving ci-integ attempt-2 run
        for label, delta, expected_reason in [
            (
                "stale_check_before_run_started_at",
                dict(run_started_at="2026-12-16T21:20:00Z", updated_at="2026-12-16T21:21:00Z"),
                "source_conflict_timestamp",
            ),
            (
                "head_commit_foreign_sha",
                dict(head_commit=dict(id=FOREIGN_SHA)),
                "identity_mismatch_sha",
            ),
            (
                "run_name_vs_check_workflow_name",
                dict(name="CI"),
                "identity_mismatch_workflow",
            ),
            (
                "previous_attempt_points_to_self",
                dict(previous_attempt_url=base_integ["url"] + "/attempts/2"),
                "identity_mismatch_attempt",
            ),
        ]:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    integ_run=dict(base_integ, **delta),
                    failed_run_id=INTEG_RUN_ID,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason=expected_reason,
                )

        # 2. Positive control: matching ci-integ attempt-2 run and updated check timestamps
        valid_integ_a2 = dict(
            base_integ,
            run_started_at="2026-12-16T21:20:00Z",
            updated_at="2026-12-16T21:21:00Z",
            head_commit=dict(id=HEAD_SHA),
            previous_attempt_url=base_integ["url"] + "/attempts/1",
        )

        def update_integ_check_times(pr_view: dict[str, Any]) -> None:
            pr_view["statusCheckRollup"][2]["startedAt"] = "2026-12-16T21:20:03Z"
            pr_view["statusCheckRollup"][2]["completedAt"] = "2026-12-16T21:20:15Z"

        self._assert_e2e_four_rounds(
            integ_run=valid_integ_a2,
            pr_view_mutator=update_integ_check_times,
            failed_run_id=INTEG_RUN_ID,
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

    def test_i4_actions_url_fragments_and_invalid_ids_rejected_while_preserving_external_checks(self) -> None:
        base_integ = _make_run_payload(
            run_id=INTEG_RUN_ID,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:13:57Z",
            updated_at="2026-12-16T21:16:35Z",
            run_attempt=2,
        )

        bad_url_cases = [
            (
                "foreign_job_with_fragment",
                _make_job_url(FOREIGN_REPO, INTEG_RUN_ID, INTEG_JOB_ID) + "#step:1:1",
                "identity_mismatch_repo",
            ),
            (
                "same_repo_job_id_zero",
                _make_job_url(REPO, INTEG_RUN_ID, 0),
                "invalid_job_details_url",
            ),
            (
                "same_repo_job_with_fragment",
                _make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID) + "#step:1:1",
                "invalid_job_details_url",
            ),
            (
                "same_repo_attempt_zero",
                f"https://github.com/{REPO}/actions/runs/{INTEG_RUN_ID}/attempts/0",
                "invalid_job_details_url",
            ),
            (
                "http_scheme_actions_job",
                f"http://github.com/{REPO}/actions/runs/{INTEG_RUN_ID}/job/{INTEG_JOB_ID}",
                "invalid_job_details_url",
            ),
            (
                "foreign_attempt_with_fragment",
                f"https://github.com/{FOREIGN_REPO}/actions/runs/{INTEG_RUN_ID}/attempts/2#step:1:1",
                "identity_mismatch_repo",
            ),
        ]
        for label, bad_url, expected_reason in bad_url_cases:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    integ_run=base_integ,
                    failed_run_id=INTEG_RUN_ID,
                    pr_view_mutator=lambda v, u=bad_url: v["statusCheckRollup"][2].update(detailsUrl=u),
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason=expected_reason,
                )

        # Direct call for same-repo /runs/0/job/<id> (read-only github_bus.candidate_pr_observation
        # attempts to fetch actions/runs/0 via recover_workflow_runs when given run_id=0).
        with self.subTest(case="same_repo_run_id_zero"):
            obs = _make_observation()
            obs["statusCheckRollup"][2]["detailsUrl"] = _make_job_url(REPO, 0, INTEG_JOB_ID)
            raw = copy.deepcopy(obs)
            fake_gh, calls = _make_fake_gh_json()
            rec = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
            self.assertEqual(obs, raw)
            self.assertEqual(calls, [])
            self.assertEqual(rec["statusCheckRollup"][0]["status"], "IN_PROGRESS")
            self.assertFalse(rec["jobReconciliation"][0]["verified"])
            self.assertEqual(rec["jobReconciliation"][0]["reason"], "invalid_job_details_url")
            self.assertEqual(github_bus.candidate_ci_status(copy.deepcopy(rec))[0], "running")
            self.assertFalse(github_bus.candidate_ci_recovery_observation_succeeded(copy.deepcopy(rec), failed_run_id=INTEG_RUN_ID)[0])

        # Positive control: canonical same-repo job URL with query string + external non-Actions checks
        self._assert_e2e_four_rounds(
            integ_run=base_integ,
            failed_run_id=INTEG_RUN_ID,
            pr_view_mutator=lambda v: v["statusCheckRollup"][2].update(
                detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID) + "?check_suite_focus=true"
            ),
            extra_checks=[
                {
                    "__typename": "StatusContext",
                    "name": "codecov/project",
                    "workflowName": "",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-12-16T21:14:00Z",
                    "completedAt": "2026-12-16T21:16:20Z",
                    "detailsUrl": f"https://app.codecov.io/gh/{FOREIGN_REPO}/pull/{PR_NUMBER}#diff",
                },
                {
                    "__typename": "CheckRun",
                    "name": "External CI",
                    "workflowName": "External",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-12-16T21:14:00Z",
                    "completedAt": "2026-12-16T21:16:20Z",
                    "detailsUrl": "https://ci.external.example/build/1#step:1:1",
                },
                {
                    "__typename": "CheckRun",
                    "name": "Vercel Preview",
                    "workflowName": "",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-12-16T21:14:00Z",
                    "completedAt": "2026-12-16T21:16:20Z",
                    "detailsUrl": "https://github.com/apps/vercel",
                },
                {
                    "__typename": "CheckRun",
                    "name": "No-URL Check",
                    "workflowName": "Manual",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-12-16T21:14:00Z",
                    "completedAt": "2026-12-16T21:16:20Z",
                    "detailsUrl": "",
                },
            ],
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

    # ── Codex2 PR #4107 review round 5 regressions (J1–J5) ────────────────

    def test_j1_adopted_actions_job_url_and_attempt_validation(self) -> None:
        ci_run, integ_run = _make_observation()["workflowRuns"]
        base_integ_a2 = dict(integ_run, run_attempt=2)

        # J1 exact trigger: target CI other check points to /attempts/2 (both 2-job and 1-job attempt list)
        self._assert_e2e_four_rounds(
            pr_view_mutator=lambda v: v["statusCheckRollup"][1].update(
                detailsUrl=ci_run["html_url"] + "/attempts/2"
            ),
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="identity_mismatch_attempt",
        )
        self._assert_e2e_four_rounds(
            attempt_jobs=[{"total_count": 1, "jobs": [_make_job_payload()]}],
            pr_view_mutator=lambda v: v["statusCheckRollup"][1].update(
                detailsUrl=ci_run["html_url"] + "/attempts/2"
            ),
            expected_after_status="running",
            expected_recovery=False,
            expected_verified=False,
            expected_check_status="IN_PROGRESS",
            expected_reason="identity_mismatch_attempt",
        )

        # Target CI other check points to matching /attempts/1 or bare run URL -> invalid_job_details_url
        for label, bad_url in [
            ("target_attempts_1", ci_run["html_url"] + "/attempts/1"),
            ("target_bare_run_url", ci_run["html_url"]),
        ]:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    pr_view_mutator=lambda v, u=bad_url: v["statusCheckRollup"][1].update(detailsUrl=u),
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="invalid_job_details_url",
                )

        # J1b exact trigger: retained ci-integ only has bare run URL (with/without query), no job ID
        for label, integ_override, bad_url, expected_reason in [
            ("j1b_bare_run_url", base_integ_a2, integ_run["html_url"], "invalid_job_details_url"),
            (
                "j1b_bare_run_url_with_query",
                base_integ_a2,
                integ_run["html_url"] + "?check_suite_focus=true",
                "invalid_job_details_url",
            ),
            (
                "j1b_attempt_2_on_attempt_1_run",
                integ_run,
                integ_run["html_url"] + "/attempts/2",
                "identity_mismatch_attempt",
            ),
        ]:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    integ_run=integ_override,
                    failed_run_id=INTEG_RUN_ID,
                    pr_view_mutator=lambda v, u=bad_url: v["statusCheckRollup"][2].update(detailsUrl=u),
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason=expected_reason,
                )

        # Positive control: canonical job URLs with legal query string + external non-Actions checks
        def with_queries(pr_view: dict[str, Any]) -> None:
            pr_view["statusCheckRollup"][1]["detailsUrl"] += "?check_suite_focus=true"
            pr_view["statusCheckRollup"][2]["detailsUrl"] += "?check_suite_focus=true"

        self._assert_e2e_four_rounds(
            integ_run=base_integ_a2,
            failed_run_id=INTEG_RUN_ID,
            pr_view_mutator=with_queries,
            extra_checks=[
                {
                    "__typename": "StatusContext",
                    "name": "codecov/project",
                    "workflowName": "",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-12-16T21:14:00Z",
                    "completedAt": "2026-12-16T21:16:20Z",
                    "detailsUrl": f"https://app.codecov.io/gh/{FOREIGN_REPO}/pull/{PR_NUMBER}#diff",
                },
                {
                    "__typename": "CheckRun",
                    "name": "External CI",
                    "workflowName": "External",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-12-16T21:14:00Z",
                    "completedAt": "2026-12-16T21:16:20Z",
                    "detailsUrl": "https://ci.external.example/build/1",
                },
            ],
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

    def test_j2_retained_workflow_same_job_id_snapshot_conflicts_and_reruns(self) -> None:
        _, integ_run = _make_observation()["workflowRuns"]
        base_integ_a2 = dict(integ_run, run_attempt=2)
        integ_check = _make_pr_view_payload()["statusCheckRollup"][2]

        # J2 exact trigger + variants: conflicting rows on the same job_id 153809124327
        conflict_rows = [
            (
                "failure_earlier_start",
                dict(
                    integ_check,
                    conclusion="FAILURE",
                    startedAt="2026-12-16T21:16:00Z",
                    completedAt="2026-12-16T21:16:03Z",
                ),
                "source_conflict_sibling_check",
            ),
            (
                "cancelled_earlier_start",
                dict(
                    integ_check,
                    conclusion="CANCELLED",
                    startedAt="2026-12-16T21:16:00Z",
                    completedAt="2026-12-16T21:16:03Z",
                ),
                "source_conflict_sibling_check",
            ),
            (
                "in_progress_null_conclusion",
                dict(
                    integ_check,
                    status="IN_PROGRESS",
                    conclusion=None,
                    startedAt="2026-12-16T21:16:00Z",
                    completedAt=None,
                ),
                "source_conflict_sibling_check",
            ),
            (
                "in_progress_success_contradictory",
                dict(integ_check, status="IN_PROGRESS", conclusion="SUCCESS"),
                "source_conflict_sibling_check",
            ),
            (
                "different_check_name",
                dict(integ_check, name="other-check"),
                "source_conflict_sibling_check",
            ),
            (
                "different_workflow_name",
                dict(integ_check, workflowName="Other"),
                "identity_mismatch_workflow",
            ),
            (
                "different_started_at_success",
                dict(integ_check, startedAt="2026-12-16T21:16:00Z"),
                "source_conflict_sibling_check",
            ),
        ]
        for label, extra_row, expected_reason in conflict_rows:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    integ_run=base_integ_a2,
                    failed_run_id=INTEG_RUN_ID,
                    extra_checks=[extra_row],
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason=expected_reason,
                )

        # Cross-run job_id collision (ci-integ reusing OTHER_CI_JOB_ID)
        with self.subTest(case="cross_run_job_id_collision"):
            self._assert_e2e_four_rounds(
                integ_run=base_integ_a2,
                failed_run_id=INTEG_RUN_ID,
                extra_checks=[
                    dict(
                        integ_check,
                        name="other-check",
                        detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, OTHER_CI_JOB_ID),
                    )
                ],
                expected_after_status="running",
                expected_recovery=False,
                expected_verified=False,
                expected_check_status="IN_PROGRESS",
                expected_reason="attempt_job_identity_mismatch",
            )

        # Positive control 1: consistent duplicate row with equivalent UTC offset and query string
        with self.subTest(case="consistent_duplicate_row"):
            self._assert_e2e_four_rounds(
                integ_run=base_integ_a2,
                failed_run_id=INTEG_RUN_ID,
                extra_checks=[
                    dict(
                        integ_check,
                        startedAt="2026-12-17T05:16:32+08:00",
                        completedAt="2026-12-17T05:16:35+08:00",
                        detailsUrl=integ_check["detailsUrl"] + "?check_suite_focus=true",
                    )
                ],
                expected_after_status="success",
                expected_recovery=True,
                expected_verified=True,
                expected_check_status="COMPLETED",
                expected_reason="authoritative_job_completed",
            )

        # Positive control 2: normal in-place rerun on ci-integ attempt 2 with DIFFERENT job_id
        earlier_failed_job_row = dict(
            integ_check,
            conclusion="FAILURE",
            startedAt="2026-12-16T21:16:00Z",
            completedAt="2026-12-16T21:16:03Z",
            detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
        )
        for label, integ_override in [
            ("diff_job_id_rerun_no_start", base_integ_a2),
            (
                "diff_job_id_rerun_with_start",
                dict(base_integ_a2, run_started_at="2026-12-16T21:16:30Z"),
            ),
        ]:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    integ_run=integ_override,
                    failed_run_id=INTEG_RUN_ID,
                    extra_checks=[earlier_failed_job_row],
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=True,
                    expected_check_status="COMPLETED",
                    expected_reason="authoritative_job_completed",
                )

    def test_j3_earlier_rerun_missing_start_overlapping_target_rejected(self) -> None:
        earlier_ci_id = CI_RUN_ID - 1
        earlier_integ_id = INTEG_RUN_ID - 1

        # J3 exact trigger + cancelled / in_progress variants on CI
        for label, status, conclusion in [
            ("ci_failure", "completed", "failure"),
            ("ci_cancelled", "completed", "cancelled"),
            ("ci_in_progress", "in_progress", None),
        ]:
            overlapping = _make_run_payload(
                run_id=earlier_ci_id,
                created_at="2026-12-16T21:13:50Z",
                updated_at="2026-12-16T21:14:55Z",
                run_attempt=2,
                status=status,
                conclusion=conclusion,
            )
            failed_id = earlier_ci_id if conclusion in ("failure", "cancelled") else None
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    extra_runs=[overlapping],
                    failed_run_id=failed_id,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="run_superseded_by_later_rerun",
                )

        # J3-start control: explicit run_started_at in the overlap window remains blocked
        with self.subTest(case="j3_start_explicit"):
            overlapping_with_start = _make_run_payload(
                run_id=earlier_ci_id,
                created_at="2026-12-16T21:13:50Z",
                updated_at="2026-12-16T21:14:55Z",
                run_attempt=2,
                conclusion="failure",
            )
            overlapping_with_start["run_started_at"] = "2026-12-16T21:14:40Z"
            self._assert_e2e_four_rounds(
                extra_runs=[overlapping_with_start],
                failed_run_id=earlier_ci_id,
                expected_after_status="running",
                expected_recovery=False,
                expected_verified=False,
                expected_check_status="IN_PROGRESS",
                expected_reason="run_superseded_by_later_rerun",
            )

        # Same overlapping missing-start attempt-2 pattern on ci-integ
        with self.subTest(case="integ_overlapping_no_start"):
            overlapping_integ = _make_run_payload(
                run_id=earlier_integ_id,
                workflow_id=INTEG_WORKFLOW_ID,
                name=INTEG_WORKFLOW_NAME,
                created_at="2026-12-16T21:13:50Z",
                updated_at="2026-12-16T21:14:55Z",
                run_attempt=2,
                conclusion="failure",
            )
            self._assert_e2e_four_rounds(
                extra_runs=[overlapping_integ],
                failed_run_id=earlier_integ_id,
                expected_after_status="running",
                expected_recovery=False,
                expected_verified=False,
                expected_check_status="IN_PROGRESS",
                expected_reason="run_superseded_by_later_rerun",
            )

        # Positive controls:
        # 1. Earlier attempt 2 without run_started_at finished strictly before target created_at (21:13:54 < 21:13:56)
        with self.subTest(case="positive_finished_before_target_a2"):
            old_a2 = _make_run_payload(
                run_id=earlier_ci_id,
                created_at="2026-12-16T21:13:50Z",
                updated_at="2026-12-16T21:13:54Z",
                run_attempt=2,
                conclusion="failure",
            )
            self._assert_e2e_four_rounds(
                extra_runs=[old_a2],
                failed_run_id=earlier_ci_id,
                expected_after_status="success",
                expected_recovery=True,
                expected_verified=True,
                expected_check_status="COMPLETED",
                expected_reason="authoritative_job_completed",
            )

        # 2. Earlier attempt 1 failure finished at 21:13:54
        with self.subTest(case="positive_finished_before_target_a1"):
            old_a1 = _make_run_payload(
                run_id=earlier_ci_id,
                created_at="2026-12-16T21:13:50Z",
                updated_at="2026-12-16T21:13:54Z",
                run_attempt=1,
                conclusion="failure",
            )
            self._assert_e2e_four_rounds(
                extra_runs=[old_a1],
                failed_run_id=earlier_ci_id,
                expected_after_status="success",
                expected_recovery=True,
                expected_verified=True,
                expected_check_status="COMPLETED",
                expected_reason="authoritative_job_completed",
            )

        # 3. Earlier attempt 1 failure whose job started late
        with self.subTest(case="positive_old_a1_late_job_start"):
            old_a1_late = _make_run_payload(
                run_id=earlier_ci_id,
                created_at="2026-12-16T21:13:50Z",
                updated_at="2026-12-16T21:16:00Z",
                run_attempt=1,
                conclusion="failure",
            )
            old_a1_late_check = {
                "__typename": "CheckRun",
                "name": CONTRADICTORY_JOB_NAME,
                "workflowName": CI_WORKFLOW_NAME,
                "status": "COMPLETED",
                "conclusion": "FAILURE",
                "startedAt": "2026-12-16T21:15:30Z",
                "completedAt": "2026-12-16T21:15:55Z",
                "detailsUrl": _make_job_url(REPO, earlier_ci_id, CONTRADICTORY_JOB_ID - 12),
            }
            self._assert_e2e_four_rounds(
                extra_runs=[old_a1_late],
                extra_checks=[old_a1_late_check],
                failed_run_id=earlier_ci_id,
                expected_after_status="success",
                expected_recovery=True,
                expected_verified=True,
                expected_check_status="COMPLETED",
                expected_reason="authoritative_job_completed",
            )

    def test_j4_retained_workflow_pr_association_verified(self) -> None:
        _, integ_run = _make_observation()["workflowRuns"]

        # J4 exact triggers + event/PR mismatch variants on surviving ci-integ run
        bad_runs = [
            ("pr_3744_only", dict(integ_run, event="pull_request", pull_requests=[{"number": PR_NUMBER + 1}])),
            ("pr_empty_list", dict(integ_run, event="pull_request", pull_requests=[])),
            ("prt_3744_only", dict(integ_run, event="pull_request_target", pull_requests=[{"number": PR_NUMBER + 1}])),
            ("prt_empty_list", dict(integ_run, event="pull_request_target", pull_requests=[])),
            ("push_3744_only", dict(integ_run, event="push", pull_requests=[{"number": PR_NUMBER + 1}])),
        ]
        for label, bad_integ in bad_runs:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    integ_run=bad_integ,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="identity_mismatch_pull_requests",
                )

        # Positive controls:
        # 1. Surviving ci-integ push run with empty pull_requests
        with self.subTest(case="positive_push_empty_prs"):
            self._assert_e2e_four_rounds(
                integ_run=dict(integ_run, event="push", pull_requests=[]),
                expected_after_status="success",
                expected_recovery=True,
                expected_verified=True,
                expected_check_status="COMPLETED",
                expected_reason="authoritative_job_completed",
            )

        # 2. Surviving ci-integ pull_request run listing both #3743 and #3744
        with self.subTest(case="positive_multi_pr_includes_target"):
            self._assert_e2e_four_rounds(
                integ_run=dict(
                    integ_run,
                    event="pull_request",
                    pull_requests=[{"number": PR_NUMBER}, {"number": PR_NUMBER + 1}],
                ),
                expected_after_status="success",
                expected_recovery=True,
                expected_verified=True,
                expected_check_status="COMPLETED",
                expected_reason="authoritative_job_completed",
            )

        # 3. Unadopted extra pull_request run for #3744 sharing commit/branch (no check on #3743)
        with self.subTest(case="positive_unadopted_other_pr_run"):
            other_pr_run = _make_run_payload(
                run_id=INTEG_RUN_ID + 99,
                workflow_id=INTEG_WORKFLOW_ID + 99,
                name="OtherPR",
                created_at="2026-12-16T21:14:00Z",
                updated_at="2026-12-16T21:16:00Z",
                pr_number=PR_NUMBER + 1,
            )
            self._assert_e2e_four_rounds(
                extra_runs=[other_pr_run],
                expected_after_status="success",
                expected_recovery=True,
                expected_verified=True,
                expected_check_status="COMPLETED",
                expected_reason="authoritative_job_completed",
            )

    def test_j5_malformed_port_in_actions_url_isolated_as_invalid_link(self) -> None:
        integ_url = _make_pr_view_payload()["statusCheckRollup"][2]["detailsUrl"]

        # J5 exact triggers on retained ci-integ link: must not raise ValueError
        bad_port_cases = [
            ("non_numeric_port", integ_url.replace(".com/", ".com:bad/"), "invalid_job_details_url"),
            ("out_of_range_port", integ_url.replace(".com/", ".com:65536/"), "invalid_job_details_url"),
            ("explicit_443_port", integ_url.replace(".com/", ".com:443/"), "invalid_job_details_url"),
            ("empty_port", integ_url.replace(".com/", ".com:/"), "invalid_job_details_url"),
            (
                "api_host_bad_port",
                f"https://api.github.com:bad/repos/{REPO}/actions/runs/{INTEG_RUN_ID}/jobs/{INTEG_JOB_ID}",
                "invalid_job_details_url",
            ),
            (
                "foreign_repo_bad_port",
                _make_job_url(FOREIGN_REPO, INTEG_RUN_ID, INTEG_JOB_ID).replace(".com/", ".com:bad/"),
                "identity_mismatch_repo",
            ),
        ]
        for label, bad_url, expected_reason in bad_port_cases:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    pr_view_mutator=lambda v, u=bad_url: v["statusCheckRollup"][2].update(detailsUrl=u),
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason=expected_reason,
                )

        # Target contradictory check itself carrying invalid port
        target_url = _make_pr_view_payload()["statusCheckRollup"][0]["detailsUrl"]
        for label, bad_url in [
            ("target_bad_port", target_url.replace(".com/", ".com:bad/")),
            ("target_out_of_range_port", target_url.replace(".com/", ".com:65536/")),
        ]:
            with self.subTest(case=label):
                self._assert_e2e_four_rounds(
                    pr_view_mutator=lambda v, u=bad_url: v["statusCheckRollup"][0].update(detailsUrl=u),
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=False,
                    expected_check_status="IN_PROGRESS",
                    expected_reason="invalid_job_details_url",
                )

        # Positive control: external non-Actions checks with invalid or custom ports remain accepted
        self._assert_e2e_four_rounds(
            extra_checks=[
                {
                    "__typename": "CheckRun",
                    "name": "External Bad Port",
                    "workflowName": "External",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-12-16T21:14:00Z",
                    "completedAt": "2026-12-16T21:16:20Z",
                    "detailsUrl": "https://ci.external.example:bad/build/1",
                },
                {
                    "__typename": "CheckRun",
                    "name": "External Custom Port",
                    "workflowName": "External",
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-12-16T21:14:00Z",
                    "completedAt": "2026-12-16T21:16:20Z",
                    "detailsUrl": "https://ci.external.example:8443/build/2",
                },
            ],
            expected_after_status="success",
            expected_recovery=True,
            expected_verified=True,
            expected_check_status="COMPLETED",
            expected_reason="authoritative_job_completed",
        )

    # ── Codex2 PR #4107 review round 6 regressions (K1–K4) ────────────────

    def _run_multi_endpoint_four_rounds(
        self,
        *,
        ci_run: dict[str, Any] | None = None,
        integ_run: dict[str, Any] | None = None,
        extra_runs: list[dict[str, Any]] | None = None,
        extra_checks: list[dict[str, Any]] | None = None,
        live_ci_run: Any = None,
        live_integ_run: Any = None,
        ci_job: Any = None,
        ci_attempt_jobs: Any = None,
        integ_job: Any = None,
        integ_attempt_jobs: Any = None,
        extra_ci_jobs: dict[int, Any] | None = None,
        integ_attempt: int = 2,
        reverse_checks: bool = False,
        pr_view_mutator: Callable[[dict[str, Any]], None] | None = None,
        errors: dict[str, Exception] | None = None,
    ) -> list[tuple[dict[str, Any], dict[str, Any]]]:
        """Mock only github_bus.gh_json with authoritative endpoints for both CI and ci-integ."""
        base_ci_run, base_integ_run = _make_observation()["workflowRuns"]
        resolved_ci_run = copy.deepcopy(base_ci_run if ci_run is None else ci_run)
        if integ_run is None:
            resolved_integ_run = dict(
                copy.deepcopy(base_integ_run),
                run_attempt=integ_attempt,
                run_started_at="2026-12-16T21:16:30Z",
                updated_at="2026-12-16T21:16:45Z",
            )
        else:
            resolved_integ_run = copy.deepcopy(integ_run)

        pr_view = _make_pr_view_payload(extra_checks=extra_checks)
        if pr_view_mutator is not None:
            pr_view_mutator(pr_view)
        if reverse_checks:
            pr_view["statusCheckRollup"].reverse()

        runs_list = [resolved_ci_run, resolved_integ_run]
        if extra_runs:
            runs_list.extend(copy.deepcopy(extra_runs))
        runs_payload = [{"workflow_runs": runs_list}]

        integ_check_row = _make_pr_view_payload()["statusCheckRollup"][2]
        default_integ_job = _make_job_payload(
            run_id=INTEG_RUN_ID,
            job_id=INTEG_JOB_ID,
            run_attempt=resolved_integ_run.get("run_attempt", integ_attempt),
            name=integ_check_row["name"],
            workflow_name=resolved_integ_run["name"],
            started_at=integ_check_row["startedAt"],
            completed_at=integ_check_row["completedAt"],
            steps=[
                {
                    "name": "test",
                    "number": 1,
                    "status": "completed",
                    "conclusion": "success",
                    "started_at": integ_check_row["startedAt"],
                    "completed_at": integ_check_row["completedAt"],
                }
            ],
        )
        resolved_integ_job = default_integ_job if integ_job is None else integ_job
        resolved_integ_attempt = (
            [{"total_count": 1, "jobs": [copy.deepcopy(resolved_integ_job)]}]
            if integ_attempt_jobs is None
            else integ_attempt_jobs
        )
        ci_fake, _ = _make_fake_gh_json(
            live_run=resolved_ci_run if live_ci_run is None else live_ci_run,
            job=ci_job,
            attempt_jobs=ci_attempt_jobs,
            attempt_number=resolved_ci_run.get("run_attempt", CI_RUN_ATTEMPT),
            errors=errors,
        )
        integ_fake, _ = _make_fake_gh_json(
            live_run=resolved_integ_run if live_integ_run is None else live_integ_run,
            run_id=INTEG_RUN_ID,
            job_id=INTEG_JOB_ID,
            attempt_number=resolved_integ_run.get("run_attempt", integ_attempt),
            job=resolved_integ_job,
            attempt_jobs=resolved_integ_attempt,
            errors=errors,
        )
        extra_job_map = extra_ci_jobs or {}
        error_map = errors or {}

        def fake_bus_gh_json(args: list[str]) -> Any:
            if args[:2] == ["pr", "view"]:
                return copy.deepcopy(pr_view)
            if args[:1] == ["api"] and "actions/runs?head_sha=" in args[1]:
                return copy.deepcopy(runs_payload)
            endpoint = args[1]
            if endpoint in error_map:
                raise error_map[endpoint]
            for jid, payload in extra_job_map.items():
                if endpoint == f"repos/{REPO}/actions/jobs/{jid}":
                    return copy.deepcopy(payload)
            if str(INTEG_RUN_ID) in endpoint or str(INTEG_JOB_ID) in endpoint:
                return integ_fake(args)
            return ci_fake(args)

        rounds: list[tuple[dict[str, Any], dict[str, Any]]] = []
        with mock.patch.object(github_bus, "gh_json", side_effect=fake_bus_gh_json):
            for _ in range(4):
                obs = _raw_candidate_observation()
                raw = copy.deepcopy(obs)
                rec = reconcile_contradictory_action_checks(REPO, obs)
                self.assertEqual(obs, raw)
                rounds.append((obs, rec))
            # What the bus itself returns is this same result.
            self.assertEqual(github_bus.candidate_pr_observation(REPO, PR_NUMBER), rec)
        return rounds

    def _assert_multi_round_outcome(
        self,
        rounds: list[tuple[dict[str, Any], dict[str, Any]]],
        *,
        expected_before_status: str = "running",
        expected_after_status: str,
        expected_recovery: bool,
        expected_verified: list[bool],
        expected_reasons: list[str],
        failed_run_id: int | None = INTEG_RUN_ID,
        expected_contradictory_status: str | None = None,
    ) -> None:
        self.assertEqual(len(rounds), 4)
        for round_idx, (obs, rec) in enumerate(rounds, start=1):
            raw_obs = copy.deepcopy(obs)
            with self.subTest(round=round_idx):
                self.assertEqual(github_bus.candidate_ci_status(obs)[0], expected_before_status)
                self.assertEqual(github_bus.candidate_ci_status(rec)[0], expected_after_status)
                self.assertEqual(
                    github_bus.candidate_ci_recovery_observation_succeeded(
                        rec, failed_run_id=failed_run_id
                    )[0],
                    expected_recovery,
                )
                diags = rec["jobReconciliation"]
                self.assertEqual([d["verified"] for d in diags], expected_verified)
                self.assertEqual([d["reason"] for d in diags], expected_reasons)
                if expected_contradictory_status is not None:
                    self.assertTrue(
                        all(
                            c["status"] == expected_contradictory_status
                            for orig, c in zip(obs["statusCheckRollup"], rec["statusCheckRollup"])
                            if orig["name"] in {CONTRADICTORY_JOB_NAME, "ci-integ", OTHER_CI_JOB_NAME}
                            and orig["status"] in github_bus.IN_FLIGHT_WORKFLOW_STATUSES
                            and orig.get("conclusion") in github_bus.SUCCESSFUL_WORKFLOW_CONCLUSIONS
                        )
                    )
                self.assertEqual(obs, raw_obs)

    def test_k1_same_attempt_overlapping_and_multi_contradiction_siblings_rejected(self) -> None:
        _, base_integ = _make_observation()["workflowRuns"]
        integ_check = _make_pr_view_payload()["statusCheckRollup"][2]
        integ_a2 = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:16:30Z",
            updated_at="2026-12-16T21:16:45Z",
        )
        integ_a2_no_start = dict(base_integ, run_attempt=2, updated_at="2026-12-16T21:16:45Z")
        integ_a1 = dict(base_integ, run_attempt=1, updated_at="2026-12-16T21:16:45Z")

        bad_cases = [
            (
                "exact_k1_failure_overlap",
                integ_a2,
                [
                    dict(
                        integ_check,
                        detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
                        startedAt="2026-12-16T21:16:31Z",
                        completedAt="2026-12-16T21:16:40Z",
                        conclusion="FAILURE",
                    )
                ],
                False,
            ),
            (
                "k1_cancelled_overlap",
                integ_a2,
                [
                    dict(
                        integ_check,
                        detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
                        startedAt="2026-12-16T21:16:31Z",
                        completedAt="2026-12-16T21:16:40Z",
                        conclusion="CANCELLED",
                    )
                ],
                False,
            ),
            (
                "k1_in_progress_null_overlap",
                integ_a2,
                [
                    dict(
                        integ_check,
                        detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
                        startedAt="2026-12-16T21:16:31Z",
                        completedAt=None,
                        status="IN_PROGRESS",
                        conclusion=None,
                    )
                ],
                False,
            ),
            (
                "k1_attempt_1_even_earlier",
                integ_a1,
                [
                    dict(
                        integ_check,
                        detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
                        startedAt="2026-12-16T21:16:00Z",
                        completedAt="2026-12-16T21:16:03Z",
                        conclusion="FAILURE",
                    )
                ],
                False,
            ),
            (
                "k1_reversed_order",
                integ_a2,
                [
                    dict(
                        integ_check,
                        detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
                        startedAt="2026-12-16T21:16:31Z",
                        completedAt="2026-12-16T21:16:40Z",
                        conclusion="FAILURE",
                    )
                ],
                True,
            ),
            (
                "k1_non_overlapping_after_run_started_at",
                integ_a2,
                [
                    dict(
                        integ_check,
                        detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
                        startedAt="2026-12-16T21:16:31Z",
                        completedAt="2026-12-16T21:16:31Z",
                        conclusion="FAILURE",
                    )
                ],
                False,
            ),
            (
                "k1_completed_after_run_started_at",
                integ_a2,
                [
                    dict(
                        integ_check,
                        detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
                        startedAt="2026-12-16T21:16:29Z",
                        completedAt="2026-12-16T21:16:31Z",
                        conclusion="FAILURE",
                    )
                ],
                False,
            ),
            (
                "k1_no_run_started_at_overlap",
                integ_a2_no_start,
                [
                    dict(
                        integ_check,
                        detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
                        startedAt="2026-12-16T21:16:31Z",
                        completedAt="2026-12-16T21:16:40Z",
                        conclusion="FAILURE",
                    )
                ],
                False,
            ),
            (
                "k1_three_distinct_job_ids_in_attempt_2",
                integ_a2,
                [
                    dict(
                        integ_check,
                        detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 2),
                        startedAt="2026-12-16T21:15:50Z",
                        completedAt="2026-12-16T21:15:55Z",
                        conclusion="FAILURE",
                    ),
                    dict(
                        integ_check,
                        detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
                        startedAt="2026-12-16T21:16:00Z",
                        completedAt="2026-12-16T21:16:03Z",
                        conclusion="FAILURE",
                    ),
                ],
                False,
            ),
        ]
        for label, integ_override, extra, rev in bad_cases:
            with self.subTest(case=label):
                rounds = self._run_multi_endpoint_four_rounds(
                    integ_run=integ_override,
                    extra_checks=extra,
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=[False],
                    expected_reasons=["source_conflict_sibling_check"],
                    expected_contradictory_status="IN_PROGRESS",
                )

        # IN_PROGRESS+SUCCESS extra sibling on ci-integ (forward & reverse)
        for rev in (False, True):
            with self.subTest(case="k1_in_progress_success_sibling", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    integ_run=integ_a2,
                    extra_checks=[
                        dict(
                            integ_check,
                            detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
                            startedAt="2026-12-16T21:16:31Z",
                            completedAt="2026-12-16T21:16:40Z",
                            status="IN_PROGRESS",
                            conclusion="SUCCESS",
                        )
                    ],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=[False, False],
                    expected_reasons=["source_conflict_sibling_check", "source_conflict_sibling_check"],
                    expected_contradictory_status="IN_PROGRESS",
                )

        # Same-run multi-contradiction on CI_RUN_ID with overlapping same-name sibling job
        target_job = _make_job_payload()
        unit_job_1 = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:10Z",
        )
        unit_job_2 = _make_job_payload(
            job_id=OTHER_CI_JOB_ID + 10,
            name=OTHER_CI_JOB_NAME,
            started_at="2026-12-16T21:14:01Z",
            completed_at="2026-12-16T21:14:17Z",
        )
        for rev in (False, True):
            with self.subTest(case="k1_same_run_multi_contradiction", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    integ_run=integ_a2,
                    extra_checks=[
                        {
                            "__typename": "CheckRun",
                            "name": OTHER_CI_JOB_NAME,
                            "workflowName": CI_WORKFLOW_NAME,
                            "status": "COMPLETED",
                            "conclusion": "SUCCESS",
                            "startedAt": "2026-12-16T21:14:01Z",
                            "completedAt": "2026-12-16T21:14:17Z",
                            "detailsUrl": _make_job_url(REPO, CI_RUN_ID, OTHER_CI_JOB_ID + 10),
                        }
                    ],
                    ci_attempt_jobs=[
                        {"total_count": 3, "jobs": [target_job, unit_job_1, unit_job_2]}
                    ],
                    extra_ci_jobs={OTHER_CI_JOB_ID: unit_job_1},
                    reverse_checks=rev,
                    pr_view_mutator=lambda v: v["statusCheckRollup"][1].update(
                        status="IN_PROGRESS",
                        completedAt="2026-12-16T21:14:10Z",
                    ),
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=[False, False],
                    expected_reasons=["source_conflict_sibling_check", "source_conflict_sibling_check"],
                    expected_contradictory_status="IN_PROGRESS",
                )

        # Positive controls: J2 finished previous-attempt failure (:00-:03)
        j2_old_failure = dict(
            integ_check,
            detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
            startedAt="2026-12-16T21:16:00Z",
            completedAt="2026-12-16T21:16:03Z",
            conclusion="FAILURE",
        )
        for label, integ_override, rev in [
            ("j2_with_start_fwd", integ_a2, False),
            ("j2_with_start_rev", integ_a2, True),
            ("j2_no_start_fwd", integ_a2_no_start, False),
            ("j2_no_start_rev", integ_a2_no_start, True),
        ]:
            with self.subTest(case=label):
                rounds = self._run_multi_endpoint_four_rounds(
                    integ_run=integ_override,
                    extra_checks=[j2_old_failure],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                )

    def test_k2_snapshot_order_independence_and_g1_duplicate_recovery(self) -> None:
        base_ci_check = _make_pr_view_payload()["statusCheckRollup"][0]
        integ_check = _make_pr_view_payload()["statusCheckRollup"][2]

        # 1. Exact K2 forward & reverse: CI and ci-integ contradictory, ci-integ has G1 duplicate
        for rev in (False, True):
            with self.subTest(case="exact_k2", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    extra_checks=[copy.deepcopy(integ_check)],
                    reverse_checks=rev,
                    pr_view_mutator=lambda v: v["statusCheckRollup"][2].update(status="IN_PROGRESS"),
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True, True],
                    expected_reasons=["authoritative_job_completed", "authoritative_job_completed"],
                )

        # 2. Both CI and ci-integ have G1 consistent duplicates (forward & reverse)
        for rev in (False, True):
            with self.subTest(case="both_g1_duplicates", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    extra_checks=[
                        dict(base_ci_check, status="COMPLETED", conclusion="SUCCESS"),
                        copy.deepcopy(integ_check),
                    ],
                    reverse_checks=rev,
                    pr_view_mutator=lambda v: v["statusCheckRollup"][2].update(status="IN_PROGRESS"),
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True, True],
                    expected_reasons=["authoritative_job_completed", "authoritative_job_completed"],
                )

        # 3. Same-run G1 consistent duplicate on Unit Tests alongside contradictory Build & Lint
        target_job = _make_job_payload()
        unit_job = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:17Z",
        )
        unit_dup_completed = {
            "__typename": "CheckRun",
            "name": OTHER_CI_JOB_NAME,
            "workflowName": CI_WORKFLOW_NAME,
            "status": "COMPLETED",
            "conclusion": "SUCCESS",
            "startedAt": "2026-12-16T21:14:00Z",
            "completedAt": "2026-12-16T21:14:17Z",
            "detailsUrl": _make_job_url(REPO, CI_RUN_ID, OTHER_CI_JOB_ID),
        }
        for rev in (False, True):
            with self.subTest(case="same_run_g1_duplicate_ok", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    extra_checks=[copy.deepcopy(unit_dup_completed)],
                    ci_attempt_jobs=[{"total_count": 2, "jobs": [target_job, unit_job]}],
                    extra_ci_jobs={OTHER_CI_JOB_ID: unit_job},
                    reverse_checks=rev,
                    pr_view_mutator=lambda v: v["statusCheckRollup"][1].update(status="IN_PROGRESS"),
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True, True],
                    expected_reasons=["authoritative_job_completed", "authoritative_job_completed"],
                )

        # 4. Missing-evidence negative controls (forward & reverse)
        _, base_integ = _make_observation()["workflowRuns"]
        live_integ_a2 = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:16:30Z",
            updated_at="2026-12-16T21:16:45Z",
        )
        default_integ_job = _make_job_payload(
            run_id=INTEG_RUN_ID,
            job_id=INTEG_JOB_ID,
            run_attempt=2,
            name=integ_check["name"],
            workflow_name=base_integ["name"],
            started_at=integ_check["startedAt"],
            completed_at=integ_check["completedAt"],
            steps=[
                {
                    "name": "test",
                    "number": 1,
                    "status": "completed",
                    "conclusion": "success",
                    "started_at": integ_check["startedAt"],
                    "completed_at": integ_check["completedAt"],
                }
            ],
        )
        for label, extra, kw in [
            (
                "integ_query_fails",
                [copy.deepcopy(integ_check)],
                {"errors": {f"repos/{REPO}/actions/jobs/{INTEG_JOB_ID}": RuntimeError("boom")}},
            ),
            (
                "integ_live_run_in_progress",
                [copy.deepcopy(integ_check)],
                {"live_integ_run": dict(live_integ_a2, status="in_progress", conclusion=None)},
            ),
            (
                "integ_job_in_progress",
                [copy.deepcopy(integ_check)],
                {"integ_job": dict(default_integ_job, status="in_progress", conclusion=None, completed_at=None, steps=[])},
            ),
            (
                "integ_dup_mismatched_conclusion",
                [dict(integ_check, conclusion="SKIPPED")],
                {},
            ),
            (
                "integ_dup_mismatched_started_at",
                [dict(integ_check, startedAt="2026-12-16T21:16:31Z")],
                {},
            ),
        ]:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        extra_checks=extra,
                        reverse_checks=rev,
                        pr_view_mutator=lambda v: v["statusCheckRollup"][2].update(status="IN_PROGRESS"),
                        **kw,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False, False],
                        expected_reasons=[
                            rounds[0][1]["jobReconciliation"][0]["reason"],
                            rounds[0][1]["jobReconciliation"][1]["reason"],
                        ],
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Same-run G1 duplicate where Unit Tests single-job query fails (forward & reverse)
        for rev in (False, True):
            with self.subTest(case="same_run_g1_duplicate_query_fails", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    extra_checks=[copy.deepcopy(unit_dup_completed)],
                    ci_attempt_jobs=[{"total_count": 2, "jobs": [target_job, unit_job]}],
                    errors={f"repos/{REPO}/actions/jobs/{OTHER_CI_JOB_ID}": RuntimeError("boom")},
                    reverse_checks=rev,
                    pr_view_mutator=lambda v: v["statusCheckRollup"][1].update(status="IN_PROGRESS"),
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=[False, False],
                    expected_reasons=[
                        rounds[0][1]["jobReconciliation"][0]["reason"],
                        rounds[0][1]["jobReconciliation"][1]["reason"],
                    ],
                    expected_contradictory_status="IN_PROGRESS",
                )

    def test_k3_draft_checkpoint_job_id_collision_rejected_without_blocking_old_drafts(self) -> None:
        integ_check = _make_pr_view_payload()["statusCheckRollup"][2]

        old_draft_run = _make_run_payload(
            run_id=49906399999,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:10:00Z",
            updated_at="2026-12-16T21:11:00Z",
        )

        # Exact K3 + status/conclusion variants + reversed order
        for label, overrides, extra_run, rev, expected_reason in [
            ("k3_failure", {"conclusion": "FAILURE"}, [], False, "source_conflict_sibling_check"),
            ("k3_cancelled", {"conclusion": "CANCELLED"}, [], False, "source_conflict_sibling_check"),
            (
                "k3_in_progress_null",
                {"status": "IN_PROGRESS", "conclusion": None, "completedAt": None},
                [],
                False,
                "source_conflict_sibling_check",
            ),
            ("k3_success", {"conclusion": "SUCCESS"}, [], False, "source_conflict_sibling_check"),
            ("k3_failure_reversed", {"conclusion": "FAILURE"}, [], True, "source_conflict_sibling_check"),
            (
                "k3_cross_run_job_id_collision",
                {
                    "conclusion": "FAILURE",
                    "detailsUrl": _make_job_url(REPO, 49906399999, INTEG_JOB_ID),
                },
                [old_draft_run],
                False,
                "attempt_job_identity_mismatch",
            ),
            (
                "k3_foreign_repo_job_id_collision",
                {
                    "conclusion": "FAILURE",
                    "detailsUrl": _make_job_url(FOREIGN_REPO, INTEG_RUN_ID, INTEG_JOB_ID),
                },
                [],
                False,
                "identity_mismatch_repo",
            ),
        ]:
            with self.subTest(case=label):
                draft_row = dict(integ_check, name=github_bus.DRAFT_CHECKPOINT_CHECK_NAME, **overrides)
                rounds = self._run_multi_endpoint_four_rounds(
                    extra_runs=extra_run,
                    extra_checks=[draft_row],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=[False],
                    expected_reasons=[expected_reason],
                    expected_contradictory_status="IN_PROGRESS",
                )

        # Positive controls: independent old draft run, unlinked draft check, bare draft run URL
        for label, extra_run, draft_overrides in [
            (
                "independent_draft_failure",
                [old_draft_run],
                {"conclusion": "FAILURE", "detailsUrl": _make_job_url(REPO, 49906399999, 153809999999)},
            ),
            (
                "independent_draft_cancelled",
                [old_draft_run],
                {"conclusion": "CANCELLED", "detailsUrl": _make_job_url(REPO, 49906399999, 153809999999)},
            ),
            (
                "independent_draft_in_progress",
                [old_draft_run],
                {
                    "status": "IN_PROGRESS",
                    "conclusion": None,
                    "completedAt": None,
                    "detailsUrl": _make_job_url(REPO, 49906399999, 153809999999),
                },
            ),
            (
                "independent_draft_success",
                [old_draft_run],
                {"conclusion": "SUCCESS", "detailsUrl": _make_job_url(REPO, 49906399999, 153809999999)},
            ),
            (
                "unlinked_draft_failure",
                [],
                {"conclusion": "FAILURE", "detailsUrl": ""},
            ),
            (
                "bare_run_url_draft_failure",
                [old_draft_run],
                {"conclusion": "FAILURE", "detailsUrl": f"https://github.com/{REPO}/actions/runs/49906399999"},
            ),
        ]:
            with self.subTest(case=label):
                draft_row = dict(integ_check, name=github_bus.DRAFT_CHECKPOINT_CHECK_NAME, **draft_overrides)
                rounds = self._run_multi_endpoint_four_rounds(
                    extra_runs=extra_run,
                    extra_checks=[draft_row],
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                )

    def test_k4_cross_run_pr_id_consistency_and_optional_id_controls(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        integ_a2 = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:16:30Z",
            updated_at="2026-12-16T21:16:45Z",
        )
        sec_run_id = INTEG_RUN_ID + 50
        sec_run = _make_run_payload(
            run_id=sec_run_id,
            workflow_id=INTEG_WORKFLOW_ID + 50,
            name="Security",
            created_at="2026-12-16T21:14:00Z",
            updated_at="2026-12-16T21:16:00Z",
        )

        # Negative controls
        bad_cases = [
            (
                "exact_k4_obs_live_100_integ_200",
                dict(base_ci, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
                dict(base_ci, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
                dict(integ_a2, pull_requests=[{"number": PR_NUMBER, "id": 200}]),
                [],
            ),
            (
                "obs_omits_id_live_100_integ_200",
                dict(base_ci, pull_requests=[{"number": PR_NUMBER}]),
                dict(base_ci, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
                dict(integ_a2, pull_requests=[{"number": PR_NUMBER, "id": 200}]),
                [],
            ),
            (
                "ci_omits_id_integ_100_security_200",
                dict(base_ci, pull_requests=[{"number": PR_NUMBER}]),
                dict(base_ci, pull_requests=[{"number": PR_NUMBER}]),
                dict(integ_a2, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
                [dict(sec_run, pull_requests=[{"number": PR_NUMBER, "id": 200}])],
            ),
        ]
        for label, ci_override, live_ci_override, integ_override, extra_runs in bad_cases:
            with self.subTest(case=label):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_override,
                    live_ci_run=live_ci_override,
                    integ_run=integ_override,
                    extra_runs=extra_runs,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=[False],
                    expected_reasons=["identity_mismatch_pull_requests"],
                    expected_contradictory_status="IN_PROGRESS",
                )

        # Positive controls
        ok_cases = [
            (
                "all_matching_id_100",
                dict(base_ci, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
                dict(base_ci, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
                dict(integ_a2, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
            ),
            (
                "integ_omits_optional_id",
                dict(base_ci, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
                dict(base_ci, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
                dict(integ_a2, pull_requests=[{"number": PR_NUMBER}]),
            ),
            (
                "ci_omits_optional_id_integ_100",
                dict(base_ci, pull_requests=[{"number": PR_NUMBER}]),
                dict(base_ci, pull_requests=[{"number": PR_NUMBER}]),
                dict(integ_a2, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
            ),
            (
                "multi_pr_distinct_numbers_matching_ids",
                dict(
                    base_ci,
                    pull_requests=[
                        {"number": PR_NUMBER, "id": 100},
                        {"number": PR_NUMBER + 1, "id": 200},
                    ],
                ),
                dict(
                    base_ci,
                    pull_requests=[
                        {"number": PR_NUMBER, "id": 100},
                        {"number": PR_NUMBER + 1, "id": 200},
                    ],
                ),
                dict(
                    integ_a2,
                    pull_requests=[
                        {"number": PR_NUMBER, "id": 100},
                        {"number": PR_NUMBER + 1, "id": 200},
                    ],
                ),
            ),
        ]
        for label, ci_override, live_ci_override, integ_override in ok_cases:
            with self.subTest(case=label):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_override,
                    live_ci_run=live_ci_override,
                    integ_run=integ_override,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                )

    # ── Codex2 PR #4107 review round 7 regressions (L1–L3) ────────────────

    def test_l1_cross_live_identity_and_skipped_job_collision(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        integ_a2 = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:16:30Z",
            updated_at="2026-12-16T21:16:45Z",
        )
        integ_check_row = _make_pr_view_payload()["statusCheckRollup"][2]

        def both_contradictory(pr_view: dict[str, Any]) -> None:
            pr_view["statusCheckRollup"][2]["status"] = "IN_PROGRESS"

        ci_target_job = _make_job_payload()
        ci_sibling_job = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:17Z",
        )
        integ_target_job = _make_job_payload(
            run_id=INTEG_RUN_ID,
            job_id=INTEG_JOB_ID,
            run_attempt=2,
            name=integ_check_row["name"],
            workflow_name=integ_a2["name"],
            started_at=integ_check_row["startedAt"],
            completed_at=integ_check_row["completedAt"],
            steps=[
                {
                    "name": "test",
                    "number": 1,
                    "status": "completed",
                    "conclusion": "success",
                    "started_at": integ_check_row["startedAt"],
                    "completed_at": integ_check_row["completedAt"],
                }
            ],
        )

        def make_optional_skipped(
            *,
            run_id: int,
            run_attempt: int,
            workflow_name: str,
            job_id: int,
            node_id: str | None = None,
        ) -> dict[str, Any]:
            payload = _make_job_payload(
                run_id=run_id,
                job_id=job_id,
                run_attempt=run_attempt,
                workflow_name=workflow_name,
                name="optional",
                status="completed",
                conclusion="skipped",
                started_at=None,
                completed_at=None,
                steps=[],
            )
            if node_id is not None:
                payload["node_id"] = node_id
            return payload

        # Negative controls (forward & reverse)
        bad_cases: list[tuple[str, dict[str, Any], str]] = [
            (
                "cross_live_pr_id_100_vs_200",
                {
                    "live_ci_run": dict(base_ci, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
                    "live_integ_run": dict(integ_a2, pull_requests=[{"number": PR_NUMBER, "id": 200}]),
                },
                "identity_mismatch_pull_requests",
            ),
            (
                "cross_live_repo_id_100_vs_200",
                {
                    "live_ci_run": dict(base_ci, repository={"id": 100, "full_name": REPO}),
                    "live_integ_run": dict(integ_a2, repository={"id": 200, "full_name": REPO}),
                },
                "identity_mismatch_repo",
            ),
            (
                "cross_live_skipped_job_id_200_collision",
                {
                    "ci_attempt_jobs": [
                        {
                            "total_count": 3,
                            "jobs": [
                                copy.deepcopy(ci_target_job),
                                copy.deepcopy(ci_sibling_job),
                                make_optional_skipped(
                                    run_id=CI_RUN_ID,
                                    run_attempt=CI_RUN_ATTEMPT,
                                    workflow_name=CI_WORKFLOW_NAME,
                                    job_id=200,
                                ),
                            ],
                        }
                    ],
                    "integ_attempt_jobs": [
                        {
                            "total_count": 2,
                            "jobs": [
                                copy.deepcopy(integ_target_job),
                                make_optional_skipped(
                                    run_id=INTEG_RUN_ID,
                                    run_attempt=2,
                                    workflow_name=INTEG_WORKFLOW_NAME,
                                    job_id=200,
                                ),
                            ],
                        }
                    ],
                },
                "attempt_job_identity_mismatch",
            ),
            (
                "cross_live_skipped_node_id_collision",
                {
                    "ci_attempt_jobs": [
                        {
                            "total_count": 3,
                            "jobs": [
                                copy.deepcopy(ci_target_job),
                                copy.deepcopy(ci_sibling_job),
                                make_optional_skipped(
                                    run_id=CI_RUN_ID,
                                    run_attempt=CI_RUN_ATTEMPT,
                                    workflow_name=CI_WORKFLOW_NAME,
                                    job_id=200,
                                    node_id="CR_shared_optional",
                                ),
                            ],
                        }
                    ],
                    "integ_attempt_jobs": [
                        {
                            "total_count": 2,
                            "jobs": [
                                copy.deepcopy(integ_target_job),
                                make_optional_skipped(
                                    run_id=INTEG_RUN_ID,
                                    run_attempt=2,
                                    workflow_name=INTEG_WORKFLOW_NAME,
                                    job_id=201,
                                    node_id="CR_shared_optional",
                                ),
                            ],
                        }
                    ],
                },
                "attempt_job_identity_mismatch",
            ),
        ]
        for label, kw, expected_reason in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        pr_view_mutator=both_contradictory,
                        reverse_checks=rev,
                        **kw,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False, False],
                        expected_reasons=[expected_reason, expected_reason],
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Positive controls (forward & reverse)
        ok_cases: list[tuple[str, dict[str, Any]]] = [
            (
                "matching_pr_id_100",
                {
                    "live_ci_run": dict(base_ci, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
                    "live_integ_run": dict(integ_a2, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
                },
            ),
            (
                "matching_repo_id_100",
                {
                    "live_ci_run": dict(base_ci, repository={"id": 100, "full_name": REPO}),
                    "live_integ_run": dict(integ_a2, repository={"id": 100, "full_name": REPO}),
                },
            ),
            (
                "optional_pr_id_omitted_on_one_live_run",
                {
                    "live_ci_run": dict(base_ci, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
                    "live_integ_run": dict(integ_a2, pull_requests=[{"number": PR_NUMBER}]),
                },
            ),
            (
                "optional_repo_id_omitted_on_one_live_run",
                {
                    "live_ci_run": dict(base_ci, repository={"id": 100, "full_name": REPO}),
                    "live_integ_run": dict(integ_a2, repository={"full_name": REPO}),
                },
            ),
            (
                "skipped_distinct_job_ids_200_201",
                {
                    "ci_attempt_jobs": [
                        {
                            "total_count": 3,
                            "jobs": [
                                copy.deepcopy(ci_target_job),
                                copy.deepcopy(ci_sibling_job),
                                make_optional_skipped(
                                    run_id=CI_RUN_ID,
                                    run_attempt=CI_RUN_ATTEMPT,
                                    workflow_name=CI_WORKFLOW_NAME,
                                    job_id=200,
                                ),
                            ],
                        }
                    ],
                    "integ_attempt_jobs": [
                        {
                            "total_count": 2,
                            "jobs": [
                                copy.deepcopy(integ_target_job),
                                make_optional_skipped(
                                    run_id=INTEG_RUN_ID,
                                    run_attempt=2,
                                    workflow_name=INTEG_WORKFLOW_NAME,
                                    job_id=201,
                                ),
                            ],
                        }
                    ],
                },
            ),
        ]
        for label, kw in ok_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        pr_view_mutator=both_contradictory,
                        reverse_checks=rev,
                        **kw,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True, True],
                        expected_reasons=["authoritative_job_completed", "authoritative_job_completed"],
                    )

        # Verify zero extra API calls: only the 3 authoritative endpoints per contradictory check
        obs = _make_observation()
        obs["workflowRuns"][1] = copy.deepcopy(integ_a2)
        both_contradictory(obs)
        ci_fake, _ = _make_fake_gh_json(
            live_run=dict(base_ci, pull_requests=[{"number": PR_NUMBER, "id": 100}]),
            attempt_number=CI_RUN_ATTEMPT,
        )
        integ_fake, _ = _make_fake_gh_json(
            live_run=dict(integ_a2, pull_requests=[{"number": PR_NUMBER, "id": 200}]),
            run_id=INTEG_RUN_ID,
            job_id=INTEG_JOB_ID,
            attempt_number=2,
            job=integ_target_job,
            attempt_jobs=[{"total_count": 1, "jobs": [copy.deepcopy(integ_target_job)]}],
        )
        recorded_calls: list[list[str]] = []

        def counting_gh(args: list[str]) -> Any:
            recorded_calls.append(list(args))
            endpoint = args[1]
            if str(INTEG_RUN_ID) in endpoint or str(INTEG_JOB_ID) in endpoint:
                return integ_fake(args)
            return ci_fake(args)

        rec = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=counting_gh)
        self.assertEqual(len(recorded_calls), 6)
        self.assertEqual([d["verified"] for d in rec["jobReconciliation"]], [False, False])
        self.assertEqual(
            [d["reason"] for d in rec["jobReconciliation"]],
            ["identity_mismatch_pull_requests", "identity_mismatch_pull_requests"],
        )

    def test_l2_per_job_timestamp_aggregation_and_rerun_timestamp_basis(self) -> None:
        _, base_integ = _make_observation()["workflowRuns"]
        integ_a2 = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:16:30Z",
            updated_at="2026-12-16T21:16:45Z",
        )
        integ_a2_late = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:20:00Z",
            updated_at="2026-12-16T21:21:00Z",
        )
        integ_a2_no_start = dict(
            base_integ,
            run_attempt=2,
            updated_at="2026-12-16T21:16:45Z",
        )
        integ_check = _make_pr_view_payload()["statusCheckRollup"][2]

        def change_integ(**updates: Any) -> Callable[[dict[str, Any]], None]:
            return lambda v: v["statusCheckRollup"][2].update(updates)

        bad_cases: list[tuple[str, dict[str, Any], Callable[[dict[str, Any]], None], list[dict[str, Any]]]] = [
            (
                "exact_l2_split_inverted_timestamps",
                integ_a2,
                change_integ(completedAt=None),
                [dict(integ_check, startedAt=None, completedAt="2026-12-16T21:16:31Z")],
            ),
            (
                "exact_l2b_missing_both_timestamps_start_211630",
                integ_a2,
                change_integ(startedAt=None, completedAt=None),
                [],
            ),
            (
                "exact_l2b_missing_both_timestamps_start_212000",
                integ_a2_late,
                change_integ(startedAt=None, completedAt=None),
                [],
            ),
            (
                "l2b_missing_both_timestamps_no_run_started_at",
                integ_a2_no_start,
                change_integ(startedAt=None, completedAt=None),
                [],
            ),
            (
                "l2b_partial_missing_started_at_on_rerun",
                integ_a2,
                change_integ(startedAt=None, completedAt="2026-12-16T21:16:35Z"),
                [],
            ),
            (
                "l2b_partial_missing_completed_at_on_rerun",
                integ_a2,
                change_integ(startedAt="2026-12-16T21:16:32Z", completedAt=None),
                [],
            ),
        ]
        for label, integ_override, mutator, extra in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        integ_run=integ_override,
                        pr_view_mutator=mutator,
                        extra_checks=extra,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["source_conflict_timestamp"],
                        expected_contradictory_status="IN_PROGRESS",
                    )

        ok_cases: list[tuple[str, Callable[[dict[str, Any]], None], list[dict[str, Any]]]] = [
            (
                "matching_timestamps",
                change_integ(startedAt="2026-12-16T21:16:32Z", completedAt="2026-12-16T21:16:35Z"),
                [],
            ),
            (
                "valid_split_timestamps",
                change_integ(completedAt=None),
                [dict(integ_check, startedAt=None, completedAt="2026-12-16T21:16:35Z")],
            ),
            (
                "equivalent_tz_full",
                change_integ(
                    startedAt="2026-12-17T05:16:32+08:00",
                    completedAt="2026-12-17T05:16:35+08:00",
                ),
                [],
            ),
            (
                "equivalent_tz_split",
                change_integ(startedAt="2026-12-17T05:16:32+08:00", completedAt=None),
                [dict(integ_check, startedAt=None, completedAt="2026-12-17T05:16:35+08:00")],
            ),
        ]
        for label, mutator, extra in ok_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        integ_run=integ_a2,
                        pr_view_mutator=mutator,
                        extra_checks=extra,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                    )

    def test_l3_target_run_prior_attempt_job_recovery_and_conflict_guards(self) -> None:
        _, base_integ = _make_observation()["workflowRuns"]
        integ_a2 = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:16:30Z",
            updated_at="2026-12-16T21:16:45Z",
        )
        integ_a2_no_start = dict(
            base_integ,
            run_attempt=2,
            updated_at="2026-12-16T21:16:45Z",
        )
        integ_a1 = dict(
            base_integ,
            run_attempt=1,
            updated_at="2026-12-16T21:16:45Z",
        )
        integ_check = _make_pr_view_payload()["statusCheckRollup"][2]
        old_finished_failure = dict(
            integ_check,
            detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
            startedAt="2026-12-16T21:16:00Z",
            completedAt="2026-12-16T21:16:03Z",
            conclusion="FAILURE",
        )

        def only_integ_contradictory(pr_view: dict[str, Any]) -> None:
            pr_view["statusCheckRollup"][2]["status"] = "IN_PROGRESS"
            pr_view["statusCheckRollup"][0]["status"] = "COMPLETED"

        def both_contradictory(pr_view: dict[str, Any]) -> None:
            pr_view["statusCheckRollup"][2]["status"] = "IN_PROGRESS"

        # Positive controls (forward & reverse)
        for label, integ_override, mutator, expected_verified, expected_reasons in [
            ("exact_l3", integ_a2, only_integ_contradictory, [True], ["authoritative_job_completed"]),
            (
                "l3_both_contradictory",
                integ_a2,
                both_contradictory,
                [True, True],
                ["authoritative_job_completed", "authoritative_job_completed"],
            ),
            (
                "l3_no_run_started_at",
                integ_a2_no_start,
                only_integ_contradictory,
                [True],
                ["authoritative_job_completed"],
            ),
        ]:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        integ_run=integ_override,
                        pr_view_mutator=mutator,
                        extra_checks=[old_finished_failure],
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=expected_verified,
                        expected_reasons=expected_reasons,
                    )

        # Negative controls on target run
        default_integ_job = _make_job_payload(
            run_id=INTEG_RUN_ID,
            job_id=INTEG_JOB_ID,
            run_attempt=2,
            name=integ_check["name"],
            workflow_name=integ_a2["name"],
            started_at=integ_check["startedAt"],
            completed_at=integ_check["completedAt"],
            steps=[
                {
                    "name": "test",
                    "number": 1,
                    "status": "completed",
                    "conclusion": "success",
                    "started_at": integ_check["startedAt"],
                    "completed_at": integ_check["completedAt"],
                }
            ],
        )
        bad_cases: list[tuple[str, dict[str, Any], str]] = [
            (
                "target_k1_overlap_with_start",
                {
                    "integ_run": integ_a2,
                    "extra_checks": [
                        dict(
                            old_finished_failure,
                            startedAt="2026-12-16T21:16:31Z",
                            completedAt="2026-12-16T21:16:40Z",
                        )
                    ],
                },
                "source_conflict_sibling_check",
            ),
            (
                "target_k1_overlap_no_start",
                {
                    "integ_run": integ_a2_no_start,
                    "extra_checks": [
                        dict(
                            old_finished_failure,
                            startedAt="2026-12-16T21:16:31Z",
                            completedAt="2026-12-16T21:16:40Z",
                        )
                    ],
                },
                "source_conflict_sibling_check",
            ),
            (
                "target_old_31_31_after_run_started_at",
                {
                    "integ_run": integ_a2,
                    "extra_checks": [
                        dict(
                            old_finished_failure,
                            startedAt="2026-12-16T21:16:31Z",
                            completedAt="2026-12-16T21:16:31Z",
                        )
                    ],
                },
                "source_conflict_sibling_check",
            ),
            (
                "target_old_29_31_crosses_run_started_at",
                {
                    "integ_run": integ_a2,
                    "extra_checks": [
                        dict(
                            old_finished_failure,
                            startedAt="2026-12-16T21:16:29Z",
                            completedAt="2026-12-16T21:16:31Z",
                        )
                    ],
                },
                "source_conflict_sibling_check",
            ),
            (
                "target_old_29_31_caught_via_live_run_started_at",
                {
                    "integ_run": integ_a2_no_start,
                    "live_integ_run": integ_a2,
                    "extra_checks": [
                        dict(
                            old_finished_failure,
                            startedAt="2026-12-16T21:16:29Z",
                            completedAt="2026-12-16T21:16:31Z",
                        )
                    ],
                },
                "source_conflict_sibling_check",
            ),
            (
                "target_old_still_in_progress",
                {
                    "integ_run": integ_a2,
                    "extra_checks": [
                        dict(
                            old_finished_failure,
                            status="IN_PROGRESS",
                            conclusion=None,
                            completedAt=None,
                        )
                    ],
                },
                "source_conflict_sibling_check",
            ),
            (
                "target_attempt_1_with_old_failure",
                {
                    "integ_run": integ_a1,
                    "extra_checks": [old_finished_failure],
                },
                "source_conflict_sibling_check",
            ),
            (
                "target_attempt_2_three_distinct_job_ids",
                {
                    "integ_run": integ_a2,
                    "extra_checks": [
                        dict(
                            old_finished_failure,
                            detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 2),
                            startedAt="2026-12-16T21:15:50Z",
                            completedAt="2026-12-16T21:15:55Z",
                        ),
                        old_finished_failure,
                    ],
                },
                "source_conflict_sibling_check",
            ),
            (
                "target_g1b_current_attempt_sibling_missing_from_attempt_jobs",
                {
                    "integ_run": integ_a2,
                    "extra_checks": [
                        dict(
                            integ_check,
                            name="Other integ check",
                            detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID + 10),
                        )
                    ],
                    "integ_attempt_jobs": [{"total_count": 1, "jobs": [copy.deepcopy(default_integ_job)]}],
                },
                "missing_rollup_job_in_attempt_jobs",
            ),
            (
                "target_old_failure_present_in_attempt_2_jobs",
                {
                    "integ_run": integ_a2,
                    "extra_checks": [old_finished_failure],
                    "integ_attempt_jobs": [
                        {
                            "total_count": 2,
                            "jobs": [
                                copy.deepcopy(default_integ_job),
                                _make_job_payload(
                                    run_id=INTEG_RUN_ID,
                                    job_id=INTEG_JOB_ID - 1,
                                    run_attempt=2,
                                    name=integ_check["name"],
                                    workflow_name=integ_a2["name"],
                                    status="completed",
                                    conclusion="failure",
                                    started_at="2026-12-16T21:16:00Z",
                                    completed_at="2026-12-16T21:16:03Z",
                                    steps=[],
                                ),
                            ],
                        }
                    ],
                },
                "source_conflict_attempt_failure",
            ),
            (
                "target_old_success_present_in_attempt_2_jobs",
                {
                    "integ_run": integ_a2,
                    "extra_checks": [old_finished_failure],
                    "integ_attempt_jobs": [
                        {
                            "total_count": 2,
                            "jobs": [
                                copy.deepcopy(default_integ_job),
                                _make_job_payload(
                                    run_id=INTEG_RUN_ID,
                                    job_id=INTEG_JOB_ID - 1,
                                    run_attempt=2,
                                    name=integ_check["name"],
                                    workflow_name=integ_a2["name"],
                                    status="completed",
                                    conclusion="success",
                                    started_at="2026-12-16T21:16:00Z",
                                    completed_at="2026-12-16T21:16:03Z",
                                    steps=[],
                                ),
                            ],
                        }
                    ],
                },
                "source_conflict_sibling_check",
            ),
        ]
        for label, kw, expected_reason in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        pr_view_mutator=only_integ_contradictory,
                        reverse_checks=rev,
                        **kw,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=[expected_reason],
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Target check IS the older job (:00-:03 IN_PROGRESS+SUCCESS) while newer job (:32-:35) exists
        def target_is_older_job(pr_view: dict[str, Any]) -> None:
            pr_view["statusCheckRollup"][0]["status"] = "COMPLETED"
            pr_view["statusCheckRollup"][2].update(
                detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
                status="IN_PROGRESS",
                conclusion="SUCCESS",
                startedAt="2026-12-16T21:16:00Z",
                completedAt="2026-12-16T21:16:03Z",
            )

        for rev in (False, True):
            with self.subTest(case="target_is_older_job", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    integ_run=integ_a2,
                    pr_view_mutator=target_is_older_job,
                    extra_checks=[copy.deepcopy(integ_check)],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_before_status="success",
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[False],
                    expected_reasons=["source_conflict_sibling_check"],
                    expected_contradictory_status="IN_PROGRESS",
                )

    # ── Codex2 PR #4107 review round 8 regressions (M1–M3) ────────────────

    def test_m1_cross_job_earliest_attempt_start_bound_before_prior_attempt_exemption(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        _, other_ci_check, integ_check = _make_pr_view_payload()["statusCheckRollup"]
        ci_a2_no_start = dict(base_ci, run_attempt=2)
        integ_a2_no_start = dict(base_integ, run_attempt=2, updated_at="2026-12-16T21:16:45Z")
        later_start = "2026-12-16T21:14:10Z"
        ci_target_job_a2 = _make_job_payload(run_attempt=2)
        ci_other_job_a2 = _make_job_payload(
            run_attempt=2,
            job_id=OTHER_CI_JOB_ID,
            name=other_ci_check["name"],
            started_at=later_start,
            completed_at=other_ci_check["completedAt"],
            steps=[
                dict(
                    _completed_steps()[0],
                    started_at=later_start,
                    completed_at=other_ci_check["completedAt"],
                )
            ],
        )

        def set_other_started(v: dict[str, Any]) -> None:
            v["statusCheckRollup"][1]["startedAt"] = later_start

        def set_other_started_and_drop_target_times(v: dict[str, Any]) -> None:
            v["statusCheckRollup"][0].update(startedAt=None, completedAt=None)
            v["statusCheckRollup"][1]["startedAt"] = later_start

        old_base = dict(
            other_ci_check,
            detailsUrl=_make_job_url(job_id=OTHER_CI_JOB_ID - 1),
            conclusion="FAILURE",
        )
        m1_negative_cases: list[tuple[str, int, dict[str, Any], str]] = [
            (
                "exact_m1_failure_211408_211409",
                CI_RUN_ID,
                {
                    "ci_run": ci_a2_no_start,
                    "ci_attempt_jobs": [{"total_count": 2, "jobs": [ci_target_job_a2, ci_other_job_a2]}],
                    "extra_checks": [dict(old_base, startedAt="2026-12-16T21:14:08Z", completedAt="2026-12-16T21:14:09Z")],
                    "pr_view_mutator": set_other_started,
                },
                "source_conflict_sibling_check",
            ),
            (
                "m1_cancelled_211408_211409",
                CI_RUN_ID,
                {
                    "ci_run": ci_a2_no_start,
                    "ci_attempt_jobs": [{"total_count": 2, "jobs": [ci_target_job_a2, ci_other_job_a2]}],
                    "extra_checks": [
                        dict(
                            old_base,
                            startedAt="2026-12-16T21:14:08Z",
                            completedAt="2026-12-16T21:14:09Z",
                            conclusion="CANCELLED",
                        )
                    ],
                    "pr_view_mutator": set_other_started,
                },
                "source_conflict_sibling_check",
            ),
            (
                "m1_starts_at_earliest_211359",
                CI_RUN_ID,
                {
                    "ci_run": ci_a2_no_start,
                    "ci_attempt_jobs": [{"total_count": 2, "jobs": [ci_target_job_a2, ci_other_job_a2]}],
                    "extra_checks": [dict(old_base, startedAt="2026-12-16T21:13:59Z", completedAt="2026-12-16T21:14:00Z")],
                    "pr_view_mutator": set_other_started,
                },
                "source_conflict_sibling_check",
            ),
            (
                "m1_crosses_earliest_211359",
                CI_RUN_ID,
                {
                    "ci_run": ci_a2_no_start,
                    "ci_attempt_jobs": [{"total_count": 2, "jobs": [ci_target_job_a2, ci_other_job_a2]}],
                    "extra_checks": [dict(old_base, startedAt="2026-12-16T21:13:58Z", completedAt="2026-12-16T21:14:00Z")],
                    "pr_view_mutator": set_other_started,
                },
                "source_conflict_sibling_check",
            ),
            (
                "m1_target_rollup_omits_times_caught_via_attempt_jobs",
                CI_RUN_ID,
                {
                    "ci_run": ci_a2_no_start,
                    "ci_attempt_jobs": [{"total_count": 2, "jobs": [ci_target_job_a2, ci_other_job_a2]}],
                    "extra_checks": [dict(old_base, startedAt="2026-12-16T21:14:08Z", completedAt="2026-12-16T21:14:09Z")],
                    "pr_view_mutator": set_other_started_and_drop_target_times,
                },
                "source_conflict_sibling_check",
            ),
            (
                "m1_retained_non_target_integ_attempt_2_no_run_started_at",
                INTEG_RUN_ID,
                {
                    "integ_run": integ_a2_no_start,
                    "extra_checks": [
                        dict(
                            integ_check,
                            name="Integ helper",
                            detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID + 10),
                            startedAt="2026-12-16T21:16:40Z",
                            completedAt="2026-12-16T21:16:45Z",
                        ),
                        dict(
                            integ_check,
                            name="Integ helper",
                            detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID + 9),
                            startedAt="2026-12-16T21:16:36Z",
                            completedAt="2026-12-16T21:16:38Z",
                            conclusion="FAILURE",
                        ),
                    ],
                    "pr_view_mutator": lambda v: v["statusCheckRollup"][2].update(
                        startedAt="2026-12-16T21:16:30Z",
                        completedAt="2026-12-16T21:16:35Z",
                    ),
                },
                "source_conflict_sibling_check",
            ),
            (
                "m1_g1b_current_attempt_missing_from_attempt_jobs",
                CI_RUN_ID,
                {
                    "ci_run": ci_a2_no_start,
                    "ci_attempt_jobs": [{"total_count": 1, "jobs": [ci_target_job_a2]}],
                },
                "missing_rollup_job_in_attempt_jobs",
            ),
        ]
        for label, failed_rid, kw, expected_reason in m1_negative_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=[expected_reason],
                        failed_run_id=failed_rid,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Positive controls: genuinely prior finished failure (21:13:57-21:13:58) and J2/L3 (21:16:00-21:16:03)
        m1_positive_cases: list[tuple[str, int, dict[str, Any]]] = [
            (
                "m1_old_finished_before_211359",
                CI_RUN_ID,
                {
                    "ci_run": ci_a2_no_start,
                    "ci_attempt_jobs": [{"total_count": 2, "jobs": [ci_target_job_a2, ci_other_job_a2]}],
                    "extra_checks": [dict(old_base, startedAt="2026-12-16T21:13:57Z", completedAt="2026-12-16T21:13:58Z")],
                    "pr_view_mutator": set_other_started,
                },
            ),
            (
                "m1_preserves_j2_l3_integ_prior_failure",
                INTEG_RUN_ID,
                {
                    "integ_run": dict(base_integ, run_attempt=2, run_started_at="2026-12-16T21:16:30Z", updated_at="2026-12-16T21:16:45Z"),
                    "extra_checks": [
                        dict(
                            integ_check,
                            detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
                            startedAt="2026-12-16T21:16:00Z",
                            completedAt="2026-12-16T21:16:03Z",
                            conclusion="FAILURE",
                        )
                    ],
                },
            ),
        ]
        for label, failed_rid, kw in m1_positive_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=failed_rid,
                    )

    def test_m2_superseded_job_id_and_cross_run_tree_and_node_identity_guards(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        integ_a2 = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:16:30Z",
            updated_at="2026-12-16T21:16:45Z",
        )
        integ_check = _make_pr_view_payload()["statusCheckRollup"][2]

        def make_superseded_run(conclusion: str = "failure") -> dict[str, Any]:
            return _make_run_payload(
                run_id=INTEG_RUN_ID - 1,
                name=integ_a2["name"],
                workflow_id=integ_a2["workflow_id"],
                conclusion=conclusion,
                updated_at="2026-12-16T21:16:21Z",
            )

        def make_superseded_check(job_id: int, conclusion: str = "FAILURE") -> dict[str, Any]:
            return dict(
                integ_check,
                detailsUrl=_make_job_url(REPO, INTEG_RUN_ID - 1, job_id),
                startedAt="2026-12-16T21:14:08Z",
                completedAt="2026-12-16T21:14:09Z",
                conclusion=conclusion,
            )

        def tree(ch: str) -> dict[str, str]:
            return {"id": HEAD_SHA, "tree_id": ch * 40}

        def both_contradictory(v: dict[str, Any]) -> None:
            v["statusCheckRollup"][2]["status"] = "IN_PROGRESS"

        extra_same_head_run = _make_run_payload(
            run_id=INTEG_RUN_ID + 50,
            workflow_id=INTEG_WORKFLOW_ID + 50,
            name="Security",
            created_at="2026-12-16T21:14:00Z",
            updated_at="2026-12-16T21:16:00Z",
        )

        # Negative controls (forward & reverse)
        bad_cases: list[tuple[str, dict[str, Any], list[bool], list[str]]] = [
            # M2: superseded run shares job_id with recovery run
            (
                "exact_m2_superseded_failure_shared_job_id",
                {
                    "extra_runs": [make_superseded_run("failure")],
                    "extra_checks": [make_superseded_check(INTEG_JOB_ID, "FAILURE")],
                },
                [False],
                ["attempt_job_identity_mismatch"],
            ),
            (
                "m2_superseded_cancelled_shared_job_id",
                {
                    "extra_runs": [make_superseded_run("cancelled")],
                    "extra_checks": [make_superseded_check(INTEG_JOB_ID, "CANCELLED")],
                },
                [False],
                ["attempt_job_identity_mismatch"],
            ),
            (
                "m2_both_contradictory_superseded_shared_job_id",
                {
                    "extra_runs": [make_superseded_run("failure")],
                    "extra_checks": [make_superseded_check(INTEG_JOB_ID, "FAILURE")],
                    "pr_view_mutator": both_contradictory,
                },
                [False, False],
                ["attempt_job_identity_mismatch", "attempt_job_identity_mismatch"],
            ),
            # M2b: cross-run head_commit.tree_id conflicts
            (
                "exact_m2b_ci_tree_a_integ_tree_b",
                {
                    "ci_run": dict(base_ci, head_commit=tree("a")),
                    "integ_run": dict(integ_a2, head_commit=tree("b")),
                },
                [False],
                ["identity_mismatch_sha"],
            ),
            (
                "m2b_obs_ci_omits_tree_live_ci_a_integ_b",
                {
                    "ci_run": base_ci,
                    "live_ci_run": dict(base_ci, head_commit=tree("a")),
                    "integ_run": dict(integ_a2, head_commit=tree("b")),
                },
                [False],
                ["identity_mismatch_sha"],
            ),
            (
                "m2b_ci_omits_tree_integ_a_extra_run_b",
                {
                    "ci_run": base_ci,
                    "integ_run": dict(integ_a2, head_commit=tree("a")),
                    "extra_runs": [dict(extra_same_head_run, head_commit=tree("b"))],
                },
                [False],
                ["identity_mismatch_sha"],
            ),
            # M2c: cross-run node_id collisions
            (
                "exact_m2c_ci_and_integ_share_node_id",
                {
                    "ci_run": dict(base_ci, node_id="R1"),
                    "integ_run": dict(integ_a2, node_id="R1"),
                },
                [False],
                ["identity_mismatch_run"],
            ),
            (
                "m2c_obs_ci_omits_node_live_ci_and_integ_share_R1",
                {
                    "ci_run": base_ci,
                    "live_ci_run": dict(base_ci, node_id="R1"),
                    "integ_run": dict(integ_a2, node_id="R1"),
                },
                [False],
                ["identity_mismatch_run"],
            ),
            (
                "m2c_both_contradictory_obs_omit_node_lives_share_R1",
                {
                    "ci_run": base_ci,
                    "live_ci_run": dict(base_ci, node_id="R1"),
                    "integ_run": integ_a2,
                    "live_integ_run": dict(integ_a2, node_id="R1"),
                    "pr_view_mutator": both_contradictory,
                },
                [False, False],
                ["identity_mismatch_run", "identity_mismatch_run"],
            ),
            (
                "m2c_ci_omits_node_integ_and_extra_run_share_R1",
                {
                    "ci_run": base_ci,
                    "integ_run": dict(integ_a2, node_id="R1"),
                    "extra_runs": [dict(extra_same_head_run, node_id="R1")],
                },
                [False],
                ["identity_mismatch_run"],
            ),
        ]
        for label, kw, exp_verified, exp_reasons in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=exp_verified,
                        expected_reasons=exp_reasons,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Positive controls (forward & reverse)
        ok_cases: list[tuple[str, dict[str, Any]]] = [
            (
                "m2_superseded_failure_distinct_job_id",
                {
                    "extra_runs": [make_superseded_run("failure")],
                    "extra_checks": [make_superseded_check(INTEG_JOB_ID - 1, "FAILURE")],
                },
            ),
            (
                "m2_superseded_cancelled_distinct_job_id",
                {
                    "extra_runs": [make_superseded_run("cancelled")],
                    "extra_checks": [make_superseded_check(INTEG_JOB_ID - 1, "CANCELLED")],
                },
            ),
            (
                "m2_superseded_failure_bare_run_url",
                {
                    "extra_runs": [make_superseded_run("failure")],
                    "extra_checks": [
                        dict(
                            make_superseded_check(INTEG_JOB_ID - 1, "FAILURE"),
                            detailsUrl=f"https://github.com/{REPO}/actions/runs/{INTEG_RUN_ID - 1}",
                        )
                    ],
                },
            ),
            (
                "m2b_matching_tree_id_a",
                {
                    "ci_run": dict(base_ci, head_commit=tree("a")),
                    "integ_run": dict(integ_a2, head_commit=tree("a")),
                },
            ),
            (
                "m2b_optional_tree_omitted_on_one_run",
                {
                    "ci_run": dict(base_ci, head_commit=tree("a")),
                    "integ_run": integ_a2,
                },
            ),
            (
                "m2c_distinct_run_node_ids",
                {
                    "ci_run": dict(base_ci, node_id="R1"),
                    "live_ci_run": dict(base_ci, node_id="R1"),
                    "integ_run": dict(integ_a2, node_id="R2"),
                    "live_integ_run": dict(integ_a2, node_id="R2"),
                },
            ),
            (
                "m2c_optional_node_id_omitted_on_one_run",
                {
                    "ci_run": dict(base_ci, node_id="R1"),
                    "integ_run": integ_a2,
                },
            ),
        ]
        for label, kw in ok_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                    )

    def test_m3_mutual_missing_rollup_completed_at_deferred_authoritative_verification(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        ci_with_start = dict(base_ci, run_started_at=CREATED_AT)
        integ_a2 = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:16:30Z",
            updated_at="2026-12-16T21:16:45Z",
        )
        integ_check = _make_pr_view_payload()["statusCheckRollup"][2]
        default_integ_job = _make_job_payload(
            run_id=INTEG_RUN_ID,
            job_id=INTEG_JOB_ID,
            run_attempt=2,
            name=integ_check["name"],
            workflow_name=integ_a2["name"],
            started_at=integ_check["startedAt"],
            completed_at=integ_check["completedAt"],
            steps=[
                {
                    "name": "test",
                    "number": 1,
                    "status": "completed",
                    "conclusion": "success",
                    "started_at": integ_check["startedAt"],
                    "completed_at": integ_check["completedAt"],
                }
            ],
        )

        def both_missing_completed(v: dict[str, Any]) -> None:
            for i in (0, 2):
                v["statusCheckRollup"][i].update(status="IN_PROGRESS", completedAt=None)

        def both_missing_both_times(v: dict[str, Any]) -> None:
            for i in (0, 2):
                v["statusCheckRollup"][i].update(
                    status="IN_PROGRESS",
                    startedAt=None,
                    completedAt=None,
                )

        # Positive controls (forward & reverse): both contradictory rows verified authoritatively
        for label, mutator in [
            ("exact_m3_both_missing_completed_at", both_missing_completed),
            ("m3_both_missing_started_and_completed_at", both_missing_both_times),
        ]:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_with_start,
                        integ_run=integ_a2,
                        reverse_checks=rev,
                        pr_view_mutator=mutator,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True, True],
                        expected_reasons=["authoritative_job_completed", "authoritative_job_completed"],
                    )

        # Confirm M3 actually executes all 6 authoritative endpoint calls (3 CI + 3 ci-integ)
        obs_m3 = _make_observation(ci_run=ci_with_start)
        obs_m3["workflowRuns"][1] = copy.deepcopy(integ_a2)
        both_missing_completed(obs_m3)
        ci_fake, _ = _make_fake_gh_json(live_run=ci_with_start, attempt_number=CI_RUN_ATTEMPT)
        integ_fake, _ = _make_fake_gh_json(
            live_run=integ_a2,
            run_id=INTEG_RUN_ID,
            job_id=INTEG_JOB_ID,
            attempt_number=2,
            job=default_integ_job,
            attempt_jobs=[{"total_count": 1, "jobs": [copy.deepcopy(default_integ_job)]}],
        )
        m3_calls: list[list[str]] = []

        def counting_m3_gh(args: list[str]) -> Any:
            m3_calls.append(list(args))
            endpoint = args[1]
            if str(INTEG_RUN_ID) in endpoint or str(INTEG_JOB_ID) in endpoint:
                return integ_fake(args)
            return ci_fake(args)

        rec_m3 = reconcile_contradictory_action_checks(REPO, obs_m3, gh_json_fn=counting_m3_gh)
        self.assertEqual(len(m3_calls), 6)
        self.assertEqual([d["verified"] for d in rec_m3["jobReconciliation"]], [True, True])
        self.assertEqual(
            [d["reason"] for d in rec_m3["jobReconciliation"]],
            ["authoritative_job_completed", "authoritative_job_completed"],
        )

        # L2b preserved: unverified COMPLETED+SUCCESS row missing completedAt blocks with 0 live calls
        obs_l2b = _make_observation(ci_run=ci_with_start)
        obs_l2b["workflowRuns"][1] = copy.deepcopy(integ_a2)
        obs_l2b["statusCheckRollup"][0].update(status="IN_PROGRESS", completedAt=None)
        obs_l2b["statusCheckRollup"][2].update(status="COMPLETED", completedAt=None)
        l2b_calls: list[list[str]] = []

        def forbid_calls(args: list[str]) -> Any:
            l2b_calls.append(list(args))
            raise AssertionError(f"unexpected live call: {args}")

        rec_l2b = reconcile_contradictory_action_checks(REPO, obs_l2b, gh_json_fn=forbid_calls)
        self.assertEqual(len(l2b_calls), 0)
        self.assertEqual(github_bus.candidate_ci_status(rec_l2b)[0], "running")
        self.assertEqual([d["verified"] for d in rec_l2b["jobReconciliation"]], [False])
        self.assertEqual([d["reason"] for d in rec_l2b["jobReconciliation"]], ["source_conflict_timestamp"])

        # Partial verification failures on M3 must revoke both rows conservatively
        partial_failure_cases: list[tuple[str, dict[str, Any], str]] = [
            (
                "m3_integ_job_query_fails",
                {"errors": {f"repos/{REPO}/actions/jobs/{INTEG_JOB_ID}": RuntimeError("boom")}},
                "query_failed:RuntimeError",
            ),
            (
                "m3_integ_job_still_in_progress",
                {
                    "integ_job": dict(
                        default_integ_job,
                        status="in_progress",
                        conclusion=None,
                        completed_at=None,
                        steps=[],
                    )
                },
                "job_still_running",
            ),
            (
                "m3_integ_job_started_before_run_started_at",
                {
                    "integ_job": dict(
                        default_integ_job,
                        started_at="2026-12-16T21:16:20Z",
                    )
                },
                "source_conflict_timestamp",
            ),
            (
                "m3_live_integ_run_in_progress",
                {"live_integ_run": dict(integ_a2, status="in_progress", conclusion=None)},
                "run_not_completed_success",
            ),
        ]
        for label, kw, integ_reason in partial_failure_cases:
            for rev in (False, True):
                expected_reasons = (
                    [integ_reason, "source_conflict_timestamp"]
                    if rev
                    else ["source_conflict_timestamp", integ_reason]
                )
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_with_start,
                        integ_run=integ_a2,
                        pr_view_mutator=both_missing_completed,
                        reverse_checks=rev,
                        **kw,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False, False],
                        expected_reasons=expected_reasons,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Unverified sibling missing completedAt alongside M3 contradictory rows still blocks both
        extra_integ_sibling = _make_job_payload(
            run_id=INTEG_RUN_ID,
            job_id=INTEG_JOB_ID + 10,
            run_attempt=2,
            name="Other integ check",
            workflow_name=integ_a2["name"],
            started_at=integ_check["startedAt"],
            completed_at=integ_check["completedAt"],
            steps=[
                {
                    "name": "test",
                    "number": 1,
                    "status": "completed",
                    "conclusion": "success",
                    "started_at": integ_check["startedAt"],
                    "completed_at": integ_check["completedAt"],
                }
            ],
        )
        for rev in (False, True):
            with self.subTest(case="m3_with_unverified_missing_completed_sibling", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_with_start,
                    integ_run=integ_a2,
                    pr_view_mutator=both_missing_completed,
                    extra_checks=[
                        dict(
                            integ_check,
                            name="Other integ check",
                            status="COMPLETED",
                            conclusion="SUCCESS",
                            completedAt=None,
                            detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID + 10),
                        )
                    ],
                    integ_attempt_jobs=[
                        {"total_count": 2, "jobs": [copy.deepcopy(default_integ_job), copy.deepcopy(extra_integ_sibling)]}
                    ],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=[False, False],
                    expected_reasons=["source_conflict_timestamp", "source_conflict_timestamp"],
                    expected_contradictory_status="IN_PROGRESS",
                )

    # ── Codex2 PR #4107 review round 9 regressions (N1–N4) ────────────────

    def test_n1_superseded_run_check_timestamp_contradiction_and_later_rerun_guards(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        base_ci_check, _, base_integ_check = _make_pr_view_payload()["statusCheckRollup"]
        earlier_ci_id = base_ci["id"] - 1
        earlier_integ_id = base_integ["id"] - 1
        prefix = "2026-12-16T21:"

        def make_earlier_ci(
            *,
            updated_at: str = prefix + "13:55Z",
            run_started_at: str | None = prefix + "13:45Z",
            run_attempt: int = 2,
            status: str = "completed",
            conclusion: str | None = "failure",
        ) -> dict[str, Any]:
            run = _make_run_payload(
                run_id=earlier_ci_id,
                created_at=prefix + "13:40Z",
                updated_at=updated_at,
                run_attempt=run_attempt,
                status=status,
                conclusion=conclusion,
            )
            if run_started_at is not None:
                run["run_started_at"] = run_started_at
            return run

        def make_earlier_ci_check(
            *,
            started_at: str = prefix + "20:00Z",
            completed_at: str | None = prefix + "20:05Z",
            status: str = "COMPLETED",
            conclusion: str | None = "FAILURE",
            details_url: str | None = None,
        ) -> dict[str, Any]:
            return dict(
                base_ci_check,
                status=status,
                conclusion=conclusion,
                detailsUrl=(
                    _make_job_url(REPO, earlier_ci_id, CONTRADICTORY_JOB_ID + 1)
                    if details_url is None
                    else details_url
                ),
                startedAt=started_at,
                completedAt=completed_at,
            )

        earlier_integ_n1 = _make_run_payload(
            run_id=earlier_integ_id,
            name=base_integ["name"],
            workflow_id=base_integ["workflow_id"],
            created_at=prefix + "13:40Z",
            updated_at=prefix + "13:55Z",
            run_attempt=2,
            status="completed",
            conclusion="failure",
        )
        earlier_integ_n1["run_started_at"] = prefix + "13:45Z"
        earlier_integ_n1_check = dict(
            base_integ_check,
            status="COMPLETED",
            conclusion="FAILURE",
            detailsUrl=_make_job_url(REPO, earlier_integ_id, INTEG_JOB_ID - 1),
            startedAt=prefix + "20:00Z",
            completedAt=prefix + "20:05Z",
        )

        # Negative controls (forward & reverse)
        bad_cases: list[tuple[str, int | None, dict[str, Any], str]] = [
            (
                "exact_n1_failure_check_after_updated_at",
                earlier_ci_id,
                {"extra_runs": [make_earlier_ci()], "extra_checks": [make_earlier_ci_check()]},
                "source_conflict_timestamp",
            ),
            (
                "n1_cancelled_check_after_updated_at",
                earlier_ci_id,
                {
                    "extra_runs": [make_earlier_ci(conclusion="cancelled")],
                    "extra_checks": [make_earlier_ci_check(conclusion="CANCELLED")],
                },
                "source_conflict_timestamp",
            ),
            (
                "n1_in_progress_run_and_check",
                None,
                {
                    "extra_runs": [make_earlier_ci(status="in_progress", conclusion=None)],
                    "extra_checks": [
                        make_earlier_ci_check(
                            status="IN_PROGRESS",
                            conclusion=None,
                            completed_at=None,
                        )
                    ],
                },
                "run_superseded_by_later_rerun",
            ),
            (
                "n1_attempt_2_consistent_late_updated_at_and_check",
                earlier_ci_id,
                {
                    "extra_runs": [make_earlier_ci(updated_at=prefix + "20:10Z")],
                    "extra_checks": [make_earlier_ci_check()],
                },
                "run_superseded_by_later_rerun",
            ),
            (
                "n1_attempt_1_completed_check_after_updated_at",
                earlier_ci_id,
                {
                    "extra_runs": [make_earlier_ci(run_attempt=1)],
                    "extra_checks": [make_earlier_ci_check()],
                },
                "source_conflict_timestamp",
            ),
            (
                "n1_ci_integ_superseded_check_after_updated_at",
                earlier_integ_id,
                {
                    "extra_runs": [earlier_integ_n1],
                    "extra_checks": [earlier_integ_n1_check],
                },
                "source_conflict_timestamp",
            ),
            (
                "n1_bare_run_url_check_after_updated_at",
                earlier_ci_id,
                {
                    "extra_runs": [make_earlier_ci()],
                    "extra_checks": [
                        make_earlier_ci_check(
                            details_url=f"https://github.com/{REPO}/actions/runs/{earlier_ci_id}"
                        )
                    ],
                },
                "source_conflict_timestamp",
            ),
        ]
        for label, failed_id, kw, expected_reason in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=[expected_reason],
                        failed_run_id=failed_id,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Positive controls (forward & reverse)
        old_attempt1_late_job = _make_run_payload(
            run_id=earlier_ci_id,
            created_at=prefix + "13:50Z",
            updated_at=prefix + "16:00Z",
            run_attempt=1,
            conclusion="failure",
        )
        ok_cases: list[tuple[str, int, dict[str, Any]]] = [
            (
                "earlier_attempt_2_failure_46_to_54_before_target",
                earlier_ci_id,
                {
                    "extra_runs": [make_earlier_ci()],
                    "extra_checks": [
                        make_earlier_ci_check(
                            started_at=prefix + "13:46Z",
                            completed_at=prefix + "13:54Z",
                        )
                    ],
                },
            ),
            (
                "h1_old_attempt_1_late_job_finished_before_updated_at",
                earlier_ci_id,
                {
                    "extra_runs": [old_attempt1_late_job],
                    "extra_checks": [
                        make_earlier_ci_check(
                            started_at=prefix + "15:30Z",
                            completed_at=prefix + "15:55Z",
                        )
                    ],
                },
            ),
        ]
        for label, failed_id, kw in ok_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=failed_id,
                    )

    def test_n2_bidirectional_pr_number_and_id_consistency_across_obs_and_live(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        integ_a2 = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:16:30Z",
            updated_at="2026-12-16T21:16:45Z",
        )
        newer_fail = _make_run_payload(
            run_id=base_ci["id"] + 1,
            created_at="2026-12-16T21:20:00Z",
            updated_at="2026-12-16T21:21:00Z",
            conclusion="failure",
        )

        def pr(number: int, pr_id: int | None = 444) -> list[dict[str, Any]]:
            entry: dict[str, Any] = {"number": number}
            if pr_id is not None:
                entry["id"] = pr_id
            return [entry]

        def both_contradictory(v: dict[str, Any]) -> None:
            v["statusCheckRollup"][2]["status"] = "IN_PROGRESS"

        # Negative controls (forward & reverse)
        bad_cases: list[tuple[str, dict[str, Any], list[bool], list[str]]] = [
            (
                "exact_n2_3743_id_444_vs_newer_3744_id_444",
                {
                    "ci_run": dict(base_ci, pull_requests=pr(PR_NUMBER, 444)),
                    "extra_runs": [dict(newer_fail, pull_requests=pr(PR_NUMBER + 1, 444))],
                },
                [False],
                ["identity_mismatch_pull_requests"],
            ),
            (
                "n2_obs_omits_id_live_ci_has_3743_444_vs_extra_3744_444",
                {
                    "ci_run": dict(base_ci, pull_requests=pr(PR_NUMBER, None)),
                    "live_ci_run": dict(base_ci, pull_requests=pr(PR_NUMBER, 444)),
                    "extra_runs": [dict(newer_fail, pull_requests=pr(PR_NUMBER + 1, 444))],
                },
                [False],
                ["identity_mismatch_pull_requests"],
            ),
            (
                "n2_single_run_duplicate_id_across_3743_and_3744",
                {
                    "ci_run": dict(
                        base_ci,
                        pull_requests=[
                            {"number": PR_NUMBER, "id": 444},
                            {"number": PR_NUMBER + 1, "id": 444},
                        ],
                    ),
                },
                [False],
                ["identity_mismatch_pull_requests"],
            ),
            (
                "n2_cross_live_collision_ci_3743_444_vs_integ_3744_444",
                {
                    "ci_run": dict(base_ci, pull_requests=pr(PR_NUMBER, None)),
                    "live_ci_run": dict(base_ci, pull_requests=pr(PR_NUMBER, 444)),
                    "integ_run": dict(integ_a2, pull_requests=pr(PR_NUMBER, None)),
                    "live_integ_run": dict(
                        integ_a2,
                        pull_requests=[
                            {"number": PR_NUMBER},
                            {"number": PR_NUMBER + 1, "id": 444},
                        ],
                    ),
                    "pr_view_mutator": both_contradictory,
                },
                [False, False],
                ["identity_mismatch_pull_requests", "identity_mismatch_pull_requests"],
            ),
        ]
        for label, kw, exp_verified, exp_reasons in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=exp_verified,
                        expected_reasons=exp_reasons,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Native failure control: newer run tagged with #3743 id=444 is natively failure
        for rev in (False, True):
            with self.subTest(case="n2_same_pr_3743_id_444_native_failure", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=dict(base_ci, pull_requests=pr(PR_NUMBER, 444)),
                    extra_runs=[dict(newer_fail, pull_requests=pr(PR_NUMBER, 444))],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_before_status="failure",
                    expected_after_status="failure",
                    expected_recovery=False,
                    expected_verified=[False],
                    expected_reasons=["run_superseded"],
                    failed_run_id=newer_fail["id"],
                    expected_contradictory_status="IN_PROGRESS",
                )

        # Positive controls (forward & reverse)
        ok_cases: list[tuple[str, dict[str, Any]]] = [
            (
                "n2_unrelated_3744_distinct_id_445",
                {
                    "ci_run": dict(base_ci, pull_requests=pr(PR_NUMBER, 444)),
                    "extra_runs": [dict(newer_fail, pull_requests=pr(PR_NUMBER + 1, 445))],
                },
            ),
            (
                "n2_unrelated_3744_without_id",
                {
                    "ci_run": dict(base_ci, pull_requests=pr(PR_NUMBER, 444)),
                    "extra_runs": [dict(newer_fail, pull_requests=pr(PR_NUMBER + 1, None))],
                },
            ),
        ]
        for label, kw in ok_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                    )

    def test_n3_strict_type_snapshot_deduplication_order_independence(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        integ_a2 = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:16:30Z",
            updated_at="2026-12-16T21:16:45Z",
        )
        bad_bool_attempt = dict(base_ci, run_attempt=True)
        bad_float_wf = dict(base_ci, workflow_id=float(base_ci["workflow_id"]))
        pr_int = dict(base_ci, pull_requests=[{"number": PR_NUMBER, "id": 1}])
        pr_bool = dict(base_ci, pull_requests=[{"number": PR_NUMBER, "id": True}])
        bad_integ_bool = dict(integ_a2, run_attempt=True)
        good_integ_one = dict(integ_a2, run_attempt=1)

        bad_cases: list[tuple[str, dict[str, Any]]] = [
            ("n3_bool_attempt_before_int", {"extra_runs": [bad_bool_attempt, base_ci]}),
            ("n3_int_attempt_before_bool", {"extra_runs": [base_ci, bad_bool_attempt]}),
            ("n3_float_workflow_id_before_int", {"extra_runs": [bad_float_wf, base_ci]}),
            ("n3_int_workflow_id_before_float", {"extra_runs": [base_ci, bad_float_wf]}),
            ("n3_nested_pr_bool_id_before_int", {"ci_run": pr_bool, "extra_runs": [pr_int]}),
            ("n3_nested_pr_int_id_before_bool", {"ci_run": pr_int, "extra_runs": [pr_bool]}),
            ("n3_non_target_integ_bool_before_int", {"integ_run": bad_integ_bool, "extra_runs": [good_integ_one]}),
            ("n3_non_target_integ_int_before_bool", {"integ_run": good_integ_one, "extra_runs": [bad_integ_bool]}),
        ]
        for label, kw in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["conflicting_workflow_run_snapshots"],
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Attempt-jobs duplicate with bool vs int run_attempt must conflict in both orders
        ci_job = _make_job_payload()
        ci_job_bool = dict(ci_job, run_attempt=True)
        for label, jobs_pair in [
            ("attempt_jobs_bool_before_int", [ci_job_bool, ci_job]),
            ("attempt_jobs_int_before_bool", [ci_job, ci_job_bool]),
        ]:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_job=ci_job,
                        ci_attempt_jobs=[{"total_count": 1, "jobs": jobs_pair}],
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["conflicting_attempt_jobs_snapshot"],
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Positive control: exact identical duplicate run snapshot deduplicates cleanly
        for rev in (False, True):
            with self.subTest(case="n3_exact_identical_duplicate_run_snapshot", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    extra_runs=[copy.deepcopy(base_ci)],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                )

    def test_n4_unknown_attempt_retained_run_requires_timestamp_basis(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        prev_failed_integ = _make_run_payload(
            run_id=base_integ["id"] - 1,
            name=base_integ["name"],
            workflow_id=base_integ["workflow_id"],
            conclusion="failure",
            updated_at="2026-12-16T21:16:21Z",
        )
        integ_attempt_none = dict(base_integ, run_attempt=None)
        integ_attempt_omitted = {k: v for k, v in base_integ.items() if k != "run_attempt"}
        integ_a2_with_start = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:16:30Z",
            updated_at="2026-12-16T21:16:45Z",
        )
        integ_a2_no_start = dict(
            base_integ,
            run_attempt=2,
            updated_at="2026-12-16T21:16:45Z",
        )

        def clear_integ_both(v: dict[str, Any]) -> None:
            v["statusCheckRollup"][2].update(startedAt=None, completedAt=None)

        def clear_integ_started(v: dict[str, Any]) -> None:
            v["statusCheckRollup"][2].update(startedAt=None)

        def clear_integ_completed(v: dict[str, Any]) -> None:
            v["statusCheckRollup"][2].update(completedAt=None)

        def skipped_integ_no_times(v: dict[str, Any]) -> None:
            v["statusCheckRollup"][2].update(
                conclusion="SKIPPED",
                startedAt=None,
                completedAt=None,
            )

        # Negative controls (forward & reverse)
        bad_cases: list[tuple[str, dict[str, Any], Callable[[dict[str, Any]], None]]] = [
            ("exact_n4_none_attempt_missing_both_times", integ_attempt_none, clear_integ_both),
            ("n4_omitted_attempt_missing_both_times", integ_attempt_omitted, clear_integ_both),
            ("n4_none_attempt_missing_started_at", integ_attempt_none, clear_integ_started),
            ("n4_none_attempt_missing_completed_at", integ_attempt_none, clear_integ_completed),
            ("n4_none_attempt_skipped_only_no_times", integ_attempt_none, skipped_integ_no_times),
        ]
        for label, integ_override, mutator in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        integ_run=integ_override,
                        extra_runs=[prev_failed_integ],
                        pr_view_mutator=mutator,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["source_conflict_timestamp"],
                        failed_run_id=prev_failed_integ["id"],
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Both contradictory with unknown attempt on ci-integ must reject both rows
        def both_contradictory_no_times(v: dict[str, Any]) -> None:
            v["statusCheckRollup"][2].update(
                status="IN_PROGRESS",
                startedAt=None,
                completedAt=None,
            )

        for rev in (False, True):
            expected_reasons = (
                ["missing_run_attempt", "source_conflict_timestamp"]
                if rev
                else ["source_conflict_timestamp", "missing_run_attempt"]
            )
            with self.subTest(case="n4_both_contradictory_unknown_attempt", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    integ_run=integ_attempt_none,
                    extra_runs=[prev_failed_integ],
                    pr_view_mutator=both_contradictory_no_times,
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=[False, False],
                    expected_reasons=expected_reasons,
                    failed_run_id=prev_failed_integ["id"],
                    expected_contradictory_status="IN_PROGRESS",
                )

        # Positive controls (forward & reverse)
        ok_cases: list[tuple[str, dict[str, Any], Callable[[dict[str, Any]], None] | None]] = [
            ("n4_complete_rerun_a2_with_start", integ_a2_with_start, None),
            ("n4_complete_rerun_a2_without_start", integ_a2_no_start, None),
            ("n4_none_attempt_with_complete_check_times", integ_attempt_none, None),
        ]
        for label, integ_override, mutator in ok_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        integ_run=integ_override,
                        extra_runs=[prev_failed_integ],
                        pr_view_mutator=mutator,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=prev_failed_integ["id"],
                    )

        # M3 positive control with run_attempt=2 and both contradictory missing times
        ci_with_start = dict(base_ci, run_started_at=CREATED_AT)

        def m3_both_missing(v: dict[str, Any]) -> None:
            for i in (0, 2):
                v["statusCheckRollup"][i].update(
                    status="IN_PROGRESS",
                    startedAt=None,
                    completedAt=None,
                )

        for rev in (False, True):
            with self.subTest(case="n4_m3_complete_rerun_preserved", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_with_start,
                    integ_run=integ_a2_with_start,
                    extra_runs=[prev_failed_integ],
                    pr_view_mutator=m3_both_missing,
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True, True],
                    expected_reasons=["authoritative_job_completed", "authoritative_job_completed"],
                    failed_run_id=prev_failed_integ["id"],
                )

    # ── Codex2 PR #4107 review round 10 regressions (O1–O3) ───────────────

    def test_o1_ambiguous_draft_name_and_missing_retained_check_name_rejected(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        base_checks = _make_pr_view_payload()["statusCheckRollup"]
        integ_check = base_checks[2]
        draft_name = github_bus.DRAFT_CHECKPOINT_CHECK_NAME
        failed_integ = _make_run_payload(
            run_id=base_integ["id"] - 1,
            name=base_integ["name"],
            workflow_id=base_integ["workflow_id"],
            created_at="2026-12-16T21:13:40Z",
            updated_at="2026-12-16T21:13:55Z",
            conclusion="failure",
        )
        st, et = integ_check["startedAt"], integ_check["completedAt"]
        integ_step = [dict(_completed_steps()[0], started_at=st, completed_at=et)]

        def _make_integ_job(name: str) -> dict[str, Any]:
            return _make_job_payload(
                run_id=base_integ["id"],
                job_id=INTEG_JOB_ID,
                run_attempt=2,
                workflow_name=base_integ["name"],
                name=name,
                started_at=st,
                completed_at=et,
                steps=integ_step,
            )

        # Exact O1: trailing space draft name on contradictory row [2] and CI row [0]
        for rev in (False, True):
            with self.subTest(case="exact_o1_both_contradictory", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    extra_runs=[failed_integ],
                    integ_job=_make_integ_job(draft_name),
                    pr_view_mutator=lambda v: v["statusCheckRollup"][2].update(
                        name=draft_name + " ", status="IN_PROGRESS"
                    ),
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=[False, False],
                    expected_reasons=["draft_checkpoint_run", "draft_checkpoint_run"],
                    failed_run_id=failed_integ["id"],
                    expected_contradictory_status="IN_PROGRESS",
                )
                for obs, rec in rounds:
                    orig_row = next(
                        c for c in obs["statusCheckRollup"] if c["detailsUrl"].endswith(str(INTEG_JOB_ID))
                    )
                    rec_row = next(
                        c for c in rec["statusCheckRollup"] if c["detailsUrl"].endswith(str(INTEG_JOB_ID))
                    )
                    self.assertEqual(orig_row["name"], draft_name + " ")
                    self.assertEqual(rec_row["name"], draft_name + " ")
                    self.assertEqual(rec_row["status"], "IN_PROGRESS")

        # O1 single-contradictory variant: only row [2] is IN_PROGRESS
        for rev in (False, True):
            with self.subTest(case="o1_only_draft_variant_contradictory", reverse=rev):
                def _only_row2(v: dict[str, Any]) -> None:
                    v["statusCheckRollup"][0].update(status="COMPLETED")
                    v["statusCheckRollup"][2].update(name=draft_name + " ", status="IN_PROGRESS")

                rounds = self._run_multi_endpoint_four_rounds(
                    extra_runs=[failed_integ],
                    integ_job=_make_integ_job(draft_name),
                    pr_view_mutator=_only_row2,
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=[False],
                    expected_reasons=["draft_checkpoint_run"],
                    failed_run_id=failed_integ["id"],
                    expected_contradictory_status="IN_PROGRESS",
                )
                for _, rec in rounds:
                    rec_row = next(
                        c for c in rec["statusCheckRollup"] if c["detailsUrl"].endswith(str(INTEG_JOB_ID))
                    )
                    self.assertEqual(rec_row["name"], draft_name + " ")
                    self.assertEqual(rec_row["status"], "IN_PROGRESS")

        # O1 non-contradictory variant: only CI row [0] is IN_PROGRESS, row [2] is COMPLETED with trailing space
        for rev in (False, True):
            with self.subTest(case="o1_completed_draft_variant_blocks_ci", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    extra_runs=[failed_integ],
                    integ_job=_make_integ_job(draft_name),
                    pr_view_mutator=lambda v: v["statusCheckRollup"][2].update(
                        name=draft_name + " ", status="COMPLETED"
                    ),
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=[False],
                    expected_reasons=["draft_checkpoint_run"],
                    failed_run_id=failed_integ["id"],
                    expected_contradictory_status="IN_PROGRESS",
                )

        # Extra ambiguous draft/full-CI name variants (leading space, case variant, trailing-space full ci-integ,
        # and both rollup + authoritative job carrying trailing space)
        for label, rollup_name, job_name, row2_status, expected_reason in [
            ("leading_space_draft", " " + draft_name, draft_name, "IN_PROGRESS", "draft_checkpoint_run"),
            ("case_variant_draft", draft_name.upper(), draft_name, "IN_PROGRESS", "draft_checkpoint_run"),
            ("both_trailing_space_draft", draft_name + " ", draft_name + " ", "IN_PROGRESS", "draft_checkpoint_run"),
            ("trailing_space_full_ci", "ci-integ ", "ci-integ", "IN_PROGRESS", "identity_mismatch_name"),
            ("trailing_space_full_ci_completed", "ci-integ ", "ci-integ", "COMPLETED", "identity_mismatch_name"),
        ]:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    expected_verified = [False, False] if row2_status == "IN_PROGRESS" else [False]
                    expected_reasons = (
                        [expected_reason, expected_reason]
                        if row2_status == "IN_PROGRESS"
                        else [expected_reason]
                    )
                    rounds = self._run_multi_endpoint_four_rounds(
                        extra_runs=[failed_integ],
                        integ_job=_make_integ_job(job_name),
                        pr_view_mutator=lambda v, rn=rollup_name, rs=row2_status: v[
                            "statusCheckRollup"
                        ][2].update(name=rn, status=rs),
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=expected_verified,
                        expected_reasons=expected_reasons,
                        failed_run_id=failed_integ["id"],
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Exact O1b: missing/blank name on retained sole ci-integ check
        for label, bad_name in [
            ("exact_o1b_name_none", None),
            ("o1b_name_empty", ""),
            ("o1b_name_whitespace", "   "),
        ]:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        extra_runs=[failed_integ],
                        pr_view_mutator=lambda v, bn=bad_name: v["statusCheckRollup"][2].update(
                            name=bn
                        ),
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["missing_check_identity"],
                        failed_run_id=failed_integ["id"],
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Exact draft-name control: remains native failure (CI row reconciles validly,
        # draft row is untouched and cannot recover failed genuine run)
        for rev in (False, True):
            with self.subTest(case="exact_draft_name_remains_failure", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    extra_runs=[failed_integ],
                    integ_job=_make_integ_job(draft_name),
                    pr_view_mutator=lambda v: v["statusCheckRollup"][2].update(
                        name=draft_name, status="IN_PROGRESS"
                    ),
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_before_status="failure",
                    expected_after_status="failure",
                    expected_recovery=False,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                    failed_run_id=failed_integ["id"],
                )
                for _, rec in rounds:
                    draft_row = next(
                        c for c in rec["statusCheckRollup"] if c["detailsUrl"].endswith(str(INTEG_JOB_ID))
                    )
                    self.assertEqual(draft_row["name"], draft_name)
                    self.assertEqual(draft_row["status"], "IN_PROGRESS")

        # Positive controls: genuine ci-integ still recovers (single and dual contradictory)
        for label, both_contradictory in [
            ("genuine_ci_integ_single_contradictory", False),
            ("genuine_ci_integ_both_contradictory", True),
        ]:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    mutator = (
                        (lambda v: v["statusCheckRollup"][2].update(status="IN_PROGRESS"))
                        if both_contradictory
                        else None
                    )
                    rounds = self._run_multi_endpoint_four_rounds(
                        extra_runs=[failed_integ],
                        integ_job=_make_integ_job("ci-integ"),
                        pr_view_mutator=mutator,
                        reverse_checks=rev,
                    )
                    expected_len = 2 if both_contradictory else 1
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True] * expected_len,
                        expected_reasons=["authoritative_job_completed"] * expected_len,
                        failed_run_id=failed_integ["id"],
                    )

    def test_o2_draft_exclusion_requires_verified_repo_run_and_workflow_identity(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        _, other_ci_check, integ_check = _make_pr_view_payload()["statusCheckRollup"]
        draft_name = github_bus.DRAFT_CHECKPOINT_CHECK_NAME
        newer_run_id = base_ci["id"] + 1
        failed_newer = _make_run_payload(
            run_id=newer_run_id,
            created_at="2026-12-16T21:20:00Z",
            updated_at="2026-12-16T21:21:00Z",
            conclusion="failure",
        )
        cancelled_newer = _make_run_payload(
            run_id=newer_run_id,
            created_at="2026-12-16T21:20:00Z",
            updated_at="2026-12-16T21:21:00Z",
            conclusion="cancelled",
        )
        in_progress_newer = _make_run_payload(
            run_id=newer_run_id,
            created_at="2026-12-16T21:20:00Z",
            updated_at="2026-12-16T21:21:00Z",
            status="in_progress",
            conclusion=None,
        )
        foreign_html_draft = _make_run_payload(
            run_id=49906399999,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:10:00Z",
            updated_at="2026-12-16T21:11:00Z",
        )
        foreign_html_draft["html_url"] = f"https://github.com/{FOREIGN_REPO}/actions/runs/49906399999"

        q_failed = dict(
            other_ci_check,
            conclusion="FAILURE",
            detailsUrl=_make_job_url(REPO, newer_run_id, 501),
            startedAt="2026-12-16T21:20:01Z",
            completedAt="2026-12-16T21:20:05Z",
        )
        q_cancelled = dict(q_failed, conclusion="CANCELLED")
        q_in_progress = dict(q_failed, status="IN_PROGRESS", conclusion=None, completedAt=None)

        # Native control: without spoofed draft link w, newer failed run is native failure
        native_rounds = self._run_multi_endpoint_four_rounds(
            extra_runs=[failed_newer],
            extra_checks=[q_failed],
        )
        self._assert_multi_round_outcome(
            native_rounds,
            expected_before_status="failure",
            expected_after_status="failure",
            expected_recovery=False,
            expected_verified=[False],
            expected_reasons=["run_superseded"],
        )

        bad_cases: list[tuple[str, dict[str, Any], list[dict[str, Any]], str]] = [
            (
                "exact_o2_foreign_draft_job_url_failed",
                failed_newer,
                [
                    q_failed,
                    dict(
                        q_failed,
                        name=draft_name,
                        workflowName=base_integ["name"],
                        detailsUrl=_make_job_url(FOREIGN_REPO, newer_run_id, 502),
                    ),
                ],
                "identity_mismatch_repo",
            ),
            (
                "o2_foreign_draft_job_url_cancelled",
                cancelled_newer,
                [
                    q_cancelled,
                    dict(
                        q_cancelled,
                        name=draft_name,
                        workflowName=base_integ["name"],
                        detailsUrl=_make_job_url(FOREIGN_REPO, newer_run_id, 502),
                    ),
                ],
                "identity_mismatch_repo",
            ),
            (
                "o2_foreign_draft_job_url_in_progress",
                in_progress_newer,
                [
                    q_in_progress,
                    dict(
                        q_in_progress,
                        name=draft_name,
                        workflowName=base_integ["name"],
                        detailsUrl=_make_job_url(FOREIGN_REPO, newer_run_id, 502),
                    ),
                ],
                "identity_mismatch_repo",
            ),
            (
                "o2_foreign_draft_bare_run_url",
                failed_newer,
                [
                    q_failed,
                    dict(
                        q_failed,
                        name=draft_name,
                        workflowName=base_ci["name"],
                        detailsUrl=f"https://github.com/{FOREIGN_REPO}/actions/runs/{newer_run_id}",
                    ),
                ],
                "identity_mismatch_repo",
            ),
            (
                "o2_same_repo_draft_job_url_workflow_mismatch",
                failed_newer,
                [
                    q_failed,
                    dict(
                        q_failed,
                        name=draft_name,
                        workflowName=base_integ["name"],
                        detailsUrl=_make_job_url(REPO, newer_run_id, 502),
                    ),
                ],
                "identity_mismatch_workflow",
            ),
            (
                "o2_same_repo_draft_bare_run_url_workflow_mismatch",
                failed_newer,
                [
                    q_failed,
                    dict(
                        q_failed,
                        name=draft_name,
                        workflowName=base_integ["name"],
                        detailsUrl=f"https://github.com/{REPO}/actions/runs/{newer_run_id}",
                    ),
                ],
                "identity_mismatch_workflow",
            ),
            (
                "o2_same_repo_draft_workflow_none",
                failed_newer,
                [
                    q_failed,
                    dict(
                        q_failed,
                        name=draft_name,
                        workflowName=None,
                        detailsUrl=_make_job_url(REPO, newer_run_id, 502),
                    ),
                ],
                "identity_mismatch_workflow",
            ),
            (
                "o2_draft_run_foreign_html_url",
                foreign_html_draft,
                [
                    dict(
                        integ_check,
                        name=draft_name,
                        conclusion="FAILURE",
                        detailsUrl=_make_job_url(REPO, 49906399999, 153809999999),
                    )
                ],
                "identity_mismatch_repo",
            ),
        ]
        for label, extra_run, extra_checks, expected_reason in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        extra_runs=[extra_run],
                        extra_checks=extra_checks,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=[expected_reason],
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Positive control: legitimate independent old draft run (K3 shape)
        old_draft_run = _make_run_payload(
            run_id=49906399999,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:10:00Z",
            updated_at="2026-12-16T21:11:00Z",
        )
        for label, extra_runs, details_url in [
            ("k3_job_url", [old_draft_run], _make_job_url(REPO, 49906399999, 153809999999)),
            ("k3_bare_run_url", [old_draft_run], f"https://github.com/{REPO}/actions/runs/49906399999"),
            ("k3_unlinked", [], ""),
        ]:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        extra_runs=extra_runs,
                        extra_checks=[
                            dict(
                                integ_check,
                                name=draft_name,
                                conclusion="FAILURE",
                                detailsUrl=details_url,
                            )
                        ],
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                    )

    def test_o3_prior_attempt_exemption_respects_current_attempt_job_created_at(self) -> None:
        base_ci, _ = _make_observation()["workflowRuns"]
        ci_check = _make_pr_view_payload()["statusCheckRollup"][0]
        ci_a2 = dict(base_ci, run_attempt=2, created_at="2026-12-16T21:13:40Z")
        base_target_a2 = _make_job_payload(run_attempt=2)
        base_sibling_a2 = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            run_attempt=2,
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:17Z",
        )
        prior_fail = dict(
            ci_check,
            status="COMPLETED",
            conclusion="FAILURE",
            detailsUrl=_make_job_url(job_id=CONTRADICTORY_JOB_ID - 1),
            startedAt="2026-12-16T21:13:53Z",
            completedAt="2026-12-16T21:13:57Z",
        )
        prior_cancel = dict(prior_fail, conclusion="CANCELLED")
        prior_at_bound = dict(
            prior_fail,
            startedAt="2026-12-16T21:13:55Z",
            completedAt="2026-12-16T21:13:55Z",
        )
        prior_overlap_end = dict(
            prior_fail,
            startedAt="2026-12-16T21:13:50Z",
            completedAt="2026-12-16T21:13:57Z",
        )
        skipped_sibling_early = dict(
            base_sibling_a2,
            conclusion="skipped",
            started_at=None,
            completed_at=None,
            created_at="2026-12-16T21:13:50Z",
            steps=[],
        )

        # Negative controls (forward & reverse)
        bad_cases: list[
            tuple[str, dict[str, Any], Any, dict[str, Any], Callable[[dict[str, Any]], None] | None]
        ] = [
            (
                "exact_o3_failure",
                dict(base_target_a2, created_at="2026-12-16T21:13:50Z"),
                None,
                prior_fail,
                None,
            ),
            (
                "o3_cancelled",
                dict(base_target_a2, created_at="2026-12-16T21:13:50Z"),
                None,
                prior_cancel,
                None,
            ),
            (
                "o3_single_job_only_created_at",
                dict(base_target_a2, created_at="2026-12-16T21:13:50Z"),
                [{"total_count": 2, "jobs": [base_target_a2, base_sibling_a2]}],
                prior_fail,
                None,
            ),
            (
                "o3_attempt_job_only_created_at",
                base_target_a2,
                [
                    {
                        "total_count": 2,
                        "jobs": [
                            dict(base_target_a2, created_at="2026-12-16T21:13:50Z"),
                            base_sibling_a2,
                        ],
                    }
                ],
                prior_fail,
                None,
            ),
            (
                "o3_sibling_job_created_at_only",
                base_target_a2,
                [
                    {
                        "total_count": 2,
                        "jobs": [
                            base_target_a2,
                            dict(base_sibling_a2, created_at="2026-12-16T21:13:50Z"),
                        ],
                    }
                ],
                prior_fail,
                None,
            ),
            (
                "o3_skipped_sibling_job_created_at",
                base_target_a2,
                [{"total_count": 2, "jobs": [base_target_a2, skipped_sibling_early]}],
                prior_fail,
                lambda v: v["statusCheckRollup"][1].update(
                    conclusion="SKIPPED", startedAt=None, completedAt=None
                ),
            ),
            (
                "o3_boundary_overlap_end",
                dict(base_target_a2, created_at="2026-12-16T21:13:55Z"),
                None,
                prior_overlap_end,
                None,
            ),
            (
                "o3_boundary_started_at_created_at",
                dict(base_target_a2, created_at="2026-12-16T21:13:55Z"),
                None,
                prior_at_bound,
                None,
            ),
        ]
        for label, ci_job, ci_attempt_jobs, extra_check, mutator in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        ci_job=ci_job,
                        ci_attempt_jobs=ci_attempt_jobs,
                        extra_checks=[extra_check],
                        pr_view_mutator=mutator,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["source_conflict_sibling_check"],
                        failed_run_id=base_ci["id"],
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Positive control: current attempt jobs created at :58, prior attempt finished :53-:57
        for rev in (False, True):
            with self.subTest(case="o3_positive_created_at_58", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_a2,
                    ci_job=dict(base_target_a2, created_at="2026-12-16T21:13:58Z"),
                    ci_attempt_jobs=[
                        {
                            "total_count": 2,
                            "jobs": [
                                dict(base_target_a2, created_at="2026-12-16T21:13:58Z"),
                                dict(base_sibling_a2, created_at="2026-12-16T21:13:58Z"),
                            ],
                        }
                    ],
                    extra_checks=[prior_fail],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                    failed_run_id=base_ci["id"],
                )

    # ── Codex PR #4107 review round 11 regressions (P1–P3) ────────────────

    def test_p1_full_ci_name_requires_verified_integration_workflow_job_evidence(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        integ_check = _make_pr_view_payload()["statusCheckRollup"][2]
        ci_a2 = dict(base_ci, run_attempt=2)
        draft_name = github_bus.DRAFT_CHECKPOINT_CHECK_NAME

        def draft_only_integ(pr_view: dict[str, Any]) -> None:
            pr_view["statusCheckRollup"][2].update(name=draft_name)

        # 1. Baseline draft-only control: remains running, recovery=False
        for rev in (False, True):
            with self.subTest(case="draft_baseline", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_a2,
                    pr_view_mutator=draft_only_integ,
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                    failed_run_id=CI_RUN_ID,
                )

        # 2. Negative cases via multi-endpoint candidate_pr_observation flow
        sec_run_id = CI_RUN_ID + 50
        sec_run = _make_run_payload(
            run_id=sec_run_id,
            workflow_id=INTEG_WORKFLOW_ID + 50,
            name="Security",
            created_at="2026-12-16T21:14:00Z",
            updated_at="2026-12-16T21:16:35Z",
        )
        sec_run["path"] = ".github/workflows/security.yml"
        wrong_path_integ_run_id = INTEG_RUN_ID + 50
        wrong_path_integ_run = _make_run_payload(
            run_id=wrong_path_integ_run_id,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:14:00Z",
            updated_at="2026-12-16T21:16:35Z",
        )
        wrong_path_integ_run["path"] = ".github/workflows/ci.yml"

        bad_cases: list[tuple[str, list[dict[str, Any]], dict[str, Any], str]] = [
            ("p1_details_url_none", [], dict(integ_check, detailsUrl=None), "invalid_job_details_url"),
            ("p1_details_url_empty", [], dict(integ_check, detailsUrl=""), "invalid_job_details_url"),
            ("p1_details_url_spaces", [], dict(integ_check, detailsUrl="   "), "invalid_job_details_url"),
            (
                "p1_details_url_external",
                [],
                dict(integ_check, detailsUrl="https://ci.external.example/build/1"),
                "invalid_job_details_url",
            ),
            (
                "p1_details_url_github_apps",
                [],
                dict(integ_check, detailsUrl="https://github.com/apps/vercel"),
                "invalid_job_details_url",
            ),
            (
                "p1_security_workflow_name",
                [sec_run],
                dict(
                    integ_check,
                    workflowName="Security",
                    detailsUrl=_make_job_url(REPO, sec_run_id, 901),
                ),
                "identity_mismatch_workflow",
            ),
            (
                "p1_security_run_spoofed_integ_workflow_name",
                [sec_run],
                dict(
                    integ_check,
                    workflowName=INTEG_WORKFLOW_NAME,
                    detailsUrl=_make_job_url(REPO, sec_run_id, 901),
                ),
                "identity_mismatch_workflow",
            ),
            (
                "p1_wrong_path_integ_run",
                [wrong_path_integ_run],
                dict(
                    integ_check,
                    workflowName=INTEG_WORKFLOW_NAME,
                    detailsUrl=_make_job_url(REPO, wrong_path_integ_run_id, 902),
                ),
                "identity_mismatch_workflow",
            ),
        ]
        for label, extra_runs, extra_check, expected_reason in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        extra_runs=extra_runs,
                        pr_view_mutator=draft_only_integ,
                        extra_checks=[extra_check],
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=[expected_reason],
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # 3. Direct call: official ci-integ URL points to a run missing from workflowRuns
        missing_run_id = INTEG_RUN_ID + 999
        for rev in (False, True):
            with self.subTest(case="p1_missing_workflow_run", reverse=rev):
                obs = _make_observation(
                    ci_run=ci_a2,
                    extra_checks=[
                        dict(
                            integ_check,
                            detailsUrl=_make_job_url(REPO, missing_run_id, 903),
                        )
                    ],
                )
                obs["statusCheckRollup"][2]["name"] = draft_name
                if rev:
                    obs["statusCheckRollup"].reverse()
                raw = copy.deepcopy(obs)
                fake_gh, calls = _make_fake_gh_json()
                rec = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
                self.assertEqual(obs, raw)
                self.assertEqual(calls, [])
                self.assertEqual(rec["jobReconciliation"][0]["verified"], False)
                self.assertEqual(rec["jobReconciliation"][0]["reason"], "missing_workflow_run")
                self.assertEqual(github_bus.candidate_ci_status(copy.deepcopy(rec))[0], "running")
                self.assertFalse(
                    github_bus.candidate_ci_recovery_observation_succeeded(
                        copy.deepcopy(rec), failed_run_id=CI_RUN_ID
                    )[0]
                )
                self.assertTrue(
                    all(
                        c["status"] == "IN_PROGRESS"
                        for c in rec["statusCheckRollup"]
                        if c["name"] == CONTRADICTORY_JOB_NAME
                    )
                )

        # 4. Positive control: genuine ci-integ + I4 general external / no-URL checks
        external_checks = [
            {
                "__typename": "StatusContext",
                "name": "codecov/project",
                "workflowName": "",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-12-16T21:14:00Z",
                "completedAt": "2026-12-16T21:16:20Z",
                "detailsUrl": f"https://app.codecov.io/gh/{FOREIGN_REPO}/pull/{PR_NUMBER}#diff",
            },
            {
                "__typename": "CheckRun",
                "name": "External CI",
                "workflowName": "External",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-12-16T21:14:00Z",
                "completedAt": "2026-12-16T21:16:20Z",
                "detailsUrl": "https://ci.external.example/build/1#step:1:1",
            },
            {
                "__typename": "CheckRun",
                "name": "Vercel Preview",
                "workflowName": "",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-12-16T21:14:00Z",
                "completedAt": "2026-12-16T21:16:20Z",
                "detailsUrl": "https://github.com/apps/vercel",
            },
            {
                "__typename": "CheckRun",
                "name": "No-URL Check",
                "workflowName": "Manual",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-12-16T21:14:00Z",
                "completedAt": "2026-12-16T21:16:20Z",
                "detailsUrl": "",
            },
            {
                "__typename": "CheckRun",
                "name": "Null-URL Check",
                "workflowName": "Manual",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-12-16T21:14:00Z",
                "completedAt": "2026-12-16T21:16:20Z",
                "detailsUrl": None,
            },
        ]
        for rev in (False, True):
            with self.subTest(case="p1_positive_i4_external_checks", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_a2,
                    extra_checks=external_checks,
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                    failed_run_id=CI_RUN_ID,
                )

        # 5. Positive control: K3 legitimate independent old draft run alongside genuine ci-integ
        old_draft_run = _make_run_payload(
            run_id=49906399999,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:10:00Z",
            updated_at="2026-12-16T21:11:00Z",
        )
        for rev in (False, True):
            with self.subTest(case="p1_positive_k3_old_draft", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_a2,
                    extra_runs=[old_draft_run],
                    extra_checks=[
                        dict(
                            integ_check,
                            name=draft_name,
                            conclusion="FAILURE",
                            detailsUrl=_make_job_url(REPO, 49906399999, 153809999999),
                        )
                    ],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                    failed_run_id=CI_RUN_ID,
                )

    def test_p2_draft_exclusion_rejects_non_integration_workflow_identity(self) -> None:
        base_ci, _ = _make_observation()["workflowRuns"]
        _, other_ci_check, integ_check = _make_pr_view_payload()["statusCheckRollup"]
        draft_name = github_bus.DRAFT_CHECKPOINT_CHECK_NAME
        ci_a2 = dict(base_ci, run_attempt=2)
        newer_run_id = base_ci["id"] + 1
        failed_newer = _make_run_payload(
            run_id=newer_run_id,
            created_at="2026-12-16T21:20:00Z",
            updated_at="2026-12-16T21:21:00Z",
            conclusion="failure",
        )
        cancelled_newer = _make_run_payload(
            run_id=newer_run_id,
            created_at="2026-12-16T21:20:00Z",
            updated_at="2026-12-16T21:21:00Z",
            conclusion="cancelled",
        )
        in_progress_newer = _make_run_payload(
            run_id=newer_run_id,
            created_at="2026-12-16T21:20:00Z",
            updated_at="2026-12-16T21:21:00Z",
            status="in_progress",
            conclusion=None,
        )
        q_failed = dict(
            other_ci_check,
            conclusion="FAILURE",
            detailsUrl=_make_job_url(REPO, newer_run_id, 501),
            startedAt="2026-12-16T21:20:01Z",
            completedAt="2026-12-16T21:20:05Z",
        )
        q_cancelled = dict(q_failed, conclusion="CANCELLED")
        q_in_progress = dict(q_failed, status="IN_PROGRESS", conclusion=None, completedAt=None)

        # Native control: without draft row, newer failed CI run is native failure
        for rev in (False, True):
            with self.subTest(case="native_failure_control", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_a2,
                    extra_runs=[failed_newer],
                    extra_checks=[q_failed],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_before_status="failure",
                    expected_after_status="failure",
                    expected_recovery=False,
                    expected_verified=[False],
                    expected_reasons=["run_superseded"],
                    failed_run_id=CI_RUN_ID,
                )

        # Negative cases: draft checkpoint identity contradicts integration workflow
        spoofed_integ_path_run = dict(
            _make_run_payload(
                run_id=49906399999,
                workflow_id=INTEG_WORKFLOW_ID,
                name=INTEG_WORKFLOW_NAME,
                created_at="2026-12-16T21:10:00Z",
                updated_at="2026-12-16T21:11:00Z",
            ),
            path=".github/workflows/ci.yml",
        )
        spoofed_reused_wf_id_run = dict(
            _make_run_payload(
                run_id=49906399999,
                workflow_id=CI_WORKFLOW_ID,
                name=INTEG_WORKFLOW_NAME,
                created_at="2026-12-16T21:10:00Z",
                updated_at="2026-12-16T21:11:00Z",
            ),
            path=".github/workflows/ci-integ.yml",
        )
        bad_cases: list[tuple[str, list[dict[str, Any]], list[dict[str, Any]]]] = [
            (
                "exact_p2_failed_ci_yml",
                [dict(failed_newer, path=".github/workflows/ci.yml")],
                [
                    q_failed,
                    dict(q_failed, name=draft_name, detailsUrl=_make_job_url(REPO, newer_run_id, 502)),
                ],
            ),
            (
                "p2_cancelled_ci_yml",
                [dict(cancelled_newer, path=".github/workflows/ci.yml")],
                [
                    q_cancelled,
                    dict(
                        q_cancelled,
                        name=draft_name,
                        detailsUrl=_make_job_url(REPO, newer_run_id, 502),
                    ),
                ],
            ),
            (
                "p2_in_progress_ci_yml",
                [dict(in_progress_newer, path=".github/workflows/ci.yml")],
                [
                    q_in_progress,
                    dict(
                        q_in_progress,
                        name=draft_name,
                        detailsUrl=_make_job_url(REPO, newer_run_id, 502),
                    ),
                ],
            ),
            (
                "p2_ci_name_without_path_job_url",
                [failed_newer],
                [
                    q_failed,
                    dict(q_failed, name=draft_name, detailsUrl=_make_job_url(REPO, newer_run_id, 502)),
                ],
            ),
            (
                "p2_ci_name_without_path_bare_run_url",
                [failed_newer],
                [
                    q_failed,
                    dict(
                        q_failed,
                        name=draft_name,
                        detailsUrl=f"https://github.com/{REPO}/actions/runs/{newer_run_id}",
                    ),
                ],
            ),
            (
                "p2_spoofed_integ_name_with_ci_yml_path",
                [spoofed_integ_path_run],
                [
                    dict(
                        integ_check,
                        name=draft_name,
                        conclusion="FAILURE",
                        detailsUrl=_make_job_url(REPO, 49906399999, 153809999999),
                    )
                ],
            ),
            (
                "p2_spoofed_integ_reusing_ci_workflow_id",
                [spoofed_reused_wf_id_run],
                [
                    dict(
                        integ_check,
                        name=draft_name,
                        conclusion="FAILURE",
                        detailsUrl=_make_job_url(REPO, 49906399999, 153809999999),
                    )
                ],
            ),
            (
                "p2_unlinked_draft_with_ci_workflow_name",
                [],
                [
                    dict(
                        integ_check,
                        name=draft_name,
                        workflowName=CI_WORKFLOW_NAME,
                        conclusion="FAILURE",
                        detailsUrl="",
                    )
                ],
            ),
        ]
        for label, extra_runs, extra_checks in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        extra_runs=extra_runs,
                        extra_checks=extra_checks,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["identity_mismatch_workflow"],
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Positive controls: legitimate independent old draft run on CI (integration trunk)
        old_draft_no_path = _make_run_payload(
            run_id=49906399999,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:10:00Z",
            updated_at="2026-12-16T21:11:00Z",
        )
        old_draft_with_path = dict(old_draft_no_path, path=".github/workflows/ci-integ.yml")
        pos_cases: list[tuple[str, list[dict[str, Any]], str]] = [
            ("old_draft_no_path_job_url", [old_draft_no_path], _make_job_url(REPO, 49906399999, 153809999999)),
            ("old_draft_no_path_bare_run_url", [old_draft_no_path], f"https://github.com/{REPO}/actions/runs/49906399999"),
            ("old_draft_no_path_unlinked", [], ""),
            ("old_draft_with_path_job_url", [old_draft_with_path], _make_job_url(REPO, 49906399999, 153809999999)),
            ("old_draft_with_path_bare_run_url", [old_draft_with_path], f"https://github.com/{REPO}/actions/runs/49906399999"),
        ]
        for label, extra_runs, details_url in pos_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        extra_runs=extra_runs,
                        extra_checks=[
                            dict(
                                integ_check,
                                name=draft_name,
                                conclusion="FAILURE",
                                detailsUrl=details_url,
                            )
                        ],
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=CI_RUN_ID,
                    )

    def test_p3_unadopted_associated_pr_event_run_blocks_old_success_upgrade(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        _, other_ci_check, _ = _make_pr_view_payload()["statusCheckRollup"]
        ci_a2 = dict(base_ci, run_attempt=2)
        newer_run_id = base_ci["id"] + 1
        base_newer = _make_run_payload(
            run_id=newer_run_id,
            created_at="2026-12-16T21:20:00Z",
            updated_at="2026-12-16T21:21:00Z",
            conclusion="failure",
        )
        q_failed = dict(
            other_ci_check,
            conclusion="FAILURE",
            detailsUrl=_make_job_url(REPO, newer_run_id, 501),
            startedAt="2026-12-16T21:20:01Z",
            completedAt="2026-12-16T21:20:05Z",
        )

        # Native controls: adding failed check q or changing event to pull_request yields native failure
        for label, extra_runs, extra_checks, expected_reasons in [
            (
                "native_prt_with_failed_check",
                [dict(base_newer, event="pull_request_target")],
                [q_failed],
                ["run_superseded_by_later_rerun"],
            ),
            (
                "native_pull_request_without_check",
                [base_newer],
                [],
                ["run_superseded"],
            ),
        ]:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        extra_runs=extra_runs,
                        extra_checks=extra_checks,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_before_status="failure",
                        expected_after_status="failure",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=expected_reasons,
                        failed_run_id=CI_RUN_ID,
                    )

        # Negative cases: unadopted pull_request_target runs explicitly associated with #3743
        bad_cases: list[tuple[str, list[dict[str, Any]], str]] = [
            (
                "exact_p3_prt_failure",
                [dict(base_newer, event="pull_request_target")],
                "unresolved_pull_request_run",
            ),
            (
                "p3_prt_cancelled",
                [dict(base_newer, event="pull_request_target", conclusion="cancelled")],
                "unresolved_pull_request_run",
            ),
            (
                "p3_prt_in_progress",
                [dict(base_newer, event="pull_request_target", status="in_progress", conclusion=None)],
                "unresolved_pull_request_run",
            ),
            (
                "p3_prt_queued",
                [dict(base_newer, event="pull_request_target", status="queued", conclusion=None)],
                "unresolved_pull_request_run",
            ),
            (
                "p3_prt_timed_out",
                [dict(base_newer, event="pull_request_target", conclusion="timed_out")],
                "unresolved_pull_request_run",
            ),
            (
                "p3_prt_stale",
                [dict(base_newer, event="pull_request_target", conclusion="stale")],
                "unresolved_pull_request_run",
            ),
            (
                "p3_prt_integ_workflow_failure",
                [
                    dict(
                        base_newer,
                        event="pull_request_target",
                        workflow_id=INTEG_WORKFLOW_ID,
                        name=INTEG_WORKFLOW_NAME,
                    )
                ],
                "unresolved_pull_request_run",
            ),
            (
                "p3_prt_third_workflow_failure",
                [
                    dict(
                        base_newer,
                        event="pull_request_target",
                        workflow_id=INTEG_WORKFLOW_ID + 50,
                        name="Security",
                    )
                ],
                "unresolved_pull_request_run",
            ),
            (
                "p3_prt_both_3743_and_3744_failure",
                [
                    dict(
                        base_newer,
                        event="pull_request_target",
                        pull_requests=[{"number": PR_NUMBER}, {"number": PR_NUMBER + 1}],
                    )
                ],
                "unresolved_pull_request_run",
            ),
            (
                "p3_prt_earlier_attempt2_later_rerun_failure",
                [
                    dict(
                        _make_run_payload(
                            run_id=newer_run_id,
                            created_at="2026-12-16T21:10:00Z",
                            updated_at="2026-12-16T21:26:00Z",
                            run_attempt=2,
                            event="pull_request_target",
                            conclusion="failure",
                        ),
                        run_started_at="2026-12-16T21:25:00Z",
                    ),
                    _make_run_payload(
                        run_id=newer_run_id + 1,
                        created_at="2026-12-16T21:20:00Z",
                        updated_at="2026-12-16T21:21:00Z",
                        run_attempt=1,
                        event="pull_request_target",
                        conclusion="success",
                    ),
                ],
                "run_superseded_by_later_rerun",
            ),
        ]
        for label, extra_runs, expected_reason in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        extra_runs=extra_runs,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=[expected_reason],
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Positive controls: #3744-only pull_request_target, unrelated push, and resolved #3743 pull_request_target
        pos_cases: list[tuple[str, list[dict[str, Any]]]] = [
            (
                "prt_3744_only_failure",
                [dict(base_newer, event="pull_request_target", pull_requests=[{"number": PR_NUMBER + 1}])],
            ),
            (
                "prt_3744_only_cancelled",
                [
                    dict(
                        base_newer,
                        event="pull_request_target",
                        conclusion="cancelled",
                        pull_requests=[{"number": PR_NUMBER + 1}],
                    )
                ],
            ),
            (
                "prt_3744_only_in_progress",
                [
                    dict(
                        base_newer,
                        event="pull_request_target",
                        status="in_progress",
                        conclusion=None,
                        pull_requests=[{"number": PR_NUMBER + 1}],
                    )
                ],
            ),
            (
                "unrelated_push_failure",
                [dict(base_newer, event="push", pull_requests=[])],
            ),
            (
                "unrelated_push_cancelled",
                [dict(base_newer, event="push", conclusion="cancelled", pull_requests=[])],
            ),
            (
                "unrelated_push_in_progress",
                [dict(base_newer, event="push", status="in_progress", conclusion=None, pull_requests=[])],
            ),
            (
                "resolved_prt_3743_success",
                [dict(base_newer, event="pull_request_target", conclusion="success")],
            ),
            (
                "older_failed_prt_a1_superseded_by_success_prt",
                [
                    _make_run_payload(
                        run_id=newer_run_id,
                        created_at="2026-12-16T21:10:00Z",
                        updated_at="2026-12-16T21:11:00Z",
                        run_attempt=1,
                        event="pull_request_target",
                        conclusion="failure",
                    ),
                    _make_run_payload(
                        run_id=newer_run_id + 1,
                        created_at="2026-12-16T21:20:00Z",
                        updated_at="2026-12-16T21:21:00Z",
                        run_attempt=1,
                        event="pull_request_target",
                        conclusion="success",
                    ),
                ],
            ),
        ]
        for label, extra_runs in pos_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        extra_runs=extra_runs,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=CI_RUN_ID,
                    )

    # ── Codex PR #4107 review round 12 regressions (Q1–Q3) ────────────────

    def test_q1_draft_exclusion_rejects_contradictory_event_and_executed_full_ci_jobs(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        _, _, integ_check = _make_pr_view_payload()["statusCheckRollup"]
        draft_name = github_bus.DRAFT_CHECKPOINT_CHECK_NAME
        ci_a2 = dict(base_ci, run_attempt=2)
        u = base_integ["id"] + 1
        n = _make_run_payload(
            run_id=u,
            workflow_id=base_integ["workflow_id"],
            name=base_integ["name"],
            created_at="2026-12-16T21:20:00Z",
            updated_at="2026-12-16T21:21:00Z",
            conclusion="failure",
        )
        n["path"] = ".github/workflows/ci-integ.yml"
        w = dict(n, event="workflow_dispatch", pull_requests=[])
        q = dict(
            integ_check,
            name="lint",
            conclusion="FAILURE",
            detailsUrl=_make_job_url(REPO, u, 501),
            startedAt="2026-12-16T21:20:01Z",
            completedAt="2026-12-16T21:20:05Z",
        )
        k = dict(
            q,
            name=draft_name,
            detailsUrl=_make_job_url(REPO, u, 502),
            startedAt="2026-12-16T21:20:06Z",
            completedAt="2026-12-16T21:20:07Z",
        )

        # Native control: workflow_dispatch failure without draft row is native failure
        for rev in (False, True):
            with self.subTest(case="dispatch_native_failure", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_a2,
                    extra_runs=[w],
                    extra_checks=[q],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_before_status="failure",
                    expected_after_status="failure",
                    expected_recovery=False,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                    failed_run_id=CI_RUN_ID,
                )

        bad_cases: list[tuple[str, list[dict[str, Any]], list[dict[str, Any]], str]] = [
            ("exact_q1_workflow_dispatch_with_draft_and_lint", [w], [q, k], "identity_mismatch_event"),
            ("q1_workflow_dispatch_draft_only", [w], [k], "identity_mismatch_event"),
            (
                "q1_push_event_with_draft",
                [dict(n, event="push", pull_requests=[])],
                [k],
                "identity_mismatch_event",
            ),
            (
                "q1_pull_request_target_with_draft",
                [dict(n, event="pull_request_target")],
                [k],
                "identity_mismatch_event",
            ),
            (
                "q1_pull_request_empty_prs_with_draft",
                [dict(n, event="pull_request", pull_requests=[])],
                [k],
                "identity_mismatch_pull_requests",
            ),
            (
                "q1_pull_request_other_pr_with_draft",
                [dict(n, event="pull_request", pull_requests=[{"number": PR_NUMBER + 1}])],
                [k],
                "identity_mismatch_pull_requests",
            ),
            ("exact_q1b_pr_draft_with_failed_lint", [n], [q, k], "draft_checkpoint_run"),
            (
                "q1b_pr_draft_with_cancelled_lint",
                [n],
                [dict(q, conclusion="CANCELLED"), k],
                "draft_checkpoint_run",
            ),
            (
                "q1b_pr_draft_with_in_progress_lint",
                [n],
                [dict(q, status="IN_PROGRESS", conclusion=None, completedAt=None), k],
                "draft_checkpoint_run",
            ),
            (
                "q1b_pr_draft_with_success_lint",
                [n],
                [dict(q, conclusion="SUCCESS"), k],
                "draft_checkpoint_run",
            ),
            (
                "q1b_pr_draft_with_in_progress_skipped_lint",
                [n],
                [dict(q, status="IN_PROGRESS", conclusion="SKIPPED", completedAt=None), k],
                "draft_checkpoint_run",
            ),
            (
                "q1b_pr_draft_with_failed_typecheck_bare_run_url",
                [n],
                [
                    dict(
                        q,
                        name="typecheck",
                        detailsUrl=f"https://github.com/{REPO}/actions/runs/{u}",
                    ),
                    k,
                ],
                "draft_checkpoint_run",
            ),
            (
                "q1b_pr_draft_with_failed_unit_shard",
                [n],
                [dict(q, name="Unit tests (shard 1/4)"), k],
                "draft_checkpoint_run",
            ),
        ]
        for label, extra_runs, extra_checks, expected_reason in bad_cases:
            expected_count = 2 if label == "q1b_pr_draft_with_in_progress_skipped_lint" else 1
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        extra_runs=extra_runs,
                        extra_checks=extra_checks,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False] * expected_count,
                        expected_reasons=[expected_reason] * expected_count,
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Positive controls: legitimate old draft run with SKIPPED full-CI jobs,
        # allowed draft-executable jobs, and general external checks.
        old_draft_id = 49906399999
        old_draft_run = dict(
            _make_run_payload(
                run_id=old_draft_id,
                workflow_id=INTEG_WORKFLOW_ID,
                name=INTEG_WORKFLOW_NAME,
                event="pull_request",
                created_at="2026-12-16T21:10:00Z",
                updated_at="2026-12-16T21:11:00Z",
            ),
            pull_requests=[{"number": PR_NUMBER}],
            path=".github/workflows/ci-integ.yml",
        )
        old_draft_row = dict(
            integ_check,
            name=draft_name,
            conclusion="SUCCESS",
            detailsUrl=_make_job_url(REPO, old_draft_id, 153809999999),
            startedAt="2026-12-16T21:10:10Z",
            completedAt="2026-12-16T21:10:20Z",
        )
        skipped_full_ci_checks = [
            dict(
                integ_check,
                name=job_name,
                status="COMPLETED",
                conclusion="SKIPPED",
                detailsUrl=_make_job_url(REPO, old_draft_id, 153809999100 + idx),
                startedAt="2026-12-16T21:10:05Z",
                completedAt="2026-12-16T21:10:05Z",
            )
            for idx, job_name in enumerate(
                ("lint", "typecheck", "dependency-security", "orchestrator-tests", "Unit tests (shard 1/4)")
            )
        ]
        allowed_draft_success_checks = [
            dict(
                integ_check,
                name=job_name,
                status="COMPLETED",
                conclusion="SUCCESS",
                detailsUrl=_make_job_url(REPO, old_draft_id, 153809999200 + idx),
                startedAt="2026-12-16T21:10:02Z",
                completedAt="2026-12-16T21:10:04Z",
            )
            for idx, job_name in enumerate(
                ("candidate", "changes", "Repo classification", "Unit tests", "e2e")
            )
        ]
        allowed_draft_failure_checks = [
            dict(
                integ_check,
                name=job_name,
                status="COMPLETED",
                conclusion="FAILURE",
                detailsUrl=_make_job_url(REPO, old_draft_id, 153809999300 + idx),
                startedAt="2026-12-16T21:10:02Z",
                completedAt="2026-12-16T21:10:04Z",
            )
            for idx, job_name in enumerate(("candidate", "changes"))
        ]
        external_checks = [
            {
                "__typename": "StatusContext",
                "name": "codecov/project",
                "workflowName": "",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-12-16T21:14:00Z",
                "completedAt": "2026-12-16T21:16:20Z",
                "detailsUrl": f"https://app.codecov.io/gh/{FOREIGN_REPO}/pull/{PR_NUMBER}#diff",
            },
            {
                "__typename": "CheckRun",
                "name": "Vercel Preview",
                "workflowName": "",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-12-16T21:14:00Z",
                "completedAt": "2026-12-16T21:16:20Z",
                "detailsUrl": "https://github.com/apps/vercel",
            },
        ]
        pos_cases: list[tuple[str, list[dict[str, Any]]]] = [
            ("old_draft_with_skipped_and_allowed_success", [old_draft_row, *skipped_full_ci_checks, *allowed_draft_success_checks]),
            ("old_draft_with_allowed_candidate_changes_failure", [old_draft_row, *allowed_draft_failure_checks]),
            ("old_draft_with_external_checks", [old_draft_row, *external_checks]),
        ]
        for label, extra_checks in pos_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        extra_runs=[old_draft_run],
                        extra_checks=extra_checks,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=CI_RUN_ID,
                    )

    def test_q2_event_normalization_cannot_mask_native_workflow_context_mismatch(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        ci_a2 = dict(base_ci, run_attempt=2)
        u = base_integ["id"] + 1
        n = _make_run_payload(
            run_id=u,
            workflow_id=base_integ["workflow_id"],
            name=base_integ["name"],
            created_at="2026-12-16T21:20:00Z",
            updated_at="2026-12-16T21:21:00Z",
            conclusion="failure",
        )
        n["path"] = ".github/workflows/ci-integ.yml"

        # Native control: exact event="pull_request" without checks is native failure
        for rev in (False, True):
            with self.subTest(case="pr_native_failure", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_a2,
                    extra_runs=[n],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_before_status="failure",
                    expected_after_status="failure",
                    expected_recovery=False,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                    failed_run_id=CI_RUN_ID,
                )

        bad_cases: list[tuple[str, dict[str, Any]]] = [
            ("exact_q2_trailing_space_failure", {"extra_runs": [dict(n, event="pull_request ")]}),
            (
                "q2_trailing_space_cancelled",
                {"extra_runs": [dict(n, event="pull_request ", conclusion="cancelled")]},
            ),
            (
                "q2_trailing_space_in_progress",
                {"extra_runs": [dict(n, event="pull_request ", status="in_progress", conclusion=None)]},
            ),
            (
                "q2_trailing_space_queued",
                {"extra_runs": [dict(n, event="pull_request ", status="queued", conclusion=None)]},
            ),
            ("q2_leading_space_failure", {"extra_runs": [dict(n, event=" pull_request")]}),
            ("q2_uppercase_pr_event_failure", {"extra_runs": [dict(n, event="PULL_REQUEST")]}),
            ("q2_trailing_space_prt_failure", {"extra_runs": [dict(n, event="pull_request_target ")]}),
            (
                "q2_live_target_trailing_space_event",
                {"live_ci_run": dict(ci_a2, event="pull_request ")},
            ),
            (
                "q2_obs_target_trailing_space_event",
                {"ci_run": dict(ci_a2, event="pull_request ")},
            ),
        ]
        for label, kw in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    call_kw: dict[str, Any] = {"ci_run": ci_a2, "reverse_checks": rev}
                    call_kw.update(kw)
                    rounds = self._run_multi_endpoint_four_rounds(**call_kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["identity_mismatch_event"],
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Positive control: unrelated push event still passes
        for rev in (False, True):
            with self.subTest(case="q2_positive_unrelated_push", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_a2,
                    extra_runs=[dict(n, event="push", pull_requests=[])],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                    failed_run_id=CI_RUN_ID,
                )

    def test_q3_cross_run_check_suite_bijection_and_workflow_run_number_ordering(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        ci_a2 = dict(base_ci, run_attempt=2)
        integ_a2 = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:16:30Z",
            updated_at="2026-12-16T21:16:45Z",
        )

        # Part A: Bidirectional check_suite_id <-> check_suite_node_id
        suite_bad_cases: list[tuple[str, dict[str, Any], list[bool], list[str]]] = [
            (
                "exact_q3_same_suite_id_diff_node_id",
                {
                    "ci_run": dict(ci_a2, check_suite_id=101, check_suite_node_id="CS_a"),
                    "integ_run": dict(integ_a2, check_suite_id=101, check_suite_node_id="CS_b"),
                },
                [False],
                ["identity_mismatch_run"],
            ),
            (
                "exact_q3b_diff_suite_id_same_node_id",
                {
                    "ci_run": dict(ci_a2, check_suite_id=101, check_suite_node_id="CS_a"),
                    "integ_run": dict(integ_a2, check_suite_id=102, check_suite_node_id="CS_a"),
                },
                [False],
                ["identity_mismatch_run"],
            ),
            (
                "q3_live_only_target_vs_obs_integ_same_id_diff_node",
                {
                    "ci_run": ci_a2,
                    "live_ci_run": dict(ci_a2, check_suite_id=101, check_suite_node_id="CS_a"),
                    "integ_run": dict(integ_a2, check_suite_id=101, check_suite_node_id="CS_b"),
                },
                [False],
                ["identity_mismatch_run"],
            ),
            (
                "q3_live_only_target_vs_obs_integ_diff_id_same_node",
                {
                    "ci_run": ci_a2,
                    "live_ci_run": dict(ci_a2, check_suite_id=101, check_suite_node_id="CS_a"),
                    "integ_run": dict(integ_a2, check_suite_id=102, check_suite_node_id="CS_a"),
                },
                [False],
                ["identity_mismatch_run"],
            ),
            (
                "q3_split_obs_id_live_node_vs_obs_integ",
                {
                    "ci_run": dict(ci_a2, check_suite_id=101),
                    "live_ci_run": dict(ci_a2, check_suite_node_id="CS_a"),
                    "integ_run": dict(integ_a2, check_suite_id=101, check_suite_node_id="CS_b"),
                },
                [False],
                ["identity_mismatch_run"],
            ),
            (
                "q3_check_suite_url_vs_node_id_cross_run",
                {
                    "ci_run": dict(
                        ci_a2,
                        check_suite_url=f"https://api.github.com/repos/{REPO}/check-suites/101",
                        check_suite_node_id="CS_a",
                    ),
                    "integ_run": dict(integ_a2, check_suite_id=101, check_suite_node_id="CS_b"),
                },
                [False],
                ["identity_mismatch_run"],
            ),
            (
                "q3_two_contradictory_candidates_live_only_mismatch",
                {
                    "ci_run": ci_a2,
                    "integ_run": integ_a2,
                    "live_ci_run": dict(ci_a2, check_suite_id=101, check_suite_node_id="CS_a"),
                    "live_integ_run": dict(integ_a2, check_suite_id=101, check_suite_node_id="CS_b"),
                    "pr_view_mutator": lambda v: v["statusCheckRollup"][2].update(status="IN_PROGRESS"),
                },
                [False, False],
                ["identity_mismatch_run", "identity_mismatch_run"],
            ),
        ]
        for label, kw, exp_verified, exp_reasons in suite_bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=exp_verified,
                        expected_reasons=exp_reasons,
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        suite_pos_cases: list[tuple[str, dict[str, Any]]] = [
            (
                "q3_control_distinct_suites",
                {
                    "ci_run": dict(ci_a2, check_suite_id=101, check_suite_node_id="CS_a"),
                    "integ_run": dict(integ_a2, check_suite_id=102, check_suite_node_id="CS_b"),
                },
            ),
            (
                "q3_same_suite_consistent",
                {
                    "ci_run": dict(ci_a2, check_suite_id=101, check_suite_node_id="CS_a"),
                    "integ_run": dict(integ_a2, check_suite_id=101, check_suite_node_id="CS_a"),
                },
            ),
            (
                "q3_missing_optional_node",
                {
                    "ci_run": dict(ci_a2, check_suite_id=101, check_suite_node_id="CS_a"),
                    "integ_run": dict(integ_a2, check_suite_id=101),
                },
            ),
            (
                "q3_missing_optional_id",
                {
                    "ci_run": dict(ci_a2, check_suite_id=101, check_suite_node_id="CS_a"),
                    "integ_run": dict(integ_a2, check_suite_node_id="CS_a"),
                },
            ),
            (
                "q3_both_missing",
                {
                    "ci_run": ci_a2,
                    "integ_run": integ_a2,
                },
            ),
        ]
        for label, kw in suite_pos_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=CI_RUN_ID,
                    )

        # Part B: Per-workflow run_number uniqueness & ordering
        earlier_ci_fail = _make_run_payload(
            run_id=CI_RUN_ID - 1,
            created_at="2026-12-16T21:13:40Z",
            updated_at="2026-12-16T21:13:55Z",
            conclusion="failure",
        )
        same_sec_ci_fail = _make_run_payload(
            run_id=CI_RUN_ID - 1,
            created_at=ci_a2["created_at"],
            updated_at="2026-12-16T21:13:55Z",
            conclusion="failure",
        )
        earlier_integ_fail = _make_run_payload(
            run_id=INTEG_RUN_ID - 1,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:13:40Z",
            updated_at="2026-12-16T21:13:55Z",
            conclusion="failure",
        )
        run_num_bad_cases: list[tuple[str, dict[str, Any]]] = [
            (
                "exact_q3_run_number_100_duplicate",
                {
                    "ci_run": dict(ci_a2, run_number=100),
                    "extra_runs": [dict(earlier_ci_fail, run_number=100)],
                },
            ),
            (
                "exact_q3_run_number_101_inverted",
                {
                    "ci_run": dict(ci_a2, run_number=100),
                    "extra_runs": [dict(earlier_ci_fail, run_number=101)],
                },
            ),
            (
                "q3_run_number_same_second_inverted",
                {
                    "ci_run": dict(ci_a2, run_number=100),
                    "extra_runs": [dict(same_sec_ci_fail, run_number=101)],
                },
            ),
            (
                "q3_live_only_run_number_100_conflicts_obs_earlier",
                {
                    "ci_run": ci_a2,
                    "live_ci_run": dict(ci_a2, run_number=100),
                    "extra_runs": [dict(earlier_ci_fail, run_number=100)],
                },
            ),
            (
                "q3_live_only_run_number_101_conflicts_obs_earlier",
                {
                    "ci_run": ci_a2,
                    "live_ci_run": dict(ci_a2, run_number=100),
                    "extra_runs": [dict(earlier_ci_fail, run_number=101)],
                },
            ),
            (
                "q3_non_target_workflow_run_number_100_duplicate",
                {
                    "ci_run": ci_a2,
                    "integ_run": dict(integ_a2, run_number=100),
                    "extra_runs": [dict(earlier_integ_fail, run_number=100)],
                },
            ),
            (
                "q3_non_target_workflow_run_number_101_inverted",
                {
                    "ci_run": ci_a2,
                    "integ_run": dict(integ_a2, run_number=100),
                    "extra_runs": [dict(earlier_integ_fail, run_number=101)],
                },
            ),
        ]
        for label, kw in run_num_bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["identity_mismatch_run"],
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        run_num_pos_cases: list[tuple[str, dict[str, Any]]] = [
            (
                "exact_99_control",
                {
                    "ci_run": dict(ci_a2, run_number=100),
                    "extra_runs": [dict(earlier_ci_fail, run_number=99)],
                },
            ),
            (
                "cross_workflow_same_run_number",
                {
                    "ci_run": dict(ci_a2, run_number=100),
                    "integ_run": dict(integ_a2, run_number=100),
                },
            ),
            (
                "cross_workflow_lower_newer_run_number",
                {
                    "ci_run": dict(ci_a2, run_number=100),
                    "integ_run": dict(integ_a2, run_number=50),
                },
            ),
            (
                "optional_missing_run_number",
                {
                    "ci_run": dict(ci_a2, run_number=100),
                    "extra_runs": [earlier_ci_fail],
                },
            ),
        ]
        for label, kw in run_num_pos_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=CI_RUN_ID,
                    )

    # ── Codex2 PR #4107 review round 13 regressions (R1–R4) ──────────────

    def test_r1_full_ci_aggregate_skipped_or_neutral_rejected(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        ci_a2 = dict(base_ci, run_attempt=2)
        integ_check = _make_pr_view_payload()["statusCheckRollup"][2]
        integ_a2 = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:16:30Z",
            updated_at="2026-12-16T21:16:45Z",
        )
        old_draft_run_id = INTEG_RUN_ID - 1
        old_draft_run = _make_run_payload(
            run_id=old_draft_run_id,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:10:00Z",
            updated_at="2026-12-16T21:11:00Z",
        )
        old_draft_row = dict(
            integ_check,
            name=github_bus.DRAFT_CHECKPOINT_CHECK_NAME,
            detailsUrl=_make_job_url(REPO, old_draft_run_id, 501),
            startedAt="2026-12-16T21:10:01Z",
            completedAt="2026-12-16T21:10:05Z",
        )
        candidate_row = dict(
            integ_check,
            name="candidate",
            detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, 502),
            startedAt="2026-12-16T21:16:30Z",
            completedAt="2026-12-16T21:16:31Z",
        )
        candidate_job = _make_job_payload(
            run_id=INTEG_RUN_ID,
            job_id=502,
            run_attempt=2,
            name="candidate",
            workflow_name=INTEG_WORKFLOW_NAME,
            started_at="2026-12-16T21:16:30Z",
            completed_at="2026-12-16T21:16:31Z",
        )
        skipped_integ_job = _make_job_payload(
            run_id=INTEG_RUN_ID,
            job_id=INTEG_JOB_ID,
            run_attempt=2,
            name=integ_check["name"],
            workflow_name=INTEG_WORKFLOW_NAME,
            status="completed",
            conclusion="skipped",
            started_at=integ_check["startedAt"],
            completed_at=integ_check["completedAt"],
            steps=[],
        )
        neutral_integ_job = _make_job_payload(
            run_id=INTEG_RUN_ID,
            job_id=INTEG_JOB_ID,
            run_attempt=2,
            name=integ_check["name"],
            workflow_name=INTEG_WORKFLOW_NAME,
            status="completed",
            conclusion="neutral",
            started_at=integ_check["startedAt"],
            completed_at=integ_check["completedAt"],
        )

        # Negative cases
        bad_cases: list[tuple[str, dict[str, Any], list[bool], list[str]]] = [
            (
                "exact_r1_old_draft_candidate_skipped_integ",
                {
                    "extra_runs": [old_draft_run],
                    "extra_checks": [old_draft_row, candidate_row],
                    "pr_view_mutator": lambda v: v["statusCheckRollup"][2].update(
                        conclusion="SKIPPED"
                    ),
                },
                [False],
                ["invalid_full_ci_conclusion"],
            ),
            (
                "r1_old_draft_candidate_neutral_integ",
                {
                    "extra_runs": [old_draft_run],
                    "extra_checks": [old_draft_row, candidate_row],
                    "pr_view_mutator": lambda v: v["statusCheckRollup"][2].update(
                        conclusion="NEUTRAL"
                    ),
                },
                [False],
                ["invalid_full_ci_conclusion"],
            ),
            (
                "r1_no_draft_candidate_skipped_integ",
                {
                    "extra_checks": [candidate_row],
                    "pr_view_mutator": lambda v: v["statusCheckRollup"][2].update(
                        conclusion="SKIPPED"
                    ),
                },
                [False],
                ["invalid_full_ci_conclusion"],
            ),
            (
                "r1_contradictory_skipped_integ_alongside_ci",
                {
                    "extra_runs": [old_draft_run],
                    "extra_checks": [old_draft_row, candidate_row],
                    "integ_job": skipped_integ_job,
                    "integ_attempt_jobs": [
                        {"total_count": 2, "jobs": [skipped_integ_job, candidate_job]}
                    ],
                    "pr_view_mutator": lambda v: v["statusCheckRollup"][2].update(
                        status="IN_PROGRESS", conclusion="SKIPPED"
                    ),
                },
                [False, False],
                ["invalid_full_ci_conclusion", "invalid_full_ci_conclusion"],
            ),
            (
                "r1_target_contradictory_skipped_integ_only",
                {
                    "integ_job": skipped_integ_job,
                    "integ_attempt_jobs": [{"total_count": 1, "jobs": [skipped_integ_job]}],
                    "pr_view_mutator": lambda v: (
                        v["statusCheckRollup"][0].update(status="COMPLETED"),
                        v["statusCheckRollup"][2].update(
                            status="IN_PROGRESS", conclusion="SKIPPED"
                        ),
                    ),
                },
                [False],
                ["invalid_full_ci_conclusion"],
            ),
            (
                "r1_target_contradictory_neutral_integ_only",
                {
                    "integ_job": neutral_integ_job,
                    "integ_attempt_jobs": [{"total_count": 1, "jobs": [neutral_integ_job]}],
                    "pr_view_mutator": lambda v: (
                        v["statusCheckRollup"][0].update(status="COMPLETED"),
                        v["statusCheckRollup"][2].update(
                            status="IN_PROGRESS", conclusion="NEUTRAL"
                        ),
                    ),
                },
                [False],
                ["invalid_full_ci_conclusion"],
            ),
            (
                "r1_skipped_integ_sibling_on_target_candidate_run",
                {
                    "extra_checks": [dict(candidate_row, status="IN_PROGRESS")],
                    "integ_job": skipped_integ_job,
                    "extra_ci_jobs": {502: candidate_job},
                    "integ_attempt_jobs": [
                        {"total_count": 2, "jobs": [candidate_job, skipped_integ_job]}
                    ],
                    "pr_view_mutator": lambda v: (
                        v["statusCheckRollup"][0].update(status="COMPLETED"),
                        v["statusCheckRollup"][2].update(conclusion="SKIPPED"),
                    ),
                },
                [False],
                ["invalid_full_ci_conclusion"],
            ),
        ]
        for label, kw, exp_verified, exp_reasons in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2, reverse_checks=rev, **kw
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=exp_verified,
                        expected_reasons=exp_reasons,
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Control: None (no ci-integ row) stays running via native draft_only
        for rev in (False, True):
            with self.subTest(case="r1_control_none_draft_only", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_a2,
                    extra_runs=[old_draft_run],
                    extra_checks=[old_draft_row, candidate_row],
                    pr_view_mutator=lambda v: v["statusCheckRollup"].pop(2),
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_before_status="running",
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                    failed_run_id=CI_RUN_ID,
                )

        # Control: FAILURE stays native failure
        for rev in (False, True):
            with self.subTest(case="r1_control_failure", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_a2,
                    extra_runs=[old_draft_run],
                    extra_checks=[old_draft_row, candidate_row],
                    pr_view_mutator=lambda v: v["statusCheckRollup"][2].update(
                        conclusion="FAILURE"
                    ),
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_before_status="failure",
                    expected_after_status="failure",
                    expected_recovery=False,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                    failed_run_id=CI_RUN_ID,
                )

        # Positive controls
        superseded_integ_run = _make_run_payload(
            run_id=INTEG_RUN_ID - 2,
            workflow_id=INTEG_WORKFLOW_ID,
            name=INTEG_WORKFLOW_NAME,
            created_at="2026-12-16T21:12:00Z",
            updated_at="2026-12-16T21:12:30Z",
            conclusion="skipped",
        )
        superseded_integ_skipped_row = dict(
            integ_check,
            conclusion="SKIPPED",
            detailsUrl=_make_job_url(REPO, INTEG_RUN_ID - 2, 503),
            startedAt="2026-12-16T21:12:05Z",
            completedAt="2026-12-16T21:12:10Z",
        )
        prior_attempt_skipped_integ_row = dict(
            integ_check,
            conclusion="SKIPPED",
            detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, INTEG_JOB_ID - 1),
            startedAt="2026-12-16T21:14:00Z",
            completedAt="2026-12-16T21:14:05Z",
        )
        optional_skipped_row = dict(
            integ_check,
            name="Optional job",
            conclusion="SKIPPED",
            detailsUrl=_make_job_url(REPO, INTEG_RUN_ID, 504),
            startedAt="2026-12-16T21:16:31Z",
            completedAt="2026-12-16T21:16:31Z",
        )
        pos_cases: list[tuple[str, dict[str, Any]]] = [
            (
                "r1_positive_success_with_old_draft_and_candidate",
                {
                    "extra_runs": [old_draft_run],
                    "extra_checks": [old_draft_row, candidate_row],
                },
            ),
            (
                "r1_positive_superseded_historical_skipped_integ_run",
                {
                    "extra_runs": [superseded_integ_run],
                    "extra_checks": [superseded_integ_skipped_row],
                },
            ),
            (
                "r1_positive_superseded_prior_attempt_skipped_integ_job",
                {
                    "integ_run": integ_a2,
                    "extra_checks": [prior_attempt_skipped_integ_row],
                },
            ),
            (
                "r1_positive_normal_skippable_non_aggregate_job",
                {
                    "extra_checks": [optional_skipped_row],
                },
            ),
        ]
        for label, kw in pos_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2, reverse_checks=rev, **kw
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=CI_RUN_ID,
                    )

    def test_r2_empty_non_skipped_steps_and_step_timestamp_inversion_rejected(self) -> None:
        base_ci, _ = _make_observation()["workflowRuns"]
        ci_a2 = dict(base_ci, run_attempt=2)
        base_target = _make_job_payload(run_attempt=2)
        base_sibling = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            run_attempt=2,
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:17Z",
        )

        r2b_steps = _completed_steps()
        r2b_steps[2].update(
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:00Z",
        )
        overlap_steps = _completed_steps()
        overlap_steps[2]["started_at"] = "2026-12-16T21:14:04Z"
        reversed_inverted_steps = [r2b_steps[2], r2b_steps[1], r2b_steps[0], r2b_steps[3], r2b_steps[4]]
        all_skipped_steps = [
            {
                "name": "Optional step",
                "number": 1,
                "status": "completed",
                "conclusion": "skipped",
                "started_at": None,
                "completed_at": None,
            }
        ]

        bad_cases: list[tuple[str, dict[str, Any], str]] = [
            ("exact_r2_empty_steps_success", {"ci_job": dict(base_target, steps=[])}, "source_conflict_steps"),
            (
                "r2_all_skipped_steps_success",
                {"ci_job": dict(base_target, steps=all_skipped_steps)},
                "source_conflict_steps",
            ),
            (
                "exact_r2b_step3_before_step2",
                {"ci_job": dict(base_target, steps=r2b_steps)},
                "source_conflict_steps",
            ),
            (
                "r2_partial_step_overlap",
                {"ci_job": dict(base_target, steps=overlap_steps)},
                "source_conflict_steps",
            ),
            (
                "r2_reversed_json_order_inverted_timestamps",
                {"ci_job": dict(base_target, steps=reversed_inverted_steps)},
                "source_conflict_steps",
            ),
            (
                "r2_sibling_success_empty_steps",
                {
                    "ci_attempt_jobs": [
                        {
                            "total_count": 2,
                            "jobs": [copy.deepcopy(base_target), dict(base_sibling, steps=[])],
                        }
                    ]
                },
                "source_conflict_attempt_sibling_job",
            ),
            (
                "r2_sibling_success_inverted_steps",
                {
                    "ci_attempt_jobs": [
                        {
                            "total_count": 2,
                            "jobs": [copy.deepcopy(base_target), dict(base_sibling, steps=r2b_steps)],
                        }
                    ]
                },
                "source_conflict_attempt_sibling_job",
            ),
        ]
        for label, kw, expected_reason in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2, reverse_checks=rev, **kw
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=[expected_reason],
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Positive control 1: SKIPPED contradictory target job with steps=[]
        obs_skipped = _make_observation(check_status="IN_PROGRESS", check_conclusion="SKIPPED")
        skipped_target_job = _make_job_payload(status="completed", conclusion="skipped", steps=[])
        fake_gh_skipped, _ = _make_fake_gh_json(job=skipped_target_job)
        rec_skipped = reconcile_contradictory_action_checks(REPO, obs_skipped, gh_json_fn=fake_gh_skipped)
        self.assertTrue(rec_skipped["jobReconciliation"][0]["verified"])
        self.assertEqual(rec_skipped["statusCheckRollup"][0]["status"], "COMPLETED")

        # Positive control 2: SKIPPED sibling job with steps=[]
        skipped_sib_id = 153807247999
        skipped_sib_job = _make_job_payload(
            job_id=skipped_sib_id,
            name="Optional skipped job",
            run_attempt=2,
            conclusion="skipped",
            started_at=None,
            completed_at=None,
            steps=[],
        )
        # Positive control 3: same-second steps, number gaps, skipped step in middle, equivalent TZ offsets
        tz_steps_z = [
            {
                "name": "Set up job",
                "status": "completed",
                "conclusion": "success",
                "number": 1,
                "started_at": "2026-12-16T21:14:01Z",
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
                "name": "Optional skipped",
                "status": "completed",
                "conclusion": "skipped",
                "number": 4,
                "started_at": None,
                "completed_at": None,
            },
            {
                "name": "Verify policy registry",
                "status": "completed",
                "conclusion": "success",
                "number": 6,
                "started_at": "2026-12-16T21:14:05Z",
                "completed_at": "2026-12-16T21:14:06Z",
            },
            {
                "name": "Complete job",
                "status": "completed",
                "conclusion": "success",
                "number": 9,
                "started_at": "2026-12-16T21:14:06Z",
                "completed_at": "2026-12-16T21:14:06Z",
            },
        ]
        tz_steps_offset = copy.deepcopy(tz_steps_z)
        tz_steps_offset[0]["started_at"] = "2026-12-16T23:14:01+02:00"
        tz_steps_offset[0]["completed_at"] = "2026-12-16T16:14:01-05:00"
        tz_steps_offset[1]["started_at"] = "2026-12-16T23:14:01+02:00"
        tz_steps_offset[1]["completed_at"] = "2026-12-16T16:14:05-05:00"
        tz_steps_offset[3]["started_at"] = "2026-12-16T23:14:05+02:00"
        tz_steps_offset[3]["completed_at"] = "2026-12-16T16:14:06-05:00"
        tz_steps_offset[4]["started_at"] = "2026-12-16T23:14:06+02:00"
        tz_steps_offset[4]["completed_at"] = "2026-12-16T16:14:06-05:00"

        for label, kw in [
            (
                "r2_positive_skipped_sibling_empty_steps",
                {
                    "ci_attempt_jobs": [
                        {
                            "total_count": 3,
                            "jobs": [copy.deepcopy(base_target), copy.deepcopy(base_sibling), skipped_sib_job],
                        }
                    ]
                },
            ),
            (
                "r2_positive_same_second_gaps_skipped_and_tz_offsets",
                {
                    "ci_job": dict(base_target, steps=tz_steps_z),
                    "ci_attempt_jobs": [
                        {
                            "total_count": 2,
                            "jobs": [dict(base_target, steps=tz_steps_offset), copy.deepcopy(base_sibling)],
                        }
                    ],
                },
            ),
        ]:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2, reverse_checks=rev, **kw
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=CI_RUN_ID,
                    )

    def test_r3_repository_node_id_and_owner_identity_contradictions(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        ci_a2 = dict(base_ci, run_attempt=2)
        integ_a2 = dict(
            base_integ,
            run_attempt=2,
            run_started_at="2026-12-16T21:16:30Z",
            updated_at="2026-12-16T21:16:45Z",
        )
        owner_login = REPO.split("/", 1)[0]

        def with_repo(run: dict[str, Any], **repo_fields: Any) -> dict[str, Any]:
            repo_obj = {"id": 101, "full_name": REPO}
            repo_obj.update(repo_fields)
            return dict(run, repository=repo_obj)

        full_owner = {
            "login": owner_login,
            "id": 2,
            "node_id": "O_a",
            "type": "Organization",
            "html_url": f"https://github.com/{owner_login}",
            "url": f"https://api.github.com/orgs/{owner_login}",
        }
        pr_with_owner_3 = [
            {
                "number": PR_NUMBER,
                "head": {
                    "repo": {
                        "id": 101,
                        "full_name": REPO,
                        "owner": {"login": owner_login, "id": 3},
                    }
                },
            }
        ]

        bad_cases: list[tuple[str, dict[str, Any], list[bool], list[str]]] = [
            (
                "exact_r3_repo_node_id_mismatch",
                {
                    "ci_run": with_repo(ci_a2, node_id="R_a"),
                    "live_ci_run": with_repo(ci_a2, node_id="R_b"),
                },
                [False],
                ["identity_mismatch_repo"],
            ),
            (
                "exact_r3_owner_id_mismatch",
                {
                    "ci_run": with_repo(ci_a2, owner={"login": owner_login, "id": 2}),
                    "live_ci_run": with_repo(ci_a2, owner={"login": owner_login, "id": 3}),
                },
                [False],
                ["identity_mismatch_repo"],
            ),
            (
                "r3_owner_node_id_mismatch",
                {
                    "ci_run": with_repo(ci_a2, owner={"login": owner_login, "node_id": "O_a"}),
                    "live_ci_run": with_repo(ci_a2, owner={"login": owner_login, "node_id": "O_b"}),
                },
                [False],
                ["identity_mismatch_repo"],
            ),
            (
                "r3_owner_type_mismatch",
                {
                    "ci_run": with_repo(ci_a2, owner={"login": owner_login, "type": "Organization"}),
                    "live_ci_run": with_repo(ci_a2, owner={"login": owner_login, "type": "User"}),
                },
                [False],
                ["identity_mismatch_repo"],
            ),
            (
                "r3_owner_html_url_foreign",
                {
                    "ci_run": with_repo(
                        ci_a2, owner={"login": owner_login, "html_url": "https://github.com/other-org"}
                    )
                },
                [False],
                ["identity_mismatch_repo"],
            ),
            (
                "r3_owner_api_url_foreign",
                {
                    "ci_run": with_repo(
                        ci_a2, owner={"login": owner_login, "url": "https://api.github.com/orgs/other-org"}
                    )
                },
                [False],
                ["identity_mismatch_repo"],
            ),
            (
                "r3_intra_run_repo_vs_head_repo_node_id",
                {
                    "ci_run": dict(
                        with_repo(ci_a2, node_id="R_a"),
                        head_repository={"id": 101, "full_name": REPO, "node_id": "R_b"},
                    )
                },
                [False],
                ["identity_mismatch_repo"],
            ),
            (
                "r3_intra_run_repo_vs_pr_head_repo_owner_id",
                {
                    "ci_run": dict(
                        with_repo(ci_a2, owner={"login": owner_login, "id": 2}),
                        pull_requests=pr_with_owner_3,
                    )
                },
                [False],
                ["identity_mismatch_repo"],
            ),
            (
                "r3_cross_run_node_id_mismatch",
                {
                    "ci_run": with_repo(ci_a2, node_id="R_a"),
                    "integ_run": with_repo(integ_a2, node_id="R_b"),
                },
                [False],
                ["identity_mismatch_repo"],
            ),
            (
                "r3_two_candidates_live_only_node_id_mismatch",
                {
                    "ci_run": ci_a2,
                    "integ_run": integ_a2,
                    "live_ci_run": with_repo(ci_a2, node_id="R_a"),
                    "live_integ_run": with_repo(integ_a2, node_id="R_b"),
                    "pr_view_mutator": lambda v: v["statusCheckRollup"][2].update(status="IN_PROGRESS"),
                },
                [False, False],
                ["identity_mismatch_repo", "identity_mismatch_repo"],
            ),
            (
                "r3_malformed_empty_repo_node_id",
                {"ci_run": with_repo(ci_a2, node_id="")},
                [False],
                ["identity_mismatch_repo"],
            ),
            (
                "r3_malformed_zero_owner_id",
                {"ci_run": with_repo(ci_a2, owner={"login": owner_login, "id": 0})},
                [False],
                ["identity_mismatch_repo"],
            ),
            (
                "r3_malformed_bool_owner_id",
                {"ci_run": with_repo(ci_a2, owner={"login": owner_login, "id": True})},
                [False],
                ["identity_mismatch_repo"],
            ),
            (
                "r3_malformed_empty_owner_node_id",
                {"ci_run": with_repo(ci_a2, owner={"login": owner_login, "node_id": ""})},
                [False],
                ["identity_mismatch_repo"],
            ),
        ]
        for label, kw, exp_verified, exp_reasons in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=exp_verified,
                        expected_reasons=exp_reasons,
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        full_repo_obj = {"id": 101, "full_name": REPO, "node_id": "R_a", "owner": full_owner}
        pos_cases: list[tuple[str, dict[str, Any]]] = [
            (
                "r3_positive_full_consistent_repo_and_owner",
                {
                    "ci_run": dict(
                        ci_a2,
                        repository=copy.deepcopy(full_repo_obj),
                        head_repository=copy.deepcopy(full_repo_obj),
                        pull_requests=[
                            {
                                "number": PR_NUMBER,
                                "head": {"repo": copy.deepcopy(full_repo_obj)},
                            }
                        ],
                    ),
                    "live_ci_run": dict(ci_a2, repository=copy.deepcopy(full_repo_obj)),
                    "integ_run": dict(integ_a2, repository=copy.deepcopy(full_repo_obj)),
                },
            ),
            (
                "r3_positive_optional_fields_omitted_on_one_side",
                {
                    "ci_run": with_repo(ci_a2, node_id="R_a", owner={"login": owner_login, "id": 2}),
                    "live_ci_run": with_repo(ci_a2),
                },
            ),
        ]
        for label, kw in pos_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=CI_RUN_ID,
                    )

    def test_r4_non_actions_check_type_not_upgraded_while_external_checks_preserved(self) -> None:
        base_ci, _ = _make_observation()["workflowRuns"]
        ci_a2 = dict(base_ci, run_attempt=2)

        def drop_typename_set_state(v: dict[str, Any]) -> None:
            v["statusCheckRollup"][0].pop("__typename", None)
            v["statusCheckRollup"][0]["state"] = "FAILURE"

        bad_cases: list[tuple[str, Callable[[dict[str, Any]], None]]] = [
            (
                "exact_r4_status_context_failure",
                lambda v: v["statusCheckRollup"][0].update(__typename="StatusContext", state="FAILURE"),
            ),
            (
                "r4_status_context_without_state",
                lambda v: v["statusCheckRollup"][0].update(__typename="StatusContext"),
            ),
            (
                "r4_status_context_state_success",
                lambda v: v["statusCheckRollup"][0].update(__typename="StatusContext", state="SUCCESS"),
            ),
            ("r4_omitted_typename_with_state_failure", drop_typename_set_state),
            (
                "r4_checkrun_with_state_failure",
                lambda v: v["statusCheckRollup"][0].update(__typename="CheckRun", state="FAILURE"),
            ),
            (
                "r4_malformed_typename_lowercase",
                lambda v: v["statusCheckRollup"][0].update(__typename="checkrun"),
            ),
            (
                "r4_malformed_typename_empty",
                lambda v: v["statusCheckRollup"][0].update(__typename=""),
            ),
            (
                "r4_malformed_typename_int",
                lambda v: v["statusCheckRollup"][0].update(__typename=123),
            ),
            (
                "r4_surviving_integ_status_context",
                lambda v: v["statusCheckRollup"][2].update(__typename="StatusContext"),
            ),
            (
                "r4_surviving_integ_state_failure",
                lambda v: v["statusCheckRollup"][2].update(state="FAILURE"),
            ),
            (
                "r4_external_status_context_self_contradictory_failure",
                lambda v: v["statusCheckRollup"].append(
                    {
                        "__typename": "StatusContext",
                        "name": "external/gate",
                        "workflowName": "",
                        "status": "COMPLETED",
                        "conclusion": "SUCCESS",
                        "state": "FAILURE",
                        "detailsUrl": "https://ci.external.example/gate/1",
                    }
                ),
            ),
        ]
        for label, mutator in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2, pr_view_mutator=mutator, reverse_checks=rev
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["non_actions_check_type"],
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Verify zero API calls for a single non-Actions contradictory row
        obs_sc = _make_observation()
        obs_sc["statusCheckRollup"][0].update(__typename="StatusContext", state="FAILURE")
        fake_gh, calls = _make_fake_gh_json()
        rec_sc = reconcile_contradictory_action_checks(REPO, obs_sc, gh_json_fn=fake_gh)
        self.assertEqual(calls, [])
        self.assertEqual(rec_sc["statusCheckRollup"][0]["status"], "IN_PROGRESS")
        self.assertEqual(rec_sc["jobReconciliation"][0]["verified"], False)
        self.assertEqual(rec_sc["jobReconciliation"][0]["reason"], "non_actions_check_type")

        # Positive controls: general external checks & omitted __typename Actions CheckRun
        external_checks = [
            {
                "__typename": "StatusContext",
                "name": "codecov/project",
                "workflowName": "",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "detailsUrl": f"https://app.codecov.io/gh/{FOREIGN_REPO}/pull/{PR_NUMBER}",
            },
            {
                "__typename": "StatusContext",
                "name": "external/status",
                "workflowName": "",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "state": "SUCCESS",
                "detailsUrl": "https://status.external.example/build/9",
            },
            {
                "__typename": "CheckRun",
                "name": "External CI",
                "workflowName": "External",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "detailsUrl": "https://ci.external.example/build/1",
            },
        ]
        pos_cases: list[tuple[str, dict[str, Any]]] = [
            ("r4_positive_external_status_context_and_checkrun", {"extra_checks": external_checks}),
            (
                "r4_positive_actions_check_without_typename",
                {"pr_view_mutator": lambda v: v["statusCheckRollup"][0].pop("__typename", None)},
            ),
        ]
        for label, kw in pos_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2, reverse_checks=rev, **kw
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=CI_RUN_ID,
                    )

        # Control: external StatusContext with native FAILURE preserves native failure
        for rev in (False, True):
            with self.subTest(case="r4_control_external_status_context_failure", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_a2,
                    extra_checks=[
                        {
                            "__typename": "StatusContext",
                            "name": "external/gate",
                            "workflowName": "",
                            "status": "COMPLETED",
                            "conclusion": "FAILURE",
                            "state": "FAILURE",
                            "detailsUrl": "https://ci.external.example/gate/2",
                        }
                    ],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_before_status="failure",
                    expected_after_status="failure",
                    expected_recovery=False,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                    failed_run_id=CI_RUN_ID,
                )

    # ── Codex2 PR #4107 review round 13 regressions (S1–S2) ───────────────

    def test_s1_full_ci_run_non_success_rejected_regardless_of_triggering_job(self) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        base_u, _, base_integ_chk = _make_pr_view_payload()["statusCheckRollup"]
        ci_a2 = dict(base_ci, run_attempt=2, run_started_at="2026-12-16T21:13:59Z")

        def make_integ_job(name: str, jid: int, start: str, end: str) -> dict[str, Any]:
            return _make_job_payload(
                name=name,
                run_id=INTEG_RUN_ID,
                run_attempt=2,
                job_id=jid,
                workflow_name=INTEG_WORKFLOW_NAME,
                started_at=start,
                completed_at=end,
                steps=[dict(_completed_steps()[0], started_at=start, completed_at=end)],
            )

        integ_job = make_integ_job(
            "ci-integ",
            INTEG_JOB_ID,
            base_integ_chk["startedAt"],
            base_integ_chk["completedAt"],
        )
        cand_job = make_integ_job(
            "candidate",
            502,
            "2026-12-16T21:16:30Z",
            "2026-12-16T21:16:31Z",
        )
        cand_row = dict(
            base_integ_chk,
            name="candidate",
            detailsUrl=cand_job["html_url"],
            startedAt=cand_job["started_at"],
            completedAt=cand_job["completed_at"],
        )
        attempt_jobs_two = [{"total_count": 2, "jobs": [cand_job, integ_job]}]

        def make_integ_run(conclusion: str) -> dict[str, Any]:
            return dict(
                base_integ,
                run_attempt=2,
                run_started_at="2026-12-16T21:16:30Z",
                updated_at="2026-12-16T21:16:45Z",
                conclusion=conclusion,
            )

        bad_cases: list[tuple[str, dict[str, Any], list[bool], list[str]]] = [
            (
                "exact_s1_skipped_run_triggered_by_candidate",
                {
                    "integ_run": make_integ_run("skipped"),
                    "pr_view_mutator": lambda v: v["statusCheckRollup"][0].update(status="COMPLETED"),
                    "extra_checks": [dict(cand_row, status="IN_PROGRESS")],
                    "extra_ci_jobs": {502: cand_job},
                    "integ_attempt_jobs": attempt_jobs_two,
                },
                [False],
                ["invalid_full_ci_conclusion"],
            ),
            (
                "exact_s1_neutral_run_triggered_by_candidate",
                {
                    "integ_run": make_integ_run("neutral"),
                    "pr_view_mutator": lambda v: v["statusCheckRollup"][0].update(status="COMPLETED"),
                    "extra_checks": [dict(cand_row, status="IN_PROGRESS")],
                    "extra_ci_jobs": {502: cand_job},
                    "integ_attempt_jobs": attempt_jobs_two,
                },
                [False],
                ["invalid_full_ci_conclusion"],
            ),
            (
                "s1_skipped_run_ci_integ_only_in_attempt_jobs",
                {
                    "integ_run": make_integ_run("skipped"),
                    "pr_view_mutator": lambda v: (
                        v["statusCheckRollup"][0].update(status="COMPLETED"),
                        v["statusCheckRollup"].pop(2),
                    ),
                    "extra_checks": [dict(cand_row, status="IN_PROGRESS")],
                    "extra_ci_jobs": {502: cand_job},
                    "integ_attempt_jobs": attempt_jobs_two,
                },
                [False],
                ["invalid_full_ci_conclusion"],
            ),
            (
                "s1_neutral_run_ci_integ_only_in_attempt_jobs",
                {
                    "integ_run": make_integ_run("neutral"),
                    "pr_view_mutator": lambda v: (
                        v["statusCheckRollup"][0].update(status="COMPLETED"),
                        v["statusCheckRollup"].pop(2),
                    ),
                    "extra_checks": [dict(cand_row, status="IN_PROGRESS")],
                    "extra_ci_jobs": {502: cand_job},
                    "integ_attempt_jobs": attempt_jobs_two,
                },
                [False],
                ["invalid_full_ci_conclusion"],
            ),
            (
                "s1_ref_skipped_run_triggered_by_other_workflow",
                {
                    "integ_run": make_integ_run("skipped"),
                    "extra_checks": [cand_row],
                },
                [False],
                ["invalid_full_ci_conclusion"],
            ),
            (
                "s1_ref_neutral_run_triggered_by_other_workflow",
                {
                    "integ_run": make_integ_run("neutral"),
                    "extra_checks": [cand_row],
                },
                [False],
                ["invalid_full_ci_conclusion"],
            ),
            (
                "s1_both_workflows_contradictory_on_skipped_integ_run",
                {
                    "integ_run": make_integ_run("skipped"),
                    "extra_checks": [dict(cand_row, status="IN_PROGRESS")],
                    "extra_ci_jobs": {502: cand_job},
                    "integ_attempt_jobs": attempt_jobs_two,
                },
                [False, False],
                ["invalid_full_ci_conclusion", "invalid_full_ci_conclusion"],
            ),
        ]
        for label, kw, exp_verified, exp_reasons in bad_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2, reverse_checks=rev, **kw
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_before_status="running",
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=exp_verified,
                        expected_reasons=exp_reasons,
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Positive control: success run triggered by candidate recovers
        for rev in (False, True):
            with self.subTest(case="s1_positive_success_run_triggered_by_candidate", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_a2,
                    integ_run=make_integ_run("success"),
                    pr_view_mutator=lambda v: v["statusCheckRollup"][0].update(status="COMPLETED"),
                    extra_checks=[dict(cand_row, status="IN_PROGRESS")],
                    extra_ci_jobs={502: cand_job},
                    integ_attempt_jobs=attempt_jobs_two,
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_before_status="running",
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                    failed_run_id=CI_RUN_ID,
                )

        # Controls: failure / cancelled runs stay failure
        for conclusion in ("failure", "cancelled"):
            for rev in (False, True):
                with self.subTest(
                    case=f"s1_control_{conclusion}_run_triggered_by_candidate", reverse=rev
                ):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        integ_run=make_integ_run(conclusion),
                        pr_view_mutator=lambda v: v["statusCheckRollup"][0].update(
                            status="COMPLETED"
                        ),
                        extra_checks=[dict(cand_row, status="IN_PROGRESS")],
                        extra_ci_jobs={502: cand_job},
                        integ_attempt_jobs=attempt_jobs_two,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_before_status="failure",
                        expected_after_status="failure",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["run_not_completed_success"],
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )
                with self.subTest(case=f"s1_control_ref_{conclusion}_run", reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        integ_run=make_integ_run(conclusion),
                        extra_checks=[cand_row],
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_before_status="failure",
                        expected_after_status="failure",
                        expected_recovery=False,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=CI_RUN_ID,
                    )

    def test_s2_required_ci_checks_non_success_rejected_while_skippable_and_history_preserved(
        self,
    ) -> None:
        base_ci, _ = _make_observation()["workflowRuns"]
        base_u, _, _ = _make_pr_view_payload()["statusCheckRollup"]
        ci_a1 = dict(base_ci, run_attempt=1, run_started_at="2026-12-16T21:13:56Z")
        ci_a2 = dict(base_ci, run_attempt=2, run_started_at="2026-12-16T21:13:59Z")
        base_target_a2 = _make_job_payload(run_attempt=2)
        base_other_a2 = _make_job_payload(
            job_id=OTHER_CI_JOB_ID,
            name=OTHER_CI_JOB_NAME,
            run_attempt=2,
            started_at="2026-12-16T21:14:00Z",
            completed_at="2026-12-16T21:14:17Z",
        )
        req_sib_id = 153807248500
        prior_req_id = CONTRADICTORY_JOB_ID - 1
        required_names = ("Smoke acceptance", "Commit trailers", "Runtime mirror guard")

        for req_name in required_names:
            prior_fail = dict(
                base_u,
                name=req_name,
                status="COMPLETED",
                conclusion="FAILURE",
                startedAt="2026-12-16T21:13:56Z",
                completedAt="2026-12-16T21:13:57Z",
                detailsUrl=_make_job_url(job_id=prior_req_id),
            )
            prior_skipped = dict(prior_fail, conclusion="SKIPPED")

            def _make_req_mutator(name: str, conc: str) -> Callable[[dict[str, Any]], None]:
                return lambda v: v["statusCheckRollup"][0].update(name=name, conclusion=conc)

            for conclusion in ("skipped", "neutral"):
                steps = [] if conclusion == "skipped" else _completed_steps()
                req_target_job = _make_job_payload(
                    run_attempt=2,
                    name=req_name,
                    conclusion=conclusion,
                    steps=steps,
                )
                req_sib_job = _make_job_payload(
                    job_id=req_sib_id,
                    run_attempt=2,
                    name=req_name,
                    conclusion=conclusion,
                    started_at=STARTED_AT,
                    completed_at=COMPLETED_AT,
                    steps=steps,
                )
                req_sib_row = dict(
                    base_u,
                    name=req_name,
                    status="COMPLETED",
                    conclusion=conclusion.upper(),
                    detailsUrl=_make_job_url(job_id=req_sib_id),
                )
                sib_attempt_jobs = [
                    {
                        "total_count": 3,
                        "jobs": [
                            copy.deepcopy(base_target_a2),
                            copy.deepcopy(base_other_a2),
                            copy.deepcopy(req_sib_job),
                        ],
                    }
                ]
                for rev in (False, True):
                    with self.subTest(
                        case=f"exact_s2_rerun_contradictory_{conclusion}",
                        name=req_name,
                        reverse=rev,
                    ):
                        rounds = self._run_multi_endpoint_four_rounds(
                            ci_run=ci_a2,
                            ci_job=req_target_job,
                            extra_checks=[prior_fail],
                            pr_view_mutator=_make_req_mutator(req_name, conclusion.upper()),
                            reverse_checks=rev,
                        )
                        self._assert_multi_round_outcome(
                            rounds,
                            expected_before_status="running",
                            expected_after_status="running",
                            expected_recovery=False,
                            expected_verified=[False],
                            expected_reasons=["invalid_required_check_conclusion"],
                            failed_run_id=CI_RUN_ID,
                            expected_contradictory_status="IN_PROGRESS",
                        )
                    with self.subTest(
                        case=f"s2_same_run_completed_sibling_{conclusion}",
                        name=req_name,
                        reverse=rev,
                    ):
                        rounds = self._run_multi_endpoint_four_rounds(
                            ci_run=ci_a2,
                            ci_attempt_jobs=sib_attempt_jobs,
                            extra_checks=[prior_fail, req_sib_row],
                            reverse_checks=rev,
                        )
                        self._assert_multi_round_outcome(
                            rounds,
                            expected_before_status="running",
                            expected_after_status="running",
                            expected_recovery=False,
                            expected_verified=[False],
                            expected_reasons=["invalid_required_check_conclusion"],
                            failed_run_id=CI_RUN_ID,
                            expected_contradictory_status="IN_PROGRESS",
                        )

            # Single attempt contradictory skipped
            single_skipped_job = _make_job_payload(
                run_attempt=1, name=req_name, conclusion="skipped", steps=[]
            )
            for rev in (False, True):
                with self.subTest(
                    case="s2_single_attempt_contradictory_skipped", name=req_name, reverse=rev
                ):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a1,
                        ci_job=single_skipped_job,
                        pr_view_mutator=_make_req_mutator(req_name, "SKIPPED"),
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_before_status="running",
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["invalid_required_check_conclusion"],
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

            # Attempt jobs only skipped sibling triggered by other job
            req_sib_only_skipped = _make_job_payload(
                job_id=req_sib_id,
                run_attempt=2,
                name=req_name,
                conclusion="skipped",
                started_at=None,
                completed_at=None,
                steps=[],
            )
            only_sib_attempt_jobs = [
                {
                    "total_count": 3,
                    "jobs": [
                        copy.deepcopy(base_target_a2),
                        copy.deepcopy(base_other_a2),
                        req_sib_only_skipped,
                    ],
                }
            ]
            # Other workflow triggering when CI has completed skipped required check
            req_sib_skipped_row = dict(
                base_u,
                name=req_name,
                status="COMPLETED",
                conclusion="SKIPPED",
                detailsUrl=_make_job_url(job_id=req_sib_id),
            )
            # Required check SUCCESS sibling when CI run itself is SKIPPED or NEUTRAL
            req_sib_success_job = _make_job_payload(
                job_id=req_sib_id,
                run_attempt=2,
                name=req_name,
                conclusion="success",
                started_at=STARTED_AT,
                completed_at=COMPLETED_AT,
                steps=_completed_steps(),
            )
            req_sib_success_row = dict(
                base_u,
                name=req_name,
                status="COMPLETED",
                conclusion="SUCCESS",
                detailsUrl=_make_job_url(job_id=req_sib_id),
            )
            success_sib_attempt_jobs = [
                {
                    "total_count": 3,
                    "jobs": [
                        copy.deepcopy(base_target_a2),
                        copy.deepcopy(base_other_a2),
                        copy.deepcopy(req_sib_success_job),
                    ],
                }
            ]
            # Historical superseded run with skipped required check
            superseded_ci_run = _make_run_payload(
                run_id=CI_RUN_ID - 2,
                workflow_id=CI_WORKFLOW_ID,
                name=CI_WORKFLOW_NAME,
                created_at="2026-12-16T21:12:00Z",
                updated_at="2026-12-16T21:12:30Z",
                conclusion="skipped",
            )
            superseded_skipped_row = dict(
                base_u,
                name=req_name,
                status="COMPLETED",
                conclusion="SKIPPED",
                detailsUrl=_make_job_url(REPO, CI_RUN_ID - 2, req_sib_id - 1),
                startedAt="2026-12-16T21:12:05Z",
                completedAt="2026-12-16T21:12:10Z",
            )

            other_wf_cases: list[tuple[str, dict[str, Any], int]] = [
                (
                    "s2_attempt_jobs_only_sibling_skipped_triggered_by_other_job",
                    {"ci_run": ci_a2, "ci_attempt_jobs": only_sib_attempt_jobs},
                    CI_RUN_ID,
                ),
                (
                    "s2_other_workflow_triggering_when_ci_has_completed_skipped_required",
                    {
                        "ci_run": ci_a2,
                        "extra_checks": [prior_fail, req_sib_skipped_row],
                        "pr_view_mutator": lambda v: (
                            v["statusCheckRollup"][0].update(status="COMPLETED"),
                            v["statusCheckRollup"][2].update(status="IN_PROGRESS"),
                        ),
                    },
                    INTEG_RUN_ID,
                ),
                (
                    "s2_ci_run_skipped_with_required_check_success_same_run",
                    {
                        "ci_run": dict(ci_a2, conclusion="skipped"),
                        "ci_attempt_jobs": success_sib_attempt_jobs,
                        "extra_checks": [req_sib_success_row],
                    },
                    CI_RUN_ID,
                ),
                (
                    "s2_ci_run_neutral_with_required_check_success_other_workflow",
                    {
                        "ci_run": dict(ci_a2, conclusion="neutral"),
                        "extra_checks": [req_sib_success_row],
                        "pr_view_mutator": lambda v: (
                            v["statusCheckRollup"][0].update(status="COMPLETED"),
                            v["statusCheckRollup"][2].update(status="IN_PROGRESS"),
                        ),
                    },
                    INTEG_RUN_ID,
                ),
            ]
            for label, kw, failed_rid in other_wf_cases:
                for rev in (False, True):
                    with self.subTest(case=label, name=req_name, reverse=rev):
                        rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                        self._assert_multi_round_outcome(
                            rounds,
                            expected_before_status="running",
                            expected_after_status="running",
                            expected_recovery=False,
                            expected_verified=[False],
                            expected_reasons=["invalid_required_check_conclusion"],
                            failed_run_id=failed_rid,
                            expected_contradictory_status="IN_PROGRESS",
                        )

            # Positive controls for required checks
            req_success_job = _make_job_payload(
                run_attempt=2, name=req_name, conclusion="success", steps=_completed_steps()
            )
            req_a2_success_job = _make_job_payload(
                job_id=req_sib_id,
                run_attempt=2,
                name=req_name,
                conclusion="success",
                started_at=STARTED_AT,
                completed_at=COMPLETED_AT,
                steps=_completed_steps(),
            )
            req_a2_success_row = dict(
                base_u,
                name=req_name,
                status="COMPLETED",
                conclusion="SUCCESS",
                startedAt=STARTED_AT,
                completedAt=COMPLETED_AT,
                detailsUrl=_make_job_url(job_id=req_sib_id),
            )
            a2_success_attempt_jobs = [
                {
                    "total_count": 3,
                    "jobs": [
                        copy.deepcopy(base_target_a2),
                        copy.deepcopy(base_other_a2),
                        copy.deepcopy(req_a2_success_job),
                    ],
                }
            ]
            pos_cases: list[tuple[str, dict[str, Any]]] = [
                (
                    "s2_positive_genuine_success_recovery",
                    {
                        "ci_run": ci_a2,
                        "ci_job": req_success_job,
                        "extra_checks": [prior_fail],
                        "pr_view_mutator": _make_req_mutator(req_name, "SUCCESS"),
                    },
                ),
                (
                    "s2_positive_prior_attempt_skipped_superseded_by_attempt2_success",
                    {
                        "ci_run": ci_a2,
                        "ci_attempt_jobs": a2_success_attempt_jobs,
                        "extra_checks": [prior_skipped, req_a2_success_row],
                    },
                ),
                (
                    "s2_positive_superseded_historical_run_skipped_required",
                    {
                        "ci_run": ci_a2,
                        "ci_attempt_jobs": a2_success_attempt_jobs,
                        "extra_runs": [superseded_ci_run],
                        "extra_checks": [superseded_skipped_row, req_a2_success_row],
                    },
                ),
            ]
            for label, kw in pos_cases:
                for rev in (False, True):
                    with self.subTest(case=label, name=req_name, reverse=rev):
                        rounds = self._run_multi_endpoint_four_rounds(reverse_checks=rev, **kw)
                        self._assert_multi_round_outcome(
                            rounds,
                            expected_before_status="running",
                            expected_after_status="success",
                            expected_recovery=True,
                            expected_verified=[True],
                            expected_reasons=["authoritative_job_completed"],
                            failed_run_id=CI_RUN_ID,
                        )

            # Native failure / cancelled controls
            for fail_conc in ("FAILURE", "CANCELLED"):
                for rev in (False, True):
                    with self.subTest(
                        case=f"s2_control_native_{fail_conc.lower()}",
                        name=req_name,
                        reverse=rev,
                    ):
                        rounds = self._run_multi_endpoint_four_rounds(
                            ci_run=ci_a2,
                            ci_job=_make_job_payload(
                                run_attempt=2,
                                name=req_name,
                                conclusion=fail_conc.lower(),
                                steps=_completed_steps(),
                            ),
                            extra_checks=[prior_fail],
                            pr_view_mutator=_make_req_mutator(req_name, fail_conc),
                            reverse_checks=rev,
                        )
                        for obs, rec in rounds:
                            self.assertEqual(github_bus.candidate_ci_status(obs)[0], "failure")
                            self.assertEqual(github_bus.candidate_ci_status(rec)[0], "failure")
                            self.assertFalse(
                                github_bus.candidate_ci_recovery_observation_succeeded(
                                    rec, failed_run_id=CI_RUN_ID
                                )[0]
                            )
                            self.assertEqual(rec.get("jobReconciliation", []), [])

        # Zero API calls check for contradictory required check row with non-SUCCESS conclusion
        obs_req = _make_observation(check_status="IN_PROGRESS", check_conclusion="SKIPPED")
        obs_req["statusCheckRollup"][0]["name"] = "Smoke acceptance"
        fake_gh, calls = _make_fake_gh_json()
        rec_req = reconcile_contradictory_action_checks(REPO, obs_req, gh_json_fn=fake_gh)
        self.assertEqual(calls, [])
        self.assertEqual(rec_req["statusCheckRollup"][0]["status"], "IN_PROGRESS")
        self.assertEqual(rec_req["jobReconciliation"][0]["verified"], False)
        self.assertEqual(rec_req["jobReconciliation"][0]["reason"], "invalid_required_check_conclusion")

        # Legitimately skippable Repo classification controls
        rc_name = "Repo classification"
        rc_prior_fail = dict(
            base_u,
            name=rc_name,
            status="COMPLETED",
            conclusion="FAILURE",
            startedAt="2026-12-16T21:13:56Z",
            completedAt="2026-12-16T21:13:57Z",
            detailsUrl=_make_job_url(job_id=prior_req_id),
        )
        for conc in ("skipped", "neutral"):
            rc_steps = [] if conc == "skipped" else _completed_steps()
            for rev in (False, True):
                with self.subTest(
                    case=f"repo_classification_{conc}_recovery", reverse=rev
                ):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        ci_job=_make_job_payload(
                            run_attempt=2, name=rc_name, conclusion=conc, steps=rc_steps
                        ),
                        extra_checks=[rc_prior_fail],
                        pr_view_mutator=lambda v, c=conc.upper(): v["statusCheckRollup"][0].update(
                            name=rc_name, conclusion=c
                        ),
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_before_status="running",
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=CI_RUN_ID,
                    )
        rc_sib_skipped_job = _make_job_payload(
            job_id=req_sib_id,
            run_attempt=2,
            name=rc_name,
            conclusion="skipped",
            started_at=STARTED_AT,
            completed_at=COMPLETED_AT,
            steps=[],
        )
        rc_sib_skipped_row = dict(
            base_u,
            name=rc_name,
            status="COMPLETED",
            conclusion="SKIPPED",
            detailsUrl=_make_job_url(job_id=req_sib_id),
        )
        for rev in (False, True):
            with self.subTest(case="repo_classification_completed_skipped_sibling", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=ci_a2,
                    ci_attempt_jobs=[
                        {
                            "total_count": 3,
                            "jobs": [
                                copy.deepcopy(base_target_a2),
                                copy.deepcopy(base_other_a2),
                                rc_sib_skipped_job,
                            ],
                        }
                    ],
                    extra_checks=[rc_prior_fail, rc_sib_skipped_row],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_before_status="running",
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                    failed_run_id=CI_RUN_ID,
                )
        for fail_conc in ("FAILURE", "CANCELLED"):
            for rev in (False, True):
                with self.subTest(
                    case=f"repo_classification_native_{fail_conc.lower()}", reverse=rev
                ):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        ci_job=_make_job_payload(
                            run_attempt=2,
                            name=rc_name,
                            conclusion=fail_conc.lower(),
                            steps=_completed_steps(),
                        ),
                        extra_checks=[rc_prior_fail],
                        pr_view_mutator=lambda v, c=fail_conc: v["statusCheckRollup"][0].update(
                            name=rc_name, conclusion=c
                        ),
                        reverse_checks=rev,
                    )
                    for obs, rec in rounds:
                        self.assertEqual(github_bus.candidate_ci_status(obs)[0], "failure")
                        self.assertEqual(github_bus.candidate_ci_status(rec)[0], "failure")
                        self.assertFalse(
                            github_bus.candidate_ci_recovery_observation_succeeded(
                                rec, failed_run_id=CI_RUN_ID
                            )[0]
                        )
                        self.assertEqual(rec.get("jobReconciliation", []), [])

    # ── Codex2 PR #4107 review round (T1–T3) ──────────────────────────────

    def test_t1_later_rerun_mandatory_check_non_success_rejected_and_controls_preserved(
        self,
    ) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        _, base_v, base_integ_check = _make_pr_view_payload()["statusCheckRollup"]
        prefix = "2026-12-16T21:"
        ci_a2 = dict(base_ci, run_attempt=2, run_started_at=STARTED_AT)
        earlier_ci_id = CI_RUN_ID - 1
        earlier_integ_id = INTEG_RUN_ID - 1
        later_job_id = 157432011777
        prior_job_id = 157432011776

        def _make_later_rerun(base_run: dict[str, Any], run_id: int) -> dict[str, Any]:
            run = _make_run_payload(
                run_id=run_id,
                workflow_id=base_run["workflow_id"],
                name=base_run["name"],
                run_attempt=2,
                created_at=prefix + "12:10Z",
                updated_at=prefix + "17:40Z",
                status="completed",
                conclusion="success",
            )
            run["run_started_at"] = prefix + "17:00Z"
            return run

        def _make_old_run(
            base_run: dict[str, Any],
            run_id: int,
            *,
            attempt: int,
            conclusion: str = "success",
        ) -> dict[str, Any]:
            run = _make_run_payload(
                run_id=run_id,
                workflow_id=base_run["workflow_id"],
                name=base_run["name"],
                run_attempt=attempt,
                created_at=prefix + "12:10Z",
                updated_at=prefix + "12:30Z",
                status="completed",
                conclusion=conclusion,
            )
            if attempt >= 2:
                run["run_started_at"] = prefix + "12:15Z"
            return run

        earlier_ci_later = _make_later_rerun(base_ci, earlier_ci_id)
        earlier_integ_later = _make_later_rerun(base_integ, earlier_integ_id)

        # Negative cases: later rerun attempt 2 has mandatory check with non-SUCCESS conclusion
        neg_targets = [
            (earlier_ci_later, base_v, earlier_ci_id, "Smoke acceptance"),
            (earlier_ci_later, base_v, earlier_ci_id, "Commit trailers"),
            (earlier_ci_later, base_v, earlier_ci_id, "Runtime mirror guard"),
            (earlier_integ_later, base_integ_check, earlier_integ_id, "ci-integ"),
        ]
        for run_obj, base_chk, rid, chk_name in neg_targets:
            for conc in ("SKIPPED", "NEUTRAL", "FAILURE", "CANCELLED"):
                chk = dict(
                    base_chk,
                    name=chk_name,
                    detailsUrl=_make_job_url(run_id=rid, job_id=later_job_id),
                    status="COMPLETED",
                    conclusion=conc,
                    startedAt=prefix + "17:20Z",
                    completedAt=prefix + "17:29Z",
                )
                for rev in (False, True):
                    with self.subTest(
                        case="t1_later_rerun_mandatory_non_success",
                        name=chk_name,
                        conclusion=conc,
                        reverse=rev,
                    ):
                        rounds = self._run_multi_endpoint_four_rounds(
                            ci_run=ci_a2,
                            extra_runs=[run_obj],
                            extra_checks=[chk],
                            reverse_checks=rev,
                        )
                        self._assert_multi_round_outcome(
                            rounds,
                            expected_before_status="running",
                            expected_after_status="running",
                            expected_recovery=False,
                            expected_verified=[False],
                            expected_reasons=["run_superseded_by_later_rerun"],
                            failed_run_id=rid,
                            expected_contradictory_status="IN_PROGRESS",
                        )

        # Negative edge cases on earlier CI later rerun
        edge_neg_cases: list[tuple[str, list[dict[str, Any]]]] = [
            (
                "t1_missing_timestamps_skipped",
                [
                    dict(
                        base_v,
                        name="Smoke acceptance",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="SKIPPED",
                        startedAt=None,
                        completedAt=None,
                    )
                ],
            ),
            (
                "t1_only_earlier_skipped_no_newer_success",
                [
                    dict(
                        base_v,
                        name="Smoke acceptance",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=prior_job_id),
                        status="COMPLETED",
                        conclusion="SKIPPED",
                        startedAt=prefix + "12:15Z",
                        completedAt=prefix + "12:20Z",
                    )
                ],
            ),
            (
                "t1_attempt1_failure_plus_attempt2_success",
                [
                    dict(
                        base_v,
                        name="Smoke acceptance",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=prior_job_id),
                        status="COMPLETED",
                        conclusion="FAILURE",
                        startedAt=prefix + "12:15Z",
                        completedAt=prefix + "12:20Z",
                    ),
                    dict(
                        base_v,
                        name="Smoke acceptance",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="SUCCESS",
                        startedAt=prefix + "17:20Z",
                        completedAt=prefix + "17:29Z",
                    ),
                ],
            ),
        ]
        for label, extra_chks in edge_neg_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        extra_runs=[earlier_ci_later],
                        extra_checks=extra_chks,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_before_status="running",
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["run_superseded_by_later_rerun"],
                        failed_run_id=earlier_ci_id,
                        expected_contradictory_status="IN_PROGRESS",
                    )

        # Positive controls
        old_ci_a1 = _make_old_run(base_ci, earlier_ci_id, attempt=1, conclusion="failure")
        old_ci_a2 = _make_old_run(base_ci, earlier_ci_id, attempt=2)
        old_integ_a2 = _make_old_run(base_integ, earlier_integ_id, attempt=2)
        pos_cases: list[tuple[str, dict[str, Any], list[dict[str, Any]], int]] = [
            (
                "t1_pos_ci_success_later_rerun",
                earlier_ci_later,
                [
                    dict(
                        base_v,
                        name="Smoke acceptance",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="SUCCESS",
                        startedAt=prefix + "17:20Z",
                        completedAt=prefix + "17:29Z",
                    )
                ],
                earlier_ci_id,
            ),
            (
                "t1_pos_integ_success_later_rerun",
                earlier_integ_later,
                [
                    dict(
                        base_integ_check,
                        name="ci-integ",
                        detailsUrl=_make_job_url(run_id=earlier_integ_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="SUCCESS",
                        startedAt=prefix + "17:20Z",
                        completedAt=prefix + "17:29Z",
                    )
                ],
                earlier_integ_id,
            ),
            (
                "t1_pos_repo_classification_skipped_later_rerun",
                earlier_ci_later,
                [
                    dict(
                        base_v,
                        name="Repo classification",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="SKIPPED",
                        startedAt=prefix + "17:20Z",
                        completedAt=prefix + "17:29Z",
                    )
                ],
                earlier_ci_id,
            ),
            (
                "t1_pos_repo_classification_neutral_later_rerun",
                earlier_ci_later,
                [
                    dict(
                        base_v,
                        name="Repo classification",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="NEUTRAL",
                        startedAt=prefix + "17:20Z",
                        completedAt=prefix + "17:29Z",
                    )
                ],
                earlier_ci_id,
            ),
            (
                "t1_pos_old_ci_attempt1_skipped",
                old_ci_a1,
                [
                    dict(
                        base_v,
                        name="Smoke acceptance",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="SKIPPED",
                        startedAt=prefix + "12:16Z",
                        completedAt=prefix + "12:25Z",
                    )
                ],
                earlier_ci_id,
            ),
            (
                "t1_pos_old_ci_attempt1_neutral",
                old_ci_a1,
                [
                    dict(
                        base_v,
                        name="Smoke acceptance",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="NEUTRAL",
                        startedAt=prefix + "12:16Z",
                        completedAt=prefix + "12:25Z",
                    )
                ],
                earlier_ci_id,
            ),
            (
                "t1_pos_old_ci_attempt1_failure",
                old_ci_a1,
                [
                    dict(
                        base_v,
                        name="Smoke acceptance",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="FAILURE",
                        startedAt=prefix + "12:16Z",
                        completedAt=prefix + "12:25Z",
                    )
                ],
                earlier_ci_id,
            ),
            (
                "t1_pos_old_ci_attempt2_skipped",
                old_ci_a2,
                [
                    dict(
                        base_v,
                        name="Smoke acceptance",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="SKIPPED",
                        startedAt=prefix + "12:16Z",
                        completedAt=prefix + "12:25Z",
                    )
                ],
                earlier_ci_id,
            ),
            (
                "t1_pos_old_ci_attempt2_neutral",
                old_ci_a2,
                [
                    dict(
                        base_v,
                        name="Smoke acceptance",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="NEUTRAL",
                        startedAt=prefix + "12:16Z",
                        completedAt=prefix + "12:25Z",
                    )
                ],
                earlier_ci_id,
            ),
            (
                "t1_pos_old_ci_attempt2_failure",
                old_ci_a2,
                [
                    dict(
                        base_v,
                        name="Smoke acceptance",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="FAILURE",
                        startedAt=prefix + "12:16Z",
                        completedAt=prefix + "12:25Z",
                    )
                ],
                earlier_ci_id,
            ),
            (
                "t1_pos_old_integ_attempt2_skipped",
                old_integ_a2,
                [
                    dict(
                        base_integ_check,
                        name="ci-integ",
                        detailsUrl=_make_job_url(run_id=earlier_integ_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="SKIPPED",
                        startedAt=prefix + "12:16Z",
                        completedAt=prefix + "12:25Z",
                    )
                ],
                earlier_integ_id,
            ),
            (
                "t1_pos_old_integ_attempt2_neutral",
                old_integ_a2,
                [
                    dict(
                        base_integ_check,
                        name="ci-integ",
                        detailsUrl=_make_job_url(run_id=earlier_integ_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="NEUTRAL",
                        startedAt=prefix + "12:16Z",
                        completedAt=prefix + "12:25Z",
                    )
                ],
                earlier_integ_id,
            ),
            (
                "t1_pos_later_rerun_attempt1_skipped_superseded_by_attempt2_success",
                earlier_ci_later,
                [
                    dict(
                        base_v,
                        name="Smoke acceptance",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=prior_job_id),
                        status="COMPLETED",
                        conclusion="SKIPPED",
                        startedAt=prefix + "12:15Z",
                        completedAt=prefix + "12:20Z",
                    ),
                    dict(
                        base_v,
                        name="Smoke acceptance",
                        detailsUrl=_make_job_url(run_id=earlier_ci_id, job_id=later_job_id),
                        status="COMPLETED",
                        conclusion="SUCCESS",
                        startedAt=prefix + "17:20Z",
                        completedAt=prefix + "17:29Z",
                    ),
                ],
                earlier_ci_id,
            ),
        ]
        for label, run_obj, extra_chks, rid in pos_cases:
            for rev in (False, True):
                with self.subTest(case=label, reverse=rev):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        extra_runs=[run_obj],
                        extra_checks=extra_chks,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_before_status="running",
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=rid,
                    )

    def test_t2_required_ci_checks_require_valid_actions_source_while_external_checks_preserved(
        self,
    ) -> None:
        base_ci, _ = _make_observation()["workflowRuns"]
        _, base_v, _ = _make_pr_view_payload()["statusCheckRollup"]
        ci_a2 = dict(base_ci, run_attempt=2, run_started_at=STARTED_AT)
        req_job_id = 157432011777
        required_names = ("Smoke acceptance", "Commit trailers", "Runtime mirror guard")

        def _trigger_integ(o: dict[str, Any]) -> None:
            o["statusCheckRollup"][0].update(status="COMPLETED")
            o["statusCheckRollup"][2].update(status="IN_PROGRESS")

        triggers: list[tuple[str, Callable[[dict[str, Any]], None] | None, int]] = [
            ("trigger_integ", _trigger_integ, CI_RUN_ID),
            ("trigger_ci", None, INTEG_RUN_ID),
        ]
        invalid_urls = (
            None,
            "",
            "   ",
            "https://ci.external.example/build/1",
            "https://github.com/apps/vercel",
        )

        for req_name in required_names:
            for trig_label, mutator, failed_rid in triggers:
                for conc in ("SKIPPED", "NEUTRAL"):
                    for link in invalid_urls:
                        chk = dict(base_v, name=req_name, conclusion=conc, detailsUrl=link)
                        for rev in (False, True):
                            with self.subTest(
                                case="t2_invalid_url_non_success",
                                name=req_name,
                                trigger=trig_label,
                                conclusion=conc,
                                link=link,
                                reverse=rev,
                            ):
                                rounds = self._run_multi_endpoint_four_rounds(
                                    ci_run=ci_a2,
                                    extra_checks=[chk],
                                    pr_view_mutator=mutator,
                                    reverse_checks=rev,
                                )
                                self._assert_multi_round_outcome(
                                    rounds,
                                    expected_before_status="running",
                                    expected_after_status="running",
                                    expected_recovery=False,
                                    expected_verified=[False],
                                    expected_reasons=["invalid_job_details_url"],
                                    failed_run_id=failed_rid,
                                    expected_contradictory_status="IN_PROGRESS",
                                )

                for link in (None, "https://ci.external.example/build/1"):
                    chk = dict(base_v, name=req_name, conclusion="SUCCESS", detailsUrl=link)
                    for rev in (False, True):
                        with self.subTest(
                            case="t2_invalid_url_success",
                            name=req_name,
                            trigger=trig_label,
                            link=link,
                            reverse=rev,
                        ):
                            rounds = self._run_multi_endpoint_four_rounds(
                                ci_run=ci_a2,
                                extra_checks=[chk],
                                pr_view_mutator=mutator,
                                reverse_checks=rev,
                            )
                            self._assert_multi_round_outcome(
                                rounds,
                                expected_before_status="running",
                                expected_after_status="running",
                                expected_recovery=False,
                                expected_verified=[False],
                                expected_reasons=["invalid_job_details_url"],
                                failed_run_id=failed_rid,
                                expected_contradictory_status="IN_PROGRESS",
                            )

                valid_skipped_chk = dict(
                    base_v,
                    name=req_name,
                    conclusion="SKIPPED",
                    detailsUrl=_make_job_url(job_id=req_job_id),
                )
                status_ctx_chk = dict(
                    base_v,
                    __typename="StatusContext",
                    name=req_name,
                    state="SUCCESS",
                    conclusion="SUCCESS",
                    detailsUrl=_make_job_url(job_id=req_job_id),
                )
                for label, chk, exp_reason in [
                    ("t2_valid_url_skipped", valid_skipped_chk, "invalid_required_check_conclusion"),
                    ("t2_status_context_spoof", status_ctx_chk, "non_actions_check_type"),
                ]:
                    for rev in (False, True):
                        with self.subTest(
                            case=label, name=req_name, trigger=trig_label, reverse=rev
                        ):
                            rounds = self._run_multi_endpoint_four_rounds(
                                ci_run=ci_a2,
                                extra_checks=[chk],
                                pr_view_mutator=mutator,
                                reverse_checks=rev,
                            )
                            self._assert_multi_round_outcome(
                                rounds,
                                expected_before_status="running",
                                expected_after_status="running",
                                expected_recovery=False,
                                expected_verified=[False],
                                expected_reasons=[exp_reason],
                                failed_run_id=failed_rid,
                                expected_contradictory_status="IN_PROGRESS",
                            )

                # Whitespace / case variants
                for variant in (f" {req_name.lower()} ", req_name.upper()):
                    var_chk = dict(
                        base_v,
                        name=variant,
                        conclusion="SKIPPED",
                        detailsUrl=None,
                    )
                    for rev in (False, True):
                        with self.subTest(
                            case="t2_name_variant",
                            name=req_name,
                            variant=variant,
                            trigger=trig_label,
                            reverse=rev,
                        ):
                            rounds = self._run_multi_endpoint_four_rounds(
                                ci_run=ci_a2,
                                extra_checks=[var_chk],
                                pr_view_mutator=mutator,
                                reverse_checks=rev,
                            )
                            self._assert_multi_round_outcome(
                                rounds,
                                expected_before_status="running",
                                expected_after_status="running",
                                expected_recovery=False,
                                expected_verified=[False],
                                expected_reasons=["identity_mismatch_name"],
                                failed_run_id=failed_rid,
                                expected_contradictory_status="IN_PROGRESS",
                            )

            # Direct zero-API-call check for valid URL pointing to missing run
            obs_missing = _make_observation(
                ci_run=ci_a2,
                extra_checks=[
                    dict(
                        base_v,
                        name=req_name,
                        conclusion="SKIPPED",
                        detailsUrl=_make_job_url(run_id=CI_RUN_ID + 999, job_id=req_job_id),
                    )
                ],
            )
            raw_missing = copy.deepcopy(obs_missing)
            fake_gh, calls = _make_fake_gh_json()
            rec_missing = reconcile_contradictory_action_checks(
                REPO, obs_missing, gh_json_fn=fake_gh
            )
            self.assertEqual(obs_missing, raw_missing)
            self.assertEqual(calls, [])
            self.assertEqual(rec_missing["jobReconciliation"][0]["verified"], False)
            self.assertEqual(rec_missing["jobReconciliation"][0]["reason"], "missing_workflow_run")

        # Positive controls: ordinary external checks preserved for both CI and ci-integ triggers
        external_checks = [
            {
                "__typename": "StatusContext",
                "name": "codecov/project",
                "workflowName": "",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-12-16T21:14:00Z",
                "completedAt": "2026-12-16T21:16:20Z",
                "detailsUrl": f"https://app.codecov.io/gh/{FOREIGN_REPO}/pull/{PR_NUMBER}#diff",
            },
            {
                "__typename": "CheckRun",
                "name": "External CI",
                "workflowName": "External",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-12-16T21:14:00Z",
                "completedAt": "2026-12-16T21:16:20Z",
                "detailsUrl": "https://ci.external.example/build/1#step:1:1",
            },
            {
                "__typename": "CheckRun",
                "name": "Vercel Preview",
                "workflowName": "",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-12-16T21:14:00Z",
                "completedAt": "2026-12-16T21:16:20Z",
                "detailsUrl": "https://github.com/apps/vercel",
            },
            {
                "__typename": "CheckRun",
                "name": "No-URL Check",
                "workflowName": "Manual",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-12-16T21:14:00Z",
                "completedAt": "2026-12-16T21:16:20Z",
                "detailsUrl": "",
            },
            {
                "__typename": "CheckRun",
                "name": "Null-URL Check",
                "workflowName": "Manual",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": "2026-12-16T21:14:00Z",
                "completedAt": "2026-12-16T21:16:20Z",
                "detailsUrl": None,
            },
        ]
        for trig_label, mutator, failed_rid in triggers:
            for rev in (False, True):
                with self.subTest(
                    case="t2_pos_external_checks", trigger=trig_label, reverse=rev
                ):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        extra_checks=external_checks,
                        pr_view_mutator=mutator,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_before_status="running",
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=failed_rid,
                    )

        # Positive control: valid required CI check row with SUCCESS and canonical Actions job URL
        for req_name in required_names:
            valid_req_job = _make_job_payload(
                job_id=req_job_id,
                run_attempt=2,
                name=req_name,
                conclusion="success",
                started_at=STARTED_AT,
                completed_at=COMPLETED_AT,
                steps=_completed_steps(),
            )
            base_target_a2 = _make_job_payload(run_attempt=2)
            base_other_a2 = _make_job_payload(
                job_id=OTHER_CI_JOB_ID,
                name=OTHER_CI_JOB_NAME,
                run_attempt=2,
                started_at="2026-12-16T21:14:00Z",
                completed_at="2026-12-16T21:14:17Z",
            )
            valid_req_row = dict(
                base_v,
                name=req_name,
                status="COMPLETED",
                conclusion="SUCCESS",
                startedAt=STARTED_AT,
                completedAt=COMPLETED_AT,
                detailsUrl=_make_job_url(job_id=req_job_id),
            )
            for trig_label, mutator, failed_rid in triggers:
                for rev in (False, True):
                    with self.subTest(
                        case="t2_pos_valid_required_success",
                        name=req_name,
                        trigger=trig_label,
                        reverse=rev,
                    ):
                        rounds = self._run_multi_endpoint_four_rounds(
                            ci_run=ci_a2,
                            ci_attempt_jobs=[
                                {
                                    "total_count": 3,
                                    "jobs": [
                                        copy.deepcopy(base_target_a2),
                                        copy.deepcopy(base_other_a2),
                                        copy.deepcopy(valid_req_job),
                                    ],
                                }
                            ],
                            extra_checks=[valid_req_row],
                            pr_view_mutator=mutator,
                            reverse_checks=rev,
                        )
                        self._assert_multi_round_outcome(
                            rounds,
                            expected_before_status="running",
                            expected_after_status="success",
                            expected_recovery=True,
                            expected_verified=[True],
                            expected_reasons=["authoritative_job_completed"],
                            failed_run_id=failed_rid,
                        )

    def test_t3_required_ci_workflow_identity_mismatch_rejected_and_ci_yml_preserved(
        self,
    ) -> None:
        base_ci, _ = _make_observation()["workflowRuns"]
        _, base_v, _ = _make_pr_view_payload()["statusCheckRollup"]
        ci_a2 = dict(base_ci, run_attempt=2, run_started_at=STARTED_AT)
        deploy_wf_name = "Deploy — Dev"
        deploy_path = ".github/workflows/deploy-dev.yml"
        ci_path = ".github/workflows/ci.yml"
        deploy_run_id = CI_RUN_ID + 77
        deploy_wf_id = CI_WORKFLOW_ID + 77
        required_names = ("Smoke acceptance", "Commit trailers", "Runtime mirror guard")

        def _trigger_integ(o: dict[str, Any]) -> None:
            o["statusCheckRollup"][0].update(status="COMPLETED")
            o["statusCheckRollup"][2].update(status="IN_PROGRESS")

        for req_name in required_names:
            # 1. Exact T3 repro: obs and live both claim name="CI" with deploy-dev.yml
            for rev in (False, True):
                with self.subTest(
                    case="t3_exact_ci_name_deploy_path", name=req_name, reverse=rev
                ):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=dict(ci_a2, path=deploy_path),
                        ci_job=_make_job_payload(run_attempt=2, name=req_name),
                        pr_view_mutator=lambda o, n=req_name: o["statusCheckRollup"][0].update(
                            name=n
                        ),
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_before_status="running",
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["identity_mismatch_workflow"],
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

            # 2. obs omits path, live claims name="CI" with deploy-dev.yml
            for rev in (False, True):
                with self.subTest(
                    case="t3_obs_no_path_live_deploy_path", name=req_name, reverse=rev
                ):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_a2,
                        live_ci_run=dict(ci_a2, path=deploy_path),
                        ci_job=_make_job_payload(run_attempt=2, name=req_name),
                        pr_view_mutator=lambda o, n=req_name: o["statusCheckRollup"][0].update(
                            name=n
                        ),
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_before_status="running",
                        expected_after_status="running",
                        expected_recovery=False,
                        expected_verified=[False],
                        expected_reasons=["identity_mismatch_workflow"],
                        failed_run_id=CI_RUN_ID,
                        expected_contradictory_status="IN_PROGRESS",
                    )

            # 3. Contradictory required check under Deploy — Dev (with or without path)
            for label, dep_path in [
                ("t3_deploy_workflow_with_path", deploy_path),
                ("t3_deploy_workflow_no_path", None),
            ]:
                dep_ci = dict(ci_a2, name=deploy_wf_name)
                if dep_path is not None:
                    dep_ci["path"] = dep_path
                dep_job = _make_job_payload(
                    run_attempt=2, name=req_name, workflow_name=deploy_wf_name
                )
                for rev in (False, True):
                    with self.subTest(case=label, name=req_name, reverse=rev):
                        rounds = self._run_multi_endpoint_four_rounds(
                            ci_run=dep_ci,
                            ci_job=dep_job,
                            pr_view_mutator=lambda o, n=req_name: o["statusCheckRollup"][0].update(
                                name=n, workflowName=deploy_wf_name
                            ),
                            reverse_checks=rev,
                        )
                        self._assert_multi_round_outcome(
                            rounds,
                            expected_before_status="running",
                            expected_after_status="running",
                            expected_recovery=False,
                            expected_verified=[False],
                            expected_reasons=["identity_mismatch_workflow"],
                            failed_run_id=CI_RUN_ID,
                            expected_contradictory_status="IN_PROGRESS",
                        )

            # 4. Triggered by ci-integ: known CI run reports deploy-dev.yml (with/without req check)
            dep_req_run = _make_run_payload(
                run_id=deploy_run_id,
                workflow_id=deploy_wf_id,
                name=deploy_wf_name,
                created_at="2026-12-16T21:14:00Z",
                updated_at="2026-12-16T21:16:35Z",
            )
            dep_req_run["path"] = deploy_path
            dep_req_chk = dict(
                base_v,
                name=req_name,
                workflowName=deploy_wf_name,
                status="COMPLETED",
                conclusion="SUCCESS",
                detailsUrl=_make_job_url(run_id=deploy_run_id, job_id=157432011788),
            )
            for label, kw in [
                (
                    "t3_integ_trigger_known_ci_deploy_path",
                    {"ci_run": dict(ci_a2, path=deploy_path), "extra_runs": [], "extra_checks": []},
                ),
                (
                    "t3_integ_trigger_deploy_run_required_check",
                    {"ci_run": ci_a2, "extra_runs": [dep_req_run], "extra_checks": [dep_req_chk]},
                ),
            ]:
                for rev in (False, True):
                    with self.subTest(case=label, name=req_name, reverse=rev):
                        rounds = self._run_multi_endpoint_four_rounds(
                            pr_view_mutator=_trigger_integ,
                            reverse_checks=rev,
                            **kw,
                        )
                        self._assert_multi_round_outcome(
                            rounds,
                            expected_before_status="running",
                            expected_after_status="running",
                            expected_recovery=False,
                            expected_verified=[False],
                            expected_reasons=["identity_mismatch_workflow"],
                            failed_run_id=CI_RUN_ID,
                            expected_contradictory_status="IN_PROGRESS",
                        )

            # 5. Direct call zero-API-call check for obs_run with name="CI", path=deploy-dev.yml
            obs_dep = _make_observation(ci_run=dict(ci_a2, path=deploy_path))
            obs_dep["statusCheckRollup"][0]["name"] = req_name
            raw_dep = copy.deepcopy(obs_dep)
            fake_gh, calls = _make_fake_gh_json()
            rec_dep = reconcile_contradictory_action_checks(REPO, obs_dep, gh_json_fn=fake_gh)
            self.assertEqual(obs_dep, raw_dep)
            self.assertEqual(calls, [])
            self.assertEqual(rec_dep["jobReconciliation"][0]["verified"], False)
            self.assertEqual(
                rec_dep["jobReconciliation"][0]["reason"], "identity_mismatch_workflow"
            )

            # 6. Positive controls: exact ci.yml and omitted path on name="CI"
            for label, ci_override in [
                ("t3_pos_ci_yml_path", dict(ci_a2, path=ci_path)),
                ("t3_pos_ci_omitted_path", ci_a2),
            ]:
                for rev in (False, True):
                    with self.subTest(case=label, name=req_name, reverse=rev):
                        rounds = self._run_multi_endpoint_four_rounds(
                            ci_run=ci_override,
                            ci_job=_make_job_payload(run_attempt=2, name=req_name),
                            pr_view_mutator=lambda o, n=req_name: o["statusCheckRollup"][0].update(
                                name=n
                            ),
                            reverse_checks=rev,
                        )
                        self._assert_multi_round_outcome(
                            rounds,
                            expected_before_status="running",
                            expected_after_status="success",
                            expected_recovery=True,
                            expected_verified=[True],
                            expected_reasons=["authoritative_job_completed"],
                            failed_run_id=CI_RUN_ID,
                        )

        # 7. name="Deploy — Dev" with path=".github/workflows/ci.yml" (non-required check)
        for rev in (False, True):
            with self.subTest(case="t3_deploy_name_with_ci_yml_path", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=dict(ci_a2, name=deploy_wf_name, path=ci_path),
                    ci_job=_make_job_payload(run_attempt=2, workflow_name=deploy_wf_name),
                    pr_view_mutator=lambda o: o["statusCheckRollup"][0].update(
                        workflowName=deploy_wf_name
                    ),
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_before_status="running",
                    expected_after_status="running",
                    expected_recovery=False,
                    expected_verified=[False],
                    expected_reasons=["identity_mismatch_workflow"],
                    failed_run_id=CI_RUN_ID,
                    expected_contradictory_status="IN_PROGRESS",
                )

        # 8. Positive control: non-canonical Security workflow with non-mandatory check CodeQL
        sec_run_id = CI_RUN_ID + 88
        sec_run = _make_run_payload(
            run_id=sec_run_id,
            workflow_id=CI_WORKFLOW_ID + 88,
            name="Security",
            created_at="2026-12-16T21:14:00Z",
            updated_at="2026-12-16T21:16:35Z",
        )
        sec_run["path"] = ".github/workflows/security.yml"
        sec_chk = dict(
            base_v,
            name="CodeQL",
            workflowName="Security",
            status="COMPLETED",
            conclusion="SUCCESS",
            detailsUrl=_make_job_url(run_id=sec_run_id, job_id=157432011799),
        )
        for rev in (False, True):
            with self.subTest(case="t3_pos_security_non_mandatory", reverse=rev):
                rounds = self._run_multi_endpoint_four_rounds(
                    ci_run=dict(ci_a2, path=ci_path),
                    extra_runs=[sec_run],
                    extra_checks=[sec_chk],
                    reverse_checks=rev,
                )
                self._assert_multi_round_outcome(
                    rounds,
                    expected_before_status="running",
                    expected_after_status="success",
                    expected_recovery=True,
                    expected_verified=[True],
                    expected_reasons=["authoritative_job_completed"],
                    failed_run_id=CI_RUN_ID,
                )

    def test_u1_later_rerun_observed_checks_identity_time_and_job_id_consistency(
        self,
    ) -> None:
        base_ci, base_integ = _make_observation()["workflowRuns"]
        _, base_v, base_integ_check = _make_pr_view_payload()["statusCheckRollup"]
        prefix = "2026-12-16T21:"
        ci_a2 = dict(base_ci, run_attempt=2, run_started_at=STARTED_AT)
        earlier_ci_id = CI_RUN_ID - 1
        earlier_integ_id = INTEG_RUN_ID - 1
        job_id_main = 157432011777
        job_id_other = 157432011778
        job_id_prior = 157432011776

        def _trigger_integ(o: dict[str, Any]) -> None:
            o["statusCheckRollup"][0].update(status="COMPLETED")
            o["statusCheckRollup"][2].update(status="IN_PROGRESS")

        targets = [
            (
                "integ_trigger_ci",
                base_integ,
                earlier_integ_id,
                dict(base_integ_check),
                None,
                None,
                ("12:10Z", "14:10Z"),
            ),
            (
                "smoke_trigger_integ",
                base_ci,
                earlier_ci_id,
                dict(base_v, name="Smoke acceptance", status="COMPLETED", conclusion="SUCCESS"),
                ci_a2,
                _trigger_integ,
                ("12:10Z", "14:10Z"),
            ),
            (
                "smoke_trigger_ci",
                base_ci,
                earlier_ci_id,
                dict(base_v, name="Smoke acceptance", status="COMPLETED", conclusion="SUCCESS"),
                ci_a2,
                None,
                ("12:10Z",),
            ),
        ]

        for tgt_label, base_run, rid, base_chk, ci_override, mutator, made_values in targets:
            def _make_rerun(made: str, b_run: dict[str, Any] = base_run, r_id: int = rid) -> dict[str, Any]:
                r = _make_run_payload(
                    run_id=r_id,
                    workflow_id=b_run["workflow_id"],
                    name=b_run["name"],
                    run_attempt=2,
                    created_at=prefix + made,
                    updated_at=prefix + "17:40Z",
                    status="completed",
                    conclusion="success",
                )
                r["run_started_at"] = prefix + "17:00Z"
                return r

            run_sample = _make_rerun("12:10Z")
            w = dict(
                base_chk,
                detailsUrl=_make_job_url(run_id=rid, job_id=job_id_main),
                startedAt=prefix + "17:20Z",
                completedAt=prefix + "17:29Z",
            )
            k = dict(w, name="Repo classification", conclusion="SKIPPED")
            j = dict(k, detailsUrl=_make_job_url(run_id=rid, job_id=job_id_other))

            neg_cases: list[tuple[str, list[dict[str, Any]], str]] = [
                ("u1_mix", [w, k], "source_conflict_sibling_check"),
                ("u1_time_started", [w, dict(w, startedAt=prefix + "17:15Z")], "source_conflict_sibling_check"),
                ("u1_time_completed", [w, dict(w, completedAt=prefix + "17:30Z")], "source_conflict_sibling_check"),
                ("u1_run_url_mandatory", [dict(w, detailsUrl=run_sample["html_url"])], "invalid_job_details_url"),
                ("u1_run_url_non_mandatory", [w, dict(k, detailsUrl=run_sample["html_url"])], "invalid_job_details_url"),
                ("u1_old_mandatory", [dict(w, startedAt=prefix + "15:20Z", completedAt=prefix + "15:29Z")], "source_conflict_timestamp"),
                ("u1_old_non_mandatory", [w, dict(j, startedAt=prefix + "15:20Z", completedAt=prefix + "15:29Z")], "source_conflict_timestamp"),
                ("u1_missing_started_at_success", [dict(w, startedAt=None)], "source_conflict_timestamp"),
                ("u1_missing_completed_at_success", [dict(w, completedAt=None)], "source_conflict_timestamp"),
                ("u1_non_mandatory_same_job_conflict", [w, j, dict(j, name="Unit tests", conclusion="SUCCESS")], "source_conflict_sibling_check"),
                ("u1_non_mandatory_status_context", [w, dict(j, __typename="StatusContext", state="SUCCESS")], "non_actions_check_type"),
                ("u1_non_mandatory_wrong_workflow", [w, dict(j, workflowName="Other Workflow")], "identity_mismatch_workflow"),
                ("u1_non_mandatory_blank_name", [w, dict(j, name="   ")], "missing_check_identity"),
                (
                    "u1_same_name_two_jobs_in_attempt2",
                    [
                        dict(
                            w,
                            detailsUrl=_make_job_url(run_id=rid, job_id=job_id_prior),
                            startedAt=prefix + "17:15Z",
                            completedAt=prefix + "17:18Z",
                        ),
                        w,
                    ],
                    "source_conflict_sibling_check",
                ),
            ]

            for case_label, rows, exp_reason in neg_cases:
                for made in made_values:
                    for rev in (False, True):
                        with self.subTest(
                            target=tgt_label,
                            case=case_label,
                            made=made,
                            reverse=rev,
                        ):
                            rounds = self._run_multi_endpoint_four_rounds(
                                ci_run=ci_override,
                                extra_runs=[_make_rerun(made)],
                                extra_checks=rows,
                                pr_view_mutator=mutator,
                                reverse_checks=rev,
                            )
                            self._assert_multi_round_outcome(
                                rounds,
                                expected_before_status="running",
                                expected_after_status="running",
                                expected_recovery=False,
                                expected_verified=[False],
                                expected_reasons=[exp_reason],
                                failed_run_id=rid,
                                expected_contradictory_status="IN_PROGRESS",
                            )

            # Direct zero-API-call checks for made="12:10Z" core U1 shapes
            for case_label, rows, exp_reason in (
                ("mix", [w, k], "source_conflict_sibling_check"),
                ("time", [w, dict(w, startedAt=prefix + "17:15Z")], "source_conflict_sibling_check"),
                ("runURL", [dict(w, detailsUrl=run_sample["html_url"])], "invalid_job_details_url"),
                ("old", [dict(w, startedAt=prefix + "15:20Z", completedAt=prefix + "15:29Z")], "source_conflict_timestamp"),
            ):
                with self.subTest(target=tgt_label, case=f"u1_direct_zero_api_{case_label}"):
                    obs = _make_observation(
                        ci_run=ci_override,
                        extra_runs=[_make_rerun("12:10Z")],
                        extra_checks=rows,
                    )
                    if mutator is not None:
                        mutator(obs)
                    raw = copy.deepcopy(obs)
                    fake_gh, calls = _make_fake_gh_json()
                    rec = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
                    self.assertEqual(obs, raw)
                    self.assertEqual(calls, [])
                    self.assertEqual(rec["jobReconciliation"][0]["verified"], False)
                    self.assertEqual(rec["jobReconciliation"][0]["reason"], exp_reason)

            # Positive controls: ok distinct IDs, dup identical rows (both 12:10Z and 14:10Z)
            for case_label, rows in (
                ("u1_pos_ok_distinct_job_ids", [w, j]),
                ("u1_pos_dup_identical_rows", [w, dict(w)]),
            ):
                for made in made_values:
                    for rev in (False, True):
                        with self.subTest(
                            target=tgt_label,
                            case=case_label,
                            made=made,
                            reverse=rev,
                        ):
                            rounds = self._run_multi_endpoint_four_rounds(
                                ci_run=ci_override,
                                extra_runs=[_make_rerun(made)],
                                extra_checks=rows,
                                pr_view_mutator=mutator,
                                reverse_checks=rev,
                            )
                            self._assert_multi_round_outcome(
                                rounds,
                                expected_before_status="running",
                                expected_after_status="success",
                                expected_recovery=True,
                                expected_verified=[True],
                                expected_reasons=["authoritative_job_completed"],
                                failed_run_id=rid,
                            )

            # Positive control: truly old history (attempt 1 & attempt 2 finished strictly before target),
            # including bare run URL on truly old history.
            for attempt, use_bare in ((1, False), (2, False), (1, True)):
                old_run = _make_run_payload(
                    run_id=rid,
                    workflow_id=base_run["workflow_id"],
                    name=base_run["name"],
                    run_attempt=attempt,
                    created_at=prefix + "12:10Z",
                    updated_at=prefix + "12:30Z",
                    status="completed",
                    conclusion="failure",
                )
                if attempt >= 2:
                    old_run["run_started_at"] = prefix + "12:15Z"
                old_chk = dict(
                    base_chk,
                    conclusion="FAILURE",
                    detailsUrl=(
                        old_run["html_url"]
                        if use_bare
                        else _make_job_url(run_id=rid, job_id=job_id_main)
                    ),
                    startedAt=prefix + "12:16Z",
                    completedAt=prefix + "12:25Z",
                )
                for rev in (False, True):
                    with self.subTest(
                        target=tgt_label,
                        case=f"u1_pos_truly_old_history_a{attempt}_bare_{use_bare}",
                        reverse=rev,
                    ):
                        rounds = self._run_multi_endpoint_four_rounds(
                            ci_run=ci_override,
                            extra_runs=[old_run],
                            extra_checks=[old_chk],
                            pr_view_mutator=mutator,
                            reverse_checks=rev,
                        )
                        self._assert_multi_round_outcome(
                            rounds,
                            expected_before_status="running",
                            expected_after_status="success",
                            expected_recovery=True,
                            expected_verified=[True],
                            expected_reasons=["authoritative_job_completed"],
                            failed_run_id=rid,
                        )

            # Positive control: T1 legitimate supersession (attempt 1 SKIPPED -> attempt 2 SUCCESS + Repo classification SKIPPED)
            t1_rows = [
                dict(
                    w,
                    detailsUrl=_make_job_url(run_id=rid, job_id=job_id_prior),
                    conclusion="SKIPPED",
                    startedAt=prefix + "12:15Z",
                    completedAt=prefix + "12:20Z",
                ),
                w,
                j,
            ]
            for rev in (False, True):
                with self.subTest(
                    target=tgt_label,
                    case="u1_pos_t1_legit_supersession",
                    reverse=rev,
                ):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_override,
                        extra_runs=[_make_rerun("12:10Z")],
                        extra_checks=t1_rows,
                        pr_view_mutator=mutator,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_before_status="running",
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=rid,
                    )

            # Positive control: unrelated external check alongside valid later rerun
            external_status_context = {
                "__typename": "StatusContext",
                "name": "codecov/project",
                "workflowName": "",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "startedAt": prefix + "17:20Z",
                "completedAt": prefix + "17:29Z",
                "detailsUrl": f"https://app.codecov.io/gh/{FOREIGN_REPO}/pull/{PR_NUMBER}",
            }
            for rev in (False, True):
                with self.subTest(
                    target=tgt_label,
                    case="u1_pos_unrelated_external_check",
                    reverse=rev,
                ):
                    rounds = self._run_multi_endpoint_four_rounds(
                        ci_run=ci_override,
                        extra_runs=[_make_rerun("12:10Z")],
                        extra_checks=[w, j, external_status_context],
                        pr_view_mutator=mutator,
                        reverse_checks=rev,
                    )
                    self._assert_multi_round_outcome(
                        rounds,
                        expected_before_status="running",
                        expected_after_status="success",
                        expected_recovery=True,
                        expected_verified=[True],
                        expected_reasons=["authoritative_job_completed"],
                        failed_run_id=rid,
                    )


class DraftCiFastCheckReconciliationTests(unittest.TestCase):
    """CI-FULL-RUN-AFTER-REVIEW-20261226: draft fast checks from ci.yml."""

    def _draft_ci_bundle(
        self,
        *,
        run_name: str = CI_WORKFLOW_NAME,
        workflow_id: int = CI_WORKFLOW_ID,
        workflow_path: str = ".github/workflows/ci.yml",
        extra_draft_checks: list[dict[str, Any]] | None = None,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        prefix = "2026-12-16T21:"
        draft_ci_run_id = CI_RUN_ID - 100
        draft_ci_run = _make_run_payload(
            run_id=draft_ci_run_id,
            workflow_id=workflow_id,
            name=run_name,
            conclusion="success",
            created_at=prefix + "12:00Z",
            updated_at=prefix + "12:30Z",
        )
        draft_ci_run["path"] = workflow_path

        def row(name: str, job_id: int, started: str, completed: str, conclusion: str = "SUCCESS") -> dict[str, Any]:
            return {
                "__typename": "CheckRun",
                "name": name,
                "workflowName": run_name,
                "status": "COMPLETED",
                "conclusion": conclusion,
                "startedAt": started,
                "completedAt": completed,
                "detailsUrl": _make_job_url(REPO, draft_ci_run_id, job_id),
            }

        checks = [
            row("Change scope", 8101, prefix + "12:01Z", prefix + "12:05Z"),
            row("Commit trailers (draft fast check)", 8102, prefix + "12:01Z", prefix + "12:04Z"),
            row("Runtime mirror guard (draft fast check)", 8103, prefix + "12:01Z", prefix + "12:04Z"),
            row("Smoke acceptance (draft fast check)", 8104, prefix + "12:05Z", prefix + "12:06Z"),
            # A cancelled unstarted check left when the PR was promoted to ready.
            row("Product fast checks (lint/typecheck/native passenger)", 8105, prefix + "12:06Z", prefix + "12:06Z", "CANCELLED"),
            *(extra_draft_checks or []),
        ]
        return [draft_ci_run], checks

    def _reconcile_with(self, extra_runs: list[dict[str, Any]], extra_checks: list[dict[str, Any]]) -> dict[str, Any]:
        target = _make_job_payload(status="completed")
        other = _make_job_payload(
            job_id=OTHER_CI_JOB_ID, name=OTHER_CI_JOB_NAME,
            started_at="2026-12-16T21:14:00Z", completed_at="2026-12-16T21:14:17Z",
        )
        jobs = [target, other]
        fake_gh, _ = _make_fake_gh_json(job=target, attempt_jobs=[{"total_count": len(jobs), "jobs": jobs}])
        obs = _make_observation(extra_checks=extra_checks, extra_runs=extra_runs)
        return reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)

    def test_full_run_reconciles_alongside_ci_draft_fast_check_run(self) -> None:
        extra_runs, extra_checks = self._draft_ci_bundle()
        reconciled = self._reconcile_with(extra_runs, extra_checks)
        diag = reconciled["jobReconciliation"][0]
        self.assertTrue(diag["verified"], diag)
        self.assertEqual(diag["reason"], "authoritative_job_completed")

    def test_ci_draft_fast_check_row_itself_is_ignored_not_reconciled(self) -> None:
        obs = _make_observation()
        obs["statusCheckRollup"][0]["name"] = "Smoke acceptance (draft fast check)"
        fake_gh, _ = _make_fake_gh_json(job=_make_job_payload(name="Smoke acceptance (draft fast check)"))
        reconciled = reconcile_contradictory_action_checks(REPO, obs, gh_json_fn=fake_gh)
        self.assertNotIn("jobReconciliation", reconciled)
        self.assertEqual(reconciled["statusCheckRollup"][0]["status"], "IN_PROGRESS")
        self.assertEqual(github_bus.candidate_ci_status(reconciled)[0], "running")

    def test_ci_draft_fast_check_claiming_integration_workflow_is_rejected(self) -> None:
        extra_runs, extra_checks = self._draft_ci_bundle(
            run_name=INTEG_WORKFLOW_NAME,
            workflow_id=INTEG_WORKFLOW_ID,
            workflow_path=".github/workflows/ci-integ.yml",
        )
        reconciled = self._reconcile_with(extra_runs, extra_checks)
        diag = reconciled["jobReconciliation"][0]
        self.assertFalse(diag["verified"])
        self.assertEqual(diag["reason"], "identity_mismatch_workflow")

    def test_ci_draft_fast_check_run_that_executed_heavy_job_is_rejected(self) -> None:
        prefix = "2026-12-16T21:"
        heavy_row = {
            "__typename": "CheckRun",
            "name": "Product smoke acceptance",
            "workflowName": CI_WORKFLOW_NAME,
            "status": "COMPLETED",
            "conclusion": "SUCCESS",
            "startedAt": prefix + "12:05Z",
            "completedAt": prefix + "12:15Z",
            "detailsUrl": _make_job_url(REPO, CI_RUN_ID - 100, 8199),
        }
        extra_runs, extra_checks = self._draft_ci_bundle(extra_draft_checks=[heavy_row])
        reconciled = self._reconcile_with(extra_runs, extra_checks)
        diag = reconciled["jobReconciliation"][0]
        self.assertFalse(diag["verified"])
        self.assertEqual(diag["reason"], "draft_checkpoint_run")

    def test_cancelled_pre_draft_pr_run_supersession_matches_github_bus(self) -> None:
        base_integ = {
            "event": "pull_request",
            "head_sha": HEAD_SHA,
            "head_branch": BRANCH,
            "pull_requests": [{"number": PR_NUMBER}],
            "name": INTEG_WORKFLOW_NAME,
            "path": ".github/workflows/ci-integ.yml",
            "workflow_id": INTEG_WORKFLOW_ID,
            "run_attempt": 1,
        }
        base_ci = {
            "event": "pull_request",
            "head_sha": HEAD_SHA,
            "head_branch": BRANCH,
            "pull_requests": [{"number": PR_NUMBER}],
            "name": CI_WORKFLOW_NAME,
            "path": ".github/workflows/ci.yml",
            "workflow_id": CI_WORKFLOW_ID,
            "run_attempt": 1,
        }

        def chk(run_id: int, job_id: int, wf_name: str, name: str, status: str, conclusion: str | None) -> dict[str, Any]:
            return {
                "__typename": "CheckRun",
                "workflowName": wf_name,
                "name": name,
                "status": status,
                "conclusion": conclusion,
                "detailsUrl": _make_job_url(REPO, run_id, job_id),
            }

        # 0-job cancelled run superseded by newer transition bridge run.
        runs_bridge = {
            52033899325: {**base_integ, "id": 52033899325, "created_at": "2026-12-27T00:50:00Z", "status": "completed", "conclusion": "cancelled"},
            52034082593: {**base_integ, "id": 52034082593, "created_at": "2026-12-27T00:51:12Z", "status": "waiting", "conclusion": None},
        }
        checks_bridge = [chk(52034082593, 2001, INTEG_WORKFLOW_NAME, reconciliation.TRANSITION_BRIDGE_CHECK_NAME, "WAITING", None)]
        draft_ids = reconciliation._draft_checkpoint_run_ids(checks_bridge)
        surviving, superseded, incomplete = reconciliation._compute_surviving_run_ids(
            runs_bridge, checks_bridge, head_sha=HEAD_SHA, head_branch=BRANCH, pr_number=PR_NUMBER, draft_run_ids=draft_ids,
        )
        self.assertFalse(incomplete)
        self.assertEqual(surviving, {52034082593})
        self.assertEqual(superseded, set())

        # Cancelled-scope ci.yml run superseded by newer draft fast-check run.
        runs_scope = {
            52033899308: {**base_ci, "id": 52033899308, "created_at": "2026-12-27T00:50:00Z", "status": "completed", "conclusion": "cancelled"},
            52034082510: {**base_ci, "id": 52034082510, "created_at": "2026-12-27T00:51:12Z", "status": "completed", "conclusion": "success"},
        }
        checks_scope = [
            chk(52033899308, 1001, CI_WORKFLOW_NAME, "Change scope", "COMPLETED", "CANCELLED"),
            chk(52033899308, 1002, CI_WORKFLOW_NAME, "Commit trailers", "COMPLETED", "FAILURE"),
            chk(52034082510, 3001, CI_WORKFLOW_NAME, "Smoke acceptance (draft fast check)", "COMPLETED", "SUCCESS"),
        ]
        draft_ids = reconciliation._draft_checkpoint_run_ids(checks_scope)
        surviving, superseded, incomplete = reconciliation._compute_surviving_run_ids(
            runs_scope, checks_scope, head_sha=HEAD_SHA, head_branch=BRANCH, pr_number=PR_NUMBER, draft_run_ids=draft_ids,
        )
        self.assertFalse(incomplete)
        self.assertEqual(surviving, {52034082510})
        self.assertEqual(superseded, {52033899308})

        # Real full-CI failure must survive beside a newer draft run.
        runs_fail = {
            9001: {**base_integ, "id": 9001, "created_at": "2026-12-27T00:50:00Z", "status": "completed", "conclusion": "failure"},
            9002: {**base_integ, "id": 9002, "created_at": "2026-12-27T00:51:00Z", "status": "completed", "conclusion": "success"},
        }
        checks_fail = [
            chk(9001, 101, INTEG_WORKFLOW_NAME, "ci-integ", "COMPLETED", "FAILURE"),
            chk(9002, 201, INTEG_WORKFLOW_NAME, reconciliation.DRAFT_CHECKPOINT_CHECK_NAME, "COMPLETED", "SUCCESS"),
        ]
        draft_ids = reconciliation._draft_checkpoint_run_ids(checks_fail)
        surviving, superseded, incomplete = reconciliation._compute_surviving_run_ids(
            runs_fail, checks_fail, head_sha=HEAD_SHA, head_branch=BRANCH, pr_number=PR_NUMBER, draft_run_ids=draft_ids,
        )
        self.assertFalse(incomplete)
        self.assertEqual(surviving, {9001, 9002})
        self.assertEqual(superseded, set())

    def test_same_run_transition_bridge_is_valid_full_ci_and_bridge_failure_is_not_masked(self) -> None:
        self.assertNotIn(
            reconciliation.TRANSITION_BRIDGE_CHECK_NAME,
            reconciliation.ALL_DRAFT_CHECK_NAMES,
        )
        run_id = 52048777441
        ok_checks = [
            {
                "__typename": "CheckRun",
                "workflowName": INTEG_WORKFLOW_NAME,
                "name": reconciliation.TRANSITION_BRIDGE_CHECK_NAME,
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "detailsUrl": _make_job_url(REPO, run_id, 1001),
            },
            {
                "__typename": "CheckRun",
                "workflowName": INTEG_WORKFLOW_NAME,
                "name": "ci-integ",
                "status": "COMPLETED",
                "conclusion": "SUCCESS",
                "detailsUrl": _make_job_url(REPO, run_id, 1002),
            },
        ]
        self.assertEqual(reconciliation._draft_checkpoint_run_ids(ok_checks), set())
        for chk in ok_checks:
            self.assertFalse(reconciliation._is_draft_checkpoint_check(chk))
            self.assertFalse(reconciliation._is_contradictory_check(chk))

        fail_bridge = {
            "__typename": "CheckRun",
            "workflowName": INTEG_WORKFLOW_NAME,
            "name": reconciliation.TRANSITION_BRIDGE_CHECK_NAME,
            "status": "COMPLETED",
            "conclusion": "FAILURE",
            "detailsUrl": _make_job_url(REPO, run_id, 1003),
        }
        self.assertFalse(reconciliation._is_draft_checkpoint_check(fail_bridge))
        self.assertEqual(reconciliation._draft_checkpoint_run_ids([fail_bridge]), set())
        draft_chk_fail = {
            "__typename": "CheckRun",
            "workflowName": INTEG_WORKFLOW_NAME,
            "name": reconciliation.DRAFT_CHECKPOINT_CHECK_NAME,
            "status": "COMPLETED",
            "conclusion": "FAILURE",
            "detailsUrl": _make_job_url(REPO, run_id, 1004),
        }
        self.assertEqual(reconciliation._draft_checkpoint_run_ids([fail_bridge, draft_chk_fail]), set())
        cancelled_bridge = {
            **fail_bridge,
            "conclusion": "CANCELLED",
        }
        draft_chk_skip = {
            **draft_chk_fail,
            "conclusion": "SKIPPED",
        }
        self.assertEqual(reconciliation._draft_checkpoint_run_ids([cancelled_bridge, draft_chk_skip]), set())
        skipped_bridge = {
            **fail_bridge,
            "conclusion": "SKIPPED",
        }
        draft_chk_ok = {
            **draft_chk_fail,
            "conclusion": "SUCCESS",
        }
        self.assertEqual(reconciliation._draft_checkpoint_run_ids([skipped_bridge, draft_chk_ok]), {run_id})

    def test_waiting_transition_bridge_does_not_supersede_earlier_full_ci_failure(self) -> None:
        base_integ = {
            "event": "pull_request",
            "head_sha": HEAD_SHA,
            "head_branch": BRANCH,
            "pull_requests": [{"number": PR_NUMBER}],
            "name": INTEG_WORKFLOW_NAME,
            "path": ".github/workflows/ci-integ.yml",
            "workflow_id": INTEG_WORKFLOW_ID,
            "run_attempt": 1,
        }
        runs = {
            9001: {**base_integ, "id": 9001, "created_at": "2026-12-27T00:50:00Z", "status": "completed", "conclusion": "failure"},
            9002: {**base_integ, "id": 9002, "created_at": "2026-12-27T00:51:00Z", "status": "waiting", "conclusion": None},
        }
        checks = [
            {
                "__typename": "CheckRun",
                "workflowName": INTEG_WORKFLOW_NAME,
                "name": "ci-integ",
                "status": "COMPLETED",
                "conclusion": "FAILURE",
                "detailsUrl": _make_job_url(REPO, 9001, 101),
            },
            {
                "__typename": "CheckRun",
                "workflowName": INTEG_WORKFLOW_NAME,
                "name": reconciliation.TRANSITION_BRIDGE_CHECK_NAME,
                "status": "WAITING",
                "conclusion": None,
                "detailsUrl": _make_job_url(REPO, 9002, 201),
            },
        ]
        bucket_ids = (
            reconciliation._draft_checkpoint_run_ids(checks)
            | reconciliation._waiting_transition_bridge_run_ids(checks)
        )
        self.assertEqual(bucket_ids, {9002})
        surviving, superseded, incomplete = reconciliation._compute_surviving_run_ids(
            runs,
            checks,
            head_sha=HEAD_SHA,
            head_branch=BRANCH,
            pr_number=PR_NUMBER,
            draft_run_ids=bucket_ids,
        )
        self.assertFalse(incomplete)
        self.assertEqual(surviving, {9001, 9002})
        self.assertEqual(superseded, set())


if __name__ == "__main__":
    unittest.main()
