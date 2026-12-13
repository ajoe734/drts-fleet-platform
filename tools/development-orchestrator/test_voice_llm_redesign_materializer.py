from copy import deepcopy
from dataclasses import dataclass, field
import importlib.util
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch


REPO_ROOT = Path(__file__).resolve().parents[2]
SCRIPT = REPO_ROOT / "tools/task-dispatch/dispatch-voice-llm-redesign-20261207.py"
SPEC = importlib.util.spec_from_file_location("dispatch_voice_llm_redesign", SCRIPT)
dispatcher = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(dispatcher)

SOURCE = "a" * 40
OTHER_SHA = "b" * 40


@dataclass
class Runtime:
    mutation_commands: dict = field(default_factory=dict)


class VoiceLlmRedesignMaterializerTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        execution_doc = self.root / dispatcher.EXECUTION_REF
        execution_doc.parent.mkdir(parents=True)
        execution_doc.write_text(
            "### VCS-REGISTER-001\n\n### VCS-CONTRACT-001\n\n### VCS-STATE-001\n\n### VCS-DBQA-001\n",
            encoding="utf-8",
        )
        self.bootstrap_task = {
            "id": "VCS-REGISTER-001",
            "title": "Register wave",
            "work_package": "W0",
            "owner_role": "supervisor_registration",
            "reviewer_role": "independent_supervisor_registration",
            "priority": "P0",
            "depends_on": [],
            "task_spec_ref": f"{dispatcher.EXECUTION_REF}#vcs-register-001",
            "task_class": "implementation",
            "mutates_canonical": True,
            "initial_status": "backlog",
            "external_gate": False,
            "write_scopes": ["tools/task-dispatch/dispatch-voice-llm-redesign-20261207.py"],
            "artifacts": ["tools/task-dispatch/dispatch-voice-llm-redesign-20261207.py"],
            "deliverables": ["Thin adapter"],
            "acceptance": ["Atomic apply"],
            "required_acceptance": ["register_scoped_behavior"],
            "test_commands": ["python3 -m unittest"],
        }
        self.contract_task = {
            **self.bootstrap_task,
            "id": "VCS-CONTRACT-001",
            "title": "Freeze contracts",
            "work_package": "W1",
            "depends_on": ["VCS-REGISTER-001"],
            "task_spec_ref": f"{dispatcher.EXECUTION_REF}#vcs-contract-001",
            "write_scopes": ["packages/contracts/src/voice-agent-tools.ts"],
            "artifacts": ["packages/contracts/src/voice-agent-tools.ts"],
            "required_acceptance": ["contract_scoped_behavior"],
        }
        self.state_task = {
            **self.bootstrap_task,
            "id": "VCS-STATE-001",
            "title": "Multi-task persistence",
            "work_package": "W2",
            "depends_on": ["VCS-CONTRACT-001"],
            "task_spec_ref": f"{dispatcher.EXECUTION_REF}#vcs-state-001",
            "write_scopes": ["apps/api/src/modules/voice-booking/voice-session.service.ts"],
            "artifacts": ["apps/api/src/modules/voice-booking/voice-session.service.ts"],
            "required_acceptance": ["state_scoped_behavior"],
        }
        self.dbqa_task = {
            **self.bootstrap_task,
            "id": "VCS-DBQA-001",
            "title": "Real DB acceptance",
            "work_package": "W7",
            "depends_on": ["VCS-STATE-001"],
            "task_spec_ref": f"{dispatcher.EXECUTION_REF}#vcs-dbqa-001",
            "task_class": "verification",
            "mutates_canonical": False,
            "initial_status": "blocked",
            "external_gate": True,
            "gate_reason": "Requires authorized hosted DB environment and frozen candidate F",
            "write_scopes": [],
            "artifacts": ["docs/04-uat/target-voice-customer-service-acceptance.md"],
            "required_acceptance": ["frozen_release_candidate_identity", "dbqa_real_environment_evidence"],
        }
        self.manifest = {
            "wave_id": dispatcher.WAVE_ID,
            "design_source_pr": dispatcher.DESIGN_SOURCE_PR,
            "design_source_sha": dispatcher.DESIGN_SOURCE_SHA,
            "execution_ref": dispatcher.EXECUTION_REF,
            # Intentionally unsorted to verify topological ordering.
            "tasks": [self.dbqa_task, self.state_task, self.contract_task, self.bootstrap_task],
        }
        self.assignments = {
            "VCS-CONTRACT-001": ("Gemini", "Claude2"),
            "VCS-STATE-001": ("Claude", "Claude2"),
            "VCS-DBQA-001": ("Claude2", "Claude"),
        }
        self.bootstrap_record = {
            "id": "VCS-REGISTER-001",
            "owner": "Gemini",
            "reviewer": "Claude2",
            "status": "acceptance",
            "candidate_sha": "c" * 40,
            "merge_sha": "d" * 40,
        }
        self.state = {
            "execution_mode": "supervisor_managed_execution",
            "tasks": [deepcopy(self.bootstrap_record)],
        }
        test = self

        class Executor:
            def __init__(self, runtime):
                self.runtime = runtime

            def execute_with_result(self, name, args):
                draft = deepcopy(test.state)
                result = self.runtime.mutation_commands[name](draft, args)
                test.state = draft
                return result

        self.board = SimpleNamespace(
            ROOT=self.root,
            TASK_ARCHIVE_FILE=self.root / "ai-task-archive.jsonl",
            TaskBoardCommandExecutor=Executor,
            _command_runtime=Runtime,
            command_assign=self.assign,
        )

    def assign(self, state, args):
        task_id, owner, reviewer, title = args
        state["tasks"].append({
            "id": task_id,
            "owner": owner,
            "reviewer": reviewer,
            "title": title,
            **json.loads(os.environ["TASK_METADATA_JSON"]),
        })

    def validate(self):
        return dispatcher.validate_manifest(self.manifest, self.root, self.assignments)

    def apply(self):
        return dispatcher.apply_wave(self.board, self.manifest, self.validate(), SOURCE, self.assignments)

    def test_real_manifest_dry_run_validates_all_33_tasks(self):
        real_manifest = json.loads((REPO_ROOT / dispatcher.MANIFEST_REF).read_text(encoding="utf-8"))
        ordered = dispatcher.validate_manifest(real_manifest, REPO_ROOT)
        self.assertEqual(len(ordered), 33)
        self.assertEqual(ordered[0]["id"], "VCS-REGISTER-001")
        self.assertEqual(ordered[-1]["id"], "VCS-RELEASE-001")
        non_canonical = [task["id"] for task in ordered if not task["mutates_canonical"]]
        self.assertEqual(
            non_canonical,
            [
                "VCS-DBQA-001",
                "VCS-INTEGRATION-001",
                "VCS-JOURNEYQA-001",
                "VCS-TELEPHONY-001",
                "VCS-LANGGEOQA-001",
                "VCS-RELEASE-001",
            ],
        )

    def test_rejects_missing_dep_cycle_parallel_scope_overlap_and_bad_gate(self):
        self.contract_task["depends_on"] = ["VCS-MISSING-999"]
        with self.assertRaisesRegex(ValueError, "Missing in-wave dependency"):
            self.validate()

        self.contract_task["depends_on"] = ["VCS-STATE-001"]
        with self.assertRaisesRegex(ValueError, "Dependency cycle"):
            self.validate()
        self.contract_task["depends_on"] = ["VCS-REGISTER-001"]

        # Parallel write_scope overlap (directory prefix vs file)
        self.dbqa_task["depends_on"] = ["VCS-REGISTER-001"]
        self.dbqa_task["mutates_canonical"] = True
        self.dbqa_task["external_gate"] = False
        self.dbqa_task["initial_status"] = "backlog"
        self.dbqa_task["write_scopes"] = ["apps/api/src/modules/voice-booking/"]
        with self.assertRaisesRegex(ValueError, "Parallel write_scope conflict"):
            self.validate()

        # Non-canonical verification task must not declare write_scopes
        self.dbqa_task["mutates_canonical"] = False
        self.dbqa_task["external_gate"] = True
        self.dbqa_task["initial_status"] = "blocked"
        with self.assertRaisesRegex(ValueError, "empty write_scopes"):
            self.validate()
        self.dbqa_task["write_scopes"] = []

        # Missing gate_reason on external_gate=True
        self.dbqa_task["gate_reason"] = "  "
        with self.assertRaisesRegex(ValueError, "external gate_reason"):
            self.validate()
        self.dbqa_task["gate_reason"] = "Requires authorized hosted DB environment"

        # Canonical board file forbidden in write_scopes
        self.state_task["write_scopes"] = ["ai-status.json"]
        with self.assertRaisesRegex(ValueError, "canonical board state"):
            self.validate()

    def test_apply_skips_bootstrap_is_idempotent_and_detects_drift(self):
        res = self.apply()
        self.assertEqual(res["created"], ["VCS-CONTRACT-001", "VCS-STATE-001", "VCS-DBQA-001"])
        self.assertEqual(res["preserved"], [])

        # Bootstrap task must remain untouched
        self.assertEqual(self.state["tasks"][0], self.bootstrap_record)

        # Simulate active progress & legitimate reassignment on downstream tasks
        contract, state_rec, dbqa = self.state["tasks"][1:]
        self.assertEqual(contract["status"], "backlog")
        self.assertEqual(dbqa["status"], "blocked")
        self.assertEqual(dbqa["next"], self.dbqa_task["gate_reason"])
        for forbidden in dispatcher.FORBIDDEN_RUNTIME_FIELDS:
            self.assertNotIn(forbidden, contract)

        contract.update(status="review", owner="Claude", reviewer="Claude2", candidate_sha="e" * 40)
        before = deepcopy(self.state)
        rerun = self.apply()
        self.assertEqual(rerun["created"], [])
        self.assertEqual(set(rerun["preserved"]), {"VCS-CONTRACT-001", "VCS-STATE-001", "VCS-DBQA-001"})
        self.assertEqual(self.state, before)

        with self.assertRaisesRegex(ValueError, "conflicting source_commit"):
            dispatcher.verify_materialized(self.board, self.manifest, self.state, OTHER_SHA)

        contract = next(task for task in self.state["tasks"] if task["id"] == "VCS-CONTRACT-001")
        contract["task_spec_sha256"] = "tampered"
        with self.assertRaisesRegex(ValueError, "conflicting task_spec_sha256"):
            dispatcher.verify_materialized(self.board, self.manifest, self.state, SOURCE)

    def test_rejects_orch_dispatch_env_archived_ids_and_aborts_on_failure(self):
        with patch.dict(os.environ, {"ORCH_DISPATCH": "1"}):
            with self.assertRaisesRegex(ValueError, "ORCH_DISPATCH"):
                self.apply()

        self.board.TASK_ARCHIVE_FILE.write_text('{"id":"VCS-STATE-001"}\n', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "already archived"):
            self.apply()
        self.assertEqual(len(self.state["tasks"]), 1)
        self.board.TASK_ARCHIVE_FILE.unlink()

        def fail_second(state, args):
            if args[0] == "VCS-STATE-001":
                raise ValueError("simulated failure")
            self.assign(state, args)

        self.board.command_assign = fail_second
        with self.assertRaisesRegex(ValueError, "simulated failure"):
            self.apply()
        # Whole transaction aborted: only bootstrap remains
        self.assertEqual(len(self.state["tasks"]), 1)

    def test_verify_source_rejects_stale_origin_or_blob_mismatch(self):
        for rel in (dispatcher.SCRIPT_REF, dispatcher.MANIFEST_REF, dispatcher.EXECUTION_REF, dispatcher.PREVIOUS_DISPATCHER):
            target = self.root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.touch()
        manifest_path = self.root / dispatcher.MANIFEST_REF

        def fake_git(_repo, command, *args):
            if command == "ls-remote":
                return f"{OTHER_SHA}\trefs/heads/dev"
            if command in {"cat-file", "merge-base"}:
                return ""
            if command == "hash-object":
                return "local-blob"
            ref = args[-1]
            if ref == "refs/remotes/origin/dev":
                return OTHER_SHA
            if ref.startswith(f"{SOURCE}:{dispatcher.MANIFEST_REF}"):
                return "different-blob"
            return "local-blob"

        with patch.object(dispatcher, "git", side_effect=fake_git):
            with self.assertRaisesRegex(ValueError, "Local source blob differs"):
                dispatcher.verify_source(self.root, manifest_path, SOURCE)

    def test_verify_source_checks_design_source_merged_sha_ancestor(self):
        for rel in (dispatcher.SCRIPT_REF, dispatcher.MANIFEST_REF, dispatcher.EXECUTION_REF, dispatcher.PREVIOUS_DISPATCHER):
            target = self.root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.touch()
        manifest_path = self.root / dispatcher.MANIFEST_REF
        checked_cat_files: list[str] = []
        checked_ancestors: list[str] = []

        def fake_git_ok(_repo, command, *args):
            if command == "cat-file":
                checked_cat_files.append(args[-1])
                if args[-1].startswith(dispatcher.DESIGN_SOURCE_SHA):
                    raise AssertionError("Pre-squash DESIGN_SOURCE_SHA should not be checked in git ancestry")
                return ""
            if command == "ls-remote":
                return f"{OTHER_SHA}\trefs/heads/dev"
            if command == "rev-parse" and args[-1] == "refs/remotes/origin/dev":
                return OTHER_SHA
            if command == "merge-base":
                checked_ancestors.append(args[1])
                return ""
            return "same-blob"

        with patch.object(dispatcher, "git", side_effect=fake_git_ok):
            dispatcher.verify_source(self.root, manifest_path, SOURCE)

        self.assertEqual(
            checked_cat_files,
            [f"{SOURCE}^{{commit}}", f"{dispatcher.DESIGN_SOURCE_MERGED_SHA}^{{commit}}"],
        )
        self.assertEqual(checked_ancestors, [SOURCE, dispatcher.DESIGN_SOURCE_MERGED_SHA])

        def fake_git_missing_ancestor(_repo, command, *args):
            if command == "merge-base" and args[1] == dispatcher.DESIGN_SOURCE_MERGED_SHA:
                raise ValueError("not an ancestor")
            return fake_git_ok(_repo, command, *args)

        with patch.object(dispatcher, "git", side_effect=fake_git_missing_ancestor):
            with self.assertRaisesRegex(
                ValueError,
                f"Design source merged commit {dispatcher.DESIGN_SOURCE_MERGED_SHA} \\(PR #{dispatcher.DESIGN_SOURCE_PR}\\) is not an ancestor",
            ):
                dispatcher.verify_source(self.root, manifest_path, SOURCE)


if __name__ == "__main__":
    unittest.main()
