#!/usr/bin/env python3
from __future__ import annotations

import copy
import importlib.util
import json
import os
import subprocess
import pathlib
import tempfile
import unittest
from unittest import mock
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "ai_status", ROOT / "tools" / "development-orchestrator" / "bin" / "ai_status.py"
)
assert SPEC is not None and SPEC.loader is not None
ai_status = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(ai_status)


# Complete sealed C073 task, not a reduced invented lifecycle fixture.
# Authority SHA256: 6d3dc0f114c637c44f38fcbe20d3f6e45ec6a0b19e8d115ba24f1c448aa8806b
FROZEN_C073_TASK = json.loads(r'''
{
  "id": "C073-OFFBOARDING-FINAL-EXIT-FLOW-20261015",
  "title": "原C073正式退場閉環綁定canonical資格並禁止已配對退場車回候選",
  "summary_zh": "完成原終止委託／下架／debranding最終退場的真canonical ACK與讀回、候選／派送拒絕；保留暫時除標識恢復與既有terminated guards，不把所有completed永久retired。",
  "phase": "remaining-original-functional-fixes-20261015",
  "owner": "Claude",
  "reviewer": "Claude2",
  "status": "in_progress",
  "depends_on": [
    "SR-QA-SUPPLY-001"
  ],
  "artifacts": [],
  "acceptance": [
    "Complete the original final commission termination/offboarding/debranding flow through the actual existing handlers and canonical registry state. A final-exit success must await its required canonical write, propagate pending/rejected storage honestly, and return a record/envelope only after success. Retain work-order reference/completion evidence and authoritative readback; a log-only catch, optimistic cache or local receipt is insufficient. Bind final exit to existing lifecycle/contract eligibility without silently inventing new financial, identity or re-entry policy. Scope a throwing/awaited persistence path to the actual affected C073 mutations; do not alter unrelated shared writers.",
    "Use an existing healthy vehicle with a real driver/vehicle supply pair, valid current commission/insurance/approved exclusivity and legitimate service/driver conditions. Demonstrate original-before failure and fixed-after that final exit remains excluded after pending→complete debranding and in the no-debranding final-exit branch. Exercise getVehicleDispatchability, actual getEligibleCandidates and real service-product/owned assignment/candidate consumers or their actual production guard entry points. A newly provisioned unpaired vehicle being absent proves nothing about retired candidate re-entry. Preserve final-exit state/evidence through existing persistence/readback, and test rejected/pending write behavior without starting a VM database/server.",
    "Preserve legitimate temporary/nonretired debranding/compliance recovery and independently valid commission semantics; do not make every completed work-order permanently retired. Preserve actual contract_terminated rejection, manual hold, insurance/exclusivity, vehicle/driver/product/tenant/auth guards, duplicate/no-pending completion refusal, original noDB/controlled mode and report monthly-removal evidence. The old Source QA restoration assertion must be qualified explicitly against final-exit versus nonretired behavior using original C073/SA/PRD authority, not silently deleted, skipped or weakened. No USER technical-method decision or new standalone authority report is required merely to bind this original final-exit rule.",
    "After normal shared-file serialization with the original Demo holder, adapt only the verified direct async callers in authorized hunks, add meaningful task-owned regressions using actual production methods/controllers and retain all original business/SQL/negative assertions. Run impacted repository unit/typecheck/lint and mandatory exact-candidate CI; record actual commands/exits, original-before/fixed-after, base/candidate, original assigned independent reviewer verdict and normal protected merge in task UAT and the four own Source keys. No VM product/dev/preview/HTTP/browser/E2E/PG/Docker server. Source DONE is scoped; original full C073 real-role/hosted and whole-goal/Final evidence is not inferred."
  ],
  "next": "CI unit job timed out at 20min amid heavy concurrent CI load, not a code failure. Reran failed job via gh run rerun --failed; monitoring for green.",
  "last_update": "2026-10-16T01:23:36Z",
  "candidate_lifecycle_version": 1,
  "task_class": "implementation",
  "mutates_canonical": true,
  "external_gate": false,
  "write_scopes": [
    "apps/api/src/modules/regulatory-registry/regulatory-registry.service.ts",
    "apps/api/src/modules/regulatory-registry/regulatory-registry.controller.ts",
    "apps/api/tests/unit/regulatory-registry.service.test.ts",
    "tests/unit/system-remediation/sr-qa-supply-001/sr-qa-supply-001-registry-eligibility.test.ts",
    "tests/unit/reporting-filing.test.ts",
    "tests/unit/c073-final-offboarding-eligibility-20261015/",
    "docs/04-uat/system-remediation-20260906/C073-OFFBOARDING-FINAL-EXIT-FLOW-20261015.md"
  ],
  "required_acceptance": [
    "c073-final-exit_canonical-ack-and-readback",
    "c073-final-exit_paired-candidate-and-assignment-refusal",
    "c073-final-exit_temporary-recovery-and-existing-guards-preserved",
    "c073-final-exit_exact-candidate-validation"
  ],
  "priority": "P1",
  "eligible_agents": {
    "owner": [
      "Claude"
    ],
    "reviewer": [
      "Claude2"
    ]
  },
  "registered_by": "Supervisor original C073/C097/C109 accepted Source gaps; no new product capability",
  "read_dependencies": [
    "/home/lupin/workspace/drts-fleet-platform/.local/goal-continuation-20261015T1114-internal-functional-root/C073-current-accepted-offboarding-debranding-dataflow-readonly-audit.json",
    "/home/lupin/workspace/drts-fleet-platform/.local/goal-continuation-20261015T1114-internal-functional-root/C073-OFFBOARDING-FINAL-EXIT-FLOW-20261015.task-spec.json",
    "/home/lupin/workspace/drts-fleet-platform/docs/02-architecture/phase1-operational-complete-remediation-plan-20260430.md",
    "/home/lupin/workspace/drts-fleet-platform/docs/01-product/platform-admin-ops-tenant-console-product-spec-20260508.md",
    "/home/lupin/workspace/drts-fleet-platform/docs/04-uat/system-remediation-20260906/SR-QA-SUPPLY-001.md",
    "/home/lupin/workspace/drts-fleet-platform/.local/goal-continuation-20261015T2159-original-remaining-work-and-safe-execution-root/ONE-current-original-remaining-frontier-and-writer-preflight.json",
    "/home/lupin/workspace/drts-fleet-platform/.local/goal-continuation-20261015T2159-original-remaining-work-and-safe-execution-root/Demo-original-acceptance-worker-and-two-Source-hunk-holder-metadata-readonly-evidence.json",
    "/home/lupin/workspace/drts-fleet-platform/.local/goal-continuation-20261015T2159-original-remaining-work-and-safe-execution-root/C073-OFFBOARDING-FINAL-EXIT-FLOW-20261015-R2.task-spec.json",
    "/home/lupin/workspace/drts-fleet-platform/.local/goal-continuation-20261015T2159-original-remaining-work-and-safe-execution-root/TENANT-PRIVILEGED-GRANT-SESSION-CONSUMER-FLOW-20261015-R2.task-spec.json",
    "/home/lupin/workspace/drts-fleet-platform/.local/passenger-transport-bureau-review-20261015/actual-E04-unstarted-R2-normal-source-capacity-assignment.json",
    "/home/lupin/workspace/drts-fleet-platform/.local/passenger-transport-bureau-review-20261015/E04-unstarted-source-capacity-routing-readonly-audit-20261016.json"
  ],
  "task_spec_ref": "/home/lupin/workspace/drts-fleet-platform/.local/goal-continuation-20261015T2159-original-remaining-work-and-safe-execution-root/C073-OFFBOARDING-FINAL-EXIT-FLOW-20261015-R2.task-spec.json",
  "task_spec_sha256": "d359621e4f3734f1fb02a1a95e0ffa3d1208ddbb2b7fac4674381ee1d8970190",
  "source_commit": "8e56ea2db5435d57834899fca8018634b0a9fac0",
  "branch": "claude/c073-offboarding-final-exit-flow-20261015",
  "integration_notes": "Original requirement continuation only. Preserve accepted narrow Source/QA/live credit and original task objects, no reopened DONE or added product denominator. Shared-file dependencies serialize the existing Demo/adapter and the new placard/notice writers; they do not redefine full capability or create global Source gates. No VM product/runtime, cloud/Operator, Root WIP or other-worker control.",
  "candidate_generation": "15e8a4dee19c4edba69678858407e8b4",
  "candidate_sha": "f86d772bf7e4c4fcc1c1cf7ea813ad29c1be22e1",
  "candidate_branch": "claude/c073-offboarding-final-exit-flow-20261015",
  "worker_outcomes": {
    "claude-20261015T233540Z-4e110351": {
      "outcome": "advanced",
      "command": "handoff",
      "agent": "Claude",
      "role": "owner",
      "candidate_sha": "f86d772bf7e4c4fcc1c1cf7ea813ad29c1be22e1",
      "candidate_generation": "15e8a4dee19c4edba69678858407e8b4",
      "summary": "Fixed C073 final-exit eligibility bug (completed offboarding, both debranding-required and no-debranding branches, never blocked dispatch/candidates/real assignment guard once offboarding closed out; now permanent). Added throwing/awaited canonical persistence for initiate/completeVehicleDebranding. Flipped and annotated pre-existing tests that encoded the bug; added tests/unit/c073-final-offboarding-eligibility-20261015/ with real RegulatoryRegistryService+VehicleEligibilityService wiring against a paired seed vehicle, incl. a reversible manual-hold control case. UAT doc at docs/04-uat/system-remediation-20260906/C073-OFFBOARDING-FINAL-EXIT-FLOW-20261015.md, including explicit supersession note over SR-QA-SUPPLY-001's stale C073 claim. All targeted vitest suites green; tsc/eslint show only pre-existing unrelated repo drift, verified zero new errors in touched files. Pushed to origin.",
      "at": "2026-10-16T00:02:16Z"
    },
    "claude-20261016T011916Z-9c7634f6": {
      "outcome": "progress",
      "command": "progress",
      "agent": "Claude",
      "role": "owner",
      "candidate_sha": "f86d772bf7e4c4fcc1c1cf7ea813ad29c1be22e1",
      "candidate_generation": "15e8a4dee19c4edba69678858407e8b4",
      "summary": "CI unit job timed out at 20min amid heavy concurrent CI load, not a code failure. Reran failed job via gh run rerun --failed; monitoring for green.",
      "at": "2026-10-16T01:23:36Z"
    }
  },
  "pr_url": "https://github.com/ajoe734/drts-fleet-platform/pull/2713",
  "ci_status": "failure",
  "ci_sha": "f86d772bf7e4c4fcc1c1cf7ea813ad29c1be22e1",
  "ci_run_url": "https://github.com/ajoe734/drts-fleet-platform/actions/runs/38827374690/job/116737961705"
}
''')


class CiRecoveryIndependentReviewTest(unittest.TestCase):
    def setUp(self) -> None:
        from control_plane.domain.dispatch_policy import ReadyDispatchPolicy, resolve_dispatch_target

        self.policy = ReadyDispatchPolicy()
        self.resolve = resolve_dispatch_target
        self.log = mock.patch.object(ai_status, "append_log").start()
        self.addCleanup(mock.patch.stopall)

    def state(self) -> dict:
        return {"tasks": [copy.deepcopy(FROZEN_C073_TASK)], "handoffs": [], "blockers": []}

    def reconcile(self, state: dict, ci: str, **observation: str) -> None:
        task = state["tasks"][0]
        env = {"AI_NAME": "Supervisor", "CANDIDATE_HEAD_SHA": task["candidate_sha"],
               "CANDIDATE_CI_STATUS": ci,
               "CI_RUN_URL": "https://github.com/ajoe734/drts-fleet-platform/actions/runs/38827374483",
               **observation}
        with mock.patch.dict(os.environ, env, clear=True):
            ai_status.command_reconcile_candidate(state, [task["id"]])

    def decision(self, state: dict):
        task = state["tasks"][0]
        return self.resolve(task, {t["id"]: t for t in state["tasks"]}, self.policy)

    def assert_review(self, state: dict) -> None:
        task = state["tasks"][0]
        self.assertEqual(task["status"], "review")
        decision = self.decision(state)
        self.assertIsNotNone(decision)
        self.assertEqual((decision.target_agent, decision.reason.value), ("Claude2", "review_ready_dispatch"))
        self.assertNotIn("reviewed_sha", task)
        self.assertNotIn("merge_sha", task)
        self.assertNotIn("acceptance_evidence", task)

    def test_full_sealed_c073_each_ci_only_recovery_restores_original_reviewer(self) -> None:
        for ci in ("queued", "running", "success"):
            with self.subTest(ci=ci):
                state = self.state()
                before = copy.deepcopy(state["tasks"][0])
                # Include already-completed handoff routing and unrelated failure
                # evidence: recovery must neither clear nor fabricate them.
                state["handoffs"] = [{"task_id": before["id"], "from": "Claude", "to": "Claude2", "status": "done"}]
                state["blockers"] = [{"task_id": "OTHER", "status": "open"}]
                routing = copy.deepcopy((state["handoffs"], state["blockers"]))
                self.reconcile(state, ci)
                self.assert_review(state)
                task = state["tasks"][0]
                allowed = {"status", "ci_status", "ci_sha", "ci_run_url", "last_update", "next"}
                self.assertEqual({k: v for k, v in task.items() if k not in allowed},
                                 {k: v for k, v in before.items() if k not in allowed})
                self.assertEqual(task["ci_status"], ci)
                self.assertEqual(task["ci_sha"], before["candidate_sha"])
                self.assertEqual((state["handoffs"], state["blockers"]), routing)
                self.assertFalse(any(c.args[0]["type"] == "candidate_approved" for c in self.log.call_args_list))

    def handoff(self, state: dict) -> None:
        task = state["tasks"][0]
        with mock.patch.dict(os.environ, {"AI_NAME": "Claude", "CANDIDATE_SHA": FROZEN_C073_TASK["candidate_sha"],
                                         "CANDIDATE_BRANCH": FROZEN_C073_TASK["candidate_branch"]}, clear=True), \
                mock.patch.object(ai_status, "resolve_full_commit_sha", side_effect=lambda value: value):
            ai_status.command_handoff(state, [task["id"], "Claude2", "Original owner handoff"])

    def test_ci_wait_uses_existing_dispatch_gate_without_losing_candidate(self) -> None:
        state = self.state()
        self.handoff(state)
        self.reconcile(state, "failure", PR_URL=FROZEN_C073_TASK["pr_url"])
        task = state["tasks"][0]
        task["depends_on"] = ["OLD"]
        upstream = {"id": "NAV", "status": "integrating", "owner": "Gemini", "depends_on": []}
        state["tasks"].append(upstream)
        before = copy.deepcopy(task)
        with mock.patch.dict(os.environ, {"AI_NAME": "Claude"}, clear=True):
            ai_status.command_progress(state, [task["id"], "Needs upstream fix", "--wait-for-task", "NAV"])
        self.assertIsNone(self.decision(state))
        self.assertEqual(task["depends_on"], ["OLD", "NAV"])
        self.assertEqual(state["blockers"], [])
        for key in ("candidate_review_handoff", "candidate_sha", "candidate_generation", "ci_status", "ci_sha"):
            self.assertEqual(task[key], before[key])
        upstream["status"] = "done"
        self.assertEqual(self.decision(state).target_agent, "Claude")
        self.assertEqual(task["ci_status"], "failure")
        self.assertNotIn("reviewed_sha", task)

    def test_stale_owner_cannot_record_wait_or_ci_blocker_on_newer_candidate(self) -> None:
        state = self.state()
        self.handoff(state)
        self.reconcile(state, "failure", PR_URL=FROZEN_C073_TASK["pr_url"])
        task = state["tasks"][0]
        state["tasks"].append({"id": "NAV", "status": "in_progress"})
        original = copy.deepcopy(state)
        env = {"AI_NAME": "Claude", "ORCH_RUN_ID": "old-run",
               "ORCH_DISPATCH_CANDIDATE_SHA": task["candidate_sha"],
               "ORCH_DISPATCH_CANDIDATE_GENERATION": "old-generation"}
        with mock.patch.dict(os.environ, env, clear=True):
            with self.assertRaisesRegex(SystemExit, "Candidate changed"):
                ai_status.command_start(state, [task["id"], "Stale retry"])
            with self.assertRaises(SystemExit):
                ai_status.command_progress(state, [task["id"], "CI wait", "--wait-for-task", "NAV"])
            with self.assertRaises(SystemExit):
                ai_status.command_blocker(state, [task["id"], "CI rerun", task["reviewer"], "--candidate-ci"])
        self.assertEqual(state, original)

    def test_ci_wait_rejects_unsafe_edges_atomically(self) -> None:
        for scenario in ("cycle", "missing", "self", "done", "external", "blocked", "approval", "release", "stale"):
            with self.subTest(scenario=scenario):
                state = self.state()
                task = state["tasks"][0]
                tid = task["id"]
                dep = {"id": "NAV", "status": "integrating", "depends_on": []}
                state["tasks"] += [dep, {"id": "NESTED", "status": "todo", "depends_on": [tid]}]
                target = {"missing": "MISSING", "self": tid}.get(scenario, "NAV")
                if scenario == "cycle":
                    dep["depends_on"] = ["NESTED"]
                if scenario == "done":
                    dep["status"] = "done"
                if scenario == "external":
                    task["external_gate"] = True
                if scenario == "blocked":
                    task["status"] = "blocked"
                if scenario == "approval":
                    state["blockers"].append({"task_id": tid, "status": "open"})
                if scenario == "release":
                    task["task_class"] = "release"
                if scenario == "stale":
                    task["ci_sha"] = "0" * 40
                before = copy.deepcopy(state)
                with mock.patch.dict(os.environ, {"AI_NAME": "Claude"}, clear=True), self.assertRaises(SystemExit):
                    ai_status.command_progress(state, [tid, "Needs upstream fix", "--wait-for-task", target])
                self.assertEqual(state, before)

    def test_reviewer_fallback_never_selects_previous_implementation_owner(self) -> None:
        from control_plane.domain.task_records import task_is_dispatch_eligible_for_agent

        state = self.state()
        task = state["tasks"][0]
        task["worker_outcomes"] = {}
        task["eligible_agents"] = {"owner": ["Codex", "Claude"], "reviewer": ["Claude2", "Claude", "Gemini"]}
        with mock.patch.dict(os.environ, {"AI_NAME": "Supervisor", "TASK_REASSIGN_REOPEN": "1"}, clear=True):
            ai_status.command_reassign(state, [task["id"], "Codex", "Claude2", "Owner quota exhausted"])
            self.assertFalse(task_is_dispatch_eligible_for_agent(task, "Claude", "reviewer"))
            self.assertTrue(task_is_dispatch_eligible_for_agent(task, "Gemini", "reviewer"))
            before = copy.deepcopy(state)
            with self.assertRaises(SystemExit):
                ai_status.command_reassign(state, [task["id"], "Codex", "Claude", "Reviewer quota exhausted"])
            self.assertEqual(state, before)
        legacy = {"status": "review", "owner": "Codex2", "worker_outcomes": {
            "r1": {"agent": "Codex", "role": "owner", "command": "system-block"},
            "r2": {"agent": "Gemini", "role": "reviewer", "command": "reopen"}}}
        self.assertFalse(task_is_dispatch_eligible_for_agent(legacy, "Codex", "reviewer"))
        self.assertTrue(task_is_dispatch_eligible_for_agent(legacy, "Gemini", "reviewer"))

    def test_late_same_sha_observation_cannot_change_generation_or_resumed_route(self) -> None:
        state = self.state()
        self.handoff(state)
        task = state["tasks"][0]
        original = copy.deepcopy(state)
        self.reconcile(state, "failure", OBSERVED_CANDIDATE_GENERATION="earlier-generation")
        self.assertEqual(state, original)
        self.reconcile(state, "failure", OBSERVED_CANDIDATE_GENERATION=task["candidate_generation"],
                       OBSERVED_BLOCKED_CI="1")
        self.assertEqual(state, original)

    def test_delayed_ci_cannot_route_a_blocked_candidate_back_to_an_owner(self) -> None:
        state = self.state()
        self.handoff(state)
        self.reconcile(state, "failure", PR_URL=FROZEN_C073_TASK["pr_url"])
        task = state["tasks"][0]
        with mock.patch.dict(os.environ, {"AI_NAME": "Claude"}, clear=True):
            ai_status.command_blocker(state, [task["id"], "Rerunning CI", "Claude2", "--candidate-ci"])
            ai_status.command_blocker(state, [task["id"], "Missing permission", "Gemini"])
        blockers = copy.deepcopy(state["blockers"])
        for observation in ("success", "failure", "merge_conflict", "closed"):
            self.reconcile(state, observation)
            self.assertEqual(task["ci_status"], observation)
            self.assertEqual(task["status"], "blocked")
            self.assertEqual(task["waiting_for"], "Gemini")
            self.assertEqual(task["next"], "Missing permission")
            self.assertIsNone(self.decision(state))
            self.assertEqual(state["blockers"], blockers)
            if observation in {"merge_conflict", "closed"}:
                self.assertIsNone(task["candidate_review_handoff"])

    def test_bus_refreshes_only_exact_typed_candidate_beyond_chair_window(self) -> None:
        import github_bus
        from control_plane.runtime import supervisor_runtime as supervisor

        state = self.state()
        self.handoff(state)
        self.reconcile(state, "failure", PR_URL=FROZEN_C073_TASK["pr_url"])
        task = state["tasks"][0]
        with mock.patch.dict(os.environ, {"AI_NAME": "Claude"}, clear=True):
            for _ in range(2):
                ai_status.command_blocker(state, [task["id"], "Rerunning CI", "Claude2", "--candidate-ci"])
        state["tasks"][:0] = [
            {"id": f"EARLIER-{index}", "phase": "Tooling", "status": "blocked", "owner": "Codex",
             "reviewer": "Claude2", "depends_on": []}
            for index in range(supervisor.CHAIR_BLOCKED_TASK_WINDOW)
        ]
        config = {"github_bus": {"repo": "example/fleet"}}

        def selected():
            return [r["task_id"] for r in supervisor.chair_blocked_task_selection(config, state)]

        self.assertNotIn(task["id"], selected())
        number = int(task["pr_url"].rsplit("/", 1)[-1])
        observed = {"number": number, "url": task["pr_url"],
                    "headRefOid": task["candidate_sha"], "headRefName": task["candidate_branch"],
                    "state": "OPEN", "mergeStateStatus": "CLEAN",
                    "statusCheckRollup": [{"name": "unit", "workflowName": "CI",
                                           "detailsUrl": "https://github.com/example/fleet/actions/runs/81/job/12",
                                           "status": "COMPLETED", "conclusion": "SUCCESS"}],
                    "workflowRuns": [{"id": 81, "workflow_id": 7, "event": "pull_request",
                                      "head_sha": task["candidate_sha"], "head_branch": task["candidate_branch"],
                                      "pull_requests": [{"number": number}], "created_at": "2026-10-27T01:00:00Z",
                                      "status": "completed", "conclusion": "success"}]}

        def persist(_config, command, *args, actor, extra_env):
            self.assertEqual(command, "reconcile-candidate")
            with mock.patch.dict(os.environ, {"AI_NAME": actor, **extra_env}, clear=True):
                ai_status.command_reconcile_candidate(state, list(args))

        def poll():
            return github_bus.reconcile_candidate_lifecycle(config, {}, state, "example/fleet")

        with mock.patch.object(github_bus, "candidate_pr_observation") as observe, \
                mock.patch.object(github_bus, "run_ai_status", side_effect=persist) as write:
            for key, value in (("url", "other"), ("headRefName", "other"), ("headRefOid", "0" * 40)):
                observe.return_value = {**observed, key: value}
                self.assertFalse(poll())
            write.assert_not_called()
            observe.return_value = observed
            self.assertTrue(poll())
            self.assertEqual(task["ci_status"], "success")
            self.assertEqual(task["status"], "blocked")
            self.assertNotIn("reviewed_sha", task)
            self.assertIn(task["id"], selected())
            self.assertFalse(poll())
            self.assertEqual(write.call_count, 1)
            observe.reset_mock()
            state["blockers"].append({"task_id": task["id"], "status": "open", "message": "permission"})
            self.assertFalse(poll())
            observe.assert_not_called()
            self.assertNotIn(task["id"], selected())

    def test_new_handoff_failure_then_ci_recovery_survives_receipt_pruning(self) -> None:
        for ci in ("queued", "running", "success"):
            state = self.state()
            self.handoff(state)
            task = state["tasks"][0]
            identity = {k: task[k] for k in ("owner", "reviewer", "candidate_sha", "candidate_branch", "candidate_generation")}
            self.assertEqual(task["candidate_review_handoff"], identity)
            task["worker_outcomes"] = {}
            self.reconcile(state, "failure")
            self.assertEqual(task["status"], "in_progress")
            self.reconcile(state, ci)
            self.assert_review(state)
            self.assertEqual(task["candidate_review_handoff"], identity)

    def test_review_phase_ci_updates_still_dispatch_reviewer(self) -> None:
        for ci in ("queued", "running", "success"):
            state = self.state()
            state["tasks"][0]["status"] = "review"
            state["tasks"][0].pop("worker_outcomes")
            self.reconcile(state, ci)
            self.assert_review(state)

    def test_legacy_integrating_without_approval_regains_review(self) -> None:
        state = self.state()
        state["tasks"][0]["status"] = "integrating"
        self.reconcile(state, "success")
        self.assert_review(state)

    def test_stale_or_foreign_handoff_requires_owner_continuation(self) -> None:
        for change in ({"candidate_sha": "b" * 40}, {"candidate_generation": "old"},
                       {"agent": "Codex"}, {"role": "reviewer"}, {"command": "progress"}, {"outcome": "progress"}):
            for ci in ("queued", "running", "success"):
                with self.subTest(change=change, ci=ci):
                    state = self.state()
                    receipt = next(iter(state["tasks"][0]["worker_outcomes"].values()))
                    receipt.update(change)
                    self.reconcile(state, ci)
                    self.assertEqual(state["tasks"][0]["status"], "in_progress")
                    self.assertEqual(self.decision(state).target_agent, "Claude")

    def test_new_snapshot_identity_drift_never_falls_back_to_legacy_receipt(self) -> None:
        for key in ("owner", "reviewer", "candidate_sha", "candidate_branch", "candidate_generation"):
            state = self.state()
            self.handoff(state)
            task = state["tasks"][0]
            task["status"] = "in_progress"
            task["candidate_review_handoff"][key] = "stale"
            self.reconcile(state, "success")
            self.assertEqual(task["status"], "in_progress", key)

    def test_explicit_owner_start_requires_rehandoff_even_with_old_receipt(self) -> None:
        state = self.state()
        task = state["tasks"][0]
        with mock.patch.dict(os.environ, {"AI_NAME": "Claude"}, clear=True):
            ai_status.command_start(state, [task["id"], "Repair source"])
        self.reconcile(state, "success")
        self.assertEqual(task["status"], "in_progress")
        self.assertEqual(self.decision(state).target_agent, "Claude")
        self.handoff(state)
        self.reconcile(state, "success")
        self.assert_review(state)

    def test_late_owner_messages_do_not_restart_a_reviewed_candidate(self) -> None:
        state = self.state()
        self.handoff(state)
        task = state["tasks"][0]
        task.update(status="integrating", reviewed_sha=task["candidate_sha"], ci_status="success")
        before = copy.deepcopy(task)
        env = {"AI_NAME": task["owner"], "ORCH_RUN_ID": "retry", "ORCH_DISPATCH_ROLE": "owner",
               "ORCH_DISPATCH_AGENT": task["owner"], "ORCH_DISPATCH_TASK_ID": task["id"],
               "ORCH_DISPATCH_CANDIDATE_SHA": task["candidate_sha"],
               "ORCH_DISPATCH_CANDIDATE_GENERATION": task["candidate_generation"]}
        with mock.patch.dict(os.environ, env, clear=True):
            with self.assertRaisesRegex(SystemExit, "no longer awaiting owner work"):
                ai_status.command_start(state, [task["id"], "Late start"])
            self.assertEqual(task, before)
            ai_status.command_progress(state, [task["id"], "Late CI report"])
        self.assertEqual(task, {**before, "next": "Late CI report", "last_update": task["last_update"]})

    def test_real_reopen_and_changed_source_cannot_revive_review(self) -> None:
        for action in ("reopen", "changed_head", "owner_progress"):
            state = self.state()
            self.handoff(state)
            task = state["tasks"][0]
            if action == "reopen":
                with mock.patch.dict(os.environ, {"AI_NAME": "Claude2"}, clear=True):
                    ai_status.command_reopen(state, [task["id"], "Actual repair required"])
            elif action == "changed_head":
                self.reconcile(state, "success", CANDIDATE_HEAD_SHA="b" * 40)
            else:
                task["status"] = "integrating"
                with mock.patch.dict(os.environ, {"AI_NAME": "Claude"}, clear=True):
                    ai_status.command_progress(state, [task["id"], "Owner repair"])
            self.assertNotIn("candidate_review_handoff", task)
            self.assertNotIn("candidate_sha", task)
            with mock.patch.dict(os.environ, {"AI_NAME": "Supervisor", "CANDIDATE_CI_STATUS": "success",
                                             "CANDIDATE_HEAD_SHA": FROZEN_C073_TASK["candidate_sha"]}, clear=True):
                ai_status.command_reconcile_candidate(state, [task["id"]])
            self.assertEqual(task["status"], "in_progress")
            self.assertEqual(self.decision(state).target_agent, "Claude")

    def test_reviewed_same_sha_ci_updates_preserve_integration(self) -> None:
        for ci in ("queued", "running", "success"):
            state = self.state()
            task = state["tasks"][0]
            task.update(status="integrating", reviewed_sha=task["candidate_sha"], review_file="original-review.md")
            self.reconcile(state, ci)
            self.assertEqual(task["status"], "integrating")
            self.assertEqual(task["reviewed_sha"], task["candidate_sha"])
            self.assertEqual(task["review_file"], "original-review.md")
            self.assertIsNone(self.decision(state))

    def test_reviewed_owner_work_cannot_be_promoted_by_a_late_generic_observation(self) -> None:
        for handoff in ("absent", "invalidated", "retained"):
            with self.subTest(handoff=handoff):
                state = self.state()
                task = state["tasks"][0]
                if handoff != "absent":
                    self.handoff(state)
                    self.reconcile(state, "failure", PR_URL=FROZEN_C073_TASK["pr_url"])
                task["reviewed_sha"] = task["candidate_sha"]
                if handoff == "invalidated":
                    with mock.patch.dict(os.environ, {"AI_NAME": task["owner"]}, clear=True):
                        ai_status.command_start(state, [task["id"], "Explicit source repair"])
                    self.assertIsNone(task["candidate_review_handoff"])
                before = copy.deepcopy(state)
                self.log.reset_mock()
                for ci, merge in (("queued", ""), ("running", ""), ("success", ""), ("success", "c" * 40)):
                    self.reconcile(state, ci, MERGE_SHA=merge,
                                   OBSERVED_CANDIDATE_GENERATION=task["candidate_generation"])
                    self.assertEqual(state, before)
                self.log.assert_not_called()

    def test_mismatched_approval_is_never_treated_as_same_sha(self) -> None:
        state = self.state()
        task = state["tasks"][0]
        task["reviewed_sha"] = "b" * 40
        self.reconcile(state, "success")
        self.assertEqual(task["status"], "in_progress")
        self.assertEqual(task["reviewed_sha"], "b" * 40)

    def test_failure_closed_and_conflict_keep_owner_guard(self) -> None:
        for status in ("review", "integrating", "in_progress"):
            for ci in ("failure", "closed", "merge_conflict"):
                state = self.state()
                task = state["tasks"][0]
                task["status"] = status
                self.reconcile(state, ci)
                self.assertEqual(task["status"], "in_progress")
                self.assertEqual(task["ci_status"], ci)
                self.assertEqual(self.decision(state).target_agent, "Claude")

    def test_failure_without_a_link_clears_earlier_ci_url(self) -> None:
        state = self.state()
        task = state["tasks"][0]
        task.update(status="integrating", reviewed_sha=task["candidate_sha"], ci_status="running")
        self.assertTrue(task["ci_run_url"])
        self.reconcile(state, "failure", CI_RUN_URL="")
        self.assertEqual(task["ci_status"], "failure")
        self.assertFalse(task.get("ci_run_url"))

    def test_reviewed_failures_preserve_original_approval_and_failure_guards(self) -> None:
        for ci in ("failure", "closed", "merge_conflict"):
            state = self.state()
            task = state["tasks"][0]
            task.update(status="integrating", reviewed_sha=task["candidate_sha"])
            self.reconcile(state, ci)
            self.assertEqual(task["status"], "in_progress")
            self.assertEqual(task["reviewed_sha"], task["candidate_sha"])
            self.assertEqual(task["ci_status"], ci)

    def test_empty_observation_cannot_resurrect_failed_ci_review(self) -> None:
        state = self.state()
        self.reconcile(state, "")
        task = state["tasks"][0]
        self.assertEqual(task["status"], "in_progress")
        self.assertEqual(task["ci_status"], "failure")

    def test_reviewed_merge_still_rejects_pending_or_stale_ci(self) -> None:
        for ci, previous_sha in (("queued", FROZEN_C073_TASK["candidate_sha"]),
                                 ("running", FROZEN_C073_TASK["candidate_sha"]), ("", "b" * 40)):
            state = self.state()
            task = state["tasks"][0]
            task.update(status="integrating", reviewed_sha=task["candidate_sha"], ci_status="success", ci_sha=previous_sha)
            with self.assertRaisesRegex(SystemExit, "successful CI for the same candidate SHA"):
                self.reconcile(state, ci, MERGE_SHA="c" * 40)
            self.assertEqual(task["status"], "integrating")
            self.assertNotIn("merge_sha", task)

    def test_done_is_unchanged_and_blocked_is_not_resumed_by_positive_ci(self) -> None:
        for status in ("done", "blocked"):
            state = self.state()
            task = state["tasks"][0]
            task.update(status=status, waiting_for="Supervisor")
            before = copy.deepcopy(task)
            self.reconcile(state, "success", MERGE_SHA="c" * 40)
            self.assertEqual(task["status"], status)
            self.assertEqual(task["waiting_for"], "Supervisor")
            self.assertIsNone(self.decision(state))
            if status == "done":
                self.assertEqual(task, before)

    def test_closed_conflict_and_owner_repair_still_need_rehandoff_after_ci_or_merge(self) -> None:
        for invalidation in ("closed", "merge_conflict", "start"):
            for merge in ("", "c" * 40):
                state = self.state()
                task = state["tasks"][0]
                if invalidation == "start":
                    with mock.patch.dict(os.environ, {"AI_NAME": "Claude"}, clear=True):
                        ai_status.command_start(state, [task["id"], "Owner repair"])
                else:
                    self.reconcile(state, invalidation)
                self.reconcile(state, "success", MERGE_SHA=merge)
                self.assertEqual(task["status"], "in_progress")
                self.assertEqual(self.decision(state).target_agent, "Claude")
                self.assertNotIn("reviewed_sha", task)
                self.assertNotIn("merge_sha", task)

    def test_branch_observation_cannot_overwrite_frozen_identity(self) -> None:
        state = self.state()
        with self.assertRaisesRegex(SystemExit, "frozen handoff branch"):
            self.reconcile(state, "success", CANDIDATE_BRANCH="foreign/branch")
        self.assertEqual(state["tasks"][0]["candidate_branch"], FROZEN_C073_TASK["candidate_branch"])

    def test_actual_transaction_recovery_retains_original_reviewer_candidate_fence(self) -> None:
        from control_plane.usecases.task_board_commands import TaskBoardCommandExecutor, TaskBoardCommandRuntime

        state = self.state()
        task = state["tasks"][0]
        # The historical fixture also exists in some full clones, with unrelated
        # authors. Give the real independence check a stable single-author log.
        from control_plane.infra import review_source
        import subprocess
        git = mock.patch.object(review_source, "subprocess", wraps=subprocess).start()
        git.run.return_value = subprocess.CompletedProcess(
            [], 0, stdout=f"{task['candidate_sha']} {'b' * 40}\x1fLLM-Agent: Claude\n\x00"
        )
        with tempfile.TemporaryDirectory() as temp:
            executor = TaskBoardCommandExecutor(TaskBoardCommandRuntime(
                status_file=Path(temp) / "ai-status.json", load_state=lambda: state,
                save_state=lambda _: None, sync_all=lambda _: None, read_only_commands={},
                mutation_commands={"handoff": ai_status.command_handoff, "approve": ai_status.command_approve,
                                   "reconcile-candidate": ai_status.command_reconcile_candidate},
            ))
            owner_env = {"AI_NAME": "Claude", "ORCH_DISPATCH_AGENT": "Claude", "ORCH_DISPATCH_ROLE": "owner",
                         "ORCH_DISPATCH_TASK_ID": task["id"], "ORCH_RUN_ID": "new-owner-handoff",
                         "CANDIDATE_SHA": task["candidate_sha"], "CANDIDATE_BRANCH": task["candidate_branch"]}
            with mock.patch.dict(os.environ, owner_env, clear=True), \
                    mock.patch.object(ai_status, "resolve_full_commit_sha", side_effect=lambda value: value):
                executor.execute("handoff", [task["id"], "Claude2", "Owner exact handoff"])
            generation = task["candidate_generation"]
            for ci in ("failure", "queued", "running", "success"):
                with mock.patch.dict(os.environ, {"AI_NAME": "Supervisor", "CANDIDATE_HEAD_SHA": task["candidate_sha"],
                                                 "CANDIDATE_CI_STATUS": ci}, clear=True):
                    executor.execute("reconcile-candidate", [task["id"]])
            self.assert_review(state)
            reviewer_env = {"AI_NAME": "Claude2", "ORCH_DISPATCH_AGENT": "Claude2", "ORCH_DISPATCH_ROLE": "reviewer",
                            "ORCH_DISPATCH_TASK_ID": task["id"], "ORCH_RUN_ID": "independent-review",
                            "ORCH_DISPATCH_CANDIDATE_SHA": task["candidate_sha"],
                            "ORCH_DISPATCH_CANDIDATE_GENERATION": generation, "REVIEWED_SHA": task["candidate_sha"]}
            for key in ("ORCH_DISPATCH_CANDIDATE_SHA", "ORCH_DISPATCH_CANDIDATE_GENERATION"):
                before = copy.deepcopy(state)
                with mock.patch.dict(os.environ, {**reviewer_env, key: "stale"}, clear=True):
                    with self.assertRaisesRegex(SystemExit, "Review candidate changed"):
                        executor.execute("approve", [task["id"], "Stale request rejected"])
                self.assertEqual(state, before)
            with mock.patch.dict(os.environ, owner_env, clear=True):
                with self.assertRaisesRegex(SystemExit, "Only the reviewer"):
                    executor.execute("approve", [task["id"], "Owner cannot approve"])
            with mock.patch.dict(os.environ, reviewer_env, clear=True), \
                    mock.patch.object(ai_status, "git_commit_exists", return_value=True):
                executor.execute("approve", [task["id"], "Original independent reviewer decision"])
            self.assertEqual(task["status"], "integrating")
            self.assertEqual(task["reviewed_sha"], task["candidate_sha"])
            self.assertEqual(task["candidate_generation"], generation)
            self.assertEqual(task["worker_outcomes"]["independent-review"]["command"], "approve")

    def test_unapproved_merge_never_completes_but_review_ci_merge_acceptance_still_works(self) -> None:
        state = self.state()
        task = state["tasks"][0]
        self.reconcile(state, "success", MERGE_SHA="c" * 40)
        self.assert_review(state)
        with mock.patch.dict(os.environ, {"AI_NAME": "Claude2", "REVIEWED_SHA": task["candidate_sha"]}, clear=True), \
                mock.patch.object(ai_status, "git_commit_exists", return_value=True):
            ai_status.command_approve(state, [task["id"], "Actual independent review test control"])
        self.reconcile(state, "success", MERGE_SHA="c" * 40)
        self.assertEqual(task["status"], "acceptance")
        self.assertNotIn("acceptance_evidence", task)
        evidence = {key: "isolated-test-evidence" for key in task["required_acceptance"]}
        with mock.patch.dict(os.environ, {"AI_NAME": "Claude", "ACCEPTANCE_EVIDENCE_JSON": json.dumps(evidence)}, clear=True), \
                mock.patch.object(ai_status, "merge_reachability", return_value="unknown"):
            ai_status.command_record_acceptance(state, [task["id"], "All isolated acceptance controls"])
        self.assertEqual(task["status"], "done")


class StatusCliBoundaryTest(unittest.TestCase):
    def test_current_work_renders_structured_and_text_activity(self) -> None:
        state = dict(tasks=[], sprint="dev", canonical_files=[], updated_at="now", objective="", agents=[])
        event = dict(ts="t1", agent="Supervisor", task_id="T1", type="tooling_release_requested", sha="a" * 40)
        blank_msg_event = dict(ts="t2", agent="Orchestrator", task_id="T2", type="approved_scope_resumed", message="   ")
        note = dict(ts="t3", agent="Worker", type="note", message="Ready for review")
        minimal = dict(type="custom_structured_event")
        empty = dict(ts="t4", agent="Orchestrator")
        with mock.patch.object(ai_status, "atomic_write_text") as write:
            ai_status.write_current_work(state, [event, blank_msg_event, note, minimal, empty])
        rendered = write.call_args.args[1]
        self.assertIn("- t1 Supervisor: `T1` tooling_release_requested", rendered)
        self.assertIn("- t2 Orchestrator: `T2` approved_scope_resumed", rendered)
        self.assertIn("- t3 Worker: Ready for review", rendered)
        self.assertIn("- - -: custom_structured_event", rendered)
        self.assertNotIn("- t4 Orchestrator:", rendered)
        self.assertNotIn("message", event)

        with mock.patch.object(ai_status, "atomic_write_text") as write_empty:
            ai_status.write_current_work(state, [empty])
        self.assertIn("- No checkpoints yet.", write_empty.call_args.args[1])

    def test_task_board_transactions_commit_with_structured_activity_log(self) -> None:
        structured = {
            "ts": "2026-12-13T23:49:11Z",
            "agent": "Orchestrator",
            "type": "tooling_release_requested",
            "task_id": "ORCH-CI-RETRY-DISPATCH-20261213",
            "sha": "69e3f19cc879da23cba1130dcba466f6df78a262",
        }
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            state = ai_status.default_state()
            state["tasks"] = [
                {
                    "id": "T-REASSIGN",
                    "title": "Reassignable",
                    "phase": "Tooling",
                    "owner": "Codex",
                    "reviewer": "Gemini",
                    "status": "todo",
                    "depends_on": [],
                    "next": "init",
                },
                {
                    "id": "T-BLOCKED",
                    "title": "Blocked",
                    "phase": "Tooling",
                    "owner": "Gemini",
                    "reviewer": "Codex",
                    "status": "blocked",
                    "depends_on": [],
                    "next": "waiting",
                    "waiting_for": "Codex",
                },
            ]
            state["blockers"] = [
                {
                    "task_id": "T-BLOCKED",
                    "owner": "Gemini",
                    "waiting_for": "Codex",
                    "message": "Wait",
                    "status": "open",
                    "created_at": "2026-12-13T23:00:00Z",
                }
            ]
            status_file = root / "ai-status.json"
            log_file = root / "ai-activity-log.jsonl"
            current_work_file = root / "current-work.md"
            status_file.write_text(json.dumps(state), encoding="utf-8")
            log_file.write_text(json.dumps(structured) + "\n", encoding="utf-8")

            with mock.patch.object(ai_status, "ROOT", root), \
                    mock.patch.object(ai_status, "STATUS_FILE", status_file), \
                    mock.patch.object(ai_status, "LOG_FILE", log_file), \
                    mock.patch.object(ai_status, "CURRENT_WORK_FILE", current_work_file), \
                    mock.patch.object(ai_status, "DASHBOARD_DIR", root / "dashboard"), \
                    mock.patch.object(ai_status, "TASK_ARCHIVE_FILE", root / "ai-task-archive.jsonl"), \
                    mock.patch.dict(
                        os.environ,
                        {"AI_NAME": "Supervisor", "ORCH_STATUS_ROOT": str(root), "AI_STATUS_ROOT": str(root)},
                        clear=True,
                    ):
                ai_status.execute_command("reassign", ["T-REASSIGN", "Gemini", "Codex", "Reassigned to available lane"])
                ai_status.execute_command("resume-blocked", ["T-BLOCKED", "in_progress", "Blocker cleared"])

            committed = json.loads(status_file.read_text(encoding="utf-8"))
            tasks = {task["id"]: task for task in committed["tasks"]}
            self.assertEqual(tasks["T-REASSIGN"]["owner"], "Gemini")
            self.assertEqual(tasks["T-REASSIGN"]["reviewer"], "Codex")
            self.assertEqual(tasks["T-BLOCKED"]["status"], "in_progress")
            self.assertEqual(committed["blockers"][0]["status"], "resolved")

            rendered = current_work_file.read_text(encoding="utf-8")
            self.assertIn("- 2026-12-13T23:49:11Z Orchestrator: `ORCH-CI-RETRY-DISPATCH-20261213` tooling_release_requested", rendered)
            self.assertIn("`T-REASSIGN` Reassigned to available lane", rendered)
            self.assertIn("`T-BLOCKED` Blocker cleared", rendered)

            log_lines = log_file.read_text(encoding="utf-8").splitlines()
            first_entry = json.loads(log_lines[0])
            self.assertEqual(first_entry, structured)
            self.assertNotIn("message", first_entry)

    def test_release_wrapper_does_not_delegate_to_status_root_code(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            status_root = Path(temp)
            status_root.joinpath("ai-status.json").write_text(
                '{"tasks": [], "blockers": [], "handoffs": []}', encoding="utf-8"
            )
            stale_script = (
                status_root
                / "tools"
                / "development-orchestrator"
                / "bin"
                / "ai_status.py"
            )
            stale_script.parent.mkdir(parents=True)
            stale_script.write_text("raise SystemExit(47)\n", encoding="utf-8")
            env = os.environ.copy()
            env.pop("ORCH_STATUS_ROOT", None)
            env["AI_STATUS_ROOT"] = str(status_root)

            result = subprocess.run(
                [
                    "bash",
                    str(
                        ROOT
                        / "tools"
                        / "development-orchestrator"
                        / "bin"
                        / "ai-status.sh"
                    ),
                    "list",
                ],
                cwd=status_root,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("(no matches)", result.stdout)

    def test_dashboard_projection_targets_status_root(self) -> None:
        self.assertEqual(
            ai_status.DASHBOARD_DIR,
            ai_status.ROOT / "tools" / "development-orchestrator" / "dashboard",
        )


class CandidateLifecycleTest(unittest.TestCase):
    def state(self, *, required_acceptance: list[str] | None = None, task_class: str | None = None) -> dict:
        task = {
            "id": "TASK-001",
            "owner": "Codex",
            "reviewer": "Claude",
            "status": "in_progress",
            "next": "Implementing",
        }
        if required_acceptance:
            task["required_acceptance"] = required_acceptance
        if task_class:
            task["task_class"] = task_class
        return {"tasks": [task], "blockers": [], "handoffs": []}

    def task(self, state: dict) -> dict:
        return state["tasks"][0]

    @mock.patch.object(ai_status, "append_log")
    @mock.patch.object(ai_status, "resolve_full_commit_sha", side_effect=lambda value: value)
    def test_canonical_handoff_locks_sha_and_branch(self, _exists: mock.Mock, _log: mock.Mock) -> None:
        state = self.state()
        env = {
            "AI_NAME": "Codex",
            "CANDIDATE_SHA": "abc123",
            "CANDIDATE_BRANCH": "codex/task-001",
            "PR_URL": "https://github.com/example/repo/pull/42",
        }
        with mock.patch.dict(os.environ, env, clear=True):
            ai_status.command_handoff(state, ["TASK-001", "Claude", "Ready for review"])

        task = self.task(state)
        self.assertEqual(task["status"], "review")
        self.assertEqual(task["candidate_sha"], "abc123")
        self.assertEqual(task["candidate_branch"], "codex/task-001")
        self.assertEqual(task["pr_url"], "https://github.com/example/repo/pull/42")
        self.assertEqual(state["handoffs"][0]["to"], "Claude")

    @mock.patch.object(ai_status, "append_log")
    def test_assign_refreshes_explicit_materialized_fields(self, _log: mock.Mock) -> None:
        state = self.state()
        state["agents"] = []
        task = self.task(state)
        task.update(
            {
                "depends_on": ["LEGACY-PREDEPLOY"],
                "artifacts": ["scripts/"],
                "acceptance": ["Legacy ancestry requirement"],
            }
        )
        env = {
            "AI_NAME": "Supervisor",
            "TASK_DEPENDS_ON": "UIX-001,DRV-001",
            "TASK_ARTIFACTS": "operations/verification/,tests/e2e/",
            "TASK_ACCEPTANCE": "Reviewed content is traceable through PR and CI",
        }

        with mock.patch.dict(os.environ, env, clear=True):
            ai_status.command_assign(state, ["TASK-001", "Codex", "Claude", "Refreshed task"])

        self.assertEqual(task["depends_on"], ["UIX-001", "DRV-001"])
        self.assertEqual(task["artifacts"], ["operations/verification/", "tests/e2e/"])
        self.assertEqual(task["acceptance"], ["Reviewed content is traceable through PR and CI"])
        self.assertEqual(task["status"], "in_progress")

    FULL_SHA = "e343eb5824f657352fd51c2b4983032141f0a8ce"

    @mock.patch.object(ai_status, "append_log")
    def test_handoff_expands_an_abbreviated_candidate_sha(self, _log: mock.Mock) -> None:
        """The 2026-09-16 defect, at the point the short SHA entered the board.

        `git rev-parse --verify` accepts abbreviations, so a 9-character SHA
        passed validation and was stored verbatim. GitHub reports the full 40
        characters and every gate downstream compares exactly, so the task's
        own pull request stopped matching its candidate: reconciliation and
        auto-merge both skipped it and it sat in `integrating` with a blank
        `ci_status` while its CI had already run.
        """
        state = self.state()
        env = {
            "AI_NAME": "Codex",
            "CANDIDATE_SHA": self.FULL_SHA[:9],
            "CANDIDATE_BRANCH": "codex/task-001",
        }
        with (
            mock.patch.object(ai_status, "resolve_full_commit_sha", return_value=self.FULL_SHA),
            mock.patch.dict(os.environ, env, clear=True),
        ):
            ai_status.command_handoff(state, ["TASK-001", "Claude", "Ready for review"])

        self.assertEqual(self.task(state)["candidate_sha"], self.FULL_SHA)

    @mock.patch.object(ai_status, "append_log")
    def test_approve_accepts_an_abbreviation_of_the_same_commit(self, _log: mock.Mock) -> None:
        """A reviewer naming the candidate in short form is naming the same
        commit. What gets recorded stays byte-identical to candidate_sha,
        because the later gates compare the two with exact equality."""
        state = self.state()
        task = self.task(state)
        task.update({
            "status": "review",
            "candidate_sha": self.FULL_SHA,
            "candidate_branch": "codex/task-001",
        })
        env = {"AI_NAME": "Claude", "REVIEWED_SHA": self.FULL_SHA[:9]}
        with (
            mock.patch.object(ai_status, "resolve_full_commit_sha", return_value=self.FULL_SHA),
            mock.patch.dict(os.environ, env, clear=True),
        ):
            ai_status.command_approve(state, ["TASK-001", "Looks right"])

        self.assertEqual(task["reviewed_sha"], self.FULL_SHA)

    @mock.patch.object(ai_status, "append_log")
    def test_approve_still_rejects_a_different_commit(self, _log: mock.Mock) -> None:
        state = self.state()
        task = self.task(state)
        task.update({
            "status": "review",
            "candidate_sha": self.FULL_SHA,
            "candidate_branch": "codex/task-001",
        })
        env = {"AI_NAME": "Claude", "REVIEWED_SHA": "0" * 40}
        with (
            mock.patch.object(ai_status, "resolve_full_commit_sha", side_effect=lambda value: value),
            mock.patch.dict(os.environ, env, clear=True),
        ):
            with self.assertRaisesRegex(SystemExit, "REVIEWED_SHA"):
                ai_status.command_approve(state, ["TASK-001", "Looks right"])

    def test_commit_sha_differs_refuses_to_decide_on_an_abbreviation(self) -> None:
        """A True here invalidates a completed review and clears its evidence.
        An abbreviation, or a commit this clone has not fetched, must never be
        what destroys an approval."""
        short = self.FULL_SHA[:9]
        with mock.patch.object(ai_status, "resolve_full_commit_sha", return_value=None):
            self.assertFalse(ai_status.commit_sha_differs(short, self.FULL_SHA))
            self.assertFalse(ai_status.commit_sha_differs(self.FULL_SHA, short))
            self.assertTrue(ai_status.commit_sha_differs(self.FULL_SHA, "b" * 40))
        self.assertFalse(ai_status.commit_sha_differs("", self.FULL_SHA))
        self.assertFalse(ai_status.commit_sha_differs(self.FULL_SHA, self.FULL_SHA))

    @mock.patch.object(ai_status, "append_log")
    def test_normalize_candidate_shas_expands_only_what_resolves(self, _log: mock.Mock) -> None:
        state = {
            "tasks": [
                {"id": "SHORT-1", "candidate_sha": self.FULL_SHA[:9], "reviewed_sha": self.FULL_SHA[:9]},
                {"id": "FULL-1", "candidate_sha": self.FULL_SHA},
                {"id": "NA-1", "candidate_sha": "not_applicable"},
                {"id": "GONE-1", "candidate_sha": "deadbee"},
            ],
            "blockers": [],
            "handoffs": [],
        }

        def resolve(value: str):
            return self.FULL_SHA if self.FULL_SHA.startswith(str(value)) else None

        with (
            mock.patch.object(ai_status, "resolve_full_commit_sha", side_effect=resolve),
            mock.patch.dict(os.environ, {"AI_NAME": "Supervisor"}, clear=True),
        ):
            ai_status.command_normalize_candidate_shas(state, [])

        by_id = {t["id"]: t for t in state["tasks"]}
        # The abbreviation expands, and two fields that were equal stay equal.
        self.assertEqual(by_id["SHORT-1"]["candidate_sha"], self.FULL_SHA)
        self.assertEqual(by_id["SHORT-1"]["reviewed_sha"], self.FULL_SHA)
        self.assertEqual(by_id["FULL-1"]["candidate_sha"], self.FULL_SHA)
        self.assertEqual(by_id["NA-1"]["candidate_sha"], "not_applicable")
        # Unresolvable in this clone: left exactly as found rather than guessed.
        self.assertEqual(by_id["GONE-1"]["candidate_sha"], "deadbee")

    @mock.patch.object(ai_status, "append_log")
    @mock.patch.object(ai_status, "resolve_full_commit_sha", side_effect=lambda value: value)
    def test_handoff_rejects_canonical_work_without_candidate_evidence(self, _exists: mock.Mock, _log: mock.Mock) -> None:
        with mock.patch.dict(os.environ, {"AI_NAME": "Codex"}, clear=True):
            with self.assertRaisesRegex(SystemExit, "CANDIDATE_SHA"):
                ai_status.command_handoff(self.state(), ["TASK-001", "Claude", "Ready"])

    @mock.patch.object(ai_status, "append_log")
    @mock.patch.object(ai_status, "resolve_full_commit_sha", side_effect=lambda value: value)
    def test_reviewer_approval_requires_same_sha(self, _exists: mock.Mock, _log: mock.Mock) -> None:
        state = self.state()
        task = self.task(state)
        task.update({"status": "review", "candidate_sha": "abc123", "candidate_branch": "codex/task-001"})
        with mock.patch.dict(os.environ, {"AI_NAME": "Claude", "REVIEWED_SHA": "different"}, clear=True):
            with self.assertRaisesRegex(SystemExit, "exactly match"):
                ai_status.command_approve(state, ["TASK-001", "No"])

        with mock.patch.dict(os.environ, {"AI_NAME": "Claude", "REVIEWED_SHA": "abc123"}, clear=True):
            ai_status.command_approve(state, ["TASK-001", "Approved"])
        self.assertEqual(task["status"], "integrating")
        self.assertEqual(task["reviewed_sha"], "abc123")

    @mock.patch.object(ai_status, "append_log")
    @mock.patch.object(ai_status, "resolve_full_commit_sha", side_effect=lambda value: value)
    def test_merged_candidate_without_review_returns_to_existing_review_flow(self, _exists: mock.Mock, _log: mock.Mock) -> None:
        state = self.state()
        task = self.task(state)
        task.update(status="integrating", candidate_sha="abc123", candidate_branch="codex/task-001")
        observation = {"AI_NAME": "Supervisor", "CANDIDATE_HEAD_SHA": "abc123",
                       "CANDIDATE_CI_STATUS": "success", "MERGE_SHA": "merge456"}
        with mock.patch.dict(os.environ, observation, clear=True):
            ai_status.command_reconcile_candidate(state, ["TASK-001"])
        self.assertEqual(task["status"], "review")
        self.assertEqual(task["candidate_sha"], "abc123")
        self.assertNotIn("reviewed_sha", task)
        self.assertNotIn("merge_sha", task)
        with mock.patch.dict(os.environ, {"AI_NAME": "Claude", "REVIEWED_SHA": "abc123"}, clear=True):
            ai_status.command_approve(state, ["TASK-001", "Independent review completed"])
        with mock.patch.dict(os.environ, observation, clear=True):
            ai_status.command_reconcile_candidate(state, ["TASK-001"])
        self.assertEqual(task["status"], "done")
        self.assertEqual(task["reviewed_sha"], "abc123")
        self.assertEqual(task["merge_sha"], "merge456")

    @mock.patch.object(ai_status, "append_log")
    def test_changed_head_invalidates_review_and_ci_evidence(self, _log: mock.Mock) -> None:
        state = self.state()
        task = self.task(state)
        task.update(
            {
                "status": "integrating",
                "candidate_sha": "abc123",
                "candidate_branch": "codex/task-001",
                "reviewed_sha": "abc123",
                "ci_sha": "abc123",
                "ci_status": "success",
                "pr_url": "https://example.test/pr/1",
            }
        )
        with mock.patch.dict(os.environ, {"AI_NAME": "Supervisor", "CANDIDATE_HEAD_SHA": "def456"}, clear=True):
            ai_status.command_reconcile_candidate(state, ["TASK-001"])

        self.assertEqual(task["status"], "in_progress")
        self.assertNotIn("candidate_sha", task)
        self.assertNotIn("reviewed_sha", task)
        self.assertNotIn("ci_sha", task)

    @mock.patch.object(ai_status, "append_log")
    def test_merge_waits_for_required_acceptance_before_done(self, _log: mock.Mock) -> None:
        state = self.state(required_acceptance=["staging_signoff"])
        task = self.task(state)
        task.update(
            {
                "status": "integrating",
                "candidate_sha": "abc123",
                "candidate_branch": "codex/task-001",
                "reviewed_sha": "abc123",
            }
        )
        env = {
            "AI_NAME": "Supervisor",
            "CANDIDATE_HEAD_SHA": "abc123",
            "CANDIDATE_CI_STATUS": "success",
            "MERGE_SHA": "fedcba",
        }
        with mock.patch.dict(os.environ, env, clear=True):
            ai_status.command_reconcile_candidate(state, ["TASK-001", "Merged"])
        self.assertEqual(task["status"], "acceptance")

        with mock.patch.dict(
            os.environ,
            {"AI_NAME": "Codex", "ACCEPTANCE_EVIDENCE_JSON": '{"staging_signoff":"run-42"}'},
            clear=True,
        ):
            ai_status.command_record_acceptance(state, ["TASK-001", "Staging accepted"])
        self.assertEqual(task["status"], "done")
        self.assertEqual(task["acceptance_evidence"]["staging_signoff"], "run-42")

    def test_release_task_requires_same_sha_acceptance_contract(self) -> None:
        with self.assertRaisesRegex(SystemExit, "same-SHA acceptance evidence"):
            ai_status.validate_task_spec(
                {
                    "id": "REL-001",
                    "task_class": "release",
                    "required_acceptance": ["dev_deploy_run_url"],
                }
            )

    def test_acceptance_sha_must_match_merge_sha(self) -> None:
        task = self.task(self.state())
        task["merge_sha"] = "merge-123"
        with self.assertRaisesRegex(SystemExit, "exactly match merge SHA"):
            ai_status.validate_acceptance_evidence(task, {"dev_deploy_sha": "candidate-123"})
        ai_status.validate_acceptance_evidence(
            task,
            {"dev_deploy_sha": "merge-123", "operational_acceptance_sha": "merge-123"},
        )
        task["acceptance_evidence"] = {"dev_deploy_sha": "candidate-123"}
        with self.assertRaisesRegex(SystemExit, "exactly match merge SHA"):
            ai_status.validate_acceptance_evidence(
                task,
                {"operational_acceptance_sha": "merge-123"},
            )

    def test_documentation_task_cannot_bypass_candidate_lifecycle(self) -> None:
        with self.assertRaisesRegex(SystemExit, "cannot set mutates_canonical=false"):
            ai_status.validate_task_spec(
                {
                    "id": "DOC-001",
                    "task_class": "documentation",
                    "mutates_canonical": False,
                }
            )

    @mock.patch.object(ai_status, "append_log")
    def test_unblock_merge_resumes_parent_without_supervisor_handoff(self, _log: mock.Mock) -> None:
        state = self.state(task_class="unblock")
        helper = self.task(state)
        helper.update(
            {
                "helper_parent": "PARENT-001",
                "status": "integrating",
                "candidate_sha": "abc123",
                "candidate_branch": "codex/task-001",
                "reviewed_sha": "abc123",
            }
        )
        state["tasks"].append(
            {
                "id": "PARENT-001",
                "owner": "Gemini",
                "reviewer": "Claude",
                "status": "blocked",
                "waiting_for": "Codex",
                "next": "Waiting for repair",
            }
        )
        state["blockers"].append(
            {
                "task_id": "PARENT-001",
                "owner": "Gemini",
                "waiting_for": "Codex",
                "status": "open",
            }
        )
        env = {
            "AI_NAME": "Supervisor",
            "CANDIDATE_HEAD_SHA": "abc123",
            "CANDIDATE_CI_STATUS": "success",
            "MERGE_SHA": "fedcba",
        }

        with mock.patch.dict(os.environ, env, clear=True):
            ai_status.command_reconcile_candidate(state, ["TASK-001", "Repair merged"])
        ai_status.validate_state(state)

        parent = state["tasks"][1]
        self.assertEqual(helper["status"], "done")
        self.assertEqual(parent["status"], "todo")
        self.assertEqual(state["handoffs"][0]["from"], "Codex")
        self.assertEqual(state["handoffs"][0]["to"], "Gemini")

    @mock.patch.object(ai_status, "append_log")
    def test_late_unblock_merge_preserves_progressed_or_externally_gated_parent(self, _log: mock.Mock) -> None:
        parent_states = ["backlog", "todo", "in_progress", "review", "integrating", "acceptance", "done"]
        cases = [(value, False) for value in parent_states] + [("blocked", True)]
        for parent_status, external_gate in cases:
            with self.subTest(parent_status=parent_status, external_gate=external_gate):
                state = self.state(task_class="unblock")
                helper = self.task(state)
                helper.update(helper_parent="PARENT-001", status="integrating", candidate_sha="abc123",
                              candidate_branch="codex/task-001", reviewed_sha="abc123")
                parent = {"id": "PARENT-001", "owner": "Gemini", "reviewer": "Claude", "status": parent_status,
                          "external_gate": external_gate, "next": "Current parent disposition", "last_update": "2026-09-11T03:58:00Z",
                          "acceptance_evidence": {"operational": "existing independently reviewed evidence"}}
                state["tasks"].append(parent)
                before = copy.deepcopy(parent)
                env = {"AI_NAME": "Supervisor", "CANDIDATE_HEAD_SHA": "abc123", "CANDIDATE_CI_STATUS": "success", "MERGE_SHA": "fedcba"}
                with mock.patch.dict(os.environ, env, clear=True):
                    ai_status.command_reconcile_candidate(state, ["TASK-001", "Historical helper merged"])
                self.assertEqual(helper["status"], "done")
                self.assertEqual(parent, before)
                self.assertEqual(state["handoffs"], [])
                self.assertEqual(state["blockers"], [])

    @mock.patch.object(ai_status, "append_log")
    def test_started_owner_stays_ineligible_for_review_before_any_receipt(self, _log: mock.Mock) -> None:
        from control_plane.domain.dispatch_policy import ReadyDispatchPolicy, resolve_dispatch_target
        from control_plane.domain.task_records import task_is_dispatch_eligible_for_agent

        sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip()
        cases = [("start", "todo"), ("progress", "backlog"), ("progress", "todo"), ("progress", "in_progress")]
        for first_command, initial_status in cases:
            with self.subTest(first_command=first_command, initial_status=initial_status), tempfile.TemporaryDirectory() as tmp:
                state = self.state()
                state["agents"] = []
                task_id = self.task(state)["id"]
                self.task(state).update(status=initial_status, eligible_agents={
                    "owner": ["Codex", "Gemini"], "reviewer": ["Claude", "Codex"],
                })

                def run(command, actor, *args, **env):
                    with mock.patch.dict(os.environ, {"AI_NAME": actor, **env}, clear=True):
                        ai_status.execute_command(command, [task_id, *args])

                with mock.patch.multiple(ai_status, STATUS_FILE=Path(tmp) / "ai-status.json",
                                         load_state=lambda: copy.deepcopy(state),
                                         save_state=state.update, sync_all=state.update):
                    run(first_command, "Codex", "Begin implementation")
                    task = self.task(state)
                    self.assertEqual(task["status"], "in_progress")
                    self.assertFalse(task.get("worker_outcomes"))
                    self.assertFalse(task.get("candidate_sha"))

                    run("reassign", "Supervisor", "Gemini", "Claude", "Owner quota exhausted",
                        TASK_REASSIGN_REOPEN="1")
                    run("handoff", "Gemini", "Claude", "Finished repair",
                        CANDIDATE_SHA=sha, CANDIDATE_BRANCH="gemini/repair")
                    task = self.task(state)
                    before = copy.deepcopy(state)
                    with self.assertRaisesRegex(SystemExit, "implementation owner"):
                        run("reassign", "Supervisor", "Gemini", "Codex", "Reviewer quota exhausted")
                    with self.assertRaisesRegex(SystemExit, "implementation owner"):
                        run("assign", "Supervisor", "Gemini", "Codex")
                    with self.assertRaisesRegex(SystemExit, "Only the reviewer"):
                        run("approve", "Codex", "Former owner review", REVIEWED_SHA=sha)
                    self.assertEqual(state, before)
                    self.assertEqual(task["previous_owners"], ["Codex", "Gemini"])
                    self.assertFalse(task_is_dispatch_eligible_for_agent(task, "Codex", "reviewer"))
                    target = resolve_dispatch_target(task, {task_id: task}, ReadyDispatchPolicy())
                    self.assertIsNotNone(target)
                    self.assertEqual((target.target_agent, target.reason.value), ("Claude", "review_ready_dispatch"))

                    run("approve", "Claude", "Independent review", REVIEWED_SHA=sha)
                    self.assertEqual((self.task(state)["status"], self.task(state)["reviewed_sha"]), ("integrating", sha))

    @mock.patch.object(ai_status, "append_log")
    def test_progress_records_wait_before_an_intervening_scope_change(self, _log: mock.Mock) -> None:
        from control_plane.usecases.task_board_commands import TaskBoardCommandExecutor
        from control_plane.runtime import supervisor_runtime as supervisor

        state = self.state()
        task = self.task(state)
        task["write_scopes"] = ["one"]
        upstream = {"id": "NAV", "status": "review"}
        task["depends_on"] = ["NAV"]
        state["tasks"].append(upstream)
        args = [task["id"], "Waiting on a scope grant"]
        env = {"AI_NAME": "Codex", "ORCH_RUN_ID": "attempt", "ORCH_DISPATCH_ROLE": "owner",
               "ORCH_DISPATCH_AGENT": "Codex", "ORCH_DISPATCH_TASK_ID": task["id"]}
        with mock.patch.dict(os.environ, env, clear=True):
            ai_status.command_progress(state, args)
            TaskBoardCommandExecutor._record_worker_outcome(state, "progress", args)
        receipt = task["worker_outcomes"]["attempt"]
        task["write_scopes"].append("two")
        worker = {"task_id": task["id"], "agent_id": "codex", "run_id": "attempt"}
        tasks = {task["id"]: task, "NAV": upstream}
        self.assertTrue(supervisor.consume_progress_outcome(
            {}, worker, receipt, state={}, task=task, task_map=tasks,
        ))
        self.assertFalse(supervisor.redispatch_is_deferred(
            {"attempt": worker}, task["id"], "Codex", task=task, tasks_by_id=tasks,
        ))
        task["write_scopes"].pop()
        self.assertTrue(supervisor.redispatch_is_deferred(
            {"attempt": worker}, task["id"], "Codex", task=task, tasks_by_id=tasks,
        ))

        upstream["status"] = "done"
        self.assertFalse(supervisor.redispatch_is_deferred(
            {"attempt": worker}, task["id"], "Codex", task=task, tasks_by_id=tasks,
        ))

    @mock.patch.object(ai_status, "append_log")
    def test_supervisor_reassigns_through_candidate_writer(self, _log: mock.Mock) -> None:
        state = self.state()
        task = self.task(state)
        task.update(
            {
                "candidate_sha": "abc123",
                "candidate_branch": "codex/task-001",
                "reviewed_sha": "abc123",
            }
        )
        state["handoffs"] = [{"task_id": "TASK-001", "to": "Codex", "status": "pending"}]
        env = {
            "AI_NAME": "Supervisor",
            "TASK_EXPECTED_OWNER": "Codex",
            "TASK_EXPECTED_REVIEWER": "Claude",
            "TASK_REASSIGN_REOPEN": "1",
            "TASK_HANDOFF_FROM": "Codex",
            "TASK_HANDOFF_TO": "Gemini",
            "TASK_EVIDENCE_REF": "support/reassign/TASK-001.json",
        }
        with mock.patch.dict(os.environ, env, clear=True):
            ai_status.command_reassign(
                state,
                ["TASK-001", "Gemini", "Claude", "Move to the healthy lane"],
            )

        self.assertEqual(task["owner"], "Gemini")
        self.assertEqual(task["status"], "todo")
        self.assertNotIn("candidate_sha", task)
        self.assertEqual(task["evidence_refs"], ["support/reassign/TASK-001.json"])
        self.assertEqual(state["handoffs"][0]["status"], "done")
        self.assertEqual(state["handoffs"][1]["to"], "Gemini")

        with mock.patch.dict(
            os.environ,
            {
                "AI_NAME": "Supervisor",
                "TASK_EXPECTED_OWNER": "Gemini",
                "TASK_EXPECTED_REVIEWER": "Claude",
            },
            clear=True,
        ):
            ai_status.command_reassign(
                state,
                ["TASK-001", "Gemini", "Claude2", "Switch reviewer after owner move"],
            )
        self.assertEqual(task["owner"], "Gemini")
        self.assertEqual(task["reviewer"], "Claude2")

    @mock.patch.object(ai_status, "append_log")
    def test_supervisor_can_reassign_backlog_owner_and_reviewer_together(self, _log: mock.Mock) -> None:
        state = self.state()
        task = self.task(state)
        task["status"] = "backlog"
        env = {"AI_NAME": "Supervisor", "TASK_EXPECTED_OWNER": "Codex", "TASK_EXPECTED_REVIEWER": "Claude"}
        with mock.patch.dict(os.environ, env, clear=True):
            ai_status.command_reassign(state, ["TASK-001", "Gemini", "Gemini2", "Claim from paused lanes"])
        self.assertEqual((task["owner"], task["reviewer"], task["status"]), ("Gemini", "Gemini2", "backlog"))
        self.assertNotIn("reviewed_sha", task)

    @mock.patch.object(ai_status, "append_log")
    def test_unstarted_owner_can_swap_roles_with_reviewer(self, _log: mock.Mock) -> None:
        state = self.state()
        task = self.task(state)
        task.update(status="todo", eligible_agents={
            "owner": ["Codex", "Claude"], "reviewer": ["Codex", "Claude"],
        })
        with mock.patch.dict(os.environ, {"AI_NAME": "Supervisor", "TASK_REASSIGN_REOPEN": "1"}, clear=True):
            ai_status.command_reassign(state, [task["id"], "Claude", "Codex", "Swap before implementation"])
        self.assertEqual((task["owner"], task["reviewer"], task["status"]), ("Claude", "Codex", "todo"))
        self.assertNotIn("previous_owners", task)

    @mock.patch.object(ai_status, "append_log")
    def test_supervisor_resume_resolves_blocker_in_same_transaction(self, _log: mock.Mock) -> None:
        state = self.state()
        task = self.task(state)
        task.update({"status": "blocked", "waiting_for": "Claude"})
        state["blockers"] = [{"task_id": "TASK-001", "status": "open"}]
        with mock.patch.dict(os.environ, {"AI_NAME": "Supervisor"}, clear=True):
            ai_status.command_resume_blocked(state, ["TASK-001", "todo", "Unblock evidence is complete"])

        self.assertEqual(task["status"], "todo")
        self.assertNotIn("waiting_for", task)
        self.assertEqual(state["blockers"][0]["status"], "resolved")

    @mock.patch.object(ai_status, "append_log")
    def test_acceptance_progress_preserves_candidate_and_pending_gates(self, _log: mock.Mock) -> None:
        for status in ("acceptance", "done"):
            with self.subTest(status=status):
                state = self.state()
                task = self.task(state)
                task.update(status=status, candidate_sha="abc123", candidate_branch="codex/task-001",
                            reviewed_sha="abc123", ci_sha="abc123", ci_status="success",
                            ci_run_url="https://ci.example/1", pr_url="https://pr.example/1", merge_sha="def456",
                            required_acceptance=["live_probe", "another_gate"], acceptance_evidence={"another_gate": "verified"})
                if status == "done":
                    task["acceptance_evidence"]["live_probe"] = "verified"
                state["handoffs"] = [{"task_id": task["id"], "to": "Codex", "status": "pending"}]
                state["blockers"] = [{"task_id": task["id"], "status": "open", "message": "Live probe pending"}]
                before = copy.deepcopy(state)
                with mock.patch.dict(os.environ, {"AI_NAME": "Codex"}, clear=True):
                    ai_status.command_progress(state, [task["id"], "Read-only verification in progress"])
                self.assertEqual(task["next"], "Read-only verification in progress")
                self.assertNotIn("previous_owners", task)
                for key in before["tasks"][0]:
                    if key not in {"next", "last_update"}:
                        self.assertEqual(task[key], before["tasks"][0][key], key)
                self.assertEqual(state["handoffs"], before["handoffs"])
                self.assertEqual(state["blockers"], before["blockers"])

    @mock.patch.object(ai_status, "append_log")
    def test_start_cannot_reopen_acceptance_or_completed_tasks(self, log: mock.Mock) -> None:
        for status in ("acceptance", "done"):
            with self.subTest(status=status):
                state = self.state()
                task = self.task(state)
                task.update(status=status, candidate_sha="abc123", reviewed_sha="abc123", merge_sha="def456")
                before = copy.deepcopy(state)
                with mock.patch.dict(os.environ, {"AI_NAME": "Codex"}, clear=True):
                    with self.assertRaisesRegex(SystemExit, "explicit reviewer reopen"):
                        ai_status.command_start(state, [task["id"], "Start stale owner dispatch"])
                self.assertEqual(state, before)
        log.assert_not_called()

    @mock.patch.object(ai_status, "append_log")
    def test_owner_cannot_reopen_acceptance_or_done_without_reviewer(self, log: mock.Mock) -> None:
        for status in ("acceptance", "done"):
            with self.subTest(status=status):
                state = self.state(required_acceptance=["live_probe"])
                task = self.task(state)
                task.update(status=status, candidate_sha="abc123", reviewed_sha="abc123",
                            ci_sha="abc123", ci_status="success", merge_sha="def456",
                            acceptance_evidence={"live_probe": "verified"}, waiting_for="Claude")
                state["blockers"] = [{"task_id": task["id"], "status": "open"}]
                state["handoffs"] = [{"task_id": task["id"], "status": "pending"}]
                before = copy.deepcopy(state)
                with mock.patch.dict(os.environ, {"AI_NAME": "Codex"}, clear=True):
                    with self.assertRaisesRegex(SystemExit, "Only the reviewer"):
                        ai_status.command_reopen(state, [task["id"], "Restart implementation"])
                self.assertEqual(state, before)
        log.assert_not_called()

    @mock.patch.object(ai_status, "append_log")
    def test_reviewer_can_reopen_acceptance_and_done(self, log: mock.Mock) -> None:
        for status in ("acceptance", "done"):
            with self.subTest(status=status):
                state = self.state()
                task = self.task(state)
                task.update(
                    status=status,
                    candidate_sha="abc123",
                    reviewed_sha="abc123",
                    ci_sha="abc123",
                    ci_status="success",
                    merge_sha="def456",
                    acceptance_evidence={"live_probe": "verified"},
                )
                with mock.patch.dict(os.environ, {"AI_NAME": "Claude"}, clear=True):
                    ai_status.command_reopen(state, [task["id"], "Code correction required"])
                self.assertEqual(task["status"], "in_progress")
                for key in (
                    "candidate_sha",
                    "reviewed_sha",
                    "ci_sha",
                    "ci_status",
                    "merge_sha",
                    "acceptance_evidence",
                ):
                    self.assertNotIn(key, task)
                self.assertEqual(state["handoffs"][-1]["to"], "Codex")
                self.assertEqual(state["handoffs"][-1]["status"], "pending")
                self.assertEqual(log.call_args.args[0]["type"], "reopen")

    @mock.patch.object(ai_status, "append_log")
    @mock.patch.object(ai_status, "resolve_full_commit_sha", side_effect=lambda value: value)
    def test_reopen_clears_acceptance_evidence_and_new_candidate_waits_for_fresh_evidence(
        self, _exists: mock.Mock, _log: mock.Mock
    ) -> None:
        next_sha = "2" * 40
        for initial_status in ("acceptance", "done"):
            with self.subTest(initial_status=initial_status):
                state = self.state(required_acceptance=["staging_signoff"])
                task = self.task(state)
                task.update(
                    {
                        "status": initial_status,
                        "candidate_sha": "cand-111",
                        "candidate_branch": "codex/task-001",
                        "reviewed_sha": "cand-111",
                        "ci_sha": "cand-111",
                        "ci_status": "success",
                        "ci_run_url": "https://ci.example/1",
                        "pr_url": "https://github.com/example/repo/pull/1",
                        "merge_sha": "merge-111",
                        "acceptance_evidence": {"staging_signoff": "run-42"},
                    }
                )

                with mock.patch.dict(os.environ, {"AI_NAME": "Claude"}, clear=True):
                    ai_status.command_reopen(state, [task["id"], "Code correction required"])
                self.assertEqual(task["status"], "in_progress")
                self.assertNotIn("acceptance_evidence", task)
                self.assertNotIn("candidate_sha", task)
                self.assertNotIn("merge_sha", task)

                with mock.patch.dict(
                    os.environ,
                    {
                        "AI_NAME": "Codex",
                        "CANDIDATE_SHA": next_sha,
                        "CANDIDATE_BRANCH": "codex/task-001",
                        "PR_URL": "https://github.com/example/repo/pull/2",
                    },
                    clear=True,
                ):
                    ai_status.command_handoff(state, [task["id"], "Claude", "New candidate"])
                self.assertEqual(task["status"], "review")
                self.assertEqual(task["candidate_sha"], next_sha)

                with mock.patch.dict(
                    os.environ,
                    {"AI_NAME": "Claude", "REVIEWED_SHA": next_sha},
                    clear=True,
                ):
                    ai_status.command_approve(state, [task["id"], "LGTM"])
                self.assertEqual(task["status"], "integrating")
                self.assertEqual(task["reviewed_sha"], next_sha)

                env_reconcile = {
                    "AI_NAME": "Supervisor",
                    "CANDIDATE_HEAD_SHA": next_sha,
                    "CANDIDATE_CI_STATUS": "success",
                    "MERGE_SHA": "merge-222",
                }
                with mock.patch.dict(os.environ, env_reconcile, clear=True):
                    ai_status.command_reconcile_candidate(state, [task["id"], "Merged new candidate"])

                self.assertEqual(task["status"], "acceptance")
                self.assertNotIn("acceptance_evidence", task)

                with mock.patch.dict(
                    os.environ,
                    {"AI_NAME": "Codex", "ACCEPTANCE_EVIDENCE_JSON": '{"staging_signoff":"run-43"}'},
                    clear=True,
                ):
                    ai_status.command_record_acceptance(state, [task["id"], "Fresh staging accepted"])
                self.assertEqual(task["status"], "done")
                self.assertEqual(task["acceptance_evidence"]["staging_signoff"], "run-43")

    @mock.patch.object(ai_status, "append_log")
    def test_owner_reopen_other_states_is_unchanged(self, _log: mock.Mock) -> None:
        for status in ("backlog", "todo", "in_progress", "review", "integrating", "blocked"):
            with self.subTest(status=status):
                state = self.state()
                task = self.task(state)
                task.update(status=status, candidate_sha="abc123", reviewed_sha="abc123")
                with mock.patch.dict(os.environ, {"AI_NAME": "Codex"}, clear=True):
                    ai_status.command_reopen(state, [task["id"], "Revise implementation"])
                self.assertEqual(task["status"], "in_progress")
                self.assertNotIn("candidate_sha", task)
                self.assertNotIn("reviewed_sha", task)

    @mock.patch.object(ai_status, "append_log")
    def test_helper_backed_resume_rejects_new_blocker_without_mutation(self, _log: mock.Mock) -> None:
        state = self.state()
        parent = self.task(state)
        parent.update(status="blocked", waiting_for="Claude", next="Routing still missing")
        state["tasks"].append({
            "id": "HELPER-001", "task_class": "unblock", "status": "done",
            "helper_parent": parent["id"], "resolved_parent_status": "todo",
            "resolved_parent_at": "2026-09-09T01:00:00Z",
            "last_update": "2026-09-09T03:00:00Z",
        })
        for status in ("open", "OPEN"):
            state["blockers"] = [{"task_id": parent["id"], "status": status, "created_at": "2026-09-09T02:00:00Z"}]
            with mock.patch.dict(os.environ, {"AI_NAME": "Supervisor", "TASK_RESUME_HELPER_ID": "HELPER-001"}, clear=True):
                with self.assertRaisesRegex(SystemExit, "open blocker newer"):
                    ai_status.command_resume_blocked(state, [parent["id"], "todo", "Retry old helper"])
            self.assertEqual(state["blockers"][0]["status"], status)
        self.assertEqual(parent["status"], "blocked")
        self.assertEqual(parent["next"], "Routing still missing")
        self.assertEqual(parent["waiting_for"], "Claude")
        _log.assert_not_called()

    @mock.patch.object(ai_status, "append_log")
    def test_legacy_helper_note_or_progress_cannot_renew_resolution(self, _log: mock.Mock) -> None:
        for command in (ai_status.command_note, ai_status.command_progress):
            for resolution in (None, "invalid"):
                with self.subTest(command=command.__name__, resolution=resolution):
                    state = self.state()
                    parent = self.task(state)
                    parent.update(status="blocked", waiting_for="Claude", next="New blocker")
                    helper = {
                        "id": "HELPER-001", "owner": "Codex", "task_class": "unblock",
                        "status": "done", "helper_parent": parent["id"],
                        "resolved_parent_status": "todo", "last_update": "2026-09-09T01:00:00Z",
                    }
                    if resolution is not None:
                        helper["resolved_parent_at"] = resolution
                    state["tasks"].append(helper)
                    state["blockers"] = [{"task_id": parent["id"], "status": "open", "created_at": "2026-09-09T02:00:00Z"}]
                    with mock.patch.dict(os.environ, {"AI_NAME": "Codex"}, clear=True), mock.patch.object(
                        ai_status, "iso_now", return_value="2026-09-09T03:00:00Z"
                    ):
                        command(state, [helper["id"], "Administrative update"])
                    self.assertEqual(helper["status"], "done")
                    self.assertEqual(helper["last_update"], "2026-09-09T03:00:00Z")
                    before = copy.deepcopy(state)
                    with mock.patch.dict(os.environ, {"AI_NAME": "Supervisor", "TASK_RESUME_HELPER_ID": helper["id"]}, clear=True):
                        with self.assertRaisesRegex(SystemExit, "no verifiable parent resolution time"):
                            ai_status.command_resume_blocked(state, [parent["id"], "todo", "Retry legacy helper"])
                    self.assertEqual(state, before)

    @mock.patch.object(ai_status, "append_log")
    def test_helper_backed_resume_accepts_fresh_resolution(self, _log: mock.Mock) -> None:
        state = self.state()
        parent = self.task(state)
        parent["status"] = "blocked"
        state["tasks"].append({
            "id": "HELPER-001", "task_class": "unblock", "status": "done",
            "helper_parent": parent["id"], "resolved_parent_status": "todo",
            "resolved_parent_at": "2026-09-09T03:00:00Z",
            "last_update": "2026-09-09T03:00:00Z",
        })
        state["blockers"] = [{"task_id": parent["id"], "status": "open", "created_at": "2026-09-09T02:00:00Z"}]
        with mock.patch.dict(os.environ, {"AI_NAME": "Supervisor", "TASK_RESUME_HELPER_ID": "HELPER-001"}, clear=True):
            ai_status.command_resume_blocked(state, [parent["id"], "todo", "Repair verified"])
        self.assertEqual(parent["status"], "todo")
        self.assertEqual(state["blockers"][0]["status"], "resolved")

    @mock.patch.object(ai_status, "append_log")
    def test_helper_backed_resume_requires_matching_completed_resolved_helper(self, _log: mock.Mock) -> None:
        for overrides in ({"status": "review"}, {"helper_parent": "OTHER-001"}, {"resolved_parent_status": "blocked"}):
            with self.subTest(overrides=overrides):
                state = self.state()
                parent = self.task(state)
                parent["status"] = "blocked"
                helper = {"id": "HELPER-001", "task_class": "unblock", "status": "done", "helper_parent": parent["id"], "last_update": "2026-09-09T03:00:00Z"}
                helper.update(overrides)
                state["tasks"].append(helper)
                with mock.patch.dict(os.environ, {"AI_NAME": "Supervisor", "TASK_RESUME_HELPER_ID": helper["id"]}, clear=True):
                    with self.assertRaisesRegex(SystemExit, "Cannot resume"):
                        ai_status.command_resume_blocked(state, [parent["id"], "todo", "Retry"])
                self.assertEqual(parent["status"], "blocked")
        _log.assert_not_called()

    @mock.patch.object(ai_status, "append_log")
    def test_merge_preserves_recorded_blocked_parent_disposition(self, _log: mock.Mock) -> None:
        state = self.state(task_class="unblock")
        helper = self.task(state)
        helper.update(helper_parent="PARENT-001", resolved_parent_status="blocked",
                      resolved_parent_next="Implement scoped routing first", resolved_parent_waiting_for="Claude")
        parent = {"id": "PARENT-001", "owner": "Gemini", "reviewer": "Claude", "status": "blocked"}
        state["tasks"].append(parent)
        with mock.patch.dict(os.environ, {"AI_NAME": "Supervisor"}, clear=True):
            ai_status.transition_after_merge(state, helper, message="Planning merged", timestamp="2026-09-09T03:00:00Z")
        self.assertEqual(helper["status"], "done")
        self.assertEqual(helper["resolved_parent_at"], "2026-09-09T03:00:00Z")
        self.assertEqual(parent["status"], "blocked")
        self.assertEqual(parent["next"], "Implement scoped routing first")
        self.assertEqual(parent["waiting_for"], "Claude")
        self.assertFalse(any(h.get("status") == "pending" for h in state["handoffs"]))

    @mock.patch.object(ai_status, "archive_task_bodies")
    @mock.patch.object(ai_status, "_retention_keeps", return_value={"handoffs": 1, "tasks": 1, "blockers": 1})
    def test_canonical_writer_prunes_closed_history(
        self, _keeps: mock.Mock, archive: mock.Mock
    ) -> None:
        state = {
            "handoffs": [
                {"task_id": "A", "status": "pending"},
                {"task_id": "B", "status": "done"},
                {"task_id": "C", "status": "done"},
            ],
            "tasks": [
                {"id": "A", "status": "todo"},
                {"id": "B", "status": "done"},
                {"id": "C", "status": "done"},
            ],
            "blockers": [
                {"task_id": "A", "status": "open"},
                {"task_id": "B", "status": "resolved"},
                {"task_id": "C", "status": "resolved"},
            ],
        }

        ai_status.prune_state_for_size(state)

        self.assertEqual([item["task_id"] for item in state["handoffs"]], ["A", "C"])
        self.assertEqual([item["id"] for item in state["tasks"]], ["A", "C"])
        self.assertEqual(state["archived_task_ids"], ["B"])
        archive.assert_called_once()
        self.assertEqual([item["task_id"] for item in state["blockers"]], ["A", "C"])

    @mock.patch.object(ai_status, "append_log")
    def test_migration_reopens_unbound_legacy_approval(self, _log: mock.Mock) -> None:
        state = self.state()
        task = self.task(state)
        task.update(
            {
                "status": "review_approved",
                "required_integration_status": "dev_deployed",
                "dev_deploy_run_url": "https://example.test/deploy/42",
                "dev_deploy_sha": "abc123",
                "dev_deploy_source_ref": "origin/dev",
            }
        )
        ai_status.command_migrate_candidate_lifecycle(state, [])
        self.assertEqual(task["status"], "in_progress")
        self.assertEqual(task["required_acceptance"], ["dev_deployed"])
        self.assertNotIn("required_integration_status", task)
        migrated_at = task["candidate_lifecycle_migrated_at"]
        ai_status.command_migrate_candidate_lifecycle(state, [])
        self.assertEqual(task["candidate_lifecycle_migrated_at"], migrated_at)


class CandidateCiResumeTransactionTests(unittest.TestCase):
    def setUp(self) -> None:
        from control_plane.domain.chair_policy import open_blocker_fingerprint

        self.fingerprint_of = open_blocker_fingerprint
        self.tmp = tempfile.TemporaryDirectory(prefix="chair-ci-board-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.task = {
            "id": "CI-RECOVERY-EXAMPLE", "title": "Existing candidate", "phase": "test",
            "summary_zh": "CI recovery", "owner": "Pi", "reviewer": "Codex",
            "status": "blocked", "waiting_for": "Gemini", "depends_on": [],
            "artifacts": [], "acceptance": [], "next": "CI transport failed; root cause unknown",
            "candidate_sha": "a" * 40, "candidate_generation": "generation-one",
            "candidate_branch": "pi/existing-candidate", "pr_url": "https://github.com/acme/fleet/pull/31",
            "ci_sha": "a" * 40, "ci_status": "failure", "last_update": "2026-10-27T00:00:00Z",
        }
        self.task["candidate_review_handoff"] = {k: self.task[k] for k in (
            "owner", "reviewer", "candidate_sha", "candidate_branch", "candidate_generation"
        )}
        self.state = ai_status.default_state()
        self.state.update({"tasks": [self.task], "agents": [], "handoffs": [], "blockers": [{
            "task_id": self.task["id"], "owner": "Pi", "waiting_for": "Gemini",
            "message": "Original failure", "status": "open", "created_at": "2026-10-27T00:00:00Z",
        }]})
        self.path = self.root / "ai-status.json"
        self.log = self.root / "ai-activity-log.jsonl"
        self.path.write_text(json.dumps(self.state))
        for key, value in {
            "ROOT": self.root, "STATUS_FILE": self.path, "LOG_FILE": self.log,
            "TASK_ARCHIVE_FILE": self.root / "ai-task-archive.jsonl",
            "CURRENT_WORK_FILE": self.root / "current-work.md", "DASHBOARD_DIR": self.root / "dashboard",
        }.items():
            mock.patch.object(ai_status, key, value).start()
        self.addCleanup(mock.patch.stopall)
        self.env = {
            "ORCH_STATUS_ROOT": str(self.root), "AI_STATUS_ROOT": str(self.root), "AI_NAME": "Supervisor",
            "TASK_RESUME_BASIS": "candidate_ci_recovered",
            "TASK_CLAIM_SNAPSHOT": ai_status.claim_snapshot(self.task),
            "TASK_RESUME_CANDIDATE_IDENTITY_JSON": json.dumps({k: self.task[k] for k in (
                "owner", "reviewer", "candidate_sha", "candidate_branch", "candidate_generation", "pr_url"
            )}),
            "TASK_RESUME_BLOCKER_FINGERPRINT": open_blocker_fingerprint(self.state["blockers"], self.task["id"])[0],
            "TASK_RESUME_CHAIR_PR_URL": self.task["pr_url"],
            "TASK_RESUME_DEPENDS_ON_JSON": "[]", "TASK_RESUME_DEPENDENCY_DONE_STATUSES": '["done"]',
            "CANDIDATE_HEAD_SHA": self.task["candidate_sha"], "CANDIDATE_BRANCH": self.task["candidate_branch"],
            "PR_URL": self.task["pr_url"], "CANDIDATE_CI_STATUS": "success",
        }

    def execute(self, command: str, *args: str, env: dict | None = None) -> None:
        with mock.patch.dict(os.environ, self.env if env is None else env, clear=True):
            ai_status.execute_command(command, [self.task["id"], *args])

    def test_real_transaction_restores_review_without_changing_original_handoff(self) -> None:
        before = copy.deepcopy(self.task)
        self.execute("resume-blocked", "in_progress", "Actual Chair confirmed recovered CI")
        state = json.loads(self.path.read_text()); task = state["tasks"][0]
        self.assertEqual((task["status"], task["ci_status"], task["ci_sha"]), ("review", "success", before["candidate_sha"]))
        for key in ("owner", "reviewer", "candidate_sha", "candidate_generation", "candidate_branch", "candidate_review_handoff"):
            self.assertEqual(task[key], before[key])
        self.assertNotIn("waiting_for", task)
        self.assertEqual(state["blockers"][0]["status"], "resolved")
        self.assertEqual(state["blockers"][0]["message"], "Original failure")
        self.assertEqual(len(state["tasks"]), 1)
        self.assertEqual(state["handoffs"], [])
        for key in ("reviewed_sha", "merge_sha", "acceptance_evidence"):
            self.assertNotIn(key, task)
        logs = [json.loads(line) for line in self.log.read_text().splitlines()]
        resumed = [row for row in logs if row["type"] == "blocked_task_resumed"]
        self.assertEqual([row.get("resume_basis") for row in resumed], ["candidate_ci_recovered"])
        self.assertFalse(any(row["type"] in {"candidate_approved", "handoff"} for row in logs))

    def test_multiple_owner_recorded_ci_blockers_restore_review(self) -> None:
        self.state["blockers"] = []
        self.path.write_text(json.dumps(self.state))
        for message in ("Original CI failure", "Same candidate failed its rerun"):
            self.execute("blocker", message, "Gemini", "--candidate-ci", env={
                **self.env, "AI_NAME": "Pi",
            })
        state = json.loads(self.path.read_text())
        state["blockers"][1]["status"] = "OPEN"
        state["blockers"].append({**state["blockers"][0], "task_id": "OTHER-TASK"})
        self.path.write_text(json.dumps(state))
        fingerprint, count = self.fingerprint_of(state["blockers"], self.task["id"])
        self.assertEqual(count, 2)
        self.execute("resume-blocked", "in_progress", "Chair observed successful CI for the retained handoff", env={
            **self.env, "TASK_RESUME_BLOCKER_FINGERPRINT": fingerprint,
            "TASK_CLAIM_SNAPSHOT": ai_status.claim_snapshot(state["tasks"][0]),
        })
        state = json.loads(self.path.read_text())
        self.assertEqual(state["tasks"][0]["status"], "review")
        self.assertEqual([row["status"] for row in state["blockers"]], ["resolved", "resolved", "open"])
        resumed = [json.loads(line) for line in self.log.read_text().splitlines()
                   if '"blocked_task_resumed"' in line]
        self.assertEqual(len(resumed[0]["resolved_open_blockers"]), 2)

    def test_mandatory_task_snapshot_fences_intervening_changes_without_mutation(self) -> None:
        for change in ("missing", "note", "system-block", "waiting_for"):
            with self.subTest(change=change):
                self.path.write_text(json.dumps(self.state))
                self.log.unlink(missing_ok=True)
                env = dict(self.env)
                if change == "missing":
                    del env["TASK_CLAIM_SNAPSHOT"]
                elif change == "waiting_for":
                    board = copy.deepcopy(self.state)
                    board["tasks"][0]["waiting_for"] = "Codex"
                    self.path.write_text(json.dumps(board))
                else:
                    self.execute(change, "New operational hold")
                before = self.path.read_bytes()
                log = self.log.read_bytes() if self.log.exists() else None
                with self.assertRaises(SystemExit):
                    self.execute("resume-blocked", "in_progress", "Stale successful CI", env=env)
                self.assertEqual(self.path.read_bytes(), before)
                self.assertEqual(self.log.read_bytes() if self.log.exists() else None, log)

    def test_system_hold_still_prevents_recovery_with_fresh_snapshot(self) -> None:
        self.execute("system-block", "Independent operational hold")
        board = json.loads(self.path.read_text())
        env = {**self.env, "TASK_CLAIM_SNAPSHOT": ai_status.claim_snapshot(board["tasks"][0]),
               "TASK_RESUME_BLOCKER_FINGERPRINT": self.fingerprint_of(board["blockers"], self.task["id"])[0]}
        before = self.path.read_bytes()
        with self.assertRaises(SystemExit):
            self.execute("resume-blocked", "in_progress", "CI alone cannot clear the hold", env=env)
        self.assertEqual(self.path.read_bytes(), before)

    def test_stale_generation_invalid_handoff_failure_and_wrong_actor_do_not_write(self) -> None:
        for kind in ("generation", "handoff", "failure", "branch", "head", "pr", "owner", "external_gate",
                     "release", "reviewed", "helper", "merge", "todo"):
            with self.subTest(kind=kind):
                state = copy.deepcopy(self.state); env = dict(self.env); status = "in_progress"
                if kind == "generation": state["tasks"][0]["candidate_generation"] = "new-generation-same-H"
                if kind == "handoff": state["tasks"][0]["candidate_review_handoff"] = None
                if kind == "failure": env["CANDIDATE_CI_STATUS"] = "failure"
                if kind == "branch": env["CANDIDATE_BRANCH"] = "pi/other"
                if kind == "head": env["CANDIDATE_HEAD_SHA"] = "b" * 40
                if kind == "pr": env["PR_URL"] = "https://github.com/acme/fleet/pull/32"
                if kind == "owner": env["AI_NAME"] = "Pi"
                if kind == "external_gate": state["tasks"][0]["external_gate"] = True
                if kind == "release": state["tasks"][0].update(task_class="release", mutates_canonical=False)
                if kind == "reviewed": state["tasks"][0]["reviewed_sha"] = "a" * 40
                if kind == "helper": env["TASK_RESUME_HELPER_ID"] = "DONE-HELPER"
                if kind == "merge": env["MERGE_SHA"] = "c" * 40
                if kind == "todo": status = "todo"
                self.path.write_text(json.dumps(state)); before = self.path.read_bytes()
                with self.assertRaises(SystemExit):
                    self.execute("resume-blocked", status, "Stale or invalid recovery", env=env)
                self.assertEqual(self.path.read_bytes(), before)
                self.assertFalse(self.log.exists(), "rejected recovery appended an activity log entry")

    def test_open_blocker_set_must_match_chair_snapshot_inside_lock(self) -> None:
        extra = {"task_id": self.task["id"], "owner": "Pi", "waiting_for": "Codex", "status": "open",
                 "message": "New product blocker", "created_at": "2026-10-27T02:00:00Z"}
        other_task = {**extra, "task_id": "OTHER-TASK"}
        for kind in ("added", "edited", "removed", "missing_env", "no_open_blockers"):
            with self.subTest(kind=kind):
                state = copy.deepcopy(self.state); env = dict(self.env)
                if kind == "added": state["blockers"].append(extra)
                if kind == "edited": state["blockers"][0]["message"] = "Different original failure"
                if kind == "removed": state["blockers"][0]["status"] = "resolved"
                if kind == "missing_env": env.pop("TASK_RESUME_BLOCKER_FINGERPRINT")
                if kind == "no_open_blockers":
                    state["blockers"][0]["status"] = "resolved"
                    env["TASK_RESUME_BLOCKER_FINGERPRINT"] = self.fingerprint_of(state["blockers"], self.task["id"])[0]
                self.path.write_text(json.dumps(state)); before = self.path.read_bytes()
                with self.assertRaises(SystemExit):
                    self.execute("resume-blocked", "in_progress", "Chair snapshot drifted", env=env)
                self.assertEqual(self.path.read_bytes(), before)
                self.assertFalse(self.log.exists())
        # Other tasks' blockers and blocker order do not affect this task's fingerprint.
        state = copy.deepcopy(self.state)
        state["blockers"] = [other_task, *state["blockers"]]
        self.path.write_text(json.dumps(state))
        self.execute("resume-blocked", "in_progress", "Unrelated blocker elsewhere")
        state = json.loads(self.path.read_text())
        self.assertEqual(state["tasks"][0]["status"], "review")
        self.assertEqual([row["status"] for row in state["blockers"]], ["open", "resolved"])

    def test_R1_dependencies_rechecked_under_lock(self) -> None:
        dependency = {"id": "DEP-A", "title": "Dependency", "phase": "test", "owner": "Codex", "reviewer": "Pi",
                      "status": "done", "depends_on": [], "artifacts": [], "acceptance": [], "next": "Done"}
        for kind in ("regressed", "added_unfinished", "added_done_after_snapshot", "missing_snapshot", "positive"):
            with self.subTest(kind=kind):
                state = copy.deepcopy(self.state); env = dict(self.env)
                state["tasks"][0]["depends_on"] = ["DEP-A"]
                state["tasks"].append(dict(dependency))
                env["TASK_RESUME_DEPENDS_ON_JSON"] = '["DEP-A"]'
                env["TASK_CLAIM_SNAPSHOT"] = ai_status.claim_snapshot(state["tasks"][0])
                if kind == "regressed":
                    state["tasks"][1]["status"] = "in_progress"
                if kind == "added_unfinished":
                    state["tasks"][0]["depends_on"].append("DEP-B")
                    state["tasks"].append({**dependency, "id": "DEP-B", "status": "todo"})
                if kind == "added_done_after_snapshot":
                    state["tasks"][0]["depends_on"].append("DEP-B")
                    state["tasks"].append({**dependency, "id": "DEP-B"})
                if kind == "missing_snapshot":
                    env.pop("TASK_RESUME_DEPENDS_ON_JSON")
                self.path.write_text(json.dumps(state)); before = self.path.read_bytes()
                self.log.unlink(missing_ok=True)
                if kind == "positive":
                    self.execute("resume-blocked", "in_progress", "Dependencies intact", env=env)
                    self.assertEqual(json.loads(self.path.read_text())["tasks"][0]["status"], "review")
                    continue
                with self.assertRaises(SystemExit):
                    self.execute("resume-blocked", "in_progress", "Dependency drifted", env=env)
                self.assertEqual(self.path.read_bytes(), before)
                self.assertFalse(self.log.exists())

    def test_R4_exactly_one_open_blocker_required_under_lock(self) -> None:
        second = {"task_id": self.task["id"], "owner": "Pi", "waiting_for": "Codex", "status": "open",
                  "message": "Unrelated product blocker", "created_at": "2026-10-27T00:10:00Z"}
        state = copy.deepcopy(self.state)
        state["blockers"].append(second)
        env = dict(self.env)
        # Stable since the Chair snapshot: the fingerprint matches both blockers.
        env["TASK_RESUME_BLOCKER_FINGERPRINT"] = self.fingerprint_of(state["blockers"], self.task["id"])[0]
        self.path.write_text(json.dumps(state)); before = self.path.read_bytes()
        with self.assertRaises(SystemExit) as raised:
            self.execute("resume-blocked", "in_progress", "Two stable blockers", env=env)
        self.assertIn("exactly one open blocker", str(raised.exception.code))
        self.assertEqual(self.path.read_bytes(), before)
        self.assertFalse(self.log.exists())
        # The b93 single-blocker shape still resumes.
        self.path.write_text(json.dumps(self.state))
        self.execute("resume-blocked", "in_progress", "Single original blocker")
        state = json.loads(self.path.read_text())
        self.assertEqual((state["tasks"][0]["status"], state["blockers"][0]["status"]), ("review", "resolved"))

    def test_R3_bound_PR_must_equal_chair_observed_PR_under_lock(self) -> None:
        pr32 = "https://github.com/acme/fleet/pull/32"
        for kind in ("task_rebound", "chair_observed_other", "missing"):
            with self.subTest(kind=kind):
                state = copy.deepcopy(self.state); env = dict(self.env)
                if kind == "task_rebound":
                    # Same H/generation; identity and observation describe PR32, Chair saw PR31.
                    state["tasks"][0]["pr_url"] = pr32
                    identity = json.loads(env["TASK_RESUME_CANDIDATE_IDENTITY_JSON"]); identity["pr_url"] = pr32
                    env.update(TASK_RESUME_CANDIDATE_IDENTITY_JSON=json.dumps(identity), PR_URL=pr32)
                if kind == "chair_observed_other":
                    env["TASK_RESUME_CHAIR_PR_URL"] = pr32
                if kind == "missing":
                    env.pop("TASK_RESUME_CHAIR_PR_URL")
                self.path.write_text(json.dumps(state)); before = self.path.read_bytes()
                with self.assertRaises(SystemExit):
                    self.execute("resume-blocked", "in_progress", "PR identity drifted", env=env)
                self.assertEqual(self.path.read_bytes(), before)
                self.assertFalse(self.log.exists())

    def test_owner_progress_and_start_and_normal_helper_resume_keep_original_semantics(self) -> None:
        owner = {"AI_NAME": "Pi", "ORCH_STATUS_ROOT": str(self.root), "AI_STATUS_ROOT": str(self.root)}
        self.execute("progress", "Waiting for real CI decision", env=owner)
        task = json.loads(self.path.read_text())["tasks"][0]
        self.assertEqual(task["status"], "blocked")
        self.assertEqual(task["candidate_review_handoff"], self.task["candidate_review_handoff"])
        self.execute("start", "Explicit authoring", env=owner)
        task = json.loads(self.path.read_text())["tasks"][0]
        self.assertEqual(task["status"], "in_progress")
        self.assertIsNone(task["candidate_review_handoff"])
        state = copy.deepcopy(self.state)
        state["blockers"].append({"task_id": self.task["id"], "owner": "Pi", "waiting_for": "Codex",
                                  "message": "Second blocker", "status": "open", "created_at": "2026-10-27T00:30:00Z"})
        helper = {"id": "DONE-HELPER", "owner": "Codex", "reviewer": "Pi", "title": "Helper", "phase": "test",
                  "status": "done", "depends_on": [], "artifacts": [], "acceptance": [], "next": "Resolved",
                  "task_class": "unblock", "helper_parent": self.task["id"], "resolved_parent_status": "todo",
                  "resolved_parent_at": "2026-10-27T01:00:00Z"}
        state["tasks"].append(helper); self.path.write_text(json.dumps(state))
        self.execute("resume-blocked", "todo", "Completed helper route", env={
            "AI_NAME": "Supervisor", "TASK_RESUME_HELPER_ID": "DONE-HELPER",
            "ORCH_STATUS_ROOT": str(self.root), "AI_STATUS_ROOT": str(self.root),
        })
        state = json.loads(self.path.read_text()); task = state["tasks"][0]
        self.assertEqual((task["status"], task["ci_status"]), ("todo", "failure"))
        self.assertEqual(task["candidate_review_handoff"], self.task["candidate_review_handoff"])
        # Helper-backed resume still resolves every open blocker, as before.
        self.assertEqual([row["status"] for row in state["blockers"]], ["resolved", "resolved"])
        resumed = [json.loads(line) for line in self.log.read_text().splitlines() if '"blocked_task_resumed"' in line]
        self.assertNotIn("resume_basis", resumed[-1])


# Frozen C125-shaped identity: already reviewed, same-SHA green and merged,
# then blocked before transition_after_merge could enter acceptance.
MERGED_BLOCKED_ACCEPTANCE_TASK = {
    "id": "C125-REAL-UPLOAD-STORAGE-20261005", "title": "Upload storage", "phase": "test",
    "owner": "Claude", "reviewer": "Claude2", "status": "blocked", "waiting_for": "Codex",
    "depends_on": [], "artifacts": [], "acceptance": [], "next": "Runtime evidence pending",
    "mutates_canonical": True, "candidate_lifecycle_version": 1,
    "candidate_sha": "dcd5cdebc291ff5e247fc156f467e059da513d1f",
    "candidate_generation": "20fc7579718d42e784d948dc09c7859b",
    "candidate_branch": "claude/c125-real-upload-storage",
    "reviewed_sha": "dcd5cdebc291ff5e247fc156f467e059da513d1f",
    "ci_sha": "dcd5cdebc291ff5e247fc156f467e059da513d1f", "ci_status": "success",
    "merge_sha": "2f16b4f12ddd0732e0eab2d48874136054b18854",
    "required_acceptance": ["車隊供給文件與案件附件上傳實際存入儲存", "上傳後掃描與讀回", "跨角色存取拒絕",
                            "同候選SHA CI通過且獨立reviewer審查"],
    "last_update": "2026-10-27T00:00:00Z",
}
# open_blocker_fingerprint of zero open records: sha256 of the empty JSON list.
EMPTY_OPEN_BLOCKER_FINGERPRINT = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945"


class MergedBlockedAcceptanceResumeTests(unittest.TestCase):
    """Supervisor resume-blocked ... acceptance with basis merged_runtime_acceptance_ready."""

    def setUp(self) -> None:
        from control_plane.domain.chair_policy import open_blocker_fingerprint

        self.fingerprint_of = open_blocker_fingerprint
        self.tmp = tempfile.TemporaryDirectory(prefix="merged-acceptance-board-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.task = copy.deepcopy(MERGED_BLOCKED_ACCEPTANCE_TASK)
        helper = {"owner": "Codex", "reviewer": "Claude", "title": "Helper", "phase": "test", "status": "done",
                  "depends_on": [], "artifacts": [], "acceptance": [], "next": "Resolved", "task_class": "unblock",
                  "helper_parent": self.task["id"], "resolved_parent_status": "todo"}
        self.helpers = [
            {**helper, "id": f"{self.task['id']}-UNBLOCK-HISTORY-REPAIR", "resolved_parent_status": "blocked",
             "resolved_parent_at": "2026-10-21T13:08:09Z"},
            {**helper, "id": f"{self.task['id']}-UNBLOCK-PLANNING-DECISION", "resolved_parent_at": "2026-10-25T04:55:46Z"},
            {**helper, "id": f"{self.task['id']}-UNBLOCK-MANUAL-UNBLOCK", "resolved_parent_at": "2026-10-26T13:23:50Z"},
        ]
        self.state = ai_status.default_state()
        self.state.update({"tasks": [self.task, *self.helpers], "agents": [], "handoffs": [], "blockers": [{
            "task_id": self.task["id"], "owner": "Claude", "waiting_for": "Codex", "status": "open",
            "message": "Runtime evidence blocker", "created_at": "2026-10-27T00:00:00Z",
        }]})
        self.path = self.root / "ai-status.json"
        self.log = self.root / "ai-activity-log.jsonl"
        self.path.write_text(json.dumps(self.state))
        for key, value in {
            "ROOT": self.root, "STATUS_FILE": self.path, "LOG_FILE": self.log,
            "TASK_ARCHIVE_FILE": self.root / "ai-task-archive.jsonl",
            "CURRENT_WORK_FILE": self.root / "current-work.md", "DASHBOARD_DIR": self.root / "dashboard",
        }.items():
            mock.patch.object(ai_status, key, value).start()
        self.addCleanup(mock.patch.stopall)
        self.base_env = {"ORCH_STATUS_ROOT": str(self.root), "AI_STATUS_ROOT": str(self.root)}
        self.identity = {
            "task_id": self.task["id"], "candidate_sha": self.task["candidate_sha"],
            "candidate_generation": self.task["candidate_generation"], "reviewed_sha": self.task["reviewed_sha"],
            "merge_sha": self.task["merge_sha"], "reviewer": "Claude2", "owner": "Claude",
            "candidate_branch": self.task["candidate_branch"], "ci_sha": self.task["ci_sha"], "ci_status": "success",
            "required_acceptance": list(self.task["required_acceptance"]), "recorded_acceptance": [],
        }
        self.env = {
            **self.base_env, "AI_NAME": "Supervisor", "TASK_RESUME_BASIS": "merged_runtime_acceptance_ready",
            "TASK_RESUME_ACCEPTANCE_IDENTITY_JSON": json.dumps(self.identity),
            "TASK_RESUME_BLOCKER_FINGERPRINT": open_blocker_fingerprint(self.state["blockers"], self.task["id"])[0],
            "TASK_RESUME_DEPENDS_ON_JSON": "[]", "TASK_RESUME_DEPENDENCY_DONE_STATUSES": '["done"]',
        }

    def execute(self, command: str, *args: str, env: dict | None = None) -> None:
        with mock.patch.dict(os.environ, self.env if env is None else env, clear=True):
            ai_status.execute_command(command, [self.task["id"], *args])

    def assert_rejected(self, command: str, *args: str, env: dict, state: dict | None = None) -> str:
        self.path.write_text(json.dumps(self.state if state is None else state))
        before = self.path.read_bytes()
        with self.assertRaises(SystemExit) as raised:
            self.execute(command, *args, env=env)
        self.assertEqual(self.path.read_bytes(), before)
        self.assertFalse(self.log.exists(), "rejected command appended an activity log entry")
        return str(raised.exception.code)

    def test_existing_routes_cannot_reach_acceptance_for_merged_blocked_task(self) -> None:
        supervisor = {**self.base_env, "AI_NAME": "Supervisor"}
        self.assertIn("Unsupported resume status: acceptance",
                      self.assert_rejected("resume-blocked", "acceptance", "Evidence exists", env=supervisor))
        evidence = {**self.base_env, "AI_NAME": "Claude",
                    "ACCEPTANCE_EVIDENCE_JSON": json.dumps({"跨角色存取拒絕": "audit.json#sha256"})}
        self.assertIn("is not awaiting acceptance evidence",
                      self.assert_rejected("record-acceptance", "Evidence exists", env=evidence))
        self.assertIn("Only Supervisor can resume",
                      self.assert_rejected("resume-blocked", "acceptance", "Evidence exists",
                                           env={**self.base_env, "AI_NAME": "Codex"}))
        self.assertIn("Only the owner, reviewer, or Supervisor",
                      self.assert_rejected("record-acceptance", "Evidence exists", env={**evidence, "AI_NAME": "Codex"}))
        # Completed helpers predate (or keep) the current blocker; none covers it.
        for helper in self.helpers:
            with self.subTest(helper=helper["id"]):
                reason = self.assert_rejected("resume-blocked", "todo", "Helper resume",
                                              env={**supervisor, "TASK_RESUME_HELPER_ID": helper["id"]})
                self.assertRegex(reason, "helper keeps parent blocked|open blocker newer than the completed helper")
        # The CI-recovery basis is not a merged-acceptance route.
        ci_env = {**self.env, "TASK_RESUME_BASIS": "candidate_ci_recovered"}
        for status in ("acceptance", "in_progress"):
            with self.subTest(ci_basis=status):
                self.assert_rejected("resume-blocked", status, "Mismatched basis", env=ci_env)

    def test_supervisor_resume_enters_acceptance_and_original_roles_record_evidence(self) -> None:
        before = copy.deepcopy(self.task)
        self.execute("resume-blocked", "acceptance", "Runtime evidence available for original keys")
        state = json.loads(self.path.read_text()); task = state["tasks"][0]
        self.assertEqual(task["status"], "acceptance")
        for key in ("owner", "reviewer", "candidate_sha", "candidate_generation", "candidate_branch", "reviewed_sha",
                    "ci_sha", "ci_status", "merge_sha", "required_acceptance", "mutates_canonical"):
            self.assertEqual(task[key], before[key])
        self.assertNotIn("acceptance_evidence", task)
        self.assertNotIn("waiting_for", task)
        self.assertEqual([row["status"] for row in state["blockers"]], ["resolved"])
        self.assertEqual(state["blockers"][0]["message"], "Runtime evidence blocker")
        self.assertEqual(state["tasks"][1:], self.helpers)
        self.assertEqual(state["handoffs"], [])
        logs = [json.loads(line) for line in self.log.read_text().splitlines()]
        self.assertEqual([row["type"] for row in logs], ["blocked_task_resumed"])
        self.assertEqual((logs[0]["resume_basis"], logs[0]["resume_status"], logs[0]["merge_sha"], logs[0]["helper_task_id"]),
                         ("merged_runtime_acceptance_ready", "acceptance", before["merge_sha"], None))
        keys = before["required_acceptance"]
        # Unauthorized actors and keys outside the original list stay rejected.
        evidence = {**self.base_env, "AI_NAME": "Codex", "ACCEPTANCE_EVIDENCE_JSON": json.dumps({keys[0]: "ref"})}
        snapshot = self.path.read_bytes(); log_snapshot = self.log.read_bytes()
        for env in (evidence, {**evidence, "AI_NAME": "Claude",
                               "ACCEPTANCE_EVIDENCE_JSON": json.dumps({"fifth_gate": "ref"})}):
            with self.assertRaises(SystemExit):
                self.execute("record-acceptance", "Not authorized", env=env)
            self.assertEqual((self.path.read_bytes(), self.log.read_bytes()), (snapshot, log_snapshot))
        self.execute("record-acceptance", "Owner records evidence", env={
            **self.base_env, "AI_NAME": "Claude",
            "ACCEPTANCE_EVIDENCE_JSON": json.dumps({key: f"audit.json#{index}" for index, key in enumerate(keys[:3])})})
        self.assertEqual(json.loads(self.path.read_text())["tasks"][0]["status"], "acceptance")
        self.execute("record-acceptance", "Reviewer records evidence", env={
            **self.base_env, "AI_NAME": "Claude2", "ACCEPTANCE_EVIDENCE_JSON": json.dumps({keys[3]: "audit.json#3"})})
        task = json.loads(self.path.read_text())["tasks"][0]
        self.assertEqual(task["status"], "done")
        self.assertEqual(sorted(task["acceptance_evidence"]), sorted(keys))
        for key in ("candidate_sha", "candidate_generation", "reviewed_sha", "ci_sha", "merge_sha"):
            self.assertEqual(task[key], before[key])

    def zero_open_state(self) -> dict:
        """The original blocker kept as resolved history plus an unrelated sibling's open blocker."""
        state = copy.deepcopy(self.state)
        state["blockers"][0].update(status="resolved", resolved_at="2026-10-28T00:00:00Z")
        state["blockers"].append({"task_id": "SIBLING-TASK", "owner": "Codex", "waiting_for": "Claude",
                                  "status": "open", "message": "Unrelated sibling blocker",
                                  "created_at": "2026-10-27T02:00:00Z"})
        return state

    def test_zero_open_merged_resume_enters_acceptance_without_rewriting_blocker_history(self) -> None:
        state = self.zero_open_state()
        self.assertEqual(self.fingerprint_of(state["blockers"], self.task["id"]), (EMPTY_OPEN_BLOCKER_FINGERPRINT, 0))
        env = {**self.env, "TASK_RESUME_BLOCKER_FINGERPRINT": EMPTY_OPEN_BLOCKER_FINGERPRINT}
        for kind, board in (("resolved_history", state), ("no_blocker_records", {**copy.deepcopy(self.state), "blockers": []})):
            with self.subTest(kind=kind):
                self.log.unlink(missing_ok=True)
                self.path.write_text(json.dumps(board))
                before = copy.deepcopy(board)
                self.execute("resume-blocked", "acceptance", "Runtime evidence available for original keys", env=env)
                after = json.loads(self.path.read_text()); task = after["tasks"][0]
                self.assertEqual(task["status"], "acceptance")
                for key in ("owner", "reviewer", "candidate_sha", "candidate_generation", "candidate_branch",
                            "reviewed_sha", "ci_sha", "ci_status", "merge_sha", "required_acceptance",
                            "mutates_canonical", "depends_on"):
                    self.assertEqual(task[key], before["tasks"][0][key])
                self.assertNotIn("acceptance_evidence", task)
                self.assertNotIn("waiting_for", task)
                # Nothing to resolve: historical and sibling blockers stay byte-for-byte; no helper, no handoff.
                self.assertEqual(after["blockers"], before["blockers"])
                self.assertEqual(after["tasks"][1:], self.helpers)
                self.assertEqual(after["handoffs"], [])
                logs = [json.loads(line) for line in self.log.read_text().splitlines()]
                self.assertEqual([row["type"] for row in logs], ["blocked_task_resumed"])
                self.assertEqual((logs[0]["resume_basis"], logs[0]["resume_status"], logs[0]["helper_task_id"]),
                                 ("merged_runtime_acceptance_ready", "acceptance", None))
        # The original roles then record the outstanding keys through the ordinary route.
        keys = self.task["required_acceptance"]
        self.execute("record-acceptance", "Owner records evidence", env={
            **self.base_env, "AI_NAME": "Claude",
            "ACCEPTANCE_EVIDENCE_JSON": json.dumps({key: f"audit.json#{index}" for index, key in enumerate(keys[:3])})})
        self.execute("record-acceptance", "Reviewer records evidence", env={
            **self.base_env, "AI_NAME": "Claude2", "ACCEPTANCE_EVIDENCE_JSON": json.dumps({keys[3]: "audit.json#3"})})
        self.assertEqual(json.loads(self.path.read_text())["tasks"][0]["status"], "done")

    def test_zero_open_merged_resume_keeps_every_other_locked_guard(self) -> None:
        env = {**self.env, "TASK_RESUME_BLOCKER_FINGERPRINT": EMPTY_OPEN_BLOCKER_FINGERPRINT}
        dependency = {"id": "DEP-A", "title": "Dependency", "phase": "test", "owner": "Codex", "reviewer": "Claude",
                      "status": "in_progress", "depends_on": [], "artifacts": [], "acceptance": [], "next": "Open"}
        cases = {
            "codex_actor": ({"AI_NAME": "Codex"}, {}), "helper": ({"TASK_RESUME_HELPER_ID": self.helpers[2]["id"]}, {}),
            "missing_identity": ({"TASK_RESUME_ACCEPTANCE_IDENTITY_JSON": None}, {}),
            "unmerged": ({}, {"merge_sha": None}), "review_missing": ({}, {"reviewed_sha": None}),
            "self_review": ({}, {"reviewer": "Claude"}), "ci_red": ({}, {"ci_status": "failure"}),
            "ci_pending": ({}, {"ci_status": "running"}), "ci_other_sha": ({}, {"ci_sha": "e" * 40}),
            "generation_drift": ({}, {"candidate_generation": "new-generation"}),
            "evidence_complete": ({}, {"acceptance_evidence": {key: "ref" for key in self.task["required_acceptance"]}}),
            "external_gate": ({}, {"external_gate": True}),
            "release_gate": ({}, {"task_class": "release", "mutates_canonical": False}),
            "noncanonical": ({}, {"mutates_canonical": False}),
            "pending_review_request": ({}, {"acceptance_review_request": {"state": "pending"}}),
            "source_phase": ({}, {"status": "in_progress"}),
        }
        for kind, (env_changes, task_changes) in [*cases.items(), ("dependency", ({}, {})), ("open_helper", ({}, {}))]:
            with self.subTest(kind=kind):
                case_env = {k: v for k, v in {**env, **env_changes}.items() if v is not None}
                state = self.zero_open_state()
                state["tasks"][0].update(task_changes)
                state["tasks"][0] = {k: v for k, v in state["tasks"][0].items() if v is not None}
                if kind == "dependency":
                    state["tasks"][0]["depends_on"] = ["DEP-A"]; state["tasks"].append(dependency)
                    case_env["TASK_RESUME_DEPENDS_ON_JSON"] = '["DEP-A"]'
                if kind == "open_helper":
                    state["tasks"].append({**self.helpers[2], "id": "OPEN-HELPER", "status": "in_progress"})
                self.assert_rejected("resume-blocked", "acceptance", "Invalid zero-open resume", env=case_env, state=state)
        # The unmerged CI-recovery basis keeps its exactly-one contract for zero open blockers.
        ci_task = {k: v for k, v in self.task.items() if k not in ("reviewed_sha", "merge_sha")}
        ci_task.update(ci_status="success", pr_url="https://github.com/acme/fleet/pull/31",
                       candidate_review_handoff={k: self.task[k] for k in (
                           "owner", "reviewer", "candidate_sha", "candidate_branch", "candidate_generation")})
        state = self.zero_open_state(); state["tasks"][0] = ci_task
        from control_plane.domain.chair_policy import CANDIDATE_CI_RECOVERY_IDENTITY_KEYS
        reason = self.assert_rejected("resume-blocked", "in_progress", "Zero-open CI recovery", state=state, env={
            **self.base_env, "AI_NAME": "Supervisor", "TASK_RESUME_BASIS": "candidate_ci_recovered",
            "TASK_RESUME_CANDIDATE_IDENTITY_JSON": json.dumps({k: ci_task[k] for k in CANDIDATE_CI_RECOVERY_IDENTITY_KEYS}),
            "TASK_RESUME_CHAIR_PR_URL": ci_task["pr_url"], "TASK_RESUME_DEPENDS_ON_JSON": "[]",
            "TASK_RESUME_DEPENDENCY_DONE_STATUSES": '["done"]',
            "TASK_RESUME_BLOCKER_FINGERPRINT": EMPTY_OPEN_BLOCKER_FINGERPRINT, "CANDIDATE_HEAD_SHA": ci_task["candidate_sha"],
            "CANDIDATE_BRANCH": ci_task["candidate_branch"], "PR_URL": ci_task["pr_url"], "CANDIDATE_CI_STATUS": "success"})
        self.assertIn("Candidate CI recovery requires exactly one open blocker", reason)

    def multi_open_state(self, count: int = 3) -> dict:
        """The original open blocker, more open ones on the same task, and an unrelated sibling's."""
        state = copy.deepcopy(self.state)
        for index in range(1, count):
            state["blockers"].append({"task_id": self.task["id"], "owner": "Claude", "waiting_for": "Codex",
                                      "status": "open", "message": f"Later runtime blocker {index}",
                                      "created_at": f"2026-10-2{7 + index}T00:00:00Z"})
        state["blockers"].append({"task_id": "SIBLING-TASK", "owner": "Codex", "waiting_for": "Claude",
                                  "status": "open", "message": "Unrelated sibling blocker",
                                  "created_at": "2026-10-27T02:00:00Z"})
        return state

    def test_supervisor_declared_multi_open_merged_resume_resolves_exactly_the_observed_set(self) -> None:
        state = self.multi_open_state(3)
        fingerprint, count = self.fingerprint_of(state["blockers"], self.task["id"])
        self.assertEqual(count, 3)
        self.path.write_text(json.dumps(state))
        env = {**self.env, "TASK_RESUME_BLOCKER_FINGERPRINT": fingerprint, "TASK_RESUME_OPEN_BLOCKER_COUNT": "3"}
        self.execute("resume-blocked", "acceptance", "Runtime evidence clears every open blocker", env=env)
        after = json.loads(self.path.read_text()); task = after["tasks"][0]
        self.assertEqual(task["status"], "acceptance")
        for key in ("owner", "reviewer", "candidate_sha", "candidate_generation", "candidate_branch",
                    "reviewed_sha", "ci_sha", "ci_status", "merge_sha", "required_acceptance"):
            self.assertEqual(task[key], state["tasks"][0][key])
        self.assertNotIn("acceptance_evidence", task)
        own = [row for row in after["blockers"] if row["task_id"] == self.task["id"]]
        self.assertEqual([row["status"] for row in own], ["resolved"] * 3)
        self.assertEqual([row["message"] for row in own], [row["message"] for row in state["blockers"][:3]])
        # The sibling's open blocker is untouched.
        self.assertEqual(after["blockers"][3], state["blockers"][3])
        self.assertEqual(after["tasks"][1:], self.helpers)
        logs = [json.loads(line) for line in self.log.read_text().splitlines()]
        self.assertEqual([row["type"] for row in logs], ["blocked_task_resumed"])
        self.assertEqual((logs[0]["resume_basis"], logs[0]["resume_status"]),
                         ("merged_runtime_acceptance_ready", "acceptance"))
        # The log keeps what was cleared, not only how many.
        self.assertEqual([(row["created_at"], row["waiting_for"], row["message"]) for row in logs[0]["resolved_open_blockers"]],
                         [(row["created_at"], row["waiting_for"], row["message"]) for row in state["blockers"][:3]])
        # The original roles then record the outstanding keys through the ordinary route.
        keys = self.task["required_acceptance"]
        self.execute("record-acceptance", "Reviewer records evidence", env={
            **self.base_env, "AI_NAME": "Claude2",
            "ACCEPTANCE_EVIDENCE_JSON": json.dumps({key: f"audit.json#{index}" for index, key in enumerate(keys)})})
        self.assertEqual(json.loads(self.path.read_text())["tasks"][0]["status"], "done")

    def test_superseded_helper_does_not_hold_a_merged_parent(self) -> None:
        state = self.zero_open_state()
        state["tasks"].append({**self.helpers[2], "id": "CLOSED-HELPER", "status": "superseded"})
        self.path.write_text(json.dumps(state))
        env = {**self.env, "TASK_RESUME_BLOCKER_FINGERPRINT": EMPTY_OPEN_BLOCKER_FINGERPRINT}
        self.execute("resume-blocked", "acceptance", "The helper was closed as no longer needed", env=env)
        task = json.loads(self.path.read_text())["tasks"][0]
        self.assertEqual(task["status"], "acceptance")
        self.assertNotIn("acceptance_evidence", task)

    def test_multi_open_merged_resume_needs_the_exact_declared_count_and_fingerprint(self) -> None:
        state = self.multi_open_state(2)
        fingerprint, count = self.fingerprint_of(state["blockers"], self.task["id"])
        self.assertEqual(count, 2)
        only_first = self.fingerprint_of(self.state["blockers"], self.task["id"])[0]
        third = {"task_id": self.task["id"], "owner": "Claude", "waiting_for": "Codex", "status": "open",
                 "message": "Added after the observation", "created_at": "2026-10-30T00:00:00Z"}
        undeclared = "allows at most one open blocker unless the Supervisor"
        count_drift = "Open blocker count changed"
        set_drift = "Open blockers changed after the Supervisor observation"
        cases = {
            # Without a declared count two or more stay rejected (the Chair route never declares one).
            "no_declared_count": ({"TASK_RESUME_OPEN_BLOCKER_COUNT": None}, None, undeclared),
            "blank_declared_count": ({"TASK_RESUME_OPEN_BLOCKER_COUNT": ""}, None, undeclared),
            "count_too_low": ({"TASK_RESUME_OPEN_BLOCKER_COUNT": "1"}, None, count_drift),
            "count_too_high": ({"TASK_RESUME_OPEN_BLOCKER_COUNT": "3"}, None, count_drift),
            "count_not_a_number": ({"TASK_RESUME_OPEN_BLOCKER_COUNT": "all"}, None, count_drift),
            "fingerprint_of_one": ({"TASK_RESUME_BLOCKER_FINGERPRINT": only_first}, None, set_drift),
            "blocker_added_after_observation": ({}, "add", set_drift),
            "blocker_edited_after_observation": ({}, "edit", set_drift),
            "blocker_resolved_after_observation": ({}, "resolve", count_drift),
            "codex_actor": ({"AI_NAME": "Codex"}, None, "Only Supervisor"),
            "helper": ({"TASK_RESUME_HELPER_ID": self.helpers[2]["id"]}, None, "cannot use a helper"),
            # The other locked guards still apply with several open blockers.
            "unmerged": ({}, {"merge_sha": None}, "independently reviewed"),
            "ci_red": ({}, {"ci_status": "failure"}, "independently reviewed"),
            "evidence_complete": ({}, {"acceptance_evidence": {key: "ref" for key in self.task["required_acceptance"]}},
                                  "outstanding required acceptance"),
            "pending_review_request": ({}, {"acceptance_review_request": {"state": "pending"}},
                                       "acceptance review request"),
            "open_helper": ({}, "open_helper", "unfinished unblock helper"),
        }
        for kind, (env_changes, drift, expected) in cases.items():
            with self.subTest(kind=kind):
                env = {**self.env, "TASK_RESUME_BLOCKER_FINGERPRINT": fingerprint,
                       "TASK_RESUME_OPEN_BLOCKER_COUNT": "2", **env_changes}
                env = {key: value for key, value in env.items() if value is not None}
                board = copy.deepcopy(state)
                if drift == "add":
                    board["blockers"].append(third)
                    env["TASK_RESUME_OPEN_BLOCKER_COUNT"] = "3"
                if drift == "edit":
                    board["blockers"][1]["message"] = "Edited after the observation"
                if drift == "resolve":
                    board["blockers"][1]["status"] = "resolved"
                if drift == "open_helper":
                    board["tasks"].append({**self.helpers[2], "id": "OPEN-HELPER", "status": "in_progress"})
                if isinstance(drift, dict):
                    board["tasks"][0].update(drift)
                    board["tasks"][0] = {key: value for key, value in board["tasks"][0].items() if value is not None}
                reason = self.assert_rejected("resume-blocked", "acceptance", "Invalid multi-open resume",
                                              env=env, state=board)
                self.assertIn(expected, reason)
        # A declared count must also match when zero or one blocker is open.
        env = {**self.env, "TASK_RESUME_OPEN_BLOCKER_COUNT": "2"}
        reason = self.assert_rejected("resume-blocked", "acceptance", "Count drift", env=env)
        self.assertIn(count_drift, reason)

    def noncanonical_state(self) -> tuple[dict, dict]:
        """A reviewed validation task: nothing merged, one key already recorded in acceptance, two open blockers."""
        state = self.multi_open_state(2)
        task = state["tasks"][0]
        task.update(task_class="validation", mutates_canonical=False, candidate_sha="not_applicable",
                    candidate_branch="not_applicable", reviewed_sha="not_applicable", merge_sha="not_applicable",
                    acceptance_evidence={self.task["required_acceptance"][0]: "audit.json#0"})
        for key in ("ci_sha", "ci_status", "pr_url", "candidate_review_handoff"):
            task.pop(key, None)
        identity = {
            "task_id": task["id"], "candidate_sha": "not_applicable", "candidate_generation": task["candidate_generation"],
            "reviewed_sha": "not_applicable", "merge_sha": "not_applicable", "reviewer": task["reviewer"],
            "owner": task["owner"], "mutates_canonical": False, "required_acceptance": list(task["required_acceptance"]),
            "recorded_acceptance": [self.task["required_acceptance"][0]],
        }
        fingerprint = self.fingerprint_of(state["blockers"], task["id"])[0]
        env = {**self.env, "TASK_RESUME_ACCEPTANCE_IDENTITY_JSON": json.dumps(identity),
               "TASK_RESUME_BLOCKER_FINGERPRINT": fingerprint, "TASK_RESUME_OPEN_BLOCKER_COUNT": "2"}
        return state, env

    def test_reviewed_noncanonical_task_resumes_to_acceptance_for_the_supervisor_only(self) -> None:
        from control_plane.domain.unblock_resolution import merged_acceptance_resume_identity
        state, env = self.noncanonical_state()
        # The Chair's identity (merged candidates only) still has no route for it.
        self.assertIsNone(merged_acceptance_resume_identity(state["tasks"][0]))
        self.path.write_text(json.dumps(state))
        self.execute("resume-blocked", "acceptance", "Hosted evidence for the remaining validation key", env=env)
        after = json.loads(self.path.read_text()); task = after["tasks"][0]
        self.assertEqual(task["status"], "acceptance")
        self.assertEqual((task["candidate_sha"], task["reviewed_sha"], task["merge_sha"]), ("not_applicable",) * 3)
        self.assertEqual(task["acceptance_evidence"], state["tasks"][0]["acceptance_evidence"])
        self.assertEqual([row["status"] for row in after["blockers"][:2]], ["resolved", "resolved"])
        keys = self.task["required_acceptance"]
        self.execute("record-acceptance", "Reviewer records the remaining keys", env={
            **self.base_env, "AI_NAME": "Claude2",
            "ACCEPTANCE_EVIDENCE_JSON": json.dumps({key: f"audit.json#{index}" for index, key in enumerate(keys) if index})})
        self.assertEqual(json.loads(self.path.read_text())["tasks"][0]["status"], "done")

    def test_noncanonical_resume_keeps_its_guards(self) -> None:
        cases = {
            "never_reached_acceptance": {"acceptance_evidence": None},
            "evidence_complete": {"acceptance_evidence": {key: "ref" for key in self.task["required_acceptance"]}},
            "evidence_outside_required": {"acceptance_evidence": {"fifth_gate": "ref"}},
            "canonical_task": {"mutates_canonical": True},
            "merged_sha_on_noncanonical": {"merge_sha": "c" * 40},
            "reviewed_sha_missing": {"reviewed_sha": None},
            "self_review": {"reviewer": "Claude"},
            "release_gate": {"task_class": "release"},
            "external_gate": {"external_gate": True},
            "generation_missing": {"candidate_generation": None},
        }
        for kind, changes in cases.items():
            with self.subTest(kind=kind):
                state, env = self.noncanonical_state()
                state["tasks"][0].update(changes)
                state["tasks"][0] = {k: v for k, v in state["tasks"][0].items() if v is not None}
                self.assert_rejected("resume-blocked", "acceptance", "Invalid noncanonical resume", env=env, state=state)
        # Identity drift (e.g. another key recorded after the observation) is refused too.
        state, env = self.noncanonical_state()
        state["tasks"][0]["acceptance_evidence"][self.task["required_acceptance"][1]] = "late.json"
        reason = self.assert_rejected("resume-blocked", "acceptance", "Drifted noncanonical resume", env=env, state=state)
        self.assertIn("identity changed", reason)

    def test_declared_count_does_not_widen_candidate_ci_recovery(self) -> None:
        from control_plane.domain.chair_policy import CANDIDATE_CI_RECOVERY_IDENTITY_KEYS
        ci_task = {k: v for k, v in self.task.items() if k not in ("reviewed_sha", "merge_sha")}
        ci_task.update(ci_status="success", pr_url="https://github.com/acme/fleet/pull/31",
                       candidate_review_handoff={k: self.task[k] for k in (
                           "owner", "reviewer", "candidate_sha", "candidate_branch", "candidate_generation")})
        state = self.multi_open_state(2); state["tasks"][0] = ci_task
        fingerprint = self.fingerprint_of(state["blockers"], self.task["id"])[0]
        reason = self.assert_rejected("resume-blocked", "in_progress", "Multi-open CI recovery", state=state, env={
            **self.base_env, "AI_NAME": "Supervisor", "TASK_RESUME_BASIS": "candidate_ci_recovered",
            "TASK_RESUME_CANDIDATE_IDENTITY_JSON": json.dumps({k: ci_task[k] for k in CANDIDATE_CI_RECOVERY_IDENTITY_KEYS}),
            "TASK_RESUME_CHAIR_PR_URL": ci_task["pr_url"], "TASK_RESUME_DEPENDS_ON_JSON": "[]",
            "TASK_RESUME_DEPENDENCY_DONE_STATUSES": '["done"]', "TASK_RESUME_OPEN_BLOCKER_COUNT": "2",
            "TASK_RESUME_BLOCKER_FINGERPRINT": fingerprint, "CANDIDATE_HEAD_SHA": ci_task["candidate_sha"],
            "CANDIDATE_BRANCH": ci_task["candidate_branch"], "PR_URL": ci_task["pr_url"], "CANDIDATE_CI_STATUS": "success"})
        self.assertIn("Candidate CI recovery requires exactly one open blocker", reason)

    def test_stale_unmerged_red_gated_or_unauthorized_resume_has_no_side_effects(self) -> None:
        second = {"task_id": self.task["id"], "owner": "Claude", "waiting_for": "Codex", "status": "open",
                  "message": "Second protected blocker", "created_at": "2026-10-27T01:00:00Z"}
        dependency = {"id": "DEP-A", "title": "Dependency", "phase": "test", "owner": "Codex", "reviewer": "Claude",
                      "status": "in_progress", "depends_on": [], "artifacts": [], "acceptance": [], "next": "Open"}
        open_helper = {**self.helpers[2], "id": "OPEN-HELPER", "status": "in_progress"}
        cases = {
            "codex_actor": ({"AI_NAME": "Codex"}, {}),
            "owner_actor": ({"AI_NAME": "Claude"}, {}),
            "no_basis": ({"TASK_RESUME_BASIS": None}, {}),
            "other_basis": ({"TASK_RESUME_BASIS": "runtime_evidence"}, {}),
            "helper": ({"TASK_RESUME_HELPER_ID": self.helpers[2]["id"]}, {}),
            "merge_observation": ({"MERGE_SHA": "c" * 40}, {}),
            "head_observation": ({"CANDIDATE_HEAD_SHA": self.task["candidate_sha"]}, {}),
            "ci_observation": ({"CANDIDATE_CI_STATUS": "success"}, {}),
            "missing_identity": ({"TASK_RESUME_ACCEPTANCE_IDENTITY_JSON": None}, {}),
            "missing_fingerprint": ({"TASK_RESUME_BLOCKER_FINGERPRINT": None}, {}),
            "missing_dependencies": ({"TASK_RESUME_DEPENDS_ON_JSON": None}, {}),
            "generation_drift": ({}, {"candidate_generation": "new-generation"}),
            "candidate_drift": ({}, {"candidate_sha": "e" * 40}),
            "branch_drift": ({}, {"candidate_branch": "claude/other"}),
            "owner_drift": ({}, {"owner": "Gemini"}),
            "unmerged": ({}, {"merge_sha": None}),
            "merge_not_full_sha": ({}, {"merge_sha": "2f16b4f12ddd"}),
            "review_missing": ({}, {"reviewed_sha": None}),
            "review_other_sha": ({}, {"reviewed_sha": "e" * 40}),
            "self_review": ({}, {"reviewer": "Claude"}),
            "ci_pending": ({}, {"ci_status": "running"}),
            "ci_red": ({}, {"ci_status": "failure"}),
            "ci_other_sha": ({}, {"ci_sha": "e" * 40}),
            "evidence_complete": ({}, {"acceptance_evidence": {key: "ref" for key in self.task["required_acceptance"]}}),
            "evidence_added_after_snapshot": ({}, {"acceptance_evidence": {self.task["required_acceptance"][0]: "ref"}}),
            "no_required_acceptance": ({}, {"required_acceptance": []}),
            "external_gate": ({}, {"external_gate": True}),
            "release_gate": ({}, {"task_class": "release", "mutates_canonical": False}),
            "noncanonical": ({}, {"mutates_canonical": False}),
            "reopened_review": ({}, {"acceptance_review_request": {"state": "reopened"}}),
            "already_done": ({}, {"status": "done"}),
            "already_acceptance": ({}, {"status": "acceptance"}),
            "source_phase": ({}, {"status": "in_progress"}),
        }
        for kind, (env_changes, task_changes) in cases.items():
            with self.subTest(kind=kind):
                env = {**self.env, **env_changes}
                env = {key: value for key, value in env.items() if value is not None}
                state = copy.deepcopy(self.state)
                state["tasks"][0].update(task_changes)
                state["tasks"][0] = {key: value for key, value in state["tasks"][0].items() if value is not None}
                self.assert_rejected("resume-blocked", "acceptance", "Invalid merged resume", env=env, state=state)
        # A fresh, stable zero-open snapshot is now admitted (see the zero-open test
        # below); a zero/one count that changed after the observation is not.
        cases = ("second_blocker", "edited_blocker", "one_to_zero_after_observation", "zero_to_one_after_observation",
                 "zero_missing_fingerprint", "zero_blank_fingerprint", "zero_wrong_fingerprint",
                 "dependency_regressed", "open_helper")
        for kind in cases:
            with self.subTest(kind=kind):
                state = copy.deepcopy(self.state); env = dict(self.env)
                if kind == "second_blocker":
                    state["blockers"].append(second)
                    # Stable since observation: the fingerprint covers both.
                    env["TASK_RESUME_BLOCKER_FINGERPRINT"] = self.fingerprint_of(state["blockers"], self.task["id"])[0]
                if kind == "edited_blocker":
                    state["blockers"][0]["message"] = "Different blocker"
                if kind == "one_to_zero_after_observation":
                    # Observed with one open blocker; it was resolved before the locked reread.
                    state["blockers"][0]["status"] = "resolved"
                if kind.startswith("zero_"):
                    # Observed with zero open blockers; the board stays at zero below unless it drifts.
                    state["blockers"][0]["status"] = "resolved"
                    env["TASK_RESUME_BLOCKER_FINGERPRINT"] = EMPTY_OPEN_BLOCKER_FINGERPRINT
                if kind == "zero_to_one_after_observation":
                    state["blockers"].append(second)
                if kind == "zero_missing_fingerprint":
                    env.pop("TASK_RESUME_BLOCKER_FINGERPRINT")
                if kind == "zero_blank_fingerprint":
                    env["TASK_RESUME_BLOCKER_FINGERPRINT"] = ""
                if kind == "zero_wrong_fingerprint":
                    env["TASK_RESUME_BLOCKER_FINGERPRINT"] = self.fingerprint_of(self.state["blockers"], self.task["id"])[0]
                if kind == "dependency_regressed":
                    state["tasks"][0]["depends_on"] = ["DEP-A"]; state["tasks"].append(dependency)
                    env["TASK_RESUME_DEPENDS_ON_JSON"] = '["DEP-A"]'
                if kind == "open_helper":
                    state["tasks"].append(open_helper)
                self.assert_rejected("resume-blocked", "acceptance", "Invalid merged resume", env=env, state=state)
        # The new basis cannot target a non-acceptance status either.
        for status in ("in_progress", "todo", "backlog"):
            with self.subTest(status=status):
                self.assert_rejected("resume-blocked", status, "Mismatched status", env=self.env)

    def reopened_request(self, task: dict, **changes: str) -> dict:
        """A resolved request as request-acceptance-review then reopen leave it."""
        return {"task_id": task["id"], "candidate_sha": task["candidate_sha"],
                "candidate_generation": task["candidate_generation"], "reviewed_sha": task["reviewed_sha"],
                "merge_sha": task["merge_sha"], "reviewer": task["reviewer"], "request_id": "r" * 32,
                "state": "reopened", "requested_by": "Supervisor", "requested_at": "2026-10-20T00:00:00Z",
                "reason": "Earlier candidate", "evidence_ref": "audit.json", "resolved_by": task["reviewer"],
                "resolved_at": "2026-10-20T00:01:00Z", "resolution": "Reopened for repair", **changes}

    def test_reopened_review_of_a_replaced_candidate_does_not_block_merged_resume(self) -> None:
        # The reviewer reopened an earlier candidate; a new one was then reviewed, green and merged.
        # clear_candidate_evidence keeps the reopened request as history on the task.
        earlier = {"candidate_sha": "b" * 40, "candidate_generation": "earlier-generation", "merge_sha": "d" * 40}
        for kind, changes in (("all_fields_differ", earlier),
                              ("generation_only_differs", {"candidate_generation": "earlier-generation"}),
                              ("merge_only_differs", {"merge_sha": "d" * 40})):
            with self.subTest(kind=kind):
                self.log.unlink(missing_ok=True)
                state = copy.deepcopy(self.state)
                request = self.reopened_request(self.task, **changes)
                state["tasks"][0]["acceptance_review_request"] = request
                self.path.write_text(json.dumps(state))
                self.execute("resume-blocked", "acceptance", "Runtime evidence for the merged candidate")
                task = json.loads(self.path.read_text())["tasks"][0]
                self.assertEqual(task["status"], "acceptance")
                # The history is kept as it was, not rewritten or cleared.
                self.assertEqual(task["acceptance_review_request"], request)
                logs = [json.loads(line) for line in self.log.read_text().splitlines()]
                self.assertEqual([row["type"] for row in logs], ["blocked_task_resumed"])

    def test_reopened_review_of_this_candidate_or_without_identity_still_blocks(self) -> None:
        cases = {
            "reopened_this_candidate": self.reopened_request(self.task),
            "reopened_without_identity": {"state": "reopened"},
            "reopened_missing_generation": self.reopened_request(self.task, candidate_generation=""),
            "reopened_missing_merge": {**self.reopened_request(self.task, candidate_sha="b" * 40), "merge_sha": None},
            "pending_for_earlier_candidate": self.reopened_request(self.task, state="pending", candidate_sha="b" * 40),
            "unknown_state": self.reopened_request(self.task, state="withdrawn", candidate_sha="b" * 40),
            "not_a_dict": "reopened",
        }
        for kind, request in cases.items():
            with self.subTest(kind=kind):
                state = copy.deepcopy(self.state)
                state["tasks"][0]["acceptance_review_request"] = request
                reason = self.assert_rejected("resume-blocked", "acceptance", "Reopened review", env=self.env, state=state)
                self.assertIn("cannot override an acceptance review request", reason)

    def test_reopened_review_of_an_earlier_noncanonical_generation_does_not_block(self) -> None:
        state, env = self.noncanonical_state()
        task = state["tasks"][0]
        task["acceptance_review_request"] = self.reopened_request(task, candidate_generation="earlier-generation")
        self.path.write_text(json.dumps(state))
        self.execute("resume-blocked", "acceptance", "Hosted evidence for the remaining validation key", env=env)
        self.assertEqual(json.loads(self.path.read_text())["tasks"][0]["status"], "acceptance")
        # The same generation reopened stays with the reviewer.
        self.log.unlink(missing_ok=True)
        state, env = self.noncanonical_state()
        state["tasks"][0]["acceptance_review_request"] = self.reopened_request(state["tasks"][0])
        reason = self.assert_rejected("resume-blocked", "acceptance", "Reopened noncanonical", env=env, state=state)
        self.assertIn("cannot override an acceptance review request", reason)


if __name__ == "__main__":
    unittest.main()


class FinishedReviewWaitTests(unittest.TestCase):
    """waiting_for ends with the handoff that settles it, and only then."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="finished-review-wait-")
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "ai-status.json"
        for key, value in {
            "ROOT": self.root, "STATUS_FILE": self.path, "LOG_FILE": self.root / "ai-activity-log.jsonl",
            "TASK_ARCHIVE_FILE": self.root / "ai-task-archive.jsonl",
            "CURRENT_WORK_FILE": self.root / "current-work.md", "DASHBOARD_DIR": self.root / "dashboard",
            "resolve_full_commit_sha": lambda value: value,
        }.items():
            mock.patch.object(ai_status, key, value).start()
        self.addCleanup(mock.patch.stopall)
        self.sha = FROZEN_C073_TASK["candidate_sha"]

    def write(self, **fields: object) -> None:
        state = ai_status.default_state()
        state.update(tasks=[{**copy.deepcopy(FROZEN_C073_TASK), **fields}], agents=[], handoffs=[], blockers=[])
        self.path.write_text(json.dumps(state), encoding="utf-8")

    def board(self) -> dict:
        state = json.loads(self.path.read_text(encoding="utf-8"))
        state.pop("updated_at")
        return state

    def task(self) -> dict:
        return self.board()["tasks"][0]

    def execute(self, actor: str, command: str, *args: str, **env: str) -> None:
        with mock.patch.dict(os.environ, {"AI_NAME": actor, **env}, clear=True):
            ai_status.execute_command(command, list(args))

    def block_then_hand_off(self) -> None:
        task_id = FROZEN_C073_TASK["id"]
        self.execute("Claude", "blocker", task_id, "Waiting for a decision", "Gemini")
        self.assertEqual((self.task()["status"], self.task()["waiting_for"]), ("blocked", "Gemini"))
        self.execute("Claude", "handoff", task_id, "Claude2", "Ready",
                     CANDIDATE_SHA=self.sha, CANDIDATE_BRANCH=FROZEN_C073_TASK["candidate_branch"])
        self.assertEqual(self.task()["status"], "review")
        self.assertEqual([row["status"] for row in self.board()["blockers"]], ["resolved"])

    def test_handoff_ends_the_wait_and_the_reviewer_can_be_changed(self) -> None:
        for fields in ({}, {"mutates_canonical": False, "task_class": "verification"}):
            with self.subTest(**fields):
                self.write(eligible_agents={"owner": ["Claude"], "reviewer": ["Claude2", "Codex"]}, **fields)
                self.block_then_hand_off()
                self.assertNotIn("waiting_for", self.task())
                self.execute("Supervisor", "reassign", FROZEN_C073_TASK["id"], "Claude", "Codex", "Reviewer is busy")
                self.assertEqual(self.task()["reviewer"], "Codex")

    def test_handoff_keeps_the_wait_until_an_independent_hold_is_lifted(self) -> None:
        for hold in ("human_hold", "external_gate"):
            with self.subTest(hold=hold):
                self.write(**{hold: True})
                self.block_then_hand_off()
                self.assertEqual((self.task()[hold], self.task()["waiting_for"]), (True, "Gemini"))
                lifted = json.loads(self.path.read_text(encoding="utf-8"))
                del lifted["tasks"][0][hold]
                self.path.write_text(json.dumps(lifted), encoding="utf-8")
                self.execute("Supervisor", "sync")
                expected = {key: value for key, value in lifted["tasks"][0].items() if key != "waiting_for"}
                self.assertEqual(self.task(), expected)
                once = self.board()
                self.execute("Supervisor", "sync")
                self.assertEqual(self.board(), once)

    def test_handoff_recorded_only_by_a_receipt_must_match_the_candidate(self) -> None:
        self.assertNotIn("candidate_review_handoff", FROZEN_C073_TASK)
        for changes, kept in (({}, False), ({"candidate_generation": "newer"}, True),
                              ({"candidate_sha": "0" * 40}, True), ({"reviewed_sha": self.sha}, True)):
            with self.subTest(**changes):
                self.write(status="review", waiting_for="Gemini", **changes)
                self.execute("Supervisor", "sync")
                self.assertEqual("waiting_for" in self.task(), kept)


class DashboardMirrorRemovalTests(unittest.TestCase):
    """sync_dashboard must stop writing copies nobody serves."""

    def test_sync_does_not_copy_the_activity_log(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = pathlib.Path(tmpdir)
            dashboard = root / "dashboard"
            dashboard.mkdir()
            log = root / "ai-activity-log.jsonl"
            log.write_text('{"ts":"x"}\n', encoding="utf-8")

            with mock.patch.object(ai_status, "ROOT", root), \
                    mock.patch.object(ai_status, "DASHBOARD_DIR", dashboard), \
                    mock.patch.object(ai_status, "LOG_FILE", log):
                ai_status.sync_dashboard()

            self.assertFalse(
                (dashboard / "ai-activity-log.jsonl").exists(),
                "the activity log was mirrored again; the server reads the live file",
            )

    def test_sync_clears_a_mirror_left_by_an_older_build(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = pathlib.Path(tmpdir)
            dashboard = root / "dashboard"
            dashboard.mkdir()
            stale = dashboard / "ai-activity-log.jsonl"
            stale.write_text("stale snapshot\n", encoding="utf-8")

            with mock.patch.object(ai_status, "ROOT", root), \
                    mock.patch.object(ai_status, "DASHBOARD_DIR", dashboard):
                ai_status.sync_dashboard()

            self.assertFalse(
                stale.exists(),
                "a stale mirror survived; a static server here would serve a frozen snapshot",
            )

    def test_sync_leaves_the_dashboard_assets_alone(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = pathlib.Path(tmpdir)
            dashboard = root / "dashboard"
            dashboard.mkdir()
            asset = dashboard / "index.html"
            asset.write_text("<html></html>", encoding="utf-8")

            with mock.patch.object(ai_status, "ROOT", root), \
                    mock.patch.object(ai_status, "DASHBOARD_DIR", dashboard):
                ai_status.sync_dashboard()

            self.assertTrue(asset.exists(), "sync removed a dashboard asset")
