#!/usr/bin/env python3
from __future__ import annotations

import copy
import json
import shutil
import signal
import subprocess
import tempfile
import types
from datetime import datetime, timedelta, timezone
import unittest
import os
from pathlib import Path
from unittest import mock

from adapters.base import DeliveryResult
from control_plane.infra import review_source
from control_plane.runtime import supervisor_runtime as supervisor
from orchestrator_test_support import EvidenceOutputIsolation
from test_ai_status import ai_status
from common import load_rotation_cooldowns
from worker_tree_guard import _worker_tree_guard_matches, worker_tree_guard_settings


def _git(cwd: Path, *args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        cwd=str(cwd),
        text=True,
        capture_output=True,
        check=True,
    )


class CommandActivityLogSummaryTests(unittest.TestCase):
    def test_summarizes_codex_exec_prompt_without_logging_full_prompt(self) -> None:
        prompt = "read a very large task packet\n" + ("x" * 1000)
        summary = supervisor.summarize_command_for_activity_log(
            ["codex", "exec", "--model", "gpt-5.2", prompt]
        )

        self.assertEqual(summary["argv0"], "codex")
        self.assertEqual(summary["prompt_chars"], len(prompt))
        self.assertIn("prompt_sha256", summary)
        self.assertNotIn(prompt, summary["args_preview"])
        self.assertLessEqual(len(summary["prompt_preview"]), 243)

    def test_summarizes_flag_prompt_without_logging_argument_value(self) -> None:
        prompt = "dispatch worker context"
        summary = supervisor.summarize_command_for_activity_log(
            ["agent", "run", "--prompt", prompt, "--other", "value"]
        )

        self.assertEqual(summary["args_preview"], ["agent", "run", "--other", "value"])
        self.assertEqual(summary["prompt_chars"], len(prompt))


class ProviderPauseRetirementTests(unittest.TestCase):
    CONFIG = {
        "agents": {
            "claude": {"display_name": "Claude", "provider": "claude"},
            "codex2": {"display_name": "Codex2", "provider": "codex2"},
        }
    }

    def _report(self, **fingerprints: str) -> dict:
        return {
            "providers": {
                lane: {"auth_ready": True, "identity": {"fingerprint": fp}}
                for lane, fp in fingerprints.items()
            }
        }

    def _state(self, pause: dict) -> dict:
        return {"provider_pauses": {"identity:codex2:old-account": pause}}

    def test_a_pause_whose_account_no_longer_backs_any_lane_is_retired(self) -> None:
        """codex2 was repointed to a different account and the 401 recorded
        against the old one survived. It could no longer block dispatch, but it
        kept the probe warning about a fault that no longer existed and pinned
        the chair to provider_health_triage instead of ordinary review."""
        state = self._state({"kind": "auth", "scope": "identity", "lane_id": "codex2",
                             "identity_fingerprint": "old-account", "paused_at": "2026-08-15T04:51:02Z"})
        report = self._report(claude="claude-account", codex2="new-account")

        with mock.patch.object(supervisor, "write_activity_log") as log:
            changed = supervisor.prune_unmatched_provider_pauses({}, self.CONFIG, state, report)

        self.assertTrue(changed)
        self.assertEqual(state["provider_pauses"], {})
        self.assertEqual(log.call_args.args[1]["type"], "provider_pause_retired")

    def test_a_pause_still_covering_a_lane_is_kept(self) -> None:
        state = self._state({"kind": "auth", "scope": "identity", "lane_id": "codex2",
                             "identity_fingerprint": "shared-account", "paused_at": "2026-08-15T04:51:02Z"})
        report = self._report(claude="claude-account", codex2="shared-account")

        changed = supervisor.prune_unmatched_provider_pauses({}, self.CONFIG, state, report)

        self.assertFalse(changed)
        self.assertIn("identity:codex2:old-account", state["provider_pauses"])

    def test_an_unreadable_probe_never_retires_an_identity_pause(self) -> None:
        """The safeguard. A transient probe failure makes every identity look
        unresolvable, so every identity-scoped pause would look dead at once.
        Dropping a real pause because the account was momentarily invisible is
        far worse than carrying a stale one."""
        state = self._state({"kind": "auth", "scope": "identity", "lane_id": "codex2",
                             "identity_fingerprint": "old-account", "paused_at": "2026-08-15T04:51:02Z"})

        changed = supervisor.prune_unmatched_provider_pauses({}, self.CONFIG, state, {"providers": {}})

        self.assertFalse(changed)
        self.assertIn("identity:codex2:old-account", state["provider_pauses"])

    def test_a_lane_scoped_pause_for_a_configured_lane_is_kept(self) -> None:
        """Lane-scoped records need no identity, so they are judged on the lane
        alone and must survive a probe that cannot see accounts."""
        state = {"provider_pauses": {"claude": {"kind": "auth", "scope": "lane", "lane_id": "claude"}}}

        changed = supervisor.prune_unmatched_provider_pauses({}, self.CONFIG, state, {"providers": {}})

        self.assertFalse(changed)
        self.assertIn("claude", state["provider_pauses"])


class DetectWorkerFailureTests(unittest.TestCase):
    def _worker_for_log(self, content: str) -> dict[str, str]:
        handle = tempfile.NamedTemporaryFile("w", encoding="utf-8", delete=False)
        handle.write(content)
        handle.flush()
        handle.close()
        self.addCleanup(Path(handle.name).unlink, missing_ok=True)
        return {"log_path": handle.name}

    def test_ignores_error_markers_inside_captured_log_output(self) -> None:
        worker = self._worker_for_log(
            "\n".join(
                [
                    "codex",
                    "I am reading ai-activity-log.jsonl for context.",
                    '262-{"ts": "2026-04-05T13:36:01Z", "message": "Error: Model \\"grok-code-fast-1\\" from --model flag is not available."}',
                    'worker_retry_scheduled: {"message": "Transient worker failure detected; retry 1 scheduled at 2026-04-05T13:48:48Z: reason: \\"QUOTA_EXHAUSTED\\""}',
                    "No local failure happened in this session.",
                ]
            )
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_embedded_auth_error_from_ripgrep_context_line(self) -> None:
        worker = self._worker_for_log(
            "\n".join(
                [
                    "Reviewing provider pause records.",
                    '7198-      "reason": "Failed to authenticate. API Error: 401 authentication_error: Invalid authentication credentials",',
                    '7890:      "summary": "\\"gemini2 auth is IneligibleTierError (permanent?) — consider reassigning ORX-GV-003 owner in next review.\\",",',
                    "No live auth error was emitted by this worker.",
                ]
            )
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_embedded_auth_error_from_log_context_line(self) -> None:
        worker = self._worker_for_log(
            "\n".join(
                [
                    "Reviewing archived worker logs.",
                    ".orchestrator/logs/20260430T232445367572Z-codex-codex2-b9e02e.log:1888:"
                    '.orchestrator/evidence/codex-20260430T142635Z-221ee21d.json:11: "raw_message": '
                    '"Failed to authenticate. API Error: 401 authentication_error"',
                    "No live auth error was emitted by this worker.",
                ]
            )
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_i18n_error_label_object(self) -> None:
        worker = self._worker_for_log('error: { en: "Error", zh: "錯誤" },\n')

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_test_assertion_error_object_literal(self) -> None:
        worker = self._worker_for_log("error: expect.objectContaining({ message: 'expected copy' })\n")

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_embedded_auth_error_from_json_state_summary_field(self) -> None:
        worker = self._worker_for_log(
            '"summary": "7198- \\"reason\\": \\"Failed to authenticate. API Error: 401 authentication_error: Invalid authentication credentials\\",",\n'
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_embedded_auth_error_from_nested_json_state_summary_field(self) -> None:
        worker = self._worker_for_log(
            '"summary": "\\"summary\\": \\"\\\\\\"gemini2 auth is IneligibleTierError (permanent?) — consider reassigning ORX-GV-003 owner in next review.\\\\\\"\\",",\n'
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_markdown_table_that_mentions_old_ineligible_tier(self) -> None:
        worker = self._worker_for_log(
            "| codex2 | paused | auth | Garbled reason referencing gemini2 IneligibleTierError. |\n"
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_recommendation_text_that_mentions_ineligible_tier(self) -> None:
        worker = self._worker_for_log(
            json.dumps(
                {
                    "type": "assistant",
                    "message": {
                        "content": [
                            {
                                "type": "text",
                                "text": "Verify gemini2 auth health before dispatching ORX-GV-002 because old notes mention IneligibleTierError.",
                            }
                        ]
                    },
                }
            )
            + "\n"
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_chair_narrative_that_mentions_codex_refresh_reuse(self) -> None:
        worker = self._worker_for_log(
            '"Codex2 remains auth-paused after repeated 401 Unauthorized, '
            'token_invalidated, and refresh_token_reused failures and requires manual re-login '
            'before any further dispatch.",\n'
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_shell_search_command_that_mentions_auth_markers(self) -> None:
        worker = self._worker_for_log(
            "/bin/bash -lc \"rg -n 'dispatch_pauses|paused|quota|401 Unauthorized|"
            "token_invalidated|refresh_token_reused|Failed to authenticate' "
            "ai-status.json .orchestrator/state.json\" in /home/edna/workspace/drts-fleet-platform\n"
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_provider_error_inside_captured_exec_output(self) -> None:
        worker = self._worker_for_log(
            "\n".join(
                [
                    "exec",
                    '/bin/bash -lc "cat .orchestrator/logs/old-worker.log" in /repo',
                    " succeeded in 0ms:",
                    "Failed to authenticate. API Error: 401 Invalid authentication credentials",
                    "",
                    "tokens used",
                    "Reviewed old logs; no live auth error happened in this worker.",
                ]
            )
            + "\n"
        )

        self.assertIsNone(supervisor.detect_worker_failure_signal(worker))
        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_assistant_json_auth_text_as_state_authority(self) -> None:
        worker = self._worker_for_log(
            json.dumps(
                {
                    "type": "assistant",
                    "message": {
                        "content": [
                            {
                                "type": "text",
                                "text": "Failed to authenticate. API Error: 401 Invalid authentication credentials",
                            }
                        ]
                    },
                }
            )
            + "\n"
        )

        self.assertIsNone(supervisor.detect_worker_failure_signal(worker))

    def test_ignores_embedded_auth_error_from_claude_tool_result_json(self) -> None:
        worker = self._worker_for_log(
            json.dumps(
                {
                    "type": "user",
                    "message": {
                        "role": "user",
                        "content": [
                            {
                                "tool_use_id": "toolu_test",
                                "type": "tool_result",
                                "content": '7198-      "reason": "Failed to authenticate. API Error: 401 authentication_error: Invalid authentication credentials",',
                            }
                        ],
                    },
                }
            )
            + "\n"
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_auth_error_mentions_from_assistant_thinking_json(self) -> None:
        worker = self._worker_for_log(
            json.dumps(
                {
                    "type": "assistant",
                    "message": {
                        "content": [
                            {
                                "type": "thinking",
                                "thinking": "Provider notes mention claude had auth 401 and gemini2 had IneligibleTierError, but this is analysis, not a live worker failure.",
                            }
                        ]
                    },
                }
            )
            + "\n"
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_detects_real_model_availability_failure(self) -> None:
        worker = self._worker_for_log('Error: Model "grok-code-fast-1" from --model flag is not available.\n')

        self.assertEqual(
            supervisor.detect_worker_failure(worker),
            'Error: Model "grok-code-fast-1" from --model flag is not available.',
        )

    def test_detects_real_gemini_quota_failure(self) -> None:
        worker = self._worker_for_log(
            "\n".join(
                [
                    "retryDelayMs: 1807388.816191,",
                    "reason: 'QUOTA_EXHAUSTED'",
                    "An unexpected critical error occurred:[object Object]",
                ]
            )
            + "\n"
        )

        self.assertEqual(
            supervisor.detect_worker_failure(worker),
            "reason: 'QUOTA_EXHAUSTED'",
        )

    def test_detects_oauth_quota_failure_inside_json_result_log(self) -> None:
        worker = self._worker_for_log(
            "\n".join(
                [
                    '{"type":"assistant","message":{"content":[{"type":"text","text":"OAuth quota exceeded: Your free daily quota has been reached."}]}}',
                    '{"type":"result","subtype":"success","result":"OAuth quota exceeded: Your free daily quota has been reached."}',
                ]
            )
            + "\n"
        )

        self.assertEqual(
            supervisor.detect_worker_failure(worker),
            "OAuth quota exceeded: Your free daily quota has been reached.",
        )

    def test_detects_claude_auth_failure_inside_json_result_log(self) -> None:
        worker = self._worker_for_log(
            "\n".join(
                [
                    '{"type":"assistant","message":{"content":[{"type":"text","text":"Failed to authenticate. API Error: 401 {\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"authentication_error\\",\\"message\\":\\"Invalid authentication credentials\\"}}"}]}}',
                    '{"type":"result","is_error":true,"result":"Failed to authenticate. API Error: 401 {\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"authentication_error\\",\\"message\\":\\"Invalid authentication credentials\\"}}"}',
                ]
            )
            + "\n"
        )

        self.assertIn("Failed to authenticate", supervisor.detect_worker_failure(worker) or "")
        signal = supervisor.detect_worker_failure_signal(worker)
        self.assertIsNotNone(signal)
        self.assertTrue(signal.provider_pause_authorized)
        self.assertEqual(signal.source, "json_result_error")

    def test_detects_codex_refresh_token_reuse_as_auth_failure(self) -> None:
        worker = self._worker_for_log(
            "\n".join(
                [
                    "Error: Your authentication token has been invalidated. Please log out and sign in again.",
                    "reason: refresh_token_reused",
                ]
            )
            + "\n"
        )

        detected = supervisor.detect_worker_failure(worker)
        self.assertEqual(detected, "reason: refresh_token_reused")
        signal = supervisor.detect_worker_failure_signal(worker)
        self.assertIsNotNone(signal)
        self.assertTrue(signal.provider_pause_authorized)
        self.assertEqual(signal.source, "raw_process_line")
        result = supervisor.classify_worker_failure({}, {"provider": "codex2"}, detected)
        self.assertEqual(result["kind"], "auth")

    def test_detects_codex_token_invalidated_error_line(self) -> None:
        worker = self._worker_for_log(
            "Error: Your authentication token has been invalidated. Please log out and sign in again.\n"
        )

        detected = supervisor.detect_worker_failure(worker)
        self.assertEqual(
            detected,
            "Error: Your authentication token has been invalidated. Please log out and sign in again.",
        )
        result = supervisor.classify_worker_failure({}, {"provider": "codex"}, detected)
        self.assertEqual(result["kind"], "auth")

    def test_detects_copilot_no_quota_plain_text_log(self) -> None:
        worker = self._worker_for_log("402 You have no quota (Request ID: test)\n")

        self.assertEqual(
            supervisor.detect_worker_failure(worker),
            "402 You have no quota (Request ID: test)",
        )

    def test_detects_gemini_ineligible_tier_auth_failure(self) -> None:
        worker = self._worker_for_log(
            "\n".join(
                [
                    "Error authenticating: IneligibleTierError: Your current account is not eligible for Gemini Code Assist for individuals, the free version of Gemini Code Assist.",
                    "reasonCode: 'RESTRICTED_DASHER_USER'",
                    "An unexpected critical error occurred:IneligibleTierError: Your current account is not eligible for Gemini Code Assist for individuals.",
                ]
            )
            + "\n"
        )

        detected = supervisor.detect_worker_failure(worker)
        self.assertIsNotNone(detected)
        self.assertTrue("IneligibleTierError" in (detected or "") or "RESTRICTED_DASHER_USER" in (detected or ""))

    def test_ignores_json_artifact_listing_that_contains_unauthorized_path_names(self) -> None:
        worker = self._worker_for_log(
            '{"type":"result","result":"apps/platform-admin-web/.next/server/chunks/ssr/0ssi_next_dist_client_components_builtin_unauthorized_0to1781.js\\napps/platform-admin-web/.next/server/app/_not-found/page.js"}\n'
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_transcribed_limit_error_inside_review_notes(self) -> None:
        worker = self._worker_for_log(
            "\n".join(
                [
                    "Reviewer note:",
                    'Auto-reassigned ownership from Claude to Copilot after repeated provider failure: {"type":"result","result":"You\'ve hit your limit · resets 12am (Asia/Taipei)","worker_run_id":"claude-123"}',
                    "No local failure happened in this session.",
                ]
            )
            + "\n"
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_numbered_markdown_dump_that_mentions_quota_text(self) -> None:
        worker = self._worker_for_log(
            '{"type":"result","result":"39\\t- `Claude`: governance-review; next: Auto-reassigned ownership from Qwen to Claude after repeated Qwen quota/terminal: Qwen OAuth quota exceeded: Your free daily quota has been reached.\\n40\\tTo continue using Qwen Code without waiting, upgrade to the Alibaba Cloud Coding Plan."}\n'
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_diff_hunk_that_mentions_old_terminal_failure(self) -> None:
        worker = self._worker_for_log(
            "\n".join(
                [
                    "codex",
                    '+**Status:** `review` — shared L0 currently keeps sidecar `GAP-P2S3-007-SIDECAR-ACCEPTANCE` at `status=review` with owner=`Codex`, reviewer=`Codex2`, `last_update=2026-04-18T04:32:26Z`, and `next=\"Auto-reassigned review from Qwen to Codex2 after repeated Qwen terminal: [API Error: 401 invalid access token or token expired]\"`.',
                    "+  - `2026-04-18T04:32:18Z` `Qwen` worker start 後，再於 `2026-04-18T04:32:31Z` 因 terminal `401 invalid access token or token expired` 被自動改派回 `Codex2`。",
                    "No local failure happened in this session.",
                ]
            )
            + "\n"
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_ignores_current_work_excerpt_that_mentions_auto_reassignment(self) -> None:
        worker = self._worker_for_log(
            "current-work.md:145:- 2026-04-18T04:27:18Z Orchestrator: `GAP-P2S3-007-SIDECAR-ACCEPTANCE` Auto-reassigned review from Qwen to Codex2 after repeated Qwen terminal: [API Error: 401 invalid access token or token expired]\n"
        )

        self.assertIsNone(supervisor.detect_worker_failure(worker))

    def test_classifies_gemini_capacity_failure(self) -> None:
        config = {"worker_retry": {"transient_error_patterns": ["429", "resource_exhausted", "rate limit"]}}
        worker = {"provider": "gemini"}

        result = supervisor.classify_worker_failure(config, worker, "status: 429 RESOURCE_EXHAUSTED")

        self.assertEqual(result["kind"], "capacity")
        self.assertTrue(result["transient"])

    def test_classifies_gemini_auth_failure(self) -> None:
        config = {"worker_retry": {"transient_error_patterns": ["429", "resource_exhausted", "rate limit"]}}
        worker = {"provider": "gemini"}

        result = supervisor.classify_worker_failure(config, worker, "status: 401 unauthorized")

        self.assertEqual(result["kind"], "auth")
        self.assertFalse(result["transient"])

    def test_classifies_gemini_ineligible_tier_as_auth_failure(self) -> None:
        config = {"worker_retry": {"transient_error_patterns": ["429", "resource_exhausted", "rate limit"]}}
        worker = {"provider": "gemini2"}

        result = supervisor.classify_worker_failure(
            config,
            worker,
            "IneligibleTierError: Your current account is not eligible for Gemini Code Assist for individuals.",
        )

        self.assertEqual(result["kind"], "auth")
        self.assertFalse(result["transient"])

    def test_rejects_non_actionable_chair_auth_pause_reason(self) -> None:
        self.assertFalse(
            supervisor.chair_provider_pause_reason_is_actionable(
                "auth",
                "Investigate supervisor pause-propagation bug and cross-lane issue citing gemini2 IneligibleTierError.",
            )
        )

    def test_allows_concrete_chair_auth_pause_reason(self) -> None:
        self.assertTrue(
            supervisor.chair_provider_pause_reason_is_actionable(
                "auth",
                "Failed to authenticate. API Error: 401 authentication_error: Invalid authentication credentials",
            )
        )

    def test_classifies_claude_authentication_error(self) -> None:
        config = {"worker_retry": {"transient_error_patterns": ["429", "resource_exhausted", "rate limit"]}}
        worker = {"provider": "claude"}

        result = supervisor.classify_worker_failure(
            config,
            worker,
            'Failed to authenticate. API Error: 401 {"error":{"type":"authentication_error","message":"Invalid authentication credentials"}}',
        )

        self.assertEqual(result["kind"], "auth")
        self.assertFalse(result["transient"])

    def test_classifies_gemini_unknown_critical_failure(self) -> None:
        config = {"worker_retry": {"transient_error_patterns": ["429", "resource_exhausted", "rate limit"]}}
        worker = {"provider": "gemini"}

        result = supervisor.classify_worker_failure(config, worker, "An unexpected critical error occurred:[object Object]")

        self.assertEqual(result["kind"], "unknown_critical")
        self.assertFalse(result["transient"])

    def test_formats_runtime_timestamp_in_taipei_time(self) -> None:
        self.assertEqual(
            supervisor.format_runtime_timestamp_local("2026-04-06T14:35:42Z"),
            "2026-04-06 22:35:42",
        )


class CandidateLifecycleMigrationTests(unittest.TestCase):
    def test_migrates_only_unversioned_task_state(self) -> None:
        config = {"paths": {"status_file": "/tmp/ai-status.json"}}
        result = mock.MagicMock(ok=True)
        with mock.patch.object(supervisor, "run_task_board_command", return_value=result) as command:
            changed = supervisor.ensure_candidate_lifecycle_migration(
                config,
                {"tasks": [{"id": "LEGACY-001"}]},
            )
        self.assertTrue(changed)
        command.assert_called_once_with(config, "migrate-candidate-lifecycle")

    def test_skips_already_migrated_task_state(self) -> None:
        with mock.patch.object(supervisor, "run_task_board_command") as command:
            changed = supervisor.ensure_candidate_lifecycle_migration(
                {},
                {"tasks": [{"id": "CURRENT-001", "candidate_lifecycle_version": 1}]},
            )
        self.assertFalse(changed)
        command.assert_not_called()


class ExecutionWorkspaceTests(unittest.TestCase):
    def _repo_config(self, root: Path) -> dict:
        (root / "ai-status.json").write_text('{"tasks":[]}\n', encoding="utf-8")
        return {
            "paths": {
                "status_file": str(root / "ai-status.json"),
                "activity_log": str(root / "ai-activity-log.jsonl"),
            },
            "agents": {
                "codex2": {
                    "id": "codex2",
                    "display_name": "Codex2",
                    "provider": "codex2",
                    "adapter": "codex",
                }
            },
            "providers": {"codex2": {"delivery_mode": "codex"}},
            "branch_strategy": {
                "worker_worktrees": {
                    "enabled": True,
                    "root": ".artifacts/worktrees/auto",
                }
            },
        }

    def _init_repo(self, root: Path) -> None:
        _git(root, "init", "-b", "dev")
        _git(root, "config", "user.email", "test@example.com")
        _git(root, "config", "user.name", "Test User")
        (root / "README.md").write_text("test\n", encoding="utf-8")
        _git(root, "add", "README.md")
        _git(root, "commit", "-m", "init")

    def test_reuses_existing_worktree_for_task_branch(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            existing = root / ".artifacts/worktrees/auto/codex2-pbk-ui-003"
            _git(root, "worktree", "add", "-b", "codex2/pbk-ui-003", str(existing), "dev")

            request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="wake",
                task_id="PBK-UI-003",
                metadata={"mode": "execution"},
            )
            workspace, branch, base_branch, source = supervisor.ensure_execution_workspace(
                self._repo_config(root),
                request,
                supervisor.route_task("PBK-UI-003"),
            )

            self.assertEqual(workspace, existing.resolve())
            self.assertEqual(branch, "codex2/pbk-ui-003")
            self.assertEqual(base_branch, "dev")
            self.assertEqual(source, "existing_worktree")

    def test_recreated_worktree_uses_remote_continuation_without_moving_diverged_work(self) -> None:
        for relation in ("behind", "diverged"):
            with self.subTest(relation=relation), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir) / "repo"
                root.mkdir()
                self._init_repo(root)
                branch = "codex2/pbk-ui-003"
                _git(root, "branch", branch)
                if relation == "diverged":
                    _git(root, "switch", branch)
                    _git(root, "commit", "--allow-empty", "-m", "local work")
                    _git(root, "switch", "dev")
                local_tip = _git(root, "rev-parse", branch).stdout.strip()
                _git(root, "commit", "--allow-empty", "-m", "remote continuation")
                remote_tip = _git(root, "rev-parse", "HEAD").stdout.strip()
                _git(root, "update-ref", f"refs/remotes/origin/{branch}", remote_tip)

                request = supervisor.DeliveryRequest(
                    agent_id="codex2",
                    provider="codex2",
                    delivery_mode="codex",
                    message="wake",
                    task_id="PBK-UI-003",
                    metadata={"mode": "execution"},
                )
                workspace, actual_branch, _, source = supervisor.ensure_execution_workspace(
                    self._repo_config(root), request, supervisor.route_task("PBK-UI-003"),
                )

                self.assertEqual(actual_branch, branch)
                self.assertEqual(source, "created_worktree")
                expected_tip = remote_tip if relation == "behind" else local_tip
                self.assertEqual(_git(workspace, "rev-parse", "HEAD").stdout.strip(), expected_tip)

    def test_reuses_existing_worktree_for_execution_branch_override(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            existing = root / ".artifacts/worktrees/auto/gemini-iam-ses-002"
            _git(root, "worktree", "add", "-b", "codex/iam-ses-002-post-p0", str(existing), "dev")

            request = supervisor.DeliveryRequest(
                agent_id="gemini",
                provider="gemini",
                delivery_mode="antigravity",
                message="wake",
                task_id="IAM-SES-002",
                metadata={
                    "mode": "execution",
                    "task": {"execution_branch": "codex/iam-ses-002-post-p0"},
                },
            )
            workspace, branch, base_branch, source = supervisor.ensure_execution_workspace(
                self._repo_config(root),
                request,
                supervisor.route_task("IAM-SES-002"),
            )

            self.assertEqual(workspace, existing.resolve())
            self.assertEqual(branch, "codex/iam-ses-002-post-p0")
            self.assertEqual(base_branch, "dev")
            self.assertEqual(source, "existing_worktree")

    def test_does_not_reuse_unmanaged_worktree_for_task_branch(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            unmanaged = Path(tmpdir) / "pbk-ui-003"
            _git(root, "worktree", "add", "-b", "codex2/pbk-ui-003", str(unmanaged), "dev")

            request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="wake",
                task_id="PBK-UI-003",
                metadata={"mode": "execution"},
            )
            workspace, branch, _base_branch, source = supervisor.ensure_execution_workspace(
                self._repo_config(root),
                request,
                supervisor.route_task("PBK-UI-003"),
            )

            self.assertEqual(branch, "codex2/pbk-ui-003")
            self.assertEqual(source, "created_worktree")
            self.assertNotEqual(workspace, unmanaged.resolve())
            self.assertEqual(workspace, (root / ".artifacts/worktrees/auto/codex2-pbk-ui-003").resolve())
            self.assertEqual(_git(workspace, "branch", "--show-current").stdout.strip(), "codex2/pbk-ui-003")

    def test_creates_isolated_worktree_for_new_task_branch(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)

            request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="wake",
                task_id="PBK-UI-004",
                metadata={"mode": "execution"},
            )
            workspace, branch, _base_branch, source = supervisor.ensure_execution_workspace(
                self._repo_config(root),
                request,
                supervisor.route_task("PBK-UI-004"),
            )

            self.assertEqual(branch, "codex2/pbk-ui-004")
            self.assertEqual(source, "created_worktree")
            self.assertEqual(workspace, (root / ".artifacts/worktrees/auto/codex2-pbk-ui-004").resolve())
            self.assertEqual(_git(workspace, "branch", "--show-current").stdout.strip(), "codex2/pbk-ui-004")

    def test_does_not_reuse_canonical_root_when_task_branch_is_checked_out_there(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            _git(root, "switch", "-c", "codex2/pbk-ui-003")

            request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="wake",
                task_id="PBK-UI-003",
                metadata={"mode": "execution"},
            )
            workspace, branch, _base_branch, source = supervisor.ensure_execution_workspace(
                self._repo_config(root),
                request,
                supervisor.route_task("PBK-UI-003"),
            )

            self.assertEqual(branch, "codex2/pbk-ui-003")
            self.assertEqual(source, "created_worktree")
            self.assertNotEqual(workspace, root.resolve())
            self.assertEqual(workspace, (root / ".artifacts/worktrees/auto/codex2-pbk-ui-003").resolve())
            self.assertEqual(_git(workspace, "branch", "--show-current").stdout.strip(), "codex2/pbk-ui-003")

    def test_creates_isolated_worktree_for_coordination_worker(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)

            request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="chair wake",
                task_id=None,
                reason="chair_review:provider_health_triage",
                metadata={"mode": "coordination", "workspace_key": "chair-provider_health_triage"},
            )
            workspace, branch, base_branch, source = supervisor.ensure_execution_workspace(
                self._repo_config(root),
                request,
                None,
            )
            supervisor.attach_workspace_metadata(
                self._repo_config(root),
                request,
                workspace,
                branch,
                base_branch,
                source,
            )

            self.assertIsNone(branch)
            self.assertEqual(base_branch, "dev")
            self.assertEqual(source, "created_coordination_worktree")
            self.assertEqual(
                workspace,
                (root / ".artifacts/worktrees/auto/codex2-coordination-chair-provider_health_triage").resolve(),
            )
            self.assertNotEqual(workspace, root.resolve())
            self.assertEqual(_git(workspace, "rev-parse", "--is-inside-work-tree").stdout.strip(), "true")
            self.assertEqual(_git(workspace, "branch", "--show-current").stdout.strip(), "")
            self.assertIn("isolated coordination worktree", request.message)
            self.assertIn("verify pages yourself", request.message)
            self.assertNotIn("must not start product development servers", request.message)
            self.assertEqual(request.metadata["workspace_root"], str(workspace))

    def _workspace_repo(self, tmpdir: str) -> Path:
        root = Path(tmpdir).resolve() / "repo"
        root.mkdir()
        self._init_repo(root)
        (root / ".gitignore").write_text("node_modules\n.artifacts\nai-*\n", encoding="utf-8")
        _pnpm_checkout(root)
        _git(root, "add", ".")
        _git(root, "commit", "-m", "add workspace packages")
        return root

    def test_an_install_in_any_dispatched_worktree_leaves_the_canonical_checkout_unchanged(self) -> None:
        """No command check is involved, so this holds for lanes that approve
        every command themselves as much as for lanes that ask."""
        cases = {
            "created_worktree": {"task_id": "T-1", "metadata": {"mode": "execution"}},
            "created_review_worktree": {
                "task_id": "T-1", "metadata": {"mode": "execution"}, "reason": "review_ready_dispatch",
            },
            "created_coordination_worktree": {
                "task_id": None, "metadata": {"mode": "coordination", "workspace_key": "audit"},
            },
        }
        for expected_source, fields in cases.items():
            for agent, delivery in (("gemini", "antigravity"), ("codex2", "codex"), ("claude2", "claude_cli")):
                with self.subTest(source=expected_source, agent=agent), tempfile.TemporaryDirectory() as tmpdir:
                    root = self._workspace_repo(tmpdir)
                    _git(root, "branch", f"{agent}/t-1")
                    before = _installed_state(root)
                    request = supervisor.DeliveryRequest(
                        agent_id=agent, provider=agent, delivery_mode=delivery, message="wake", **copy.deepcopy(fields),
                    )
                    workspace, _, _, source = supervisor.ensure_execution_workspace(
                        self._repo_config(root), request, supervisor.route_task("T-1"),
                    )

                    self.assertEqual(source, expected_source)
                    self.assertTrue((workspace / "apps/web/node_modules/tool/run.sh").is_file())
                    self.assertEqual(_git(workspace, "status", "--porcelain").stdout, "")
                    _install_like_pnpm(workspace)
                    self.assertEqual(_installed_state(root), before)
                    _git(root, "worktree", "remove", "--force", str(workspace))
                    self.assertEqual(_installed_state(root), before)

    def test_provisions_node_modules_for_created_and_reused_coordination_worktrees(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = self._workspace_repo(tmpdir)
            config = self._repo_config(root)
            before = _installed_state(root)
            request = supervisor.DeliveryRequest(
                agent_id="gemini",
                provider="gemini",
                delivery_mode="antigravity",
                message="coordination audit",
                task_id=None,
                reason="coordination:remaining34_driver_lifecycle",
                metadata={"mode": "coordination", "workspace_key": "remaining34-driver_lifecycle-f5"},
            )
            workspace, branch, base_branch, source = supervisor.ensure_execution_workspace(
                config,
                request,
                None,
            )

            self.assertIsNone(branch)
            self.assertEqual(base_branch, "dev")
            self.assertEqual(source, "created_coordination_worktree")
            for top in NODE_MODULES_DIRS:
                self.assertTrue((workspace / top).is_dir())
                self.assertFalse((workspace / top).is_symlink())
            self.assertTrue((workspace / "node_modules/tool/run.sh").is_file())
            self.assertTrue((workspace / "packages/lib/node_modules/@scope/lib/index.js").is_file())
            self.assertEqual(_git(root, "status", "--porcelain").stdout, "")
            self.assertEqual(_git(workspace, "status", "--porcelain").stdout, "")

            # Simulate an existing coordination worktree missing one package's
            # node_modules and holding its own install in another (no-clobber).
            shutil.rmtree(workspace / "packages/lib/node_modules")
            shutil.rmtree(workspace / "apps/web/node_modules")
            custom_nm = workspace / "apps/web/node_modules"
            custom_nm.mkdir()
            (custom_nm / "local-marker.txt").write_text("keep\n", encoding="utf-8")
            # The canonical install breaks between the two dispatches.
            (root / "node_modules/tool").unlink()
            (root / "node_modules/tool").symlink_to(root / ".artifacts/worktrees/auto/gone/tool")

            reused_workspace, reused_branch, reused_base, reused_source = supervisor.ensure_execution_workspace(
                config,
                request,
                None,
            )
            self.assertEqual(reused_workspace, workspace)
            self.assertIsNone(reused_branch)
            self.assertEqual(reused_base, "dev")
            self.assertEqual(reused_source, "existing_coordination_worktree")
            self.assertFalse((workspace / "packages/lib/node_modules").is_symlink())
            self.assertTrue((workspace / "packages/lib/node_modules/@scope/lib/index.js").is_file())
            self.assertEqual([path.name for path in custom_nm.iterdir()], ["local-marker.txt"])
            self.assertTrue((workspace / "node_modules/tool/run.sh").is_file())
            records = [
                json.loads(line) for line in (root / "ai-activity-log.jsonl").read_text(encoding="utf-8").splitlines()
            ]
            self.assertEqual([record["type"] for record in records], ["canonical_node_modules_links_broken"])
            (root / "node_modules/tool").unlink()
            (root / "node_modules/tool").symlink_to(".pnpm/tool@1/node_modules/tool")

            # Canonical fallback must be a no-op and never change the canonical node_modules.
            bad_config = self._repo_config(root)
            bad_config["branch_strategy"]["worker_worktrees"]["coordination_base_branch"] = "nonexistent-base-branch"
            fallback_request = supervisor.DeliveryRequest(
                agent_id="gemini",
                provider="gemini",
                delivery_mode="antigravity",
                message="coordination fallback",
                task_id=None,
                reason="coordination:fallback_check",
                metadata={"mode": "coordination", "workspace_key": "fallback-check"},
            )
            fallback_workspace, _, _, fallback_source = supervisor.ensure_execution_workspace(
                bad_config,
                fallback_request,
                None,
            )
            self.assertEqual(fallback_workspace, root)
            self.assertEqual(fallback_source, "fallback_canonical")
            self.assertEqual(_installed_state(root), before)

    def test_review_dispatch_ignores_owner_execution_branch_override(self) -> None:
        """SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 regression.

        Before the fix: a reviewer dispatch for a task carrying an owner-authored
        `execution_branch` successor override resolved to the exact same branch
        (and therefore the exact same, possibly-dirty, worktree) as the owner.
        A reviewer must always land in its own isolated, detached workspace
        (see `ensure_reviewer_review_workspace`), and the owner's existing
        worktree/WIP must be left untouched.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            dev_tip = _git(root, "rev-parse", "dev").stdout.strip()

            owner_worktree = root / ".artifacts/worktrees/auto/gemini-iam-ses-002"
            _git(root, "worktree", "add", "-b", "codex/iam-ses-002-post-p0-successor-4", str(owner_worktree), "dev")
            (owner_worktree / "README.md").write_text("owner wip\n", encoding="utf-8")
            owner_dirty_status_before = _git(owner_worktree, "status", "--porcelain").stdout

            task_metadata = {"execution_branch": "codex/iam-ses-002-post-p0-successor-4"}
            config = self._repo_config(root)

            owner_request = supervisor.DeliveryRequest(
                agent_id="gemini",
                provider="gemini",
                delivery_mode="antigravity",
                message="wake",
                task_id="IAM-SES-002",
                reason="owned_ready_dispatch",
                metadata={"mode": "execution", "task": task_metadata},
            )
            owner_workspace, owner_branch, owner_base_branch, owner_source = supervisor.ensure_execution_workspace(
                config, owner_request, supervisor.route_task("IAM-SES-002"),
            )
            self.assertEqual(owner_workspace, owner_worktree.resolve())
            self.assertEqual(owner_branch, "codex/iam-ses-002-post-p0-successor-4")
            self.assertEqual(owner_source, "existing_worktree")

            reviewer_request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="wake",
                task_id="IAM-SES-002",
                reason="review_ready_dispatch",
                metadata={"mode": "execution", "task": task_metadata},
            )
            reviewer_workspace, reviewer_branch, reviewer_base_branch, reviewer_source = supervisor.ensure_execution_workspace(
                config, reviewer_request, supervisor.route_task("IAM-SES-002"),
            )

            # No candidate_sha is pinned yet, so the reviewer falls back to
            # the owner's branch tip -- which, since the owner made no new
            # commit (only a dirty working tree), is just the dev tip.
            self.assertNotEqual(reviewer_workspace, owner_worktree.resolve())
            self.assertNotEqual(reviewer_branch, "codex/iam-ses-002-post-p0-successor-4")
            self.assertEqual(reviewer_branch, dev_tip)
            self.assertEqual(reviewer_base_branch, "dev")
            self.assertEqual(reviewer_source, "created_review_worktree")
            self.assertEqual(
                reviewer_workspace,
                (root / ".artifacts/worktrees/auto/review" / f"codex2-iam-ses-002-{dev_tip[:12]}").resolve(),
            )
            self.assertEqual(_git(reviewer_workspace, "rev-parse", "--verify", "HEAD").stdout.strip(), dev_tip)
            self.assertEqual(_git(reviewer_workspace, "branch", "--show-current").stdout.strip(), "")

            # Owner worktree/WIP must be untouched by the reviewer dispatch.
            self.assertEqual(_git(owner_worktree, "status", "--porcelain").stdout, owner_dirty_status_before)
            self.assertEqual(
                _git(owner_worktree, "branch", "--show-current").stdout.strip(),
                "codex/iam-ses-002-post-p0-successor-4",
            )

            supervisor.attach_workspace_metadata(
                config, reviewer_request, reviewer_workspace, reviewer_branch, reviewer_base_branch, reviewer_source,
            )
            self.assertIn(f"`{reviewer_workspace}`", reviewer_request.message)
            self.assertIn(f"Reviewing candidate `{reviewer_branch}`", reviewer_request.message)
            self.assertIn("detached", reviewer_request.message)
            self.assertNotIn(str(owner_worktree.resolve()), reviewer_request.message)
            self.assertNotIn("codex/iam-ses-002-post-p0-successor-4", reviewer_request.message)

    def test_reviewer_default_branch_colliding_with_owner_override_gets_isolated(self) -> None:
        """SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 F1 regression (2nd rejection round).

        `_execution_branch` already refuses to hand the reviewer the owner's
        override *string*, but the reviewer's own deterministic default branch
        (`{agent}/{task_id}`) can coincidentally equal a branch the owner's
        override already put an active, dirty worktree on. Before this fix,
        `ensure_execution_workspace` then resolved that coincidental match via
        `_worktree_for_branch` straight back to the owner's mutable worktree.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)

            # Owner's execution_branch override happens to equal the reviewer's
            # own default branch for this task ("codex2/iam-ses-002").
            owner_worktree = root / ".artifacts/worktrees/auto/gemini-iam-ses-002"
            _git(root, "worktree", "add", "-b", "codex2/iam-ses-002", str(owner_worktree), "dev")
            (owner_worktree / "README.md").write_text("owner wip\n", encoding="utf-8")
            owner_dirty_status_before = _git(owner_worktree, "status", "--porcelain").stdout

            task_metadata = {"execution_branch": "codex2/iam-ses-002"}
            config = self._repo_config(root)

            owner_request = supervisor.DeliveryRequest(
                agent_id="gemini",
                provider="gemini",
                delivery_mode="antigravity",
                message="wake",
                task_id="IAM-SES-002",
                reason="owned_ready_dispatch",
                metadata={"mode": "execution", "task": task_metadata},
            )
            owner_workspace, owner_branch, _owner_base_branch, owner_source = supervisor.ensure_execution_workspace(
                config, owner_request, supervisor.route_task("IAM-SES-002"),
            )
            self.assertEqual(owner_workspace, owner_worktree.resolve())
            self.assertEqual(owner_branch, "codex2/iam-ses-002")
            self.assertEqual(owner_source, "existing_worktree")

            reviewer_request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="wake",
                task_id="IAM-SES-002",
                reason="review_ready_dispatch",
                metadata={"mode": "execution", "task": task_metadata},
            )
            reviewer_workspace, reviewer_branch, reviewer_base_branch, reviewer_source = supervisor.ensure_execution_workspace(
                config, reviewer_request, supervisor.route_task("IAM-SES-002"),
            )

            # The reviewer must never land on the owner's branch/worktree, even
            # though its own default branch name collided with it.
            self.assertNotEqual(reviewer_workspace, owner_worktree.resolve())
            self.assertNotEqual(reviewer_branch, owner_branch)
            self.assertEqual(reviewer_base_branch, "dev")
            self.assertEqual((reviewer_workspace / "README.md").read_text(encoding="utf-8"), "test\n")

            # Owner worktree/WIP must be untouched by the reviewer dispatch.
            self.assertEqual(_git(owner_worktree, "status", "--porcelain").stdout, owner_dirty_status_before)
            self.assertEqual(
                _git(owner_worktree, "branch", "--show-current").stdout.strip(),
                "codex2/iam-ses-002",
            )

            supervisor.attach_workspace_metadata(
                config, reviewer_request, reviewer_workspace, reviewer_branch, reviewer_base_branch, reviewer_source,
            )
            self.assertIn(f"`{reviewer_workspace}`", reviewer_request.message)
            self.assertIn(f"Reviewing candidate `{reviewer_branch}`", reviewer_request.message)
            self.assertNotIn(str(owner_worktree.resolve()), reviewer_request.message)
            self.assertNotIn("codex2/iam-ses-002", reviewer_request.message)

    def test_owner_dispatch_still_resumes_execution_branch_override(self) -> None:
        """Owner-role regression guard alongside the reviewer isolation fix above."""
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            existing = root / ".artifacts/worktrees/auto/gemini-iam-ses-002"
            _git(root, "worktree", "add", "-b", "codex/iam-ses-002-post-p0", str(existing), "dev")

            request = supervisor.DeliveryRequest(
                agent_id="gemini",
                provider="gemini",
                delivery_mode="antigravity",
                message="wake",
                task_id="IAM-SES-002",
                reason="owned_ready_dispatch",
                metadata={
                    "mode": "execution",
                    "task": {"execution_branch": "codex/iam-ses-002-post-p0"},
                },
            )
            workspace, branch, base_branch, source = supervisor.ensure_execution_workspace(
                self._repo_config(root), request, supervisor.route_task("IAM-SES-002"),
            )

            self.assertEqual(workspace, existing.resolve())
            self.assertEqual(branch, "codex/iam-ses-002-post-p0")
            self.assertEqual(base_branch, "dev")
            self.assertEqual(source, "existing_worktree")

    def test_reviewer_workspace_pins_candidate_sha_despite_owner_drift(self) -> None:
        """SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923: reviewer sees the pinned candidate, not live drift.

        Production incident this task's brief traces the bug to: owner
        Gemini published a candidate, handed it to reviewer Codex, and then
        kept committing a concurrent CI repair on the same branch. A
        branch-based reviewer workspace (this task's earlier, since-reopened
        candidates) never actually checked out the owner's real content at
        all -- it just forked a fresh, empty branch off `dev`. This proves
        the fix actually delivers the *pinned* `candidate_sha` content, even
        while the owner's branch keeps moving past it.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)

            owner_worktree = root / ".artifacts/worktrees/auto/gemini-iam-ses-002"
            _git(root, "worktree", "add", "-b", "gemini/iam-ses-002-successor-4", str(owner_worktree), "dev")
            (owner_worktree / "candidate.txt").write_text("v1\n", encoding="utf-8")
            _git(owner_worktree, "add", "candidate.txt")
            _git(owner_worktree, "commit", "-m", "candidate v1")
            candidate_sha = _git(owner_worktree, "rev-parse", "HEAD").stdout.strip()

            # Owner keeps drifting after the handoff: a concurrent commit
            # plus uncommitted work, same as the Gemini CI-repair scenario.
            (owner_worktree / "candidate.txt").write_text("v2\n", encoding="utf-8")
            _git(owner_worktree, "add", "candidate.txt")
            _git(owner_worktree, "commit", "-m", "concurrent CI repair, post-handoff")
            (owner_worktree / "candidate.txt").write_text("v3-dirty\n", encoding="utf-8")
            owner_status_before = _git(owner_worktree, "status", "--porcelain").stdout
            owner_head_before = _git(owner_worktree, "rev-parse", "HEAD").stdout.strip()

            task_metadata = {
                "owner": "gemini",
                "reviewer": "codex2",
                "execution_branch": "gemini/iam-ses-002-successor-4",
                "candidate_sha": candidate_sha,
            }
            config = self._repo_config(root)

            reviewer_request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="wake",
                task_id="IAM-SES-002",
                reason="review_ready_dispatch",
                metadata={"mode": "execution", "task": task_metadata},
            )
            reviewer_workspace, reviewer_branch, reviewer_base_branch, reviewer_source = supervisor.ensure_execution_workspace(
                config, reviewer_request, supervisor.route_task("IAM-SES-002"),
            )

            self.assertEqual(reviewer_branch, candidate_sha)
            self.assertEqual(reviewer_base_branch, "dev")
            self.assertEqual(reviewer_source, "created_review_worktree")
            self.assertNotEqual(reviewer_workspace, owner_worktree.resolve())
            self.assertEqual(_git(reviewer_workspace, "rev-parse", "HEAD").stdout.strip(), candidate_sha)
            self.assertEqual((reviewer_workspace / "candidate.txt").read_text(encoding="utf-8"), "v1\n")
            self.assertEqual(_git(reviewer_workspace, "branch", "--show-current").stdout.strip(), "")

            # The owner's post-handoff drift (both the CI-repair commit and
            # the further dirty write) must be completely untouched.
            self.assertEqual(_git(owner_worktree, "rev-parse", "HEAD").stdout.strip(), owner_head_before)
            self.assertEqual(_git(owner_worktree, "status", "--porcelain").stdout, owner_status_before)

            supervisor.attach_workspace_metadata(
                config, reviewer_request, reviewer_workspace, reviewer_branch, reviewer_base_branch, reviewer_source,
            )
            self.assertIn(f"Reviewing candidate `{candidate_sha}`", reviewer_request.message)
            self.assertIn("detached", reviewer_request.message)
            self.assertNotIn(str(owner_worktree.resolve()), reviewer_request.message)

    def test_reviewer_isolated_from_owner_workspace_wearing_reviewers_old_slug(self) -> None:
        """SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 F1.a regression (3rd rejection round).

        Codex F1.a: `_worktree_belongs_to_slug` matches by *directory name*,
        but a takeover does not rename the directory -- it only changes the
        task's `owner`/`reviewer`/`execution_branch` fields while the branch
        stays checked out wherever it already was. So when today's reviewer
        (codex2) was the *original* owner and its own slug ("codex2-iam-ses-002")
        named that directory, the slug check wrongly says "this is my own
        workspace" even though the directory is now the new owner's (gemini's)
        live, dirty tree -- because the branch that got handed over as
        gemini's `execution_branch` override happens to equal codex2's
        deterministic reviewer-default branch too.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            config = self._repo_config(root)

            # 1. codex2 is originally the owner: this creates branch
            #    codex2/iam-ses-002 at auto/codex2-iam-ses-002.
            original_owner_request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="wake",
                task_id="IAM-SES-002",
                reason="owned_ready_dispatch",
                metadata={
                    "mode": "execution",
                    "task": {"owner": "codex2", "reviewer": "gemini"},
                },
            )
            original_workspace, original_branch, _base, original_source = supervisor.ensure_execution_workspace(
                config, original_owner_request, supervisor.route_task("IAM-SES-002"),
            )
            self.assertEqual(original_branch, "codex2/iam-ses-002")
            self.assertEqual(original_source, "created_worktree")
            owner_worktree = original_workspace
            (owner_worktree / "README.md").write_text("owner wip\n", encoding="utf-8")
            owner_dirty_status_before = _git(owner_worktree, "status", "--porcelain").stdout

            # 2. Legitimate takeover: gemini becomes owner, codex2 becomes
            #    reviewer, and gemini's execution_branch override points at
            #    the exact branch codex2's old directory is still checked
            #    out on.
            handed_off_task = {
                "owner": "gemini",
                "reviewer": "codex2",
                "execution_branch": "codex2/iam-ses-002",
            }

            owner_request = supervisor.DeliveryRequest(
                agent_id="gemini",
                provider="gemini",
                delivery_mode="antigravity",
                message="wake",
                task_id="IAM-SES-002",
                reason="owned_ready_dispatch",
                metadata={"mode": "execution", "task": handed_off_task},
            )
            owner_workspace, owner_branch, _owner_base, owner_source = supervisor.ensure_execution_workspace(
                config, owner_request, supervisor.route_task("IAM-SES-002"),
            )
            self.assertEqual(owner_workspace, owner_worktree.resolve())
            self.assertEqual(owner_branch, "codex2/iam-ses-002")
            self.assertEqual(owner_source, "existing_worktree")

            reviewer_request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="wake",
                task_id="IAM-SES-002",
                reason="review_ready_dispatch",
                metadata={"mode": "execution", "task": handed_off_task},
            )
            reviewer_workspace, reviewer_branch, reviewer_base_branch, reviewer_source = supervisor.ensure_execution_workspace(
                config, reviewer_request, supervisor.route_task("IAM-SES-002"),
            )

            # The reviewer must land somewhere else entirely, despite its own
            # agent/task slug matching the owner's (inherited) directory name.
            self.assertNotEqual(reviewer_workspace, owner_worktree.resolve())
            self.assertNotEqual(reviewer_branch, "codex2/iam-ses-002")
            self.assertEqual(reviewer_base_branch, "dev")
            self.assertEqual((reviewer_workspace / "README.md").read_text(encoding="utf-8"), "test\n")

            # Owner worktree/WIP must be untouched by the reviewer dispatch.
            self.assertEqual(_git(owner_worktree, "status", "--porcelain").stdout, owner_dirty_status_before)
            self.assertEqual(
                _git(owner_worktree, "branch", "--show-current").stdout.strip(),
                "codex2/iam-ses-002",
            )

            supervisor.attach_workspace_metadata(
                config, reviewer_request, reviewer_workspace, reviewer_branch, reviewer_base_branch, reviewer_source,
            )
            self.assertIn(f"`{reviewer_workspace}`", reviewer_request.message)
            self.assertNotIn(f"`{owner_worktree.resolve()}`", reviewer_request.message)

    def test_reviewer_isolated_when_override_preempts_isolated_fallback_name(self) -> None:
        """SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 F1.b regression (3rd rejection round).

        Codex F1.b: once a reviewer's plain default branch is redirected to
        the deterministic `{slug}-isolated-review` fallback, nothing checked
        that fallback itself against the owner's `execution_branch` override.
        An override chosen (by design or coincidence) to equal that exact
        fallback name lets the reviewer's "isolated" branch resolve straight
        back to the owner's live worktree.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            config = self._repo_config(root)

            # A genuinely foreign worktree occupies the reviewer's plain
            # default branch (codex2/iam-ses-002), forcing the fallback path.
            foreign_worktree = root / ".artifacts/worktrees/auto/gemini-iam-ses-002-old"
            _git(root, "worktree", "add", "-b", "codex2/iam-ses-002", str(foreign_worktree), "dev")

            # The owner's execution_branch override is chosen to equal the
            # deterministic isolated-review fallback name codex2 (as
            # reviewer) would otherwise be redirected to.
            override_branch = "codex2-iam-ses-002-isolated-review"
            owner_worktree = root / ".artifacts/worktrees/auto/gemini-iam-ses-002"
            _git(root, "worktree", "add", "-b", override_branch, str(owner_worktree), "dev")
            (owner_worktree / "README.md").write_text("owner wip\n", encoding="utf-8")
            owner_dirty_status_before = _git(owner_worktree, "status", "--porcelain").stdout

            task_metadata = {
                "owner": "gemini",
                "reviewer": "codex2",
                "execution_branch": override_branch,
            }

            owner_request = supervisor.DeliveryRequest(
                agent_id="gemini",
                provider="gemini",
                delivery_mode="antigravity",
                message="wake",
                task_id="IAM-SES-002",
                reason="owned_ready_dispatch",
                metadata={"mode": "execution", "task": task_metadata},
            )
            owner_workspace, owner_branch, _owner_base, owner_source = supervisor.ensure_execution_workspace(
                config, owner_request, supervisor.route_task("IAM-SES-002"),
            )
            self.assertEqual(owner_workspace, owner_worktree.resolve())
            self.assertEqual(owner_branch, override_branch)
            self.assertEqual(owner_source, "existing_worktree")

            reviewer_request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="wake",
                task_id="IAM-SES-002",
                reason="review_ready_dispatch",
                metadata={"mode": "execution", "task": task_metadata},
            )
            reviewer_workspace, reviewer_branch, reviewer_base_branch, reviewer_source = supervisor.ensure_execution_workspace(
                config, reviewer_request, supervisor.route_task("IAM-SES-002"),
            )

            # The reviewer's fallback must not land on the owner's branch,
            # even though the deterministic fallback name coincides with it.
            self.assertNotEqual(reviewer_branch, override_branch)
            self.assertNotEqual(reviewer_workspace, owner_worktree.resolve())
            self.assertNotEqual(reviewer_workspace, foreign_worktree.resolve())
            self.assertEqual(reviewer_base_branch, "dev")
            self.assertEqual((reviewer_workspace / "README.md").read_text(encoding="utf-8"), "test\n")

            # Owner worktree/WIP must be untouched by the reviewer dispatch.
            self.assertEqual(_git(owner_worktree, "status", "--porcelain").stdout, owner_dirty_status_before)
            self.assertEqual(
                _git(owner_worktree, "branch", "--show-current").stdout.strip(),
                override_branch,
            )

            supervisor.attach_workspace_metadata(
                config, reviewer_request, reviewer_workspace, reviewer_branch, reviewer_base_branch, reviewer_source,
            )
            self.assertIn(f"`{reviewer_workspace}`", reviewer_request.message)
            self.assertNotIn(str(owner_worktree.resolve()), reviewer_request.message)

    def test_reviewer_workspace_reuse_requires_detached_head(self) -> None:
        """SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R3-N1 regression (4th rejection round).

        A reviewer workspace that satisfies the commit/clean checks but has
        since had a branch attached to it (e.g. a later owner dispatch whose
        `execution_branch` override happens to name a branch, checked out
        directly in the reviewer's own detached workspace by whatever put it
        there) is no longer a safe "existing_review_worktree" to hand back --
        that attached branch is exactly what let an owner's branch lookup
        claim the same path as its own worktree before this fix. Both
        directions of the bug are covered here: the owner dispatch must not
        resolve into the reviewer's namespace, and a later reviewer dispatch
        must not reuse the now-attached path either.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            dev_tip = _git(root, "rev-parse", "dev").stdout.strip()
            config = self._repo_config(root)
            task_metadata = {
                "owner": "gemini",
                "reviewer": "codex2",
                "execution_branch": "gemini/iam-ses-002-successor-4",
                # Pinned so the reviewer's candidate resolves independent of
                # dispatch order -- the owner's override branch doesn't exist
                # yet at the point of the first reviewer dispatch below.
                "candidate_sha": dev_tip,
            }

            first_reviewer_request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="wake",
                task_id="IAM-SES-002",
                reason="review_ready_dispatch",
                metadata={"mode": "execution", "task": task_metadata},
            )
            first_review_workspace, _branch, _base, first_source = supervisor.ensure_execution_workspace(
                config, first_reviewer_request, supervisor.route_task("IAM-SES-002"),
            )
            self.assertEqual(first_source, "created_review_worktree")
            self.assertEqual(_git(first_review_workspace, "branch", "--show-current").stdout.strip(), "")

            # Simulated drift: something attaches the owner's future
            # execution_branch to the reviewer's still-clean, still-on-candidate
            # workspace (no content change, no dirt -- only a branch ref).
            _git(first_review_workspace, "checkout", "-b", task_metadata["execution_branch"])

            owner_request = supervisor.DeliveryRequest(
                agent_id="gemini",
                provider="gemini",
                delivery_mode="antigravity",
                message="wake",
                task_id="IAM-SES-002",
                reason="owned_ready_dispatch",
                metadata={"mode": "execution", "task": task_metadata},
            )
            owner_workspace, owner_branch, _owner_base, owner_source = supervisor.ensure_execution_workspace(
                config, owner_request, supervisor.route_task("IAM-SES-002"),
            )
            # The owner must get its own workspace, never the reviewer's
            # namespace, even though the reviewer's workspace now carries
            # exactly the branch the owner's override names.
            self.assertNotEqual(owner_workspace, first_review_workspace)
            self.assertEqual(owner_branch, task_metadata["execution_branch"])
            self.assertEqual(owner_source, "created_worktree")
            self.assertEqual(_git(owner_workspace, "branch", "--show-current").stdout.strip(), owner_branch)

            second_reviewer_request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="wake",
                task_id="IAM-SES-002",
                reason="review_ready_dispatch",
                metadata={"mode": "execution", "task": task_metadata},
            )
            second_review_workspace, second_branch, second_base, second_source = supervisor.ensure_execution_workspace(
                config, second_reviewer_request, supervisor.route_task("IAM-SES-002"),
            )
            # A fresh reviewer dispatch must not reuse the now-attached path;
            # it must allocate another safe, still-detached workspace instead.
            self.assertNotEqual(second_review_workspace, first_review_workspace)
            self.assertNotEqual(second_review_workspace, owner_workspace)
            self.assertEqual(second_source, "created_review_worktree")
            self.assertEqual(second_branch, dev_tip)
            self.assertEqual(second_base, "dev")
            self.assertEqual(_git(second_review_workspace, "branch", "--show-current").stdout.strip(), "")
            self.assertEqual((second_review_workspace / "README.md").read_text(encoding="utf-8"), "test\n")

            # The first (now branch-attached) review workspace is left
            # completely untouched -- not reset, not reclaimed.
            self.assertEqual(
                _git(first_review_workspace, "branch", "--show-current").stdout.strip(),
                task_metadata["execution_branch"],
            )
            self.assertEqual(_git(first_review_workspace, "rev-parse", "HEAD").stdout.strip(), dev_tip)

            # Owner concurrent WIP after the fact must not leak into the
            # reviewer's actual (second) workspace.
            (owner_workspace / "README.md").write_text("owner concurrent wip\n", encoding="utf-8")
            self.assertEqual((second_review_workspace / "README.md").read_text(encoding="utf-8"), "test\n")

            supervisor.attach_workspace_metadata(
                config, second_reviewer_request, second_review_workspace, second_branch, second_base, second_source,
            )
            self.assertIn(f"`{second_review_workspace}`", second_reviewer_request.message)
            self.assertIn("no branch is checked out here", second_reviewer_request.message)
            self.assertNotIn(str(owner_workspace.resolve()), second_reviewer_request.message)
            self.assertNotIn(task_metadata["execution_branch"], second_reviewer_request.message)

    def test_reviewer_pinned_candidate_unresolvable_preserves_identity(self) -> None:
        """SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R3-N2 regression (4th rejection round).

        A task can pin a `candidate_sha` that this repository's object
        database cannot resolve yet (e.g. it exists only in a not-yet-fetched
        clone). Before this fix, `_reviewer_candidate_commit` silently fell
        through to the owner branch tip and reported *that* commit as the
        reviewed candidate -- exactly the "present lock silently substituted"
        failure mode this task's brief called out, and a direct contradiction
        of `watch_events.render_wakeup_message`'s locked-candidate guardrail
        text, which always names the task's actual `candidate_sha`.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            config = self._repo_config(root)

            owner_worktree = root / ".artifacts/worktrees/auto/gemini-iam-ses-002"
            _git(root, "worktree", "add", "-b", "gemini/iam-ses-002", str(owner_worktree), "dev")
            owner_tip = _git(owner_worktree, "rev-parse", "HEAD").stdout.strip()

            # A distinct, valid candidate commit exists only in a separate
            # clone -- never fetched into the supervisor's own repo, so it is
            # genuinely unresolvable there (ordinary same-repo handoffs, as
            # covered by test_reviewer_workspace_pins_candidate_sha_despite_owner_drift,
            # remain resolvable and unaffected by this case).
            remote = Path(tmpdir) / "remote-clone"
            _git(root, "clone", str(root), str(remote))
            _git(remote, "config", "user.email", "test@example.com")
            _git(remote, "config", "user.name", "Test User")
            (remote / "README.md").write_text("remote pinned candidate\n", encoding="utf-8")
            _git(remote, "add", "README.md")
            _git(remote, "commit", "-m", "candidate available remotely only")
            pinned = _git(remote, "rev-parse", "HEAD").stdout.strip()

            task_metadata = {
                "owner": "gemini",
                "reviewer": "codex2",
                "execution_branch": "gemini/iam-ses-002",
                "candidate_sha": pinned,
            }
            reviewer_request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="wake",
                task_id="IAM-SES-002",
                reason="review_ready_dispatch",
                metadata={"mode": "execution", "task": task_metadata},
            )
            reviewer_workspace, reviewer_branch, _base, reviewer_source = supervisor.ensure_execution_workspace(
                config, reviewer_request, supervisor.route_task("IAM-SES-002"),
            )

            # The locked candidate's identity must be preserved and reported
            # -- never silently replaced by the owner's resolvable branch tip.
            self.assertEqual(reviewer_branch, pinned)
            self.assertNotEqual(reviewer_branch, owner_tip)
            self.assertEqual(reviewer_source, "unresolvable_pinned_candidate")
            self.assertEqual(reviewer_workspace, root.resolve())

            supervisor.attach_workspace_metadata(
                config, reviewer_request, reviewer_workspace, reviewer_branch, None, reviewer_source,
            )
            self.assertIn(pinned, reviewer_request.message)
            self.assertNotIn(owner_tip, reviewer_request.message)

    def _start_review_dispatch(self, config: dict, task: dict) -> tuple:
        """Drive the real `start_worker_for_request` review dispatch path.

        Mocks only the external delivery adapter and the machine-truth/
        artifact-IO boundaries (`load_status`, `ensure_task_brief`) -- Git,
        workspace allocation, metadata rendering and dispatch decision logic
        all run unmocked, matching the reviewer's R4 verification boundary.
        """
        request = supervisor.DeliveryRequest(
            agent_id="codex2",
            provider="codex2",
            delivery_mode="codex",
            message="wake",
            task_id="IAM-SES-002",
            reason="review_ready_dispatch",
            metadata={"mode": "execution", "task": dict(task)},
        )
        full_task = dict(
            task,
            id="IAM-SES-002",
            status="review",
            reviewer="Codex2",
            candidate_generation="fixture-generation",
        )
        request.metadata["task"] = full_task
        state: dict = {}
        result = DeliveryResult(
            ok=True,
            adapter="test_sink",
            mode="codex",
            target="Codex2",
            auto_delivered=True,
            manual_confirmation_required=False,
            run_id="fixture-review-run",
        )
        adapter = mock.Mock()
        adapter.deliver.return_value = result
        with mock.patch.object(supervisor, "load_status", return_value={"tasks": [full_task]}), \
             mock.patch.object(supervisor, "ensure_task_brief", return_value=None), \
             mock.patch.object(supervisor, "build_adapter", return_value=adapter):
            started = supervisor.start_worker_for_request(
                config, state, {}, request, queue_event_id=None,
                attempt_count=1, event_id_for_log=None,
            )
        return started, adapter, request, state

    def test_unresolvable_pinned_candidate_stops_reviewer_dispatch(self) -> None:
        """SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R4-N1 regression (5th rejection round).

        An `unresolvable_pinned_candidate` workspace result is a fallback to
        the mutable canonical workspace, not a safe review. Before this fix,
        `start_worker_for_request` accepted it anyway: the adapter was
        called and a "running" worker record was created in the canonical
        workspace despite `ensure_reviewer_review_workspace`'s own comment
        saying "fail this dispatch".
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            config = self._repo_config(root)

            owner = root / ".artifacts/worktrees/auto/gemini-iam-ses-002-successor-4"
            _git(root, "worktree", "add", "-b", "gemini/iam-ses-002-successor-4", str(owner), "dev")
            (owner / "README.md").write_text("owner wip\n", encoding="utf-8")
            owner_status_before = _git(owner, "status", "--porcelain").stdout

            remote = Path(tmpdir) / "remote-clone"
            _git(root, "clone", str(root), str(remote))
            _git(remote, "config", "user.email", "test@example.com")
            _git(remote, "config", "user.name", "Test User")
            (remote / "README.md").write_text("remote pinned candidate\n", encoding="utf-8")
            _git(remote, "add", "README.md")
            _git(remote, "commit", "-m", "candidate available remotely only")
            pinned = _git(remote, "rev-parse", "HEAD").stdout.strip()

            # Concurrent dirty state in the canonical root, which the fix
            # must never deliver a review into.
            (root / "README.md").write_text("canonical concurrent wip\n", encoding="utf-8")

            task = {
                "owner": "gemini",
                "reviewer": "codex2",
                "execution_branch": "gemini/iam-ses-002-successor-4",
                "candidate_sha": pinned,
            }
            started, adapter, request, state = self._start_review_dispatch(config, task)

            self.assertFalse(started[0], "unprovisionable review was accepted as a running worker")
            self.assertEqual(started[1], "reviewer_workspace_unavailable:unresolvable_pinned_candidate")
            adapter.deliver.assert_not_called()
            self.assertNotIn("fixture-review-run", state.get("workers", {}))
            self.assertEqual(request.metadata["workspace_source"], "unresolvable_pinned_candidate")
            self.assertEqual(owner_status_before, _git(owner, "status", "--porcelain").stdout)

    def test_worktree_add_failure_stops_reviewer_dispatch(self) -> None:
        """SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R4-N1 regression (5th rejection round).

        A `fallback_canonical` workspace result from a failed
        `git worktree add` (e.g. a stale registration for a manually-removed
        fixture directory) must also stop the dispatch rather than deliver a
        review into the canonical workspace.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            config = self._repo_config(root)
            sha = _git(root, "rev-parse", "HEAD").stdout.strip()

            owner = root / ".artifacts/worktrees/auto/gemini-iam-ses-002-successor-4"
            _git(root, "worktree", "add", "-b", "gemini/iam-ses-002-successor-4", str(owner), "dev")
            (owner / "README.md").write_text("owner wip\n", encoding="utf-8")
            owner_status_before = _git(owner, "status", "--porcelain").stdout

            task = {
                "owner": "gemini",
                "reviewer": "codex2",
                "execution_branch": "gemini/iam-ses-002-successor-4",
                "candidate_sha": sha,
            }

            # Create a normal detached reviewer workspace once, then remove
            # only the disposable fixture directory while Git keeps the
            # worktree registration -- simulating partial cleanup. The next
            # `git worktree add` for the same commit fails for real, with no
            # Git mocking involved.
            first_request = supervisor.DeliveryRequest(
                agent_id="codex2",
                provider="codex2",
                delivery_mode="codex",
                message="wake",
                task_id="IAM-SES-002",
                reason="review_ready_dispatch",
                metadata={"mode": "execution", "task": dict(task)},
            )
            first_workspace, _branch, _base, first_source = supervisor.ensure_execution_workspace(
                config, first_request, supervisor.route_task("IAM-SES-002"),
            )
            self.assertEqual(first_source, "created_review_worktree")
            shutil.rmtree(first_workspace)

            (root / "README.md").write_text("canonical concurrent wip\n", encoding="utf-8")

            started, adapter, request, state = self._start_review_dispatch(config, task)

            self.assertFalse(started[0], "failed isolated worktree was accepted as a running worker")
            self.assertEqual(started[1], "reviewer_workspace_unavailable:fallback_canonical")
            adapter.deliver.assert_not_called()
            self.assertNotIn("fixture-review-run", state.get("workers", {}))
            self.assertEqual(request.metadata["workspace_source"], "fallback_canonical")
            self.assertEqual(owner_status_before, _git(owner, "status", "--porcelain").stdout)

    def test_retry_after_workspace_drift_refreshes_stale_notice(self) -> None:
        """SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R6-N1 regression (7th rejection round).

        `retry_due_workers` reconstructs the retried `DeliveryRequest` from a
        worker's `request_snapshot` (`request_for_worker` ->
        `request_from_snapshot`), which carries forward whatever
        `Supervisor-assigned workspace:` notice was rendered for the
        *original* dispatch. If that original reviewer workspace has since
        drifted (a branch got attached -- see R3-N1/R4-N1's drift scenario),
        `ensure_execution_workspace` safely reallocates a fresh, still-
        detached workspace on retry, but before this fix
        `attach_workspace_metadata` refused to overwrite the notice because
        the heading was already present in the reconstructed message --
        leaving the dispatched prompt naming the stale, now-branch-attached
        old path/workspace instead of the one the worker is actually placed
        in.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            config = self._repo_config(root)
            sha = _git(root, "rev-parse", "HEAD").stdout.strip()

            task = {
                "owner": "gemini",
                "reviewer": "codex2",
                "candidate_sha": sha,
            }
            started, _adapter, request, _state = self._start_review_dispatch(config, task)
            self.assertTrue(started[0], f"initial review dispatch was refused: {started[1]}")
            first_workspace = Path(request.metadata["workspace_root"])
            self.assertEqual(request.metadata["workspace_source"], "created_review_worktree")
            self.assertIn(f"`{first_workspace}`", request.message)
            self.assertIn("no branch is checked out here", request.message)

            # Drift: a branch gets attached to the still-clean, still-on-
            # candidate workspace after delivery (mirrors R3-N1's scenario),
            # making it unsafe to reuse on retry.
            _git(first_workspace, "checkout", "-b", "drift-branch")

            # Reconstruct the retry request through the exact production
            # mechanism `retry_due_workers` uses -- carries the stale,
            # already-rendered notice for `first_workspace` forward.
            snapshot = supervisor.request_snapshot(request)
            retry_request = supervisor.request_from_snapshot(snapshot)
            self.assertIn(f"`{first_workspace}`", retry_request.message)

            full_task = dict(request.metadata["task"])
            state2: dict = {}
            result = DeliveryResult(
                ok=True, adapter="test_sink", mode="codex", target="Codex2",
                auto_delivered=True, manual_confirmation_required=False,
                run_id="fixture-review-retry",
            )
            adapter2 = mock.Mock()
            adapter2.deliver.return_value = result
            with mock.patch.object(supervisor, "load_status", return_value={"tasks": [full_task]}), \
                 mock.patch.object(supervisor, "ensure_task_brief", return_value=None), \
                 mock.patch.object(supervisor, "build_adapter", return_value=adapter2):
                retried = supervisor.start_worker_for_request(
                    config, state2, {}, retry_request, queue_event_id=None,
                    attempt_count=2, event_id_for_log=None,
                )

            self.assertTrue(retried[0], f"retry after safe reallocation was refused: {retried[1]}")
            second_workspace = Path(retry_request.metadata["workspace_root"])
            self.assertNotEqual(second_workspace, first_workspace)
            self.assertEqual(retry_request.metadata["workspace_source"], "created_review_worktree")

            # The rendered message must reflect the NEW allocation, not the
            # stale one carried over from the reconstructed snapshot.
            self.assertIn(f"`{second_workspace}`", retry_request.message)
            self.assertNotIn(f"`{first_workspace}`", retry_request.message)
            self.assertEqual(retry_request.message.count("Supervisor-assigned workspace:"), 1)

    def _start_report_review_dispatch(self, config: dict, extra_task: dict | None = None) -> tuple:
        """Same production path as `_start_review_dispatch`, for a report task.

        `mutates_canonical=false`, `candidate_sha`/`candidate_branch`
        `not_applicable` -- the `not_applicable` sentinel from
        `candidate_required()` (bin/ai_status.py), not a Git ref -- together
        with a matching `candidate_review_handoff` record written by
        `command_handoff`.
        """
        task = {
            "owner": "Gemini",
            "reviewer": "Codex2",
            "task_class": "report",
            "mutates_canonical": False,
            "candidate_sha": "not_applicable",
            "candidate_branch": "not_applicable",
            "candidate_generation": "fixture-generation",
        }
        if extra_task:
            task.update(extra_task)
        if "candidate_review_handoff" not in (extra_task or {}):
            task["candidate_review_handoff"] = {
                key: task[key]
                for key in ("owner", "reviewer", "candidate_sha", "candidate_branch", "candidate_generation")
            }
        roster = {
            **config,
            "agents": {
                **config.get("agents", {}),
                "gemini": {
                    "id": "gemini",
                    "display_name": "Gemini",
                    "provider": "gemini",
                    "adapter": "gemini",
                },
                "codex2": {
                    "id": "codex2",
                    "display_name": "Codex2",
                    "provider": "codex2",
                    "adapter": "codex",
                },
            },
        }
        with mock.patch.object(review_source, "load_config", return_value=roster):
            return self._start_review_dispatch(config, task)

    def test_report_review_without_owner_ref_still_delivers(self) -> None:
        """SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R5-N1 regression.

        A `mutates_canonical=false` report review has no Git candidate to
        isolate at all, so `ensure_reviewer_review_workspace` resolving no
        commit (no owner branch exists, none is expected) must not be
        treated as the R4-N1 provisioning failure. Before this fix, the R4
        gate refused delivery unconditionally on `fallback_canonical`,
        deferring these reviews with `waiting_capacity` forever since no
        owner Git ref will ever appear.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            config = self._repo_config(root)

            # No owner worktree/branch is created -- report reviews never
            # require one.
            started, adapter, request, state = self._start_report_review_dispatch(config)

            self.assertTrue(started[0], f"report review was refused: {started[1]}")
            adapter.deliver.assert_called_once()
            self.assertEqual(request.metadata["workspace_source"], "fallback_canonical")
            self.assertEqual(Path(request.metadata["workspace_root"]), root.resolve())
            self.assertIn("report/evidence review", request.message)

    def test_report_review_with_owner_branch_still_delivers(self) -> None:
        """SR-ORCH-REVIEW-WORKTREE-ISOLATION-20260923 R5-N1 positive control,
        and R6-N2 regression (7th rejection round).

        Same report task, but the owner happens to have a branch too (e.g.
        a mixed-role owner who also does implementation work elsewhere), so
        `ensure_reviewer_review_workspace` resolves it as an ordinary Git
        commit and provisions an isolated worktree rather than falling back.
        Delivery must still succeed either way -- this path was never
        subject to the R4 gate (it isn't `fallback_canonical` or
        `unresolvable_pinned_candidate`), so this is a control confirming
        the R5-N1 fix does not disturb it.

        Before the R6-N2 fix, `attach_workspace_metadata` selected its
        "no Git candidate to isolate" notice for *any*
        `task_is_noncanonical_report` task regardless of what workspace was
        actually assigned, so this genuinely-isolated worktree was falsely
        labelled "(canonical workspace; ...)" even though
        `workspace_root != canonical_root`.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            config = self._repo_config(root)

            owner = root / ".artifacts/worktrees/auto/gemini-iam-ses-002"
            _git(root, "worktree", "add", "-b", "gemini/iam-ses-002", str(owner), "dev")

            started, adapter, request, state = self._start_report_review_dispatch(
                config, {"execution_branch": "gemini/iam-ses-002"},
            )

            self.assertTrue(started[0], f"report review was refused: {started[1]}")
            adapter.deliver.assert_called_once()
            self.assertNotIn(
                request.metadata["workspace_source"],
                ("unresolvable_pinned_candidate", "fallback_canonical"),
            )
            self.assertNotEqual(Path(request.metadata["workspace_root"]), root.resolve())
            self.assertIn("isolated, detached review workspace", request.message)
            self.assertNotIn("canonical workspace; this is a report/evidence review", request.message)

    def test_acceptance_notice_present_on_every_reviewer_workspace_branch(self) -> None:
        """ORCH-ORPHAN-PR-LAND-20260924 F2 regression.

        A notice added to `attach_workspace_metadata` once reached only the
        owner-isolated and coordination-isolated branches, and every
        `is_reviewer` branch silently dropped it. The notice now tells
        workers to verify pages themselves (user instruction 2026-12-23,
        which removed the VM restriction), and a reviewer who misses it would
        send the task back for a person. Assert it on every branch directly
        through the production function.
        """
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            config = self._repo_config(root)
            canonical_root = root.resolve()
            isolated = root / ".artifacts/worktrees/auto/codex2-review"
            isolated.mkdir(parents=True)

            def notice_present(message: str) -> bool:
                return "verify pages yourself" in message and "VM restriction" not in message

            # isolated, detached review workspace
            r1 = supervisor.DeliveryRequest(
                agent_id="codex2", provider="codex2", delivery_mode="codex",
                message="wake", task_id="T-1", reason="review_ready_dispatch",
                metadata={"mode": "execution"},
            )
            supervisor.attach_workspace_metadata(
                config, r1, isolated, "deadbeefcafe", "dev", "created_review_worktree",
            )
            self.assertTrue(notice_present(r1.message), "isolated reviewer workspace missing acceptance notice")

            # canonical fallback (isolated review workspace could not be created)
            r2 = supervisor.DeliveryRequest(
                agent_id="codex2", provider="codex2", delivery_mode="codex",
                message="wake", task_id="T-2", reason="review_ready_dispatch",
                metadata={"mode": "execution"},
            )
            supervisor.attach_workspace_metadata(
                config, r2, canonical_root, "deadbeefcafe", "dev", "fallback_canonical",
            )
            self.assertTrue(notice_present(r2.message), "reviewer canonical fallback missing acceptance notice")

            # unresolvable pinned candidate
            r3 = supervisor.DeliveryRequest(
                agent_id="codex2", provider="codex2", delivery_mode="codex",
                message="wake", task_id="T-3", reason="review_ready_dispatch",
                metadata={"mode": "execution"},
            )
            supervisor.attach_workspace_metadata(
                config, r3, canonical_root, "deadbeefcafe", "dev", "unresolvable_pinned_candidate",
            )
            self.assertTrue(notice_present(r3.message), "unresolvable pinned candidate missing acceptance notice")

            # noncanonical report/evidence review, no Git candidate to isolate
            r4 = supervisor.DeliveryRequest(
                agent_id="codex2", provider="codex2", delivery_mode="codex",
                message="wake", task_id="T-4", reason="review_ready_dispatch",
                metadata={
                    "mode": "execution",
                    "task": {"task_class": "report", "mutates_canonical": False},
                },
            )
            supervisor.attach_workspace_metadata(
                config, r4, canonical_root, None, None, "fallback_canonical",
            )
            self.assertTrue(notice_present(r4.message), "report/evidence review missing acceptance notice")

    def test_node_dependency_preparation_notice_present_for_owner_and_reviewer(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir) / "repo"
            root.mkdir()
            self._init_repo(root)
            config = self._repo_config(root)
            canonical_root = root.resolve()
            owner_wt = root / ".artifacts/worktrees/auto/gemini2-t1"
            owner_wt.mkdir(parents=True)
            reviewer_wt = root / ".artifacts/worktrees/auto/claude2-review"
            reviewer_wt.mkdir(parents=True)
            coord_wt = root / ".artifacts/worktrees/auto/gemini2-coord"
            coord_wt.mkdir(parents=True)

            cases = [
                (
                    "owner isolated",
                    supervisor.DeliveryRequest(
                        agent_id="gemini2", provider="gemini2", delivery_mode="antigravity",
                        message="wake", task_id="T-1", reason="owned_in_progress_dispatch",
                        metadata={"mode": "execution"},
                    ),
                    owner_wt, "gemini2/t-1", "dev", "created_worktree", str(owner_wt),
                ),
                (
                    "reviewer isolated",
                    supervisor.DeliveryRequest(
                        agent_id="claude2", provider="claude2", delivery_mode="claude_cli",
                        message="wake", task_id="T-1", reason="review_ready_dispatch",
                        metadata={"mode": "execution"},
                    ),
                    reviewer_wt, "deadbeefcafe", "dev", "created_review_worktree", str(reviewer_wt),
                ),
                (
                    "reviewer canonical fallback",
                    supervisor.DeliveryRequest(
                        agent_id="claude2", provider="claude2", delivery_mode="claude_cli",
                        message="wake", task_id="T-2", reason="review_ready_dispatch",
                        metadata={"mode": "execution"},
                    ),
                    canonical_root, "deadbeefcafe", "dev", "fallback_canonical", "<worktree-path>",
                ),
                (
                    "reviewer unresolvable",
                    supervisor.DeliveryRequest(
                        agent_id="claude2", provider="claude2", delivery_mode="claude_cli",
                        message="wake", task_id="T-3", reason="review_ready_dispatch",
                        metadata={"mode": "execution"},
                    ),
                    canonical_root, "deadbeefcafe", "dev", "unresolvable_pinned_candidate", "<worktree-path>",
                ),
                (
                    "reviewer noncanonical report",
                    supervisor.DeliveryRequest(
                        agent_id="claude2", provider="claude2", delivery_mode="claude_cli",
                        message="wake", task_id="T-4", reason="review_ready_dispatch",
                        metadata={"mode": "execution", "task": {"task_class": "report", "mutates_canonical": False}},
                    ),
                    canonical_root, None, None, "fallback_canonical", "<worktree-path>",
                ),
                (
                    "coordination isolated",
                    supervisor.DeliveryRequest(
                        agent_id="gemini2", provider="gemini2", delivery_mode="antigravity",
                        message="wake", task_id=None, reason="coordination:audit",
                        metadata={"mode": "coordination"},
                    ),
                    coord_wt, None, "dev", "created_coordination_worktree", str(coord_wt),
                ),
            ]
            for label, req, ws, branch, base_branch, source, expected_root in cases:
                with self.subTest(case=label):
                    supervisor.attach_workspace_metadata(config, req, ws, branch, base_branch, source)
                    msg = req.message
                    self.assertIn(
                        f"python3 tools/development-orchestrator/bin/ensure-local-node-modules.py repair --root {expected_root}",
                        msg,
                    )
                    self.assertIn("docs-only or Python-only", msg)
                    self.assertIn("df -h /", msg)
                    self.assertIn("20G", msg)
                    self.assertIn("20480M", msg)
                    self.assertIn("Do NOT run `pnpm install` directly", msg)
                    self.assertIn("packages/control-plane-auth", msg)
                    self.assertIn("pnpm --filter @drts/control-plane-auth build", msg)

    def test_workspace_provisioning_never_runs_pnpm_install_in_dispatch_loop(self) -> None:
        cases = [
            (
                "created_worktree",
                {
                    "agent_id": "gemini2",
                    "provider": "gemini2",
                    "delivery_mode": "antigravity",
                    "task_id": "T-NO-INSTALL",
                    "metadata": {"mode": "execution"},
                },
                False,
            ),
            (
                "created_review_worktree",
                {
                    "agent_id": "claude2",
                    "provider": "claude2",
                    "delivery_mode": "claude_cli",
                    "task_id": "T-NO-INSTALL",
                    "reason": "review_ready_dispatch",
                    "metadata": {
                        "mode": "execution",
                        "task": {"owner": "gemini2", "execution_branch": "gemini2/t-no-install"},
                    },
                },
                False,
            ),
            (
                "created_coordination_worktree",
                {
                    "agent_id": "gemini2",
                    "provider": "gemini2",
                    "delivery_mode": "antigravity",
                    "task_id": None,
                    "reason": "coordination:audit",
                    "metadata": {"mode": "coordination", "workspace_key": "audit"},
                },
                True,
            ),
        ]
        real_run = subprocess.run
        real_popen = subprocess.Popen
        for expected_source, fields, reuse_check in cases:
            with self.subTest(source=expected_source), tempfile.TemporaryDirectory() as tmpdir:
                root = self._workspace_repo(tmpdir)
                _git(root, "branch", "gemini2/t-no-install")
                config = self._repo_config(root)
                request = supervisor.DeliveryRequest(message="wake", **copy.deepcopy(fields))
                routing = supervisor.route_task(request.task_id) if request.task_id else None
                commands: list[list[str]] = []

                def _record(cmd) -> None:
                    if isinstance(cmd, (list, tuple)):
                        commands.append([str(part) for part in cmd])
                    else:
                        commands.append([str(cmd)])

                def spy_run(cmd, *args, **kwargs):
                    _record(cmd)
                    return real_run(cmd, *args, **kwargs)

                def spy_popen(cmd, *args, **kwargs):
                    _record(cmd)
                    return real_popen(cmd, *args, **kwargs)

                with (
                    mock.patch.object(subprocess, "run", side_effect=spy_run),
                    mock.patch.object(subprocess, "Popen", side_effect=spy_popen),
                ):
                    workspace, _, _, source = supervisor.ensure_execution_workspace(config, request, routing)
                    self.assertEqual(source, expected_source)
                    self.assertTrue(workspace.is_dir())
                    if reuse_check:
                        reused_ws, _, _, reused_source = supervisor.ensure_execution_workspace(config, request, routing)
                        self.assertEqual(reused_source, "existing_coordination_worktree")
                        self.assertEqual(reused_ws, workspace)

                for cmd in commands:
                    joined = " ".join(cmd)
                    self.assertNotIn("pnpm", joined)
                    self.assertNotIn("ensure-local-node-modules", joined)


class RunOnceSupervisorStateTests(unittest.TestCase):
    def test_mode_occupancy_does_not_count_active_queue_event_as_pending(self) -> None:
        state = {
            "workers": {
                "run-1": {
                    "status": "running",
                    "queue_event_id": "evt-active",
                    "request_snapshot": {
                        "reason": "owned_ready_dispatch",
                        "metadata": {"mode": "execution"},
                    },
                }
            },
            "queue": {
                "events": {
                    "evt-active": {"status": "started", "mode": "execution", "run_id": "run-1"},
                    "evt-queued": {"status": "queued", "mode": "execution"},
                    "evt-pending": {"status": "manual_pending", "mode": "coordination"},
                }
            },
            "supervisor": {},
        }

        supervisor.update_supervisor_mode_metadata(
            state,
            focus_mode="execution",
            heartbeat_at="2026-05-18T00:00:00Z",
        )

        self.assertEqual(
            state["supervisor"]["mode_occupancy"]["execution"],
            {"running": 1, "pending": 0, "queued": 1},
        )
        self.assertEqual(
            state["supervisor"]["mode_occupancy"]["coordination"],
            {"running": 0, "pending": 1, "queued": 0},
        )

    def test_heartbeat_lag_seconds_reports_gap(self) -> None:
        lag = supervisor.heartbeat_lag_seconds(
            "2026-04-06T12:00:00Z",
            "2026-04-06T12:00:12Z",
        )

        self.assertEqual(lag, 12.0)

    def test_mark_supervisor_stopped_clears_pid_workers_and_chair_review(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            state_path = root / "state.json"
            event_queue_path = root / "event-queue.jsonl"
            activity_log_path = root / "activity-log.jsonl"
            status_path = root / "ai-status.json"
            approval_path = root / "approval-queue.json"
            state_path.write_text(
                json.dumps(
                    {
                        "queue": {
                            "events": {
                                "evt-worker": {"status": "started", "run_id": "run-worker"},
                                "evt-chair": {"status": "started", "run_id": "run-chair"},
                            }
                        },
                        "workers": {
                            "run-worker": {
                                "run_id": "run-worker",
                                "status": "running",
                                "pid": 4242,
                                "queue_event_id": "evt-worker",
                                "task_id": "TASK-1",
                                "provider": "codex",
                                "request_snapshot": {
                                    "reason": "owned_in_progress_dispatch",
                                    "metadata": {"mode": "execution"},
                                },
                            },
                        },
                        "chair_review": {
                            "active_review": {
                                "agent": "Gemini2",
                                "agent_id": "gemini2",
                                "reason": "provider_health_triage",
                                "queue_event_id": "evt-chair",
                            }
                        },
                        "supervisor": {
                            "pid": 4241,
                            "focus_mode": "execution",
                            "mode_status": "active",
                            "lifecycle": "running",
                        },
                    },
                    ensure_ascii=False,
                )
                + "\n",
                encoding="utf-8",
            )
            event_queue_path.write_text(
                "\n".join(
                    [
                        json.dumps({"event_id": "evt-worker"}),
                        json.dumps({"event_id": "evt-chair"}),
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            activity_log_path.write_text("", encoding="utf-8")
            status_path.write_text('{"tasks":[]}\n', encoding="utf-8")
            approval_path.write_text('{"pending":[],"history":[]}\n', encoding="utf-8")
            config = {
                "paths": {
                    "state_file": str(state_path),
                    "event_queue": str(event_queue_path),
                    "activity_log": str(activity_log_path),
                    "status_file": str(status_path),
                    "approval_queue": str(approval_path),
                },
                "ready_dispatcher": {
                    "active_worker_statuses": ["running", "stalled", "waiting_approval", "manual_pending"]
                },
            }

            with mock.patch.object(supervisor, "terminate_worker_pids", return_value={4242: True}) as terminate:
                changed = supervisor.mark_supervisor_stopped(
                    config,
                    reason="signal:SIGTERM",
                    signum=15,
                    terminate_workers=True,
                )

            self.assertTrue(changed)
            # Workers are signalled in one overlapped sweep, not one serial
            # grace period each, so the stop stays inside systemd's budget.
            terminate.assert_called_once_with([4242])
            saved = json.loads(state_path.read_text(encoding="utf-8"))
            self.assertIsNone(saved["supervisor"]["pid"])
            self.assertEqual(saved["supervisor"]["last_pid"], 4241)
            self.assertEqual(saved["supervisor"]["lifecycle"], "stopped")
            self.assertEqual(saved["supervisor"]["mode_status"], "stopped")
            self.assertEqual(saved["supervisor"]["stop_reason"], "signal:SIGTERM")
            self.assertEqual(saved["workers"]["run-worker"]["status"], "interrupted")
            self.assertIsNone(saved["workers"]["run-worker"]["pid"])
            self.assertEqual(saved["workers"]["run-worker"]["stopped_pid"], 4242)
            self.assertEqual(saved["queue"]["events"]["evt-worker"]["status"], "failed")
            self.assertIn("Supervisor stopped", saved["queue"]["events"]["evt-worker"]["error"])
            self.assertEqual(saved["queue"]["events"]["evt-chair"]["status"], "failed")
            self.assertIsNone(saved["chair_review"]["active_review"])
            self.assertEqual(saved["chair_review"]["interrupted_review"]["agent_id"], "gemini2")
            self.assertEqual(saved["chair_review"]["interrupted_review"]["reason"], "provider_health_triage")
            self.assertEqual(
                saved["chair_review"]["interrupted_review"]["interruption_reason"],
                "signal:SIGTERM",
            )
            self.assertEqual(saved["supervisor"]["mode_occupancy"]["execution"]["running"], 0)

    def test_signal_handler_raises_controlled_shutdown(self) -> None:
        with self.assertRaises(supervisor.SupervisorShutdown) as ctx:
            supervisor.raise_supervisor_shutdown(signal.SIGTERM, None)

        self.assertEqual(ctx.exception.signum, signal.SIGTERM)
        self.assertEqual(ctx.exception.reason, "signal:SIGTERM")

    def test_run_once_re_stamps_current_pid_after_watch_reload(self) -> None:
        config = {
            "schema": {
                "tasks_path": "tasks",
                "task_id_field": "id",
                "assignee_field": "owner",
                "reviewer_field": "reviewer",
            },
            "supervisor": {},
            "watcher": {},
            "ready_dispatcher": {},
            "providers": {},
            "agents": {},
        }
        initial_state = {
            "queue": {"events": {}},
            "workers": {},
            "approvals": {},
            "supervisor": {
                "pid": 61209,
                "started_at": "2026-04-05T12:44:57Z",
                "last_heartbeat_at": "2026-04-06T04:17:26Z",
            },
        }
        saved_state: dict[str, object] = {}

        def capture_save(_config: dict[str, object], state: dict[str, object]) -> None:
            saved_state.clear()
            saved_state.update(state)

        with (
            mock.patch.object(supervisor, "write_supervisor_pid"),
            mock.patch.object(supervisor, "load_runtime_state", side_effect=[dict(initial_state), dict(initial_state)]),
            mock.patch.object(supervisor, "load_status", return_value={"tasks": [], "execution_mode": "supervisor_managed_execution"}),
            mock.patch.object(supervisor, "prune_stale_approvals", return_value=False),
            mock.patch.object(supervisor, "load_provider_report", return_value={}),
            mock.patch.object(supervisor, "run_scan", return_value=False),
            mock.patch.object(supervisor, "poll_workers", return_value=False),
            mock.patch.object(supervisor, "reconcile_queue_records", return_value=False),
            mock.patch.object(supervisor, "prune_event_queue", return_value=False),
            mock.patch.object(supervisor, "dispatch_ready_tasks", return_value=False),
            mock.patch.object(supervisor, "process_queue", return_value=False),
            mock.patch.object(supervisor, "sync_github_bus", return_value=False),
            mock.patch.object(supervisor, "trim_worker_history"),
            mock.patch.object(supervisor, "trim_seen_events"),
            mock.patch.object(supervisor, "save_runtime_state", side_effect=capture_save),
        ):
            supervisor.run_once(config, watch=True, replay=False)

        self.assertEqual(saved_state["supervisor"]["pid"], os.getpid())
        self.assertIsNotNone(saved_state["supervisor"]["last_heartbeat_at"])
        self.assertEqual(saved_state["supervisor"]["started_at"], saved_state["supervisor"]["last_heartbeat_at"])

    def test_run_once_can_skip_pid_file_management(self) -> None:
        config = {
            "schema": {
                "tasks_path": "tasks",
                "task_id_field": "id",
                "assignee_field": "owner",
                "reviewer_field": "reviewer",
            },
            "supervisor": {},
            "watcher": {},
            "ready_dispatcher": {},
            "providers": {},
            "agents": {},
        }

        with (
            mock.patch.object(supervisor, "write_supervisor_pid") as write_pid,
            mock.patch.object(supervisor, "load_runtime_state", return_value={"queue": {"events": {}}, "workers": {}, "approvals": {}, "supervisor": {}}),
            mock.patch.object(supervisor, "load_status", return_value={"tasks": [], "execution_mode": "supervisor_managed_execution"}),
            mock.patch.object(supervisor, "prune_stale_approvals", return_value=False),
            mock.patch.object(supervisor, "load_provider_report", return_value={}),
            mock.patch.object(supervisor, "run_scan", return_value=False),
            mock.patch.object(supervisor, "poll_workers", return_value=False),
            mock.patch.object(supervisor, "reconcile_queue_records", return_value=False),
            mock.patch.object(supervisor, "prune_event_queue", return_value=False),
            mock.patch.object(supervisor, "dispatch_ready_tasks", return_value=False),
            mock.patch.object(supervisor, "process_queue", return_value=False),
            mock.patch.object(supervisor, "sync_github_bus", return_value=False),
            mock.patch.object(supervisor, "trim_worker_history"),
            mock.patch.object(supervisor, "trim_seen_events"),
            mock.patch.object(supervisor, "save_runtime_state"),
        ):
            supervisor.run_once(config, watch=False, replay=False, once=True, manage_pid_file=False)

        write_pid.assert_not_called()

    def test_main_once_skips_daemon_pid_management(self) -> None:
        args = mock.Mock(
            quiet=False,
            config="config.json",
            poll_interval=None,
            no_watch=False,
            replay=False,
            verbose=False,
            once=True,
        )

        with (
            mock.patch.object(supervisor, "parse_args", return_value=args),
            mock.patch.object(supervisor, "load_config", return_value={"supervisor": {"poll_interval_seconds": 2.0}}),
            mock.patch.object(supervisor, "terminate_older_supervisors") as terminate_old,
            mock.patch.object(supervisor.atexit, "register") as register_exit,
            mock.patch.object(supervisor, "write_supervisor_pid") as write_pid,
            mock.patch.object(supervisor, "run_once", return_value=False) as run_once,
        ):
            result = supervisor.main()

        self.assertEqual(result, 0)
        terminate_old.assert_not_called()
        register_exit.assert_not_called()
        write_pid.assert_not_called()
        run_once.assert_called_once()
        self.assertFalse(run_once.call_args.kwargs["manage_pid_file"])

    def test_safe_load_approval_state_filters_non_pending_entries(self) -> None:
        config: dict[str, object] = {}

        with mock.patch.object(
            supervisor,
            "load_approval_state",
            return_value={
                "pending": [
                    {"approval_id": "apr-1", "status": "pending"},
                    {"approval_id": "apr-2", "status": "denied"},
                ],
                "history": [{"approval_id": "apr-old", "status": "resolved"}],
            },
        ):
            state = supervisor.safe_load_approval_state(config)

        self.assertEqual(state["pending"], [{"approval_id": "apr-1", "status": "pending"}])
        self.assertEqual(state["history"], [{"approval_id": "apr-old", "status": "resolved"}])


class WorkerProcessActivityTests(unittest.TestCase):
    def test_parses_proc_stat_with_spaces_in_process_name(self) -> None:
        parsed = supervisor.parse_proc_stat_process_accounting(
            "123 (worker with spaces) R 7 0 0 0 0 0 0 0 0 0 11 13"
        )

        self.assertEqual(parsed, (7, 24))




SUPERVISOR_SCRIPT_REL = "tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py"


class SingleSupervisorGuardTests(unittest.TestCase):
    """The cwd these pass is the one the gate compares against.

    They passed `supervisor.REPO_ROOT` -- where the code lives -- while the
    gate compares proc_cwd against CANONICAL_ROOT, where machine truth lives.
    In the canonical checkout the two are the same directory, so the mistake
    is invisible exactly where anyone would look, which is how the identical
    confusion has now surfaced five separate times in this module.

    It is not invisible to the pre-merge gate. That gate checks a candidate out
    under tempfile.TemporaryDirectory and runs this suite there, so REPO_ROOT
    is /tmp/premerge-*/candidate while CANONICAL_ROOT stays the real checkout.
    The assertion below then reads False and dev goes red under a gate that
    GitHub CI, which runs from the canonical checkout, reports green -- the
    same shape as ORCH-PREMERGE-ENV-001, arrived at by a different road.
    """

    def test_supervisor_cmdline_matches_actual_python_process(self) -> None:
        repo_root = str(supervisor.CANONICAL_ROOT)

        self.assertTrue(
            supervisor.supervisor_cmdline_matches_current_script(
                ["/usr/bin/python3", "tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py", "--config", "config.json"],
                repo_root,
            )
        )

    def test_supervisor_cmdline_ignores_timeout_parent_wrapper(self) -> None:
        repo_root = str(supervisor.CANONICAL_ROOT)

        self.assertFalse(
            supervisor.supervisor_cmdline_matches_current_script(
                ["timeout", "15", "/usr/bin/python3", "tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py", "--verbose"],
                repo_root,
            )
        )

    def test_supervisor_cmdline_ignores_shell_launcher(self) -> None:
        repo_root = str(supervisor.CANONICAL_ROOT)

        self.assertFalse(
            supervisor.supervisor_cmdline_matches_current_script(
                ["/bin/bash", "-lc", "python3 tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py --verbose"],
                repo_root,
            )
        )

    def test_the_gate_holds_when_the_code_lives_outside_the_canonical_root(self) -> None:
        """Reproduces the pre-merge gate's layout without needing its checkout.

        REPO_ROOT moves with the code; CANONICAL_ROOT does not. Pinning the
        two apart here means this file fails in the canonical checkout the
        next time a cwd argument is taken from the wrong one, instead of only
        under a gate nobody reads the output of.
        """
        with mock.patch.object(supervisor, "REPO_ROOT", Path("/tmp/premerge-abc123/candidate")):
            self.assertTrue(
                supervisor.supervisor_cmdline_matches_current_script(
                    ["/usr/bin/python3", SUPERVISOR_SCRIPT_REL, "--config", "config.json"],
                    str(supervisor.CANONICAL_ROOT),
                )
            )
            self.assertFalse(
                supervisor.supervisor_cmdline_matches_current_script(
                    ["/usr/bin/python3", SUPERVISOR_SCRIPT_REL, "--config", "config.json"],
                    "/tmp/premerge-abc123/candidate",
                )
            )

    def test_terminate_older_supervisors_kills_only_older_matching_processes(self) -> None:
        config = {"activity_log": "/tmp/fake-log.jsonl"}
        killed: list[tuple[int, int]] = []
        alive = {101: True, 202: True, 404: True}

        def fake_kill(pid: int, sig: int) -> None:
            killed.append((pid, sig))
            if sig in {supervisor.signal.SIGTERM, supervisor.signal.SIGKILL}:
                alive[pid] = False

        with (
            mock.patch.object(supervisor, "iter_matching_supervisor_pids", return_value=[101, 202, 404]),
            mock.patch.object(supervisor, "pid_is_alive", side_effect=lambda pid: alive.get(pid, False)),
            mock.patch.object(supervisor.os, "getpid", return_value=202),
            mock.patch.object(supervisor.os, "kill", side_effect=fake_kill),
            mock.patch.object(supervisor.time, "sleep"),
            mock.patch.object(supervisor, "write_activity_log") as write_activity_log,
        ):
            supervisor.terminate_older_supervisors(config)

        self.assertEqual(killed, [(101, supervisor.signal.SIGTERM)])
        write_activity_log.assert_called_once()
        payload = write_activity_log.call_args.args[1]
        self.assertEqual(payload["type"], "supervisor_replaced")
        self.assertEqual(payload["old_pid"], 101)
        self.assertEqual(payload["new_pid"], 202)


class WorkerReassignmentTests(EvidenceOutputIsolation, unittest.TestCase):
    def setUp(self) -> None:
        super().setUp()
        self.config = {
            "worker_reassignment": {
                "enabled": True,
                "after_attempts": 2,
                "reassign_on_terminal_failure": True,
                "owner_fallbacks": {
                    "Gemini": ["Codex", "Claude", "Claude2"],
                },
                "reviewer_fallbacks": {
                    "Gemini": ["Codex", "Claude", "Claude2"],
                },
            },
            "agents": {
                "claude": {"display_name": "Claude"},
                "gemini": {"display_name": "Gemini"},
                "codex": {"display_name": "Codex"},
                "claude2": {"display_name": "Claude2"},
            },
        }

    def test_default_reassignment_fallbacks_do_not_reintroduce_retired_lanes(self) -> None:
        settings = supervisor.worker_reassignment_settings({})

        serialized = json.dumps(settings.get("owner_fallbacks", {})) + json.dumps(settings.get("reviewer_fallbacks", {}))
        self.assertNotIn("Qwen", serialized)
        self.assertNotIn("Grok", serialized)
        self.assertIn("Claude2", serialized)
        self.assertIn("Gemini2", serialized)

    def test_reassigns_review_task_to_new_reviewer_after_repeated_failure(self) -> None:
        worker = {
            "task_id": "P3-001",
            "agent_id": "gemini",
            "retry_count": 1,
            "run_id": "gemini-run-1",
        }
        status = {
            "tasks": [
                {
                    "id": "P3-001",
                    "status": "review",
                    "owner": "Claude",
                    "reviewer": "Gemini",
                }
            ]
        }

        with (
            mock.patch.object(supervisor, "load_status", return_value=status),
            mock.patch.object(supervisor, "persist_task_reassignment", return_value=True) as persist,
            mock.patch.object(supervisor, "write_activity_log") as write_activity_log,
        ):
            reassigned_to = supervisor.maybe_reassign_task_after_worker_failure(
                self.config,
                worker,
                "status: 429",
            )

        self.assertEqual(reassigned_to, "Codex")
        persist.assert_called_once()
        kwargs = persist.call_args.kwargs
        self.assertEqual(kwargs["task_id"], "P3-001")
        self.assertEqual(kwargs["new_owner"], "Claude")
        self.assertEqual(kwargs["new_reviewer"], "Codex")
        self.assertEqual(kwargs["handoff_to"], "Codex")
        write_activity_log.assert_called_once()
        self.assertEqual(write_activity_log.call_args.args[1]["type"], "task_reassigned")

    def test_reassigns_owned_task_to_new_owner_after_repeated_failure(self) -> None:
        worker = {
            "task_id": "LP-003",
            "agent_id": "gemini",
            "retry_count": 1,
            "run_id": "gemini-run-2",
        }
        status = {
            "tasks": [
                {
                    "id": "LP-003",
                    "status": "in_progress",
                    "owner": "Gemini",
                    "reviewer": "Claude",
                }
            ]
        }

        with (
            mock.patch.object(supervisor, "load_status", return_value=status),
            mock.patch.object(supervisor, "persist_task_reassignment", return_value=True) as persist,
            mock.patch.object(supervisor, "write_activity_log"),
        ):
            reassigned_to = supervisor.maybe_reassign_task_after_worker_failure(
                self.config,
                worker,
                "status: 429",
            )

        self.assertEqual(reassigned_to, "Codex")
        kwargs = persist.call_args.kwargs
        self.assertEqual(kwargs["task_id"], "LP-003")
        self.assertEqual(kwargs["new_owner"], "Codex")
        self.assertEqual(kwargs["new_reviewer"], "Claude")

    def test_reassigns_owner_task_to_new_owner_after_repeated_failure(self) -> None:
        config = {
            **self.config,
            "worker_reassignment": {
                **self.config["worker_reassignment"],
                "owner_fallbacks": {
                    **self.config["worker_reassignment"]["owner_fallbacks"],
                    "Claude": ["Claude2", "Gemini", "Codex"],
                },
                "reviewer_fallbacks": {
                    **self.config["worker_reassignment"]["reviewer_fallbacks"],
                    "Claude": ["Claude2", "Gemini", "Codex"],
                },
            },
            "agents": {
                **self.config["agents"],
            },
        }
        worker = {
            "task_id": "RUN-001",
            "agent_id": "claude",
            "retry_count": 5,
            "run_id": "claude-run-9",
        }
        status = {
            "tasks": [
                {
                    "id": "RUN-001",
                    "status": "in_progress",
                    "owner": "Claude",
                    "reviewer": "Codex",
                }
            ]
        }

        with (
            mock.patch.object(supervisor, "load_status", return_value=status),
            mock.patch.object(supervisor, "persist_task_reassignment", return_value=True) as persist,
            mock.patch.object(supervisor, "write_activity_log"),
        ):
            reassigned_to = supervisor.maybe_reassign_task_after_worker_failure(
                config,
                worker,
                "You've hit your limit · resets 1pm (Asia/Taipei)",
                terminal=True,
            )

        self.assertEqual(reassigned_to, "Claude2")
        kwargs = persist.call_args.kwargs
        self.assertEqual(kwargs["task_id"], "RUN-001")
        self.assertEqual(kwargs["new_owner"], "Claude2")
        self.assertEqual(kwargs["new_reviewer"], "Codex")

    def test_reassign_skips_quota_paused_fallback_agent(self) -> None:
        config = {
            **self.config,
            "worker_reassignment": {
                **self.config["worker_reassignment"],
                "owner_fallbacks": {
                    **self.config["worker_reassignment"]["owner_fallbacks"],
                    "Claude": ["Claude2", "Gemini", "Codex"],
                },
                "reviewer_fallbacks": {
                    **self.config["worker_reassignment"]["reviewer_fallbacks"],
                    "Claude": ["Claude2", "Gemini", "Codex"],
                },
            },
            "agents": {
                **self.config["agents"],
                "claude2": {"display_name": "Claude2"},
            },
        }
        worker = {
            "task_id": "RUN-PAUSED",
            "agent_id": "claude",
            "retry_count": 5,
            "run_id": "claude-run-paused",
        }
        status = {
            "tasks": [
                {
                    "id": "RUN-PAUSED",
                    "status": "in_progress",
                    "owner": "Claude",
                    "reviewer": "Codex",
                }
            ]
        }
        state = {
            "provider_pauses": {
                "claude2": {
                    "schema": 3,
                    "scope": "lane",
                    "lane_id": "claude2",
                    "kind": "quota",
                    "reason": "provider quota exhausted",
                    "paused_at": "2026-04-16T00:00:00Z",
                    "resume_at": 9999999999,
                }
            }
        }

        with (
            mock.patch.object(supervisor, "load_status", return_value=status),
            mock.patch.object(supervisor, "persist_task_reassignment", return_value=True) as persist,
            mock.patch.object(supervisor, "write_activity_log"),
        ):
            reassigned_to = supervisor.maybe_reassign_task_after_worker_failure(
                config,
                worker,
                "You've hit your limit · resets 1pm (Asia/Taipei)",
                terminal=True,
                state=state,
            )

        self.assertEqual(reassigned_to, "Gemini")
        kwargs = persist.call_args.kwargs
        self.assertEqual(kwargs["task_id"], "RUN-PAUSED")
        self.assertEqual(kwargs["new_owner"], "Gemini")
        self.assertEqual(kwargs["new_reviewer"], "Codex")

    def test_retry_wrapper_passes_state_into_reassignment(self) -> None:
        config = {
            **self.config,
            "worker_retry": {
                "max_attempts": 0,
                "fallback_mode": "none",
            },
        }
        state = {"provider_pauses": {}}
        worker = {
            "run_id": "gemini-run-wrapper",
            "task_id": "WRAP-001",
            "provider": "gemini",
            "agent_id": "gemini",
            "retry_count": 0,
            "queue_event_id": "evt-wrap-1",
        }

        with (
            mock.patch.object(supervisor, "request_for_worker", return_value={"task_id": "WRAP-001"}),
            mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value="Codex") as maybe_reassign,
            mock.patch.object(supervisor, "finalize_queue_event_record"),
        ):
            handled, changed = supervisor.maybe_trigger_retry_or_fallback(
                config,
                state,
                {},
                worker,
                "status: 429",
            )

        self.assertTrue(handled)
        self.assertTrue(changed)
        self.assertEqual(worker["status"], "reassigned")
        self.assertEqual(worker["reassigned_to"], "Codex")
        self.assertIs(maybe_reassign.call_args.kwargs["state"], state)

    def test_capacity_retry_respects_backoff_without_pausing_lane_early(self) -> None:
        """Verify that capacity errors under the max_attempts threshold only backoff the specific task, keeping the lane open."""
        config = {
            **self.config,
            "agents": {
                **self.config["agents"],
                "gemini2": {"display_name": "Gemini2", "provider": "gemini2"},
            },
            "worker_retry": {
                "max_attempts": 1,
                "backoff_schedule_seconds": [60],
                "jitter_seconds": 0,
                "fallback_mode": "none",
                "transient_error_patterns": ["429", "resource_exhausted", "no capacity available"],
            },
        }
        state = {}
        worker = {
            "run_id": "gemini2-run-capacity",
            "task_id": "CAP-001",
            "provider": "gemini2",
            "agent_id": "gemini2",
            "retry_count": 0,
            "queue_event_id": "evt-capacity-1",
            "log_path": "/tmp/gemini2-run-capacity.log",
        }

        with (
            mock.patch.object(supervisor, "request_for_worker", return_value={"task_id": "CAP-001"}),
            mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None),
            mock.patch.object(supervisor, "record_worker_evidence", return_value=".orchestrator/evidence/capacity.json"),
            mock.patch.object(supervisor, "write_activity_log"),
        ):
            handled, changed = supervisor.maybe_trigger_retry_or_fallback(
                config,
                state,
                {"providers": {"gemini2": {"auth_ready": True}}},
                worker,
                "status: 429 RESOURCE_EXHAUSTED No capacity available for model gemini-2.5-flash",
            )

        self.assertTrue(handled)
        self.assertTrue(changed)
        self.assertEqual(worker["status"], "retry_backoff")
        self.assertNotIn("gemini2", state.get("provider_pauses", {}))
        self.assertFalse(
            supervisor.is_agent_dispatch_paused(
                config,
                state,
                "gemini2",
                provider_report={"providers": {"gemini2": {"auth_ready": True}}},
            )
        )

    def test_live_capacity_failure_terminates_and_pauses_exact_lane(self) -> None:
        config = {
            "agents": {
                "gemini2": {"display_name": "Gemini2", "provider": "gemini2"},
            },
            "worker_retry": {
                "max_attempts": 1,
                "backoff_schedule_seconds": [60],
                "jitter_seconds": 0,
                "fallback_mode": "none",
                "transient_error_patterns": ["429", "resource_exhausted", "no capacity available"],
            },
            "ready_dispatch": {
                "active_worker_statuses": ["running", "retry_backoff", "stalled", "waiting_approval", "manual_pending"],
            },
        }
        state = {
            "queue": {"events": {"evt-live-capacity": {"status": "started"}}},
            "workers": {
                "gemini2-live-capacity": {
                    "run_id": "gemini2-live-capacity",
                    "provider": "gemini2",
                    "agent_id": "gemini2",
                    "task_id": None,
                    "pid": 4242,
                    "status": "running",
                    "mode": "coordination",
                    "request_snapshot": {"reason": "chair_review:reassignment_triage", "metadata": {"mode": "coordination"}},
                    "queue_event_id": "evt-live-capacity",
                    "last_event_at": "2026-04-30T13:33:00Z",
                    "retry_count": 0,
                }
            },
        }

        with (
            mock.patch.object(supervisor, "load_approval_state", return_value={"pending": [], "history": []}),
            mock.patch.object(supervisor, "load_status", return_value={"tasks": []}),
            mock.patch.object(supervisor, "load_provider_report", return_value={"providers": {"gemini2": {"auth_ready": True}}}),
            mock.patch.object(supervisor, "retry_due_workers", return_value=False),
            mock.patch.object(supervisor, "update_from_log"),
            mock.patch.object(supervisor, "pid_is_alive", return_value=True),
            mock.patch.object(
                supervisor,
                "detect_worker_failure_signal",
                return_value=supervisor.WorkerFailureSignal(
                    "status: 429 RESOURCE_EXHAUSTED No capacity available for model gemini-2.5-pro",
                    source="raw_process_line",
                    provider_pause_authorized=True,
                ),
            ),
            mock.patch.object(supervisor, "terminate_worker_pid", return_value=True) as terminate,
            mock.patch.object(supervisor, "request_for_worker", return_value={"task_id": None}),
            mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value=None),
            mock.patch.object(supervisor, "record_worker_evidence", return_value=".orchestrator/evidence/live-capacity.json"),
            mock.patch.object(supervisor, "write_activity_log"),
        ):
            changed = supervisor.poll_workers(config, state)

        self.assertTrue(changed)
        terminate.assert_called_once_with(4242)
        worker = state["workers"]["gemini2-live-capacity"]
        self.assertEqual(worker["status"], "failed")
        self.assertEqual(state["queue"]["events"]["evt-live-capacity"]["status"], "failed")
        self.assertEqual(state["provider_pauses"]["gemini2"]["kind"], "capacity")

    def test_live_coordination_log_excerpt_does_not_pause_provider(self) -> None:
        handle = tempfile.NamedTemporaryFile("w", encoding="utf-8", delete=False)
        handle.write(
            "\n".join(
                [
                    "exec",
                    '/bin/bash -lc "cat .orchestrator/logs/old-worker.log" in /repo',
                    " succeeded in 0ms:",
                    "Failed to authenticate. API Error: 401 Invalid authentication credentials",
                    "",
                    "tokens used",
                    "Reviewed archived auth failures; no live auth error happened in this worker.",
                ]
            )
            + "\n"
        )
        handle.flush()
        handle.close()
        self.addCleanup(Path(handle.name).unlink, missing_ok=True)
        config = {
            "agents": {
                "codex2": {"display_name": "Codex2", "provider": "codex2"},
            },
            "ready_dispatch": {
                "active_worker_statuses": ["running", "retry_backoff", "stalled", "waiting_approval", "manual_pending"],
            },
        }
        state = {
            "queue": {"events": {"evt-chair": {"status": "started"}}},
            "workers": {
                "codex2-chair": {
                    "run_id": "codex2-chair",
                    "provider": "codex2",
                    "agent_id": "codex2",
                    "task_id": None,
                    "pid": 4243,
                    "status": "running",
                    "mode": "coordination",
                    "request_snapshot": {"reason": "chair_review:provider_health_triage", "metadata": {"mode": "coordination"}},
                    "queue_event_id": "evt-chair",
                    "last_event_at": "2999-01-01T00:00:00Z",
                    "retry_count": 0,
                    "log_path": handle.name,
                }
            },
        }

        with (
            mock.patch.object(supervisor, "load_approval_state", return_value={"pending": [], "history": []}),
            mock.patch.object(supervisor, "load_status", return_value={"tasks": []}),
            mock.patch.object(supervisor, "load_provider_report", return_value={"providers": {"codex2": {"auth_ready": True}}}),
            mock.patch.object(supervisor, "retry_due_workers", return_value=False),
            mock.patch.object(supervisor, "update_from_log"),
            mock.patch.object(supervisor, "pid_is_alive", return_value=True),
            mock.patch.object(supervisor, "terminate_worker_pid", return_value=True) as terminate,
            mock.patch.object(supervisor, "write_activity_log"),
        ):
            supervisor.poll_workers(config, state)

        terminate.assert_not_called()
        self.assertNotIn("provider_pauses", state)
        self.assertEqual(state["workers"]["codex2-chair"]["status"], "running")

    def test_finalize_terminal_wrapper_passes_state_into_reassignment(self) -> None:
        config = dict(self.config)
        state = {"provider_pauses": {}}
        worker = {
            "run_id": "claude-run-wrapper",
            "task_id": "WRAP-002",
            "provider": "claude",
            "agent_id": "claude",
            "queue_event_id": "evt-wrap-2",
        }

        with (
            mock.patch.object(supervisor, "maybe_reassign_task_after_worker_failure", return_value="Grok") as maybe_reassign,
            mock.patch.object(supervisor, "finalize_queue_event_record"),
        ):
            handled = supervisor.finalize_terminal_worker_outcome(
                config,
                state,
                worker,
                "You've hit your limit",
            )

        self.assertTrue(handled)
        self.assertEqual(worker["status"], "reassigned")
        self.assertEqual(worker["reassigned_to"], "Grok")
        self.assertIs(maybe_reassign.call_args.kwargs["state"], state)




class WorkerTreeGuardSettingsTests(unittest.TestCase):
    def test_defaults_off_with_canonical_blocking_globs(self) -> None:
        settings = worker_tree_guard_settings({})
        self.assertFalse(settings["enabled"])
        self.assertFalse(settings["log_only"])
        # All fragile surfaces from branch-strategy.md §11.1.
        for needed in [
            "tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py",
            "tools/development-orchestrator/control_plane/**",
            "tools/development-orchestrator/skills/**",
            "tools/development-orchestrator/templates/*",
            ".orchestrator/config*.json",
            "tools/development-orchestrator/branch_routing.py",
            "docs/ops/branch-strategy.md",
            ".github/workflows/**",
            ".husky/**",
        ]:
            self.assertIn(needed, settings["blocking_globs"])

    def test_override_overrides_globs_completely(self) -> None:
        config = {
            "branch_strategy": {
                "worker_tree_guard": {
                    "enabled": True,
                    "blocking_globs": ["my-special-file.txt"],
                }
            }
        }
        settings = worker_tree_guard_settings(config)
        self.assertTrue(settings["enabled"])
        self.assertEqual(settings["blocking_globs"], ["my-special-file.txt"])

    def test_empty_globs_list_falls_back_to_defaults(self) -> None:
        config = {"branch_strategy": {"worker_tree_guard": {"blocking_globs": []}}}
        settings = worker_tree_guard_settings(config)
        self.assertIn("tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py", settings["blocking_globs"])


class WorkerTreeGuardMatchingTests(unittest.TestCase):
    GLOBS = [
        "tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py",
        "tools/development-orchestrator/skills/**",
        "tools/development-orchestrator/templates/*",
        ".orchestrator/config*.json",
        "docs/**",
        ".husky/**",
    ]

    def test_exact_file_matches(self) -> None:
        self.assertEqual(
            _worker_tree_guard_matches("tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py", self.GLOBS),
            "tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py",
        )

    def test_double_star_matches_direct_child(self) -> None:
        self.assertEqual(
            _worker_tree_guard_matches("tools/development-orchestrator/skills/task-closeout.md", self.GLOBS),
            "tools/development-orchestrator/skills/**",
        )

    def test_double_star_matches_nested_child(self) -> None:
        self.assertEqual(
            _worker_tree_guard_matches("docs/ops/branch-strategy.md", self.GLOBS),
            "docs/**",
        )

    def test_single_star_matches_one_level_only(self) -> None:
        self.assertEqual(
            _worker_tree_guard_matches("tools/development-orchestrator/templates/wakeup.txt", self.GLOBS),
            "tools/development-orchestrator/templates/*",
        )

    def test_runtime_state_files_do_not_match(self) -> None:
        for path in ["ai-status.json", "current-work.md", "tools/development-orchestrator/dashboard/index.html"]:
            with self.subTest(path=path):
                # docs-site is outside the docs/** blocking pattern when
                # treated as a separate top-level directory.
                self.assertIsNone(
                    _worker_tree_guard_matches(path, self.GLOBS)
                )

    def test_unrelated_paths_do_not_match(self) -> None:
        self.assertIsNone(
            _worker_tree_guard_matches("apps/driver/src/index.tsx", self.GLOBS)
        )


class CheckWorkerTreeGuardTests(unittest.TestCase):
    def _enabled_config(self, log_only: bool = False) -> dict:
        return {
            "branch_strategy": {
                "worker_tree_guard": {
                    "enabled": True,
                    "log_only": log_only,
                    "blocking_globs": [
                        "tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py",
                        "tools/development-orchestrator/skills/**",
                        "docs/**",
                    ],
                }
            }
        }

    def _porcelain(self, paths: list[str]) -> mock.MagicMock:
        proc = mock.MagicMock()
        proc.returncode = 0
        proc.stdout = "\n".join(f" M {p}" for p in paths)
        proc.stderr = ""
        return proc

    def test_disabled_returns_none(self) -> None:
        result = supervisor.check_worker_tree_guard({}, reason="owned_in_progress_dispatch")
        self.assertIsNone(result)

    def test_dirty_fragile_surface_returns_block_payload(self) -> None:
        with mock.patch.object(
            supervisor.subprocess, "run", return_value=self._porcelain(["tools/development-orchestrator/skills/foo.md"])
        ):
            result = supervisor.check_worker_tree_guard(
                self._enabled_config(), reason="owned_in_progress_dispatch"
            )
        self.assertIsNotNone(result)
        self.assertEqual(result["dirty_paths"], ["tools/development-orchestrator/skills/foo.md"])
        self.assertIn("tools/development-orchestrator/skills/**", result["matched_globs"])
        self.assertFalse(result["log_only"])

    def test_dirty_only_runtime_state_returns_none(self) -> None:
        with mock.patch.object(
            supervisor.subprocess,
            "run",
            return_value=self._porcelain(["ai-status.json", "current-work.md"]),
        ):
            result = supervisor.check_worker_tree_guard(
                self._enabled_config(), reason="owned_in_progress_dispatch"
            )
        self.assertIsNone(result)

    def test_log_only_mode_carries_flag_through(self) -> None:
        with mock.patch.object(
            supervisor.subprocess,
            "run",
            return_value=self._porcelain(["tools/development-orchestrator/control_plane/runtime/supervisor_runtime.py"]),
        ):
            result = supervisor.check_worker_tree_guard(
                self._enabled_config(log_only=True), reason="owned_in_progress_dispatch"
            )
        self.assertIsNotNone(result)
        self.assertTrue(result["log_only"])

    def test_git_command_failure_fails_open(self) -> None:
        proc = mock.MagicMock()
        proc.returncode = 128
        proc.stdout = ""
        proc.stderr = "fatal: not a git repository"
        with mock.patch.object(supervisor.subprocess, "run", return_value=proc):
            result = supervisor.check_worker_tree_guard(
                self._enabled_config(), reason="owned_in_progress_dispatch"
            )
        self.assertIsNone(result, "guard must not block on its own diagnostic failure")

    def test_rename_porcelain_format_takes_new_path(self) -> None:
        proc = mock.MagicMock()
        proc.returncode = 0
        proc.stdout = "R  old/path.md -> tools/development-orchestrator/skills/renamed.md"
        proc.stderr = ""
        with mock.patch.object(supervisor.subprocess, "run", return_value=proc):
            result = supervisor.check_worker_tree_guard(
                self._enabled_config(), reason="owned_in_progress_dispatch"
            )
        self.assertIsNotNone(result)
        self.assertEqual(result["dirty_paths"], ["tools/development-orchestrator/skills/renamed.md"])




class WorkerAttemptCooldownTests(unittest.TestCase):
    def test_ready_dispatch_skips_terminal_progress_attempt_before_redispatch(self) -> None:
        config = {
            "schema": {
                "tasks_path": "tasks",
                "task_id_field": "id",
                "assignee_field": "owner",
                "reviewer_field": "reviewer",
            },
            "ready_dispatcher": {"enabled": True},
            "agents": {
                "codex": {"id": "codex", "display_name": "Codex", "provider": "codex"},
            },
        }
        state = {
            "queue": {"events": {}},
            "workers": {
                "codex-yield-001": {
                    "run_id": "codex-yield-001",
                    "task_id": "YIELD-001",
                    "agent_id": "codex",
                    "status": "completed",
                    "terminal_outcome": "progress",
                    "completed_at": "2026-08-14T12:00:00Z",
                    "redispatch_after": "2999-01-01T00:00:00Z",
                }
            },
        }
        status = {
            "tasks": [
                {
                    "id": "YIELD-001",
                    "status": "todo",
                    "owner": "Codex",
                    "reviewer": "Claude",
                    "depends_on": [],
                }
            ]
        }

        with (
            mock.patch.object(supervisor, "load_status", return_value=status),
            mock.patch.object(supervisor, "load_event_queue", return_value=[]),
            mock.patch.object(supervisor, "queue_delivery_event") as queue_delivery_event,
        ):
            changed = supervisor.dispatch_ready_tasks(config, state, provider_report={})

        self.assertFalse(changed)
        queue_delivery_event.assert_not_called()

    def test_expired_progress_attempt_does_not_block_redispatch(self) -> None:
        workers = {
            "codex-yield-002": {
                "run_id": "codex-yield-002",
                "task_id": "YIELD-002",
                "agent_id": "codex",
                "status": "completed",
                "terminal_outcome": "progress",
                "completed_at": "2020-01-01T00:00:00Z",
                "redispatch_after": "2020-01-01T00:00:00Z",
            }
        }

        self.assertFalse(supervisor.redispatch_is_deferred(workers, "YIELD-002", "Codex"))


class ProgressRedispatchBackoffTests(unittest.TestCase):
    """An owner that can only report "still waiting" must not be woken every
    progress_retry_seconds forever: each unchanged attempt doubles the wait."""

    START = datetime(2026, 10, 7, 4, 0, 0, tzinfo=timezone.utc)

    @staticmethod
    def _task(**overrides: Any) -> dict[str, Any]:
        task = {
            "id": "WAIT-001",
            "status": "acceptance",
            "owner": "Codex",
            "reviewer": "Claude2",
            "depends_on": [],
            "candidate_sha": "a" * 40,
            "last_update": "2026-10-07T04:00:00Z",
            "next": "still waiting",
            "worker_outcomes": {},
        }
        task.update(overrides)
        return task

    def _attempt(
        self,
        state: dict[str, Any],
        index: int,
        task: dict[str, Any],
        now: datetime,
        config: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        worker = {"run_id": f"codex-wait-{index:03d}", "task_id": "WAIT-001", "agent_id": "codex"}
        consumed = supervisor.consume_progress_outcome(
            config or {},
            worker,
            {"outcome": "progress", "summary": f"still waiting #{index}"},
            now=now,
            state=state,
            task=task,
            task_map={task["id"]: task},
        )
        self.assertTrue(consumed)
        return worker

    def _wait_seconds(self, worker: dict[str, Any], now: datetime) -> int:
        resume_at = supervisor.parse_runtime_timestamp(worker["redispatch_after"])
        return int((resume_at - now).total_seconds())

    def test_corrected_scope_or_completed_dependency_releases_only_matching_wait(self) -> None:
        state: dict[str, Any] = {"workers": {}, "queue": {"events": {}}}
        config = {"ready_dispatcher": {"enabled": True}, "agents": {
            "codex": {"id": "codex", "display_name": "Codex", "provider": "codex"}}}
        task = self._task(status="in_progress", write_scopes=["one", "two"])
        now = datetime.now(timezone.utc)
        worker = self._attempt(state, 0, task, now)
        state["workers"]["done"] = worker
        upstream = {"id": "NAV", "status": "in_progress", "owner": "Claude"}
        with (
            mock.patch.object(supervisor, "load_status", return_value={"tasks": [task, upstream]}),
            mock.patch.object(supervisor, "load_event_queue", return_value=[]),
            mock.patch.object(supervisor, "queue_delivery_event", return_value=True) as wake,
        ):
            task.update(next="another summary", write_scopes=["two", "one"])
            self.assertFalse(supervisor.dispatch_ready_tasks(config, state, provider_report={}))
            wake.assert_not_called()
            task["write_scopes"].append("three")
            self.assertTrue(supervisor.dispatch_ready_tasks(config, state, provider_report={}))
            wake.assert_called_once()
            task["depends_on"] = ["NAV"]
            state["workers"]["second"] = self._attempt(state, 1, task, now + timedelta(seconds=1))
            self.assertFalse(supervisor.dispatch_ready_tasks(config, state, provider_report={}))
            upstream["status"] = "done"
            self.assertTrue(supervisor.dispatch_ready_tasks(config, state, provider_report={}))
            self.assertEqual(wake.call_count, 2)

    def _acceptance_observation(self, state, task, run_id, now, config=None, **overrides):
        worker = {"run_id": run_id, "task_id": task["id"], "agent_id": "codex"}
        outcome = {"role": "owner", "outcome": "progress", "command": "progress", **overrides}
        task_map = {task["id"]: task}
        outcome["progress_fingerprint"] = supervisor.material_task_fingerprint(task, task_map)
        outcome.update(agent=task["owner"], at=now.isoformat(), candidate_sha=task.get("candidate_sha"),
                       candidate_generation=task.get("candidate_generation"))
        task.setdefault("worker_outcomes", {})[run_id] = outcome
        self.assertTrue(supervisor.consume_progress_outcome(
            config or {}, worker, outcome, now=now, state=state, task=task, task_map=task_map,
        ))
        return worker

    def test_poll_policy_applies_to_terminal_worker_and_pruned_history(self):
        config = {"supervisor": {"acceptance_poll_seconds": 600}}
        state = {}
        task = self._task(required_acceptance=["missing"])
        for index in range(6):
            worker = self._acceptance_observation(state, task, str(index), self.START, config=config)
            self.assertEqual(self._wait_seconds(worker, self.START), 120 if index == 0 else 600)
        for workers in ({}, {"last": worker}):
            for age in (599, 600):
                self.assertEqual(supervisor.redispatch_is_deferred(
                    workers, task["id"], "Codex", now=self.START + timedelta(seconds=age),
                    config=config, task=task, tasks_by_id={task["id"]: task},
                ), age < 600)
        for value in (0, -1, True, None, "broken", 10**30):
            self.assertEqual(supervisor.acceptance_poll_seconds(
                {"supervisor": {"acceptance_poll_seconds": value}}), 6 * 3600)

    def test_configured_poll_controls_ready_dispatch_priority_and_standby(self):
        task = self._task(required_acceptance=["missing"], candidate_generation="g",
                          reviewed_sha="a"*40, ci_sha="a"*40, ci_status="success", merge_sha="b"*40)
        now = datetime.now(timezone.utc) - timedelta(hours=1)
        for run in ("one", "two"):
            self._acceptance_observation({}, task, run, now)
        tasks = {task["id"]: task}
        config = {
            "agents": {"codex": {"id": "codex", "display_name": "Codex", "provider": "codex"}},
            "ready_dispatcher": {"enabled": True, "max_tasks_per_agent": 1},
            "supervisor": {},
        }
        other = {"task_id": "BUILD", "agent_id": "codex", "status": "running",
                 "request_snapshot": {"reason": "owned_ready_dispatch"}}
        helper = {"task_statuses": ["acceptance"], "acceptance_fallbacks": {"Codex": ["Claude"]}}
        with (
            mock.patch.object(supervisor, "load_event_queue", return_value=[]),
            mock.patch.object(supervisor, "load_status", return_value={"tasks": [task]}),
            mock.patch.object(supervisor, "queue_delivery_event", return_value=True),
            mock.patch.object(supervisor, "load_provider_report", return_value={}),
            mock.patch.object(supervisor, "provider_info_for_agent", return_value={"auth_ready": True}),
        ):
            for seconds, eligible in ((7200, False), (1800, True)):
                config["supervisor"]["acceptance_poll_seconds"] = seconds
                state = {"workers": {}, "queue": {"events": {}}}
                self.assertEqual(supervisor.dispatch_ready_tasks(config, state, provider_report={}), eligible)
                self.assertEqual(supervisor.higher_priority_ready_task_exists(
                    config, other, tasks, state={"workers": {"build": other}}), eligible)
                with mock.patch.object(supervisor, "is_agent_dispatch_paused", return_value=True):
                    claim = supervisor.proactive_claim_plan_for_idle_agent(
                        config, task=task, task_map=tasks, idle_agent_name="Claude",
                        idle_agent_names=["Claude"], agent_loads={}, helper_settings=helper,
                        state={"workers": {}, "provider_pauses": {"codex": {"kind": "quota"}}},
                    )
                    self.assertEqual(bool(claim), eligible)

    def test_repeated_acceptance_wait_wakes_on_receipt_or_bounded_probe(self):
        state = {}
        task = self._task(required_acceptance=["one", "two"], acceptance_evidence={"one": "first"},
                          acceptance_review_request={"state": "declined"})
        first = self._acceptance_observation(state, task, "one", self.START)
        self.assertEqual(self._wait_seconds(first, self.START), 120)
        now = self.START + timedelta(seconds=120)
        task.update(last_update=now.isoformat(), next="still waiting")
        worker = self._acceptance_observation(state, task, "two", now)
        self.assertEqual(self._wait_seconds(worker, now), 6 * 3600)

        def waiting(row, after=3601):
            return supervisor.redispatch_is_deferred(
                {"two": worker}, row["id"], "Codex", now=now + timedelta(seconds=after),
                task=row, tasks_by_id={row["id"]: row},
            )

        self.assertTrue(waiting(dict(task, next="new note", last_update="new timestamp")))
        self.assertFalse(waiting(task, 6 * 3600))
        for field in ({"acceptance_evidence": {"one": "updated"}},
                      {"acceptance_evidence": {"one": "first", "two": "ready"}},
                      {"candidate_generation": "next"}, {"candidate_sha": "b"*40},
                      {"acceptance_review_request": {"state": "pending", "request_id": "new"}}):
            with self.subTest(field=field):
                self.assertFalse(waiting(dict(task, **field)))
        task["acceptance_evidence"]["one"] = "updated"
        next_worker = self._acceptance_observation(state, task, "three", now)
        self.assertEqual(self._wait_seconds(next_worker, now), 120)

    def test_durable_acceptance_wait_after_restart_and_pruning(self):
        task = self._task(required_acceptance=["one"])
        for run in ("one", "two"):
            self._acceptance_observation({}, task, run, self.START)
        def paused(hours):
            return supervisor.redispatch_is_deferred(
                {}, task["id"], task["owner"], now=self.START + timedelta(hours=hours),
                task=task, tasks_by_id={task["id"]: task},
            )
        self.assertTrue(paused(5))
        self.assertFalse(paused(6))
        task["worker_outcomes"]["one"]["candidate_generation"] = "stale"
        self.assertFalse(paused(1))

    def test_reviewed_release_waits_for_selector_change_even_when_workers_are_gone(self):
        from test_idle_recovery import Idle
        task = Idle.release()
        old = "orchestrator-" + "1"*12
        for run in ("one", "two"):
            self._acceptance_observation({}, task, run, self.START, observed_tooling_release=old)
        def paused(release):
            with mock.patch.object(supervisor, "REPO_ROOT", Path(release)):
                return supervisor.redispatch_is_deferred(
                    {}, task["id"], task["owner"], now=self.START + timedelta(days=2),
                    task=task, tasks_by_id={task["id"]: task},
                )
        self.assertTrue(paused(old))
        self.assertFalse(paused("orchestrator-" + "b"*12))
        self.assertFalse(paused("unknown"))
        task["worker_outcomes"].pop("rev")
        self.assertFalse(paused(old))

    def test_acceptance_poll_does_not_delay_other_work_or_a_receipt(self):
        for changes, receipt in (({"status": "in_progress"}, {}), ({"status": "review"}, {}),
                                 ({"acceptance_evidence": {"one": "ready"}}, {}),
                                 ({"acceptance_review_request": {"state": "pending"}}, {}),
                                 ({}, {"role": "reviewer"}), ({}, {"command": "record-acceptance"})):
            with self.subTest(changes=changes, receipt=receipt):
                state = {}
                task = self._task(required_acceptance=["one"], **changes)
                self._acceptance_observation(state, task, "one", self.START, **receipt)
                worker = self._acceptance_observation(state, task, "two", self.START, **receipt)
                self.assertEqual(self._wait_seconds(worker, self.START), 240)

    def test_unchanged_progress_doubles_the_wait(self) -> None:
        state: dict[str, Any] = {}
        now = self.START
        waits = []
        for index in range(4):
            # Each report rewrites only the bookkeeping fields.
            task = self._task(
                last_update=now.isoformat(),
                next=f"still waiting #{index}",
                worker_outcomes={f"codex-wait-{index:03d}": {"outcome": "progress"}},
            )
            worker = self._attempt(state, index, task, now)
            waits.append(self._wait_seconds(worker, now))
            self.assertEqual(worker["progress_streak"], index + 1)
            now += timedelta(seconds=waits[-1])
        self.assertEqual(waits, [120, 240, 480, 960])

    def test_unchanged_progress_backs_off_across_runtime_ticks(self) -> None:
        with tempfile.TemporaryDirectory() as temporary_directory:
            state_path = Path(temporary_directory) / "state.json"
            config = {
                "paths": {
                    "state_file": str(state_path),
                    "event_queue": str(state_path.with_name("queue.jsonl")),
                }
            }
            state = supervisor.load_runtime_state(config)
            now = self.START
            for index, delay in enumerate((120, 240, 480)):
                worker = self._attempt(state, index, self._task(), now, config)
                self.assertEqual(self._wait_seconds(worker, now), delay)
                supervisor.save_runtime_state(config, state)
                state = supervisor.load_runtime_state(config)
                now += timedelta(seconds=delay)

    def test_material_change_starts_over(self) -> None:
        state: dict[str, Any] = {}
        self._attempt(state, 0, self._task(), self.START)
        self._attempt(state, 1, self._task(), self.START)
        for index, change in enumerate(
            (
                {"candidate_sha": "b" * 40},
                {"status": "in_progress"},
                {"resolved_parent_status": "blocked"},
                {"ci_status": "success"},
                {"acceptance_evidence": {"browser_map_render_live": "run 1"}},
            ),
            start=2,
        ):
            with self.subTest(change=change):
                worker = self._attempt(state, index, self._task(**change), self.START)
                self.assertEqual(worker["progress_streak"], 1)
                self.assertEqual(self._wait_seconds(worker, self.START), 120)

    def test_wait_is_capped(self) -> None:
        state: dict[str, Any] = {}
        config = {"supervisor": {"progress_retry_seconds": 120, "progress_retry_max_seconds": 600}}
        waits = [
            self._wait_seconds(self._attempt(state, index, self._task(), self.START, config), self.START)
            for index in range(5)
        ]
        self.assertEqual(waits, [120, 240, 480, 600, 600])

    def test_replayed_result_does_not_extend_the_streak(self) -> None:
        state: dict[str, Any] = {}
        task = self._task()
        worker = self._attempt(state, 0, task, self.START)
        replay = supervisor.consume_progress_outcome(
            {},
            worker,
            {"outcome": "progress", "summary": "still waiting #0"},
            now=self.START,
            state=state,
            task=task,
            task_map={task["id"]: task},
        )
        self.assertFalse(replay)
        self.assertEqual(state["progress_streaks"]["WAIT-001:codex"]["count"], 1)

    def test_without_task_context_the_flat_retry_applies(self) -> None:
        worker = {"run_id": "codex-wait-flat", "task_id": "WAIT-001", "agent_id": "codex"}
        self.assertTrue(
            supervisor.consume_progress_outcome({}, worker, {"outcome": "progress"}, now=self.START)
        )
        self.assertEqual(self._wait_seconds(worker, self.START), 120)
        self.assertNotIn("progress_streak", worker)

    def test_stale_streaks_are_dropped(self) -> None:
        state: dict[str, Any] = {
            "progress_streaks": {
                "OLD-001:codex": {"count": 9, "fingerprint": "x", "updated_at": "2026-10-01T00:00:00Z"},
                "BAD-001:codex": "not a record",
            }
        }
        self._attempt(state, 0, self._task(), self.START)
        self.assertEqual(sorted(state["progress_streaks"]), ["WAIT-001:codex"])

    def test_fingerprint_ignores_progress_bookkeeping(self) -> None:
        base = self._task()
        reported = self._task(
            last_update="2026-10-07T05:00:00Z",
            next="checked again, nothing changed",
            worker_outcomes={"codex-wait-009": {"outcome": "progress"}},
        )
        task_map = {base["id"]: base}
        self.assertEqual(
            supervisor.material_task_fingerprint(base, task_map),
            supervisor.material_task_fingerprint(reported, task_map),
        )
        self.assertNotEqual(
            supervisor.material_task_fingerprint(base, task_map),
            supervisor.material_task_fingerprint(self._task(external_gate=True), task_map),
        )


class DispatchCooldownTests(unittest.TestCase):
    """Cooldown protects freshly-dispatched workers from voluntary supersede.

    See `worker_in_dispatch_cooldown` in the Supervisor runtime. Cooldown is
    measured against the timestamp embedded in the worker run_id; for
    workers whose run_id has no parseable timestamp (legacy / synthetic
    fixtures), cooldown is bypassed so the historical supersede behaviour
    is preserved.
    """

    def test_parse_returns_none_for_short_slug(self) -> None:
        self.assertIsNone(supervisor.parse_worker_dispatched_at("run-1"))
        self.assertIsNone(supervisor.parse_worker_dispatched_at(None))
        self.assertIsNone(supervisor.parse_worker_dispatched_at(""))

    def test_parse_extracts_timestamp_from_production_run_id(self) -> None:
        dt = supervisor.parse_worker_dispatched_at("codex-20260526T043357Z-d168b9f0")
        self.assertIsNotNone(dt)
        from datetime import datetime, timezone
        self.assertEqual(
            dt, datetime(2026, 5, 26, 4, 33, 57, tzinfo=timezone.utc)
        )

    def test_cooldown_false_when_disabled(self) -> None:
        worker = {"status": "running", "run_id": "codex-20260526T043357Z-aaa"}
        self.assertFalse(supervisor.worker_in_dispatch_cooldown(worker, 0))
        self.assertFalse(supervisor.worker_in_dispatch_cooldown(worker, -1))

    def test_cooldown_false_for_non_running_worker(self) -> None:
        from datetime import datetime, timezone
        worker = {"status": "stalled", "run_id": "codex-20260526T043357Z-aaa"}
        now = datetime(2026, 5, 26, 4, 34, 0, tzinfo=timezone.utc)
        self.assertFalse(
            supervisor.worker_in_dispatch_cooldown(worker, 300, now=now),
            "stalled workers must remain recoverable via supersede",
        )

    def test_cooldown_true_for_fresh_running_worker(self) -> None:
        from datetime import datetime, timezone
        worker = {"status": "running", "run_id": "codex-20260526T043357Z-aaa"}
        now = datetime(2026, 5, 26, 4, 34, 0, tzinfo=timezone.utc)
        self.assertTrue(
            supervisor.worker_in_dispatch_cooldown(worker, 300, now=now),
            "running worker dispatched 3s ago is within 300s cooldown",
        )

    def test_cooldown_false_for_stale_worker(self) -> None:
        from datetime import datetime, timezone
        worker = {"status": "running", "run_id": "codex-20260526T043357Z-aaa"}
        now = datetime(2026, 5, 26, 5, 30, 0, tzinfo=timezone.utc)
        self.assertFalse(
            supervisor.worker_in_dispatch_cooldown(worker, 300, now=now),
            "running worker dispatched 56 min ago is outside 300s cooldown",
        )

    def test_cooldown_false_when_runid_has_no_timestamp(self) -> None:
        from datetime import datetime, timezone
        worker = {"status": "running", "run_id": "run-active"}
        now = datetime(2026, 5, 26, 4, 34, 0, tzinfo=timezone.utc)
        self.assertFalse(
            supervisor.worker_in_dispatch_cooldown(worker, 300, now=now),
            "synthetic test fixtures without timestamped run_ids must bypass cooldown",
        )

    def test_ready_dispatch_settings_default_cooldown(self) -> None:
        settings = supervisor.ready_dispatch_settings({})
        self.assertEqual(settings.get("dispatch_cooldown_seconds"), 300)

    def test_ready_dispatch_settings_honors_explicit_zero(self) -> None:
        settings = supervisor.ready_dispatch_settings({
            "ready_dispatcher": {"dispatch_cooldown_seconds": 0}
        })
        self.assertEqual(settings.get("dispatch_cooldown_seconds"), 0)




class SdNotifyTests(unittest.TestCase):
    """OPS-SUPERVISOR-SD-NOTIFY-001: _sd_notify must (a) no-op when
    NOTIFY_SOCKET is unset (covers interactive / --once usage), (b) deliver
    a WATCHDOG=1 datagram to the AF_UNIX socket systemd hands us when set,
    (c) swallow all OS errors (heartbeat must never take the supervisor
    down)."""

    def test_noop_when_notify_socket_unset(self) -> None:
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("NOTIFY_SOCKET", None)
            with mock.patch.object(supervisor.socket, "socket") as sk:
                supervisor._sd_notify("WATCHDOG=1")
            sk.assert_not_called()

    def test_sends_datagram_when_notify_socket_set(self) -> None:
        fake_sock = mock.MagicMock()
        with mock.patch.dict(os.environ, {"NOTIFY_SOCKET": "/run/systemd/notify"}):
            with mock.patch.object(supervisor.socket, "socket", return_value=fake_sock):
                supervisor._sd_notify("WATCHDOG=1")
        fake_sock.connect.assert_called_once_with("/run/systemd/notify")
        fake_sock.sendall.assert_called_once_with(b"WATCHDOG=1")
        fake_sock.close.assert_called_once()

    def test_abstract_namespace_socket_path_translated(self) -> None:
        # systemd uses @-prefix for abstract namespace; kernel wants \0-prefix.
        fake_sock = mock.MagicMock()
        with mock.patch.dict(os.environ, {"NOTIFY_SOCKET": "@some-abstract"}):
            with mock.patch.object(supervisor.socket, "socket", return_value=fake_sock):
                supervisor._sd_notify("READY=1")
        fake_sock.connect.assert_called_once_with("\0some-abstract")
        fake_sock.sendall.assert_called_once_with(b"READY=1")

    def test_oserror_during_send_is_swallowed(self) -> None:
        # If the systemd socket disappears mid-supervisor (or perms drop),
        # _sd_notify must NOT raise — heartbeat is best-effort.
        fake_sock = mock.MagicMock()
        fake_sock.sendall.side_effect = OSError("broken pipe")
        with mock.patch.dict(os.environ, {"NOTIFY_SOCKET": "/run/systemd/notify"}):
            with mock.patch.object(supervisor.socket, "socket", return_value=fake_sock):
                # MUST NOT raise.
                supervisor._sd_notify("WATCHDOG=1")
        fake_sock.close.assert_called_once()


class ProviderReportPreloadTests(unittest.TestCase):
    # OPS-PROVIDER-REPORT-PRELOAD: caller can pre-load provider_report once per
    # tick and thread it through first_viable_agent / poll_workers /
    # maybe_reassign_task_after_worker_failure instead of each of those
    # reloading it from disk independently.

    def _config(self) -> dict:
        return {
            "agents": [
                {"display_name": "Codex"},
                {"display_name": "Claude"},
            ],
            "provider_report_path": "/dev/null",
            "supervisor": {},
            "ready_dispatcher": {},
        }

    def test_first_viable_agent_uses_passed_provider_report(self) -> None:
        # When provider_report is passed, load_provider_report MUST NOT be called.
        sentinel = {"providers": {"Codex": {"auth_ready": True}}}
        with mock.patch.object(supervisor, "load_provider_report") as mock_load, \
             mock.patch.object(supervisor, "known_agent_display_names", return_value={"Codex", "Claude"}), \
             mock.patch.object(supervisor, "is_agent_dispatch_paused", return_value=False) as mock_paused:
            result = supervisor.first_viable_agent(
                self._config(),
                ["Codex", "Claude"],
                exclude=set(),
                state={"workers": {}},
                provider_report=sentinel,
            )
        mock_load.assert_not_called()
        # is_agent_dispatch_paused must receive the same sentinel.
        self.assertEqual(mock_paused.call_args.kwargs.get("provider_report"), sentinel)
        self.assertEqual(result, "Codex")

    def test_first_viable_agent_falls_back_to_load_when_none(self) -> None:
        # Backwards-compatible: if caller does not pass provider_report and
        # state is given, the function still loads one itself.
        loaded = {"providers": {"Codex": {"auth_ready": True}}}
        with mock.patch.object(supervisor, "load_provider_report", return_value=loaded) as mock_load, \
             mock.patch.object(supervisor, "known_agent_display_names", return_value={"Codex"}), \
             mock.patch.object(supervisor, "is_agent_dispatch_paused", return_value=False) as mock_paused:
            result = supervisor.first_viable_agent(
                self._config(),
                ["Codex"],
                exclude=set(),
                state={"workers": {}},
            )
        mock_load.assert_called_once()
        self.assertEqual(mock_paused.call_args.kwargs.get("provider_report"), loaded)
        self.assertEqual(result, "Codex")

    def test_poll_workers_accepts_provider_report_kwarg(self) -> None:
        # Verifies the new poll_workers signature accepts an optional 3rd
        # positional arg and threads it into retry_due_workers without
        # triggering a second load_provider_report call.
        config = self._config()
        state: dict = {"workers": {}, "queue": {"events": {}}}
        sentinel = {"providers": {}}
        with mock.patch.object(supervisor, "load_approval_state", return_value={"pending": [], "history": []}), \
             mock.patch.object(supervisor, "task_index_from_status", return_value={}), \
             mock.patch.object(supervisor, "load_status", return_value={}), \
             mock.patch.object(supervisor, "redispatch_candidate_statuses", return_value=set()), \
             mock.patch.object(supervisor, "ready_dispatch_settings", return_value={"active_worker_statuses": []}), \
             mock.patch.object(supervisor, "retry_due_workers", return_value=False) as mock_retry, \
             mock.patch.object(supervisor, "load_provider_report") as mock_load:
            # MUST NOT raise; signature accepts the 3rd positional arg.
            supervisor.poll_workers(config, state, sentinel)
        # When provider_report is given, load_provider_report MUST NOT be called.
        mock_load.assert_not_called()
        # retry_due_workers must receive the sentinel that was passed in.
        self.assertEqual(mock_retry.call_args[0][2], sentinel)


class WorkerProcessReaperTests(unittest.TestCase):
    def test_pid_is_alive_reaps_zombie_child(self) -> None:
        with mock.patch.object(supervisor.Path, "read_text", return_value="123 (codex) Z 1 1 1"), \
             mock.patch.object(supervisor.os, "waitpid", return_value=(123, 0)) as waitpid, \
             mock.patch.object(supervisor.os, "kill") as kill:
            alive = supervisor.pid_is_alive(123)

        self.assertFalse(alive)
        waitpid.assert_called_once_with(123, supervisor.os.WNOHANG)
        kill.assert_not_called()

    def test_reap_finished_children_reaps_until_empty(self) -> None:
        with mock.patch.object(
            supervisor.os,
            "waitpid",
            side_effect=[(111, 0), (222, 0), (0, 0)],
        ) as waitpid:
            count = supervisor.reap_finished_children()

        self.assertEqual(count, 2)
        self.assertEqual(waitpid.call_count, 3)
class BreakFullDeadlockTests(unittest.TestCase):
    CONFIG = {
        "agents": {"claude2": {"provider": "claude2"}},
        "supervisor": {"deadlock_breaker_cooldown_seconds": 1800},
        "ready_dispatcher": {},
    }

    def _wedged_state(self):
        return {
            "workers": {},
            "queue": {"events": {}},
            "chair_review": {"blocked": {"reason": "no lane"}},
            "provider_pauses": {
                "claude2": {
                    "schema": 3,
                    "scope": "lane",
                    "lane_id": "claude2",
                    "kind": "auth",
                    "resume_at": None,
                    "paused_at": supervisor.utc_now(),
                }
            },
        }

    _STATUS = {"tasks": [{"id": "T1", "status": "backlog"}]}

    def test_clears_lane_when_wedged_and_probe_healthy(self):
        state = self._wedged_state()
        report = {"providers": {"claude2": {"installed": True, "auth_ready": True}}}
        with mock.patch.object(supervisor, "_force_recovery_probe", return_value=report), \
             mock.patch.object(supervisor, "write_activity_log"):
            changed = supervisor.break_full_deadlock(self.CONFIG, state, self._STATUS)
        self.assertTrue(changed)
        self.assertNotIn("claude2", state["provider_pauses"])

    def test_escalates_operator_attention_when_unrecoverable(self):
        state = self._wedged_state()
        report = {"providers": {"claude2": {"installed": True, "auth_ready": False}}}
        with mock.patch.object(supervisor, "_force_recovery_probe", return_value=report), \
             mock.patch.object(supervisor, "write_activity_log") as wal:
            changed = supervisor.break_full_deadlock(self.CONFIG, state, self._STATUS)
        self.assertTrue(changed)
        self.assertIn("claude2", state["provider_pauses"])  # still paused
        self.assertIn("operator_attention", state["deadlock_recovery"])
        kinds = [c.args[1].get("type") for c in wal.call_args_list]
        self.assertIn("operator_attention_required", kinds)

    def test_recovered_lane_clears_stale_attention_while_workers_continue(self):
        config = {**self.CONFIG, "agents": {"claude2": {"provider": "claude2"},
                                          "gemini": {"provider": "gemini"}}}
        state = self._wedged_state()
        state["workers"] = {"w1": {"agent_id": "gemini", "status": "running"}}
        state["deadlock_recovery"] = {"operator_attention": {"reason": "All lanes paused"},
                                      "last_attempt_at": "2026-09-11T00:00:00Z"}
        report = {"providers": {"gemini": {"auth_ready": True}}}
        with (mock.patch.object(supervisor, "load_provider_report", return_value=report),
              mock.patch.object(supervisor, "_force_recovery_probe") as probe,
              mock.patch.object(supervisor, "write_activity_log") as activity):
            self.assertTrue(supervisor.break_full_deadlock(config, state, self._STATUS))
            self.assertFalse(supervisor.break_full_deadlock(config, state, self._STATUS))
        self.assertNotIn("operator_attention", state["deadlock_recovery"])
        self.assertEqual(state["workers"]["w1"]["status"], "running")
        self.assertIn("claude2", state["provider_pauses"])
        self.assertEqual(state["deadlock_recovery"]["last_attempt_at"], "2026-09-11T00:00:00Z")
        probe.assert_not_called()
        activity.assert_called_once()

    def test_cached_login_does_not_clear_attention_while_quota_is_paused(self):
        state = self._wedged_state()
        state["provider_pauses"]["claude2"].update(kind="quota", resume_at=4102444800)
        state["workers"] = {"inbox": {"agent_id": "claude2", "status": "manual_pending"}}
        attention = {"reason": "All lanes paused"}
        state["deadlock_recovery"] = {"operator_attention": attention.copy()}
        report = {"providers": {"claude2": {"auth_ready": True}}}
        with (mock.patch.object(supervisor, "load_provider_report", return_value=report),
              mock.patch.object(supervisor, "_force_recovery_probe") as probe):
            self.assertFalse(supervisor.break_full_deadlock(self.CONFIG, state, self._STATUS))
        self.assertEqual(state["deadlock_recovery"]["operator_attention"], attention)
        probe.assert_not_called()

    def test_noop_when_workers_active(self):
        state = self._wedged_state()
        state["workers"] = {"w1": {"agent_id": "claude2", "status": "running"}}
        probe = mock.Mock()
        with mock.patch.object(supervisor, "_force_recovery_probe", probe):
            changed = supervisor.break_full_deadlock(self.CONFIG, state, self._STATUS)
        self.assertFalse(changed)
        probe.assert_not_called()

    def test_noop_when_chair_not_blocked_and_no_paused_lanes(self):
        state = self._wedged_state()
        state["chair_review"] = {}
        state["provider_pauses"] = {}
        with mock.patch.object(supervisor, "_force_recovery_probe") as probe:
            changed = supervisor.break_full_deadlock(self.CONFIG, state, self._STATUS)
        self.assertFalse(changed)
        probe.assert_not_called()

    def test_recovery_runs_when_chair_not_blocked_but_pause_still_blocks(self):
        state = self._wedged_state()
        state["chair_review"] = {}
        report = {"providers": {"claude2": {"installed": True, "auth_ready": True}}}
        with mock.patch.object(supervisor, "_force_recovery_probe", return_value=report), \
             mock.patch.object(supervisor, "write_activity_log"):
            changed = supervisor.break_full_deadlock(self.CONFIG, state, self._STATUS)
        self.assertTrue(changed)
        self.assertNotIn("claude2", state["provider_pauses"])

class CodexRevokedTokenClassificationTests(unittest.TestCase):
    """Fix ①: codex CLI revoked/expired-session 401s only surface as runtime
    ERROR lines; before the fix they were classified as generic 'terminal' (not
    'auth') so the lane never auto-paused."""

    def _worker_for_log(self, content: str) -> dict[str, str]:
        handle = tempfile.NamedTemporaryFile("w", encoding="utf-8", delete=False)
        handle.write(content)
        handle.flush()
        handle.close()
        self.addCleanup(Path(handle.name).unlink, missing_ok=True)
        return {"log_path": handle.name, "provider": "codex2", "agent_id": "Codex2"}

    def test_classifies_codex_revoked_refresh_token_as_auth(self) -> None:
        for reason in (
            "2026-06-14T14:31:58Z ERROR codex_api::endpoint::responses_websocket: "
            "failed to connect to websocket: HTTP error: 401 Unauthorized, url: wss://chatgpt.com/x",
            'Failed to refresh token: 401 Unauthorized: { "code": "refresh_token_invalidated" }',
            "ERROR: Your access token could not be refreshed because your refresh token "
            "was revoked. Please log out and sign in again.",
        ):
            with self.subTest(reason=reason):
                result = supervisor.classify_worker_failure({}, {"provider": "codex2"}, reason)
                self.assertEqual(result["kind"], "auth")
                self.assertFalse(result["transient"])

    def test_detects_codex_revoked_token_from_runtime_error_log(self) -> None:
        worker = self._worker_for_log(
            "\n".join(
                [
                    "codex",
                    "2026-06-14T14:31:56Z ERROR rmcp::transport::worker: worker quit",
                    "2026-06-14T14:31:58Z ERROR codex_api::endpoint::responses_websocket: "
                    "failed to connect to websocket: HTTP error: 401 Unauthorized, url: wss://chatgpt.com/x",
                    "ERROR: Your access token could not be refreshed because your refresh "
                    "token was revoked. Please log out and sign in again.",
                ]
            )
            + "\n"
        )
        detected = supervisor.detect_worker_failure(worker)
        self.assertIsNotNone(detected)
        self.assertEqual(supervisor.classify_worker_failure({}, worker, detected)["kind"], "auth")


class LaneFailureAutoPauseTests(unittest.TestCase):
    """Fix ②: a lane whose workers keep dying terminally across distinct tasks
    gets auto-paused (capacity), even when the failure text isn't classified as
    auth — so the availability-first scheduler stops re-selecting a dead lane."""

    def _worker(self, task_id: str) -> dict[str, Any]:
        return {"agent_id": "Codex2", "provider": "codex2", "task_id": task_id}

    def test_streak_counts_distinct_tasks_only(self) -> None:
        state: dict[str, Any] = {}
        # same task repeated must not inflate the streak
        results = [supervisor.record_lane_terminal_failure({}, state, "Codex2", "T1") for _ in range(3)]
        self.assertEqual(results, [False, False, False])
        self.assertEqual(state["lane_failure_streaks"]["codex2"]["count"], 1)

    def test_threshold_crossed_after_three_distinct_tasks(self) -> None:
        state: dict[str, Any] = {}
        results = [supervisor.record_lane_terminal_failure({}, state, "Codex2", t) for t in ("T1", "T2", "T3")]
        self.assertEqual(results, [False, False, True])

    def test_autopause_pauses_lane_on_streak(self) -> None:
        state: dict[str, Any] = {}
        for t in ("T1", "T2", "T3"):
            supervisor.maybe_autopause_unhealthy_lane(
                {}, state, self._worker(t), "Worker exited before the task reached a terminal status."
            )
        pauses = supervisor.provider_pause_registry(state)
        self.assertIn("codex2", pauses)
        self.assertEqual(pauses["codex2"]["kind"], "capacity")
        # streak cleared after pausing
        self.assertNotIn("codex2", state.get("lane_failure_streaks", {}))

    def test_clean_completion_resets_streak(self) -> None:
        state: dict[str, Any] = {}
        supervisor.record_lane_terminal_failure({}, state, "Codex2", "T1")
        supervisor.record_lane_terminal_failure({}, state, "Codex2", "T2")
        supervisor.clear_lane_failure(state, "Codex2")
        self.assertNotIn("codex2", state.get("lane_failure_streaks", {}))

    def test_disabled_via_config(self) -> None:
        cfg = {"ready_dispatcher": {"lane_failure_autopause": {"enabled": False}}}
        state: dict[str, Any] = {}
        for t in ("T1", "T2", "T3", "T4"):
            supervisor.maybe_autopause_unhealthy_lane(cfg, state, self._worker(t), "terminal boom")
        self.assertNotIn("codex2", supervisor.provider_pause_registry(state))

    def test_transient_failures_do_not_count(self) -> None:
        state: dict[str, Any] = {}
        # 429 rate-limit is transient/capacity → must not trip the lane-health pause
        for t in ("T1", "T2", "T3", "T4"):
            supervisor.maybe_autopause_unhealthy_lane({}, state, self._worker(t), "status: 429 rate limited")
        self.assertNotIn("codex2", supervisor.provider_pause_registry(state))

    def test_repeated_failures_on_two_tasks_pause_lane(self) -> None:
        # 2026-10-06: a rejected model failed the lane every few seconds, but
        # only ever on two tasks, so the distinct-task threshold never tripped.
        state: dict[str, Any] = {}
        reason = "status 400: The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account."
        for t in ("T1", "T2", "T1", "T2", "T1"):
            supervisor.maybe_autopause_unhealthy_lane({}, state, self._worker(t), reason)
        self.assertNotIn("codex2", supervisor.provider_pause_registry(state))
        supervisor.maybe_autopause_unhealthy_lane({}, state, self._worker("T2"), reason)
        pause = supervisor.provider_pause_registry(state)["codex2"]
        self.assertEqual(pause["kind"], "capacity")
        self.assertIn("6 terminal worker failures across 2 distinct tasks", pause["reason"])
        self.assertNotIn("codex2", state.get("lane_failure_streaks", {}))


class GovernanceRecursionGuardTests(unittest.TestCase):
    """Stop the self-reproducing repair lineage (X -> X-UNBLOCK -> X-UNBLOCK-UNBLOCK).

    The base case keys on `is_governance_artifact` plus a lineage-depth cap and
    escalates instead of creating repair-of-the-repair tasks.
    """

    def test_is_governance_artifact_detects_each_marker(self) -> None:
        self.assertTrue(supervisor.is_governance_artifact({"task_class": "unblock"}))
        self.assertTrue(supervisor.is_governance_artifact({"auto_generated": True}))
        self.assertTrue(supervisor.is_governance_artifact({"helper_parent": "X-001"}))
        # First-class product work is not a governance artifact.
        self.assertFalse(supervisor.is_governance_artifact({"id": "FEAT-001", "task_class": "execution"}))
        self.assertFalse(supervisor.is_governance_artifact({"id": "FEAT-001"}))
        self.assertFalse(supervisor.is_governance_artifact(None))

    def test_governance_lineage_depth_counts_helper_parent_chain(self) -> None:
        root = {"id": "X"}
        child = {"id": "X-UNBLOCK", "helper_parent": "X"}
        grandchild = {"id": "X-UNBLOCK-UNBLOCK", "helper_parent": "X-UNBLOCK"}
        task_map = {"X": root, "X-UNBLOCK": child, "X-UNBLOCK-UNBLOCK": grandchild}
        self.assertEqual(supervisor.governance_lineage_depth(root, task_map), 0)
        self.assertEqual(supervisor.governance_lineage_depth(child, task_map), 1)
        self.assertEqual(supervisor.governance_lineage_depth(grandchild, task_map), 2)

    def test_governance_lineage_depth_is_cycle_safe(self) -> None:
        a = {"id": "A", "helper_parent": "B"}
        b = {"id": "B", "helper_parent": "A"}
        task_map = {"A": a, "B": b}
        # Must terminate (and not blow the stack) on a corrupt cyclic chain.
        self.assertLessEqual(supervisor.governance_lineage_depth(a, task_map), 2)

    def test_chair_review_default_caps_unblock_lineage_depth(self) -> None:
        self.assertEqual(supervisor.chair_review_settings({})["max_unblock_lineage_depth"], 1)

    def test_create_chair_unblock_task_refuses_governance_parent(self) -> None:
        """A blocked unblock/repair task must NOT spawn a deeper repair child."""
        parent = {
            "id": "INVOICES-BILLING-UNBLOCK-HISTORY-REPAIR",
            "status": "blocked",
            "task_class": "unblock",
            "helper_parent": "INVOICES-BILLING",
            "owner": "Codex",
            "reviewer": "Codex2",
            "depends_on": [],
        }
        status = {"tasks": [parent]}
        config = {
            "agents": {
                "codex": {"display_name": "Codex", "provider": "codex"},
                "codex2": {"display_name": "Codex2", "provider": "codex2"},
            }
        }
        state: dict[str, Any] = {}
        action = {"task_id": parent["id"], "reason": "history repair still blocked"}
        with mock.patch.object(supervisor, "load_status", return_value=status), mock.patch.object(
            supervisor, "write_activity_log"
        ) as logged:
            result = supervisor.create_chair_unblock_task(config, state, action, {})

        self.assertFalse(result)
        # Escalated to a human instead of recursing.
        self.assertIn(parent["id"], state.get("governance_escalations", {}))
        logged_types = [call.args[1].get("type") for call in logged.call_args_list if len(call.args) > 1]
        self.assertIn("governance_recursion_blocked", logged_types)


class ArchivedUnblockGuardTests(unittest.TestCase):
    """Archived helpers must not be assigned again after leaving the live board."""

    def _create_helper(self, archived, kind="history_repair", *, live_helper=False):
        parent = {
            "id": "INVOICES-BILLING",
            "status": "blocked",
            "owner": "Codex",
            "reviewer": "Codex2",
            "depends_on": [],
        }
        helper_id = supervisor.chair_unblock_task_id(parent["id"], kind)
        tasks = [parent]
        if live_helper:
            tasks.append({"id": helper_id, "status": "done"})
        status = {"tasks": tasks, "archived_task_ids": archived}
        before = copy.deepcopy(status)
        state: dict[str, Any] = {}
        action = {"task_id": parent["id"], "unblock_kind": kind, "reason": "archive regression"}
        with (
            mock.patch.object(supervisor, "load_status", return_value=status),
            mock.patch.object(supervisor, "chair_unblock_agent", side_effect=["Codex", "Codex2"]),
            mock.patch.object(supervisor, "run_task_board_command", return_value=mock.Mock(ok=True)) as assign,
            mock.patch.object(supervisor, "queue_delivery_event") as dispatch,
            mock.patch.object(supervisor, "write_activity_log") as logged,
        ):
            result = supervisor.create_chair_unblock_task({}, state, action, {})
        self.assertEqual(status, before)
        self.assertEqual(state, {})
        dispatch.assert_not_called()
        return result, assign, logged, helper_id

    def test_archived_helper_is_never_reassigned(self) -> None:
        for kind in ("history_repair", "planning_decision", "manual_unblock"):
            helper_id = supervisor.chair_unblock_task_id("INVOICES-BILLING", kind)
            for archived in ([helper_id], (helper_id,), {helper_id}, {helper_id: True}):
                with self.subTest(kind=kind, archived=archived):
                    result, assign, logged, _ = self._create_helper(archived, kind)
                    self.assertFalse(result)
                    assign.assert_not_called()
                    logged.assert_not_called()

    def test_unarchived_helper_can_still_be_created(self) -> None:
        helper_id = supervisor.chair_unblock_task_id("INVOICES-BILLING", "history_repair")
        for archived in (None, [], {}, ["OTHER-HELPER"], {"OTHER-HELPER": True}, {helper_id: False}):
            with self.subTest(archived=archived):
                result, assign, logged, expected_id = self._create_helper(archived)
                self.assertTrue(result)
                assign.assert_called_once()
                self.assertEqual(assign.call_args.args[1:3], ("assign", [expected_id, "Codex", "Codex2"]))
                self.assertEqual(logged.call_args.args[1]["type"], "chair_unblock_task_created")

    def test_live_completed_helper_is_still_not_reassigned(self) -> None:
        result, assign, logged, _ = self._create_helper([], live_helper=True)
        self.assertFalse(result)
        assign.assert_not_called()
        logged.assert_not_called()


class ProactiveReassignmentAntiFlapTests(unittest.TestCase):
    """Stop the duplicate-empty-branch thrash without blocking the first claim.

    A genuine availability-first claim (owner busy on a *different* task) is
    productive and must still happen. The thrash is the *repeated* steal-back:
    claude -> claude2 -> codex -> codex2, each tick cutting a fresh empty
    `{agent}/{task}` branch off the same base SHA. The fix records a reassignment
    guard the moment a proactive claim lands, so the planner refuses to steal the
    task straight back off the lane it was just handed to (within
    `reassignment_guard_seconds`). The chair path already did this; the proactive
    path was the gap.
    """

    def _config(self):
        # Mirrors test_dispatcher_availability_first_claims_in_progress_when_owner_is_busy
        # (the productive-claim case) so we exercise the same path and assert the
        # anti-flap guard is recorded as a side effect.
        return {
            "schema": {
                "tasks_path": "tasks",
                "task_id_field": "id",
                "assignee_field": "owner",
                "reviewer_field": "reviewer",
            },
            "ready_dispatcher": {
                "helper_claim": {
                    "enabled": True,
                    "task_statuses": ["in_progress", "review", "todo"],
                    "availability_first": True,
                    "allow_any_idle_lane": True,
                    "require_assigned_agent_busy": True,
                }
            },
            "agents": {
                "copilot": {"id": "copilot", "display_name": "Copilot", "provider": "copilot"},
                "codex": {"id": "codex", "display_name": "Codex", "provider": "codex"},
                "claude": {"id": "claude", "display_name": "Claude", "provider": "claude"},
            },
            "providers": {},
        }

    def _state(self):
        # Copilot is busy running BUSY-1; REG-100 is in_progress but unattended.
        return {
            "queue": {"events": {}},
            "workers": {
                "run-busy": {
                    "run_id": "run-busy",
                    "task_id": "BUSY-1",
                    "provider": "copilot",
                    "agent_id": "copilot",
                    "status": "running",
                    "request_snapshot": {"reason": "owned_in_progress_dispatch"},
                }
            },
        }

    def _status(self):
        return {
            "tasks": [
                {"id": "BUSY-1", "status": "in_progress", "owner": "Copilot", "reviewer": "Claude", "depends_on": []},
                {"id": "REG-100", "status": "in_progress", "owner": "Copilot", "reviewer": "Claude", "depends_on": []},
            ]
        }

    def test_first_proactive_claim_records_antiflap_guard(self) -> None:
        """The first availability claim still happens AND drops an anti-flap guard."""
        config = self._config()
        state = self._state()
        status = self._status()
        with (
            mock.patch.object(supervisor, "load_status", return_value=status),
            mock.patch.object(supervisor, "load_event_queue", return_value=[]),
            mock.patch.object(supervisor, "persist_task_reassignment", return_value=True) as persist,
            mock.patch.object(supervisor, "queue_delivery_event", return_value=True),
            mock.patch.object(supervisor, "write_activity_log"),
        ):
            changed = supervisor.dispatch_ready_tasks(config, state)

        # First claim is preserved (regression guard for the productive case).
        self.assertTrue(changed)
        persist.assert_called_once()
        self.assertEqual(persist.call_args.kwargs["task_id"], "REG-100")
        # And an anti-flap guard now protects REG-100 on its new owner.
        guard = state.get("chair_reassignment_guards", {}).get("REG-100:owner")
        self.assertIsNotNone(guard)
        self.assertEqual(guard["to"], persist.call_args.kwargs["new_owner"])

    def test_recorded_guard_blocks_the_resteal(self) -> None:
        """Once the guard exists, the planner refuses to steal the task back."""
        task = {"id": "REG-100", "status": "in_progress", "owner": "Codex", "reviewer": "Claude", "depends_on": []}
        # Guard from a prior claim: REG-100 was just handed to Codex.
        state = {
            "chair_reassignment_guards": {
                "REG-100:owner": {
                    "task_id": "REG-100",
                    "role": "owner",
                    "from": "Copilot",
                    "to": "Codex",
                    "expires_at": "2999-01-01T00:00:00Z",
                }
            }
        }
        plan = supervisor.proactive_claim_plan_for_idle_agent(
            {"agents": {"codex": {"display_name": "Codex", "provider": "codex"},
                        "codex2": {"display_name": "Codex2", "provider": "codex2"}}},
            task=task,
            task_map={"REG-100": task},
            idle_agent_name="Codex2",
            idle_agent_names=["Codex2"],
            agent_loads={"Codex": [0], "Codex2": [99]},
            helper_settings={
                "enabled": True,
                "task_statuses": ["in_progress", "review", "todo"],
                "availability_first": True,
                "allow_any_idle_lane": True,
                "require_assigned_agent_busy": True,
            },
            state=state,
        )
        self.assertIsNone(plan)


NODE_MODULES_DIRS = ("node_modules", "apps/web/node_modules", "packages/lib/node_modules")


def _pnpm_checkout(root: Path) -> None:
    """A checkout as pnpm leaves it: links into .pnpm, and launcher files in .bin."""
    for path, text in {
        "apps/web/package.json": "{}\n",
        "packages/lib/package.json": "{}\n",
        "packages/lib/index.js": "canonical\n",
        "node_modules/.modules.yaml": '{"virtualStoreDir": ".pnpm"}\n',
        "node_modules/.pnpm/tool@1/node_modules/tool/run.sh": 'echo "tool ran: $1"\n',
        "node_modules/.pnpm/@scope+lib@1/node_modules/@scope/lib/index.js": "scoped\n",
    }.items():
        (root / path).parent.mkdir(parents=True, exist_ok=True)
        (root / path).write_text(text, encoding="utf-8")
    for link, target in {
        "node_modules/tool": ".pnpm/tool@1/node_modules/tool",
        "node_modules/@scope/lib": "../.pnpm/@scope+lib@1/node_modules/@scope/lib",
        "apps/web/node_modules/tool": "../../../node_modules/.pnpm/tool@1/node_modules/tool",
        "apps/web/node_modules/@drts/lib": "../../../../packages/lib",
        "packages/lib/node_modules/@scope/lib": "../../../../node_modules/.pnpm/@scope+lib@1/node_modules/@scope/lib",
    }.items():
        (root / link).parent.mkdir(parents=True, exist_ok=True)
        (root / link).symlink_to(target)
    for directory in ("node_modules/.bin", "apps/web/node_modules/.bin"):
        launcher = root / directory / "tool"
        launcher.parent.mkdir()
        launcher.write_text('#!/bin/sh\nexec sh "$(dirname "$0")/../tool/run.sh" "$@"\n', encoding="utf-8")
        launcher.chmod(0o755)


def _installed_state(root: Path) -> dict[str, str]:
    """Every link, file and directory of the checkout's node_modules, contents included."""
    state = {}
    for top in NODE_MODULES_DIRS:
        for path in [root / top, *(root / top).rglob("*")]:
            key = str(path.relative_to(root))
            if path.is_symlink():
                state[key] = f"-> {os.readlink(path)}"
            else:
                state[key] = "directory" if path.is_dir() else path.read_text(encoding="utf-8")
    return state


def _install_like_pnpm(worktree: Path) -> None:
    """What `pnpm install`/`add` does to a tree, plus writing over launchers in place."""
    store = worktree / "node_modules" / ".pnpm"
    for name in ("tool", "added"):
        (store / name).mkdir(parents=True)
        (store / name / "run.sh").write_text("echo worktree\n", encoding="utf-8")
    (worktree / "node_modules" / ".modules.yaml").write_text("worktree\n", encoding="utf-8")
    for top in NODE_MODULES_DIRS:
        for link, target in {"tool": "tool", "added": "added", "@scope/lib": "added", "@new/pkg": "added"}.items():
            entry = worktree / top / link
            entry.parent.mkdir(parents=True, exist_ok=True)
            if entry.is_symlink():
                entry.unlink()
            entry.symlink_to(store / target)
        (worktree / top / ".bin").mkdir(exist_ok=True)
        for tool in ("tool", "added"):
            with (worktree / top / ".bin" / tool).open("w", encoding="utf-8") as launcher:
                launcher.write("echo worktree\n")


class WorktreeNodeModulesProvisioningTests(unittest.TestCase):
    """A fresh task worktree can typecheck and build without an install, and an
    install in it stays in it. Linking the canonical directories whole gave the
    first and broke the second: on 2026-12-24 one `pnpm install` in a worktree
    repointed 251 canonical links, which died with that worktree."""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root, self.worktree = Path(tmp.name).resolve() / "repo", Path(tmp.name).resolve() / "worktree"
        _pnpm_checkout(self.root)
        for path, text in {"apps/web/package.json": "{}\n", "packages/lib/index.js": "worktree\n"}.items():
            (self.worktree / path).parent.mkdir(parents=True)
            (self.worktree / path).write_text(text, encoding="utf-8")
        self.config = {
            "paths": {"activity_log": str(self.root / "ai-activity-log.jsonl")},
            "agents": {"gemini": {"display_name": "Gemini"}},
        }

    def _provision(self, destination: Path | None = None) -> list[dict]:
        request = supervisor.DeliveryRequest(
            agent_id="gemini", provider="gemini", delivery_mode="antigravity", message="wake", task_id="T-1",
        )
        supervisor._provision_worktree_node_modules(
            self.config, request, self.root, destination or self.worktree,
        )
        log = self.root / "ai-activity-log.jsonl"
        return [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()] if log.exists() else []

    def test_packages_resolve_and_tools_run_without_an_install(self) -> None:
        self.assertEqual(self._provision(), [])

        for path, text in {
            "node_modules/tool/run.sh": 'echo "tool ran: $1"\n',
            "node_modules/@scope/lib/index.js": "scoped\n",
            "apps/web/node_modules/tool/run.sh": 'echo "tool ran: $1"\n',
            "packages/lib/node_modules/@scope/lib/index.js": "scoped\n",
            # The worktree's own package, so a change to it is what gets tested.
            "apps/web/node_modules/@drts/lib/index.js": "worktree\n",
        }.items():
            self.assertEqual((self.worktree / path).read_text(encoding="utf-8"), text, path)
        for directory in ("node_modules", "apps/web/node_modules"):
            ran = subprocess.run(
                [str(self.worktree / directory / ".bin/tool"), "ok"], text=True, capture_output=True, check=True,
            )
            self.assertEqual(ran.stdout, "tool ran: ok\n")

    def test_an_install_in_the_worktree_leaves_the_canonical_checkout_unchanged(self) -> None:
        before = _installed_state(self.root)
        self._provision()

        _install_like_pnpm(self.worktree)

        self.assertEqual(_installed_state(self.root), before)
        for top in NODE_MODULES_DIRS:
            self.assertEqual((self.worktree / top / "tool/run.sh").read_text(encoding="utf-8"), "echo worktree\n")
        # Purging the tree, as pnpm does before a reinstall, unlinks only.
        for top in NODE_MODULES_DIRS:
            shutil.rmtree(self.worktree / top)
        self.assertEqual(_installed_state(self.root), before)

    def test_only_packages_are_linked_and_every_directory_is_the_worktrees(self) -> None:
        self._provision()

        store = self.root / "node_modules/.pnpm"
        for top in NODE_MODULES_DIRS:
            for path in [self.worktree / top, *(self.worktree / top).rglob("*")]:
                if path.is_symlink():
                    self.assertTrue(
                        path.resolve().is_relative_to(store) or path.resolve() == self.worktree / "packages/lib", path,
                    )
        for name in (".pnpm", ".modules.yaml"):
            self.assertFalse(os.path.lexists(self.worktree / "node_modules" / name))
        self.assertFalse((self.worktree / "node_modules/.bin/tool").is_symlink())

    def test_unusable_canonical_links_are_recorded_and_left_out(self) -> None:
        gone = self.root / ".artifacts/worktrees/auto/gone"
        live = self.root / ".artifacts/worktrees/auto/live"
        (live / "node_modules/.pnpm/lib").mkdir(parents=True)
        for link, target in {
            "node_modules/tool": gone / "node_modules/.pnpm/tool@1/node_modules/tool",
            # Still resolves, but would die with a worktree that is not ours.
            "packages/lib/node_modules/@scope/lib": live / "node_modules/.pnpm/lib",
        }.items():
            (self.root / link).unlink()
            (self.root / link).symlink_to(target)
        before = _installed_state(self.root)

        records = self._provision()

        self.assertEqual([record["type"] for record in records], ["canonical_node_modules_links_broken"])
        self.assertEqual((records[0]["count"], records[0]["task_id"], records[0]["target_agent"]), (2, "T-1", "Gemini"))
        for name in ("node_modules/tool", "packages/lib/node_modules/@scope/lib"):
            self.assertIn(name, records[0]["message"])
            self.assertFalse(os.path.lexists(self.worktree / name))
        self.assertTrue((self.worktree / "node_modules/@scope/lib/index.js").is_file())
        self.assertEqual(_installed_state(self.root), before, "the canonical checkout is reported, never repaired here")

        # A canonical directory that is itself a dead link is reported as well.
        shutil.rmtree(self.root / "apps/web/node_modules")
        (self.root / "apps/web/node_modules").symlink_to(gone / "apps/web/node_modules")
        self.assertIn("apps/web/node_modules", self._provision()[-1]["message"])

    def test_a_linked_launcher_is_reported_not_linked(self) -> None:
        launcher = self.root / "node_modules/.bin/linked"
        launcher.symlink_to("../tool/run.sh")
        records = self._provision()
        self.assertIn("node_modules/.bin/linked", records[0]["message"])
        self.assertFalse(os.path.lexists(self.worktree / "node_modules/.bin/linked"))

    def test_an_interrupted_preparation_is_recorded_and_does_not_stop_dispatch(self) -> None:
        with mock.patch.object(supervisor.shutil, "copy2", side_effect=OSError(28, "No space left on device")):
            records = self._provision()
        self.assertEqual([record["type"] for record in records], ["worker_workspace_node_modules_incomplete"])
        self.assertIn("No space left on device", records[0]["message"])

    def test_noop_on_canonical_root(self) -> None:
        before = _installed_state(self.root)
        self.assertEqual(self._provision(self.root), [])
        self.assertEqual(_installed_state(self.root), before)

    def test_does_not_touch_existing_node_modules(self) -> None:
        # An own install, and the whole-directory link an older worktree still
        # has. A dead one must not stop the rest from being prepared either.
        (self.worktree / "node_modules").mkdir()
        link = self.worktree / "apps/web/node_modules"
        for target in (self.root / "apps/web/node_modules", self.root / "gone"):
            with self.subTest(target=target.name):
                link.unlink(missing_ok=True)
                link.symlink_to(target)
                shutil.rmtree(self.worktree / "packages/lib/node_modules", ignore_errors=True)
                self.assertEqual(self._provision(), [])
                self.assertEqual(list((self.worktree / "node_modules").iterdir()), [])
                self.assertEqual(link.readlink(), target)
                self.assertTrue((self.worktree / "packages/lib/node_modules/@scope/lib/index.js").is_file())


class AntigravityModelRotationTests(unittest.TestCase):
    """Antigravity lanes auto-rotate Gemini <-> fallback model instead of pausing
    the whole lane when a single model exhausts its quota."""

    def setUp(self) -> None:
        self.rot_file = Path(tempfile.mkdtemp()) / "antigravity-rotation.json"
        self.config = {
            "paths": {"antigravity_rotation": str(self.rot_file)},
            "agents": {
                "gemini": {"display_name": "Gemini", "provider": "gemini", "adapter": "antigravity"},
                "codex": {"display_name": "Codex", "provider": "codex", "adapter": "codex"},
            },
            "providers": {
                "gemini": {
                    "antigravity": {
                        "cli": "agy",
                        "model_rotation": {
                            "enabled": True,
                            "primary": "",
                            "fallback": "Claude Sonnet 4.6 (Thinking)",
                            "cooldown_seconds": 900,
                        },
                    }
                },
                "codex": {"codex": {"cli": "codex"}},
            },
        }

    def _worker(self, *, slot="gemini"):
        return {
            "run_id": "gemini-run-1",
            "agent_id": "gemini",
            "provider": "gemini",
            "task_id": "T-1",
            "pid": None,
            "queue_event_id": "evt-1",
            "attempt_count": 0,
            "metadata": {"rotation_slot": slot},
        }

    def test_rotation_flow(self) -> None:
        import contextlib
        # 1) Other pool warm -> cool gemini, redispatch, no lane pause.
        state: dict = {}
        worker = self._worker(slot="gemini")
        req = supervisor.DeliveryRequest(agent_id="gemini", provider="gemini", delivery_mode="antigravity", message="go")
        with contextlib.ExitStack() as es:
            request_for_worker = es.enter_context(
                mock.patch.object(supervisor, "request_for_worker", return_value=req)
            )
            es.enter_context(mock.patch.object(supervisor, "record_worker_evidence", return_value="ev"))
            es.enter_context(mock.patch.object(supervisor, "summarize_worker_failure", return_value=("capacity", "hit your limit")))
            es.enter_context(mock.patch.object(supervisor, "finalize_queue_event_record"))
            es.enter_context(mock.patch.object(supervisor, "terminate_worker_pid", return_value=True))
            es.enter_context(mock.patch.object(supervisor, "write_activity_log"))
            start = es.enter_context(mock.patch.object(supervisor, "start_worker_for_request", return_value=(True, "gemini-run-2", None)))
            handled = supervisor.maybe_rotate_antigravity_lane(
                self.config, state, {}, worker, {"kind": "capacity"}, "hit your limit", authorized=True
            )
            handled_again = supervisor.maybe_rotate_antigravity_lane(
                self.config, state, {}, worker, {"kind": "capacity"}, "hit your limit", authorized=True
            )
        self.assertTrue(handled)
        self.assertTrue(handled_again)
        self.assertEqual(worker["status"], "rotated")
        start.assert_called_once()
        request_for_worker.assert_called_once()
        # gemini slot recorded as cooling; lane NOT paused.
        cooldowns = load_rotation_cooldowns(self.config, "gemini")
        self.assertGreater(cooldowns["gemini_until"], 0)
        self.assertEqual(cooldowns["claude_until"], 0)
        self.assertNotIn("gemini", supervisor.provider_pause_registry(state))

        # 2) Now the fallback (claude) pool also exhausts -> both cooling -> pause lane.
        worker2 = self._worker(slot="claude")
        with contextlib.ExitStack() as es:
            es.enter_context(mock.patch.object(supervisor, "request_for_worker", return_value=req))
            es.enter_context(mock.patch.object(supervisor, "summarize_worker_failure", return_value=("capacity", "hit your limit")))
            es.enter_context(mock.patch.object(supervisor, "terminate_worker_pid", return_value=True))
            es.enter_context(mock.patch.object(supervisor, "write_activity_log"))
            fin = es.enter_context(mock.patch.object(supervisor, "finalize_terminal_worker_outcome"))
            start = es.enter_context(mock.patch.object(supervisor, "start_worker_for_request", return_value=(True, "x", None)))
            handled2 = supervisor.maybe_rotate_antigravity_lane(
                self.config, state, {}, worker2, {"kind": "capacity"}, "hit your limit", authorized=True
            )
        self.assertTrue(handled2)
        start.assert_not_called()  # both cooling: no redispatch, real pause instead
        fin.assert_called_once()   # delegates to normal terminal handling (reassign/finalize)
        self.assertIn("gemini", supervisor.provider_pause_registry(state))

    def test_skips_non_antigravity_lane(self) -> None:
        state: dict = {}
        worker = {"run_id": "c1", "agent_id": "codex", "provider": "codex", "task_id": "T", "metadata": {}}
        handled = supervisor.maybe_rotate_antigravity_lane(
            self.config, state, {}, worker, {"kind": "quota_terminal"}, "you have no quota", authorized=True
        )
        self.assertFalse(handled)

    def test_skips_when_rotation_disabled(self) -> None:
        cfg = json.loads(json.dumps(self.config))
        cfg["providers"]["gemini"]["antigravity"]["model_rotation"]["enabled"] = False
        state: dict = {}
        handled = supervisor.maybe_rotate_antigravity_lane(
            cfg, state, {}, self._worker(), {"kind": "capacity"}, "hit your limit", authorized=True
        )
        self.assertFalse(handled)

    def test_skips_unauthorized_and_wrong_kind(self) -> None:
        state: dict = {}
        self.assertFalse(
            supervisor.maybe_rotate_antigravity_lane(
                self.config, state, {}, self._worker(), {"kind": "capacity"}, "x", authorized=False
            )
        )
        self.assertFalse(
            supervisor.maybe_rotate_antigravity_lane(
                self.config, state, {}, self._worker(), {"kind": "auth"}, "401", authorized=True
            )
        )


class ChairApprovalBoundaryTests(unittest.TestCase):
    """What the chairman may wave through.

    An approval only exists because `classify_command` said `defer` — "I cannot
    tell, ask someone". Gating the chairman on `classify_command(...) == "allow"`
    therefore let it approve only what would already have run unreviewed, and
    every gap in the pattern set became a permanent deadlock: 149 of 273
    recorded denials carry the chairman's own read-only justification.
    """

    def _bash(self, command: str) -> dict:
        return {
            "tool_name": "Bash",
            "tool_input": {"command": command},
            "risk_class": "needs_review",
        }

    def test_unrecognised_read_only_commands_are_the_chairs_to_approve(self) -> None:
        # Exactly the commands that had two workers suspended for 81 minutes.
        for command in (
            'git cat-file -t fc426709 2>&1; echo "---"; git branch -a --contains fc426709 | head',
            "timeout 900 pnpm exec vitest run tests/unit/tenant-partner.service.test.ts 2>&1 | tail -40",
            "./node_modules/.bin/vitest run tests/unit/x.test.ts",
        ):
            self.assertTrue(
                supervisor._approval_is_routine_safe(self._bash(command)), command
            )

    def test_denied_patterns_stay_beyond_the_chairs_reach(self) -> None:
        for command in (
            "sudo rm -rf /etc",
            "git reset --hard HEAD~5",
            "echo hi && git reset --hard HEAD~5",
            "rm -rf /",
        ):
            self.assertFalse(
                supervisor._approval_is_routine_safe(self._bash(command)), command
            )

    def test_writes_outside_the_workspace_stay_beyond_reach(self) -> None:
        self.assertFalse(
            supervisor._approval_is_routine_safe(
                self._bash("echo pwned > /home/lupin/.bashrc")
            )
        )

    def test_backticks_stay_beyond_reach(self) -> None:
        # Backticks do not nest and are rare in ordinary usage, so they stay
        # refused. `$(...)` is judged like `$VAR` — see
        # CommandSubstitutionBoundaryTest in test_provider_permissions.
        self.assertFalse(
            supervisor._approval_is_routine_safe(self._bash("echo `rm -rf /tmp/x`"))
        )

    def test_substitution_is_treated_the_same_as_a_plain_variable(self) -> None:
        # `rm` is not a denied pattern — it left the safe set, meaning "needs a
        # decision", not "nobody may permit it". Wrapping it in a substitution
        # must not change that, in either direction.
        self.assertEqual(
            supervisor._approval_is_routine_safe(self._bash("rm -rf /tmp/x")),
            supervisor._approval_is_routine_safe(self._bash("echo $(rm -rf /tmp/x)")),
        )

    def test_denied_patterns_inside_a_substitution_stay_beyond_reach(self) -> None:
        for command in ("echo $(rm -rf /)", "x=$(sudo cat /etc/shadow)"):
            self.assertFalse(
                supervisor._approval_is_routine_safe(self._bash(command)), command
            )

    def test_broad_git_push_stays_beyond_reach(self) -> None:
        self.assertFalse(
            supervisor._approval_is_routine_safe(
                self._bash("git push --force origin main")
            )
        )

    def test_ordinary_git_push_remains_approvable(self) -> None:
        self.assertTrue(
            supervisor._approval_is_routine_safe(
                self._bash("git push origin feature-branch")
            )
        )


class ChairDecisionMalformedJsonTests(unittest.TestCase):
    """A bad decision packet must fail the review, not the supervisor.

    A chairman wrote shell single-quote escaping straight into a JSON string.
    `load_json` raises on malformed content by design — right for machine truth,
    where substituting a default would lose state — but a decision packet is
    model output. The decoder escaped `refresh_chair_review_state`, killed the
    process a second after start, and since the file is re-read on every restart
    systemd burned its restart budget and gave up. The fleet was down nine hours
    with no alert.
    """

    # The packet that took the supervisor down: shell single-quote escaping
    # (backslash-apostrophe) written straight into a JSON string value, which
    # JSON does not accept as an escape.
    MALFORMED = (
        "{\n"
        '  "version": 1,\n'
        '  "reason": "Executing ' + chr(92) + chr(39) + 'test_*.py' + chr(92) + chr(39) + ' is read-only."\n'
        "}\n"
    )

    def test_load_json_still_raises_for_machine_truth(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            path = Path(tmpdir) / "state.json"
            path.write_text(self.MALFORMED, encoding="utf-8")
            with self.assertRaises(json.JSONDecodeError):
                supervisor.load_json(path, default={})

    def test_a_malformed_packet_fails_the_review_and_not_the_process(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            review_dir = root / "chair-reviews"
            review_dir.mkdir(parents=True, exist_ok=True)
            markdown_path = review_dir / "20260805T150630Z-gemini2.md"
            json_path = review_dir / "20260805T150630Z-gemini2.json"
            markdown_path.write_text("# Review\n", encoding="utf-8")
            json_path.write_text(self.MALFORMED, encoding="utf-8")

            config = {
                "schema": {
                    "tasks_path": "tasks",
                    "task_id_field": "id",
                    "status_field": "status",
                    "assignee_field": "owner",
                    "reviewer_field": "reviewer",
                },
                "paths": {
                    "status_file": str(root / "ai-status.json"),
                    "state_file": str(root / "state.json"),
                    "approval_queue": str(root / "approval-queue.json"),
                    "activity_log": str(root / "activity-log.jsonl"),
                    "event_queue": str(root / "event-queue.jsonl"),
                },
                "chair_review": {"enabled": True, "cooldown_seconds": 900},
            }
            (root / "ai-status.json").write_text('{"tasks": []}\n', encoding="utf-8")
            (root / "activity-log.jsonl").write_text("", encoding="utf-8")
            (root / "event-queue.jsonl").write_text("", encoding="utf-8")
            state = {
                "queue": {"events": {"evt-chair": {"status": "completed"}}},
                "workers": {},
                "chair_review": {
                    "active_review": {
                        "agent_id": "gemini2",
                        "agent": "Gemini2",
                        "reason": "approval_triage",
                        "queue_event_id": "evt-chair",
                        "markdown_path": str(markdown_path),
                        "json_path": str(json_path),
                    }
                },
            }

            with mock.patch.object(
                supervisor,
                "safe_load_approval_state",
                return_value={"pending": [], "history": []},
            ):
                changed = supervisor.refresh_chair_review_state(
                    config, state, provider_report={}
                )

            # The review is discarded so the chairman can run again, rather than
            # the packet being re-read into the same crash on every tick.
            self.assertTrue(changed)
            self.assertIsNone(state["chair_review"].get("active_review"))

            logged = (root / "activity-log.jsonl").read_text(encoding="utf-8")
            self.assertIn("not valid JSON", logged)
class SupervisorTickContainmentTests(unittest.TestCase):
    """One bad tick must not stop the fleet, and a dead loop must not stay quiet.

    A tick touches every subsystem and reads files written by models, workers and
    other tools, so letting an exception leave the loop made availability equal
    to the least robust line on that path. A malformed decision packet stopped
    dispatch for nine hours: the file was re-read on each restart until systemd
    exhausted its restart budget and gave up.
    """

    def _args(self, **overrides):
        defaults = dict(
            config=None,
            poll_interval=0.0,
            once=False,
            no_watch=True,
            replay=False,
            quiet=True,
            verbose=False,
        )
        defaults.update(overrides)
        return types.SimpleNamespace(**defaults)

    def _run_main(self, tick_side_effects, *, config=None, max_ticks=None):
        """Drive main() with run_once replaced, returning (exit_code, call_count)."""
        calls = {"n": 0}

        def fake_run_once(_config, **_kwargs):
            calls["n"] += 1
            if max_ticks is not None and calls["n"] >= max_ticks:
                raise supervisor.SupervisorShutdown(15)
            effect = tick_side_effects(calls["n"])
            if effect is not None:
                raise effect
            return False

        cfg = config or {"paths": {}, "supervisor": {}}
        with (
            mock.patch.object(supervisor, "parse_args", return_value=self._args()),
            mock.patch.object(supervisor, "load_config", return_value=cfg),
            mock.patch.object(supervisor, "run_once", side_effect=fake_run_once),
            mock.patch.object(supervisor, "terminate_older_supervisors"),
            mock.patch.object(supervisor, "install_supervisor_signal_handlers"),
            mock.patch.object(supervisor, "write_supervisor_pid"),
            mock.patch.object(supervisor, "clear_supervisor_pid"),
            mock.patch.object(supervisor, "mark_supervisor_stopped"),
            mock.patch.object(supervisor, "write_activity_log"),
            mock.patch.object(supervisor, "time") as fake_time,
        ):
            fake_time.sleep.return_value = None
            code = supervisor.main()
        return code, calls["n"]

    def test_a_failing_tick_does_not_stop_the_loop(self) -> None:
        # The first tick raises exactly what took the supervisor down.
        def effects(n):
            if n == 1:
                return json.JSONDecodeError("Invalid \\escape", "{}", 0)
            return None

        code, calls = self._run_main(effects, max_ticks=5)

        self.assertGreater(calls, 1, "the loop stopped on the first failure")
        self.assertEqual(code, 128 + 15)

    def test_recovery_resets_the_failure_count(self) -> None:
        # Alternating failures never reach the limit, so the loop keeps running.
        def effects(n):
            return RuntimeError("boom") if n % 2 else None

        cfg = {"paths": {}, "supervisor": {"tick_failure_limit": 3}}
        code, calls = self._run_main(effects, config=cfg, max_ticks=12)

        self.assertEqual(calls, 12)
        self.assertEqual(code, 128 + 15)

    def test_consecutive_failures_stop_the_loop_deliberately(self) -> None:
        # Spinning silently forever is not better than stopping; stop with a
        # reason so the cause is visible rather than inferred from a crash loop.
        cfg = {"paths": {}, "supervisor": {"tick_failure_limit": 3}}
        code, calls = self._run_main(lambda n: RuntimeError("always"), config=cfg)

        self.assertEqual(calls, 3)
        self.assertEqual(code, 1)

    def test_shutdown_signal_is_still_honoured(self) -> None:
        code, calls = self._run_main(lambda n: None, max_ticks=1)

        self.assertEqual(calls, 1)
        self.assertEqual(code, 128 + 15)


class ReportReviewEndToEndDispatchTests(unittest.TestCase):
    """Exercise an isolated board from handoff -> dispatch_ready_tasks -> approve."""

    def _isolated_env(self, root: Path) -> tuple[dict, dict]:
        status_file = root / "ai-status.json"
        log_file = root / "ai-activity-log.jsonl"
        archive_file = root / "ai-task-archive.jsonl"
        current_work = root / "current-work.md"
        dashboard_dir = root / "dashboard"
        event_queue = root / "event-queue.jsonl"
        task_briefs_dir = root / "task-briefs"
        evidence_dir = root / "evidence"
        dashboard_dir.mkdir(exist_ok=True)
        task_briefs_dir.mkdir(exist_ok=True)
        evidence_dir.mkdir(exist_ok=True)
        config = {
            "paths": {
                "status_file": str(status_file),
                "activity_log": str(log_file),
                "current_work": str(current_work),
                "event_queue": str(event_queue),
                "task_briefs_dir": str(task_briefs_dir),
                "evidence_dir": str(evidence_dir),
            },
            "schema": {
                "tasks_path": "tasks",
                "task_id_field": "id",
                "assignee_field": "owner",
                "reviewer_field": "reviewer",
            },
            "ready_dispatcher": {"enabled": True},
            "agents": {
                "codex": {"id": "codex", "display_name": "Codex", "provider": "codex", "adapter": "codex"},
                "claude2": {"id": "claude2", "display_name": "Claude2", "provider": "claude2", "adapter": "claude"},
                "codex2": {"id": "codex2", "display_name": "Codex2", "provider": "codex2", "adapter": "codex"},
            },
            "providers": {
                "codex": {"delivery_mode": "codex"},
                "claude2": {"delivery_mode": "claude"},
                "codex2": {"delivery_mode": "codex"},
            },
        }
        ai_status_patches = {
            "ROOT": root,
            "STATUS_FILE": status_file,
            "LOG_FILE": log_file,
            "TASK_ARCHIVE_FILE": archive_file,
            "CURRENT_WORK_FILE": current_work,
            "DASHBOARD_DIR": dashboard_dir,
        }
        return config, ai_status_patches

    def test_report_review_handoff_dispatches_once_and_approves(self) -> None:
        for case_name, required_acceptance, expected_status in (
            ("without_required_acceptance", [], "done"),
            ("with_unmet_required_acceptance", ["external_smoke"], "acceptance"),
        ):
            with self.subTest(case_name), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir)
                config, ai_status_patches = self._isolated_env(root)
                task_id = f"RPT-E2E-{expected_status.upper()}"
                initial_state = ai_status.default_state()
                initial_state["tasks"] = [
                    {
                        "id": task_id,
                        "phase": "report-review-test",
                        "title": "Noncanonical report review",
                        "summary_zh": "Report review",
                        "owner": "Codex",
                        "reviewer": "Claude2",
                        "status": "in_progress",
                        "task_class": "report",
                        "mutates_canonical": False,
                        "depends_on": [],
                        "required_acceptance": list(required_acceptance),
                        "eligible_agents": {"owner": ["Codex"], "reviewer": ["Claude2"]},
                    }
                ]
                initial_state["agents"] = []
                initial_state["handoffs"] = []
                initial_state["blockers"] = []
                Path(config["paths"]["status_file"]).write_text(
                    json.dumps(initial_state, ensure_ascii=False, indent=2), encoding="utf-8"
                )

                runtime_state: dict = {"workers": {}, "queue": {"events": {}}}
                with (
                    mock.patch.multiple(ai_status, **ai_status_patches),
                    mock.patch.object(review_source, "load_config", return_value=config),
                ):
                    with mock.patch.dict(
                        os.environ,
                        {
                            "ORCH_STATUS_ROOT": str(root),
                            "AI_STATUS_ROOT": str(root),
                            "AI_NAME": "Codex",
                            "CANDIDATE_SHA": "",
                            "CANDIDATE_BRANCH": "",
                        },
                        clear=True,
                    ):
                        ai_status.execute_command("handoff", [task_id, "Claude2", "Report ready for review"])

                    after_handoff = json.loads(Path(config["paths"]["status_file"]).read_text(encoding="utf-8"))
                    handed_task = after_handoff["tasks"][0]
                    self.assertEqual(handed_task["status"], "review")
                    self.assertEqual(handed_task["candidate_sha"], "not_applicable")
                    self.assertEqual(handed_task["candidate_branch"], "not_applicable")
                    self.assertEqual(
                        handed_task["candidate_review_handoff"],
                        {
                            k: handed_task[k]
                            for k in ("owner", "reviewer", "candidate_sha", "candidate_branch", "candidate_generation")
                        },
                    )

                    # Round 1 dispatches exactly once to the assigned reviewer.
                    self.assertTrue(supervisor.dispatch_ready_tasks(config, runtime_state, provider_report={}))
                    events = supervisor.load_event_queue(config)
                    self.assertEqual(len(events), 1)
                    self.assertEqual(events[0]["task_id"], task_id)
                    self.assertEqual(events[0]["target_agent"], "claude2")
                    self.assertEqual(events[0]["target_display_name"], "Claude2")
                    self.assertEqual(events[0]["reason"], "review_ready_dispatch")

                    # Consecutive rounds do not re-dispatch the same review.
                    self.assertFalse(supervisor.dispatch_ready_tasks(config, runtime_state, provider_report={}))
                    self.assertFalse(supervisor.dispatch_ready_tasks(config, runtime_state, provider_report={}))
                    self.assertEqual(len(supervisor.load_event_queue(config)), 1)

                    with mock.patch.dict(
                        os.environ,
                        {
                            "ORCH_STATUS_ROOT": str(root),
                            "AI_STATUS_ROOT": str(root),
                            "AI_NAME": "Claude2",
                            "REVIEWED_SHA": "not_applicable",
                        },
                        clear=True,
                    ):
                        ai_status.execute_command("approve", [task_id, "Verified noncanonical report"])

                    after_approve = json.loads(Path(config["paths"]["status_file"]).read_text(encoding="utf-8"))
                    approved_task = after_approve["tasks"][0]
                    self.assertEqual(approved_task["status"], expected_status)
                    self.assertEqual(approved_task["reviewed_sha"], "not_applicable")
                    self.assertEqual(approved_task["merge_sha"], "not_applicable")

    def test_former_owner_same_account_alias_blocked_from_dispatch_and_approve_but_distinct_account_succeeds(self) -> None:
        for case_name, same_account in (("same_account", True), ("distinct_account", False)):
            with self.subTest(case_name), tempfile.TemporaryDirectory() as tmpdir:
                root = Path(tmpdir)
                config, ai_status_patches = self._isolated_env(root)
                config["agents"]["claude"] = {
                    "id": "claude",
                    "display_name": "Claude",
                    "provider": "claude",
                    "adapter": "claude",
                }
                config["providers"]["claude"] = {"delivery_mode": "claude"}
                if same_account:
                    config["agents"]["claude"]["account_pool"] = "shared-claude"
                    config["agents"]["claude2"]["account_pool"] = "shared-claude"

                task_id = "RPT-ALIAS-E2E"
                initial_state = ai_status.default_state()
                initial_state["tasks"] = [
                    {
                        "id": task_id,
                        "phase": "report-review-test",
                        "title": "Noncanonical report review",
                        "summary_zh": "Report review",
                        "owner": "Claude",
                        "reviewer": "Claude2",
                        "status": "todo",
                        "task_class": "report",
                        "mutates_canonical": False,
                        "depends_on": [],
                        "required_acceptance": [],
                        "eligible_agents": {"owner": ["Codex", "Claude"], "reviewer": ["Claude2"]},
                    }
                ]
                initial_state["agents"] = []
                initial_state["handoffs"] = []
                initial_state["blockers"] = []
                Path(config["paths"]["status_file"]).write_text(
                    json.dumps(initial_state, ensure_ascii=False, indent=2), encoding="utf-8"
                )

                runtime_state: dict = {"workers": {}, "queue": {"events": {}}}
                base_env = {
                    "ORCH_STATUS_ROOT": str(root),
                    "AI_STATUS_ROOT": str(root),
                    "CANDIDATE_SHA": "",
                    "CANDIDATE_BRANCH": "",
                }
                with (
                    mock.patch.multiple(ai_status, **ai_status_patches),
                    mock.patch.object(review_source, "load_config", return_value=config),
                ):
                    with mock.patch.dict(os.environ, {**base_env, "AI_NAME": "Claude"}, clear=True):
                        ai_status.execute_command("start", [task_id, "Start report"])
                        ai_status.execute_command("progress", [task_id, "Drafted report"])
                    with mock.patch.dict(os.environ, {**base_env, "AI_NAME": "Supervisor"}, clear=True):
                        ai_status.execute_command("reassign", [task_id, "Codex", "Claude2", "Reassign owner"])
                    with mock.patch.dict(os.environ, {**base_env, "AI_NAME": "Codex"}, clear=True):
                        ai_status.execute_command("handoff", [task_id, "Claude2", "Report ready"])

                    after_handoff = json.loads(Path(config["paths"]["status_file"]).read_text(encoding="utf-8"))
                    handed_task = after_handoff["tasks"][0]
                    self.assertIn("Claude", handed_task.get("previous_owners", []))
                    self.assertEqual(handed_task["status"], "review")

                    if same_account:
                        self.assertFalse(supervisor.dispatch_ready_tasks(config, runtime_state, provider_report={}))
                        self.assertEqual(supervisor.load_event_queue(config), [])
                        with (
                            mock.patch.dict(
                                os.environ,
                                {**base_env, "AI_NAME": "Claude2", "REVIEWED_SHA": "not_applicable"},
                                clear=True,
                            ),
                            self.assertRaises(SystemExit),
                        ):
                            ai_status.execute_command("approve", [task_id, "Attempt approve"])
                        after_approve = json.loads(Path(config["paths"]["status_file"]).read_text(encoding="utf-8"))
                        self.assertEqual(after_approve["tasks"][0]["status"], "review")
                        self.assertNotIn("reviewed_sha", after_approve["tasks"][0])
                    else:
                        self.assertTrue(supervisor.dispatch_ready_tasks(config, runtime_state, provider_report={}))
                        events = supervisor.load_event_queue(config)
                        self.assertEqual(len(events), 1)
                        self.assertEqual(events[0]["target_agent"], "claude2")
                        self.assertEqual(events[0]["reason"], "review_ready_dispatch")
                        self.assertFalse(supervisor.dispatch_ready_tasks(config, runtime_state, provider_report={}))
                        with mock.patch.dict(
                            os.environ,
                            {**base_env, "AI_NAME": "Claude2", "REVIEWED_SHA": "not_applicable"},
                            clear=True,
                        ):
                            ai_status.execute_command("approve", [task_id, "Approved report"])
                        after_approve = json.loads(Path(config["paths"]["status_file"]).read_text(encoding="utf-8"))
                        approved_task = after_approve["tasks"][0]
                        self.assertEqual(approved_task["status"], "done")
                        self.assertEqual(approved_task["reviewed_sha"], "not_applicable")
                        self.assertEqual(approved_task["merge_sha"], "not_applicable")


if __name__ == "__main__":
    unittest.main()
