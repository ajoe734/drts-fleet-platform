"""Detached board, worker state and GitHub evidence for owner CI retry routing."""
import copy
from datetime import timedelta
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock

import github_bus as bus
from control_plane.domain.worker_lifecycle import redispatch_is_deferred

_spec = importlib.util.spec_from_file_location("ai_status", Path(__file__).parent / "bin/ai_status.py")
ai_status = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ai_status)

REPO = "org/project"
URL = f"https://github.com/{REPO}/pull/7"
SHA = "a" * 40
NOW = "2026-01-01T00:20:00Z"


class RetryDispatchTest(unittest.TestCase):
    def setUp(self):
        handoff = dict(owner="Codex", reviewer="Gemini", candidate_sha=SHA,
                       candidate_branch="feature", candidate_generation="generation")
        self.task = dict(handoff, id="T", status="in_progress", ci_status="failure",
                         ci_sha=SHA, pr_url=URL, candidate_review_handoff=handoff)
        self.board = dict(tasks=[self.task], blockers=[])
        self.runtime = dict(workers={})
        self.check = dict(workflowName="CI", name="build", status="COMPLETED", conclusion="SUCCESS",
                          detailsUrl=f"https://github.com/{REPO}/actions/runs/10/job/20")
        self.task["ci_run_url"] = f"https://github.com/{REPO}/actions/runs/10/job/19"
        self.run = dict(id=10, workflow_id=3, run_attempt=2, event="pull_request", head_branch="feature",
                        head_sha=SHA, status="completed", conclusion="success", pull_requests=[dict(number=7)],
                        created_at="2026-01-01T00:01:00Z", updated_at="2026-01-01T00:15:00Z")
        self.observation = dict(number=7, state="OPEN", isDraft=False, url=URL, headRefName="feature",
                                headRefOid=SHA, statusCheckRollup=[self.check], workflowRuns=[self.run])

    def reconcile(self):
        with mock.patch.object(bus, "candidate_pr_observation", return_value=self.observation), \
                mock.patch.object(bus, "run_ai_status") as write:
            bus.reconcile_candidate_lifecycle({}, {}, self.board, REPO, runtime_state=self.runtime)
        return write

    def apply(self, write):
        write.assert_called_once()
        self.assertEqual(write.call_args.args[1], "reconcile-candidate")
        env = write.call_args.kwargs["extra_env"]
        self.assertFalse(env["MERGE_SHA"])
        self.assertTrue(env["OBSERVED_RETRY_SNAPSHOT"])
        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(ai_status, "append_log"):
            ai_status.command_reconcile_candidate(self.board, list(write.call_args.args[2:]))

    def test_reviewed_retry_restores_integration_only(self):
        self.task["reviewed_sha"] = SHA
        self.apply(self.reconcile())
        self.assertEqual(self.task["status"], "integrating")
        self.assertEqual(self.task["ci_status"], "success")
        self.assertEqual(self.task["ci_run_url"], self.check["detailsUrl"])
        self.assertEqual(self.task["reviewed_sha"], SHA)
        self.assertFalse(self.task.get("merge_sha"))

    def reviewed_candidate_on_disk(self, *, depends_on="", approve=True, **metadata):
        """Exercise both GitHub bus and worker transactions on a detached board."""
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(mock.patch.dict(os.environ, {"PATH": os.environ["PATH"]}, clear=True))
        path = root / "ai-status.json"
        config = {"paths": {"status_file": str(path)}}

        def git(*args):
            return subprocess.check_output(["git", *args], cwd=root, text=True, timeout=10).strip()

        git("init", "-q", "-b", "dev")
        git("-c", "user.name=Owner", "-c", "user.email=owner@example.org",
            "commit", "-q", "--allow-empty", "-m", "Candidate")
        sha = git("rev-parse", "HEAD")
        owner = root / "owner"
        git("worktree", "add", "-q", "-b", "feature", str(owner))
        self.observation["headRefOid"] = self.run["head_sha"] = sha

        def read(task_id="T"):
            return next(row for row in json.loads(path.read_text())["tasks"] if row["id"] == task_id)

        def execute(command, *args, actor="Supervisor", run_id="", task_id="T", **env):
            if run_id:
                task = read(task_id)
                env.update(ORCH_RUN_ID=run_id, ORCH_DISPATCH_AGENT=actor, ORCH_DISPATCH_TASK_ID=task_id,
                           ORCH_DISPATCH_ROLE="owner" if actor == "Codex" else "reviewer",
                           ORCH_DISPATCH_CANDIDATE_SHA=task.get("candidate_sha", ""),
                           ORCH_DISPATCH_CANDIDATE_GENERATION=task.get("candidate_generation", ""))
            result = bus.run_task_board_command(config, command, [task_id, *args], environ=dict(env, AI_NAME=actor))
            self.assertTrue(result.ok, result.error)

        def poll():
            with mock.patch.object(bus, "gh_json", side_effect=[
                {k: v for k, v in self.observation.items() if k != "workflowRuns"},
                [{"workflow_runs": self.observation["workflowRuns"]}],
            ]):
                return bus.reconcile_candidate_lifecycle(
                    config, {}, json.loads(path.read_text()), REPO, runtime_state=self.runtime)

        execute("assign", "Codex", "Codex2", "CI retry", TASK_METADATA_JSON=json.dumps(metadata),
                TASK_DEPENDS_ON=depends_on)
        execute("start", "Implement", actor="Codex", run_id="author")
        execute("handoff", "Codex2", "Ready", actor="Codex", run_id="author",
                CANDIDATE_SHA=sha, CANDIDATE_BRANCH="feature", PR_URL=URL)
        original = read()
        if approve:
            execute("approve", "Independent review", actor="Codex2", run_id="review", REVIEWED_SHA=sha)
        self.root, self.config, self.git = root, config, git
        self.read, self.execute, self.poll = read, execute, poll
        return original

    def finish_on_disk(self, task_id):
        """Take a report card to done with the same commands a worker uses."""
        self.execute("assign", "Codex", "Codex2", "Report", task_id=task_id, TASK_MUTATES_CANONICAL="false")
        self.execute("start", "Write", actor="Codex", run_id=task_id, task_id=task_id)
        self.execute("handoff", "Codex2", "Ready", actor="Codex", run_id=task_id, task_id=task_id)
        self.execute("approve", "Checked", actor="Codex2", run_id=task_id + "-review", task_id=task_id)

    def board_on_disk(self):
        return json.loads((self.root / "ai-status.json").read_text())

    def failed_candidate_with_archived_dependency(self, **options):
        """The dependency finishes, CI fails, and normal pruning then archives the dependency."""
        original = self.reviewed_candidate_on_disk(depends_on="D", **options)
        settings = self.root / ".orchestrator/config.json"
        settings.parent.mkdir(exist_ok=True)
        settings.write_text(json.dumps({"supervisor": {"task_keep_count": 1}}))
        self.finish_on_disk("D")
        self.assertEqual(self.read("D")["status"], "done")
        with mock.patch.dict(self.run, run_attempt=1, conclusion="failure"), \
                mock.patch.dict(self.check, conclusion="FAILURE"):
            self.assertTrue(self.poll())
        self.assertEqual((self.read()["status"], self.read()["ci_status"]), ("in_progress", "failure"))
        self.finish_on_disk("LATER")
        board = self.board_on_disk()
        self.assertEqual([row["id"] for row in board["tasks"]], ["T", "LATER"])
        self.assertEqual(board["archived_task_ids"], ["D"])
        archive = (self.root / "ai-task-archive.jsonl").read_text().splitlines()
        self.assertEqual([json.loads(line)["id"] for line in archive], ["D"])
        self.assertEqual(self.read()["candidate_review_handoff"], original["candidate_review_handoff"])
        return original

    def assert_same_candidate(self, task, original):
        for key in ("owner", "reviewer", "depends_on", "candidate_review_handoff", "candidate_sha",
                    "candidate_generation", "candidate_branch", "pr_url"):
            self.assertEqual(task[key], original[key])
        for key in ("merge_sha", "acceptance_evidence"):
            self.assertNotIn(key, task)

    def test_archived_dependency_returns_approved_candidate_to_integration_on_disk(self):
        original = self.failed_candidate_with_archived_dependency()
        approval = self.read()["worker_outcomes"]["review"]
        self.poll()
        task = self.read()
        self.assertEqual((task["status"], task["ci_status"]), ("integrating", "success"))
        self.assertEqual(task["reviewed_sha"], original["candidate_sha"])
        self.assertEqual(task["worker_outcomes"]["review"], approval)
        self.assert_same_candidate(task, original)

    def test_archived_dependency_returns_unapproved_candidate_to_review_only(self):
        original = self.failed_candidate_with_archived_dependency(approve=False)
        self.poll()
        task = self.read()
        self.assertEqual((task["status"], task["ci_status"]), ("review", "success"))
        self.assertFalse(task.get("reviewed_sha"))
        self.assert_same_candidate(task, original)
        events = [json.loads(line)["type"] for line in (self.root / "ai-activity-log.jsonl").read_text().splitlines()
                  if json.loads(line).get("task_id") == "T"]
        self.assertNotIn("candidate_approved", events)

    def test_owner_start_keeps_approved_handoff_when_dependency_is_archived(self):
        original = self.failed_candidate_with_archived_dependency()
        self.execute("start", "Check existing retry", actor="Codex", run_id="retry")
        self.assertEqual(self.read()["candidate_review_handoff"], original["candidate_review_handoff"])
        self.execute("progress", "Await existing checks", actor="Codex", run_id="retry")
        self.assertTrue(self.poll())
        task = self.read()
        self.assertEqual((task["status"], task["reviewed_sha"]), ("integrating", original["candidate_sha"]))
        self.assert_same_candidate(task, original)

    def test_dependency_in_neither_place_or_reopened_still_refuses_on_disk(self):
        self.failed_candidate_with_archived_dependency()
        path = self.root / "ai-status.json"
        archived = self.board_on_disk()
        row = dict(next(row for row in archived["tasks"] if row["id"] == "LATER"), id="D")
        for case, ids, rows in (
            ("unknown", [], []),
            ("another_card_archived", ["OTHER"], []),
            ("back_on_board_unfinished", ["D"], [dict(row, status="in_progress")]),
            ("back_on_board_superseded", ["D"], [dict(row, status="superseded")]),
        ):
            with self.subTest(case=case):
                path.write_text(json.dumps(dict(archived, archived_task_ids=ids, tasks=archived["tasks"] + rows)))
                before = path.read_bytes()
                self.assertFalse(self.poll())
                self.assertEqual(path.read_bytes(), before)
                self.execute("start", "Check existing retry", actor="Codex", run_id="retry")
                self.assertIsNone(self.read()["candidate_review_handoff"])

    def test_unlinked_failure_cannot_recover_on_lint_alone(self):
        self.reviewed_candidate_on_disk()
        read, execute, poll = self.read, self.execute, self.poll
        with mock.patch.dict(os.environ, CI_RUN_URL=self.check["detailsUrl"]), \
                mock.patch.dict(self.check, workflowName="integration", conclusion="FAILURE", detailsUrl=None):
            self.assertTrue(poll())
        self.assertEqual((read()["status"], read()["ci_status"]), ("in_progress", "failure"))
        self.assertFalse(read().get("ci_run_url"))
        execute("start", "Check retry", actor="Codex", run_id="retry")
        execute("progress", "Waiting for integration", actor="Codex", run_id="retry")
        with mock.patch.dict(self.check, workflowName="lint"), mock.patch.dict(self.run, run_attempt=1):
            changed = poll()
        self.assertEqual((read()["status"], read()["ci_status"]), ("in_progress", "failure"))
        self.assertFalse(changed)

    def test_retry_requires_evidence_of_the_failed_run(self):
        self.task["reviewed_sha"] = SHA
        write = self.reconcile()
        for url in (None, "", " ", self.check["detailsUrl"].replace(REPO, "x/y")):
            with self.subTest(url=url), mock.patch.dict(self.task, ci_run_url=url):
                self.reconcile().assert_not_called()
                write.call_args.kwargs["extra_env"]["OBSERVED_RETRY_SNAPSHOT"] = bus.claim_snapshot(self.task)
                before = copy.deepcopy(self.task)
                self.apply(write)
                self.assertEqual(self.task, before)
        for attempt in (None, 1, "2"):
            with self.subTest(attempt=attempt), mock.patch.dict(self.run, run_attempt=attempt):
                self.reconcile().assert_not_called()

    def test_reviewed_retry_survives_owner_redispatch_on_disk(self):
        original = self.reviewed_candidate_on_disk()
        root, config, git = self.root, self.config, self.git
        read, execute, poll = self.read, self.execute, self.poll
        owner, path, sha = root / "owner", root / "ai-status.json", original["candidate_sha"]
        with mock.patch.dict(self.run, run_attempt=1, conclusion="failure"), \
                mock.patch.dict(self.check, conclusion="FAILURE"):
            self.assertTrue(poll())
        self.assertEqual((read()["status"], read()["ci_status"]), ("in_progress", "failure"))
        execute("blocker", "CI unavailable", "Codex2", actor="Codex", run_id="hold")
        self.assertFalse(poll())
        execute("resume-blocked", "in_progress", "Retry available")
        execute("progress", "Retry pending", actor="Codex", run_id="watch")
        self.assertEqual(read()["candidate_review_handoff"], original["candidate_review_handoff"])
        execute("start", "Check existing retry", actor="Codex", run_id="follow-up")
        execute("progress", "Await existing checks", actor="Codex", run_id="follow-up")
        self.assertEqual(read()["candidate_review_handoff"], original["candidate_review_handoff"])
        before = path.read_bytes()
        result = bus.run_task_board_command(config, "reconcile-candidate", ["T"], environ={
            "AI_NAME": "Codex", "ORCH_RUN_ID": "follow-up", "ORCH_DISPATCH_ROLE": "owner",
            "ORCH_DISPATCH_AGENT": "Codex", "ORCH_DISPATCH_TASK_ID": "T",
            "ORCH_DISPATCH_CANDIDATE_SHA": sha, "ORCH_DISPATCH_CANDIDATE_GENERATION": original["candidate_generation"],
        })
        self.assertIn("assigned task lifecycle commands", result.error)
        self.assertEqual(path.read_bytes(), before)
        # The remote head alone cannot rule out local owner work.
        pending = owner / "repair"
        pending.write_text("unpublished")
        self.assertFalse(poll())
        pending.unlink()
        self.assertTrue(poll())
        task = read()
        self.assertEqual((task["status"], task["ci_status"], task["reviewed_sha"]), ("integrating", "success", sha))
        for key in ("candidate_review_handoff", "candidate_sha", "candidate_generation", "candidate_branch", "pr_url"):
            self.assertEqual(task[key], original[key])
        self.assertEqual(task["worker_outcomes"]["review"]["candidate_generation"], original["candidate_generation"])
        self.assertNotIn("merge_sha", task)
        self.assertNotIn("acceptance_evidence", task)
        events = [json.loads(line)["type"] for line in (root / "ai-activity-log.jsonl").read_text().splitlines()]
        self.assertEqual(events.count("candidate_handoff"), 1)
        self.assertEqual(events.count("candidate_approved"), 1)

        with mock.patch.dict(self.run, conclusion="failure"), mock.patch.dict(self.check, conclusion="FAILURE"):
            self.assertTrue(poll())
        git("-C", str(owner), "-c", "user.name=Owner", "-c", "user.email=owner@example.org",
            "commit", "-q", "--allow-empty", "-m", "Unpushed checkpoint")
        self.assertFalse(poll())
        self.assertEqual(read()["status"], "in_progress")

    def successor_worktree(self, *, configured=True, worker=True, branch="codex/successor"):
        original = self.reviewed_candidate_on_disk(**({"execution_branch": branch} if configured else {}))
        workspace = self.root / "successor"
        self.git("worktree", "add", "-q", "-b", branch, str(workspace))
        with mock.patch.dict(self.run, run_attempt=1, conclusion="failure"), \
                mock.patch.dict(self.check, conclusion="FAILURE"):
            self.assertTrue(self.poll())
        for command in ("start", "progress"):
            self.execute(command, "Investigating failure", actor="Codex", run_id="successor",
                         ORCH_TASK_BRANCH=branch, ORCH_WORKSPACE_ROOT=str(workspace))
        if worker:
            metadata = dict(dispatch_role="owner", dispatch_candidate_sha=original["candidate_sha"],
                            dispatch_candidate_generation=original["candidate_generation"])
            self.runtime["workers"]["successor"] = dict(
                task_id="T", agent_id="codex", status="completed", terminal_outcome="progress",
                task_branch=branch, workspace_root=str(workspace), request_snapshot=dict(metadata=metadata))
        self.assertEqual(self.read()["candidate_review_handoff"], original["candidate_review_handoff"])
        self.assertEqual(self.git("-C", str(self.root / "owner"), "status", "--porcelain"), "")
        return workspace

    def test_dirty_successor_blocks_retry_until_clean(self):
        workspace = self.successor_worktree()
        pending = workspace / "pending-fix"
        pending.write_text("unfinished")
        changed = self.poll()
        self.assertEqual((self.read()["status"], self.read()["ci_status"]), ("in_progress", "failure"))
        self.assertFalse(changed)
        pending.unlink()
        self.assertTrue(self.poll())
        self.assertEqual(self.read()["status"], "integrating")

    def test_successor_checkpoint_blocks_retry_without_worker_history(self):
        workspace = self.successor_worktree(worker=False)
        self.git("-C", str(workspace), "-c", "user.name=Owner", "-c", "user.email=owner@example.org",
                 "commit", "-q", "--allow-empty", "-m", "Unpublished successor")
        self.assertFalse(self.poll())
        self.assertEqual(self.read()["status"], "in_progress")

    def test_owner_dispatch_branch_and_workspace_override_a_clean_candidate(self):
        workspace = self.successor_worktree(configured=False)
        (workspace / "pending-fix").write_text("unfinished")
        self.assertFalse(self.poll())
        self.git("-C", str(workspace), "switch", "-q", "--detach")
        self.assertFalse(self.poll())
        self.assertEqual(self.read()["status"], "in_progress")

    def test_default_owner_branch_can_differ_from_the_candidate(self):
        workspace = self.successor_worktree(configured=False, worker=False, branch="codex/t")
        (workspace / "pending-fix").write_text("unfinished")
        self.assertFalse(self.poll())

    def test_old_generation_and_reviewer_worktrees_do_not_block_clean_retry(self):
        self.successor_worktree()
        workspace = self.root / "old"
        self.git("worktree", "add", "-q", "-b", "previous", str(workspace))
        (workspace / "pending-fix").write_text("unrelated")
        workers = self.runtime["workers"]
        workers["old"] = dict(workers["successor"], task_branch="previous", workspace_root=str(workspace),
                              request_snapshot=dict(metadata=dict(dispatch_role="owner",
                                                                  dispatch_candidate_generation="previous")))
        workers["review"] = dict(workers["old"], agent_id="codex2",
                                 request_snapshot=dict(metadata=dict(dispatch_role="reviewer")))
        self.assertTrue(self.poll())
        self.assertEqual(self.read()["status"], "integrating")

    def retry_after_acceptance_review(self, *, decline=False):
        old = self.reviewed_candidate_on_disk(required_acceptance=["hosted"])
        sha = old["candidate_sha"]
        self.execute("reconcile-candidate", "Merged", CANDIDATE_HEAD_SHA=sha,
                     CANDIDATE_CI_STATUS="success", MERGE_SHA=sha)
        self.assertEqual(self.read()["status"], "acceptance")
        snapshot = json.dumps(ai_status.acceptance_review_snapshot(self.read()))
        self.execute("request-acceptance-review", "Verify finding", "report.txt", actor="Codex",
                     run_id="request", ACCEPTANCE_REVIEW_SNAPSHOT_JSON=snapshot)
        request_id = self.read()["acceptance_review_request"]["request_id"]
        if decline:
            self.execute("decline-acceptance-review", request_id, "No repair for this finding",
                         actor="Codex2", run_id="decline", ACCEPTANCE_REVIEW_SNAPSHOT_JSON=snapshot)
        self.execute("reopen", "Repair needed", actor="Codex2", run_id="reopen",
                     ACCEPTANCE_REVIEW_SNAPSHOT_JSON=snapshot, ACCEPTANCE_REVIEW_REQUEST_ID=request_id)
        history = self.read()["acceptance_review_request"]
        self.assertEqual(history["state"], "declined" if decline else "reopened")
        self.assertEqual(history["candidate_generation"], old["candidate_generation"])
        owner = str(self.root / "owner")
        self.git("-C", owner, "-c", "user.name=Owner", "-c", "user.email=owner@example.org",
                 "commit", "-q", "--allow-empty", "-m", "New candidate")
        new_sha = self.git("-C", owner, "rev-parse", "HEAD")
        self.observation["headRefOid"] = self.run["head_sha"] = new_sha
        self.execute("handoff", "Codex2", "Repair", actor="Codex", run_id="repair",
                     CANDIDATE_SHA=new_sha, CANDIDATE_BRANCH="feature", PR_URL=URL)
        handoff = self.read()["candidate_review_handoff"]
        self.assertNotEqual(handoff["candidate_generation"], history["candidate_generation"])
        self.execute("approve", "Reviewed repair", actor="Codex2", run_id="review-repair", REVIEWED_SHA=new_sha)
        with mock.patch.dict(self.run, run_attempt=1, conclusion="failure"), \
                mock.patch.dict(self.check, conclusion="FAILURE"):
            self.assertTrue(self.poll())
        self.assertEqual((self.read()["status"], self.read()["ci_status"]), ("in_progress", "failure"))
        self.execute("start", "Check retry", actor="Codex", run_id="watch")
        self.assertEqual(self.read()["candidate_review_handoff"], handoff)
        self.assertTrue(self.poll())
        task = self.read()
        self.assertEqual((task["status"], task["ci_status"], task["reviewed_sha"]), ("integrating", "success", new_sha))
        self.assertEqual(task["candidate_review_handoff"], handoff)
        self.assertEqual(task["acceptance_review_request"], history)
        self.assertNotIn("merge_sha", task)
        self.assertNotIn("acceptance_evidence", task)

    def test_earlier_reopened_acceptance_review_survives_as_history_only(self):
        self.retry_after_acceptance_review()

    def test_earlier_declined_acceptance_review_survives_as_history_only(self):
        self.retry_after_acceptance_review(decline=True)

    def test_pending_incomplete_or_current_acceptance_review_still_blocks(self):
        self.task["reviewed_sha"] = SHA
        history = dict(task_id="T", state="reopened", candidate_sha=SHA, reviewed_sha=SHA,
                       candidate_generation="earlier", merge_sha="b" * 40, reviewer="Gemini",
                       request_id="request", requested_at=NOW, requested_by="Codex", reason="Finding",
                       evidence_ref="report", resolved_by="Gemini", resolved_at=NOW, resolution="Repair")
        self.task["acceptance_review_request"] = history
        # Even a same-SHA replacement has its own handoff generation.
        write = self.reconcile()
        write.assert_called_once()
        for changes in [
            dict(state="pending"), dict(state="unknown"), dict(task_id="OTHER"), dict(merge_sha="bad"),
            dict(candidate_generation="generation"), dict(state="declined", candidate_generation="generation"),
            dict(candidate_generation="generation", candidate_sha="c" * 40, reviewed_sha="c" * 40),
            dict(reviewed_sha="d" * 40), dict(resolved_by="Codex"), dict(resolved_at="invalid"),
            dict(requested_by="unrelated"), dict(resolved_at="2025-01-01T00:00:00Z"),
            *({key: None} for key in history),
        ]:
            with self.subTest(changes=changes), mock.patch.dict(history, changes):
                self.reconcile().assert_not_called()
                write.call_args.kwargs["extra_env"]["OBSERVED_RETRY_SNAPSHOT"] = bus.claim_snapshot(self.task)
                before = copy.deepcopy(self.board)
                self.apply(write)
                self.assertEqual(self.board, before)
        with mock.patch.dict(self.task, candidate_review_handoff=None):
            self.reconcile().assert_not_called()

    def test_unreviewed_retry_requires_independent_review(self):
        self.apply(self.reconcile())
        self.assertEqual(self.task["status"], "review")
        self.assertFalse(self.task.get("reviewed_sha"))

    def test_historical_null_is_not_reconstructed_from_receipts(self):
        self.task["reviewed_sha"] = SHA
        observed = self.reconcile()
        self.task.update(reviewed_sha=SHA, candidate_review_handoff=None, worker_outcomes={
            "approval": dict(command="approve", outcome="advanced", agent="Gemini", role="reviewer",
                             candidate_sha=SHA, candidate_generation="generation"),
        })
        dispatch = dict(AI_NAME="Codex", ORCH_RUN_ID="follow-up", ORCH_DISPATCH_ROLE="owner",
                        ORCH_DISPATCH_AGENT="Codex", ORCH_DISPATCH_TASK_ID="T",
                        ORCH_DISPATCH_CANDIDATE_SHA=SHA, ORCH_DISPATCH_CANDIDATE_GENERATION="generation")
        with mock.patch.dict(os.environ, dispatch, clear=True), mock.patch.object(ai_status, "append_log"):
            ai_status.command_start(self.board, ["T", "Check existing retry"])
        self.assertIsNone(self.task["candidate_review_handoff"])
        for runtime in (self.runtime, None):
            with mock.patch.object(bus, "candidate_pr_observation") as observe:
                self.assertFalse(bus.reconcile_candidate_lifecycle({}, {}, self.board, REPO, runtime_state=runtime))
                observe.assert_not_called()
        self.task["worker_outcomes"]["original"] = dict(command="handoff", outcome="advanced", agent="Codex",
                                                        role="owner", candidate_sha=SHA, candidate_generation="generation")
        self.reconcile().assert_not_called()
        # Even an up-to-date observation cannot substitute for a revoked handoff.
        observed.call_args.kwargs["extra_env"]["OBSERVED_RETRY_SNAPSHOT"] = bus.claim_snapshot(self.task)
        before = copy.deepcopy(self.board)
        self.apply(observed)
        self.assertEqual(self.board, before)

    def test_locked_retry_rejects_incomplete_or_foreign_evidence(self):
        self.task["reviewed_sha"] = SHA
        write = self.reconcile()
        env = write.call_args.kwargs["extra_env"]
        for field, value in [
            ("OBSERVED_RETRY_SNAPSHOT", ""), ("OBSERVED_CANDIDATE_GENERATION", "other"),
            ("CANDIDATE_HEAD_SHA", "b" * 40), ("PR_URL", URL + "1"), ("CANDIDATE_BRANCH", "other"),
            ("CI_RUN_URL", ""), ("CI_RUN_URL", " "), ("CI_RUN_URL", self.check["detailsUrl"].replace(REPO, "x/y")),
            ("CANDIDATE_CI_STATUS", "running"), ("MERGE_SHA", "c" * 40),
        ]:
            with self.subTest(field=field, value=value), mock.patch.dict(self.task), \
                    mock.patch.dict(os.environ, {**env, field: value}, clear=True), \
                    mock.patch.object(ai_status, "append_log") as log:
                before = copy.deepcopy(self.board)
                ai_status.command_reconcile_candidate(self.board, ["T"])
                self.assertEqual(self.board, before)
                log.assert_not_called()

    def test_unsafe_or_missing_evidence_never_promotes(self):
        for reviewed in (None, SHA):
            with self.subTest(reviewed=reviewed), mock.patch.dict(self.task, reviewed_sha=reviewed):
                self.check_unsafe_evidence()

    def check_unsafe_evidence(self):
        for changes in [dict(state="MERGED"), dict(isDraft=True), dict(mergeCommit={"oid": SHA}),
                        dict(headRefOid="b" * 40), dict(headRefName="another"), dict(number=9),
                        dict(url=URL+"0"), dict(workflowRuns=[]), dict(statusCheckRollup=[]),
                        dict(workflowRunLookupFailed=True), dict(mergeStateStatus="DIRTY")]:
            with self.subTest(changes=changes), mock.patch.dict(self.observation, changes):
                self.reconcile().assert_not_called()
        with mock.patch.dict(self.check, detailsUrl="https://github.com/other/repo/actions/runs/10/job/20"):
            self.reconcile().assert_not_called()
        for changes in [dict(status="in_progress"), dict(conclusion="failure"), dict(conclusion="skipped"),
                        dict(pull_requests=[dict(number=8)]), dict(head_sha="b" * 40)]:
            with self.subTest(changes=changes), mock.patch.dict(self.run, changes):
                self.reconcile().assert_not_called()

    def test_no_handoff_or_independent_hold_or_active_attempt(self):
        for reviewed in (None, SHA):
            with self.subTest(reviewed=reviewed), mock.patch.dict(self.task, reviewed_sha=reviewed):
                self.check_ineligible_task()

    def check_ineligible_task(self):
        for changes in [dict(external_gate=True), dict(waiting_for="owner"), dict(depends_on=["unknown"]),
                        dict(owner="Pi"), dict(reviewer="Codex2"), dict(candidate_branch="different"),
                        dict(candidate_sha="b" * 40), dict(merge_sha=SHA), dict(non_dispatchable=True),
                        dict(candidate_review_handoff=None), dict(candidate_generation="replaced"),
                        dict(reviewed_sha="b" * 40), dict(ci_sha="b" * 40), dict(acceptance_review_request=True),
                        dict(dispatch_hold_reason="manual"), dict(pr_url=URL.replace(REPO, "other/repo"))]:
            with self.subTest(changes=changes), mock.patch.dict(self.task, changes):
                self.reconcile().assert_not_called()
        with mock.patch.dict(self.runtime["workers"], w=dict(task_id="T", status="running")):
            self.reconcile().assert_not_called()
        with mock.patch.dict(self.board, blockers=[dict(task_id="T", status="open")]):
            self.reconcile().assert_not_called()

    def test_owner_or_replacement_arriving_during_observation_stops_retry(self):
        self.task["reviewed_sha"] = SHA
        for target, changes in [(self.runtime["workers"], dict(owner=dict(task_id="T", status="running"))),
                                (self.task, dict(next="Owner resumed work"))]:
            def observe(*args):
                target.update(changes)
                return self.observation

            with self.subTest(changes=changes), mock.patch.dict(target), \
                    mock.patch.object(bus, "candidate_pr_observation", side_effect=observe), \
                    mock.patch.object(bus, "run_ai_status") as write:
                bus.reconcile_candidate_lifecycle({}, {}, self.board, REPO, runtime_state=self.runtime)
                write.assert_not_called()

    def test_rechecks_snapshot_dependencies_and_blockers_under_lock(self):
        self.task["reviewed_sha"] = SHA
        self.task["depends_on"] = ["D"]
        dependency = dict(id="D", status="done")
        self.board["tasks"].append(dependency)
        observed = self.reconcile()
        for target, changes in [(self.task, dict(next="Owner update")), (self.task, dict(status="blocked")),
                                (self.task, dict(candidate_review_handoff=None)), (self.task, dict(external_gate=True)),
                                (self.task, dict(candidate_generation="new")), (self.task, dict(reviewer="Codex2")),
                                (self.task, dict(reviewed_sha=None)), (self.task, dict(pr_url=URL+"0")),
                                (dependency, dict(status="in_progress")),
                                (self.board, dict(blockers=[dict(task_id="T", status="open")]))]:
            with self.subTest(changes=changes), mock.patch.dict(target, changes):
                before = copy.deepcopy(self.board)
                self.apply(observed)
                self.assertEqual(self.board, before)

    def test_rechecks_archived_dependency_under_lock(self):
        self.task.update(reviewed_sha=SHA, depends_on=["D"])
        dependency = dict(id="D", status="done")
        self.board["tasks"].append(dependency)
        observed = self.reconcile()
        # The board can change between the GitHub read and the locked write.
        self.board["tasks"].remove(dependency)
        for case, archived, rows in (("unknown", [], []), ("another_card_archived", ["OTHER"], []),
                                     ("reopened", ["D"], [dict(id="D", status="todo")])):
            with self.subTest(case=case), mock.patch.dict(
                    self.board, archived_task_ids=archived, tasks=[self.task, *rows]):
                before = copy.deepcopy(self.board)
                self.apply(observed)
                self.assertEqual(self.board, before)
        self.board["archived_task_ids"] = ["D"]
        self.apply(observed)
        self.assertEqual((self.task["status"], self.task["reviewed_sha"]), ("integrating", SHA))

    def progress(self):
        self.task = dict(id="T", owner="Codex", status="in_progress", next=f"CI for {SHA}")
        self.board["tasks"] = [self.task]
        self.worker = dict(task_id="T", agent_id="codex", status="completed", terminal_outcome="progress",
                           completed_at="2026-01-01T00:10:00Z", redispatch_after="2026-01-01T01:10:00Z",
                           pr_url=URL, task_branch="feature", request_snapshot=dict(metadata=dict(dispatch_role="owner")))
        self.worker["progress_fingerprint"] = bus.material_task_fingerprint(self.task, {"T": self.task})
        self.runtime["workers"]["owner"] = self.worker

    def wake(self):
        with mock.patch.object(bus, "_iso_now_dt", return_value=bus._parse_iso(NOW)), \
                mock.patch.object(bus, "candidate_pr_observation", return_value=self.observation):
            return bus.wake_progress_on_ci(self.runtime, self.board, REPO)

    def deferred(self):
        return redispatch_is_deferred(self.runtime["workers"], "T", "Codex", now=NOW)

    def test_new_ci_expires_only_owner_progress_delay_once(self):
        self.progress()
        before = copy.deepcopy(self.board)
        self.assertTrue(self.deferred())
        self.assertTrue(self.wake())
        self.assertFalse(self.deferred())
        self.assertEqual(self.worker["progress_ci_wakeup"]["run_id"], 10)
        self.assertEqual(before, self.board)
        self.assertFalse(self.wake())

    def waiting_owner(self):
        """The owner reported progress while a new run tests the same, approved candidate."""
        self.task["reviewed_sha"] = SHA
        self.job = dict(self.check, status="QUEUED", conclusion="", name="unit",
                        detailsUrl=f"https://github.com/{REPO}/actions/runs/11/job/30")
        self.retry = dict(self.run, id=11, run_attempt=1, status="queued", conclusion=None,
                          created_at="2026-01-01T00:16:00Z", updated_at="2026-01-01T00:17:00Z")
        # The run that sent the candidate back stays listed under the same head.
        self.run.update(run_attempt=1, conclusion="failure")
        self.check["conclusion"] = "FAILURE"
        self.observation.update(statusCheckRollup=[self.check], workflowRuns=[self.run])
        self.config = {"paths": {"github_bus_state": str(
            Path(self.enterContext(tempfile.TemporaryDirectory())) / "bus.json")}}
        self.bus_state, self.events = {}, []
        with mock.patch.dict(self.task, status="integrating", ci_status="running"):
            write = self.sync(-10)
        self.assertEqual(write.call_args.kwargs["extra_env"]["CANDIDATE_CI_STATUS"], "failure")
        self.observation.update(statusCheckRollup=[self.check, self.job], workflowRuns=[self.run, self.retry])
        self.report_progress(minute=-2, retry_after=3)

    def report_progress(self, *, minute, retry_after):
        """A finished owner attempt, as `consume_progress_outcome` records it."""
        self.worker = dict(task_id="T", agent_id="codex", status="completed", terminal_outcome="progress",
                           completed_at=self.at(minute), redispatch_after=self.at(minute + retry_after),
                           request_snapshot=dict(metadata=dict(dispatch_role="owner")),
                           progress_fingerprint=bus.material_task_fingerprint(self.task, {"T": self.task}))
        self.runtime["workers"] = {"owner": self.worker}

    @staticmethod
    def at(minute):
        return (bus._parse_iso(NOW) + timedelta(minutes=minute)).isoformat().replace("+00:00", "Z")

    def sync(self, minute, *, runs=None):
        """One bus sync through the real PR read, with only `gh` and the board CLI stubbed."""
        def gh(args):
            if args[0] == "pr":
                return copy.deepcopy({k: v for k, v in self.observation.items() if k != "workflowRuns"})
            if runs:
                raise runs
            return [{"workflow_runs": copy.deepcopy(self.observation["workflowRuns"])}]

        board = copy.deepcopy(self.board)
        with mock.patch.object(bus, "_iso_now_dt", return_value=bus._parse_iso(self.at(minute))), \
                mock.patch.object(bus, "gh_json", side_effect=gh) as self.gh, \
                mock.patch.object(bus, "write_activity_log", side_effect=lambda _, row: self.events.append(row)), \
                mock.patch.object(bus, "run_ai_status") as write:
            bus.reconcile_candidate_lifecycle(
                self.config, self.bus_state, self.board, REPO, runtime_state=self.runtime)
        self.assertEqual(self.board, board)
        # Every sync of the live bus writes its state to disk and reads it back.
        bus.save_bus_state(self.config, self.bus_state)
        self.bus_state = bus.load_bus_state(self.config)
        return write

    def dispatchable(self, minute):
        return not redispatch_is_deferred(self.runtime["workers"], "T", "Codex", now=self.at(minute),
                                          task=self.task, tasks_by_id={"T": self.task})

    def test_pending_retry_ci_does_not_wake_the_owner(self):
        done = dict(self.check, name="lint", detailsUrl=f"https://github.com/{REPO}/actions/runs/11/job/31")
        self.waiting_owner()
        for name, status, checks in [
            ("reopened PR, no job yet", "queued", [self.check]),
            ("queued", "queued", [self.check, self.job]),
            ("some jobs passed", "in_progress", [self.check, done, self.job]),
            ("job cancelled while the run goes on", "in_progress",
             [self.check, dict(done, conclusion="CANCELLED"), self.job]),
        ]:
            with self.subTest(name), mock.patch.dict(self.retry, status=status), \
                    mock.patch.dict(self.observation, statusCheckRollup=checks):
                self.report_progress(minute=-2, retry_after=3)
                for minute in range(0, 60, 2):
                    self.sync(minute).assert_not_called()
                    self.assertEqual(self.gh.call_count, 2)
                    self.assertFalse(self.dispatchable(minute + 2), f"woken at minute {minute + 2}")
        self.assertEqual(self.events, [])

    def test_new_retry_failure_wakes_the_owner_once(self):
        for name, run, job in [
            ("run failed", dict(status="completed", conclusion="failure"), dict(status="COMPLETED", conclusion="FAILURE")),
            ("job failed while the run goes on", dict(status="in_progress"), dict(status="COMPLETED", conclusion="FAILURE")),
            ("run failed without a job", dict(status="completed", conclusion="startup_failure"), {}),
        ]:
            with self.subTest(name):
                self.waiting_owner()
                self.report_progress(minute=-2, retry_after=60)
                self.sync(0)
                self.assertFalse(self.dispatchable(2))
                self.retry.update(run)
                self.job.update(job)
                self.sync(2).assert_not_called()
                self.assertEqual(self.gh.call_count, 2)
                self.assertTrue(self.dispatchable(2))
                self.assertEqual([(row["task_id"], row["github_runs"]) for row in self.events], [("T", ["11:1"])])

                # The owner has now seen this failure. It keeps its ordinary wait,
                # also when more jobs of the same run attempt fail.
                self.report_progress(minute=6, retry_after=60)
                late = dict(self.check, name="ci-integ", detailsUrl=f"https://github.com/{REPO}/actions/runs/11/job/32")
                for minute, checks in [(8, [self.check, self.job]), (10, [self.check, self.job, late])]:
                    with mock.patch.dict(self.observation, statusCheckRollup=checks):
                        self.sync(minute)
                self.assertEqual(self.worker["redispatch_after"], self.at(66))
                self.assertEqual(len(self.events), 1)

                # GitHub can leave the failed rows out of one read. Their return is no news.
                other = dict(self.retry, id=13, workflow_id=4, status="completed", conclusion="failure")
                with mock.patch.dict(self.observation, workflowRuns=[self.run, other], statusCheckRollup=[
                        dict(self.check, detailsUrl=f"https://github.com/{REPO}/actions/runs/13/job/50")]):
                    self.sync(11)
                self.assertEqual(self.events.pop()["github_runs"], ["13:1"])
                self.report_progress(minute=11, retry_after=60)
                self.sync(12)
                self.assertEqual(self.worker["redispatch_after"], self.at(71))
                self.assertEqual(len(self.events), 1)

                # A rerun keeps the run id. Its own failure is news again.
                self.retry.update(run_attempt=2, status="queued", conclusion=None)
                self.job.update(status="QUEUED", conclusion="")
                self.sync(13)
                self.assertFalse(self.dispatchable(14))
                self.retry.update(status="completed", conclusion="failure")
                self.job.update(status="COMPLETED", conclusion="FAILURE")
                self.sync(14)
                self.assertTrue(self.dispatchable(14))
                self.assertEqual(self.events[1]["github_runs"], ["11:2"])

    def test_failure_that_sent_the_candidate_back_is_not_new(self):
        for recorded in (True, False):
            with self.subTest(recorded=recorded):
                self.waiting_owner()
                self.observation.update(statusCheckRollup=[self.check], workflowRuns=[self.run])
                if not recorded:  # Sent back by an older release.
                    self.bus_state = {}
                self.report_progress(minute=-2, retry_after=60)
                for minute in (0, 2):
                    self.sync(minute)
                    self.assertEqual(self.worker["redispatch_after"], self.at(58))
                # Without a new run the same run can only fail again as a rerun.
                self.run["run_attempt"] = 2
                self.sync(4)
                self.assertTrue(self.dispatchable(4))
                self.assertEqual([row["github_runs"] for row in self.events], [["10:2"]])

    def test_rerun_that_failed_while_the_owner_worked_is_new(self):
        self.waiting_owner()
        self.observation.update(statusCheckRollup=[self.check], workflowRuns=[self.run])
        self.run["run_attempt"] = 2
        self.sync(0)
        self.assertTrue(self.dispatchable(0))

    def test_draft_and_superseded_failures_are_not_new(self):
        self.waiting_owner()
        draft = dict(self.run, id=12, created_at="2026-01-01T00:17:30Z", conclusion="failure")
        checks = [dict(self.check, name=name, detailsUrl=f"https://github.com/{REPO}/actions/runs/12/job/{job}")
                  for name, job in (("ci-integ (draft checkpoint)", 40), ("changes", 41))]
        superseded = dict(self.run, id=9, created_at="2026-01-01T00:00:30Z", conclusion="cancelled")
        self.observation["workflowRuns"] += [draft, superseded]
        self.observation["statusCheckRollup"] += checks
        for minute in range(0, 20, 2):
            self.sync(minute)
            self.assertFalse(self.dispatchable(minute + 2))
        self.assertEqual(self.events, [])
        # A finished draft checkpoint alone means that no full CI is coming.
        self.report_progress(minute=18, retry_after=8)
        self.task["ci_run_url"] = checks[0]["detailsUrl"]
        self.observation.update(workflowRuns=[dict(draft, conclusion="success")],
                                statusCheckRollup=[dict(checks[0], conclusion="SUCCESS")])
        self.sync(20)
        self.assertEqual(self.worker["redispatch_after"], self.at(26))

    def test_unverified_read_keeps_the_original_retry_time(self):
        self.waiting_owner()
        failed = dict(status="completed", conclusion="failure")
        for run in ({}, failed):
            for changes in [
                dict(headRefOid="b" * 40), dict(headRefName="another"), dict(url=URL + "0"), dict(isDraft=True),
                dict(mergeCommit={"oid": SHA}), dict(mergeStateStatus="DIRTY"), dict(state="CLOSED"),
                dict(state="MERGED"), dict(state=None), dict(statusCheckRollup={}),
                dict(workflowRuns=[self.run]), dict(runs=bus.GitHubBusError("HTTP 502")),
            ]:
                with self.subTest(run=run, changes=changes), mock.patch.dict(self.retry, run), \
                        mock.patch.dict(self.observation, {k: v for k, v in changes.items() if k != "runs"}):
                    self.report_progress(minute=-2, retry_after=3)
                    before = copy.deepcopy(self.worker)
                    self.sync(0, runs=changes.get("runs"))
                    self.assertEqual(self.worker, before)
                    self.assertTrue(self.dispatchable(1))

    def test_held_or_changed_work_keeps_the_original_retry_time(self):
        self.waiting_owner()
        reviewer = dict(request_snapshot=dict(metadata=dict(dispatch_role="reviewer")))
        for run in ({}, dict(status="completed", conclusion="failure")):
            for target, changes in [
                (self.board, dict(blockers=[dict(task_id="T", status="open")])),
                (self.task, dict(external_gate=True)), (self.task, dict(waiting_for="owner")),
                (self.task, dict(dispatch_hold_reason="manual")), (self.task, dict(depends_on=["unknown"])),
                (self.runtime["workers"], dict(active=dict(task_id="T", status="running"))),
                (self.worker, dict(progress_fingerprint="earlier")), (self.worker, reviewer),
                (self.worker, dict(status="failed")), (self.worker, dict(terminal_outcome="advanced")),
            ]:
                with self.subTest(run=run, changes=changes), mock.patch.dict(self.retry, run), \
                        mock.patch.dict(target, changes):
                    before = copy.deepcopy(self.runtime)
                    self.sync(0)
                    self.assertEqual(self.runtime, before)

    def test_owner_starting_during_the_read_keeps_the_original_retry_time(self):
        self.waiting_owner()
        read = bus.candidate_pr_observation

        def observe(*args):
            self.runtime["workers"]["active"] = dict(task_id="T", status="running")
            return read(*args)

        with mock.patch.object(bus, "candidate_pr_observation", side_effect=observe):
            self.sync(0)
        self.assertEqual(self.worker["redispatch_after"], self.at(1))

    def test_wait_for_pending_ci_ends(self):
        self.waiting_owner()
        limit = bus.RETRY_CI_WAIT_LIMIT_SECONDS // 60
        for attempt in range(2):
            start = attempt * 1000
            self.report_progress(minute=start, retry_after=3)
            woken = None
            for minute in range(start + 1, start + 2 * limit, 2):
                if self.dispatchable(minute):
                    woken = woken or minute
                self.sync(minute)
            self.assertEqual(woken - start, limit + 1)
            self.assertTrue(self.dispatchable(minute))
        # The limit never shortens a longer wait that is already set.
        self.report_progress(minute=0, retry_after=2 * limit)
        self.sync(2)
        self.assertEqual(self.worker["redispatch_after"], self.at(2 * limit))

    def test_wait_outlasts_a_slow_poll_interval(self):
        self.waiting_owner()
        self.config["github_bus"] = dict(poll_interval_seconds=1800)
        self.sync(0)
        self.assertFalse(self.dispatchable(31))

    def test_green_retry_ends_the_wait_and_later_failure_reaches_the_owner(self):
        self.waiting_owner()
        self.sync(0)
        self.retry.update(status="completed", conclusion="success")
        self.job.update(status="COMPLETED", conclusion="SUCCESS")
        self.apply(self.sync(2))
        self.assertEqual((self.task["status"], self.task["ci_status"], self.task["reviewed_sha"]),
                         ("integrating", "success", SHA))
        self.retry.update(run_attempt=2, conclusion="failure")
        self.job["conclusion"] = "FAILURE"
        write = self.sync(4)
        with mock.patch.dict(os.environ, write.call_args.kwargs["extra_env"], clear=True), \
                mock.patch.object(ai_status, "append_log"):
            ai_status.command_reconcile_candidate(self.board, ["T"])
        self.assertEqual((self.task["status"], self.task["ci_status"]), ("in_progress", "failure"))
        self.assertTrue(self.dispatchable(4))

    def test_unpublished_work_is_not_kept_waiting_for_ci(self):
        workspace = self.successor_worktree()
        worker = self.runtime["workers"]["successor"]
        task = self.read()
        worker.update(completed_at=self.at(-2), redispatch_after=self.at(1),
                      progress_fingerprint=bus.material_task_fingerprint(task, {"T": task}))
        board = (self.root / "ai-status.json").read_bytes()
        pending = workspace / "pending-fix"
        pending.write_text("unfinished")
        with mock.patch.dict(self.run, status="queued", conclusion=None, run_attempt=2), \
                mock.patch.dict(self.check, status="QUEUED", conclusion=""), \
                mock.patch.object(bus, "_iso_now_dt", return_value=bus._parse_iso(NOW)):
            self.assertFalse(self.poll())
            self.assertEqual(worker["redispatch_after"], self.at(1))
            pending.unlink()
            self.assertTrue(self.poll())
        self.assertGreater(worker["redispatch_after"], self.at(5))
        self.assertEqual((self.root / "ai-status.json").read_bytes(), board)

    def test_unchanged_or_unbound_ci_does_not_wake(self):
        self.progress()
        for target, changes in [
            (self.run, dict(updated_at=self.worker["completed_at"])), (self.run, dict(status="in_progress")),
            (self.run, dict(pull_requests=[dict(number=8)])), (self.run, dict(head_sha="c"*40)),
            (self.task, dict(next="No pinned commit")), (self.task, dict(status="blocked")),
            (self.task, dict(external_gate=True)), (self.worker, dict(task_branch="other")),
            (self.worker, dict(progress_fingerprint="earlier generation")),
            (self.worker, dict(request_snapshot=dict(metadata=dict(dispatch_role="reviewer")))),
            (self.runtime["workers"], dict(active=dict(task_id="T", status="waiting_approval"))),
        ]:
            with self.subTest(changes=changes), mock.patch.dict(target, changes):
                self.assertFalse(self.wake())
                self.assertTrue(self.deferred())
