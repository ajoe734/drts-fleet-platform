from __future__ import annotations

from contextlib import redirect_stdout
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import datetime, timezone
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch


REPO = Path(__file__).resolve().parents[2]
DISPATCHER_PATH = REPO / "tools/task-dispatch/dispatch-voice-native-sip-gcp-20261130.py"
ROUTER_PATH = REPO / "tools/task-dispatch/route-voice-native-sip-reviewer-fallback-20261204.py"
MANIFEST_PATH = REPO / "tools/task-dispatch/manifests/voice-native-sip-gcp-20261130.json"
REAL_AI_STATUS_PATH = REPO / "tools/development-orchestrator/bin/ai_status.py"


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


dispatcher = _load("_test_uv_dispatcher_20261130", DISPATCHER_PATH)
router = _load("_test_uv_reviewer_fallback_20261204", ROUTER_PATH)

WAVE_SOURCE_SHA = "d6a1638e2a56f8ab8c60631863a91eb19add0692"
ROUTE_SOURCE_SHA = "1" * 40
ALT_ROUTE_SOURCE_SHA = "2" * 40
DEV_HEAD_SHA = "3" * 40
RAG3_CANDIDATE_SHA = "fdf7202060990a8bc81c5f7ae0c83ca272104902"
RAG3_ALT_CANDIDATE_SHA = "9" * 40
RAG3_GENERATION = "71a0f390b438427183a8fca41da32368"
NOW = datetime(2026, 12, 4, 15, 0, 0, tzinfo=timezone.utc)
FUTURE_TS = datetime(2026, 12, 10, 8, 0, 0, tzinfo=timezone.utc).timestamp()
PAST_TS = datetime(2026, 12, 4, 12, 0, 0, tzinfo=timezone.utc).timestamp()


@dataclass
class FakeRuntime:
    mutation_commands: dict = field(default_factory=dict)
    read_only_commands: dict = field(default_factory=dict)


def _sample_capabilities() -> dict:
    return {
        "providers": {
            "codex": {
                "auth_ready": True,
                "identity": {
                    "state": "auth_ready",
                    "fingerprint": "7ff5a5ee4a074337efa85de7",
                    "quota_pool": "codex:7ff5a5ee4a074337efa85de7:gpt-6.1-sol",
                    "provider_family": "codex",
                },
            },
            "codex2": {
                "auth_ready": True,
                "identity": {
                    "state": "auth_ready",
                    "fingerprint": "7dd7f7fd9f792c596f59a98e",
                    "quota_pool": "codex:7dd7f7fd9f792c596f59a98e:gpt-6.1-sol",
                    "provider_family": "codex",
                },
            },
            "claude": {
                "auth_ready": True,
                "identity": {
                    "state": "auth_ready",
                    "fingerprint": "a90ce4e4166b52db38f103ad",
                    "quota_pool": "claude:a90ce4e4166b52db38f103ad:claude-sonnet-5",
                    "provider_family": "claude",
                },
            },
            "claude2": {
                "auth_ready": True,
                "identity": {
                    "state": "auth_ready",
                    "fingerprint": "a90ce4e4166b52db38f103ad",
                    "quota_pool": "claude:a90ce4e4166b52db38f103ad:claude-sonnet-5",
                    "provider_family": "claude",
                },
            },
        }
    }


def _both_codex_quota_paused_state() -> dict:
    return {
        "provider_pauses": {
            "pool:codex:7ff5a5ee4a074337efa85de7:gpt-6.1-sol": {
                "kind": "quota",
                "reason": "usage limit reached",
                "paused_at": "2026-12-04T02:03:13Z",
                "resume_at": FUTURE_TS,
                "schema": 3,
                "lane_id": "codex",
                "scope": "quota_pool",
                "quota_pool": "codex:7ff5a5ee4a074337efa85de7:gpt-6.1-sol",
                "identity_fingerprint": "7ff5a5ee4a074337efa85de7",
                "resume_at_source": "reason_hint",
            },
            "pool:codex:7dd7f7fd9f792c596f59a98e:gpt-6.1-sol": {
                "kind": "quota",
                "reason": "usage limit reached",
                "paused_at": "2026-12-04T08:33:04Z",
                "resume_at": FUTURE_TS + 3600,
                "schema": 3,
                "lane_id": "codex2",
                "scope": "quota_pool",
                "quota_pool": "codex:7dd7f7fd9f792c596f59a98e:gpt-6.1-sol",
                "identity_fingerprint": "7dd7f7fd9f792c596f59a98e",
                "resume_at_source": "reason_hint",
            },
        }
    }


def _build_realistic_17_task_state(manifest: dict) -> dict:
    done_ids = {
        "UV-DESIGN-001", "UV-PBX-001", "UV-NATIVE-001", "UV-REC-001", "UV-RAG-001",
        "UV-PBX-002", "UV-NATIVE-002", "UV-REC-002", "UV-NATIVE-003", "UV-RAG-002",
    }
    tasks = []
    for raw in manifest["tasks"]:
        tid = raw["id"]
        meta = dispatcher.immutable_fields(manifest, raw, WAVE_SOURCE_SHA)
        record = {
            "id": tid,
            "owner": raw["owner"],
            "reviewer": raw["reviewer"],
            "status": raw["initial_status"],
            "next": f"Read {meta['task_spec_ref']} and run the specified checks.",
            "last_update": "2026-12-04T09:51:57Z",
            "candidate_lifecycle_version": 1,
            **meta,
        }
        if raw["external_gate"]:
            record["gate_reason"] = raw["gate_reason"]
            record["waiting_for"] = raw.get("waiting_for", raw["owner"])
        elif tid in done_ids:
            sha = "a" * 40
            record.update(
                status="done",
                candidate_sha=sha,
                candidate_branch=f"claude/{tid.lower()}",
                reviewed_sha=sha,
                ci_sha=sha,
                ci_status="success",
                merge_sha="b" * 40,
            )
        elif tid == "UV-RAG-003":
            record.update(
                owner="Gemini",
                reviewer="Codex2",
                status="review",
                candidate_sha=RAG3_CANDIDATE_SHA,
                candidate_branch="gemini/uv-rag-003",
                candidate_generation=RAG3_GENERATION,
                candidate_review_handoff={
                    "owner": "Gemini",
                    "reviewer": "Codex2",
                    "candidate_sha": RAG3_CANDIDATE_SHA,
                    "candidate_branch": "gemini/uv-rag-003",
                    "candidate_generation": RAG3_GENERATION,
                },
                pr_url="https://github.com/ajoe734/drts-fleet-platform/pull/3592",
                ci_run_url="https://github.com/ajoe734/drts-fleet-platform/actions/runs/47304903051/job/144945796339",
                ci_status="success",
                ci_sha=RAG3_CANDIDATE_SHA,
                worker_outcomes={
                    "gemini-20261204T090545Z-8179d6fc": {
                        "outcome": "advanced",
                        "command": "handoff",
                        "agent": "Gemini",
                        "role": "owner",
                        "candidate_sha": RAG3_CANDIDATE_SHA,
                        "candidate_generation": RAG3_GENERATION,
                        "summary": "UV-RAG-003 ready for independent review.",
                        "at": "2026-12-04T09:16:42Z",
                    }
                },
            )
        elif tid == "UV-RAG-004":
            record.update(owner="Gemini", reviewer="Codex2", status="backlog")
        elif tid == "UV-PBX-003":
            record.update(
                owner="Gemini2",
                reviewer="Codex2",
                status="backlog",
                depends_on=[*record["depends_on"], "UV-PBX-003-CALLBACK-CONSENT"],
                write_scopes=[*record["write_scopes"], "apps/voice-media-worker/src/server.ts"],
            )
        elif tid == "UV-PBX-004":
            record.update(
                owner="Gemini",
                reviewer="Codex2",
                status="backlog",
                depends_on=[*record["depends_on"], "UV-PBX-004-ADMISSION-KILL-SWITCH", "UV-PBX-004-DRAIN-WIRING"],
            )
        elif tid == "UV-NATIVE-004":
            record.update(owner="Gemini2", reviewer="Codex2", status="backlog")
        tasks.append(record)

    return {
        "version": 2,
        "execution_mode": "supervisor_managed_execution",
        "agents": [],
        "tasks": tasks,
        "handoffs": [
            {
                "task_id": "UV-RAG-003",
                "from": "Gemini",
                "to": "Codex2",
                "message": "Ready for review",
                "status": "pending",
                "created_at": "2026-12-04T09:16:42Z",
            }
        ],
        "blockers": [],
        "archived_task_ids": [],
    }


class ReviewerFallbackBaseTest(unittest.TestCase):
    def setUp(self) -> None:
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        self.state = _build_realistic_17_task_state(self.manifest)
        self.runtime_state = _both_codex_quota_paused_state()
        self.capabilities = _sample_capabilities()
        self.reassign_calls: list[tuple[list[str], dict[str, str | None]]] = []
        test = self

        class FakeExecutor:
            def __init__(self, runtime):
                self.runtime = runtime

            def execute_with_result(self, name, args):
                if name in self.runtime.read_only_commands:
                    return self.runtime.read_only_commands[name](deepcopy(test.state), args)
                draft = deepcopy(test.state)
                result = self.runtime.mutation_commands[name](draft, args)
                test.state = draft
                return result

        def fake_reassign(state: dict, args: list[str]) -> None:
            task_id, owner, reviewer, message = args
            if os.environ.get("AI_NAME") != "Supervisor":
                raise SystemExit("Only Supervisor can reassign a task")
            task = next(item for item in state["tasks"] if item["id"] == task_id)
            old_owner = task["owner"]
            old_reviewer = task["reviewer"]
            if os.environ.get("TASK_EXPECTED_OWNER") and os.environ["TASK_EXPECTED_OWNER"] != old_owner:
                raise SystemExit(f"{task_id} owner changed before reassignment")
            if os.environ.get("TASK_EXPECTED_REVIEWER") and os.environ["TASK_EXPECTED_REVIEWER"] != old_reviewer:
                raise SystemExit(f"{task_id} reviewer changed before reassignment")
            eligible = task["eligible_agents"]
            if owner not in eligible["owner"] or reviewer not in eligible["reviewer"]:
                raise ValueError("assigned role is outside task eligibility")
            if owner == reviewer:
                raise SystemExit("Reviewer cannot equal owner")
            task["owner"] = owner
            task["reviewer"] = reviewer
            task["next"] = message
            task["last_update"] = "2026-12-04T15:00:00Z"
            for handoff in state.get("handoffs", []):
                if handoff.get("task_id") == task_id and handoff.get("status") != "done":
                    if handoff.get("to") in {old_owner, old_reviewer} and handoff.get("to") not in {owner, reviewer}:
                        handoff["status"] = "done"
                        handoff["resolved_at"] = task["last_update"]
            handoff_to = os.environ.get("TASK_HANDOFF_TO")
            if handoff_to:
                state.setdefault("handoffs", []).append({
                    "task_id": task_id,
                    "from": os.environ.get("TASK_HANDOFF_FROM") or old_owner,
                    "to": handoff_to,
                    "message": message,
                    "status": "pending",
                    "created_at": task["last_update"],
                })
            test.reassign_calls.append((list(args), {
                "AI_NAME": os.environ.get("AI_NAME"),
                "TASK_EXPECTED_OWNER": os.environ.get("TASK_EXPECTED_OWNER"),
                "TASK_EXPECTED_REVIEWER": os.environ.get("TASK_EXPECTED_REVIEWER"),
                "TASK_HANDOFF_FROM": os.environ.get("TASK_HANDOFF_FROM"),
                "TASK_HANDOFF_TO": os.environ.get("TASK_HANDOFF_TO"),
                "TASK_REASSIGN_REOPEN": os.environ.get("TASK_REASSIGN_REOPEN"),
            }))

        self.board = SimpleNamespace(
            ROOT=self.root,
            TASK_ARCHIVE_FILE=self.root / "ai-task-archive.jsonl",
            TaskBoardCommandExecutor=FakeExecutor,
            _command_runtime=FakeRuntime,
            command_reassign=fake_reassign,
        )

    def task(self, task_id: str) -> dict:
        return next(item for item in self.state["tasks"] if item["id"] == task_id)


class OriginalWavePreservationTests(ReviewerFallbackBaseTest):
    def test_original_dispatcher_and_companion_dry_runs_succeed_unchanged(self) -> None:
        orig = subprocess.run(
            [sys.executable, str(DISPATCHER_PATH), "--dry-run"],
            cwd=REPO,
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(orig.returncode, 0, orig.stderr)
        self.assertIn("DRY RUN: 17 tasks from reviewed PR #3502", orig.stdout)

        comp = subprocess.run(
            [sys.executable, str(ROUTER_PATH), "--dry-run"],
            cwd=REPO,
            text=True,
            capture_output=True,
            check=False,
        )
        self.assertEqual(comp.returncode, 0, comp.stderr)
        self.assertIn("UV-CI-REVIEWER-FALLBACK-20261204", comp.stdout)
        for task_id in router.FALLBACK_ALLOWED_TASK_IDS:
            self.assertIn(task_id, comp.stdout)
        self.assertIn("--verify", comp.stdout)

    def test_unmodified_17_task_board_passes_readonly_verification(self) -> None:
        report = router.verify_board_readonly(
            self.board, self.manifest, WAVE_SOURCE_SHA, route_source_ref=ROUTE_SOURCE_SHA,
        )
        self.assertEqual(report["verified_wave_tasks"], 17)
        self.assertEqual(len(report["original_routing_tasks"]), 17)
        self.assertEqual(report["fallback_routed_tasks"], [])

    def test_verify_detects_rewritten_spec_digest_source_sha_dependencies_or_acceptance(self) -> None:
        base = deepcopy(self.state)
        mutations = [
            ("task_spec_sha256", "forged-digest", "conflicting task_spec_sha256"),
            ("source_commit", "f" * 40, "conflicting source_commit"),
            ("acceptance", ["tampered"], "conflicting acceptance"),
            ("required_acceptance", ["forged"], "conflicting required_acceptance"),
            ("depends_on", ["UV-RAG-002"], "dropped original depends_on"),
        ]
        for field_name, bad_value, pattern in mutations:
            with self.subTest(field=field_name):
                self.state = deepcopy(base)
                self.task("UV-RAG-003")[field_name] = bad_value
                with self.assertRaisesRegex(ValueError, pattern):
                    router.verify_board_readonly(
                        self.board, self.manifest, WAVE_SOURCE_SHA, route_source_ref=ROUTE_SOURCE_SHA,
                    )


class ValidFallbackRoutingTests(ReviewerFallbackBaseTest):
    def test_routes_review_task_uv_rag_003_preserving_candidate_ci_and_handoff_traceability(self) -> None:
        before_untouched = {
            t["id"]: deepcopy(t) for t in self.state["tasks"] if t["id"] != "UV-RAG-003"
        }
        rag3_before = deepcopy(self.task("UV-RAG-003"))

        result = router.apply_fallback_routing(
            self.board,
            self.manifest,
            WAVE_SOURCE_SHA,
            ROUTE_SOURCE_SHA,
            [
                router.FallbackRouteRequest(
                    task_id="UV-RAG-003",
                    target_reviewer="Claude2",
                    expected_status="review",
                    expected_owner="Gemini",
                    expected_reviewer="Codex2",
                    expected_candidate_sha=RAG3_CANDIDATE_SHA,
                    expected_candidate_generation=RAG3_GENERATION,
                )
            ],
            self.runtime_state,
            self.capabilities,
            now=NOW,
        )

        self.assertEqual(result["verified_wave_tasks"], 17)
        self.assertEqual(result["routed"][0]["reviewer"], "Claude2")
        rag3 = self.task("UV-RAG-003")
        self.assertEqual(rag3["status"], "review")
        self.assertEqual(rag3["owner"], "Gemini")
        self.assertEqual(rag3["reviewer"], "Claude2")
        self.assertEqual(rag3["eligible_agents"], router.fallback_eligible_agents())

        # Original immutable spec, candidate, CI, and owner delivery evidence remain byte-identical.
        for key in (*router.PRESERVED_BOARD_SPEC_KEYS, *router.PRESERVED_CANDIDATE_KEYS):
            self.assertEqual(rag3.get(key), rag3_before.get(key), f"mutated {key}")

        # Live candidate_review_handoff tracks new reviewer while keeping original candidate identity.
        self.assertEqual(
            rag3["candidate_review_handoff"],
            {
                "owner": "Gemini",
                "reviewer": "Claude2",
                "candidate_sha": RAG3_CANDIDATE_SHA,
                "candidate_branch": "gemini/uv-rag-003",
                "candidate_generation": RAG3_GENERATION,
            },
        )
        # Old pending handoff to Codex2 resolved; new pending handoff opened to Claude2.
        self.assertEqual(self.state["handoffs"][0]["status"], "done")
        self.assertEqual(self.state["handoffs"][1]["to"], "Claude2")
        self.assertEqual(self.state["handoffs"][1]["from"], "Gemini")
        self.assertEqual(self.state["handoffs"][1]["status"], "pending")

        # Audit provenance recorded accurately.
        audit = rag3["reviewer_fallback_routing"]
        self.assertEqual(audit["policy_id"], router.POLICY_ID)
        self.assertEqual(audit["route_source_commit"], ROUTE_SOURCE_SHA)
        self.assertEqual(audit["wave_source_commit"], WAVE_SOURCE_SHA)
        self.assertEqual(audit["initial_reviewer"], "Codex2")
        self.assertEqual(audit["previous_reviewer"], "Codex2")
        self.assertEqual(audit["fallback_reviewer"], "Claude2")
        self.assertEqual(audit["owner_model_family"], "gemini")
        self.assertEqual(audit["reviewer_model_family"], "claude")
        self.assertEqual(audit["candidate_sha_at_routing"], RAG3_CANDIDATE_SHA)
        self.assertEqual(audit["ci_status_at_routing"], "success")
        self.assertEqual(set(audit["codex_quota_pauses"]), {"codex", "codex2"})

        # All other 16 tasks are untouched.
        for tid, snap in before_untouched.items():
            self.assertEqual(self.task(tid), snap)

        # Read-only verify passes and reports exact narrow override.
        report = router.verify_board_readonly(
            self.board,
            self.manifest,
            WAVE_SOURCE_SHA,
            route_source_ref=ROUTE_SOURCE_SHA,
            require_routed={"UV-RAG-003"},
        )
        self.assertEqual(len(report["original_routing_tasks"]), 16)
        self.assertEqual([item["task_id"] for item in report["fallback_routed_tasks"]], ["UV-RAG-003"])

    def test_routes_all_five_open_internal_tasks_atomically_and_preserves_supervisor_expansions(self) -> None:
        pbx3_deps = list(self.task("UV-PBX-003")["depends_on"])
        pbx3_scopes = list(self.task("UV-PBX-003")["write_scopes"])
        pbx4_deps = list(self.task("UV-PBX-004")["depends_on"])

        requests = [
            router.FallbackRouteRequest(
                task_id="UV-RAG-003",
                target_reviewer="Claude2",
                expected_status="review",
                expected_owner="Gemini",
                expected_reviewer="Codex2",
                expected_candidate_sha=RAG3_CANDIDATE_SHA,
            ),
            router.FallbackRouteRequest(
                task_id="UV-RAG-004",
                target_reviewer="Claude",
                expected_status="backlog",
                expected_owner="Gemini",
                expected_reviewer="Codex2",
            ),
            router.FallbackRouteRequest(
                task_id="UV-PBX-003",
                target_reviewer="Claude",
                expected_status="backlog",
                expected_owner="Gemini2",
                expected_reviewer="Codex2",
            ),
            router.FallbackRouteRequest(
                task_id="UV-PBX-004",
                target_reviewer="Claude2",
                expected_status="backlog",
                expected_owner="Gemini",
                expected_reviewer="Codex2",
            ),
            router.FallbackRouteRequest(
                task_id="UV-NATIVE-004",
                target_reviewer="Claude",
                expected_status="backlog",
                expected_owner="Gemini2",
                expected_reviewer="Codex2",
            ),
        ]
        result = router.apply_fallback_routing(
            self.board,
            self.manifest,
            WAVE_SOURCE_SHA,
            ROUTE_SOURCE_SHA,
            requests,
            self.runtime_state,
            self.capabilities,
            now=NOW,
        )
        self.assertEqual(len(result["routed"]), 5)
        self.assertEqual(self.task("UV-PBX-003")["depends_on"], pbx3_deps)
        self.assertEqual(self.task("UV-PBX-003")["write_scopes"], pbx3_scopes)
        self.assertEqual(self.task("UV-PBX-004")["depends_on"], pbx4_deps)

        report = router.verify_board_readonly(
            self.board,
            self.manifest,
            WAVE_SOURCE_SHA,
            route_source_ref=ROUTE_SOURCE_SHA,
            require_routed=set(router.FALLBACK_ALLOWED_TASK_IDS),
        )
        self.assertEqual(len(report["original_routing_tasks"]), 12)
        self.assertEqual(len(report["fallback_routed_tasks"]), 5)

    def test_reroute_between_claude_lanes_preserves_initial_codex_reviewer_and_post_done_verify_passes(self) -> None:
        router.apply_fallback_routing(
            self.board,
            self.manifest,
            WAVE_SOURCE_SHA,
            ROUTE_SOURCE_SHA,
            [
                router.FallbackRouteRequest(
                    task_id="UV-RAG-003",
                    target_reviewer="Claude",
                    expected_status="review",
                    expected_owner="Gemini",
                    expected_reviewer="Codex2",
                    expected_candidate_sha=RAG3_CANDIDATE_SHA,
                )
            ],
            self.runtime_state,
            self.capabilities,
            now=NOW,
        )
        router.apply_fallback_routing(
            self.board,
            self.manifest,
            WAVE_SOURCE_SHA,
            ROUTE_SOURCE_SHA,
            [
                router.FallbackRouteRequest(
                    task_id="UV-RAG-003",
                    target_reviewer="Claude2",
                    expected_status="review",
                    expected_owner="Gemini",
                    expected_reviewer="Claude",
                    expected_candidate_sha=RAG3_CANDIDATE_SHA,
                )
            ],
            self.runtime_state,
            self.capabilities,
            now=NOW,
        )
        audit = self.task("UV-RAG-003")["reviewer_fallback_routing"]
        self.assertEqual(audit["initial_reviewer"], "Codex2")
        self.assertEqual(audit["previous_reviewer"], "Claude")
        self.assertEqual(audit["fallback_reviewer"], "Claude2")

        # After fallback-routed candidate completes review/merge/done, --verify still passes.
        self.task("UV-RAG-003").update(status="done", reviewed_sha=RAG3_CANDIDATE_SHA, merge_sha="c" * 40)
        report = router.verify_board_readonly(
            self.board,
            self.manifest,
            WAVE_SOURCE_SHA,
            route_source_ref=ROUTE_SOURCE_SHA,
            require_routed={"UV-RAG-003"},
        )
        self.assertEqual(report["fallback_routed_tasks"][0]["status"], "done")

    def test_does_not_resurrect_explicitly_invalidated_candidate_review_handoff(self) -> None:
        self.task("UV-RAG-003")["candidate_review_handoff"] = None
        router.apply_fallback_routing(
            self.board,
            self.manifest,
            WAVE_SOURCE_SHA,
            ROUTE_SOURCE_SHA,
            [
                router.FallbackRouteRequest(
                    task_id="UV-RAG-003",
                    target_reviewer="Claude2",
                    expected_status="review",
                    expected_owner="Gemini",
                    expected_reviewer="Codex2",
                    expected_candidate_sha=RAG3_CANDIDATE_SHA,
                )
            ],
            self.runtime_state,
            self.capabilities,
            now=NOW,
        )
        self.assertIsNone(self.task("UV-RAG-003")["candidate_review_handoff"])


class IndependenceAndCrossFamilyTests(ReviewerFallbackBaseTest):
    def test_rejects_owner_equals_reviewer_and_same_model_family_claude_lanes(self) -> None:
        for owner, target, pattern in (
            ("Claude", "Claude", "owner and fallback reviewer cannot be the same"),
            ("Claude", "Claude2", "must be cross-family"),
            ("Claude2", "Claude", "must be cross-family"),
            ("Gemini", "Gemini2", "fallback reviewer must be one of Claude, Claude2"),
            ("Gemini", "Codex", "fallback reviewer must be one of Claude, Claude2"),
        ):
            with self.subTest(owner=owner, target=target):
                self.state = _build_realistic_17_task_state(self.manifest)
                self.task("UV-RAG-004")["owner"] = owner
                before = deepcopy(self.state)
                with self.assertRaisesRegex(ValueError, pattern):
                    router.apply_fallback_routing(
                        self.board,
                        self.manifest,
                        WAVE_SOURCE_SHA,
                        ROUTE_SOURCE_SHA,
                        [
                            router.FallbackRouteRequest(
                                task_id="UV-RAG-004",
                                target_reviewer=target,
                                expected_status="backlog",
                                expected_owner=owner,
                                expected_reviewer="Codex2",
                            )
                        ],
                        self.runtime_state,
                        self.capabilities,
                        now=NOW,
                    )
                self.assertEqual(self.state, before)

    def test_verify_rejects_same_family_or_owner_equals_reviewer_on_board(self) -> None:
        router.apply_fallback_routing(
            self.board,
            self.manifest,
            WAVE_SOURCE_SHA,
            ROUTE_SOURCE_SHA,
            [
                router.FallbackRouteRequest(
                    task_id="UV-RAG-004",
                    target_reviewer="Claude2",
                    expected_status="backlog",
                    expected_owner="Gemini",
                    expected_reviewer="Codex2",
                )
            ],
            self.runtime_state,
            self.capabilities,
            now=NOW,
        )
        self.task("UV-RAG-004")["owner"] = "Claude"
        with self.assertRaisesRegex(ValueError, "shares model family claude"):
            router.verify_board_readonly(
                self.board, self.manifest, WAVE_SOURCE_SHA, route_source_ref=ROUTE_SOURCE_SHA,
            )
        self.task("UV-RAG-004")["owner"] = "Claude2"
        with self.assertRaisesRegex(ValueError, "owner equals reviewer"):
            router.verify_board_readonly(
                self.board, self.manifest, WAVE_SOURCE_SHA, route_source_ref=ROUTE_SOURCE_SHA,
            )


class ExternalGateAndCompletedTaskTests(ReviewerFallbackBaseTest):
    def test_rejects_external_gate_and_non_allowlisted_tasks_on_apply_and_verify(self) -> None:
        for task_id, status in (("UV-LIVE-001", "blocked"), ("UV-LIVE-002", "blocked"), ("UV-DESIGN-001", "done")):
            with self.subTest(apply_task=task_id):
                before = deepcopy(self.state)
                t = self.task(task_id)
                with self.assertRaisesRegex(ValueError, "outside the allowed narrow reviewer fallback list"):
                    router.apply_fallback_routing(
                        self.board,
                        self.manifest,
                        WAVE_SOURCE_SHA,
                        ROUTE_SOURCE_SHA,
                        [
                            router.FallbackRouteRequest(
                                task_id=task_id,
                                target_reviewer="Claude2",
                                expected_status=status,
                                expected_owner=t["owner"],
                                expected_reviewer=t["reviewer"],
                            )
                        ],
                        self.runtime_state,
                        self.capabilities,
                        now=NOW,
                    )
                self.assertEqual(self.state, before)

        # Even if someone forged fallback eligibility onto UV-LIVE-001 on the board, --verify fails closed.
        self.task("UV-LIVE-001")["eligible_agents"] = router.fallback_eligible_agents()
        with self.assertRaisesRegex(ValueError, "outside the allowed narrow reviewer fallback scope"):
            router.verify_board_readonly(
                self.board, self.manifest, WAVE_SOURCE_SHA, route_source_ref=ROUTE_SOURCE_SHA,
            )

    def test_rejects_already_accepted_reviewed_merged_or_non_open_allowlisted_tasks(self) -> None:
        for status in ("done", "acceptance", "integrating", "blocked"):
            with self.subTest(status=status):
                self.state = _build_realistic_17_task_state(self.manifest)
                self.task("UV-RAG-003")["status"] = status
                before = deepcopy(self.state)
                with self.assertRaisesRegex(ValueError, "is not open for reviewer fallback routing"):
                    router.apply_fallback_routing(
                        self.board,
                        self.manifest,
                        WAVE_SOURCE_SHA,
                        ROUTE_SOURCE_SHA,
                        [
                            router.FallbackRouteRequest(
                                task_id="UV-RAG-003",
                                target_reviewer="Claude2",
                                expected_status=status,
                                expected_owner="Gemini",
                                expected_reviewer="Codex2",
                                expected_candidate_sha=RAG3_CANDIDATE_SHA,
                            )
                        ],
                        self.runtime_state,
                        self.capabilities,
                        now=NOW,
                    )
                self.assertEqual(self.state, before)

        for key, value, pattern in (
            ("reviewed_sha", RAG3_CANDIDATE_SHA, "already has reviewed_sha"),
            ("merge_sha", "c" * 40, "already has merge_sha"),
            ("acceptance_evidence", {"bounded_repo_checks": "ok"}, "already has acceptance_evidence"),
            ("acceptance_review_request", {"state": "pending"}, "already has acceptance_review_request"),
        ):
            with self.subTest(evidence_key=key):
                self.state = _build_realistic_17_task_state(self.manifest)
                self.task("UV-RAG-003")[key] = value
                before = deepcopy(self.state)
                with self.assertRaisesRegex(ValueError, pattern):
                    router.apply_fallback_routing(
                        self.board,
                        self.manifest,
                        WAVE_SOURCE_SHA,
                        ROUTE_SOURCE_SHA,
                        [
                            router.FallbackRouteRequest(
                                task_id="UV-RAG-003",
                                target_reviewer="Claude2",
                                expected_status="review",
                                expected_owner="Gemini",
                                expected_reviewer="Codex2",
                                expected_candidate_sha=RAG3_CANDIDATE_SHA,
                            )
                        ],
                        self.runtime_state,
                        self.capabilities,
                        now=NOW,
                    )
                self.assertEqual(self.state, before)


class SourceVerificationTests(ReviewerFallbackBaseTest):
    def _prepare_source_tree(self) -> Path:
        for rel in (router.ROUTE_SCRIPT_REF, router.ROUTE_TEST_REF, router.DISPATCHER_REF):
            p = self.root / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(f"content:{rel}\n", encoding="utf-8")
        return self.root

    def test_verify_route_source_enforces_merged_fresh_dev_and_matching_blobs(self) -> None:
        repo = self._prepare_source_tree()

        def ok_git(_repo, cmd, *args):
            if cmd == "ls-remote":
                return f"{DEV_HEAD_SHA}\trefs/heads/dev"
            if cmd in {"cat-file", "merge-base"}:
                return ""
            if cmd == "hash-object":
                return "blob-ok"
            ref = args[-1]
            if ref == "refs/remotes/origin/dev":
                return DEV_HEAD_SHA
            return "blob-ok"

        with patch.object(router, "git", side_effect=ok_git):
            router.verify_route_source(repo, ROUTE_SOURCE_SHA)

        # Bad SHA format
        with self.assertRaisesRegex(ValueError, "full merged commit SHA"):
            router.verify_route_source(repo, "shortsha")

        # Stale origin/dev
        def stale_dev_git(_repo, cmd, *args):
            if cmd == "ls-remote":
                return f"{'f' * 40}\trefs/heads/dev"
            return ok_git(_repo, cmd, *args)

        with patch.object(router, "git", side_effect=stale_dev_git):
            with self.assertRaisesRegex(ValueError, "origin/dev is stale"):
                router.verify_route_source(repo, ROUTE_SOURCE_SHA)

        # Unmerged route commit
        def unmerged_git(_repo, cmd, *args):
            if cmd == "merge-base":
                raise ValueError("git merge-base failed")
            return ok_git(_repo, cmd, *args)

        with patch.object(router, "git", side_effect=unmerged_git):
            with self.assertRaisesRegex(ValueError, "has not merged into origin/dev"):
                router.verify_route_source(repo, ROUTE_SOURCE_SHA)

        # Modified local blob
        def dirty_blob_git(_repo, cmd, *args):
            if cmd == "rev-parse" and args[-1] == f"{ROUTE_SOURCE_SHA}:{router.ROUTE_SCRIPT_REF}":
                return "different-merged-blob"
            return ok_git(_repo, cmd, *args)

        with patch.object(router, "git", side_effect=dirty_blob_git):
            with self.assertRaisesRegex(ValueError, "Local fallback source blob differs"):
                router.verify_route_source(repo, ROUTE_SOURCE_SHA)

    def test_verify_board_rejects_mismatched_route_source_commit_or_missing_audit_record(self) -> None:
        router.apply_fallback_routing(
            self.board,
            self.manifest,
            WAVE_SOURCE_SHA,
            ROUTE_SOURCE_SHA,
            [
                router.FallbackRouteRequest(
                    task_id="UV-RAG-003",
                    target_reviewer="Claude2",
                    expected_status="review",
                    expected_owner="Gemini",
                    expected_reviewer="Codex2",
                    expected_candidate_sha=RAG3_CANDIDATE_SHA,
                )
            ],
            self.runtime_state,
            self.capabilities,
            now=NOW,
        )
        with self.assertRaisesRegex(ValueError, "route_source_commit differs"):
            router.verify_board_readonly(
                self.board, self.manifest, WAVE_SOURCE_SHA, route_source_ref=ALT_ROUTE_SOURCE_SHA,
            )

        self.task("UV-RAG-003").pop("reviewer_fallback_routing")
        with self.assertRaisesRegex(ValueError, "requires auditable reviewer_fallback_routing record"):
            router.verify_board_readonly(
                self.board, self.manifest, WAVE_SOURCE_SHA, route_source_ref=ROUTE_SOURCE_SHA,
            )


class CandidateRaceAndAtomicityTests(ReviewerFallbackBaseTest):
    def test_rejects_candidate_sha_generation_status_owner_or_reviewer_drift(self) -> None:
        cases = [
            (
                "candidate_sha_changed",
                router.FallbackRouteRequest(
                    task_id="UV-RAG-003",
                    target_reviewer="Claude2",
                    expected_status="review",
                    expected_owner="Gemini",
                    expected_reviewer="Codex2",
                    expected_candidate_sha=RAG3_ALT_CANDIDATE_SHA,
                ),
                "candidate_sha changed",
            ),
            (
                "candidate_generation_changed",
                router.FallbackRouteRequest(
                    task_id="UV-RAG-003",
                    target_reviewer="Claude2",
                    expected_status="review",
                    expected_owner="Gemini",
                    expected_reviewer="Codex2",
                    expected_candidate_sha=RAG3_CANDIDATE_SHA,
                    expected_candidate_generation="stale-generation",
                ),
                "candidate_generation changed",
            ),
            (
                "status_changed",
                router.FallbackRouteRequest(
                    task_id="UV-RAG-003",
                    target_reviewer="Claude2",
                    expected_status="in_progress",
                    expected_owner="Gemini",
                    expected_reviewer="Codex2",
                    expected_candidate_sha=RAG3_CANDIDATE_SHA,
                ),
                "status changed",
            ),
            (
                "owner_changed",
                router.FallbackRouteRequest(
                    task_id="UV-RAG-003",
                    target_reviewer="Claude2",
                    expected_status="review",
                    expected_owner="Gemini2",
                    expected_reviewer="Codex2",
                    expected_candidate_sha=RAG3_CANDIDATE_SHA,
                ),
                "owner changed",
            ),
            (
                "reviewer_changed",
                router.FallbackRouteRequest(
                    task_id="UV-RAG-003",
                    target_reviewer="Claude2",
                    expected_status="review",
                    expected_owner="Gemini",
                    expected_reviewer="Codex",
                    expected_candidate_sha=RAG3_CANDIDATE_SHA,
                ),
                "reviewer changed",
            ),
        ]
        for label, req, pattern in cases:
            with self.subTest(case=label):
                before = deepcopy(self.state)
                with self.assertRaisesRegex(ValueError, pattern):
                    router.apply_fallback_routing(
                        self.board,
                        self.manifest,
                        WAVE_SOURCE_SHA,
                        ROUTE_SOURCE_SHA,
                        [req],
                        self.runtime_state,
                        self.capabilities,
                        now=NOW,
                    )
                self.assertEqual(self.state, before)

    def test_rejects_unexpected_candidate_appearing_on_open_backlog_task_and_rolls_back_batch(self) -> None:
        self.task("UV-RAG-004")["candidate_sha"] = RAG3_ALT_CANDIDATE_SHA
        before = deepcopy(self.state)
        with self.assertRaisesRegex(ValueError, "UV-RAG-004 candidate_sha changed"):
            router.apply_fallback_routing(
                self.board,
                self.manifest,
                WAVE_SOURCE_SHA,
                ROUTE_SOURCE_SHA,
                [
                    router.FallbackRouteRequest(
                        task_id="UV-RAG-003",
                        target_reviewer="Claude2",
                        expected_status="review",
                        expected_owner="Gemini",
                        expected_reviewer="Codex2",
                        expected_candidate_sha=RAG3_CANDIDATE_SHA,
                    ),
                    router.FallbackRouteRequest(
                        task_id="UV-RAG-004",
                        target_reviewer="Claude",
                        expected_status="backlog",
                        expected_owner="Gemini",
                        expected_reviewer="Codex2",
                        expected_candidate_sha="",
                    ),
                ],
                self.runtime_state,
                self.capabilities,
                now=NOW,
            )
        # Atomic rollback: UV-RAG-003 was not modified either.
        self.assertEqual(self.state, before)


class QuotaPauseVerificationTests(ReviewerFallbackBaseTest):
    def test_requires_active_quota_pause_on_both_codex_and_codex2(self) -> None:
        # Both active -> passes
        evidence = router.verify_codex_quota_pauses(self.runtime_state, self.capabilities, now=NOW)
        self.assertEqual(set(evidence), {"codex", "codex2"})

        # Only codex paused -> fails
        only_codex = {"provider_pauses": {"pool:codex:7ff5a5ee4a074337efa85de7:gpt-6.1-sol": self.runtime_state["provider_pauses"]["pool:codex:7ff5a5ee4a074337efa85de7:gpt-6.1-sol"]}}
        with self.assertRaisesRegex(ValueError, "missing active quota pause for: codex2"):
            router.verify_codex_quota_pauses(only_codex, self.capabilities, now=NOW)

        # Auth pause instead of quota pause -> fails
        auth_state = deepcopy(self.runtime_state)
        auth_state["provider_pauses"]["pool:codex:7dd7f7fd9f792c596f59a98e:gpt-6.1-sol"]["kind"] = "auth"
        with self.assertRaisesRegex(ValueError, "missing active quota pause for: codex2"):
            router.verify_codex_quota_pauses(auth_state, self.capabilities, now=NOW)

        # Expired quota pause -> fails
        expired_state = deepcopy(self.runtime_state)
        expired_state["provider_pauses"]["pool:codex:7ff5a5ee4a074337efa85de7:gpt-6.1-sol"]["resume_at"] = PAST_TS
        with self.assertRaisesRegex(ValueError, "missing active quota pause for: codex"):
            router.verify_codex_quota_pauses(expired_state, self.capabilities, now=NOW)

        # Stale quota_pool that no longer matches provider_capabilities -> fails
        mismatched_caps = deepcopy(self.capabilities)
        mismatched_caps["providers"]["codex2"]["identity"]["quota_pool"] = "codex:fresh-account:gpt-6.1-sol"
        with self.assertRaisesRegex(ValueError, "missing active quota pause for: codex2"):
            router.verify_codex_quota_pauses(self.runtime_state, mismatched_caps, now=NOW)

        # Shared quota pool covering both codex and codex2 -> passes
        shared_caps = deepcopy(self.capabilities)
        shared_pool = "codex:shared-account:gpt-6.1-sol"
        shared_caps["providers"]["codex"]["identity"]["quota_pool"] = shared_pool
        shared_caps["providers"]["codex2"]["identity"]["quota_pool"] = shared_pool
        shared_pause = {
            "provider_pauses": {
                f"pool:{shared_pool}": {
                    "kind": "quota",
                    "scope": "quota_pool",
                    "quota_pool": shared_pool,
                    "lane_id": "codex",
                    "paused_at": "2026-12-04T08:33:04Z",
                    "resume_at": FUTURE_TS,
                }
            }
        }
        shared_evidence = router.verify_codex_quota_pauses(shared_pause, shared_caps, now=NOW)
        self.assertEqual(shared_evidence["codex"]["pause_key"], f"pool:{shared_pool}")
        self.assertEqual(shared_evidence["codex2"]["pause_key"], f"pool:{shared_pool}")

    def test_rejects_when_target_fallback_reviewer_is_paused_or_not_auth_ready(self) -> None:
        paused_claude2 = deepcopy(self.runtime_state)
        paused_claude2["provider_pauses"]["pool:claude:a90ce4e4166b52db38f103ad:claude-sonnet-5"] = {
            "kind": "quota",
            "scope": "quota_pool",
            "quota_pool": "claude:a90ce4e4166b52db38f103ad:claude-sonnet-5",
            "lane_id": "claude",
            "paused_at": "2026-12-04T10:00:00Z",
            "resume_at": FUTURE_TS,
        }
        with self.assertRaisesRegex(ValueError, "Fallback reviewer Claude2 currently has an active provider pause"):
            router.apply_fallback_routing(
                self.board,
                self.manifest,
                WAVE_SOURCE_SHA,
                ROUTE_SOURCE_SHA,
                [
                    router.FallbackRouteRequest(
                        task_id="UV-RAG-003",
                        target_reviewer="Claude2",
                        expected_status="review",
                        expected_owner="Gemini",
                        expected_reviewer="Codex2",
                        expected_candidate_sha=RAG3_CANDIDATE_SHA,
                    )
                ],
                paused_claude2,
                self.capabilities,
                now=NOW,
            )

        unauth_caps = deepcopy(self.capabilities)
        unauth_caps["providers"]["claude2"]["auth_ready"] = False
        with self.assertRaisesRegex(ValueError, "Fallback reviewer Claude2 is not auth_ready"):
            router.apply_fallback_routing(
                self.board,
                self.manifest,
                WAVE_SOURCE_SHA,
                ROUTE_SOURCE_SHA,
                [
                    router.FallbackRouteRequest(
                        task_id="UV-RAG-003",
                        target_reviewer="Claude2",
                        expected_status="review",
                        expected_owner="Gemini",
                        expected_reviewer="Codex2",
                        expected_candidate_sha=RAG3_CANDIDATE_SHA,
                    )
                ],
                self.runtime_state,
                unauth_caps,
                now=NOW,
            )


class RealTaskBoardIntegrationTests(unittest.TestCase):
    def _setup_real_board(self, status_root: Path, module_name: str, manifest: dict):
        orch_dir = status_root / ".orchestrator"
        orch_dir.mkdir(parents=True, exist_ok=True)
        (orch_dir / "config.json").write_text(
            (REPO / "tools/development-orchestrator/config/config.example.json").read_text(encoding="utf-8"),
            encoding="utf-8",
        )
        cli_pauses = _both_codex_quota_paused_state()
        future = datetime.now(timezone.utc).timestamp() + 86400
        for pause in cli_pauses["provider_pauses"].values():
            pause["resume_at"] = future
        (orch_dir / "state.json").write_text(
            json.dumps(cli_pauses, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        (orch_dir / "provider_capabilities.json").write_text(
            json.dumps(_sample_capabilities(), ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        board = _load(module_name, REAL_AI_STATUS_PATH)
        state = board.default_state()
        state.update(_build_realistic_17_task_state(manifest))
        state_file = status_root / "ai-status.json"
        state_file.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
        return board, state_file

    def test_end_to_end_with_real_ai_status_executor_reassign_and_fallback_approve(self) -> None:
        manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        with TemporaryDirectory() as tmp:
            status_root = Path(tmp)
            # Isolate ambient worker dispatch variables so real TaskBoardCommandExecutor runs as Supervisor.
            clean_env = {
                "AI_STATUS_ROOT": str(status_root),
                "ORCH_STATUS_ROOT": str(status_root),
                "AI_NAME": "Supervisor",
                "ORCH_DISPATCH_ROLE": "",
                "ORCH_RUN_ID": "",
                "ORCH_DISPATCH_TASK_ID": "",
                "ORCH_DISPATCH_AGENT": "",
            }

            with patch.dict(os.environ, clean_env, clear=False):
                board, state_file = self._setup_real_board(status_root, "_test_real_ai_status_fallback", manifest)
                self.assertEqual(board.STATUS_FILE, state_file)
                runtime_state, capabilities = router.load_orchestrator_runtime(status_root)

                result = router.apply_fallback_routing(
                    board,
                    manifest,
                    WAVE_SOURCE_SHA,
                    ROUTE_SOURCE_SHA,
                    [
                        router.FallbackRouteRequest(
                            task_id="UV-RAG-003",
                            target_reviewer="Claude2",
                            expected_status="review",
                            expected_owner="Gemini",
                            expected_reviewer="Codex2",
                            expected_candidate_sha=RAG3_CANDIDATE_SHA,
                            expected_candidate_generation=RAG3_GENERATION,
                        )
                    ],
                    runtime_state,
                    capabilities,
                    now=NOW,
                )
                self.assertEqual(result["routed"][0]["reviewer"], "Claude2")

                persisted = json.loads(state_file.read_text(encoding="utf-8"))
                rag3 = next(t for t in persisted["tasks"] if t["id"] == "UV-RAG-003")
                self.assertTrue(board.candidate_review_handoff_is_current(rag3))
                self.assertEqual(rag3["ci_status"], "success")
                self.assertEqual(rag3["ci_sha"], RAG3_CANDIDATE_SHA)

                # Read-only verification passes on persisted canonical state.
                report = router.verify_board_readonly(
                    board,
                    manifest,
                    WAVE_SOURCE_SHA,
                    route_source_ref=ROUTE_SOURCE_SHA,
                    require_routed={"UV-RAG-003"},
                )
                self.assertEqual(report["verified_wave_tasks"], 17)
                self.assertEqual([item["task_id"] for item in report["fallback_routed_tasks"]], ["UV-RAG-003"])

                # Fallback reviewer Claude2 can now approve the exact locked candidate SHA.
                with patch.object(board, "git_commit_exists", return_value=True), patch.dict(
                    os.environ,
                    {"AI_NAME": "Claude2", "REVIEWED_SHA": RAG3_CANDIDATE_SHA},
                    clear=False,
                ):
                    board.execute_command("approve", ["UV-RAG-003", "Independent cross-family review approved."])

                after_approve = json.loads(state_file.read_text(encoding="utf-8"))
                rag3_after = next(t for t in after_approve["tasks"] if t["id"] == "UV-RAG-003")
                self.assertEqual(rag3_after["status"], "integrating")
                self.assertEqual(rag3_after["reviewed_sha"], RAG3_CANDIDATE_SHA)
                self.assertEqual(rag3_after["reviewer"], "Claude2")

                # Verification still passes after approval.
                report_after = router.verify_board_readonly(
                    board,
                    manifest,
                    WAVE_SOURCE_SHA,
                    route_source_ref=ROUTE_SOURCE_SHA,
                    require_routed={"UV-RAG-003"},
                )
                self.assertEqual(report_after["fallback_routed_tasks"][0]["status"], "integrating")

    def test_cli_apply_and_verify_roundtrip_on_isolated_real_board(self) -> None:
        manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        with TemporaryDirectory() as tmp:
            status_root = Path(tmp)
            clean_env = {
                "AI_STATUS_ROOT": str(status_root),
                "ORCH_STATUS_ROOT": str(status_root),
                "AI_NAME": "Supervisor",
                "ORCH_DISPATCH_ROLE": "",
                "ORCH_RUN_ID": "",
                "ORCH_DISPATCH_TASK_ID": "",
                "ORCH_DISPATCH_AGENT": "",
            }
            with patch.dict(os.environ, clean_env, clear=False):
                board, _state_file = self._setup_real_board(status_root, "_test_real_ai_status_cli", manifest)
                with (
                    patch.object(router.dispatcher, "verify_source", return_value=None),
                    patch.object(router, "verify_route_source", return_value=None),
                    patch.object(router.dispatcher, "load_board", return_value=board),
                ):
                    apply_buf = io.StringIO()
                    with redirect_stdout(apply_buf):
                        rc_apply = router.main([
                            "--apply",
                            "--source-ref", WAVE_SOURCE_SHA,
                            "--route-source-ref", ROUTE_SOURCE_SHA,
                            "--status-root", str(status_root),
                            "--task", "UV-RAG-003",
                            "--reviewer", "Claude2",
                            "--expected-status", "review",
                            "--expected-owner", "Gemini",
                            "--expected-reviewer", "Codex2",
                            "--expected-candidate-sha", RAG3_CANDIDATE_SHA,
                        ])
                    self.assertEqual(rc_apply, 0)
                    apply_payload = json.loads(apply_buf.getvalue())
                    self.assertEqual(apply_payload["routed"][0]["task_id"], "UV-RAG-003")
                    self.assertEqual(apply_payload["routed"][0]["reviewer"], "Claude2")

                    plan_file = status_root / "plan.json"
                    plan_file.write_text(
                        json.dumps([
                            {
                                "task_id": "UV-RAG-004",
                                "reviewer": "Claude",
                                "expected_status": "backlog",
                                "expected_owner": "Gemini",
                                "expected_reviewer": "Codex2",
                            }
                        ]),
                        encoding="utf-8",
                    )
                    plan_buf = io.StringIO()
                    with redirect_stdout(plan_buf):
                        rc_plan = router.main([
                            "--apply",
                            "--source-ref", WAVE_SOURCE_SHA,
                            "--route-source-ref", ROUTE_SOURCE_SHA,
                            "--status-root", str(status_root),
                            "--plan-json", str(plan_file),
                        ])
                    self.assertEqual(rc_plan, 0)
                    plan_payload = json.loads(plan_buf.getvalue())
                    self.assertEqual(plan_payload["routed"][0]["task_id"], "UV-RAG-004")

                    verify_buf = io.StringIO()
                    with redirect_stdout(verify_buf):
                        rc_verify = router.main([
                            "--verify",
                            "--source-ref", WAVE_SOURCE_SHA,
                            "--route-source-ref", ROUTE_SOURCE_SHA,
                            "--status-root", str(status_root),
                            "--require-routed", "UV-RAG-003",
                            "--require-routed", "UV-RAG-004",
                        ])
                    self.assertEqual(rc_verify, 0)
                    verify_payload = json.loads(verify_buf.getvalue())
                    self.assertEqual(verify_payload["verified_wave_tasks"], 17)
                    self.assertEqual(
                        [item["task_id"] for item in verify_payload["fallback_routed_tasks"]],
                        ["UV-RAG-003", "UV-RAG-004"],
                    )


if __name__ == "__main__":
    unittest.main()
