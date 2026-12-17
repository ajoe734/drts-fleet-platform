from __future__ import annotations

import importlib.util
import os
import unittest
from pathlib import Path
from unittest import mock


def _load_ai_status_module():
    path = Path(__file__).parent / "bin" / "ai_status.py"
    spec = importlib.util.spec_from_file_location("agy2_registry_test_api", path)
    assert spec is not None and spec.loader is not None
    api = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(api)
    return api


def _clean_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    drop_prefixes = ("TASK_", "ORCH_", "REVIEW", "CANDIDATE_", "PR_URL", "MERGE_SHA")
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith(drop_prefixes) and key != "AI_NAME"
    }
    if extra:
        env.update(extra)
    return env


class SecondAntigravityTests(unittest.TestCase):
    def test_independent_registry(self) -> None:
        api = _load_ai_status_module()
        for alias in ("agy2", "AGY2", "Antigravity2", "antigravity2"):
            self.assertEqual(api.canonical_agent_name(alias), "Antigravity2")
            self.assertIn("spec-review", api.ensure_agent(alias)["capability_lane"])
        self.assertEqual(api.KNOWN_AGENTS["Antigravity2"]["target_workload"], 0)
        self.assertNotEqual(api.canonical_agent_name("agy"), "Antigravity2")
        self.assertEqual(api.canonical_agent_name("agy"), "agy")
        self.assertEqual(api.canonical_agent_name("Gemini"), "Gemini")
        self.assertEqual(api.canonical_agent_name("Gemini2"), "Gemini2")
        with self.assertRaises(SystemExit):
            api.ensure_agent("not-an-agent")
        with self.assertRaises(SystemExit):
            api.ensure_agent("agy")

    def test_owner_reviewer_separation_and_review_support(self) -> None:
        api = _load_ai_status_module()

        with mock.patch.dict(os.environ, _clean_env({"AI_NAME": "Supervisor"}), clear=True), mock.patch.object(
            api, "append_log"
        ):
            state = api.default_state()
            api.command_assign(state, ["AGY2-ASSIGN-1", "Gemini2", "agy2", "Assign AGY2 as reviewer"])
            task1 = api.get_task(state, "AGY2-ASSIGN-1")
            self.assertIsNotNone(task1)
            self.assertEqual(task1["owner"], "Gemini2")
            self.assertEqual(task1["reviewer"], "Antigravity2")

            api.command_assign(state, ["AGY2-ASSIGN-2", "agy2", "Codex", "Assign AGY2 as owner"])
            task2 = api.get_task(state, "AGY2-ASSIGN-2")
            self.assertIsNotNone(task2)
            self.assertEqual(task2["owner"], "Antigravity2")
            self.assertEqual(task2["reviewer"], "Codex")

            with self.assertRaises(SystemExit):
                api.command_assign(state, ["AGY2-SELF-1", "agy2", "Antigravity2", "Reject self-review"])

        # validate_state canonicalizes aliases and rejects self-review
        valid_state = {
            "tasks": [
                {
                    "id": "AGY2-VAL-1",
                    "owner": "Gemini2",
                    "reviewer": "agy2",
                    "status": "todo",
                }
            ],
            "blockers": [],
            "handoffs": [],
            "agents": [],
        }
        api.validate_state(valid_state)
        self.assertEqual(valid_state["tasks"][0]["reviewer"], "Antigravity2")

        self_review_state = {
            "tasks": [
                {
                    "id": "AGY2-VAL-2",
                    "owner": "agy2",
                    "reviewer": "Antigravity2",
                    "status": "todo",
                }
            ],
            "blockers": [],
            "handoffs": [],
            "agents": [],
        }
        with self.assertRaises(SystemExit):
            api.validate_state(self_review_state)

        # validate_role_change blocks former or active implementation owners from taking over review
        with self.assertRaises(SystemExit):
            api.validate_role_change(
                {
                    "id": "AGY2-ROLE-1",
                    "owner": "Gemini2",
                    "reviewer": "Codex",
                    "previous_owners": ["Antigravity2"],
                },
                "Gemini2",
                "Antigravity2",
            )
        with self.assertRaises(SystemExit):
            api.validate_role_change(
                {
                    "id": "AGY2-ROLE-2",
                    "owner": "Antigravity2",
                    "reviewer": "Codex",
                    "candidate_sha": "a" * 40,
                },
                "Gemini2",
                "Antigravity2",
            )

        # command_approve allows independent AGY2 review via alias and rejects owner approval
        candidate_sha = "a" * 40
        review_state = {
            "tasks": [
                {
                    "id": "AGY2-APPROVE-1",
                    "owner": "Gemini2",
                    "reviewer": "Antigravity2",
                    "status": "review",
                    "mutates_canonical": True,
                    "candidate_sha": candidate_sha,
                    "candidate_branch": "gemini2/sample",
                    "candidate_generation": "gen-1",
                }
            ],
            "blockers": [],
            "handoffs": [],
            "agents": [],
        }
        with (
            mock.patch.object(api, "git_commit_exists", return_value=True),
            mock.patch.object(api, "append_log"),
        ):
            with mock.patch.dict(os.environ, _clean_env({"AI_NAME": "Gemini2"}), clear=True):
                with self.assertRaises(SystemExit):
                    api.command_approve(review_state, ["AGY2-APPROVE-1", "Owner cannot self-approve"])

            with mock.patch.dict(os.environ, _clean_env({"AI_NAME": "agy2"}), clear=True):
                api.command_approve(review_state, ["AGY2-APPROVE-1", "Approved by AGY2"])

        approved_task = review_state["tasks"][0]
        self.assertEqual(approved_task["reviewed_sha"], candidate_sha)
        self.assertEqual(approved_task["status"], "integrating")


if __name__ == "__main__":
    unittest.main()
