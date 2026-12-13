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


script = Path(__file__).resolve().parents[2] / "tools/task-dispatch/dispatch-voice-native-sip-gcp-20261130.py"
spec = importlib.util.spec_from_file_location("dispatch_voice_native_sip_gcp", script)
dispatcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dispatcher)
SOURCE = "a" * 40
DEV = "b" * 40


@dataclass
class Runtime:
    mutation_commands: dict = field(default_factory=dict)


class DispatcherTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        execution_doc = self.root / dispatcher.EXECUTION_REF
        execution_doc.parent.mkdir(parents=True)
        execution_doc.write_text("### UV-RAG-001\n\n### UV-LIVE-001\n", encoding="utf-8")
        self.repo_task = {
            "id": "UV-RAG-001",
            "title": "Passenger corpus",
            "summary_zh": "乘客語料",
            "prompt_zh": "執行任務規格",
            "workstream": "rag",
            "priority": "P1",
            "owner": "Claude2",
            "reviewer": "Codex",
            "depends_on": [],
            "aligns_with": ["UV-EXEC-012"],
            "artifacts": ["docs/dev-evidence.md"],
            "acceptance": ["Focused checks pass"],
            "test_commands": ["python3 -m unittest"],
            "required_acceptance": ["unit_evidence"],
            "write_scopes": ["docs/dev-evidence.md"],
            "external_gate": False,
            "mutates_canonical": True,
            "task_class": "implementation",
            "initial_status": "backlog",
        }
        self.external_task = {
            **self.repo_task,
            "id": "UV-LIVE-001",
            "depends_on": [self.repo_task["id"]],
            "external_gate": True,
            "initial_status": "blocked",
            "gate_reason": "Waiting for approved carrier test DID and PSTN test authorization",
            "required_acceptance": ["live_pstn_evidence"],
        }
        self.manifest = {
            "wave_id": dispatcher.WAVE_ID,
            "source_pr": dispatcher.SOURCE_PR,
            "source_head": dispatcher.SOURCE_HEAD,
            "source_refs": sorted(dispatcher.SOURCE_REFS),
            "execution_ref": dispatcher.EXECUTION_REF,
            "tasks": [self.external_task, self.repo_task],
        }
        self.state = {"execution_mode": "supervisor_managed_execution", "tasks": []}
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
            "id": task_id, "owner": owner, "reviewer": reviewer, "title": title,
            **json.loads(os.environ["TASK_METADATA_JSON"]),
        })

    def validate(self):
        return dispatcher.validate_manifest(self.manifest, self.root)

    def apply(self):
        return dispatcher.apply_wave(self.board, self.manifest, self.validate(), SOURCE)

    def test_dry_run_orders_dependencies_without_review_documents_locally(self):
        self.assertEqual(self.validate(), [self.repo_task, self.external_task])

    def test_manifest_rejects_external_dependency_cycle_and_missing_gate(self):
        self.repo_task["depends_on"] = ["UV-EXEC-012"]
        with self.assertRaisesRegex(ValueError, "Missing in-wave dependency"):
            self.validate()
        self.repo_task["depends_on"] = [self.external_task["id"]]
        with self.assertRaisesRegex(ValueError, "Dependency cycle"):
            self.validate()
        self.repo_task["depends_on"] = []
        self.external_task["initial_status"] = "backlog"
        with self.assertRaisesRegex(ValueError, "initial_status must be blocked"):
            self.validate()
        self.external_task["initial_status"] = "blocked"
        self.external_task["gate_reason"] = ""
        with self.assertRaisesRegex(ValueError, "external gate_reason"):
            self.validate()

    def test_register_preserves_lifecycle_and_checks_exact_source(self):
        self.assertEqual(self.apply()["created"], ["UV-RAG-001", "UV-LIVE-001"])
        ready, blocked = self.state["tasks"]
        self.assertEqual(ready["status"], "backlog")
        self.assertEqual(ready["task_spec_ref"], dispatcher.EXECUTION_REF + "#uv-rag-001")
        self.assertEqual(blocked["status"], "blocked")
        self.assertEqual(blocked["next"], self.external_task["gate_reason"])
        ready.update(status="review", owner="Gemini2", reviewer="Codex2", candidate_sha="current-candidate")
        before = deepcopy(self.state)
        self.assertEqual(self.apply()["created"], [])
        self.assertEqual(self.state, before)
        with self.assertRaisesRegex(ValueError, "conflicting source_commit"):
            dispatcher.verify_materialized(self.board, self.manifest, self.state, DEV)
        ready = self.state["tasks"][0]
        ready["task_spec_sha256"] = "forged"
        with self.assertRaisesRegex(ValueError, "conflicting task_spec_sha256"):
            dispatcher.verify_materialized(self.board, self.manifest, self.state, SOURCE)

    def test_role_mapping_preserves_cross_family_reassignment(self):
        self.apply()
        ready = self.state["tasks"][0]
        self.assertEqual(ready["eligible_agents"], dispatcher.ROLE_ELIGIBILITY)
        ready["owner"] = "Codex2"
        with self.assertRaisesRegex(ValueError, "unsupported assignment"):
            dispatcher.verify_materialized(self.board, self.manifest, self.state, SOURCE)

    def test_rejects_active_and_archived_id_conflicts(self):
        self.state["tasks"].append({"id": "UV-LIVE-001"})
        with self.assertRaisesRegex(ValueError, "UV-LIVE-001 has conflicting"):
            self.apply()
        self.assertEqual(len(self.state["tasks"]), 1)
        self.state["tasks"].clear()
        self.board.TASK_ARCHIVE_FILE.write_text('{"id":"UV-LIVE-001"}\n', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "already archived"):
            self.apply()
        self.assertEqual(self.state["tasks"], [])

    def test_assignment_failure_does_not_publish_partial_wave(self):
        def assign(state, args):
            if args[0] == "UV-LIVE-001":
                raise ValueError("simulated second assignment failure")
            self.assign(state, args)

        self.board.command_assign = assign
        with self.assertRaisesRegex(ValueError, "second assignment failure"):
            self.apply()
        self.assertEqual(self.state["tasks"], [])

    def test_review_document_must_match_current_dev_independent_of_task_source(self):
        paths = (dispatcher.SCRIPT_REF, dispatcher.MANIFEST_REF, dispatcher.PREVIOUS_DISPATCHER, dispatcher.EXECUTION_REF)
        for path in paths:
            local = self.root / path
            local.parent.mkdir(parents=True, exist_ok=True)
            local.touch()
        manifest_path = self.root / dispatcher.MANIFEST_REF
        first_reviewed = self.manifest["source_refs"][0]

        def git(_repo, command, *args):
            if command == "ls-remote":
                return f"{DEV}\trefs/heads/dev"
            if command in {"cat-file", "merge-base"}:
                return ""
            if command == "hash-object":
                return "local-task-blob"
            ref = args[-1]
            if ref == "refs/remotes/origin/dev":
                return DEV
            if ref.startswith(f"{SOURCE}:"):
                return "local-task-blob"
            if ref == f"{DEV}:{first_reviewed}":
                return "changed-review-blob"
            return "reviewed-doc-blob"

        with patch.object(dispatcher, "git", side_effect=git):
            with self.assertRaisesRegex(ValueError, "origin/dev differs from reviewed PR #3502 document"):
                dispatcher.verify_source(self.root, manifest_path, self.manifest, SOURCE)


if __name__ == "__main__":
    unittest.main()
