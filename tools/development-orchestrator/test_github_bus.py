#!/usr/bin/env python3
from __future__ import annotations

import copy
import importlib.util
import inspect
import itertools
import json
import os
import re
import shutil
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from unittest import mock

import github_bus
from control_plane.domain.worker_lifecycle import consume_result
from control_plane.infra import worktree_maintenance
from github_command_parser import GitHubCommand


def _merge_ready_observation(head_sha: str, branch: str = "") -> dict[str, Any]:
    """An OPEN, non-draft PR observation whose CI is green and branch
    matches, for fixtures that only need the auto-merge head/branch/CI/
    draft live re-check (DEV-FIX-1992273A4B060926 F1) to pass so an
    unrelated behaviour under test can be exercised. `headRefName` must be
    included -- a real `candidate_pr_observation` read always reports it,
    and the production branch check no longer exempts a response missing
    that key (round 6 treated an absent key as "no opinion", which let a
    malformed read skip the check entirely). `isDraft` must be the real
    boolean `False` for the same reason -- a missing/non-bool value no
    longer passes the merge-eligibility check."""
    return {
        "headRefOid": head_sha,
        "headRefName": branch,
        "state": "OPEN",
        "isDraft": False,
        "mergeStateStatus": "CLEAN",
        "mergeCommit": None,
        "statusCheckRollup": [
            {"status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "https://ci.example.invalid/1"}
        ],
    }


class BoundCandidatePRReadinessTests(unittest.TestCase):
    """Exercise real upsert/observation code; double only GitHub and log I/O."""

    REPO = "ajoe734/drts-fleet-platform"
    CASES = (
        (
            "PAX-FARE-COPY-20261015", 2724,
            "a06e2010bbee0fda55f449250bb2159a8ab2b2de",
            "codex/pax-fare-copy-20261015-delivery-r2-20261016",
        ),
        (
            "TENANT-RULES-SLA-WEBHOOK-DURABLE-FLOW-20261015", 2708,
            "3f4a0218380d5384611fd950b342f7c4798a5c33",
            "codex/tenant-rules-sla-webhook-durable-flow-20261015-delivery-r4-20261015",
        ),
    )

    def setUp(self) -> None:
        self.config = {"github_bus": {"default_branch": "dev"}}
        self.calls = []
        self.failure = None
        self.gh = self.enterContext(mock.patch.object(github_bus, "run_gh", side_effect=self.github))
        self.enterContext(mock.patch.object(github_bus, "write_activity_log"))
        self.metadata = self.enterContext(mock.patch.object(github_bus, "sync_optional_pr_metadata"))
        self.board = self.enterContext(mock.patch.object(github_bus, "run_ai_status"))
        self.configure_case(self.CASES[0])

    def configure_case(self, case, cache="cold", draft=True) -> None:
        task_id, self.number, sha, branch = case
        self.task = {
            "id": task_id, "title": "Original candidate", "status": "integrating",
            "owner": "Codex", "reviewer": "Claude2", "mutates_canonical": True,
            "candidate_sha": sha, "reviewed_sha": sha, "candidate_branch": branch,
            "candidate_generation": "bound-generation",
            "candidate_review_handoff": {
                "owner": "Codex", "reviewer": "Claude2", "candidate_sha": sha,
                "candidate_branch": branch, "candidate_generation": "bound-generation",
            },
            "pr_url": f"https://github.com/{self.REPO}/pull/{self.number}",
        }
        self.bound = {
            "number": self.number, "url": self.task["pr_url"],
            "branch": branch, "head_sha": sha, "state": "bound",
        }
        self.observation = {
            "url": self.task["pr_url"], "state": "OPEN", "isDraft": draft,
            "baseRefName": "dev", "headRefName": branch, "headRefOid": sha, "statusCheckRollup": [],
        }
        self.state = {"tasks": {}}
        entry = github_bus.task_bus_entry(self.state, task_id)
        if cache == "warm":
            entry["review_pr"] = copy.deepcopy(self.bound)
        elif cache == "stale":
            entry["review_pr"] = {
                "number": 1404, "url": f"https://github.com/{self.REPO}/pull/1404",
                "branch": "codex/older-candidate", "head_sha": "b" * 40, "state": "open",
            }
            entry["last_review_hash"] = "preserved stale metadata"
        self.calls.clear()

    def github(self, args):
        self.calls.append(args)
        if args == self.view_argv():
            if self.failure == "observe":
                raise github_bus.GitHubBusOffline("observation unavailable")
            return subprocess.CompletedProcess(["gh", *args], 0, json.dumps(self.observation), "")
        if args[:4] == ["issue", "comment", str(self.number), "--repo"] and args[4] == self.REPO:
            return subprocess.CompletedProcess(["gh", *args], 0, "", "")
        if args == self.ready_argv():
            if self.failure == "ready":
                raise github_bus.GitHubBusError("ready failed")
            self.observation["isDraft"] = False
            return subprocess.CompletedProcess(["gh", *args], 0, "", "")
        self.fail(f"Unexpected GitHub create/edit/search/alternate call: {args}")

    def comment_argv(self, sha: str | None = None):
        target_sha = sha or self.task["candidate_sha"]
        marker = github_bus.FULL_CI_APPROVAL_MARKER_FMT.format(pr=self.number, sha=target_sha)
        body = (
            f"{github_bus.COMMENT_MARKER}\n{marker}\n"
            f"Approved same-SHA candidate `{target_sha[:12]}` for full CI."
        )
        return ["issue", "comment", str(self.number), "--repo", self.REPO, "--body", body]

    def view_argv(self):
        return [
            "pr", "view", str(self.number), "--repo", self.REPO, "--json",
            "url,state,isDraft,baseRefName,headRefName,headRefOid,mergeStateStatus,mergeCommit,mergedAt,autoMergeRequest,statusCheckRollup",
        ]

    def ready_argv(self):
        return ["pr", "ready", str(self.number), "--repo", self.REPO]

    def upsert(self):
        status = {"tasks": [self.task], "agents": [{"name": "Codex", "branch": "codex/stale"}]}
        original = copy.deepcopy(status)
        result = github_bus.upsert_review_pr(self.config, self.state, status, self.REPO, self.task)
        self.assertEqual(status, original)
        self.metadata.assert_not_called()
        self.board.assert_not_called()
        return result

    def test_sealed_real_four_cases_observe_and_ready_bound_candidate(self) -> None:
        # The two sealed identities, each with cold and actual identical bound cache.
        for case in self.CASES:
            for cache in ("cold", "warm"):
                with self.subTest(task=case[0], cache=cache):
                    self.configure_case(case, cache)
                    self.assertTrue(self.upsert())
                    self.assertEqual(self.calls, [self.view_argv(), self.comment_argv(), self.ready_argv()])
                    self.assertEqual(self.state["tasks"][case[0]]["review_pr"], self.bound)
                    # A fresh observation on the next tick proves no redundant ready.
                    self.assertFalse(self.upsert())
                    self.assertEqual(self.calls, [self.view_argv(), self.comment_argv(), self.ready_argv(), self.view_argv()])

    def test_unapproved_bound_candidate_stays_draft(self) -> None:
        for status_value, reviewed_sha in (
            ("review", None),
            ("review", self.CASES[0][2]),
            ("integrating", None),
            ("integrating", "b" * 40),
        ):
            with self.subTest(status=status_value, reviewed_sha=reviewed_sha):
                self.configure_case(self.CASES[0], "cold", draft=True)
                self.task["status"] = status_value
                self.task["reviewed_sha"] = reviewed_sha
                self.assertTrue(self.upsert())
                self.assertEqual(self.calls, [self.view_argv()])
                self.assertTrue(self.observation["isDraft"])
                self.assertTrue(self.state["tasks"][self.task["id"]]["pr_is_draft"])

    def test_missing_or_stale_native_handoff_cannot_post_approval(self) -> None:
        for field, value in (
            ("candidate_review_handoff", None), ("candidate_generation", ""),
            ("candidate_generation", "new-generation"), ("reviewer", "Codex"),
            ("previous_owners", ["Claude2"]),
            ("worker_outcomes", {"old": {"command": "reopen", "candidate_generation": "bound-generation"}}),
        ):
            with self.subTest(field=field, value=value):
                self.configure_case(self.CASES[0])
                self.task[field] = value
                self.upsert()
                self.assertEqual(self.calls, [self.view_argv()])

    def test_already_ready_is_observed_without_mutation_even_with_identical_cache(self) -> None:
        for cache in ("cold", "warm"):
            with self.subTest(cache=cache):
                self.configure_case(self.CASES[0], cache, draft=False)
                self.assertEqual(self.upsert(), cache == "cold")
                self.assertFalse(self.upsert())
                self.assertEqual(self.calls, [self.view_argv(), self.view_argv()])
                self.assertEqual(self.state["tasks"][self.task["id"]]["review_pr"], self.bound)

    def test_bound_handoff_wins_over_stale_cached_pr(self) -> None:
        self.configure_case(self.CASES[0], "stale")
        self.assertTrue(self.upsert())
        self.assertEqual(self.calls, [self.view_argv(), self.comment_argv(), self.ready_argv()])
        entry = self.state["tasks"][self.task["id"]]
        self.assertEqual(entry["review_pr"], self.bound)
        self.assertEqual(entry["last_review_hash"], "preserved stale metadata")

    def test_drift_closed_or_untrustworthy_observation_defers_and_preserves_cache(self) -> None:
        overrides = (
            {"headRefOid": "b" * 40}, {"headRefOid": ""},
            {"headRefName": "codex/other"}, {"headRefName": ""},
            {"state": "CLOSED"}, {"state": "MERGED"}, {"state": ""},
            {"isDraft": "true"}, {"isDraft": None}, {"isDraft": 1},
        )
        for cache in ("cold", "warm", "stale"):
            for override in overrides:
                with self.subTest(cache=cache, override=override):
                    self.configure_case(self.CASES[0], cache)
                    self.observation.update(override)
                    before = copy.deepcopy(self.state)
                    self.assertFalse(self.upsert())
                    self.assertEqual(self.calls, [self.view_argv()])
                    self.assertEqual(self.state, before)

    def test_missing_or_noncanonical_locked_candidate_never_falls_back_to_other_pr(self) -> None:
        overrides = (
            {"candidate_sha": None}, {"candidate_sha": ""},
            {"candidate_sha": "not_applicable"}, {"candidate_sha": "abc123"},
            {"candidate_sha": "z" * 40}, {"candidate_branch": None},
            {"candidate_branch": ""}, {"candidate_branch": "not_applicable"},
            {"mutates_canonical": False},
        )
        for cache in ("cold", "warm", "stale"):
            for override in overrides:
                with self.subTest(cache=cache, override=override):
                    self.configure_case(self.CASES[0], cache)
                    self.task.update(override)
                    before = copy.deepcopy(self.state)
                    self.assertFalse(self.upsert())
                    self.assertEqual(self.calls, [])
                    self.assertEqual(self.state, before)

    def test_observation_and_ready_failures_preserve_metadata_and_retry_normally(self) -> None:
        for cache in ("cold", "warm", "stale"):
            for failure in ("observe", "ready", "bad_payload"):
                with self.subTest(cache=cache, failure=failure):
                    self.configure_case(self.CASES[0], cache)
                    self.failure = failure
                    if failure == "bad_payload":
                        self.observation = []
                    before = copy.deepcopy(self.state)
                    original_task = copy.deepcopy(self.task)
                    with self.assertRaises(github_bus.GitHubBusError):
                        self.upsert()
                    expected = [self.view_argv()]
                    if failure == "ready":
                        expected.extend([self.comment_argv(), self.ready_argv()])
                    self.assertEqual(self.calls, expected)
                    if failure == "ready":
                        # Attestation comment was already posted before ready failed, so
                        # only full_ci_attested is recorded to avoid duplicate comments on retry.
                        entry = self.state["tasks"][self.task["id"]]
                        before_entry = before["tasks"][self.task["id"]]
                        self.assertEqual(entry.get("review_pr"), before_entry.get("review_pr"))
                        self.assertEqual(entry.get("last_review_hash"), before_entry.get("last_review_hash"))
                        self.assertEqual(
                            entry.get("full_ci_attested"),
                            {
                                "pr": self.number,
                                "head_sha": self.task["candidate_sha"],
                                "candidate_generation": str(self.task.get("candidate_generation") or ""),
                            },
                        )
                    else:
                        self.assertEqual(self.state, before)
                    self.assertEqual(self.task, original_task)
                    self.board.assert_not_called()
                    self.metadata.assert_not_called()
                    # Failure is not cached as success; ordinary next call retries.
                    self.failure = None
                    self.observation = {
                        "url": self.task["pr_url"],
                        "state": "OPEN", "isDraft": True,
                        "baseRefName": "dev",
                        "headRefOid": self.task["candidate_sha"],
                        "headRefName": self.task["candidate_branch"],
                    }
                    self.assertTrue(self.upsert())
                    retry_expected = [self.view_argv(), self.ready_argv()]
                    if failure != "ready":
                        retry_expected.insert(1, self.comment_argv())
                    self.assertEqual(self.calls, expected + retry_expected)


class GitHubBusCommandTests(unittest.TestCase):
    def setUp(self) -> None:
        self.config = {
            "github_bus": {
                "reviewers": {
                    "Claude": ["ajoe734"],
                    "Codex": ["ajoe734"],
                }
            }
        }
        self.bus_state = {"tasks": {}}

    def test_pr_head_drift_never_replaces_a_handoff_candidate(self) -> None:
        task = {"id": "DRIFT-001", "status": "review", "candidate_sha": "reviewed-sha", "candidate_branch": "claude/drift"}
        with (
            mock.patch.object(github_bus, "candidate_pr_for_task", return_value=77),
            mock.patch.object(github_bus, "candidate_pr_observation", return_value={"headRefOid": "later-wip-sha", "headRefName": "claude/drift"}),
            mock.patch.object(github_bus, "run_ai_status") as reconcile,
            mock.patch.object(github_bus, "write_activity_log") as activity_log,
        ):
            changed = github_bus.reconcile_candidate_lifecycle(self.config, self.bus_state, {"tasks": [task]}, "ajoe734/pantheon")

        self.assertTrue(changed)
        reconcile.assert_not_called()
        self.assertEqual(
            self.bus_state["tasks"]["DRIFT-001"]["candidate_head_mismatch"],
            {"candidate_sha": "reviewed-sha", "head_sha": "later-wip-sha", "pr": 77},
        )
        self.assertEqual(activity_log.call_args.args[1]["type"], "github_candidate_head_mismatch")

    def test_a_matching_head_clears_a_stale_drift_marker(self) -> None:
        task = {"id": "DRIFT-002", "status": "review", "candidate_sha": "reviewed-sha", "candidate_branch": "claude/drift"}
        self.bus_state["tasks"]["DRIFT-002"] = {"candidate_head_mismatch": {"candidate_sha": "reviewed-sha", "head_sha": "old", "pr": 77}}
        observation = {"headRefOid": "reviewed-sha", "headRefName": "claude/drift", "state": "OPEN", "mergeStateStatus": "CLEAN", "mergeCommit": None, "statusCheckRollup": []}
        with (
            mock.patch.object(github_bus, "candidate_pr_for_task", return_value=77),
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=observation),
            mock.patch.object(github_bus, "run_ai_status"),
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            github_bus.reconcile_candidate_lifecycle(self.config, self.bus_state, {"tasks": [task]}, "ajoe734/pantheon")

        self.assertNotIn("candidate_head_mismatch", self.bus_state["tasks"]["DRIFT-002"])

    def test_apply_bus_command_review_approve_uses_reviewer_actor(self) -> None:
        status = {
            "tasks": [
                {
                    "id": "LIN-001",
                    "status": "review",
                    "owner": "Codex",
                    "reviewer": "Claude",
                    "candidate_sha": "abc123",
                    "candidate_branch": "feature/lin-001",
                    "next": "ready for review",
                }
            ]
        }
        command = GitHubCommand(verb="approve", target="LIN-001", raw="/approve LIN-001")

        with (
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed, reply = github_bus.apply_bus_command(
                self.config,
                self.bus_state,
                status,
                "ajoe734/pantheon",
                command,
                "ajoe734",
                issue_number=4,
            )

        self.assertTrue(changed)
        self.assertEqual(reply, "Applied `/approve` to `LIN-001`.")
        run_ai_status.assert_called_once_with(
            self.config,
            "approve",
            "LIN-001",
            "GitHub approval bus approved via issue #4 by @ajoe734.",
            actor="Claude",
            extra_env={"REVIEWED_SHA": "abc123"},
        )

    def test_poll_pr_reviews_approved_uses_reviewer_approval(self) -> None:
        status = {
            "tasks": [
                {
                    "id": "LIN-001",
                    "status": "review",
                    "owner": "Codex",
                    "reviewer": "Claude",
                    "candidate_sha": "abc123",
                    "candidate_branch": "feature/lin-001",
                    "next": "ready for review",
                }
            ]
        }
        bus_state = {
            "processed_review_ids": [],
            "tasks": {
                "LIN-001": {
                    "review_pr": {"number": 12},
                }
            },
        }

        with (
            mock.patch.object(
                github_bus,
                "gh_json",
                return_value=[
                    {
                        "id": 999,
                        "state": "APPROVED",
                        "body": "looks good",
                        "user": {"login": "ajoe734"},
                        "commit_id": "abc123",
                    }
                ],
            ),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            changed = github_bus.poll_pr_reviews(self.config, bus_state, status, "ajoe734/pantheon")

        self.assertTrue(changed)
        run_ai_status.assert_called_once_with(
            self.config,
            "approve",
            "LIN-001",
            "GitHub PR approved via PR #12 by @ajoe734.",
            actor="Claude",
            extra_env={"REVIEWED_SHA": "abc123"},
        )
        self.assertEqual(bus_state["processed_review_ids"], ["review:999"])
        write_activity_log.assert_called_once()

    def test_poll_pr_reviews_only_polls_tasks_inside_the_candidate_lifecycle(self) -> None:
        """147 done tasks' PRs were polled serially every sync -- a 104s stall per tick."""
        status = {
            "tasks": [
                {"id": "DONE-001", "status": "done", "reviewer": "Claude"},
                {"id": "BLOCKED-001", "status": "blocked", "reviewer": "Claude"},
                {"id": "TODO-001", "status": "todo", "reviewer": "Claude"},
                {"id": "LIVE-001", "status": "review", "reviewer": "Claude", "candidate_sha": "abc123"},
                {"id": "LIVE-002", "status": "integrating", "reviewer": "Claude", "candidate_sha": "def456"},
            ]
        }
        bus_state = {
            "processed_review_ids": [],
            "tasks": {tid: {"review_pr": {"number": n}} for tid, n in
                      (("DONE-001", 1), ("BLOCKED-001", 2), ("TODO-001", 3), ("LIVE-001", 4), ("LIVE-002", 5))},
        }
        with (
            mock.patch.object(github_bus, "gh_json", return_value=[]) as gh_json,
            mock.patch.object(github_bus, "run_ai_status"),
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            github_bus.poll_pr_reviews(self.config, bus_state, status, "ajoe734/pantheon")

        polled = sorted(call.args[0][1] for call in gh_json.call_args_list)
        self.assertEqual(
            polled,
            ["repos/ajoe734/pantheon/pulls/4/reviews?per_page=100", "repos/ajoe734/pantheon/pulls/5/reviews?per_page=100"],
        )

    def test_incremental_issue_comments_route_all_pages_to_tracked_open_tasks(self) -> None:
        repo = "ajoe734/pantheon"
        status = {
            "tasks": [
                {"id": "LIVE-1", "status": "blocked"},
                {"id": "DONE-1", "status": "done"},
                {"id": "LIVE-2", "status": "acceptance"},
            ]
        }
        bus_state = {
            "processed_comment_ids": ["issue:14"],
            "last_sync_at": "2026-09-22T05:30:00Z",
            "tasks": {
                task: {"ops_issue": {"number": number}}
                for task, number in [("LIVE-1", 8), ("DONE-1", 9), ("LIVE-2", 10)]
            },
        }

        def comment(comment_id, issue, login="authorized", body="/status", source_repo=repo):
            return {
                "id": comment_id,
                "issue_url": f"https://api.github.com/repos/{source_repo}/issues/{issue}",
                "user": {"login": login},
                "body": body,
            }

        comments = [
            [
                comment(11, 10),
                comment(12, 7),
                comment(13, 9),
                comment(14, 8),
                comment(15, 8, login="other"),
            ],
            [
                comment(16, 8, body=f"{github_bus.COMMENT_MARKER} /status"),
                comment(17, 8, source_repo="someone/else"),
                comment(18, 8, source_repo=repo.upper()),
                comment(19, 8),
            ],
        ]
        config = {"github_bus": {"reviewers": {"Claude": ["authorized"]}}}
        with (
            mock.patch.object(github_bus, "gh_json", return_value=comments) as gh_json,
            mock.patch.object(github_bus, "process_issue_command") as process,
            mock.patch.object(github_bus, "utc_now", return_value="2026-09-22T05:32:00Z"),
        ):
            self.assertTrue(github_bus.poll_issue_comments(config, bus_state, status, repo))

        gh_json.assert_called_once_with([
            "api", "--paginate", "--slurp",
            "repos/ajoe734/pantheon/issues/comments?per_page=100&since=2026-09-22T05:20:00Z",
        ])
        self.assertEqual(
            [
                (call.args[4], call.args[5]["id"], call.args[7], call.kwargs["processed_key"])
                for call in process.call_args_list
            ],
            [
                (8, "LIVE-1", "authorized", "issue:18"),
                (8, "LIVE-1", "authorized", "issue:19"),
                (10, "LIVE-2", "authorized", "issue:11"),
            ],
        )
        self.assertEqual(
            set(bus_state["processed_comment_ids"]),
            {"issue:11", "issue:14", "issue:15", "issue:16", "issue:18", "issue:19"},
        )
        self.assertEqual(bus_state["last_issue_comments_sync_at"], "2026-09-22T05:32:00Z")

    def test_failed_issue_comment_fetch_keeps_the_last_comment_watermark(self) -> None:
        repo = "ajoe734/pantheon"
        status = {"tasks": [{"id": "LIVE-1", "status": "blocked"}]}
        bus_state = {
            "last_sync_at": "2026-09-22T05:30:00Z",
            "tasks": {"LIVE-1": {"ops_issue": {"number": 8}}},
        }
        with mock.patch.object(
            github_bus, "gh_json", side_effect=github_bus.GitHubBusOffline("read timed out")
        ):
            with self.assertRaises(github_bus.GitHubBusOffline):
                github_bus.poll_issue_comments(self.config, bus_state, status, repo)

        bus_state["last_sync_at"] = "2026-09-22T06:00:00Z"
        self.assertEqual(github_bus.comment_poll_since(bus_state), "2026-09-22T05:20:00Z")

    def test_issue_comment_reply_failure_does_not_reapply_the_board_command(self) -> None:
        repo = "ajoe734/pantheon"
        status = {"tasks": [{"id": "LIVE-1", "status": "blocked"}]}
        bus_state = {
            "last_sync_at": "2026-09-22T05:30:00Z",
            "tasks": {"LIVE-1": {"ops_issue": {"number": 8}}},
        }
        comments = [[
            {
                "id": 10,
                "issue_url": f"https://api.github.com/repos/{repo}/issues/8",
                "user": {"login": "authorized"},
                "body": "/resume LIVE-1",
            },
        ]]
        config = {"github_bus": {"reviewers": {"Claude": ["authorized"]}}}
        with (
            mock.patch.object(github_bus, "gh_json", return_value=comments),
            mock.patch.object(github_bus, "apply_bus_command", return_value=(True, "resumed")) as apply,
            mock.patch.object(github_bus, "post_issue_comment",
                              side_effect=github_bus.GitHubBusOffline("reply timed out")) as reply,
        ):
            with self.assertRaises(github_bus.GitHubBusOffline):
                github_bus.poll_issue_comments(config, bus_state, status, repo)
            self.assertFalse(github_bus.poll_issue_comments(config, bus_state, status, repo))

        apply.assert_called_once()
        reply.assert_called_once()
        self.assertEqual(bus_state["processed_comment_ids"], ["issue:10"])

    def test_the_first_sync_reads_every_comment(self) -> None:
        status = {"tasks": [{"id": "BLOCKED-001", "status": "blocked"}]}
        bus_state = {"processed_comment_ids": [], "tasks": {"BLOCKED-001": {"ops_issue": {"number": 8}}}}
        with mock.patch.object(github_bus, "gh_json", return_value=[]) as gh_json:
            github_bus.poll_issue_comments(self.config, bus_state, status, "ajoe734/pantheon")

        self.assertEqual([call.args[0][1] for call in gh_json.call_args_list],
                         ["repos/ajoe734/pantheon/issues/8/comments?per_page=100"])

    def test_poll_issue_comments_skips_done_tasks(self) -> None:
        status = {
            "tasks": [
                {"id": "DONE-001", "status": "done"},
                {"id": "BLOCKED-001", "status": "blocked"},
            ]
        }
        bus_state = {
            "processed_comment_ids": [],
            "tasks": {"DONE-001": {"ops_issue": {"number": 7}}, "BLOCKED-001": {"ops_issue": {"number": 8}}},
        }
        with mock.patch.object(github_bus, "gh_json", return_value=[]) as gh_json:
            github_bus.poll_issue_comments(self.config, bus_state, status, "ajoe734/pantheon")

        self.assertEqual([call.args[0][1] for call in gh_json.call_args_list],
                         ["repos/ajoe734/pantheon/issues/8/comments?per_page=100"])

    def test_run_ai_status_uses_in_process_task_board_gateway(self) -> None:
        result = mock.Mock(ok=True, error="")
        with mock.patch.object(
            github_bus, "run_task_board_command", return_value=result
        ) as gateway:
            github_bus.run_ai_status(
                self.config,
                "reconcile-candidate",
                "LIN-001",
                "Reconciled",
                actor="Supervisor",
                extra_env={"CANDIDATE_HEAD_SHA": "abc123"},
            )

        gateway.assert_called_once_with(
            self.config,
            "reconcile-candidate",
            ["LIN-001", "Reconciled"],
            environ={"AI_NAME": "Supervisor", "CANDIDATE_HEAD_SHA": "abc123"},
        )

    def test_upsert_review_pr_creates_core_pr_before_optional_metadata(self) -> None:
        config = {
            "github_bus": {
                "default_branch": "dev",
                "auto_request_reviewers": True,
                "reviewers": {"Claude": ["ajoe734"]},
                "labels": {"review": ["pantheon-bus", "pantheon-review"]},
                "templates": {"review_pr": "tools/development-orchestrator/templates/github_review_pr.md"},
            }
        }
        bus_state = {"tasks": {}}
        status = {
            "agents": [{"name": "Codex", "branch": "feature/lin-001"}],
            "tasks": [],
        }
        task = {
            "id": "LIN-001",
            "title": "Lineage task",
            "summary_zh": "review me",
            "status": "review",
            "owner": "Codex",
            "reviewer": "Claude",
            "depends_on": [],
            "artifacts": ["foo.md"],
            "next": "ready for review",
            "candidate_sha": "a" * 40,
            "candidate_branch": "feature/lin-001",
        }

        with (
            mock.patch.object(github_bus, "branch_exists", return_value=True),
            mock.patch.object(github_bus, "branch_has_diff", return_value=True),
            mock.patch.object(github_bus, "find_existing_pr", return_value=None),
            mock.patch.object(github_bus, "build_template_body", return_value="body\n"),
            mock.patch.object(
                github_bus,
                "run_gh",
                return_value=subprocess.CompletedProcess(
                    ["gh"],
                    0,
                    "https://github.com/ajoe734/pantheon/pull/12\n",
                    "",
                ),
            ) as run_gh,
            mock.patch.object(github_bus, "write_activity_log"),
            mock.patch.object(
                github_bus, "candidate_pr_observation",
                return_value={
                    "isDraft": True, "state": "OPEN", "baseRefName": "dev",
                    "headRefOid": task["candidate_sha"], "headRefName": "feature/lin-001",
                },
            ),
        ):
            changed = github_bus.upsert_review_pr(config, bus_state, status, "ajoe734/pantheon", task)

        self.assertTrue(changed)
        self.assertEqual(run_gh.call_count, 2)
        args = run_gh.call_args_list[0].args[0]
        self.assertNotIn("--label", args)
        self.assertNotIn("--add-label", args)
        self.assertNotIn("--reviewer", args)
        self.assertIn("--draft", args)
        metadata_args = run_gh.call_args_list[1].args[0]
        self.assertIn("--add-label", metadata_args)
        self.assertIn("--add-reviewer", metadata_args)
        self.assertTrue(bus_state["tasks"]["LIN-001"]["pr_is_draft"])

        # After same-SHA approval, the next outbound sync promotes draft -> ready.
        approved_task = {
            **task, "status": "integrating", "reviewed_sha": task["candidate_sha"],
            "pr_url": "https://github.com/ajoe734/pantheon/pull/12", "candidate_generation": "gen-1",
            "candidate_review_handoff": {
                "owner": "Codex", "reviewer": "Claude", "candidate_sha": task["candidate_sha"],
                "candidate_branch": task["candidate_branch"], "candidate_generation": "gen-1",
            },
        }
        with (
            mock.patch.object(github_bus, "branch_exists", return_value=True),
            mock.patch.object(github_bus, "branch_has_diff", return_value=True),
            mock.patch.object(github_bus, "build_template_body", return_value="body\n"),
            mock.patch.object(github_bus, "run_gh") as approved_gh,
            mock.patch.object(github_bus, "write_activity_log"),
            mock.patch.object(
                github_bus, "candidate_pr_observation",
                return_value={
                    "isDraft": True, "state": "OPEN", "baseRefName": "dev",
                    "headRefOid": task["candidate_sha"], "headRefName": "feature/lin-001",
                    "number": 12, "url": approved_task["pr_url"],
                },
            ),
        ):
            promoted = github_bus.upsert_review_pr(
                config, bus_state, status, "ajoe734/pantheon", approved_task
            )
        self.assertTrue(promoted)
        self.assertEqual(approved_gh.call_args_list[-1].args[0][:3], ["pr", "ready", "12"])
        self.assertFalse(bus_state["tasks"]["LIN-001"]["pr_is_draft"])

    def test_find_existing_pr_uses_exact_head_and_base(self) -> None:
        with mock.patch.object(github_bus, "gh_json", return_value=[]) as gh_json:
            found = github_bus.find_existing_pr(
                "ajoe734/pantheon", "feature/lin-001", "dev"
            )

        self.assertIsNone(found)
        args = gh_json.call_args.args[0]
        self.assertEqual(args[args.index("--head") + 1], "feature/lin-001")
        self.assertEqual(args[args.index("--base") + 1], "dev")
        self.assertNotIn("--search", args)

    def test_upsert_review_pr_adopts_existing_branch_pr_with_any_title(self) -> None:
        config = {
            "github_bus": {
                "default_branch": "dev",
                "auto_request_reviewers": False,
                "templates": {
                    "review_pr": "tools/development-orchestrator/templates/github_review_pr.md"
                },
            }
        }
        task = {
            "id": "LIN-001",
            "title": "Lineage task",
            "status": "integrating",
            "owner": "Codex",
            "reviewer": "Claude",
            "candidate_sha": "abc123",
            "candidate_branch": "feature/lin-001",
        }
        bus_state = {"tasks": {}}
        with (
            mock.patch.object(github_bus, "branch_has_diff", return_value=True),
            mock.patch.object(github_bus, "build_template_body", return_value="body\n"),
            mock.patch.object(
                github_bus,
                "find_existing_pr",
                return_value={
                    "number": 1393,
                    "url": "https://github.com/ajoe734/pantheon/pull/1393",
                    "title": "Release candidate",
                    "headRefOid": "abc123",
                },
            ) as find_existing,
            mock.patch.object(github_bus, "run_gh") as run_gh,
            mock.patch.object(
                github_bus, "candidate_pr_observation",
                return_value={
                    "isDraft": False, "state": "OPEN", "baseRefName": "dev",
                    "headRefOid": "abc123", "headRefName": "feature/lin-001",
                },
            ),
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.upsert_review_pr(
                config, bus_state, {"tasks": [task]}, "ajoe734/pantheon", task
            )

        self.assertTrue(changed)
        find_existing.assert_called_once_with(
            "ajoe734/pantheon", "feature/lin-001", "dev"
        )
        self.assertEqual(bus_state["tasks"]["LIN-001"]["review_pr"]["number"], 1393)
        self.assertEqual(run_gh.call_count, 1)

    def test_upsert_review_pr_refuses_to_edit_a_freshly_found_pr_that_fails_its_pre_edit_check(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 10): `find_existing_pr`'s `pr
        list` read is taken at an earlier moment than any mutating write
        this function makes. Previously the only check before the first
        `pr edit`/`--add-reviewer` write to a freshly-found (cold search,
        not yet cached) PR was `headRefOid == candidate_sha` -- a PR that
        had since moved to a different branch, closed, or whose draft
        status this function could not even determine the type of still
        got edited before any mismatch was noticed. A fresh `pr view` must
        confirm identity, OPEN state, and a real draft boolean BEFORE the
        first write, not after."""
        config = {
            "github_bus": {
                "default_branch": "dev",
                "auto_request_reviewers": False,
                "templates": {
                    "review_pr": "tools/development-orchestrator/templates/github_review_pr.md"
                },
            }
        }
        task = {
            "id": "LIN-001",
            "title": "Lineage task",
            "status": "integrating",
            "owner": "Codex",
            "reviewer": "Claude",
            "candidate_sha": "abc123",
            "candidate_branch": "feature/lin-001",
        }
        found = {
            "number": 1393,
            "url": "https://github.com/ajoe734/pantheon/pull/1393",
            "title": "Release candidate",
            "headRefOid": "abc123",
        }
        for bad_live in (
            {"headRefOid": "abc123", "headRefName": "feature/lin-001", "state": "CLOSED", "isDraft": False},
            {"headRefOid": "abc123", "headRefName": "someone-elses-branch", "state": "OPEN", "isDraft": False},
            {"headRefOid": "9" * 6, "headRefName": "feature/lin-001", "state": "OPEN", "isDraft": False},
            {"headRefOid": "abc123", "headRefName": "feature/lin-001", "state": "OPEN", "isDraft": "false"},
        ):
            with self.subTest(bad_live=bad_live):
                bus_state = {"tasks": {}}
                with (
                    mock.patch.object(github_bus, "branch_has_diff", return_value=True),
                    mock.patch.object(github_bus, "build_template_body", return_value="body\n"),
                    mock.patch.object(github_bus, "find_existing_pr", return_value=found),
                    mock.patch.object(github_bus, "run_gh") as run_gh,
                    mock.patch.object(github_bus, "candidate_pr_observation", return_value=bad_live),
                    mock.patch.object(github_bus, "write_activity_log"),
                ):
                    changed = github_bus.upsert_review_pr(
                        config, bus_state, {"tasks": [task]}, "ajoe734/pantheon", task
                    )

                self.assertFalse(changed)
                run_gh.assert_not_called()
                self.assertIsNone(bus_state["tasks"].get("LIN-001", {}).get("review_pr"))

    def test_optional_pr_metadata_failure_does_not_fail_lifecycle(self) -> None:
        config = {
            "github_bus": {
                "auto_request_reviewers": False,
            }
        }
        with (
            mock.patch.object(
                github_bus, "run_gh", side_effect=github_bus.GitHubBusError("label missing")
            ),
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            github_bus.sync_optional_pr_metadata(
                config,
                "ajoe734/pantheon",
                {"id": "LIN-001"},
                12,
                ["pantheon-bus"],
            )

        write_activity_log.assert_called_once()

    def test_upsert_ops_issue_creates_core_issue_before_optional_labels(self) -> None:
        config = {
            "github_bus": {
                "labels": {"ops": ["pantheon-bus", "pantheon-blocked"]},
                "templates": {
                    "ops_issue": "tools/development-orchestrator/templates/github_ops_issue.md"
                },
            }
        }
        bus_state = {"tasks": {}}
        task = {
            "id": "LIN-001",
            "title": "Blocked lineage task",
            "status": "blocked",
            "owner": "Codex",
            "reviewer": "Claude",
        }

        def run_gh(args: list[str]) -> subprocess.CompletedProcess[str]:
            if args[:2] == ["issue", "create"]:
                return subprocess.CompletedProcess(
                    ["gh"],
                    0,
                    "https://github.com/ajoe734/pantheon/issues/44\n",
                    "",
                )
            raise github_bus.GitHubBusError("label missing")

        with (
            mock.patch.object(github_bus, "find_existing_issue", return_value=None),
            mock.patch.object(github_bus, "build_template_body", return_value="body\n"),
            mock.patch.object(github_bus, "run_gh", side_effect=run_gh) as run_gh_mock,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            changed = github_bus.upsert_ops_issue(
                config,
                bus_state,
                "ajoe734/pantheon",
                task,
                "blocked",
                "details",
            )

        self.assertTrue(changed)
        self.assertEqual(run_gh_mock.call_count, 2)
        create_args = run_gh_mock.call_args_list[0].args[0]
        self.assertNotIn("--label", create_args)
        self.assertNotIn("--add-label", create_args)
        metadata_args = run_gh_mock.call_args_list[1].args[0]
        self.assertIn("--add-label", metadata_args)
        self.assertEqual(bus_state["tasks"]["LIN-001"]["ops_issue"]["number"], 44)
        self.assertEqual(
            [call.args[1]["type"] for call in write_activity_log.call_args_list],
            ["github_ops_issue_metadata_failed", "github_ops_issue_synced"],
        )

    def test_upsert_review_pr_skips_support_only_task(self) -> None:
        task = {
            "id": "LIN-001-SIDECAR-REVIEW",
            "title": "Support review",
            "status": "review",
            "candidate_sha": "not_applicable",
        }
        with (
            mock.patch.object(github_bus, "run_gh") as run_gh,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.upsert_review_pr(
                self.config,
                self.bus_state,
                {"tasks": [task]},
                "ajoe734/pantheon",
                task,
            )

        self.assertTrue(changed)
        run_gh.assert_not_called()
        self.assertEqual(self.bus_state["tasks"][task["id"]]["review_pr"]["state"], "skipped_no_candidate")

    def test_sync_outbound_opens_pr_after_fast_review_reaches_integrating(self) -> None:
        task = {
            "id": "LIN-001",
            "status": "integrating",
            "candidate_sha": "abc123",
            "candidate_branch": "feature/lin-001",
        }
        status = {"tasks": [task], "blockers": []}

        with mock.patch.object(github_bus, "upsert_review_pr", return_value=True) as upsert:
            changed = github_bus.sync_outbound(
                self.config,
                self.bus_state,
                status,
                {},
                "ajoe734/pantheon",
            )

        self.assertTrue(changed)
        upsert.assert_called_once_with(
            self.config,
            self.bus_state,
            status,
            "ajoe734/pantheon",
            task,
            unverified_candidates=None,
        )

    def test_candidate_ci_status_requires_all_checks_to_complete(self) -> None:
        running, _ = github_bus.candidate_ci_status(
            {
                "state": "OPEN",
                "mergeStateStatus": "CLEAN",
                "statusCheckRollup": [{"status": "IN_PROGRESS", "conclusion": None}],
            }
        )
        failed, _ = github_bus.candidate_ci_status(
            {
                "state": "OPEN",
                "mergeStateStatus": "CLEAN",
                "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "FAILURE"}],
            }
        )
        successful, _ = github_bus.candidate_ci_status(
            {
                "state": "OPEN",
                "mergeStateStatus": "CLEAN",
                "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
            }
        )

        self.assertEqual(running, "running")
        self.assertEqual(failed, "failure")
        self.assertEqual(successful, "success")

    def test_candidate_ci_status_ignores_a_cancelled_run_superseded_by_a_rerun(self) -> None:
        # A concurrency-group rerun cancels the older run for the same job
        # name but GitHub keeps both entries in statusCheckRollup. Only the
        # most recently started entry per name should decide the outcome.
        status, _ = github_bus.candidate_ci_status(
            {
                "state": "OPEN",
                "mergeStateStatus": "CLEAN",
                "statusCheckRollup": [
                    {
                        "workflowName": "CI",
                        "name": "Smoke acceptance",
                        "status": "COMPLETED",
                        "conclusion": "CANCELLED",
                        "startedAt": "2026-08-23T05:19:49Z",
                    },
                    {
                        "workflowName": "CI",
                        "name": "Smoke acceptance",
                        "status": "COMPLETED",
                        "conclusion": "SUCCESS",
                        "startedAt": "2026-08-23T05:20:16Z",
                    },
                ],
            }
        )

        self.assertEqual(status, "success")

    def test_candidate_ci_status_still_fails_when_the_latest_run_failed(self) -> None:
        status, _ = github_bus.candidate_ci_status(
            {
                "state": "OPEN",
                "mergeStateStatus": "CLEAN",
                "statusCheckRollup": [
                    {
                        "workflowName": "CI",
                        "name": "unit",
                        "status": "COMPLETED",
                        "conclusion": "SUCCESS",
                        "startedAt": "2026-08-23T05:19:49Z",
                    },
                    {
                        "workflowName": "CI",
                        "name": "unit",
                        "status": "COMPLETED",
                        "conclusion": "FAILURE",
                        "startedAt": "2026-08-23T05:20:16Z",
                    },
                ],
            }
        )

        self.assertEqual(status, "failure")

    def test_candidate_ci_status_does_not_trust_a_malformed_rollup_entry_as_success(self) -> None:
        """DEV-FIX-1992273A4B060926 F1: `gh` exited 0 with a rollup entry
        that is not a check dict (e.g. `null`). `latest_check_runs` silently
        drops non-dict entries, which previously left no checks at all and
        reported a false "success" -- this must stay unresolved ("running")
        instead of voting green on data that was never actually read."""
        observation = {
            "state": "OPEN",
            "mergeStateStatus": "CLEAN",
            "statusCheckRollup": [None],
        }
        status, _ = github_bus.candidate_ci_status(observation)
        self.assertEqual(status, "running")
        self.assertTrue(observation.get("workflowRunLookupFailed"))

    def test_candidate_ci_status_does_not_trust_a_non_list_rollup_as_queued(self) -> None:
        """DEV-FIX-1992273A4B060926 F1-2: `statusCheckRollup` is present but
        is some other JSON type entirely (e.g. an object) rather than an
        array. `data.get("statusCheckRollup") or []` only normalizes an
        absent/empty field, so this non-empty dict previously survived
        straight through the old `not isinstance(checks, list) or not
        checks` early return into a plain "queued" -- indistinguishable
        from a genuinely still-queued PR, with no diagnostic and no
        `unverified_candidates` mark. It must be isolated the same way as
        any other malformed rollup shape instead."""
        observation = {
            "state": "OPEN",
            "mergeStateStatus": "CLEAN",
            "statusCheckRollup": {"bad": 1},
        }
        status, _ = github_bus.candidate_ci_status(observation)
        self.assertEqual(status, "running")
        self.assertTrue(observation.get("workflowRunLookupFailed"))

    def test_candidate_ci_status_treats_an_absent_or_empty_rollup_as_queued(self) -> None:
        """A legitimately absent or empty rollup (no checks have reported
        yet) must still resolve to "queued" with no flag set -- the new
        shared malformed-rollup predicate must not treat `None`/`[]` as
        malformed (DEV-FIX-1992273A4B060926 F1-2)."""
        for rollup in (None, []):
            with self.subTest(rollup=rollup):
                observation = {
                    "state": "OPEN", "mergeStateStatus": "CLEAN", "statusCheckRollup": rollup,
                }
                status, _ = github_bus.candidate_ci_status(observation)
                self.assertEqual(status, "queued")
                self.assertFalse(observation.get("workflowRunLookupFailed"))

    def test_candidate_ci_status_does_not_trust_an_object_shaped_conclusion_as_success(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 5): the rollup entry here is a
        dict, so the non-dict-entry guard above does not fire, but its
        `conclusion` is itself an object. `str({"invalid": 1} or "").upper()`
        stringifies to a non-empty, non-matching value that previously read
        as a completed, non-failing check -- a false "success" on data that
        was never actually a resolvable conclusion."""
        status, _ = github_bus.candidate_ci_status(
            {
                "state": "OPEN",
                "mergeStateStatus": "CLEAN",
                "statusCheckRollup": [{"status": "COMPLETED", "conclusion": {"invalid": 1}}],
            }
        )
        self.assertEqual(status, "running")

    def test_candidate_ci_status_does_not_crash_on_an_unhashable_check_name(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 16): a rollup entry's `name`
        can also be some other JSON type (e.g. `{}` or `[]`). Building the
        draft-checkpoint name set before validating this raised a bare
        `TypeError: unhashable type` -- unlike `GitHubBusError`, that
        exception escaped every per-candidate isolation point in
        `reconcile_candidate_lifecycle`/`request_candidate_auto_merge` and
        was caught only by `sync_github_bus`'s top-level handler, which
        treated this single candidate's malformed field as a global
        outage and backed off every other candidate for the rest of the
        cycle."""
        for name in ({}, []):
            with self.subTest(name=name):
                status, _ = github_bus.candidate_ci_status(
                    {
                        "state": "OPEN",
                        "mergeStateStatus": "CLEAN",
                        "statusCheckRollup": [
                            {"name": name, "status": "COMPLETED", "conclusion": "SUCCESS"},
                        ],
                    }
                )
                self.assertEqual(status, "running")

    def test_candidate_ci_status_treats_null_state_as_unresolved_not_closed(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 5): `gh pr view --json state`
        only ever returns OPEN/CLOSED/MERGED. A malformed read with `state`
        missing/null previously fell through the `!= "OPEN"` check straight
        into "closed" -- the caller writes that through run_ai_status as a
        revert-to-in_progress-and-drop-review-tracking signal, so one bad
        read permanently stopped the candidate from ever being checked
        again. A genuinely CLOSED PR must still map to "closed"."""
        null_state, _ = github_bus.candidate_ci_status({"state": None, "mergeStateStatus": "CLEAN"})
        missing_state, _ = github_bus.candidate_ci_status({"mergeStateStatus": "CLEAN"})
        other_state, _ = github_bus.candidate_ci_status({"state": "DRAFT", "mergeStateStatus": "CLEAN"})
        genuinely_closed, _ = github_bus.candidate_ci_status({"state": "CLOSED"})

        self.assertEqual(null_state, "running")
        self.assertEqual(missing_state, "running")
        self.assertEqual(other_state, "running")
        self.assertEqual(genuinely_closed, "closed")

    def test_candidate_ci_status_does_not_treat_an_unrecognized_conclusion_as_success(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 6): a completed check whose
        `conclusion` is a real but non-passing GitHub value (`STALE`: the
        run was evaluated against a commit that is no longer this PR's
        head) -- or any other string this module does not recognize as
        either a pass or a failure -- is not evidence of success. The prior
        logic only asked "is this a known failure?" and defaulted every
        other completed, non-empty conclusion to success, which voted this
        check green and let request_candidate_auto_merge request a real
        merge on an unresolved/foreign-head check."""
        stale, _ = github_bus.candidate_ci_status(
            {
                "state": "OPEN",
                "mergeStateStatus": "CLEAN",
                "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "STALE", "detailsUrl": "https://ci.example.invalid/1"}],
            }
        )
        unknown, _ = github_bus.candidate_ci_status(
            {
                "state": "OPEN",
                "mergeStateStatus": "CLEAN",
                "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SOME_FUTURE_VALUE"}],
            }
        )
        still_success, _ = github_bus.candidate_ci_status(
            {
                "state": "OPEN",
                "mergeStateStatus": "CLEAN",
                "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
            }
        )
        self.assertEqual(stale, "running")
        self.assertEqual(unknown, "running")
        self.assertEqual(still_success, "success")

    def test_reconcile_isolates_a_merged_prs_malformed_oid_without_a_transaction(self) -> None:
        """DEV-FIX-1992273A4B060926 F1-1: the companion fix to
        `test_reconcile_does_not_record_a_merge_sha_from_an_open_prs_speculative_merge_preview`
        below, but for a PR already reporting `state: MERGED` with a
        malformed oid (rather than a still-`OPEN` PR's speculative
        preview). An earlier round only closed the `merge_sha` half of this
        gap by downgrading `ci_status` to "running" in place and still
        writing that through the ordinary transaction -- with no
        diagnostic and no `unverified_candidates` mark, so a later,
        unrelated read of the same candidate this same cycle's second
        reconciliation pass (or the auto-merge gate's own re-read) that
        happened to come back clean could still report "success" and
        request a merge as if this malformed read had never happened. This
        round isolates it exactly like any other single-candidate read
        failure instead: no transaction at all this round, a recorded
        diagnostic, and the candidate marked unverified for the rest of
        this sync cycle. See
        `test_historic_merge_only_writes_new_ci_or_reviewed_merge_evidence`
        for the companion case where `mergeCommit.oid` *is* a well-formed
        40-hex oid and the candidate still resolves through to `done`."""
        task = {
            "id": "MERGED-INVALID-OID-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/merged-invalid-oid-001",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/501",
        }
        observation = {
            "url": task["pr_url"],
            "state": "MERGED",
            "headRefName": task["candidate_branch"],
            "headRefOid": task["candidate_sha"],
            "mergeStateStatus": "MERGED",
            "mergeCommit": {"oid": "invalid"},
            "statusCheckRollup": [],
        }
        unverified_candidates: set[str] = set()
        with (
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=observation),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            changed = github_bus.reconcile_candidate_lifecycle(
                self.config, {"tasks": {}}, {"tasks": [task]}, "ajoe734/pantheon",
                unverified_candidates=unverified_candidates,
            )
        self.assertFalse(changed)
        run_ai_status.assert_not_called()
        self.assertIn("MERGED-INVALID-OID-001", unverified_candidates)
        self.assertEqual(
            write_activity_log.call_args.args[1]["type"],
            "github_candidate_workflow_run_lookup_failed",
        )

    def test_reconcile_does_not_record_a_merge_sha_from_an_open_prs_speculative_merge_preview(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 6): GitHub can report a
        `mergeCommit` preview oid on a PR that is still `OPEN` (not yet
        actually merged). Writing that oid straight through as `merge_sha`
        let `command_reconcile_candidate` record the task `done` with a
        fabricated merge SHA before any real merge happened. Only a
        genuinely `MERGED` PR with a well-formed 40-hex oid is merge
        evidence."""
        task = {
            "id": "SPECULATIVE-MERGE-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/speculative-merge-001",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/501",
        }
        observation = {
            "url": task["pr_url"],
            "state": "OPEN",
            "headRefName": task["candidate_branch"],
            "headRefOid": task["candidate_sha"],
            "mergeStateStatus": "CLEAN",
            "mergeCommit": {"oid": "invalid"},
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
        }
        with (
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=observation),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
        ):
            changed = github_bus.reconcile_candidate_lifecycle(
                self.config, {"tasks": {}}, {"tasks": [task]}, "ajoe734/pantheon"
            )

        self.assertTrue(changed)
        run_ai_status.assert_called_once()
        self.assertEqual(run_ai_status.call_args.kwargs["extra_env"]["MERGE_SHA"], "")

    def test_reconcile_isolates_a_same_sha_pr_on_the_wrong_branch(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 6): a PR observation can share
        the candidate's exact head SHA while being on a different branch
        than the task's own `candidate_branch` (e.g. a bound PR's branch
        was renamed on GitHub, or a stale lookup resolved to the wrong PR).
        That is not a confirmed match for this candidate -- committing
        `CANDIDATE_BRANCH` from this observation would silently overwrite
        the task's branch record with an unverified value, and a second
        candidate in the same round must still be reconciled normally."""
        wrong_branch_task = {
            "id": "WRONG-BRANCH-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/wrong-branch-001",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/501",
        }
        healthy_task = {
            "id": "OK-002",
            "status": "integrating",
            "candidate_sha": "b" * 40,
            "candidate_branch": "codex/ok-002",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/502",
        }
        wrong_branch_observation = {
            "url": wrong_branch_task["pr_url"],
            "state": "OPEN",
            # An arbitrary externally-sourced value (DEV-FIX-1992273A4B060926
            # F3, round 7): the mismatch log below must never echo this back
            # verbatim.
            "headRefName": "test@example.invalid",
            "headRefOid": wrong_branch_task["candidate_sha"],
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
        }
        healthy_observation = {
            "url": healthy_task["pr_url"],
            "state": "OPEN",
            "headRefName": healthy_task["candidate_branch"],
            "headRefOid": healthy_task["candidate_sha"],
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
        }

        def observation_side_effect(repo: str, number: int):
            return wrong_branch_observation if number == 501 else healthy_observation

        with (
            mock.patch.object(github_bus, "candidate_pr_observation", side_effect=observation_side_effect),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            changed = github_bus.reconcile_candidate_lifecycle(
                self.config, {"tasks": {}}, {"tasks": [wrong_branch_task, healthy_task]}, "ajoe734/pantheon"
            )

        self.assertTrue(changed)
        run_ai_status.assert_called_once()
        self.assertEqual(run_ai_status.call_args.args[2], "OK-002")
        mismatch_logs = [
            call for call in write_activity_log.call_args_list
            if call.args[1]["type"] == "github_candidate_branch_mismatch"
        ]
        self.assertEqual(len(mismatch_logs), 1)
        self.assertEqual(mismatch_logs[0].args[1]["task_id"], "WRONG-BRANCH-001")
        self.assertNotIn("@", mismatch_logs[0].args[1]["message"])
        self.assertNotIn("example.invalid", mismatch_logs[0].args[1]["message"])

    def test_reconcile_discards_an_unbound_wrong_branch_cache_so_the_next_round_can_research(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 8): an unbound (no `pr_url`)
        candidate's cached `review_pr` points at a PR that this round's
        observation proves is on the wrong branch. Because the cache's own
        `branch` field was written from the task's own `candidate_branch`
        (not the PR's real `headRefName`), `cached_pr_matches_candidate`
        would otherwise keep treating it as a self-consistent hit forever,
        repeating the same wrong PR every future round instead of falling
        back to a fresh branch search. A task with an officially bound
        `pr_url` keeps its binding as-is, covered separately by
        `test_reconcile_isolates_a_same_sha_pr_on_the_wrong_branch` above."""
        task = {
            "id": "UNBOUND-WRONG-BRANCH-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/unbound-wrong-branch-001",
        }
        bus_state = {
            "tasks": {
                "UNBOUND-WRONG-BRANCH-001": {
                    "review_pr": {
                        "number": 77, "branch": "codex/unbound-wrong-branch-001", "head_sha": "a" * 40,
                    },
                },
            },
        }
        observation = {
            "url": "https://github.com/ajoe734/pantheon/pull/77",
            "state": "OPEN",
            "headRefName": "codex/other",
            "headRefOid": task["candidate_sha"],
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
        }
        with (
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=observation),
            mock.patch.object(github_bus, "run_ai_status"),
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.reconcile_candidate_lifecycle(
                self.config, bus_state, {"tasks": [task]}, "ajoe734/pantheon"
            )
        self.assertFalse(changed)
        self.assertNotIn("review_pr", bus_state["tasks"]["UNBOUND-WRONG-BRANCH-001"])

    def test_reconcile_discards_an_unbound_head_mismatch_cache_so_a_later_pass_can_research(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 9): same reasoning as the wrong-
        branch case above, but the observation's `headRefOid` itself no
        longer matches `candidate_sha` (the PR also reports a different
        branch). The existing head-mismatch handling only logs and
        `continue`s without evicting the cache -- for an unbound candidate,
        that previously left the wrong/stale PR number self-consistent to
        `cached_pr_matches_candidate` forever (it stores this task's own
        branch/sha, not GitHub's), repeating the same wrong read every
        future round instead of falling back to a fresh branch search. A
        later reconciliation pass (same cycle or a later one), once the
        cache is gone, must be able to resolve the real PR again."""
        task = {
            "id": "UNBOUND-HEAD-MISMATCH-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/unbound-head-mismatch-001",
        }
        bus_state = {
            "tasks": {
                "UNBOUND-HEAD-MISMATCH-001": {
                    "review_pr": {
                        "number": 77, "branch": "codex/unbound-head-mismatch-001", "head_sha": "a" * 40,
                    },
                },
            },
        }
        stale_observation = {
            "url": "https://github.com/ajoe734/pantheon/pull/77",
            "state": "OPEN",
            "headRefName": "codex/other",
            "headRefOid": "9" * 40,
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
        }
        with (
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=stale_observation),
            mock.patch.object(github_bus, "run_ai_status"),
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.reconcile_candidate_lifecycle(
                self.config, bus_state, {"tasks": [task]}, "ajoe734/pantheon"
            )
        self.assertTrue(changed, "the mismatch is still logged the first time it is observed")
        self.assertNotIn("review_pr", bus_state["tasks"]["UNBOUND-HEAD-MISMATCH-001"])

        # A later pass (the cache is gone) resolves the real PR via a fresh
        # branch search instead of repeating the same wrong #77 read.
        correct_pr = {
            "number": 1,
            "url": "https://github.com/ajoe734/pantheon/pull/1",
            "headRefName": task["candidate_branch"],
            "headRefOid": task["candidate_sha"],
            "state": "OPEN",
        }
        correct_observation = {
            "url": correct_pr["url"],
            "state": "OPEN",
            "headRefName": task["candidate_branch"],
            "headRefOid": task["candidate_sha"],
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
        }
        with (
            mock.patch.object(github_bus, "find_existing_pr", return_value=correct_pr) as find_existing,
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=correct_observation),
            mock.patch.object(github_bus, "run_ai_status"),
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.reconcile_candidate_lifecycle(
                self.config, bus_state, {"tasks": [task]}, "ajoe734/pantheon"
            )
        find_existing.assert_called_once()
        self.assertEqual(bus_state["tasks"]["UNBOUND-HEAD-MISMATCH-001"]["review_pr"]["number"], 1)

    def test_reconcile_lets_a_rejected_native_transaction_propagate_instead_of_isolating_it(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 7): round 6 wrapped this call in
        a `try`/`except GitHubBusError` that isolated the failure like an
        ordinary per-candidate read error and moved on to the next candidate.
        But every read-side mismatch this function can detect (wrong branch,
        wrong SHA, unverified PR identity) is already isolated earlier,
        before this call is ever reached -- so a `GitHubBusError` surfacing
        from the transaction itself is not a per-candidate read problem. It
        is the native board transaction failing to commit a write this
        function believed was valid, and it must propagate uncaught so the
        caller's top-level stop-and-backoff applies, with no retry or merge
        for any candidate this round -- not be swallowed, logged, and left to
        request the next candidate's transaction as if nothing happened."""
        rejected_task = {
            "id": "REJECTED-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/rejected-001",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/501",
        }
        healthy_task = {
            "id": "OK-002",
            "status": "integrating",
            "candidate_sha": "b" * 40,
            "candidate_branch": "codex/ok-002",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/502",
        }
        rejected_observation = {
            "url": rejected_task["pr_url"],
            "state": "OPEN",
            "headRefName": rejected_task["candidate_branch"],
            "headRefOid": rejected_task["candidate_sha"],
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
        }
        healthy_observation = {
            "url": healthy_task["pr_url"],
            "state": "OPEN",
            "headRefName": healthy_task["candidate_branch"],
            "headRefOid": healthy_task["candidate_sha"],
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS"}],
        }

        def observation_side_effect(repo: str, number: int):
            return rejected_observation if number == 501 else healthy_observation

        def run_ai_status_side_effect(config, command, target, message, *, actor=None, extra_env=None):
            if target == "REJECTED-001":
                raise github_bus.GitHubBusError("board rejected the write")

        with (
            mock.patch.object(github_bus, "candidate_pr_observation", side_effect=observation_side_effect),
            mock.patch.object(github_bus, "run_ai_status", side_effect=run_ai_status_side_effect) as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            with self.assertRaises(github_bus.GitHubBusError):
                github_bus.reconcile_candidate_lifecycle(
                    self.config, {"tasks": {}}, {"tasks": [rejected_task, healthy_task]}, "ajoe734/pantheon"
                )

        # The round aborted on the first candidate: the healthy second
        # candidate's transaction was never attempted, and nothing about
        # the rejection was logged as an isolated, continue-past-it defer.
        self.assertEqual([call.args[2] for call in run_ai_status.call_args_list], ["REJECTED-001"])
        self.assertEqual(
            [call for call in write_activity_log.call_args_list
             if call.args[1]["type"] == "github_candidate_reconcile_rejected"],
            [],
        )

    def test_reconcile_skips_an_unchanged_same_sha_observation(self) -> None:
        task = {
            "id": "LIN-001",
            "status": "integrating",
            "candidate_sha": "abc123",
            "candidate_branch": "feature/lin-001",
            "ci_sha": "abc123",
            "ci_status": "success",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/12",
            "ci_run_url": "https://github.com/ajoe734/pantheon/actions/runs/99",
            "merge_sha": "",
        }
        bus_state = {"tasks": {"LIN-001": {"review_pr": {"number": 12}}}}
        observation = {
            "url": task["pr_url"],
            "state": "OPEN",
            "headRefName": task["candidate_branch"],
            "headRefOid": task["candidate_sha"],
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [
                {
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "detailsUrl": task["ci_run_url"],
                }
            ],
        }
        with (
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=observation),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
        ):
            changed = github_bus.reconcile_candidate_lifecycle(
                self.config, bus_state, {"tasks": [task]}, "ajoe734/pantheon"
            )

        self.assertFalse(changed)
        run_ai_status.assert_not_called()

    def test_reconcile_isolates_one_candidates_bad_pr_data_and_still_syncs_the_rest(self) -> None:
        """DEV-FIX-1992273A4B060926: a single malformed PR observation must not
        abort reconciliation for every other review/integrating candidate."""
        failing_task = {
            "id": "FAIL-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/fail-001",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/501",
        }
        # No pr_url: exercises the unbound branch-search path alongside the
        # isolated failure, per the acceptance scenario.
        healthy_task = {
            "id": "OK-002",
            "status": "integrating",
            "candidate_sha": "b" * 40,
            "candidate_branch": "codex/ok-002",
            "pr_url": "",
        }
        bus_state = {"tasks": {}}
        found_pr = {
            "number": 502,
            "url": "https://github.com/ajoe734/pantheon/pull/502",
            "headRefName": "codex/ok-002",
            "headRefOid": "b" * 40,
            "state": "OPEN",
        }
        healthy_observation = {
            "url": "https://github.com/ajoe734/pantheon/pull/502",
            "state": "OPEN",
            "headRefName": "codex/ok-002",
            "headRefOid": "b" * 40,
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [
                {
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "detailsUrl": "https://github.com/ajoe734/pantheon/actions/runs/77",
                }
            ],
        }

        def observation_side_effect(repo: str, number: int):
            if number == 501:
                raise github_bus.GitHubBusError("GitHub did not return PR #501 metadata")
            self.assertEqual(number, 502)
            return healthy_observation

        with (
            mock.patch.object(github_bus, "find_existing_pr", return_value=found_pr),
            mock.patch.object(github_bus, "candidate_pr_observation", side_effect=observation_side_effect),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            changed = github_bus.reconcile_candidate_lifecycle(
                self.config, bus_state, {"tasks": [failing_task, healthy_task]}, "ajoe734/pantheon"
            )

        self.assertTrue(changed)
        run_ai_status.assert_called_once()
        self.assertEqual(run_ai_status.call_args.args[2], "OK-002")
        deferred_logs = [
            call for call in write_activity_log.call_args_list
            if call.args[1]["type"] == "github_candidate_sync_deferred"
        ]
        self.assertEqual(len(deferred_logs), 1)
        self.assertEqual(deferred_logs[0].args[1]["task_id"], "FAIL-001")
        # DEV-FIX-1992273A4B060926 F3: only a safe classification is logged,
        # never the raw `gh` text (which can carry account/email detail).
        self.assertEqual(deferred_logs[0].args[1]["message"], "Cannot verify candidate PR: malformed_response")

    def test_reconcile_repeated_isolated_failure_does_not_duplicate_transactions(self) -> None:
        """Three consecutive sync rounds: the broken candidate keeps failing
        the same way and the healthy candidate is reconciled exactly once,
        never retried or re-transacted once it is already up to date."""
        failing_task = {
            "id": "FAIL-001",
            "status": "review",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/fail-001",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/501",
        }
        healthy_task = {
            "id": "OK-002",
            "status": "review",
            "candidate_sha": "b" * 40,
            "candidate_branch": "codex/ok-002",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/502",
            "ci_sha": "b" * 40,
            "ci_status": "success",
            "ci_run_url": "https://github.com/ajoe734/pantheon/actions/runs/77",
        }
        healthy_observation = {
            "url": "https://github.com/ajoe734/pantheon/pull/502",
            "state": "OPEN",
            "headRefName": "codex/ok-002",
            "headRefOid": "b" * 40,
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [
                {
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "detailsUrl": "https://github.com/ajoe734/pantheon/actions/runs/77",
                }
            ],
        }

        def observation_side_effect(repo: str, number: int):
            if number == 501:
                raise github_bus.GitHubBusError("GitHub did not return PR #501 metadata")
            return healthy_observation

        bus_state = {"tasks": {}}
        with (
            mock.patch.object(github_bus, "candidate_pr_observation", side_effect=observation_side_effect),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            for _ in range(3):
                github_bus.reconcile_candidate_lifecycle(
                    self.config, bus_state, {"tasks": [failing_task, healthy_task]}, "ajoe734/pantheon"
                )

        # The healthy candidate was already fully observed on round one; its
        # unchanged, already-recorded observation must not re-fire a transaction.
        run_ai_status.assert_not_called()
        deferred_logs = [
            call for call in write_activity_log.call_args_list
            if call.args[1]["type"] == "github_candidate_sync_deferred"
        ]
        self.assertEqual(len(deferred_logs), 3)
        self.assertTrue(all(call.args[1]["task_id"] == "FAIL-001" for call in deferred_logs))

    def test_reconcile_still_raises_global_offline_instead_of_isolating_it(self) -> None:
        """Connectivity/global outages are not a single-candidate concern and
        must keep aborting the round so the caller applies offline backoff."""
        offline_task = {
            "id": "OFFLINE-001",
            "status": "review",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/offline-001",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/501",
        }
        unreached_task = {
            "id": "UNREACHED-002",
            "status": "review",
            "candidate_sha": "b" * 40,
            "candidate_branch": "codex/unreached-002",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/502",
        }
        with (
            mock.patch.object(
                github_bus, "candidate_pr_observation",
                side_effect=github_bus.GitHubBusOffline("GitHub CLI timed out"),
            ),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
        ):
            with self.assertRaises(github_bus.GitHubBusOffline):
                github_bus.reconcile_candidate_lifecycle(
                    self.config, {"tasks": {}}, {"tasks": [offline_task, unreached_task]}, "ajoe734/pantheon"
                )

        run_ai_status.assert_not_called()

    def test_auto_merge_isolates_a_single_candidates_pr_lookup_failure(self) -> None:
        failing_task = {
            "id": "FAIL-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/fail-001",
            "reviewed_sha": "a" * 40,
            "ci_sha": "a" * 40,
            "ci_status": "success",
        }
        healthy_task = {
            "id": "OK-002",
            "status": "integrating",
            "candidate_sha": "b" * 40,
            "candidate_branch": "codex/ok-002",
            "reviewed_sha": "b" * 40,
            "ci_sha": "b" * 40,
            "ci_status": "success",
        }
        config = {"github_bus": {"auto_merge": {"enabled": True}}}
        bus_state = {
            "tasks": {
                "OK-002": {
                    "review_pr": {"number": 12, "branch": "codex/ok-002", "head_sha": "b" * 40},
                }
            }
        }

        original_candidate_pr_for_task = github_bus.candidate_pr_for_task

        def candidate_pr_side_effect(cfg, state, repo, task):
            if task["id"] == "FAIL-001":
                raise github_bus.GitHubBusError("GitHub did not return search results")
            return original_candidate_pr_for_task(cfg, state, repo, task)

        with (
            mock.patch.object(github_bus, "candidate_pr_for_task", side_effect=candidate_pr_side_effect),
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=_merge_ready_observation("b" * 40, "codex/ok-002")),
            mock.patch.object(github_bus, "run_gh") as run_gh,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            changed = github_bus.request_candidate_auto_merge(
                config, bus_state, {"tasks": [failing_task, healthy_task]}, "ajoe734/pantheon"
            )

        self.assertTrue(changed)
        run_gh.assert_called_once_with(["pr", "merge", "12", "--repo", "ajoe734/pantheon", "--auto", "--squash"])
        deferred_logs = [
            call for call in write_activity_log.call_args_list
            if call.args[1]["type"] == "candidate_auto_merge_deferred"
        ]
        self.assertEqual(len(deferred_logs), 1)
        self.assertEqual(deferred_logs[0].args[1]["task_id"], "FAIL-001")

    def test_auto_merge_refuses_a_same_sha_pr_on_a_different_branch(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 6): the pre-merge re-check only
        compared `headRefOid`. A PR that happens to share the reviewed
        candidate's exact head SHA but lives on a different branch than
        the task's own `candidate_branch` is not the reviewed candidate --
        requesting a merge for it, or recording its oid as
        `auto_merge_candidate_sha`, would act on the wrong PR entirely."""
        task = {
            "id": "WRONG-BRANCH-MERGE-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/wrong-branch-merge-001",
            "reviewed_sha": "a" * 40,
            "ci_sha": "a" * 40,
            "ci_status": "success",
        }
        config = {"github_bus": {"auto_merge": {"enabled": True}}}
        bus_state = {
            "tasks": {
                "WRONG-BRANCH-MERGE-001": {
                    "review_pr": {
                        "number": 12, "branch": "codex/wrong-branch-merge-001", "head_sha": "a" * 40,
                    },
                }
            }
        }
        observation = {
            "headRefOid": "a" * 40,
            "headRefName": "someone-elses-branch",
            "state": "OPEN",
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "https://ci.example.invalid/1"}],
        }
        with (
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=observation),
            mock.patch.object(github_bus, "run_gh") as run_gh,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            changed = github_bus.request_candidate_auto_merge(
                config, bus_state, {"tasks": [task]}, "ajoe734/pantheon"
            )

        self.assertFalse(changed)
        run_gh.assert_not_called()
        self.assertNotIn("auto_merge_candidate_sha", bus_state["tasks"]["WRONG-BRANCH-MERGE-001"])
        deferred_logs = [
            call for call in write_activity_log.call_args_list
            if call.args[1]["type"] == "candidate_auto_merge_deferred"
        ]
        self.assertEqual(len(deferred_logs), 1)
        self.assertEqual(deferred_logs[0].args[1]["task_id"], "WRONG-BRANCH-MERGE-001")

    def test_auto_merge_treats_a_missing_headrefname_key_as_a_branch_mismatch(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 7): round 6 exempted the branch
        check when `headRefName` was simply absent from the observation,
        reasoning a real GitHub read always reports it. But an OPEN PR
        observation missing a key it was explicitly requested with is
        itself a malformed/foreign read, not evidence of "no opinion" --
        that exemption let such a read skip the branch check entirely and
        still request a merge."""
        task = {
            "id": "MISSING-BRANCH-KEY-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/missing-branch-key-001",
            "reviewed_sha": "a" * 40,
            "ci_sha": "a" * 40,
            "ci_status": "success",
        }
        config = {"github_bus": {"auto_merge": {"enabled": True}}}
        bus_state = {
            "tasks": {
                "MISSING-BRANCH-KEY-001": {
                    "review_pr": {
                        "number": 12, "branch": "codex/missing-branch-key-001", "head_sha": "a" * 40,
                    },
                }
            }
        }
        observation = {
            "headRefOid": "a" * 40,
            "state": "OPEN",
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "https://ci.example.invalid/1"}],
        }
        with (
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=observation),
            mock.patch.object(github_bus, "run_gh") as run_gh,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.request_candidate_auto_merge(
                config, bus_state, {"tasks": [task]}, "ajoe734/pantheon"
            )
        self.assertFalse(changed)
        run_gh.assert_not_called()
        self.assertNotIn("auto_merge_candidate_sha", bus_state["tasks"]["MISSING-BRANCH-KEY-001"])

    def test_auto_merge_refuses_to_request_another_merge_for_a_pr_that_is_already_merged(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 7): a PR observation reporting
        `state: MERGED` with a malformed `mergeCommit.oid` previously still
        passed the head/branch/live-CI checks and requested another merge,
        recording `auto_merge_candidate_sha` for evidence this function
        never actually verified. Only a still-OPEN PR is eligible for a new
        merge request; an already-MERGED/CLOSED PR must go through
        `reconcile_candidate_lifecycle`'s own strict checks instead."""
        task = {
            "id": "ALREADY-MERGED-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/already-merged-001",
            "reviewed_sha": "a" * 40,
            "ci_sha": "a" * 40,
            "ci_status": "success",
        }
        config = {"github_bus": {"auto_merge": {"enabled": True}}}
        bus_state = {
            "tasks": {
                "ALREADY-MERGED-001": {
                    "review_pr": {
                        "number": 12, "branch": "codex/already-merged-001", "head_sha": "a" * 40,
                    },
                }
            }
        }
        observation = {
            "headRefOid": "a" * 40,
            "headRefName": "codex/already-merged-001",
            "state": "MERGED",
            "mergeStateStatus": "MERGED",
            "mergeCommit": {"oid": "invalid"},
            "statusCheckRollup": [{"status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "https://ci.example.invalid/1"}],
        }
        with (
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=observation),
            mock.patch.object(github_bus, "run_gh") as run_gh,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.request_candidate_auto_merge(
                config, bus_state, {"tasks": [task]}, "ajoe734/pantheon"
            )
        self.assertFalse(changed)
        run_gh.assert_not_called()
        self.assertNotIn("auto_merge_candidate_sha", bus_state["tasks"]["ALREADY-MERGED-001"])

    def test_auto_merge_still_raises_global_offline_instead_of_isolating_it(self) -> None:
        task = {
            "id": "OFFLINE-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/offline-001",
            "reviewed_sha": "a" * 40,
            "ci_sha": "a" * 40,
            "ci_status": "success",
        }
        config = {"github_bus": {"auto_merge": {"enabled": True}}}
        with mock.patch.object(
            github_bus, "candidate_pr_for_task",
            side_effect=github_bus.GitHubBusOffline("GitHub CLI timed out"),
        ):
            with self.assertRaises(github_bus.GitHubBusOffline):
                github_bus.request_candidate_auto_merge(
                    config, {"tasks": {}}, {"tasks": [task]}, "ajoe734/pantheon"
                )

    def test_poll_pr_reviews_isolates_a_single_candidates_fetch_failure(self) -> None:
        status = {
            "tasks": [
                {"id": "FAIL-001", "status": "review", "candidate_sha": "a" * 40},
                {
                    "id": "OK-002",
                    "status": "review",
                    "owner": "Codex",
                    "reviewer": "Claude",
                    "candidate_sha": "b" * 40,
                    "candidate_branch": "codex/ok-002",
                    "next": "ready for review",
                },
            ]
        }
        bus_state = {
            "processed_review_ids": [],
            "tasks": {
                "FAIL-001": {"review_pr": {"number": 501}},
                "OK-002": {"review_pr": {"number": 502}},
            },
        }

        def gh_json_side_effect(args):
            if "501" in args[1]:
                raise github_bus.GitHubBusError("HTTP 502 while fetching PR reviews")
            return [
                {
                    "id": 999,
                    "state": "APPROVED",
                    "body": "",
                    "user": {"login": "ajoe734"},
                    "commit_id": "b" * 40,
                }
            ]

        with (
            mock.patch.object(github_bus, "gh_json", side_effect=gh_json_side_effect),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            changed = github_bus.poll_pr_reviews(self.config, bus_state, status, "ajoe734/pantheon")

        self.assertTrue(changed)
        run_ai_status.assert_called_once()
        self.assertEqual(run_ai_status.call_args.args[2], "OK-002")
        deferred_logs = [
            call for call in write_activity_log.call_args_list
            if call.args[1]["type"] == "github_pr_reviews_sync_deferred"
        ]
        self.assertEqual(len(deferred_logs), 1)
        self.assertEqual(deferred_logs[0].args[1]["task_id"], "FAIL-001")

    def test_poll_pr_reviews_marks_fetch_failure_unverified_for_this_cycle(self) -> None:
        """DEV-FIX-1992273A4B060926 F1: a PR whose reviews could not be
        fetched this cycle is not confirmed clean either -- the later
        auto-merge pass must not trust this round's cached board fields for
        it, even though reconciliation itself never failed."""
        status = {
            "tasks": [
                {"id": "FAIL-001", "status": "review", "candidate_sha": "a" * 40},
                {
                    "id": "OK-002", "status": "review", "owner": "Codex", "reviewer": "Claude",
                    "candidate_sha": "b" * 40, "candidate_branch": "codex/ok-002", "next": "ready for review",
                },
            ]
        }
        bus_state = {
            "processed_review_ids": [],
            "tasks": {"FAIL-001": {"review_pr": {"number": 501}}, "OK-002": {"review_pr": {"number": 502}}},
        }

        def gh_json_side_effect(args):
            if "501" in args[1]:
                raise github_bus.GitHubBusError("gh: Not Found (HTTP 404)")
            return []

        unverified: set[str] = set()
        with (
            mock.patch.object(github_bus, "gh_json", side_effect=gh_json_side_effect),
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            github_bus.poll_pr_reviews(
                self.config, bus_state, status, "ajoe734/pantheon", unverified_candidates=unverified,
            )

        self.assertEqual(unverified, {"FAIL-001"})

    def test_poll_pr_reviews_skips_a_task_already_unverified_this_cycle(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 9): an earlier reconciliation
        pass this same sync cycle already could not confirm this task's PR
        identity (e.g. `pr view` was malformed, or the cached number no
        longer matched GitHub's observed branch/head) and added it to
        `unverified_candidates`. The board's cached `review_pr` number is
        exactly the value that pass just failed to confirm -- querying its
        reviews and acting on them here trusted that same unconfirmed
        identity a second time in the same round, including reopening the
        task and clearing its candidate/signoff on a review for a PR this
        cycle never actually verified belongs to it."""
        t1 = {
            "id": "T1", "status": "integrating", "owner": "Claude", "reviewer": "Codex",
            "candidate_sha": "a" * 40, "reviewed_sha": "a" * 40,
        }
        status = {"tasks": [t1]}
        bus_state = {"tasks": {"T1": {"review_pr": {"number": 77}}}, "processed_review_ids": []}
        with (
            mock.patch.object(github_bus, "gh_json") as gh_json,
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            unverified = {"T1"}
            changed = github_bus.poll_pr_reviews(
                self.config, bus_state, status, "ajoe734/pantheon", unverified_candidates=unverified,
            )
        self.assertFalse(changed)
        gh_json.assert_not_called()
        run_ai_status.assert_not_called()
        self.assertEqual(t1["status"], "integrating", "the existing signoff/state must be preserved")
        self.assertEqual(unverified, {"T1"})
        self.assertEqual(bus_state["processed_review_ids"], [])

    def test_poll_pr_reviews_still_raises_global_offline_instead_of_isolating_it(self) -> None:
        status = {"tasks": [{"id": "OFFLINE-001", "status": "review", "candidate_sha": "a" * 40}]}
        bus_state = {"tasks": {"OFFLINE-001": {"review_pr": {"number": 501}}}}
        with mock.patch.object(
            github_bus, "gh_json", side_effect=github_bus.GitHubBusOffline("GitHub CLI timed out"),
        ):
            with self.assertRaises(github_bus.GitHubBusOffline):
                github_bus.poll_pr_reviews(self.config, bus_state, status, "ajoe734/pantheon")

    def test_auto_merge_never_acts_on_a_task_unverified_this_cycle(self) -> None:
        """DEV-FIX-1992273A4B060926 F1: a candidate whose GitHub read was
        isolated earlier in this same sync cycle (recorded via
        `unverified_candidates`) must not have its possibly-stale
        `ci_sha`/`ci_status` green light trusted for a merge request this
        round, even though those board fields still say "success" from a
        prior round's real reconciliation."""
        task = {
            "id": "FAIL-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/fail-001",
            "reviewed_sha": "a" * 40,
            "ci_sha": "a" * 40,
            "ci_status": "success",
        }
        config = {"github_bus": {"auto_merge": {"enabled": True}}}
        with (
            mock.patch.object(github_bus, "candidate_pr_for_task") as candidate_pr_for_task,
            mock.patch.object(github_bus, "run_gh") as run_gh,
        ):
            changed = github_bus.request_candidate_auto_merge(
                config, {"tasks": {}}, {"tasks": [task]}, "ajoe734/pantheon",
                unverified_candidates={"FAIL-001"},
            )
        self.assertFalse(changed)
        candidate_pr_for_task.assert_not_called()
        run_gh.assert_not_called()

    def test_auto_merge_still_acts_on_other_tasks_when_one_is_unverified(self) -> None:
        """The isolation set only fences the specific unverified task; a
        different, freshly-reconfirmed candidate in the same round must
        still be eligible for auto-merge."""
        unverified_task = {
            "id": "FAIL-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/fail-001",
            "reviewed_sha": "a" * 40,
            "ci_sha": "a" * 40,
            "ci_status": "success",
        }
        healthy_task = {
            "id": "OK-002",
            "status": "integrating",
            "candidate_sha": "b" * 40,
            "candidate_branch": "codex/ok-002",
            "reviewed_sha": "b" * 40,
            "ci_sha": "b" * 40,
            "ci_status": "success",
        }
        config = {"github_bus": {"auto_merge": {"enabled": True}}}
        bus_state = {"tasks": {"OK-002": {"review_pr": {"number": 12, "branch": "codex/ok-002", "head_sha": "b" * 40}}}}
        with (
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=_merge_ready_observation("b" * 40, "codex/ok-002")),
            mock.patch.object(github_bus, "integrates_cleanly_with_dev", return_value=(True, "ok")),
            mock.patch.object(github_bus, "run_gh") as run_gh,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.request_candidate_auto_merge(
                config, bus_state, {"tasks": [unverified_task, healthy_task]}, "ajoe734/pantheon",
                unverified_candidates={"FAIL-001"},
            )
        self.assertTrue(changed)
        run_gh.assert_called_once_with(["pr", "merge", "12", "--repo", "ajoe734/pantheon", "--auto", "--squash"])

    def test_auto_merge_refuses_a_live_ci_regression_despite_cached_success(self) -> None:
        """DEV-FIX-1992273A4B060926 F1: the board's cached `ci_status` can be
        stale -- it may have been written by an earlier reconciliation pass
        this same cycle, before CI finished re-running on the same head and
        came back failing. The pre-merge head re-check must also re-verify
        CI, not only that the PR has not moved, and the failed card must
        neither be merged nor have `auto_merge_candidate_sha` recorded."""
        task = {
            "id": "OK-002", "status": "integrating",
            "candidate_sha": "b" * 40, "candidate_branch": "codex/ok-002",
            "reviewed_sha": "b" * 40, "ci_sha": "b" * 40, "ci_status": "success",
        }
        config = {"github_bus": {"auto_merge": {"enabled": True}}}
        bus_state = {"tasks": {"OK-002": {"review_pr": {"number": 12, "branch": "codex/ok-002", "head_sha": "b" * 40}}}}
        regressed = {
            **_merge_ready_observation("b" * 40, "codex/ok-002"),
            "statusCheckRollup": [
                {"status": "COMPLETED", "conclusion": "FAILURE", "detailsUrl": "https://ci.example.invalid/1"}
            ],
        }
        with (
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=regressed),
            mock.patch.object(github_bus, "integrates_cleanly_with_dev") as integrates,
            mock.patch.object(github_bus, "run_gh") as run_gh,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            changed = github_bus.request_candidate_auto_merge(
                config, bus_state, {"tasks": [task]}, "ajoe734/pantheon",
            )
        self.assertFalse(changed)
        integrates.assert_not_called()
        run_gh.assert_not_called()
        self.assertNotIn("auto_merge_candidate_sha", bus_state["tasks"]["OK-002"])
        deferred_logs = [
            call for call in write_activity_log.call_args_list
            if call.args[1]["type"] == "candidate_auto_merge_deferred"
        ]
        self.assertEqual(len(deferred_logs), 1)
        self.assertEqual(deferred_logs[0].args[1]["task_id"], "OK-002")

    def test_auto_merge_refuses_to_request_a_merge_unless_draft_status_is_confirmed_false(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 10): this function never
        checked `isDraft` at all before requesting `pr merge --auto
        --squash` -- a bound PR observed as still a draft (even after a
        failed `pr ready` elsewhere this cycle), or whose draft status
        this function could not determine the type of, still got a merge
        request and had `auto_merge_candidate_sha` recorded as if
        merge-readiness had actually been confirmed."""
        task = {
            "id": "OK-002", "status": "integrating",
            "candidate_sha": "b" * 40, "candidate_branch": "codex/ok-002",
            "reviewed_sha": "b" * 40, "ci_sha": "b" * 40, "ci_status": "success",
        }
        config = {"github_bus": {"auto_merge": {"enabled": True}}}
        for bad_draft in (True, "false", None):
            with self.subTest(bad_draft=bad_draft):
                bus_state = {"tasks": {"OK-002": {"review_pr": {"number": 12, "branch": "codex/ok-002", "head_sha": "b" * 40}}}}
                observation = {
                    **_merge_ready_observation("b" * 40, "codex/ok-002"),
                    "isDraft": bad_draft,
                }
                with (
                    mock.patch.object(github_bus, "candidate_pr_observation", return_value=observation),
                    mock.patch.object(github_bus, "integrates_cleanly_with_dev") as integrates,
                    mock.patch.object(github_bus, "run_gh") as run_gh,
                    mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
                ):
                    changed = github_bus.request_candidate_auto_merge(
                        config, bus_state, {"tasks": [task]}, "ajoe734/pantheon",
                    )
                self.assertFalse(changed)
                integrates.assert_not_called()
                run_gh.assert_not_called()
                self.assertNotIn("auto_merge_candidate_sha", bus_state["tasks"]["OK-002"])
                deferred_logs = [
                    call for call in write_activity_log.call_args_list
                    if call.args[1]["type"] == "candidate_auto_merge_deferred"
                ]
                self.assertEqual(len(deferred_logs), 1)

    def test_sync_github_bus_carries_isolated_failures_from_reconcile_into_auto_merge(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 end-to-end: the real `sync_github_bus`
        entry point must thread the same `unverified_candidates` set through
        both reconciliation passes and into auto-merge, not just the unit
        under direct test."""
        task = {
            "id": "FAIL-001",
            "status": "integrating",
            "candidate_sha": "a" * 40,
            "candidate_branch": "codex/fail-001",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/501",
            "reviewed_sha": "a" * 40,
            "ci_sha": "a" * 40,
            "ci_status": "success",
        }
        config = {
            "github_bus": {
                "enabled": True,
                "repo": "ajoe734/pantheon",
                "poll_interval_seconds": 0,
                "auto_merge": {"enabled": True},
            }
        }
        with (
            mock.patch.object(github_bus, "load_status", return_value={"tasks": [task]}),
            mock.patch.object(github_bus, "load_bus_state", return_value={"tasks": {}}),
            mock.patch.object(github_bus, "save_bus_state"),
            mock.patch.object(github_bus, "sync_outbound", return_value=False),
            mock.patch.object(
                github_bus, "candidate_pr_observation",
                side_effect=github_bus.GitHubBusError("GitHub did not return PR #501 metadata"),
            ),
            mock.patch.object(github_bus, "poll_pr_reviews", return_value=False),
            mock.patch.object(github_bus, "poll_issue_comments", return_value=False),
            mock.patch.object(github_bus, "wake_progress_on_ci", return_value=False),
            mock.patch.object(github_bus, "run_gh") as run_gh,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            github_bus.sync_github_bus(config, {})
        run_gh.assert_not_called()

    def test_run_gh_treats_auth_and_rate_limit_failures_as_global_offline(self) -> None:
        """DEV-FIX-1992273A4B060926 F2: auth and rate-limit errors are global
        outages, not evidence about one candidate's PR -- they must raise
        GitHubBusOffline so the caller backs off every candidate, not just
        the one being read when `gh` happened to report it."""
        cases = (
            "gh: Bad credentials (HTTP 401)",
            "gh: API rate limit exceeded for user ID 12345. (HTTP 403)",
            "gh: Too Many Requests (HTTP 429)",
            # Round 2: these are the real `gh` CLI wordings reported for
            # auth and secondary-rate-limit failures, which did not match
            # the original three phrasings above.
            "gh: Requires authentication (HTTP 401)",
            "gh: You have exceeded a secondary rate limit. (HTTP 403)",
            "gh: You have exceeded a secondary rate limit. (HTTP 429)",
            # Round 3: these carry neither of the phrasings above, only the
            # HTTP status code itself (or a rate-limit phrase different from
            # "rate limit exceeded"/"exceeded a secondary rate limit") --
            # proving detection is by status code and rate-limit/abuse
            # signal, not another hand-picked full phrase.
            "gh: HTTP 401: Unauthorized",
            "gh: HTTP 429",
            "gh: You have exceeded a rate limit. (HTTP 403)",
        )
        for stderr in cases:
            with self.subTest(stderr=stderr):
                with mock.patch.object(
                    github_bus, "run_gh_process",
                    return_value=subprocess.CompletedProcess(["gh"], 1, "", stderr),
                ):
                    with self.assertRaises(github_bus.GitHubBusOffline):
                        github_bus.run_gh(["pr", "view", "1"])

    def test_run_gh_still_isolates_an_ordinary_not_found_as_a_single_candidate_error(self) -> None:
        """A plain, single-resource failure (no auth/rate-limit signal) must
        remain a `GitHubBusError`, not escalate to the global offline path."""
        with mock.patch.object(
            github_bus, "run_gh_process",
            return_value=subprocess.CompletedProcess(["gh"], 1, "", "gh: Not Found (HTTP 404)"),
        ):
            with self.assertRaises(github_bus.GitHubBusError) as ctx:
                github_bus.run_gh(["pr", "view", "1"])
        self.assertNotIsInstance(ctx.exception, github_bus.GitHubBusOffline)

    def test_run_gh_status_403_without_a_rate_limit_signal_is_still_single_candidate(self) -> None:
        """DEV-FIX-1992273A4B060926 F2: unlike 401/429, a bare 403 (an
        ordinary single-resource permission denial) must not escalate to the
        global offline path just because its status code is 403 -- only a
        403 carrying a rate-limit/abuse-detection signal is global."""
        with mock.patch.object(
            github_bus, "run_gh_process",
            return_value=subprocess.CompletedProcess(["gh"], 1, "", "gh: Forbidden (HTTP 403)"),
        ):
            with self.assertRaises(github_bus.GitHubBusError) as ctx:
                github_bus.run_gh(["pr", "view", "1"])
        self.assertNotIsInstance(ctx.exception, github_bus.GitHubBusOffline)

    def test_run_gh_exit_code_4_is_global_offline_regardless_of_wording(self) -> None:
        """DEV-FIX-1992273A4B060926 F2 (round 6): `gh`'s own exit-code
        contract (`gh help exit-codes`) reserves 4 unconditionally for "the
        command requires authentication" -- this is an identity failure
        for every candidate's read this round, not just the one being
        attempted, regardless of what wording that particular `gh` version
        put in stderr. The round-5 marker/status-code list only matched
        specific phrasings and missed this one entirely."""
        with mock.patch.object(
            github_bus, "run_gh_process",
            return_value=subprocess.CompletedProcess(
                ["gh"], 4, "", "To get started with GitHub CLI, please run: gh auth login",
            ),
        ):
            with self.assertRaises(github_bus.GitHubBusOffline):
                github_bus.run_gh(["pr", "view", "1"])

    def test_run_gh_missing_binary_is_global_offline_not_a_single_candidate_error(self) -> None:
        """DEV-FIX-1992273A4B060926 F2 (round 6): `gh` not being installed
        fails every candidate's read the same way, not just the one being
        attempted right now -- it must reach the offline backoff like any
        other global condition, not be isolated as this one candidate's
        bad read while every other candidate in the round is still treated
        as reachable."""
        with mock.patch.object(github_bus, "command_exists", return_value=False):
            with self.assertRaises(github_bus.GitHubBusOffline):
                github_bus.run_gh(["pr", "view", "1"])
            with self.assertRaises(github_bus.GitHubBusError) as ctx:
                github_bus.run_gh(["pr", "view", "1"], allow_offline=False)
            self.assertNotIsInstance(ctx.exception, github_bus.GitHubBusOffline)

    def test_reconcile_still_isolates_a_single_candidate_under_global_failure_classification(self) -> None:
        """A single-candidate GitHubBusError (not a global 401/403/429) keeps
        isolating as before; this pins the F2 fix to the classification in
        `run_gh`, not a broadening of what `reconcile_candidate_lifecycle`
        itself isolates."""
        failing_task = {
            "id": "FAIL-001", "status": "integrating",
            "candidate_sha": "a" * 40, "candidate_branch": "codex/fail-001",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/501",
        }
        with (
            mock.patch.object(
                github_bus, "candidate_pr_observation",
                side_effect=github_bus.GitHubBusError("gh: Not Found (HTTP 404)"),
            ),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.reconcile_candidate_lifecycle(
                self.config, {"tasks": {}}, {"tasks": [failing_task]}, "ajoe734/pantheon"
            )
        self.assertFalse(changed)
        run_ai_status.assert_not_called()

    def test_actions_run_lookup_offline_is_not_swallowed_as_missing_provenance(self) -> None:
        """DEV-FIX-1992273A4B060926 F2: the Actions run-metadata lookup
        inside `candidate_pr_observation` must propagate a global outage
        instead of silently degrading it to `workflowRunLookupFailed`,
        which previously isolated what was actually a connectivity failure."""
        observation = {
            "url": "https://github.com/ajoe734/pantheon/pull/501",
            "state": "OPEN",
            "headRefName": "codex/fail-001",
            "headRefOid": "a" * 40,
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [
                {"status": "COMPLETED", "conclusion": "SUCCESS",
                 "detailsUrl": "https://github.com/ajoe734/pantheon/actions/runs/77"}
            ],
        }

        def gh_json_side_effect(args):
            if args[:2] == ["pr", "view"]:
                return observation
            raise github_bus.GitHubBusOffline("GitHub CLI timed out")

        with mock.patch.object(github_bus, "gh_json", side_effect=gh_json_side_effect):
            with self.assertRaises(github_bus.GitHubBusOffline):
                github_bus.candidate_pr_observation("ajoe734/pantheon", 501)

    def test_candidate_pr_observation_rejects_a_url_for_a_different_pr(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 7): `gh pr view <number>`
        returning a `url` that does not name the exact PR just requested
        (e.g. a malformed/foreign response reporting some other PR's url)
        must not be trusted as this PR's metadata. Trusting it previously
        let a later caller rewrite the task's bound `pr_url` to point at a
        PR number different from the one it actually observed, and keep
        reading/merging that wrong PR for every later round."""
        observation = {
            "url": "https://github.com/ajoe734/pantheon/pull/99",
            "state": "OPEN",
            "headRefName": "codex/fail-001",
            "headRefOid": "a" * 40,
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [],
        }
        with mock.patch.object(github_bus, "gh_json", return_value=observation):
            with self.assertRaises(github_bus.GitHubBusError):
                github_bus.candidate_pr_observation("ajoe734/pantheon", 1)

    def test_candidate_pr_observation_rejects_a_missing_or_invalid_url(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 8): a `url` that is missing,
        blank/whitespace-only, or the wrong JSON type (e.g. a list) used to
        collapse through `str(... or "").strip()` into an empty string, and
        the mismatch check below only fired when `url` was truthy -- so an
        invalid url silently skipped the check instead of being isolated
        exactly like a url naming the wrong PR. A single `pr view` call
        whose every other field (`headRefOid`/`headRefName`/`state`/
        `isDraft`) still reported an apparently-correct, unbound candidate
        then let `upsert_review_pr` send `pr edit`/`--add-reviewer`/
        `pr ready`/`pr merge` for a PR this function never actually
        confirmed the identity of."""
        base = {
            "state": "OPEN",
            "headRefName": "codex/fail-001",
            "headRefOid": "a" * 40,
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [],
        }
        for bad_url in (None, "", "   ", [], ["https://github.com/ajoe734/pantheon/pull/1"]):
            with self.subTest(bad_url=bad_url):
                observation = dict(base, url=bad_url)
                with mock.patch.object(github_bus, "gh_json", return_value=observation):
                    with self.assertRaises(github_bus.GitHubBusError):
                        github_bus.candidate_pr_observation("ajoe734/pantheon", 1)

    def test_candidate_pr_observation_flags_a_malformed_rollup_at_the_read_boundary(self) -> None:
        """DEV-FIX-1992273A4B060926 F1-2: a rollup this ill-shaped (e.g.
        GitHub returning an object instead of an array, or a list
        containing a bare `None`/a dict with a non-string `name`) is not
        "no checks yet". Previously only `candidate_ci_status` ever
        flagged this, which left any caller that reads `statusCheckRollup`
        itself unflagged -- `upsert_review_pr`'s bound-PR branch never
        inspects CI evidence at all, so it treated this exact read as a
        clean, fully-confirmed observation and still synced PR readiness
        from it with no diagnostic and no `unverified_candidates` mark.
        `workflowRunLookupFailed` must be set at the point this field is
        first read, not only at the point it is later classified."""
        base = {
            "url": "https://github.com/ajoe734/pantheon/pull/1",
            "state": "OPEN",
            "headRefName": "codex/fail-001",
            "headRefOid": "a" * 40,
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
        }
        for rollup in (
            {"bad": 1},
            [None],
            [{"name": {}, "status": "COMPLETED", "conclusion": "SUCCESS"}],
        ):
            with self.subTest(rollup=rollup):
                observation = dict(base, statusCheckRollup=rollup)
                with mock.patch.object(github_bus, "gh_json", return_value=observation):
                    data = github_bus.candidate_pr_observation("ajoe734/pantheon", 1)
                self.assertTrue(data.get("workflowRunLookupFailed"))

    def test_candidate_pr_observation_does_not_flag_an_absent_or_empty_rollup(self) -> None:
        """A legitimately absent or empty rollup (no checks have reported
        yet for this PR) must not be flagged -- only a rollup that is
        actually ill-shaped (DEV-FIX-1992273A4B060926 F1-2)."""
        base = {
            "url": "https://github.com/ajoe734/pantheon/pull/1",
            "state": "OPEN",
            "headRefName": "codex/fail-001",
            "headRefOid": "a" * 40,
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
        }
        for rollup in (None, []):
            with self.subTest(rollup=rollup):
                observation = dict(base, statusCheckRollup=rollup)
                with mock.patch.object(github_bus, "gh_json", return_value=observation):
                    data = github_bus.candidate_pr_observation("ajoe734/pantheon", 1)
                self.assertFalse(data.get("workflowRunLookupFailed"))

    def test_auto_merge_write_offline_is_not_swallowed(self) -> None:
        """DEV-FIX-1992273A4B060926 F2: an offline failure while requesting
        the merge itself must still reach the caller's backoff, not be
        logged and skipped like an ordinary single-candidate defer."""
        task = {
            "id": "OK-002", "status": "integrating",
            "candidate_sha": "b" * 40, "candidate_branch": "codex/ok-002",
            "reviewed_sha": "b" * 40, "ci_sha": "b" * 40, "ci_status": "success",
        }
        config = {"github_bus": {"auto_merge": {"enabled": True}}}
        bus_state = {"tasks": {"OK-002": {"review_pr": {"number": 12, "branch": "codex/ok-002", "head_sha": "b" * 40}}}}
        with (
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=_merge_ready_observation("b" * 40, "codex/ok-002")),
            mock.patch.object(github_bus, "integrates_cleanly_with_dev", return_value=(True, "ok")),
            mock.patch.object(github_bus, "run_gh", side_effect=github_bus.GitHubBusOffline("GitHub CLI timed out")),
        ):
            with self.assertRaises(github_bus.GitHubBusOffline):
                github_bus.request_candidate_auto_merge(
                    config, bus_state, {"tasks": [task]}, "ajoe734/pantheon"
                )

    def test_sync_optional_pr_metadata_offline_is_not_swallowed(self) -> None:
        """DEV-FIX-1992273A4B060926 F2: `sync_optional_pr_metadata`'s catch
        was a parent-class catch (`GitHubBusError`), which also matches
        `GitHubBusOffline`. A global outage while attaching labels/reviewers
        to an already-created PR must still reach the caller's backoff, not
        be logged and swallowed as this PR's own optional-metadata failure
        -- which previously let both this candidate and the next one in the
        same round proceed straight to auto-merge."""
        with (
            mock.patch.object(
                github_bus, "run_gh", side_effect=github_bus.GitHubBusOffline("gh: HTTP 401: Unauthorized"),
            ),
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            with self.assertRaises(github_bus.GitHubBusOffline):
                github_bus.sync_optional_pr_metadata(
                    self.config, "ajoe734/pantheon", {"id": "OK-002"}, 12, ["test-label"],
                )
        write_activity_log.assert_not_called()

    def test_sync_optional_pr_metadata_retry_offline_is_not_swallowed(self) -> None:
        """Same as above, but the offline failure surfaces on the retry
        call after `repair_missing_label` recreated a missing label."""
        with (
            mock.patch.object(
                github_bus, "run_gh",
                side_effect=[
                    github_bus.GitHubBusError("'test-label' not found"),
                    None,
                    github_bus.GitHubBusOffline("gh: HTTP 429"),
                ],
            ),
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            with self.assertRaises(github_bus.GitHubBusOffline):
                github_bus.sync_optional_pr_metadata(
                    self.config, "ajoe734/pantheon", {"id": "OK-002"}, 12, ["test-label"],
                )
        failed_logs = [
            call for call in write_activity_log.call_args_list
            if call.args[1]["type"] == "github_review_pr_metadata_failed"
        ]
        self.assertEqual(failed_logs, [])

    def test_repair_missing_label_offline_is_not_swallowed(self) -> None:
        """DEV-FIX-1992273A4B060926 F2: creating the missing label itself
        hitting a global outage must not be logged and dropped as an
        uncreatable label -- it must reach the caller's backoff."""
        with mock.patch.object(
            github_bus, "run_gh", side_effect=github_bus.GitHubBusOffline("gh: HTTP 429"),
        ):
            with self.assertRaises(github_bus.GitHubBusOffline):
                github_bus.repair_missing_label(
                    self.config, "ajoe734/pantheon", ["test-label"],
                    github_bus.GitHubBusError("'test-label' not found"),
                )

    def test_gh_json_truncated_response_is_a_single_candidate_error_not_an_uncaught_crash(self) -> None:
        """DEV-FIX-1992273A4B060926: a truncated/invalid JSON body with exit
        0 must isolate like any other malformed single-candidate read
        (`GitHubBusError`, classified `malformed_response`) -- a raw
        `json.JSONDecodeError` is not a `GitHubBusError` and previously
        escaped every per-candidate catch in this module, aborting the
        entire sync round including every later, otherwise-reachable
        candidate."""
        with mock.patch.object(
            github_bus, "run_gh_process",
            return_value=subprocess.CompletedProcess(["gh"], 0, '{"truncated', ""),
        ):
            with self.assertRaises(github_bus.GitHubBusError) as ctx:
                github_bus.gh_json(["pr", "view", "1"])
        self.assertNotIsInstance(ctx.exception, github_bus.GitHubBusOffline)
        self.assertEqual(github_bus.classify_candidate_read_error(ctx.exception), "malformed_response")

    def test_find_existing_pr_null_response_is_not_treated_as_no_pr(self) -> None:
        """DEV-FIX-1992273A4B060926 F1: `gh pr list` exiting 0 with `null`
        (not a JSON array) is a malformed read, not evidence the PR does not
        exist -- treating it as "no PR" previously sent the caller straight
        to `pr create`, risking a duplicate PR for a branch that already has
        one."""
        with mock.patch.object(github_bus, "gh_json", return_value=None):
            with self.assertRaises(github_bus.GitHubBusError) as ctx:
                github_bus.find_existing_pr("ajoe734/pantheon", "codex/ok-002", "dev")
        self.assertEqual(github_bus.classify_candidate_read_error(ctx.exception), "malformed_response")

    def test_find_existing_pr_invalid_number_is_rejected_not_cached(self) -> None:
        """DEV-FIX-1992273A4B060926 F1/F3 (round 5): the outer `gh pr list`
        result here is a well-formed JSON array (unlike the `null` case
        above), but its one row's `number` is a non-numeric string. A plain
        truthiness check let this through to a bare `int()` call downstream,
        which raises `ValueError` -- not a `GitHubBusError` -- escaping every
        per-candidate isolation site in this module. Rejecting it here, in
        `find_existing_pr` itself, keeps it out of `candidate_pr_for_task`'s
        board cache entirely."""
        with mock.patch.object(
            github_bus, "gh_json",
            return_value=[{
                "number": "reader@example.invalid",
                "headRefOid": "a" * 40,
                "url": "https://github.com/ajoe734/pantheon/pull/1",
                "state": "OPEN",
            }],
        ):
            with self.assertRaises(github_bus.GitHubBusError) as ctx:
                github_bus.find_existing_pr("ajoe734/pantheon", "codex/ok-002", "dev")
        self.assertNotIsInstance(ctx.exception, github_bus.GitHubBusOffline)
        self.assertNotIn("reader@example.invalid", str(ctx.exception))

    def test_find_existing_pr_digit_like_but_unparseable_number_is_rejected(self) -> None:
        """DEV-FIX-1992273A4B060926 F1/F3 (round 6): `str.isdigit()` returns
        `True` for some Unicode digit characters (e.g. the superscript
        `²`) that `int()` still cannot parse, raising the exact same
        escaping `ValueError` the round-5 fix for a plain non-numeric
        string was meant to prevent."""
        with mock.patch.object(
            github_bus, "gh_json",
            return_value=[{
                "number": "²",
                "headRefOid": "a" * 40,
                "url": "https://github.com/ajoe734/pantheon/pull/1",
                "state": "OPEN",
            }],
        ):
            with self.assertRaises(github_bus.GitHubBusError) as ctx:
                github_bus.find_existing_pr("ajoe734/pantheon", "codex/ok-002", "dev")
        self.assertNotIsInstance(ctx.exception, github_bus.GitHubBusOffline)

    def test_find_existing_pr_rejects_a_result_for_a_different_head_branch(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 8): `gh pr list --head
        <branch>` asks GitHub to filter by head branch; a returned row for
        a DIFFERENT branch (same head SHA, wrong `headRefName`) is not "no
        PR" and not a usable match either -- it is a malformed read.
        Returning it previously let the caller cache the task's own branch
        name alongside this wrong PR's number, which then looked
        self-consistent to `cached_pr_matches_candidate` forever."""
        with mock.patch.object(
            github_bus, "gh_json",
            return_value=[{
                "number": 77,
                "headRefName": "codex/other",
                "headRefOid": "a" * 40,
                "url": "https://github.com/ajoe734/pantheon/pull/77",
                "state": "OPEN",
            }],
        ):
            with self.assertRaises(github_bus.GitHubBusError) as ctx:
                github_bus.find_existing_pr("ajoe734/pantheon", "codex/ok-002", "dev")
        self.assertNotIsInstance(ctx.exception, github_bus.GitHubBusOffline)

    def test_find_existing_pr_rejects_a_result_with_a_mismatched_url(self) -> None:
        """DEV-FIX-1992273A4B060926 F1/F3 (round 9): the row's number and
        branch both match, but `url` names a different repo/number entirely
        (e.g. a fabricated string). `candidate_pr_observation` already
        rejects the same shape for `pr view`; `pr list` needs the same
        guard so a foreign/fabricated URL cannot reach the board cache or
        an activity-log `github_url` field as this PR's canonical URL."""
        with mock.patch.object(
            github_bus, "gh_json",
            return_value=[{
                "number": 77,
                "headRefName": "codex/ok-002",
                "headRefOid": "a" * 40,
                "url": "reader@example.invalid",
                "state": "OPEN",
            }],
        ):
            with self.assertRaises(github_bus.GitHubBusError) as ctx:
                github_bus.find_existing_pr("ajoe734/pantheon", "codex/ok-002", "dev")
        self.assertNotIsInstance(ctx.exception, github_bus.GitHubBusOffline)
        self.assertNotIn("reader@example.invalid", str(ctx.exception))

    def test_candidate_pr_for_task_clears_a_digit_like_but_unparseable_cached_number(self) -> None:
        """DEV-FIX-1992273A4B060926 F1/F3 (round 6): the same unparseable
        digit-like number from the test above, but already sitting in the
        board's cache with a matching branch/SHA (as if an earlier buggy
        round had written it). Previously `_coerce_pr_number` raised
        `ValueError` here too, with zero GitHub requests made -- the
        candidate could never recover even once GitHub was reachable again.
        It must instead be treated as a cache miss, cleared, and re-queried."""
        task = {
            "id": "STALE-CACHE-001",
            "candidate_branch": "codex/ok-002",
            "candidate_sha": "a" * 40,
        }
        bus_state = {
            "tasks": {
                "STALE-CACHE-001": {
                    "review_pr": {
                        "number": "²", "branch": "codex/ok-002", "head_sha": "a" * 40,
                    },
                },
            },
        }
        fresh_pr = {
            "number": 77, "url": "https://github.com/ajoe734/pantheon/pull/77",
            "headRefName": "codex/ok-002", "headRefOid": "a" * 40, "state": "OPEN",
        }
        with mock.patch.object(github_bus, "find_existing_pr", return_value=fresh_pr) as find_existing_pr:
            number = github_bus.candidate_pr_for_task(self.config, bus_state, "ajoe734/pantheon", task)
        find_existing_pr.assert_called_once()
        self.assertEqual(number, 77)
        self.assertEqual(bus_state["tasks"]["STALE-CACHE-001"]["review_pr"]["number"], 77)

    def test_poll_pr_reviews_malformed_shape_is_unverified_not_silently_skipped(self) -> None:
        """DEV-FIX-1992273A4B060926 F1: `gh` exiting 0 with reviews as
        `null`, `{}`, or a list containing a non-review entry is not "no
        reviews yet" -- it is an unverified read. The later auto-merge pass
        must not trust this round's cached board fields for this candidate,
        and the next candidate in the same round must still be checked
        (previously a `[None]` shape crashed with an uncaught
        `AttributeError`, skipping every later candidate too)."""
        t1 = {"id": "T1", "status": "integrating", "reviewer": "Codex"}
        t2 = {"id": "T2", "status": "integrating", "reviewer": "Codex"}
        status = {"tasks": [t1, t2]}
        for malformed in (None, {}, [None]):
            with self.subTest(malformed=malformed):
                bus_state = {
                    "tasks": {
                        "T1": {"review_pr": {"number": 1}},
                        "T2": {"review_pr": {"number": 2}},
                    },
                    "processed_review_ids": [],
                }
                with (
                    mock.patch.object(github_bus, "gh_json", return_value=malformed) as gh_json,
                    mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
                ):
                    unverified: set[str] = set()
                    github_bus.poll_pr_reviews(
                        self.config, bus_state, status, "ajoe734/pantheon",
                        unverified_candidates=unverified,
                    )
                self.assertEqual(unverified, {"T1", "T2"})
                self.assertEqual(gh_json.call_count, 2, "T2 must still be read, not skipped")
                deferred = [
                    call for call in write_activity_log.call_args_list
                    if call.args[1]["type"] == "github_pr_reviews_sync_deferred"
                ]
                self.assertEqual(len(deferred), 2)
                for call in deferred:
                    self.assertNotIn("null", call.args[1]["message"].lower())

    def test_poll_pr_reviews_entry_with_non_integer_id_is_malformed_not_acted_on(self) -> None:
        """DEV-FIX-1992273A4B060926 F3 (round 8): GitHub's review `id` is
        always an integer. Before this fix, anything merely non-`None` --
        a string shaped like an email address, or a non-hashable `{}` --
        still passed `_review_entry_is_well_formed`. The string id was then
        written into diagnostics verbatim, and `{}` was used as a dedup key
        and, on a matching-commit APPROVED state, could sign off and
        request a merge on data this module never actually confirmed
        identifies a real review."""
        t1 = {"id": "T1", "status": "review", "reviewer": "Codex", "candidate_sha": "a" * 40}
        status = {"tasks": [t1]}
        for bad_id in ("reader@example.invalid", {}, 1.5, True):
            with self.subTest(bad_id=bad_id):
                bus_state = {"tasks": {"T1": {"review_pr": {"number": 1}}}, "processed_review_ids": []}
                with (
                    mock.patch.object(
                        github_bus, "gh_json",
                        return_value=[{
                            "id": bad_id, "user": {"login": "ajoe734"},
                            "state": "APPROVED", "commit_id": "a" * 40,
                        }],
                    ),
                    mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
                    mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
                ):
                    unverified: set[str] = set()
                    changed = github_bus.poll_pr_reviews(
                        self.config, bus_state, status, "ajoe734/pantheon", unverified_candidates=unverified,
                    )
                self.assertFalse(changed)
                run_ai_status.assert_not_called()
                self.assertEqual(unverified, {"T1"})
                self.assertEqual(bus_state["processed_review_ids"], [])
                deferred = [
                    call for call in write_activity_log.call_args_list
                    if call.args[1]["type"] == "github_pr_reviews_sync_deferred"
                ]
                self.assertEqual(len(deferred), 1)
                self.assertNotIn("reader@example.invalid", deferred[0].args[1]["message"])

    def test_poll_pr_reviews_entry_missing_id_is_unverified_not_silently_skipped(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 5): a review entry missing
        `id` was previously just skipped in the per-review loop below, with
        the read as a whole still treated as clean. A real
        CHANGES_REQUESTED review silently dropped for a bad `id` let
        auto-merge see no objection from this round. T2 in the same round
        must still be read."""
        t1 = {"id": "T1", "status": "integrating", "reviewer": "Codex"}
        t2 = {"id": "T2", "status": "integrating", "reviewer": "Codex"}
        status = {"tasks": [t1, t2]}
        bus_state = {
            "tasks": {
                "T1": {"review_pr": {"number": 1}},
                "T2": {"review_pr": {"number": 2}},
            },
            "processed_review_ids": [],
        }
        with (
            mock.patch.object(
                github_bus, "gh_json",
                return_value=[{"state": "CHANGES_REQUESTED", "user": {"login": "reviewer"}}],
            ) as gh_json,
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            unverified: set[str] = set()
            github_bus.poll_pr_reviews(
                self.config, bus_state, status, "ajoe734/pantheon",
                unverified_candidates=unverified,
            )
        self.assertEqual(unverified, {"T1", "T2"})
        self.assertEqual(gh_json.call_count, 2, "T2 must still be read, not skipped")
        run_ai_status.assert_not_called()

    def test_poll_pr_reviews_entry_with_non_dict_user_is_unverified_and_does_not_crash(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 5): `user` as a plain string
        instead of a `{"login": ...}` dict used to raise `AttributeError` on
        `.get("login")` below -- not a `GitHubBusError`, so it escaped this
        function's per-candidate isolation and skipped every later task's
        review poll in the same round."""
        t1 = {"id": "T1", "status": "integrating", "reviewer": "Codex"}
        t2 = {"id": "T2", "status": "integrating", "reviewer": "Codex"}
        status = {"tasks": [t1, t2]}
        bus_state = {
            "tasks": {
                "T1": {"review_pr": {"number": 1}},
                "T2": {"review_pr": {"number": 2}},
            },
            "processed_review_ids": [],
        }
        with (
            mock.patch.object(
                github_bus, "gh_json",
                return_value=[{"id": 1, "user": "reviewer", "state": "COMMENTED"}],
            ) as gh_json,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            unverified: set[str] = set()
            github_bus.poll_pr_reviews(
                self.config, bus_state, status, "ajoe734/pantheon",
                unverified_candidates=unverified,
            )
        self.assertEqual(unverified, {"T1", "T2"})
        self.assertEqual(gh_json.call_count, 2, "T2 must still be read, not skipped")

    def test_poll_pr_reviews_entry_with_non_string_login_or_body_is_unverified_and_does_not_crash(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 6): `user.login` or `body`
        coming back as some other JSON type (e.g. an object) is not a shape
        `_review_entry_is_well_formed` previously checked for. `login` as a
        dict reached `.strip()` below and `body` as a dict reached
        `trim_text()`'s `re.sub()`, both raising an uncaught
        `AttributeError`/`TypeError` that escaped this function's
        per-candidate isolation and skipped every later task's review poll
        in the same round."""
        t1 = {"id": "T1", "status": "integrating", "reviewer": "Codex"}
        t2 = {"id": "T2", "status": "integrating", "reviewer": "Codex"}
        status = {"tasks": [t1, t2]}
        for bad_review in (
            [{"id": 1, "user": {"login": {"bad": 1}}, "state": "COMMENTED"}],
            [{"id": 1, "user": {"login": "reviewer"}, "state": "CHANGES_REQUESTED", "body": {"bad": 1}}],
        ):
            with self.subTest(bad_review=bad_review):
                bus_state = {
                    "tasks": {
                        "T1": {"review_pr": {"number": 1}},
                        "T2": {"review_pr": {"number": 2}},
                    },
                    "processed_review_ids": [],
                }
                with (
                    mock.patch.object(github_bus, "gh_json", return_value=bad_review) as gh_json,
                    mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
                    mock.patch.object(github_bus, "write_activity_log"),
                ):
                    unverified: set[str] = set()
                    github_bus.poll_pr_reviews(
                        self.config, bus_state, status, "ajoe734/pantheon",
                        unverified_candidates=unverified,
                    )
                self.assertEqual(unverified, {"T1", "T2"})
                self.assertEqual(gh_json.call_count, 2, "T2 must still be read, not skipped")
                run_ai_status.assert_not_called()

    def test_poll_pr_reviews_unrecognized_state_is_not_permanently_deduped(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 6): a well-formed review entry
        with a missing/unrecognized `state` (e.g. `PENDING`, or simply no
        `state` key at all) previously fell through every
        APPROVED/CHANGES_REQUESTED/COMMENTED branch doing nothing, yet was
        still unconditionally added to `processed_review_ids`. The SAME
        review id resolving to `CHANGES_REQUESTED` on a later poll was then
        silently deduped away forever, leaving the candidate stuck with no
        signoff and no way to ever see that review again."""
        t1 = {"id": "T1", "status": "integrating", "reviewer": "Codex"}
        status = {"tasks": [t1]}
        bus_state = {
            "tasks": {"T1": {"review_pr": {"number": 1}}},
            "processed_review_ids": [],
        }
        with (
            mock.patch.object(
                github_bus, "gh_json",
                return_value=[{"id": 1, "user": {"login": "ajoe734"}}],
            ),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            unverified: set[str] = set()
            changed = github_bus.poll_pr_reviews(
                self.config, bus_state, status, "ajoe734/pantheon",
                unverified_candidates=unverified,
            )
        self.assertFalse(changed)
        run_ai_status.assert_not_called()
        self.assertEqual(bus_state["processed_review_ids"], [], "an unresolved state must not be deduped")
        self.assertEqual(unverified, {"T1"})

        # The same review id now resolves to CHANGES_REQUESTED on the next
        # poll -- it must still be processed, not skipped as already seen.
        with (
            mock.patch.object(
                github_bus, "gh_json",
                return_value=[{"id": 1, "user": {"login": "ajoe734"}, "state": "CHANGES_REQUESTED"}],
            ),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.poll_pr_reviews(
                self.config, bus_state, status, "ajoe734/pantheon",
            )
        self.assertTrue(changed)
        run_ai_status.assert_called_once()
        self.assertEqual(run_ai_status.call_args.args[1], "reopen")
        self.assertIn("review:1", bus_state["processed_review_ids"])

    def test_poll_pr_reviews_unrecognized_state_diagnostic_does_not_leak_the_raw_value(self) -> None:
        """DEV-FIX-1992273A4B060926 F3 (round 7): the unrecognized-state
        diagnostic previously embedded `review["state"]` verbatim in the
        activity log message. That field is GitHub/external input and must
        never be written to the log as-is."""
        t1 = {"id": "T1", "status": "integrating", "reviewer": "Codex"}
        status = {"tasks": [t1]}
        bus_state = {"tasks": {"T1": {"review_pr": {"number": 1}}}, "processed_review_ids": []}
        with (
            mock.patch.object(
                github_bus, "gh_json",
                return_value=[{"id": 1, "user": {"login": "ajoe734"}, "state": "test@example.invalid"}],
            ),
            mock.patch.object(github_bus, "run_ai_status"),
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            github_bus.poll_pr_reviews(self.config, bus_state, status, "ajoe734/pantheon")
        unrecognized_logs = [
            call for call in write_activity_log.call_args_list
            if call.args[1]["type"] == "github_pr_review_state_unrecognized"
        ]
        self.assertEqual(len(unrecognized_logs), 1)
        self.assertNotIn("@", unrecognized_logs[0].args[1]["message"])
        self.assertNotIn("example.invalid", unrecognized_logs[0].args[1]["message"])

    def test_poll_pr_reviews_approved_without_commit_id_is_not_backfilled_or_submitted(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 7): a review missing
        `commit_id` previously had this function fill `REVIEWED_SHA` with
        `task["candidate_sha"]` itself, fabricating a signoff GitHub never
        actually attached to any commit. Missing `commit_id` must leave the
        candidate unverified instead, and must not submit the `approve`
        transaction at all."""
        t1 = {"id": "T1", "status": "review", "reviewer": "Codex", "candidate_sha": "a" * 40}
        status = {"tasks": [t1]}
        bus_state = {"tasks": {"T1": {"review_pr": {"number": 1}}}, "processed_review_ids": []}
        with (
            mock.patch.object(
                github_bus, "gh_json",
                return_value=[{"id": 1, "user": {"login": "ajoe734"}, "state": "APPROVED"}],
            ),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            unverified: set[str] = set()
            changed = github_bus.poll_pr_reviews(
                self.config, bus_state, status, "ajoe734/pantheon", unverified_candidates=unverified,
            )
        self.assertFalse(changed)
        run_ai_status.assert_not_called()
        self.assertEqual(unverified, {"T1"})
        self.assertEqual(bus_state["processed_review_ids"], [], "a missing commit_id must not be permanently deduped")

    def test_poll_pr_reviews_malformed_commit_id_is_ambiguous_not_settled_history(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 9): a `commit_id` that is
        present but not a well-formed 40-hex SHA (a malformed/incomplete
        string) carries no real commit identity -- it must be treated like
        a genuinely missing `commit_id` (ambiguous, leave unprocessed,
        candidate unverified), never like a definite other-commit mismatch.
        Previously it fell into the "definite other commit" branch and was
        permanently deduped, silently dropping a real CHANGES_REQUESTED and
        clearing the way for auto-merge to treat the candidate as clean.
        The next poll, once GitHub reports the corrected well-formed
        `commit_id` for the SAME review id, must actually reopen the task."""
        for bad_commit_id in ("invalid", "1" * 39):
            with self.subTest(commit_id=bad_commit_id):
                t1 = {
                    "id": "T1", "status": "integrating", "owner": "Claude", "reviewer": "Codex",
                    "candidate_sha": "a" * 40, "reviewed_sha": "a" * 40,
                }
                status = {"tasks": [t1]}
                bus_state = {"tasks": {"T1": {"review_pr": {"number": 1}}}, "processed_review_ids": []}
                with (
                    mock.patch.object(
                        github_bus, "gh_json",
                        return_value=[{
                            "id": 1, "user": {"login": "ajoe734"},
                            "state": "CHANGES_REQUESTED", "commit_id": bad_commit_id,
                        }],
                    ),
                    mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
                    mock.patch.object(github_bus, "write_activity_log"),
                ):
                    unverified: set[str] = set()
                    changed = github_bus.poll_pr_reviews(
                        self.config, bus_state, status, "ajoe734/pantheon", unverified_candidates=unverified,
                    )
                self.assertFalse(changed)
                run_ai_status.assert_not_called()
                self.assertEqual(unverified, {"T1"}, "a malformed commit_id must mark the candidate unverified")
                self.assertEqual(t1["status"], "integrating", "the existing signoff/state must be preserved")
                self.assertEqual(
                    bus_state["processed_review_ids"], [],
                    "a malformed commit_id must not be permanently deduped as settled history",
                )

                # GitHub corrects the commit_id for the SAME review id next poll.
                with (
                    mock.patch.object(
                        github_bus, "gh_json",
                        return_value=[{
                            "id": 1, "user": {"login": "ajoe734"},
                            "state": "CHANGES_REQUESTED", "commit_id": "a" * 40,
                        }],
                    ),
                    mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
                    mock.patch.object(github_bus, "write_activity_log"),
                ):
                    changed = github_bus.poll_pr_reviews(self.config, bus_state, status, "ajoe734/pantheon")
                self.assertTrue(changed)
                run_ai_status.assert_called_once()
                self.assertEqual(run_ai_status.call_args.args[1], "reopen")

    def test_poll_pr_reviews_approved_for_a_different_version_is_not_submitted(self) -> None:
        """A `commit_id` naming a commit other than the current candidate is
        reviewing a version this handoff has already superseded. It must not
        be submitted as an `approve` for the current candidate -- that
        previously reached the native transaction, which rejected it and
        escaped as an uncaught `GitHubBusError`/offline, aborting the whole
        round instead of just leaving this one review unresolved.

        DEV-FIX-1992273A4B060926 F1 (round 8): a commit_id naming a
        *definite*, present other commit is not applicable to the current
        candidate -- it must not be submitted. Round 9: it must also not be
        permanently deduped by `review_id` alone: that commit can become a
        later generation's `candidate_sha` via a fresh handoff, and a global
        dedupe written while an earlier candidate held the branch would then
        silently discard that generation's legitimate signoff. See
        `test_poll_pr_reviews_commit_mismatch_is_actionable_once_a_later_generation_matches_it`
        below for the cross-generation case this protects."""
        t1 = {"id": "T1", "status": "review", "reviewer": "Codex", "candidate_sha": "a" * 40}
        status = {"tasks": [t1]}
        bus_state = {"tasks": {"T1": {"review_pr": {"number": 1}}}, "processed_review_ids": []}
        with (
            mock.patch.object(
                github_bus, "gh_json",
                return_value=[{"id": 1, "user": {"login": "ajoe734"}, "state": "APPROVED", "commit_id": "9" * 40}],
            ),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            unverified: set[str] = set()
            changed = github_bus.poll_pr_reviews(
                self.config, bus_state, status, "ajoe734/pantheon", unverified_candidates=unverified,
            )
        self.assertFalse(changed)
        run_ai_status.assert_not_called()
        self.assertEqual(unverified, set(), "a definite historical mismatch must not block the round forever")
        self.assertEqual(
            bus_state["processed_review_ids"], [],
            "a well-formed historical mismatch is left for possible future reconsideration, not permanently deduped",
        )

    def test_poll_pr_reviews_commit_mismatch_is_actionable_once_a_later_generation_matches_it(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 9): the SAME review id/commit_id
        as the previous test, but across two polls with two different
        candidate generations. Round 1: candidate_sha is A; the review
        (commit_id B, CHANGES_REQUESTED) does not match and is left
        unprocessed. Round 2: a fresh handoff has promoted that exact commit
        B to be the new candidate_sha; GitHub reports the identical review
        again. It must now actually reopen the task -- permanently deduping
        it in round 1 (keyed on review_id alone) previously discarded this
        legitimate, now-applicable signoff forever."""
        sha_a = "a" * 40
        sha_b = "b" * 40
        t1 = {
            "id": "T1", "status": "integrating", "owner": "Claude", "reviewer": "Codex",
            "candidate_sha": sha_a, "reviewed_sha": sha_a,
        }
        status = {"tasks": [t1]}
        bus_state = {"tasks": {"T1": {"review_pr": {"number": 1}}}, "processed_review_ids": []}
        review_payload = [{"id": 1, "user": {"login": "ajoe734"}, "state": "CHANGES_REQUESTED", "commit_id": sha_b}]
        with (
            mock.patch.object(github_bus, "gh_json", return_value=review_payload),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.poll_pr_reviews(self.config, bus_state, status, "ajoe734/pantheon")
        self.assertFalse(changed)
        run_ai_status.assert_not_called()
        self.assertEqual(bus_state["processed_review_ids"], [])

        # A fresh handoff now holds the same commit as `candidate_sha`.
        t1 = {
            "id": "T1", "status": "integrating", "owner": "Claude", "reviewer": "Codex",
            "candidate_sha": sha_b, "reviewed_sha": sha_b,
        }
        status = {"tasks": [t1]}
        with (
            mock.patch.object(github_bus, "gh_json", return_value=review_payload),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.poll_pr_reviews(self.config, bus_state, status, "ajoe734/pantheon")
        self.assertTrue(changed)
        run_ai_status.assert_called_once()
        self.assertEqual(run_ai_status.call_args.args[1], "reopen")
        self.assertEqual(bus_state["processed_review_ids"], ["review:1"])

    def test_poll_pr_reviews_duplicate_approved_once_integrating_is_not_resubmitted(self) -> None:
        """Approval only applies while a task awaits review. A duplicate
        APPROVED for the same commit on a task already `integrating`
        previously still called the `approve` transaction, which the native
        command rejects (`status must be in review`) -- an uncaught
        rejection that, before this fix, escaped as a global failure for
        the whole sync round instead of a no-op for an already-handled
        signoff."""
        t1 = {"id": "T1", "status": "integrating", "reviewer": "Codex", "candidate_sha": "a" * 40}
        status = {"tasks": [t1]}
        bus_state = {"tasks": {"T1": {"review_pr": {"number": 1}}}, "processed_review_ids": []}
        with (
            mock.patch.object(
                github_bus, "gh_json",
                return_value=[{"id": 1, "user": {"login": "ajoe734"}, "state": "APPROVED", "commit_id": "a" * 40}],
            ),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.poll_pr_reviews(self.config, bus_state, status, "ajoe734/pantheon")
        self.assertFalse(changed)
        run_ai_status.assert_not_called()
        self.assertEqual(bus_state["processed_review_ids"], ["review:1"], "a no-op duplicate may be deduped")

    def test_poll_pr_reviews_same_batch_second_approval_is_not_resubmitted(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 8): two APPROVED reviews for
        the current candidate from different allowed reviewers arrive in
        the SAME `gh .../reviews` response. The first approve transitions
        the task out of `review`; this function's own stale, pre-loop
        snapshot of `task` previously still read `status: "review"` for the
        second review too, resubmitting an approve the native command
        would now reject as inapplicable -- escaping uncaught and backing
        off the whole round, so a later, unrelated task's poll never ran
        this cycle. Only one `approve` transaction may fire."""
        t1 = {"id": "T1", "status": "review", "reviewer": "Codex", "candidate_sha": "a" * 40}
        status = {"tasks": [t1]}
        bus_state = {"tasks": {"T1": {"review_pr": {"number": 1}}}, "processed_review_ids": []}
        config = {"github_bus": {"reviewers": {"Codex": ["reviewer", "reviewer2"]}}}
        with (
            mock.patch.object(
                github_bus, "gh_json",
                return_value=[
                    {"id": 1, "user": {"login": "reviewer"}, "state": "APPROVED", "commit_id": "a" * 40},
                    {"id": 2, "user": {"login": "reviewer2"}, "state": "APPROVED", "commit_id": "a" * 40},
                ],
            ),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.poll_pr_reviews(config, bus_state, status, "ajoe734/pantheon")
        self.assertTrue(changed)
        run_ai_status.assert_called_once()
        self.assertEqual(run_ai_status.call_args.args[1], "approve")
        self.assertEqual(set(bus_state["processed_review_ids"]), {"review:1", "review:2"})

    def test_poll_pr_reviews_same_batch_second_changes_requested_is_not_resubmitted(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 8): the same same-batch
        staleness bug as the APPROVED case above, but for two
        CHANGES_REQUESTED reviews on an `integrating` task's current
        candidate. The first reopen transitions the task to `in_progress`
        (clearing its candidate); the second must not resubmit a reopen
        the native command would now reject."""
        t1 = {
            "id": "T1", "status": "integrating", "owner": "Claude", "reviewer": "Codex",
            "candidate_sha": "a" * 40, "reviewed_sha": "a" * 40,
        }
        status = {"tasks": [t1]}
        bus_state = {"tasks": {"T1": {"review_pr": {"number": 1}}}, "processed_review_ids": []}
        config = {"github_bus": {"reviewers": {"Codex": ["reviewer", "reviewer2"]}}}
        with (
            mock.patch.object(
                github_bus, "gh_json",
                return_value=[
                    {"id": 1, "user": {"login": "reviewer"}, "state": "CHANGES_REQUESTED", "commit_id": "a" * 40},
                    {"id": 2, "user": {"login": "reviewer2"}, "state": "CHANGES_REQUESTED", "commit_id": "a" * 40},
                ],
            ),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.poll_pr_reviews(config, bus_state, status, "ajoe734/pantheon")
        self.assertTrue(changed)
        run_ai_status.assert_called_once()
        self.assertEqual(run_ai_status.call_args.args[1], "reopen")
        self.assertEqual(set(bus_state["processed_review_ids"]), {"review:1", "review:2"})

    def test_poll_pr_reviews_changes_requested_for_an_old_version_does_not_reopen(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 7): a CHANGES_REQUESTED review
        naming a different (older) commit than the current candidate must
        not reopen the task or clear its signoff/candidate -- it is
        objecting to a version this handoff has already superseded, not the
        candidate currently under review.

        Round 8: this is settled history (a definite, non-matching
        commit_id), so it must not re-flag the round unverified on every
        future poll the PR keeps reporting the same old entry. Round 9: it
        must also not be permanently deduped by `review_id` alone -- that
        commit could still become a later generation's `candidate_sha`."""
        t1 = {
            "id": "T1", "status": "integrating", "owner": "Claude", "reviewer": "Codex",
            "candidate_sha": "a" * 40, "reviewed_sha": "a" * 40,
        }
        status = {"tasks": [t1]}
        bus_state = {"tasks": {"T1": {"review_pr": {"number": 1}}}, "processed_review_ids": []}
        with (
            mock.patch.object(
                github_bus, "gh_json",
                return_value=[{
                    "id": 1, "user": {"login": "ajoe734"},
                    "state": "CHANGES_REQUESTED", "commit_id": "9" * 40,
                }],
            ),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            unverified: set[str] = set()
            changed = github_bus.poll_pr_reviews(
                self.config, bus_state, status, "ajoe734/pantheon", unverified_candidates=unverified,
            )
        self.assertFalse(changed)
        run_ai_status.assert_not_called()
        self.assertEqual(unverified, set(), "a definite historical mismatch must not block the round forever")
        self.assertEqual(t1["status"], "integrating", "the existing signoff/state must be preserved")
        self.assertEqual(
            bus_state["processed_review_ids"], [],
            "a well-formed historical mismatch is left for possible future reconsideration, not permanently deduped",
        )

    def test_poll_pr_reviews_old_version_dismissed_review_alongside_current_approval_does_not_block_forever(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 8): the same PR reports BOTH a
        stale review attached to an old commit (any state, including one
        this module does not otherwise act on like DISMISSED) and a review
        for the current candidate. The old entry must not permanently mark
        the round unverified -- that previously blocked the legitimate,
        same-version signoff sitting right next to it in the very same
        response from ever reaching auto-merge."""
        t1 = {"id": "T1", "status": "review", "reviewer": "Codex", "candidate_sha": "a" * 40}
        status = {"tasks": [t1]}
        bus_state = {"tasks": {"T1": {"review_pr": {"number": 1}}}, "processed_review_ids": []}
        with (
            mock.patch.object(
                github_bus, "gh_json",
                return_value=[
                    {"id": 1, "user": {"login": "ajoe734"}, "state": "DISMISSED", "commit_id": "9" * 40},
                    {"id": 2, "user": {"login": "ajoe734"}, "state": "APPROVED", "commit_id": "a" * 40},
                ],
            ),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            unverified: set[str] = set()
            changed = github_bus.poll_pr_reviews(
                self.config, bus_state, status, "ajoe734/pantheon", unverified_candidates=unverified,
            )
        self.assertTrue(changed)
        run_ai_status.assert_called_once()
        self.assertEqual(run_ai_status.call_args.args[1], "approve")
        self.assertEqual(unverified, set(), "the old DISMISSED entry must not block the same-version approval")
        self.assertEqual(
            set(bus_state["processed_review_ids"]), {"review:2"},
            "the old DISMISSED entry is left unprocessed, not permanently deduped; only the acted-on approval is",
        )

    def test_poll_pr_reviews_empty_user_is_not_permanently_deduped(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 7): a review with `user: {}`
        (no resolvable login) previously fell into the "not an allowed
        reviewer" branch and was permanently deduped via `seen.add`. If
        GitHub later resolves the SAME review id to an allowed reviewer's
        login (e.g. a transient API glitch), the real signoff/objection must
        still be processed, not silently skipped forever."""
        t1 = {
            "id": "T1", "status": "integrating", "owner": "Claude", "reviewer": "Codex",
            "candidate_sha": "a" * 40, "reviewed_sha": "a" * 40,
        }
        status = {"tasks": [t1]}
        bus_state = {"tasks": {"T1": {"review_pr": {"number": 1}}}, "processed_review_ids": []}
        with (
            mock.patch.object(
                github_bus, "gh_json",
                return_value=[{"id": 1, "user": {}, "state": "CHANGES_REQUESTED", "commit_id": "a" * 40}],
            ),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            unverified: set[str] = set()
            changed = github_bus.poll_pr_reviews(
                self.config, bus_state, status, "ajoe734/pantheon", unverified_candidates=unverified,
            )
        self.assertFalse(changed)
        run_ai_status.assert_not_called()
        self.assertEqual(bus_state["processed_review_ids"], [], "an unresolved actor must not be deduped")
        self.assertEqual(unverified, {"T1"})

        # The same review id now resolves to an allowed reviewer's login --
        # it must still be processed, not skipped as already seen.
        with (
            mock.patch.object(
                github_bus, "gh_json",
                return_value=[{
                    "id": 1, "user": {"login": "ajoe734"},
                    "state": "CHANGES_REQUESTED", "commit_id": "a" * 40,
                }],
            ),
            mock.patch.object(github_bus, "run_ai_status") as run_ai_status,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.poll_pr_reviews(self.config, bus_state, status, "ajoe734/pantheon")
        self.assertTrue(changed)
        run_ai_status.assert_called_once()
        self.assertEqual(run_ai_status.call_args.args[1], "reopen")
        self.assertIn("review:1", bus_state["processed_review_ids"])

    def test_sync_outbound_offline_is_not_swallowed_as_a_single_candidate_failure(self) -> None:
        """DEV-FIX-1992273A4B060926 F2: `sync_outbound`'s per-candidate catch
        was a parent-class catch (`GitHubBusError`), which also matches
        `GitHubBusOffline`. A global outage surfaced while syncing one
        candidate's PR must reach the caller's backoff, not be swallowed as
        that candidate's own bad read while every other candidate this round
        is still treated as reachable."""
        offline_task = {"id": "OFFLINE-001", "status": "review", "candidate_sha": "a" * 40}
        unreached_task = {"id": "UNREACHED-002", "status": "review", "candidate_sha": "b" * 40}
        status = {"tasks": [offline_task, unreached_task], "blockers": []}
        with mock.patch.object(
            github_bus, "upsert_review_pr",
            side_effect=github_bus.GitHubBusOffline("GitHub CLI timed out"),
        ) as upsert_review_pr:
            with self.assertRaises(github_bus.GitHubBusOffline):
                github_bus.sync_outbound(self.config, {"tasks": {}}, status, {}, "ajoe734/pantheon")
        upsert_review_pr.assert_called_once()

    def test_sync_outbound_blocked_task_offline_is_not_swallowed(self) -> None:
        """DEV-FIX-1992273A4B060926 F2 (round 5): the blocked-task loop's
        `except GitHubBusError` was also a parent-class catch that matched
        `GitHubBusOffline`. A global outage surfaced while syncing one
        blocked task's ops issue must reach the caller's backoff instead of
        being logged as that task's own `github_ops_issue_failed`, which
        previously left candidate tasks in the same round looking reachable
        when they were not."""
        blocked_task = {"id": "BLOCKED-001", "status": "blocked", "next": "waiting"}
        candidate_task = {"id": "CAND-002", "status": "review", "candidate_sha": "a" * 40}
        status = {"tasks": [blocked_task, candidate_task], "blockers": []}
        with (
            mock.patch.object(github_bus, "upsert_review_pr") as upsert_review_pr,
            mock.patch.object(
                github_bus, "upsert_ops_issue",
                side_effect=github_bus.GitHubBusOffline("GitHub CLI timed out"),
            ) as upsert_ops_issue,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            with self.assertRaises(github_bus.GitHubBusOffline):
                github_bus.sync_outbound(self.config, {"tasks": {}}, status, {}, "ajoe734/pantheon")
        upsert_ops_issue.assert_called_once()
        upsert_review_pr.assert_called_once()
        self.assertFalse(any(
            call.args[1]["type"] == "github_ops_issue_failed"
            for call in write_activity_log.call_args_list
        ))

    def test_sync_outbound_review_pr_failure_is_deidentified(self) -> None:
        """DEV-FIX-1992273A4B060926 F3: `github_review_pr_failed` must never
        carry the raw `gh` text, which can embed account/email detail picked
        up from a real 404 response body."""
        task = {"id": "FAIL-001", "status": "review", "candidate_sha": "a" * 40}
        status = {"tasks": [task], "blockers": []}
        with (
            mock.patch.object(
                github_bus, "upsert_review_pr",
                side_effect=github_bus.GitHubBusError(
                    "gh: Not Found (HTTP 404) -- contact owner+leak@example.com for access"
                ),
            ),
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            github_bus.sync_outbound(self.config, {"tasks": {}}, status, {}, "ajoe734/pantheon")
        failed_logs = [
            call for call in write_activity_log.call_args_list
            if call.args[1]["type"] == "github_review_pr_failed"
        ]
        self.assertEqual(len(failed_logs), 1)
        self.assertEqual(failed_logs[0].args[1]["task_id"], "FAIL-001")
        self.assertNotIn("@", failed_logs[0].args[1]["message"])
        self.assertNotIn("example.com", failed_logs[0].args[1]["message"])
        self.assertIn("github_http_404", failed_logs[0].args[1]["message"])

    def test_sync_outbound_review_pr_failure_marks_task_unverified(self) -> None:
        """DEV-FIX-1992273A4B060926 F1: a `pr ready` write that fails inside
        `upsert_review_pr` (e.g. rejected with HTTP 422 while genuinely
        still a draft) must mark that task in `unverified_candidates` so the
        same cycle's later `request_candidate_auto_merge` pass never treats
        this round's possibly-stale board fields as a freshly-confirmed
        green light to merge. A second, unrelated candidate whose own
        `upsert_review_pr` call succeeds must not be marked."""
        failing = {"id": "FAIL-001", "status": "review", "candidate_sha": "a" * 40}
        ok = {"id": "OK-002", "status": "integrating", "candidate_sha": "b" * 40}
        status = {"tasks": [failing, ok], "blockers": []}

        def upsert_side_effect(_config, _bus_state, _status, _repo, task, *, unverified_candidates=None):
            if task["id"] == "FAIL-001":
                raise github_bus.GitHubBusError("gh: Unprocessable Entity (HTTP 422)")
            return False

        unverified: set[str] = set()
        with (
            mock.patch.object(github_bus, "upsert_review_pr", side_effect=upsert_side_effect),
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            github_bus.sync_outbound(
                self.config, {"tasks": {}}, status, {}, "ajoe734/pantheon",
                unverified_candidates=unverified,
            )
        self.assertEqual(unverified, {"FAIL-001"})

    def test_candidate_read_error_diagnostics_are_deidentified(self) -> None:
        """DEV-FIX-1992273A4B060926 F3: the classification never carries the
        raw `gh` text, which can embed account/email detail picked up from a
        real 404 response body."""
        exc = github_bus.GitHubBusError(
            "gh: Not Found (HTTP 404) -- contact owner+leak@example.com for access"
        )
        label = github_bus.classify_candidate_read_error(exc)
        self.assertEqual(label, "github_http_404")
        self.assertNotIn("@", label)
        self.assertNotIn("example.com", label)

    def test_sync_deferred_log_never_carries_the_raw_github_response(self) -> None:
        """End-to-end through the isolation site itself: a fabricated email
        in the raw `gh` stderr must never reach `github_candidate_sync_deferred`."""
        failing_task = {
            "id": "FAIL-001", "status": "integrating",
            "candidate_sha": "a" * 40, "candidate_branch": "codex/fail-001",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/501",
        }
        with (
            mock.patch.object(
                github_bus, "candidate_pr_observation",
                side_effect=github_bus.GitHubBusError(
                    "gh: Not Found (HTTP 404) -- contact owner+leak@example.com for access"
                ),
            ),
            mock.patch.object(github_bus, "run_ai_status"),
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            github_bus.reconcile_candidate_lifecycle(
                self.config, {"tasks": {}}, {"tasks": [failing_task]}, "ajoe734/pantheon"
            )
        deferred_logs = [
            call for call in write_activity_log.call_args_list
            if call.args[1]["type"] == "github_candidate_sync_deferred"
        ]
        self.assertEqual(len(deferred_logs), 1)
        self.assertNotIn("@", deferred_logs[0].args[1]["message"])
        self.assertNotIn("example.com", deferred_logs[0].args[1]["message"])

    def test_historic_merge_only_writes_new_ci_or_reviewed_merge_evidence(self) -> None:
        sha = "a" * 40
        merge_sha = "b" * 40
        task = {
            "id": "LIN-001",
            "status": "review",
            "candidate_sha": sha,
            "candidate_branch": "feature/lin-001",
            "ci_sha": sha,
            "ci_status": "success",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/12",
            "ci_run_url": "https://github.com/ajoe734/pantheon/actions/runs/99",
        }
        observation = {
            "url": task["pr_url"],
            "state": "MERGED",
            "headRefName": task["candidate_branch"],
            "headRefOid": sha,
            "mergeCommit": {"oid": merge_sha},
        }
        with (
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=observation),
            mock.patch.object(github_bus, "run_ai_status") as write,
        ):
            bus_state = {"tasks": {}}
            self.assertFalse(github_bus.reconcile_candidate_lifecycle(
                self.config, bus_state, {"tasks": [task]}, "ajoe734/pantheon"
            ))
            write.assert_not_called()

            waiting_for_ci = {**task, "ci_status": "running"}
            self.assertTrue(github_bus.reconcile_candidate_lifecycle(
                self.config, bus_state, {"tasks": [waiting_for_ci]}, "ajoe734/pantheon"
            ))
            self.assertEqual(write.call_args.kwargs["extra_env"]["CANDIDATE_CI_STATUS"], "success")
            write.reset_mock()

            approved = {**task, "status": "integrating", "reviewed_sha": sha}
            self.assertTrue(github_bus.reconcile_candidate_lifecycle(
                self.config, bus_state, {"tasks": [approved]}, "ajoe734/pantheon"
            ))
            write.assert_called_once()
            self.assertEqual(write.call_args.kwargs["extra_env"]["MERGE_SHA"], merge_sha)

    def test_candidate_pr_prefers_handoff_bound_pr_over_stale_cache(self) -> None:
        task = {
            "id": "LIN-001",
            "candidate_sha": "new-sha",
            "candidate_branch": "codex/lin-001-clean",
            "pr_url": "https://github.com/ajoe734/pantheon/pull/1419",
        }
        bus_state = {
            "tasks": {
                "LIN-001": {
                    "review_pr": {
                        "number": 1404,
                        "branch": "codex/lin-001",
                        "head_sha": "old-sha",
                    }
                }
            }
        }

        number = github_bus.candidate_pr_for_task(self.config, bus_state, "ajoe734/pantheon", task)

        self.assertEqual(number, 1419)
        self.assertEqual(bus_state["tasks"]["LIN-001"]["review_pr"]["head_sha"], "new-sha")

    def test_candidate_pr_discards_unbound_stale_cache_before_branch_lookup(self) -> None:
        task = {
            "id": "LIN-001",
            "candidate_sha": "new-sha",
            "candidate_branch": "codex/lin-001-clean",
        }
        bus_state = {
            "tasks": {
                "LIN-001": {
                    "review_pr": {
                        "number": 1404,
                        "branch": "codex/lin-001",
                        "head_sha": "old-sha",
                    }
                }
            }
        }
        found = {
            "number": 1419,
            "url": "https://github.com/ajoe734/pantheon/pull/1419",
            "headRefName": "codex/lin-001-clean",
            "headRefOid": "new-sha",
            "state": "OPEN",
        }

        with mock.patch.object(github_bus, "find_existing_pr", return_value=found) as find_existing:
            number = github_bus.candidate_pr_for_task(self.config, bus_state, "ajoe734/pantheon", task)

        self.assertEqual(number, 1419)
        find_existing.assert_called_once_with("ajoe734/pantheon", "codex/lin-001-clean", "main")
        self.assertEqual(bus_state["tasks"]["LIN-001"]["review_pr"]["head_sha"], "new-sha")

    def test_candidate_pr_for_task_discards_invalid_cached_number_and_requeries(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 5): once an invalid `number`
        reaches the board cache, `cached_pr_matches_candidate`'s old plain
        truthiness check still matched on branch/sha and a bare `int()` call
        raised `ValueError` every round with zero GitHub requests made --
        the candidate could never recover even once GitHub returned a valid
        number. An invalid cached number must instead read as a cache miss,
        so the branch search below runs again and can self-heal."""
        task = {
            "id": "LIN-001",
            "candidate_sha": "new-sha",
            "candidate_branch": "codex/lin-001-clean",
        }
        bus_state = {
            "tasks": {
                "LIN-001": {
                    "review_pr": {
                        "number": "reader@example.invalid",
                        "branch": "codex/lin-001-clean",
                        "head_sha": "new-sha",
                    }
                }
            }
        }
        found = {
            "number": 1419,
            "url": "https://github.com/ajoe734/pantheon/pull/1419",
            "headRefName": "codex/lin-001-clean",
            "headRefOid": "new-sha",
            "state": "OPEN",
        }

        with mock.patch.object(github_bus, "find_existing_pr", return_value=found) as find_existing:
            number = github_bus.candidate_pr_for_task(self.config, bus_state, "ajoe734/pantheon", task)

        self.assertEqual(number, 1419)
        find_existing.assert_called_once_with("ajoe734/pantheon", "codex/lin-001-clean", "main")
        self.assertEqual(bus_state["tasks"]["LIN-001"]["review_pr"]["number"], 1419)

    def test_upsert_review_pr_does_not_edit_stale_candidate_pr(self) -> None:
        config = {
            "github_bus": {
                "default_branch": "dev",
                "auto_request_reviewers": False,
                "templates": {
                    "review_pr": "tools/development-orchestrator/templates/github_review_pr.md"
                },
            }
        }
        task = {
            "id": "LIN-001",
            "title": "Lineage task",
            "summary_zh": "review me",
            "status": "review",
            "owner": "Codex",
            "reviewer": "Claude",
            "depends_on": [],
            "artifacts": ["foo.md"],
            "next": "ready for review",
            "candidate_sha": "new-sha",
            "candidate_branch": "codex/lin-001-clean",
        }
        bus_state = {
            "tasks": {
                "LIN-001": {
                    "review_pr": {
                        "number": 1404,
                        "branch": "codex/lin-001",
                        "head_sha": "old-sha",
                    }
                }
            }
        }
        found = {
            "number": 1419,
            "url": "https://github.com/ajoe734/pantheon/pull/1419",
            "headRefName": "codex/lin-001-clean",
            "headRefOid": "new-sha",
        }

        with (
            mock.patch.object(github_bus, "branch_has_diff", return_value=True),
            mock.patch.object(github_bus, "build_template_body", return_value="body\n"),
            mock.patch.object(github_bus, "find_existing_pr", return_value=found),
            mock.patch.object(github_bus, "run_gh") as run_gh,
            mock.patch.object(
                github_bus, "candidate_pr_observation",
                return_value={
                    "isDraft": False, "state": "OPEN", "baseRefName": "dev",
                    "headRefOid": "new-sha", "headRefName": "codex/lin-001-clean",
                },
            ),
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.upsert_review_pr(
                config, bus_state, {"tasks": [task]}, "ajoe734/pantheon", task
            )

        self.assertTrue(changed)
        self.assertTrue(all("1404" not in call.args[0] for call in run_gh.call_args_list))
        self.assertEqual(bus_state["tasks"]["LIN-001"]["review_pr"]["number"], 1419)

    def test_upsert_review_pr_reverifies_a_self_consistent_unbound_cache_before_writing(self) -> None:
        """DEV-FIX-1992273A4B060926 F1/F3 (round 9): the cached `review_pr`
        here has no `pr_url` binding (it was written by an earlier branch
        search) and its OWN `branch`/`head_sha` fields already match this
        task's current `candidate_branch`/`candidate_sha` --
        `cached_pr_matches_candidate` treats this as a hit. Previously that
        was enough to send `pr edit`/`--add-reviewer`/`pr ready` straight to
        the cached number with no live GitHub re-check at all: a stale or
        wrong-branch number that merely LOOKED self-consistent (because the
        cache stores this task's own fields, not GitHub's) could be edited
        and readied before the mismatch was ever noticed. A live mismatch
        must instead be treated exactly like any other cache miss and fall
        back to a fresh search."""
        config = {
            "github_bus": {
                "default_branch": "dev",
                "auto_request_reviewers": False,
                "templates": {
                    "review_pr": "tools/development-orchestrator/templates/github_review_pr.md"
                },
            }
        }
        task = {
            "id": "LIN-001",
            "title": "Lineage task",
            "summary_zh": "review me",
            "status": "review",
            "owner": "Codex",
            "reviewer": "Claude",
            "depends_on": [],
            "artifacts": ["foo.md"],
            "next": "ready for review",
            "candidate_sha": "new-sha",
            "candidate_branch": "claude/t1",
        }
        found = {
            "number": 1,
            "url": "https://github.com/ajoe734/pantheon/pull/1",
            "headRefName": "claude/t1",
            "headRefOid": "new-sha",
        }
        for bad_observation in (
            {"headRefOid": "new-sha", "headRefName": "claude/other", "baseRefName": "dev", "isDraft": True},
            {"headRefOid": "9" * 40, "headRefName": "claude/t1", "baseRefName": "dev", "isDraft": True},
        ):
            with self.subTest(bad_observation=bad_observation):
                bus_state = {
                    "tasks": {
                        "LIN-001": {
                            "review_pr": {
                                "number": 77,
                                "branch": "claude/t1",
                                "head_sha": "new-sha",
                                "url": "https://github.com/ajoe734/pantheon/pull/77",
                            }
                        }
                    }
                }
                with (
                    mock.patch.object(github_bus, "branch_has_diff", return_value=True),
                    mock.patch.object(github_bus, "build_template_body", return_value="body\n"),
                    mock.patch.object(github_bus, "find_existing_pr", return_value=found) as find_existing,
                    mock.patch.object(github_bus, "run_gh") as run_gh,
                    mock.patch.object(
                        github_bus, "candidate_pr_observation",
                        side_effect=[bad_observation, {
                            "isDraft": False, "state": "OPEN", "baseRefName": "dev",
                            "headRefOid": "new-sha", "headRefName": "claude/t1",
                        }, {
                            "isDraft": False, "state": "OPEN", "baseRefName": "dev",
                            "headRefOid": "new-sha", "headRefName": "claude/t1",
                        }],
                    ) as observation,
                    mock.patch.object(github_bus, "write_activity_log"),
                ):
                    changed = github_bus.upsert_review_pr(
                        config, bus_state, {"tasks": [task]}, "ajoe734/pantheon", task
                    )

                self.assertTrue(changed)
                # The cache's own PR (#77) is never written to -- only
                # re-observed to confirm the mismatch -- and the function
                # falls back to a fresh branch search that finds #1 instead.
                self.assertTrue(all("77" not in call.args[0] for call in run_gh.call_args_list))
                find_existing.assert_called_once()
                self.assertEqual(observation.call_args_list[0].args, ("ajoe734/pantheon", 77))
                # #1 is re-observed once before the first mutating `pr edit`
                # (DEV-FIX-1992273A4B060926 F1) and again before `pr ready`.
                self.assertEqual(observation.call_args_list[1].args, ("ajoe734/pantheon", 1))
                self.assertEqual(observation.call_args_list[2].args, ("ajoe734/pantheon", 1))
                self.assertEqual(bus_state["tasks"]["LIN-001"]["review_pr"]["number"], 1)

    def test_upsert_review_pr_refuses_to_ready_a_pr_that_drifted_between_edit_and_the_ready_check(self) -> None:
        """DEV-FIX-1992273A4B060926 F1/F3: the cache-hit live check before
        `pr edit` confirms the PR still matches this task's candidate, but a
        push can land between that edit (plus the optional label/reviewer
        sync in between) and the later ready-check read -- which previously
        only inspected `isDraft`, trusting whatever branch/head that read
        happened to report. A drifted head/branch/state at the ready-check
        must refuse to call `pr ready` (readying it would start full CI on a
        commit/branch this task never handed off) and must not overwrite the
        cache with this unconfirmed observation."""
        config = {
            "github_bus": {
                "default_branch": "dev",
                "auto_request_reviewers": False,
                "templates": {"review_pr": "tools/development-orchestrator/templates/github_review_pr.md"},
            }
        }
        task = {
            "id": "LIN-001", "title": "Lineage task", "summary_zh": "review me",
            "status": "review", "owner": "Codex", "reviewer": "Claude",
            "depends_on": [], "artifacts": [], "next": "ready for review",
            "candidate_sha": "new-sha", "candidate_branch": "claude/t1",
        }
        bus_state = {
            "tasks": {
                "LIN-001": {
                    "review_pr": {
                        "number": 77, "branch": "claude/t1", "head_sha": "new-sha",
                        "url": "https://github.com/ajoe734/pantheon/pull/77",
                    },
                },
            },
        }
        drifted = {"headRefOid": "9" * 40, "headRefName": "claude/other", "state": "OPEN", "isDraft": True}

        with (
            mock.patch.object(github_bus, "branch_has_diff", return_value=True),
            mock.patch.object(github_bus, "build_template_body", return_value="body\n"),
            mock.patch.object(github_bus, "run_gh") as run_gh,
            mock.patch.object(
                github_bus, "candidate_pr_observation",
                side_effect=[
                    {"headRefOid": "new-sha", "headRefName": "claude/t1", "baseRefName": "dev", "state": "OPEN", "isDraft": False},
                    drifted,
                ],
            ) as observation,
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            with self.assertRaises(github_bus.GitHubBusError):
                github_bus.upsert_review_pr(config, bus_state, {"tasks": [task]}, "ajoe734/pantheon", task)

        self.assertEqual(observation.call_count, 2)
        self.assertTrue(all(call.args[0][:2] != ["pr", "ready"] for call in run_gh.call_args_list))
        self.assertEqual(bus_state["tasks"]["LIN-001"]["review_pr"]["number"], 77, "the unconfirmed PR must not be cached as a successful sync")

    def test_upsert_review_pr_never_caches_a_stale_cached_url_as_the_canonical_pr_address(self) -> None:
        """DEV-FIX-1992273A4B060926 F1/F3: a cached `review_pr.url` is never
        independently validated against repo/number the way a freshly-listed
        PR's url is (`find_existing_pr` already guards that case) -- reusing
        it verbatim when re-editing the same cached PR let a stale or
        fabricated cached url reach the board's `review_pr` and the
        `github_review_pr_synced` activity log's `github_url` field as if it
        were this PR's real, canonical address."""
        config = {
            "github_bus": {
                "default_branch": "dev",
                "auto_request_reviewers": False,
                "templates": {"review_pr": "tools/development-orchestrator/templates/github_review_pr.md"},
            }
        }
        task = {
            "id": "LIN-001", "title": "Lineage task", "summary_zh": "review me",
            "status": "review", "owner": "Codex", "reviewer": "Claude",
            "depends_on": [], "artifacts": [], "next": "ready for review",
            "candidate_sha": "new-sha", "candidate_branch": "claude/t1",
        }
        bus_state = {
            "tasks": {
                "LIN-001": {
                    "review_pr": {
                        "number": 1, "branch": "claude/t1", "head_sha": "new-sha",
                        "url": "reader@example.invalid",
                    },
                },
            },
        }
        matching = {"headRefOid": "new-sha", "headRefName": "claude/t1", "baseRefName": "dev", "state": "OPEN", "isDraft": True}

        with (
            mock.patch.object(github_bus, "branch_has_diff", return_value=True),
            mock.patch.object(github_bus, "build_template_body", return_value="body\n"),
            mock.patch.object(github_bus, "run_gh"),
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=matching),
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            changed = github_bus.upsert_review_pr(config, bus_state, {"tasks": [task]}, "ajoe734/pantheon", task)

        self.assertTrue(changed)
        canonical_url = "https://github.com/ajoe734/pantheon/pull/1"
        self.assertEqual(bus_state["tasks"]["LIN-001"]["review_pr"]["url"], canonical_url)
        synced = [
            call.args[1] for call in write_activity_log.call_args_list
            if call.args[1]["type"] == "github_review_pr_synced"
        ]
        self.assertEqual(synced[0]["github_url"], canonical_url)
        self.assertNotIn("example.invalid", synced[0]["github_url"])

    def test_upsert_review_pr_warm_cache_malformed_live_read_is_marked_unverified(self) -> None:
        """DEV-FIX-1992273A4B060926 F1d-3: the warm, unbound cache-hit
        branch re-reads the cached PR live before trusting it. A malformed
        read here (a `state` that is not one of OPEN/CLOSED/MERGED, or a
        non-bool `isDraft`) is not confirmed GitHub state the way a
        genuinely CLOSED PR or a real head/branch drift is. Previously this
        branch only evicted the cache without marking the candidate
        unverified, so a later, independent re-read of the identical PR
        this same round (another reconciliation pass, the auto-merge
        gate's own re-read) that happened to come back clean could still
        report success and request a merge as if this malformed read had
        never happened."""
        config = {
            "github_bus": {
                "default_branch": "dev",
                "auto_request_reviewers": False,
                "templates": {"review_pr": "tools/development-orchestrator/templates/github_review_pr.md"},
            }
        }
        task = {
            "id": "LIN-001", "title": "Lineage task", "summary_zh": "review me",
            "status": "review", "owner": "Codex", "reviewer": "Claude",
            "depends_on": [], "artifacts": [], "next": "ready for review",
            "candidate_sha": "new-sha", "candidate_branch": "claude/t1",
        }
        found = {
            "number": 1, "url": "https://github.com/ajoe734/pantheon/pull/1",
            "headRefName": "claude/t1", "headRefOid": "new-sha",
        }
        confirmed = {
            "isDraft": False, "state": "OPEN", "baseRefName": "dev",
            "headRefOid": "new-sha", "headRefName": "claude/t1",
        }
        for malformed in (
            {"headRefOid": "new-sha", "headRefName": "claude/t1", "baseRefName": "dev", "state": None, "isDraft": True},
            {"headRefOid": "new-sha", "headRefName": "claude/t1", "baseRefName": "dev", "state": "OPEN", "isDraft": "true"},
        ):
            with self.subTest(malformed=malformed):
                bus_state = {
                    "tasks": {
                        "LIN-001": {
                            "review_pr": {
                                "number": 77, "branch": "claude/t1", "head_sha": "new-sha",
                                "url": "https://github.com/ajoe734/pantheon/pull/77",
                            }
                        }
                    }
                }
                unverified_candidates: set[str] = set()
                with (
                    mock.patch.object(github_bus, "branch_has_diff", return_value=True),
                    mock.patch.object(github_bus, "build_template_body", return_value="body\n"),
                    mock.patch.object(github_bus, "find_existing_pr", return_value=found),
                    mock.patch.object(github_bus, "run_gh"),
                    mock.patch.object(
                        github_bus, "candidate_pr_observation",
                        side_effect=[malformed, confirmed, confirmed],
                    ),
                    mock.patch.object(github_bus, "write_activity_log"),
                ):
                    changed = github_bus.upsert_review_pr(
                        config, bus_state, {"tasks": [task]}, "ajoe734/pantheon", task,
                        unverified_candidates=unverified_candidates,
                    )
                self.assertTrue(changed)
                self.assertIn("LIN-001", unverified_candidates)

    def test_upsert_review_pr_warm_cache_legitimate_mismatch_is_not_marked_unverified(self) -> None:
        """A live read that genuinely confirms the cached PR moved -- a
        real head/branch drift ahead, or a real CLOSED state -- is
        confirmed GitHub state, not an unverifiable read. It must fall
        back to an ordinary cache-miss re-search without marking the
        candidate unverified (DEV-FIX-1992273A4B060926 F1d-3)."""
        config = {
            "github_bus": {
                "default_branch": "dev",
                "auto_request_reviewers": False,
                "templates": {"review_pr": "tools/development-orchestrator/templates/github_review_pr.md"},
            }
        }
        task = {
            "id": "LIN-001", "title": "Lineage task", "summary_zh": "review me",
            "status": "review", "owner": "Codex", "reviewer": "Claude",
            "depends_on": [], "artifacts": [], "next": "ready for review",
            "candidate_sha": "new-sha", "candidate_branch": "claude/t1",
        }
        found = {
            "number": 1, "url": "https://github.com/ajoe734/pantheon/pull/1",
            "headRefName": "claude/t1", "headRefOid": "new-sha",
        }
        confirmed = {
            "isDraft": False, "state": "OPEN", "baseRefName": "dev",
            "headRefOid": "new-sha", "headRefName": "claude/t1",
        }
        for legitimate in (
            {"headRefOid": "9" * 40, "headRefName": "claude/t1", "baseRefName": "dev", "state": "OPEN", "isDraft": True},
            {"headRefOid": "new-sha", "headRefName": "claude/other", "baseRefName": "dev", "state": "OPEN", "isDraft": True},
            {"headRefOid": "new-sha", "headRefName": "claude/t1", "baseRefName": "dev", "state": "CLOSED", "isDraft": False},
        ):
            with self.subTest(legitimate=legitimate):
                bus_state = {
                    "tasks": {
                        "LIN-001": {
                            "review_pr": {
                                "number": 77, "branch": "claude/t1", "head_sha": "new-sha",
                                "url": "https://github.com/ajoe734/pantheon/pull/77",
                            }
                        }
                    }
                }
                unverified_candidates: set[str] = set()
                with (
                    mock.patch.object(github_bus, "branch_has_diff", return_value=True),
                    mock.patch.object(github_bus, "build_template_body", return_value="body\n"),
                    mock.patch.object(github_bus, "find_existing_pr", return_value=found),
                    mock.patch.object(github_bus, "run_gh"),
                    mock.patch.object(
                        github_bus, "candidate_pr_observation",
                        side_effect=[legitimate, confirmed, confirmed],
                    ),
                    mock.patch.object(github_bus, "write_activity_log"),
                ):
                    changed = github_bus.upsert_review_pr(
                        config, bus_state, {"tasks": [task]}, "ajoe734/pantheon", task,
                        unverified_candidates=unverified_candidates,
                    )
                self.assertTrue(changed)
                self.assertEqual(unverified_candidates, set())

    def test_upsert_review_pr_find_existing_pr_live_mismatch_is_marked_unverified(self) -> None:
        """DEV-FIX-1992273A4B060926 F1d-3: this candidate has no `pr_url`
        binding and no warm cache -- `found` came from a fresh branch
        search this round, written speculatively before the live re-check
        below could confirm it. Returning False on a live mismatch
        previously only skipped this function's own edit write; it never
        told the rest of this same sync cycle not to trust this PR, so a
        later, independent re-read of the identical PR this same round
        that happened to come back clean could still report success and
        request a merge as if this disagreement had never happened."""
        config = {
            "github_bus": {
                "default_branch": "dev",
                "auto_request_reviewers": False,
                "templates": {"review_pr": "tools/development-orchestrator/templates/github_review_pr.md"},
            }
        }
        task = {
            "id": "LIN-001", "title": "Lineage task", "summary_zh": "review me",
            "status": "review", "owner": "Codex", "reviewer": "Claude",
            "depends_on": [], "artifacts": [], "next": "ready for review",
            "candidate_sha": "new-sha", "candidate_branch": "claude/t1",
        }
        bus_state = {"tasks": {}}
        found = {
            "number": 1, "url": "https://github.com/ajoe734/pantheon/pull/1",
            "headRefName": "claude/t1", "headRefOid": "new-sha",
        }
        drifted = {"headRefOid": "9" * 40, "headRefName": "claude/t1", "state": "OPEN", "isDraft": True}
        unverified_candidates: set[str] = set()
        with (
            mock.patch.object(github_bus, "branch_has_diff", return_value=True),
            mock.patch.object(github_bus, "build_template_body", return_value="body\n"),
            mock.patch.object(github_bus, "find_existing_pr", return_value=found),
            mock.patch.object(github_bus, "run_gh") as run_gh,
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=drifted),
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            changed = github_bus.upsert_review_pr(
                config, bus_state, {"tasks": [task]}, "ajoe734/pantheon", task,
                unverified_candidates=unverified_candidates,
            )
        self.assertFalse(changed)
        self.assertIn("LIN-001", unverified_candidates)
        self.assertTrue(all(call.args[0][:2] != ["pr", "edit"] for call in run_gh.call_args_list))

    def test_auto_merge_is_requested_once_for_a_same_sha_candidate(self) -> None:
        task = {
            "id": "LIN-001",
            "status": "integrating",
            "candidate_sha": "abc123",
            "candidate_branch": "codex/lin-001",
            "reviewed_sha": "abc123",
            "ci_sha": "abc123",
            "ci_status": "success",
        }
        config = {"github_bus": {"auto_merge": {"enabled": True}}}
        bus_state = {
            "tasks": {
                "LIN-001": {
                    "review_pr": {
                        "number": 12,
                        "branch": "codex/lin-001",
                        "head_sha": "abc123",
                    }
                }
            }
        }
        with (
            mock.patch.object(github_bus, "run_gh") as run_gh,
            mock.patch.object(github_bus, "candidate_pr_observation", return_value=_merge_ready_observation("abc123", "codex/lin-001")),
            mock.patch.object(github_bus, "write_activity_log"),
        ):
            first = github_bus.request_candidate_auto_merge(
                config, bus_state, {"tasks": [task]}, "ajoe734/pantheon"
            )
            second = github_bus.request_candidate_auto_merge(
                config, bus_state, {"tasks": [task]}, "ajoe734/pantheon"
            )

        self.assertTrue(first)
        self.assertFalse(second)
        run_gh.assert_called_once_with(["pr", "merge", "12", "--repo", "ajoe734/pantheon", "--auto", "--squash"])


_AI_STATUS_SPEC = importlib.util.spec_from_file_location(
    "github_bus_test_ai_status_defaults",
    str(Path(__file__).resolve().parent / "bin" / "ai_status.py"),
)
assert _AI_STATUS_SPEC is not None and _AI_STATUS_SPEC.loader is not None
_ai_status_defaults = importlib.util.module_from_spec(_AI_STATUS_SPEC)
_AI_STATUS_SPEC.loader.exec_module(_ai_status_defaults)


PR4447_CI_RUN, PR4447_STUCK_JOB = 51483250121, 159101057588
PR4447_TRUNK_RUN, PR4447_CI_INTEG_JOB = 51483250185, 159109722244


def pr4447_reads(
    repo: str, number: int, branch: str, head: str, *, unfinished_step: bool = False, sibling: str = "success",
) -> dict[str, Any]:
    """PR #4447 as GitHub reported it on 2026-12-24, reduced to the rows that
    matter: the draft-stage runs it superseded, skipped jobs whose completion
    is stamped before their start, and a finished run whose "Spec source
    archive" job stayed in flight in every endpoint. The caller supplies the
    PR's identity; run and job ids are the real ones.

    `unfinished_step` leaves that job's last step in progress, which decides
    the matter before the attempt's job list is read. `sibling` is the state
    of the "CI (integration trunk)" run: "success" (what #4447 had), "queued"
    (no check row yet) or "cancelled" (with nothing after it).
    """
    day = "2026-12-24T"
    ci, trunk = ("CI", 259608992), ("CI (integration trunk)", 278133575)

    def run(
        run_id: int, workflow: tuple[str, int], created: str, updated: str,
        conclusion: str | None, status: str = "completed",
    ) -> dict[str, Any]:
        return {
            "id": run_id, "name": workflow[0], "workflow_id": workflow[1], "event": "pull_request",
            "run_attempt": 1, "head_branch": branch, "head_sha": head, "pull_requests": [{"number": number}],
            "created_at": day + created, "run_started_at": day + created, "updated_at": day + updated,
            "status": status, "conclusion": conclusion,
            "html_url": f"https://github.com/{repo}/actions/runs/{run_id}",
        }

    def row(
        of: dict[str, Any], name: str, job_id: int, started: str, completed: str,
        conclusion: str = "SUCCESS", status: str = "COMPLETED",
    ) -> dict[str, Any]:
        return {
            "__typename": "CheckRun", "workflowName": of["name"], "name": name, "status": status,
            "conclusion": conclusion, "startedAt": day + started, "completedAt": day + completed,
            "detailsUrl": f"{of['html_url']}/job/{job_id}",
        }

    def job(check: dict[str, Any], created: str, *steps: tuple[int, str, str, str]) -> dict[str, Any]:
        return {
            "id": int(check["detailsUrl"].rsplit("/", 1)[1]), "run_id": PR4447_CI_RUN, "run_attempt": 1,
            "head_sha": head, "head_branch": branch, "workflow_name": check["workflowName"],
            "name": check["name"], "html_url": check["detailsUrl"], "status": check["status"].lower(),
            "conclusion": check["conclusion"].lower(), "created_at": day + created,
            "started_at": check["startedAt"], "completed_at": check["completedAt"],
            "steps": [
                {"number": step, "name": name, "status": "completed", "conclusion": "success",
                 "started_at": day + started, "completed_at": day + completed}
                for step, name, started, completed in steps
            ],
        }

    old_ci = run(51482735655, ci, "01:28:48Z", "01:32:45Z", "cancelled")
    draft = run(51482735698, trunk, "01:28:48Z", "01:32:24Z", "cancelled")
    target = run(PR4447_CI_RUN, ci, "01:32:07Z", "01:39:13Z", "success")
    if sibling == "success":
        integration = run(PR4447_TRUNK_RUN, trunk, "01:32:07Z", "01:50:29Z", "success")
        integration_rows = [
            row(integration, "readonly-admin-root-failure-readback", 159100968649, "01:32:34Z", "01:32:24Z",
                "SKIPPED"),
            row(integration, "ci-integ", PR4447_CI_INTEG_JOB, "01:50:26Z", "01:50:28Z"),
        ]
    elif sibling == "queued":
        integration = run(PR4447_TRUNK_RUN, trunk, "01:32:07Z", "01:32:07Z", None, status="queued")
        integration_rows = []
    elif sibling == "cancelled":
        integration = run(PR4447_TRUNK_RUN, trunk, "01:32:07Z", "01:35:00Z", "cancelled")
        integration_rows = [
            row(integration, "ci-integ", PR4447_CI_INTEG_JOB, "01:32:10Z", "01:35:00Z", "CANCELLED"),
        ]
    else:
        raise ValueError(sibling)
    stuck = row(target, "Spec source archive", PR4447_STUCK_JOB, "01:32:51Z", "01:32:57Z", status="IN_PROGRESS")
    skipped = row(target, "Dependency security", 159101059085, "01:32:45Z", "01:32:44Z", "SKIPPED")
    commit_trailers = row(target, "Commit trailers", 159101059001, "01:32:45Z", "01:32:50Z")
    runtime_mirror = row(target, "Runtime mirror guard", 159101059002, "01:32:45Z", "01:32:50Z")
    smoke = row(target, "Smoke acceptance", 159104180045, "01:39:09Z", "01:39:12Z")
    view = {
        "url": f"https://github.com/{repo}/pull/{number}", "state": "OPEN", "isDraft": False,
        "baseRefName": "dev", "headRefName": branch, "headRefOid": head, "mergeStateStatus": "CLEAN", "mergeCommit": None,
        "statusCheckRollup": [
            row(old_ci, "Spec source archive", 159099065743, "01:30:38Z", "01:30:48Z"),
            row(old_ci, "Smoke acceptance", 159100968863, "01:32:41Z", "01:32:44Z", "FAILURE"),
            row(draft, "lint", 159100609904, "01:31:51Z", "01:31:51Z", "SKIPPED"),
            row(draft, "e2e", 159100609009, "01:31:51Z", "01:32:08Z", "CANCELLED"),
            row(draft, "ci-integ (draft checkpoint)", 159100753555, "01:32:21Z", "01:32:23Z"),
            stuck, skipped, commit_trailers, runtime_mirror, smoke, *integration_rows,
        ],
    }
    stuck_job = job(
        stuck, "01:32:45Z",
        (1, "Set up job", "01:32:52Z", "01:32:52Z"),
        (2, "Run actions/checkout@v4", "01:32:52Z", "01:32:55Z"),
        (3, "Verify archived source specs", "01:32:55Z", "01:32:55Z"),
        (6, "Post Run actions/checkout@v4", "01:32:55Z", "01:32:55Z"),
        (7, "Complete job", "01:32:55Z", "01:32:56Z"),
    )
    jobs = [
        stuck_job, job(skipped, "01:32:45Z"),
        job(commit_trailers, "01:32:45Z", (1, "Set up job", "01:32:46Z", "01:32:47Z")),
        job(runtime_mirror, "01:32:45Z", (1, "Set up job", "01:32:46Z", "01:32:47Z")),
        job(smoke, "01:38:57Z", (1, "Set up job", "01:39:10Z", "01:39:11Z")),
    ]
    base = f"repos/{repo}/actions"
    api: dict[str, Any] = {
        f"{base}/runs/{PR4447_CI_RUN}": target,
        f"{base}/jobs/{PR4447_STUCK_JOB}": stuck_job,
    }
    if unfinished_step:
        stuck_job["steps"][-1].update(status="in_progress", conclusion=None, completed_at=None)
    else:
        api[f"{base}/runs/{PR4447_CI_RUN}/attempts/1/jobs?per_page=100"] = [{"total_count": len(jobs), "jobs": jobs}]
    return {"view": view, "runs": [{"workflow_runs": [target, integration, draft, old_ci]}], "api": api}


class SyncGitHubBusEntryPointTests(unittest.TestCase):
    """DEV-FIX-1992273A4B060926 F4: drive the real `sync_github_bus` entry
    point -- real `run_ai_status` candidate transactions through the actual
    task-board command module, writing a real status.json/activity-log on
    disk -- across repeated rounds. Only three boundaries are replaced:
    `run_gh_process` (the GitHub subprocess), `upsert_review_pr` (outbound
    PR creation/labels, already covered by BoundCandidatePRReadinessTests
    and not part of this fix), and `integrates_cleanly_with_dev` (the
    pre-merge git worktree gate, already covered by
    PreMergeIntegrationGateTests). Local branch-diff/default-branch git
    calls are avoided by configuration (`default_branch`) rather than by
    mocking git.
    """

    REPO = "ajoe734/pantheon"
    SHA1 = "1" * 40
    SHA2 = "2" * 40
    SHA3 = "3" * 40
    DRIFT_SHA = "9" * 40
    # Captured at class-body evaluation time, before any test's `setUp`
    # replaces the module attribute with a mock (DEV-FIX-1992273A4B060926
    # F4): a handful of tests restore the real outbound sync on top of
    # that mock to prove this fix's isolation survives sync_outbound's own
    # involvement, not just a harness that routes around it.
    _REAL_UPSERT_REVIEW_PR = staticmethod(github_bus.upsert_review_pr)

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="github-bus-sync-board-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.status_path = self.root / "ai-status.json"
        self.log_path = self.root / "ai-activity-log.jsonl"
        self.bus_state_path = self.root / "github-bus-state.json"
        self.config = {
            "paths": {
                "status_file": str(self.status_path),
                "activity_log": str(self.log_path),
                "github_bus_state": str(self.bus_state_path),
            },
            "github_bus": {
                "enabled": True,
                "repo": self.REPO,
                "default_branch": "dev",
                "poll_interval_seconds": 0,
                "candidate_reconcile_enabled": True,
                "auto_merge": {"enabled": True},
            },
        }
        state = _ai_status_defaults.default_state()
        state.update({"tasks": [], "agents": [], "handoffs": [], "blockers": []})
        self.status_path.write_text(json.dumps(state), encoding="utf-8")

        self.merge_calls: list[list[str]] = []
        self.ready_calls: list[list[str]] = []
        self.comment_calls: list[list[str]] = []
        self.rerun_calls: list[list[str]] = []
        self.cancel_calls: list[list[str]] = []
        self.merge_scripts: list[Any] = []
        self.view_scripts: dict[int, list[Any]] = {}
        self.list_scripts: dict[str, list[Any]] = {}
        self.review_scripts: dict[int, list[Any]] = {}
        self.ready_scripts: dict[int, list[Any]] = {}
        self.rerun_scripts: dict[int, list[Any]] = {}
        self.cancel_scripts: dict[int, list[Any]] = {}
        self.actions_scripts: dict[str, list[Any]] = {}
        self._default_actions_runs: dict[str, list[dict[str, Any]]] = {}
        self.api_scripts: dict[str, list[Any]] = {}
        self.enterContext(mock.patch.object(github_bus, "run_gh_process", side_effect=self._gh_process))
        self.enterContext(mock.patch.object(github_bus, "upsert_review_pr", return_value=False))
        self.enterContext(
            mock.patch.object(github_bus, "integrates_cleanly_with_dev", return_value=(True, "stub: not under test"))
        )

    # -- fixture helpers ---------------------------------------------------

    def write_tasks(self, tasks: list[dict[str, Any]]) -> None:
        state = json.loads(self.status_path.read_text())
        state["tasks"] = tasks
        self.status_path.write_text(json.dumps(state), encoding="utf-8")

    def read_task(self, task_id: str) -> dict[str, Any]:
        state = json.loads(self.status_path.read_text())
        return next(task for task in state["tasks"] if task["id"] == task_id)

    def read_logs(self) -> list[dict[str, Any]]:
        if not self.log_path.exists():
            return []
        return [json.loads(line) for line in self.log_path.read_text(encoding="utf-8").splitlines() if line.strip()]

    def observation(self, *, url: str, branch: str, head: str, ci: str) -> dict[str, Any]:
        if ci == "running":
            checks = [{"status": "IN_PROGRESS", "conclusion": None, "detailsUrl": "https://ci.example.invalid/1"}]
        elif ci == "success":
            repo = url.split("https://github.com/", 1)[1].split("/pull/", 1)[0] if "/pull/" in url else self.REPO
            pr_num = int(url.rsplit("/pull/", 1)[1]) if "/pull/" in url else 0
            ci_run_id = 990000 + pr_num * 2
            integ_run_id = ci_run_id + 1
            ci_url = f"https://github.com/{repo}/actions/runs/{ci_run_id}"
            integ_url = f"https://github.com/{repo}/actions/runs/{integ_run_id}"
            checks = [
                {
                    "__typename": "CheckRun", "workflowName": "CI", "name": name,
                    "status": "COMPLETED", "conclusion": "SUCCESS",
                    "startedAt": "2026-12-15T00:01:00Z", "completedAt": "2026-12-15T00:02:00Z",
                    "detailsUrl": f"{ci_url}/job/{job_id}",
                }
                for job_id, name in ((1, "Commit trailers"), (2, "Runtime mirror guard"), (3, "Smoke acceptance"))
            ] + [{
                "__typename": "CheckRun", "workflowName": "CI (integration trunk)", "name": "ci-integ",
                "status": "COMPLETED", "conclusion": "SUCCESS",
                "startedAt": "2026-12-15T00:01:00Z", "completedAt": "2026-12-15T00:05:00Z",
                "detailsUrl": f"{integ_url}/job/4",
            }]
            runs = [
                {
                    "id": ci_run_id, "name": "CI", "workflow_id": 101, "event": "pull_request",
                    "path": ".github/workflows/ci.yml", "run_attempt": 1,
                    "head_branch": branch, "head_sha": head, "pull_requests": [{"number": pr_num}],
                    "created_at": "2026-12-15T00:00:00Z", "updated_at": "2026-12-15T00:02:00Z",
                    "status": "completed", "conclusion": "success", "html_url": ci_url,
                },
                {
                    "id": integ_run_id, "name": "CI (integration trunk)", "workflow_id": 102, "event": "pull_request",
                    "path": ".github/workflows/ci-integ.yml", "run_attempt": 1,
                    "head_branch": branch, "head_sha": head, "pull_requests": [{"number": pr_num}],
                    "created_at": "2026-12-15T00:00:00Z", "updated_at": "2026-12-15T00:05:00Z",
                    "status": "completed", "conclusion": "success", "html_url": integ_url,
                },
            ]
            existing = {r["id"]: r for r in self._default_actions_runs.get(head, [])}
            for run in runs:
                existing[run["id"]] = run
            self._default_actions_runs[head] = list(existing.values())
        elif ci == "failure":
            checks = [{"status": "COMPLETED", "conclusion": "FAILURE", "detailsUrl": "https://ci.example.invalid/1"}]
        else:
            raise ValueError(ci)
        return {
            "url": url, "state": "OPEN", "isDraft": False,
            "baseRefName": "dev", "headRefName": branch, "headRefOid": head,
            "mergeStateStatus": "CLEAN", "mergeCommit": None,
            "statusCheckRollup": checks,
        }

    @staticmethod
    def _assert_exhausted(scripts: dict[Any, list[Any]], key: Any, label: str) -> None:
        # DEV-FIX-1992273A4B060926 F4: re-queuing a key before its prior
        # round's script is fully consumed previously discarded the
        # leftover silently. A round that skips a read it should have made
        # would then go unnoticed -- `merge_calls` alone cannot distinguish
        # "no read happened" from "a read happened but had no merge
        # consequence". Requiring the prior script to be exhausted first
        # makes every round's exact read count a real, enforced assertion.
        leftover = scripts.get(key)
        if leftover:
            raise AssertionError(f"re-queued {label} {key!r} with {len(leftover)} unconsumed response(s) left over")

    def queue_view(self, number: int, *payloads: Any) -> None:
        self._assert_exhausted(self.view_scripts, number, "`gh pr view` for #")
        self.view_scripts[number] = list(payloads)

    def queue_list(self, branch: str, *payloads: Any) -> None:
        self._assert_exhausted(self.list_scripts, branch, "`gh pr list` for")
        self.list_scripts[branch] = list(payloads)

    def queue_reviews(self, number: int, *payloads: Any) -> None:
        self._assert_exhausted(self.review_scripts, number, "`gh .../reviews` for #")
        self.review_scripts[number] = list(payloads)

    def queue_ready(self, number: int, *payloads: Any) -> None:
        self._assert_exhausted(self.ready_scripts, number, "`gh pr ready` for #")
        self.ready_scripts[number] = list(payloads)

    def queue_actions_runs(self, head_sha: str, *payloads: Any) -> None:
        self._assert_exhausted(
            self.actions_scripts, head_sha, "`gh api .../actions/runs?head_sha=` for",
        )
        self.actions_scripts[head_sha] = list(payloads)

    def queue_api(self, path: str, *payloads: Any) -> None:
        self._assert_exhausted(self.api_scripts, path, "`gh api` for")
        self.api_scripts[path] = list(payloads)

    def attempt_jobs(self, obs, run):
        """Snapshot the Actions jobs separately before varying the PR rollup."""
        jobs = [
            {
                "id": int(row["detailsUrl"].rsplit("/", 1)[1]), "name": row["name"],
                "run_id": run["id"], "run_attempt": run["run_attempt"], "workflow_name": run["name"],
                "started_at": row["startedAt"], "completed_at": row["completedAt"],
                "head_branch": run["head_branch"], "head_sha": run["head_sha"],
                "status": row["status"].lower(), "conclusion": row["conclusion"].lower(), "html_url": row["detailsUrl"],
            }
            for row in obs["statusCheckRollup"] if row["detailsUrl"].startswith(run["html_url"] + "/job/")
        ]
        path = f"repos/{self.REPO}/actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100"
        return path, [{"total_count": len(jobs), "jobs": jobs}]

    def _respond(self, args: list[str], payload: Any) -> subprocess.CompletedProcess[str]:
        if isinstance(payload, BaseException):
            raise payload
        if isinstance(payload, subprocess.CompletedProcess):
            # A scripted raw non-zero exit (e.g. a real `gh` auth/rate-limit
            # or 404 stderr), rather than a successful JSON payload.
            return payload
        return subprocess.CompletedProcess(["gh", *args], 0, json.dumps(payload), "")

    def _gh_process(self, args: list[str], *, timeout_seconds: float) -> subprocess.CompletedProcess[str]:
        if args[0] == "pr" and args[1] == "view":
            number = int(args[2])
            script = self.view_scripts.get(number)
            if not script:
                raise AssertionError(f"unscripted `gh pr view` for #{number}: {args}")
            payload = script.pop(0)
            return self._respond(args, payload)
        if args[0] == "pr" and args[1] == "list":
            branch = args[args.index("--head") + 1]
            script = self.list_scripts.get(branch)
            if not script:
                raise AssertionError(f"unscripted `gh pr list` for {branch}: {args}")
            payload = script.pop(0)
            return self._respond(args, payload)
        if args[0] == "pr" and args[1] == "merge":
            self.merge_calls.append(list(args))
            return self._respond(args, self.merge_scripts.pop(0) if self.merge_scripts else None)
        if args[0] == "issue" and args[1] == "comment":
            self.comment_calls.append(list(args))
            return self._respond(args, None)
        if (
            args[:3] == ["api", "--method", "POST"]
            and "/actions/runs/" in args[3]
            and (args[3].endswith("/rerun-failed-jobs") or args[3].endswith("/rerun"))
        ):
            self.rerun_calls.append(list(args))
            run_id = int(args[3].split("/actions/runs/", 1)[1].split("/", 1)[0])
            script = self.rerun_scripts.get(run_id)
            if script:
                return self._respond(args, script.pop(0))
            return self._respond(args, {})
        if (
            args[:3] == ["api", "--method", "POST"]
            and "/actions/runs/" in args[3]
            and args[3].endswith("/cancel")
        ):
            self.cancel_calls.append(list(args))
            run_id = int(args[3].split("/actions/runs/", 1)[1].split("/", 1)[0])
            script = self.cancel_scripts.get(run_id)
            if script:
                return self._respond(args, script.pop(0))
            return self._respond(args, {})
        if args[0] == "pr" and args[1] == "ready":
            self.ready_calls.append(list(args))
            number = int(args[2])
            script = self.ready_scripts.get(number)
            if not script:
                # Unscripted `pr ready` calls default to success, so tests
                # that never exercise the draft->ready transition (almost
                # every test in this class keeps `isDraft: False` from the
                # observation helper) never need to queue a response.
                return self._respond(args, None)
            payload = script.pop(0)
            return self._respond(args, payload)
        if args[0] == "api" and "/reviews" in args[1]:
            number = int(args[1].split("pulls/", 1)[1].split("/", 1)[0])
            script = self.review_scripts.get(number)
            if script:
                return self._respond(args, script.pop(0))
            return self._respond(args, [])
        if args[0] == "api" and "/actions/runs?head_sha=" in args[1]:
            head = args[1].split("head_sha=", 1)[1].split("&", 1)[0]
            script = self.actions_scripts.get(head)
            if script:
                payload = script.pop(0)
                return self._respond(args, payload)
            if head in self._default_actions_runs:
                return self._respond(args, [{"workflow_runs": copy.deepcopy(self._default_actions_runs[head])}])
            raise AssertionError(f"unscripted `gh api .../actions/runs?head_sha=` for {head}: {args}")
        if args[0] == "api" and self.api_scripts.get(args[1]):
            return self._respond(args, self.api_scripts[args[1]].pop(0))
        raise AssertionError(f"unexpected `gh` call in this fixture: {args}")

    _DISPATCH_GUARD_ENV_VARS = (
        "ORCH_DISPATCH_ROLE", "ORCH_RUN_ID", "ORCH_DISPATCH_TASK_ID", "ORCH_DISPATCH_AGENT",
    )

    def sync(self) -> bool:
        # This test's own process may itself be a dispatched orchestrator
        # worker; the real board's worker-command guard would otherwise
        # reject `reconcile-candidate` as a command outside this process's
        # own dispatch role. The board transaction is real; only this
        # ambient identity is not relevant to what is under test here.
        saved = {name: os.environ.pop(name, None) for name in self._DISPATCH_GUARD_ENV_VARS}
        try:
            return github_bus.sync_github_bus(self.config, {})
        finally:
            for name, value in saved.items():
                if value is not None:
                    os.environ[name] = value

    # -- the scenario --------------------------------------------------

    def test_three_rounds_isolate_one_candidates_failure_cover_branch_lookup_and_sha_drift(self) -> None:
        pr501 = f"https://github.com/{self.REPO}/pull/501"
        pr502 = f"https://github.com/{self.REPO}/pull/502"
        pr503 = f"https://github.com/{self.REPO}/pull/503"
        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("F1-REGRESSION"),
            "candidate_sha": self.SHA1, "candidate_branch": "codex/fail-001",
            "pr_url": pr501, "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("NO-PR-URL-BRANCH-LOOKUP"),
            # Deliberately a different generation than T1/T3 (DEV-FIX-
            # 1992273A4B060926 F4): nothing under test here reads
            # `candidate_generation` across tasks, but the fixture must not
            # obscure a cross-task regression that happens to only surface
            # when two candidates are at different generations.
            "candidate_generation": "gen-2",
            "candidate_sha": self.SHA2, "candidate_branch": "codex/ok-002", "reviewed_sha": self.SHA2,
        }
        t3 = {
            **base_task("SHA-DRIFT-NOT-TRUSTED"),
            "status": "review",
            "candidate_sha": self.SHA3, "candidate_branch": "codex/drift-003", "pr_url": pr503,
            "reviewed_sha": "",
        }
        self.write_tasks([t1, t2, t3])

        # T2 is resolved by branch search exactly once; the cache then carries
        # it through every later round.
        self.queue_list("codex/ok-002", [{
            "number": 502, "url": pr502, "headRefName": "codex/ok-002",
            "headRefOid": self.SHA2, "state": "OPEN",
        }])
        ok2_steady = self.observation(url=pr502, branch="codex/ok-002", head=self.SHA2, ci="success")
        drifted = self.observation(url=pr503, branch="codex/drift-003", head=self.DRIFT_SHA, ci="success")
        running = self.observation(url=pr501, branch="codex/fail-001", head=self.SHA1, ci="running")
        success = self.observation(url=pr501, branch="codex/fail-001", head=self.SHA1, ci="success")

        merge501 = ["pr", "merge", "501", "--repo", self.REPO, "--auto", "--squash"]
        merge502 = ["pr", "merge", "502", "--repo", self.REPO, "--auto", "--squash"]

        # Round 1: T1's CI is still running, so it is not merge-eligible yet
        # (2 `pr view` calls: both reconciliation passes, no auto-merge
        # attempt). T2 (no pr_url, resolved purely through branch lookup,
        # already independently reviewed) is green from the start and merges
        # in this same round (3 calls: both reconciliation passes plus the
        # auto-merge head re-check) -- the "no pr_url branch lookup" and "one
        # native transaction per candidate" acceptance cases. T3's drifted
        # head is read by both reconciliation passes only (2 calls; it never
        # reaches auto-merge since no CI evidence is ever recorded for it).
        self.queue_view(501, running, running)
        self.queue_view(502, ok2_steady, ok2_steady, ok2_steady)
        self.queue_view(503, drifted, drifted)
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("F1-REGRESSION")["ci_status"], "running")
        self.assertEqual(self.merge_calls, [merge502])
        ok2_after_round1 = self.read_task("NO-PR-URL-BRANCH-LOOKUP")
        self.assertEqual((ok2_after_round1["ci_sha"], ok2_after_round1["ci_status"]), (self.SHA2, "success"))

        # Round 2: the first reconciliation pass confirms green CI (a real,
        # legitimate transaction -- CI genuinely finished). The SECOND
        # reconciliation pass this same round gets back GitHub JSON null for
        # this one PR and must not abort or silently keep the stale success;
        # it must mark the candidate unverified this cycle. Auto-merge must
        # then refuse to act on that success it just wrote, because this
        # round never finished re-confirming it -- and T2, already merged,
        # must not be re-merged (its auto-merge pass short-circuits before
        # any further `gh` call, so only 2 `pr view` calls for #502 this round).
        self.queue_view(501, success, None)
        self.queue_view(502, ok2_steady, ok2_steady)
        self.queue_view(503, drifted, drifted)
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("F1-REGRESSION")["ci_status"], "success")
        self.assertEqual(self.merge_calls, [merge502], "a round that could not reconfirm CI must not request a merge")
        deferred = [row for row in self.read_logs() if row["type"] == "github_candidate_sync_deferred"]
        self.assertEqual(len(deferred), 1)
        self.assertEqual(deferred[0]["task_id"], "F1-REGRESSION")
        self.assertNotIn("null", deferred[0]["message"].lower())
        self.assertIn("malformed_response", deferred[0]["message"])

        # Round 3: both reconciliation passes succeed and agree with the
        # already-recorded state (no duplicate transaction), the candidate is
        # no longer unverified, and auto-merge now requests T1's merge --
        # exactly once, the one native transaction this recovery ever needed
        # (3 `pr view` calls: both reconciliation passes plus the auto-merge
        # head re-check).
        self.queue_view(501, success, success, success)
        self.queue_view(502, ok2_steady, ok2_steady)
        self.queue_view(503, drifted, drifted)
        self.assertTrue(self.sync())
        self.assertEqual(self.merge_calls, [merge502, merge501])

        # T3's live PR head never matched the handed-off candidate SHA across
        # all three rounds: no CI evidence was ever recorded for it, and it
        # was never merged -- the unreviewed, unrelated head is never trusted.
        drift = self.read_task("SHA-DRIFT-NOT-TRUSTED")
        self.assertNotIn("ci_sha", drift)
        self.assertNotIn("ci_status", drift)
        self.assertFalse(any(call[2] == "503" for call in self.merge_calls))
        mismatch_logs = [row for row in self.read_logs() if row["type"] == "github_candidate_head_mismatch"]
        self.assertEqual({row["task_id"] for row in mismatch_logs}, {"SHA-DRIFT-NOT-TRUSTED"})
        # The mismatch is logged once, not re-logged every round it persists.
        self.assertEqual(len(mismatch_logs), 1)

    def test_actions_run_lookup_failure_isolates_one_candidate_without_overwriting_ci_or_merging(self) -> None:
        """DEV-FIX-1992273A4B060926 F1d regression: `candidate_pr_observation`
        isolates a failed Actions run-provenance lookup to its own
        `workflowRunLookupFailed` flag on an otherwise-valid PR read, rather
        than raising `GitHubBusError` -- so `reconcile_candidate_lifecycle`'s
        per-candidate isolation at the PR-read boundary (the `except
        GitHubBusError` block) never saw it. Left unhandled past that point,
        `candidate_ci_status` degraded the unknown state to a plain
        "running" that read exactly like fresh, confirmed CI progress:
        writing it straight through the native transaction could silently
        overwrite previously recorded CI evidence, and because
        `unverified_candidates` never gained this task's id, the auto-merge
        gate had nothing to block a same-round merge on once some other read
        this round happened to report success. This must isolate the one
        affected candidate exactly like any other single-candidate read
        failure -- leaving its board CI fields untouched and excluding it
        from this round's auto-merge -- while an unrelated, unaffected
        candidate still reconciles and merges normally in the same round.
        T1's Actions read fails for three consecutive rounds, then recovers
        on the fourth."""
        pr701 = f"https://github.com/{self.REPO}/pull/701"
        pr702 = f"https://github.com/{self.REPO}/pull/702"

        def base_task(task_id: str, generation: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": generation,
            }

        t1 = {
            **base_task("ACTIONS-LOOKUP-FAILS", "gen-1"),
            "candidate_sha": self.SHA1, "candidate_branch": "codex/actions-fail",
            "pr_url": pr701, "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("UNRELATED-NO-PR-URL", "gen-2"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/unrelated",
            "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        def actions_linked_observation() -> dict[str, Any]:
            return {
                "url": pr701, "state": "OPEN", "isDraft": False,
                "baseRefName": "dev", "headRefName": "codex/actions-fail", "headRefOid": self.SHA1,
                "mergeStateStatus": "CLEAN", "mergeCommit": None,
                "statusCheckRollup": [
                    {
                        "workflowName": "CI", "name": name, "status": "COMPLETED", "conclusion": "SUCCESS",
                        "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/1/job/{jid}",
                    }
                    for jid, name in ((10, "Commit trailers"), (11, "Runtime mirror guard"), (12, "Smoke acceptance"))
                ] + [{
                    "workflowName": "CI (integration trunk)", "name": "ci-integ",
                    "status": "COMPLETED", "conclusion": "SUCCESS",
                    "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/2/job/20",
                }],
            }

        run1_success = [{"workflow_runs": [
            {
                "id": 1, "name": "CI", "workflow_id": 7, "path": ".github/workflows/ci.yml",
                "event": "pull_request",
                "head_branch": "codex/actions-fail", "head_sha": self.SHA1,
                "pull_requests": [{"number": 701}],
                "created_at": "2026-12-15T00:00:00Z",
                "status": "completed", "conclusion": "success",
                "html_url": f"https://github.com/{self.REPO}/actions/runs/1",
            },
            {
                "id": 2, "name": "CI (integration trunk)", "workflow_id": 8,
                "path": ".github/workflows/ci-integ.yml", "event": "pull_request",
                "head_branch": "codex/actions-fail", "head_sha": self.SHA1,
                "pull_requests": [{"number": 701}],
                "created_at": "2026-12-15T00:00:00Z",
                "status": "completed", "conclusion": "success",
                "html_url": f"https://github.com/{self.REPO}/actions/runs/2",
            },
        ]}]
        actions_404 = subprocess.CompletedProcess(["gh"], 1, "", "HTTP 404 fake@example.invalid")

        ok2 = self.observation(url=pr702, branch="codex/unrelated", head=self.SHA2, ci="success")
        self.queue_list("codex/unrelated", [{
            "number": 702, "url": pr702, "headRefName": "codex/unrelated",
            "headRefOid": self.SHA2, "state": "OPEN",
        }])
        merge702 = ["pr", "merge", "702", "--repo", self.REPO, "--auto", "--squash"]
        merge701 = ["pr", "merge", "701", "--repo", self.REPO, "--auto", "--squash"]

        # Rounds 1-3: both reconciliation passes read T1's PR successfully,
        # but the Actions run-provenance lookup fails both times each round.
        # T1 must stay untouched (no ci_status/ci_run_url ever recorded) and
        # excluded from auto-merge, while T2 -- wholly unrelated and never
        # touching the Actions endpoint -- reconciles and merges in round 1
        # and is left alone afterward.
        for round_index in range(3):
            self.queue_view(701, actions_linked_observation(), actions_linked_observation())
            self.queue_actions_runs(self.SHA1, actions_404, actions_404)
            if round_index == 0:
                self.queue_view(702, ok2, ok2, ok2)
            else:
                self.queue_view(702, ok2, ok2)
            self.assertEqual(self.sync(), round_index == 0)
            task1 = self.read_task("ACTIONS-LOOKUP-FAILS")
            self.assertNotIn("ci_status", task1)
            self.assertNotIn("ci_sha", task1)
            self.assertEqual(self.merge_calls, [merge702])
            lookup_failed_logs = [
                row for row in self.read_logs()
                if row["type"] == "github_candidate_workflow_run_lookup_failed"
                and row["task_id"] == "ACTIONS-LOOKUP-FAILS"
            ]
            self.assertEqual(len(lookup_failed_logs), 2 * (round_index + 1))

        # Round 4: the Actions lookup recovers on both reconciliation passes
        # and on the auto-merge stage's own head re-check (3 calls total).
        # T1 now reconciles to a genuine success and merges; T2 (already
        # merged) is not touched again.
        self.queue_view(701, actions_linked_observation(), actions_linked_observation(), actions_linked_observation())
        self.queue_actions_runs(self.SHA1, run1_success, run1_success, run1_success)
        self.queue_view(702, ok2, ok2)
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("ACTIONS-LOOKUP-FAILS")["ci_status"], "success")
        self.assertEqual(self.merge_calls, [merge702, merge701])

    def test_actions_run_lookup_fails_only_once_per_round_still_blocks_that_rounds_merge(self) -> None:
        """DEV-FIX-1992273A4B060926 F1d regression: unlike the test above
        (both reconciliation passes fail every round), here only the FIRST
        reconciliation pass's Actions run-provenance fetch fails each round
        (an ordinary single-candidate `GitHubBusError`, via
        `workflowRunLookupFailed`); the SECOND pass's fetch succeeds and
        writes a genuine CI success. A prior bug let that second, clean
        write's success stand as this round's own green light: because the
        first pass's failure never reached `unverified_candidates` through
        anything the second pass's write itself checked, auto-merge saw
        `ci_status == "success"` and requested a merge the very same round
        one of its own two reads that round could not be trusted. Marking
        the candidate unverified as soon as any read this round fails --
        regardless of what a later read in the same round goes on to
        confirm -- must still defer merging to a round that completes
        without any read failure, even while the CI success itself is
        correctly recorded as soon as a clean read reports it."""
        pr701 = f"https://github.com/{self.REPO}/pull/701"
        pr702 = f"https://github.com/{self.REPO}/pull/702"

        def base_task(task_id: str, generation: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": generation,
            }

        t1 = {
            **base_task("ACTIONS-LOOKUP-FAILS-ONCE", "gen-1"),
            "candidate_sha": self.SHA1, "candidate_branch": "codex/actions-fail-once",
            "pr_url": pr701, "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("UNRELATED-NO-PR-URL-2", "gen-2"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/unrelated-2",
            "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        def actions_linked_observation() -> dict[str, Any]:
            return {
                "url": pr701, "state": "OPEN", "isDraft": False,
                "baseRefName": "dev", "headRefName": "codex/actions-fail-once", "headRefOid": self.SHA1,
                "mergeStateStatus": "CLEAN", "mergeCommit": None,
                "statusCheckRollup": [
                    {
                        "workflowName": "CI", "name": name, "status": "COMPLETED", "conclusion": "SUCCESS",
                        "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/1/job/{jid}",
                    }
                    for jid, name in ((10, "Commit trailers"), (11, "Runtime mirror guard"), (12, "Smoke acceptance"))
                ] + [{
                    "workflowName": "CI (integration trunk)", "name": "ci-integ",
                    "status": "COMPLETED", "conclusion": "SUCCESS",
                    "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/2/job/20",
                }],
            }

        run1_success = [{"workflow_runs": [
            {
                "id": 1, "name": "CI", "workflow_id": 7, "path": ".github/workflows/ci.yml",
                "event": "pull_request",
                "head_branch": "codex/actions-fail-once", "head_sha": self.SHA1,
                "pull_requests": [{"number": 701}],
                "created_at": "2026-12-15T00:00:00Z",
                "status": "completed", "conclusion": "success",
                "html_url": f"https://github.com/{self.REPO}/actions/runs/1",
            },
            {
                "id": 2, "name": "CI (integration trunk)", "workflow_id": 8,
                "path": ".github/workflows/ci-integ.yml", "event": "pull_request",
                "head_branch": "codex/actions-fail-once", "head_sha": self.SHA1,
                "pull_requests": [{"number": 701}],
                "created_at": "2026-12-15T00:00:00Z",
                "status": "completed", "conclusion": "success",
                "html_url": f"https://github.com/{self.REPO}/actions/runs/2",
            },
        ]}]
        actions_404 = subprocess.CompletedProcess(["gh"], 1, "", "HTTP 404 fake@example.invalid")

        ok2 = self.observation(url=pr702, branch="codex/unrelated-2", head=self.SHA2, ci="success")
        self.queue_list("codex/unrelated-2", [{
            "number": 702, "url": pr702, "headRefName": "codex/unrelated-2",
            "headRefOid": self.SHA2, "state": "OPEN",
        }])
        merge702 = ["pr", "merge", "702", "--repo", self.REPO, "--auto", "--squash"]
        merge701 = ["pr", "merge", "701", "--repo", self.REPO, "--auto", "--squash"]

        # Rounds 1-3: the first reconciliation pass's Actions fetch fails;
        # the second pass's Actions fetch succeeds and writes T1's genuine
        # CI success. T1 must still never merge in any of these rounds --
        # one bad read this round, even followed by a good one, must defer
        # the whole round's merge decision -- while T2, wholly unrelated,
        # still reconciles and merges in round 1.
        for round_index in range(3):
            self.queue_view(701, actions_linked_observation(), actions_linked_observation())
            self.queue_actions_runs(self.SHA1, actions_404, run1_success)
            if round_index == 0:
                self.queue_view(702, ok2, ok2, ok2)
            else:
                self.queue_view(702, ok2, ok2)
            self.assertEqual(self.sync(), round_index == 0)
            task1 = self.read_task("ACTIONS-LOOKUP-FAILS-ONCE")
            self.assertEqual(task1["ci_status"], "success")
            self.assertEqual(task1["ci_sha"], self.SHA1)
            self.assertEqual(self.merge_calls, [merge702])
            lookup_failed_logs = [
                row for row in self.read_logs()
                if row["type"] == "github_candidate_workflow_run_lookup_failed"
                and row["task_id"] == "ACTIONS-LOOKUP-FAILS-ONCE"
            ]
            self.assertEqual(len(lookup_failed_logs), round_index + 1)

        # Round 4: both reconciliation passes succeed, and so does the
        # auto-merge stage's own head re-check (3 calls total). Only now,
        # a round with no read failure at all, does T1 merge.
        self.queue_view(701, actions_linked_observation(), actions_linked_observation(), actions_linked_observation())
        self.queue_actions_runs(self.SHA1, run1_success, run1_success, run1_success)
        self.queue_view(702, ok2, ok2)
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("ACTIONS-LOOKUP-FAILS-ONCE")["ci_status"], "success")
        self.assertEqual(self.merge_calls, [merge702, merge701])

    def test_foreign_head_workflow_run_in_one_reconciliation_pass_isolates_the_round_from_merging(self) -> None:
        """DEV-FIX-1992273A4B060926 F1d regression: the Actions run-list
        fetch itself can succeed (so `candidate_pr_observation` never sets
        `workflowRunLookupFailed`) while still returning a run whose own
        `head_sha` is foreign to this observation's `headRefOid` --
        `latest_workflow_checks` only discovers that by raising `ValueError`
        deep inside `candidate_ci_status`. A prior bug let `candidate_ci_status`
        swallow that `ValueError` into a plain "running" with no flag set at
        all, so unlike an outright fetch failure, this unverifiable read
        never reached `unverified_candidates`: the second reconciliation
        pass's later clean read then wrote a genuine success, and
        auto-merge requested a merge the same round one of its own reads
        could not be trusted. This must isolate exactly like any other
        single-candidate read failure -- blocking this round's merge even
        though the round's other read genuinely succeeded -- while an
        unrelated candidate still merges in the same round."""
        pr701 = f"https://github.com/{self.REPO}/pull/701"
        pr702 = f"https://github.com/{self.REPO}/pull/702"

        def base_task(task_id: str, generation: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": generation,
            }

        t1 = {
            **base_task("FOREIGN-HEAD-RUN-ONCE", "gen-1"),
            "candidate_sha": self.SHA1, "candidate_branch": "codex/foreign-head-once",
            "pr_url": pr701, "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("UNRELATED-NO-PR-URL-3", "gen-2"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/unrelated-3",
            "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        def actions_linked_observation() -> dict[str, Any]:
            return {
                "url": pr701, "state": "OPEN", "isDraft": False,
                "baseRefName": "dev", "headRefName": "codex/foreign-head-once", "headRefOid": self.SHA1,
                "mergeStateStatus": "CLEAN", "mergeCommit": None,
                "statusCheckRollup": [
                    {
                        "workflowName": "CI", "name": name, "status": "COMPLETED", "conclusion": "SUCCESS",
                        "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/1/job/{jid}",
                    }
                    for jid, name in ((10, "Commit trailers"), (11, "Runtime mirror guard"), (12, "Smoke acceptance"))
                ] + [{
                    "workflowName": "CI (integration trunk)", "name": "ci-integ",
                    "status": "COMPLETED", "conclusion": "SUCCESS",
                    "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/2/job/20",
                }],
            }

        def run1(head_sha: str) -> list[dict[str, Any]]:
            return [{"workflow_runs": [
                {
                    "id": 1, "name": "CI", "workflow_id": 7, "path": ".github/workflows/ci.yml",
                    "event": "pull_request",
                    "head_branch": "codex/foreign-head-once", "head_sha": head_sha,
                    "pull_requests": [{"number": 701}],
                    "created_at": "2026-12-15T00:00:00Z",
                    "status": "completed", "conclusion": "success",
                    "html_url": f"https://github.com/{self.REPO}/actions/runs/1",
                },
                {
                    "id": 2, "name": "CI (integration trunk)", "workflow_id": 8,
                    "path": ".github/workflows/ci-integ.yml", "event": "pull_request",
                    "head_branch": "codex/foreign-head-once", "head_sha": head_sha,
                    "pull_requests": [{"number": 701}],
                    "created_at": "2026-12-15T00:00:00Z",
                    "status": "completed", "conclusion": "success",
                    "html_url": f"https://github.com/{self.REPO}/actions/runs/2",
                },
            ]}]
        foreign_run = run1(self.DRIFT_SHA)
        genuine_run = run1(self.SHA1)

        ok2 = self.observation(url=pr702, branch="codex/unrelated-3", head=self.SHA2, ci="success")
        self.queue_list("codex/unrelated-3", [{
            "number": 702, "url": pr702, "headRefName": "codex/unrelated-3",
            "headRefOid": self.SHA2, "state": "OPEN",
        }])
        merge702 = ["pr", "merge", "702", "--repo", self.REPO, "--auto", "--squash"]
        merge701 = ["pr", "merge", "701", "--repo", self.REPO, "--auto", "--squash"]

        # Rounds 1-3: the first reconciliation pass's Actions fetch succeeds
        # but returns a run reporting a foreign head; the second pass's
        # fetch returns the genuine, matching run and writes T1's real CI
        # success. T1 must still never merge in any of these rounds, while
        # T2, wholly unrelated, still merges in round 1.
        for round_index in range(3):
            self.queue_view(701, actions_linked_observation(), actions_linked_observation())
            self.queue_actions_runs(self.SHA1, foreign_run, genuine_run)
            if round_index == 0:
                self.queue_view(702, ok2, ok2, ok2)
            else:
                self.queue_view(702, ok2, ok2)
            self.assertEqual(self.sync(), round_index == 0)
            task1 = self.read_task("FOREIGN-HEAD-RUN-ONCE")
            self.assertEqual(task1["ci_status"], "success")
            self.assertEqual(task1["ci_sha"], self.SHA1)
            self.assertEqual(self.merge_calls, [merge702])
            lookup_failed_logs = [
                row for row in self.read_logs()
                if row["type"] == "github_candidate_workflow_run_lookup_failed"
                and row["task_id"] == "FOREIGN-HEAD-RUN-ONCE"
            ]
            self.assertEqual(len(lookup_failed_logs), round_index + 1)

        # Round 4: both reconciliation passes report the genuine run, and so
        # does the auto-merge stage's own head re-check (3 calls total).
        # Only now does T1 merge.
        self.queue_view(701, actions_linked_observation(), actions_linked_observation(), actions_linked_observation())
        self.queue_actions_runs(self.SHA1, genuine_run, genuine_run, genuine_run)
        self.queue_view(702, ok2, ok2)
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("FOREIGN-HEAD-RUN-ONCE")["ci_status"], "success")
        self.assertEqual(self.merge_calls, [merge702, merge701])

    def test_outbound_s_own_foreign_head_workflow_run_isolates_the_round_from_merging(self) -> None:
        """DEV-FIX-1992273A4B060926 F1d regression (continued): the previous
        test covers a foreign-head Actions run surfacing in a
        *reconciliation* pass's own `candidate_ci_status` call, which
        already set `workflowRunLookupFailed` before this round's fix.
        `upsert_review_pr` (the real outbound sync) runs first in every
        cycle and makes this exact same Actions run-list fetch through
        `candidate_pr_observation` on its own -- but `candidate_pr_observation`
        itself never validated the fetched runs against the checks that
        requested them, only `candidate_ci_status` did, deep inside a
        *different*, later call on a *different* observation. So outbound's
        own corrupted fetch never set the flag, `note_workflow_run_lookup_failure`
        at its own call site never fired, and the two later reconciliation
        passes' clean reads (and the auto-merge gate's own clean re-read)
        went on to request a merge as if outbound's read had never happened.
        `candidate_pr_observation` must validate its own fetch immediately,
        at the read boundary, so *this* read flags itself regardless of
        what any later, independent read of the same PR this cycle finds."""
        pr701 = f"https://github.com/{self.REPO}/pull/701"
        pr702 = f"https://github.com/{self.REPO}/pull/702"

        # Only this test's own candidate needs the real outbound sync; the
        # unrelated control keeps the default no-op so it does not consume
        # an extra, uninteresting round of `gh pr view` script entries.
        def outbound_for_t1_only(config, bus_state, status, repo, task, **kwargs):
            if task.get("id") != "OUTBOUND-FOREIGN-HEAD":
                return False
            return self._REAL_UPSERT_REVIEW_PR(config, bus_state, status, repo, task, **kwargs)

        self.enterContext(
            mock.patch.object(github_bus, "upsert_review_pr", side_effect=outbound_for_t1_only)
        )

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("OUTBOUND-FOREIGN-HEAD"),
            "candidate_sha": self.SHA1, "candidate_branch": "codex/outbound-foreign-head",
            "pr_url": pr701, "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("UNRELATED-HEALTHY"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/unrelated-healthy",
            "pr_url": pr702, "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        def linked_observation() -> dict[str, Any]:
            return {
                "url": pr701, "state": "OPEN", "isDraft": False,
                "baseRefName": "dev", "headRefName": "codex/outbound-foreign-head", "headRefOid": self.SHA1,
                "mergeStateStatus": "CLEAN", "mergeCommit": None,
                "statusCheckRollup": [
                    {
                        "workflowName": "CI", "name": name, "status": "COMPLETED", "conclusion": "SUCCESS",
                        "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/1/job/{jid}",
                    }
                    for jid, name in ((10, "Commit trailers"), (11, "Runtime mirror guard"), (12, "Smoke acceptance"))
                ] + [{
                    "workflowName": "CI (integration trunk)", "name": "ci-integ",
                    "status": "COMPLETED", "conclusion": "SUCCESS",
                    "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/2/job/20",
                }],
            }

        def run1(head_sha: str) -> list[dict[str, Any]]:
            return [{"workflow_runs": [
                {
                    "id": 1, "name": "CI", "workflow_id": 7, "path": ".github/workflows/ci.yml",
                    "event": "pull_request",
                    "head_branch": "codex/outbound-foreign-head", "head_sha": head_sha,
                    "pull_requests": [{"number": 701}],
                    "created_at": "2026-12-15T00:00:00Z",
                    "status": "completed", "conclusion": "success",
                    "html_url": f"https://github.com/{self.REPO}/actions/runs/1",
                },
                {
                    "id": 2, "name": "CI (integration trunk)", "workflow_id": 8,
                    "path": ".github/workflows/ci-integ.yml", "event": "pull_request",
                    "head_branch": "codex/outbound-foreign-head", "head_sha": head_sha,
                    "pull_requests": [{"number": 701}],
                    "created_at": "2026-12-15T00:00:00Z",
                    "status": "completed", "conclusion": "success",
                    "html_url": f"https://github.com/{self.REPO}/actions/runs/2",
                },
            ]}]
        foreign_run = run1(self.DRIFT_SHA)
        genuine_run = run1(self.SHA1)
        healthy2 = self.observation(url=pr702, branch="codex/unrelated-healthy", head=self.SHA2, ci="success")
        merge701 = ["pr", "merge", "701", "--repo", self.REPO, "--auto", "--squash"]
        merge702 = ["pr", "merge", "702", "--repo", self.REPO, "--auto", "--squash"]

        # Rounds 1-3: only outbound's own Actions fetch (the first of the
        # three reads this cycle makes for #701: outbound, then the two
        # reconciliation passes) comes back foreign; both reconciliation
        # passes make their own fetch and see the genuine run. #701 must
        # never merge in any of these rounds; #702, wholly unrelated,
        # merges in round 1.
        for round_index in range(3):
            self.queue_view(701, linked_observation(), linked_observation(), linked_observation())
            self.queue_actions_runs(self.SHA1, foreign_run, genuine_run, genuine_run)
            if round_index == 0:
                self.queue_view(702, healthy2, healthy2, healthy2)
            else:
                self.queue_view(702, healthy2, healthy2)
            self.assertEqual(self.sync(), round_index == 0)
            self.assertEqual(self.read_task("OUTBOUND-FOREIGN-HEAD")["ci_status"], "success")
            self.assertEqual(self.merge_calls, [merge702])
            lookup_failed_logs = [
                row for row in self.read_logs()
                if row["type"] == "github_candidate_workflow_run_lookup_failed"
                and row["task_id"] == "OUTBOUND-FOREIGN-HEAD"
            ]
            self.assertEqual(len(lookup_failed_logs), round_index + 1)

        # Round 4: outbound and both reconciliation passes, plus the
        # auto-merge gate's own re-read, all see the genuine run (4 calls).
        # Only now does #701 merge.
        self.queue_view(
            701, linked_observation(), linked_observation(), linked_observation(), linked_observation(),
        )
        self.queue_actions_runs(self.SHA1, genuine_run, genuine_run, genuine_run, genuine_run)
        self.queue_view(702, healthy2, healthy2)
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("OUTBOUND-FOREIGN-HEAD")["ci_status"], "success")
        self.assertEqual(self.merge_calls, [merge702, merge701])

    def test_single_malformed_reconciliation_read_blocks_merge_even_when_the_other_pass_is_clean(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 regression: only the *first* of this
        round's two reconciliation passes sees a malformed `statusCheckRollup`
        entry (`[None]`); the second pass's own, independent read is
        perfectly healthy and genuinely reports success. A prior bug let
        `candidate_ci_status` return a plain "running" for the malformed
        entry with no flag set at all, so the first pass's isolation never
        reached `unverified_candidates` -- the second pass's later clean
        read then wrote a genuine success, and auto-merge requested a merge
        the same round one of its own reads could not be trusted. This must
        isolate exactly like any other single-candidate read failure --
        blocking this round's merge even though the round's other read
        genuinely succeeded -- while an unrelated candidate still merges in
        the same round."""
        pr801 = f"https://github.com/{self.REPO}/pull/801"
        pr802 = f"https://github.com/{self.REPO}/pull/802"

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("MALFORMED-ROLLUP-ONCE"),
            "candidate_sha": self.SHA1, "candidate_branch": "codex/malformed-rollup-once",
            "pr_url": pr801, "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("UNRELATED-HEALTHY-2"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/unrelated-healthy-2",
            "pr_url": pr802, "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        healthy1 = self.observation(url=pr801, branch="codex/malformed-rollup-once", head=self.SHA1, ci="success")
        malformed1 = dict(healthy1, statusCheckRollup=[None])
        healthy2 = self.observation(url=pr802, branch="codex/unrelated-healthy-2", head=self.SHA2, ci="success")
        merge801 = ["pr", "merge", "801", "--repo", self.REPO, "--auto", "--squash"]
        merge802 = ["pr", "merge", "802", "--repo", self.REPO, "--auto", "--squash"]

        # Round 1: the first reconciliation pass for #801 reads the
        # malformed rollup and is isolated with no write; the second pass
        # reads a healthy rollup and writes a genuine success. #801 must
        # not merge this round; #802, wholly unrelated, merges this round.
        self.queue_view(801, malformed1, healthy1)
        self.queue_view(802, healthy2, healthy2, healthy2)
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("MALFORMED-ROLLUP-ONCE")["ci_status"], "success")
        self.assertEqual(self.merge_calls, [merge802])
        lookup_failed_logs = [
            row for row in self.read_logs()
            if row["type"] == "github_candidate_workflow_run_lookup_failed"
            and row["task_id"] == "MALFORMED-ROLLUP-ONCE"
        ]
        self.assertEqual(len(lookup_failed_logs), 1)

        # Round 2: both reconciliation passes, plus the auto-merge gate's
        # own re-read, see a healthy rollup (3 calls). Only now does #801 merge.
        self.queue_view(801, healthy1, healthy1, healthy1)
        self.queue_view(802, healthy2, healthy2)
        self.assertTrue(self.sync())
        self.assertEqual(self.merge_calls, [merge802, merge801])

    def test_outbound_s_own_head_drift_on_a_bound_pr_isolates_the_round_from_merging(self) -> None:
        """DEV-FIX-1992273A4B060926 F1d regression (bound-PR drift variant):
        outbound's own read of a handoff-bound PR sees a `headRefOid` that
        no longer matches `candidate_sha` (a stale or racing read of a real
        drift ahead, with no Actions check to even query). `upsert_review_pr`
        already returned False for this -- correctly refusing to sync the
        PR-ready state -- but never told the rest of this same cycle not to
        trust this PR, so the two later reconciliation passes' independent,
        clean reads (which see the real, matching head) wrote a genuine
        success and auto-merge requested a merge the same round one of its
        own reads could not be trusted. This must isolate the same way --
        blocking this round's merge even though the round's other reads
        genuinely succeeded -- while an unrelated candidate still merges in
        the same round."""
        pr901 = f"https://github.com/{self.REPO}/pull/901"
        pr902 = f"https://github.com/{self.REPO}/pull/902"

        # Only this test's own candidate needs the real outbound sync; the
        # unrelated control keeps the default no-op so it does not consume
        # an extra, uninteresting round of `gh pr view` script entries.
        def outbound_for_t1_only(config, bus_state, status, repo, task, **kwargs):
            if task.get("id") != "OUTBOUND-HEAD-DRIFT":
                return False
            return self._REAL_UPSERT_REVIEW_PR(config, bus_state, status, repo, task, **kwargs)

        self.enterContext(
            mock.patch.object(github_bus, "upsert_review_pr", side_effect=outbound_for_t1_only)
        )

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("OUTBOUND-HEAD-DRIFT"),
            "candidate_sha": self.SHA1, "candidate_branch": "codex/outbound-head-drift",
            "pr_url": pr901, "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("UNRELATED-HEALTHY-3"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/unrelated-healthy-3",
            "pr_url": pr902, "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        healthy1 = self.observation(url=pr901, branch="codex/outbound-head-drift", head=self.SHA1, ci="success")
        drifted1 = dict(healthy1, headRefOid=self.DRIFT_SHA, statusCheckRollup=[])
        healthy2 = self.observation(url=pr902, branch="codex/unrelated-healthy-3", head=self.SHA2, ci="success")
        merge901 = ["pr", "merge", "901", "--repo", self.REPO, "--auto", "--squash"]
        merge902 = ["pr", "merge", "902", "--repo", self.REPO, "--auto", "--squash"]

        # Round 1: only outbound's own read (the first of #901's three
        # reads this cycle: outbound, then the two reconciliation passes)
        # sees the drifted head; both reconciliation passes make their own,
        # independent read and see the real, matching head. #901 must not
        # merge this round; #902, wholly unrelated, merges this round.
        self.queue_view(901, drifted1, healthy1, healthy1)
        self.queue_view(902, healthy2, healthy2, healthy2)
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("OUTBOUND-HEAD-DRIFT")["ci_status"], "success")
        self.assertEqual(self.merge_calls, [merge902])

        # Round 2: outbound and both reconciliation passes, plus the
        # auto-merge gate's own re-read, all see the real head (4 calls).
        # Only now does #901 merge.
        self.queue_view(901, healthy1, healthy1, healthy1, healthy1)
        self.queue_view(902, healthy2, healthy2)
        self.assertTrue(self.sync())
        self.assertEqual(self.merge_calls, [merge902, merge901])

    def test_review_fetch_failure_isolates_the_candidate_from_merge_and_recovers_next_round(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 regression: both reconciliation passes
        succeed for a candidate, but fetching its PR reviews this cycle fails
        (a single-candidate 404). It must not be merged on a prior round's
        now-unconfirmed green light this round, while an unrelated healthy
        candidate still merges in the same round; once reviews can be read
        again, the first candidate merges the next round."""
        pr601 = f"https://github.com/{self.REPO}/pull/601"
        pr602 = f"https://github.com/{self.REPO}/pull/602"

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("REVIEW-FETCH-FAILS"),
            "candidate_sha": self.SHA1, "candidate_branch": "codex/review-fail",
            "pr_url": pr601, "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("UNRELATED-SUCCESS"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/unrelated",
            "pr_url": pr602, "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        obs1 = self.observation(url=pr601, branch="codex/review-fail", head=self.SHA1, ci="success")
        obs2 = self.observation(url=pr602, branch="codex/unrelated", head=self.SHA2, ci="success")
        merge601 = ["pr", "merge", "601", "--repo", self.REPO, "--auto", "--squash"]
        merge602 = ["pr", "merge", "602", "--repo", self.REPO, "--auto", "--squash"]

        # Round 1: both reconciliation passes for #601 succeed (2 `pr view`
        # calls, no 3rd -- auto-merge never reaches it because the review
        # fetch below marks it unverified this cycle before auto-merge
        # runs). #602 is unrelated and fully healthy: 2 reconciliation calls
        # plus the auto-merge head/CI re-check, and it merges this round.
        self.queue_view(601, obs1, obs1)
        self.queue_reviews(601, subprocess.CompletedProcess(
            ["gh"], 1, "", "gh: Not Found (HTTP 404) -- contact fake+leak@example.com for help",
        ))
        self.queue_view(602, obs2, obs2, obs2)
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("REVIEW-FETCH-FAILS")["ci_status"], "success")
        self.assertEqual(self.merge_calls, [merge602])
        review_deferred = [row for row in self.read_logs() if row["type"] == "github_pr_reviews_sync_deferred"]
        self.assertEqual(len(review_deferred), 1)
        self.assertEqual(review_deferred[0]["task_id"], "REVIEW-FETCH-FAILS")
        self.assertIn("github_http_404", review_deferred[0]["message"])
        self.assertNotIn("@", review_deferred[0]["message"])
        self.assertNotIn("example.com", review_deferred[0]["message"])
        auto_merge_logs = [row for row in self.read_logs() if row["task_id"] == "REVIEW-FETCH-FAILS"
                            and str(row["type"]).startswith("candidate_auto_merge")]
        self.assertEqual(auto_merge_logs, [], "an unverified candidate must not reach the auto-merge stage at all")

        # Round 2: reviews can be read again (unscripted -> no reviews, no
        # error) and reconciliation reconfirms the same, already-recorded
        # state, so #601 is no longer unverified and now merges. #602 is
        # already merged, so its auto-merge pass short-circuits before any
        # further `gh` call (only the 2 reconciliation `pr view` calls).
        self.queue_view(601, obs1, obs1, obs1)
        self.queue_view(602, obs2, obs2)
        self.assertTrue(self.sync())
        self.assertEqual(self.merge_calls, [merge602, merge601])

    def test_real_ready_write_failure_this_round_is_not_overridden_by_a_later_read(self) -> None:
        """DEV-FIX-1992273A4B060926 F1: this round's real `upsert_review_pr`
        observes the bound PR still a draft and sends `pr ready`, which
        GitHub rejects (HTTP 422). The two reconciliation passes that run
        later in the same cycle each take their own fresh `pr view` read,
        which (as GitHub can genuinely disagree with a write that just
        failed) reports `isDraft: False` -- that later read must not be
        trusted as proof the failed write no longer matters. Only once a
        later round's own `upsert_review_pr` call observes `isDraft: False`
        with no failed write of its own does the candidate merge."""
        self.enterContext(
            mock.patch.object(github_bus, "upsert_review_pr", side_effect=self._REAL_UPSERT_REVIEW_PR)
        )
        pr1 = f"https://github.com/{self.REPO}/pull/1"
        t1 = {
            "id": "READY-WRITE-FAILS", "title": "t", "phase": "test", "summary_zh": "t",
            "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
            "depends_on": [], "artifacts": [], "acceptance": [],
            "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
            "candidate_generation": "gen-1",
            "candidate_review_handoff": {
                "owner": "Claude2", "reviewer": "Codex", "candidate_sha": self.SHA1,
                "candidate_branch": "claude/t1", "candidate_generation": "gen-1",
            },
            "candidate_sha": self.SHA1, "candidate_branch": "claude/t1",
            "reviewed_sha": self.SHA1, "pr_url": pr1,
        }
        self.write_tasks([t1])

        def obs(draft: bool) -> dict[str, Any]:
            observation = self.observation(url=pr1, branch="claude/t1", head=self.SHA1, ci="success")
            observation["isDraft"] = draft
            return observation

        merge1 = ["pr", "merge", "1", "--repo", self.REPO, "--auto", "--squash"]

        # Round 1: outbound's own view sees the PR still a draft and tries
        # `pr ready`, which GitHub rejects. The two reconciliation passes
        # each re-read it afterward as no longer a draft (3 `pr view` calls
        # total) -- auto-merge never reaches its own read because the
        # failed `pr ready` already marked this candidate unverified.
        self.queue_view(1, obs(True), obs(False), obs(False))
        self.queue_ready(1, subprocess.CompletedProcess(
            ["gh", "pr", "ready", "1", "--repo", self.REPO], 1, "",
            "gh: Unprocessable Entity (HTTP 422)",
        ))
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("READY-WRITE-FAILS")["ci_status"], "success")
        self.assertEqual(self.merge_calls, [])
        failed_logs = [row for row in self.read_logs() if row["type"] == "github_review_pr_failed"]
        self.assertEqual([row["task_id"] for row in failed_logs], ["READY-WRITE-FAILS"])
        auto_merge_logs = [
            row for row in self.read_logs()
            if row["task_id"] == "READY-WRITE-FAILS" and str(row["type"]).startswith("candidate_auto_merge")
        ]
        self.assertEqual(auto_merge_logs, [], "an unverified candidate must not reach the auto-merge stage at all")

        # Round 2: the PR is genuinely no longer a draft and outbound's own
        # observation confirms it without any failed write of its own, so
        # the candidate is no longer unverified and now merges (outbound +
        # 2 reconciliation passes + auto-merge's own re-check = 4 reads).
        self.queue_view(1, obs(False), obs(False), obs(False), obs(False))
        self.assertTrue(self.sync())
        self.assertEqual(self.merge_calls, [merge1])

    def test_review_fetch_malformed_shape_isolates_the_candidate_from_merge_and_recovers_next_round(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 regression: `gh` exits 0 for the
        reviews fetch but returns `null` -- a successful exit carrying a
        malformed shape, distinct from the 404 read error covered by
        `test_review_fetch_failure_isolates_the_candidate_from_merge_and_recovers_next_round`.
        This must isolate exactly the same way: the candidate is not merged
        on this round's now-unconfirmed green light, an unrelated healthy
        candidate still merges, and the next round recovers it."""
        pr801 = f"https://github.com/{self.REPO}/pull/801"
        pr802 = f"https://github.com/{self.REPO}/pull/802"

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("REVIEW-FETCH-MALFORMED"),
            "candidate_sha": self.SHA1, "candidate_branch": "codex/review-malformed",
            "pr_url": pr801, "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("UNRELATED-SUCCESS-2"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/unrelated-2",
            "pr_url": pr802, "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        obs1 = self.observation(url=pr801, branch="codex/review-malformed", head=self.SHA1, ci="success")
        obs2 = self.observation(url=pr802, branch="codex/unrelated-2", head=self.SHA2, ci="success")
        merge801 = ["pr", "merge", "801", "--repo", self.REPO, "--auto", "--squash"]
        merge802 = ["pr", "merge", "802", "--repo", self.REPO, "--auto", "--squash"]

        self.queue_view(801, obs1, obs1)
        self.queue_reviews(801, None)
        self.queue_view(802, obs2, obs2, obs2)
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("REVIEW-FETCH-MALFORMED")["ci_status"], "success")
        self.assertEqual(self.merge_calls, [merge802])
        review_deferred = [row for row in self.read_logs() if row["type"] == "github_pr_reviews_sync_deferred"]
        self.assertEqual(len(review_deferred), 1)
        self.assertEqual(review_deferred[0]["task_id"], "REVIEW-FETCH-MALFORMED")
        self.assertIn("malformed_response", review_deferred[0]["message"])
        auto_merge_logs = [row for row in self.read_logs() if row["task_id"] == "REVIEW-FETCH-MALFORMED"
                            and str(row["type"]).startswith("candidate_auto_merge")]
        self.assertEqual(auto_merge_logs, [], "an unverified candidate must not reach the auto-merge stage at all")

        # Round 2: reviews read cleanly (unscripted -> no reviews, no error)
        # and reconciliation reconfirms the same state, so #801 recovers and
        # merges; #802 is already merged and short-circuits before any
        # further `gh` call.
        self.queue_view(801, obs1, obs1, obs1)
        self.queue_view(802, obs2, obs2)
        self.assertTrue(self.sync())
        self.assertEqual(self.merge_calls, [merge802, merge801])

    def test_bound_candidate_head_mismatch_isolates_reviews_and_merge_until_a_round_reconfirms_identity(self) -> None:
        """DEV-FIX-1992273A4B060926 F1: a BOUND (`pr_url` set) candidate's
        observation cannot confirm its head this round -- a null/garbled
        `headRefOid` lands in the same branch as a legitimate post-handoff
        WIP push, and previously only that latter case was isolated: the
        former still let `poll_pr_reviews` act on the cached PR number as if
        this round had just reconfirmed it, natively reopening the task on a
        CHANGES_REQUESTED review genuinely attached to the right candidate
        commit, even though this round's own reconciliation never actually
        reconfirmed the PR belonged to this candidate at all. The formal
        `pr_url` binding must survive (unlike the unbound case), but the
        queued review must stay unprocessed until a later round reconfirms
        the head -- at which point the exact same review is finally,
        correctly acted on."""
        pr1 = f"https://github.com/{self.REPO}/pull/1"
        pr602 = f"https://github.com/{self.REPO}/pull/602"

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("BOUND-HEAD-MISMATCH"),
            "candidate_sha": self.SHA1, "candidate_branch": "claude/t1",
            "pr_url": pr1, "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("UNRELATED-HEALTHY-CONTROL"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/unrelated-healthy",
            "pr_url": pr602, "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        null_head = {
            "url": pr1, "state": "OPEN", "isDraft": False,
            "baseRefName": "dev", "headRefName": "claude/t1", "headRefOid": "",
            "mergeStateStatus": "CLEAN", "mergeCommit": None,
            "statusCheckRollup": [
                {"status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "https://ci.example.invalid/1"}
            ],
        }
        matching = self.observation(url=pr1, branch="claude/t1", head=self.SHA1, ci="success")
        healthy = self.observation(url=pr602, branch="codex/unrelated-healthy", head=self.SHA2, ci="success")
        merge602 = ["pr", "merge", "602", "--repo", self.REPO, "--auto", "--squash"]

        # A CHANGES_REQUESTED review genuinely attached to the right
        # candidate commit, staged for whenever it is actually read.
        self.queue_reviews(1, [{
            "id": 1, "user": {"login": "Codex"}, "state": "CHANGES_REQUESTED", "commit_id": self.SHA1,
        }])

        # Round 1: both reconciliation passes for #1 observe a null
        # headRefOid; #602 is unrelated and fully healthy.
        self.queue_view(1, null_head, null_head)
        self.queue_view(602, healthy, healthy, healthy)
        self.assertTrue(self.sync())
        t1_after_round1 = self.read_task("BOUND-HEAD-MISMATCH")
        self.assertEqual(
            t1_after_round1["status"], "integrating",
            "an unconfirmed head must not let the queued review reopen the task this round",
        )
        self.assertNotIn("ci_sha", t1_after_round1)
        self.assertEqual(self.merge_calls, [merge602])
        mismatch_logs = [row for row in self.read_logs() if row["type"] == "github_candidate_head_mismatch"]
        self.assertEqual({row["task_id"] for row in mismatch_logs}, {"BOUND-HEAD-MISMATCH"})

        # Round 2: both reconciliation passes now confirm the real head --
        # the still-outstanding, never-consumed review is finally read and
        # natively reopens the task.
        self.queue_view(1, matching, matching)
        self.queue_view(602, healthy, healthy)
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("BOUND-HEAD-MISMATCH")["status"], "in_progress")

    def test_bound_candidate_head_mismatch_in_only_the_second_reconciliation_pass_still_blocks_merge(self) -> None:
        """DEV-FIX-1992273A4B060926 F1: the first reconciliation pass this
        round confirms a genuine green CI (a real, legitimate transaction)
        and reviews are empty, but the SECOND reconciliation pass this same
        round can no longer confirm the PR's head. Auto-merge must not act
        on the CI success this round just wrote -- not even by re-resolving
        and re-observing the PR itself -- because this round never finished
        reconfirming the candidate's identity; recording both an unverified
        mismatch marker and a trusted auto-merge green light for the same
        round would be self-contradictory evidence."""
        pr1 = f"https://github.com/{self.REPO}/pull/1"

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("SECOND-PASS-HEAD-MISMATCH"),
            "candidate_sha": self.SHA1, "candidate_branch": "claude/t1",
            "pr_url": pr1, "reviewed_sha": self.SHA1,
        }
        self.write_tasks([t1])

        matching = self.observation(url=pr1, branch="claude/t1", head=self.SHA1, ci="success")
        null_head = {**matching, "headRefOid": ""}

        self.queue_view(1, matching, null_head)
        self.assertTrue(self.sync())
        t1_after = self.read_task("SECOND-PASS-HEAD-MISMATCH")
        self.assertEqual(t1_after["ci_status"], "success", "the first pass's genuine CI confirmation is still recorded")
        self.assertEqual(
            self.merge_calls, [],
            "a round whose second reconciliation pass could not reconfirm identity must not request a merge",
        )

    def test_unbound_candidate_whose_cached_pr_fails_to_verify_re_searches_instead_of_sticking_forever(self) -> None:
        """DEV-FIX-1992273A4B060926 F1: an unbound (no `pr_url`) candidate's
        cached PR number came from an earlier branch search. `candidate_pr_for_task`
        writes that number into the cache before this round's observation
        can confirm it; once GitHub's `pr view` of exactly that cached
        number fails (malformed/null JSON, a 404, …), the cache must be
        evicted so the very next reconciliation pass -- even still within
        this same round -- falls back to a fresh branch search that can now
        resolve the real PR, instead of repeating the same unverifiable
        cached number forever. The round that resolves it still does not
        merge: this candidate's identity was unconfirmed earlier in this
        same cycle, so auto-merge defers it to the round after."""
        pr1 = f"https://github.com/{self.REPO}/pull/1"

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("UNBOUND-CACHE-FAILS-TO-VERIFY"),
            "candidate_sha": self.SHA1, "candidate_branch": "claude/t1", "reviewed_sha": self.SHA1,
        }
        self.write_tasks([t1])
        self.bus_state_path.write_text(json.dumps({
            "tasks": {
                "UNBOUND-CACHE-FAILS-TO-VERIFY": {
                    "review_pr": {"number": 77, "branch": "claude/t1", "head_sha": self.SHA1},
                },
            },
            "processed_review_ids": [], "processed_comment_ids": [], "processed_webhook_deliveries": [],
        }), encoding="utf-8")

        resolved = self.observation(url=pr1, branch="claude/t1", head=self.SHA1, ci="success")
        merge1 = ["pr", "merge", "1", "--repo", self.REPO, "--auto", "--squash"]

        # Round 1: the FIRST reconciliation pass's `pr view` of the cached
        # #77 is a malformed (null) read; the cache is evicted right there,
        # so the SECOND pass this same round already falls back to a real
        # branch search -- which resolves and records genuine green CI for
        # the real PR #1. Auto-merge still does not act on it: this
        # candidate's identity was unconfirmed earlier in this very cycle.
        self.queue_view(77, None)
        self.queue_list("claude/t1", [{
            "number": 1, "title": "t", "url": pr1, "headRefName": "claude/t1",
            "headRefOid": self.SHA1, "state": "OPEN",
        }])
        self.queue_view(1, resolved)
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("UNBOUND-CACHE-FAILS-TO-VERIFY")["ci_status"], "success")
        self.assertEqual(self.merge_calls, [], "identity was unconfirmed earlier in this same cycle; no merge yet")

        # Round 2: the now-warm, confirmed cache is reused without a fresh
        # branch search (`queue_list` is not re-queued), and -- no longer
        # unverified -- the candidate finally merges (2 reconciliation `pr
        # view` calls + 1 auto-merge head re-check).
        self.queue_view(1, resolved, resolved, resolved)
        self.assertTrue(self.sync())
        self.assertEqual(self.merge_calls, [merge1])

    def test_unbound_candidate_rejects_a_pr_list_row_that_violates_the_open_state_filter(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 10): `pr list --state open
        --head <branch>` can still come back with a row whose own `state`
        is MERGED/CLOSED (a stale/eventually-consistent read), even though
        branch, head sha and url all match this unbound candidate. That is
        not "no PR" (which would risk a duplicate `pr create`) and it is not
        a usable match either -- a historical PR that happens to share this
        branch/sha is not this candidate's own live PR. Adopting it
        previously drove `reconcile_candidate_lifecycle` to a fabricated
        `done` (a well-formed MERGED `mergeCommit.oid`) or `closed`
        transition for a candidate that was never actually bound to that
        PR. It must instead be isolated like any other malformed read, on
        every reconciliation pass, until a later round's `pr list` returns
        a genuinely OPEN row for the real PR."""
        pr77 = f"https://github.com/{self.REPO}/pull/77"
        pr1 = f"https://github.com/{self.REPO}/pull/1"

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("UNBOUND-REJECTS-NON-OPEN-LIST-ROW"),
            "candidate_sha": self.SHA1, "candidate_branch": "claude/t1",
        }
        self.write_tasks([t1])

        merged_row = {
            "number": 77, "title": "t", "url": pr77, "headRefName": "claude/t1",
            "headRefOid": self.SHA1, "state": "MERGED",
        }

        # Round 1: both reconciliation passes independently see the same
        # invalid row and must isolate it -- never adopt #77, never record
        # `done`/`closed`/CI/merge evidence, never cache a number for an
        # unbound candidate that was never actually confirmed.
        self.queue_list("claude/t1", [merged_row], [merged_row])
        self.assertFalse(self.sync())
        after_round1 = self.read_task("UNBOUND-REJECTS-NON-OPEN-LIST-ROW")
        self.assertEqual(after_round1["status"], "integrating")
        self.assertNotIn("ci_status", after_round1)
        self.assertEqual(self.merge_calls, [])
        deferred = [
            row for row in self.read_logs()
            if row["type"] == "github_candidate_sync_deferred"
            and row["task_id"] == "UNBOUND-REJECTS-NON-OPEN-LIST-ROW"
        ]
        self.assertEqual(len(deferred), 2, "both reconciliation passes this round must isolate the bad row")

        # Round 2: the real PR is now genuinely OPEN on this branch/sha.
        # Nothing from round 1's rejected row (not even its number) carries
        # forward; a fresh branch search resolves the real PR #1 and records
        # real CI evidence.
        resolved_row = {
            "number": 1, "title": "t", "url": pr1, "headRefName": "claude/t1",
            "headRefOid": self.SHA1, "state": "OPEN",
        }
        resolved = self.observation(url=pr1, branch="claude/t1", head=self.SHA1, ci="success")
        self.queue_list("claude/t1", [resolved_row])
        self.queue_view(1, resolved, resolved)
        self.assertTrue(self.sync())
        after_round2 = self.read_task("UNBOUND-REJECTS-NON-OPEN-LIST-ROW")
        self.assertEqual((after_round2["ci_sha"], after_round2["ci_status"]), (self.SHA1, "success"))
        self.assertEqual(self.merge_calls, [], "no reviewed_sha was ever recorded; this task was never merge-eligible")

    def test_unbound_candidate_whose_resolved_view_cannot_confirm_open_state_is_not_bound_or_acted_on(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 15): `pr list --state open
        --head <branch>` can resolve an unbound candidate's PR row cleanly
        (matching branch, head SHA, url, and `state: OPEN` on the list row
        itself), and `candidate_pr_for_task` caches that number before this
        round's own `pr view` of it can confirm anything. If that `pr view`
        then comes back with a `state` that is not OPEN (missing/null here;
        a stale MERGED/CLOSED view is covered by the next test) -- even
        though its own headRefOid/headRefName still match -- this is not
        the same "this round reconfirmed the OPEN PR the search just
        claimed" guarantee that every other confirmed observation gives.
        Previously this still wrote the task's permanent `pr_url` through
        the native transaction and cached the number, so `poll_pr_reviews`
        went on to query and act on *that* PR's reviews in the very same
        round -- reopening the task on a CHANGES_REQUESTED review attached
        to a PR identity this round never actually verified. It must
        instead leave `pr_url` unwritten, evict the cache, and leave the
        queued review unconsumed, while an unrelated bound+healthy
        candidate still merges in the same round. The very next round can
        then re-search and, once GitHub's view genuinely confirms OPEN,
        bind and act on the PR for real -- including consuming the
        still-outstanding review and merging."""
        pr77 = f"https://github.com/{self.REPO}/pull/77"
        pr602 = f"https://github.com/{self.REPO}/pull/602"

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("UNBOUND-VIEW-CANNOT-CONFIRM-OPEN"),
            "candidate_sha": self.SHA1, "candidate_branch": "claude/t1", "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("UNRELATED-HEALTHY-CONTROL-3"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/unrelated-healthy-3",
            "pr_url": pr602, "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        open_list_row = {
            "number": 77, "title": "t", "url": pr77, "headRefName": "claude/t1",
            "headRefOid": self.SHA1, "state": "OPEN",
        }
        null_state_view = {
            "url": pr77, "state": None, "isDraft": False,
            "baseRefName": "dev", "headRefName": "claude/t1", "headRefOid": self.SHA1,
            "mergeStateStatus": "CLEAN", "mergeCommit": None, "statusCheckRollup": [],
        }
        healthy = self.observation(url=pr602, branch="codex/unrelated-healthy-3", head=self.SHA2, ci="success")
        merge602 = ["pr", "merge", "602", "--repo", self.REPO, "--auto", "--squash"]
        merge77 = ["pr", "merge", "77", "--repo", self.REPO, "--auto", "--squash"]

        # A CHANGES_REQUESTED review genuinely attached to the right
        # candidate commit, staged for whenever #77 is actually trusted
        # enough to have its reviews queried.
        self.queue_reviews(77, [{
            "id": 1, "user": {"login": "reviewer"}, "state": "CHANGES_REQUESTED", "commit_id": self.SHA1,
        }])

        # Round 1: both reconciliation passes independently re-search (the
        # cache is evicted after the first pass's unconfirmed read) and see
        # the same OPEN list row, but the view of #77 cannot confirm OPEN
        # either time -- #77 must never be bound, and its queued review
        # must never be fetched or acted on this round.
        self.queue_list("claude/t1", [open_list_row], [open_list_row])
        self.queue_view(77, null_state_view, null_state_view)
        self.queue_view(602, healthy, healthy, healthy)
        self.assertTrue(self.sync())
        after_round1 = self.read_task("UNBOUND-VIEW-CANNOT-CONFIRM-OPEN")
        self.assertEqual(after_round1["status"], "integrating")
        self.assertNotIn("pr_url", after_round1, "an unconfirmed-OPEN view must never bind a permanent pr_url")
        self.assertNotIn("ci_status", after_round1)
        self.assertEqual(self.merge_calls, [merge602])
        unconfirmed = [
            row for row in self.read_logs()
            if row["type"] == "github_candidate_pr_identity_unconfirmed"
            and row["task_id"] == "UNBOUND-VIEW-CANNOT-CONFIRM-OPEN"
        ]
        self.assertEqual(len(unconfirmed), 2, "both reconciliation passes this round must isolate the unconfirmed view")
        review_logs = [row for row in self.read_logs() if row.get("github_pr") == 77
                       and "review" in str(row["type"])]
        self.assertEqual(review_logs, [], "an unconfirmed PR's reviews must never be fetched or acted on")

        # Round 2: GitHub's view now genuinely confirms OPEN for the same
        # #77 -- the FIRST reconciliation pass finally binds it (pr_url
        # written) and `poll_pr_reviews` (running right after) reads its
        # still-queued CHANGES_REQUESTED review for the first time ever and
        # reopens the task -- which takes it out of {review, integrating}
        # before the SECOND reconciliation pass runs, so #77 is read only
        # once more this round, not twice.
        self.queue_list("claude/t1", [open_list_row])
        confirmed_open = self.observation(url=pr77, branch="claude/t1", head=self.SHA1, ci="success")
        self.queue_view(77, confirmed_open)
        self.queue_view(602, healthy, healthy)
        self.assertTrue(self.sync())
        after_round2 = self.read_task("UNBOUND-VIEW-CANNOT-CONFIRM-OPEN")
        self.assertEqual(after_round2["status"], "in_progress", "the long-queued CHANGES_REQUESTED must finally reopen it")
        self.assertNotIn("pr_url", after_round2, "reopening discards the invalidated candidate's evidence")
        self.assertNotIn("candidate_sha", after_round2)
        self.assertEqual(self.merge_calls, [merge602], "a task reopened by review must never merge")
        self.assertNotIn(merge77, self.merge_calls)

    def test_unbound_candidate_whose_view_shows_a_historical_merged_pr_is_not_treated_as_completion_evidence(
        self,
    ) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 15): an unbound candidate's
        `pr list --state open` row can look entirely legitimate (OPEN,
        matching branch/head/url), while the immediately following `pr
        view` of that exact same, just-cached number reports a *different*,
        contradictory reality: a historical PR that happens to share this
        branch/sha, already MERGED, with a well-formed (but entirely
        speculative, from this candidate's perspective) `mergeCommit.oid`.
        Because that oid is well-formed hex, it previously passed the
        existing oid-format guard and was recorded straight through as
        this candidate's own completion evidence (`done` + `merge_sha`) --
        even though this PR's identity was never actually confirmed as
        belonging to this candidate (the list and view contradict each
        other about its very state). It must instead be isolated like any
        other unverifiable read, with the cache evicted so a later round's
        fresh search can resolve the real PR."""
        pr77 = f"https://github.com/{self.REPO}/pull/77"
        pr602 = f"https://github.com/{self.REPO}/pull/602"
        FAKE_MERGE_OID = "8" * 40

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("UNBOUND-STALE-MERGED-VIEW-NOT-TRUSTED"),
            "candidate_sha": self.SHA1, "candidate_branch": "claude/t1", "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("UNRELATED-HEALTHY-CONTROL-4"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/unrelated-healthy-4",
            "pr_url": pr602, "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        open_list_row = {
            "number": 77, "title": "t", "url": pr77, "headRefName": "claude/t1",
            "headRefOid": self.SHA1, "state": "OPEN",
        }
        stale_merged_view = {
            "url": pr77, "state": "MERGED", "isDraft": False,
            "headRefName": "claude/t1", "headRefOid": self.SHA1,
            "mergeStateStatus": "CLEAN", "mergeCommit": {"oid": FAKE_MERGE_OID}, "statusCheckRollup": [],
        }
        healthy = self.observation(url=pr602, branch="codex/unrelated-healthy-4", head=self.SHA2, ci="success")
        merge602 = ["pr", "merge", "602", "--repo", self.REPO, "--auto", "--squash"]

        # Round 1: both reconciliation passes re-search (cache evicted after
        # the first unverifiable read) and see the same OPEN list row, but
        # the view of #77 reports it as already (speculatively) MERGED.
        self.queue_list("claude/t1", [open_list_row], [open_list_row])
        self.queue_view(77, stale_merged_view, stale_merged_view)
        self.queue_view(602, healthy, healthy, healthy)
        self.assertTrue(self.sync())
        after_round1 = self.read_task("UNBOUND-STALE-MERGED-VIEW-NOT-TRUSTED")
        self.assertEqual(after_round1["status"], "integrating", "must not be fabricated into `done`")
        self.assertNotIn("merge_sha", after_round1)
        self.assertNotIn("pr_url", after_round1)
        self.assertNotIn("ci_status", after_round1)
        self.assertEqual(self.merge_calls, [merge602])

        # Round 2: the real PR is genuinely OPEN on this branch/sha under a
        # different number -- nothing from round 1's untrusted MERGED read
        # (not even its number) carries forward.
        pr1 = f"https://github.com/{self.REPO}/pull/1"
        resolved_row = {
            "number": 1, "title": "t", "url": pr1, "headRefName": "claude/t1",
            "headRefOid": self.SHA1, "state": "OPEN",
        }
        resolved = self.observation(url=pr1, branch="claude/t1", head=self.SHA1, ci="success")
        merge1 = ["pr", "merge", "1", "--repo", self.REPO, "--auto", "--squash"]
        self.queue_list("claude/t1", [resolved_row])
        self.queue_view(1, resolved, resolved, resolved)
        self.queue_view(602, healthy, healthy)
        self.assertTrue(self.sync())
        after_round2 = self.read_task("UNBOUND-STALE-MERGED-VIEW-NOT-TRUSTED")
        self.assertEqual((after_round2["ci_sha"], after_round2["ci_status"]), (self.SHA1, "success"))
        self.assertEqual(after_round2["pr_url"], pr1)
        self.assertEqual(self.merge_calls, [merge602, merge1], "the real PR, once verified, merges normally")

    def test_bound_candidate_draft_checkpoint_only_ci_is_not_recorded_as_success_or_merged(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 15), through the real board
        transaction: a bound PR is no longer draft (`isDraft: False`), but
        the only check that has reported so far is the draft-checkpoint
        shortcut (skills/candidate-lifecycle.md step 1; `.github/workflows/
        ci-integ.yml`'s aggregate job short-circuits for a draft PR) --
        full CI has not actually run on this head yet. Recording this as
        `ci_status: success` and requesting an auto-merge on it would claim
        CI evidence the candidate was never actually tested against. An
        unrelated, genuinely green control candidate still merges in the
        same round. Once the real aggregate `ci-integ` check actually
        appears, success is recorded and a merge is requested exactly
        once."""
        pr1 = f"https://github.com/{self.REPO}/pull/1"
        pr602 = f"https://github.com/{self.REPO}/pull/602"

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("DRAFT-CHECKPOINT-ONLY-CI"),
            "candidate_sha": self.SHA1, "candidate_branch": "codex/draft-checkpoint-only",
            "pr_url": pr1, "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("UNRELATED-HEALTHY-CONTROL-5"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/unrelated-healthy-5",
            "pr_url": pr602, "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        checkpoint_only = {
            "url": pr1, "state": "OPEN", "isDraft": False,
            "baseRefName": "dev", "headRefName": "codex/draft-checkpoint-only", "headRefOid": self.SHA1,
            "mergeStateStatus": "CLEAN", "mergeCommit": None,
            "statusCheckRollup": [{
                "name": "ci-integ (draft checkpoint)", "workflowName": "CI (integration trunk)",
                "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "",
            }],
        }
        healthy = self.observation(url=pr602, branch="codex/unrelated-healthy-5", head=self.SHA2, ci="success")
        merge602 = ["pr", "merge", "602", "--repo", self.REPO, "--auto", "--squash"]
        merge1 = ["pr", "merge", "1", "--repo", self.REPO, "--auto", "--squash"]

        # Round 1: the draft-checkpoint check is the only evidence so far.
        self.queue_view(1, checkpoint_only, checkpoint_only)
        self.queue_view(602, healthy, healthy, healthy)
        self.assertTrue(self.sync())
        after_round1 = self.read_task("DRAFT-CHECKPOINT-ONLY-CI")
        self.assertEqual(after_round1["ci_status"], "running", "a draft-checkpoint-only rollup must not resolve to success")
        self.assertEqual(self.merge_calls, [merge602])
        self.assertNotIn(merge1, self.merge_calls)

        # Round 2: the real four required checks have now reported with
        # matching workflow provenance -- only then is success recorded and a
        # merge requested, exactly once.
        full_ci = self.observation(
            url=pr1, branch="codex/draft-checkpoint-only", head=self.SHA1, ci="success",
        )
        self.queue_view(1, full_ci, full_ci, full_ci)
        self.queue_view(602, healthy, healthy)
        self.assertTrue(self.sync())
        after_round2 = self.read_task("DRAFT-CHECKPOINT-ONLY-CI")
        self.assertEqual(after_round2["ci_status"], "success")
        self.assertEqual(self.merge_calls, [merge602, merge1])

    def test_real_outbound_sync_does_not_bypass_the_unbound_pr_identity_gate(self) -> None:
        """DEV-FIX-1992273A4B060926 F4: every other test in this class
        mocks `upsert_review_pr` out entirely (`setUp`'s `return_value=False`
        patch) -- it is a separate concern (outbound PR creation/ready,
        already covered by `BoundCandidatePRReadinessTests`), and leaving
        it mocked keeps those tests' call-count math tractable. This test
        restores the REAL `upsert_review_pr` on top of that mock for one
        full `sync_github_bus` round, to prove F1's new unbound-identity
        gate holds up when the genuine outbound sync step runs first in
        the same round, not only when a test harness routes around it.
        `branch_has_diff` is mocked (not git) so the real outbound sync's
        own no-commits-yet path is deterministic. An unbound, genuinely
        healthy candidate (resolved the same way `NO-PR-URL-BRANCH-LOOKUP`
        is in the very first test of this class) still merges in the same
        round, proving the restored outbound step does not interfere with
        a clean candidate either."""
        self.enterContext(
            mock.patch.object(github_bus, "upsert_review_pr", side_effect=self._REAL_UPSERT_REVIEW_PR)
        )
        branch_has_diff_mock = self.enterContext(
            mock.patch.object(github_bus, "branch_has_diff", return_value=False)
        )
        # The real `upsert_review_pr` builds its PR body from the
        # `review_pr` template before it ever reaches `branch_has_diff` --
        # without this config it raised `GitHubBusError("Missing
        # github_bus template config for review_pr")` for both tasks,
        # caught by `sync_outbound`'s own per-candidate isolation and
        # logged as `github_review_pr_failed`, so this test passed without
        # ever actually exercising the real no-commits-yet path it claims
        # to drive (DEV-FIX-1992273A4B060926 F4).
        self.config["github_bus"]["templates"] = {
            "review_pr": "tools/development-orchestrator/templates/github_review_pr.md",
        }

        pr77 = f"https://github.com/{self.REPO}/pull/77"
        pr2 = f"https://github.com/{self.REPO}/pull/2"

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("REAL-OUTBOUND-UNBOUND-VIEW-UNCONFIRMED"),
            "candidate_sha": self.SHA1, "candidate_branch": "claude/t1", "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("REAL-OUTBOUND-HEALTHY-CONTROL"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/healthy", "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        open_list_row = {
            "number": 77, "title": "t", "url": pr77, "headRefName": "claude/t1",
            "headRefOid": self.SHA1, "state": "OPEN",
        }
        null_state_view = {
            "url": pr77, "state": None, "isDraft": False,
            "baseRefName": "dev", "headRefName": "claude/t1", "headRefOid": self.SHA1,
            "mergeStateStatus": "CLEAN", "mergeCommit": None, "statusCheckRollup": [],
        }
        resolved_row = {
            "number": 2, "title": "t", "url": pr2, "headRefName": "codex/healthy",
            "headRefOid": self.SHA2, "state": "OPEN",
        }
        healthy = self.observation(url=pr2, branch="codex/healthy", head=self.SHA2, ci="success")
        merge2 = ["pr", "merge", "2", "--repo", self.REPO, "--auto", "--squash"]

        # The real `upsert_review_pr` runs first for both tasks; with
        # `branch_has_diff` mocked False it takes the no-commits-yet path
        # for each (no `gh` call of its own), then resets the board cache
        # to an unbound placeholder -- exactly the state reconciliation's
        # own branch search must already cope with on a cold cache.
        self.queue_list("claude/t1", [open_list_row], [open_list_row])
        self.queue_view(77, null_state_view, null_state_view)
        self.queue_list("codex/healthy", [resolved_row])
        self.queue_view(2, healthy, healthy, healthy)
        self.assertTrue(self.sync())

        after_round1 = self.read_task("REAL-OUTBOUND-UNBOUND-VIEW-UNCONFIRMED")
        self.assertEqual(after_round1["status"], "integrating")
        self.assertNotIn("pr_url", after_round1, "an unconfirmed-OPEN view must never bind a permanent pr_url")
        self.assertNotIn("ci_status", after_round1)
        self.assertEqual(self.merge_calls, [merge2])
        unconfirmed = [
            row for row in self.read_logs()
            if row["type"] == "github_candidate_pr_identity_unconfirmed"
            and row["task_id"] == "REAL-OUTBOUND-UNBOUND-VIEW-UNCONFIRMED"
        ]
        self.assertEqual(len(unconfirmed), 2)
        self.assertEqual(
            (self.read_task("REAL-OUTBOUND-HEALTHY-CONTROL")["ci_sha"],
             self.read_task("REAL-OUTBOUND-HEALTHY-CONTROL")["ci_status"]),
            (self.SHA2, "success"),
        )
        # Both tasks must have actually reached the real no-commits-yet
        # branch under test, not short-circuited earlier by a missing
        # template config (DEV-FIX-1992273A4B060926 F4).
        self.assertEqual(branch_has_diff_mock.call_count, 2)
        self.assertEqual(
            [row["task_id"] for row in self.read_logs() if row["type"] == "github_review_pr_failed"], [],
        )

    def test_a_pr_resolved_only_in_the_second_reconciliation_pass_is_not_merged_before_its_reviews_are_checked(
        self,
    ) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 8): an unbound (no `pr_url`)
        candidate's PR cannot be resolved on the FIRST reconciliation pass
        this round (e.g. a transient `pr list` read missing `headRefOid`),
        so `poll_pr_reviews` -- which runs between the two reconciliation
        passes -- finds no cached PR number yet and never checks this PR's
        reviews this round. The SECOND reconciliation pass this same round
        then resolves the PR and writes a genuine green CI. Before this
        fix, auto-merge (which re-resolves the PR independently, after the
        cache is warm) still requested a merge this same round even though
        this PR's reviews -- which include an outstanding CHANGES_REQUESTED
        -- were never actually read this round. The candidate must not
        merge until a round where its reviews were genuinely checked; an
        unrelated, already-bound healthy candidate still merges in the
        same round."""
        pr1 = f"https://github.com/{self.REPO}/pull/1"
        pr602 = f"https://github.com/{self.REPO}/pull/602"

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("LATE-BOUND-PR"),
            "candidate_sha": self.SHA1, "candidate_branch": "codex/late-bound-pr", "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("UNRELATED-HEALTHY"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/unrelated-healthy",
            "pr_url": pr602, "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        missing_head_oid = {
            "number": 1, "headRefName": "codex/late-bound-pr", "headRefOid": "",
            "url": pr1, "state": "OPEN",
        }
        resolved = {
            "number": 1, "headRefName": "codex/late-bound-pr", "headRefOid": self.SHA1,
            "url": pr1, "state": "OPEN",
        }
        obs1 = self.observation(url=pr1, branch="codex/late-bound-pr", head=self.SHA1, ci="success")
        obs2 = self.observation(url=pr602, branch="codex/unrelated-healthy", head=self.SHA2, ci="success")
        merge1 = ["pr", "merge", "1", "--repo", self.REPO, "--auto", "--squash"]
        merge602 = ["pr", "merge", "602", "--repo", self.REPO, "--auto", "--squash"]

        # Round 1: the first reconciliation pass's `pr list` can't resolve
        # #1 (missing headRefOid), so poll_pr_reviews makes no `.../reviews`
        # call for it at all. The second pass then resolves and records a
        # genuine green CI -- but auto-merge must not act on it this round,
        # since this round never actually checked #1's reviews.
        self.queue_list("codex/late-bound-pr", [missing_head_oid], [resolved])
        self.queue_view(1, obs1)
        self.queue_view(602, obs2, obs2, obs2)
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("LATE-BOUND-PR")["ci_status"], "success")
        self.assertEqual(self.merge_calls, [merge602], "the late-bound candidate must not merge before its reviews were checked")
        auto_merge_logs = [row for row in self.read_logs() if row["task_id"] == "LATE-BOUND-PR"
                            and str(row["type"]).startswith("candidate_auto_merge")]
        self.assertEqual(auto_merge_logs, [], "an unverified candidate must not reach the auto-merge stage at all")

        # Round 2: the PR is now cached, so this round's reviews ARE
        # checked -- and find an outstanding CHANGES_REQUESTED, which
        # reopens the task before it could ever be merged on the stale
        # green light from round 1.
        self.queue_view(1, obs1)
        self.queue_reviews(1, [{
            "id": 1, "user": {"login": "ajoe734"}, "state": "CHANGES_REQUESTED", "commit_id": self.SHA1,
        }])
        self.queue_view(602, obs2, obs2)
        self.assertTrue(self.sync())
        self.assertEqual(self.read_task("LATE-BOUND-PR")["status"], "in_progress")
        self.assertEqual(self.merge_calls, [merge602], "the candidate must never have been merged")

    def test_one_candidate_fails_three_consecutive_rounds_then_recovers_alongside_an_error_free_control(self) -> None:
        """DEV-FIX-1992273A4B060926 F4: a candidate whose GitHub read fails
        on every attempt for three consecutive sync rounds must never be
        merged or recorded as green during that time, while an unrelated,
        error-free candidate is still genuinely re-checked every single
        round (not merely cached) and generates exactly one native
        auto-merge transaction for its generation across all four rounds.
        The failing candidate recovers on round four."""
        pr701 = f"https://github.com/{self.REPO}/pull/701"
        pr702 = f"https://github.com/{self.REPO}/pull/702"

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        failing = {
            **base_task("THREE-ROUND-FAILURE"),
            "candidate_sha": self.SHA1, "candidate_branch": "codex/three-round-failure",
            "pr_url": pr701, "reviewed_sha": self.SHA1,
        }
        control = {
            **base_task("ERROR-FREE-CONTROL"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/error-free-control",
            "pr_url": pr702, "reviewed_sha": self.SHA2,
        }
        self.write_tasks([failing, control])

        healthy = self.observation(url=pr702, branch="codex/error-free-control", head=self.SHA2, ci="success")
        recovered = self.observation(url=pr701, branch="codex/three-round-failure", head=self.SHA1, ci="success")
        merge701 = ["pr", "merge", "701", "--repo", self.REPO, "--auto", "--squash"]
        merge702 = ["pr", "merge", "702", "--repo", self.REPO, "--auto", "--squash"]

        # Rounds 1-3: every read for #701 (both reconciliation passes) comes
        # back malformed; the control candidate #702 is read fresh and
        # genuinely re-confirmed every round with no error at all. #702
        # merges once, in round 1; rounds 2-3 short-circuit before any
        # further `gh` call for it because it is already merged.
        self.queue_view(701, None, None)
        self.queue_view(702, healthy, healthy, healthy)
        self.assertTrue(self.sync())
        self.assertEqual(self.merge_calls, [merge702])

        # Rounds 2 and 3 record no new board state anywhere (the failing
        # read defers again; the control is already fully synced and
        # unchanged), so `sync_github_bus` itself reports no change -- the
        # scripted calls below are what prove every round still genuinely
        # re-read both candidates rather than skipping them.
        self.queue_view(701, None, None)
        self.queue_view(702, healthy, healthy)
        self.assertFalse(self.sync())
        self.assertEqual(self.merge_calls, [merge702], "the control must not be re-transacted")

        self.queue_view(701, None, None)
        self.queue_view(702, healthy, healthy)
        self.assertFalse(self.sync())
        self.assertEqual(self.merge_calls, [merge702], "the control must not be re-transacted")

        failure_rounds = self.read_task("THREE-ROUND-FAILURE")
        self.assertNotIn("ci_sha", failure_rounds)
        self.assertNotIn("ci_status", failure_rounds)
        deferred = [row for row in self.read_logs() if row["type"] == "github_candidate_sync_deferred"]
        self.assertEqual(len(deferred), 6, "both reconciliation passes defer, every round, for 3 rounds")
        self.assertTrue(all(row["task_id"] == "THREE-ROUND-FAILURE" for row in deferred))
        control_errors = [
            row for row in self.read_logs()
            if row["task_id"] == "ERROR-FREE-CONTROL"
            and ("deferred" in str(row["type"]) or "failed" in str(row["type"]))
        ]
        self.assertEqual(control_errors, [], "the error-free control must never log a defer/failure event")

        # Round 4: the read recovers; both reconciliation passes agree on
        # the same new state (one native transaction) and auto-merge now
        # requests #701's merge, the one native transaction this recovery
        # ever needed.
        self.queue_view(701, recovered, recovered, recovered)
        self.queue_view(702, healthy, healthy)
        self.assertTrue(self.sync())
        self.assertEqual(self.merge_calls, [merge702, merge701])
        self.assertEqual(self.read_task("THREE-ROUND-FAILURE")["ci_status"], "success")

    def test_unbound_candidate_with_a_stale_pr_cache_self_heals_via_branch_search_while_a_bound_failure_recovers(
        self,
    ) -> None:
        """DEV-FIX-1992273A4B060926 F4 (round 7): drive the real entry point
        with the exact two-candidate shape repeatedly asked for across prior
        rounds' reopens: one candidate bound to its PR by `pr_url` whose
        every GitHub read fails for three consecutive rounds before
        recovering on round four, and a second, unbound candidate (no
        `pr_url`) whose board cache starts pointing at a stale PR number on
        the same branch but the WRONG head SHA -- `cached_pr_matches_candidate`
        must reject that stale entry and fall back to the real branch
        search exactly once, after which the freshly-found PR is cached and
        reused. A real `run_task_board_command` counting wrapper (not the
        `merge_calls` proxy) proves the native `reconcile-candidate`
        transaction fires exactly once per candidate's generation across all
        four rounds, not once per round."""
        from control_plane.usecases import task_board_commands

        pr701 = f"https://github.com/{self.REPO}/pull/701"
        pr2 = f"https://github.com/{self.REPO}/pull/2"
        STALE_SHA = "8" * 40

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        bound_failing = {
            **base_task("BOUND-FAILS-THREE-ROUNDS"),
            "candidate_sha": self.SHA1, "candidate_branch": "codex/bound-fails-three-rounds",
            "pr_url": pr701, "reviewed_sha": self.SHA1,
        }
        unbound_stale_cache = {
            # Deliberately a different generation than the bound candidate
            # (DEV-FIX-1992273A4B060926 F4): nothing under test here reads
            # `candidate_generation` across tasks, but the fixture must not
            # obscure a cross-task regression that happens to only surface
            # when two candidates are at different generations.
            **base_task("UNBOUND-STALE-CACHE"), "candidate_generation": "gen-2",
            "candidate_sha": self.SHA2, "candidate_branch": "codex/unbound-stale-cache",
            "reviewed_sha": self.SHA2,
        }
        self.write_tasks([bound_failing, unbound_stale_cache])
        self.bus_state_path.write_text(json.dumps({
            "tasks": {
                "UNBOUND-STALE-CACHE": {
                    "review_pr": {"number": 99, "branch": "codex/unbound-stale-cache", "head_sha": STALE_SHA},
                },
            },
            "processed_review_ids": [], "processed_comment_ids": [], "processed_webhook_deliveries": [],
        }), encoding="utf-8")

        transaction_calls: list[tuple[str, str | None]] = []
        real_run_task_board_command = github_bus.run_task_board_command

        def counting_run_task_board_command(config, command, args=(), *, environ=None):
            if command == "reconcile-candidate":
                transaction_calls.append((args[0], (environ or {}).get("OBSERVED_CANDIDATE_GENERATION")))
            return real_run_task_board_command(config, command, args, environ=environ)

        self.enterContext(
            mock.patch.object(github_bus, "run_task_board_command", side_effect=counting_run_task_board_command)
        )

        recovered = self.observation(
            url=pr701, branch="codex/bound-fails-three-rounds", head=self.SHA1, ci="success")
        steady = self.observation(url=pr2, branch="codex/unbound-stale-cache", head=self.SHA2, ci="success")
        merge701 = ["pr", "merge", "701", "--repo", self.REPO, "--auto", "--squash"]
        merge2 = ["pr", "merge", "2", "--repo", self.REPO, "--auto", "--squash"]

        # Round 1: the stale cache (PR #99, wrong head SHA) is rejected and
        # the branch is searched exactly once, resolving to PR #2; it merges
        # this same round (2 reconciliation `pr view` calls + 1 auto-merge
        # head re-check). The bound candidate's every read is malformed.
        self.queue_list("codex/unbound-stale-cache", [{
            "number": 2, "title": "t", "url": pr2, "headRefName": "codex/unbound-stale-cache",
            "headRefOid": self.SHA2, "state": "OPEN",
        }])
        self.queue_view(701, None, None)
        self.queue_view(2, steady, steady, steady)
        self.assertTrue(self.sync())
        self.assertEqual(self.merge_calls, [merge2])
        self.assertEqual(
            [gen for task_id, gen in transaction_calls if task_id == "UNBOUND-STALE-CACHE"], ["gen-2"],
            "exactly one native transaction for the newly-resolved candidate's generation",
        )
        self.assertEqual(
            [task_id for task_id, _ in transaction_calls if task_id == "BOUND-FAILS-THREE-ROUNDS"], [],
            "a malformed read must never reach the native transaction",
        )

        # Rounds 2-3: both candidates are genuinely re-read every round (the
        # queued responses below are consumed, proving that), but neither
        # the recovered cache (already matching, no new state) nor the
        # still-failing bound candidate (never reaches the transaction at
        # all) files another transaction for the same generation.
        for _ in range(2):
            self.queue_view(701, None, None)
            self.queue_view(2, steady, steady)
            self.assertFalse(self.sync())
        self.assertEqual(self.merge_calls, [merge2], "the recovered candidate must not be re-transacted or re-merged")
        self.assertEqual(
            [gen for task_id, gen in transaction_calls if task_id == "UNBOUND-STALE-CACHE"], ["gen-2"],
            "no further transaction across rounds 2-3 for an unchanged candidate",
        )
        self.assertEqual(
            [task_id for task_id, _ in transaction_calls if task_id == "BOUND-FAILS-THREE-ROUNDS"], [],
            "three consecutive malformed rounds must never reach the native transaction",
        )
        bound_after_three_rounds = self.read_task("BOUND-FAILS-THREE-ROUNDS")
        self.assertNotIn("ci_sha", bound_after_three_rounds)
        self.assertNotIn("ci_status", bound_after_three_rounds)

        # Round 4: the bound candidate's read recovers and merges -- the one
        # native transaction this recovery ever needed. The already-merged
        # unbound candidate's cache is still reused without a fresh branch
        # search (`queue_list` was never re-queued) and files no further
        # transaction either.
        self.queue_view(701, recovered, recovered, recovered)
        self.queue_view(2, steady, steady)
        self.assertTrue(self.sync())
        self.assertEqual(self.merge_calls, [merge2, merge701])
        self.assertEqual(
            [gen for task_id, gen in transaction_calls if task_id == "BOUND-FAILS-THREE-ROUNDS"], ["gen-1"],
            "exactly one native transaction for the recovered candidate's generation, across all four rounds",
        )
        self.assertEqual(
            [gen for task_id, gen in transaction_calls if task_id == "UNBOUND-STALE-CACHE"], ["gen-2"],
            "the unbound candidate still files only its one original transaction after round 4",
        )

    def test_null_pr_state_does_not_revert_the_candidate_or_drop_its_review_handoff(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 5), through the real
        `reconcile-candidate` board command: `gh pr view` exiting 0 with
        `state` missing/null previously made `candidate_ci_status` return
        "closed". That value flows through `run_ai_status`'s real
        `reconcile-candidate` command (`bin/ai_status.py`), which reverts an
        `integrating` task straight to `in_progress` and clears
        `candidate_review_handoff` for a "closed"/"merge_conflict"/"failure"
        CI status -- the exact same handling a genuinely CLOSED PR needs.
        One bad read must not trigger that: the task must stay `integrating`
        with its handoff intact, and recover normally next round. An
        unrelated, error-free control candidate in the same round must
        still be read and merged normally throughout.

        A later round of the same finding (F1) tightened this further: a
        malformed `state` is isolated like any other unverifiable CI read --
        it must not even write "running" as if that were a confirmed
        observation, since that still manufactured a transaction and gave
        the round nothing to show the merge gate should distrust it. Every
        reconciliation pass this round sees the same malformed read, so
        nothing about this candidate's CI is written at all; it must log a
        de-identified diagnostic instead.
        """
        self.config["github_bus"]["auto_merge"] = {"enabled": False}
        pr801 = f"https://github.com/{self.REPO}/pull/801"
        pr802 = f"https://github.com/{self.REPO}/pull/802"

        def base_task(task_id: str, *, sha: str, branch: str, pr_url: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
                "candidate_sha": sha, "candidate_branch": branch, "pr_url": pr_url, "reviewed_sha": sha,
                "candidate_review_handoff": {
                    "owner": "Claude2", "reviewer": "Codex", "candidate_sha": sha,
                    "candidate_branch": branch, "candidate_generation": "gen-1",
                },
            }

        null_state_task = base_task(
            "NULL-STATE-001", sha=self.SHA1, branch="codex/null-state-001", pr_url=pr801,
        )
        control = base_task(
            "ERROR-FREE-CONTROL-002", sha=self.SHA2, branch="codex/error-free-control-002", pr_url=pr802,
        )
        self.write_tasks([null_state_task, control])

        def observation_with_null_state() -> dict[str, Any]:
            return {
                "url": pr801, "state": None, "isDraft": False,
                "baseRefName": "dev", "headRefName": "codex/null-state-001", "headRefOid": self.SHA1,
                "mergeStateStatus": "CLEAN", "mergeCommit": None, "statusCheckRollup": [],
            }

        healthy = self.observation(url=pr802, branch="codex/error-free-control-002", head=self.SHA2, ci="success")
        recovered = self.observation(url=pr801, branch="codex/null-state-001", head=self.SHA1, ci="success")

        # Round 1: both reconciliation passes for #801 observe `state: null`.
        self.queue_view(801, observation_with_null_state(), observation_with_null_state())
        self.queue_view(802, healthy, healthy)
        self.assertTrue(self.sync())

        after_round1 = self.read_task("NULL-STATE-001")
        self.assertEqual(after_round1["status"], "integrating", "a null state must not be read as CLOSED")
        self.assertIsNone(
            after_round1.get("ci_status"),
            "a malformed state must not be recorded as a confirmed 'running' observation either",
        )
        self.assertEqual(
            after_round1["candidate_review_handoff"], null_state_task["candidate_review_handoff"],
            "the handoff must survive a single malformed read, not be cleared like a real closed/failed candidate",
        )
        self.assertEqual(self.read_task("ERROR-FREE-CONTROL-002")["ci_status"], "success")
        self.assertIn(
            "github_candidate_workflow_run_lookup_failed",
            {row["type"] for row in self.read_logs() if row.get("task_id") == "NULL-STATE-001"},
        )

        # Round 2: #801 recovers with a genuinely OPEN, green PR; the
        # control is read fresh again too, unaffected by #801's bad round.
        self.queue_view(801, recovered, recovered)
        self.queue_view(802, healthy, healthy)
        self.assertTrue(self.sync())
        after_round2 = self.read_task("NULL-STATE-001")
        self.assertEqual(after_round2["status"], "integrating")
        self.assertEqual(after_round2["ci_status"], "success")
        self.assertEqual(self.read_task("ERROR-FREE-CONTROL-002")["ci_status"], "success")

    def test_a_genuinely_rejected_native_transaction_aborts_the_round_without_retry_or_merge(self) -> None:
        """DEV-FIX-1992273A4B060926 F1 (round 7): through the REAL
        `run_task_board_command` -> `bin/ai_status.py` transaction path (not
        a mocked `run_ai_status`), make the board's own on-disk commit step
        (`sync_all`) raise an `OSError` while reconciling the first
        candidate. Round 6 isolated that as a per-candidate failure and kept
        going -- the second candidate still got reconciled and merged in the
        same round, with no offline backoff recorded at all. A genuine
        transaction failure must instead abort this whole sync round (the
        real `sync_github_bus` entry point swallows it into its own
        top-level offline backoff, same as any other unexpected exception)
        and must not retry or merge anything this round."""
        from control_plane.usecases import task_board_commands

        pr901 = f"https://github.com/{self.REPO}/pull/901"
        pr902 = f"https://github.com/{self.REPO}/pull/902"

        def base_task(task_id: str) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Claude2", "reviewer": "Codex", "status": "integrating",
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
            }

        t1 = {
            **base_task("WRITE-REJECTED"),
            "candidate_sha": self.SHA1, "candidate_branch": "codex/write-rejected",
            "pr_url": pr901, "reviewed_sha": self.SHA1,
        }
        t2 = {
            **base_task("AFTER-REJECTED"),
            "candidate_sha": self.SHA2, "candidate_branch": "codex/after-rejected",
            "pr_url": pr902, "reviewed_sha": self.SHA2,
        }
        self.write_tasks([t1, t2])

        # Loading the module once (any real board command does this) primes
        # the command module cache this test then reaches into to make the
        # board's own persistence step fail on its next real invocation.
        module = task_board_commands._load_task_board_module(self.root, task_board_commands.TASK_BOARD_SCRIPT)
        real_sync_all = module.sync_all

        def rejecting_sync_all(state: dict[str, Any]) -> None:
            raise OSError("board write rejected")

        module.sync_all = rejecting_sync_all
        self.addCleanup(lambda: setattr(module, "sync_all", real_sync_all))

        success1 = self.observation(url=pr901, branch="codex/write-rejected", head=self.SHA1, ci="success")
        success2 = self.observation(url=pr902, branch="codex/after-rejected", head=self.SHA2, ci="success")
        self.queue_view(901, success1, success1)
        self.queue_view(902, success2, success2)

        self.assertFalse(self.sync(), "a genuine transaction failure must not report a successful sync")

        self.assertEqual(self.merge_calls, [], "nothing may be merged in a round whose transaction failed")
        self.assertNotIn("ci_sha", self.read_task("WRITE-REJECTED"))
        self.assertNotIn("ci_sha", self.read_task("AFTER-REJECTED"), "the second candidate must not be reconciled either")
        bus_state = json.loads(self.bus_state_path.read_text())
        self.assertIsNotNone(bus_state.get("offline_until"), "a genuine transaction failure must apply the offline backoff")
        self.assertIsNotNone(bus_state.get("last_error"))

        rejected_logs = [row for row in self.read_logs() if row["type"] == "github_candidate_reconcile_rejected"]
        self.assertEqual(rejected_logs, [], "a genuine transaction failure must not be logged as an isolated defer")

    def test_sync_reconciles_mixed_same_and_foreign_branch_runs_while_blocking_foreign_only(self) -> None:
        """DEV-FIX-3E3178F52AB28C45 native sync regression: when two PRs share a
        commit SHA, a candidate with both same-branch and foreign-branch
        completed/success runs reconciles cleanly to success (never raising
        Foreign-branch workflow run / unverified), a candidate with ONLY
        foreign-branch completed/success runs is rejected as unverified and
        blocked from auto-merge, and a candidate with same-branch failure +
        foreign-branch success records failure with its own branch's URL."""
        pr_mixed = f"https://github.com/{self.REPO}/pull/3894"
        pr_foreign_only = f"https://github.com/{self.REPO}/pull/3895"
        pr_same_fail = f"https://github.com/{self.REPO}/pull/3896"

        def base_task(task_id: str, status: str, sha: str, branch: str, pr_url: str, **extra: Any) -> dict[str, Any]:
            return {
                "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
                "owner": "Gemini2", "reviewer": "Claude2", "status": status,
                "depends_on": [], "artifacts": [], "acceptance": [],
                "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
                "candidate_generation": "gen-1",
                "candidate_sha": sha, "candidate_branch": branch, "pr_url": pr_url,
                **extra,
            }

        t_mixed = base_task(
            "MIXED-SAME-AND-FOREIGN", "integrating", self.SHA1, "gemini/sr-live-driver-001-dev",
            pr_mixed, reviewed_sha=self.SHA1,
        )
        t_foreign_only = base_task(
            "FOREIGN-ONLY-SUCCESS", "integrating", self.SHA2, "gemini/foreign-only",
            pr_foreign_only, reviewed_sha=self.SHA2,
        )
        t_same_fail = base_task(
            "SAME-FAIL-FOREIGN-SUCCESS", "review", self.SHA3, "gemini/same-fail",
            pr_same_fail,
        )
        self.write_tasks([t_mixed, t_foreign_only, t_same_fail])

        mixed_view = {
            "url": pr_mixed, "state": "OPEN", "isDraft": False,
            "baseRefName": "dev", "headRefName": "gemini/sr-live-driver-001-dev", "headRefOid": self.SHA1,
            "mergeStateStatus": "CLEAN", "mergeCommit": None,
            "statusCheckRollup": [
                {"workflowName": "CI (integration trunk)", "name": "ci-integ", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T23:37:08Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/49410743107/job/152121497643"},
                {"workflowName": "CI", "name": "Change scope", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T22:41:10Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/49410743258/job/152085018949"},
                {"workflowName": "CI (integration trunk)", "name": "ci-integ", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T23:53:57Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/49410748333/job/152131026518"},
                {"workflowName": "CI", "name": "Change scope", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T22:45:31Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/49410748352/job/152085036230"},
                {"workflowName": "CI", "name": "Commit trailers", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T22:45:31Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/49410748352/job/152085036231"},
                {"workflowName": "CI", "name": "Runtime mirror guard", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T22:45:31Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/49410748352/job/152085036232"},
                {"workflowName": "CI", "name": "Smoke acceptance", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T22:45:31Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/49410748352/job/152085036233"},
            ],
        }
        mixed_runs = [{"workflow_runs": [
            {"id": 49410748333, "name": "CI (integration trunk)", "workflow_id": 278133575, "event": "pull_request",
             "head_branch": "gemini/sr-live-driver-001-dev", "head_sha": self.SHA1,
             "pull_requests": [{"number": 3894}], "created_at": "2026-12-14T22:38:07Z",
             "status": "completed", "conclusion": "success",
             "html_url": f"https://github.com/{self.REPO}/actions/runs/49410748333"},
            {"id": 49410748352, "name": "CI", "workflow_id": 259608992, "event": "pull_request",
             "head_branch": "gemini/sr-live-driver-001-dev", "head_sha": self.SHA1,
             "pull_requests": [{"number": 3894}], "created_at": "2026-12-14T22:38:07Z",
             "status": "completed", "conclusion": "success",
             "html_url": f"https://github.com/{self.REPO}/actions/runs/49410748352"},
            {"id": 49410743107, "workflow_id": 278133575, "event": "pull_request",
             "head_branch": "pi/sr-live-driver-001-dev", "head_sha": self.SHA1,
             "pull_requests": [{"number": 3971}], "created_at": "2026-12-14T22:38:05Z",
             "status": "completed", "conclusion": "success",
             "html_url": f"https://github.com/{self.REPO}/actions/runs/49410743107"},
            {"id": 49410743258, "workflow_id": 259608992, "event": "pull_request",
             "head_branch": "pi/sr-live-driver-001-dev", "head_sha": self.SHA1,
             "pull_requests": [{"number": 3971}], "created_at": "2026-12-14T22:38:05Z",
             "status": "completed", "conclusion": "success",
             "html_url": f"https://github.com/{self.REPO}/actions/runs/49410743258"},
        ]}]

        foreign_only_view = {
            "url": pr_foreign_only, "state": "OPEN", "isDraft": False,
            "baseRefName": "dev", "headRefName": "gemini/foreign-only", "headRefOid": self.SHA2,
            "mergeStateStatus": "CLEAN", "mergeCommit": None,
            "statusCheckRollup": [
                {"workflowName": "CI (integration trunk)", "name": "ci-integ", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T23:00:01Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/9101/job/1"},
            ],
        }
        foreign_only_runs = [{"workflow_runs": [
            {"id": 9101, "workflow_id": 278133575, "event": "pull_request",
             "head_branch": "pi/foreign-only", "head_sha": self.SHA2,
             "pull_requests": [{"number": 3999}], "created_at": "2026-12-14T23:00:00Z",
             "status": "completed", "conclusion": "success",
             "html_url": f"https://github.com/{self.REPO}/actions/runs/9101"},
        ]}]

        same_fail_view = {
            "url": pr_same_fail, "state": "OPEN", "isDraft": False,
            "baseRefName": "dev", "headRefName": "gemini/same-fail", "headRefOid": self.SHA3,
            "mergeStateStatus": "CLEAN", "mergeCommit": None,
            "statusCheckRollup": [
                {"workflowName": "CI (integration trunk)", "name": "ci-integ", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T23:05:01Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/9202/job/2"},
                {"workflowName": "CI (integration trunk)", "name": "ci-integ", "status": "COMPLETED",
                 "conclusion": "FAILURE", "startedAt": "2026-12-14T23:01:01Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/9201/job/1"},
            ],
        }
        same_fail_runs = [{"workflow_runs": [
            {"id": 9201, "workflow_id": 278133575, "event": "pull_request",
             "head_branch": "gemini/same-fail", "head_sha": self.SHA3,
             "pull_requests": [{"number": 3896}], "created_at": "2026-12-14T23:01:00Z",
             "status": "completed", "conclusion": "failure",
             "html_url": f"https://github.com/{self.REPO}/actions/runs/9201"},
            {"id": 9202, "workflow_id": 278133575, "event": "pull_request",
             "head_branch": "pi/same-fail", "head_sha": self.SHA3,
             "pull_requests": [{"number": 3998}], "created_at": "2026-12-14T23:05:00Z",
             "status": "completed", "conclusion": "success",
             "html_url": f"https://github.com/{self.REPO}/actions/runs/9202"},
        ]}]

        self.queue_view(3894, mixed_view, mixed_view, mixed_view)
        self.queue_actions_runs(self.SHA1, mixed_runs, mixed_runs, mixed_runs)
        self.queue_view(3895, foreign_only_view, foreign_only_view)
        self.queue_actions_runs(self.SHA2, foreign_only_runs, foreign_only_runs)
        self.queue_view(3896, same_fail_view)
        self.queue_actions_runs(self.SHA3, same_fail_runs)

        self.assertTrue(self.sync())

        mixed_after = self.read_task("MIXED-SAME-AND-FOREIGN")
        self.assertEqual(mixed_after["ci_status"], "success")
        self.assertEqual(mixed_after["ci_sha"], self.SHA1)
        self.assertEqual(
            mixed_after["ci_run_url"],
            f"https://github.com/{self.REPO}/actions/runs/49410748333/job/152131026518",
        )

        foreign_after = self.read_task("FOREIGN-ONLY-SUCCESS")
        self.assertNotIn("ci_status", foreign_after)
        self.assertNotIn("ci_sha", foreign_after)

        fail_after = self.read_task("SAME-FAIL-FOREIGN-SUCCESS")
        self.assertEqual(fail_after["status"], "in_progress")
        self.assertEqual(fail_after["ci_status"], "failure")
        self.assertEqual(fail_after["ci_sha"], self.SHA3)
        self.assertEqual(
            fail_after["ci_run_url"],
            f"https://github.com/{self.REPO}/actions/runs/9201/job/1",
        )

        self.assertEqual(
            self.merge_calls,
            [["pr", "merge", "3894", "--repo", self.REPO, "--auto", "--squash"]],
        )
        lookup_failed_tasks = [
            row["task_id"] for row in self.read_logs()
            if row["type"] == "github_candidate_workflow_run_lookup_failed"
        ]
        self.assertEqual(lookup_failed_tasks, ["FOREIGN-ONLY-SUCCESS", "FOREIGN-ONLY-SUCCESS"])
        self.assertEqual(self.view_scripts, {3894: [], 3895: [], 3896: []})
        self.assertEqual(self.actions_scripts, {self.SHA1: [], self.SHA2: [], self.SHA3: []})

    def _pr3894_mixed_payload(
        self,
        *,
        head: str,
        same_ci_status: str = "completed",
        same_ci_conclusion: str | None = "success",
        foreign_created_at: str = "2026-12-14T22:38:05Z",
        foreign_started_at: str = "2026-12-14T23:37:08Z",
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        branch = "gemini/sr-live-driver-001-dev"
        foreign_branch = "pi/sr-live-driver-001-dev"
        pr_url = f"https://github.com/{self.REPO}/pull/3894"
        check_conclusion = same_ci_conclusion.upper() if same_ci_conclusion is not None else None
        view = {
            "url": pr_url, "state": "OPEN", "isDraft": False,
            "baseRefName": "dev", "headRefName": branch, "headRefOid": head,
            "mergeStateStatus": "CLEAN", "mergeCommit": None,
            "statusCheckRollup": [
                {"workflowName": "CI (integration trunk)", "name": "ci-integ", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": foreign_started_at,
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/49410743107/job/152121497643"},
                {"workflowName": "CI", "name": "Change scope", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T22:41:10Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/49410743258/job/152085018949"},
                {"workflowName": "CI (integration trunk)", "name": "ci-integ", "status": same_ci_status.upper(),
                 "conclusion": check_conclusion, "startedAt": "2026-12-14T23:53:57Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/49410748333/job/152131026518"},
                {"workflowName": "CI", "name": "Change scope", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T22:45:31Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/49410748352/job/152085036230"},
                {"workflowName": "CI", "name": "Commit trailers", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T22:45:31Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/49410748352/job/152085036231"},
                {"workflowName": "CI", "name": "Runtime mirror guard", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T22:45:31Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/49410748352/job/152085036232"},
                {"workflowName": "CI", "name": "Smoke acceptance", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T22:45:31Z",
                 "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/49410748352/job/152085036233"},
            ],
        }
        runs = [{"workflow_runs": [
            {"id": 49410748333, "name": "CI (integration trunk)", "workflow_id": 278133575, "event": "pull_request",
             "head_branch": branch, "head_sha": head,
             "pull_requests": [{"number": 3894}], "created_at": "2026-12-14T22:38:07Z",
             "status": same_ci_status, "conclusion": same_ci_conclusion,
             "html_url": f"https://github.com/{self.REPO}/actions/runs/49410748333"},
            {"id": 49410748352, "name": "CI", "workflow_id": 259608992, "event": "pull_request",
             "head_branch": branch, "head_sha": head,
             "pull_requests": [{"number": 3894}], "created_at": "2026-12-14T22:38:07Z",
             "status": "completed", "conclusion": "success",
             "html_url": f"https://github.com/{self.REPO}/actions/runs/49410748352"},
            {"id": 49410743107, "workflow_id": 278133575, "event": "pull_request",
             "head_branch": foreign_branch, "head_sha": head,
             "pull_requests": [{"number": 3971}], "created_at": foreign_created_at,
             "status": "completed", "conclusion": "success",
             "html_url": f"https://github.com/{self.REPO}/actions/runs/49410743107"},
            {"id": 49410743258, "workflow_id": 259608992, "event": "pull_request",
             "head_branch": foreign_branch, "head_sha": head,
             "pull_requests": [{"number": 3971}], "created_at": foreign_created_at,
             "status": "completed", "conclusion": "success",
             "html_url": f"https://github.com/{self.REPO}/actions/runs/49410743258"},
        ]}]
        return view, runs

    def test_multi_round_sync_mixed_in_progress_then_success_requests_single_merge(self) -> None:
        """DEV-FIX-036F3F720DAF789A multi-round native sync regression: two rounds
        with same-branch ci-integ in_progress alongside newer foreign-branch
        completed/success runs must stay running without merging; the third round
        with same-branch success must record same-branch ci_run_url and request
        auto-merge exactly once."""
        head = "aa12030d1082a24f15d71490deb70dc94fb19350"
        branch = "gemini/sr-live-driver-001-dev"
        pr_url = f"https://github.com/{self.REPO}/pull/3894"
        same_ci_integ_url = f"https://github.com/{self.REPO}/actions/runs/49410748333/job/152131026518"

        self.write_tasks([{
            "id": "MIXED-3894-MULTI-ROUND", "title": "MIXED-3894-MULTI-ROUND",
            "phase": "test", "summary_zh": "MIXED-3894-MULTI-ROUND",
            "owner": "Gemini2", "reviewer": "Claude", "status": "integrating",
            "depends_on": [], "artifacts": [], "acceptance": [],
            "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
            "candidate_generation": "gen-1",
            "candidate_sha": head, "candidate_branch": branch,
            "pr_url": pr_url, "reviewed_sha": head,
        }])

        in_progress_view, in_progress_runs = self._pr3894_mixed_payload(
            head=head,
            same_ci_status="in_progress",
            same_ci_conclusion=None,
            foreign_created_at="2026-12-15T00:00:00Z",
            foreign_started_at="2026-12-15T00:01:00Z",
        )
        green_view, green_runs = self._pr3894_mixed_payload(head=head)

        # Round 1: same-branch in_progress + newer foreign-branch success
        self.queue_view(3894, in_progress_view, in_progress_view)
        self.queue_actions_runs(head, in_progress_runs, in_progress_runs)
        self.assertTrue(self.sync())
        after_r1 = self.read_task("MIXED-3894-MULTI-ROUND")
        self.assertEqual(after_r1["status"], "integrating")
        self.assertEqual(after_r1["ci_status"], "running")
        self.assertNotEqual(after_r1["ci_status"], "success")
        self.assertEqual(after_r1["ci_sha"], head)
        self.assertEqual(after_r1["ci_run_url"], same_ci_integ_url)
        self.assertEqual(self.merge_calls, [])

        # Round 2: same-branch remains in_progress + newer foreign-branch success
        self.queue_view(3894, in_progress_view, in_progress_view)
        self.queue_actions_runs(head, in_progress_runs, in_progress_runs)
        self.assertFalse(self.sync())
        after_r2 = self.read_task("MIXED-3894-MULTI-ROUND")
        self.assertEqual(after_r2["status"], "integrating")
        self.assertEqual(after_r2["ci_status"], "running")
        self.assertNotEqual(after_r2["ci_status"], "success")
        self.assertEqual(after_r2["ci_sha"], head)
        self.assertEqual(after_r2["ci_run_url"], same_ci_integ_url)
        self.assertEqual(self.merge_calls, [])

        # Round 3: same-branch turns completed/success (exact #3894 mixed sample)
        self.queue_view(3894, green_view, green_view, green_view)
        self.queue_actions_runs(head, green_runs, green_runs, green_runs)
        self.assertTrue(self.sync())
        after_r3 = self.read_task("MIXED-3894-MULTI-ROUND")
        self.assertEqual(after_r3["status"], "integrating")
        self.assertEqual(after_r3["ci_status"], "success")
        self.assertEqual(after_r3["ci_sha"], head)
        self.assertEqual(after_r3["ci_run_url"], same_ci_integ_url)
        self.assertEqual(
            self.merge_calls,
            [["pr", "merge", "3894", "--repo", self.REPO, "--auto", "--squash"]],
        )

        bus_state = json.loads(self.bus_state_path.read_text(encoding="utf-8"))
        self.assertIsNone(bus_state.get("last_error"))
        self.assertIsNone(bus_state.get("offline_until"))
        lookup_failed = [
            row for row in self.read_logs()
            if row["type"] == "github_candidate_workflow_run_lookup_failed"
        ]
        self.assertEqual(lookup_failed, [])
        self.assertEqual(self.view_scripts, {3894: []})
        self.assertEqual(self.actions_scripts, {head: []})

    PR4447_HEAD = "95fbf014d44f1eb7c96f0c3d6c2b6116bcb6417f"
    PR4447_BRANCH = "gemini2/sr-accept-001-dev-11"

    def _queue_pr4447(self, pr: dict[str, Any], reads: int) -> None:
        self.queue_view(4447, *[pr["view"]] * reads)
        self.queue_actions_runs(self.PR4447_HEAD, *[pr["runs"]] * reads)
        for path, payload in pr["api"].items():
            self.queue_api(path, *[payload] * reads)

    def _write_pr4447_task(self) -> None:
        self.write_tasks([{
            "id": "PR-4447", "title": "PR-4447", "phase": "test", "summary_zh": "PR-4447",
            "owner": "Gemini2", "reviewer": "Claude", "status": "integrating",
            "depends_on": [], "artifacts": [], "acceptance": [],
            "next": "candidate under review", "last_update": "2026-12-24T01:53:46Z",
            "candidate_generation": "gen-1", "candidate_sha": self.PR4447_HEAD,
            "candidate_branch": self.PR4447_BRANCH,
            "pr_url": f"https://github.com/{self.REPO}/pull/4447", "reviewed_sha": self.PR4447_HEAD,
        }])

    def _job_row_logs(self) -> list[str]:
        return [row["message"] for row in self.read_logs() if row["type"] == "github_candidate_job_row_checked"]

    def test_two_rounds_settle_the_live_4447_row_with_one_write_and_one_merge(self) -> None:
        """DEV-FIX-E470FC841BC83344: what GitHub really returned for #4447. The
        job record repeats the contradiction, but its run, timestamps and steps
        prove it finished: round one records success and asks for one merge,
        round two writes nothing."""
        self._write_pr4447_task()
        pr = pr4447_reads(self.REPO, 4447, self.PR4447_BRANCH, self.PR4447_HEAD)
        with mock.patch.object(github_bus, "run_ai_status", wraps=github_bus.run_ai_status) as write:
            # Two reconciliation passes plus the auto-merge re-read.
            self._queue_pr4447(pr, 3)
            self.assertTrue(self.sync())
            after_first = self.read_task("PR-4447")
            self.assertEqual((after_first["ci_status"], after_first["ci_sha"]), ("success", self.PR4447_HEAD))
            self.assertEqual(write.call_count, 1)

            self._queue_pr4447(pr, 2)
            self.assertFalse(self.sync())
            self.assertEqual(write.call_count, 1)
        self.assertEqual(self.read_task("PR-4447"), after_first)
        self.assertEqual(self.merge_calls, [["pr", "merge", "4447", "--repo", self.REPO, "--auto", "--squash"]])
        self.assertEqual(self._job_row_logs(), [
            "PR #4447 has check rows in flight with a passing conclusion: run 51483250121 "
            f"job {PR4447_STUCK_JOB} settled, stuck_job_status_with_completed_run_and_steps",
        ])
        self.assertFalse(any(self.api_scripts.values()) or any(self.view_scripts.values()))

    def test_two_rounds_keep_running_when_the_stuck_job_has_an_unfinished_step(self) -> None:
        """DEV-FIX-E470FC841BC83344: the same reads with one step unfinished.
        Nothing is settled or merged, and the reason is logged only once."""
        self._write_pr4447_task()
        pr = pr4447_reads(self.REPO, 4447, self.PR4447_BRANCH, self.PR4447_HEAD, unfinished_step=True)
        for expected_change in (True, False):
            self._queue_pr4447(pr, 2)
            self.assertEqual(self.sync(), expected_change)
            self.assertEqual(self.read_task("PR-4447")["ci_status"], "running")
        self.assertEqual(self.merge_calls, [])
        self.assertEqual(self._job_row_logs(), [
            "PR #4447 has check rows in flight with a passing conclusion: run 51483250121 "
            f"job {PR4447_STUCK_JOB} kept, unresolved_job_status_conflict (source_conflict_steps)",
        ])

    def test_multi_round_sync_same_branch_failure_not_masked_by_foreign_success(self) -> None:
        """DEV-FIX-036F3F720DAF789A multi-round native sync regression: a
        same-branch failure following an in_progress round must never be masked
        by newer foreign-branch completed/success runs on the same SHA."""
        head = "aa12030d1082a24f15d71490deb70dc94fb19350"
        branch = "gemini/sr-live-driver-001-dev"
        pr_url = f"https://github.com/{self.REPO}/pull/3894"
        same_ci_integ_url = f"https://github.com/{self.REPO}/actions/runs/49410748333/job/152131026518"

        self.write_tasks([{
            "id": "MIXED-3894-FAIL-PRESERVED", "title": "MIXED-3894-FAIL-PRESERVED",
            "phase": "test", "summary_zh": "MIXED-3894-FAIL-PRESERVED",
            "owner": "Gemini2", "reviewer": "Claude", "status": "integrating",
            "depends_on": [], "artifacts": [], "acceptance": [],
            "next": "candidate under review", "last_update": "2026-12-15T00:00:00Z",
            "candidate_generation": "gen-1",
            "candidate_sha": head, "candidate_branch": branch,
            "pr_url": pr_url, "reviewed_sha": head,
        }])

        in_progress_view, in_progress_runs = self._pr3894_mixed_payload(
            head=head,
            same_ci_status="in_progress",
            same_ci_conclusion=None,
            foreign_created_at="2026-12-15T00:00:00Z",
            foreign_started_at="2026-12-15T00:01:00Z",
        )
        failure_view, failure_runs = self._pr3894_mixed_payload(
            head=head,
            same_ci_status="completed",
            same_ci_conclusion="failure",
            foreign_created_at="2026-12-15T00:00:00Z",
            foreign_started_at="2026-12-15T00:01:00Z",
        )

        # Round 1: same-branch in_progress + newer foreign-branch success
        self.queue_view(3894, in_progress_view, in_progress_view)
        self.queue_actions_runs(head, in_progress_runs, in_progress_runs)
        self.assertTrue(self.sync())
        after_r1 = self.read_task("MIXED-3894-FAIL-PRESERVED")
        self.assertEqual(after_r1["status"], "integrating")
        self.assertEqual(after_r1["ci_status"], "running")
        self.assertEqual(self.merge_calls, [])

        # Round 2: same-branch fails while foreign-branch remains newer success;
        # pass 1 reverts task to in_progress so pass 2 skips it.
        self.queue_view(3894, failure_view)
        self.queue_actions_runs(head, failure_runs)
        self.assertTrue(self.sync())
        after_r2 = self.read_task("MIXED-3894-FAIL-PRESERVED")
        self.assertEqual(after_r2["status"], "in_progress")
        self.assertEqual(after_r2["ci_status"], "failure")
        self.assertEqual(after_r2["ci_sha"], head)
        self.assertEqual(after_r2["ci_run_url"], same_ci_integ_url)
        self.assertEqual(self.merge_calls, [])

        bus_state = json.loads(self.bus_state_path.read_text(encoding="utf-8"))
        self.assertIsNone(bus_state.get("last_error"))
        lookup_failed = [
            row for row in self.read_logs()
            if row["type"] == "github_candidate_workflow_run_lookup_failed"
        ]
        self.assertEqual(lookup_failed, [])
        self.assertEqual(self.view_scripts, {3894: []})
        self.assertEqual(self.actions_scripts, {head: []})


class GitHubBusProcessTests(unittest.TestCase):
    def test_run_gh_process_kills_process_group_on_timeout(self) -> None:
        class FakePopen:
            def __init__(self) -> None:
                self.pid = 4321
                self.returncode = None
                self.wait_calls: list[float | None] = []

            def wait(self, timeout: float | None = None) -> int:
                self.wait_calls.append(timeout)
                raise subprocess.TimeoutExpired(cmd=["gh", "api"], timeout=timeout)

        fake_process = FakePopen()

        with (
            mock.patch.object(github_bus.subprocess, "Popen", return_value=fake_process),
            mock.patch.object(github_bus.os, "killpg") as killpg,
        ):
            with self.assertRaises(subprocess.TimeoutExpired):
                github_bus.run_gh_process(["api", "repos/ajoe734/pantheon/issues/4/comments"], timeout_seconds=1.0)

        killpg.assert_called_once_with(4321, github_bus.signal.SIGKILL)
        self.assertEqual(fake_process.wait_calls, [1.0, 0.2])


class GitHubBusLabelTests(unittest.TestCase):
    REPO = "ajoe734/pantheon"
    CONFIG = {"github_bus": {"auto_request_reviewers": False}}

    def setUp(self) -> None:
        github_bus._LABELS_UNAVAILABLE.clear()

    def test_happy_path_adds_no_extra_gh_call(self) -> None:
        """The label repair must not cost anything when the label exists."""
        with (
            mock.patch.object(github_bus, "run_gh") as run_gh,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            github_bus.sync_optional_pr_metadata(
                self.CONFIG, self.REPO, {"id": "LIN-001"}, 12, ["pantheon-bus"]
            )

        run_gh.assert_called_once()
        self.assertIn("--add-label", run_gh.call_args.args[0])
        write_activity_log.assert_not_called()

    def test_missing_label_is_created_then_the_edit_is_retried(self) -> None:
        calls: list[list[str]] = []

        def run_gh(args: list[str]) -> None:
            calls.append(args)
            if args[:2] == ["pr", "edit"] and len(calls) == 1:
                raise github_bus.GitHubBusError("'pantheon-bus' not found")

        with (
            mock.patch.object(github_bus, "run_gh", side_effect=run_gh),
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            github_bus.sync_optional_pr_metadata(
                self.CONFIG, self.REPO, {"id": "LIN-001"}, 12, ["pantheon-bus"]
            )

        self.assertEqual(
            calls[1], ["label", "create", "pantheon-bus", "--repo", self.REPO]
        )
        self.assertEqual(calls[2][:2], ["pr", "edit"])
        logged = [call.args[1]["type"] for call in write_activity_log.call_args_list]
        self.assertEqual(logged, ["github_bus_label_created"])

    def test_uncreatable_label_is_reported_once_then_dropped(self) -> None:
        """The regression: one bad label, one failure event, every cycle, forever."""

        def run_gh(args: list[str]) -> None:
            if args[:2] == ["label", "create"]:
                raise github_bus.GitHubBusError("permission denied")
            raise github_bus.GitHubBusError("'pantheon-bus' not found")

        with (
            mock.patch.object(github_bus, "run_gh", side_effect=run_gh) as run_gh_mock,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            for _ in range(3):
                github_bus.sync_optional_pr_metadata(
                    self.CONFIG, self.REPO, {"id": "LIN-001"}, 12, ["pantheon-bus"]
                )

        logged = [call.args[1]["type"] for call in write_activity_log.call_args_list]
        # First cycle: the edit fails, creation fails, both are recorded. Cycles
        # two and three send no label at all, so `pr edit` has nothing to do and
        # is never called -- no repeat of either event.
        self.assertEqual(
            logged, ["github_bus_label_unavailable", "github_review_pr_metadata_failed"]
        )
        self.assertEqual(
            [args.args[0][:2] for args in run_gh_mock.call_args_list],
            [["pr", "edit"], ["label", "create"]],
        )

    def test_unrelated_failure_is_not_treated_as_a_missing_label(self) -> None:
        with (
            mock.patch.object(
                github_bus,
                "run_gh",
                side_effect=github_bus.GitHubBusError("HTTP 502 upstream"),
            ) as run_gh,
            mock.patch.object(github_bus, "write_activity_log") as write_activity_log,
        ):
            github_bus.sync_optional_pr_metadata(
                self.CONFIG, self.REPO, {"id": "LIN-001"}, 12, ["pantheon-bus"]
            )

        run_gh.assert_called_once()
        logged = [call.args[1]["type"] for call in write_activity_log.call_args_list]
        self.assertEqual(logged, ["github_review_pr_metadata_failed"])
        self.assertEqual(github_bus._LABELS_UNAVAILABLE, {})

    def test_repair_ignores_a_label_the_caller_did_not_send(self) -> None:
        repaired = github_bus.repair_missing_label(
            self.CONFIG,
            self.REPO,
            ["pantheon-bus"],
            github_bus.GitHubBusError("'some-other-label' not found"),
        )
        self.assertFalse(repaired)



class WorkflowRunProvenanceTests(unittest.TestCase):
    HEAD = "a" * 40
    BRANCH = "claude/acceptance"

    def run_record(self, run_id, **updates):
        record = {"id": run_id, "workflow_id": 7, "event": "pull_request",
                  "head_branch": self.BRANCH, "head_sha": self.HEAD,
                  "pull_requests": [{"number": 1916}],
                  "created_at": f"2026-09-10T14:0{run_id}:00Z",
                  "status": "completed", "conclusion": "success",
                  "html_url": f"https://github.com/example/repo/actions/runs/{run_id}"}
        record.update(updates)
        return record

    def check(self, run_id, name, **updates):
        check = {"workflowName": "CI", "name": name, "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": f"2026-09-10T14:0{run_id}:01Z",
                 "detailsUrl": f"https://github.com/example/repo/actions/runs/{run_id}/job/{run_id * 10}"}
        check.update(updates)
        return check

    def observation(self):
        # The replacement aggregate job has no CheckRun yet. Its earlier jobs
        # have passed, while the canceled run's aggregate reported FAILURE.
        return {"url": "https://github.com/example/repo/pull/1916",
                "state": "OPEN", "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                "statusCheckRollup": [self.check(1, "Smoke acceptance", conclusion="FAILURE"),
                                      self.check(2, "Change scope")],
                "workflowRuns": [self.run_record(1, conclusion="cancelled"),
                                 self.run_record(2, status="in_progress", conclusion=None)]}

    def test_old_cancelled_aggregate_does_not_outvote_live_replacement(self):
        self.assertEqual(github_bus.candidate_ci_status(self.observation())[0], "running")

    def test_completed_replacement_can_prove_success(self):
        observation = self.observation()
        observation["workflowRuns"][1] = self.run_record(2)
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "success")

    def test_failure_never_borrows_a_sibling_url(self):
        observation = dict(state="OPEN", number=1916, headRefOid=self.HEAD, headRefName=self.BRANCH,
                           workflowRuns=[self.run_record(1)], statusCheckRollup=[self.check(1, "lint")])
        for conclusion in ("FAILURE", "CANCELLED"):
            observation["statusCheckRollup"][1:] = [
                self.check(2, "integration", workflowName="integration", conclusion=conclusion, detailsUrl=None)]
            with self.subTest(conclusion=conclusion):
                self.assertEqual(github_bus.candidate_ci_status(observation), ("failure", ""))
        observation["statusCheckRollup"].pop()
        observation["workflowRuns"].append(self.run_record(2, workflow_id=8, conclusion="failure", html_url=None))
        self.assertEqual(github_bus.candidate_ci_status(observation), ("failure", ""))
        observation["workflowRuns"][1]["html_url"] = self.run_record(1)["html_url"]
        self.assertEqual(github_bus.candidate_ci_status(observation), ("failure", ""))
        observation["workflowRuns"][1]["html_url"] = self.run_record(2)["html_url"]
        self.assertEqual(github_bus.candidate_ci_status(observation), ("failure", self.run_record(2)["html_url"]))
        observation["statusCheckRollup"][0]["conclusion"] = "FAILURE"
        self.assertEqual(github_bus.candidate_ci_status(observation), ("failure", ""))

    def test_green_sibling_workflow_cannot_replace_missing_failed_workflow(self):
        url = "https://github.com/example/repo/pull/1916"
        handoff = dict(owner="Codex", reviewer="Codex2", candidate_sha=self.HEAD,
                       candidate_branch=self.BRANCH, candidate_generation="first")
        task = dict(handoff, id="T", status="in_progress", candidate_review_handoff=handoff,
                    reviewed_sha=self.HEAD, ci_status="failure", ci_sha=self.HEAD, pr_url=url,
                    ci_run_url=self.check(1, "integration")["detailsUrl"])
        observation = dict(state="OPEN", number=1916, url=url, isDraft=False,
                           headRefOid=self.HEAD, headRefName=self.BRANCH,
                           statusCheckRollup=[self.check(3, "lint")],
                           workflowRuns=[self.run_record(3, workflow_id=8)])

        def poll():
            with mock.patch.object(github_bus, "candidate_pr_observation", return_value=observation), \
                    mock.patch.object(github_bus, "run_ai_status") as write:
                github_bus.reconcile_candidate_lifecycle(
                    {}, {}, {"tasks": [task]}, "example/repo", runtime_state={"workers": {}})
            return write

        poll().assert_not_called()
        # An old board could have borrowed the link of an always-green sibling.
        # Even a newer replacement of that sibling proves nothing about failure.
        observation["workflowRuns"].append(self.run_record(1, workflow_id=8, run_attempt=1))
        poll().assert_not_called()
        observation["workflowRuns"].pop()
        observation["workflowRuns"].append(self.run_record(1, conclusion="failure"))
        poll().assert_not_called()
        # A newer successful run in the same workflow context is valid.
        replacement = self.check(2, "integration")
        observation["workflowRuns"].append(self.run_record(2))
        observation["statusCheckRollup"].append(replacement)
        write = poll()
        write.assert_called_once()
        self.assertEqual(write.call_args.kwargs["extra_env"]["CI_RUN_URL"], replacement["detailsUrl"])

    def test_new_workflow_must_finish_even_when_all_visible_jobs_passed(self):
        observation = self.observation()
        observation["statusCheckRollup"] = [self.check(2, "Change scope")]
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "running")

    def test_same_pr_workflow_without_checks_keeps_ci_running(self):
        observation = self.observation()
        observation.update(
            number=1916,
            statusCheckRollup=[self.check(1, "Remote acceptance")],
            workflowRuns=[
                self.run_record(1),
                self.run_record(2, workflow_id=8, status="pending", conclusion=None),
            ],
        )
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "running")
        observation["workflowRuns"][1].update(status="completed", conclusion="success")
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "success")
        observation["workflowRuns"][1].update(conclusion="failure")
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "failure")

    def test_unseen_run_for_another_pr_branch_head_or_event_is_ignored(self):
        for updates in (
            {"pull_requests": [{"number": 1917}]},
            {"head_branch": "claude/other"},
            {"head_sha": "b" * 40},
            {"event": "workflow_dispatch"},
        ):
            with self.subTest(updates=updates):
                observation = self.observation()
                observation.update(
                    number=1916,
                    statusCheckRollup=[self.check(1, "Remote acceptance")],
                    workflowRuns=[
                        self.run_record(1),
                        self.run_record(2, workflow_id=8, status="pending", conclusion=None, **updates),
                    ],
                )
                self.assertEqual(github_bus.candidate_ci_status(observation)[0], "success")

    def test_latest_workflow_failure_is_not_masked(self):
        observation = self.observation()
        observation["workflowRuns"][1] = self.run_record(2, conclusion="failure")
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "failure")

    def test_latest_job_failure_is_not_masked_by_successful_run_metadata(self):
        observation = self.observation()
        observation["workflowRuns"][1] = self.run_record(2)
        observation["statusCheckRollup"].append(self.check(2, "unit", conclusion="FAILURE"))
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "failure")

    def test_old_late_starting_aggregate_does_not_select_old_workflow(self):
        observation = self.observation()
        observation["statusCheckRollup"][0]["startedAt"] = "2026-09-10T14:09:00Z"
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "running")

    def test_other_workflow_or_event_or_pr_cannot_be_superseded(self):
        for updates in ({"workflow_id": 8}, {"event": "workflow_dispatch"},
                        {"pull_requests": [{"number": 1917}]}):
            with self.subTest(updates=updates):
                observation = self.observation()
                observation["workflowRuns"][1] = self.run_record(2, **updates)
                self.assertEqual(github_bus.candidate_ci_status(observation)[0], "failure")

    def test_distinct_context_checks_are_not_collapsed_by_same_job_name(self):
        observation = self.observation()
        observation["workflowRuns"] = [self.run_record(1), self.run_record(2, event="workflow_dispatch")]
        observation["statusCheckRollup"][1] = self.check(2, "Smoke acceptance")
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "failure")

    def test_same_run_rerun_uses_latest_attempt_job(self):
        observation = self.observation()
        observation["workflowRuns"][1] = self.run_record(2, run_attempt=2)
        observation["statusCheckRollup"].extend([
            self.check(2, "unit", conclusion="FAILURE", startedAt="2026-09-10T14:02:02Z"),
            self.check(2, "unit", startedAt="2026-09-10T14:03:02Z"),
        ])
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "success")

    def test_missing_or_foreign_provenance_never_proves_pass(self):
        mutations = [lambda o: o.update(workflowRuns=[]),
                     lambda o: o.update(workflowRunLookupFailed=True),
                     lambda o: o["workflowRuns"][1].update(head_sha="b" * 40),
                     lambda o: [r.update(head_branch="other") for r in o["workflowRuns"]],
                     lambda o: o["workflowRuns"][1].update(head_branch=""),
                     lambda o: o.update(headRefName=""),
                     lambda o: o["workflowRuns"][1].update(pull_requests=None),
                     lambda o: o["workflowRuns"][1].update(created_at="bad"),
                     lambda o: o["workflowRuns"][1].update(status="completed", conclusion="unknown")]
        for mutate in mutations:
            observation = self.observation()
            mutate(observation)
            with self.subTest(observation=observation):
                self.assertEqual(github_bus.candidate_ci_status(observation)[0], "running")

    def test_non_actions_failure_is_preserved(self):
        observation = self.observation()
        observation["workflowRuns"][1] = self.run_record(2)
        observation["statusCheckRollup"].append({"name": "external", "status": "COMPLETED",
            "conclusion": "FAILURE", "detailsUrl": "https://ci.example.invalid/check/1"})
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "failure")

    def contradictory(self, *extra_checks, runs=None, **row):
        """Raw reads for a finished run with one row still in flight."""
        view = {"url": "https://github.com/example/repo/pull/1916", "state": "OPEN",
                "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                "statusCheckRollup": [
                    self.check(2, "Spec source archive", **{"status": "IN_PROGRESS", **row}), *extra_checks]}
        return view, runs or [self.run_record(2, name="CI", run_attempt=1)]

    def observe(self, view, runs, **failures):
        """Run the real fetch; return the observation and the endpoints read to verify a job.

        The job of the contradictory row is completed. `failures` replaces the
        `run`, `job` or `jobs` response with an exception.
        """
        job = {"id": 20, "run_id": 2, "run_attempt": 1, "head_sha": self.HEAD, "head_branch": self.BRANCH,
               "workflow_name": "CI", "name": "Spec source archive", "status": "completed", "conclusion": "success",
               "html_url": "https://github.com/example/repo/actions/runs/2/job/20",
               "started_at": "2026-09-10T14:02:01Z", "completed_at": "2026-09-10T14:02:09Z",
               "steps": [{"number": 1, "name": "Set up job", "status": "completed", "conclusion": "success"}]}
        responses = {
            "repos/example/repo/actions/runs/2": ("run", runs[0]),
            "repos/example/repo/actions/jobs/20": ("job", job),
            "repos/example/repo/actions/runs/2/attempts/1/jobs?per_page=100":
                ("jobs", [{"total_count": 1, "jobs": [job]}]),
        }
        queried = []

        def gh(args):
            if args[0] == "pr":
                return copy.deepcopy(view)
            if "/actions/runs?head_sha=" in args[1]:
                return [{"workflow_runs": copy.deepcopy(runs)}]
            name, payload = responses[args[1]]
            queried.append(name)
            if name in failures:
                raise failures[name]
            return copy.deepcopy(payload)

        with mock.patch.object(github_bus, "gh_json", side_effect=gh):
            return github_bus.candidate_pr_observation("example/repo", 1916), queried

    def test_a_row_in_flight_inside_a_finished_run_is_not_success_by_itself(self):
        """DEV-FIX-E470FC841BC83344 reproduction: without a job record the
        official classifier keeps reporting running, however often it is read."""
        view, runs = self.contradictory()
        for _ in range(2):
            raw = dict(copy.deepcopy(view), number=1916, workflowRuns=runs)
            self.assertEqual(github_bus.candidate_ci_status(raw)[0], "running")
            self.assertEqual(github_bus.candidate_ci_recovery_observation_succeeded(raw), (False, ""))

    def test_a_verified_job_settles_the_row_for_status_and_recovery(self):
        observation, queried = self.observe(*self.contradictory())
        self.assertEqual(queried, ["run", "job", "jobs"])
        self.assertEqual(observation["jobReconciliation"][0]["reason"], "authoritative_job_completed")
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "success")
        self.assertTrue(github_bus.candidate_ci_recovery_observation_succeeded(observation)[0])

    def test_a_failed_job_lookup_keeps_the_row_running_and_names_the_reason(self):
        for name in ("run", "job", "jobs"):
            with self.subTest(name):
                observation, queried = self.observe(
                    *self.contradictory(), **{name: github_bus.GitHubBusError("HTTP 404: Not Found")})
                self.assertEqual(queried[-1], name)
                self.assertEqual(observation["jobReconciliation"][0]["reason"], "query_failed:GitHubBusError")
                self.assertNotIn("workflowRunLookupFailed", observation)
                self.assertEqual(github_bus.candidate_ci_status(observation)[0], "running")
                self.assertFalse(github_bus.candidate_ci_recovery_observation_succeeded(observation)[0])

    def test_an_outage_during_the_job_lookup_reaches_the_offline_backoff(self):
        for name in ("run", "job", "jobs"):
            with self.subTest(name), self.assertRaises(github_bus.GitHubBusOffline):
                self.observe(*self.contradictory(), **{name: github_bus.GitHubBusOffline("dial tcp")})

    def test_a_settled_row_never_hides_another_workflow_that_failed_or_still_runs(self):
        for state, run_state, expected in (
            ({"conclusion": "FAILURE"}, {"conclusion": "failure"}, "failure"),
            ({"status": "IN_PROGRESS", "conclusion": None}, {"status": "in_progress", "conclusion": None}, "running"),
            ({}, {}, "success"),
        ):
            with self.subTest(expected):
                view, runs = self.contradictory(self.check(3, "lint", workflowName="Lint", **state))
                runs.append(self.run_record(3, name="Lint", workflow_id=8, run_attempt=1, **run_state))
                observation, _ = self.observe(view, runs)
                self.assertTrue(observation["jobReconciliation"][0]["verified"])
                self.assertEqual(github_bus.candidate_ci_status(observation)[0], expected)

    def test_other_shapes_are_classified_as_before_without_a_job_lookup(self):
        failed = self.check(2, "unit", conclusion="FAILURE",
                            detailsUrl="https://github.com/example/repo/actions/runs/2/job/28")

        def run(run_id, **updates):
            return self.run_record(run_id, name="CI", run_attempt=1, **updates)

        cases = {
            "run in progress": (self.contradictory(runs=[run(2, status="in_progress", conclusion=None)]), "running"),
            "run failed": (self.contradictory(runs=[run(2, conclusion="failure")]), "failure"),
            "row has no conclusion": (self.contradictory(conclusion=None), "running"),
            "row failed": (self.contradictory(conclusion="FAILURE"), "failure"),
            "row has no status": (self.contradictory(status=None), "running"),
            "row has no job link": (
                self.contradictory(detailsUrl="https://github.com/example/repo/actions/runs/2"), "running"),
            "newer run of the same workflow": (
                self.contradictory(runs=[run(2), run(3, status="queued", conclusion=None)]), "running"),
            "row belongs to a superseded run": (
                self.contradictory(self.check(3, "Smoke acceptance"), runs=[run(2), run(3)]), "success"),
            "row belongs to another branch": (
                self.contradictory(self.check(3, "Smoke acceptance"),
                                   runs=[run(2, head_branch="claude/other"), run(3)]), "success"),
            "failed row beside an ordinary finished one": (self.contradictory(failed, status="COMPLETED"), "failure"),
        }
        for label, (reads, expected) in cases.items():
            with self.subTest(label):
                observation, queried = self.observe(*reads)
                with mock.patch.object(github_bus, "reconcile_contradictory_action_checks",
                                       side_effect=lambda repo, observation, **_: observation):
                    before, _ = self.observe(*reads)
                self.assertEqual(queried, [])
                observation.pop("jobReconciliation", None)
                self.assertEqual(observation, before)
                self.assertEqual(github_bus.candidate_ci_status(observation)[0], expected)

    def test_metadata_fetch_once_for_actions_and_uses_exact_head(self):
        observation = self.observation()
        runs = observation.pop("workflowRuns")
        with mock.patch.object(github_bus, "gh_json", side_effect=[observation, [{"workflow_runs": runs}]]) as gh:
            result = github_bus.candidate_pr_observation("example/repo", 1916)
        self.assertEqual(result["workflowRuns"], runs)
        self.assertEqual(gh.call_count, 2)
        self.assertEqual(gh.call_args.args[0], ["api", f"repos/example/repo/actions/runs?head_sha={self.HEAD}&per_page=100", "--paginate", "--slurp"])
        with mock.patch.object(github_bus, "gh_json", return_value={"url": "https://github.com/example/repo/pull/1916", "state": "OPEN", "statusCheckRollup": [{"name": "external", "detailsUrl": "https://ci.example.invalid/1"}]}) as gh:
            github_bus.candidate_pr_observation("example/repo", 1916)
        self.assertEqual(gh.call_count, 1)

    def test_incidental_whitespace_on_a_checks_details_url_does_not_suppress_the_actions_lookup(self):
        """DEV-FIX-1992273A4B060926 F1/F1c: a check's `detailsUrl` carrying
        incidental trailing whitespace (observed verbatim from GitHub on a
        noisy read) still fails `github_actions_run_id`'s exact
        `re.fullmatch` (chair_policy.py). Unnormalized, that suppressed
        `observed_run_ids`, which skipped the Actions-run lookup entirely
        and let a run that genuinely completed with conclusion FAILURE be
        trusted at face value as the check row's own reported COMPLETED/
        SUCCESS. Normalizing the url on read keeps the lookup -- and the
        real failure it surfaces -- intact."""
        observation = {
            "url": "https://github.com/example/repo/pull/1916",
            "state": "OPEN", "headRefOid": self.HEAD, "headRefName": self.BRANCH,
            "statusCheckRollup": [
                self.check(1, "Smoke acceptance",
                           detailsUrl="https://github.com/example/repo/actions/runs/1/job/10 "),
            ],
        }
        runs = [self.run_record(1, conclusion="failure")]
        with mock.patch.object(github_bus, "gh_json", side_effect=[observation, [{"workflow_runs": runs}]]) as gh:
            result = github_bus.candidate_pr_observation("example/repo", 1916)
        self.assertEqual(gh.call_count, 2)
        self.assertEqual(
            result["statusCheckRollup"][0]["detailsUrl"],
            "https://github.com/example/repo/actions/runs/1/job/10",
        )
        self.assertEqual(github_bus.candidate_ci_status(result)[0], "failure")

    def test_malformed_details_url_type_is_rejected_at_the_read_boundary(self):
        """DEV-FIX-1992273A4B060926 F1: a check's `detailsUrl` reported as
        some other JSON type (e.g. GitHub wrapping it in a single-element
        array) is not "no link" -- `action_run_id`'s `isinstance` guard
        silently treats that exactly like a legitimate external check with
        no Actions provenance at all, skipping the Actions-run lookup
        entirely and letting this check's own FAILURE conclusion get
        stringified into a URL-shaped `ci_run_url` downstream. Rejecting it
        at the read boundary isolates only this one candidate's read, with
        zero Actions queries -- not a false success."""
        observation = {
            "url": "https://github.com/example/repo/pull/1916",
            "state": "OPEN", "headRefOid": self.HEAD, "headRefName": self.BRANCH,
            "statusCheckRollup": [
                self.check(1, "ci-integ", conclusion="FAILURE",
                           detailsUrl=["https://github.com/example/repo/actions/runs/1/job/10"]),
            ],
        }
        with mock.patch.object(github_bus, "gh_json", side_effect=[observation]) as gh:
            with self.assertRaises(github_bus.GitHubBusError):
                github_bus.candidate_pr_observation("example/repo", 1916)
        gh.assert_called_once()

    def test_incidental_whitespace_on_the_prs_own_url_does_not_defeat_identity_or_caching(self):
        """DEV-FIX-1992273A4B060926 F1/F1c: only a stripped copy of `url` was
        ever validated against the requested PR number; the raw, unstripped
        field was returned as-is. `bin/ai_status.py` always stores `pr_url`
        stripped, so an unstripped observation never matched the value
        already on the task and kept re-triggering a redundant
        `candidate_reconciled` transaction every round even though nothing
        had actually changed."""
        observation = {
            "url": "https://github.com/example/repo/pull/1916 ",
            "state": "OPEN", "headRefOid": self.HEAD, "headRefName": self.BRANCH,
            "statusCheckRollup": [],
        }
        with mock.patch.object(github_bus, "gh_json", return_value=observation):
            result = github_bus.candidate_pr_observation("example/repo", 1916)
        self.assertEqual(result["url"], "https://github.com/example/repo/pull/1916")

    def test_unobserved_new_run_still_blocks_old_success(self):
        observation = self.observation()
        observation["statusCheckRollup"] = [self.check(1, "unit")]
        observation["workflowRuns"][0] = self.run_record(1)
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "running")

    def test_unobserved_new_run_failure_is_not_masked(self):
        observation = self.observation()
        observation["statusCheckRollup"] = [self.check(1, "unit")]
        observation["workflowRuns"][0] = self.run_record(1)
        observation["workflowRuns"][1] = self.run_record(2, conclusion="failure")
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "failure")

    def test_conflicting_duplicate_metadata_stays_pending(self):
        observation = self.observation()
        observation["workflowRuns"].append(self.run_record(2))
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "running")

    def exact_head_suite(self, suite_id):
        return {"id": suite_id, "head_sha": self.HEAD, "head_branch": self.BRANCH,
                "app": {"slug": "github-actions"}}

    def test_empty_sha_filtered_list_recovers_observed_runs_with_exact_suite_coverage(self):
        observation = self.observation()
        observation.pop("workflowRuns")
        observation["statusCheckRollup"] = [self.check(1, "Smoke acceptance"),
                                         self.check(2, "Integration")]
        runs = [self.run_record(1, check_suite_id=101), self.run_record(2, check_suite_id=102)]
        suites = [{"total_count": 2, "check_suites": [self.exact_head_suite(101),
                                                    self.exact_head_suite(102)]}]
        responses = [observation, [{"workflow_runs": []}], *runs, suites]
        with mock.patch.object(github_bus, "gh_json", side_effect=responses) as gh:
            result = github_bus.candidate_pr_observation("example/repo", 1916)
        self.assertEqual(result["workflowRuns"], runs)
        self.assertEqual(github_bus.candidate_ci_status(result)[0], "success")
        self.assertEqual(gh.call_args.args[0], ["api", f"repos/example/repo/commits/{self.HEAD}/check-suites?per_page=100", "--paginate", "--slurp"])

    def test_unreported_new_actions_suite_from_exact_head_keeps_ci_pending(self):
        observation = self.observation()
        observation.pop("workflowRuns")
        observation["statusCheckRollup"] = [self.check(1, "Smoke acceptance")]
        run = self.run_record(1, check_suite_id=101)
        suites = [{"total_count": 2, "check_suites": [self.exact_head_suite(101),
                                                    self.exact_head_suite(102)]}]
        with mock.patch.object(github_bus, "gh_json", side_effect=[
            observation, [{"workflow_runs": []}], run, suites,
        ]):
            result = github_bus.candidate_pr_observation("example/repo", 1916)
        self.assertTrue(result["workflowRunLookupFailed"])
        self.assertEqual(github_bus.candidate_ci_status(result)[0], "running")

    def test_metadata_lookup_failure_stays_pending(self):
        observation = self.observation()
        observation.pop("workflowRuns")
        with mock.patch.object(github_bus, "gh_json", side_effect=[observation, github_bus.GitHubBusError("unavailable")]):
            result = github_bus.candidate_pr_observation("example/repo", 1916)
        self.assertEqual(github_bus.candidate_ci_status(result)[0], "running")

    def _pr3600_snapshot(self, *, job_conclusion="CANCELLED", workflow_runs=None):
        head = "b6b768e21bca264776f21d88a2395bf265561d37"
        branch = "gemini/uv-rag-003-native-narration-wiring"
        run_id = 47367816892
        default_run = {
            "id": run_id,
            "workflow_id": 259608992,
            "head_sha": head,
            "head_branch": branch,
            "event": "pull_request",
            "created_at": "2026-12-04T15:42:39Z",
            "status": "queued",
            "conclusion": None,
            "html_url": f"https://github.com/ajoe734/drts-fleet-platform/actions/runs/{run_id}",
            "pull_requests": [{"number": 3600}],
        }
        return {
            "state": "OPEN",
            "mergeStateStatus": "BLOCKED",
            "number": 3600,
            "headRefOid": head,
            "headRefName": branch,
            "statusCheckRollup": [
                {
                    "name": "Change scope",
                    "workflowName": "CI",
                    "status": "COMPLETED",
                    "conclusion": job_conclusion,
                    "detailsUrl": f"https://github.com/ajoe734/drts-fleet-platform/actions/runs/{run_id}/job/145162301123",
                    "startedAt": "2026-12-04T15:42:40Z",
                }
            ],
            "workflowRuns": [default_run] if workflow_runs is None else workflow_runs,
        }

    def test_cancelled_job_before_workflow_completion_or_replacement_stays_running(self):
        for status in ("queued", "in_progress"):
            with self.subTest(workflow_status=status):
                observation = self._pr3600_snapshot()
                observation["workflowRuns"][0]["status"] = status
                self.assertEqual(github_bus.candidate_ci_status(observation)[0], "running")

    def test_terminal_cancelled_workflow_without_replacement_fails(self):
        observation = self._pr3600_snapshot()
        observation["workflowRuns"][0].update(status="completed", conclusion="cancelled")
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "failure")

        # Publishing a final workflow conclusion ends the grace window even if status lags.
        observation["workflowRuns"][0].update(status="queued", conclusion="cancelled")
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "failure")

        # A completed workflow with success metadata must not mask a cancelled job.
        observation["workflowRuns"][0].update(status="completed", conclusion="success")
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "failure")

    def test_exact_later_queued_workflow_supersedes_cancelled_run_for_same_pr_and_head(self):
        observation = self._pr3600_snapshot()
        old_run = dict(observation["workflowRuns"][0], status="completed", conclusion="cancelled")
        replacement = dict(
            old_run,
            id=47367827162,
            created_at="2026-12-04T15:42:42Z",
            status="queued",
            conclusion=None,
            html_url="https://github.com/ajoe734/drts-fleet-platform/actions/runs/47367827162",
        )
        observation["workflowRuns"] = [old_run, replacement]
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "running")

    def test_genuine_check_failure_from_unfinished_workflow_fails_immediately(self):
        for conclusion in ("FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"):
            for status in ("queued", "in_progress"):
                with self.subTest(conclusion=conclusion, workflow_status=status):
                    observation = self._pr3600_snapshot(job_conclusion=conclusion)
                    observation["workflowRuns"][0]["status"] = status
                    self.assertEqual(github_bus.candidate_ci_status(observation)[0], "failure")

    def test_cancelled_job_requires_its_own_matched_workflow_to_be_inflight(self):
        observation = self._pr3600_snapshot()
        observation["workflowRuns"][0].update(status="completed", conclusion="cancelled")
        other_workflow_inflight = dict(
            observation["workflowRuns"][0],
            id=47367827999,
            workflow_id=259608999,
            created_at="2026-12-04T15:42:42Z",
            status="in_progress",
            conclusion=None,
            html_url="https://github.com/ajoe734/drts-fleet-platform/actions/runs/47367827999",
        )
        observation["workflowRuns"].append(other_workflow_inflight)
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "failure")

    def test_non_actions_cancelled_check_and_mixed_genuine_failure_still_fail(self):
        observation = self._pr3600_snapshot()
        observation["workflowRuns"][0]["status"] = "in_progress"
        observation["statusCheckRollup"].append({
            "name": "external",
            "status": "COMPLETED",
            "conclusion": "CANCELLED",
            "detailsUrl": "https://ci.example.invalid/check/9",
        })
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "failure")

        mixed = self._pr3600_snapshot()
        mixed["workflowRuns"][0]["status"] = "in_progress"
        failing_url = "https://github.com/ajoe734/drts-fleet-platform/actions/runs/47367816892/job/145162301999"
        mixed["statusCheckRollup"].append({
            "name": "Unit tests",
            "workflowName": "CI",
            "status": "COMPLETED",
            "conclusion": "FAILURE",
            "detailsUrl": failing_url,
            "startedAt": "2026-12-04T15:42:41Z",
        })
        self.assertEqual(github_bus.candidate_ci_status(mixed), ("failure", failing_url))

    def test_draft_checkpoint_only_check_is_not_candidate_ci_evidence(self):
        """DEV-FIX-1992273A4B060926 F1 (round 15): while a PR is still
        draft, `ci-integ`'s aggregate check short-circuits to a cheap
        owner-checkpoint pass and reports under the literal name
        `ci-integ (draft checkpoint)` (skills/candidate-lifecycle.md step
        1, .github/workflows/ci-integ.yml's aggregate job) -- not candidate
        CI, even though the workflow run it belongs to genuinely completes
        COMPLETED/SUCCESS. The run's own status/conclusion cannot tell this
        shortcut apart from a real full `ci-integ` run; only this check's
        name can."""
        observation = {
            "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
            "statusCheckRollup": [
                self.check(1, "ci-integ (draft checkpoint)", workflowName="CI (integration trunk)"),
            ],
            "workflowRuns": [self.run_record(1)],
        }
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "running")

    def test_full_ci_integ_check_once_present_supersedes_the_draft_checkpoint(self):
        """Once the draft PR is readied and full CI actually runs, the real
        aggregate check reports plainly as `ci-integ`; its presence (not
        merely a completed workflow run) is what the fix above requires
        before trusting success."""
        observation = {
            "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
            "statusCheckRollup": [
                self.check(1, "ci-integ (draft checkpoint)", workflowName="CI (integration trunk)"),
                self.check(2, "ci-integ", workflowName="CI (integration trunk)"),
            ],
            "workflowRuns": [self.run_record(1), self.run_record(2)],
        }
        self.assertEqual(github_bus.candidate_ci_status(observation)[0], "success")

    def test_stale_failure_is_not_masked_by_a_newer_draft_checkpoint_on_the_same_workflow(self):
        """DEV-FIX-1992273A4B060926 F1 (round 16): an older genuine `ci-integ`
        run FAILED on this head; the PR was then reopened as a draft and a
        newer run on the SAME workflow reported only the
        `ci-integ (draft checkpoint)` shortcut, which completes
        COMPLETED/SUCCESS. Both runs share the same
        (workflow_id, event, head_branch, pr_numbers) supersession context
        used elsewhere to collapse a stale cancelled rerun into its live
        replacement -- without separating draft-checkpoint runs from full
        runs in that same bucket, the newer draft run's "latest wins"
        supersession silently discarded the older failing run's checks
        entirely, resolving a candidate that was never actually retested as
        a false success."""
        failing_url = f"https://github.com/example/repo/actions/runs/1/job/10"
        observation = {
            "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
            "statusCheckRollup": [
                self.check(1, "ci-integ", conclusion="FAILURE", workflowName="CI (integration trunk)"),
                self.check(2, "ci-integ (draft checkpoint)", workflowName="CI (integration trunk)"),
            ],
            "workflowRuns": [self.run_record(1, conclusion="failure"), self.run_record(2)],
        }
        self.assertEqual(github_bus.candidate_ci_status(observation), ("failure", failing_url))

    def test_draft_checkpoint_success_does_not_mask_an_unrelated_workflows_failure(self):
        """DEV-FIX-1992273A4B060926 F1 (round 16): the opposite direction
        of the same bug. The ci-integ workflow has only reported its
        draft-checkpoint shortcut so far (not yet real evidence either
        way), but a completely different, unrelated workflow (e.g.
        CI/lint) has already reported a genuine FAILURE on this same head.
        Short-circuiting on the raw, pre-supersession name set as soon as
        `ci-integ (draft checkpoint)` is present without `ci-integ`
        previously returned "running" immediately, before the failure
        evaluation below ever ran -- masking a real, unrelated failure and
        leaving the candidate stuck reporting "running" (integrating)
        forever instead of reverting to in_progress on its genuine
        failure."""
        failing_url = f"https://github.com/example/repo/actions/runs/3/job/30"
        observation = {
            "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
            "statusCheckRollup": [
                self.check(2, "ci-integ (draft checkpoint)", workflowName="CI (integration trunk)"),
                self.check(3, "CI/lint", conclusion="FAILURE", workflowName="CI/lint"),
            ],
            "workflowRuns": [self.run_record(2), self.run_record(3, workflow_id=8, conclusion="failure")],
        }
        self.assertEqual(github_bus.candidate_ci_status(observation), ("failure", failing_url))

    def test_draft_only_evidence_after_a_genuine_failure_is_evicted_by_a_newer_unchecked_run_stays_running(self):
        """DEV-FIX-1992273A4B060926 F1 (round 17): a genuine `ci-integ`
        FAILURE (run 1) and an unrelated `ci-integ (draft checkpoint)`
        SUCCESS (run 2) are both present. A third, newer run (run 3) shares
        run 1's own non-draft (workflow_id, event, head_branch, pr_numbers)
        context but has not reported any check row yet -- it legitimately
        supersedes run 1's now-stale FAILURE check in that context.
        `candidate_ci_status` computed `draft_only` from the raw,
        pre-supersession rollup (which still saw run 1's genuine FAILURE
        check there) and concluded non-draft evidence existed, so the sole
        evidence that actually *survived* supersession -- run 2's draft
        checkpoint -- was allowed to resolve the candidate to a false
        "success" even though no genuine ci-integ check ever actually
        passed."""
        for run3_conclusion in ("skipped", "neutral", "success"):
            with self.subTest(run3_conclusion=run3_conclusion):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": [
                        self.check(1, "ci-integ", conclusion="FAILURE", workflowName="CI (integration trunk)"),
                        self.check(2, "ci-integ (draft checkpoint)", workflowName="CI (integration trunk)"),
                    ],
                    "workflowRuns": [
                        self.run_record(1, conclusion="failure"),
                        self.run_record(2),
                        self.run_record(3, status="completed", conclusion=run3_conclusion),
                    ],
                }
                self.assertEqual(github_bus.candidate_ci_status(observation)[0], "running")

    def test_stale_draft_checkpoint_does_not_veto_a_newer_genuine_success(self):
        """DEV-FIX-1992273A4B060926 F1 (round 17): the opposite failure
        mode of the same bug. An old `ci-integ (draft checkpoint)` run was
        CANCELLED (e.g. superseded by `ready_for_review` triggering full
        CI, .github/workflows/ci-integ.yml); a newer, genuine `ci-integ`
        run on the same head then actually SUCCEEDED. The draft run lives
        in its own supersession context precisely so a *later* draft
        cannot discard an *earlier* genuine result -- but that same
        separation let the draft's own stale CANCELLED conclusion count as
        a permanent candidate failure, with the newer genuine SUCCESS
        powerless to overturn it. Neither rollup order should matter: the
        draft must never veto a genuine result it didn't even supersede."""
        genuine = self.check(2, "ci-integ", workflowName="CI (integration trunk)")
        draft = self.check(1, "ci-integ (draft checkpoint)", conclusion="CANCELLED",
                            workflowName="CI (integration trunk)")
        for order in ((draft, genuine), (genuine, draft)):
            with self.subTest(order=[c["name"] for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": list(order),
                    "workflowRuns": [
                        self.run_record(1, conclusion="cancelled"),
                        self.run_record(2),
                    ],
                }
                self.assertEqual(github_bus.candidate_ci_status(observation), ("success", genuine["detailsUrl"]))

    def test_candidate_ci_status_prefers_genuine_evidence_url_over_a_retained_draft_regardless_of_rollup_order(self):
        """DEV-FIX-1992273A4B060926 F1 (round 17): once a candidate carries
        both a retained genuine `ci-integ` SUCCESS and a retained,
        unrelated `ci-integ (draft checkpoint)` SUCCESS side by side (their
        own separate supersession contexts, per the fixes above),
        `details_url = details_url or check_url` picked whichever of the
        two happened to appear first in `statusCheckRollup` -- an accident
        of GitHub's own rollup ordering, not evidence. Two
        otherwise-identical observations that only differ in rollup order
        previously reported two different `ci_run_url` values for the same
        candidate state, which made the board's reconciliation treat the
        second, merely-reordered read as new evidence and write again."""
        genuine = self.check(3, "ci-integ", workflowName="CI (integration trunk)")
        draft = self.check(2, "ci-integ (draft checkpoint)", workflowName="CI (integration trunk)")
        for order in ((genuine, draft), (draft, genuine)):
            with self.subTest(order=[c["name"] for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": list(order),
                    "workflowRuns": [self.run_record(2), self.run_record(3)],
                }
                self.assertEqual(github_bus.candidate_ci_status(observation), ("success", genuine["detailsUrl"]))

    def test_candidate_ci_recovery_observation_succeeded_ignores_draft_checkpoint_evidence(self):
        """DEV-FIX-1992273A4B060926 F1 (round 17): recovery evidence must
        stay consistent with `candidate_ci_status` -- a draft checkpoint
        must not supply the recovery URL, and its own non-success
        conclusion must not block recovery once the genuine rerun (sharing
        the originally-failed run's own workflow context) has actually
        succeeded."""
        genuine_url = self.check(3, "ci-integ")["detailsUrl"]
        observation = {
            "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
            "statusCheckRollup": [
                self.check(1, "ci-integ", conclusion="FAILURE", workflowName="CI (integration trunk)"),
                self.check(2, "ci-integ (draft checkpoint)", conclusion="CANCELLED",
                           workflowName="CI (integration trunk)"),
                self.check(3, "ci-integ", workflowName="CI (integration trunk)"),
            ],
            "workflowRuns": [
                self.run_record(1, conclusion="failure"),
                self.run_record(2, conclusion="cancelled"),
                self.run_record(3),
            ],
        }
        recovered, recovery_url = github_bus.candidate_ci_recovery_observation_succeeded(
            observation, failed_run_id=1)
        self.assertTrue(recovered)
        self.assertEqual(recovery_url, genuine_url)

    def test_same_run_draft_and_genuine_checks_still_surface_the_genuine_failure(self):
        """DEV-FIX-1992273A4B060926 F1a (round 18): a single run id reports
        both the draft-checkpoint shortcut (SUCCESS) and a genuine
        `ci-integ` check (FAILURE) -- contradictory data a real workflow
        run can never produce, but it must still never resolve as a false
        success. Excluding a check only by whether its run id was *ever*
        seen on any draft-named check let this genuine, same-run failure
        get silently skipped alongside the draft row it happened to share
        a run id with."""
        failing_url = "https://github.com/example/repo/actions/runs/1/job/11"
        draft = self.check(1, "ci-integ (draft checkpoint)", workflowName="CI (integration trunk)")
        genuine = self.check(1, "ci-integ", conclusion="FAILURE", workflowName="CI (integration trunk)",
                              detailsUrl=failing_url)
        for order in ((draft, genuine), (genuine, draft)):
            with self.subTest(order=[c["name"] for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": list(order),
                    "workflowRuns": [self.run_record(1, conclusion="failure")],
                }
                self.assertEqual(github_bus.candidate_ci_status(observation), ("failure", failing_url))

    def test_stale_draft_checkpoint_with_no_details_url_does_not_veto_a_newer_genuine_success(self):
        """DEV-FIX-1992273A4B060926 F1b (round 18): a stale
        draft-checkpoint run was CANCELLED with an empty `detailsUrl` --
        so its own `action_run_id` cannot be parsed and it can never
        appear in a run-id-keyed exclusion set. Excluding a draft check
        only by matching its run id against that set therefore let this
        unlinked draft leak through untouched and veto a newer, genuine
        `ci-integ` SUCCESS as an ordinary, unlinked failure. Excluding the
        check directly by its own name fixes this regardless of rollup
        order."""
        draft = self.check(1, "ci-integ (draft checkpoint)", conclusion="CANCELLED",
                            workflowName="CI (integration trunk)", detailsUrl="")
        genuine = self.check(2, "ci-integ", workflowName="CI (integration trunk)")
        for order in ((draft, genuine), (genuine, draft)):
            with self.subTest(order=[c["name"] for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": list(order),
                    "workflowRuns": [
                        self.run_record(1, conclusion="cancelled"),
                        self.run_record(2),
                    ],
                }
                self.assertEqual(github_bus.candidate_ci_status(observation), ("success", genuine["detailsUrl"]))

    def test_two_successful_jobs_on_one_run_resolve_the_same_url_regardless_of_rollup_order(self):
        """DEV-FIX-1992273A4B060926 F1c (round 18): once a retry's rerun
        (run 3) reports two successful jobs sharing the same run id -- a
        per-job `candidate` check alongside the genuine aggregate
        `ci-integ` check -- picking a URL by raw rollup order (an accident
        of GitHub's own JSON ordering, not evidence) let two
        otherwise-identical observations that only swap the two jobs'
        order resolve to two different `ci_run_url` values, which made the
        board's reconciliation treat the merely-reordered read as new
        evidence and write again."""
        ci_integ_url = self.check(3, "ci-integ")["detailsUrl"]
        candidate_job = self.check(3, "candidate", workflowName="CI (integration trunk)",
                                    detailsUrl="https://github.com/example/repo/actions/runs/3/job/29")
        ci_integ_job = self.check(3, "ci-integ", workflowName="CI (integration trunk)")
        fixed = [
            self.check(1, "ci-integ", conclusion="FAILURE", workflowName="CI (integration trunk)"),
            self.check(2, "ci-integ (draft checkpoint)", workflowName="CI (integration trunk)"),
        ]
        workflow_runs = [
            self.run_record(1, conclusion="failure"),
            self.run_record(2),
            self.run_record(3),
        ]
        for order in ((candidate_job, ci_integ_job), (ci_integ_job, candidate_job)):
            with self.subTest(order=[c["name"] for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": fixed + list(order),
                    "workflowRuns": workflow_runs,
                }
                self.assertEqual(github_bus.candidate_ci_status(observation), ("success", ci_integ_url))

    def test_candidate_ci_recovery_observation_succeeded_picks_the_same_url_as_candidate_ci_status(self):
        """DEV-FIX-1992273A4B060926 F1c (round 18): the ordinary
        reconciliation path (`candidate_ci_status`) and the CI-recovery
        path (`candidate_ci_recovery_observation_succeeded`) must resolve
        the exact same evidence for the exact same observation. Before
        this fix the two paths disagreed on which of two successful jobs
        sharing one run id to prefer (first-in-rollup-order vs
        last-in-rollup-order), so a retry's recovery transaction and the
        very next, unrelated reconciliation pass over the identical
        observation wrote two different `ci_run_url` values for the same
        candidate generation -- a duplicate `candidate_reconciled`
        transaction with nothing new to report."""
        ci_integ_url = self.check(3, "ci-integ")["detailsUrl"]
        candidate_job = self.check(3, "candidate", workflowName="CI (integration trunk)",
                                    detailsUrl="https://github.com/example/repo/actions/runs/3/job/29")
        ci_integ_job = self.check(3, "ci-integ", workflowName="CI (integration trunk)")
        fixed = [
            self.check(1, "ci-integ", conclusion="FAILURE", workflowName="CI (integration trunk)"),
            self.check(2, "ci-integ (draft checkpoint)", workflowName="CI (integration trunk)"),
        ]
        workflow_runs = [
            self.run_record(1, conclusion="failure"),
            self.run_record(2),
            self.run_record(3),
        ]
        for order in ((candidate_job, ci_integ_job), (ci_integ_job, candidate_job)):
            with self.subTest(order=[c["name"] for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": fixed + list(order),
                    "workflowRuns": workflow_runs,
                }
                status_url = github_bus.candidate_ci_status(observation)[1]
                recovered, recovery_url = github_bus.candidate_ci_recovery_observation_succeeded(
                    observation, failed_run_id=1)
                self.assertTrue(recovered)
                self.assertEqual(recovery_url, ci_integ_url)
                self.assertEqual(status_url, recovery_url)

    def test_contradictory_same_run_mixed_draft_and_genuine_does_not_get_superseded_by_a_later_pure_draft_run(self):
        """DEV-FIX-1992273A4B060926 F1a (round 19): a run that reports both
        the draft-checkpoint shortcut and a genuine `ci-integ` check for
        the same run id is contradictory data a real workflow run can
        never produce, but `latest_workflow_checks` keyed its own
        run-to-run supersession on the same naive "any draft-named check
        seen" rule `candidate_ci_status` had already been fixed to stop
        using (`_draft_checkpoint_run_ids`). That let a later, genuinely
        pure draft-checkpoint run sharing the same workflow context
        supersede the earlier mixed run before `candidate_ci_status` ever
        saw the genuine `ci-integ` FAILURE it carried -- resolving a
        never-fully-tested candidate as a false success."""
        job10 = self.check(1, "ci-integ", workflowName="CI (integration trunk)")
        job20 = self.check(2, "ci-integ (draft checkpoint)", workflowName="CI (integration trunk)")
        failing_url = "https://github.com/example/repo/actions/runs/2/job/21"
        job21 = self.check(2, "ci-integ", conclusion="FAILURE", workflowName="CI (integration trunk)",
                            detailsUrl=failing_url)
        job30 = self.check(3, "ci-integ (draft checkpoint)", workflowName="CI (integration trunk)")
        workflow_runs = [
            self.run_record(1),
            self.run_record(2, conclusion="failure"),
            self.run_record(3),
        ]
        for order in ((job10, job20, job21, job30), (job30, job21, job20, job10)):
            with self.subTest(order=[c["name"] for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": list(order),
                    "workflowRuns": workflow_runs,
                }
                self.assertEqual(github_bus.candidate_ci_status(observation), ("failure", failing_url))

    def test_same_timestamp_duplicate_job_name_breaks_the_tie_by_job_id_not_rollup_order(self):
        """DEV-FIX-1992273A4B060926 F1 (round 19): two check runs can share
        a workflow, name and `startedAt` down to the second (e.g. a job
        rerun whose API timestamp happens to tie with the original).
        Breaking the tie by raw rollup order let the exact same two rows
        resolve to opposite verdicts depending only on which happened to
        come first in GitHub's own JSON -- including silently discarding
        a genuine failure -- and, when both rows are instead SUCCESS,
        flapping the selected URL across otherwise-identical observations
        and writing a duplicate transaction for nothing.

        A job's own id is only usable to pick a *stable* winner among rows
        that already agree on the outcome (round 19's "both-success" case
        below): it is strictly increasing, so it is a property of the
        data, not of rollup order. It is not proof of which of two
        *disagreeing* rows is genuinely later -- a same-run, same-attempt
        pair that disagrees on conclusion has no legitimate "later rerun"
        story at all, whatever job id each one happens to carry. Letting
        job id pick a winner there (round 19) let the exact same
        contradictory pair resolve to a trusted "success" in one
        permutation and a safe "failure" in the other, depending only on
        which row's job id happened to be larger. Such a tie must resolve
        to the non-successful row regardless of input order instead
        (DEV-FIX-1992273A4B060926 F1 round 20)."""
        failing = self.check(1, "ci-integ", conclusion="FAILURE", workflowName="CI (integration trunk)")
        succeeding = self.check(1, "ci-integ", workflowName="CI (integration trunk)",
                                 detailsUrl="https://github.com/example/repo/actions/runs/1/job/11")
        for order in ((failing, succeeding), (succeeding, failing)):
            with self.subTest(case="failure-then-success-distinct-job-ids",
                               order=[c["detailsUrl"] for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": list(order),
                    "workflowRuns": [self.run_record(1)],
                }
                self.assertEqual(
                    github_bus.candidate_ci_status(observation), ("failure", failing["detailsUrl"]))

        # Even the literal same `detailsUrl` (the same job, reported twice
        # with contradictory conclusions) must resolve the same way -- a
        # tied job id does not make the conflict any more resolvable than a
        # distinct one did above.
        same_url = "https://github.com/example/repo/actions/runs/1/job/10"
        failing_same_job = self.check(1, "ci-integ", conclusion="FAILURE",
                                       workflowName="CI (integration trunk)", detailsUrl=same_url)
        succeeding_same_job = self.check(1, "ci-integ", workflowName="CI (integration trunk)",
                                          detailsUrl=same_url)
        for order in ((failing_same_job, succeeding_same_job), (succeeding_same_job, failing_same_job)):
            with self.subTest(case="failure-then-success-identical-job-id",
                               order=[c["conclusion"] for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": list(order),
                    "workflowRuns": [self.run_record(1)],
                }
                self.assertEqual(
                    github_bus.candidate_ci_status(observation), ("failure", same_url))

        first = self.check(1, "ci-integ", workflowName="CI (integration trunk)")
        second = self.check(1, "ci-integ", workflowName="CI (integration trunk)",
                             detailsUrl="https://github.com/example/repo/actions/runs/1/job/11")
        for order in ((first, second), (second, first)):
            with self.subTest(case="both-success", order=[c["detailsUrl"] for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": list(order),
                    "workflowRuns": [self.run_record(1)],
                }
                self.assertEqual(github_bus.candidate_ci_status(observation), ("success", second["detailsUrl"]))

    def test_equivalent_timestamp_spellings_and_a_genuinely_later_retry_resolve_by_real_time_not_text(self):
        """DEV-FIX-1992273A4B060926 F1 (round 21): GitHub can report the
        exact same instant in more than one valid ISO-8601 spelling (a
        `+00:00` offset instead of `Z`, or with fractional seconds). A
        plain string comparison of `startedAt` disagrees with real time
        whenever the two spellings differ in length before they diverge --
        it can even rank a genuinely *later*, millisecond-precision
        timestamp as earlier than a second-precision one. Comparing parsed
        time keeps the winner a property of the data, not of incidental
        formatting or input order: a same-instant-but-differently-spelled
        pair is an unresolvable tie (must resolve to the non-successful
        row), while a genuinely later row -- whichever conclusion it
        carries -- wins outright."""
        failing = self.check(1, "ci-integ", conclusion="FAILURE", workflowName="CI (integration trunk)")
        succeeding = self.check(1, "ci-integ", workflowName="CI (integration trunk)")
        for started, expected in (
            ("2026-09-10T14:01:01+00:00", "failure"),
            ("2026-09-10T14:01:01.500Z", "failure"),
        ):
            with self.subTest(started=started):
                dated_failing = dict(failing, startedAt=started)
                for order in ((dated_failing, succeeding), (succeeding, dated_failing)):
                    observation = {
                        "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                        "statusCheckRollup": list(order),
                        "workflowRuns": [self.run_record(1)],
                    }
                    self.assertEqual(github_bus.candidate_ci_status(observation)[0], expected)

    def test_missing_or_unparseable_started_at_cannot_resolve_an_outcome_disagreement_by_order(self):
        """DEV-FIX-1992273A4B060926 F1 (round 21): a check with no
        `startedAt` at all cannot be proven earlier or later than any
        other row. Defaulting it to "earliest" (as a raw string comparison
        effectively did, since "" sorts before any ISO text) would still
        pick a winner by an unproven assumption of order; this
        unresolvable comparison must fall through to the same
        non-successful-wins rule as a genuine tie, regardless of input
        order."""
        failing = self.check(1, "ci-integ", conclusion="FAILURE", workflowName="CI (integration trunk)")
        del failing["startedAt"]
        succeeding = self.check(1, "ci-integ", workflowName="CI (integration trunk)")
        for order in ((failing, succeeding), (succeeding, failing)):
            with self.subTest(order=[c.get("startedAt") for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": list(order),
                    "workflowRuns": [self.run_record(1)],
                }
                self.assertEqual(github_bus.candidate_ci_status(observation)[0], "failure")

    def test_an_in_flight_rows_stale_success_conclusion_cannot_outvote_a_tied_completed_row(self):
        """DEV-FIX-1992273A4B060926 F1 (round 21): a row that already
        carries a successful `conclusion` while `status` is not COMPLETED
        (e.g. still in flight) is not resolved evidence. Conclusion alone
        previously counted as "ok" in the tie-break, so tied against an
        actually COMPLETED/SUCCESS row at the identical `startedAt`, this
        unresolved row flip-flopped between winning and losing purely by
        processing order instead of always surfacing as unresolved."""
        completed = self.check(1, "ci-integ", workflowName="CI (integration trunk)")
        in_flight = dict(completed, status=None)
        for order in ((completed, in_flight), (in_flight, completed)):
            with self.subTest(order=[c["status"] for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": list(order),
                    "workflowRuns": [self.run_record(1)],
                }
                self.assertEqual(github_bus.candidate_ci_status(observation)[0], "running")

    def test_equivalent_success_evidence_differing_only_by_url_resolves_the_same_way_regardless_of_order(self):
        """DEV-FIX-1992273A4B060926 F1c (round 21): two rows that agree on
        name, workflow, `startedAt` and outcome, and differ only in
        `detailsUrl` (e.g. two plain external checks, or the same Actions
        job linked twice under different query strings), must resolve to
        the same URL regardless of the order they are read in -- otherwise
        an unrelated retry or an ordinary sync of identical data would
        flip `ci_run_url` and write a redundant `candidate_reconciled`
        transaction every round even though nothing had actually
        changed."""
        first = self.check(1, "ci-integ", workflowName="CI (integration trunk)",
                            detailsUrl="https://ci.example.invalid/1")
        second = dict(first, detailsUrl="https://ci.example.invalid/2")
        for order in ((first, second), (second, first)):
            with self.subTest(order=[c["detailsUrl"] for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": list(order),
                }
                self.assertEqual(
                    github_bus.candidate_ci_status(observation),
                    ("success", "https://ci.example.invalid/2"),
                )

    def test_preferred_evidence_url_is_not_displaced_by_a_skipped_sibling_job(self):
        """DEV-FIX-1992273A4B060926 F1c (round 19): the still-recovered
        SUCCESS job must not be displaced by a merely SKIPPED sibling
        check in the same run, even though a SKIPPED conclusion is itself
        a resolved, non-failing state that `candidate_ci_status` otherwise
        accepts as evidence on its own."""
        recovered = self.check(1, "Smoke acceptance", workflowName="CI")
        skipped = self.check(1, "Product smoke acceptance", conclusion="SKIPPED", workflowName="CI",
                              detailsUrl="https://github.com/example/repo/actions/runs/1/job/11")
        observation = {
            "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
            "statusCheckRollup": [recovered, skipped],
            "workflowRuns": [self.run_record(1, workflow_id=8, run_attempt=2)],
        }
        self.assertEqual(
            github_bus.candidate_ci_status(observation, preferred_url=recovered["detailsUrl"]),
            ("success", recovered["detailsUrl"]),
        )

    def test_recovered_retry_evidence_is_not_rewritten_by_the_next_ordinary_sync(self):
        """DEV-FIX-1992273A4B060926 F1c (round 19): once a retry's recovery
        transaction has recorded `ci_run_url` for the workflow that
        actually failed and reran, the task's own `status`/`ci_status`
        flip out of the retry path's guard (status=in_progress,
        ci_status=failure) for the very next sync of the identical,
        unchanged observation. The ordinary reconciliation path then
        re-selects a URL purely from `candidate_ci_status`'s own
        name/run-id ordering, which can legitimately point at a
        different, unrelated-but-also-successful sibling workflow --
        writing a second, redundant `candidate_reconciled` transaction
        with nothing new to report."""
        url = "https://github.com/example/repo/pull/1916"
        handoff = dict(owner="Codex", reviewer="Codex2", candidate_sha=self.HEAD,
                       candidate_branch=self.BRANCH, candidate_generation="first")
        recovered_url = self.check(1, "Smoke acceptance", workflowName="CI")["detailsUrl"]
        observation = dict(
            state="OPEN", number=1916, url=url, isDraft=False,
            headRefOid=self.HEAD, headRefName=self.BRANCH,
            statusCheckRollup=[
                self.check(1, "Smoke acceptance", workflowName="CI"),
                self.check(2, "ci-integ", workflowName="CI (integration trunk)"),
            ],
            workflowRuns=[
                self.run_record(1, workflow_id=8, run_attempt=2),
                self.run_record(2, workflow_id=7),
            ],
        )

        # Round 1: a failed owner-handoff retry recovers via the workflow
        # that actually failed and reran (workflow_id=8).
        task = dict(handoff, id="T", status="in_progress", candidate_review_handoff=handoff,
                    ci_status="failure", ci_sha=self.HEAD, pr_url=url, ci_run_url=recovered_url)
        with mock.patch.object(github_bus, "candidate_pr_observation", return_value=observation), \
                mock.patch.object(github_bus, "run_ai_status") as write:
            changed = github_bus.reconcile_candidate_lifecycle(
                {}, {}, {"tasks": [task]}, "example/repo", runtime_state={"workers": {}})
        self.assertTrue(changed)
        write.assert_called_once()
        self.assertEqual(write.call_args.kwargs["extra_env"]["CI_RUN_URL"], recovered_url)

        # Round 2: the board now reflects the recovery above (status back
        # to "integrating", ci_status "success"); retained_ci_retry no
        # longer applies, so this is an ordinary pass over the exact same,
        # unchanged observation.
        task.update(status="integrating", ci_status="success")
        with mock.patch.object(github_bus, "candidate_pr_observation", return_value=observation), \
                mock.patch.object(github_bus, "run_ai_status") as write:
            changed = github_bus.reconcile_candidate_lifecycle(
                {}, {}, {"tasks": [task]}, "example/repo")
        self.assertFalse(changed, "still-valid recovery evidence was rewritten by an ordinary sync")
        write.assert_not_called()

    def test_an_unordered_non_ok_row_is_not_displaced_by_an_intervening_time_based_tie_break(self):
        """DEV-FIX-1992273A4B060926 F1 (round 22): three rows share a
        workflow, name and run. One (job 10) has no `startedAt` at all and
        is FAILURE; one (job 20) has an earlier, known `startedAt` and is
        also FAILURE; one (job 30) has a later, known `startedAt` and is
        SUCCESS. Job 10 and job 30 can never be proven ordered against each
        other -- no permutation of these three rows may resolve to
        "success".

        The prior left-to-right fold instead let job 20's *provable* (if
        earlier) time stand in for job 10's veto once job 20 had won a
        same-outcome tie-break against job 10 by job id alone: job 20 then
        legitimately lost to job 30 on real time, silently carrying away
        job 10's unprovable-order veto with it. That made the exact same
        three rows resolve to "success" for two of the six orderings and
        "failure" for the other four, depending only on fold order."""
        base = self.check(1, "ci-integ", workflowName="CI (integration trunk)")

        def row(job_id, started, conclusion, **updates):
            check = dict(base, conclusion=conclusion,
                         detailsUrl=f"https://github.com/example/repo/actions/runs/1/job/{job_id}")
            if started is None:
                del check["startedAt"]
            else:
                check["startedAt"] = started
            check.update(updates)
            return check

        unordered_failure = row(10, None, "FAILURE")
        earlier_failure = row(20, "2026-09-10T14:01:00Z", "FAILURE")
        later_success = row(30, base["startedAt"], "SUCCESS")
        for order in itertools.permutations([unordered_failure, earlier_failure, later_success]):
            with self.subTest(order=[c["detailsUrl"].rsplit("/", 1)[-1] for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": list(order),
                    "workflowRuns": [self.run_record(1)],
                }
                self.assertNotEqual(github_bus.candidate_ci_status(observation)[0], "success")

        unordered_queued = row(10, None, None, status="QUEUED")
        for order in itertools.permutations([unordered_queued, earlier_failure, later_success]):
            with self.subTest(order=[c["detailsUrl"].rsplit("/", 1)[-1] for c in order], queued=True):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": list(order),
                    "workflowRuns": [self.run_record(1)],
                }
                self.assertNotEqual(github_bus.candidate_ci_status(observation)[0], "success")

    def test_reordering_three_tied_successful_reruns_always_selects_the_same_url(self):
        """DEV-FIX-1992273A4B060926 F1c (round 22): three successful rows
        share a workflow, name and run; one (job 20) has no `startedAt`,
        one (job 30) has an earlier known `startedAt`, and one (job 10)
        has the latest, known `startedAt`. Only job 10 is provably the
        latest rerun -- job 20's unknown time can never be proven earlier
        -- so job 10 must be selected regardless of input order.

        The prior left-to-right fold instead re-selected a different one
        of the three on every reordering (whichever the fold happened to
        end on), writing a distinct `candidate_reconciled` transaction for
        the exact same underlying CI state on every ordinary sync."""
        base = self.check(1, "ci-integ", workflowName="CI (integration trunk)")

        def row(job_id, started):
            check = dict(base, conclusion="SUCCESS",
                         detailsUrl=f"https://github.com/example/repo/actions/runs/1/job/{job_id}")
            if started is None:
                del check["startedAt"]
            else:
                check["startedAt"] = started
            return check

        unordered = row(20, None)
        earlier = row(30, "2026-09-10T14:01:00Z")
        latest = row(10, "2026-09-10T14:01:01Z")
        for order in itertools.permutations([unordered, earlier, latest]):
            with self.subTest(order=[c["detailsUrl"].rsplit("/", 1)[-1] for c in order]):
                observation = {
                    "state": "OPEN", "number": 1916, "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                    "statusCheckRollup": list(order),
                    "workflowRuns": [self.run_record(1)],
                }
                self.assertEqual(
                    github_bus.candidate_ci_status(observation), ("success", latest["detailsUrl"]))

    def _pr3894_shared_sha_fixture(self):
        head = "aa12030d1082a24f15d71490deb70dc94fb19350"
        branch = "gemini/sr-live-driver-001-dev"
        foreign_branch = "pi/sr-live-driver-001-dev"
        repo = "ajoe734/drts-fleet-platform"
        pr_view = {
            "url": f"https://github.com/{repo}/pull/3894",
            "state": "OPEN",
            "isDraft": False,
            "headRefName": branch,
            "headRefOid": head,
            "mergeStateStatus": "CLEAN",
            "mergeCommit": None,
            "statusCheckRollup": [
                {"workflowName": "CI (integration trunk)", "name": "ci-integ", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T23:37:08Z",
                 "detailsUrl": f"https://github.com/{repo}/actions/runs/49410743107/job/152121497643"},
                {"workflowName": "CI", "name": "Change scope", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T22:41:10Z",
                 "detailsUrl": f"https://github.com/{repo}/actions/runs/49410743258/job/152085018949"},
                {"workflowName": "CI (integration trunk)", "name": "ci-integ", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T23:53:57Z",
                 "detailsUrl": f"https://github.com/{repo}/actions/runs/49410748333/job/152131026518"},
                {"workflowName": "CI", "name": "Change scope", "status": "COMPLETED",
                 "conclusion": "SUCCESS", "startedAt": "2026-12-14T22:45:31Z",
                 "detailsUrl": f"https://github.com/{repo}/actions/runs/49410748352/job/152085036230"},
            ],
        }
        runs = [
            {"id": 49410748333, "workflow_id": 278133575, "event": "pull_request",
             "head_branch": branch, "head_sha": head, "pull_requests": [{"number": 3894}],
             "created_at": "2026-12-14T22:38:07Z", "status": "completed", "conclusion": "success",
             "html_url": f"https://github.com/{repo}/actions/runs/49410748333"},
            {"id": 49410748352, "workflow_id": 259608992, "event": "pull_request",
             "head_branch": branch, "head_sha": head, "pull_requests": [{"number": 3894}],
             "created_at": "2026-12-14T22:38:07Z", "status": "completed", "conclusion": "success",
             "html_url": f"https://github.com/{repo}/actions/runs/49410748352"},
            {"id": 49410743107, "workflow_id": 278133575, "event": "pull_request",
             "head_branch": foreign_branch, "head_sha": head, "pull_requests": [{"number": 3971}],
             "created_at": "2026-12-14T22:38:05Z", "status": "completed", "conclusion": "success",
             "html_url": f"https://github.com/{repo}/actions/runs/49410743107"},
            {"id": 49410743258, "workflow_id": 259608992, "event": "pull_request",
             "head_branch": foreign_branch, "head_sha": head, "pull_requests": [{"number": 3971}],
             "created_at": "2026-12-14T22:38:05Z", "status": "completed", "conclusion": "success",
             "html_url": f"https://github.com/{repo}/actions/runs/49410743258"},
        ]
        return repo, pr_view, runs

    def test_mixed_same_and_foreign_branch_runs_on_shared_sha_resolve_same_branch_only(self):
        """DEV-FIX-3E3178F52AB28C45: PR #3894 shares aa12030d with foreign-branch
        PR #3971. Only target-branch runs and checks are retained."""
        repo, pr_view, runs = self._pr3894_shared_sha_fixture()
        same_ci_integ_url = f"https://github.com/{repo}/actions/runs/49410748333/job/152131026518"
        same_change_scope_url = f"https://github.com/{repo}/actions/runs/49410748352/job/152085036230"

        # Direct latest_workflow_checks + candidate_ci_status path
        direct = {**pr_view, "number": 3894, "workflowRuns": [dict(r) for r in runs]}
        retained_checks, latest_runs = github_bus.latest_workflow_checks(direct)
        self.assertEqual({r["id"] for r in latest_runs}, {49410748333, 49410748352})
        self.assertEqual({github_bus.action_run_id(c) for c in retained_checks}, {49410748333, 49410748352})
        self.assertEqual(github_bus.candidate_ci_status(direct), ("success", same_ci_integ_url))
        self.assertFalse(direct.get("workflowRunLookupFailed"))

        # Full candidate_pr_observation -> candidate_ci_status -> recovery path
        with mock.patch.object(github_bus, "gh_json", side_effect=[pr_view, [{"workflow_runs": runs}]]):
            obs = github_bus.candidate_pr_observation(repo, 3894)
        self.assertFalse(obs.get("workflowRunLookupFailed"))
        self.assertEqual([r["id"] for r in obs["workflowRuns"]], [49410748333, 49410748352])
        self.assertEqual([github_bus.action_run_id(c) for c in obs["statusCheckRollup"]], [49410748333, 49410748352])
        self.assertEqual(github_bus.candidate_ci_status(obs), ("success", same_ci_integ_url))
        recovered, recovery_url = github_bus.candidate_ci_recovery_observation_succeeded(obs)
        self.assertTrue(recovered)
        self.assertIn(recovery_url, {same_ci_integ_url, same_change_scope_url})

    def test_same_branch_failure_or_running_is_preserved_beside_newer_foreign_branch_success(self):
        """A newer foreign-branch success on the same SHA must never mask a
        target-branch failure, cancellation, or in-progress run."""
        repo, pr_view, runs = self._pr3894_shared_sha_fixture()
        same_ci_integ_url = f"https://github.com/{repo}/actions/runs/49410748333/job/152131026518"

        # Same-branch failure + newer foreign-branch success
        fail_view = {**pr_view, "statusCheckRollup": [dict(c) for c in pr_view["statusCheckRollup"]]}
        fail_view["statusCheckRollup"][2]["conclusion"] = "FAILURE"
        fail_runs = [dict(r) for r in runs]
        fail_runs[0].update(conclusion="failure")
        fail_runs[2].update(created_at="2026-12-15T00:00:00Z")
        with mock.patch.object(github_bus, "gh_json", side_effect=[fail_view, [{"workflow_runs": fail_runs}]]):
            obs = github_bus.candidate_pr_observation(repo, 3894)
        self.assertFalse(obs.get("workflowRunLookupFailed"))
        self.assertEqual(github_bus.candidate_ci_status(obs), ("failure", same_ci_integ_url))

        # Same-branch in-progress + newer foreign-branch success
        running_view = {**pr_view, "statusCheckRollup": [dict(c) for c in pr_view["statusCheckRollup"]]}
        running_view["statusCheckRollup"][2].update(status="IN_PROGRESS", conclusion=None)
        running_runs = [dict(r) for r in runs]
        running_runs[0].update(status="in_progress", conclusion=None)
        running_runs[2].update(created_at="2026-12-15T00:00:00Z")
        with mock.patch.object(github_bus, "gh_json", side_effect=[running_view, [{"workflow_runs": running_runs}]]):
            obs = github_bus.candidate_pr_observation(repo, 3894)
        self.assertFalse(obs.get("workflowRunLookupFailed"))
        self.assertEqual(github_bus.candidate_ci_status(obs), ("running", same_ci_integ_url))

    def test_same_branch_success_is_not_blocked_by_foreign_branch_failure_or_incomplete_metadata(self):
        repo, pr_view, runs = self._pr3894_shared_sha_fixture()
        same_ci_integ_url = f"https://github.com/{repo}/actions/runs/49410748333/job/152131026518"

        # Foreign-branch failure + unobserved foreign incomplete run
        bad_foreign_view = {**pr_view, "statusCheckRollup": [dict(c) for c in pr_view["statusCheckRollup"]]}
        bad_foreign_view["statusCheckRollup"][0]["conclusion"] = "FAILURE"
        bad_foreign_runs = [dict(r) for r in runs]
        bad_foreign_runs[2].update(conclusion="failure")
        bad_foreign_runs.append({
            "id": 99999, "workflow_id": 278133575, "event": "pull_request",
            "head_branch": "pi/sr-live-driver-001-dev", "head_sha": pr_view["headRefOid"],
            "pull_requests": None, "created_at": "bad",
            "status": "in_progress", "conclusion": None,
        })
        with mock.patch.object(github_bus, "gh_json", side_effect=[bad_foreign_view, [{"workflow_runs": bad_foreign_runs}]]):
            obs = github_bus.candidate_pr_observation(repo, 3894)
        self.assertFalse(obs.get("workflowRunLookupFailed"))
        self.assertEqual(github_bus.candidate_ci_status(obs), ("success", same_ci_integ_url))

    def test_foreign_branch_only_success_is_strictly_rejected(self):
        """A foreign-branch success must never act as passing evidence when no
        target-branch runs exist, even alongside passing external checks."""
        repo, pr_view, runs = self._pr3894_shared_sha_fixture()
        foreign_only_checks = [dict(c) for c in pr_view["statusCheckRollup"][:2]]
        foreign_only_runs = [dict(r) for r in runs[2:]]

        for extra_checks in ([], [{"name": "external", "status": "COMPLETED", "conclusion": "SUCCESS",
                                   "detailsUrl": "https://ci.example.invalid/check/1"}]):
            with self.subTest(has_external=bool(extra_checks)):
                view = {**pr_view, "statusCheckRollup": foreign_only_checks + extra_checks}
                direct = {**view, "number": 3894, "workflowRuns": [dict(r) for r in foreign_only_runs]}
                with self.assertRaisesRegex(ValueError, "Foreign-branch workflow run"):
                    github_bus.latest_workflow_checks(direct)
                self.assertEqual(github_bus.candidate_ci_status(direct), ("running", ""))
                self.assertTrue(direct.get("workflowRunLookupFailed"))
                self.assertEqual(github_bus.candidate_ci_recovery_observation_succeeded(direct), (False, ""))

                with mock.patch.object(github_bus, "gh_json", side_effect=[view, [{"workflow_runs": foreign_only_runs}]]):
                    obs = github_bus.candidate_pr_observation(repo, 3894)
                self.assertTrue(obs.get("workflowRunLookupFailed"))
                self.assertEqual(obs["workflowRuns"], [])
                self.assertEqual(github_bus.candidate_ci_status(obs), ("running", ""))

    def test_same_branch_draft_checkpoint_cannot_borrow_foreign_full_ci_integ(self):
        repo, pr_view, runs = self._pr3894_shared_sha_fixture()
        draft_check = {
            "workflowName": "CI (integration trunk)",
            "name": github_bus.DRAFT_CHECKPOINT_CHECK_NAME,
            "status": "COMPLETED",
            "conclusion": "SUCCESS",
            "startedAt": "2026-12-14T23:50:00Z",
            "detailsUrl": f"https://github.com/{repo}/actions/runs/49410748333/job/152131026518",
        }
        view = {
            **pr_view,
            "statusCheckRollup": [
                pr_view["statusCheckRollup"][0],  # foreign ci-integ
                draft_check,                        # same-branch draft checkpoint
                pr_view["statusCheckRollup"][3],   # same-branch Change scope
            ],
        }
        with mock.patch.object(github_bus, "gh_json", side_effect=[view, [{"workflow_runs": runs}]]):
            obs = github_bus.candidate_pr_observation(repo, 3894)
        self.assertFalse(obs.get("workflowRunLookupFailed"))
        self.assertEqual(github_bus.candidate_ci_status(obs), ("running", ""))

    def test_observed_foreign_success_with_unobserved_same_branch_pr_run_never_passes(self):
        repo, pr_view, runs = self._pr3894_shared_sha_fixture()
        foreign_only_checks = [dict(c) for c in pr_view["statusCheckRollup"][:2]]
        foreign_runs = [dict(r) for r in runs[2:]]
        for status, conclusion, expected in (
            ("queued", None, "running"),
            ("completed", "failure", "failure"),
            ("completed", "success", "running"),
        ):
            with self.subTest(status=status, conclusion=conclusion):
                unobserved_same_run = {
                    **runs[0],
                    "status": status,
                    "conclusion": conclusion,
                }
                view = {**pr_view, "statusCheckRollup": [dict(c) for c in foreign_only_checks]}
                all_runs = [dict(r) for r in foreign_runs] + [unobserved_same_run]
                with mock.patch.object(github_bus, "gh_json", side_effect=[view, [{"workflow_runs": all_runs}]]):
                    obs = github_bus.candidate_pr_observation(repo, 3894)
                self.assertFalse(obs.get("workflowRunLookupFailed"))
                self.assertEqual(obs["statusCheckRollup"], [])
                self.assertEqual([r["id"] for r in obs["workflowRuns"]], [49410748333])
                self.assertEqual(github_bus.candidate_ci_status(obs)[0], expected)

    def test_foreign_branch_run_with_foreign_head_sha_still_fails_validation(self):
        repo, pr_view, runs = self._pr3894_shared_sha_fixture()
        bad_runs = [dict(r) for r in runs]
        bad_runs[2]["head_sha"] = "b" * 40
        direct = {**pr_view, "number": 3894, "workflowRuns": bad_runs}
        with self.assertRaisesRegex(ValueError, "Missing or foreign-head workflow run"):
            github_bus.latest_workflow_checks(direct)
        with mock.patch.object(github_bus, "gh_json", side_effect=[pr_view, [{"workflow_runs": bad_runs}]]):
            obs = github_bus.candidate_pr_observation(repo, 3894)
        self.assertTrue(obs.get("workflowRunLookupFailed"))
        self.assertEqual(github_bus.candidate_ci_status(obs), ("running", ""))

    def test_ci_recovery_rejects_foreign_failed_run_id_and_preserves_same_branch_recovery(self):
        repo, pr_view, runs = self._pr3894_shared_sha_fixture()
        failed_same = {
            **runs[0],
            "id": 49410748000,
            "created_at": "2026-12-14T22:30:00Z",
            "status": "completed",
            "conclusion": "failure",
            "html_url": f"https://github.com/{repo}/actions/runs/49410748000",
        }
        all_runs = [failed_same, *[dict(r) for r in runs]]
        with mock.patch.object(github_bus, "gh_json", side_effect=[pr_view, [{"workflow_runs": all_runs}]]):
            obs = github_bus.candidate_pr_observation(repo, 3894)
        self.assertEqual(
            github_bus.candidate_ci_recovery_observation_succeeded(obs, failed_run_id=49410748000),
            (True, f"https://github.com/{repo}/actions/runs/49410748333/job/152131026518"),
        )
        # Foreign run id must never satisfy required_run_id, even on direct observation
        direct = {**pr_view, "number": 3894, "workflowRuns": [dict(r) for r in runs]}
        self.assertEqual(
            github_bus.candidate_ci_recovery_observation_succeeded(direct, failed_run_id=49410743107),
            (False, ""),
        )

if __name__ == "__main__":
    unittest.main()


class UiE2EReleaseTests(unittest.TestCase):
    """Run the real reconcile loop; double only GitHub, the board and the log."""

    HEAD = "a" * 40
    BRANCH = "claude/ui-e2e"
    URL = "https://github.com/example/repo/pull/7"
    PENDING = "repos/example/repo/actions/runs/5/pending_deployments"

    def setUp(self) -> None:
        self.run = {"id": 5, "run_attempt": 1, "workflow_id": 7, "event": "pull_request",
                    "path": ".github/workflows/ci-integ.yml", "head_branch": self.BRANCH,
                    "head_sha": self.HEAD, "pull_requests": [{"number": 7}],
                    "created_at": "2026-12-15T15:00:00Z", "status": "waiting", "conclusion": None}
        self.task = {"id": "T", "status": "integrating", "owner": "Codex", "reviewer": "Claude",
                     "candidate_sha": self.HEAD, "reviewed_sha": self.HEAD,
                     "candidate_branch": self.BRANCH, "pr_url": self.URL}
        self.observation = {"state": "OPEN", "number": 7, "url": self.URL, "isDraft": False,
                            "headRefOid": self.HEAD, "headRefName": self.BRANCH,
                            "statusCheckRollup": [{
                                "workflowName": "CI", "name": "lint", "status": "COMPLETED",
                                "conclusion": "SUCCESS", "startedAt": "2026-12-15T15:00:01Z",
                                "detailsUrl": "https://github.com/example/repo/actions/runs/5/job/50"}],
                            "workflowRuns": [self.run]}
        self.waiting = [{"environment": {"id": 31, "name": github_bus.UI_E2E_ENVIRONMENT}},
                        {"environment": {"id": 32, "name": "production"}}]
        self.bus_state = {"tasks": {}}
        self.enterContext(mock.patch.object(
            github_bus, "candidate_pr_observation", side_effect=lambda *_: self.observation))
        self.enterContext(mock.patch.object(github_bus, "run_ai_status"))
        self.log = self.enterContext(mock.patch.object(github_bus, "write_activity_log"))
        self.lookup = self.enterContext(mock.patch.object(
            github_bus, "gh_json", side_effect=lambda _: self.waiting))
        self.gh = self.enterContext(mock.patch.object(github_bus, "run_gh"))

    def sync(self) -> None:
        github_bus.reconcile_candidate_lifecycle(
            {}, self.bus_state, {"tasks": [self.task]}, "example/repo", runtime_state={"workers": {}})

    def test_candidate_under_review_keeps_waiting(self) -> None:
        self.task.update(status="review", reviewed_sha=None)
        self.sync()
        self.lookup.assert_not_called()
        self.gh.assert_not_called()

    def test_approved_candidate_is_released_once_and_only_for_the_ui_environment(self) -> None:
        self.sync()
        self.sync()
        self.gh.assert_called_once()
        args = self.gh.call_args.args[0]
        self.assertEqual(args[:4], ["api", "--method", "POST", self.PENDING])
        self.assertIn("state=approved", args)
        self.assertEqual([arg for arg in args if "environment_ids" in arg], ["environment_ids[]=31"])

    def test_release_waits_until_the_jobs_ask_for_approval(self) -> None:
        waiting, self.waiting = self.waiting, []
        self.sync()
        self.gh.assert_not_called()
        self.waiting = waiting
        self.sync()
        self.gh.assert_called_once()

    def test_a_rerun_is_released_again(self) -> None:
        self.sync()
        self.run["run_attempt"] = 2
        self.sync()
        self.assertEqual(self.gh.call_count, 2)

    def test_other_shas_runs_and_stale_approvals_are_never_released(self) -> None:
        for name, target, change in (
            ("new push", self.observation, {"headRefOid": "b" * 40}),
            ("run of another SHA", self.run, {"head_sha": "b" * 40}),
            ("run of another branch", self.run, {"head_branch": "other/branch"}),
            ("stale approval", self.task, {"reviewed_sha": "b" * 40}),
            ("finished run", self.run, {"status": "completed", "conclusion": "success"}),
            ("other workflow", self.run, {"path": ".github/workflows/deploy-prod.yml"}),
            ("dispatch", self.run, {"event": "workflow_dispatch"}),
        ):
            with self.subTest(name), mock.patch.dict(target, change):
                self.sync()
                self.gh.assert_not_called()

    def test_ci_recovery_releases_without_approval(self) -> None:
        # This route returns to review only after the whole run has passed.
        handoff = {"owner": "Codex", "reviewer": "Claude", "candidate_sha": self.HEAD,
                   "candidate_branch": self.BRANCH, "candidate_generation": "first"}
        self.task.update(handoff, status="in_progress", reviewed_sha=None, ci_status="failure",
                         ci_sha=self.HEAD, candidate_review_handoff=handoff,
                         ci_run_url="https://github.com/example/repo/actions/runs/5/job/50")
        self.sync()
        self.gh.assert_called_once()

    def test_a_refused_release_is_logged_once_and_does_not_stop_the_bus(self) -> None:
        self.gh.side_effect = github_bus.GitHubBusError("HTTP 403")
        self.sync()
        self.sync()
        self.assertEqual(self.gh.call_count, 2)
        failures = [call for call in self.log.call_args_list
                    if call.args[1]["type"] == "candidate_ui_e2e_release_failed"]
        self.assertEqual(len(failures), 1)


class PreMergeIntegrationGateTests(unittest.TestCase):
    """A candidate's green CI describes its own head, not where it will land.

    On 2026-08-17 #1461 and #1462 shared no changed file, each merged green 45
    seconds apart, and together broke dev: one's new test called a function
    whose contract the other had changed. Replayed against this gate, the
    candidate is refused with the exact FileNotFoundError that broke dev, while
    a healthy candidate on current dev still reports `Ran 629 tests ... OK`.
    """

    def _task(self) -> dict:
        return {
            "id": "T-1",
            "status": "integrating",
            "candidate_sha": "abc123",
            "reviewed_sha": "abc123",
            "ci_sha": "abc123",
            "ci_status": "success",
        }

    def _run(self, integrates: tuple[bool, str]):
        config = {"paths": {"activity_log": "/dev/null"}, "github_bus": {"repo": "o/r", "auto_merge": {"enabled": True}}}
        status = {"tasks": [self._task()]}
        bus_state = {"tasks": {}}
        with mock.patch.object(github_bus, "integrates_cleanly_with_dev", return_value=integrates), \
             mock.patch.object(github_bus, "candidate_pr_for_task", return_value=7), \
             mock.patch.object(github_bus, "candidate_pr_observation", return_value=_merge_ready_observation("abc123")), \
             mock.patch.object(github_bus, "write_activity_log") as log, \
             mock.patch.object(github_bus, "run_ai_status"), \
             mock.patch.object(github_bus, "run_gh") as run_gh:
            github_bus.request_candidate_auto_merge(config, bus_state, status, "o/r")
        return run_gh, log, bus_state

    def test_a_candidate_that_breaks_dev_is_not_merged(self) -> None:
        run_gh, log, _ = self._run((False, "orchestrator suite fails on top of origin/dev"))

        run_gh.assert_not_called()
        kinds = [c.args[1].get("type") for c in log.call_args_list]
        self.assertIn("candidate_premerge_check_failed", kinds)

    def test_a_healthy_candidate_still_merges(self) -> None:
        run_gh, _, _ = self._run((True, "Ran 629 tests in 13.9s on top of origin/dev"))

        self.assertEqual(run_gh.call_args.args[0][:2], ["pr", "merge"])

    def test_a_blocked_candidate_is_reported_once_not_every_tick(self) -> None:
        config = {"paths": {"activity_log": "/dev/null"}, "github_bus": {"repo": "o/r", "auto_merge": {"enabled": True}}}
        status = {"tasks": [self._task()]}
        bus_state = {"tasks": {}}
        with mock.patch.object(github_bus, "integrates_cleanly_with_dev", return_value=(False, "nope")), \
             mock.patch.object(github_bus, "candidate_pr_for_task", return_value=7), \
             mock.patch.object(github_bus, "candidate_pr_observation", return_value=_merge_ready_observation("abc123")), \
             mock.patch.object(github_bus, "write_activity_log") as log, \
             mock.patch.object(github_bus, "run_ai_status") as board, \
             mock.patch.object(github_bus, "run_gh"):
            for _ in range(4):
                github_bus.request_candidate_auto_merge(config, bus_state, status, "o/r")

        failures = [c for c in log.call_args_list
                    if c.args[1].get("type") == "candidate_premerge_check_failed"]
        self.assertEqual(len(failures), 1, "a stuck candidate logged on every tick")
        self.assertEqual([c.args[1:3] for c in board.call_args_list], [("note", "T-1")])

    def test_auto_merge_refuses_a_pr_head_that_drifted_after_review(self) -> None:
        config = {"github_bus": {"repo": "o/r", "auto_merge": {"enabled": True}}}
        with (
            mock.patch.object(github_bus, "candidate_pr_for_task", return_value=7),
            mock.patch.object(github_bus, "candidate_pr_observation", return_value={"headRefOid": "later-wip"}),
            mock.patch.object(github_bus, "integrates_cleanly_with_dev") as integrates,
            mock.patch.object(github_bus, "write_activity_log") as log,
            mock.patch.object(github_bus, "run_gh") as run_gh,
        ):
            changed = github_bus.request_candidate_auto_merge(
                config, {"tasks": {}}, {"tasks": [self._task()]}, "o/r"
            )

        self.assertFalse(changed)
        integrates.assert_not_called()
        run_gh.assert_not_called()
        self.assertEqual(log.call_args.args[1]["type"], "candidate_auto_merge_deferred")

    def test_the_gate_abstains_when_it_cannot_run(self) -> None:
        """A gate must never be the reason something else fails."""
        allowed, detail = github_bus.integrates_cleanly_with_dev({}, "abc123")

        self.assertTrue(allowed)
        self.assertIn("skipped", detail)


class RealGitPreMergeGateTests(unittest.TestCase):
    """No-mock regression coverage for `integrates_cleanly_with_dev`.

    On 2026-09-28 the gate's own internal `git merge --no-edit` ran this
    repo's commit-msg hook. The auto-generated merge message ("Merge <sha>
    into HEAD") has no Task-ID trailer, so husky rejected it, and the gate
    read that hook rejection back as "candidate does not merge cleanly" --
    a false conflict on a candidate that never touched a conflicting line.
    These tests build a real repo with a real trailer-enforcing commit-msg
    hook and drive the gate against it, asserting on its actual return
    value rather than a mocked one.
    """

    def _run_git(self, cwd: Path, *args: str) -> None:
        result = subprocess.run(
            ["git", *args], cwd=str(cwd), capture_output=True, text=True, timeout=30
        )
        self.assertEqual(result.returncode, 0, f"git {args} failed: {result.stderr}")

    def _init_repo(self, repo_root: Path) -> None:
        self._run_git(repo_root, "init", "-q", "-b", "dev")
        self._run_git(repo_root, "config", "user.email", "test@example.com")
        self._run_git(repo_root, "config", "user.name", "Test")
        # The gate runs `python3 -m unittest discover` inside this path; it
        # needs at least one passing test or discovery itself exits nonzero
        # ("NO TESTS RAN"), which would masquerade as a broken candidate.
        orch_dir = repo_root / "tools" / "development-orchestrator"
        orch_dir.mkdir(parents=True)
        (orch_dir / "test_placeholder.py").write_text(
            "import unittest\n\n"
            "class PlaceholderTest(unittest.TestCase):\n"
            "    def test_true(self) -> None:\n"
            "        self.assertTrue(True)\n"
        )
        self._commit(repo_root, "base")

    def _install_trailer_hook(self, repo_root: Path) -> None:
        # Mirrors this repo's real husky commit-msg gate: any commit message
        # missing a `Task-ID:` trailer is rejected.
        hook = repo_root / ".git" / "hooks" / "commit-msg"
        hook.write_text("#!/bin/sh\ngrep -q '^Task-ID:' \"$1\" || exit 1\n")
        hook.chmod(0o755)

    def _commit(self, repo_root: Path, message: str) -> str:
        self._run_git(repo_root, "add", "-A")
        result = subprocess.run(
            ["git", "commit", "-q", "--no-verify", "-m", message],
            cwd=str(repo_root), capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, f"commit failed: {result.stderr}")
        return subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=str(repo_root), capture_output=True, text=True, timeout=30,
        ).stdout.strip()

    def _write(self, repo_root: Path, relpath: str, content: str) -> None:
        target = repo_root / relpath
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)

    def _config(self, repo_root: Path) -> dict:
        return {"paths": {"status_file": str(repo_root / "status.json")}}

    def test_hook_rejected_merge_message_is_not_reported_as_a_conflict(self) -> None:
        """dev has advanced since the candidate branched: a real merge commit
        is required, its auto-generated message has no trailer, and the
        commit-msg hook would reject it -- but this is not a conflict."""
        with tempfile.TemporaryDirectory(prefix="premerge-nohook-") as tmp:
            repo_root = Path(tmp)
            self._init_repo(repo_root)
            self._install_trailer_hook(repo_root)

            self._run_git(repo_root, "checkout", "-q", "-b", "candidate")
            self._write(repo_root, "candidate.txt", "candidate change\n")
            candidate_sha = self._commit(repo_root, "candidate change\n\nTask-ID: X\n")

            self._run_git(repo_root, "checkout", "-q", "dev")
            self._write(repo_root, "dev.txt", "dev advances\n")
            self._commit(repo_root, "dev advances\n\nTask-ID: X\n")

            allowed, detail = github_bus.integrates_cleanly_with_dev(
                self._config(repo_root), candidate_sha, integration_ref="dev"
            )

        self.assertTrue(allowed, detail)

    def test_a_real_conflict_is_still_reported(self) -> None:
        """Same hook, but the candidate and dev now edit the same line: this
        must still be refused, so the fix must not have silenced conflict
        detection along with the hook."""
        with tempfile.TemporaryDirectory(prefix="premerge-conflict-") as tmp:
            repo_root = Path(tmp)
            self._init_repo(repo_root)
            self._write(repo_root, "shared.txt", "base\n")
            self._commit(repo_root, "shared base\n\nTask-ID: X\n")
            self._install_trailer_hook(repo_root)

            self._run_git(repo_root, "checkout", "-q", "-b", "candidate")
            self._write(repo_root, "shared.txt", "candidate change\n")
            candidate_sha = self._commit(repo_root, "candidate change\n\nTask-ID: X\n")

            self._run_git(repo_root, "checkout", "-q", "dev")
            self._write(repo_root, "shared.txt", "dev change\n")
            self._commit(repo_root, "dev change\n\nTask-ID: X\n")

            allowed, detail = github_bus.integrates_cleanly_with_dev(
                self._config(repo_root), candidate_sha, integration_ref="dev"
            )

        self.assertFalse(allowed, detail)
        self.assertIn("does not merge", detail)


class CandidateObservationStallReasonTests(unittest.TestCase):
    """DEV-FIX-E80C9DA01F3B4BA8 (`candidate-ci-observation-stall-reason`).

    Exercises the real `sync_github_bus` entry point with real `ai_status`
    board transactions (no mocked `run_ai_status`) so card-visible `next`
    reasons, deduplication across repeated rounds, non-leakage of raw GitHub
    error text, non-interference with genuinely running CI, and recovery to
    CI success + single auto-merge are all verified end to end.
    """

    REPO = "example/repo"
    SHA1 = "a" * 40
    DRIFT_SHA = "f" * 40
    BRANCH = "owner/dev-fix-stall-sample"

    def setUp(self) -> None:
        self.harness = SyncGitHubBusEntryPointTests()
        self.harness.REPO = self.REPO
        self.harness.setUp()
        self.addCleanup(self.harness.doCleanups)

    def _task(self, task_id: str, **overrides: Any) -> dict[str, Any]:
        pr_number = overrides.pop("pr_number", 5001)
        pr_url = f"https://github.com/{self.REPO}/pull/{pr_number}"
        task = {
            "id": task_id,
            "title": task_id,
            "phase": "test",
            "summary_zh": task_id,
            "owner": "Gemini2",
            "reviewer": "Gemini",
            "status": "integrating",
            "depends_on": [],
            "artifacts": [],
            "acceptance": [],
            "next": f"GitHub reconciled candidate {self.SHA1[:12]} from PR #{pr_number}.",
            "last_update": "2026-12-24T01:53:46Z",
            "candidate_generation": "gen-1",
            "candidate_sha": self.SHA1,
            "candidate_branch": self.BRANCH,
            "pr_url": pr_url,
            "reviewed_sha": self.SHA1,
            "ci_sha": self.SHA1,
            "ci_status": "running",
            "ci_run_url": f"https://github.com/{self.REPO}/actions/runs/9002/job/2007",
        }
        task.update(overrides)
        return task

    def _note_logs(self, task_id: str) -> list[dict[str, Any]]:
        return [
            row for row in self.harness.read_logs()
            if row.get("task_id") == task_id and row.get("type") == "note"
        ]

    def _queue_shape(self, shape: dict[str, Any], reads: int) -> None:
        self.harness.queue_view(5001, *[shape["view"]] * reads)
        self.harness.queue_actions_runs(self.SHA1, *[shape["runs"]] * reads)
        for path, payload in shape["api"].items():
            self.harness.queue_api(path, *[payload] * reads)

    def test_deidentified_live_4447_shape_unsettled_job_writes_stall_reason_once_and_recovers(self) -> None:
        ci_integ_url = f"https://github.com/{self.REPO}/actions/runs/{PR4447_TRUNK_RUN}/job/{PR4447_CI_INTEG_JOB}"
        self.harness.write_tasks([self._task("STALL-4447-SHAPE", ci_run_url=ci_integ_url)])
        unsettled = pr4447_reads(self.REPO, 5001, self.BRANCH, self.SHA1, unfinished_step=True)
        settled = pr4447_reads(self.REPO, 5001, self.BRANCH, self.SHA1, unfinished_step=False)

        # Round 1: card already shows ci_status=running with no reason;
        # sync must write the structured stall reason once.
        self._queue_shape(unsettled, 2)
        self.harness.sync()
        after_r1 = self.harness.read_task("STALL-4447-SHAPE")
        self.assertEqual(after_r1["ci_status"], "running")
        self.assertIn("unresolved_job_status_conflict", after_r1["next"])
        self.assertIn("source_conflict_steps", after_r1["next"])
        self.assertIn(f"run {PR4447_CI_RUN}", after_r1["next"])
        self.assertIn(f"job {PR4447_STUCK_JOB}", after_r1["next"])
        self.assertEqual(self.harness.merge_calls, [])
        self.assertEqual(len(self._note_logs("STALL-4447-SHAPE")), 1)

        # Round 2: identical unsettled observation must not write a duplicate note.
        self._queue_shape(unsettled, 2)
        self.harness.sync()
        self.assertEqual(self.harness.read_task("STALL-4447-SHAPE")["ci_status"], "running")
        self.assertEqual(self.harness.merge_calls, [])
        self.assertEqual(len(self._note_logs("STALL-4447-SHAPE")), 1)

        # Round 3: job step completes; card transitions to success and merges once.
        self._queue_shape(settled, 3)
        self.assertTrue(self.harness.sync())
        after_r3 = self.harness.read_task("STALL-4447-SHAPE")
        self.assertEqual(after_r3["ci_status"], "success")
        self.assertEqual(after_r3["next"], f"GitHub reconciled candidate {self.SHA1[:12]} from PR #5001.")
        self.assertEqual(
            self.harness.merge_calls,
            [["pr", "merge", "5001", "--repo", self.REPO, "--auto", "--squash"]],
        )

    def test_pr4447_reads_with_one_changed_fact_are_never_success_or_merged(self) -> None:
        """DEV-FIX-322CF57FBAE2E821: counterexamples to the live #4447 reads
        that settle. An unfinished step and a moved PR head have their own
        tests in this class."""
        runs_url = f"https://github.com/{self.REPO}/actions/runs"
        ci_integ_url = f"{runs_url}/{PR4447_TRUNK_RUN}/job/{PR4447_CI_INTEG_JOB}"
        stuck = f"run {PR4447_CI_RUN} job {PR4447_STUCK_JOB}"
        base_next = f"GitHub reconciled candidate {self.SHA1[:12]} from PR #5001"

        def job_of_another_commit(rows: dict[str, Any], run: dict[str, Any], job: dict[str, Any]) -> None:
            job["head_sha"] = self.DRIFT_SHA

        def stuck_row_failed(rows: dict[str, Any], run: dict[str, Any], job: dict[str, Any]) -> None:
            rows["Spec source archive"]["conclusion"] = "FAILURE"
            job["conclusion"] = "failure"

        def run_failed(rows: dict[str, Any], run: dict[str, Any], job: dict[str, Any]) -> None:
            run["conclusion"] = "failure"

        def other_check_failed(rows: dict[str, Any], run: dict[str, Any], job: dict[str, Any]) -> None:
            rows["Smoke acceptance"]["conclusion"] = "FAILURE"

        # change, (status, ci_status, ci_run_url), card `next`, why the stuck row was kept (None: never looked up)
        cases = (
            (job_of_another_commit, ("integrating", "running", ci_integ_url),
             f"{base_next}; CI remains running: unresolved contradictory job status ({stuck} identity_mismatch_sha).",
             "identity_mismatch_sha"),
            (stuck_row_failed, ("in_progress", "failure", f"{runs_url}/{PR4447_CI_RUN}/job/{PR4447_STUCK_JOB}"),
             f"{base_next}.", None),
            (run_failed, ("in_progress", "failure", f"{runs_url}/{PR4447_CI_RUN}"),
             f"{base_next}.", "run_not_completed_success"),
            (other_check_failed, ("in_progress", "failure", f"{runs_url}/{PR4447_CI_RUN}/job/159104180045"),
             f"{base_next}.", "unresolved_job_status_conflict (source_conflict_attempt_failure)"),
        )
        for change, outcome, expected_next, kept in cases:
            with self.subTest(change.__name__):
                self.setUp()  # A fresh board for every case.
                self.harness.write_tasks([self._task("PR-4447-CASE", ci_run_url=ci_integ_url)])
                pr = pr4447_reads(self.REPO, 5001, self.BRANCH, self.SHA1)
                actions = f"repos/{self.REPO}/actions"
                change(
                    {row["name"]: row for row in pr["view"]["statusCheckRollup"]
                     if f"/runs/{PR4447_CI_RUN}/" in row["detailsUrl"]},
                    pr["api"][f"{actions}/runs/{PR4447_CI_RUN}"], pr["api"][f"{actions}/jobs/{PR4447_STUCK_JOB}"],
                )
                # Enough reads for a wrong success to get as far as `gh pr merge`.
                self._queue_shape(pr, 6)
                for _ in range(2):
                    self.harness.sync()
                    card = self.harness.read_task("PR-4447-CASE")
                    self.assertEqual((card["status"], card["ci_status"], card["ci_run_url"]), outcome)
                    self.assertEqual(card["next"], expected_next)
                    self.assertEqual(self.harness.merge_calls, [])
                # Each event once: the second round wrote nothing.
                checked = [(
                    "github_candidate_job_row_checked",
                    f"PR #5001 has check rows in flight with a passing conclusion: {stuck} kept, {kept}",
                )] if kept else []
                write = "note" if outcome[1] == "running" else "candidate_reconciled"
                self.assertEqual(
                    [(row["type"], row["message"]) for row in self.harness.read_logs()],
                    [*checked, (write, expected_next)],
                )

    def test_head_mismatch_writes_card_reason_once_after_consecutive_rounds_and_recovers(self) -> None:
        pr_url = f"https://github.com/{self.REPO}/pull/5001"
        self.harness.write_tasks([self._task("STALL-HEAD", status="review", reviewed_sha="")])
        drifted = self.harness.observation(url=pr_url, branch=self.BRANCH, head=self.DRIFT_SHA, ci="success")
        recovered = self.harness.observation(url=pr_url, branch=self.BRANCH, head=self.SHA1, ci="success")

        for _ in range(3):
            self.harness.queue_view(5001, drifted, drifted)
            self.harness.sync()
            card = self.harness.read_task("STALL-HEAD")
            self.assertEqual(card["ci_status"], "running")
            self.assertIn("PR #5001", card["next"])
            self.assertIn(self.SHA1[:12], card["next"])
            self.assertIn("head", card["next"].lower())
            self.assertNotIn(self.DRIFT_SHA, card["next"])
            self.assertNotIn(self.DRIFT_SHA[:12], card["next"])
            self.assertEqual(self.harness.merge_calls, [])
        self.assertEqual(len(self._note_logs("STALL-HEAD")), 1)

        # Approve on SHA1 once the head matches again, then confirm full recovery merges.
        approved_task = self.harness.read_task("STALL-HEAD")
        approved_task["status"] = "integrating"
        approved_task["reviewed_sha"] = self.SHA1
        self.harness.write_tasks([approved_task])
        self.harness.queue_view(5001, recovered, recovered, recovered)
        self.assertTrue(self.harness.sync())
        after_recovery = self.harness.read_task("STALL-HEAD")
        self.assertEqual(after_recovery["ci_status"], "success")
        self.assertEqual(after_recovery["next"], f"GitHub reconciled candidate {self.SHA1[:12]} from PR #5001.")
        self.assertEqual(
            self.harness.merge_calls,
            [["pr", "merge", "5001", "--repo", self.REPO, "--auto", "--squash"]],
        )

    def test_branch_mismatch_writes_card_reason_once_after_consecutive_rounds_and_recovers(self) -> None:
        pr_url = f"https://github.com/{self.REPO}/pull/5001"
        self.harness.write_tasks([self._task("STALL-BRANCH")])
        wrong_branch = self.harness.observation(
            url=pr_url, branch="leak@example.invalid", head=self.SHA1, ci="success"
        )
        recovered = self.harness.observation(url=pr_url, branch=self.BRANCH, head=self.SHA1, ci="success")

        for _ in range(3):
            self.harness.queue_view(5001, wrong_branch, wrong_branch)
            self.harness.sync()
            card = self.harness.read_task("STALL-BRANCH")
            self.assertEqual(card["ci_status"], "running")
            self.assertIn("PR #5001", card["next"])
            self.assertIn(self.BRANCH, card["next"])
            self.assertIn("branch", card["next"].lower())
            self.assertNotIn("@", card["next"])
            self.assertNotIn("example.invalid", card["next"])
            self.assertEqual(self.harness.merge_calls, [])
        self.assertEqual(len(self._note_logs("STALL-BRANCH")), 1)

        self.harness.queue_view(5001, recovered, recovered, recovered)
        self.assertTrue(self.harness.sync())
        after_recovery = self.harness.read_task("STALL-BRANCH")
        self.assertEqual(after_recovery["ci_status"], "success")
        self.assertEqual(after_recovery["next"], f"GitHub reconciled candidate {self.SHA1[:12]} from PR #5001.")
        self.assertEqual(
            self.harness.merge_calls,
            [["pr", "merge", "5001", "--repo", self.REPO, "--auto", "--squash"]],
        )

    def test_workflow_run_lookup_failed_writes_card_reason_once_after_consecutive_rounds_and_recovers(self) -> None:
        pr_url = f"https://github.com/{self.REPO}/pull/5001"
        self.harness.write_tasks([self._task("STALL-LOOKUP")])
        linked = {
            "url": pr_url, "state": "OPEN", "isDraft": False,
            "baseRefName": "dev", "headRefName": self.BRANCH, "headRefOid": self.SHA1,
            "mergeStateStatus": "CLEAN", "mergeCommit": None,
            "statusCheckRollup": [
                {
                    "workflowName": "CI", "name": name, "status": "COMPLETED", "conclusion": "SUCCESS",
                    "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/9001/job/{jid}",
                }
                for jid, name in ((3001, "Commit trailers"), (3002, "Runtime mirror guard"), (3003, "Smoke acceptance"))
            ] + [{
                "workflowName": "CI (integration trunk)", "name": "ci-integ",
                "status": "COMPLETED", "conclusion": "SUCCESS",
                "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/9002/job/3004",
            }],
        }
        raw_err = subprocess.CompletedProcess(["gh"], 1, "", "HTTP 404 secret-token@example.invalid")
        ok_runs = [{"workflow_runs": [
            {
                "id": 9001, "name": "CI", "workflow_id": 101, "path": ".github/workflows/ci.yml",
                "event": "pull_request",
                "head_branch": self.BRANCH, "head_sha": self.SHA1,
                "pull_requests": [{"number": 5001}],
                "created_at": "2026-12-24T01:32:07Z",
                "status": "completed", "conclusion": "success",
                "html_url": f"https://github.com/{self.REPO}/actions/runs/9001",
            },
            {
                "id": 9002, "name": "CI (integration trunk)", "workflow_id": 102,
                "path": ".github/workflows/ci-integ.yml", "event": "pull_request",
                "head_branch": self.BRANCH, "head_sha": self.SHA1,
                "pull_requests": [{"number": 5001}],
                "created_at": "2026-12-24T01:32:07Z",
                "status": "completed", "conclusion": "success",
                "html_url": f"https://github.com/{self.REPO}/actions/runs/9002",
            },
        ]}]

        for _ in range(3):
            self.harness.queue_view(5001, linked, linked)
            self.harness.queue_actions_runs(self.SHA1, raw_err, raw_err)
            self.harness.sync()
            card = self.harness.read_task("STALL-LOOKUP")
            self.assertEqual(card["ci_status"], "running")
            self.assertIn("PR #5001", card["next"])
            self.assertIn("workflow run lookup", card["next"].lower())
            self.assertNotIn("@", card["next"])
            self.assertNotIn("secret-token", card["next"])
            self.assertNotIn("example.invalid", card["next"])
            self.assertNotIn("HTTP 404", card["next"])
            self.assertEqual(self.harness.merge_calls, [])
        self.assertEqual(len(self._note_logs("STALL-LOOKUP")), 1)

        self.harness.queue_view(5001, linked, linked, linked)
        self.harness.queue_actions_runs(self.SHA1, ok_runs, ok_runs, ok_runs)
        self.assertTrue(self.harness.sync())
        after_recovery = self.harness.read_task("STALL-LOOKUP")
        self.assertEqual(after_recovery["ci_status"], "success")
        self.assertEqual(after_recovery["next"], f"GitHub reconciled candidate {self.SHA1[:12]} from PR #5001.")
        self.assertEqual(
            self.harness.merge_calls,
            [["pr", "merge", "5001", "--repo", self.REPO, "--auto", "--squash"]],
        )

    def test_sync_deferred_writes_deidentified_card_reason_once_and_recovers(self) -> None:
        pr_url = f"https://github.com/{self.REPO}/pull/5001"
        self.harness.write_tasks([self._task("STALL-DEFERRED")])
        raw_err = subprocess.CompletedProcess(["gh"], 1, "", "HTTP 500 user@example.invalid")
        recovered = self.harness.observation(url=pr_url, branch=self.BRANCH, head=self.SHA1, ci="success")

        for round_index in range(3):
            self.harness.queue_view(5001, raw_err, raw_err)
            self.harness.sync()
            card = self.harness.read_task("STALL-DEFERRED")
            self.assertEqual(card["ci_status"], "running")
            self.assertNotIn("@", card["next"])
            self.assertNotIn("example.invalid", card["next"])
            self.assertEqual(self.harness.merge_calls, [])
            if round_index >= 1:
                self.assertIn("github_http_500", card["next"])
                self.assertIn("deferred", card["next"].lower())
        self.assertEqual(len(self._note_logs("STALL-DEFERRED")), 1)

        self.harness.queue_view(5001, recovered, recovered, recovered)
        self.assertTrue(self.harness.sync())
        after_recovery = self.harness.read_task("STALL-DEFERRED")
        self.assertEqual(after_recovery["ci_status"], "success")
        self.assertEqual(after_recovery["next"], f"GitHub reconciled candidate {self.SHA1[:12]} from PR #5001.")
        self.assertEqual(
            self.harness.merge_calls,
            [["pr", "merge", "5001", "--repo", self.REPO, "--auto", "--squash"]],
        )

    def test_draft_checkpoint_only_writes_card_reason_once_and_recovers_on_full_ci(self) -> None:
        pr_url = f"https://github.com/{self.REPO}/pull/5001"
        self.harness.write_tasks([self._task("STALL-DRAFT-ONLY")])
        draft_only = {
            "url": pr_url, "state": "OPEN", "isDraft": False,
            "baseRefName": "dev", "headRefName": self.BRANCH, "headRefOid": self.SHA1,
            "mergeStateStatus": "CLEAN", "mergeCommit": None,
            "statusCheckRollup": [{
                "name": "ci-integ (draft checkpoint)", "workflowName": "CI (integration trunk)",
                "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": "",
            }],
        }
        full_ci = self.harness.observation(url=pr_url, branch=self.BRANCH, head=self.SHA1, ci="success")

        for _ in range(2):
            self.harness.queue_view(5001, draft_only, draft_only)
            self.harness.sync()
            card = self.harness.read_task("STALL-DRAFT-ONLY")
            self.assertEqual(card["ci_status"], "running")
            self.assertIn("draft checkpoint", card["next"].lower())
            self.assertEqual(self.harness.merge_calls, [])
        self.assertEqual(len(self._note_logs("STALL-DRAFT-ONLY")), 1)

        self.harness.queue_view(5001, full_ci, full_ci, full_ci)
        self.assertTrue(self.harness.sync())
        after_recovery = self.harness.read_task("STALL-DRAFT-ONLY")
        self.assertEqual(after_recovery["ci_status"], "success")
        self.assertEqual(after_recovery["next"], f"GitHub reconciled candidate {self.SHA1[:12]} from PR #5001.")
        self.assertEqual(
            self.harness.merge_calls,
            [["pr", "merge", "5001", "--repo", self.REPO, "--auto", "--squash"]],
        )

    def test_genuinely_running_ci_is_not_misreported_as_stalled(self) -> None:
        pr_url = f"https://github.com/{self.REPO}/pull/5001"
        base_next = f"GitHub reconciled candidate {self.SHA1[:12]} from PR #5001."
        self.harness.write_tasks([self._task("NORMAL-RUNNING")])
        normal_running = {
            "url": pr_url, "state": "OPEN", "isDraft": False,
            "baseRefName": "dev", "headRefName": self.BRANCH, "headRefOid": self.SHA1,
            "mergeStateStatus": "CLEAN", "mergeCommit": None,
            "statusCheckRollup": [{
                "name": "lint", "workflowName": "CI",
                "status": "IN_PROGRESS", "conclusion": None,
                "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/9001/job/3001",
            }],
        }
        in_flight_runs = [{"workflow_runs": [{
            "id": 9001, "workflow_id": 101, "event": "pull_request",
            "head_branch": self.BRANCH, "head_sha": self.SHA1,
            "pull_requests": [{"number": 5001}],
            "created_at": "2026-12-24T01:32:07Z",
            "status": "in_progress", "conclusion": None,
            "html_url": f"https://github.com/{self.REPO}/actions/runs/9001",
        }]}]

        for _ in range(3):
            self.harness.queue_view(5001, normal_running, normal_running)
            self.harness.queue_actions_runs(self.SHA1, in_flight_runs, in_flight_runs)
            self.harness.sync()
            card = self.harness.read_task("NORMAL-RUNNING")
            self.assertEqual(card["ci_status"], "running")
            self.assertEqual(card["next"], base_next)
        self.assertEqual(self._note_logs("NORMAL-RUNNING"), [])
        self.assertEqual(self.harness.merge_calls, [])

        # Even with a stale draft checkpoint row beside a genuinely running
        # full CI workflow, do not misreport as draft-only stall.
        with_stale_draft = {
            **normal_running,
            "statusCheckRollup": [
                {
                    "name": "ci-integ (draft checkpoint)", "workflowName": "CI (integration trunk)",
                    "status": "COMPLETED", "conclusion": "SUCCESS",
                    "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/8002/job/2005",
                },
                *normal_running["statusCheckRollup"],
            ],
        }
        mixed_runs = [{"workflow_runs": [
            {
                "id": 8002, "workflow_id": 102, "event": "pull_request",
                "head_branch": self.BRANCH, "head_sha": self.SHA1,
                "pull_requests": [{"number": 5001}],
                "created_at": "2026-12-24T01:28:48Z",
                "status": "completed", "conclusion": "success",
                "html_url": f"https://github.com/{self.REPO}/actions/runs/8002",
            },
            *in_flight_runs[0]["workflow_runs"],
        ]}]
        self.harness.queue_view(5001, with_stale_draft, with_stale_draft)
        self.harness.queue_actions_runs(self.SHA1, mixed_runs, mixed_runs)
        self.harness.sync()
        card = self.harness.read_task("NORMAL-RUNNING")
        self.assertEqual(card["ci_status"], "running")
        self.assertEqual(card["next"], base_next)
        self.assertEqual(self._note_logs("NORMAL-RUNNING"), [])
        self.assertEqual(self.harness.merge_calls, [])

    def test_stale_success_candidate_cannot_merge_while_unverified_and_records_reason(self) -> None:
        pr_url = f"https://github.com/{self.REPO}/pull/5001"
        self.harness.write_tasks([self._task("STALE-SUCCESS", ci_status="success")])
        drifted = self.harness.observation(url=pr_url, branch=self.BRANCH, head=self.DRIFT_SHA, ci="success")

        # Post-approval drift immediately invalidates approval/CI and converts
        # the PR back to draft so full CI cannot run until fresh signoff.
        self.harness.queue_view(5001, drifted, drifted)
        self.harness.sync()
        card = self.harness.read_task("STALE-SUCCESS")
        self.assertEqual(card["status"], "in_progress")
        self.assertNotIn("reviewed_sha", card)
        self.assertNotIn("ci_status", card)
        self.assertIn("invalidated", card["next"].lower())
        self.assertEqual(self.harness.merge_calls, [])
        self.assertEqual(
            self.harness.ready_calls,
            [["pr", "ready", "5001", "--undo", "--repo", self.REPO]],
        )


class UnchangedCiStallReasonTests(unittest.TestCase):
    """DEV-FIX-1444E74891D52401 (`github-candidate-running-without-reason`).

    A candidate whose CI stays `running` with nothing left to explain it must
    name what it waits for once its checks and runs stop changing. Every round
    goes through the real `sync_github_bus` and real board transactions; only
    GitHub and the clock are scripted.
    """

    REPO = "example/repo"
    SHA = "c" * 40
    BRANCH = "owner/unchanged-ci-sample"
    PR = 5002
    BASE_NEXT = f"GitHub reconciled candidate {'c' * 12} from PR #5002."
    MERGE = [["pr", "merge", "5002", "--repo", "example/repo", "--auto", "--squash"]]

    def setUp(self) -> None:
        self.harness = SyncGitHubBusEntryPointTests()
        self.harness.REPO = self.REPO
        self.harness.setUp()
        self.addCleanup(self.harness.doCleanups)
        self.minutes = 0
        start = datetime.now(timezone.utc).replace(microsecond=0)
        self.enterContext(mock.patch.object(
            github_bus, "_iso_now_dt", side_effect=lambda: start + timedelta(minutes=self.minutes)))

    def _write_task(self, **overrides: Any) -> None:
        self.harness.write_tasks([{
            "id": "UNCHANGED-CI", "title": "UNCHANGED-CI", "phase": "test", "summary_zh": "UNCHANGED-CI",
            "owner": "Gemini2", "reviewer": "Claude", "status": "integrating",
            "depends_on": [], "artifacts": [], "acceptance": [],
            "next": self.BASE_NEXT, "last_update": "2026-12-24T17:00:10Z",
            "candidate_generation": "gen-1", "candidate_sha": self.SHA, "candidate_branch": self.BRANCH,
            "pr_url": f"https://github.com/{self.REPO}/pull/{self.PR}", "reviewed_sha": self.SHA,
            "ci_sha": self.SHA, "ci_status": "running", **overrides,
        }])

    def _live_4537(self, trunk_state: str = "in_flight") -> dict[str, Any]:
        """De-identified copy of what GitHub returned for PR #4537 on
        2026-12-24T17:10Z, reduced to the rows that matter: the draft-stage
        runs it superseded, a finished CI run, and an integration run with one
        finished shard and two in flight. A row in flight carries an empty
        conclusion and a zero completion time. `trunk_state` sets how the
        integration run looks in a later read."""
        day = "2026-12-24T"
        ci, trunk = ("CI", 101), ("CI (integration trunk)", 102)

        def run(run_id: int, workflow: tuple[str, int], created: str, status: str, conclusion: str | None) -> dict[str, Any]:
            return {
                "id": run_id, "name": workflow[0], "workflow_id": workflow[1], "event": "pull_request",
                "run_attempt": 1, "head_branch": self.BRANCH, "head_sha": self.SHA,
                "pull_requests": [{"number": self.PR}], "created_at": day + created,
                "run_started_at": day + created, "updated_at": day + "17:05:40Z",
                "status": status, "conclusion": conclusion,
                "html_url": f"https://github.com/{self.REPO}/actions/runs/{run_id}",
            }

        def row(
            of: dict[str, Any], name: str, job_id: int, started: str, completed: str = "",
            conclusion: str = "SUCCESS", status: str = "COMPLETED",
        ) -> dict[str, Any]:
            return {
                "__typename": "CheckRun", "workflowName": of["name"], "name": name, "status": status,
                "conclusion": conclusion if completed else "", "startedAt": day + started,
                "completedAt": day + completed if completed else "0001-01-01T00:00:00Z",
                "detailsUrl": f"{of['html_url']}/job/{job_id}",
            }

        old_ci = run(8101, ci, "16:55:40Z", "completed", "cancelled")
        draft = run(8102, trunk, "16:55:40Z", "completed", "cancelled")
        done_ci = run(9101, ci, "16:57:27Z", "completed", "success")
        integration = run(9102, trunk, "16:57:27Z", "in_progress", None)
        shard = {
            number: row(integration, f"Unit tests (shard {number}/4)", 3100 + number, started, status="IN_PROGRESS")
            for number, started in ((1, "17:05:22Z"), (2, "17:05:04Z"))
        }
        finished = {
            1: row(integration, "Unit tests (shard 1/4)", 3101, "17:05:22Z", "17:17:30Z"),
            2: row(integration, "Unit tests (shard 2/4)", 3102, "17:05:04Z", "17:16:10Z"),
        }
        aggregate: list[dict[str, Any]] = []
        if trunk_state == "progressed":
            shard[2] = finished[2]
        elif trunk_state in {"success", "failure", "cancelled"}:
            shard = finished
            integration.update(status="completed", conclusion=trunk_state)
            aggregate = [row(integration, "ci-integ", 3110, "17:18:00Z", "17:18:02Z", trunk_state.upper())]
        elif trunk_state == "held_for_approval":
            shard = {**finished, 3: row(integration, "ui-route-e2e", 3120, "17:04:06Z", status="WAITING")}
            integration["status"] = "waiting"
        elif trunk_state != "in_flight":
            raise ValueError(trunk_state)
        return {
            "view": {
                "url": f"https://github.com/{self.REPO}/pull/{self.PR}", "state": "OPEN", "isDraft": False,
                "baseRefName": "dev", "headRefName": self.BRANCH, "headRefOid": self.SHA, "mergeStateStatus": "BLOCKED",
                "mergeCommit": None,
                "statusCheckRollup": [
                    row(old_ci, "Product fast checks (lint/typecheck/native passenger)", 2101, "16:56:58Z",
                        "16:57:43Z", "CANCELLED"),
                    row(old_ci, "Smoke acceptance", 2102, "16:57:50Z", "16:57:52Z", "FAILURE"),
                    row(draft, "lint", 2103, "16:57:20Z", "16:57:19Z", "SKIPPED"),
                    row(draft, "ci-integ (draft checkpoint)", 2104, "17:02:36Z", "17:02:38Z"),
                    row(done_ci, "Commit trailers", 2999, "17:04:30Z", "17:04:35Z"),
                    row(done_ci, "Runtime mirror guard", 3000, "17:04:30Z", "17:04:35Z"),
                    row(done_ci, "Smoke acceptance", 3001, "17:04:38Z", "17:04:40Z"),
                    row(integration, "lint", 3100, "17:04:13Z", "17:06:45Z"),
                    *shard.values(), *aggregate,
                ],
            },
            "runs": [{"workflow_runs": [integration, done_ci, old_ci, draft]}],
        }

    def _round(self, minutes: int, shape: dict[str, Any], *, reads: int = 2) -> dict[str, Any]:
        """One whole sync at `minutes`; returns the card it leaves behind."""
        self.minutes = minutes
        self.harness.queue_view(self.PR, *[shape["view"]] * reads)
        if shape["runs"] is not None:
            self.harness.queue_actions_runs(self.SHA, *[shape["runs"]] * reads)
        self.harness.sync()
        self.assertFalse(any(self.harness.view_scripts.values()) or any(self.harness.actions_scripts.values()))
        # An unexpected `gh` call would otherwise only show up as a bus outage.
        self.assertIsNone(json.loads(self.harness.bus_state_path.read_text(encoding="utf-8"))["last_error"])
        return self.harness.read_task("UNCHANGED-CI")

    def _notes(self) -> list[str]:
        return [row["message"] for row in self.harness.read_logs() if row.get("type") == "note"]

    def test_three_unchanged_rounds_name_the_waiting_checks_once(self) -> None:
        self._write_task()
        card = self._round(0, self._live_4537())
        self.assertEqual((card["ci_status"], card["next"]), ("running", self.BASE_NEXT))

        noted = self._round(61, self._live_4537())
        self.assertEqual(noted["ci_status"], "running")
        self.assertIn("PR #5002; CI remains running: no check or workflow run has changed since ", noted["next"])
        self.assertTrue(noted["next"].endswith(
            "still waiting on run 9102 (in_progress); "
            'run 9102 job 3101 "Unit tests (shard 1/4)" (in_progress); '
            'run 9102 job 3102 "Unit tests (shard 2/4)" (in_progress).'
        ), noted["next"])

        self.assertEqual(self._round(122, self._live_4537()), noted)
        self.assertEqual(self._notes(), [noted["next"]])
        self.assertEqual(self.harness.merge_calls, [])

    def test_a_reported_wait_recovers_to_success_and_one_merge(self) -> None:
        self._write_task()
        self._round(0, self._live_4537())
        self.assertIn("still waiting on run 9102", self._round(61, self._live_4537())["next"])
        # Two reconciliation passes plus the auto-merge re-read.
        card = self._round(122, self._live_4537("success"), reads=3)
        self.assertEqual((card["ci_status"], card["next"]), ("success", self.BASE_NEXT))
        self.assertEqual(self.harness.merge_calls, self.MERGE)
        self.assertNotIn("ci_unchanged", json.loads(
            self.harness.bus_state_path.read_text(encoding="utf-8"))["tasks"]["UNCHANGED-CI"])

    def test_a_reported_wait_that_moves_again_clears_the_reason(self) -> None:
        self._write_task()
        self._round(0, self._live_4537())
        self.assertIn("still waiting on run 9102", self._round(61, self._live_4537())["next"])
        card = self._round(63, self._live_4537("progressed"))
        self.assertEqual((card["ci_status"], card["next"]), ("running", self.BASE_NEXT))
        # The time starts again from the change, not from the first round.
        self.assertEqual(self._round(122, self._live_4537("progressed"))["next"], self.BASE_NEXT)
        self.assertEqual(self.harness.merge_calls, [])

    def test_ordinary_ci_reaches_success_without_any_reason(self) -> None:
        self._write_task()
        self.assertEqual(self._round(0, self._live_4537())["next"], self.BASE_NEXT)
        # Over an hour in total, but something changed in between.
        self.assertEqual(self._round(48, self._live_4537("progressed"))["next"], self.BASE_NEXT)
        self.assertEqual(self._round(96, self._live_4537("progressed"))["next"], self.BASE_NEXT)
        card = self._round(97, self._live_4537("success"), reads=3)
        self.assertEqual((card["ci_status"], card["next"]), ("success", self.BASE_NEXT))
        self.assertEqual(self._notes(), [])
        self.assertEqual(self.harness.merge_calls, self.MERGE)

    def _assert_failure_after_a_reported_wait(self, outcome: str) -> None:
        self._write_task()
        self._round(0, self._live_4537())
        self.assertIn("still waiting on run 9102", self._round(61, self._live_4537())["next"])
        # The failure returns the card to its owner, so the second pass skips it.
        card = self._round(122, self._live_4537(outcome), reads=1)
        self.assertEqual((card["ci_status"], card["status"]), ("failure", "in_progress"))
        self.assertEqual(self.harness.merge_calls, [])

    def test_failed_ci_after_a_reported_wait_is_a_failure(self) -> None:
        self._assert_failure_after_a_reported_wait("failure")

    def test_cancelled_ci_after_a_reported_wait_is_a_failure(self) -> None:
        self._assert_failure_after_a_reported_wait("cancelled")

    def _assert_missing_evidence_is_named(self, shape: dict[str, Any], expected: str) -> None:
        self._write_task()
        self.assertEqual(self._round(0, shape)["next"], self.BASE_NEXT)
        card = self._round(61, shape)
        self.assertEqual(card["ci_status"], "running")
        self.assertTrue(card["next"].endswith("still waiting on " + expected), card["next"])
        self.assertEqual(self._round(122, shape), card)
        self.assertEqual(self._notes(), [card["next"]])
        self.assertEqual(self.harness.merge_calls, [])

    def test_finished_runs_without_a_check_row_are_named_not_trusted(self) -> None:
        """Another PR on the same commit owns every check row GitHub returned."""
        shape = self._live_4537("success")
        runs = shape["runs"][0]["workflow_runs"]
        runs.append({**runs[1], "id": 7001, "head_branch": "other/branch", "pull_requests": [{"number": 6000}]})
        shape["view"]["statusCheckRollup"] = [{
            **shape["view"]["statusCheckRollup"][-1],
            "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/7001/job/7101",
        }]
        self._assert_missing_evidence_is_named(
            shape,
            "run 9101 (completed/success, no check reported); run 9102 (completed/success, no check reported).",
        )

    def test_contradictory_checks_without_a_workflow_run_are_named_not_trusted(self) -> None:
        """With no Actions run, `reconcile_contradictory_action_checks` returns
        without a diagnostic. A name that is not a plain job name stays off the
        card."""
        shape = self._live_4537()
        shape["runs"] = None
        shape["view"]["statusCheckRollup"] = [
            {"name": name, "workflowName": "", "status": "IN_PROGRESS", "conclusion": "SUCCESS", "detailsUrl": url}
            for name, url in (("external gate", "https://ci.example.invalid/1"),
                              ("leak@example.invalid", "https://ci.example.invalid/2"))
        ]
        self._assert_missing_evidence_is_named(
            shape, '"external gate" (in_progress/success); unnamed check (in_progress/success).')

    def test_jobs_held_for_the_review_are_not_a_stall_until_it_is_approved(self) -> None:
        held = self._live_4537("held_for_approval")
        self._write_task(status="review", reviewed_sha="")
        for minutes in (0, 61, 122):
            self.assertEqual(self._round(minutes, held)["next"], self.BASE_NEXT)
        # Approval starts the time; the review itself never counts.
        self._write_task()
        self.assertEqual(self._round(123, held)["next"], self.BASE_NEXT)
        self.assertEqual(self._notes(), [])
        self.assertIn('run 9102 job 3120 "ui-route-e2e" (waiting)', self._round(184, held)["next"])

    def test_a_long_waiting_list_is_cut_short(self) -> None:
        shape = self._live_4537()
        pending = shape["view"]["statusCheckRollup"][-1]
        shape["view"]["statusCheckRollup"] += [
            {**pending, "name": f"extra {number}", "detailsUrl": pending["detailsUrl"][:-4] + str(number)}
            for number in range(4000, 4020)
        ]
        self._write_task()
        self._round(0, shape)
        self.assertTrue(self._round(61, shape)["next"].endswith("; and 13 more."))


class RequestedMergeOutcomeTests(unittest.TestCase):
    """DEV-FIX-44FD182AFACD244C (`approved-candidate-merge-request-without-outcome`).

    An approved, green candidate must either merge or say on its card why it
    has not. Every case drives the real `sync_github_bus` with real board
    transactions; only `gh`, the outbound PR sync and the pre-merge suite are
    replaced.
    """

    REPO = "example/repo"
    SHA = "a" * 40
    BRANCH = "owner/merge-outcome-sample"
    TASK = "MERGE-OUTCOME"
    PR = 6001
    REQUIRED_PATH = f"repos/{REPO}/branches/dev/protection/required_status_checks"
    REQUIRED = {
        "strict": False,
        "contexts": ["Commit trailers", "Runtime mirror guard", "Smoke acceptance", "ci-integ"],
    }
    AUTO_MERGE_ON = {"enabledAt": "2026-12-24T20:02:10Z", "mergeMethod": "SQUASH"}
    FULL_RUN, DRAFT_RUN = 9102, 9103
    MISSING_CI_INTEG = (
        f'"ci-integ" is reported by run {FULL_RUN} but not by run {DRAFT_RUN}, the newest run of that workflow'
    )

    def setUp(self) -> None:
        self.harness = SyncGitHubBusEntryPointTests()
        self.harness.REPO = self.REPO
        self.harness.setUp()
        self.addCleanup(self.harness.doCleanups)
        self.runs, self.checks = self._live_4516_ci()
        self.base_next = f"GitHub reconciled candidate {self.SHA[:12]} from PR #{self.PR}."
        self.harness.write_tasks([{
            "id": self.TASK, "title": self.TASK, "phase": "test", "summary_zh": self.TASK,
            "owner": "Gemini2", "reviewer": "Claude2", "status": "integrating",
            "depends_on": [], "artifacts": [], "acceptance": [],
            "next": "approved", "last_update": "2026-12-24T19:58:46Z",
            "candidate_generation": "gen-1", "candidate_sha": self.SHA, "candidate_branch": self.BRANCH,
            "pr_url": f"https://github.com/{self.REPO}/pull/{self.PR}", "reviewed_sha": self.SHA,
            "ci_sha": self.SHA, "ci_status": "success",
            "ci_run_url": f"https://github.com/{self.REPO}/actions/runs/{self.FULL_RUN}/job/7008",
        }])

    # -- fixture helpers ---------------------------------------------------

    def _live_4516_ci(self) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        """De-identified CI of PR #4516 as it stood when its merge was requested.

        The full trunk run was created first and passed on its second attempt.
        A push made while the PR was still a draft was delivered late, so the
        newest trunk run is a draft checkpoint without a `ci-integ` check.
        """
        day = "2026-12-24T"

        def run(run_id: int, name: str, workflow: int, created: str, conclusion: str, attempt: int = 1) -> dict[str, Any]:
            return {
                "id": run_id, "name": name, "workflow_id": workflow, "event": "pull_request",
                "run_attempt": attempt, "head_branch": self.BRANCH, "head_sha": self.SHA,
                "pull_requests": [{"number": self.PR}], "created_at": day + created,
                "status": "completed", "conclusion": conclusion,
                "html_url": f"https://github.com/{self.REPO}/actions/runs/{run_id}",
            }

        def check(of: dict[str, Any], name: str, job: int, completed: str, conclusion: str = "SUCCESS") -> dict[str, Any]:
            return {
                "__typename": "CheckRun", "workflowName": of["name"], "name": name, "status": "COMPLETED",
                "conclusion": conclusion, "startedAt": day + completed, "completedAt": day + completed,
                "detailsUrl": f"{of['html_url']}/job/{job}",
            }

        old_ci = run(9100, "CI", 101, "14:21:32Z", "cancelled")
        ci = run(9101, "CI", 101, "14:22:59Z", "success")
        full = run(self.FULL_RUN, "CI (integration trunk)", 102, "14:21:32Z", "success", attempt=2)
        draft = run(self.DRAFT_RUN, "CI (integration trunk)", 102, "14:22:59Z", "success")
        return [draft, ci, full, old_ci], [
            check(old_ci, "Commit trailers", 7001, "14:22:05Z"),
            check(old_ci, "Runtime mirror guard", 7002, "14:22:02Z"),
            check(old_ci, "Smoke acceptance", 7003, "14:23:15Z", "FAILURE"),
            check(ci, "Commit trailers", 7004, "14:23:47Z"),
            check(ci, "Runtime mirror guard", 7005, "14:23:36Z"),
            check(ci, "Smoke acceptance", 7006, "14:42:40Z"),
            check(draft, "ci-integ (draft checkpoint)", 7007, "14:25:25Z"),
            check(full, "ci-integ", 7008, "15:22:46Z"),
        ]

    def _view(self, **overrides: Any) -> dict[str, Any]:
        return {
            "url": f"https://github.com/{self.REPO}/pull/{self.PR}", "state": "OPEN", "isDraft": False,
            "baseRefName": "dev", "headRefName": self.BRANCH, "headRefOid": self.SHA, "mergeStateStatus": "BLOCKED",
            "mergeCommit": None, "autoMergeRequest": None, "statusCheckRollup": copy.deepcopy(self.checks),
            **overrides,
        }

    def _sync(self, *views: dict[str, Any], required: Any = None) -> dict[str, Any]:
        """Run one sync over exactly these PR reads and return the card.

        Reconciliation reads the PR twice; a third view is the merge gate's
        own fresh read. An unread view fails the next round.
        """
        self.harness.queue_view(self.PR, *views)
        with_checks = [view for view in views if view["state"] in {"OPEN", "MERGED"} and view["statusCheckRollup"]]
        self.harness.queue_actions_runs(self.SHA, *[[{"workflow_runs": self.runs}]] * len(with_checks))
        self.harness.queue_api(self.REQUIRED_PATH, *([] if required is None else [required]))
        self.harness.sync()
        self.assertEqual(self.harness.view_scripts[self.PR], [], "a PR read was skipped")
        self.assertEqual(self.harness.api_scripts[self.REQUIRED_PATH], [], "the required checks were not read")
        state = json.loads(self.harness.bus_state_path.read_text())
        self.assertIsNone(state["last_error"])
        return self.harness.read_task(self.TASK)

    def _logs(self, kind: str) -> list[dict[str, Any]]:
        return [row for row in self.harness.read_logs() if row.get("type") == kind and row.get("task_id") == self.TASK]

    def _request(self) -> None:
        self._sync(*[self._view()] * 3)
        self.assertEqual(len(self.harness.merge_calls), 1)

    # -- the live case: auto-merge on, GitHub still missing a check --------

    def test_active_auto_merge_names_the_check_github_is_missing_once_without_resending(self) -> None:
        self._request()
        waiting = self._view(autoMergeRequest=self.AUTO_MERGE_ON)

        for _ in range(4):
            task = self._sync(waiting, waiting, required=self.REQUIRED)

        self.assertIn(self.MISSING_CI_INTEG, task["next"])
        self.assertIn("BLOCKED", task["next"])
        self.assertNotIn("Smoke acceptance", task["next"])
        self.assertEqual(len(self._logs("note")), 1)
        self.assertEqual(len(self._logs("candidate_auto_merge_deferred")), 1)
        self.assertEqual(len(self.harness.merge_calls), 1)
        self.assertEqual(task["status"], "integrating")


    def test_waiting_reason_gives_way_to_the_merge_result(self) -> None:
        self._request()
        waiting = self._view(autoMergeRequest=self.AUTO_MERGE_ON)
        for _ in range(2):
            self._sync(waiting, waiting, required=self.REQUIRED)
        merged = self._view(state="MERGED", mergeStateStatus="UNKNOWN", mergeCommit={"oid": "c" * 40},
                            mergedAt="2026-12-24T20:05:00Z")
        for run in self.runs:
            if run["id"] in (9101, self.FULL_RUN):
                run["path"] = ".github/workflows/ci.yml" if run["id"] == 9101 else github_bus.UI_E2E_WORKFLOW
                run["updated_at"] = "2026-12-24T15:23:00Z"
                self.harness.queue_api(*self.harness.attempt_jobs(merged, run))

        # The first reconciliation pass completes the task, so nothing reads it again.
        task = self._sync(merged)

        self.assertEqual(task["merge_sha"], "c" * 40)
        self.assertNotIn("ci-integ", task["next"])
        self.assertEqual(len(self.harness.merge_calls), 1)

    def test_a_new_ci_run_replaces_the_waiting_reason_until_it_finishes(self) -> None:
        self._request()
        waiting = self._view(autoMergeRequest=self.AUTO_MERGE_ON)
        for _ in range(2):
            self._sync(waiting, waiting, required=self.REQUIRED)
        rerun = {**self.runs[0], "id": 9104, "created_at": "2026-12-25T01:45:49Z", "status": "in_progress",
                 "conclusion": None, "html_url": f"https://github.com/{self.REPO}/actions/runs/9104"}
        self.runs.insert(0, rerun)

        task = self._sync(waiting, waiting)

        self.assertEqual((task["ci_status"], task["next"]), ("running", self.base_next))
        self.assertEqual(len(self.harness.merge_calls), 1)

    def test_waiting_reason_says_when_the_required_checks_cannot_be_read(self) -> None:
        self._request()
        waiting = self._view(autoMergeRequest=self.AUTO_MERGE_ON)
        refused = subprocess.CompletedProcess(["gh"], 1, "", "gh: Not Found for someone@example.test (HTTP 404)")

        for _ in range(3):
            task = self._sync(waiting, waiting, required=refused)

        self.assertIn("could not be read (github_http_404)", task["next"])
        self.assertNotIn("someone@example.test", json.dumps(self.harness.read_logs()) + task["next"])
        self.assertEqual(len(self._logs("note")), 1)

    def test_auto_merge_someone_else_turned_on_is_followed_without_a_request(self) -> None:
        self.checks[-2]["name"] = "ci-integ"
        waiting = self._view(autoMergeRequest=self.AUTO_MERGE_ON)

        for _ in range(3):
            task = self._sync(waiting, waiting, required=self.REQUIRED)

        self.assertIn("no required check is missing", task["next"])
        self.assertEqual(self.harness.merge_calls, [])

    # -- a request GitHub has dropped --------------------------------------

    def test_dropped_auto_merge_is_rechecked_and_requested_once_more_only(self) -> None:
        self._request()

        # Off again: the gate re-reads the PR and repeats the request once.
        self._sync(*[self._view()] * 3)
        self.assertEqual(len(self.harness.merge_calls), 2)
        for _ in range(3):
            task = self._sync(*[self._view()] * 3)

        self.assertEqual(len(self.harness.merge_calls), 2)
        self.assertEqual(github_bus.integrates_cleanly_with_dev.call_count, 2)
        self.assertIn("turned off again", task["next"])
        self.assertEqual(len(self._logs("note")), 1)
        self.assertEqual(len(self._logs("candidate_auto_merge_requested")), 2)

        # A fresh handoff of the same SHA is new evidence and may ask again.
        task["candidate_generation"] = "gen-2"
        self.harness.write_tasks([task])
        self._sync(*[self._view()] * 3)
        self.assertEqual(len(self.harness.merge_calls), 3)

    def test_dropped_auto_merge_is_not_repeated_unless_every_gate_passes_again(self) -> None:
        failed = copy.deepcopy(self.checks)
        failed[-1]["conclusion"] = "FAILURE"
        cases = {
            "closed": ({"state": "CLOSED"}, "no longer open"),
            "draft": ({"isDraft": True}, "draft status is not confirmed false"),
            "head": ({"headRefOid": "b" * 40}, "no longer matches reviewed candidate"),
            "ci": ({"statusCheckRollup": failed}, "no longer reports success CI (failure)"),
            "unreadable": ({"autoMergeRequest": {}}, "does not report whether auto-merge is still on"),
        }
        self._request()
        fresh_board = self.harness.read_task(self.TASK)
        fresh_bus = self.harness.bus_state_path.read_text()
        for case, (drift, reason) in cases.items():
            with self.subTest(case=case):
                self.harness.write_tasks([copy.deepcopy(fresh_board)])
                self.harness.bus_state_path.write_text(fresh_bus)
                notes = len(self._logs("note"))
                fresh = self._view(**drift)
                if case == "head":
                    # Runs of the reviewed head cannot vouch for another one.
                    fresh["statusCheckRollup"] = []
                for _ in range(3):
                    task = self._sync(self._view(), self._view(), fresh)
                self.assertIn(reason, task["next"])
                self.assertEqual(len(self._logs("note")), notes + 1)
                self.assertEqual(len(self.harness.merge_calls), 1)

    # -- the request never went out ----------------------------------------

    def test_failed_premerge_check_reaches_the_card_once_without_its_raw_output(self) -> None:
        github_bus.integrates_cleanly_with_dev.return_value = (
            False, "orchestrator suite fails on top of origin/dev:\nKeyError: /home/someone/secret-path")

        for _ in range(3):
            task = self._sync(*[self._view()] * 3)

        self.assertIn("orchestrator suite fails on top of origin/dev", task["next"])
        self.assertNotIn("secret-path", task["next"])
        self.assertEqual(len(self._logs("note")), 1)
        self.assertEqual(len(self._logs("candidate_premerge_check_failed")), 1)
        self.assertEqual(self.harness.merge_calls, [])

        # A different cause is a new reason; passing again sends the request.
        github_bus.integrates_cleanly_with_dev.return_value = (
            False, "candidate does not merge into origin/dev cleanly")
        self.assertIn("does not merge into origin/dev cleanly", self._sync(*[self._view()] * 3)["next"])
        github_bus.integrates_cleanly_with_dev.return_value = (True, "Ran 1 test")
        self.assertIn("Requested auto-merge", self._sync(*[self._view()] * 3)["next"])
        self.assertEqual(len(self.harness.merge_calls), 1)

    def test_refused_merge_request_reaches_the_card_once_without_raw_github_text(self) -> None:
        cases = {
            "GraphQL: Pull request Pull request is in clean status (enablePullRequestAutoMerge)": "already mergeable",
            "GraphQL: Something new for someone@example.test (enablePullRequestAutoMerge)": "unrecognized reason",
            "HTTP 422: Validation Failed for someone@example.test": "github_http_422",
        }
        fresh_board = self.harness.read_task(self.TASK)
        for raw, reason in cases.items():
            with self.subTest(reason=reason):
                self.harness.write_tasks([copy.deepcopy(fresh_board)])
                self.harness.bus_state_path.unlink(missing_ok=True)
                notes = len(self._logs("note"))
                self.harness.merge_scripts = [subprocess.CompletedProcess(["gh"], 1, "", raw)] * 3
                for _ in range(3):
                    task = self._sync(*[self._view()] * 3)
                self.assertIn(reason, task["next"])
                self.assertNotIn("someone@example.test", task["next"])
                self.assertEqual(len(self._logs("note")), notes + 1)

    def test_a_refusal_that_clears_next_round_stays_off_the_card(self) -> None:
        self.harness.merge_scripts = [subprocess.CompletedProcess(
            ["gh"], 1, "", "GraphQL: Pull request Pull request is in clean status (enablePullRequestAutoMerge)")]

        self._sync(*[self._view()] * 3)
        task = self._sync(*[self._view()] * 3)

        self.assertEqual(len(self.harness.merge_calls), 2)
        self.assertEqual(task["next"], "approved")
        self.assertEqual(self._logs("note"), [])


class ReviewedGreenCandidateReconcileLifecycleTests(unittest.TestCase):
    """DEV-FIX-E77F29CA509EF138: drives ``reconcile_candidate_lifecycle`` and
    ``request_candidate_auto_merge`` directly, one call at a time, with the
    shared PR #4447 reads (``pr4447_reads``) and their queued / cancelled
    sibling counterexamples. The classes above run full ``sync_github_bus``
    rounds over the same reads.
    """

    REPO = "example/repo"
    PR_NUMBER = 5447
    BRANCH = "owner/reviewed-green-candidate"
    SHA = "e" * 40
    _DISPATCH_GUARD_ENV_VARS = (
        "ORCH_DISPATCH_ROLE", "ORCH_RUN_ID", "ORCH_DISPATCH_TASK_ID", "ORCH_DISPATCH_AGENT",
    )

    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="github-bus-reconcile-4447-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.status_path = self.root / "ai-status.json"
        self.log_path = self.root / "ai-activity-log.jsonl"
        self.bus_state_path = self.root / "github-bus-state.json"
        self.config = {
            "paths": {
                "status_file": str(self.status_path),
                "activity_log": str(self.log_path),
                "github_bus_state": str(self.bus_state_path),
            },
            "github_bus": {
                "enabled": True,
                "repo": self.REPO,
                "default_branch": "dev",
                "poll_interval_seconds": 0,
                "candidate_reconcile_enabled": True,
                "auto_merge": {"enabled": True},
            },
        }
        state = _ai_status_defaults.default_state()
        state.update({"tasks": [], "agents": [], "handoffs": [], "blockers": []})
        self.status_path.write_text(json.dumps(state), encoding="utf-8")

        self.merge_calls: list[list[str]] = []
        self.view_scripts: dict[int, list[Any]] = {}
        self.actions_scripts: dict[str, list[Any]] = {}
        self.api_scripts: dict[str, list[Any]] = {}
        self.enterContext(mock.patch.object(github_bus, "run_gh_process", side_effect=self._gh_process))
        self.enterContext(
            mock.patch.object(github_bus, "integrates_cleanly_with_dev", return_value=(True, "stub: not under test"))
        )

    def _gh_process(self, args: list[str], *, timeout_seconds: float) -> subprocess.CompletedProcess[str]:
        if args[0] == "pr" and args[1] == "view":
            number = int(args[2])
            script = self.view_scripts.get(number)
            if not script:
                raise AssertionError(f"unscripted `gh pr view` for #{number}: {args}")
            return subprocess.CompletedProcess(["gh", *args], 0, json.dumps(script.pop(0)), "")
        if args[0] == "pr" and args[1] == "merge":
            self.merge_calls.append(list(args))
            return subprocess.CompletedProcess(["gh", *args], 0, "null", "")
        if args[0] == "api" and "/actions/runs?head_sha=" in args[1]:
            head = args[1].split("head_sha=", 1)[1].split("&", 1)[0]
            script = self.actions_scripts.get(head)
            if not script:
                raise AssertionError(f"unscripted `gh api .../actions/runs?head_sha=` for {head}: {args}")
            return subprocess.CompletedProcess(["gh", *args], 0, json.dumps(script.pop(0)), "")
        if args[0] == "api" and self.api_scripts.get(args[1]):
            return subprocess.CompletedProcess(["gh", *args], 0, json.dumps(self.api_scripts[args[1]].pop(0)), "")
        raise AssertionError(f"unexpected `gh` call in this fixture: {args}")

    def _load_status(self) -> dict[str, Any]:
        return json.loads(self.status_path.read_text(encoding="utf-8"))

    def _write_task(self, task_id: str, **overrides: Any) -> None:
        task = {
            "id": task_id,
            "title": task_id,
            "phase": "test",
            "summary_zh": task_id,
            "owner": "Gemini2",
            "reviewer": "Claude2",
            "status": "integrating",
            "depends_on": [],
            "artifacts": [],
            "acceptance": [],
            "next": "candidate under review",
            "last_update": "2026-12-24T01:53:46Z",
            "candidate_generation": "gen-1",
            "candidate_sha": self.SHA,
            "candidate_branch": self.BRANCH,
            "pr_url": f"https://github.com/{self.REPO}/pull/{self.PR_NUMBER}",
            "reviewed_sha": self.SHA,
            "ci_sha": self.SHA,
            "ci_status": "running",
            "ci_run_url": f"https://github.com/{self.REPO}/actions/runs/{PR4447_TRUNK_RUN}/job/{PR4447_CI_INTEG_JOB}",
        }
        task.update(overrides)
        state = self._load_status()
        state["tasks"] = [task]
        self.status_path.write_text(json.dumps(state), encoding="utf-8")

    def _read_task(self, task_id: str) -> dict[str, Any]:
        return next(task for task in self._load_status()["tasks"] if task["id"] == task_id)

    def _read_logs(self) -> list[dict[str, Any]]:
        if not self.log_path.exists():
            return []
        return [json.loads(line) for line in self.log_path.read_text(encoding="utf-8").splitlines() if line.strip()]

    def _queue(self, payload: dict[str, Any], reads: int) -> None:
        self.view_scripts.setdefault(self.PR_NUMBER, []).extend(copy.deepcopy(payload["view"]) for _ in range(reads))
        self.actions_scripts.setdefault(self.SHA, []).extend(copy.deepcopy(payload["runs"]) for _ in range(reads))
        for path, body in payload["api"].items():
            self.api_scripts.setdefault(path, []).extend(copy.deepcopy(body) for _ in range(reads))

    def _run_reconcile(self, bus_state: dict[str, Any], *, unverified: set[str] | None = None) -> bool:
        saved = {name: os.environ.pop(name, None) for name in self._DISPATCH_GUARD_ENV_VARS}
        try:
            return github_bus.reconcile_candidate_lifecycle(
                self.config, bus_state, self._load_status(), self.REPO, unverified_candidates=unverified,
            )
        finally:
            for name, value in saved.items():
                if value is not None:
                    os.environ[name] = value

    def _run_auto_merge(self, bus_state: dict[str, Any], *, unverified: set[str] | None = None) -> bool:
        saved = {name: os.environ.pop(name, None) for name in self._DISPATCH_GUARD_ENV_VARS}
        try:
            return github_bus.request_candidate_auto_merge(
                self.config, bus_state, self._load_status(), self.REPO, unverified_candidates=unverified,
            )
        finally:
            for name, value in saved.items():
                if value is not None:
                    os.environ[name] = value

    def test_minimal_pr4447_shape_reconcile_candidate_lifecycle_three_rounds_writes_once(self) -> None:
        """Minimal PR #4447 observation through ``reconcile_candidate_lifecycle``:
        before 571f07c3 this stays ``running`` (github_bus.py:1969 -> 1995);
        after 571f07c3 round 1 writes ``success`` once and rounds 2 and 3
        perform zero additional board writes or duplicate check logs."""
        self._write_task("RECONCILE-4447")
        payload = pr4447_reads(self.REPO, self.PR_NUMBER, self.BRANCH, self.SHA, sibling="success")
        ci_integ_url = f"https://github.com/{self.REPO}/actions/runs/{PR4447_TRUNK_RUN}/job/{PR4447_CI_INTEG_JOB}"
        bus_state: dict[str, Any] = {"tasks": {}}
        self._queue(payload, 3)

        with mock.patch.object(github_bus, "run_ai_status", wraps=github_bus.run_ai_status) as write:
            changed_r1 = self._run_reconcile(bus_state)
            after_r1 = self._read_task("RECONCILE-4447")
            self.assertEqual(after_r1["ci_status"], "success")
            self.assertTrue(changed_r1)
            self.assertEqual(after_r1["ci_sha"], self.SHA)
            self.assertEqual(after_r1["ci_run_url"], ci_integ_url)
            self.assertEqual(write.call_count, 1)

            changed_r2 = self._run_reconcile(bus_state)
            self.assertFalse(changed_r2)
            self.assertEqual(self._read_task("RECONCILE-4447"), after_r1)
            self.assertEqual(write.call_count, 1)

            changed_r3 = self._run_reconcile(bus_state)
            self.assertFalse(changed_r3)
            self.assertEqual(self._read_task("RECONCILE-4447"), after_r1)
            self.assertEqual(write.call_count, 1)

        job_logs = [row for row in self._read_logs() if row.get("type") == "github_candidate_job_row_checked"]
        self.assertEqual(len(job_logs), 1)
        self.assertFalse(any(self.view_scripts.values()))
        self.assertFalse(any(self.actions_scripts.values()))
        self.assertFalse(any(self.api_scripts.values()))

    def test_reconcile_candidate_lifecycle_keeps_running_when_sibling_workflow_is_queued(self) -> None:
        """Settling a stuck job in CI must never bypass a genuinely queued
        sibling workflow run or trigger an early auto-merge."""
        self._write_task("RECONCILE-4447-QUEUED")
        payload = pr4447_reads(self.REPO, self.PR_NUMBER, self.BRANCH, self.SHA, sibling="queued")
        bus_state: dict[str, Any] = {"tasks": {}}
        self._queue(payload, 2)

        with mock.patch.object(github_bus, "run_ai_status", wraps=github_bus.run_ai_status) as write:
            for _ in range(2):
                unverified: set[str] = set()
                self.assertFalse(self._run_reconcile(bus_state, unverified=unverified))
                self.assertFalse(self._run_auto_merge(bus_state, unverified=unverified))
                card = self._read_task("RECONCILE-4447-QUEUED")
                self.assertEqual(card["status"], "integrating")
                self.assertEqual(card["ci_status"], "running")
            self.assertEqual(write.call_count, 0)
        self.assertEqual(self.merge_calls, [])
        self.assertFalse(any(self.view_scripts.values()))
        self.assertFalse(any(self.actions_scripts.values()))
        self.assertFalse(any(self.api_scripts.values()))

    def test_reconcile_candidate_lifecycle_marks_failure_when_sibling_workflow_cancelled_without_followup(self) -> None:
        """Settling a stuck job in CI must never mask a sibling workflow that
        ended CANCELLED with no subsequent same-context run."""
        self._write_task("RECONCILE-4447-CANCELLED")
        payload = pr4447_reads(self.REPO, self.PR_NUMBER, self.BRANCH, self.SHA, sibling="cancelled")
        bus_state: dict[str, Any] = {"tasks": {}}
        self._queue(payload, 1)

        with mock.patch.object(github_bus, "run_ai_status", wraps=github_bus.run_ai_status) as write:
            unverified: set[str] = set()
            self.assertTrue(self._run_reconcile(bus_state, unverified=unverified))
            self.assertFalse(self._run_auto_merge(bus_state, unverified=unverified))
            self.assertEqual(write.call_count, 1)
        card = self._read_task("RECONCILE-4447-CANCELLED")
        self.assertEqual(card["ci_status"], "failure")
        self.assertEqual(card["status"], "in_progress")
        self.assertEqual(self.merge_calls, [])
        self.assertFalse(any(self.view_scripts.values()))
        self.assertFalse(any(self.actions_scripts.values()))
        self.assertFalse(any(self.api_scripts.values()))


class ReclaimedWorktreeCiRetryTests(unittest.TestCase):
    """DEV-FIX-864A85A6F929C27D (`ci-retry-ignores-reclaimed-worktree`).

    An approved candidate fails CI, its owner checks it and exits, and the
    supervisor reclaims the idle worktree. The rerun then turning green must
    return the card to integration, unless the owner left work behind.

    Git, the worktree cleanup, the board transactions and ``sync_github_bus``
    are real. Only the ``gh`` subprocess is replaced.
    """

    REPO = "example/repo"
    URL = f"https://github.com/{REPO}/pull/7"
    TASK = "CI-RETRY-RECLAIMED"
    BRANCH = "gemini/ci-retry-reclaimed"
    KEPT = ("candidate_sha", "candidate_generation", "candidate_branch", "pr_url", "reviewed_sha",
            "candidate_review_handoff", "owner", "reviewer")

    def setUp(self) -> None:
        # Drop this process's own dispatch identity, and never read the
        # snapshots that the host's supervisor keeps in the shared temp dir.
        self.enterContext(mock.patch.dict(os.environ, {"PATH": os.environ["PATH"]}, clear=True))
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="github-bus-reclaimed-"))).resolve()
        self.scratch = self.tmp / "scratch"
        self.scratch.mkdir()
        self.enterContext(mock.patch.object(tempfile, "tempdir", str(self.scratch)))
        self.enterContext(mock.patch.object(github_bus, "run_gh_process", side_effect=self._gh_process))

        self.root = self.tmp / "repo"
        self.root.mkdir()
        self.git("init", "-q", "-b", "dev")
        self.git("config", "user.name", "Owner")
        self.git("config", "user.email", "owner@example.org")
        (self.root / "app.txt").write_text("base\n", encoding="utf-8")
        self.git("add", "app.txt")
        self.git("commit", "-q", "-m", "base")

        self.status_path = self.root / "ai-status.json"
        self.config = {
            "paths": {
                "status_file": str(self.status_path),
                "activity_log": str(self.root / "ai-activity-log.jsonl"),
                "github_bus_state": str(self.root / "github-bus-state.json"),
            },
            "branch_strategy": {"worker_worktrees": {"enabled": True}},
            "github_bus": {"enabled": True, "repo": self.REPO, "default_branch": "dev", "poll_interval_seconds": 0},
        }
        self.runtime: dict[str, Any] = {"workers": {}}
        self.workspace = self.dispatch("author")
        (self.workspace / "app.txt").write_text("candidate\n", encoding="utf-8")
        self.git("commit", "-q", "-am", "candidate", cwd=self.workspace)
        self.sha = self.git("rev-parse", "HEAD", cwd=self.workspace)
        self.ci("failure")
        self.board("assign", "Gemini", "Claude2", "CI retry", TASK_METADATA_JSON="{}")
        self.board("start", "Implement", actor="Gemini")
        self.board("handoff", "Claude2", "Ready", actor="Gemini",
                   CANDIDATE_SHA=self.sha, CANDIDATE_BRANCH=self.BRANCH, PR_URL=self.URL)
        self.finish("author", "advanced")
        self.board("approve", "Reviewed", actor="Claude2", REVIEWED_SHA=self.sha)
        self.approved = self.card()
        self.sync()
        self.assertEqual((self.card()["status"], self.card()["ci_status"]), ("in_progress", "failure"))
        # The owner resumes in the worktree that survived the handoff.
        self.dispatch("retry")
        self.board("start", "Check the failed run", actor="Gemini")
        self.board("progress", "Waiting for the rerun", actor="Gemini")

    # -- fixture helpers ---------------------------------------------------

    def git(self, *args: str, cwd: Path | None = None) -> str:
        return subprocess.run(
            ["git", *args], cwd=cwd or self.root, check=True, capture_output=True, text=True, timeout=30,
        ).stdout.strip()

    def board(self, command: str, *args: str, actor: str = "Supervisor", **env: str) -> None:
        if actor != "Supervisor":
            card = self.card()
            env.update(
                ORCH_RUN_ID=f"{actor}-run", ORCH_DISPATCH_AGENT=actor, ORCH_DISPATCH_TASK_ID=self.TASK,
                ORCH_DISPATCH_ROLE="owner" if actor == "Gemini" else "reviewer",
                ORCH_DISPATCH_CANDIDATE_SHA=card.get("candidate_sha", ""),
                ORCH_DISPATCH_CANDIDATE_GENERATION=card.get("candidate_generation", ""),
            )
        result = github_bus.run_task_board_command(
            self.config, command, [self.TASK, *args], environ={**env, "AI_NAME": actor})
        self.assertTrue(result.ok, result.error)

    def card(self) -> dict[str, Any]:
        tasks = json.loads(self.status_path.read_text(encoding="utf-8"))["tasks"]
        return next(task for task in tasks if task["id"] == self.TASK)

    def dispatch(self, run_id: str) -> Path:
        workspace = self.root / ".artifacts/worktrees/auto" / self.BRANCH.replace("/", "-")
        if not workspace.exists():
            exists = self.git("for-each-ref", f"refs/heads/{self.BRANCH}")
            branch = [str(workspace), self.BRANCH] if exists else ["-b", self.BRANCH, str(workspace)]
            self.git("worktree", "add", "-q", *branch)
        card = self.card() if self.status_path.exists() else {}
        metadata = {"dispatch_role": "owner"}
        for key in ("candidate_sha", "candidate_generation"):
            metadata[f"dispatch_{key}"] = card.get(key, "")
        self.runtime["workers"][run_id] = {
            "run_id": run_id, "task_id": self.TASK, "agent_id": "gemini", "status": "running",
            "task_branch": self.BRANCH, "workspace_root": str(workspace),
            "request_snapshot": {"metadata": metadata},
        }
        return workspace

    def finish(self, run_id: str, outcome: str = "progress") -> None:
        now = datetime.now(timezone.utc)
        self.assertTrue(consume_result(
            self.runtime["workers"][run_id], {"outcome": outcome, "summary": "CI retry"},
            completed_at=now.isoformat(), redispatch_after=(now + timedelta(hours=6)).isoformat(),
        ))

    def reclaim(self, *, archived: int = 0) -> None:
        """The owner exits and the supervisor's own sweep takes the worktree."""
        self.finish("retry")
        self.sweep()
        result = self.runtime["maintenance"]["worker_workspace_cleanup"]["last_result"]
        self.assertEqual((result["removed"], result["archived"], result["errors"]), (1, archived, []))
        self.assertFalse(self.workspace.exists())
        self.assertEqual(self.git("rev-parse", self.BRANCH), self.sha)

    def sweep(self) -> None:
        self.runtime.pop("maintenance", None)
        self.assertTrue(worktree_maintenance.cleanup_inactive_worker_worktrees(self.config, self.runtime))

    def ci(self, conclusion: str) -> None:
        attempt = 1 if conclusion == "failure" else 2
        ci_url = f"https://github.com/{self.REPO}/actions/runs/10"
        integ_url = f"https://github.com/{self.REPO}/actions/runs/20"
        if conclusion == "success":
            checks = [
                {
                    "workflowName": "CI", "name": name, "status": "COMPLETED", "conclusion": "SUCCESS",
                    "startedAt": "2026-01-01T00:02:00Z", "completedAt": "2026-01-01T00:05:00Z",
                    "detailsUrl": f"{ci_url}/job/{attempt * 10 + idx}",
                }
                for idx, name in enumerate(("Commit trailers", "Runtime mirror guard", "Smoke acceptance"), start=1)
            ] + [{
                "workflowName": "CI (integration trunk)", "name": "ci-integ", "status": "COMPLETED",
                "conclusion": "SUCCESS", "startedAt": "2026-01-01T00:02:00Z",
                "completedAt": "2026-01-01T00:10:00Z", "detailsUrl": f"{integ_url}/job/{attempt * 10 + 4}",
            }]
            self.runs = [
                {
                    "id": 10, "name": "CI", "workflow_id": 3, "path": ".github/workflows/ci.yml",
                    "run_attempt": attempt, "event": "pull_request", "head_branch": self.BRANCH,
                    "head_sha": self.sha, "status": "completed", "conclusion": "success",
                    "pull_requests": [{"number": 7}],
                    "created_at": "2026-01-01T00:01:00Z", "updated_at": f"2026-01-01T00:1{attempt}:00Z",
                },
                {
                    "id": 20, "name": "CI (integration trunk)", "workflow_id": 4,
                    "path": ".github/workflows/ci-integ.yml", "run_attempt": attempt,
                    "event": "pull_request", "head_branch": self.BRANCH, "head_sha": self.sha,
                    "status": "completed", "conclusion": "success", "pull_requests": [{"number": 7}],
                    "created_at": "2026-01-01T00:01:00Z", "updated_at": f"2026-01-01T00:1{attempt}:00Z",
                },
            ]
        else:
            checks = [{
                "workflowName": "CI", "name": "build", "status": "COMPLETED", "conclusion": conclusion.upper(),
                "detailsUrl": f"{ci_url}/job/{attempt}",
            }]
            self.runs = [{
                "id": 10, "workflow_id": 3, "run_attempt": attempt, "event": "pull_request",
                "head_branch": self.BRANCH, "head_sha": self.sha, "status": "completed",
                "conclusion": conclusion, "pull_requests": [{"number": 7}],
                "created_at": "2026-01-01T00:01:00Z", "updated_at": f"2026-01-01T00:1{attempt}:00Z",
            }]
        self.view = {
            "url": self.URL, "state": "OPEN", "isDraft": False, "baseRefName": "dev", "headRefName": self.BRANCH,
            "headRefOid": self.sha, "mergeStateStatus": "CLEAN", "mergeCommit": None,
            "statusCheckRollup": checks,
        }

    def _gh_process(self, args: list[str], *, timeout_seconds: float) -> subprocess.CompletedProcess[str]:
        if args[:3] == ["pr", "view", "7"]:
            payload: Any = self.view
        elif args[0] == "api" and "/actions/runs?head_sha=" in args[1]:
            payload = {"workflow_runs": self.runs}
        elif args[0] == "api" and args[1].endswith("/pulls/7/reviews?per_page=100"):
            payload = []
        elif args[:3] == ["pr", "edit", "7"]:
            payload = None
        else:
            raise AssertionError(f"unexpected `gh` call in this fixture: {args}")
        return subprocess.CompletedProcess(["gh", *args], 0, json.dumps(payload), "")

    def sync(self) -> None:
        github_bus.sync_github_bus(self.config, self.runtime)
        bus_state = json.loads((self.root / "github-bus-state.json").read_text(encoding="utf-8"))
        self.assertIsNone(bus_state.get("last_error"))

    def assert_kept_for_owner(self) -> None:
        self.ci("success")
        before = self.card()
        for _ in range(2):
            self.sync()
            self.assertEqual(self.card(), before)
        self.assertEqual((before["status"], before["ci_status"]), ("in_progress", "failure"))

    def assert_returns_once(self) -> None:
        self.ci("success")
        self.sync()
        card = self.card()
        self.assertEqual((card["status"], card["ci_status"], card["ci_sha"]), ("integrating", "success", self.sha))
        self.assertEqual({key: card[key] for key in self.KEPT}, {key: self.approved[key] for key in self.KEPT})
        self.assertNotIn("merge_sha", card)
        for _ in range(3):
            self.sync()
            self.assertEqual(self.card(), card)
        log = (self.root / "ai-activity-log.jsonl").read_text(encoding="utf-8").splitlines()
        events = [event["type"] for event in map(json.loads, log)]
        # One write for the failure, one for the recovery.
        self.assertEqual(events.count("candidate_reconciled"), 2)
        self.assertEqual((events.count("candidate_handoff"), events.count("candidate_approved")), (1, 1))
        self.assertEqual(self.git("rev-parse", self.BRANCH), self.sha)

    # -- the reclaimed worktree --------------------------------------------

    def test_green_rerun_returns_the_card_after_its_clean_worktree_was_reclaimed(self) -> None:
        self.reclaim()
        self.assert_returns_once()

    def test_an_active_owner_keeps_the_card_until_it_exits(self) -> None:
        self.assert_kept_for_owner()
        self.reclaim()
        self.assert_returns_once()

    def test_an_open_blocker_or_a_wait_keeps_the_card(self) -> None:
        self.reclaim()
        state = json.loads(self.status_path.read_text(encoding="utf-8"))
        for name, change in {
            "blocker": lambda board: board["blockers"].append(
                {"task_id": self.TASK, "status": "open", "message": "hold", "waiting_for": "Claude2"}),
            "waiting_for": lambda board: board["tasks"][0].update(waiting_for="Claude2"),
        }.items():
            with self.subTest(name):
                board = copy.deepcopy(state)
                change(board)
                self.status_path.write_text(json.dumps(board), encoding="utf-8")
                self.assert_kept_for_owner()
        self.status_path.write_text(json.dumps(state), encoding="utf-8")
        self.assert_returns_once()

    # -- work that is still on disk ----------------------------------------

    def test_a_remaining_dirty_worktree_keeps_the_card(self) -> None:
        self.finish("retry")
        for name in ("app.txt", "new.txt"):
            with self.subTest(name):
                (self.workspace / name).write_text("unfinished\n", encoding="utf-8")
                self.assert_kept_for_owner()
                self.git("restore", ".", cwd=self.workspace)
                (self.workspace / "new.txt").unlink(missing_ok=True)
        self.assert_returns_once()

    def test_a_local_branch_beyond_the_candidate_keeps_the_card(self) -> None:
        self.git("commit", "-q", "--allow-empty", "-m", "Unpublished repair", cwd=self.workspace)
        self.finish("retry")
        self.sweep()
        self.assertFalse(self.workspace.exists())
        self.assertNotEqual(self.git("rev-parse", self.BRANCH), self.sha)
        self.assert_kept_for_owner()

    def test_a_worktree_that_left_the_branch_keeps_the_card(self) -> None:
        self.finish("retry")
        for name, target in {"switched": ("-c", "other"), "detached": ("--detach", self.sha)}.items():
            with self.subTest(name):
                self.git("switch", "-q", *target, cwd=self.workspace)
                self.assertEqual(self.git("for-each-ref", "--format=%(worktreepath)", f"refs/heads/{self.BRANCH}"), "")
                self.assert_kept_for_owner()

    def test_a_branch_checked_out_somewhere_else_keeps_the_card(self) -> None:
        self.finish("retry")
        self.git("worktree", "move", str(self.workspace), str(self.tmp / "moved"))
        self.assertFalse(self.workspace.exists())
        self.assert_kept_for_owner()

    def test_a_path_that_cannot_be_checked_is_not_a_removed_path(self) -> None:
        self.reclaim()
        real = Path.lstat
        for error in (PermissionError(13, "denied"), NotADirectoryError(20, "not a directory"), OSError(5, "I/O")):
            def lstat(path: Path) -> os.stat_result:
                if path == self.workspace:
                    raise error
                return real(path)

            with self.subTest(type(error).__name__), mock.patch.object(Path, "lstat", lstat):
                self.assert_kept_for_owner()
        with self.subTest("dangling link"):
            self.workspace.symlink_to(self.tmp / "gone")
            self.assert_kept_for_owner()
            self.workspace.unlink()
        with self.subTest("relative path"):
            self.runtime["workers"]["retry"]["workspace_root"] = "gone/worktree"
            self.assert_kept_for_owner()

    # -- uncommitted work that cleanup archived ----------------------------

    def archive_uncommitted_work(self) -> Path:
        (self.workspace / "app.txt").write_text("unfinished repair\n", encoding="utf-8")
        self.reclaim(archived=1)
        [manifest] = self.scratch.glob("*-worktree-archive/*/manifest.json")
        self.assertEqual(json.loads(manifest.read_text(encoding="utf-8"))["worktree_path"], str(self.workspace))
        return manifest.parent

    def test_archived_uncommitted_work_keeps_the_card(self) -> None:
        self.archive_uncommitted_work()
        self.assert_kept_for_owner()

    def test_a_later_clean_worktree_does_not_hide_the_archive(self) -> None:
        self.archive_uncommitted_work()
        self.dispatch("retry")
        self.reclaim()
        self.assert_kept_for_owner()

    def test_the_archive_survives_a_release_switch(self) -> None:
        """The default archive root is named after the running release, and a
        restart drops the finished worker that names the worktree."""
        root = self.archive_uncommitted_work().parent
        root.rename(root.with_name("orchestrator-previous-release-worktree-archive"))
        self.assert_kept_for_owner()
        self.runtime["workers"].clear()
        self.assert_kept_for_owner()

    def test_a_detached_worktree_is_matched_by_its_recorded_path(self) -> None:
        self.git("switch", "-q", "--detach", cwd=self.workspace)
        snapshot = self.archive_uncommitted_work()
        self.assertTrue((snapshot / "git-status.txt").read_text(encoding="utf-8").startswith("## HEAD (no branch)"))
        self.assert_kept_for_owner()

    def test_configured_archive_roots_are_read(self) -> None:
        for section in ("worker_workspace_cleanup", "disk_guard"):
            with self.subTest(section):
                self.dispatch("retry")
                archive_root = self.tmp / section
                self.config["supervisor"] = {section: {"archive_root": str(archive_root)}}
                (self.workspace / "app.txt").write_text("unfinished repair\n", encoding="utf-8")
                self.finish("retry")
                worktree_maintenance.prune_stale_worker_worktrees(
                    self.config, self.runtime, {"worktree_retention_days": 0, "archive_root": str(archive_root)})
                self.assertFalse(self.workspace.exists())
                self.assertEqual(len(list(archive_root.glob("*/manifest.json"))), 1)
                pending = copy.deepcopy(self.config["_pending_worktree_archives"])
                self.assert_kept_for_owner()
                # The disk guard hands these reservations to its own prune.
                self.assertEqual(self.config.pop("_pending_worktree_archives"), pending)

    def test_an_unreadable_archive_keeps_the_card(self) -> None:
        snapshot = self.archive_uncommitted_work()
        manifest = snapshot / "manifest.json"
        self.runtime["workers"].clear()
        (snapshot / "git-status.txt").write_text("## unrelated\n", encoding="utf-8")
        for damaged in ("{", "{}", "[]"):
            with self.subTest(damaged):
                manifest.write_text(damaged, encoding="utf-8")
                self.assert_kept_for_owner()
        real = os.scandir

        def scandir(path: Any = ".") -> Any:
            if Path(os.fsdecode(path)) == snapshot.parent:
                raise PermissionError(13, "denied")
            return real(path)

        manifest.write_text(json.dumps({"worktree_path": "/elsewhere"}), encoding="utf-8")
        with mock.patch.object(os, "scandir", scandir):
            self.assert_kept_for_owner()
        self.assert_returns_once()

    def test_unrelated_or_earlier_archives_do_not_hold_the_card(self) -> None:
        other = self.root / ".artifacts/worktrees/auto/other"
        self.git("worktree", "add", "-q", "-b", f"{self.BRANCH}-2", str(other))
        (other / "app.txt").write_text("someone else's work\n", encoding="utf-8")
        self.finish("retry")
        self.sweep()
        self.assertFalse(self.workspace.exists())
        [manifest] = self.scratch.glob("*-worktree-archive/*/manifest.json")
        snapshot = manifest.parent
        # Saved before the candidate commit: the owner has since published it.
        earlier = snapshot.with_name("earlier")
        shutil.copytree(snapshot, earlier)
        (earlier / "manifest.json").write_text(json.dumps({"worktree_path": str(self.workspace)}), encoding="utf-8")
        (earlier / "git-status.txt").write_text(f"## {self.BRANCH}\n", encoding="utf-8")
        os.utime(earlier, (1, 1))
        # An interrupted attempt never removed its worktree.
        snapshot.with_name("interrupted").mkdir()
        self.assert_returns_once()


class FullRunAfterReviewLifecycleTests(unittest.TestCase):
    """CI-FULL-RUN-AFTER-REVIEW-20261226: end-to-end orchestrator contract."""

    REPO = "example/repo"
    BRANCH = "gemini2/full-ci-after-review-sample"
    SHA1 = "1" * 40
    SHA2 = "2" * 40
    PR = 7001
    TASK = "FULL-CI-AFTER-REVIEW"

    def setUp(self) -> None:
        self.harness = SyncGitHubBusEntryPointTests()
        self.harness.REPO = self.REPO
        self.harness.setUp()
        self.addCleanup(self.harness.doCleanups)
        root = self.harness.root
        subprocess.run(["git", "init", "-q", "-b", "dev"], cwd=root, check=True)
        subprocess.run(["git", "config", "user.name", "Test"], cwd=root, check=True)
        subprocess.run(["git", "config", "user.email", "test@example.invalid"], cwd=root, check=True)
        subprocess.run(["git", "commit", "-q", "--allow-empty", "-m", "cand1"], cwd=root, check=True)
        self.SHA1 = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
        subprocess.run(["git", "commit", "-q", "--allow-empty", "-m", "cand2"], cwd=root, check=True)
        self.SHA2 = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=root, text=True).strip()
        self.harness.config["github_bus"]["reviewers"] = {"Codex": ["Codex"]}
        self.enterContext(
            mock.patch.object(
                github_bus, "upsert_review_pr", side_effect=self.harness._REAL_UPSERT_REVIEW_PR
            )
        )
        self.pr_url = f"https://github.com/{self.REPO}/pull/{self.PR}"

    def _task(self, **overrides: Any) -> dict[str, Any]:
        task = {
            "id": self.TASK,
            "title": self.TASK,
            "phase": "test",
            "summary_zh": self.TASK,
            "owner": "Gemini2",
            "reviewer": "Codex",
            "status": "review",
            "depends_on": [],
            "artifacts": [],
            "acceptance": [],
            "next": "handed off for review",
            "last_update": "2026-12-26T17:00:00Z",
            "candidate_generation": "gen-1",
            "candidate_sha": self.SHA1,
            "candidate_branch": self.BRANCH,
            "pr_url": self.pr_url,
            "candidate_review_handoff": {
                "owner": "Gemini2",
                "reviewer": "Codex",
                "candidate_sha": self.SHA1,
                "candidate_branch": self.BRANCH,
                "candidate_generation": "gen-1",
            },
        }
        task.update(overrides)
        return task

    def _draft_fast_ci(self, sha: str, *, is_draft: bool = True) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        day = "2026-12-26T17:"
        ci_run = {
            "id": 9101, "name": "CI", "workflow_id": 101, "event": "pull_request",
            "path": ".github/workflows/ci.yml", "run_attempt": 1,
            "head_branch": self.BRANCH, "head_sha": sha,
            "pull_requests": [{"number": self.PR}],
            "created_at": day + "01:00Z", "updated_at": day + "03:00Z",
            "status": "completed", "conclusion": "success",
            "html_url": f"https://github.com/{self.REPO}/actions/runs/9101",
        }
        integ_run = {
            "id": 9102, "name": "CI (integration trunk)", "workflow_id": 102, "event": "pull_request",
            "path": ".github/workflows/ci-integ.yml", "run_attempt": 1,
            "head_branch": self.BRANCH, "head_sha": sha,
            "pull_requests": [{"number": self.PR}],
            "created_at": day + "01:00Z", "updated_at": day + "03:00Z",
            "status": "completed", "conclusion": "success",
            "html_url": f"https://github.com/{self.REPO}/actions/runs/9102",
        }

        def check(run: dict[str, Any], name: str, job_id: int) -> dict[str, Any]:
            return {
                "__typename": "CheckRun", "workflowName": run["name"], "name": name,
                "status": "COMPLETED", "conclusion": "SUCCESS",
                "startedAt": day + "01:05Z", "completedAt": day + "02:30Z",
                "detailsUrl": f"{run['html_url']}/job/{job_id}",
            }

        obs = {
            "url": self.pr_url, "number": self.PR, "state": "OPEN", "isDraft": is_draft,
            "baseRefName": "dev", "headRefName": self.BRANCH, "headRefOid": sha,
            "mergeStateStatus": "BLOCKED", "mergeCommit": None, "autoMergeRequest": None,
            "statusCheckRollup": [
                check(ci_run, "Commit trailers (draft fast check)", 1001),
                check(ci_run, "Runtime mirror guard (draft fast check)", 1002),
                check(ci_run, "Smoke acceptance (draft fast check)", 1003),
                check(integ_run, "ci-integ (draft checkpoint)", 1004),
            ],
        }
        return obs, [ci_run, integ_run]

    def _full_ci(
        self, sha: str, *, include_cancelled_drafts: bool = True,
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        day = "2026-12-26T17:"
        runs: list[dict[str, Any]] = []
        checks: list[dict[str, Any]] = []

        def add_run(rid: int, name: str, wf: int, path: str, created: str, conclusion: str) -> dict[str, Any]:
            run = {
                "id": rid, "name": name, "workflow_id": wf, "event": "pull_request",
                "path": path, "run_attempt": 1, "head_branch": self.BRANCH, "head_sha": sha,
                "pull_requests": [{"number": self.PR}], "created_at": day + created,
                "updated_at": day + "40:00Z", "status": "completed", "conclusion": conclusion,
                "html_url": f"https://github.com/{self.REPO}/actions/runs/{rid}",
            }
            runs.append(run)
            return run

        def add_check(run: dict[str, Any], name: str, job_id: int, conclusion: str = "SUCCESS") -> None:
            checks.append({
                "__typename": "CheckRun", "workflowName": run["name"], "name": name,
                "status": "COMPLETED", "conclusion": conclusion,
                "startedAt": day + "10:00Z", "completedAt": day + "39:00Z",
                "detailsUrl": f"{run['html_url']}/job/{job_id}",
            })

        if include_cancelled_drafts:
            d_ci = add_run(9101, "CI", 101, ".github/workflows/ci.yml", "01:00Z", "cancelled")
            d_integ = add_run(9102, "CI (integration trunk)", 102, ".github/workflows/ci-integ.yml", "01:00Z", "cancelled")
            add_check(d_ci, "Smoke acceptance (draft fast check)", 1003, "CANCELLED")
            add_check(d_integ, "ci-integ (draft checkpoint)", 1004, "CANCELLED")
        f_ci = add_run(9201, "CI", 101, ".github/workflows/ci.yml", "10:00Z", "success")
        f_integ = add_run(9202, "CI (integration trunk)", 102, ".github/workflows/ci-integ.yml", "10:00Z", "success")
        add_check(f_ci, "Commit trailers", 2001)
        add_check(f_ci, "Runtime mirror guard", 2002)
        add_check(f_ci, "Smoke acceptance", 2003)
        add_check(f_integ, "ci-integ", 2004)
        obs = {
            "url": self.pr_url, "number": self.PR, "state": "OPEN", "isDraft": False,
            "baseRefName": "dev", "headRefName": self.BRANCH, "headRefOid": sha,
            "mergeStateStatus": "CLEAN", "mergeCommit": None, "autoMergeRequest": None,
            "statusCheckRollup": checks,
        }
        return obs, runs

    def test_draft_ci_fast_checks_alone_never_pass_or_merge(self) -> None:
        obs, runs = self._draft_fast_ci(self.SHA1, is_draft=True)
        obs["workflowRuns"] = runs
        self.assertEqual(github_bus.candidate_ci_status(obs)[0], "running")

        # Even if isDraft were mistakenly False, draft-only check names cannot pass.
        obs_ready_names_draft = {**obs, "isDraft": False}
        self.assertEqual(github_bus.candidate_ci_status(obs_ready_names_draft)[0], "running")

        # In review (awaiting approval), draft_checkpoint_only is NOT a stall.
        self.assertIsNone(github_bus._running_stall_reason(obs, awaiting_review=True))
        # Once approved (integrating), draft-only checks ARE surfaced as waiting on full CI.
        stall = github_bus._running_stall_reason(obs, awaiting_review=False)
        self.assertIsNotNone(stall)
        self.assertEqual(stall[0], "draft_checkpoint_only")

    def test_full_lifecycle_handoff_review_approve_ready_full_ci_merge(self) -> None:
        self.harness.write_tasks([self._task()])
        draft_obs, draft_runs = self._draft_fast_ci(self.SHA1, is_draft=True)

        # Round 1: handed off in review with draft fast checks only -> stays draft,
        # no stall, no merge, no pr ready.
        self.harness.queue_view(self.PR, draft_obs, draft_obs, draft_obs)
        self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": draft_runs}] * 3))
        self.harness.sync()
        card = self.harness.read_task(self.TASK)
        self.assertEqual(card["status"], "review")
        self.assertEqual(card["ci_status"], "running")
        self.assertNotIn("draft checkpoint", card["next"].lower())
        self.assertEqual(self.harness.ready_calls, [])
        self.assertEqual(self.harness.merge_calls, [])

        # Round 2: reviewer approves same SHA while CI is still draft fast-check only
        # -> bus promotes PR out of draft immediately (`gh pr ready`).
        self.harness.queue_reviews(self.PR, [{
            "id": 1, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
        }])
        ready_pending_obs = {**draft_obs, "isDraft": False}
        self.harness.queue_view(self.PR, draft_obs, draft_obs, draft_obs, ready_pending_obs)
        self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": draft_runs}] * 4))
        self.harness.sync()
        card = self.harness.read_task(self.TASK)
        self.assertEqual(card["status"], "integrating")
        self.assertEqual(card["reviewed_sha"], self.SHA1)
        self.assertEqual(self.harness.ready_calls, [["pr", "ready", str(self.PR), "--repo", self.REPO]])
        self.assertEqual(self.harness.merge_calls, [])

        # Round 3: full CI finishes on same SHA (stale cancelled draft runs ignored) -> auto-merge.
        full_obs, full_runs = self._full_ci(self.SHA1, include_cancelled_drafts=True)
        self.harness.queue_view(self.PR, full_obs, full_obs, full_obs, full_obs)
        self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": full_runs}] * 4))
        self.harness.sync()
        self.assertEqual(
            self.harness.merge_calls,
            [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
        )

    def test_transition_safety_new_orchestrator_with_old_ui_e2e_environment_workflow(self) -> None:
        self.harness.write_tasks([self._task()])
        draft_obs, draft_runs = self._draft_fast_ci(self.SHA1, is_draft=True)
        waiting_run = {
            "id": 9202, "name": "CI (integration trunk)", "workflow_id": 102, "event": "pull_request",
            "path": ".github/workflows/ci-integ.yml", "run_attempt": 1,
            "head_branch": self.BRANCH, "head_sha": self.SHA1,
            "pull_requests": [{"number": self.PR}],
            "created_at": "2026-12-26T17:10:00Z", "updated_at": "2026-12-26T17:11:00Z",
            "status": "waiting", "conclusion": None,
            "html_url": f"https://github.com/{self.REPO}/actions/runs/9202",
        }
        waiting_obs = {
            "url": self.pr_url, "number": self.PR, "state": "OPEN", "isDraft": False,
            "baseRefName": "dev", "headRefName": self.BRANCH, "headRefOid": self.SHA1,
            "mergeStateStatus": "BLOCKED", "mergeCommit": None, "autoMergeRequest": None,
            "statusCheckRollup": [{
                "__typename": "CheckRun", "workflowName": "CI (integration trunk)",
                "name": "ui-route-e2e", "status": "WAITING", "conclusion": None,
                "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/9202/job/3001",
            }],
        }
        pending_path = f"repos/{self.REPO}/actions/runs/9202/pending_deployments"
        self.harness.queue_reviews(self.PR, [{
            "id": 2, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
        }])
        self.harness.queue_view(self.PR, draft_obs, draft_obs, draft_obs, waiting_obs)
        self.harness.queue_actions_runs(
            self.SHA1,
            {"workflow_runs": draft_runs},
            {"workflow_runs": draft_runs},
            {"workflow_runs": draft_runs},
            {"workflow_runs": [waiting_run]},
        )
        self.harness.queue_api(pending_path, [{"environment": {"id": 31, "name": github_bus.UI_E2E_ENVIRONMENT}}])
        posted_approvals: list[list[str]] = []
        orig_gh = self.harness._gh_process

        def capture_gh(args: list[str], *, timeout_seconds: float) -> subprocess.CompletedProcess[str]:
            if args[:3] == ["api", "--method", "POST"] and args[3] == pending_path:
                posted_approvals.append(list(args))
                return subprocess.CompletedProcess(["gh", *args], 0, "{}", "")
            return orig_gh(args, timeout_seconds=timeout_seconds)

        with mock.patch.object(github_bus, "run_gh_process", side_effect=capture_gh):
            self.harness.sync()
        self.assertEqual(self.harness.ready_calls, [["pr", "ready", str(self.PR), "--repo", self.REPO]])
        self.assertEqual(len(posted_approvals), 1)
        self.assertEqual(self.harness.merge_calls, [])

    def test_transition_safety_old_ready_pr_with_new_workflow_approves_and_merges(self) -> None:
        self.harness.write_tasks([self._task()])
        full_obs, full_runs = self._full_ci(self.SHA1, include_cancelled_drafts=False)
        self.harness.queue_reviews(self.PR, [{
            "id": 3, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
        }])
        self.harness.queue_view(self.PR, full_obs, full_obs, full_obs, full_obs, full_obs)
        self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": full_runs}] * 5))
        self.harness.sync()
        self.assertEqual(self.harness.ready_calls, [])
        self.assertEqual(
            self.harness.merge_calls,
            [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
        )

    def test_reopen_converts_ready_pr_back_to_draft_and_retained_ci_retry_does_not(self) -> None:
        # Case 1: review CHANGES_REQUESTED converts ready PR back to draft.
        self.harness.write_tasks([self._task()])
        ready_obs, ready_runs = self._full_ci(self.SHA1, include_cancelled_drafts=False)
        self.harness.queue_reviews(self.PR, [{
            "id": 4, "user": {"login": "Codex"}, "state": "CHANGES_REQUESTED", "commit_id": self.SHA1,
            "body": "fix please",
        }])
        self.harness.queue_view(self.PR, ready_obs, ready_obs, ready_obs)
        self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": ready_runs}] * 2))
        self.harness.sync()
        self.assertEqual(self.harness.read_task(self.TASK)["status"], "in_progress")
        self.assertEqual(
            self.harness.ready_calls,
            [["pr", "ready", str(self.PR), "--undo", "--repo", self.REPO]],
        )

        # Case 2: approved retained_ci_retry stays ready (never converted back to draft).
        self.harness.ready_calls.clear()
        self.harness.write_tasks([self._task(
            status="in_progress",
            reviewed_sha=self.SHA1,
            ci_sha=self.SHA1,
            ci_status="failure",
            ci_run_url=f"https://github.com/{self.REPO}/actions/runs/9201/job/2003",
        )])
        bus_state = json.loads(self.harness.bus_state_path.read_text(encoding="utf-8"))
        bus_state["tasks"][self.TASK] = {
            "review_pr": {"number": self.PR, "url": self.pr_url, "branch": self.BRANCH, "head_sha": self.SHA1, "state": "open"},
            "pr_is_draft": False,
        }
        self.harness.bus_state_path.write_text(json.dumps(bus_state), encoding="utf-8")
        self.harness.sync()
        self.assertEqual(self.harness.ready_calls, [])

    @staticmethod
    def _workflow_contract() -> Any:
        import sys
        repo_root = str(Path(__file__).resolve().parents[2])
        if repo_root not in sys.path:
            sys.path.insert(0, repo_root)
        contract_path = Path(repo_root) / "tools" / "ci" / "test_delivery_workflow_contract.py"
        spec = importlib.util.spec_from_file_location("_delivery_workflow_contract", contract_path)
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module

    def _load_installed_release_github_bus(self, module_name: str) -> Any | None:
        rel = (
            Path(".artifacts/releases/orchestrator-530995a72802641d8f3f0a364ab05de67f37e9bf")
            / "tools/development-orchestrator/github_bus.py"
        )
        for parent in Path(__file__).resolve().parents:
            candidate = parent / rel
            if candidate.is_file():
                import importlib.util
                import sys
                spec = importlib.util.spec_from_file_location(module_name, candidate)
                assert spec is not None and spec.loader is not None
                mod = importlib.util.module_from_spec(spec)
                sys.modules[spec.name] = mod
                spec.loader.exec_module(mod)
                return mod
        return None

    def _event_checks_from_real_workflows(
        self, sha: str, *, event_action: str, is_draft: bool, base_ref: str = "dev",
        reviews: list[dict[str, Any]] | None = None,
        comments: list[dict[str, Any]] | None = None,
        workflow_runs: list[dict[str, Any]] | None = None,
        run_approvals: dict[int, list[dict[str, Any]]] | None = None,
        run_jobs: dict[int, list[dict[str, Any]]] | None = None,
        run_created_at: str | None = None,
        ci_gh_fail: bool = False,
        integ_gh_fail: bool = False,
        include_waiting_bridge: bool = False,
        run_id_offset: int = 0,
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, str]]:
        """Run the REAL ci.yml and ci-integ.yml `id: gate` scripts and job `name:` expressions."""
        contract = self._workflow_contract()
        effective_created_at = run_created_at if run_created_at is not None else (
            "2026-12-26T17:19:00Z" if run_id_offset > 0 else "2026-12-26T17:15:00Z"
        )
        ci_out = contract.run_workflow_gate(
            "ci.yml", event_name="pull_request", event_action=event_action, base_ref=base_ref,
            pr_draft=is_draft, pr_number=self.PR, head_sha=sha, head_repo=self.REPO, repo=self.REPO,
            reviews=reviews, comments=comments, workflow_runs=workflow_runs, run_approvals=run_approvals,
            run_jobs=run_jobs, run_created_at=effective_created_at,
            gh_fail=ci_gh_fail, expect_rc=(1 if ci_gh_fail else 0),
        )
        integ_out = contract.run_workflow_gate(
            "ci-integ.yml", event_name="pull_request", event_action=event_action, base_ref=base_ref,
            pr_draft=is_draft, pr_number=self.PR, head_sha=sha, head_repo=self.REPO, repo=self.REPO,
            reviews=reviews, comments=comments, workflow_runs=workflow_runs, run_approvals=run_approvals,
            run_jobs=run_jobs, run_created_at=effective_created_at,
            gh_fail=integ_gh_fail, expect_rc=(1 if integ_gh_fail else 0),
        )
        ci_run_full = "" if ci_gh_fail else ci_out["run_full_ci"]
        integ_run_full = "" if integ_gh_fail else integ_out["run_full_ci"]
        integ_needs_wait = "" if integ_gh_fail else integ_out.get("needs_approval_wait", "false")
        ctx = {
            "github.event_name": "pull_request",
            "github.event.action": event_action,
            "github.base_ref": base_ref,
            "github.event.pull_request.draft": is_draft,
            "needs.scope.result": "failure" if ci_gh_fail else "success",
            "needs.scope.outputs.run_full_ci": ci_run_full,
            "needs.candidate.result": "failure" if integ_gh_fail else "success",
            "needs.candidate.outputs.run_full_ci": integ_run_full,
            "needs.candidate.outputs.needs_approval_wait": integ_needs_wait,
            "needs.approval-bridge.outputs.run_full_ci": "",
        }
        ci_names = {
            job: contract.expression(contract.scalar(contract.job_block(contract.CI, job), "name", 4), ctx)
            for job in ("commit-trailers", "runtime-mirror-guard", "smoke-acceptance")
        }
        integ_name = contract.expression(
            contract.scalar(contract.job_block(contract.INTEG, "ci-integ"), "name", 4), ctx,
        )
        day = "2026-12-26T17:"
        ci_run_id = (9301 if ci_run_full == "false" else 9401) + run_id_offset
        integ_run_id = (9302 if integ_run_full == "false" else 9402) + run_id_offset
        ci_run = {
            "id": ci_run_id, "name": "CI", "workflow_id": 101, "event": "pull_request",
            "path": ".github/workflows/ci.yml", "run_attempt": 1,
            "head_branch": self.BRANCH, "head_sha": sha,
            "pull_requests": [{"number": self.PR}],
            "created_at": day + "15:00Z", "updated_at": day + "18:00Z",
            "status": "completed", "conclusion": "failure" if ci_gh_fail else "success",
            "html_url": f"https://github.com/{self.REPO}/actions/runs/{ci_run_id}",
        }
        bridge_waiting = (
            include_waiting_bridge
            and not integ_gh_fail
            and integ_needs_wait == "true"
        )
        integ_run = {
            "id": integ_run_id, "name": "CI (integration trunk)", "workflow_id": 102, "event": "pull_request",
            "path": ".github/workflows/ci-integ.yml", "run_attempt": 1,
            "head_branch": self.BRANCH, "head_sha": sha,
            "pull_requests": [{"number": self.PR}],
            "created_at": day + "15:00Z", "updated_at": day + "18:00Z",
            "status": "waiting" if bridge_waiting else "completed",
            "conclusion": None if bridge_waiting else ("failure" if integ_gh_fail else "success"),
            "html_url": f"https://github.com/{self.REPO}/actions/runs/{integ_run_id}",
        }

        def check(run: dict[str, Any], name: str, job_id: int, *, status: str = "COMPLETED", conclusion: str | None = "SUCCESS") -> dict[str, Any]:
            return {
                "__typename": "CheckRun", "workflowName": run["name"], "name": name,
                "status": status, "conclusion": conclusion,
                "startedAt": day + "15:05Z", "completedAt": None if status != "COMPLETED" else day + "17:30Z",
                "detailsUrl": f"{run['html_url']}/job/{job_id}",
            }

        rollup: list[dict[str, Any]] = []
        if ci_gh_fail:
            for req_job in ("commit-trailers", "runtime-mirror-guard"):
                req_blk = contract.job_block(contract.CI, req_job)
                self.assertTrue(contract.enabled(req_blk, 4, {**ctx, "cancelled()": False}), req_job)
                is_static_preapproval = is_draft is True or (base_ref == "dev" and event_action != "ready_for_review")
                self.assertEqual(contract.enabled(req_blk, 4, {**ctx, "cancelled()": True}), not is_static_preapproval, req_job)
                verify_step = contract.step_block(req_blk, "Verify scope gate")
                self.assertEqual(contract.scalar(verify_step, "if", 8), "always()", req_job)
                verify_script = verify_step.split("        run: |\n", 1)[1]
                verify_res = subprocess.run(
                    ["bash", "-e", "-c", verify_script], capture_output=True, text=True,
                    env={
                        **os.environ, "SCOPE_RESULT": "failure", "RUN_FULL_CI": "",
                        "APPROVAL_VERIFIED": "", "EVENT_NAME": "pull_request",
                        "BASE_REF": base_ref, "PR_DRAFT": str(is_draft).lower(),
                    },
                )
                self.assertNotEqual(verify_res.returncode, 0, req_job)
            smoke_script = contract.step_block(contract.job_block(contract.CI, "smoke-acceptance"), "Aggregate scoped smoke gate").split("        run: |\n", 1)[1]
            smoke_res = subprocess.run(
                ["bash", "-e", "-c", smoke_script], capture_output=True, text=True,
                env={
                    **os.environ, "SCOPE_RESULT": "failure", "RUN_FULL_CI": "",
                    "APPROVAL_VERIFIED": "", "EVENT_NAME": "pull_request",
                    "EVENT_ACTION": event_action, "BASE_REF": base_ref,
                    "PR_DRAFT": str(is_draft).lower(), "PRODUCT_REQUIRED": "true",
                    "PRODUCT_SMOKE_RESULT": "skipped",
                },
            )
            self.assertNotEqual(smoke_res.returncode, 0)
            rollup.append(check(ci_run, "Change scope", 4000, conclusion="FAILURE"))
            rollup.append(check(ci_run, ci_names["commit-trailers"], 4001, conclusion="FAILURE"))
            rollup.append(check(ci_run, ci_names["runtime-mirror-guard"], 4002, conclusion="FAILURE"))
            rollup.append(check(ci_run, ci_names["smoke-acceptance"], 4003, conclusion="FAILURE"))
        else:
            rollup.append(check(ci_run, ci_names["commit-trailers"], 4001))
            rollup.append(check(ci_run, ci_names["runtime-mirror-guard"], 4002))
            rollup.append(check(ci_run, ci_names["smoke-acceptance"], 4003))

        if integ_gh_fail:
            bridge_if = contract.scalar(contract.job_block(contract.INTEG, "approval-bridge"), "if", 4)
            gate_err_ctx = {
                "github.event_name": "pull_request",
                "github.event.action": event_action,
                "github.event.pull_request.draft": is_draft,
                "needs.candidate.outputs.needs_approval_wait": "",
                "github.event.pull_request.head.repo.full_name": self.REPO,
                "github.repository": self.REPO,
            }
            self.assertFalse(contract.expression(bridge_if, gate_err_ctx))
            rollup.append(check(integ_run, "candidate", 4010, conclusion="FAILURE"))
            rollup.append(check(integ_run, integ_name, 4004, conclusion="FAILURE"))
        else:
            if bridge_waiting:
                rollup.append(check(integ_run, "candidate", 4010))
                rollup.append(check(integ_run, "Await local approval (transition bridge)", 4005, status="WAITING", conclusion=None))
            elif integ_needs_wait == "true" and integ_name == "ci-integ":
                rollup.append(check(integ_run, integ_name, 4004, conclusion="FAILURE"))
            else:
                rollup.append(check(integ_run, integ_name, 4004))

        obs = {
            "url": self.pr_url, "number": self.PR, "state": "OPEN", "isDraft": is_draft,
            "baseRefName": base_ref, "headRefName": self.BRANCH, "headRefOid": sha,
            "mergeStateStatus": "BLOCKED" if (ci_gh_fail or integ_gh_fail or ci_run_full == "false" or integ_run_full == "false") else "CLEAN",
            "mergeCommit": None, "autoMergeRequest": None,
            "statusCheckRollup": rollup,
        }
        return obs, [ci_run, integ_run], {
            "ci_run_full_ci": "error" if ci_gh_fail else ci_out["run_full_ci"],
            "integ_run_full_ci": "error" if integ_gh_fail else integ_out["run_full_ci"],
            "integ_needs_approval_wait": "error" if integ_gh_fail else integ_out.get("needs_approval_wait", "false"),
            "integ_name": integ_name,
            **ci_names,
        }

    def test_mandatory_dev_checks_reject_absent_skipped_neutral_cancelled_wrong_workflow_pr_sha(self) -> None:
        mandatory = ("Commit trailers", "Runtime mirror guard", "Smoke acceptance", "ci-integ")

        for check_name in mandatory:
            for kind in ("absent_blocked", "absent_clean", "SKIPPED", "NEUTRAL", "CANCELLED", "wrong_workflow", "wrong_pr", "wrong_sha"):
                with self.subTest(check=check_name, kind=kind):
                    self.harness.merge_calls.clear()
                    self.harness.bus_state_path.unlink(missing_ok=True)
                    self.harness.write_tasks([self._task(status="integrating", reviewed_sha=self.SHA1)])
                    obs, runs = self._full_ci(self.SHA1, include_cancelled_drafts=True)
                    obs["baseRefName"] = "dev"
                    if kind in ("absent_blocked", "absent_clean"):
                        obs["statusCheckRollup"] = [c for c in obs["statusCheckRollup"] if c["name"] != check_name]
                        obs["mergeStateStatus"] = "BLOCKED" if kind == "absent_blocked" else "CLEAN"
                    elif kind in ("SKIPPED", "NEUTRAL", "CANCELLED"):
                        for c in obs["statusCheckRollup"]:
                            if c["name"] == check_name:
                                c["conclusion"] = kind
                    elif kind == "wrong_workflow":
                        for c in obs["statusCheckRollup"]:
                            if c["name"] == check_name:
                                c["workflowName"] = "Other workflow"
                                rid = github_bus.action_run_id(c)
                                for r in runs:
                                    if r["id"] == rid:
                                        r["name"] = "Other workflow"
                                        r["path"] = ".github/workflows/other.yml"
                    elif kind == "wrong_pr":
                        target_rid = next(
                            github_bus.action_run_id(c) for c in obs["statusCheckRollup"] if c["name"] == check_name
                        )
                        for r in runs:
                            if r["id"] == target_rid:
                                r["pull_requests"] = [{"number": self.PR + 99}]
                    elif kind == "wrong_sha":
                        target_rid = next(
                            github_bus.action_run_id(c) for c in obs["statusCheckRollup"] if c["name"] == check_name
                        )
                        for r in runs:
                            if r["id"] == target_rid:
                                r["head_sha"] = self.SHA2

                    # Queue enough responses for outbound + both reconciliation passes.
                    try:
                        self.harness.queue_view(self.PR, *([copy.deepcopy(obs)] * 3))
                        self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(runs)}] * 3))
                        self.harness.sync()
                        card = self.harness.read_task(self.TASK)
                        if kind == "CANCELLED":
                            self.assertEqual(card.get("ci_status"), "failure")
                        elif kind == "wrong_sha":
                            self.assertNotEqual(card.get("ci_status"), "success")
                        else:
                            self.assertEqual(card.get("ci_status"), "running")
                        self.assertEqual(self.harness.merge_calls, [])
                    finally:
                        self.harness.view_scripts.clear()
                        self.harness.actions_scripts.clear()

        # Positive control: all 4 mandatory checks explicit SUCCESS with valid PR/SHA/workflow,
        # plus legal SKIPPED/NEUTRAL optional checks and cancelled prior draft runs -> success & merge.
        self.harness.merge_calls.clear()
        self.harness.bus_state_path.unlink(missing_ok=True)
        self.harness.write_tasks([self._task(status="integrating", reviewed_sha=self.SHA1)])
        obs, runs = self._full_ci(self.SHA1, include_cancelled_drafts=True)
        obs["baseRefName"] = "dev"
        for opt_name, opt_concl, run_id, job_id, wf_name in (
            ("Dependency security", "SKIPPED", 9201, 2091, "CI"),
            ("Voice audio D1 (isolated PostGIS)", "SKIPPED", 9201, 2092, "CI"),
            ("readonly-admin-root-failure-readback", "SKIPPED", 9202, 2093, "CI (integration trunk)"),
            ("Optional advisory note", "NEUTRAL", 9202, 2094, "CI (integration trunk)"),
        ):
            obs["statusCheckRollup"].append({
                "__typename": "CheckRun", "workflowName": wf_name, "name": opt_name,
                "status": "COMPLETED", "conclusion": opt_concl,
                "startedAt": "2026-12-26T17:10:00Z", "completedAt": "2026-12-26T17:10:01Z",
                "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/{run_id}/job/{job_id}",
            })
        self.harness.queue_view(self.PR, *([copy.deepcopy(obs)] * 4))
        self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(runs)}] * 4))
        self.harness.sync()
        self.assertEqual(self.harness.read_task(self.TASK)["ci_status"], "success")
        self.assertEqual(
            self.harness.merge_calls,
            [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
        )

    def test_push_after_approval_invalidates_review_converts_to_draft_and_requires_resignoff(self) -> None:
        self.harness.write_tasks([self._task(status="integrating", reviewed_sha=self.SHA1)])
        # Real workflow gate for SHA2 synchronize on an already-ready dev PR:
        # must emit run_full_ci=false and draft-only check names (never required names).
        drifted_obs, drifted_runs, sync_meta = self._event_checks_from_real_workflows(
            self.SHA2, event_action="synchronize", is_draft=False,
        )
        self.assertEqual(sync_meta["ci_run_full_ci"], "false")
        self.assertEqual(sync_meta["integ_run_full_ci"], "false")
        self.assertEqual(sync_meta["commit-trailers"], "Commit trailers (draft fast check)")
        self.assertEqual(sync_meta["runtime-mirror-guard"], "Runtime mirror guard (draft fast check)")
        self.assertEqual(sync_meta["smoke-acceptance"], "Smoke acceptance (draft fast check)")
        self.assertEqual(sync_meta["integ_name"], "ci-integ (draft checkpoint)")

        # Round 1: new SHA2 pushed after approval -> invalidated, converted to draft, no merge.
        self.harness.queue_view(self.PR, drifted_obs, drifted_obs)
        self.harness.queue_actions_runs(self.SHA2, *([{"workflow_runs": drifted_runs}] * 2))
        self.harness.sync()
        card = self.harness.read_task(self.TASK)
        self.assertEqual(card["status"], "in_progress")
        self.assertNotIn("reviewed_sha", card)
        self.assertNotIn("candidate_sha", card)
        self.assertNotIn("ci_status", card)
        self.assertEqual(
            self.harness.ready_calls,
            [["pr", "ready", str(self.PR), "--undo", "--repo", self.REPO]],
        )
        self.assertEqual(self.harness.merge_calls, [])

        # Round 2: fresh handoff on SHA2 with draft fast checks stays draft, cannot merge.
        self.harness.ready_calls.clear()
        self.harness.write_tasks([self._task(
            status="review",
            candidate_generation="gen-2",
            candidate_sha=self.SHA2,
            candidate_review_handoff={
                "owner": "Gemini2",
                "reviewer": "Codex",
                "candidate_sha": self.SHA2,
                "candidate_branch": self.BRANCH,
                "candidate_generation": "gen-2",
            },
        )])
        sha2_draft, sha2_draft_runs = self._draft_fast_ci(self.SHA2, is_draft=True)
        self.harness.queue_view(self.PR, sha2_draft, sha2_draft, sha2_draft)
        self.harness.queue_actions_runs(self.SHA2, *([{"workflow_runs": sha2_draft_runs}] * 3))
        self.harness.sync()
        self.assertEqual(self.harness.ready_calls, [])
        self.assertEqual(self.harness.merge_calls, [])

        # Round 3: fresh approval on SHA2 promotes to ready once; real ready_for_review gate
        # triggers a single full CI run on SHA2 under all 4 required names -> auto-merge.
        self.harness.queue_reviews(self.PR, [{
            "id": 5, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA2,
        }])
        sha2_full, sha2_full_runs, ready_meta = self._event_checks_from_real_workflows(
            self.SHA2, event_action="ready_for_review", is_draft=False,
            reviews=[{
                "id": 5, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA2,
                "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:14:00Z",
            }],
        )
        self.assertEqual(ready_meta["ci_run_full_ci"], "true")
        self.assertEqual(ready_meta["integ_run_full_ci"], "true")
        self.assertEqual(ready_meta["commit-trailers"], "Commit trailers")
        self.assertEqual(ready_meta["runtime-mirror-guard"], "Runtime mirror guard")
        self.assertEqual(ready_meta["smoke-acceptance"], "Smoke acceptance")
        self.assertEqual(ready_meta["integ_name"], "ci-integ")

        self.harness.queue_view(self.PR, sha2_draft, sha2_draft, sha2_draft, sha2_full, sha2_full, sha2_full)
        self.harness.queue_actions_runs(
            self.SHA2,
            {"workflow_runs": sha2_draft_runs},
            {"workflow_runs": sha2_draft_runs},
            {"workflow_runs": sha2_draft_runs},
            {"workflow_runs": sha2_full_runs},
            {"workflow_runs": sha2_full_runs},
            {"workflow_runs": sha2_full_runs},
        )
        self.harness.sync()
        self.assertEqual(self.harness.ready_calls, [["pr", "ready", str(self.PR), "--repo", self.REPO]])
        self.assertEqual(
            self.harness.merge_calls,
            [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
        )

    def test_synchronize_handoff_race_converts_unapproved_ready_pr_back_to_draft(self) -> None:
        # Owner pushed SHA2 (real synchronize gate: fast checks only) and handed off
        # before the bus ran `gh pr ready --undo` for the previous approval.
        self.harness.write_tasks([self._task(
            status="review",
            candidate_generation="gen-2",
            candidate_sha=self.SHA2,
            candidate_review_handoff={
                "owner": "Gemini2",
                "reviewer": "Codex",
                "candidate_sha": self.SHA2,
                "candidate_branch": self.BRANCH,
                "candidate_generation": "gen-2",
            },
        )])
        sync_obs, sync_runs, sync_meta = self._event_checks_from_real_workflows(
            self.SHA2, event_action="synchronize", is_draft=False,
        )
        self.assertEqual(sync_meta["ci_run_full_ci"], "false")
        self.assertEqual(sync_meta["integ_run_full_ci"], "false")

        # Round 1: bus sees unapproved review PR that is ready with draft-only checks -> undo ready, no merge.
        self.harness.queue_view(self.PR, sync_obs, sync_obs, sync_obs)
        self.harness.queue_actions_runs(self.SHA2, *([{"workflow_runs": sync_runs}] * 3))
        self.harness.sync()
        self.assertEqual(
            self.harness.ready_calls,
            [["pr", "ready", str(self.PR), "--undo", "--repo", self.REPO]],
        )
        self.assertEqual(self.harness.merge_calls, [])

        # Round 2: now draft; reviewer approves SHA2 -> bus readies PR once -> full CI -> auto-merge.
        self.harness.ready_calls.clear()
        draft_obs = {**sync_obs, "isDraft": True}
        full_obs, full_runs, ready_meta = self._event_checks_from_real_workflows(
            self.SHA2, event_action="ready_for_review", is_draft=False,
            reviews=[{
                "id": 6, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA2,
                "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:14:00Z",
            }],
        )
        self.assertEqual(ready_meta["ci_run_full_ci"], "true")
        self.assertEqual(ready_meta["integ_run_full_ci"], "true")
        self.harness.queue_reviews(self.PR, [{
            "id": 6, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA2,
        }])
        self.harness.queue_view(self.PR, draft_obs, draft_obs, draft_obs, full_obs, full_obs, full_obs)
        self.harness.queue_actions_runs(
            self.SHA2,
            {"workflow_runs": sync_runs},
            {"workflow_runs": sync_runs},
            {"workflow_runs": sync_runs},
            {"workflow_runs": full_runs},
            {"workflow_runs": full_runs},
            {"workflow_runs": full_runs},
        )
        self.harness.sync()
        self.assertEqual(self.harness.ready_calls, [["pr", "ready", str(self.PR), "--repo", self.REPO]])
        self.assertEqual(
            self.harness.merge_calls,
            [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
        )

    def test_transition_safety_old_bus_readies_before_review_with_new_workflow_no_deadlock(self) -> None:
        # Simulate OLD bus behavior (calling `gh pr ready` at handoff while still in `review`,
        # before independent review approval) paired with the NEW workflows.
        self.harness.write_tasks([self._task(status="review")])

        # 1. Draft PR opened: new workflow runs fast checks only.
        _, _, opened_meta = self._event_checks_from_real_workflows(
            self.SHA1, event_action="opened", is_draft=True,
        )
        self.assertEqual(opened_meta["ci_run_full_ci"], "false")
        self.assertEqual(opened_meta["integ_run_full_ci"], "false")

        # 2. Old bus marks PR ready at handoff (before approval) -> GitHub fires unapproved ready_for_review.
        # Real new workflow gates MUST pause ci-integ behind approval-bridge (never emit ci-integ SUCCESS).
        unapproved_obs, unapproved_runs, unapproved_meta = self._event_checks_from_real_workflows(
            self.SHA1, event_action="ready_for_review", is_draft=False, include_waiting_bridge=True,
        )
        self.assertEqual(unapproved_meta["ci_run_full_ci"], "false")
        self.assertEqual(unapproved_meta["integ_run_full_ci"], "false")
        self.assertEqual(unapproved_meta["integ_needs_approval_wait"], "true")
        self.assertEqual(unapproved_meta["integ_name"], "ci-integ (draft checkpoint)")
        self.assertTrue(any(
            c.get("name") == github_bus.TRANSITION_BRIDGE_CHECK_NAME and c.get("status") == "WAITING"
            for c in unapproved_obs["statusCheckRollup"]
        ))
        self.assertFalse(any(
            c.get("name") == "ci-integ" and c.get("conclusion") == "SUCCESS"
            for c in unapproved_obs["statusCheckRollup"]
        ))

        # 3. Reviewer approves same SHA1 on GitHub -> ready_for_review NOW passes the approval gate
        # with all 4 required names (no deadlock even when paired with old bus that posts no comment).
        approved_review = [{
            "id": 7, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
            "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:14:00Z",
        }]
        ready_obs, ready_runs, ready_meta = self._event_checks_from_real_workflows(
            self.SHA1, event_action="ready_for_review", is_draft=False, reviews=approved_review,
        )
        self.assertEqual(ready_meta["ci_run_full_ci"], "true")
        self.assertEqual(ready_meta["integ_run_full_ci"], "true")
        self.assertEqual(ready_meta["commit-trailers"], "Commit trailers")
        self.assertEqual(ready_meta["runtime-mirror-guard"], "Runtime mirror guard")
        self.assertEqual(ready_meta["smoke-acceptance"], "Smoke acceptance")
        self.assertEqual(ready_meta["integ_name"], "ci-integ")

        self.harness.queue_reviews(self.PR, approved_review)
        self.harness.queue_view(self.PR, ready_obs, ready_obs, ready_obs, ready_obs, ready_obs)
        self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": ready_runs}] * 5))
        self.harness.sync()
        self.assertEqual(self.harness.ready_calls, [])
        self.assertEqual(
            self.harness.merge_calls,
            [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
        )

    def test_merged_dev_pr_requires_verified_mandatory_checks_and_never_aborts_other_tasks(self) -> None:
        sibling_task_id = "SIBLING-HEALTHY"
        sibling_pr = 7002
        sibling_branch = "codex/sibling-healthy"
        sibling_url = f"https://github.com/{self.REPO}/pull/{sibling_pr}"

        def make_sibling() -> dict[str, Any]:
            return {
                "id": sibling_task_id,
                "title": sibling_task_id,
                "phase": "test",
                "summary_zh": sibling_task_id,
                "owner": "Codex",
                "reviewer": "Claude2",
                "status": "integrating",
                "depends_on": [],
                "artifacts": [],
                "acceptance": [],
                "next": "approved",
                "last_update": "2026-12-26T17:00:00Z",
                "candidate_generation": "gen-sib",
                "candidate_sha": self.SHA2,
                "reviewed_sha": self.SHA2,
                "candidate_branch": sibling_branch,
                "pr_url": sibling_url,
                "candidate_review_handoff": {
                    "owner": "Codex",
                    "reviewer": "Claude2",
                    "candidate_sha": self.SHA2,
                    "candidate_branch": sibling_branch,
                    "candidate_generation": "gen-sib",
                },
            }

        cases = ("empty", "ci_integ_skipped", "ci_integ_cancelled", "full_green")
        for kind in cases:
            with self.subTest(kind=kind):
                self.harness.merge_calls.clear()
                self.harness.view_scripts.clear()
                self.harness.actions_scripts.clear()
                self.harness.bus_state_path.unlink(missing_ok=True)
                task = self._task(
                    status="integrating",
                    reviewed_sha=self.SHA1,
                    required_acceptance=["same_sha_independent_review_ci_dev_merge"],
                )
                self.harness.write_tasks([task, make_sibling()])
                obs, runs = self._full_ci(self.SHA1, include_cancelled_drafts=False)
                obs.update(
                    state="MERGED",
                    baseRefName="dev",
                    mergeCommit={"oid": self.SHA2},
                    mergedAt="2026-12-26T17:45:00Z",
                    mergeStateStatus="UNKNOWN",
                )
                if kind == "empty":
                    obs["statusCheckRollup"] = []
                    runs = []
                elif kind == "ci_integ_skipped":
                    for check in obs["statusCheckRollup"]:
                        if check["name"] == "ci-integ":
                            check["conclusion"] = "SKIPPED"
                elif kind == "ci_integ_cancelled":
                    for check in obs["statusCheckRollup"]:
                        if check["name"] == "ci-integ":
                            check["conclusion"] = "CANCELLED"
                    for run in runs:
                        if run["id"] == 9202:
                            run["conclusion"] = "cancelled"
                else:
                    for run in runs:
                        self.harness.queue_api(*self.harness.attempt_jobs(obs, run))
                sibling_obs = self.harness.observation(
                    url=sibling_url, branch=sibling_branch, head=self.SHA2, ci="success",
                )
                sibling_obs["baseRefName"] = "dev"
                self.harness.queue_view(self.PR, *([copy.deepcopy(obs)] * 4))
                if kind != "empty":
                    self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(runs)}] * 4))
                self.harness.queue_view(sibling_pr, *([copy.deepcopy(sibling_obs)] * 4))
                self.harness.sync()
                bus_state = json.loads(self.harness.bus_state_path.read_text(encoding="utf-8"))
                self.assertIsNone(bus_state["last_error"])
                card = self.harness.read_task(self.TASK)
                sibling = self.harness.read_task(sibling_task_id)
                self.assertEqual(sibling["ci_status"], "success")
                self.assertEqual(
                    self.harness.merge_calls,
                    [["pr", "merge", str(sibling_pr), "--repo", self.REPO, "--auto", "--squash"]],
                )
                if kind == "full_green":
                    self.assertEqual(card["status"], "acceptance")
                    self.assertEqual(card["ci_status"], "success")
                    self.assertEqual(card["merge_sha"], self.SHA2)
                elif kind == "ci_integ_cancelled":
                    self.assertEqual(card["status"], "in_progress")
                    self.assertEqual(card["ci_status"], "failure")
                    self.assertNotIn("merge_sha", card)
                else:
                    self.assertEqual(card["status"], "integrating")
                    self.assertEqual(card["ci_status"], "running")
                    self.assertNotIn("merge_sha", card)

        # Positive control: normal OPEN verified CI -> auto-merge requested -> MERGED with verified 4 checks.
        self.harness.merge_calls.clear()
        self.harness.view_scripts.clear()
        self.harness.actions_scripts.clear()
        self.harness.bus_state_path.unlink(missing_ok=True)
        task = self._task(
            status="integrating",
            reviewed_sha=self.SHA1,
            required_acceptance=["same_sha_independent_review_ci_dev_merge"],
        )
        self.harness.write_tasks([task])
        open_obs, full_runs = self._full_ci(self.SHA1, include_cancelled_drafts=True)
        open_obs["baseRefName"] = "dev"
        self.harness.queue_view(self.PR, *([copy.deepcopy(open_obs)] * 4))
        self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(full_runs)}] * 4))
        self.harness.sync()
        self.assertEqual(
            self.harness.merge_calls,
            [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
        )
        merged_obs = copy.deepcopy(open_obs)
        merged_obs.update(state="MERGED", mergeCommit={"oid": self.SHA2}, mergeStateStatus="UNKNOWN",
                          mergedAt="2026-12-26T17:45:00Z")
        for run in full_runs:
            if run["conclusion"] == "success":
                self.harness.queue_api(*self.harness.attempt_jobs(merged_obs, run))
        self.harness.queue_view(self.PR, *([copy.deepcopy(merged_obs)] * 2))
        self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(full_runs)}] * 2))
        self.harness.sync()
        card = self.harness.read_task(self.TASK)
        self.assertEqual(card["status"], "acceptance")
        self.assertEqual(card["ci_status"], "success")
        self.assertEqual(card["merge_sha"], self.SHA2)

    def _merged_gate_evidence(self, obs, runs):
        """Project the two first-step runner headers and attempt jobs, without log bodies."""
        replies = {}
        for run, gate, job_id in zip(runs, ("Change scope", "candidate"), (3001, 3002)):
            rid, attempt = run["id"], run["run_attempt"]
            run["pull_requests"] = []
            obs["statusCheckRollup"].append({
                "__typename": "CheckRun", "name": gate, "workflowName": run["name"],
                "status": "COMPLETED", "conclusion": "SUCCESS",
                "startedAt": run.get("run_started_at", run["created_at"]), "completedAt": "2026-12-26T17:11:00Z",
                "detailsUrl": f"{run['html_url']}/job/{job_id}",
            })
            prefix = f"repos/{self.REPO}/actions"
            path, payload = self.harness.attempt_jobs(obs, run)
            replies[path] = payload
            lines = [
                "##[group]Run if ...", "env:", "  EVENT_NAME: pull_request",
                "  EVENT_ACTION: ready_for_review", "  BASE_REF: dev", "  PR_DRAFT: false",
                f"  PR_NUMBER: {self.PR}", f"  PR_HEAD_SHA: {self.SHA1}", f"  PR_HEAD_REF: {self.BRANCH}",
                f"  PR_HEAD_REPO: {self.REPO}", f"  REPO: {self.REPO}", f"  RUN_ID: {rid}",
                "  PR_UPDATED_AT: 2026-12-26T17:09:58Z", f"  GITHUB_SHA: {'a' * 40}",
                f"  RUN_ATTEMPT: {attempt}", f"  CURRENT_WORKFLOW_PATH: {run['path']}", "##[endgroup]",
                f"Same-SHA approval verified for PR #{self.PR} head {self.SHA1}: running full CI.",
            ]
            header = "".join(f"2026-12-26T17:10:00.0000000Z {line}\n" for line in lines)
            replies[f"{prefix}/jobs/{job_id}/logs"] = subprocess.CompletedProcess([], 0, header, "")
        return replies

    def _assert_merged_receipt(self, obs, runs, replies, *, accepted: bool) -> None:
        h = self.harness
        start = len(h.read_logs())
        obs.update(state="MERGED", mergeCommit={"oid": self.SHA2}, mergeStateStatus="UNKNOWN",
                   mergedAt="2026-12-26T17:45:00Z")
        h.queue_view(self.PR, *([obs] * 3))
        h.queue_actions_runs(self.SHA1, *([{"workflow_runs": runs}] * 3))
        for path, payload in replies.items():
            h.queue_api(path, payload, payload)
        h.sync()
        self.assertIsNone(github_bus.load_bus_state(h.config)["last_error"])
        card = h.read_task(self.TASK)
        receipts = [
            row["merge_sha"] for row in h.read_logs()[start:]
            if row.get("type") == "candidate_reconciled" and row.get("merge_sha")
        ]
        self.assertEqual(
            (card["status"], card["ci_status"], card.get("merge_sha"), receipts),
            ("acceptance", "success", self.SHA2, [self.SHA2]) if accepted else ("integrating", "running", None, []),
        )
        self.assertFalse(h.ready_calls or h.rerun_calls or h.cancel_calls or h.merge_calls)

    def test_merged_pr_excludes_runs_seen_before_approval_even_without_a_matching_trigger(self) -> None:
        h = self.harness
        for generation in (None, "gen-0", "gen-1"):
            with self.subTest(trigger_generation=generation):
                self._reset_harness()
                h.write_tasks([self._task(required_acceptance=["same_sha_independent_review_ci_dev_merge"])])
                pending, running = self._full_ci(self.SHA1, include_cancelled_drafts=False)
                for run in running:
                    run.update(status="in_progress", conclusion=None)
                for check in pending["statusCheckRollup"]:
                    check.update(status="IN_PROGRESS", conclusion=None, completedAt=None)
                # Already ready. Approval while these same runs are in progress
                # does not require a draft transition or create a trigger.
                h.queue_view(self.PR, *([pending] * 7))
                h.queue_actions_runs(self.SHA1, *([{"workflow_runs": running}] * 7))
                h.sync()
                self.assertIsNone(github_bus.load_bus_state(h.config)["last_error"])
                self.assertEqual(h.read_task(self.TASK)["status"], "review")
                h.queue_reviews(self.PR, [{
                    "id": 7, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
                }])
                h.queue_api(f"repos/{self.REPO}/actions/runs/9202/pending_deployments", [], [])
                h.sync()
                self.assertEqual(h.read_task(self.TASK)["reviewed_sha"], self.SHA1)
                state = github_bus.load_bus_state(h.config)
                self.assertIsNone(state["last_error"])
                entry = state["tasks"][self.TASK]
                self.assertEqual(entry["pre_approval_run_ids"][f"{self.PR}:{self.SHA1}"], [9201, 9202])
                self.assertNotIn("full_ci_trigger", entry)
                if generation:
                    entry["full_ci_trigger"] = {
                        "pr": self.PR, "head_sha": self.SHA1, "candidate_generation": generation,
                        "pre_existing_run_ids": [9101, 9102],
                    }
                    github_bus.save_bus_state(h.config, state)
                obs, runs = self._full_ci(self.SHA1, include_cancelled_drafts=False)
                self._assert_merged_receipt(obs, runs, self._merged_gate_evidence(obs, runs), accepted=False)

    def test_merged_pr_accepts_fresh_runs_for_this_pr_and_head(self) -> None:
        h = self.harness
        h.write_tasks([self._task(status="integrating", reviewed_sha=self.SHA1,
                                  required_acceptance=["same_sha_independent_review_ci_dev_merge"])])
        state = github_bus.default_bus_state()
        state["tasks"][self.TASK] = {"pre_approval_run_ids": {
            f"{self.PR}:{self.SHA1}": [9101, 9102],
            f"{self.PR}:{self.SHA2}": [9201],
            f"{self.PR + 1}:{self.SHA1}": [9202],
        }}
        github_bus.save_bus_state(h.config, state)
        obs, runs = self._full_ci(self.SHA1, include_cancelled_drafts=False)
        self._assert_merged_receipt(obs, runs, self._merged_gate_evidence(obs, runs), accepted=True)

    def _approved_receipt_task(self, *, approved_at: str | None = "2026-12-26T17:09:00Z", **overrides: Any) -> dict[str, Any]:
        task = self._task(
            status="integrating",
            reviewed_sha=self.SHA1,
            required_acceptance=["same_sha_independent_review_ci_dev_merge"],
        )
        if approved_at is None:
            task["worker_outcomes"] = {}
        else:
            task["worker_outcomes"] = {
                "approve-1": {
                    "command": "approve",
                    "outcome": "advanced",
                    "agent": "Codex",
                    "role": "reviewer",
                    "candidate_sha": self.SHA1,
                    "candidate_generation": "gen-1",
                    "at": approved_at,
                }
            }
        task.update(overrides)
        return task

    def _drop_run_pr_links_and_gate_replies(
        self, obs: dict[str, Any], runs: list[dict[str, Any]],
    ) -> dict[str, Any]:
        full_runs = [run for run in runs if run["id"] in (9201, 9202)]
        for run in runs:
            run["pull_requests"] = []
        return self._merged_gate_evidence(obs, full_runs)

    def test_merged_pr_own_post_approval_ci_without_trigger_with_listed_drafts_and_peers(self) -> None:
        h = self.harness
        cases = (
            ("s1_single_listed_drafts", None, "2026-12-26T17:09:00Z", "2026-12-26T17:10:00Z", True),
            ("m1_peer_in_progress", "in_progress", "2026-12-26T17:09:00Z", "2026-12-26T17:10:00Z", True),
            ("m2_peer_blocked", "blocked", "2026-12-26T17:09:00Z", "2026-12-26T17:10:00Z", True),
            ("missing_approval_receipt", None, None, "2026-12-26T17:10:00Z", False),
            ("empty_approval_timestamp", None, "", "2026-12-26T17:10:00Z", False),
            ("run_not_after_approval", None, "2026-12-26T17:09:00Z", "2026-12-26T17:09:00Z", False),
        )
        for label, peer_status, approved_at, ci_created_at, accepted in cases:
            with self.subTest(case=label):
                self._reset_harness()
                own = self._approved_receipt_task(approved_at=approved_at)
                tasks = [own]
                if peer_status is not None:
                    tasks.append(self._task(
                        id="PEER-TASK",
                        title="PEER-TASK",
                        owner="Claude",
                        reviewer="Codex",
                        status=peer_status,
                        reviewed_sha=None,
                        candidate_generation="gen-peer",
                        candidate_review_handoff={
                            "owner": "Claude",
                            "reviewer": "Codex",
                            "candidate_sha": self.SHA1,
                            "candidate_branch": self.BRANCH,
                            "candidate_generation": "gen-peer",
                        },
                    ))
                h.write_tasks(tasks)
                state = github_bus.default_bus_state()
                state["tasks"][self.TASK] = {
                    "pre_approval_run_ids": {f"{self.PR}:{self.SHA1}": [9101, 9102]},
                }
                github_bus.save_bus_state(h.config, state)
                obs, runs = self._full_ci(self.SHA1, include_cancelled_drafts=True)
                for run in runs:
                    if run["id"] == 9201:
                        run["created_at"] = ci_created_at
                replies = self._drop_run_pr_links_and_gate_replies(obs, runs)
                obs.update(
                    state="MERGED",
                    mergeCommit={"oid": self.SHA2},
                    mergeStateStatus="UNKNOWN",
                    mergedAt="2026-12-26T17:45:00Z",
                )
                h.queue_view(self.PR, *([copy.deepcopy(obs)] * 6))
                h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(runs)}] * 6))
                for path, payload in replies.items():
                    h.queue_api(path, *([copy.deepcopy(payload)] * 6))
                h.sync()
                self.assertIsNone(github_bus.load_bus_state(h.config)["last_error"])
                card = h.read_task(self.TASK)
                self.assertEqual(
                    (card["status"], card["ci_status"], card.get("merge_sha")),
                    ("acceptance", "success", self.SHA2) if accepted else ("integrating", "running", None),
                )
                if peer_status is not None:
                    peer = h.read_task("PEER-TASK")
                    self.assertEqual(peer["status"], peer_status)
                    self.assertNotIn("merge_sha", peer)
                self.assertFalse(h.ready_calls or h.rerun_calls or h.cancel_calls or h.merge_calls)

    def test_merged_pr_own_post_approval_ci_survives_ready_timeout_and_abort(self) -> None:
        h = self.harness
        cases = (
            ("s3_timeout", github_bus.GitHubBusOffline("GitHub CLI timed out after 8s while running: gh pr ready")),
            ("s3_killed", KeyboardInterrupt()),
        )
        for label, exc in cases:
            with self.subTest(case=label):
                self._reset_harness()
                acc = {"required_acceptance": ["same_sha_independent_review_ci_dev_merge"]}
                h.write_tasks([self._task(**acc)])
                draft_obs, draft_runs = self._draft_fast_ci(self.SHA1, is_draft=True)

                def queue(obs_item: dict[str, Any], run_items: list[dict[str, Any]], count: int = 5) -> None:
                    h.view_scripts.clear()
                    h.actions_scripts.clear()
                    h.queue_view(self.PR, *([copy.deepcopy(obs_item)] * count))
                    h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(run_items)}] * count))

                # Round 1: observe draft runs before approval.
                queue(draft_obs, draft_runs)
                h.sync()
                entry = github_bus.load_bus_state(h.config)["tasks"][self.TASK]
                self.assertEqual(entry["pre_approval_run_ids"][f"{self.PR}:{self.SHA1}"], [9101, 9102])

                # Round 2: approve task, then `gh pr ready` times out or supervisor is killed before saving.
                h.write_tasks([self._approved_receipt_task()])
                real_run_gh = github_bus.run_gh
                ready_seen: list[list[str]] = []

                def failing_ready(args: list[str], *a: Any, **kw: Any) -> Any:
                    if args[:2] == ["pr", "ready"]:
                        ready_seen.append(args)
                        raise exc
                    return real_run_gh(args, *a, **kw)

                queue(draft_obs, draft_runs)
                with mock.patch.object(github_bus, "run_gh", side_effect=failing_ready):
                    if isinstance(exc, KeyboardInterrupt):
                        with self.assertRaises(KeyboardInterrupt):
                            h.sync()
                    else:
                        h.sync()
                self.assertEqual(len(ready_seen), 1)
                state = github_bus.load_bus_state(h.config)
                self.assertIsNone(state["tasks"][self.TASK].get("full_ci_trigger"))
                if label == "s3_timeout":
                    self.assertIsNotNone(state.get("offline_until"))
                    self.assertIsNotNone(state["tasks"][self.TASK].get("full_ci_attested"))
                    state["offline_until"] = None
                    github_bus.save_bus_state(h.config, state)

                # Round 3: PR is already ready with full CI passing; bus requests auto-merge without trigger.
                full_obs, full_runs = self._full_ci(self.SHA1, include_cancelled_drafts=False)
                combined_obs = copy.deepcopy(full_obs)
                combined_obs["statusCheckRollup"] = (
                    copy.deepcopy(draft_obs["statusCheckRollup"]) + combined_obs["statusCheckRollup"]
                )
                combined_runs = copy.deepcopy(draft_runs) + copy.deepcopy(full_runs)
                h.merge_calls.clear()
                queue(combined_obs, combined_runs)
                h.sync()
                self.assertEqual(h.read_task(self.TASK)["ci_status"], "success")
                self.assertEqual(len(h.merge_calls), 1)
                self.assertIsNone(github_bus.load_bus_state(h.config)["tasks"][self.TASK].get("full_ci_trigger"))

                # Round 4: PR is merged with draft runs still listed and PR links dropped.
                merged_obs = copy.deepcopy(combined_obs)
                merged_obs.update(
                    state="MERGED",
                    mergeCommit={"oid": self.SHA2},
                    mergeStateStatus="UNKNOWN",
                    mergedAt="2026-12-26T17:45:00Z",
                )
                merged_runs = copy.deepcopy(combined_runs)
                replies = self._drop_run_pr_links_and_gate_replies(merged_obs, merged_runs)
                h.api_scripts.clear()
                h.merge_calls.clear()
                h.ready_calls.clear()
                queue(merged_obs, merged_runs, count=4)
                for path, payload in replies.items():
                    h.queue_api(path, *([copy.deepcopy(payload)] * 4))
                h.sync()
                self.assertIsNone(github_bus.load_bus_state(h.config)["last_error"])
                card = h.read_task(self.TASK)
                self.assertEqual(
                    (card["status"], card["ci_status"], card.get("merge_sha")),
                    ("acceptance", "success", self.SHA2),
                )
                self.assertFalse(h.ready_calls or h.rerun_calls or h.cancel_calls or h.merge_calls)

    def _approved_merged_inputs(self, *, linked=(), ci_attempt=1):
        self._reset_harness()
        self.harness.write_tasks([self._task(
            status="integrating", reviewed_sha=self.SHA1, required_acceptance=["same_sha_independent_review_ci_dev_merge"],
        )])
        obs, runs = self._full_ci(self.SHA1, include_cancelled_drafts=False)
        runs[0]["run_attempt"] = ci_attempt
        replies = self._merged_gate_evidence(obs, runs)
        for index in linked:
            runs[index]["pull_requests"] = [{
                "number": self.PR, "head": {"sha": self.SHA1, "ref": self.BRANCH}, "base": {"ref": "dev"},
            }]
        return obs, runs, replies

    def test_merged_pr_rejects_conflicting_snapshots_of_a_required_job_or_used_gate(self) -> None:
        # The attempt lists are already fixed. Only the PR rollup contains a
        # second claim on this job, possibly hidden by time or name selection.
        early = "2026-12-26T17:09:59Z"
        conflicts = (
            ((), "Commit trailers", {"completedAt": "2026-12-26T17:55:00Z"}),
            ((0,), "Runtime mirror guard", {"startedAt": early, "conclusion": "FAILURE"}),
            ((1,), "Smoke acceptance", {"name": "Smoke acceptance (draft fast check)"}),
            ((0, 1), "ci-integ", {"workflowName": "Other workflow"}),
            ((0, 1), "Commit trailers", {"startedAt": early}),
            ((0,), "ci-integ", {"name": "ci-integ (draft checkpoint)"}),
            ((), "ci-integ", {"completedAt": None}),
            ((1,), "Commit trailers", {"__typename": "StatusContext"}),
            ((0, 1), "Smoke acceptance", {"state": "FAILURE"}),
            ((0,), "Change scope", {"completedAt": "2026-12-26T17:11:01Z"}),
            ((1,), "candidate", {"startedAt": early, "conclusion": "FAILURE"}),
            ((), "Change scope", {"name": "other job"}),
            ((), "candidate", {"workflowName": "CI"}),
            ((), "candidate", {"startedAt": early, "status": "IN_PROGRESS", "conclusion": None}),
            ((1,), "Change scope", {"startedAt": early, "conclusion": "SKIPPED"}),
        )
        for (linked, name, change), first in itertools.product(conflicts, (True, False)):
            with self.subTest(linked=linked, name=name, change=change, first=first):
                obs, runs, replies = self._approved_merged_inputs(linked=linked)
                rows = obs["statusCheckRollup"]
                row = next(check for check in rows if check["name"] == name)
                rows.insert(0 if first else len(rows), dict(row, **change))
                self._assert_merged_receipt(obs, runs, replies, accepted=False)

    def test_merged_pr_rejects_a_second_owner_of_the_same_rollup_job_id(self) -> None:
        api = f"https://api.github.com/repos/{self.REPO}"
        aliases = (
            "https://github.com/other/repo/actions/runs/9201/job/",
            f"https://github.com/{self.REPO}/actions/runs/9202/job/",
            f"{api}/actions/jobs/",
            f"{api}/check-runs/",
        )
        for name, prefix, first in itertools.product(("Commit trailers", "Change scope"), aliases, (True, False)):
            with self.subTest(name=name, prefix=prefix, first=first):
                obs, runs, replies = self._approved_merged_inputs()
                rows = obs["statusCheckRollup"]
                row = next(check for check in rows if check["name"] == name)
                url = prefix + row["detailsUrl"].rsplit("/", 1)[1]
                rows.insert(0 if first else len(rows), dict(row, detailsUrl=url, name="other job"))
                self._assert_merged_receipt(obs, runs, replies, accepted=False)

    def test_merged_pr_foreign_branch_cannot_claim_a_selected_job_id(self) -> None:
        for name, collision in itertools.product(("ci-integ", "candidate"), (True, False)):
            with self.subTest(name=name, collision=collision):
                obs, runs, replies = self._approved_merged_inputs(linked=(1,))
                url = f"https://github.com/{self.REPO}/actions/runs/9302"
                runs.append(dict(runs[1], id=9302, head_branch="another-branch", html_url=url,
                                 pull_requests=[{"number": self.PR + 1}]))
                rows = obs["statusCheckRollup"]
                row = next(check for check in rows if check["name"] == name)
                job_id = row["detailsUrl"].rsplit("/", 1)[1] if collision else "9303"
                rows.append(dict(row, detailsUrl=f"{url}/job/{job_id}"))
                self._assert_merged_receipt(obs, runs, replies, accepted=not collision)

    def test_merged_pr_accepts_consistent_snapshots_and_distinct_jobs_on_retry(self) -> None:
        for linked, first in itertools.product(((), (0,), (1,), (0, 1)), (True, False)):
            with self.subTest(linked=linked, first=first):
                obs, runs, replies = self._approved_merged_inputs(linked=linked, ci_attempt=2)
                rows = obs["statusCheckRollup"]
                # A failed job in the previous attempt has the same name and
                # run, but its job ID is distinct from the successful retry.
                runs[0]["created_at"] = "2026-12-26T17:09:58Z"
                runs[0]["run_started_at"] = "2026-12-26T17:10:00Z"
                previous = dict(rows[0], detailsUrl=f"{runs[0]['html_url']}/job/1001", conclusion="FAILURE",
                                startedAt="2026-12-26T17:09:58Z", completedAt="2026-12-26T17:09:59Z")
                duplicates = [dict(row) for row in rows]
                duplicates[0]["startedAt"] = "2026-12-26T17:10:00.000+00:00"
                if len(linked) == 2:
                    # Neither gate supplies evidence when both PR links survive.
                    duplicates[-1]["completedAt"] = "2026-12-26T17:11:01Z"
                extra = [previous, *duplicates]
                obs["statusCheckRollup"] = extra + rows if first else rows + extra
                self._assert_merged_receipt(obs, runs, replies, accepted=True)

    def test_merged_pr_run_identity_must_agree_with_its_links_and_candidate(self) -> None:
        api = f"https://api.github.com/repos/{self.REPO}"
        conflicts = {
            "head_commit": {"id": self.SHA2},
            "head_repository": {"full_name": "other/repo"},
            "url": f"{api}/actions/runs/9202",
            "workflow_url": f"{api}/actions/workflows/102",
            "jobs_url": f"{api}/actions/runs/9201/attempts/2/jobs",
            "previous_attempt_url": f"{api}/actions/runs/9201/attempts/1",
        }
        for linked, field in itertools.product(((), (0,), (0, 1)), conflicts):
            with self.subTest(linked=linked, run_field=field):
                obs, runs, replies = self._approved_merged_inputs(linked=linked)
                runs[0][field] = conflicts[field]
                self._assert_merged_receipt(obs, runs, replies, accepted=False)

        for linked in ((0,), (0, 1)):
            for field, value in (
                ("url", f"{api}/pulls/{self.PR + 1}"),
                ("html_url", self.pr_url.replace(self.REPO, "other/repo")),
                ("head", {"repo": {"url": "https://api.github.com/repos/other/repo"}}),
                ("base", {"repo": {"id": 456}}),
            ):
                with self.subTest(linked=linked, pr_field=field):
                    obs, runs, replies = self._approved_merged_inputs(linked=linked)
                    runs[0]["repository"] = {"id": 123}
                    runs[0]["pull_requests"][0][field] = value
                    self._assert_merged_receipt(obs, runs, replies, accepted=False)

    def test_merged_pr_run_identities_must_agree_across_workflows(self) -> None:
        for field, left, right in (
            ("workflow_id", 101, 101),
            ("repository", {"id": 111}, {"id": 222}),
            ("head_commit", {"tree_id": "a" * 40}, {"tree_id": "b" * 40}),
            ("node_id", "same-run", "same-run"),
            ("check_suite_id", 999, 999),
            ("check_suite_node_id", "same-suite", "same-suite"),
        ):
            with self.subTest(run_field=field):
                obs, runs, replies = self._approved_merged_inputs(linked=(0,))
                runs[0][field], runs[1][field] = left, right
                self._assert_merged_receipt(obs, runs, replies, accepted=False)

        for field, left, right in (
            ("id", 555, 556),
            ("node_id", "pr-one", "pr-two"),
            ("base", {"sha": "a" * 40}, {"sha": "b" * 40}),
            ("head", {"repo": {"owner": {"id": 77}}}, {"repo": {"owner": {"id": 78}}}),
        ):
            with self.subTest(pr_field=field):
                obs, runs, replies = self._approved_merged_inputs(linked=(0, 1))
                for run, value in zip(runs, (left, right)):
                    run["pull_requests"][0][field] = value
                self._assert_merged_receipt(obs, runs, replies, accepted=False)

    def test_merged_pr_run_identity_accepts_consistent_optional_fields_on_sibling_retry(self) -> None:
        api = f"https://api.github.com/repos/{self.REPO}"
        for linked in ((), (0,), (1,), (0, 1)):
            with self.subTest(linked=linked):
                obs, runs, replies = self._approved_merged_inputs(linked=linked, ci_attempt=2)
                for run in runs:
                    url = f"{api}/actions/runs/{run['id']}"
                    run.update(
                        url=url, jobs_url=f"{url}/attempts/{run['run_attempt']}/jobs",
                        workflow_url=f"{api}/actions/workflows/{run['workflow_id']}",
                        head_commit={"id": self.SHA1, "tree_id": "c" * 40}, repository={"id": 77},
                    )
                    for pr in run["pull_requests"]:
                        pr.update(url=f"{api}/pulls/{self.PR}", html_url=self.pr_url, id=555)
                        pr["head"]["repo"] = {"url": api, "id": 77}
                runs[0]["previous_attempt_url"] = f"{api}/actions/runs/9201/attempts/1"
                for job in self._merged_jobs_by_name(replies).values():
                    job.update(
                        url=f"{api}/actions/jobs/{job['id']}", node_id=f"job-{job['id']}",
                        check_run_url=f"{api}/check-runs/{job['id']}",
                        run_url=f"{api}/actions/runs/{job['run_id']}",
                    )
                self._assert_merged_receipt(obs, runs, replies, accepted=True)

    @staticmethod
    def _merged_jobs_by_name(replies):
        return {
            job["name"]: job for path, pages in replies.items() if "/runs/" in path
            for job in pages[0]["jobs"]
        }

    def test_merged_pr_job_identity_includes_api_links_for_required_jobs_and_used_gates(self) -> None:
        api = f"https://api.github.com/repos/{self.REPO}"
        conflicts = {
            "url": f"{api}/actions/jobs/2002",
            "run_url": f"{api}/actions/runs/9202",
            "check_run_url": f"{api}/check-runs/2002",
        }
        for linked in ((), (0,), (0, 1)):
            # The CI gate is used even when only its sibling has lost its PR link.
            names = ("Commit trailers",) if len(linked) == 2 else ("Commit trailers", "Change scope")
            for name, field in itertools.product(names, conflicts):
                with self.subTest(linked=linked, job=name, field=field):
                    obs, runs, replies = self._approved_merged_inputs(linked=linked)
                    self._merged_jobs_by_name(replies)[name][field] = conflicts[field]
                    self._assert_merged_receipt(obs, runs, replies, accepted=False)

        for name, field, value in (
            ("Runtime mirror guard", "url", "https://api.github.com/repos/other/repo/actions/jobs/2002"),
            ("Smoke acceptance", "run_url", f"{api}/actions/runs/9201/attempts/2"),
            ("ci-integ", "check_run_url", f"{api}/actions/jobs/2004"),
            ("candidate", "run_url", f"{api}/actions/runs/9201"),
            ("candidate", "url", 3002),
            ("ci-integ", "node_id", ""),
        ):
            with self.subTest(job=name, field=field):
                obs, runs, replies = self._approved_merged_inputs(linked=(1,))
                self._merged_jobs_by_name(replies)[name][field] = value
                self._assert_merged_receipt(obs, runs, replies, accepted=False)

    def test_merged_pr_job_identity_rejects_a_reused_job_node_with_distinct_job_ids(self) -> None:
        for other in ("Runtime mirror guard", "ci-integ", "Change scope", "candidate"):
            with self.subTest(other=other):
                obs, runs, replies = self._approved_merged_inputs()
                jobs = self._merged_jobs_by_name(replies)
                jobs["Commit trailers"]["node_id"] = jobs[other]["node_id"] = "same-job"
                self._assert_merged_receipt(obs, runs, replies, accepted=False)

    def test_merged_pr_rejects_ambiguous_pr_and_check_identities(self) -> None:
        for linked in ((0,), (0, 1)):
            with self.subTest(linked=linked):
                obs, runs, replies = self._approved_merged_inputs(linked=linked)
                runs[0]["pull_requests"].append({"number": self.PR + 1, "id": 555})
                if len(linked) == 2:
                    runs[1]["pull_requests"][0]["id"] = 555
                self._assert_merged_receipt(obs, runs, replies, accepted=False)
        for name in ("Commit trailers", "candidate"):
            with self.subTest(check=name):
                obs, runs, replies = self._approved_merged_inputs()
                row = next(c for c in obs["statusCheckRollup"] if c["name"] == name)
                row["state"] = "FAILURE"  # StatusContext field on an otherwise successful CheckRun.
                self._assert_merged_receipt(obs, runs, replies, accepted=False)

    def test_merged_pr_job_identity_cannot_also_belong_to_an_unused_sibling_job(self) -> None:
        # Both PR links survive. A gate is not needed as evidence, but its
        # job identity cannot simultaneously belong to a required check.
        for field, required in itertools.product(("id", "node_id"), ("Commit trailers", "ci-integ")):
            with self.subTest(field=field, required=required):
                obs, runs, replies = self._approved_merged_inputs(linked=(0, 1))
                jobs = self._merged_jobs_by_name(replies)
                unused = jobs["candidate" if required == "Commit trailers" else "Change scope"]
                if field == "id":
                    unused["id"] = jobs[required]["id"]
                    unused["html_url"] = unused["html_url"].rsplit("/", 1)[0] + f"/{unused['id']}"
                else:
                    unused["node_id"] = jobs[required]["node_id"] = "same-job"
                self._assert_merged_receipt(obs, runs, replies, accepted=False)

    def test_merged_pr_mixed_links_require_each_job_from_the_correct_attempt(self) -> None:
        prefix = f"repos/{self.REPO}/actions"
        for linked in ((0,), (1,), (0, 1)):
            with self.subTest(linked=linked, valid=True):
                obs, runs, replies = self._approved_merged_inputs(linked=linked)
                self._assert_merged_receipt(obs, runs, replies, accepted=True)
        problems = ("foreign repo", "shared job", "run only", "swapped jobs", "wrong attempt", "missing job")
        for linked, problem in itertools.product(((0,), (0, 1)), problems):
            with self.subTest(linked=linked, problem=problem):
                obs, runs, replies = self._approved_merged_inputs(linked=linked)
                trailers, mirror = obs["statusCheckRollup"][:2]
                jobs = replies[f"{prefix}/runs/9201/attempts/1/jobs?per_page=100"][0]
                if problem == "foreign repo":
                    trailers["detailsUrl"] = trailers["detailsUrl"].replace(self.REPO, "other/repo")
                elif problem == "shared job":
                    trailers["detailsUrl"] = mirror["detailsUrl"]
                elif problem == "run only":
                    trailers["detailsUrl"] = runs[0]["html_url"]
                elif problem == "swapped jobs":
                    trailers["detailsUrl"], mirror["detailsUrl"] = mirror["detailsUrl"], trailers["detailsUrl"]
                elif problem == "wrong attempt":
                    jobs["jobs"][0]["run_attempt"] = 2
                else:
                    jobs["jobs"].pop(0)
                    jobs["total_count"] -= 1
                self._assert_merged_receipt(obs, runs, replies, accepted=False)
                message = self.harness.read_task(self.TASK)["next"]
                self.assertIn("Commit trailers (.github/workflows/ci.yml)", message)
                self.assertNotIn("Smoke acceptance", message)

        # Even consistent URLs cannot bind one repository job ID to two runs.
        obs, runs, replies = self._approved_merged_inputs(linked=(1,))
        job = replies[f"{prefix}/runs/9202/attempts/1/jobs?per_page=100"][0]["jobs"][0]
        job.update(id=2001, html_url=f"{runs[1]['html_url']}/job/2001")
        obs["statusCheckRollup"][3]["detailsUrl"] = job["html_url"]
        self._assert_merged_receipt(obs, runs, replies, accepted=False)

    def test_merged_pr_checks_run_job_and_rollup_times_before_merge(self) -> None:
        late = "2026-12-26T17:49:00Z"
        for problem in ("both late", "job late", "rollup late", "gate late", "reversed", "before attempt",
                        "after run", "inconsistent", "created after completion", "late retry"):
            with self.subTest(problem=problem):
                retry = problem == "late retry"
                obs, runs, replies = self._approved_merged_inputs(linked=(0,) if retry else (), ci_attempt=2 if retry else 1)
                jobs = next(response[0]["jobs"] for path, response in replies.items() if "/runs/9201/" in path)
                job, check = jobs[0], obs["statusCheckRollup"][0]
                if problem in ("both late", "job late"):
                    job["completed_at"] = late
                if problem in ("both late", "rollup late"):
                    check["completedAt"] = late
                if problem == "gate late":
                    jobs[-1]["completed_at"] = late
                if problem == "reversed":
                    job["started_at"] = check["startedAt"] = "2026-12-26T17:39:01Z"
                if problem == "before attempt":
                    runs[0]["run_started_at"] = "2026-12-26T17:20:00Z"
                if problem == "after run":
                    job["completed_at"] = check["completedAt"] = "2026-12-26T17:41:00Z"
                if problem == "inconsistent":
                    job["completed_at"] = "2026-12-26T17:38:00Z"
                if problem == "created after completion":
                    job["created_at"] = late
                if retry:
                    runs[0].update(run_started_at="2026-12-26T17:47:00Z", updated_at=late)
                self._assert_merged_receipt(obs, runs, replies, accepted=False)

    def test_merged_pr_gates_must_identify_one_ready_event_even_on_retry(self) -> None:
        for linked in ((), (0,), (1,)):
            for field in ("unchanged", "PR_UPDATED_AT", "GITHUB_SHA", "both"):
                with self.subTest(linked=linked, field=field):
                    obs, runs, replies = self._approved_merged_inputs(linked=linked, ci_attempt=2)
                    log = replies[f"repos/{self.REPO}/actions/jobs/3001/logs"]
                    if field in ("both", "PR_UPDATED_AT"):
                        log.stdout = log.stdout.replace("17:09:58Z", "17:09:01Z")
                    if field in ("both", "GITHUB_SHA"):
                        log.stdout = log.stdout.replace("GITHUB_SHA: " + "a" * 40, "GITHUB_SHA: " + "b" * 40)
                    self._assert_merged_receipt(obs, runs, replies, accepted=field == "unchanged")

    def test_merged_dev_pr_recovers_explicit_run_association_once_after_restart(self) -> None:
        # #4898 had successful draft checks. In #4924 the cancelled draft
        # aggregate never acquired its final name. Both lost pull_requests
        # on the same four run records after merge.
        for cancelled in (False, True):
            with self.subTest(cancelled_draft=cancelled):
                h = self.harness
                h.view_scripts.clear()
                h.actions_scripts.clear()
                h.api_scripts.clear()
                h.bus_state_path.unlink(missing_ok=True)
                h.merge_calls.clear()
                h.write_tasks([self._task(status="integrating", reviewed_sha=self.SHA1,
                                          required_acceptance=["same_sha_independent_review_ci_dev_merge"])])
                draft, earlier = self._draft_fast_ci(self.SHA1)
                if cancelled:
                    earlier[1]["conclusion"] = "cancelled"
                    draft["statusCheckRollup"][-1].update(name="unresolved job expression", conclusion="CANCELLED")
                obs, full = self._full_ci(self.SHA1, include_cancelled_drafts=False)
                obs["statusCheckRollup"] += draft["statusCheckRollup"]
                runs = earlier + full
                state = github_bus.default_bus_state()
                state["tasks"][self.TASK] = {"full_ci_trigger": {
                    "pr": self.PR, "head_sha": self.SHA1, "candidate_generation": "gen-1",
                    "pre_existing_run_ids": [9101, 9102],
                }}
                github_bus.save_bus_state(h.config, state)
                h.queue_view(self.PR, *([obs] * 4))
                h.queue_actions_runs(self.SHA1, *([{"workflow_runs": runs}] * 4))
                h.sync()
                self.assertEqual(h.read_task(self.TASK)["ci_status"], "success")
                self.assertEqual(len(h.merge_calls), 1)

                obs.update(state="MERGED", mergeCommit={"oid": self.SHA2}, mergeStateStatus="UNKNOWN",
                           mergedAt="2026-12-26T17:45:00Z")
                for run in earlier:
                    run["pull_requests"] = []
                replies = self._merged_gate_evidence(obs, full)
                raw = {**obs, "workflowRuns": runs}
                checks, latest = github_bus.latest_workflow_checks(raw)
                self.assertEqual(
                    {github_bus.action_run_id(c) for c in checks if c["name"] in github_bus.MANDATORY_SUCCESS_CHECK_NAMES},
                    {9201, 9202},
                )
                self.assertEqual(github_bus._missing_mandatory_dev_checks(raw, checks, {r["id"]: r for r in latest}),
                                 ["Commit trailers", "Runtime mirror guard", "Smoke acceptance", "ci-integ"])
                self.assertEqual(github_bus.candidate_ci_status(raw, require_dev_checks=True)[0], "running")
                for path, payload in replies.items():
                    h.queue_api(path, payload)
                h.queue_view(self.PR, *([obs] * 3))
                h.queue_actions_runs(self.SHA1, *([{"workflow_runs": runs}] * 3))
                start = len(h.read_logs())
                # Each sync loads the persisted board and bus from disk. No
                # in-memory observation survives the first or later rounds.
                for _ in range(3):
                    h.sync()
                    card = h.read_task(self.TASK)
                    self.assertEqual((card["status"], card["ci_status"], card.get("merge_sha")),
                                     ("acceptance", "success", self.SHA2))
                    self.assertEqual(card["ci_sha"], self.SHA1)
                receipts = [row for row in h.read_logs()[start:] if row.get("type") == "candidate_reconciled"]
                self.assertEqual([row["merge_sha"] for row in receipts], [self.SHA2])
                self.assertEqual(len(h.merge_calls), 1)
                self.assertFalse(h.ready_calls or h.rerun_calls or h.cancel_calls)

    def test_merged_pr_requires_each_current_job_and_its_own_approval_gate(self) -> None:
        obs, runs = self._full_ci(self.SHA1, include_cancelled_drafts=False)
        obs.update(state="MERGED", mergedAt="2026-12-26T17:45:00Z", mergeCommit={"oid": self.SHA2})
        replies = self._merged_gate_evidence(obs, runs)
        obs["workflowRuns"] = runs
        prefix = f"repos/{self.REPO}/actions"
        ci_jobs = f"{prefix}/runs/9201/attempts/1/jobs?per_page=100"
        ci_gate = f"{prefix}/jobs/3001/logs"

        def classify(view, responses, excluded=None):
            self.harness.api_scripts.clear()
            for path, payload in responses.items():
                self.harness.queue_api(path, payload)
            return github_bus.candidate_ci_status(
                view, require_dev_checks=True, merged_pr_repo=self.REPO, excluded_run_ids=excluded,
            )[0]

        self.assertEqual(classify(obs, replies), "success")
        self.assertEqual(classify(obs, replies, {9201}), "running")
        self.assertEqual(classify({**obs, "state": "OPEN"}, {}), "running")
        self.assertEqual(classify({**obs, "baseRefName": "main"}, {}), "running")
        self.assertEqual(classify({**obs, "isDraft": True}, {}), "running")
        self.assertEqual(classify({**obs, "mergedAt": None}, {}), "running")
        # A successful retry must stand on its own. A successful job from
        # attempt 1 cannot fill a hole in the attempt 2 jobs list.
        retry, second = copy.deepcopy((obs, replies))
        retry["workflowRuns"][0]["run_attempt"] = 2
        retry_path = ci_jobs.replace("/attempts/1/", "/attempts/2/")
        second[retry_path] = second.pop(ci_jobs)
        self.assertEqual(classify(retry, second), "running")
        for job in second[retry_path][0]["jobs"]:
            job["run_attempt"] = 2
        self.assertEqual(classify(retry, second), "running")
        second[ci_gate].stdout = second[ci_gate].stdout.replace("RUN_ATTEMPT: 1", "RUN_ATTEMPT: 2")
        self.assertEqual(classify(retry, second), "success")
        for name in ("Commit trailers", "Runtime mirror guard", "Smoke acceptance", "ci-integ"):
            for source in ("rollup", "attempt"):
                with self.subTest(missing=name, source=source):
                    view, evidence = copy.deepcopy((obs, replies))
                    if source == "rollup":
                        view["statusCheckRollup"] = [c for c in view["statusCheckRollup"] if c["name"] != name]
                    else:
                        for response in evidence.values():
                            if isinstance(response, list):
                                page = response[0]
                                page["jobs"] = [j for j in page["jobs"] if j["name"] != name]
                                page["total_count"] = len(page["jobs"])
                    self.assertEqual(classify(view, evidence), "running")

        for field, bad in (
            ("run_id", 9101), ("run_attempt", 2), ("run_attempt", True), ("head_sha", self.SHA2),
            ("head_branch", "dev"), ("workflow_name", "unrelated"), ("conclusion", "skipped"),
            ("status", "in_progress"), ("html_url", "https://github.com/foreign/repo/actions/runs/9201/job/2001"),
        ):
            with self.subTest(job_field=field, value=bad):
                evidence = copy.deepcopy(replies)
                evidence[ci_jobs][0]["jobs"][0][field] = bad
                self.assertEqual(classify(obs, evidence), "running")
        for field, bad in (
            ("pull_requests", [{"number": self.PR + 1}]), ("event", "push"), ("event", "workflow_dispatch"),
            ("path", ".github/workflows/other.yml"), ("path", None), ("run_attempt", None),
            ("head_branch", "dev"), ("head_sha", self.SHA2), ("updated_at", "2026-12-26T17:49:00Z"),
        ):
            with self.subTest(run_field=field, value=bad):
                view = copy.deepcopy(obs)
                view["workflowRuns"][0][field] = bad
                self.assertEqual(classify(view, replies), "running")
        for old, new in (
            ("PR_NUMBER: 7001", "PR_NUMBER: 7002"), ("head " + self.SHA1, "head " + self.SHA2),
            ("PR_HEAD_REF: " + self.BRANCH, "PR_HEAD_REF: dev"), ("PR_HEAD_REPO: example/repo", "PR_HEAD_REPO: fork/repo"),
            ("BASE_REF: dev", "BASE_REF: main"), ("RUN_ATTEMPT: 1", "RUN_ATTEMPT: 2"),
            ("PR_UPDATED_AT:", "MISSING_UPDATED_AT:"), ("GITHUB_SHA:", "MISSING_SHA:"),
            ("RUN_ID: 9201", "RUN_ID: 9101"), ("PR_DRAFT: false", "PR_DRAFT: true"),
            ("ready_for_review", "synchronize"), ("ci.yml", "ci-integ.yml"),
            ("Same-SHA approval verified", "Unapproved"),
        ):
            with self.subTest(header=old):
                evidence = copy.deepcopy(replies)
                header = evidence[ci_gate].stdout
                self.assertIn(old, header)
                # A later step printing an apparently valid header is not the gate.
                evidence[ci_gate].stdout = header.replace(old, new) + header
                self.assertEqual(classify(obs, evidence), "running")

        for source in (ci_gate, ci_jobs):
            with self.subTest(unavailable=source):
                self.assertEqual(classify(obs, {**replies, source: github_bus.GitHubBusError("missing")}), "running")
                with self.assertRaises(github_bus.GitHubBusOffline):
                    classify(obs, {**replies, source: github_bus.GitHubBusOffline("offline")})

    def test_dev_pr_number_cannot_override_conflicting_head_or_base(self) -> None:
        obs, runs = self._full_ci(self.SHA1, include_cancelled_drafts=False)
        obs.update(state="MERGED", mergedAt="2026-12-26T17:45:00Z", mergeCommit={"oid": self.SHA2},
                   workflowRuns=runs)
        link = {"number": self.PR, "head": {"sha": self.SHA1, "ref": self.BRANCH}, "base": {"ref": "dev"}}
        for run in runs:
            run["pull_requests"] = [link]
            self.harness.queue_api(*self.harness.attempt_jobs(obs, run))
        self.assertEqual(github_bus.candidate_ci_status(obs, merged_pr_repo=self.REPO)[0], "success")
        # State normalization must agree with the reconciliation write path.
        self.assertEqual(github_bus.candidate_ci_status({**obs, "state": "merged"})[0], "running")
        for side, field, value in (("head", "sha", self.SHA2), ("head", "ref", "other"), ("base", "ref", "main")):
            with self.subTest(side=side, field=field):
                bad = copy.deepcopy(link)
                bad[side][field] = value
                runs[0]["pull_requests"] = [bad]
                # An explicit conflict may not fall back to the gate logs.
                self.assertEqual(github_bus.candidate_ci_status(obs, merged_pr_repo=self.REPO)[0], "running")

    def test_merged_pr_does_not_combine_partial_workflows_or_trust_previous_green(self) -> None:
        obs, runs = self._full_ci(self.SHA1, include_cancelled_drafts=False)
        obs.update(state="MERGED", mergedAt="2026-12-26T17:45:00Z", mergeCommit={"oid": self.SHA2})
        replies = self._merged_gate_evidence(obs, runs)
        # The old CI run still has its link while the newer one lost it.
        # Neither can supply the other's missing required job.
        stale = dict(runs[0], id=9101, pull_requests=[{"number": self.PR}],
                     created_at="2026-12-26T17:01:00Z")
        mixed = copy.deepcopy(obs)
        row = mixed["statusCheckRollup"][0]
        row["detailsUrl"] = row["detailsUrl"].replace("/9201/", "/9101/")
        mixed["workflowRuns"] = [stale, runs[0], dict(runs[1], pull_requests=[{"number": self.PR}])]
        self.assertEqual(github_bus.candidate_ci_status(mixed, merged_pr_repo=self.REPO)[0], "running")

        # Cold read of an already merged, approved PR. A missing attempt log
        # must name the unverified workflow, even if earlier CI was green.
        h = self.harness
        h.write_tasks([self._task(status="integrating", reviewed_sha=self.SHA1, ci_sha=self.SHA1, ci_status="success")])
        h.queue_view(self.PR, *([obs] * 3))
        h.queue_actions_runs(self.SHA1, *([{"workflow_runs": runs}] * 3))
        for path, payload in replies.items():
            if path.endswith("/3002/logs"):
                payload = github_bus.GitHubBusError("expired")
            h.queue_api(path, payload, payload)
        h.sync()
        card = h.read_task(self.TASK)
        self.assertEqual((card["status"], card["ci_status"]), ("integrating", "running"))
        self.assertNotIn("merge_sha", card)
        self.assertIn("ci-integ (.github/workflows/ci-integ.yml)", card["next"])
        self.assertIn("run 9202 requires candidate PR evidence", card["next"])
        self.assertNotIn("Commit trailers", card["next"])
        self.assertFalse(h.ready_calls or h.rerun_calls or h.cancel_calls or h.merge_calls)

    def test_approved_ready_dev_pr_with_synchronize_fast_checks_triggers_full_ci_once(self) -> None:
        sync_obs, sync_runs, sync_meta = self._event_checks_from_real_workflows(
            self.SHA1, event_action="synchronize", is_draft=False,
        )
        self.assertEqual(sync_meta["ci_run_full_ci"], "false")
        self.assertEqual(sync_meta["integ_run_full_ci"], "false")
        full_obs, full_runs, ready_meta = self._event_checks_from_real_workflows(
            self.SHA1, event_action="ready_for_review", is_draft=False,
            reviews=[{
                "id": 7, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
                "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:14:00Z",
            }],
        )
        self.assertEqual(ready_meta["ci_run_full_ci"], "true")
        self.assertEqual(ready_meta["integ_run_full_ci"], "true")
        cycle_calls = [
            ["pr", "ready", str(self.PR), "--undo", "--repo", self.REPO],
            ["pr", "ready", str(self.PR), "--repo", self.REPO],
        ]

        # Subtest 1: empty rollup approved before fast checks appear (exact Codex repro).
        with self.subTest(case="empty_rollup_then_synchronize_fast_checks"):
            self.harness.ready_calls.clear()
            self.harness.merge_calls.clear()
            self.harness.bus_state_path.unlink(missing_ok=True)
            self.harness.write_tasks([self._task()])
            self.harness.queue_reviews(self.PR, [{
                "id": 7, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
            }])
            empty_obs = {**copy.deepcopy(sync_obs), "statusCheckRollup": []}
            # Round 1: 4 empty observations -> integrating / queued / no ready toggle yet.
            self.harness.queue_view(self.PR, *([copy.deepcopy(empty_obs)] * 4))
            self.harness.sync()
            card = self.harness.read_task(self.TASK)
            self.assertEqual((card["status"], card["ci_status"]), ("integrating", "queued"))
            self.assertEqual(self.harness.ready_calls, [])
            self.assertEqual(self.harness.merge_calls, [])

            # Round 2: synchronize fast checks appear -> cycles draft->ready once.
            self.harness.queue_view(self.PR, *([copy.deepcopy(sync_obs)] * 3))
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(sync_runs)}] * 3))
            self.harness.sync()
            self.assertEqual(self.harness.ready_calls, cycle_calls)
            self.assertEqual(self.harness.merge_calls, [])

            # Round 3: still seeing draft checks during propagation lag -> no repeated toggle.
            self.harness.queue_view(self.PR, *([copy.deepcopy(sync_obs)] * 3))
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(sync_runs)}] * 3))
            self.harness.sync()
            self.assertEqual(self.harness.ready_calls, cycle_calls)
            self.assertEqual(self.harness.merge_calls, [])

            # Round 4: ready_for_review full CI passes -> auto-merge.
            self.harness.queue_view(self.PR, *([copy.deepcopy(full_obs)] * 4))
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(full_runs)}] * 4))
            self.harness.sync()
            self.assertEqual(self.harness.ready_calls, cycle_calls)
            self.assertEqual(
                self.harness.merge_calls,
                [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
            )

        # Subtest 2: direct integrating + ready synchronize fast checks.
        with self.subTest(case="direct_integrating_ready_fast_checks"):
            self.harness.ready_calls.clear()
            self.harness.merge_calls.clear()
            self.harness.bus_state_path.unlink(missing_ok=True)
            self.harness.write_tasks([self._task(status="integrating", reviewed_sha=self.SHA1)])
            self.harness.queue_view(self.PR, *([copy.deepcopy(sync_obs)] * 3))
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(sync_runs)}] * 3))
            self.harness.sync()
            self.assertEqual(self.harness.ready_calls, cycle_calls)
            self.assertEqual(self.harness.merge_calls, [])

            self.harness.queue_view(self.PR, *([copy.deepcopy(sync_obs)] * 3))
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(sync_runs)}] * 3))
            self.harness.sync()
            self.assertEqual(self.harness.ready_calls, cycle_calls)
            self.assertEqual(self.harness.merge_calls, [])

            self.harness.queue_view(self.PR, *([copy.deepcopy(full_obs)] * 4))
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(full_runs)}] * 4))
            self.harness.sync()
            self.assertEqual(
                self.harness.merge_calls,
                [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
            )

        # Subtest 3: mixed workflow_dispatch 4-check SUCCESS + synchronize draft PR checks.
        with self.subTest(case="mixed_workflow_dispatch_and_synchronize_fast_checks"):
            dispatch_obs, dispatch_runs = self._full_ci(self.SHA1, include_cancelled_drafts=False)
            for dr in dispatch_runs:
                dr["id"] += 500
                dr["event"] = "workflow_dispatch"
                dr["pull_requests"] = []
                dr["html_url"] = f"https://github.com/{self.REPO}/actions/runs/{dr['id']}"
            for dc in dispatch_obs["statusCheckRollup"]:
                rid = int(dc["detailsUrl"].split("/runs/")[1].split("/")[0]) + 500
                jid = dc["detailsUrl"].split("/job/")[1]
                dc["detailsUrl"] = f"https://github.com/{self.REPO}/actions/runs/{rid}/job/{jid}"
            mixed_obs = copy.deepcopy(sync_obs)
            mixed_obs["statusCheckRollup"].extend(dispatch_obs["statusCheckRollup"])
            mixed_runs = copy.deepcopy(sync_runs) + dispatch_runs

            # Unapproved review PR -> still converted back to draft.
            self.harness.ready_calls.clear()
            self.harness.merge_calls.clear()
            self.harness.bus_state_path.unlink(missing_ok=True)
            self.harness.write_tasks([self._task(status="review")])
            self.harness.queue_view(self.PR, *([copy.deepcopy(mixed_obs)] * 3))
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(mixed_runs)}] * 3))
            self.harness.sync()
            self.assertEqual(
                self.harness.ready_calls,
                [["pr", "ready", str(self.PR), "--undo", "--repo", self.REPO]],
            )
            self.assertEqual(self.harness.merge_calls, [])

            # Approved integrating PR -> still cycles draft->ready once and refuses dispatch-only merge.
            self.harness.ready_calls.clear()
            self.harness.merge_calls.clear()
            self.harness.bus_state_path.unlink(missing_ok=True)
            self.harness.write_tasks([self._task(status="integrating", reviewed_sha=self.SHA1)])
            self.harness.queue_view(self.PR, *([copy.deepcopy(mixed_obs)] * 3))
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(mixed_runs)}] * 3))
            self.harness.sync()
            self.assertEqual(self.harness.ready_calls, cycle_calls)
            self.assertEqual(self.harness.merge_calls, [])
            self.assertNotEqual(self.harness.read_task(self.TASK).get("ci_status"), "success")

        # Subtest 4: already-running genuine full PR run (even on cold bus_state) must NOT be cancelled.
        with self.subTest(case="inflight_full_pr_run_never_retriggered"):
            self.harness.ready_calls.clear()
            self.harness.merge_calls.clear()
            self.harness.bus_state_path.unlink(missing_ok=True)
            self.harness.write_tasks([self._task(status="integrating", reviewed_sha=self.SHA1)])
            inflight_run = {
                "id": 9499, "name": "CI (integration trunk)", "workflow_id": 102, "event": "pull_request",
                "path": ".github/workflows/ci-integ.yml", "run_attempt": 1,
                "head_branch": self.BRANCH, "head_sha": self.SHA1,
                "pull_requests": [{"number": self.PR}],
                "created_at": "2026-12-26T17:20:00Z", "updated_at": "2026-12-26T17:20:05Z",
                "status": "queued", "conclusion": None,
                "html_url": f"https://github.com/{self.REPO}/actions/runs/9499",
            }
            inflight_runs = copy.deepcopy(sync_runs) + [inflight_run]
            self.harness.queue_api(f"repos/{self.REPO}/actions/runs/9499/pending_deployments", [], [])
            self.harness.queue_view(self.PR, *([copy.deepcopy(sync_obs)] * 3))
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(inflight_runs)}] * 3))
            self.harness.sync()
            bus_state = json.loads(self.harness.bus_state_path.read_text(encoding="utf-8"))
            self.assertIsNone(bus_state["last_error"])
            self.assertEqual(self.harness.ready_calls, [])
            self.assertEqual(self.harness.merge_calls, [])
            self.assertEqual(self.harness.read_task(self.TASK).get("ci_status"), "running")

        # Subtest 5: normal draft->ready promotion wait does NOT undo or retrigger.
        with self.subTest(case="normal_draft_to_ready_wait_does_not_cycle"):
            self.harness.ready_calls.clear()
            self.harness.merge_calls.clear()
            self.harness.bus_state_path.unlink(missing_ok=True)
            self.harness.write_tasks([self._task(status="review")])
            draft_obs = {**copy.deepcopy(sync_obs), "isDraft": True}
            self.harness.queue_reviews(self.PR, [{
                "id": 8, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
            }])
            self.harness.queue_view(
                self.PR,
                copy.deepcopy(draft_obs),
                copy.deepcopy(draft_obs),
                copy.deepcopy(draft_obs),
                copy.deepcopy(sync_obs),
            )
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(sync_runs)}] * 4))
            self.harness.sync()
            self.assertEqual(
                self.harness.ready_calls,
                [["pr", "ready", str(self.PR), "--repo", self.REPO]],
            )
            self.harness.queue_view(self.PR, *([copy.deepcopy(sync_obs)] * 3))
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(sync_runs)}] * 3))
            self.harness.sync()
            self.assertEqual(
                self.harness.ready_calls,
                [["pr", "ready", str(self.PR), "--repo", self.REPO]],
            )
            self.assertEqual(self.harness.merge_calls, [])

    def test_transition_safety_old_bus_rework_push_on_already_ready_pr_with_new_workflow(self) -> None:
        contract = self._workflow_contract()
        self.assertNotIn("convertPullRequestToDraft", contract.INTEG)
        _, _, opened_meta = self._event_checks_from_real_workflows(self.SHA1, event_action="opened", is_draft=True)
        self.assertEqual((opened_meta["ci_run_full_ci"], opened_meta["integ_run_full_ci"]), ("false", "false"))
        _, _, sync_meta = self._event_checks_from_real_workflows(self.SHA2, event_action="synchronize", is_draft=False)
        self.assertEqual((sync_meta["ci_run_full_ci"], sync_meta["integ_run_full_ci"]), ("false", "false"))
        self.assertEqual(sync_meta["integ_needs_approval_wait"], "true")
        self.assertEqual(sync_meta["integ_name"], "ci-integ (draft checkpoint)")
        bridge_approval = [{
            "state": "approved", "user": {"login": "ajoe734"},
            "comment": f"Released by the GitHub bus for {self.TASK}",
            "environments": [{"name": github_bus.UI_E2E_ENVIRONMENT}],
        }]
        proc, out, log = self._exec_verify_bridge(run_id=9302, sha=self.SHA2, approvals=bridge_approval)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(out.get("run_full_ci"), "true")
        self.assertNotIn("convertPullRequestToDraft", log)

    def _reset_harness(self) -> None:
        self.harness.ready_calls.clear()
        self.harness.comment_calls.clear()
        self.harness.merge_calls.clear()
        self.harness.rerun_calls.clear()
        self.harness.rerun_scripts.clear()
        self.harness.cancel_calls.clear()
        self.harness.cancel_scripts.clear()
        self.harness.view_scripts.clear()
        self.harness.actions_scripts.clear()
        self.harness.review_scripts.clear()
        self.harness.api_scripts.clear()
        self.harness.bus_state_path.unlink(missing_ok=True)
        self.harness.config["github_bus"]["default_branch"] = "dev"

    def test_dev_task_rejects_mismatched_base_branch_across_ready_reconcile_merge_and_preserves_main(self) -> None:
        full_dev_obs, full_runs, _ = self._event_checks_from_real_workflows(
            self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
            reviews=[{
                "id": 10, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
                "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:14:00Z",
            }],
        )
        main_3_obs = copy.deepcopy(full_dev_obs)
        main_3_obs["baseRefName"] = "main"
        main_3_obs["statusCheckRollup"] = main_3_obs["statusCheckRollup"][:3]
        main_3_runs = copy.deepcopy(full_runs[:1])

        main_4_obs = copy.deepcopy(full_dev_obs)
        main_4_obs["baseRefName"] = "main"

        dev_3_obs = copy.deepcopy(main_3_obs)
        dev_3_obs["baseRefName"] = "dev"

        # 1. OPEN dev task with baseRefName=main (3 main checks OR all 4 green) never succeeds or merges.
        for label, obs, runs in (
            ("open_main_3checks", main_3_obs, main_3_runs),
            ("open_main_4checks", main_4_obs, full_runs),
        ):
            with self.subTest(case=label):
                self._reset_harness()
                self.harness.write_tasks([self._task(
                    status="integrating",
                    reviewed_sha=self.SHA1,
                    required_acceptance=["same_sha_independent_review_ci_dev_merge"],
                )])
                self.harness.queue_view(self.PR, *([copy.deepcopy(obs)] * 4))
                self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(runs)}] * 4))
                self.harness.sync()
                card = self.harness.read_task(self.TASK)
                self.assertNotEqual(card.get("ci_status"), "success")
                self.assertEqual(self.harness.ready_calls, [])
                self.assertEqual(self.harness.merge_calls, [])

        # Control: restoring baseRefName=dev with 3 checks stays running; with 4 checks merges.
        with self.subTest(case="dev_3checks_running_4checks_merges"):
            self._reset_harness()
            self.harness.write_tasks([self._task(
                status="integrating",
                reviewed_sha=self.SHA1,
                required_acceptance=["same_sha_independent_review_ci_dev_merge"],
            )])
            self.harness.queue_view(self.PR, *([copy.deepcopy(dev_3_obs)] * 3))
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(main_3_runs)}] * 3))
            self.harness.sync()
            card = self.harness.read_task(self.TASK)
            self.assertEqual((card["status"], card["ci_status"]), ("integrating", "running"))
            self.assertEqual(self.harness.merge_calls, [])

            self.harness.queue_view(self.PR, *([copy.deepcopy(full_dev_obs)] * 4))
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(full_runs)}] * 4))
            self.harness.sync()
            card = self.harness.read_task(self.TASK)
            self.assertEqual((card["status"], card["ci_status"]), ("integrating", "success"))
            self.assertEqual(
                self.harness.merge_calls,
                [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
            )

        # 2. Approved draft PR retargeted to main is never marked ready.
        with self.subTest(case="draft_main_never_readied"):
            self._reset_harness()
            self.harness.write_tasks([self._task(
                status="integrating",
                reviewed_sha=self.SHA1,
                required_acceptance=["same_sha_independent_review_ci_dev_merge"],
            )])
            draft_main = {**copy.deepcopy(main_3_obs), "isDraft": True}
            self.harness.queue_view(self.PR, *([draft_main] * 4))
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(main_3_runs)}] * 4))
            self.harness.sync()
            self.assertEqual(self.harness.ready_calls, [])
            self.assertEqual(self.harness.merge_calls, [])

        # 3. MERGED with baseRefName=main (empty or 4 green) never promotes to acceptance or writes merge_sha.
        for label, empty in (("merged_main_empty", True), ("merged_main_4green", False)):
            with self.subTest(case=label):
                self._reset_harness()
                self.harness.write_tasks([self._task(
                    status="integrating",
                    reviewed_sha=self.SHA1,
                    required_acceptance=["same_sha_independent_review_ci_dev_merge"],
                )])
                merged_main = copy.deepcopy(full_dev_obs)
                merged_main.update(state="MERGED", baseRefName="main", mergeCommit={"oid": self.SHA2}, mergeStateStatus="UNKNOWN")
                runs = [] if empty else copy.deepcopy(full_runs)
                if empty:
                    merged_main["statusCheckRollup"] = []
                self.harness.queue_view(self.PR, *([merged_main] * 4))
                if not empty:
                    self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": runs}] * 4))
                self.harness.sync()
                card = self.harness.read_task(self.TASK)
                self.assertEqual(card["status"], "integrating")
                self.assertNotEqual(card.get("ci_status"), "success")
                self.assertNotIn("merge_sha", card)
                self.assertEqual(self.harness.merge_calls, [])

        # 4. First 3 reads dev (all green), 4th read (final merge readback) retargeted to main -> blocked.
        with self.subTest(case="final_merge_readback_retargeted_to_main_blocked"):
            self._reset_harness()
            self.harness.write_tasks([self._task(
                status="integrating",
                reviewed_sha=self.SHA1,
                required_acceptance=["same_sha_independent_review_ci_dev_merge"],
            )])
            self.harness.queue_view(
                self.PR,
                copy.deepcopy(full_dev_obs),
                copy.deepcopy(full_dev_obs),
                copy.deepcopy(full_dev_obs),
                copy.deepcopy(main_4_obs),
            )
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(full_runs)}] * 4))
            self.harness.sync()
            self.assertEqual(self.harness.merge_calls, [])
            logs = self.harness.read_logs()
            self.assertTrue(any(row.get("type") == "candidate_auto_merge_deferred" for row in logs))

        # 5. Missing or malformed baseRefName fails closed on dev.
        for label, modifier in (
            ("missing", lambda d: d.pop("baseRefName", None)),
            ("none", lambda d: d.__setitem__("baseRefName", None)),
            ("empty", lambda d: d.__setitem__("baseRefName", "")),
        ):
            with self.subTest(case=f"bad_base_{label}"):
                self._reset_harness()
                self.harness.write_tasks([self._task(
                    status="integrating",
                    reviewed_sha=self.SHA1,
                    required_acceptance=["same_sha_independent_review_ci_dev_merge"],
                )])
                bad_obs = copy.deepcopy(full_dev_obs)
                modifier(bad_obs)
                self.harness.queue_view(self.PR, *([bad_obs] * 4))
                self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(full_runs)}] * 4))
                self.harness.sync()
                card = self.harness.read_task(self.TASK)
                self.assertNotEqual(card.get("ci_status"), "success")
                self.assertEqual(self.harness.ready_calls, [])
                self.assertEqual(self.harness.merge_calls, [])

        # 6. Genuine main workflow (default_branch="main", baseRefName="main", 3 CI checks) is preserved.
        with self.subTest(case="genuine_main_workflow_preserved"):
            self._reset_harness()
            self.harness.config["github_bus"]["default_branch"] = "main"
            self.harness.write_tasks([self._task(
                status="integrating",
                reviewed_sha=self.SHA1,
                required_acceptance=["same_sha_independent_review_ci_dev_merge"],
            )])
            draft_main, draft_main_runs = self._draft_fast_ci(self.SHA1, is_draft=True)
            draft_main["baseRefName"] = "main"
            self.harness.queue_view(
                self.PR,
                copy.deepcopy(draft_main),
                copy.deepcopy(main_3_obs),
                copy.deepcopy(main_3_obs),
                copy.deepcopy(main_3_obs),
            )
            self.harness.queue_actions_runs(
                self.SHA1,
                {"workflow_runs": copy.deepcopy(draft_main_runs)},
                {"workflow_runs": copy.deepcopy(main_3_runs)},
                {"workflow_runs": copy.deepcopy(main_3_runs)},
                {"workflow_runs": copy.deepcopy(main_3_runs)},
            )
            self.harness.sync()
            self.assertEqual(self.harness.ready_calls, [["pr", "ready", str(self.PR), "--repo", self.REPO]])
            self.assertEqual(
                self.harness.merge_calls,
                [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
            )
            merged_main = copy.deepcopy(main_3_obs)
            merged_main.update(state="MERGED", mergeCommit={"oid": self.SHA2}, mergeStateStatus="UNKNOWN")
            self.harness.queue_view(self.PR, *([merged_main] * 2))
            self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(main_3_runs)}] * 2))
            self.harness.sync()
            card = self.harness.read_task(self.TASK)
            self.assertEqual(card["status"], "acceptance")
            self.assertEqual(card["ci_status"], "success")
            self.assertEqual(card["merge_sha"], self.SHA2)

    def test_unapproved_ready_dev_opened_and_reopened_run_fast_checks_and_trigger_full_ci_once_after_approval(self) -> None:
        contract = self._workflow_contract()
        candidate_block = contract.job_block(contract.INTEG, "candidate")
        self.assertNotIn("convertPullRequestToDraft", contract.INTEG)
        full_obs, full_runs, ready_meta = self._event_checks_from_real_workflows(
            self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
            reviews=[{
                "id": 7, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
                "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:14:00Z",
            }],
        )
        self.assertEqual(ready_meta["ci_run_full_ci"], "true")
        self.assertEqual(ready_meta["integ_run_full_ci"], "true")

        for action in ("opened", "reopened"):
            # Case A: unapproved ready dev opened/reopened converts back to draft;
            # approval promotes draft->ready once and merges only after full CI passes.
            with self.subTest(action=action, mode="converted_to_draft_then_approved"):
                self._reset_harness()
                self.harness.write_tasks([self._task(
                    required_acceptance=["same_sha_independent_review_ci_dev_merge"],
                )])
                event_obs, event_runs, meta = self._event_checks_from_real_workflows(
                    self.SHA1, event_action=action, is_draft=False, base_ref="dev",
                )
                self.assertEqual(meta["ci_run_full_ci"], "false")
                self.assertEqual(meta["integ_run_full_ci"], "false")
                self.assertEqual(meta["commit-trailers"], "Commit trailers (draft fast check)")
                self.assertEqual(meta["runtime-mirror-guard"], "Runtime mirror guard (draft fast check)")
                self.assertEqual(meta["smoke-acceptance"], "Smoke acceptance (draft fast check)")
                self.assertEqual(meta["integ_needs_approval_wait"], "true")
                self.assertEqual(meta["integ_name"], "ci-integ (draft checkpoint)")

                # Round 1: unapproved review PR is NOT success and is converted back to draft.
                self.harness.queue_view(self.PR, *([copy.deepcopy(event_obs)] * 3))
                self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(event_runs)}] * 3))
                self.harness.sync()
                c1 = self.harness.read_task(self.TASK)
                self.assertEqual((c1["status"], c1["ci_status"]), ("review", "running"))
                self.assertEqual(
                    self.harness.ready_calls,
                    [["pr", "ready", str(self.PR), "--undo", "--repo", self.REPO]],
                )
                self.assertEqual(self.harness.merge_calls, [])

                # Round 2: PR is now draft; same-SHA approval marks ready once -> full CI -> auto-merge.
                self.harness.ready_calls.clear()
                draft_obs = {**copy.deepcopy(event_obs), "isDraft": True}
                self.harness.queue_reviews(self.PR, [{
                    "id": 7, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
                }])
                self.harness.queue_view(
                    self.PR,
                    copy.deepcopy(draft_obs),
                    copy.deepcopy(draft_obs),
                    copy.deepcopy(draft_obs),
                    copy.deepcopy(full_obs),
                    copy.deepcopy(full_obs),
                    copy.deepcopy(full_obs),
                )
                self.harness.queue_actions_runs(
                    self.SHA1,
                    {"workflow_runs": copy.deepcopy(event_runs)},
                    {"workflow_runs": copy.deepcopy(event_runs)},
                    {"workflow_runs": copy.deepcopy(event_runs)},
                    {"workflow_runs": copy.deepcopy(full_runs)},
                    {"workflow_runs": copy.deepcopy(full_runs)},
                    {"workflow_runs": copy.deepcopy(full_runs)},
                )
                self.harness.sync()
                self.assertEqual(
                    self.harness.ready_calls,
                    [["pr", "ready", str(self.PR), "--repo", self.REPO]],
                )
                self.assertEqual(
                    self.harness.merge_calls,
                    [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
                )

            # Case B: approval arrives while PR is still ready with fast checks only ->
            # cycles draft->ready at most once without merging until full CI arrives.
            with self.subTest(action=action, mode="still_ready_fast_checks_cycles_once"):
                self._reset_harness()
                self.harness.write_tasks([self._task(
                    status="integrating",
                    reviewed_sha=self.SHA1,
                    required_acceptance=["same_sha_independent_review_ci_dev_merge"],
                )])
                event_obs, event_runs, _ = self._event_checks_from_real_workflows(
                    self.SHA1, event_action=action, is_draft=False, base_ref="dev",
                )
                cycle_calls = [
                    ["pr", "ready", str(self.PR), "--undo", "--repo", self.REPO],
                    ["pr", "ready", str(self.PR), "--repo", self.REPO],
                ]
                self.harness.queue_view(self.PR, *([copy.deepcopy(event_obs)] * 3))
                self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(event_runs)}] * 3))
                self.harness.sync()
                self.assertEqual(self.harness.ready_calls, cycle_calls)
                self.assertEqual(self.harness.merge_calls, [])

                # Propagation lag: same fast checks must NOT repeat the cycle.
                self.harness.queue_view(self.PR, *([copy.deepcopy(event_obs)] * 3))
                self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(event_runs)}] * 3))
                self.harness.sync()
                self.assertEqual(self.harness.ready_calls, cycle_calls)
                self.assertEqual(self.harness.merge_calls, [])

                # Full CI arrives -> single auto-merge.
                self.harness.queue_view(self.PR, *([copy.deepcopy(full_obs)] * 4))
                self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(full_runs)}] * 4))
                self.harness.sync()
                self.assertEqual(self.harness.ready_calls, cycle_calls)
                self.assertEqual(
                    self.harness.merge_calls,
                    [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
                )

    def test_race_push_sha2_before_ready_blocks_unapproved_full_ci_and_refuses_preapproval_merge(self) -> None:
        # Part (a): Real workflow gates reject SHA2 ready_for_review when only SHA1 was attested.
        sha1_attest = [{
            "id": 1, "author_association": "OWNER", "created_at": "2026-12-26T17:14:00Z",
            "body": (
                f"{github_bus.COMMENT_MARKER}\n"
                f"{github_bus.FULL_CI_APPROVAL_MARKER_FMT.format(pr=self.PR, sha=self.SHA1)}"
            ),
        }]
        _, _, race_meta = self._event_checks_from_real_workflows(
            self.SHA2, event_action="ready_for_review", is_draft=False, base_ref="dev",
            comments=sha1_attest,
        )
        self.assertEqual(race_meta["ci_run_full_ci"], "false")
        self.assertEqual(race_meta["integ_run_full_ci"], "false")
        self.assertEqual(race_meta["integ_needs_approval_wait"], "true")
        self.assertEqual(race_meta["commit-trailers"], "Commit trailers (draft fast check)")
        self.assertEqual(race_meta["runtime-mirror-guard"], "Runtime mirror guard (draft fast check)")
        self.assertEqual(race_meta["smoke-acceptance"], "Smoke acceptance (draft fast check)")
        self.assertEqual(race_meta["integ_name"], "ci-integ (draft checkpoint)")

        # Part (b): Defense-in-depth exact Codex race repro — even if stale pre-approval full runs
        # already reported all 4 required names on SHA2, approval for SHA2 must NOT merge until
        # a NEW post-trigger full run completes.
        self._reset_harness()
        h = self.harness
        h.write_tasks([self._task(
            status="integrating", reviewed_sha=self.SHA1,
            required_acceptance=["same_sha_independent_review_ci_dev_merge"],
        )])
        a, ar, _ = self._event_checks_from_real_workflows(self.SHA1, event_action="opened", is_draft=True)
        b, br, _ = self._event_checks_from_real_workflows(
            self.SHA2, event_action="ready_for_review", is_draft=False,
            reviews=[{
                "id": 1, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA2,
                "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:14:00Z",
            }],
        )
        bd = {**copy.deepcopy(b), "isDraft": True, "mergeStateStatus": "BLOCKED"}

        # Round 1: outbound reads draft SHA1, pushes ready -> SHA2 arrives -> invalidates & undoes.
        h.queue_view(self.PR, a, copy.deepcopy(b), *([copy.deepcopy(bd)] * 6), copy.deepcopy(b))
        h.queue_actions_runs(self.SHA1, {"workflow_runs": copy.deepcopy(ar)})
        h.queue_actions_runs(self.SHA2, *([{"workflow_runs": copy.deepcopy(br)}] * 8))
        h.sync()
        c1 = h.read_task(self.TASK)
        self.assertEqual(c1["status"], "in_progress")
        self.assertEqual(h.merge_calls, [])
        self.assertEqual(
            h.ready_calls,
            [
                ["pr", "ready", str(self.PR), "--repo", self.REPO],
                ["pr", "ready", str(self.PR), "--undo", "--repo", self.REPO],
            ],
        )
        # SHA1 approval attestation must be revoked when returning to draft.
        self.assertTrue(any(
            github_bus.FULL_CI_REVOKED_MARKER_FMT.format(pr=self.PR, sha=self.SHA1) in c[-1]
            for c in h.comment_calls
        ))

        # Round 2: SHA2 / gen-2 re-handed off, preserving bus_state -> review/running, no merge.
        h.write_tasks([self._task(
            status="review", candidate_generation="gen-2", candidate_sha=self.SHA2,
            candidate_review_handoff={
                "owner": "Gemini2", "reviewer": "Codex",
                "candidate_sha": self.SHA2, "candidate_branch": self.BRANCH, "candidate_generation": "gen-2",
            },
            required_acceptance=["same_sha_independent_review_ci_dev_merge"],
        )])
        h.sync()
        c2 = h.read_task(self.TASK)
        self.assertEqual((c2["status"], c2["ci_status"]), ("review", "running"))
        self.assertEqual(h.merge_calls, [])

        # Round 3: Codex approves SHA2 -> bus posts SHA2 attestation & promotes ready,
        # but pre-approval stale `br` runs MUST NOT satisfy CI or trigger merge.
        h.queue_reviews(self.PR, [{
            "id": 7, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA2,
        }])
        h.sync()
        c3 = h.read_task(self.TASK)
        self.assertEqual((c3["status"], c3["ci_status"]), ("integrating", "running"))
        self.assertEqual(h.merge_calls, [])
        self.assertTrue(any(
            github_bus.FULL_CI_APPROVAL_MARKER_FMT.format(pr=self.PR, sha=self.SHA2) in c[-1]
            for c in h.comment_calls
        ))

        # Round 4: genuine post-approval full CI runs (distinct run IDs) pass -> single auto-merge.
        fresh_b, fresh_br, _ = self._event_checks_from_real_workflows(
            self.SHA2, event_action="ready_for_review", is_draft=False, run_id_offset=100,
            reviews=[{
                "id": 7, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA2,
                "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:14:00Z",
            }],
        )
        h.queue_view(self.PR, *([copy.deepcopy(fresh_b)] * 4))
        h.queue_actions_runs(self.SHA2, *([{"workflow_runs": copy.deepcopy(fresh_br)}] * 4))
        h.sync()
        c4 = h.read_task(self.TASK)
        self.assertEqual((c4["status"], c4["ci_status"]), ("integrating", "success"))
        self.assertEqual(
            h.merge_calls,
            [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
        )

    def test_direct_unapproved_ready_for_review_never_authorizes_full_ci_or_merge(self) -> None:
        contract = self._workflow_contract()
        candidate_block = contract.job_block(contract.INTEG, "candidate")
        bridge_if = contract.scalar(contract.job_block(contract.INTEG, "approval-bridge"), "if", 4)

        self._reset_harness()
        self.harness.write_tasks([self._task(
            required_acceptance=["same_sha_independent_review_ci_dev_merge"],
        )])
        unauth_obs, unauth_runs, unauth_meta = self._event_checks_from_real_workflows(
            self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
        )
        self.assertEqual(unauth_meta["ci_run_full_ci"], "false")
        self.assertEqual(unauth_meta["integ_run_full_ci"], "false")
        self.assertEqual(unauth_meta["integ_needs_approval_wait"], "true")
        self.assertEqual(unauth_meta["commit-trailers"], "Commit trailers (draft fast check)")
        self.assertEqual(unauth_meta["runtime-mirror-guard"], "Runtime mirror guard (draft fast check)")
        self.assertEqual(unauth_meta["smoke-acceptance"], "Smoke acceptance (draft fast check)")
        self.assertEqual(unauth_meta["integ_name"], "ci-integ (draft checkpoint)")
        ready_ctx = {
            "github.event_name": "pull_request",
            "github.event.action": "ready_for_review",
            "github.event.pull_request.draft": False,
            "needs.candidate.outputs.needs_approval_wait": "true",
            "github.event.pull_request.head.repo.full_name": self.REPO,
            "github.repository": self.REPO,
        }
        self.assertTrue(contract.expression(bridge_if, ready_ctx))

        # Round 1: unapproved ready PR stays in review/running, converted back to draft, no merge.
        self.harness.queue_view(self.PR, *([copy.deepcopy(unauth_obs)] * 3))
        self.harness.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(unauth_runs)}] * 3))
        self.harness.sync()
        c1 = self.harness.read_task(self.TASK)
        self.assertEqual((c1["status"], c1["ci_status"]), ("review", "running"))
        self.assertEqual(
            self.harness.ready_calls,
            [["pr", "ready", str(self.PR), "--undo", "--repo", self.REPO]],
        )
        self.assertEqual(self.harness.merge_calls, [])

        # Round 2: same-SHA approval -> bus posts attestation & readies once -> authorized full CI -> merge.
        self.harness.ready_calls.clear()
        draft_obs = {**copy.deepcopy(unauth_obs), "isDraft": True}
        auth_obs, auth_runs, auth_meta = self._event_checks_from_real_workflows(
            self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
            reviews=[{
                "id": 9, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
                "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:14:00Z",
            }],
        )
        self.assertEqual(auth_meta["ci_run_full_ci"], "true")
        self.assertEqual(auth_meta["integ_run_full_ci"], "true")
        self.harness.queue_reviews(self.PR, [{
            "id": 9, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
        }])
        self.harness.queue_view(
            self.PR,
            copy.deepcopy(draft_obs),
            copy.deepcopy(draft_obs),
            copy.deepcopy(draft_obs),
            copy.deepcopy(auth_obs),
            copy.deepcopy(auth_obs),
            copy.deepcopy(auth_obs),
        )
        self.harness.queue_actions_runs(
            self.SHA1,
            {"workflow_runs": copy.deepcopy(unauth_runs)},
            {"workflow_runs": copy.deepcopy(unauth_runs)},
            {"workflow_runs": copy.deepcopy(unauth_runs)},
            {"workflow_runs": copy.deepcopy(auth_runs)},
            {"workflow_runs": copy.deepcopy(auth_runs)},
            {"workflow_runs": copy.deepcopy(auth_runs)},
        )
        self.harness.sync()
        self.assertEqual(self.harness.ready_calls, [["pr", "ready", str(self.PR), "--repo", self.REPO]])
        self.assertEqual(
            self.harness.merge_calls,
            [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
        )

    def _extract_step_script(self, wf_text: str, job_name: str, step_name: str) -> str:
        contract = self._workflow_contract()
        step = contract.step_block(contract.job_block(wf_text, job_name), step_name)
        lines = step.split("        run: |\n", 1)[1].splitlines()
        out = []
        for line in lines:
            if line and not line.startswith("          "):
                break
            out.append(line[10:] if len(line) >= 10 else "")
        return "\n".join(out)

    def _exec_verify_bridge(
        self,
        *,
        run_id: int,
        sha: str,
        pr_head_sha: str | None = None,
        head_ref: str | None = None,
        pr_obj: dict[str, Any] | None = None,
        reviews: list[dict[str, Any]] | None = None,
        comments: list[dict[str, Any]] | None = None,
        approvals: list[dict[str, Any]] | None = None,
        runs: list[dict[str, Any]] | None = None,
        jobs_by_id: dict[int, list[dict[str, Any]]] | None = None,
        open_issues: list[dict[str, Any]] | None = None,
        run_attempt: int = 1,
        cur_run_seq: list[tuple[str, str]] | None = None,
    ) -> tuple[subprocess.CompletedProcess[str], dict[str, str], str]:
        contract = self._workflow_contract()
        script = self._extract_step_script(
            contract.INTEG,
            "approval-bridge",
            "Verify same-SHA transition approval after environment release",
        )
        branch = head_ref or self.BRANCH
        default_pr = {
            "number": self.PR,
            "state": "open",
            "draft": False,
            "title": f"[ReviewBus] {self.TASK} Sample",
            "body": f"<!-- pantheon-bus -->\n- ID: `{self.TASK}`\n",
            "base": {"ref": "dev"},
            "head": {"sha": pr_head_sha or sha, "ref": branch, "repo": {"full_name": self.REPO}},
        }
        default_run = {
            "id": run_id,
            "path": ".github/workflows/ci-integ.yml",
            "name": "CI (integration trunk)",
            "event": "pull_request",
            "head_sha": sha,
            "head_branch": branch,
            "pull_requests": [{"number": self.PR}],
            "status": "in_progress",
            "conclusion": None,
            "run_attempt": run_attempt,
        }
        with tempfile.TemporaryDirectory(prefix="r13-bridge-") as tmp:
            tp = Path(tmp)
            log_path = tp / "gh.log"
            out_file = tp / "gh_out"
            cur_seq = cur_run_seq or [("0", json.dumps(default_run))]
            for i, (rc, payload) in enumerate(cur_seq):
                (tp / f"cur_{i}.rc").write_text(rc, encoding="utf-8")
                (tp / f"cur_{i}.out").write_text(payload, encoding="utf-8")
            (tp / "pr.json").write_text(json.dumps(pr_obj or default_pr), encoding="utf-8")
            (tp / "reviews.json").write_text(json.dumps([reviews or []]), encoding="utf-8")
            (tp / "comments.json").write_text(json.dumps([comments or []]), encoding="utf-8")
            (tp / "approvals.json").write_text(json.dumps([approvals if approvals is not None else []]), encoding="utf-8")
            (tp / "runs.json").write_text(json.dumps([{"workflow_runs": runs if runs is not None else [default_run]}]), encoding="utf-8")
            (tp / "issues.json").write_text(json.dumps([open_issues or []]), encoding="utf-8")
            jdir = tp / "jobs"
            jdir.mkdir()
            for rid, jobs in (jobs_by_id or {}).items():
                (jdir / f"{rid}.json").write_text(json.dumps([{"jobs": jobs}]), encoding="utf-8")
            gh_bin = tp / "gh"
            gh_bin.write_text(
                "#!/usr/bin/env bash\n"
                f"echo \"$*\" >> {log_path}\n"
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
                "    */actions/runs/[0-9]*)\n"
                f"      n=$(cat {tp}/cur.n 2>/dev/null || echo 0); echo $((n+1)) > {tp}/cur.n\n"
                f"      rc=$(cat {tp}/cur_${{n}}.rc 2>/dev/null || cat {tp}/cur_{len(cur_seq)-1}.rc)\n"
                f"      out=$(cat {tp}/cur_${{n}}.out 2>/dev/null || cat {tp}/cur_{len(cur_seq)-1}.out)\n"
                "      if [ \"$rc\" -eq 0 ]; then printf '%s' \"$out\"; else printf '%s\\n' \"$out\" >&2; fi\n"
                "      exit \"$rc\" ;;\n"
                "    *) echo '[]' ;;\n"
                "  esac\n"
                "  exit 0\n"
                "fi\n"
                "exit 9\n",
                encoding="utf-8",
            )
            gh_bin.chmod(0o755)
            proc = subprocess.run(
                ["bash", "-e", "-c", script],
                capture_output=True, text=True,
                env={
                    **os.environ,
                    "PATH": f"{tmp}:{os.environ['PATH']}",
                    "GH_TOKEN": "stub-token",
                    "REPO": self.REPO,
                    "RUN_ID": str(run_id),
                    "RUN_ATTEMPT": str(run_attempt),
                    "PR_NUMBER": str(self.PR),
                    "EXPECTED_HEAD_SHA": sha,
                    "EXPECTED_HEAD_REF": branch,
                    "GITHUB_OUTPUT": str(out_file),
                },
            )
            outputs: dict[str, str] = {}
            if out_file.exists():
                for line in out_file.read_text(encoding="utf-8").splitlines():
                    if "=" in line:
                        k, v = line.split("=", 1)
                        outputs[k] = v
            return proc, outputs, log_path.read_text(encoding="utf-8") if log_path.exists() else ""

    def _ci_integ_check_from_real_workflow(
        self,
        integ_run: dict[str, Any],
        *,
        event_action: str,
        is_draft: bool,
        base_ref: str = "dev",
        cand_result: str = "success",
        cand_full_ci: str = "false",
        needs_approval_wait: str = "true",
        bridge_result: str = "cancelled",
        bridge_full_ci: str = "",
        cancelled: bool = True,
    ) -> dict[str, Any]:
        """Evaluate real ci-integ `name:`, `if:`, and (when enabled) `Aggregate` step."""
        contract = self._workflow_contract()
        integ_blk = contract.job_block(contract.INTEG, "ci-integ")
        ctx = {
            "github.event_name": "pull_request",
            "github.event.action": event_action,
            "github.base_ref": base_ref,
            "github.event.pull_request.draft": is_draft,
            "needs.candidate.result": cand_result,
            "needs.candidate.outputs.run_full_ci": cand_full_ci,
            "needs.candidate.outputs.needs_approval_wait": needs_approval_wait,
            "needs.approval-bridge.result": bridge_result,
            "needs.approval-bridge.outputs.run_full_ci": bridge_full_ci,
            "cancelled()": cancelled,
        }
        eval_name = contract.expression(contract.scalar(integ_blk, "name", 4), ctx)
        eval_if = bool(contract.expression(contract.scalar(integ_blk, "if", 4), ctx))
        if not eval_if:
            conclusion = "SKIPPED"
        else:
            agg_script = contract.step_block(integ_blk, "Aggregate").split("        run: |\n", 1)[1]
            vals = {key: "skipped" for key in re.findall(r"\$\{\{ ([\w.-]+) \}\}", agg_script)}
            vals.update({
                "needs.candidate.result": cand_result,
                "needs.candidate.outputs.run_full_ci": cand_full_ci,
                "needs.candidate.outputs.needs_approval_wait": needs_approval_wait,
                "needs.candidate.outputs.approval_verified": "false",
                "needs.approval-bridge.result": bridge_result,
                "needs.approval-bridge.outputs.run_full_ci": bridge_full_ci,
                "github.event_name": "pull_request",
                "github.event.action": event_action,
                "github.event.pull_request.draft": str(is_draft).lower(),
            })
            rendered = re.sub(r"\$\{\{ ([\w.-]+) \}\}", lambda m: vals[m.group(1)], agg_script)
            res = subprocess.run(
                ["bash", "-e", "-c", rendered], capture_output=True, text=True,
                env={
                    **os.environ,
                    "CANDIDATE_FULL_CI": cand_full_ci,
                    "NEEDS_APPROVAL_WAIT": needs_approval_wait,
                    "APPROVAL_VERIFIED": "false",
                    "BRIDGE_RESULT": bridge_result,
                    "BRIDGE_FULL_CI": bridge_full_ci,
                },
            )
            conclusion = "SUCCESS" if res.returncode == 0 else "FAILURE"
        return {
            "__typename": "CheckRun",
            "workflowName": "CI (integration trunk)",
            "name": eval_name,
            "status": "COMPLETED",
            "conclusion": conclusion,
            "startedAt": "2026-12-26T17:15:05Z",
            "completedAt": "2026-12-26T17:17:30Z",
            "detailsUrl": f"{integ_run['html_url']}/job/4004",
        }

    def _exec_sync_sibling(
        self,
        current_wf: str,
        sha: str,
        runs: list[dict[str, Any]],
        jobs_by_id: dict[int, list[dict[str, Any]]],
        *,
        jobs_seq_by_id: dict[int, list[list[dict[str, Any]]]] | None = None,
        run_seq: list[dict[str, Any]] | None = None,
        gate_poll_attempts: int = 2,
    ) -> tuple[subprocess.CompletedProcess[str], str]:
        contract = self._workflow_contract()
        script = self._extract_step_script(
            contract.CI,
            "sync-sibling-full-ci",
            "Rerun draft-only sibling workflow once if asymmetric ready_for_review occurred",
        )
        with tempfile.TemporaryDirectory(prefix="r13-sync-sib-") as tmp:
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
            rseq = run_seq or [{"id": 9301, "status": "completed", "run_attempt": 1}]
            for i, r in enumerate(rseq):
                (tp / f"r_{i}.json").write_text(json.dumps(r), encoding="utf-8")
            gh_bin = tp / "gh"
            gh_bin.write_text(
                "#!/usr/bin/env bash\n"
                f"echo \"$*\" >> {log_path}\n"
                f"if [ \"$1\" = \"api\" ] && [[ \"$2\" == */actions/runs\\?* ]]; then cat {tp}/runs.json; exit 0; fi\n"
                "if [ \"$1\" = \"api\" ] && [[ \"$2\" == */jobs* ]]; then\n"
                "  rid=$(echo \"$2\" | sed -E 's#.*/actions/runs/([0-9]+)/jobs.*#\\1#')\n"
                f"  if [ -f {jdir}/$rid.len ]; then\n"
                f"    n=$(cat {jdir}/$rid.n 2>/dev/null || echo 0); echo $((n+1)) > {jdir}/$rid.n\n"
                f"    max=$(cat {jdir}/$rid.len)\n"
                "    idx=$n; if [ \"$idx\" -ge \"$max\" ]; then idx=$((max-1)); fi\n"
                f"    cat {jdir}/${{rid}}_s${{idx}}.json; exit 0\n"
                "  fi\n"
                f"  if [ -f {jdir}/$rid.json ]; then cat {jdir}/$rid.json; else echo '[{{\"jobs\":[]}}]'; fi; exit 0\n"
                "fi\n"
                "if [ \"$1\" = \"api\" ] && [ \"$2\" = \"--method\" ] && [ \"$3\" = \"POST\" ] && [[ \"$4\" == */cancel ]]; then exit 0; fi\n"
                "if [ \"$1\" = \"api\" ] && [ \"$2\" = \"--method\" ] && [ \"$3\" = \"POST\" ] && [[ \"$4\" == */rerun ]]; then exit 0; fi\n"
                "if [ \"$1\" = \"api\" ] && [[ \"$2\" == */actions/runs/[0-9]* ]]; then\n"
                f"  n=$(cat {tp}/r.n 2>/dev/null || echo 0); echo $((n+1)) > {tp}/r.n\n"
                f"  f=\"{tp}/r_${{n}}.json\"\n"
                f"  if [ ! -f \"$f\" ]; then f=\"{tp}/r_$(( {len(rseq)} - 1 )).json\"; fi\n"
                "  cat \"$f\"; exit 0\n"
                "fi\n"
                f"if [ \"$1\" = \"pr\" ] && [ \"$2\" = \"view\" ]; then printf '{{\"state\":\"OPEN\",\"isDraft\":false,\"headRefOid\":\"{sha}\"}}'; exit 0; fi\n"
                "exit 9\n",
                encoding="utf-8",
            )
            gh_bin.chmod(0o755)
            proc = subprocess.run(
                ["bash", "-e", "-c", script],
                capture_output=True, text=True,
                env={
                    **os.environ,
                    "PATH": f"{tmp}:{os.environ['PATH']}",
                    "GH_TOKEN": "stub",
                    "REPO": self.REPO,
                    "PR_NUMBER": str(self.PR),
                    "EXPECTED_HEAD_SHA": sha,
                    "CURRENT_WORKFLOW_PATH": current_wf,
                    "SIBLING_RECONCILE_RETRY_DELAYS": "0",
                    "SIBLING_RECONCILE_POLL_ATTEMPTS": "2",
                    "SIBLING_RECONCILE_GATE_POLL_ATTEMPTS": str(gate_poll_attempts),
                    "SIBLING_RECONCILE_POLL_DELAY": "0",
                },
            )
            return proc, log_path.read_text(encoding="utf-8") if log_path.exists() else ""

    def test_transition_safety_old_bus_local_approve_same_run_bridge_and_sibling_sync(self) -> None:
        # Active installed 530995a7 promotes draft PR at handoff, posts NO GitHub review
        # or attestation comment, and calls release_ui_e2e() after local approve.
        old = self._load_installed_release_github_bus("old_release_github_bus_r13_same_run")
        contract = self._workflow_contract()
        self.assertNotIn("convertPullRequestToDraft", contract.CI)
        self.assertNotIn("convertPullRequestToDraft", contract.INTEG)

        for action, sha in (("ready_for_review", self.SHA1), ("synchronize", self.SHA2)):
            with self.subTest(event_action=action):
                self._reset_harness()
                h = self.harness
                unapproved_obs, unapproved_runs, unapproved_meta = self._event_checks_from_real_workflows(
                    sha, event_action=action, is_draft=False, base_ref="dev",
                    reviews=[], comments=[], include_waiting_bridge=True,
                )
                self.assertEqual(unapproved_meta["ci_run_full_ci"], "false")
                self.assertEqual(unapproved_meta["integ_run_full_ci"], "false")
                self.assertEqual(unapproved_meta["integ_needs_approval_wait"], "true")
                if action == "ready_for_review":
                    self.assertEqual(unapproved_meta["integ_name"], "ci-integ (draft checkpoint)")
                else:
                    self.assertEqual(unapproved_meta["integ_name"], "ci-integ (draft checkpoint)")

                ci_run = next(r for r in unapproved_runs if r["path"] == ".github/workflows/ci.yml")
                integ_run = next(r for r in unapproved_runs if r["path"] == ".github/workflows/ci-integ.yml")
                pending_path = f"repos/{self.REPO}/actions/runs/{integ_run['id']}/pending_deployments"
                h.queue_api(pending_path, [{"environment": {"id": 31, "name": github_bus.UI_E2E_ENVIRONMENT}}])

                # New bus refuses to release the transition bridge.
                approved_task = self._task(
                    status="integrating", candidate_sha=sha, reviewed_sha=sha,
                    required_acceptance=["same_sha_independent_review_ci_dev_merge"],
                )
                posted_new: list[list[str]] = []
                posted_old: list[list[str]] = []
                orig_gh = h._gh_process

                def cap_new(args: list[str], *, timeout_seconds: float) -> subprocess.CompletedProcess[str]:
                    if args[:3] == ["api", "--method", "POST"] and args[3] == pending_path:
                        posted_new.append(list(args))
                        return subprocess.CompletedProcess(["gh", *args], 0, "{}", "")
                    return orig_gh(args, timeout_seconds=timeout_seconds)

                def cap_old(args: list[str], *, timeout_seconds: float) -> subprocess.CompletedProcess[str]:
                    if args[:3] == ["api", "--method", "POST"] and args[3] == pending_path:
                        posted_old.append(list(args))
                        return subprocess.CompletedProcess(["gh", *args], 0, "{}", "")
                    return orig_gh(args, timeout_seconds=timeout_seconds)

                with mock.patch.object(github_bus, "run_gh_process", side_effect=cap_new):
                    self.assertFalse(github_bus.release_ui_e2e(
                        h.config, {}, self.REPO, approved_task,
                        {**unapproved_obs, "workflowRuns": unapproved_runs},
                    ))
                self.assertEqual(posted_new, [])

                if old is None:
                    continue
                old_entry: dict[str, Any] = {}
                with mock.patch.object(old, "run_gh_process", side_effect=cap_old):
                    self.assertTrue(old.release_ui_e2e(
                        h.config, old_entry, self.REPO, approved_task,
                        {**unapproved_obs, "workflowRuns": [{**integ_run, "status": "waiting"}]},
                    ))
                self.assertEqual(len(posted_old), 1)
                self.assertIn(f"Released by the GitHub bus for {self.TASK}", " ".join(posted_old[0]))

                # Real approval-bridge verifies provenance in-place and emits run_full_ci=true (NO convertPullRequestToDraft).
                bridge_approval = [{
                    "state": "approved",
                    "user": {"login": "ajoe734"},
                    "comment": f"Released by the GitHub bus for {self.TASK}",
                    "environments": [{"name": github_bus.UI_E2E_ENVIRONMENT}],
                }]
                proc, br_out, br_log = self._exec_verify_bridge(
                    run_id=integ_run["id"], sha=sha, approvals=bridge_approval,
                    runs=[{**integ_run, "status": "in_progress", "conclusion": None}],
                )
                self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
                self.assertEqual(br_out.get("run_full_ci"), "true")
                self.assertEqual(br_out.get("approval_verified"), "true")
                self.assertNotIn("convertPullRequestToDraft", br_log)

                # sync-sibling-full-ci reruns draft-only ci.yml once (attempt 1 -> 2).
                s_proc, s_log = self._exec_sync_sibling(
                    ".github/workflows/ci-integ.yml", sha,
                    [{**ci_run, "status": "completed", "conclusion": "success"},
                     {**integ_run, "status": "in_progress", "conclusion": None}],
                    {ci_run["id"]: [{"name": "Smoke acceptance (draft fast check)", "status": "completed", "conclusion": "success"}],
                     integ_run["id"]: [{"name": "Await local approval (transition bridge)", "status": "completed", "conclusion": "success"}]},
                )
                self.assertEqual(s_proc.returncode, 0, s_proc.stdout + s_proc.stderr)
                self.assertEqual(s_log.count(f"runs/{ci_run['id']}/rerun"), 1, s_log)

                # ci.yml Attempt 2 sees completed bridge job and runs full CI once (with clean cancelled Attempt 1).
                ci_r2 = contract.run_workflow_gate(
                    "ci.yml", event_name="pull_request", event_action=action, base_ref="dev",
                    pr_draft=False, pr_number=self.PR, head_sha=sha, head_ref=self.BRANCH,
                    head_repo=self.REPO, repo=self.REPO,
                    pr_obj={
                        "number": self.PR, "state": "open", "draft": False,
                        "title": f"[ReviewBus] {self.TASK} Sample",
                        "body": f"<!-- pantheon-bus -->\n- ID: `{self.TASK}`\n",
                        "base": {"ref": "dev"},
                        "head": {"sha": sha, "ref": self.BRANCH, "repo": {"full_name": self.REPO}},
                    },
                    workflow_runs=[{**integ_run, "status": "in_progress", "conclusion": None}],
                    run_approvals={integ_run["id"]: bridge_approval},
                    run_jobs={integ_run["id"]: [{"name": "Await local approval (transition bridge)", "status": "completed", "conclusion": "success"}]},
                    run_id=ci_run["id"], run_attempt=2,
                    run_attempt_1={"id": ci_run["id"], "conclusion": "cancelled"},
                    run_attempt_1_jobs=[{"name": "Commit trailers (draft fast check)", "conclusion": "cancelled"}],
                )
                self.assertEqual(ci_r2.get("run_full_ci"), "true")

                # Same-run ci-integ (bridge SUCCESS + ci-integ SUCCESS) + ci.yml full SUCCESS merges cleanly.
                full_obs, full_runs = self._full_ci(sha)
                full_obs["statusCheckRollup"].append({
                    "__typename": "CheckRun",
                    "workflowName": "CI (integration trunk)",
                    "name": github_bus.TRANSITION_BRIDGE_CHECK_NAME,
                    "status": "COMPLETED",
                    "conclusion": "SUCCESS",
                    "startedAt": "2026-12-26T17:15:10Z",
                    "completedAt": "2026-12-26T17:15:20Z",
                    "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/{full_runs[1]['id']}/job/5999",
                })
                full_obs["baseRefName"] = "dev"
                h.write_tasks([approved_task])
                h.queue_view(self.PR, *([copy.deepcopy(full_obs)] * 4))
                h.queue_actions_runs(sha, *([{"workflow_runs": copy.deepcopy(full_runs)}] * 4))
                h.sync()
                self.assertEqual(h.read_task(self.TASK)["ci_status"], "success")
                self.assertEqual(
                    h.merge_calls,
                    [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
                )

    def test_old_bus_unapproved_ci_recovery_releases_are_blocked_by_same_run_bridge(self) -> None:
        old = self._load_installed_release_github_bus("old_release_github_bus_r13_ci_recovery")
        if old is None:
            return
        self._reset_harness()
        h = self.harness
        contract = self._workflow_contract()
        integ_run = {
            "id": 9302, "path": ".github/workflows/ci-integ.yml", "name": "CI (integration trunk)",
            "event": "pull_request", "head_sha": self.SHA1, "head_branch": self.BRANCH,
            "pull_requests": [{"number": self.PR}], "status": "waiting", "conclusion": None, "run_attempt": 1,
        }
        bridge_approval = [{
            "state": "approved",
            "user": {"login": "ajoe734"},
            "comment": f"Released by the GitHub bus for {self.TASK}",
            "environments": [{"name": github_bus.UI_E2E_ENVIRONMENT}],
        }]

        # Prove 530995a7 releases ui-e2e-after-approval on unapproved retained_ci_retry and blocked --candidate-ci.
        for label, unapproved_task, extra_runs, open_issues in (
            (
                "retained_ci_retry_failed_run",
                self._task(status="in_progress", ci_status="failure", reviewed_sha=None),
                [{"id": 9201, "path": ".github/workflows/ci.yml", "name": "CI", "event": "pull_request",
                  "head_sha": self.SHA1, "head_branch": self.BRANCH, "pull_requests": [{"number": self.PR}],
                  "status": "completed", "conclusion": "failure", "run_attempt": 1}],
                [],
            ),
            (
                "blocked_candidate_ci_open_ops_issue",
                self._task(status="blocked", ci_status="failure", reviewed_sha=None),
                [],
                [{"title": f"[OpsBus] {self.TASK}: CI failed", "body": "<!-- pantheon-bus -->"}],
            ),
        ):
            with self.subTest(case=label):
                pending_path = f"repos/{self.REPO}/actions/runs/{integ_run['id']}/pending_deployments"
                h.queue_api(pending_path, [{"environment": {"id": 31, "name": github_bus.UI_E2E_ENVIRONMENT}}])
                posted: list[list[str]] = []
                orig_gh = h._gh_process

                def cap(args: list[str], *, timeout_seconds: float) -> subprocess.CompletedProcess[str]:
                    if args[:3] == ["api", "--method", "POST"] and args[3] == pending_path:
                        posted.append(list(args))
                        return subprocess.CompletedProcess(["gh", *args], 0, "{}", "")
                    return orig_gh(args, timeout_seconds=timeout_seconds)

                with mock.patch.object(old, "run_gh_process", side_effect=cap):
                    self.assertTrue(old.release_ui_e2e(
                        h.config, {}, self.REPO, unapproved_task,
                        {"headRefName": self.BRANCH, "headRefOid": self.SHA1, "workflowRuns": [integ_run], "statusCheckRollup": []},
                    ))
                self.assertEqual(len(posted), 1)

                # Both real verify-bridge AND ci.yml scope reject this unapproved recovery release!
                proc, br_out, _ = self._exec_verify_bridge(
                    run_id=integ_run["id"], sha=self.SHA1, approvals=bridge_approval,
                    runs=[{**integ_run, "status": "in_progress"}, *extra_runs],
                    open_issues=open_issues,
                )
                self.assertNotEqual(proc.returncode, 0, proc.stdout)
                self.assertEqual(br_out.get("run_full_ci"), None)

                ci_out = contract.run_workflow_gate(
                    "ci.yml", event_name="pull_request", event_action="ready_for_review", base_ref="dev",
                    pr_draft=False, pr_number=self.PR, head_sha=self.SHA1, head_ref=self.BRANCH,
                    head_repo=self.REPO, repo=self.REPO,
                    pr_obj={
                        "number": self.PR, "state": "open", "draft": False,
                        "title": f"[ReviewBus] {self.TASK} Sample",
                        "body": f"<!-- pantheon-bus -->\n- ID: `{self.TASK}`\n",
                        "base": {"ref": "dev"},
                        "head": {"sha": self.SHA1, "ref": self.BRANCH, "repo": {"full_name": self.REPO}},
                    },
                    workflow_runs=[{**integ_run, "status": "in_progress"}, *extra_runs],
                    run_approvals={integ_run["id"]: bridge_approval},
                    run_jobs={integ_run["id"]: [{"name": "Await local approval (transition bridge)", "status": "completed", "conclusion": "success"}]},
                    open_issues=open_issues,
                    run_id=9301,
                )
                self.assertEqual(ci_out.get("run_full_ci"), "false")

    def test_same_run_bridge_failure_denial_and_missing_env_rules_fail_closed(self) -> None:
        default_run = {
            "id": 9302, "path": ".github/workflows/ci-integ.yml", "name": "CI (integration trunk)",
            "event": "pull_request", "head_sha": self.SHA1, "head_branch": self.BRANCH,
            "pull_requests": [{"number": self.PR}], "status": "in_progress", "conclusion": None, "run_attempt": 1,
        }
        bridge_approval = [{
            "state": "approved", "user": {"login": "ajoe734"},
            "comment": f"Released by the GitHub bus for {self.TASK}",
            "environments": [{"name": github_bus.UI_E2E_ENVIRONMENT}],
        }]
        with self.subTest(case="transient_api_error_recovers"):
            proc, out, _ = self._exec_verify_bridge(
                run_id=9302, sha=self.SHA1, approvals=bridge_approval,
                cur_run_seq=[("1", "HTTP 503"), ("0", json.dumps(default_run))],
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(out.get("run_full_ci"), "true")

        with self.subTest(case="persistent_api_error_fails_loud"):
            proc, out, _ = self._exec_verify_bridge(
                run_id=9302, sha=self.SHA1, approvals=bridge_approval,
                cur_run_seq=[("1", "HTTP 503"), ("1", "HTTP 503")],
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("::error::", proc.stderr)
            self.assertEqual(out.get("run_full_ci"), None)

        with self.subTest(case="missing_env_protection_fails_closed"):
            proc, out, _ = self._exec_verify_bridge(run_id=9302, sha=self.SHA1, approvals=[])
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("No valid ui-e2e-after-approval deployment approval", proc.stderr)
            self.assertEqual(out.get("run_full_ci"), None)

        with self.subTest(case="sha1_bridge_approval_rejected_on_sha2"):
            proc, out, _ = self._exec_verify_bridge(
                run_id=9302, sha=self.SHA1, pr_head_sha=self.SHA2, approvals=bridge_approval,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertEqual(out.get("run_full_ci"), None)

        with self.subTest(case="bridge_failure_check_surfaces_as_ci_failure"):
            obs, runs = self._full_ci(self.SHA1)
            obs["baseRefName"] = "dev"
            obs["statusCheckRollup"].append({
                "__typename": "CheckRun",
                "workflowName": "CI (integration trunk)",
                "name": github_bus.TRANSITION_BRIDGE_CHECK_NAME,
                "status": "COMPLETED",
                "conclusion": "FAILURE",
                "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/{runs[-1]['id']}/job/5998",
            })
            self.assertEqual(github_bus.candidate_ci_status({**obs, "workflowRuns": runs})[0], "failure")

        with self.subTest(case="externally_cancelled_bridge_surfaces_as_failure_without_rerun"):
            self._reset_harness()
            h = self.harness
            h.write_tasks([self._task(
                status="integrating", candidate_sha=self.SHA1, reviewed_sha=self.SHA1,
                required_acceptance=["same_sha_independent_review_ci_dev_merge"],
            )])
            ci_ok_obs, ci_ok_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=[{
                    "id": 1, "author_association": "OWNER", "created_at": "2026-12-26T17:14:59Z",
                    "body": f"{github_bus.COMMENT_MARKER}\n{github_bus.FULL_CI_APPROVAL_MARKER_FMT.format(pr=self.PR, sha=self.SHA1)}",
                }],
                include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
            )
            int_miss_obs, int_miss_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=[], include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
            )
            ext_obs = copy.deepcopy(ci_ok_obs)
            ext_runs = [copy.deepcopy(ci_ok_runs[0]), {**copy.deepcopy(int_miss_runs[1]), "status": "completed", "conclusion": "cancelled"}]
            ext_obs["statusCheckRollup"] = copy.deepcopy(ci_ok_obs["statusCheckRollup"][:3]) + [
                {**c, "status": "COMPLETED", "conclusion": "CANCELLED"}
                if c["name"] == github_bus.TRANSITION_BRIDGE_CHECK_NAME else c
                for c in copy.deepcopy(int_miss_obs["statusCheckRollup"][3:])
            ]
            h.queue_view(self.PR, *([copy.deepcopy(ext_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(ext_runs)}] * 3))
            h.sync()
            self.assertEqual(h.read_task(self.TASK).get("ci_status"), "failure")
            self.assertEqual(h.rerun_calls, [])

        with self.subTest(case="non_cancelled_bridge_failure_with_real_ci_integ_not_masked"):
            self._reset_harness()
            h = self.harness
            h.write_tasks([self._task(
                status="integrating", candidate_sha=self.SHA1, reviewed_sha=self.SHA1,
                required_acceptance=["same_sha_independent_review_ci_dev_merge"],
            )])
            ci_ok_obs, ci_ok_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=[{
                    "id": 1, "author_association": "OWNER", "created_at": "2026-12-26T17:14:59Z",
                    "body": f"{github_bus.COMMENT_MARKER}\n{github_bus.FULL_CI_APPROVAL_MARKER_FMT.format(pr=self.PR, sha=self.SHA1)}",
                }],
                include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
            )
            int_miss_obs, int_miss_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=[], include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
            )
            ir = int_miss_runs[1]
            agg_chk = self._ci_integ_check_from_real_workflow(
                ir, event_action="ready_for_review", is_draft=False,
                cand_result="success", cand_full_ci="false", needs_approval_wait="true",
                bridge_result="failure", bridge_full_ci="", cancelled=False,
            )
            self.assertEqual(agg_chk["name"], "ci-integ (draft checkpoint)")
            self.assertEqual(agg_chk["conclusion"], "FAILURE")
            fail_obs = copy.deepcopy(ci_ok_obs)
            fail_runs = [copy.deepcopy(ci_ok_runs[0]), {**copy.deepcopy(ir), "status": "completed", "conclusion": "failure"}]
            fail_obs["statusCheckRollup"] = copy.deepcopy(ci_ok_obs["statusCheckRollup"][:3]) + [
                {**c, "status": "COMPLETED", "conclusion": "FAILURE"}
                if c["name"] == github_bus.TRANSITION_BRIDGE_CHECK_NAME else c
                for c in copy.deepcopy(int_miss_obs["statusCheckRollup"][3:])
            ] + [agg_chk]
            self.assertEqual(github_bus.candidate_ci_status({**copy.deepcopy(fail_obs), "workflowRuns": copy.deepcopy(fail_runs)})[0], "failure")
            h.queue_view(self.PR, *([copy.deepcopy(fail_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(fail_runs)}] * 3))
            h.sync()
            tk = h.read_task(self.TASK)
            self.assertEqual((tk["status"], tk.get("ci_status")), ("in_progress", "failure"))
            self.assertEqual(h.rerun_calls, [])
            self.assertEqual(h.merge_calls, [])

        with self.subTest(case="externally_cancelled_bridge_with_real_skipped_draft_agg_not_masked"):
            self._reset_harness()
            h = self.harness
            h.write_tasks([self._task(
                status="integrating", candidate_sha=self.SHA1, reviewed_sha=self.SHA1,
                required_acceptance=["same_sha_independent_review_ci_dev_merge"],
            )])
            ci_ok_obs, ci_ok_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=[{
                    "id": 1, "author_association": "OWNER", "created_at": "2026-12-26T17:14:59Z",
                    "body": f"{github_bus.COMMENT_MARKER}\n{github_bus.FULL_CI_APPROVAL_MARKER_FMT.format(pr=self.PR, sha=self.SHA1)}",
                }],
                include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
            )
            int_miss_obs, int_miss_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=[], include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
            )
            ir = int_miss_runs[1]
            agg_chk = self._ci_integ_check_from_real_workflow(
                ir, event_action="ready_for_review", is_draft=False,
                cand_result="success", cand_full_ci="false", needs_approval_wait="true",
                bridge_result="cancelled", bridge_full_ci="", cancelled=True,
            )
            self.assertEqual(agg_chk["name"], "ci-integ (draft checkpoint)")
            self.assertEqual(agg_chk["conclusion"], "SKIPPED")
            ext_obs = copy.deepcopy(ci_ok_obs)
            ext_runs = [copy.deepcopy(ci_ok_runs[0]), {**copy.deepcopy(ir), "status": "completed", "conclusion": "cancelled"}]
            ext_obs["statusCheckRollup"] = copy.deepcopy(ci_ok_obs["statusCheckRollup"][:3]) + [
                {**c, "status": "COMPLETED", "conclusion": "CANCELLED"}
                if c["name"] == github_bus.TRANSITION_BRIDGE_CHECK_NAME else c
                for c in copy.deepcopy(int_miss_obs["statusCheckRollup"][3:])
            ] + [agg_chk]
            h.queue_view(self.PR, *([copy.deepcopy(ext_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(ext_runs)}] * 3))
            h.sync()
            tk = h.read_task(self.TASK)
            self.assertEqual((tk["status"], tk.get("ci_status")), ("in_progress", "failure"))
            self.assertEqual(h.rerun_calls, [])

        with self.subTest(case="self_cancelled_bridge_does_not_mask_genuine_ci_failure"):
            self._reset_harness()
            h = self.harness
            task = self._task(
                status="integrating", candidate_sha=self.SHA1, reviewed_sha=self.SHA1,
                required_acceptance=["same_sha_independent_review_ci_dev_merge"],
            )
            h.write_tasks([task])
            ci_ok_obs, ci_ok_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=[{
                    "id": 1, "author_association": "OWNER", "created_at": "2026-12-26T17:14:59Z",
                    "body": f"{github_bus.COMMENT_MARKER}\n{github_bus.FULL_CI_APPROVAL_MARKER_FMT.format(pr=self.PR, sha=self.SHA1)}",
                }],
                include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
            )
            int_miss_obs, int_miss_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=[], include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
            )
            ir = int_miss_runs[1]
            # Seed bus_state as if Sync 1 cancelled waiting bridge run `ir["id"]`.
            bus_state = {"tasks": {self.TASK: {
                "partial_draft_reruns": {
                    "key": {"pr": self.PR, "head_sha": self.SHA1, "candidate_generation": str(task.get("candidate_generation") or "")},
                    "cancelled_run_ids": [ir["id"]],
                    "retried_run_ids": [],
                },
            }}}
            h.bus_state_path.write_text(json.dumps(bus_state), encoding="utf-8")
            fail_ci_run = {**copy.deepcopy(ci_ok_runs[0]), "status": "completed", "conclusion": "failure"}
            cancelled_ir = {**copy.deepcopy(ir), "status": "completed", "conclusion": "cancelled"}
            mixed_obs = copy.deepcopy(ci_ok_obs)
            mixed_obs["statusCheckRollup"] = [
                {**c, "conclusion": "FAILURE"} if c["name"] == "Smoke acceptance" else c
                for c in copy.deepcopy(ci_ok_obs["statusCheckRollup"][:3])
            ] + [
                {**c, "status": "COMPLETED", "conclusion": "CANCELLED"}
                if c["name"] == github_bus.TRANSITION_BRIDGE_CHECK_NAME else c
                for c in copy.deepcopy(int_miss_obs["statusCheckRollup"][3:])
            ]
            h.queue_view(self.PR, *([copy.deepcopy(mixed_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": [fail_ci_run, cancelled_ir]}] * 3))
            h.sync()
            self.assertEqual(h.read_task(self.TASK).get("ci_status"), "failure")
            self.assertEqual(h.rerun_calls, [])

    def test_old_bus_single_side_cutoff_visibility_skew_and_late_approval_both_orders(self) -> None:
        contract = self._workflow_contract()
        late_review_171501 = [{
            "id": 7, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
            "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:15:01Z",
        }]
        ci_shared = contract.run_workflow_gate(
            "ci.yml", event_name="pull_request", event_action="ready_for_review", base_ref="dev",
            pr_draft=False, pr_number=self.PR, head_sha=self.SHA1, head_ref=self.BRANCH,
            head_repo=self.REPO, repo=self.REPO,
            reviews=late_review_171501, run_created_at="2026-12-26T17:15:00Z", pr_updated_at="2026-12-26T17:15:00Z",
        )
        integ_shared = contract.run_workflow_gate(
            "ci-integ.yml", event_name="pull_request", event_action="ready_for_review", base_ref="dev",
            pr_draft=False, pr_number=self.PR, head_sha=self.SHA1, head_ref=self.BRANCH,
            head_repo=self.REPO, repo=self.REPO,
            reviews=late_review_171501, run_created_at="2026-12-26T17:15:01Z", pr_updated_at="2026-12-26T17:15:00Z",
        )
        self.assertEqual((ci_shared["run_full_ci"], integ_shared["run_full_ci"]), ("false", "false"))

        # ci-integ full, ci draft-only -> sync-sibling-full-ci reruns ci once -> attempt 2 authorizes.
        ci_run = {"id": 9301, "name": "CI", "path": ".github/workflows/ci.yml", "event": "pull_request", "head_sha": self.SHA1, "pull_requests": [{"number": self.PR}], "status": "completed", "conclusion": "success", "run_attempt": 1}
        integ_run = {"id": 9402, "name": "CI (integration trunk)", "path": ".github/workflows/ci-integ.yml", "event": "pull_request", "head_sha": self.SHA1, "pull_requests": [{"number": self.PR}], "status": "completed", "conclusion": "success", "run_attempt": 1}
        p1, log1 = self._exec_sync_sibling(
            ".github/workflows/ci-integ.yml", self.SHA1, [ci_run, integ_run],
            {9301: [{"name": "Smoke acceptance (draft fast check)", "status": "completed", "conclusion": "success"}],
             9402: [{"name": "candidate", "status": "completed", "conclusion": "success"}, {"name": "ci-integ", "status": "completed", "conclusion": "success"}]},
        )
        self.assertEqual(p1.returncode, 0, p1.stdout + p1.stderr)
        self.assertEqual(log1.count("runs/9301/rerun"), 1, log1)

        # ci full, ci-integ waiting approval-bridge -> sync-sibling-full-ci cancels & reruns ci-integ once.
        ci_full_run = {**ci_run, "id": 9401}
        integ_wait_run = {**integ_run, "id": 9302, "status": "waiting", "conclusion": None}
        p2, log2 = self._exec_sync_sibling(
            ".github/workflows/ci.yml", self.SHA1, [ci_full_run, integ_wait_run],
            {9401: [{"name": "Change scope", "status": "completed", "conclusion": "success"}, {"name": "Smoke acceptance", "status": "completed", "conclusion": "success"}],
             9302: [{"name": "Await local approval (transition bridge)", "status": "waiting", "conclusion": None}]},
            run_seq=[{"id": 9302, "status": "completed", "run_attempt": 1}],
        )
        self.assertEqual(p2.returncode, 0, p2.stdout + p2.stderr)
        self.assertEqual(log2.count("runs/9302/cancel"), 1, log2)
        self.assertEqual(log2.count("runs/9302/rerun"), 1, log2)


    def test_single_side_gate_api_failure_recovers_without_rerunning_completed_suite_or_draft_toggle(self) -> None:
        h = self.harness

        def trigger_approved_ready() -> list[dict[str, Any]]:
            h.write_tasks([self._task(
                status="integrating", reviewed_sha=self.SHA1,
                required_acceptance=["same_sha_independent_review_ci_dev_merge"],
            )])
            draft_obs, draft_runs = self._draft_fast_ci(self.SHA1, is_draft=True)
            h.queue_view(self.PR, *([copy.deepcopy(draft_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(draft_runs)}] * 3))
            h.sync()
            self.assertEqual(h.ready_calls, [["pr", "ready", str(self.PR), "--repo", self.REPO]])
            self.assertEqual(len(h.comment_calls), 1)
            return [{"id": 1, "author_association": "OWNER", "created_at": "2026-12-26T17:14:59Z", "body": h.comment_calls[0][-1]}]

        # Subtest A: only ci.yml gh api fails transiently; ci-integ.yml completes full CI.
        with self.subTest(side="ci_only_failure"):
            self._reset_harness()
            comments = trigger_approved_ready()
            partial_obs, partial_runs, meta = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
                comments=comments, ci_gh_fail=True, integ_gh_fail=False,
            )
            self.assertEqual((meta["ci_run_full_ci"], meta["integ_run_full_ci"]), ("error", "true"))
            self.assertEqual(meta["commit-trailers"], "Commit trailers")
            self.assertEqual(meta["runtime-mirror-guard"], "Runtime mirror guard")
            self.assertEqual(meta["smoke-acceptance"], "Smoke acceptance")
            self.assertEqual(meta["integ_name"], "ci-integ")
            partial_by_name = {c["name"]: c["conclusion"] for c in partial_obs["statusCheckRollup"]}
            for req_name in ("Change scope", "Commit trailers", "Runtime mirror guard", "Smoke acceptance"):
                self.assertEqual(partial_by_name.get(req_name), "FAILURE", req_name)
            ci_run_id = next(r["id"] for r in partial_runs if r["path"] == ".github/workflows/ci.yml")
            integ_run = next(r for r in partial_runs if r["path"] == ".github/workflows/ci-integ.yml")

            # Sync 1: reruns ONLY failed ci.yml run once; zero draft toggles; card stays integrating/running.
            h.queue_view(self.PR, *([copy.deepcopy(partial_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(partial_runs)}] * 3))
            h.sync()
            self.assertEqual(h.rerun_calls, [["api", "--method", "POST", f"repos/{self.REPO}/actions/runs/{ci_run_id}/rerun-failed-jobs"]])
            self.assertEqual(h.ready_calls, [["pr", "ready", str(self.PR), "--repo", self.REPO]])
            self.assertEqual(h.merge_calls, [])
            c1 = h.read_task(self.TASK)
            self.assertEqual((c1["status"], c1["ci_status"]), ("integrating", "running"))

            # Sync 2: propagation lag (still attempt 1) -> zero extra reruns or draft toggles.
            h.queue_view(self.PR, *([copy.deepcopy(partial_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(partial_runs)}] * 3))
            h.sync()
            self.assertEqual(len(h.rerun_calls), 1)
            self.assertEqual(len(h.ready_calls), 1)
            self.assertEqual(h.merge_calls, [])

            # Sync 3: ci.yml attempt 2 passes alongside the ORIGINAL completed ci-integ run -> single merge.
            rec_obs, rec_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
                comments=comments,
            )
            for r in rec_runs:
                if r["path"] == ".github/workflows/ci.yml":
                    r["id"] = ci_run_id
                    r["run_attempt"] = 2
                    r["html_url"] = f"https://github.com/{self.REPO}/actions/runs/{ci_run_id}"
                else:
                    r.update(copy.deepcopy(integ_run))
            for c in rec_obs["statusCheckRollup"]:
                if c["workflowName"] == "CI":
                    jid = c["detailsUrl"].split("/job/")[1]
                    c["detailsUrl"] = f"https://github.com/{self.REPO}/actions/runs/{ci_run_id}/job/{jid}"
                else:
                    jid = c["detailsUrl"].split("/job/")[1]
                    c["detailsUrl"] = f"{integ_run['html_url']}/job/{jid}"
            h.queue_view(self.PR, *([copy.deepcopy(rec_obs)] * 4))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(rec_runs)}] * 4))
            h.sync()
            self.assertEqual(len(h.rerun_calls), 1)
            self.assertEqual(len(h.ready_calls), 1)
            self.assertEqual(h.read_task(self.TASK)["ci_status"], "success")
            self.assertEqual(
                h.merge_calls,
                [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
            )

        # Subtest B: symmetric — only ci-integ.yml gh api fails transiently.
        with self.subTest(side="integ_only_failure"):
            self._reset_harness()
            comments = trigger_approved_ready()
            partial_obs, partial_runs, meta = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
                comments=comments, ci_gh_fail=False, integ_gh_fail=True,
            )
            self.assertEqual((meta["ci_run_full_ci"], meta["integ_run_full_ci"]), ("true", "error"))
            integ_run_id = next(r["id"] for r in partial_runs if r["path"] == ".github/workflows/ci-integ.yml")
            ci_run = next(r for r in partial_runs if r["path"] == ".github/workflows/ci.yml")
            h.queue_view(self.PR, *([copy.deepcopy(partial_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(partial_runs)}] * 3))
            h.sync()
            self.assertEqual(h.rerun_calls, [["api", "--method", "POST", f"repos/{self.REPO}/actions/runs/{integ_run_id}/rerun-failed-jobs"]])
            self.assertEqual(len(h.ready_calls), 1)
            self.assertEqual(h.merge_calls, [])

            rec_obs, rec_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
                comments=comments,
            )
            for r in rec_runs:
                if r["path"] == ".github/workflows/ci-integ.yml":
                    r["id"] = integ_run_id
                    r["run_attempt"] = 2
                    r["html_url"] = f"https://github.com/{self.REPO}/actions/runs/{integ_run_id}"
                else:
                    r.update(copy.deepcopy(ci_run))
            for c in rec_obs["statusCheckRollup"]:
                if c["workflowName"] == "CI (integration trunk)":
                    jid = c["detailsUrl"].split("/job/")[1]
                    c["detailsUrl"] = f"https://github.com/{self.REPO}/actions/runs/{integ_run_id}/job/{jid}"
                else:
                    jid = c["detailsUrl"].split("/job/")[1]
                    c["detailsUrl"] = f"{ci_run['html_url']}/job/{jid}"
            h.queue_view(self.PR, *([copy.deepcopy(rec_obs)] * 4))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(rec_runs)}] * 4))
            h.sync()
            self.assertEqual(len(h.rerun_calls), 1)
            self.assertEqual(len(h.ready_calls), 1)
            self.assertEqual(h.read_task(self.TASK)["ci_status"], "success")
            self.assertEqual(len(h.merge_calls), 1)

        # Subtest C: attempt 2 fails again -> no second rerun, surfaces as failure.
        with self.subTest(case="attempt_2_gate_failure_surfaces_no_second_rerun"):
            self._reset_harness()
            comments = trigger_approved_ready()
            partial_obs, partial_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
                comments=comments, ci_gh_fail=True, integ_gh_fail=False,
            )
            h.queue_view(self.PR, *([copy.deepcopy(partial_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(partial_runs)}] * 3))
            h.sync()
            self.assertEqual(len(h.rerun_calls), 1)
            attempt2_runs = copy.deepcopy(partial_runs)
            for r in attempt2_runs:
                if r["path"] == ".github/workflows/ci.yml":
                    r["run_attempt"] = 2
            h.queue_view(self.PR, *([copy.deepcopy(partial_obs)] * 2))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": attempt2_runs}] * 2))
            h.sync()
            self.assertEqual(len(h.rerun_calls), 1)
            c = h.read_task(self.TASK)
            self.assertEqual((c["status"], c["ci_status"]), ("in_progress", "failure"))
            self.assertEqual(h.merge_calls, [])

        # Subtest D: real test failure alongside completed sibling -> zero reruns, immediate failure.
        with self.subTest(case="real_test_failure_not_rerun"):
            self._reset_harness()
            comments = trigger_approved_ready()
            obs, runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
                comments=comments,
            )
            for r in runs:
                if r["path"] == ".github/workflows/ci.yml":
                    r["conclusion"] = "failure"
            for c in obs["statusCheckRollup"]:
                if c["name"] == "Commit trailers":
                    c["conclusion"] = "FAILURE"
            h.queue_view(self.PR, *([copy.deepcopy(obs)] * 2))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(runs)}] * 2))
            h.sync()
            self.assertEqual(h.rerun_calls, [])
            c = h.read_task(self.TASK)
            self.assertEqual((c["status"], c["ci_status"]), ("in_progress", "failure"))
            self.assertEqual(h.merge_calls, [])

        # Subtest D2: Change scope failure plus unrelated independent check failure -> zero reruns.
        with self.subTest(case="scope_failure_plus_unrelated_check_failure_not_rerun"):
            self._reset_harness()
            comments = trigger_approved_ready()
            partial_obs, partial_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
                comments=comments, ci_gh_fail=True, integ_gh_fail=False,
            )
            ci_run = next(r for r in partial_runs if r["path"] == ".github/workflows/ci.yml")
            partial_obs["statusCheckRollup"].append({
                "__typename": "CheckRun", "workflowName": ci_run["name"],
                "name": "Canonical consistency", "status": "COMPLETED", "conclusion": "FAILURE",
                "startedAt": "2026-12-26T17:15:05Z", "completedAt": "2026-12-26T17:17:30Z",
                "detailsUrl": f"{ci_run['html_url']}/job/4099",
            })
            h.queue_view(self.PR, *([copy.deepcopy(partial_obs)] * 2))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(partial_runs)}] * 2))
            h.sync()
            self.assertEqual(h.rerun_calls, [])
            c = h.read_task(self.TASK)
            self.assertEqual((c["status"], c["ci_status"]), ("in_progress", "failure"))
            self.assertEqual(h.merge_calls, [])

        # Subtest E: legacy partial draft-CI stall wording never misreports "awaiting full ci-integ".
        with self.subTest(case="partial_draft_ci_stall_wording"):
            obs, runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
                reviews=[{
                    "id": 11, "user": {"login": "Codex"}, "state": "APPROVED", "commit_id": self.SHA1,
                    "author_association": "COLLABORATOR", "submitted_at": "2026-12-26T17:14:00Z",
                }],
            )
            for c in obs["statusCheckRollup"]:
                if c["workflowName"] == "CI":
                    c["name"] = f"{c['name']} (draft fast check)"
            obs["workflowRuns"] = runs
            stall = github_bus._running_stall_reason(obs, awaiting_review=False)
            self.assertEqual(stall, ("draft_ci_only", "only draft CI fast checks observed; awaiting full CI"))

        # Subtest F: mid-flight attempt-1 gate-only failure waits to settle before single-side rerun,
        # for both sides and whether the sibling workflow is already completed or also in_progress.
        for side, ci_fail, sibling_in_progress in (
            ("ci", True, False),
            ("ci", True, True),
            ("integ", False, False),
            ("integ", False, True),
        ):
            with self.subTest(case="mid_flight_gate_only_settles_then_recovers", side=side, sibling_in_progress=sibling_in_progress):
                self._reset_harness()
                comments = trigger_approved_ready()
                partial_obs, partial_runs, _ = self._event_checks_from_real_workflows(
                    self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
                    comments=comments, ci_gh_fail=ci_fail, integ_gh_fail=(not ci_fail),
                )
                fail_path = ".github/workflows/ci.yml" if ci_fail else ".github/workflows/ci-integ.yml"
                sibling_path = ".github/workflows/ci-integ.yml" if ci_fail else ".github/workflows/ci.yml"
                agg_name = "Smoke acceptance" if ci_fail else "ci-integ"
                sibling_agg_name = "ci-integ" if ci_fail else "Smoke acceptance"
                fail_run_id = next(r["id"] for r in partial_runs if r["path"] == fail_path)
                integ_run_id = next(r["id"] for r in partial_runs if r["path"] == ".github/workflows/ci-integ.yml")
                sibling_run = next(r for r in partial_runs if r["path"] == sibling_path)

                mid_obs = copy.deepcopy(partial_obs)
                mid_runs = copy.deepcopy(partial_runs)
                for r in mid_runs:
                    if r["path"] == fail_path or (sibling_in_progress and r["path"] == sibling_path):
                        r["status"] = "in_progress"
                        r["conclusion"] = None
                for c in mid_obs["statusCheckRollup"]:
                    if c["name"] == agg_name or (sibling_in_progress and c["name"] == sibling_agg_name):
                        c["status"] = "QUEUED"
                        c["conclusion"] = None
                        c["startedAt"] = None
                        c["completedAt"] = None

                # Two mid-flight polls (3 view/runs reads per sync = 6 total;
                # reconcile runs twice per sync, so pending_deployments is read
                # 2 times per sync when ci-integ is in progress = 4 total):
                # stay integrating/running with zero reruns, zero extra ready calls, zero merges.
                pending_path = f"repos/{self.REPO}/actions/runs/{integ_run_id}/pending_deployments"
                if (not ci_fail) or sibling_in_progress:
                    h.queue_api(pending_path, [], [], [], [])
                h.queue_view(self.PR, *([copy.deepcopy(mid_obs)] * 6))
                h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(mid_runs)}] * 6))
                h.sync()
                c_mid1 = h.read_task(self.TASK)
                self.assertEqual((c_mid1["status"], c_mid1["ci_status"]), ("integrating", "running"))
                self.assertEqual(h.rerun_calls, [])
                self.assertEqual(len(h.ready_calls), 1)
                self.assertEqual(h.merge_calls, [])

                h.sync()
                c_mid2 = h.read_task(self.TASK)
                self.assertEqual((c_mid2["status"], c_mid2["ci_status"]), ("integrating", "running"))
                self.assertEqual(h.rerun_calls, [])
                self.assertEqual(len(h.ready_calls), 1)
                self.assertEqual(h.merge_calls, [])

                # Failed run settles to completed/failure -> exactly one rerun on ONLY the failed run.
                settled_obs = copy.deepcopy(partial_obs)
                settled_runs = copy.deepcopy(partial_runs)
                if sibling_in_progress:
                    for r in settled_runs:
                        if r["path"] == sibling_path:
                            r["status"] = "in_progress"
                            r["conclusion"] = None
                    for c in settled_obs["statusCheckRollup"]:
                        if c["name"] == sibling_agg_name:
                            c["status"] = "QUEUED"
                            c["conclusion"] = None
                            c["startedAt"] = None
                            c["completedAt"] = None
                    if ci_fail:
                        h.queue_api(pending_path, [], [])
                h.queue_view(self.PR, *([copy.deepcopy(settled_obs)] * 3))
                h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(settled_runs)}] * 3))
                h.sync()
                self.assertEqual(
                    h.rerun_calls,
                    [["api", "--method", "POST", f"repos/{self.REPO}/actions/runs/{fail_run_id}/rerun-failed-jobs"]],
                )
                c_settled = h.read_task(self.TASK)
                self.assertEqual((c_settled["status"], c_settled["ci_status"]), ("integrating", "running"))
                self.assertEqual(len(h.ready_calls), 1)
                self.assertEqual(h.merge_calls, [])

                # Attempt 2 succeeds alongside original sibling -> success + single merge.
                rec_obs, rec_runs, _ = self._event_checks_from_real_workflows(
                    self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
                    comments=comments,
                )
                for r in rec_runs:
                    if r["path"] == fail_path:
                        r["id"] = fail_run_id
                        r["run_attempt"] = 2
                        r["html_url"] = f"https://github.com/{self.REPO}/actions/runs/{fail_run_id}"
                    else:
                        r.update(copy.deepcopy(sibling_run))
                fail_wf_name = "CI" if ci_fail else "CI (integration trunk)"
                for c in rec_obs["statusCheckRollup"]:
                    jid = c["detailsUrl"].split("/job/")[1]
                    if c["workflowName"] == fail_wf_name:
                        c["detailsUrl"] = f"https://github.com/{self.REPO}/actions/runs/{fail_run_id}/job/{jid}"
                    else:
                        c["detailsUrl"] = f"{sibling_run['html_url']}/job/{jid}"
                h.queue_view(self.PR, *([copy.deepcopy(rec_obs)] * 4))
                h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(rec_runs)}] * 4))
                h.sync()
                self.assertEqual(len(h.rerun_calls), 1)
                self.assertEqual(len(h.ready_calls), 1)
                self.assertEqual(h.read_task(self.TASK)["ci_status"], "success")
                self.assertEqual(len(h.merge_calls), 1)

        # Subtest G: mid-flight real test failure surfaces immediately with zero reruns.
        with self.subTest(case="mid_flight_real_test_failure_surfaces_immediately"):
            self._reset_harness()
            comments = trigger_approved_ready()
            obs, runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
                comments=comments,
            )
            for r in runs:
                if r["path"] == ".github/workflows/ci.yml":
                    r["status"] = "in_progress"
                    r["conclusion"] = None
            for c in obs["statusCheckRollup"]:
                if c["name"] == "Commit trailers":
                    c["status"] = "COMPLETED"
                    c["conclusion"] = "FAILURE"
                elif c["name"] == "Smoke acceptance":
                    c["status"] = "QUEUED"
                    c["conclusion"] = None
                    c["startedAt"] = None
                    c["completedAt"] = None
            h.queue_view(self.PR, *([copy.deepcopy(obs)] * 2))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(runs)}] * 2))
            h.sync()
            self.assertEqual(h.rerun_calls, [])
            c = h.read_task(self.TASK)
            self.assertEqual((c["status"], c["ci_status"]), ("in_progress", "failure"))
            self.assertEqual(h.merge_calls, [])

        # Subtest H: mid-flight attempt-2 gate failure surfaces immediately with zero extra reruns.
        with self.subTest(case="mid_flight_attempt_2_gate_failure_surfaces_immediately"):
            self._reset_harness()
            comments = trigger_approved_ready()
            partial_obs, partial_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False, base_ref="dev",
                comments=comments, ci_gh_fail=True, integ_gh_fail=False,
            )
            mid_attempt2_obs = copy.deepcopy(partial_obs)
            mid_attempt2_runs = copy.deepcopy(partial_runs)
            for r in mid_attempt2_runs:
                if r["path"] == ".github/workflows/ci.yml":
                    r["status"] = "in_progress"
                    r["conclusion"] = None
                    r["run_attempt"] = 2
            for c in mid_attempt2_obs["statusCheckRollup"]:
                if c["name"] == "Smoke acceptance":
                    c["status"] = "QUEUED"
                    c["conclusion"] = None
                    c["startedAt"] = None
                    c["completedAt"] = None
            h.queue_view(self.PR, *([copy.deepcopy(mid_attempt2_obs)] * 2))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(mid_attempt2_runs)}] * 2))
            h.sync()
            self.assertEqual(h.rerun_calls, [])
            c = h.read_task(self.TASK)
            self.assertEqual((c["status"], c["ci_status"]), ("in_progress", "failure"))
            self.assertEqual(h.merge_calls, [])

    def _cancelled_bridge(self, *, full_sibling: bool = False):
        """An interrupted changes job and unstarted dependants of the waiting bridge."""
        obs, runs = self._draft_fast_ci(self.SHA1, is_draft=False)
        checks = obs["statusCheckRollup"]
        template = checks.pop()
        if full_sibling:
            full, full_runs = self._full_ci(self.SHA1, include_cancelled_drafts=False)
            checks[:] = full["statusCheckRollup"][:3]
            runs[0] = full_runs[0]
        bridge = runs[1]
        bridge["conclusion"] = "cancelled"
        indicators = [
            "Unit test API image", "build", "cross-surface-e2e", "dependency-security",
            "i18n-guard", "iam-negative-matrix", "integration", "lint", "orchestrator-tests",
            "typecheck", "ui-airport-shared-order-e2e", "ui-bureau-acceptance-e2e",
            "ui-route-e2e", "ui-shared-order-e2e",
        ]
        for jid, name in enumerate([
            "candidate", github_bus.TRANSITION_BRIDGE_CHECK_NAME, "changes", "Sync sibling full CI",
            *indicators, "Unit tests", "e2e",
        ], start=5000):
            checks.append({
                **template, "name": name, "detailsUrl": f"{bridge['html_url']}/job/{jid}",
                "conclusion": "SUCCESS" if name == "candidate" else "CANCELLED",
            })
        key = {"pr": self.PR, "head_sha": self.SHA1, "candidate_generation": "gen-1"}
        old = {**key, "head_sha": self.SHA2, "candidate_generation": "previous"}
        entry = {
            "full_ci_attested": key if full_sibling else old,
            "full_ci_trigger": {**(key if full_sibling else old), "pre_existing_run_ids": []},
            "pre_approval_run_ids": {} if full_sibling else {
                f"{self.PR}:{self.SHA1}": [run["id"] for run in runs],
            },
            "partial_draft_reruns": {
                "key": key, "cancelled_run_ids": [bridge["id"]], "retried_run_ids": [],
            },
        }
        path, pages = self.harness.attempt_jobs(obs, bridge)
        for job in pages[0]["jobs"]:
            job["steps"] = [{"conclusion": "cancelled"}] if job["name"] == "changes" else []
        return obs, runs, entry, path, pages

    def _bridge_sync(self, obs, runs, *, reads=3):
        h = self.harness
        h.queue_view(self.PR, *([obs] * reads))
        h.queue_actions_runs(self.SHA1, *([{"workflow_runs": runs}] * reads))
        h.sync()
        state = github_bus.load_bus_state(h.config)
        self.assertIsNone(state["last_error"])
        return h.read_task(self.TASK), state["tasks"][self.TASK]

    def _add_old_cancelled_bridge(self, obs, runs):
        cancelled, (_, old), _, _, _ = self._cancelled_bridge()
        old_url = old["html_url"]
        old.update(id=8102, html_url=f"https://github.com/{self.REPO}/actions/runs/8102",
                   created_at="2026-12-26T16:50:00Z", updated_at="2026-12-26T17:00:00Z")
        runs.append(old)
        obs["statusCheckRollup"].extend(
            {**row, "detailsUrl": row["detailsUrl"].replace(old_url, old["html_url"])}
            for row in cancelled["statusCheckRollup"] if row["detailsUrl"].startswith(old_url + "/")
        )
        return old["id"]

    def test_reapproved_same_sha_promotes_draft_despite_old_cancelled_bridge(self) -> None:
        h = self.harness
        h.write_tasks([self._approved_receipt_task()])
        draft, initial = self._draft_fast_ci(self.SHA1)
        self._bridge_sync(draft, initial)
        self.assertEqual(len(h.ready_calls), 1)

        # First ready event superseded the waiting bridge. Rework returns
        # the PR to draft, then the same SHA is handed off in a new generation.
        obs, runs = self._full_ci(self.SHA1, include_cancelled_drafts=False)
        self._add_old_cancelled_bridge(obs, runs)
        h.write_tasks([self._task(status="in_progress")])
        _, saved = self._bridge_sync(obs, runs, reads=1)
        self.assertNotIn("full_ci_trigger", saved)
        self.assertIn("--undo", h.ready_calls[-1])
        obs["isDraft"] = True
        handoff = {**self._task()["candidate_review_handoff"], "candidate_generation": "gen-2"}
        h.write_tasks([self._task(candidate_generation="gen-2", candidate_review_handoff=handoff)])
        card, _ = self._bridge_sync(obs, runs)
        self.assertEqual(card["status"], "review")
        self.assertEqual(len(h.ready_calls), 2)
        task = self._approved_receipt_task(approved_at="2026-12-26T18:00:00Z",
                                           candidate_generation="gen-2", candidate_review_handoff=handoff)
        task["worker_outcomes"]["approve-1"]["candidate_generation"] = "gen-2"
        h.write_tasks([task])
        for draft in (True, False, False):
            card, saved = self._bridge_sync({**obs, "isDraft": draft}, runs)
            self.assertEqual((card["status"], card["ci_status"]), ("integrating", "running"))
            self.assertEqual(["--undo" in call for call in h.ready_calls], [False, True, False])
            self.assertEqual(saved["full_ci_trigger"]["candidate_generation"], "gen-2")
            self.assertTrue({r["id"] for r in runs}.issubset(saved["full_ci_trigger"]["pre_existing_run_ids"]))
            self.assertEqual(len(h.comment_calls), 3)  # approval, revocation, fresh approval
            self.assertFalse(h.merge_calls or h.rerun_calls or h.cancel_calls)

    def test_newer_draft_checks_supersede_cancelled_bridge_before_ready_cycle(self) -> None:
        h = self.harness
        for receipt in (False, True):
            with self.subTest(receipt=receipt):
                self._reset_harness()
                obs, runs = self._draft_fast_ci(self.SHA1, is_draft=False)
                old_id = self._add_old_cancelled_bridge(obs, runs)
                if receipt:
                    _, _, entry, _, _ = self._cancelled_bridge()
                    entry["partial_draft_reruns"]["cancelled_run_ids"] = [old_id]
                    github_bus.save_bus_state(h.config, {"tasks": {self.TASK: entry}})
                h.write_tasks([self._approved_receipt_task()])
                for _ in range(3):
                    card, saved = self._bridge_sync(obs, runs)
                    self.assertEqual((card["status"], card["ci_status"]), ("integrating", "running"))
                    self.assertEqual(["--undo" in call for call in h.ready_calls], [True, False])
                    self.assertIn(old_id, saved["full_ci_trigger"]["pre_existing_run_ids"])
                    self.assertEqual(len(h.comment_calls), 1)
                    self.assertFalse(h.merge_calls or h.rerun_calls or h.cancel_calls)

    def test_partial_bridge_read_cannot_cycle_on_fast_sibling_alone(self) -> None:
        h = self.harness
        for case in ("missing_pr_link_without_receipt", "missing_run_with_receipt"):
            with self.subTest(case=case):
                self._reset_harness()
                obs, runs, entry, _, _ = self._cancelled_bridge()
                if case == "missing_pr_link_without_receipt":
                    # The active cancelled check is visible but absent from
                    # the PR-linked runs used to classify draft-only checks.
                    runs[1]["pull_requests"] = []
                    entry.pop("partial_draft_reruns")
                else:
                    runs.pop()
                    del obs["statusCheckRollup"][3:]
                h.write_tasks([self._approved_receipt_task()])
                github_bus.save_bus_state(h.config, {"tasks": {self.TASK: entry}})
                card, saved = self._bridge_sync(obs, runs)
                self.assertNotEqual(card.get("ci_status"), "success")
                self.assertEqual(saved["full_ci_trigger"], entry["full_ci_trigger"])
                self.assertFalse(h.ready_calls or h.comment_calls or h.merge_calls or h.rerun_calls or h.cancel_calls)

    def test_interrupted_bridge_cycle_resumes_after_undo(self) -> None:
        h = self.harness
        h.config["github_bus"]["offline_backoff_seconds"] = 0
        for failure in ("comment_502", "ready_502", "stop_before_comment", "stop_before_ready",
                        "stop_before_ready_stale_read", "stop_before_ready_new_failure"):
            with self.subTest(failure=failure):
                self._reset_harness()
                obs, runs, entry, path, pages = self._cancelled_bridge()
                h.write_tasks([self._approved_receipt_task()])
                github_bus.save_bus_state(h.config, {"tasks": {self.TASK: entry}})
                h.queue_api(path, pages, pages, pages, pages)

                def interrupt(args, **kwargs):
                    target = ["issue", "comment"] if "comment" in failure else ["pr", "ready"]
                    if args[:2] == target and "--undo" not in args:
                        if failure.startswith("stop"):
                            raise KeyboardInterrupt()
                        return subprocess.CompletedProcess(args, 1, "", "HTTP 502: Bad Gateway")
                    return h._gh_process(args, **kwargs)

                h.queue_view(self.PR, obs, obs)
                h.queue_actions_runs(self.SHA1, *([{"workflow_runs": runs}] * 2))
                with mock.patch.object(github_bus, "run_gh_process", side_effect=interrupt):
                    if failure.startswith("stop"):
                        with self.assertRaises(KeyboardInterrupt):
                            h.sync()
                    else:
                        h.sync()
                        self.assertIn("HTTP 502", github_bus.load_bus_state(h.config)["last_error"])
                self.assertEqual(["--undo" in call for call in h.ready_calls], [True])
                if failure.endswith("new_failure"):
                    runs[0]["conclusion"] = "failure"
                    obs["statusCheckRollup"][0]["conclusion"] = "FAILURE"
                    card, _ = self._bridge_sync({**obs, "isDraft": True}, runs)
                    self.assertEqual((card["status"], card["ci_status"]), ("in_progress", "failure"))
                    self.assertEqual(["--undo" in call for call in h.ready_calls], [True])
                    self.assertFalse(h.rerun_calls or h.merge_calls or h.cancel_calls)
                    continue
                if failure.endswith("stale_read"):
                    card, _ = self._bridge_sync(obs, runs)
                    self.assertEqual((card["status"], card["ci_status"]), ("integrating", "running"))
                    self.assertEqual(["--undo" in call for call in h.ready_calls], [True])
                for draft in (True, True, False, False):
                    card, saved = self._bridge_sync({**obs, "isDraft": draft}, runs)
                    self.assertEqual((card["status"], card["ci_status"]), ("integrating", "running"))
                    self.assertEqual(saved["full_ci_attested"], entry["partial_draft_reruns"]["key"])
                    self.assertEqual(len(h.comment_calls), 1)
                    self.assertEqual(["--undo" in call for call in h.ready_calls], [True, False])
                    self.assertFalse(h.rerun_calls or h.merge_calls or h.cancel_calls)

    def test_persistent_draft_after_trigger_recovers_once_and_excludes_old_green_runs(self) -> None:
        h = self.harness
        obs, runs = self._full_ci(self.SHA1, include_cancelled_drafts=False)
        key = {"pr": self.PR, "head_sha": self.SHA1, "candidate_generation": "gen-1"}
        h.write_tasks([self._approved_receipt_task()])
        github_bus.save_bus_state(h.config, {"tasks": {self.TASK: {
            "full_ci_attested": key, "full_ci_trigger": {**key, "pre_existing_run_ids": [8102]},
        }}})
        draft = {**obs, "isDraft": True}
        for _ in range(github_bus.MAX_GATE_RERUN_PROPAGATION_POLLS):
            card, _ = self._bridge_sync(draft, runs)
            self.assertEqual((card["status"], card["ci_status"]), ("integrating", "running"))
            self.assertFalse(h.ready_calls or h.comment_calls or h.merge_calls)

        card, saved = self._bridge_sync(draft, runs)
        self.assertEqual(h.ready_calls, [["pr", "ready", str(self.PR), "--repo", self.REPO]])
        self.assertEqual(saved["full_ci_trigger"]["pre_existing_run_ids"], [8102, 9201, 9202])
        for _ in range(github_bus.MAX_GATE_RERUN_PROPAGATION_POLLS + 1):
            card, _ = self._bridge_sync(draft, runs)
        self.assertIn("still a draft", card["next"])
        card, _ = self._bridge_sync(obs, runs)
        self.assertNotIn("still a draft", card["next"])
        self.assertEqual((card["status"], card["ci_status"]), ("integrating", "running"))
        self.assertEqual(len(h.ready_calls), 1)
        self.assertFalse(h.comment_calls or h.merge_calls or h.cancel_calls or h.rerun_calls)

    def test_persistent_stale_draft_never_repeats_verified_bridge_retry(self) -> None:
        h = self.harness
        obs, runs, entry, path, pages = self._cancelled_bridge()
        h.write_tasks([self._approved_receipt_task()])
        github_bus.save_bus_state(h.config, {"tasks": {self.TASK: entry}})
        h.queue_api(path, pages)
        self._bridge_sync(obs, runs)
        # No post-trigger runs at all. Report the stall instead of cycling
        # the same cancelled attempt again, even after a long propagation lag.
        for _ in range(github_bus.MAX_GATE_RERUN_PROPAGATION_POLLS + 2):
            card, _ = self._bridge_sync({**obs, "isDraft": True}, runs)
        self.assertIn("still a draft", card["next"])
        self.assertEqual(["--undo" in call for call in h.ready_calls], [True, False])
        self.assertEqual(len(h.comment_calls), 1)
        self.assertFalse(h.merge_calls or h.cancel_calls or h.rerun_calls)
        # GitHub may temporarily drop all checks. Keep the reason visible
        # even when the board's CI state changes from running to queued.
        h.queue_view(self.PR, *([{**obs, "isDraft": True, "statusCheckRollup": []}] * 3))
        h.sync()
        card = h.read_task(self.TASK)
        self.assertEqual(card["ci_status"], "queued")
        self.assertIn("still a draft", card["next"])
        self.assertEqual(len(h.ready_calls), 2)

    def test_resumed_approved_bridge_waits_for_new_checks_before_restoring_integration(self) -> None:
        h = self.harness
        obs, runs, entry, path, pages = self._cancelled_bridge()
        task = self._approved_receipt_task(status="in_progress", ci_status="failure", ci_sha=self.SHA1,
                                           ci_run_url=obs["statusCheckRollup"][4]["detailsUrl"])
        h.write_tasks([task])
        github_bus.save_bus_state(h.config, {"tasks": {self.TASK: entry}})
        subprocess.run(["git", "branch", self.BRANCH, self.SHA1], cwd=h.root, check=True, timeout=5)
        # Exercise actual board commands inside the harness's temporary repo.
        with mock.patch.dict(os.environ, {"PATH": os.environ["PATH"]}, clear=True):
            result = github_bus.run_task_board_command(
                h.config, "blocker", [self.TASK, "CI bridge", task["reviewer"]], environ={"AI_NAME": task["owner"]},
            )
            self.assertTrue(result.ok, result.error)
            self.assertFalse(github_bus.reconcile_candidate_lifecycle(
                h.config, github_bus.load_bus_state(h.config), github_bus.load_status(h.config), self.REPO,
                runtime_state={},
            ))
            self.assertEqual(h.read_task(self.TASK)["status"], "blocked")
            result = github_bus.run_task_board_command(
                h.config, "resume-blocked", [self.TASK, "in_progress", "Verified bridge fix installed"],
                environ={"AI_NAME": "Supervisor"},
            )
            self.assertTrue(result.ok, result.error)
        h.queue_api(path, pages)
        for _ in range(3):
            card, saved = self._bridge_sync(obs, runs, reads=1)
            self.assertEqual((card["status"], card["ci_status"]), ("in_progress", "failure"))
            self.assertEqual(card["candidate_review_handoff"], task["candidate_review_handoff"])
            self.assertEqual(["--undo" in call for call in h.ready_calls], [True, False])
            self.assertEqual(len(h.comment_calls), 1)
            self.assertEqual(saved["full_ci_attested"], entry["partial_draft_reruns"]["key"])
            self.assertFalse(h.rerun_calls or h.cancel_calls or h.merge_calls)

        full, fresh = self._full_ci(self.SHA1, include_cancelled_drafts=False)
        full["statusCheckRollup"].extend(obs["statusCheckRollup"])
        incomplete = copy.deepcopy(full)
        incomplete["statusCheckRollup"].pop(3)
        card, _ = self._bridge_sync(incomplete, runs + fresh, reads=1)
        self.assertEqual(card["status"], "in_progress")
        self.assertFalse(h.merge_calls)
        card, _ = self._bridge_sync(full, runs + fresh, reads=3)
        self.assertEqual((card["status"], card["ci_status"]), ("integrating", "success"))
        self.assertEqual(card["candidate_generation"], task["candidate_generation"])
        self.assertEqual(card["reviewed_sha"], self.SHA1)
        self.assertEqual((len(h.comment_calls), len(h.ready_calls), len(h.merge_calls)), (1, 2, 1))

    def test_retained_bridge_rejects_unrelated_failure_or_superseded_authority(self) -> None:
        h = self.harness
        for case in ("unapproved", "no_receipt", "revoked", "wrong_generation", "other_run",
                     "external", "real_failure", "merge_conflict", "new_local_work"):
            with self.subTest(case=case):
                self._reset_harness()
                obs, runs, entry, path, pages = self._cancelled_bridge()
                task = self._approved_receipt_task(status="in_progress", ci_status="failure", ci_sha=self.SHA1,
                                                   ci_run_url=obs["statusCheckRollup"][4]["detailsUrl"])
                if case == "unapproved":
                    task.pop("reviewed_sha")
                elif case == "no_receipt":
                    task["worker_outcomes"] = {}
                elif case == "revoked":
                    task["worker_outcomes"]["reopen"] = {"command": "reopen", "candidate_generation": "gen-1"}
                elif case == "wrong_generation":
                    entry["partial_draft_reruns"]["key"]["candidate_generation"] = "older"
                elif case == "other_run":
                    task["ci_run_url"] = runs[0]["html_url"]
                elif case == "external":
                    entry.pop("partial_draft_reruns")
                elif case == "real_failure":
                    pages[0]["jobs"][-1]["conclusion"] = "failure"
                elif case == "merge_conflict":
                    obs["mergeStateStatus"] = "DIRTY"
                elif case == "new_local_work":
                    subprocess.run(["git", "branch", self.BRANCH, self.SHA2], cwd=h.root, check=True, timeout=5)
                h.write_tasks([task])
                github_bus.save_bus_state(h.config, {"tasks": {self.TASK: entry}})
                h.queue_api(path, pages, pages)
                card, _ = self._bridge_sync(obs, runs, reads=1)
                self.assertEqual((card["status"], card["ci_status"]), ("in_progress", "failure"))
                self.assertFalse(h.ready_calls or h.comment_calls or h.rerun_calls or h.cancel_calls or h.merge_calls)

    def test_self_cancelled_bridge_with_draft_sibling_needs_one_new_ready_event(self) -> None:
        h = self.harness
        obs, runs, entry, path, pages = self._cancelled_bridge()
        key = entry["partial_draft_reruns"]["key"]
        h.write_tasks([self._approved_receipt_task()])
        github_bus.save_bus_state(h.config, {"tasks": {self.TASK: entry}})
        h.queue_api(path, pages)
        attempts = set()
        raw = github_bus.candidate_ci_status({**obs, "workflowRuns": runs}, failed_attempts=attempts)
        self.assertEqual((raw[0], attempts), ("failure", {f"{runs[1]['id']}:1"}))

        # Each sync loads the persisted bus state. GitHub may continue to return
        # attempt 1, even the temporary draft state, before the new runs appear.
        for draft in (False, False, True, False):
            card, saved = self._bridge_sync({**obs, "isDraft": draft}, runs)
            self.assertEqual((card["status"], card.get("ci_status")), ("integrating", "running"))
            self.assertEqual(saved["full_ci_attested"], key)
            self.assertEqual(saved["full_ci_trigger"], {
                **key, "pre_existing_run_ids": sorted(run["id"] for run in runs),
            })
            self.assertEqual(len(h.comment_calls), 1)
            self.assertIn(github_bus.FULL_CI_APPROVAL_MARKER_FMT.format(pr=self.PR, sha=self.SHA1),
                          h.comment_calls[0][-1])
            self.assertEqual(h.ready_calls, [
                ["pr", "ready", str(self.PR), "--undo", "--repo", self.REPO],
                ["pr", "ready", str(self.PR), "--repo", self.REPO],
            ])
            self.assertFalse(h.cancel_calls or h.rerun_calls or h.merge_calls)
        full, fresh = self._full_ci(self.SHA1, include_cancelled_drafts=False)
        card, _ = self._bridge_sync(full, fresh, reads=4)
        self.assertEqual(card["ci_status"], "success")
        self.assertEqual(len(h.merge_calls), 1)
        h.ready_calls.clear()
        h.merge_calls.clear()
        self._assert_merged_receipt(full, fresh, self._merged_gate_evidence(full, fresh), accepted=True)

    def test_self_cancelled_bridge_retries_only_the_post_trigger_attempt(self) -> None:
        h = self.harness
        obs, runs, entry, path, pages = self._cancelled_bridge(full_sibling=True)
        bridge = runs[1]
        rid = bridge["id"]
        entry.pop("partial_draft_reruns")
        h.write_tasks([self._approved_receipt_task()])
        github_bus.save_bus_state(h.config, {"tasks": {self.TASK: entry}})
        waiting = copy.deepcopy(obs)
        waiting["statusCheckRollup"] = waiting["statusCheckRollup"][:5]
        waiting["statusCheckRollup"][-1].update(status="WAITING", conclusion=None)
        waiting_runs = [runs[0], {**bridge, "status": "waiting", "conclusion": None}]
        for _ in range(2):
            card, saved = self._bridge_sync(waiting, waiting_runs)
            self.assertEqual(saved["partial_draft_reruns"]["cancelled_run_ids"], [rid])
            self.assertFalse(h.rerun_calls)
        endpoint = f"repos/{self.REPO}/actions/runs/{rid}"
        self.assertEqual(h.cancel_calls, [["api", "--method", "POST", f"{endpoint}/cancel"]])
        h.queue_api(path, *([pages] * 6))
        for _ in range(3):
            card, saved = self._bridge_sync(obs, runs)
            self.assertEqual((card["status"], card["ci_status"]), ("integrating", "running"))
            self.assertEqual(saved["partial_draft_reruns"]["retried_run_ids"], [rid])
            self.assertEqual(h.rerun_calls, [["api", "--method", "POST", f"{endpoint}/rerun"]])
            self.assertFalse(h.ready_calls or h.comment_calls or h.merge_calls)

        full, _ = self._full_ci(self.SHA1, include_cancelled_drafts=False)
        full["statusCheckRollup"][-1]["detailsUrl"] = f"{bridge['html_url']}/job/6000"
        second = [runs[0], {**bridge, "run_attempt": 2, "conclusion": "success"}]
        card, _ = self._bridge_sync(full, second, reads=4)
        self.assertEqual(card["ci_status"], "success")
        self.assertEqual(len(h.merge_calls), 1)
        self.assertEqual((len(h.cancel_calls), len(h.rerun_calls)), (1, 1))
        # A late first-attempt observation must not cause a second cancel.
        self._bridge_sync(waiting, waiting_runs)
        self.assertEqual((len(h.cancel_calls), len(h.rerun_calls)), (1, 1))

    def test_bridge_retry_receipts_survive_interruption_before_end_of_sync(self) -> None:
        h = self.harness
        for full_sibling in (False, True):
            with self.subTest(full_sibling=full_sibling):
                self._reset_harness()
                obs, runs, entry, path, pages = self._cancelled_bridge(full_sibling=full_sibling)
                h.write_tasks([self._approved_receipt_task()])
                github_bus.save_bus_state(h.config, {"tasks": {self.TASK: entry}})
                h.queue_api(path, pages, pages, pages)
                log = github_bus.write_activity_log

                def interrupt_after_write(config, event):
                    if event["type"] in {
                        "github_candidate_partial_draft_rerun_requested", "github_review_pr_full_ci_retriggered",
                    }:
                        raise KeyboardInterrupt()
                    return log(config, event)

                with mock.patch.object(github_bus, "write_activity_log", side_effect=interrupt_after_write):
                    with self.assertRaises(KeyboardInterrupt):
                        self._bridge_sync(obs, runs)
                h.view_scripts.clear()
                h.actions_scripts.clear()
                card, _ = self._bridge_sync(obs, runs)
                self.assertEqual((card["status"], card["ci_status"]), ("integrating", "running"))
                self.assertEqual(
                    (len(h.comment_calls), len(h.ready_calls), len(h.rerun_calls)),
                    (0, 0, 1) if full_sibling else (1, 2, 0),
                )
                self.assertFalse(h.cancel_calls or h.merge_calls)

    def test_cancelled_bridge_requires_ownership_approval_and_no_real_failures(self) -> None:
        h = self.harness
        for case in (
            "external", "wrong_run", "wrong_generation", "wrong_sha", "wrong_pr", "wrong_branch",
            "wrong_run_branch", "wrong_workflow", "second_attempt", "no_bridge", "no_gate", "missing_sibling",
            "no_approval", "stale_approval", "revoked", "wrong_handoff", "wrong_reviewer",
            "run_failed", "sibling_failed", "fast_check_failed", "other_workflow_failed", "prior_full_failure",
            "job_failed", "job_ran", "job_pending", "job_timed_out", "job_steps", "changes_failed",
            "hidden_failure", "different_attempt", "missing_jobs", "incomplete_jobs",
        ):
            with self.subTest(case=case):
                self._reset_harness()
                task = self._approved_receipt_task()
                obs, runs, entry, path, pages = self._cancelled_bridge()
                stored = entry["partial_draft_reruns"]
                checks = obs["statusCheckRollup"]
                lint = next(row for row in checks if row["name"] == "lint")
                jobs = pages[0]["jobs"]
                if case == "external":
                    del entry["partial_draft_reruns"]
                elif case == "wrong_run":
                    stored["cancelled_run_ids"] = [runs[0]["id"]]
                elif case == "wrong_generation":
                    stored["key"]["candidate_generation"] = "previous"
                elif case == "wrong_sha":
                    stored["key"]["head_sha"] = self.SHA2
                elif case == "wrong_pr":
                    runs[1]["pull_requests"] = [{"number": self.PR + 1}]
                elif case == "wrong_branch":
                    obs["headRefName"] = "foreign"
                elif case == "wrong_run_branch":
                    runs[1]["head_branch"] = "foreign"
                elif case == "wrong_workflow":
                    runs[1]["path"] = ".github/workflows/unrelated.yml"
                elif case == "second_attempt":
                    runs[1]["run_attempt"] = 2
                elif case == "no_bridge":
                    checks[:] = [row for row in checks if row["name"] != github_bus.TRANSITION_BRIDGE_CHECK_NAME]
                elif case == "no_gate":
                    checks[:] = [row for row in checks if row["name"] != "candidate"]
                elif case == "missing_sibling":
                    runs.pop(0)
                    del checks[:3]
                elif case == "no_approval":
                    task["worker_outcomes"] = {}
                elif case == "stale_approval":
                    task["worker_outcomes"]["approve-1"]["candidate_generation"] = "previous"
                elif case == "revoked":
                    task["worker_outcomes"]["reopen"] = {"command": "reopen", "candidate_generation": "gen-1"}
                elif case == "wrong_handoff":
                    task["candidate_review_handoff"]["candidate_generation"] = "previous"
                elif case == "wrong_reviewer":
                    task["worker_outcomes"]["approve-1"]["agent"] = task["owner"]
                elif case == "run_failed":
                    runs[1]["conclusion"] = "failure"
                elif case == "sibling_failed":
                    runs[0]["conclusion"] = "failure"
                elif case == "fast_check_failed":
                    checks[0]["conclusion"] = "FAILURE"
                elif case == "other_workflow_failed":
                    runs.append({**runs[0], "id": 9900, "workflow_id": 900, "name": "Other",
                                 "path": ".github/workflows/other.yml", "conclusion": "failure"})
                elif case == "prior_full_failure":
                    url = f"https://github.com/{self.REPO}/actions/runs/9000"
                    runs.append({**runs[1], "id": 9000, "html_url": url, "conclusion": "failure"})
                    checks.append({**lint, "detailsUrl": f"{url}/job/4999", "conclusion": "FAILURE"})
                elif case == "job_failed":
                    lint["conclusion"] = "FAILURE"
                elif case == "job_ran":
                    lint["conclusion"] = "SUCCESS"
                elif case == "job_pending":
                    lint.update(status="IN_PROGRESS", conclusion=None)
                elif case == "job_timed_out":
                    lint["conclusion"] = "TIMED_OUT"
                elif case == "job_steps":
                    next(j for j in jobs if j["name"] == "lint")["steps"] = [{"conclusion": "cancelled"}]
                elif case == "changes_failed":
                    next(j for j in jobs if j["name"] == "changes")["steps"] = [{"conclusion": "failure"}]
                elif case == "hidden_failure":
                    jobs[-1]["conclusion"] = "failure"
                    checks.pop()
                elif case == "different_attempt":
                    jobs[-1]["run_attempt"] = 2
                elif case == "missing_jobs":
                    pages = []
                elif case == "incomplete_jobs":
                    jobs.pop()
                h.write_tasks([task])
                github_bus.save_bus_state(h.config, {"tasks": {self.TASK: entry}})
                h.queue_api(path, pages, pages)
                card, saved = self._bridge_sync(obs, runs)
                self.assertFalse(h.comment_calls or h.ready_calls or h.rerun_calls or h.cancel_calls or h.merge_calls)
                self.assertEqual(saved["full_ci_trigger"], entry["full_ci_trigger"])
                if case in {"wrong_branch", "wrong_run_branch"}:
                    self.assertNotEqual(card.get("ci_status"), "success")
                else:
                    self.assertEqual((card["status"], card.get("ci_status")), ("in_progress", "failure"))

    def test_single_side_attestation_comment_lag_recovers_only_draft_workflow_and_merges_once(self) -> None:
        h = self.harness

        def trigger_approved_ready() -> list[dict[str, Any]]:
            h.write_tasks([self._task(
                status="integrating", reviewed_sha=self.SHA1,
                required_acceptance=["same_sha_independent_review_ci_dev_merge"],
            )])
            draft_obs, draft_runs = self._draft_fast_ci(self.SHA1, is_draft=True)
            h.queue_view(self.PR, *([copy.deepcopy(draft_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(draft_runs)}] * 3))
            h.sync()
            self.assertEqual(h.ready_calls, [["pr", "ready", str(self.PR), "--repo", self.REPO]])
            self.assertEqual(len(h.comment_calls), 1)
            return [{
                "id": 1, "author_association": "OWNER",
                "created_at": "2026-12-26T17:14:59Z", "body": h.comment_calls[0][-1],
            }]

        def merge_attempt2(full_obs: dict[str, Any], full_runs: list[dict[str, Any]], rerun_run: dict[str, Any], kept_run: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
            out_obs = copy.deepcopy(full_obs)
            out_runs = copy.deepcopy(full_runs)
            is_ci = rerun_run["path"] == ".github/workflows/ci.yml"
            for r in out_runs:
                if r["path"] == rerun_run["path"]:
                    r["id"] = rerun_run["id"]
                    r["run_attempt"] = 2
                    r["html_url"] = rerun_run["html_url"]
                else:
                    r.update(copy.deepcopy(kept_run))
            for c in out_obs["statusCheckRollup"]:
                jid = c["detailsUrl"].split("/job/")[1]
                if (c["workflowName"] == "CI") == is_ci:
                    c["detailsUrl"] = f"{rerun_run['html_url']}/job/{jid}"
                else:
                    c["detailsUrl"] = f"{kept_run['html_url']}/job/{jid}"
            return out_obs, out_runs

        # Subtest A: CI misses attestation comment; Integ sees OWNER comment and completes full CI.
        with self.subTest(side="ci_misses_comment"):
            self._reset_harness()
            comments = trigger_approved_ready()
            ci_miss_obs, ci_miss_runs, ci_miss_meta = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=[], include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
            )
            int_ok_obs, int_ok_runs, int_ok_meta = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=comments, include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
            )
            self.assertEqual((ci_miss_meta["ci_run_full_ci"], int_ok_meta["integ_run_full_ci"]), ("false", "true"))
            part_obs = copy.deepcopy(ci_miss_obs)
            part_obs["statusCheckRollup"] = copy.deepcopy(ci_miss_obs["statusCheckRollup"][:3] + int_ok_obs["statusCheckRollup"][3:])
            part_runs = [copy.deepcopy(ci_miss_runs[0]), copy.deepcopy(int_ok_runs[1])]
            ci_run, integ_run = part_runs[0], part_runs[1]

            # Sync 1: reruns ONLY draft-only ci.yml once; ready=1, merge=0.
            h.queue_view(self.PR, *([copy.deepcopy(part_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(part_runs)}] * 3))
            h.sync()
            self.assertEqual(h.rerun_calls, [["api", "--method", "POST", f"repos/{self.REPO}/actions/runs/{ci_run['id']}/rerun"]])
            self.assertEqual(h.cancel_calls, [])
            self.assertEqual(len(h.ready_calls), 1)
            self.assertEqual(h.merge_calls, [])
            tk = h.read_task(self.TASK)
            self.assertEqual((tk["status"], tk["ci_status"]), ("integrating", "running"))

            # Sync 2: propagation lag (still attempt 1) -> zero extra reruns.
            h.queue_view(self.PR, *([copy.deepcopy(part_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(part_runs)}] * 3))
            h.sync()
            self.assertEqual(len(h.rerun_calls), 1)
            self.assertEqual(h.merge_calls, [])

            # Sync 3: ci.yml attempt 2 succeeds with visible comment alongside original ci-integ -> single merge.
            full_obs, full_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=comments, run_created_at="2026-12-26T17:15:00Z",
            )
            rec_obs, rec_runs = merge_attempt2(full_obs, full_runs, ci_run, integ_run)
            self.assertEqual(
                {c["name"] for c in rec_obs["statusCheckRollup"]},
                {"Commit trailers", "Runtime mirror guard", "Smoke acceptance", "ci-integ"},
            )
            self.assertEqual(len(rec_obs["statusCheckRollup"]), 4)
            h.queue_view(self.PR, *([copy.deepcopy(rec_obs)] * 4))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(rec_runs)}] * 4))
            h.sync()
            self.assertEqual(len(h.rerun_calls), 1)
            self.assertEqual(len(h.ready_calls), 1)
            self.assertEqual(h.read_task(self.TASK)["ci_status"], "success")
            self.assertEqual(
                h.merge_calls,
                [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
            )

        # Subtest B: CI sees OWNER comment; Integ misses comment and parks on waiting approval-bridge.
        with self.subTest(side="integ_misses_comment_waiting"):
            self._reset_harness()
            comments = trigger_approved_ready()
            ci_ok_obs, ci_ok_runs, ci_ok_meta = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=comments, include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
            )
            int_miss_obs, int_miss_runs, int_miss_meta = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=[], include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
            )
            self.assertEqual((ci_ok_meta["ci_run_full_ci"], int_miss_meta["integ_run_full_ci"]), ("true", "false"))
            self.assertEqual(int_miss_runs[1]["status"], "waiting")
            part_obs = copy.deepcopy(ci_ok_obs)
            part_obs["statusCheckRollup"] = copy.deepcopy(ci_ok_obs["statusCheckRollup"][:3] + int_miss_obs["statusCheckRollup"][3:])
            part_runs = [copy.deepcopy(ci_ok_runs[0]), copy.deepcopy(int_miss_runs[1])]
            ci_run, integ_run = part_runs[0], part_runs[1]

            # Sync 1: does NOT approve pending_deployments; cancels waiting approval-bridge run once.
            h.queue_view(self.PR, *([copy.deepcopy(part_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(part_runs)}] * 3))
            h.sync()
            self.assertEqual(h.cancel_calls, [["api", "--method", "POST", f"repos/{self.REPO}/actions/runs/{integ_run['id']}/cancel"]])
            self.assertEqual(h.rerun_calls, [])
            self.assertEqual(len(h.ready_calls), 1)
            self.assertEqual(h.merge_calls, [])

            # Sync 2: cancelled waiting bridge with REAL ci-integ name/if/Aggregate -> SKIPPED draft checkpoint,
            # keeps integrating/running, and reruns ONLY ci-integ once (never touches completed ci.yml).
            cancelled_agg = self._ci_integ_check_from_real_workflow(
                integ_run, event_action="ready_for_review", is_draft=False,
                cand_result="success", cand_full_ci="false", needs_approval_wait="true",
                bridge_result="cancelled", bridge_full_ci="", cancelled=True,
            )
            self.assertEqual((cancelled_agg["name"], cancelled_agg["conclusion"]), ("ci-integ (draft checkpoint)", "SKIPPED"))
            cancelled_obs = copy.deepcopy(part_obs)
            cancelled_runs = copy.deepcopy(part_runs)
            cancelled_runs[1]["status"] = "completed"
            cancelled_runs[1]["conclusion"] = "cancelled"
            cancelled_obs["statusCheckRollup"] = [
                {**c, "status": "COMPLETED", "conclusion": "CANCELLED"}
                if c["name"] == "Await local approval (transition bridge)" else c
                for c in cancelled_obs["statusCheckRollup"]
            ] + [cancelled_agg]
            h.queue_view(self.PR, *([copy.deepcopy(cancelled_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(cancelled_runs)}] * 3))
            h.sync()
            self.assertEqual(len(h.cancel_calls), 1)
            self.assertEqual(h.rerun_calls, [["api", "--method", "POST", f"repos/{self.REPO}/actions/runs/{integ_run['id']}/rerun"]])
            self.assertEqual(len(h.ready_calls), 1)
            self.assertEqual(h.merge_calls, [])
            tk2 = h.read_task(self.TASK)
            self.assertEqual((tk2["status"], tk2["ci_status"]), ("integrating", "running"))

            # Sync 3: ci-integ attempt 2 passes alongside original ci.yml -> single merge.
            full_obs, full_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=comments, run_created_at="2026-12-26T17:15:00Z",
            )
            rec_obs, rec_runs = merge_attempt2(full_obs, full_runs, integ_run, ci_run)
            self.assertEqual(len(rec_obs["statusCheckRollup"]), 4)
            h.queue_view(self.PR, *([copy.deepcopy(rec_obs)] * 4))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(rec_runs)}] * 4))
            h.sync()
            self.assertEqual(len(h.cancel_calls), 1)
            self.assertEqual(len(h.rerun_calls), 1)
            self.assertEqual(len(h.ready_calls), 1)
            self.assertEqual(
                h.merge_calls,
                [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
            )

        # Subtest C: CI sees OWNER comment; Integ misses comment with status="completed".
        with self.subTest(side="integ_misses_comment_completed"):
            self._reset_harness()
            comments = trigger_approved_ready()
            ci_ok_obs, ci_ok_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=comments, include_waiting_bridge=False, run_created_at="2026-12-26T17:15:00Z",
            )
            int_miss_obs, int_miss_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="synchronize", is_draft=False,
                comments=[], include_waiting_bridge=False, run_created_at="2026-12-26T17:15:00Z",
            )
            part_obs = copy.deepcopy(ci_ok_obs)
            part_obs["statusCheckRollup"] = copy.deepcopy(ci_ok_obs["statusCheckRollup"][:3] + int_miss_obs["statusCheckRollup"][3:])
            part_runs = [copy.deepcopy(ci_ok_runs[0]), copy.deepcopy(int_miss_runs[1])]
            ci_run, integ_run = part_runs[0], part_runs[1]
            h.queue_view(self.PR, *([copy.deepcopy(part_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(part_runs)}] * 3))
            h.sync()
            self.assertEqual(h.cancel_calls, [])
            self.assertEqual(h.rerun_calls, [["api", "--method", "POST", f"repos/{self.REPO}/actions/runs/{integ_run['id']}/rerun"]])
            self.assertEqual(len(h.ready_calls), 1)
            self.assertEqual(h.merge_calls, [])

            full_obs, full_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=comments, run_created_at="2026-12-26T17:15:00Z",
            )
            rec_obs, rec_runs = merge_attempt2(full_obs, full_runs, integ_run, ci_run)
            h.queue_view(self.PR, *([copy.deepcopy(rec_obs)] * 4))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(rec_runs)}] * 4))
            h.sync()
            self.assertEqual(len(h.rerun_calls), 1)
            self.assertEqual(len(h.ready_calls), 1)
            self.assertEqual(
                h.merge_calls,
                [["pr", "merge", str(self.PR), "--repo", self.REPO, "--auto", "--squash"]],
            )

        # Negative control 1: unapproved review task with partial draft checks never reruns/cancels/merges.
        with self.subTest(control="unapproved_review_no_action"):
            self._reset_harness()
            h.write_tasks([self._task(status="review")])
            ci_miss_obs, ci_miss_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=[], include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
            )
            int_ok_obs, int_ok_runs, _ = self._event_checks_from_real_workflows(
                self.SHA1, event_action="ready_for_review", is_draft=False,
                comments=[{
                    "id": 1, "author_association": "OWNER", "created_at": "2026-12-26T17:14:59Z",
                    "body": f"{github_bus.COMMENT_MARKER}\n{github_bus.FULL_CI_APPROVAL_MARKER_FMT.format(pr=self.PR, sha=self.SHA1)}",
                }],
                include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
            )
            part_obs = copy.deepcopy(ci_miss_obs)
            part_obs["statusCheckRollup"] = copy.deepcopy(ci_miss_obs["statusCheckRollup"][:3] + int_ok_obs["statusCheckRollup"][3:])
            part_runs = [copy.deepcopy(ci_miss_runs[0]), copy.deepcopy(int_ok_runs[1])]
            h.queue_view(self.PR, *([copy.deepcopy(part_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(part_runs)}] * 3))
            h.sync()
            self.assertEqual(h.rerun_calls, [])
            self.assertEqual(h.cancel_calls, [])
            self.assertEqual(h.merge_calls, [])

        # Negative control 2: push to SHA2 invalidates SHA1 approval -> zero reruns/cancels/merges.
        with self.subTest(control="sha2_push_invalidates"):
            self._reset_harness()
            trigger_approved_ready()
            sha2_obs, sha2_runs, _ = self._event_checks_from_real_workflows(
                self.SHA2, event_action="synchronize", is_draft=False,
                comments=[], run_created_at="2026-12-26T17:20:00Z",
            )
            h.queue_view(self.PR, *([copy.deepcopy(sha2_obs)] * 4))
            h.queue_actions_runs(self.SHA2, *([{"workflow_runs": copy.deepcopy(sha2_runs)}] * 4))
            h.sync()
            self.assertEqual(h.rerun_calls, [])
            self.assertEqual(h.cancel_calls, [])
            self.assertEqual(h.merge_calls, [])
            self.assertEqual(h.read_task(self.TASK)["status"], "in_progress")

    def test_release_ui_e2e_guards_early_ultra_early_late_cold_bridge_and_allows_legacy_ui(self) -> None:
        h = self.harness

        def trigger_approved_ready() -> list[dict[str, Any]]:
            h.write_tasks([self._task(
                status="integrating", reviewed_sha=self.SHA1,
                required_acceptance=["same_sha_independent_review_ci_dev_merge"],
            )])
            draft_obs, draft_runs = self._draft_fast_ci(self.SHA1, is_draft=True)
            h.queue_view(self.PR, *([copy.deepcopy(draft_obs)] * 3))
            h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(draft_runs)}] * 3))
            h.sync()
            self.assertEqual(len(h.ready_calls), 1)
            return [{
                "id": 1, "author_association": "OWNER",
                "created_at": "2026-12-26T17:14:59Z", "body": h.comment_calls[0][-1],
            }]

        # 1. Early observation (no `ci-integ (draft checkpoint)`, bridge WAITING, candidate SUCCESS, changes IN_PROGRESS)
        #    and 2. Late observation (with `ci-integ (draft checkpoint)`): neither approves; both cancel+rerun 9302 once, ready=1, merge once.
        for timing in ("early_no_aggregate", "late_with_aggregate"):
            with self.subTest(case=timing):
                self._reset_harness()
                h = self.harness
                comments = trigger_approved_ready()
                ci_ok_obs, ci_ok_runs, _ = self._event_checks_from_real_workflows(
                    self.SHA1, event_action="ready_for_review", is_draft=False,
                    comments=comments, include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
                )
                int_miss_obs, int_miss_runs, _ = self._event_checks_from_real_workflows(
                    self.SHA1, event_action="ready_for_review", is_draft=False,
                    comments=[], include_waiting_bridge=True, run_created_at="2026-12-26T17:15:00Z",
                )
                ir = int_miss_runs[1]
                integ_checks = copy.deepcopy(int_miss_obs["statusCheckRollup"][3:])
                if timing == "early_no_aggregate":
                    integ_checks = [c for c in integ_checks if c["name"] != "ci-integ (draft checkpoint)"]
                    integ_checks.extend([
                        {"__typename": "CheckRun", "workflowName": "CI (integration trunk)", "name": "candidate", "status": "COMPLETED", "conclusion": "SUCCESS", "startedAt": "2026-12-26T17:15:05Z", "completedAt": "2026-12-26T17:15:10Z", "detailsUrl": f"{ir['html_url']}/job/5001"},
                        {"__typename": "CheckRun", "workflowName": "CI (integration trunk)", "name": "changes", "status": "IN_PROGRESS", "conclusion": None, "startedAt": "2026-12-26T17:15:11Z", "completedAt": None, "detailsUrl": f"{ir['html_url']}/job/5002"},
                    ])
                part_obs = copy.deepcopy(ci_ok_obs)
                part_obs["statusCheckRollup"] = copy.deepcopy(ci_ok_obs["statusCheckRollup"][:3] + integ_checks)
                part_runs = [copy.deepcopy(ci_ok_runs[0]), copy.deepcopy(ir)]
                pending_path = f"repos/{self.REPO}/actions/runs/{ir['id']}/pending_deployments"
                h.queue_api(pending_path, [{"environment": {"id": 31, "name": github_bus.UI_E2E_ENVIRONMENT}}])
                posted: list[list[str]] = []
                orig_gh = h._gh_process

                def capture_gh(args: list[str], *, timeout_seconds: float) -> subprocess.CompletedProcess[str]:
                    if args[:3] == ["api", "--method", "POST"] and args[3] == pending_path:
                        posted.append(list(args))
                        return subprocess.CompletedProcess(["gh", *args], 0, "{}", "")
                    return orig_gh(args, timeout_seconds=timeout_seconds)

                h.queue_view(self.PR, *([copy.deepcopy(part_obs)] * 3))
                h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(part_runs)}] * 3))
                with mock.patch.object(github_bus, "run_gh_process", side_effect=capture_gh):
                    h.sync()
                self.assertEqual(posted, [])
                self.assertEqual(h.cancel_calls, [["api", "--method", "POST", f"repos/{self.REPO}/actions/runs/{ir['id']}/cancel"]])
                self.assertEqual(h.rerun_calls, [])
                self.assertEqual(len(h.ready_calls), 1)

                # Cancelled -> real ci-integ skips under draft checkpoint name -> rerun 9302 once.
                cancelled_agg = self._ci_integ_check_from_real_workflow(
                    ir, event_action="ready_for_review", is_draft=False,
                    cand_result="success", cand_full_ci="false", needs_approval_wait="true",
                    bridge_result="cancelled", bridge_full_ci="", cancelled=True,
                )
                self.assertEqual((cancelled_agg["name"], cancelled_agg["conclusion"]), ("ci-integ (draft checkpoint)", "SKIPPED"))
                cancelled_obs = copy.deepcopy(part_obs)
                cancelled_runs = copy.deepcopy(part_runs)
                cancelled_runs[1]["status"] = "completed"
                cancelled_runs[1]["conclusion"] = "cancelled"
                cancelled_obs["statusCheckRollup"] = [
                    {**c, "status": "COMPLETED", "conclusion": "CANCELLED"}
                    if c["name"] == "Await local approval (transition bridge)" else c
                    for c in cancelled_obs["statusCheckRollup"]
                ] + [cancelled_agg]
                h.queue_view(self.PR, *([copy.deepcopy(cancelled_obs)] * 3))
                h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(cancelled_runs)}] * 3))
                h.sync()
                self.assertEqual(h.rerun_calls, [["api", "--method", "POST", f"repos/{self.REPO}/actions/runs/{ir['id']}/rerun"]])
                self.assertEqual(len(h.ready_calls), 1)
                self.assertEqual(h.read_task(self.TASK)["status"], "integrating")

        # 3. Ultra-early observations (no bridge and no draft checkpoint in rollup yet):
        #    (a) changes IN_PROGRESS; (b) only candidate SUCCESS + /jobs reports bridge waiting.
        for label, rollup_extra, jobs_resp in (
            (
                "ultra_early_changes_in_progress",
                [
                    {"__typename": "CheckRun", "workflowName": "CI (integration trunk)", "name": "candidate", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/9302/job/5001"},
                    {"__typename": "CheckRun", "workflowName": "CI (integration trunk)", "name": "changes", "status": "IN_PROGRESS", "conclusion": None, "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/9302/job/5002"},
                ],
                {"jobs": []},
            ),
            (
                "ultra_early_candidate_only_jobs_bridge",
                [
                    {"__typename": "CheckRun", "workflowName": "CI (integration trunk)", "name": "candidate", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/9302/job/5001"},
                ],
                {"jobs": [{"name": "Await local approval (transition bridge)", "status": "waiting", "conclusion": None}]},
            ),
        ):
            with self.subTest(case=label):
                self._reset_harness()
                h = self.harness
                obs = {
                    "url": self.pr_url, "number": self.PR, "state": "OPEN", "isDraft": False,
                    "baseRefName": "dev", "headRefName": self.BRANCH, "headRefOid": self.SHA1,
                    "statusCheckRollup": rollup_extra,
                    "workflowRuns": [{
                        "id": 9302, "name": "CI (integration trunk)", "workflow_id": 102, "event": "pull_request",
                        "path": ".github/workflows/ci-integ.yml", "run_attempt": 1,
                        "head_branch": self.BRANCH, "head_sha": self.SHA1,
                        "pull_requests": [{"number": self.PR}],
                        "created_at": "2026-12-26T17:15:00Z", "updated_at": "2026-12-26T17:15:10Z",
                        "status": "waiting", "conclusion": None,
                        "html_url": f"https://github.com/{self.REPO}/actions/runs/9302",
                    }],
                }
                pending_path = f"repos/{self.REPO}/actions/runs/9302/pending_deployments"
                h.queue_api(pending_path, [{"environment": {"id": 31, "name": github_bus.UI_E2E_ENVIRONMENT}}])
                h.queue_api(f"repos/{self.REPO}/actions/runs/9302/jobs?per_page=100", jobs_resp)
                posted = []
                orig_gh = h._gh_process

                def cap(args: list[str], *, timeout_seconds: float) -> subprocess.CompletedProcess[str]:
                    if args[:3] == ["api", "--method", "POST"] and args[3] == pending_path:
                        posted.append(list(args))
                        return subprocess.CompletedProcess(["gh", *args], 0, "{}", "")
                    return orig_gh(args, timeout_seconds=timeout_seconds)

                with mock.patch.object(github_bus, "run_gh_process", side_effect=cap):
                    self.assertFalse(github_bus.release_ui_e2e(
                        h.config, {}, self.REPO, self._task(status="integrating", reviewed_sha=self.SHA1), obs,
                    ))
                self.assertEqual(posted, [])

        # 4. Legacy UI E2E positive controls:
        #    (a) rollup has ui-route-e2e WAITING + changes SUCCESS -> approves once;
        #    (b) empty rollup + /jobs reports ui-route-e2e waiting -> approves once.
        for label, rollup_extra, jobs_resp in (
            (
                "legacy_ui_e2e_from_rollup",
                [
                    {"__typename": "CheckRun", "workflowName": "CI (integration trunk)", "name": "changes", "status": "COMPLETED", "conclusion": "SUCCESS", "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/9202/job/3000"},
                    {"__typename": "CheckRun", "workflowName": "CI (integration trunk)", "name": "ui-route-e2e", "status": "WAITING", "conclusion": None, "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/9202/job/3001"},
                ],
                None,
            ),
            (
                "legacy_ui_e2e_from_jobs_api",
                [],
                {"jobs": [{"name": "ui-route-e2e", "status": "waiting", "conclusion": None}]},
            ),
        ):
            with self.subTest(case=label):
                self._reset_harness()
                h = self.harness
                obs = {
                    "url": self.pr_url, "number": self.PR, "state": "OPEN", "isDraft": False,
                    "baseRefName": "dev", "headRefName": self.BRANCH, "headRefOid": self.SHA1,
                    "statusCheckRollup": rollup_extra,
                    "workflowRuns": [{
                        "id": 9202, "name": "CI (integration trunk)", "workflow_id": 102, "event": "pull_request",
                        "path": ".github/workflows/ci-integ.yml", "run_attempt": 1,
                        "head_branch": self.BRANCH, "head_sha": self.SHA1,
                        "pull_requests": [{"number": self.PR}],
                        "created_at": "2026-12-26T17:15:00Z", "updated_at": "2026-12-26T17:15:10Z",
                        "status": "waiting", "conclusion": None,
                        "html_url": f"https://github.com/{self.REPO}/actions/runs/9202",
                    }],
                }
                pending_path = f"repos/{self.REPO}/actions/runs/9202/pending_deployments"
                h.queue_api(pending_path, [{"environment": {"id": 31, "name": github_bus.UI_E2E_ENVIRONMENT}}])
                if jobs_resp is not None:
                    h.queue_api(f"repos/{self.REPO}/actions/runs/9202/jobs?per_page=100", jobs_resp)
                posted = []
                orig_gh = h._gh_process

                def cap(args: list[str], *, timeout_seconds: float) -> subprocess.CompletedProcess[str]:
                    if args[:3] == ["api", "--method", "POST"] and args[3] == pending_path:
                        posted.append(list(args))
                        return subprocess.CompletedProcess(["gh", *args], 0, "{}", "")
                    return orig_gh(args, timeout_seconds=timeout_seconds)

                with mock.patch.object(github_bus, "run_gh_process", side_effect=cap):
                    self.assertTrue(github_bus.release_ui_e2e(
                        h.config, {}, self.REPO, self._task(status="integrating", reviewed_sha=self.SHA1), obs,
                    ))
                self.assertEqual(len(posted), 1)

    def test_old_bus_slow_in_progress_change_scope_sync_sibling_recovery(self) -> None:
        """Old 530995a7 bus + new workflow: slow in_progress Change scope is awaited and handled."""
        old = self._load_installed_release_github_bus("old_release_github_bus_r14_slow_scope")
        if old is not None:
            self.assertNotIn("partial_draft_reruns", inspect.getsource(old))
        ci_inprog_run = {
            "id": 9101, "name": "CI", "path": ".github/workflows/ci.yml",
            "event": "pull_request", "head_sha": self.SHA1,
            "pull_requests": [{"number": self.PR}],
            "status": "in_progress", "conclusion": None, "run_attempt": 1,
        }
        inprog_jobs = [
            {"name": "Change scope", "status": "in_progress", "conclusion": None},
            {"name": "Spec source archive", "status": "completed", "conclusion": "success"},
        ]
        with self.subTest(outcome="slow_scope_turns_draft"):
            draft_jobs = [
                {"name": "Change scope", "status": "completed", "conclusion": "success"},
                {"name": "Smoke acceptance (draft fast check)", "status": "queued", "conclusion": None},
            ]
            proc, log = self._exec_sync_sibling(
                ".github/workflows/ci-integ.yml", self.SHA1, [ci_inprog_run], {},
                jobs_seq_by_id={9101: [inprog_jobs, inprog_jobs, inprog_jobs, draft_jobs]},
                run_seq=[
                    {"id": 9101, "status": "in_progress", "run_attempt": 1},
                    {"id": 9101, "status": "in_progress", "run_attempt": 1},
                    {"id": 9101, "status": "in_progress", "run_attempt": 1},
                    {"id": 9101, "status": "completed", "conclusion": "cancelled", "run_attempt": 1},
                ],
                gate_poll_attempts=5,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(log.count("runs/9101/cancel"), 1, log)
            self.assertEqual(log.count("runs/9101/rerun"), 1, log)

        with self.subTest(outcome="slow_scope_turns_full"):
            full_jobs = [
                {"name": "Change scope", "status": "completed", "conclusion": "success"},
                {"name": "Smoke acceptance", "status": "queued", "conclusion": None},
            ]
            proc, log = self._exec_sync_sibling(
                ".github/workflows/ci-integ.yml", self.SHA1, [ci_inprog_run], {},
                jobs_seq_by_id={9101: [inprog_jobs, inprog_jobs, full_jobs]},
                run_seq=[{"id": 9101, "status": "in_progress", "run_attempt": 1}],
                gate_poll_attempts=5,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertEqual(log.count("/cancel"), 0, log)
            self.assertEqual(log.count("/rerun"), 0, log)

        with self.subTest(outcome="slow_scope_exhausted_fails_loud"):
            proc, log = self._exec_sync_sibling(
                ".github/workflows/ci-integ.yml", self.SHA1, [ci_inprog_run], {9101: inprog_jobs},
                run_seq=[{"id": 9101, "status": "in_progress", "run_attempt": 1}],
                gate_poll_attempts=3,
            )
            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            self.assertIn("::error::", proc.stderr)
            self.assertEqual(log.count("/cancel"), 0, log)
            self.assertEqual(log.count("/rerun"), 0, log)

    def test_cancelled_pre_draft_pr_runs_superseded_by_newer_draft_or_bridge_without_masking_real_failures(self) -> None:
        def make_run(
            run_id: int,
            *,
            wf_name: str,
            wf_path: str,
            wf_id: int,
            created_at: str,
            status: str,
            conclusion: str | None,
            event: str = "pull_request",
        ) -> dict[str, Any]:
            return {
                "id": run_id,
                "name": wf_name,
                "path": wf_path,
                "workflow_id": wf_id,
                "event": event,
                "head_branch": self.BRANCH,
                "head_sha": self.SHA1,
                "pull_requests": [{"number": self.PR}],
                "created_at": created_at,
                "updated_at": created_at,
                "status": status,
                "conclusion": conclusion,
                "run_attempt": 1,
                "html_url": f"https://github.com/{self.REPO}/actions/runs/{run_id}",
            }

        def make_check(
            run_id: int,
            job_id: int,
            wf_name: str,
            name: str,
            *,
            status: str = "COMPLETED",
            conclusion: str | None = "SUCCESS",
        ) -> dict[str, Any]:
            return {
                "__typename": "CheckRun",
                "workflowName": wf_name,
                "name": name,
                "status": status,
                "conclusion": conclusion,
                "startedAt": "2026-12-27T00:50:10Z",
                "completedAt": None if status != "COMPLETED" else "2026-12-27T00:51:12Z",
                "detailsUrl": f"https://github.com/{self.REPO}/actions/runs/{run_id}/job/{job_id}",
            }

        def pr4799_obs(*, draft_done: bool) -> dict[str, Any]:
            runs = [
                make_run(52033899325, wf_name="CI (integration trunk)", wf_path=".github/workflows/ci-integ.yml", wf_id=278133575, created_at="2026-12-27T00:50:00Z", status="completed", conclusion="cancelled"),
                make_run(52033899308, wf_name="CI", wf_path=".github/workflows/ci.yml", wf_id=259608992, created_at="2026-12-27T00:50:00Z", status="completed", conclusion="cancelled"),
                make_run(52034082593, wf_name="CI (integration trunk)", wf_path=".github/workflows/ci-integ.yml", wf_id=278133575, created_at="2026-12-27T00:51:12Z", status="waiting", conclusion=None),
                make_run(52034082510, wf_name="CI", wf_path=".github/workflows/ci.yml", wf_id=259608992, created_at="2026-12-27T00:51:12Z", status="completed" if draft_done else "queued", conclusion="success" if draft_done else None),
            ]
            checks = [
                make_check(52033899308, 1001, "CI", "Change scope", conclusion="CANCELLED"),
                make_check(52033899308, 1002, "CI", "Commit trailers", conclusion="FAILURE"),
                make_check(52033899308, 1003, "CI", "Runtime mirror guard", conclusion="FAILURE"),
                make_check(52033899308, 1004, "CI", "Smoke acceptance", conclusion="FAILURE"),
                make_check(52034082593, 2001, "CI (integration trunk)", github_bus.TRANSITION_BRIDGE_CHECK_NAME, status="WAITING", conclusion=None),
            ]
            if draft_done:
                for idx, cname in enumerate(("Change scope", "Commit trailers (draft fast check)", "Runtime mirror guard (draft fast check)", "Smoke acceptance (draft fast check)"), start=1):
                    checks.append(make_check(52034082510, 3000 + idx, "CI", cname))
            return {
                "url": self.pr_url, "number": self.PR, "state": "OPEN", "isDraft": False,
                "baseRefName": "dev", "headRefName": self.BRANCH, "headRefOid": self.SHA1,
                "mergeStateStatus": "BLOCKED", "statusCheckRollup": checks, "workflowRuns": runs,
            }

        # 1. Exact PR #4799 snapshot: 0-job cancelled ci-integ + cancelled-scope ci.yml
        #    are superseded by newer bridge/draft runs (both queued and completed).
        for draft_done in (False, True):
            with self.subTest(case="pr4799_snapshot", draft_done=draft_done):
                obs = pr4799_obs(draft_done=draft_done)
                retained_checks, latest_runs = github_bus.latest_workflow_checks(copy.deepcopy(obs))
                self.assertEqual({r["id"] for r in latest_runs}, {52034082593, 52034082510})
                self.assertEqual({github_bus.action_run_id(c) for c in retained_checks}, {52034082593, 52034082510} if draft_done else {52034082593})
                self.assertEqual(github_bus.candidate_ci_status(copy.deepcopy(obs), require_dev_checks=True), ("running", ""))

        # 2. Both review and integrating tasks stay in place (never reverted to in_progress).
        for task_status in ("review", "integrating"):
            with self.subTest(case="sync_keeps_status", task_status=task_status):
                self._reset_harness()
                h = self.harness
                obs = pr4799_obs(draft_done=False)
                runs = obs.pop("workflowRuns")
                overrides: dict[str, Any] = {"status": task_status}
                if task_status == "integrating":
                    overrides.update(reviewed_sha=self.SHA1, review_status="approved")
                h.write_tasks([self._task(**overrides)])
                h.queue_view(self.PR, copy.deepcopy(obs), copy.deepcopy(obs), copy.deepcopy(obs))
                h.queue_actions_runs(self.SHA1, *([{"workflow_runs": copy.deepcopy(runs)}] * 3))
                h.sync()
                card = h.read_task(self.TASK)
                self.assertEqual(card["status"], task_status)
                self.assertEqual(card.get("ci_status"), "running")

        # 3. Cancelled candidate gate cascade on ci-integ.yml superseded by newer draft/bridge run.
        with self.subTest(case="ci_integ_cancelled_candidate_cascade"):
            obs = {
                "url": self.pr_url, "number": self.PR, "state": "OPEN", "isDraft": False,
                "baseRefName": "dev", "headRefName": self.BRANCH, "headRefOid": self.SHA1,
                "mergeStateStatus": "BLOCKED",
                "statusCheckRollup": [
                    make_check(9001, 101, "CI (integration trunk)", "candidate", conclusion="CANCELLED"),
                    make_check(9001, 102, "CI (integration trunk)", "ci-integ", conclusion="FAILURE"),
                    make_check(9002, 201, "CI (integration trunk)", github_bus.DRAFT_CHECKPOINT_CHECK_NAME),
                ],
                "workflowRuns": [
                    make_run(9001, wf_name="CI (integration trunk)", wf_path=".github/workflows/ci-integ.yml", wf_id=278133575, created_at="2026-12-27T00:50:00Z", status="completed", conclusion="cancelled"),
                    make_run(9002, wf_name="CI (integration trunk)", wf_path=".github/workflows/ci-integ.yml", wf_id=278133575, created_at="2026-12-27T00:51:00Z", status="completed", conclusion="success"),
                ],
            }
            _, latest_runs = github_bus.latest_workflow_checks(copy.deepcopy(obs))
            self.assertEqual({r["id"] for r in latest_runs}, {9002})
            self.assertEqual(github_bus.candidate_ci_status(obs, require_dev_checks=True), ("running", ""))

        # 4. Negative controls: real failures must NEVER be superseded by a newer draft/bridge run.
        negative_cases = (
            (
                "older_genuine_full_ci_failure",
                [
                    make_run(9001, wf_name="CI (integration trunk)", wf_path=".github/workflows/ci-integ.yml", wf_id=278133575, created_at="2026-12-27T00:50:00Z", status="completed", conclusion="failure"),
                    make_run(9002, wf_name="CI (integration trunk)", wf_path=".github/workflows/ci-integ.yml", wf_id=278133575, created_at="2026-12-27T00:51:00Z", status="waiting", conclusion=None),
                ],
                [
                    make_check(9001, 101, "CI (integration trunk)", "candidate"),
                    make_check(9001, 102, "CI (integration trunk)", "ci-integ", conclusion="FAILURE"),
                    make_check(9002, 201, "CI (integration trunk)", github_bus.TRANSITION_BRIDGE_CHECK_NAME, status="WAITING", conclusion=None),
                ],
            ),
            (
                "cancelled_run_with_scope_success_and_required_failure",
                [
                    make_run(9001, wf_name="CI", wf_path=".github/workflows/ci.yml", wf_id=259608992, created_at="2026-12-27T00:50:00Z", status="completed", conclusion="cancelled"),
                    make_run(9002, wf_name="CI", wf_path=".github/workflows/ci.yml", wf_id=259608992, created_at="2026-12-27T00:51:00Z", status="completed", conclusion="success"),
                ],
                [
                    make_check(9001, 101, "CI", "Change scope"),
                    make_check(9001, 102, "CI", "Commit trailers", conclusion="FAILURE"),
                    make_check(9002, 201, "CI", github_bus.DRAFT_CI_SMOKE_CHECK_NAME),
                ],
            ),
            (
                "cancelled_run_with_non_gate_failure_beside_cancelled_scope",
                [
                    make_run(9001, wf_name="CI", wf_path=".github/workflows/ci.yml", wf_id=259608992, created_at="2026-12-27T00:50:00Z", status="completed", conclusion="cancelled"),
                    make_run(9002, wf_name="CI", wf_path=".github/workflows/ci.yml", wf_id=259608992, created_at="2026-12-27T00:51:00Z", status="completed", conclusion="success"),
                ],
                [
                    make_check(9001, 101, "CI", "Change scope", conclusion="CANCELLED"),
                    make_check(9001, 102, "CI", "Spec source archive", conclusion="FAILURE"),
                    make_check(9002, 201, "CI", github_bus.DRAFT_CI_SMOKE_CHECK_NAME),
                ],
            ),
            (
                "cancelled_integ_with_candidate_success_and_lint_failure",
                [
                    make_run(9001, wf_name="CI (integration trunk)", wf_path=".github/workflows/ci-integ.yml", wf_id=278133575, created_at="2026-12-27T00:50:00Z", status="completed", conclusion="cancelled"),
                    make_run(9002, wf_name="CI (integration trunk)", wf_path=".github/workflows/ci-integ.yml", wf_id=278133575, created_at="2026-12-27T00:51:00Z", status="completed", conclusion="success"),
                ],
                [
                    make_check(9001, 101, "CI (integration trunk)", "candidate"),
                    make_check(9001, 102, "CI (integration trunk)", "lint", conclusion="FAILURE"),
                    make_check(9002, 201, "CI (integration trunk)", github_bus.DRAFT_CHECKPOINT_CHECK_NAME),
                ],
            ),
            (
                "real_failure_then_intermediate_0job_cancelled_then_draft",
                [
                    make_run(9000, wf_name="CI (integration trunk)", wf_path=".github/workflows/ci-integ.yml", wf_id=278133575, created_at="2026-12-27T00:49:00Z", status="completed", conclusion="failure"),
                    make_run(9001, wf_name="CI (integration trunk)", wf_path=".github/workflows/ci-integ.yml", wf_id=278133575, created_at="2026-12-27T00:50:00Z", status="completed", conclusion="cancelled"),
                    make_run(9002, wf_name="CI (integration trunk)", wf_path=".github/workflows/ci-integ.yml", wf_id=278133575, created_at="2026-12-27T00:51:00Z", status="waiting", conclusion=None),
                ],
                [
                    make_check(9000, 100, "CI (integration trunk)", "ci-integ", conclusion="FAILURE"),
                    make_check(9002, 201, "CI (integration trunk)", github_bus.TRANSITION_BRIDGE_CHECK_NAME, status="WAITING", conclusion=None),
                ],
            ),
            (
                "0job_cancelled_without_newer_run",
                [
                    make_run(9001, wf_name="CI (integration trunk)", wf_path=".github/workflows/ci-integ.yml", wf_id=278133575, created_at="2026-12-27T00:50:00Z", status="completed", conclusion="cancelled"),
                ],
                [],
            ),
            (
                "0job_cancelled_newer_than_draft_run",
                [
                    make_run(9001, wf_name="CI (integration trunk)", wf_path=".github/workflows/ci-integ.yml", wf_id=278133575, created_at="2026-12-27T00:50:00Z", status="completed", conclusion="success"),
                    make_run(9002, wf_name="CI (integration trunk)", wf_path=".github/workflows/ci-integ.yml", wf_id=278133575, created_at="2026-12-27T00:51:00Z", status="completed", conclusion="cancelled"),
                ],
                [
                    make_check(9001, 101, "CI (integration trunk)", github_bus.DRAFT_CHECKPOINT_CHECK_NAME),
                ],
            ),
        )
        for label, runs, checks in negative_cases:
            with self.subTest(case=label):
                obs = {
                    "url": self.pr_url, "number": self.PR, "state": "OPEN", "isDraft": False,
                    "baseRefName": "dev", "headRefName": self.BRANCH, "headRefOid": self.SHA1,
                    "mergeStateStatus": "BLOCKED", "statusCheckRollup": checks, "workflowRuns": runs,
                }
                self.assertEqual(github_bus.candidate_ci_status(obs, require_dev_checks=True)[0], "failure")


class MergedDeliveryOriginalCiProvenanceTests(unittest.TestCase):
    """DEV-FIX-F10FA4970A9C7BF8: adopted merged dev PR original CI provenance."""

    REPO = "ajoe734/drts-fleet-platform"
    BRANCH = "gemini/dev-fix-15897bd9e39fefd4"
    PR = 4925
    ORIG_TASK = "DEV-FIX-15897BD9E39FEFD4"
    RECV_TASK = "NODE-FORGE-150-20261229"
    ORIG_GEN = "d20ec986604a4c959c50d51c38975e8e"
    RECV_GEN = "9023cccfef5a4898826822a52ad28758"
    DRAFT_IDS = [52372100641, 52372100801, 52372100806, 52372100860, 52372100983, 52372101001, 52372101013]
    CI_RUN = 52402714927
    INTEG_RUN = 52402714950

    def setUp(self) -> None:
        self.harness = SyncGitHubBusEntryPointTests()
        self.harness.REPO = self.REPO
        self.harness.setUp()
        self.addCleanup(self.harness.doCleanups)
        root = self.harness.root
        self._git(root, "init", "-q", "-b", "dev")
        self._git(root, "config", "user.name", "Test")
        self._git(root, "config", "user.email", "test@example.invalid")
        (root / "base.txt").write_text("base\n", encoding="utf-8")
        self._git(root, "add", "base.txt")
        self._git(root, "commit", "-q", "-m", "base")
        self.BASE_SHA = self._git(root, "rev-parse", "HEAD")
        self.BASE_TREE = self._git(root, "rev-parse", "HEAD^{tree}")

        (root / "head.txt").write_text("feature\n", encoding="utf-8")
        self._git(root, "add", "head.txt")
        self._git(root, "commit", "-q", "-m", "head")
        self.HEAD_SHA = self._git(root, "rev-parse", "HEAD")
        self.HEAD_TREE = self._git(root, "rev-parse", "HEAD^{tree}")

        self._git(root, "checkout", "-q", "-b", "merge-branch", self.BASE_SHA)
        (root / "head.txt").write_text("feature\n", encoding="utf-8")
        self._git(root, "add", "head.txt")
        self._git(root, "commit", "-q", "-m", "squash-merge")
        self.MERGE_SHA = self._git(root, "rev-parse", "HEAD")
        self.MERGE_TREE = self._git(root, "rev-parse", "HEAD^{tree}")

        self._git(root, "checkout", "-q", "--detach", self.BASE_SHA)
        self._git(root, "merge", "-q", "--no-ff", "--no-edit", self.HEAD_SHA)
        self.TEST_MERGE_SHA = self._git(root, "rev-parse", "HEAD")
        self.TEST_MERGE_TREE = self._git(root, "rev-parse", "HEAD^{tree}")

        # Alternate moved-dev base (different tree from HEAD_TREE)
        self._git(root, "checkout", "-q", "-b", "moved-dev", self.BASE_SHA)
        (root / "other.txt").write_text("other\n", encoding="utf-8")
        self._git(root, "add", "other.txt")
        self._git(root, "commit", "-q", "-m", "dev-moved")
        self.MOVED_DEV_SHA = self._git(root, "rev-parse", "HEAD")

        self._git(root, "checkout", "-q", "--detach", self.MOVED_DEV_SHA)
        self._git(root, "merge", "-q", "--no-ff", "--no-edit", self.HEAD_SHA)
        self.MOVED_TEST_SHA = self._git(root, "rev-parse", "HEAD")
        self.MOVED_TEST_TREE = self._git(root, "rev-parse", "HEAD^{tree}")

        self._git(root, "checkout", "-q", "dev")
        (root / "unrelated.txt").write_text("unrelated\n", encoding="utf-8")
        self._git(root, "add", "unrelated.txt")
        self._git(root, "commit", "-q", "-m", "other-sha")
        self.OTHER_SHA = self._git(root, "rev-parse", "HEAD")
        self.OTHER_TREE = self._git(root, "rev-parse", "HEAD^{tree}")

        self.pr_url = f"https://github.com/{self.REPO}/pull/{self.PR}"
        self.harness.config["github_bus"]["reviewers"] = {"Codex2": ["Codex2"]}

    @staticmethod
    def _git(cwd: Path, *args: str) -> str:
        return subprocess.check_output(["git", *args], cwd=cwd, text=True).strip()

    def _orig_task(self, **overrides: Any) -> dict[str, Any]:
        task: dict[str, Any] = {
            "id": self.ORIG_TASK,
            "title": self.ORIG_TASK,
            "phase": "test",
            "summary_zh": self.ORIG_TASK,
            "owner": "Codex",
            "reviewer": "Codex2",
            "previous_owners": ["Codex", "Gemini"],
            "status": "done",
            "depends_on": [],
            "artifacts": [],
            "acceptance": [],
            "next": f"GitHub reconciled candidate {self.HEAD_SHA[:12]} from PR #{self.PR}.",
            "last_update": "2026-12-28T23:29:46Z",
            "candidate_lifecycle_version": 1,
            "mutates_canonical": True,
            "candidate_generation": self.ORIG_GEN,
            "candidate_sha": self.HEAD_SHA,
            "reviewed_sha": self.HEAD_SHA,
            "candidate_branch": self.BRANCH,
            "pr_url": self.pr_url,
            "ci_status": "success",
            "ci_sha": self.HEAD_SHA,
            "merge_sha": self.MERGE_SHA,
            "merge_reachability": "verified",
            "candidate_review_handoff": {
                "owner": "Codex",
                "reviewer": "Codex2",
                "candidate_sha": self.HEAD_SHA,
                "candidate_branch": self.BRANCH,
                "candidate_generation": self.ORIG_GEN,
            },
            "worker_outcomes": {
                "codex-approve": {
                    "command": "approve", "outcome": "advanced", "agent": "Codex2",
                    "role": "reviewer", "candidate_sha": self.HEAD_SHA,
                    "candidate_generation": self.ORIG_GEN, "at": "2026-12-28T22:49:52Z",
                }
            },
        }
        task.update(overrides)
        return task

    def _recv_task(self, **overrides: Any) -> dict[str, Any]:
        task: dict[str, Any] = {
            "id": self.RECV_TASK,
            "title": self.RECV_TASK,
            "phase": "Tooling",
            "summary_zh": self.RECV_TASK,
            "owner": "Claude",
            "reviewer": "Codex2",
            "previous_owners": ["Claude"],
            "status": "integrating",
            "depends_on": [],
            "artifacts": ["package.json", "pnpm-lock.yaml"],
            "acceptance": [],
            "next": "approved",
            "last_update": "2026-12-28T23:33:31Z",
            "candidate_lifecycle_version": 1,
            "mutates_canonical": True,
            "candidate_generation": self.RECV_GEN,
            "candidate_sha": self.HEAD_SHA,
            "reviewed_sha": self.HEAD_SHA,
            "candidate_branch": self.BRANCH,
            "pr_url": self.pr_url,
            "candidate_review_handoff": {
                "owner": "Claude",
                "reviewer": "Codex2",
                "candidate_sha": self.HEAD_SHA,
                "candidate_branch": self.BRANCH,
                "candidate_generation": self.RECV_GEN,
            },
            "worker_outcomes": {
                "codex2-approve": {
                    "command": "approve", "outcome": "advanced", "agent": "Codex2",
                    "role": "reviewer", "candidate_sha": self.HEAD_SHA,
                    "candidate_generation": self.RECV_GEN, "at": "2026-12-28T23:33:31Z",
                }
            },
        }
        task.update(overrides)
        return task

    def _base_bus_state(self) -> dict[str, Any]:
        state = github_bus.default_bus_state()
        state["tasks"][self.ORIG_TASK] = {
            "review_pr": {
                "number": self.PR, "url": self.pr_url, "branch": self.BRANCH,
                "head_sha": self.HEAD_SHA, "state": "merged",
            },
            "pre_approval_run_ids": {f"{self.PR}:{self.HEAD_SHA}": list(self.DRAFT_IDS)},
            "full_ci_attested": {
                "pr": self.PR, "head_sha": self.HEAD_SHA, "candidate_generation": self.ORIG_GEN,
            },
            "full_ci_triggered": {
                "pr": self.PR, "head_sha": self.HEAD_SHA, "candidate_generation": self.ORIG_GEN,
            },
            "full_ci_trigger": {
                "pr": self.PR, "head_sha": self.HEAD_SHA, "candidate_generation": self.ORIG_GEN,
                "pre_existing_run_ids": list(self.DRAFT_IDS),
            },
        }
        state["tasks"][self.RECV_TASK] = {
            "review_pr": {
                "number": self.PR, "url": self.pr_url, "branch": self.BRANCH,
                "head_sha": self.HEAD_SHA, "state": "bound",
            },
            "pre_approval_run_ids": {
                f"{self.PR}:{self.HEAD_SHA}": [*self.DRAFT_IDS, self.CI_RUN, self.INTEG_RUN],
            },
            # Stale trigger for PR #4940 must not be mistaken for a #4925 trigger.
            "full_ci_attested": {
                "pr": 4940, "head_sha": self.OTHER_SHA, "candidate_generation": "4490be4d828a49e1b043863589a8e84d",
            },
            "full_ci_triggered": {
                "pr": 4940, "head_sha": self.OTHER_SHA, "candidate_generation": "4490be4d828a49e1b043863589a8e84d",
            },
            "full_ci_trigger": {
                "pr": 4940, "head_sha": self.OTHER_SHA, "candidate_generation": "4490be4d828a49e1b043863589a8e84d",
                "pre_existing_run_ids": [52382807248],
            },
        }
        return state

    def _commit_payload(self, sha: str, tree_sha: str, parents: list[str]) -> dict[str, Any]:
        return {
            "sha": sha,
            "commit": {"tree": {"sha": tree_sha}},
            "parents": [{"sha": p} for p in parents],
        }

    def _merged_obs_and_evidence(
        self,
        *,
        merge_sha: str | None = None,
        test_merge_sha: str | None = None,
        linked: tuple[int, ...] = (),
        run_head_tree: str | None = None,
        ci_conclusion: str = "success",
        integ_conclusion: str = "success",
        drop_checks: tuple[str, ...] = (),
        draft_only: bool = False,
        base_ref: str = "dev",
        bad_gate_log: bool = False,
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any]]:
        merge_sha = merge_sha or self.MERGE_SHA
        test_merge_sha = test_merge_sha or self.TEST_MERGE_SHA
        ci_run = {
            "id": self.CI_RUN, "name": "CI", "workflow_id": 101, "event": "pull_request",
            "path": ".github/workflows/ci.yml", "run_attempt": 1,
            "head_branch": self.BRANCH, "head_sha": self.HEAD_SHA, "pull_requests": [],
            "head_commit": {"id": self.HEAD_SHA, "tree_id": run_head_tree or self.HEAD_TREE},
            "created_at": "2026-12-28T22:50:47Z", "run_started_at": "2026-12-28T22:50:47Z",
            "updated_at": "2026-12-28T22:58:17Z", "status": "completed", "conclusion": ci_conclusion,
            "html_url": f"https://github.com/{self.REPO}/actions/runs/{self.CI_RUN}",
        }
        integ_run = {
            "id": self.INTEG_RUN, "name": "CI (integration trunk)", "workflow_id": 102, "event": "pull_request",
            "path": ".github/workflows/ci-integ.yml", "run_attempt": 1,
            "head_branch": self.BRANCH, "head_sha": self.HEAD_SHA, "pull_requests": [],
            "head_commit": {"id": self.HEAD_SHA, "tree_id": run_head_tree or self.HEAD_TREE},
            "created_at": "2026-12-28T22:50:47Z", "run_started_at": "2026-12-28T22:50:47Z",
            "updated_at": "2026-12-28T23:24:01Z", "status": "completed", "conclusion": integ_conclusion,
            "html_url": f"https://github.com/{self.REPO}/actions/runs/{self.INTEG_RUN}",
        }
        runs = [ci_run, integ_run]
        for idx in linked:
            runs[idx]["pull_requests"] = [{
                "number": self.PR,
                "head": {"sha": self.HEAD_SHA, "ref": self.BRANCH},
                "base": {"ref": base_ref},
            }]

        def chk(run: dict[str, Any], name: str, jid: int, end: str, conclusion: str = "SUCCESS") -> dict[str, Any]:
            return {
                "__typename": "CheckRun", "workflowName": run["name"], "name": name,
                "status": "COMPLETED", "conclusion": conclusion,
                "startedAt": "2026-12-28T22:50:47Z", "completedAt": end,
                "detailsUrl": f"{run['html_url']}/job/{jid}",
            }

        if draft_only:
            rollup = [
                chk(ci_run, "Commit trailers (draft fast check)", 1001, "2026-12-28T22:52:00Z"),
                chk(ci_run, "Runtime mirror guard (draft fast check)", 1002, "2026-12-28T22:52:00Z"),
                chk(ci_run, "Smoke acceptance (draft fast check)", 1003, "2026-12-28T22:52:00Z"),
                chk(integ_run, "ci-integ (draft checkpoint)", 1004, "2026-12-28T22:52:00Z"),
            ]
        else:
            ci_upper = ci_conclusion.upper()
            integ_upper = integ_conclusion.upper()
            rollup = [
                chk(ci_run, "Commit trailers", 2001, "2026-12-28T22:52:00Z"),
                chk(ci_run, "Runtime mirror guard", 2002, "2026-12-28T22:52:00Z"),
                chk(ci_run, "Smoke acceptance", 2003, "2026-12-28T22:58:00Z", ci_upper),
                chk(ci_run, "Change scope", 3001, "2026-12-28T22:51:30Z"),
                chk(integ_run, "ci-integ", 2004, "2026-12-28T23:23:50Z", integ_upper),
                chk(integ_run, "candidate", 3002, "2026-12-28T22:51:30Z"),
            ]
            rollup = [c for c in rollup if c["name"] not in drop_checks]

        obs = {
            "url": self.pr_url, "number": self.PR, "state": "MERGED", "isDraft": False,
            "baseRefName": base_ref, "headRefName": self.BRANCH, "headRefOid": self.HEAD_SHA,
            "mergeStateStatus": "UNKNOWN", "mergeCommit": {"oid": merge_sha},
            "mergedAt": "2026-12-28T23:27:28Z", "autoMergeRequest": None,
            "statusCheckRollup": rollup,
        }
        replies: dict[str, Any] = {}
        for run, gate, jid in ((ci_run, "Change scope", 3001), (integ_run, "candidate", 3002)):
            path, payload = self.harness.attempt_jobs(obs, run)
            replies[path] = payload
            lines = [
                "##[group]Run if ...", "env:", "  EVENT_NAME: pull_request",
                f"  EVENT_ACTION: {'synchronize' if bad_gate_log else 'ready_for_review'}",
                f"  BASE_REF: {base_ref}", "  PR_DRAFT: false",
                f"  PR_NUMBER: {self.PR}", f"  PR_HEAD_SHA: {self.HEAD_SHA}",
                f"  PR_HEAD_REF: {self.BRANCH}", f"  PR_HEAD_REPO: {self.REPO}",
                f"  REPO: {self.REPO}", f"  RUN_ID: {run['id']}",
                "  PR_UPDATED_AT: 2026-12-28T22:50:45Z", f"  GITHUB_SHA: {test_merge_sha}",
                "  RUN_ATTEMPT: 1", f"  CURRENT_WORKFLOW_PATH: {run['path']}", "##[endgroup]",
                f"Same-SHA approval verified for PR #{self.PR} head {self.HEAD_SHA}: running full CI.",
            ]
            header = "".join(f"2026-12-28T22:50:46.0000000Z {line}\n" for line in lines)
            replies[f"repos/{self.REPO}/actions/jobs/{jid}/logs"] = subprocess.CompletedProcess([], 0, header, "")

        replies[f"repos/{self.REPO}/commits/{self.MERGE_SHA}"] = self._commit_payload(
            self.MERGE_SHA, self.MERGE_TREE, [self.BASE_SHA],
        )
        replies[f"repos/{self.REPO}/commits/{self.HEAD_SHA}"] = self._commit_payload(
            self.HEAD_SHA, self.HEAD_TREE, [self.BASE_SHA],
        )
        replies[f"repos/{self.REPO}/commits/{self.TEST_MERGE_SHA}"] = self._commit_payload(
            self.TEST_MERGE_SHA, self.TEST_MERGE_TREE, [self.BASE_SHA, self.HEAD_SHA],
        )
        return obs, runs, replies

    def _run_sync(
        self,
        obs: dict[str, Any],
        runs: list[dict[str, Any]],
        replies: dict[str, Any],
        *,
        repeat_views: int = 3,
    ) -> None:
        h = self.harness
        h.view_scripts.clear()
        h.actions_scripts.clear()
        h.api_scripts.clear()
        h.queue_view(self.PR, *([copy.deepcopy(obs)] * repeat_views))
        h.queue_actions_runs(self.HEAD_SHA, *([{"workflow_runs": copy.deepcopy(runs)}] * repeat_views))

        real_respond = h._respond

        def api_dispatch(args: list[str], *a: Any, **kw: Any) -> Any:
            if args and args[0] == "api" and args[1] in replies:
                item = replies[args[1]]
                if isinstance(item, Exception):
                    raise item
                return real_respond(args, copy.deepcopy(item))
            return orig_run_gh(args, *a, **kw)

        orig_run_gh = github_bus.run_gh
        with mock.patch.object(github_bus, "run_gh", side_effect=api_dispatch):
            h.sync()

    def test_4925_timeline_pre_approval_poll_then_approve_reconciles_once_across_restarts(self) -> None:
        h = self.harness
        obs, runs, replies = self._merged_obs_and_evidence()
        recv_review = self._recv_task(status="review", reviewed_sha=None, worker_outcomes={})
        h.write_tasks([self._orig_task(), recv_review])
        bus_state = self._base_bus_state()
        bus_state["tasks"][self.RECV_TASK].pop("pre_approval_run_ids", None)
        github_bus.save_bus_state(h.config, bus_state)

        # Round 1: receiving task observed in review on already-merged PR #4925.
        self._run_sync(obs, runs, replies)
        st = github_bus.load_bus_state(h.config)
        self.assertEqual(
            st["tasks"][self.RECV_TASK]["pre_approval_run_ids"][f"{self.PR}:{self.HEAD_SHA}"],
            [self.CI_RUN, self.INTEG_RUN],
        )
        card = h.read_task(self.RECV_TASK)
        self.assertEqual(card["status"], "review")
        self.assertEqual(card["ci_status"], "running")
        self.assertNotIn("merge_sha", card)
        self.assertIn("receiving task missing:", card["next"])

        # Independent approval moves receiving task to integrating.
        h.write_tasks([self._orig_task(), self._recv_task()])
        start_logs = len(h.read_logs())

        # Rounds 2-4 (fresh disk reload each cycle simulates supervisor restart).
        for _ in range(3):
            self._run_sync(obs, runs, replies, repeat_views=2)
            card = h.read_task(self.RECV_TASK)
            self.assertEqual(
                (card["status"], card["ci_status"], card["ci_sha"], card.get("merge_sha")),
                ("done", "success", self.HEAD_SHA, self.MERGE_SHA),
            )
        receipts = [
            row["merge_sha"] for row in h.read_logs()[start_logs:]
            if row.get("type") == "candidate_reconciled" and row.get("task_id") == self.RECV_TASK and row.get("merge_sha")
        ]
        self.assertEqual(receipts, [self.MERGE_SHA])
        self.assertFalse(h.ready_calls or h.rerun_calls or h.cancel_calls or h.merge_calls)

    def test_third_adopting_task_and_order_independence(self) -> None:
        h = self.harness
        obs, runs, replies = self._merged_obs_and_evidence()
        third_id = "THIRD-ADOPTER-20261229"
        third_gen = "11112222333344445555666677778888"
        third = self._recv_task(
            id=third_id,
            owner="Gemini",
            reviewer="Codex2",
            previous_owners=["Gemini"],
            candidate_generation=third_gen,
            candidate_review_handoff={
                "owner": "Gemini", "reviewer": "Codex2",
                "candidate_sha": self.HEAD_SHA, "candidate_branch": self.BRANCH,
                "candidate_generation": third_gen,
            },
            worker_outcomes={
                "codex2-approve-3": {
                    "command": "approve", "outcome": "advanced", "agent": "Codex2",
                    "role": "reviewer", "candidate_sha": self.HEAD_SHA,
                    "candidate_generation": third_gen, "at": "2026-12-28T23:40:00Z",
                }
            },
        )
        # Put receivers BEFORE orig (which is still integrating).
        orig_integrating = self._orig_task(status="integrating", merge_sha=None, merge_reachability=None)
        recv_done = self._recv_task(
            status="done", ci_status="success", ci_sha=self.HEAD_SHA, merge_sha=self.MERGE_SHA,
        )
        h.write_tasks([third, recv_done, orig_integrating])
        bus_state = self._base_bus_state()
        bus_state["tasks"][third_id] = {
            "review_pr": {"number": self.PR, "url": self.pr_url, "branch": self.BRANCH, "head_sha": self.HEAD_SHA, "state": "bound"},
            "pre_approval_run_ids": {f"{self.PR}:{self.HEAD_SHA}": [self.CI_RUN, self.INTEG_RUN]},
        }
        github_bus.save_bus_state(h.config, bus_state)

        self._run_sync(obs, runs, replies, repeat_views=4)
        for tid in (third_id, self.ORIG_TASK):
            card = h.read_task(tid)
            self.assertEqual(
                (card["status"], card["ci_status"], card.get("merge_sha")),
                ("done", "success", self.MERGE_SHA),
            )

    def test_merge_tree_positive_cases(self) -> None:
        # 1. dev moved before CI ran (#4934 shape): merge_tree == test_tree != head_tree
        obs, runs, replies = self._merged_obs_and_evidence(test_merge_sha=self.MOVED_TEST_SHA)
        obs["mergeCommit"] = {"oid": self.MOVED_TEST_SHA}
        # Squash commit with moved dev parent and matching merged tree.
        squash_sha = "a" * 40
        obs["mergeCommit"] = {"oid": squash_sha}
        replies[f"repos/{self.REPO}/commits/{squash_sha}"] = self._commit_payload(
            squash_sha, self.MOVED_TEST_TREE, [self.MOVED_DEV_SHA],
        )
        replies[f"repos/{self.REPO}/commits/{self.MOVED_TEST_SHA}"] = self._commit_payload(
            self.MOVED_TEST_SHA, self.MOVED_TEST_TREE, [self.MOVED_DEV_SHA, self.HEAD_SHA],
        )
        self.harness.write_tasks([self._orig_task(merge_sha=squash_sha), self._recv_task()])
        github_bus.save_bus_state(self.harness.config, self._base_bus_state())
        self._run_sync(obs, runs, replies, repeat_views=2)
        self.assertEqual(self.harness.read_task(self.RECV_TASK)["status"], "done")

        # 2. dev moved after CI ran: local git merge-tree --write-tree matches actual merge tree.
        obs2, runs2, replies2 = self._merged_obs_and_evidence(test_merge_sha=self.TEST_MERGE_SHA)
        squash2 = "b" * 40
        obs2["mergeCommit"] = {"oid": squash2}
        replies2[f"repos/{self.REPO}/commits/{squash2}"] = self._commit_payload(
            squash2, self.MOVED_TEST_TREE, [self.MOVED_DEV_SHA],
        )
        self.harness.write_tasks([self._orig_task(merge_sha=squash2), self._recv_task()])
        github_bus.save_bus_state(self.harness.config, self._base_bus_state())
        self._run_sync(obs2, runs2, replies2, repeat_views=2)
        self.assertEqual(self.harness.read_task(self.RECV_TASK)["status"], "done")

        # 3. Both PR links surviving + merge_tree == head_tree.
        obs3, runs3, replies3 = self._merged_obs_and_evidence(linked=(0, 1))
        self.harness.write_tasks([self._orig_task(), self._recv_task()])
        github_bus.save_bus_state(self.harness.config, self._base_bus_state())
        self._run_sync(obs3, runs3, replies3, repeat_views=2)
        self.assertEqual(self.harness.read_task(self.RECV_TASK)["status"], "done")

        # 4. Non-squash 2-parent merge commit with second parent == head_sha.
        obs4, runs4, replies4 = self._merged_obs_and_evidence(merge_sha=self.TEST_MERGE_SHA, test_merge_sha=self.TEST_MERGE_SHA)
        self.harness.write_tasks([self._orig_task(merge_sha=self.TEST_MERGE_SHA), self._recv_task()])
        github_bus.save_bus_state(self.harness.config, self._base_bus_state())
        self._run_sync(obs4, runs4, replies4, repeat_views=2)
        self.assertEqual(self.harness.read_task(self.RECV_TASK)["status"], "done")

    def test_merge_tree_negative_cases(self) -> None:
        cases = (
            ("tampered_merge_tree", "merge_tree", "merge tree differs from verified CI test merge tree"),
            ("test_commit_wrong_second_parent", "test_parent", "CI test merge commit does not match candidate head"),
            ("test_commit_same_base_diff_tree", "test_tree", "merge tree differs from verified CI test merge tree"),
            ("run_head_tree_mismatch", "run_head_tree", "workflow run head commit tree mismatch"),
            ("commit_api_error", "api_error", "merge commit metadata unavailable"),
            ("local_git_merge_tree_mismatch", "local_mismatch", "local git merge tree mismatch"),
        )
        for label, kind, expected in cases:
            with self.subTest(case=label):
                h = self.harness
                run_tree = self.OTHER_TREE if kind == "run_head_tree" else None
                obs, runs, replies = self._merged_obs_and_evidence(run_head_tree=run_tree)
                orig_task = self._orig_task()
                if kind == "merge_tree":
                    remote_merge_sha = "c" * 40
                    obs["mergeCommit"] = {"oid": remote_merge_sha}
                    orig_task["merge_sha"] = remote_merge_sha
                    replies[f"repos/{self.REPO}/commits/{remote_merge_sha}"] = self._commit_payload(
                        remote_merge_sha, self.OTHER_TREE, [self.BASE_SHA],
                    )
                elif kind == "test_parent":
                    replies[f"repos/{self.REPO}/commits/{self.TEST_MERGE_SHA}"] = self._commit_payload(
                        self.TEST_MERGE_SHA, self.TEST_MERGE_TREE, [self.BASE_SHA, self.OTHER_SHA],
                    )
                elif kind == "test_tree":
                    replies[f"repos/{self.REPO}/commits/{self.TEST_MERGE_SHA}"] = self._commit_payload(
                        self.TEST_MERGE_SHA, self.OTHER_TREE, [self.BASE_SHA, self.HEAD_SHA],
                    )
                elif kind == "api_error":
                    replies[f"repos/{self.REPO}/commits/{self.MERGE_SHA}"] = github_bus.GitHubBusError("HTTP 500")
                elif kind == "local_mismatch":
                    # Override merge_sha with an existing local commit whose local tree differs from API.
                    obs["mergeCommit"] = {"oid": self.MOVED_DEV_SHA}
                    orig_task["merge_sha"] = self.MOVED_DEV_SHA
                    replies[f"repos/{self.REPO}/commits/{self.MOVED_DEV_SHA}"] = self._commit_payload(
                        self.MOVED_DEV_SHA, self.HEAD_TREE, [self.BASE_SHA],
                    )
                h.write_tasks([orig_task, self._recv_task()])
                github_bus.save_bus_state(h.config, self._base_bus_state())
                self._run_sync(obs, runs, replies, repeat_views=2)
                card = h.read_task(self.RECV_TASK)
                self.assertEqual((card["status"], card["ci_status"]), ("integrating", "running"))
                self.assertNotIn("merge_sha", card)
                self.assertIn(expected, card["next"])

        # Offline propagation on commit metadata lookup.
        h = self.harness
        obs, runs, replies = self._merged_obs_and_evidence()
        replies[f"repos/{self.REPO}/commits/{self.MERGE_SHA}"] = github_bus.GitHubBusOffline("offline")
        h.write_tasks([self._orig_task(), self._recv_task()])
        github_bus.save_bus_state(h.config, self._base_bus_state())
        self._run_sync(obs, runs, replies, repeat_views=2)
        self.assertIsNotNone(github_bus.load_bus_state(h.config)["offline_until"])
        self.assertEqual(h.read_task(self.RECV_TASK)["status"], "integrating")
        self.assertNotIn("merge_sha", h.read_task(self.RECV_TASK))

    def test_provenance_and_approval_negative_counterexamples(self) -> None:
        h = self.harness
        shared_pool_agents = {
            "codex": {"display_name": "Codex", "provider": "codex", "account_pool": "pool-a"},
            "codex2": {"display_name": "Codex2", "provider": "codex2", "account_pool": "pool-a"},
            "claude": {"display_name": "Claude", "provider": "claude", "account_pool": "pool-b"},
        }
        cases = (
            ("orig_diff_sha", "matching candidate SHA"),
            ("orig_wrong_pr", "matching PR binding"),
            ("orig_wrong_repo", "matching PR binding"),
            ("orig_wrong_branch", "matching candidate branch"),
            ("orig_wrong_merge_sha", "matching original merge SHA"),
            ("orig_unreachable_merge", "reachable original merge commit"),
            ("orig_unapproved_review", "valid approval status"),
            ("orig_missing_reviewed_sha", "same-SHA review approval"),
            ("orig_handoff_owner_is_reviewer", "independent reviewer"),
            ("orig_prev_owner_reviewer", "independent reviewer"),
            ("orig_same_account_pool", "independent reviewer"),
            ("orig_bad_handoff", "current candidate review handoff"),
            ("orig_reopened_status", "valid approval status"),
            ("orig_reopen_receipt_same_gen", "unrevoked approval"),
            ("orig_later_reopen_same_sha", "unrevoked approval"),
            ("orig_acceptance_reopened", "unrevoked approval"),
            ("orig_missing_trigger", "original delivery trigger record"),
            ("orig_stale_trigger_gen", "original delivery trigger record"),
            ("orig_wrong_trigger_sha", "original delivery trigger record"),
            ("orig_missing_attestation", "original delivery approval attestation"),
            ("same_generation_cross_card", "distinct candidate generation"),
            ("recv_unapproved_review", "valid approval status"),
            ("recv_prev_owner_reviewer", "independent reviewer"),
            ("recv_same_account_pool", "independent reviewer"),
            ("recv_bad_handoff", "current candidate review handoff"),
            ("recv_reopen_receipt", "unrevoked approval"),
            ("pre_approval_filter_preserved", "post-approval full CI"),
            ("missing_ci_integ_job", "ci-integ"),
            ("missing_smoke_job", "Smoke acceptance"),
            ("invalid_gate_log", "requires Change scope PR evidence"),
            ("draft_only_remaining", "Commit trailers"),
        )
        for label, expected_text in cases:
            with self.subTest(case=label):
                h.config.pop("agents", None)
                orig = self._orig_task()
                recv = self._recv_task()
                bus_state = self._base_bus_state()
                obs_kwargs: dict[str, Any] = {}
                if label == "orig_diff_sha":
                    orig["candidate_sha"] = self.OTHER_SHA
                elif label == "orig_wrong_pr":
                    orig["pr_url"] = f"https://github.com/{self.REPO}/pull/9999"
                    bus_state["tasks"][self.ORIG_TASK]["review_pr"]["number"] = 9999
                    bus_state["tasks"][self.ORIG_TASK]["full_ci_trigger"]["pr"] = 9999
                    bus_state["tasks"][self.ORIG_TASK]["full_ci_attested"]["pr"] = 9999
                    bus_state["tasks"][self.ORIG_TASK].pop("pre_approval_run_ids", None)
                elif label == "orig_wrong_repo":
                    orig["pr_url"] = f"https://github.com/other/repo/pull/{self.PR}"
                elif label == "orig_wrong_branch":
                    orig["candidate_branch"] = "other/branch"
                elif label == "orig_wrong_merge_sha":
                    orig["merge_sha"] = self.OTHER_SHA
                elif label == "orig_unreachable_merge":
                    orig["merge_reachability"] = "unreachable"
                elif label == "orig_unapproved_review":
                    orig["status"] = "review"
                elif label == "orig_missing_reviewed_sha":
                    orig["reviewed_sha"] = None
                elif label == "orig_handoff_owner_is_reviewer":
                    orig["candidate_review_handoff"]["owner"] = "Codex2"
                elif label == "orig_prev_owner_reviewer":
                    orig["previous_owners"] = ["Codex", "Codex2"]
                elif label == "orig_same_account_pool":
                    h.config["agents"] = shared_pool_agents
                elif label == "orig_bad_handoff":
                    orig["candidate_review_handoff"]["candidate_generation"] = "stale-gen"
                elif label == "orig_reopened_status":
                    orig["status"] = "in_progress"
                elif label == "orig_reopen_receipt_same_gen":
                    orig["worker_outcomes"]["reopen-1"] = {
                        "command": "reopen", "outcome": "advanced", "agent": "Codex2",
                        "role": "reviewer", "candidate_sha": self.HEAD_SHA,
                        "candidate_generation": self.ORIG_GEN, "at": "2026-12-28T23:00:00Z",
                    }
                elif label == "orig_later_reopen_same_sha":
                    orig["worker_outcomes"]["reopen-later"] = {
                        "command": "reopen", "outcome": "advanced", "agent": "Codex2",
                        "role": "reviewer", "candidate_sha": self.HEAD_SHA,
                        "candidate_generation": "other-gen", "at": "2026-12-28T23:59:00Z",
                    }
                elif label == "orig_acceptance_reopened":
                    orig["acceptance_review_request"] = {"state": "reopened"}
                elif label == "orig_missing_trigger":
                    bus_state["tasks"][self.ORIG_TASK].pop("full_ci_trigger", None)
                elif label == "orig_stale_trigger_gen":
                    bus_state["tasks"][self.ORIG_TASK]["full_ci_trigger"]["candidate_generation"] = "old-gen"
                elif label == "orig_wrong_trigger_sha":
                    bus_state["tasks"][self.ORIG_TASK]["full_ci_trigger"]["head_sha"] = self.OTHER_SHA
                elif label == "orig_missing_attestation":
                    bus_state["tasks"][self.ORIG_TASK].pop("full_ci_attested", None)
                elif label == "same_generation_cross_card":
                    recv["candidate_generation"] = self.ORIG_GEN
                    recv["candidate_review_handoff"]["candidate_generation"] = self.ORIG_GEN
                    recv["worker_outcomes"]["codex2-approve"]["candidate_generation"] = self.ORIG_GEN
                elif label == "recv_unapproved_review":
                    recv["status"] = "review"
                    recv["reviewed_sha"] = None
                elif label == "recv_prev_owner_reviewer":
                    recv["previous_owners"] = ["Claude", "Codex2"]
                elif label == "recv_same_account_pool":
                    h.config["agents"] = shared_pool_agents
                    recv["owner"] = "Codex"
                    recv["candidate_review_handoff"]["owner"] = "Codex"
                elif label == "recv_bad_handoff":
                    recv["candidate_review_handoff"]["candidate_branch"] = "wrong/branch"
                elif label == "recv_reopen_receipt":
                    recv["worker_outcomes"]["reopen-recv"] = {
                        "command": "reopen", "outcome": "advanced", "agent": "Codex2",
                        "role": "reviewer", "candidate_sha": self.HEAD_SHA,
                        "candidate_generation": self.RECV_GEN, "at": "2026-12-28T23:50:00Z",
                    }
                elif label == "pre_approval_filter_preserved":
                    bus_state["tasks"][self.ORIG_TASK]["full_ci_trigger"]["pre_existing_run_ids"].extend(
                        [self.CI_RUN, self.INTEG_RUN]
                    )
                elif label == "missing_ci_integ_job":
                    obs_kwargs["drop_checks"] = ("ci-integ",)
                elif label == "missing_smoke_job":
                    obs_kwargs["drop_checks"] = ("Smoke acceptance",)
                elif label == "invalid_gate_log":
                    obs_kwargs["bad_gate_log"] = True
                elif label == "draft_only_remaining":
                    obs_kwargs["draft_only"] = True

                obs, runs, replies = self._merged_obs_and_evidence(**obs_kwargs)
                h.write_tasks([orig, recv])
                github_bus.save_bus_state(h.config, bus_state)
                self._run_sync(obs, runs, replies, repeat_views=2)
                card = h.read_task(self.RECV_TASK)
                expected_status = "review" if label == "recv_unapproved_review" else "integrating"
                self.assertEqual((card["status"], card["ci_status"]), (expected_status, "running"))
                self.assertNotIn("merge_sha", card)
                self.assertIn(expected_text, card["next"])

        # Failed post-trigger run returns receiving task to in_progress with no merge_sha.
        h.config.pop("agents", None)
        obs, runs, replies = self._merged_obs_and_evidence(integ_conclusion="failure")
        h.write_tasks([self._orig_task(), self._recv_task()])
        github_bus.save_bus_state(h.config, self._base_bus_state())
        self._run_sync(obs, runs, replies, repeat_views=2)
        card = h.read_task(self.RECV_TASK)
        self.assertEqual((card["status"], card["ci_status"]), ("in_progress", "failure"))
        self.assertNotIn("merge_sha", card)

        # Wrong target branch (not dev) is rejected without adopting merge.
        obs_main, runs_main, replies_main = self._merged_obs_and_evidence(base_ref="main")
        h.write_tasks([self._orig_task(), self._recv_task()])
        github_bus.save_bus_state(h.config, self._base_bus_state())
        self._run_sync(obs_main, runs_main, replies_main, repeat_views=2)
        card_main = h.read_task(self.RECV_TASK)
        self.assertEqual(card_main["status"], "integrating")
        self.assertNotIn("merge_sha", card_main)

        # Direct provenance rejection when owner == reviewer on either card
        # (board load rejects identical owner/reviewer before sync_github_bus runs).
        for side in ("orig", "recv"):
            orig_direct = self._orig_task()
            recv_direct = self._recv_task()
            target = orig_direct if side == "orig" else recv_direct
            target["reviewer"] = target["owner"]
            target["candidate_review_handoff"]["reviewer"] = target["owner"]
            prov = github_bus._resolve_merged_pr_ci_provenance(
                h.config, self._base_bus_state(), {"tasks": [orig_direct, recv_direct]},
                self.REPO, recv_direct, obs,
            )
            self.assertIsNone(prov.origin_task_id)
            self.assertFalse(prov.verify_merge_tree)
            self.assertTrue(any("independent reviewer" in reason for reason in prov.missing_reasons))

        # Direct _excluded_pre_trigger_run_ids with missing trigger keeps peer pre_approval runs excluded.
        bus_missing = self._base_bus_state()
        bus_missing["tasks"][self.ORIG_TASK].pop("full_ci_trigger", None)
        excluded = github_bus._excluded_pre_trigger_run_ids(
            bus_missing,
            self._recv_task(),
            obs,
            config=h.config,
            status={"tasks": [self._orig_task(), self._recv_task()]},
            repo=self.REPO,
        )
        self.assertTrue({self.CI_RUN, self.INTEG_RUN}.issubset(excluded))

    def test_receiver_pre_approval_runs_still_require_original_delivery_trigger(self) -> None:
        cases = (
            ("g1_receiver_drafts_orig_valid", list(self.DRAFT_IDS), False, True),
            ("g2_receiver_drafts_orig_no_trigger", list(self.DRAFT_IDS), True, False),
            ("g3_receiver_no_record_orig_no_trigger", None, True, False),
            ("g4_receiver_full_runs_orig_no_trigger", [*self.DRAFT_IDS, self.CI_RUN, self.INTEG_RUN], True, False),
        )
        for label, recv_pre, drop_trigger, accepted in cases:
            with self.subTest(case=label):
                h = self.harness
                bus_state = self._base_bus_state()
                key = f"{self.PR}:{self.HEAD_SHA}"
                recv_entry = bus_state["tasks"][self.RECV_TASK]
                if recv_pre is None:
                    recv_entry.pop("pre_approval_run_ids", None)
                else:
                    recv_entry["pre_approval_run_ids"] = {key: list(recv_pre)}
                if drop_trigger:
                    bus_state["tasks"][self.ORIG_TASK].pop("full_ci_trigger", None)
                h.write_tasks([self._orig_task(), self._recv_task()])
                github_bus.save_bus_state(h.config, bus_state)
                obs, runs, replies = self._merged_obs_and_evidence()
                self._run_sync(obs, runs, replies, repeat_views=2)
                card = h.read_task(self.RECV_TASK)
                if accepted:
                    self.assertEqual(
                        (card["status"], card["ci_status"], card.get("merge_sha")),
                        ("done", "success", self.MERGE_SHA),
                    )
                else:
                    self.assertEqual((card["status"], card["ci_status"]), ("integrating", "running"))
                    self.assertNotIn("merge_sha", card)
                    self.assertIn("original delivery trigger record", card["next"])


class PostApprovalProvenanceAndReusedJobTests(unittest.TestCase):
    """DEV-FIX-86B6BE7DB66B03E5: prevent post-approval CI pollution and verify reused attempt jobs."""

    REPO = "ajoe734/drts-fleet-platform"

    def setUp(self) -> None:
        self.harness = SyncGitHubBusEntryPointTests()
        self.harness.REPO = self.REPO
        self.harness.setUp()
        self.addCleanup(self.harness.doCleanups)
        self.harness.config["github_bus"]["reviewers"] = {"Codex": ["Codex"], "Codex2": ["Codex2"]}

    @staticmethod
    def _gate_log(
        *,
        repo: str,
        pr: int,
        sha: str,
        branch: str,
        run_id: int,
        run_attempt: int,
        path: str,
        updated_at: str = "2026-12-29T01:14:44Z",
        test_merge_sha: str = "6a846d98c2b7b118f97af6d23a2a1d9246409f36",
        ts: str = "2026-12-29T01:14:55.0000000Z",
    ) -> subprocess.CompletedProcess[str]:
        lines = [
            "##[group]Run if ...", "env:", "  EVENT_NAME: pull_request",
            "  EVENT_ACTION: ready_for_review", "  BASE_REF: dev", "  PR_DRAFT: false",
            f"  PR_NUMBER: {pr}", f"  PR_HEAD_SHA: {sha}", f"  PR_HEAD_REF: {branch}",
            f"  PR_HEAD_REPO: {repo}", f"  REPO: {repo}", f"  RUN_ID: {run_id}",
            f"  PR_UPDATED_AT: {updated_at}", f"  GITHUB_SHA: {test_merge_sha}",
            f"  RUN_ATTEMPT: {run_attempt}", f"  CURRENT_WORKFLOW_PATH: {path}", "##[endgroup]",
            f"Same-SHA approval verified for PR #{pr} head {sha}: running full CI.",
        ]
        header = "".join(f"{ts} {line}\n" for line in lines)
        return subprocess.CompletedProcess([], 0, header, "")

    def _make_task(
        self,
        *,
        task_id: str,
        owner: str,
        reviewer: str,
        sha: str,
        branch: str,
        pr: int,
        gen: str,
        approved_at: str | None,
        status: str = "integrating",
        reviewed_sha: str | None = None,
        required_acceptance: list[str] | None = None,
    ) -> dict[str, Any]:
        outcomes: dict[str, Any] = {}
        if approved_at is not None:
            outcomes["approve-1"] = {
                "command": "approve", "outcome": "advanced", "agent": reviewer,
                "role": "reviewer", "candidate_sha": sha,
                "candidate_generation": gen, "at": approved_at,
            }
        task: dict[str, Any] = {
            "id": task_id, "title": task_id, "phase": "test", "summary_zh": task_id,
            "owner": owner, "reviewer": reviewer, "previous_owners": [owner],
            "status": status, "depends_on": [], "artifacts": [], "acceptance": [],
            "next": "approved", "last_update": approved_at or "2026-12-29T01:00:00Z",
            "candidate_lifecycle_version": 1, "mutates_canonical": True,
            "candidate_generation": gen, "candidate_sha": sha,
            "reviewed_sha": sha if reviewed_sha is None else reviewed_sha,
            "candidate_branch": branch,
            "pr_url": f"https://github.com/{self.REPO}/pull/{pr}",
            "candidate_review_handoff": {
                "owner": owner, "reviewer": reviewer,
                "candidate_sha": sha, "candidate_branch": branch,
                "candidate_generation": gen,
            },
            "worker_outcomes": outcomes,
        }
        if required_acceptance is not None:
            task["required_acceptance"] = required_acceptance
        return task

    def _make_run(
        self,
        *,
        run_id: int,
        name: str,
        wf_id: int,
        path: str,
        branch: str,
        sha: str,
        created_at: str,
        run_started_at: str,
        updated_at: str,
        run_attempt: int = 1,
        event: str = "pull_request",
        status: str = "completed",
        conclusion: str | None = "success",
        pull_requests: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        return {
            "id": run_id, "name": name, "workflow_id": wf_id, "event": event,
            "path": path, "run_attempt": run_attempt,
            "head_branch": branch, "head_sha": sha,
            "pull_requests": [] if pull_requests is None else pull_requests,
            "created_at": created_at, "run_started_at": run_started_at, "updated_at": updated_at,
            "status": status, "conclusion": conclusion,
            "html_url": f"https://github.com/{self.REPO}/actions/runs/{run_id}",
        }

    def _make_check(
        self,
        run: dict[str, Any],
        name: str,
        job_id: int,
        started_at: str,
        completed_at: str,
        conclusion: str = "SUCCESS",
        status: str = "COMPLETED",
    ) -> dict[str, Any]:
        return {
            "__typename": "CheckRun", "workflowName": run["name"], "name": name,
            "status": status, "conclusion": conclusion,
            "startedAt": started_at, "completedAt": completed_at,
            "detailsUrl": f"{run['html_url']}/job/{job_id}",
        }

    def _make_job(
        self,
        run: dict[str, Any],
        name: str,
        job_id: int,
        *,
        created_at: str,
        started_at: str,
        completed_at: str,
        conclusion: str = "success",
        status: str = "completed",
        run_attempt: int | None = None,
    ) -> dict[str, Any]:
        return {
            "id": job_id, "node_id": f"job-node-{job_id}",
            "run_id": run["id"], "run_attempt": run["run_attempt"] if run_attempt is None else run_attempt,
            "name": name, "head_sha": run["head_sha"], "head_branch": run["head_branch"],
            "workflow_name": run["name"],
            "status": status, "conclusion": conclusion,
            "created_at": created_at, "started_at": started_at, "completed_at": completed_at,
            "html_url": f"{run['html_url']}/job/{job_id}",
        }

    def _run_sync(
        self,
        pr: int,
        sha: str,
        obs: dict[str, Any],
        runs: list[dict[str, Any]],
        replies: dict[str, Any],
        *,
        repeat: int = 3,
    ) -> None:
        h = self.harness
        h.view_scripts.clear()
        h.actions_scripts.clear()
        h.api_scripts.clear()
        h.queue_view(pr, *([copy.deepcopy(obs)] * repeat))
        h.queue_actions_runs(sha, *([{"workflow_runs": copy.deepcopy(runs)}] * repeat))
        orig_run_gh = github_bus.run_gh
        real_respond = h._respond

        def api_dispatch(args: list[str], *a: Any, **kw: Any) -> Any:
            if args and args[0] == "api" and args[1] in replies:
                item = replies[args[1]]
                if isinstance(item, Exception):
                    raise item
                return real_respond(args, copy.deepcopy(item))
            return orig_run_gh(args, *a, **kw)

        with mock.patch.object(github_bus, "run_gh", side_effect=api_dispatch):
            h.sync()

    def _build_4872_fixture(
        self,
        *,
        state: str = "MERGED",
        integ_attempt: int = 2,
        integ_conclusion: str = "success",
        candidate_log_attempt: int = 1,
        candidate_created_at: str = "2026-12-29T01:53:24Z",
        candidate_started_at: str = "2026-12-29T01:14:54Z",
        candidate_completed_at: str = "2026-12-29T01:14:59Z",
        integ_run_started_at: str = "2026-12-29T01:53:16Z",
        extra_runs: list[dict[str, Any]] | None = None,
        extra_checks: list[dict[str, Any]] | None = None,
    ) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any], dict[str, Any]]:
        pr = 4872
        sha = "c7ce65538e775e5bdaa2ec3d35c2679cda1a3351"
        merge_sha = "096b53deeb5fea5eeef204a4b28da9e1b781aa13"
        branch = "gemini/f09-dispatch-order-status-and-selection-20261227"
        gen = "30eca409c9c948c18d579f3dcf1ef9d2"
        draft_ids = [
            52415110712, 52415110738, 52415110756, 52415110770,
            52415110776, 52415110777, 52415110781, 52415110832,
        ]
        draft_runs = [
            self._make_run(
                run_id=52415110777, name="CI", wf_id=101, path=".github/workflows/ci.yml",
                branch=branch, sha=sha, created_at="2026-12-29T00:14:06Z",
                run_started_at="2026-12-29T00:14:06Z", updated_at="2026-12-29T00:16:43Z",
            ),
            self._make_run(
                run_id=52415110770, name="CI (integration trunk)", wf_id=102, path=".github/workflows/ci-integ.yml",
                branch=branch, sha=sha, created_at="2026-12-29T00:14:06Z",
                run_started_at="2026-12-29T00:14:06Z", updated_at="2026-12-29T01:14:48Z",
                conclusion="cancelled",
            ),
        ]
        open_pr_links = (
            [{"number": pr, "head": {"sha": sha, "ref": branch}, "base": {"ref": "dev"}}]
            if state == "OPEN"
            else []
        )
        ci_run = self._make_run(
            run_id=52423509073, name="CI", wf_id=101, path=".github/workflows/ci.yml",
            branch=branch, sha=sha, created_at="2026-12-29T01:14:46Z",
            run_started_at="2026-12-29T01:14:46Z", updated_at="2026-12-29T01:22:25Z",
            pull_requests=open_pr_links,
        )
        integ_run = self._make_run(
            run_id=52423509041, name="CI (integration trunk)", wf_id=102, path=".github/workflows/ci-integ.yml",
            branch=branch, sha=sha, created_at="2026-12-29T01:14:46Z",
            run_started_at=integ_run_started_at, updated_at="2026-12-29T01:54:22Z",
            run_attempt=integ_attempt, conclusion=integ_conclusion,
            pull_requests=open_pr_links,
        )
        runs = [*draft_runs, ci_run, integ_run, *(extra_runs or [])]
        rollup = [
            self._make_check(draft_runs[0], "Commit trailers (draft fast check)", 1001, "2026-12-29T00:14:10Z", "2026-12-29T00:15:00Z"),
            self._make_check(draft_runs[0], "Runtime mirror guard (draft fast check)", 1002, "2026-12-29T00:14:10Z", "2026-12-29T00:15:00Z"),
            self._make_check(draft_runs[0], "Smoke acceptance (draft fast check)", 1003, "2026-12-29T00:14:10Z", "2026-12-29T00:16:00Z"),
            self._make_check(draft_runs[1], "ci-integ (draft checkpoint)", 1004, "2026-12-29T00:14:10Z", "2026-12-29T01:14:48Z", conclusion="CANCELLED"),
            self._make_check(ci_run, "Change scope", 162165157299, "2026-12-29T01:14:53Z", "2026-12-29T01:16:13Z"),
            self._make_check(ci_run, "Runtime mirror guard", 162165846070, "2026-12-29T01:16:54Z", "2026-12-29T01:17:14Z"),
            self._make_check(ci_run, "Commit trailers", 162165846096, "2026-12-29T01:17:05Z", "2026-12-29T01:17:26Z"),
            self._make_check(ci_run, "Smoke acceptance", 162168448298, "2026-12-29T01:22:22Z", "2026-12-29T01:22:25Z"),
            self._make_check(integ_run, "candidate", 162182471457, candidate_started_at, candidate_completed_at),
            self._make_check(integ_run, "ci-integ", 162182816825, "2026-12-29T01:54:17Z", "2026-12-29T01:54:21Z", conclusion=integ_conclusion.upper()),
            *(extra_checks or []),
        ]
        obs: dict[str, Any] = {
            "url": f"https://github.com/{self.REPO}/pull/{pr}", "number": pr,
            "state": state, "isDraft": False, "baseRefName": "dev",
            "headRefName": branch, "headRefOid": sha,
            "mergeStateStatus": "UNKNOWN" if state == "MERGED" else "CLEAN",
            "mergeCommit": {"oid": merge_sha} if state == "MERGED" else None,
            "mergedAt": "2026-12-29T02:05:14Z" if state == "MERGED" else None,
            "autoMergeRequest": None, "statusCheckRollup": rollup,
        }
        ci_jobs = [
            self._make_job(ci_run, "Change scope", 162165157299, created_at="2026-12-29T01:14:46Z", started_at="2026-12-29T01:14:53Z", completed_at="2026-12-29T01:16:13Z"),
            self._make_job(ci_run, "Runtime mirror guard", 162165846070, created_at="2026-12-29T01:16:14Z", started_at="2026-12-29T01:16:54Z", completed_at="2026-12-29T01:17:14Z"),
            self._make_job(ci_run, "Commit trailers", 162165846096, created_at="2026-12-29T01:16:14Z", started_at="2026-12-29T01:17:05Z", completed_at="2026-12-29T01:17:26Z"),
            self._make_job(ci_run, "Smoke acceptance", 162168448298, created_at="2026-12-29T01:17:27Z", started_at="2026-12-29T01:22:22Z", completed_at="2026-12-29T01:22:25Z"),
        ]
        integ_jobs = [
            self._make_job(integ_run, "candidate", 162182471457, created_at=candidate_created_at, started_at=candidate_started_at, completed_at=candidate_completed_at),
            self._make_job(integ_run, "ci-integ", 162182816825, created_at="2026-12-29T01:54:10Z", started_at="2026-12-29T01:54:17Z", completed_at="2026-12-29T01:54:21Z", conclusion=integ_conclusion),
        ]
        replies: dict[str, Any] = {
            f"repos/{self.REPO}/actions/runs/{ci_run['id']}/attempts/1/jobs?per_page=100": [{"total_count": len(ci_jobs), "jobs": ci_jobs}],
            f"repos/{self.REPO}/actions/runs/{integ_run['id']}/attempts/{integ_attempt}/jobs?per_page=100": [{"total_count": len(integ_jobs), "jobs": integ_jobs}],
            f"repos/{self.REPO}/actions/jobs/162165157299/logs": self._gate_log(repo=self.REPO, pr=pr, sha=sha, branch=branch, run_id=ci_run["id"], run_attempt=1, path=ci_run["path"]),
            f"repos/{self.REPO}/actions/jobs/162182471457/logs": self._gate_log(repo=self.REPO, pr=pr, sha=sha, branch=branch, run_id=integ_run["id"], run_attempt=candidate_log_attempt, path=integ_run["path"]),
        }
        task = self._make_task(
            task_id="F09-DISPATCH-ORDER-STATUS-AND-SELECTION-20261227",
            owner="Claude2", reviewer="Codex2", sha=sha, branch=branch, pr=pr, gen=gen,
            approved_at="2026-12-29T01:12:57Z",
            required_acceptance=["same_sha_independent_review_ci_dev_merge"],
        )
        task["__draft_ids"] = draft_ids
        task["__merge_sha"] = merge_sha
        return obs, runs, replies, task

    def _build_4939_fixture(self) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, Any], dict[str, Any], list[int], list[int]]:
        pr = 4939
        sha = "eceb1b01cfee37fc6e0be81ae43beeb9875fb5d1"
        merge_sha = "b8a911d7d97a412b0fc43e8f2e1c39ee849612b6"
        branch = "claude/ops-console-tsconfig-tests-20261229"
        gen = "d014b233717043ce80b77ebc83c1692a"
        draft_ids = [52376169887, 52376170019, 52376170020]
        post_ids = [52377982568, 52377982827, 52428920914, 52428920928, 52428921015, 52432495625, 52432496129]
        ci_run = self._make_run(
            run_id=52432496129, name="CI", wf_id=101, path=".github/workflows/ci.yml",
            branch=branch, sha=sha, created_at="2026-12-29T02:22:08Z",
            run_started_at="2026-12-29T02:22:08Z", updated_at="2026-12-29T02:28:46Z",
        )
        integ_run = self._make_run(
            run_id=52432495625, name="CI (integration trunk)", wf_id=102, path=".github/workflows/ci-integ.yml",
            branch=branch, sha=sha, created_at="2026-12-29T02:22:08Z",
            run_started_at="2026-12-29T02:22:08Z", updated_at="2026-12-29T02:53:59Z",
        )
        earlier_fail = self._make_run(
            run_id=52377982827, name="CI (integration trunk)", wf_id=102, path=".github/workflows/ci-integ.yml",
            branch=branch, sha=sha, created_at="2026-12-28T20:21:22Z",
            run_started_at="2026-12-28T20:21:22Z", updated_at="2026-12-28T20:56:05Z", conclusion="failure",
        )
        earlier_cancel = self._make_run(
            run_id=52428920914, name="CI (integration trunk)", wf_id=102, path=".github/workflows/ci-integ.yml",
            branch=branch, sha=sha, created_at="2026-12-29T01:55:08Z",
            run_started_at="2026-12-29T01:55:08Z", updated_at="2026-12-29T02:22:10Z", conclusion="cancelled",
        )
        runs = [earlier_fail, earlier_cancel, ci_run, integ_run]
        rollup = [
            self._make_check(ci_run, "Change scope", 162195280274, "2026-12-29T02:22:16Z", "2026-12-29T02:23:51Z"),
            self._make_check(ci_run, "Runtime mirror guard", 162196047940, "2026-12-29T02:23:58Z", "2026-12-29T02:24:16Z"),
            self._make_check(ci_run, "Commit trailers", 162196047930, "2026-12-29T02:24:09Z", "2026-12-29T02:24:33Z"),
            self._make_check(ci_run, "Smoke acceptance", 162198107883, "2026-12-29T02:28:42Z", "2026-12-29T02:28:45Z"),
            self._make_check(integ_run, "candidate", 162195297972, "2026-12-29T02:22:17Z", "2026-12-29T02:22:21Z"),
            self._make_check(integ_run, "ci-integ", 162209237423, "2026-12-29T02:53:57Z", "2026-12-29T02:53:59Z"),
        ]
        obs: dict[str, Any] = {
            "url": f"https://github.com/{self.REPO}/pull/{pr}", "number": pr,
            "state": "MERGED", "isDraft": False, "baseRefName": "dev",
            "headRefName": branch, "headRefOid": sha, "mergeStateStatus": "UNKNOWN",
            "mergeCommit": {"oid": merge_sha}, "mergedAt": "2026-12-29T03:00:06Z",
            "autoMergeRequest": None, "statusCheckRollup": rollup,
        }
        ci_jobs = [
            self._make_job(ci_run, "Change scope", 162195280274, created_at="2026-12-29T02:22:08Z", started_at="2026-12-29T02:22:16Z", completed_at="2026-12-29T02:23:51Z"),
            self._make_job(ci_run, "Runtime mirror guard", 162196047940, created_at="2026-12-29T02:23:52Z", started_at="2026-12-29T02:23:58Z", completed_at="2026-12-29T02:24:16Z"),
            self._make_job(ci_run, "Commit trailers", 162196047930, created_at="2026-12-29T02:23:52Z", started_at="2026-12-29T02:24:09Z", completed_at="2026-12-29T02:24:33Z"),
            self._make_job(ci_run, "Smoke acceptance", 162198107883, created_at="2026-12-29T02:24:34Z", started_at="2026-12-29T02:28:42Z", completed_at="2026-12-29T02:28:45Z"),
        ]
        integ_jobs = [
            self._make_job(integ_run, "candidate", 162195297972, created_at="2026-12-29T02:22:08Z", started_at="2026-12-29T02:22:17Z", completed_at="2026-12-29T02:22:21Z"),
            self._make_job(integ_run, "ci-integ", 162209237423, created_at="2026-12-29T02:53:50Z", started_at="2026-12-29T02:53:57Z", completed_at="2026-12-29T02:53:59Z"),
        ]
        replies: dict[str, Any] = {
            f"repos/{self.REPO}/actions/runs/{ci_run['id']}/attempts/1/jobs?per_page=100": [{"total_count": len(ci_jobs), "jobs": ci_jobs}],
            f"repos/{self.REPO}/actions/runs/{integ_run['id']}/attempts/1/jobs?per_page=100": [{"total_count": len(integ_jobs), "jobs": integ_jobs}],
            f"repos/{self.REPO}/actions/jobs/162195280274/logs": self._gate_log(
                repo=self.REPO, pr=pr, sha=sha, branch=branch, run_id=ci_run["id"], run_attempt=1, path=ci_run["path"],
                updated_at="2026-12-29T02:22:06Z", test_merge_sha="82fc32640afe055e9a0bdc7018f81dd94a07d188", ts="2026-12-29T02:22:18.0000000Z",
            ),
            f"repos/{self.REPO}/actions/jobs/162195297972/logs": self._gate_log(
                repo=self.REPO, pr=pr, sha=sha, branch=branch, run_id=integ_run["id"], run_attempt=1, path=integ_run["path"],
                updated_at="2026-12-29T02:22:06Z", test_merge_sha="82fc32640afe055e9a0bdc7018f81dd94a07d188", ts="2026-12-29T02:22:18.0000000Z",
            ),
        }
        task = self._make_task(
            task_id="OPS-CONSOLE-IMAGE-BUILD-TESTS-20261229",
            owner="Claude", reviewer="Codex", sha=sha, branch=branch, pr=pr, gen=gen,
            approved_at="2026-12-28T20:20:42Z",
        )
        task["__merge_sha"] = merge_sha
        return obs, runs, replies, task, draft_ids, post_ids

    def test_4872_polluted_record_and_reused_candidate_job_reconcile_idempotently(self) -> None:
        obs, runs, replies, task = self._build_4872_fixture()
        draft_ids = task.pop("__draft_ids")
        merge_sha = task.pop("__merge_sha")
        key = f"4872:{task['candidate_sha']}"
        polluted_pre = sorted({*draft_ids, 52423509041, 52423509073})
        bus_state = github_bus.default_bus_state()
        bus_state["tasks"][task["id"]] = {
            "review_pr": {"number": 4872, "url": obs["url"], "branch": task["candidate_branch"], "head_sha": task["candidate_sha"], "state": "bound"},
            "pre_approval_run_ids": {key: list(polluted_pre)},
            "full_ci_attested": {"pr": 4872, "head_sha": task["candidate_sha"], "candidate_generation": task["candidate_generation"]},
            "full_ci_triggered": {"pr": 4872, "head_sha": task["candidate_sha"], "candidate_generation": task["candidate_generation"]},
            "full_ci_trigger": {
                "pr": 4872, "head_sha": task["candidate_sha"],
                "candidate_generation": task["candidate_generation"],
                "pre_existing_run_ids": list(draft_ids),
            },
        }
        h = self.harness
        h.write_tasks([task])
        github_bus.save_bus_state(h.config, bus_state)
        start_logs = len(h.read_logs())
        for _ in range(3):
            self._run_sync(4872, task["candidate_sha"], obs, runs, replies, repeat=3)
            card = h.read_task(task["id"])
            self.assertEqual((card["status"], card["ci_status"], card.get("merge_sha")), ("acceptance", "success", merge_sha))
            st = github_bus.load_bus_state(h.config)["tasks"][task["id"]]
            self.assertEqual(st["pre_approval_run_ids"][key], polluted_pre)
            self.assertEqual(st["full_ci_trigger"]["pre_existing_run_ids"], draft_ids)
        receipts = [r["merge_sha"] for r in h.read_logs()[start_logs:] if r.get("type") == "candidate_reconciled" and r.get("merge_sha")]
        self.assertEqual(receipts, [merge_sha])
        self.assertFalse(h.ready_calls or h.rerun_calls or h.cancel_calls or h.merge_calls)

    def test_4872_retained_retry_recovery_never_pollutes_pre_approval_run_ids(self) -> None:
        obs, runs, replies, task = self._build_4872_fixture(state="OPEN")
        draft_ids = task.pop("__draft_ids")
        task.pop("__merge_sha")
        key = f"4872:{task['candidate_sha']}"
        # Card moved to in_progress on attempt-1 failure (retained CI retry).
        retry_task = {
            **task,
            "status": "in_progress",
            "ci_status": "failure",
            "ci_sha": task["candidate_sha"],
            "ci_run_url": f"https://github.com/{self.REPO}/actions/runs/52423509041/job/162182816825",
        }
        bus_state = github_bus.default_bus_state()
        bus_state["tasks"][task["id"]] = {
            "review_pr": {"number": 4872, "url": obs["url"], "branch": task["candidate_branch"], "head_sha": task["candidate_sha"], "state": "open"},
            "pre_approval_run_ids": {key: list(draft_ids)},
            "full_ci_attested": {"pr": 4872, "head_sha": task["candidate_sha"], "candidate_generation": task["candidate_generation"]},
            "full_ci_triggered": {"pr": 4872, "head_sha": task["candidate_sha"], "candidate_generation": task["candidate_generation"]},
            "full_ci_trigger": {
                "pr": 4872, "head_sha": task["candidate_sha"],
                "candidate_generation": task["candidate_generation"],
                "pre_existing_run_ids": list(draft_ids),
            },
        }
        h = self.harness
        h.write_tasks([retry_task])
        github_bus.save_bus_state(h.config, bus_state)
        with mock.patch.object(github_bus, "_retry_has_local_work", return_value=False):
            self._run_sync(4872, task["candidate_sha"], obs, runs, replies, repeat=4)
        card = h.read_task(task["id"])
        self.assertEqual((card["status"], card["ci_status"]), ("integrating", "success"))
        st = github_bus.load_bus_state(h.config)["tasks"][task["id"]]
        self.assertEqual(st["pre_approval_run_ids"][key], draft_ids)

    def test_4939_polluted_record_reconciles_idempotently(self) -> None:
        obs, runs, replies, task, draft_ids, post_ids = self._build_4939_fixture()
        merge_sha = task.pop("__merge_sha")
        key = f"4939:{task['candidate_sha']}"
        polluted_pre = sorted({*draft_ids, *post_ids})
        bus_state = github_bus.default_bus_state()
        bus_state["tasks"][task["id"]] = {
            "review_pr": {"number": 4939, "url": obs["url"], "branch": task["candidate_branch"], "head_sha": task["candidate_sha"], "state": "bound"},
            "pre_approval_run_ids": {key: list(polluted_pre)},
            "full_ci_attested": {"pr": 4939, "head_sha": task["candidate_sha"], "candidate_generation": task["candidate_generation"]},
            "full_ci_triggered": {"pr": 4939, "head_sha": task["candidate_sha"], "candidate_generation": task["candidate_generation"]},
            "full_ci_trigger": {
                "pr": 4939, "head_sha": task["candidate_sha"],
                "candidate_generation": task["candidate_generation"],
                "pre_existing_run_ids": list(draft_ids),
            },
        }
        h = self.harness
        h.write_tasks([task])
        github_bus.save_bus_state(h.config, bus_state)
        start_logs = len(h.read_logs())
        for _ in range(3):
            self._run_sync(4939, task["candidate_sha"], obs, runs, replies, repeat=3)
            card = h.read_task(task["id"])
            self.assertEqual((card["status"], card["ci_status"], card.get("merge_sha")), ("done", "success", merge_sha))
            st = github_bus.load_bus_state(h.config)["tasks"][task["id"]]
            self.assertEqual(st["pre_approval_run_ids"][key], polluted_pre)
        receipts = [r["merge_sha"] for r in h.read_logs()[start_logs:] if r.get("type") == "candidate_reconciled" and r.get("merge_sha")]
        self.assertEqual(receipts, [merge_sha])
        self.assertFalse(h.ready_calls or h.rerun_calls or h.cancel_calls or h.merge_calls)

    def test_4903_control_and_cross_card_adoption_with_polluted_origin(self) -> None:
        obs, runs, replies, orig, draft_ids, post_ids = self._build_4939_fixture()
        merge_sha = orig.pop("__merge_sha")
        orig.update(status="done", ci_status="success", ci_sha=orig["candidate_sha"], merge_sha=merge_sha, merge_reachability="verified")
        # 1. Clean #4903-shaped control (pre_approval == trigger pre_existing)
        ctrl = self._make_task(
            task_id="C080-CONTROL", owner="Codex2", reviewer="Claude",
            sha=orig["candidate_sha"], branch=orig["candidate_branch"], pr=4939,
            gen="8d9a659a3fbf4b63ba146953ce544e41", approved_at="2026-12-28T20:20:42Z",
            required_acceptance=["same_sha_independent_review_ci_dev_merge"],
        )
        key = f"4939:{orig['candidate_sha']}"
        ctrl_bus = github_bus.default_bus_state()
        ctrl_bus["tasks"][ctrl["id"]] = {
            "review_pr": {"number": 4939, "url": obs["url"], "branch": ctrl["candidate_branch"], "head_sha": ctrl["candidate_sha"], "state": "bound"},
            "pre_approval_run_ids": {key: list(draft_ids)},
            "full_ci_attested": {"pr": 4939, "head_sha": ctrl["candidate_sha"], "candidate_generation": ctrl["candidate_generation"]},
            "full_ci_trigger": {"pr": 4939, "head_sha": ctrl["candidate_sha"], "candidate_generation": ctrl["candidate_generation"], "pre_existing_run_ids": list(draft_ids)},
        }
        h = self.harness
        h.write_tasks([ctrl])
        github_bus.save_bus_state(h.config, ctrl_bus)
        self._run_sync(4939, ctrl["candidate_sha"], obs, runs, replies, repeat=2)
        self.assertEqual((h.read_task(ctrl["id"])["status"], h.read_task(ctrl["id"]).get("merge_sha")), ("acceptance", merge_sha))

        # 2. Cross-card adoption succeeds when orig has polluted pre_approval_run_ids + valid approval timestamp.
        base_sha = "1" * 40
        shared_tree = "2" * 40
        test_merge_sha = "82fc32640afe055e9a0bdc7018f81dd94a07d188"
        adopt_replies = {
            **replies,
            f"repos/{self.REPO}/commits/{merge_sha}": {
                "sha": merge_sha, "commit": {"tree": {"sha": shared_tree}}, "parents": [{"sha": base_sha}],
            },
            f"repos/{self.REPO}/commits/{orig['candidate_sha']}": {
                "sha": orig["candidate_sha"], "commit": {"tree": {"sha": shared_tree}}, "parents": [{"sha": base_sha}],
            },
            f"repos/{self.REPO}/commits/{test_merge_sha}": {
                "sha": test_merge_sha, "commit": {"tree": {"sha": shared_tree}},
                "parents": [{"sha": base_sha}, {"sha": orig["candidate_sha"]}],
            },
        }
        recv = self._make_task(
            task_id="ADOPTER-AFTER-POLLUTION", owner="Gemini", reviewer="Codex2",
            sha=orig["candidate_sha"], branch=orig["candidate_branch"], pr=4939,
            gen="99998888777766665555444433332222", approved_at="2026-12-29T03:05:00Z",
        )
        bus = github_bus.default_bus_state()
        bus["tasks"][orig["id"]] = {
            "review_pr": {"number": 4939, "url": obs["url"], "branch": orig["candidate_branch"], "head_sha": orig["candidate_sha"], "state": "merged"},
            "pre_approval_run_ids": {key: sorted({*draft_ids, *post_ids})},
            "full_ci_attested": {"pr": 4939, "head_sha": orig["candidate_sha"], "candidate_generation": orig["candidate_generation"]},
            "full_ci_trigger": {"pr": 4939, "head_sha": orig["candidate_sha"], "candidate_generation": orig["candidate_generation"], "pre_existing_run_ids": list(draft_ids)},
        }
        # Give recv a pre-approval entry created after its own approval fails without orig, proving orig resolved it.
        bus["tasks"][recv["id"]] = {
            "review_pr": {"number": 4939, "url": obs["url"], "branch": recv["candidate_branch"], "head_sha": recv["candidate_sha"], "state": "bound"},
            "pre_approval_run_ids": {key: sorted({*draft_ids, 52432495625, 52432496129})},
        }
        h.write_tasks([orig, recv])
        github_bus.save_bus_state(h.config, bus)
        self._run_sync(4939, orig["candidate_sha"], obs, runs, adopt_replies, repeat=2)
        self.assertEqual((h.read_task(recv["id"])["status"], h.read_task(recv["id"]).get("merge_sha")), ("done", merge_sha))

        # 3. Fails closed when orig has polluted pre_approval_run_ids AND missing approval timestamp.
        orig_no_ts = {**orig, "worker_outcomes": {}}
        recv2 = {**recv, "id": "ADOPTER-FAIL-CLOSED"}
        bus2 = copy.deepcopy(bus)
        bus2["tasks"][recv2["id"]] = bus2["tasks"].pop(recv["id"])
        prov = github_bus._resolve_merged_pr_ci_provenance(
            h.config, bus2, {"tasks": [orig_no_ts, recv2]}, self.REPO, recv2, obs,
        )
        self.assertTrue({52432495625, 52432496129}.issubset(prov.excluded_run_ids))

    def test_blocked_retained_approval_and_lookup_failure_never_pollute_or_trigger_ready(self) -> None:
        obs, runs, replies, task = self._build_4872_fixture(state="OPEN")
        draft_ids = task.pop("__draft_ids")
        task.pop("__merge_sha")
        key = f"4872:{task['candidate_sha']}"
        # 1. Blocked task with retained unrevoked same-SHA approval must not record post-approval runs.
        blocked_task = {**task, "status": "blocked"}
        self.assertFalse(github_bus._should_record_pre_approval_run_ids(blocked_task, task["candidate_sha"], obs))
        # 2. workflowRunLookupFailed blocks recording even for unapproved review task.
        review_task = {**task, "status": "review", "reviewed_sha": None, "worker_outcomes": {}}
        failed_obs = {**obs, "workflowRunLookupFailed": True}
        entry: dict[str, Any] = {"pre_approval_run_ids": {key: list(draft_ids)}}
        self.assertFalse(github_bus._should_record_pre_approval_run_ids(review_task, task["candidate_sha"], failed_obs))
        github_bus._record_pre_approval_run_ids(entry, 4872, task["candidate_sha"], failed_obs)
        self.assertEqual(entry["pre_approval_run_ids"][key], draft_ids)
        # 3. _sync_pr_draft_state_for_candidate never triggers pr ready when workflowRunLookupFailed is True.
        draft_obs = {**failed_obs, "isDraft": True}
        bus_state = github_bus.default_bus_state()
        bus_state["tasks"][task["id"]] = entry
        readied, converted = github_bus._sync_pr_draft_state_for_candidate(
            self.harness.config, bus_state, self.REPO, task, 4872,
            task["candidate_branch"], task["candidate_sha"], draft_obs,
        )
        self.assertEqual((readied, converted), (False, False))
        self.assertNotIn("full_ci_trigger", bus_state["tasks"][task["id"]])
        self.assertFalse(self.harness.ready_calls)
        # 4. Revoked approval (reopen receipt) allows recording again on clean observation.
        revoked_task = {
            **task, "status": "in_progress",
            "worker_outcomes": {
                **task["worker_outcomes"],
                "reopen-1": {
                    "command": "reopen", "outcome": "advanced", "agent": task["reviewer"],
                    "role": "reviewer", "candidate_sha": task["candidate_sha"],
                    "candidate_generation": task["candidate_generation"], "at": "2026-12-29T01:30:00Z",
                },
            },
        }
        self.assertTrue(github_bus._should_record_pre_approval_run_ids(revoked_task, task["candidate_sha"], obs))
        # 5. Foreign head_sha referenced by a CheckRun sets workflowRunLookupFailed and skips recording.
        foreign_run = self._make_run(
            run_id=99999999999, name="CI", wf_id=101, path=".github/workflows/ci.yml",
            branch=task["candidate_branch"], sha="0" * 40,
            created_at="2026-12-29T01:15:00Z", run_started_at="2026-12-29T01:15:00Z", updated_at="2026-12-29T01:16:00Z",
        )
        foreign_runs = [*runs, foreign_run]
        foreign_obs = {
            **obs,
            "statusCheckRollup": [
                *obs["statusCheckRollup"],
                self._make_check(foreign_run, "Smoke acceptance", 999001, "2026-12-29T01:15:01Z", "2026-12-29T01:15:59Z"),
            ],
        }
        self.harness.write_tasks([review_task])
        clean_bus = github_bus.default_bus_state()
        clean_bus["tasks"][task["id"]] = {"review_pr": {"number": 4872, "url": obs["url"], "branch": task["candidate_branch"], "head_sha": task["candidate_sha"], "state": "open"}}
        github_bus.save_bus_state(self.harness.config, clean_bus)
        self._run_sync(4872, task["candidate_sha"], foreign_obs, foreign_runs, replies, repeat=2)
        self.assertNotIn("pre_approval_run_ids", github_bus.load_bus_state(self.harness.config)["tasks"][task["id"]])

    def test_polluted_pre_approval_negative_counterexamples(self) -> None:
        obs, runs, replies, task, draft_ids, post_ids = self._build_4939_fixture()
        task.pop("__merge_sha")
        key = f"4939:{task['candidate_sha']}"

        def resolve(t: dict[str, Any], bus_entry: dict[str, Any], o: dict[str, Any]) -> Any:
            return github_bus._resolve_merged_pr_ci_provenance(
                self.harness.config, {"tasks": {t["id"]: bus_entry}}, {"tasks": [t]}, self.REPO, t, o,
            )

        base_entry = {
            "pre_approval_run_ids": {key: sorted({*draft_ids, *post_ids})},
            "full_ci_trigger": {
                "pr": 4939, "head_sha": task["candidate_sha"],
                "candidate_generation": task["candidate_generation"],
                "pre_existing_run_ids": list(draft_ids),
            },
        }
        # Missing approval timestamp stays excluded.
        prov_no_ts = resolve({**task, "worker_outcomes": {}}, copy.deepcopy(base_entry), {**obs, "workflowRuns": runs})
        self.assertTrue({52432495625, 52432496129}.issubset(prov_no_ts.excluded_run_ids))
        # Owner == reviewer stays excluded.
        same_actor = {**task, "reviewer": task["owner"], "candidate_review_handoff": {**task["candidate_review_handoff"], "reviewer": task["owner"]}}
        prov_same = resolve(same_actor, copy.deepcopy(base_entry), {**obs, "workflowRuns": runs})
        self.assertTrue({52432495625, 52432496129}.issubset(prov_same.excluded_run_ids))
        # Revoked approval stays excluded.
        revoked = {
            **task,
            "worker_outcomes": {
                **task["worker_outcomes"],
                "reopen-1": {
                    "command": "reopen", "outcome": "advanced", "agent": task["reviewer"],
                    "role": "reviewer", "candidate_sha": task["candidate_sha"],
                    "candidate_generation": task["candidate_generation"], "at": "2026-12-29T02:30:00Z",
                },
            },
        }
        prov_rev = resolve(revoked, copy.deepcopy(base_entry), {**obs, "workflowRuns": runs})
        self.assertTrue({52432495625, 52432496129}.issubset(prov_rev.excluded_run_ids))
        # Run present in full_ci_trigger.pre_existing_run_ids is NEVER released even if created after approval.
        hard_entry = copy.deepcopy(base_entry)
        hard_entry["full_ci_trigger"]["pre_existing_run_ids"] = [*draft_ids, 52432495625]
        prov_hard = resolve(task, hard_entry, {**obs, "workflowRuns": runs})
        self.assertIn(52432495625, prov_hard.excluded_run_ids)
        # Run created at or before approval stays excluded.
        early_runs = copy.deepcopy(runs)
        early_runs[-1]["created_at"] = "2026-12-28T20:20:42Z"
        prov_early = resolve(task, copy.deepcopy(base_entry), {**obs, "workflowRuns": early_runs})
        self.assertIn(52432495625, prov_early.excluded_run_ids)
        # Failed post-approval non-mandatory workflow is released (NOT masked!).
        bad_opt_run = self._make_run(
            run_id=52432499999, name="Ops Shell Remote Acceptance", wf_id=205,
            path=".github/workflows/ops-shell-acceptance.yml",
            branch=task["candidate_branch"], sha=task["candidate_sha"],
            created_at="2026-12-29T02:22:09Z", run_started_at="2026-12-29T02:22:09Z",
            updated_at="2026-12-29T02:25:00Z", conclusion="failure",
        )
        opt_entry = copy.deepcopy(base_entry)
        opt_entry["pre_approval_run_ids"][key].append(52432499999)
        prov_opt = resolve(task, opt_entry, {**obs, "workflowRuns": [*runs, bad_opt_run]})
        self.assertNotIn(52432499999, prov_opt.excluded_run_ids)
        # Non-pull_request event stays excluded.
        push_run = copy.deepcopy(bad_opt_run)
        push_run.update(id=52432498888, event="push")
        push_entry = copy.deepcopy(base_entry)
        push_entry["pre_approval_run_ids"][key].append(52432498888)
        prov_push = resolve(task, push_entry, {**obs, "workflowRuns": [*runs, push_run]})
        self.assertIn(52432498888, prov_push.excluded_run_ids)
        # Unknown run ID missing from workflowRuns stays excluded.
        miss_entry = copy.deepcopy(base_entry)
        miss_entry["pre_approval_run_ids"][key].append(52432497777)
        prov_miss = resolve(task, miss_entry, {**obs, "workflowRuns": runs})
        self.assertIn(52432497777, prov_miss.excluded_run_ids)

    def test_reused_gate_job_negative_counterexamples(self) -> None:
        cases = (
            ("attempt_1_before_start", {"integ_attempt": 1, "candidate_log_attempt": 1, "integ_run_started_at": "2026-12-29T01:53:16Z"}),
            ("attempt_2_same_start_as_create", {"integ_attempt": 2, "candidate_log_attempt": 1, "integ_run_started_at": "2026-12-29T01:14:46Z"}),
            ("reused_gate_log_wrong_attempt_2", {"integ_attempt": 2, "candidate_log_attempt": 2}),
            ("reused_gate_log_wrong_attempt_0", {"integ_attempt": 2, "candidate_log_attempt": 0}),
            ("reused_gate_created_after_finish", {"integ_attempt": 2, "candidate_created_at": "2026-12-29T01:55:00Z"}),
            ("reused_gate_ended_after_retry_start", {"integ_attempt": 2, "candidate_completed_at": "2026-12-29T01:53:30Z"}),
        )
        for label, kwargs in cases:
            with self.subTest(case=label):
                obs, runs, replies, task = self._build_4872_fixture(**kwargs)
                task.pop("__draft_ids")
                task.pop("__merge_sha")
                self.harness.api_scripts.clear()
                for path, payload in replies.items():
                    self.harness.queue_api(path, payload)
                st, _ = github_bus.candidate_ci_status(
                    {**obs, "workflowRuns": runs},
                    require_dev_checks=True,
                    merged_pr_repo=self.REPO,
                    excluded_run_ids={52415110712, 52415110738, 52415110756, 52415110770, 52415110776, 52415110777, 52415110781, 52415110832},
                )
                self.assertEqual(st, "running")

    def test_older_generation_reopened_request_allows_open_then_merged_and_polluted_recovery(self) -> None:
        old_request = {
            "task_id": "OPS-CONSOLE-IMAGE-BUILD-TESTS-20261229",
            "candidate_sha": "d" * 40,
            "candidate_generation": "a1e390919f5d42e2873f71fb76f8b146",
            "reviewed_sha": "d" * 40,
            "merge_sha": "e" * 40,
            "reviewer": "Codex",
            "request_id": "f" * 32,
            "state": "reopened",
            "requested_by": "Claude",
            "requested_at": "2026-12-28T18:00:00Z",
            "reason": "earlier candidate reopened",
            "evidence_ref": ".local/earlier.md",
            "resolved_by": "Codex",
            "resolved_at": "2026-12-28T18:05:00Z",
            "resolution": "reopen earlier candidate",
        }
        # (a) Clean record with older-generation reopened request: OPEN running sync, then MERGED green syncs.
        obs, runs, replies, task, draft_ids, post_ids = self._build_4939_fixture()
        merge_sha = task.pop("__merge_sha")
        task["acceptance_review_request"] = copy.deepcopy(old_request)
        key = f"4939:{task['candidate_sha']}"
        same = {"pr": 4939, "head_sha": task["candidate_sha"], "candidate_generation": task["candidate_generation"]}
        for r in runs:
            replies[f"repos/{self.REPO}/actions/runs/{r['id']}/pending_deployments"] = []
        bus_state = github_bus.default_bus_state()
        bus_state["tasks"][task["id"]] = {
            "review_pr": {"number": 4939, "url": obs["url"], "branch": task["candidate_branch"], "head_sha": task["candidate_sha"], "state": "bound"},
            "pre_approval_run_ids": {key: list(draft_ids)},
            "full_ci_attested": same,
            "full_ci_triggered": same,
            "full_ci_trigger": {**same, "pre_existing_run_ids": list(draft_ids)},
        }
        h = self.harness
        h.write_tasks([task])
        github_bus.save_bus_state(h.config, bus_state)
        link = [{"number": 4939, "head": {"sha": task["candidate_sha"], "ref": task["candidate_branch"]}, "base": {"ref": "dev"}}]
        final_runs = [r for r in runs if r["id"] in (52432496129, 52432495625)]
        open_obs = {
            **obs, "state": "OPEN", "mergeCommit": None, "mergedAt": None,
            "mergeStateStatus": "CLEAN", "autoMergeRequest": {"enabledAt": "2026-12-29T02:22:10Z"},
            "statusCheckRollup": [{**c, "status": "IN_PROGRESS", "conclusion": ""} for c in obs["statusCheckRollup"]],
        }
        open_runs = [{**r, "pull_requests": link, "status": "in_progress", "conclusion": None} for r in final_runs]
        start_logs = len(h.read_logs())
        self._run_sync(4939, task["candidate_sha"], open_obs, open_runs, replies, repeat=4)
        card = h.read_task(task["id"])
        self.assertEqual((card["status"], card["ci_status"]), ("integrating", "running"))
        st = github_bus.load_bus_state(h.config)["tasks"][task["id"]]
        self.assertEqual(st["pre_approval_run_ids"][key], draft_ids)
        for _ in range(2):
            self._run_sync(4939, task["candidate_sha"], obs, final_runs, replies, repeat=4)
            card = h.read_task(task["id"])
            self.assertEqual((card["status"], card["ci_status"], card.get("merge_sha")), ("done", "success", merge_sha))
            st = github_bus.load_bus_state(h.config)["tasks"][task["id"]]
            self.assertEqual(st["pre_approval_run_ids"][key], draft_ids)
        receipts = [r["merge_sha"] for r in h.read_logs()[start_logs:] if r.get("type") == "candidate_reconciled" and r.get("merge_sha")]
        self.assertEqual(receipts, [merge_sha])

        # (b) Already-polluted record carrying the same older-generation reopened request recovers cleanly.
        polluted_pre = sorted({*draft_ids, *post_ids})
        bus_state_b = github_bus.default_bus_state()
        bus_state_b["tasks"][task["id"]] = {
            "review_pr": {"number": 4939, "url": obs["url"], "branch": task["candidate_branch"], "head_sha": task["candidate_sha"], "state": "bound"},
            "pre_approval_run_ids": {key: list(polluted_pre)},
            "full_ci_attested": same,
            "full_ci_triggered": same,
            "full_ci_trigger": {**same, "pre_existing_run_ids": list(draft_ids)},
        }
        h.write_tasks([copy.deepcopy(task)])
        github_bus.save_bus_state(h.config, bus_state_b)
        self._run_sync(4939, task["candidate_sha"], obs, runs, replies, repeat=4)
        card_b = h.read_task(task["id"])
        self.assertEqual((card_b["status"], card_b["ci_status"], card_b.get("merge_sha")), ("done", "success", merge_sha))
        st_b = github_bus.load_bus_state(h.config)["tasks"][task["id"]]
        self.assertEqual(st_b["pre_approval_run_ids"][key], polluted_pre)

    def test_same_generation_or_missing_generation_reopened_request_still_revokes(self) -> None:
        obs, runs, replies, base_task, draft_ids, post_ids = self._build_4939_fixture()
        base_task.pop("__merge_sha")
        key = f"4939:{base_task['candidate_sha']}"
        same = {"pr": 4939, "head_sha": base_task["candidate_sha"], "candidate_generation": base_task["candidate_generation"]}
        polluted_pre = sorted({*draft_ids, *post_ids})
        cases = (
            ("same_generation", {"state": "reopened", "candidate_generation": base_task["candidate_generation"]}),
            ("missing_generation", {"state": "reopened"}),
            ("blank_generation", {"state": "reopened", "candidate_generation": "   "}),
            ("malformed_non_dict", "reopened"),
        )
        for label, bad_request in cases:
            with self.subTest(case=label):
                h = SyncGitHubBusEntryPointTests()
                h.REPO = self.REPO
                h.setUp()
                self.addCleanup(h.doCleanups)
                h.config["github_bus"]["reviewers"] = {"Codex": ["Codex"], "Codex2": ["Codex2"]}
                self.harness = h
                task = copy.deepcopy(base_task)
                task["acceptance_review_request"] = bad_request
                self.assertTrue(github_bus._approval_is_revoked(
                    task, head_sha=task["candidate_sha"],
                    generation=task["candidate_generation"], reviewer=task["reviewer"],
                ))
                self.assertTrue(github_bus._should_record_pre_approval_run_ids(task, task["candidate_sha"], obs))
                bus_state = github_bus.default_bus_state()
                bus_state["tasks"][task["id"]] = {
                    "review_pr": {"number": 4939, "url": obs["url"], "branch": task["candidate_branch"], "head_sha": task["candidate_sha"], "state": "bound"},
                    "pre_approval_run_ids": {key: list(polluted_pre)},
                    "full_ci_attested": same,
                    "full_ci_triggered": same,
                    "full_ci_trigger": {**same, "pre_existing_run_ids": list(draft_ids)},
                }
                prov = github_bus._resolve_merged_pr_ci_provenance(
                    h.config, bus_state, {"tasks": [task]}, self.REPO, task, {**obs, "workflowRuns": runs},
                )
                self.assertTrue(any("unrevoked approval" in r for r in prov.missing_reasons), prov.missing_reasons)
                h.write_tasks([task])
                github_bus.save_bus_state(h.config, bus_state)
                self._run_sync(4939, task["candidate_sha"], obs, runs, replies, repeat=4)
                card = h.read_task(task["id"])
                self.assertEqual((card["status"], card["ci_status"], card.get("merge_sha")), ("integrating", "running", None))

    def test_cross_card_adoption_with_older_generation_reopened_request_on_origin(self) -> None:
        obs, runs, replies, orig_base, draft_ids, post_ids = self._build_4939_fixture()
        merge_sha = orig_base.pop("__merge_sha")
        sha = orig_base["candidate_sha"]
        branch = orig_base["candidate_branch"]
        orig_base.update(status="done", ci_status="success", ci_sha=sha, merge_sha=merge_sha, merge_reachability="verified")
        base_sha = "1" * 40
        shared_tree = "2" * 40
        test_merge_sha = "82fc32640afe055e9a0bdc7018f81dd94a07d188"
        adopt_replies = {
            **replies,
            f"repos/{self.REPO}/commits/{merge_sha}": {
                "sha": merge_sha, "commit": {"tree": {"sha": shared_tree}}, "parents": [{"sha": base_sha}],
            },
            f"repos/{self.REPO}/commits/{sha}": {
                "sha": sha, "commit": {"tree": {"sha": shared_tree}}, "parents": [{"sha": base_sha}],
            },
            f"repos/{self.REPO}/commits/{test_merge_sha}": {
                "sha": test_merge_sha, "commit": {"tree": {"sha": shared_tree}},
                "parents": [{"sha": base_sha}, {"sha": sha}],
            },
        }
        key = f"4939:{sha}"
        old_request = {
            "task_id": orig_base["id"], "candidate_sha": "d" * 40,
            "candidate_generation": "a1e390919f5d42e2873f71fb76f8b146",
            "state": "reopened",
        }
        cases = (
            ("older_gen_clean_origin", old_request, list(draft_ids), ("done", merge_sha)),
            ("older_gen_polluted_origin", old_request, sorted({*draft_ids, *post_ids}), ("done", merge_sha)),
            ("same_gen_origin_rejected", {"state": "reopened", "candidate_generation": orig_base["candidate_generation"]}, list(draft_ids), ("integrating", None)),
            ("missing_gen_origin_rejected", {"state": "reopened"}, list(draft_ids), ("integrating", None)),
        )
        for label, req, orig_pre, expected in cases:
            with self.subTest(case=label):
                h = SyncGitHubBusEntryPointTests()
                h.REPO = self.REPO
                h.setUp()
                self.addCleanup(h.doCleanups)
                h.config["github_bus"]["reviewers"] = {"Codex": ["Codex"], "Codex2": ["Codex2"]}
                self.harness = h
                orig = copy.deepcopy(orig_base)
                orig["acceptance_review_request"] = copy.deepcopy(req)
                recv = self._make_task(
                    task_id=f"ADOPTER-{label}", owner="Gemini", reviewer="Codex2",
                    sha=sha, branch=branch, pr=4939,
                    gen="99998888777766665555444433332222", approved_at="2026-12-29T03:05:00Z",
                )
                bus = github_bus.default_bus_state()
                bus["tasks"][orig["id"]] = {
                    "review_pr": {"number": 4939, "url": obs["url"], "branch": branch, "head_sha": sha, "state": "merged"},
                    "pre_approval_run_ids": {key: list(orig_pre)},
                    "full_ci_attested": {"pr": 4939, "head_sha": sha, "candidate_generation": orig["candidate_generation"]},
                    "full_ci_trigger": {"pr": 4939, "head_sha": sha, "candidate_generation": orig["candidate_generation"], "pre_existing_run_ids": list(draft_ids)},
                }
                bus["tasks"][recv["id"]] = {
                    "review_pr": {"number": 4939, "url": obs["url"], "branch": branch, "head_sha": sha, "state": "bound"},
                    "pre_approval_run_ids": {key: sorted({*draft_ids, 52432495625, 52432496129})},
                }
                h.write_tasks([orig, recv])
                github_bus.save_bus_state(h.config, bus)
                self._run_sync(4939, sha, obs, runs, adopt_replies, repeat=3)
                card = h.read_task(recv["id"])
                self.assertEqual((card["status"], card.get("merge_sha")), expected)

    def test_unapproved_review_merged_pr_first_observation_failure_or_cancel_stays_in_review(self) -> None:
        cases = ("integ_failed", "integ_cancelled", "optional_failed", "foreign_head_sha_lookup_failed")
        for label in cases:
            with self.subTest(case=label):
                h = SyncGitHubBusEntryPointTests()
                h.REPO = self.REPO
                h.setUp()
                self.addCleanup(h.doCleanups)
                h.config["github_bus"]["reviewers"] = {"Codex": ["Codex"], "Codex2": ["Codex2"]}
                self.harness = h
                obs, runs, replies, task, _, _ = self._build_4939_fixture()
                task.pop("__merge_sha")
                task.update(status="review", reviewed_sha=None, worker_outcomes={})
                key = f"4939:{task['candidate_sha']}"
                if label in ("integ_failed", "integ_cancelled"):
                    con = "failure" if label == "integ_failed" else "cancelled"
                    for r in runs:
                        if r["id"] == 52432495625:
                            r["conclusion"] = con
                    for k in obs["statusCheckRollup"]:
                        if "/52432495625/" in k["detailsUrl"]:
                            k["conclusion"] = con.upper()
                            k["status"] = "COMPLETED"
                elif label == "optional_failed":
                    opt_run = self._make_run(
                        run_id=52432499999, name="Ops Shell Remote Acceptance", wf_id=205,
                        path=".github/workflows/ops-shell-acceptance.yml",
                        branch=task["candidate_branch"], sha=task["candidate_sha"],
                        created_at="2026-12-29T02:22:09Z", run_started_at="2026-12-29T02:22:09Z",
                        updated_at="2026-12-29T02:25:00Z", conclusion="failure",
                    )
                    runs.append(opt_run)
                    obs["statusCheckRollup"].append(
                        self._make_check(opt_run, "Remote acceptance", 777, "2026-12-29T02:22:20Z", "2026-12-29T02:24:59Z", conclusion="FAILURE")
                    )
                elif label == "foreign_head_sha_lookup_failed":
                    foreign_run = self._make_run(
                        run_id=99999999999, name="CI", wf_id=101, path=".github/workflows/ci.yml",
                        branch=task["candidate_branch"], sha="0" * 40,
                        created_at="2026-12-29T02:22:10Z", run_started_at="2026-12-29T02:22:10Z",
                        updated_at="2026-12-29T02:23:00Z",
                    )
                    runs.append(foreign_run)
                    obs["statusCheckRollup"].append(
                        self._make_check(foreign_run, "Smoke acceptance", 999001, "2026-12-29T02:22:15Z", "2026-12-29T02:22:59Z")
                    )
                for r in runs:
                    replies[f"repos/{self.REPO}/actions/runs/{r['id']}/pending_deployments"] = []
                bus = github_bus.default_bus_state()
                bus["tasks"][task["id"]] = {
                    "review_pr": {"number": 4939, "url": obs["url"], "branch": task["candidate_branch"], "head_sha": task["candidate_sha"], "state": "bound"},
                }
                h.write_tasks([task])
                github_bus.save_bus_state(h.config, bus)
                for _ in range(2):
                    self._run_sync(4939, task["candidate_sha"], obs, runs, replies, repeat=4)
                    card = h.read_task(task["id"])
                    self.assertEqual(card["status"], "review")
                    self.assertIsNone(card.get("merge_sha"))
                    if label != "foreign_head_sha_lookup_failed":
                        self.assertEqual(card.get("ci_status"), "running")
                st = github_bus.load_bus_state(h.config)["tasks"][task["id"]]
                if label == "foreign_head_sha_lookup_failed":
                    self.assertNotIn("pre_approval_run_ids", st)
                else:
                    recorded = set(st.get("pre_approval_run_ids", {}).get(key, []))
                    self.assertTrue({52432495625, 52432496129}.issubset(recorded))
                    if label == "optional_failed":
                        self.assertIn(52432499999, recorded)
