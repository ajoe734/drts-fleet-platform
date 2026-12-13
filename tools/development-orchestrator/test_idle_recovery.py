"""Regression checks for idle recovery and reviewed tooling activation."""
from pathlib import Path
import subprocess
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch, Mock

from control_plane.runtime import supervisor_runtime as rt
from control_plane.infra import reviewed_release as rel
from control_plane.domain.unblock_resolution import approved_scope_path
from test_dispatch_balance import merged, task


def past(seconds):
    return (datetime.now(timezone.utc) - timedelta(seconds=seconds)).isoformat()


class Idle(unittest.TestCase):
    def setUp(self):
        self.state = {"workers": {}, "queue": {"events": {}}, "provider_pauses": {},
                      "supervisor": {"focus_mode": "execution"},
                      "deadlock_recovery": {"idle": {"since": past(302)}}}
        self.board = {"tasks": [task(status="blocked")], "blockers": []}
        self.config = {"supervisor": {}}
        for name in ("load_approval_state", "write_activity_log", "choose_chair_reviewer",
                     "apply_chair_candidate_ci_resume_action", "dependency_ready_blocked_task_records"):
            p = patch.object(rt, name)
            setattr(self, name, p.start())
            self.addCleanup(p.stop)
        self.load_approval_state.return_value = {"pending": []}
        self.dependency_ready_blocked_task_records.return_value = []

    def check(self, busy=False):
        return rt.idle_recovery(self.config, self.state, self.board, {}, busy=busy)

    def test_five_minutes_then_suppress_unchanged(self):
        self.state["deadlock_recovery"].clear()
        self.assertFalse(self.check())
        self.assertFalse(self.check())
        self.load_approval_state.assert_not_called()
        clock = self.state["deadlock_recovery"]["idle"]
        clock["since"] = past(305)
        self.assertFalse(self.check())
        self.assertFalse(self.check())
        clock["checked_at"] = past(305)
        self.assertFalse(self.check())
        self.write_activity_log.assert_called_once()
        self.assertFalse(self.check(busy=True))
        self.assertNotIn("idle", self.state["deadlock_recovery"])

    def test_active_review_maintenance_and_pending_approvals(self):
        for key, value in (("chair_review", {"active_review": {"id": "one"}}),
                           ("provider_pauses", {"codex": {"kind": "maintenance"}})):
            with patch.dict(self.state, {key: value}):
                self.check()
        self.state["deadlock_recovery"]["idle"] = {"since": past(305)}
        self.load_approval_state.return_value = {"pending": [{"status": "pending", "id": "waiting"}]}
        self.check()
        self.dependency_ready_blocked_task_records.assert_not_called()

    def test_recheck_only_explicit_candidate_ci(self):
        rec = {"candidate_ci_recovery": {"candidate_sha": "a"*40}, "task": self.board["tasks"][0],
               "task_id": "TASK"}
        self.dependency_ready_blocked_task_records.return_value = [rec]
        self.board["blockers"] = [{"task_id": "TASK", "status": "open"}]
        self.check()
        self.apply_chair_candidate_ci_resume_action.assert_not_called()
        self.board["blockers"][0]["kind"] = "candidate_ci"
        self.state["deadlock_recovery"]["idle"]["checked_at"] = past(302)
        self.check()
        self.apply_chair_candidate_ci_resume_action.assert_called_once()
        self.assertTrue(self.apply_chair_candidate_ci_resume_action.call_args.kwargs["automatic"])

    def test_retry_only_unserved_chair_when_lane_available(self):
        self.dependency_ready_blocked_task_records.return_value = [{"task_id": "T"}]
        self.state["chair_review"] = {"blocked": {"reason": "blocked_task_triage", "blocked_at": past(600)},
                                      "last_attempt_at": past(800), "cooldown_until": past(-1000)}
        self.choose_chair_reviewer.return_value = ("codex", "Codex")
        self.check()
        self.assertNotIn("cooldown_until", self.state["chair_review"])

    def test_no_automatic_merged_approval_or_dependency_bypass(self):
        self.dependency_ready_blocked_task_records.side_effect = self.records
        self.board["tasks"][0]["depends_on"] = ["upstream"]
        self.board["tasks"].append(task("upstream", status="in_progress"))
        with patch.object(rt, "apply_supervisor_merged_acceptance_resume") as resume:
            self.check()
            resume.assert_not_called()
        self.apply_chair_candidate_ci_resume_action.assert_not_called()
        self.assertEqual(self.write_activity_log.call_args.args[1]["dependency_ready_blocked"], 0)

    records = staticmethod(rt.dependency_ready_blocked_task_records)

    def test_busy_guards(self):
        self.assertTrue(rel.idle(self.state, {"pending": []}))
        for key, value in [("queue", {"events": {"one": {}}}), ("workers", {"run": {"status": "running"}}),
                           ("workers", {"run": {"status": "suspended_approval"}}),
                           ("disk_guard", {"dispatch_blocked": True}),
                           ("provider_pauses", {"codex": {"kind": "maintenance"}}),
                           ("chair_review", {"active_review": "running"})]:
            with patch.dict(self.state, {key: value}):
                self.assertFalse(rel.idle(self.state, {"pending": []}), key)
        self.assertFalse(rel.idle(self.state, {"pending": [{"id": "q"}]}))

    def test_scoped_file_in_dev_not_in_status_checkout(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            def git(*args):
                return subprocess.check_output(["git", *args], cwd=root, text=True).strip()
            git("init", "-q")
            name = "tests/w7.ts"
            (root / "tests").mkdir()
            (root / name).write_text("fixture")
            git("add", name)
            git("-c", "user.email=test@example.invalid", "-c", "user.name=Fixture", "commit", "-qm", "fixture")
            git("update-ref", "refs/remotes/origin/dev", "HEAD")
            (root / name).unlink()
            t = task(status="blocked", waiting_for="Claude", next="scope", auto_scope_extensions=[name],
                     write_scopes=["tests/stub.ts"])
            board = {"tasks": [t], "blockers": [{"task_id": "TASK", "kind": "scope", "status": "open",
                     "owner": t["owner"], "waiting_for": "Claude", "message": "scope",
                     "created_at": t["last_update"], "scope_path": name}]}
            self.assertEqual(approved_scope_path(board, t, root), name)
            board["tasks"].append(task("BUSY", write_scopes=["tests/**"]))
            self.assertIsNone(approved_scope_path(board, t, root))
            board["tasks"].pop()
            (root / name).symlink_to("missing")
            self.assertIsNone(approved_scope_path(board, t, root))

    def release(self):
        t = merged(id="ORCH-REPAIR", phase="Tooling", task_class="implementation",
                   pr_url="https://github.com/ajoe734/drts-fleet-platform/pull/5",
                   required_acceptance=["review_ci_merge", "active_release_dispatch_verified"])
        proof = {k: t[k] for k in ("candidate_sha", "candidate_generation", "reviewed_sha", "reviewer",
                                   "ci_sha", "ci_status", "merge_sha", "pr_url")}
        proof.update(base="dev", review_run="rev", tree="c"*40)
        t["acceptance_evidence"] = {"review_ci_merge": proof}
        t["worker_outcomes"] = {"rev": dict(command="approve", role="reviewer", outcome="advanced",
                                              agent=t["reviewer"], candidate_sha=t["candidate_sha"],
                                              candidate_generation=t["candidate_generation"])}
        return t

    def test_release_bound_to_review_and_exact_merge(self):
        t = self.release()
        self.assertEqual(rel.reviewed_release(t), "b"*40)
        for k, v in (("reviewer", t["owner"]), ("external_gate", True), ("worker_outcomes", {}),
                     ("previous_owners", [t["reviewer"]]), ("candidate_generation", "replaced"),
                     ("merge_sha", "d"*40), ("ci_sha", "e"*40), ("phase", "Product"), ("status", "blocked")):
            self.assertIsNone(rel.reviewed_release(dict(t, **{k: v})), k)

    @patch.object(rt.subprocess, "run")
    def test_opt_in_single_offer(self, run):
        t = self.release()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(rt, "config_path", return_value=root / "ai-status.json"), patch.object(
                    rt, "REPO_ROOT", (root / ".artifacts/releases/active").resolve()):
                def offer():
                    return rt.offer_tooling_release(self.config, self.state, {"tasks": [t]}, {"pending": []})
                self.assertFalse(offer())
                self.config["supervisor"]["auto_activate_reviewed_tooling"] = True
                self.assertTrue(offer())
                self.assertFalse(offer())
                run.assert_called_once()

    def test_unhealthy_activation_restores_previous_release(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            old, new = root / "old", root / "new"
            old.mkdir()
            new.mkdir()
            link = root / "active"
            link.symlink_to(old)
            args = SimpleNamespace(releases_dir=root, repo_root=root, pid=1)
            ctl = Mock()
            def select(args, target, **kw):
                self.assertEqual(link.resolve().name, kw["expected"])
                link.unlink()
                link.symlink_to(target)
            ctl.select_release.side_effect = select
            with (root / "lock").open("a") as lock, patch.object(rel, "control"), patch.object(
                    rel, "pid", return_value=0), patch.object(rel, "check_health",
                    side_effect=[RuntimeError("unhealthy"), (3, "fresh")]) as health:
                with self.assertRaisesRegex(RuntimeError, "unhealthy"):
                    rel.switch_and_check(args, ctl, old, new, lock, "tests")
                self.assertEqual(link.resolve(), old)
                self.assertEqual(health.call_count, 2)
                self.assertFalse(ctl.select_release.call_args.kwargs["verified"])
