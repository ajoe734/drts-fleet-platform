from __future__ import annotations

import subprocess
import sys
import unittest
from pathlib import Path
from unittest import mock

THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

from adapters import codex
from adapters.base import DeliveryRequest
from adapters.codex import CodexAdapter


class CodexAdapterTests(unittest.TestCase):
    def test_codex_writes_structured_result_to_canonical_worker_results(self) -> None:
        config = {
            "paths": {"status_file": "/canonical/ai-status.json", "state_file": "/canonical/.orchestrator/state.json"},
            "agents": {"codex": {"id": "codex", "display_name": "Codex", "provider": "codex"}},
            "providers": {"codex": {"codex": {"cli": "codex"}}},
        }
        request = DeliveryRequest(
            agent_id="codex",
            provider="codex",
            delivery_mode="codex",
            message="continue task",
            task_id="S1F-REF-001",
            metadata={"workspace_root": "/worker"},
        )
        process = mock.Mock(pid=4242)
        result_path = Path("/canonical/.orchestrator/worker-results/codex-test.json")
        schema_path = Path("/runtime/schemas/worker-result.schema.json")
        with (
            mock.patch("adapters.codex.preflight", return_value=("/usr/bin/codex", "key", "0.177.4", "")),
            mock.patch("adapters.codex.new_runtime_id", return_value="codex-test"),
            mock.patch("adapters.codex.worker_result_path", return_value=result_path),
            mock.patch("adapters.codex.worker_result_schema_path", return_value=schema_path),
            mock.patch("adapters.codex.runtime_log_path", return_value=Path("/runtime/worker.log")),
            mock.patch("adapters.codex.spawn_background_process", return_value=(process, Path("/runtime/worker.log"))) as spawn,
        ):
            result = CodexAdapter(config=config, provider_capabilities={}).deliver(request)

        command = spawn.call_args.args[0]
        self.assertTrue(result.ok)
        self.assertEqual(command[:4], ["/usr/bin/codex", "--ask-for-approval", "never", "exec"])
        self.assertNotIn("-c", command)
        self.assertEqual(result.metadata["codex_version"], "0.177.4")
        self.assertEqual(command[command.index("--output-schema") + 1], str(schema_path))
        self.assertEqual(command[command.index("--output-last-message") + 1], str(result_path))
        self.assertEqual(result.metadata["result_path"], str(result_path))

    def test_codex_uses_configured_model_and_unrestricted_sandbox(self) -> None:
        config = {
            "paths": {"status_file": "/canonical/ai-status.json", "state_file": "/canonical/.orchestrator/state.json"},
            "agents": {"codex": {"id": "codex", "display_name": "Codex", "provider": "codex"}},
            "providers": {"codex": {"codex": {"cli": "codex", "model": "gpt-5.6-terra", "sandbox_mode": "danger-full-access", "dangerously_bypass": True}}},
        }
        request = DeliveryRequest("codex", "codex", "codex", "continue", metadata={"workspace_root": "/worker"})
        process = mock.Mock(pid=4242)
        with (
            mock.patch("adapters.codex.preflight", return_value=("/usr/bin/codex", "key", "0.177.4", "")),
            mock.patch("adapters.codex.worker_result_path", return_value=Path("/canonical/result.json")),
            mock.patch("adapters.codex.runtime_log_path", return_value=Path("/runtime/worker.log")),
            mock.patch("adapters.codex.spawn_background_process", return_value=(process, Path("/runtime/worker.log"))) as spawn,
        ):
            CodexAdapter(config=config, provider_capabilities={}).deliver(request)
        command = spawn.call_args.args[0]
        self.assertEqual(command[command.index("--model") + 1], "gpt-5.6-terra")
        self.assertEqual(command[command.index("-s") + 1], "danger-full-access")
        self.assertIn("--dangerously-bypass-approvals-and-sandbox", command)


    def test_preflight_checks_effective_model_with_lane_cli_and_home(self) -> None:
        config = {
            "paths": {"status_file": "/canonical/ai-status.json"},
            "agents": {"codex2": {"provider": "lane"}},
            "providers": {"lane": {"codex": {"cli": "/custom/codex", "config_home": "/lane",
                                               "model": "listed"}}},
        }
        request = DeliveryRequest("codex2", "lane", "codex", "secret prompt",
                                  metadata={"model_preference": "absent", "workspace_root": "/worker"})
        adapter = CodexAdapter(config=config, provider_capabilities={})
        results = [mock.Mock(stdout="codex-cli 0.171.0\n"), mock.Mock(stdout='{"models":[{"slug":"listed"}]}')]
        with (
            mock.patch.dict(codex._PREFLIGHT, clear=True),
            mock.patch("adapters.codex.command_exists", return_value="/custom/codex") as resolve,
            mock.patch("adapters.codex.subprocess.run", side_effect=results) as probe,
            mock.patch("adapters.codex.spawn_background_process") as spawn,
        ):
            self.assertTrue(adapter.capability("codex2").supported)
            result = adapter.deliver(request)
            self.assertFalse(result.ok)
            self.assertIn("0.171.0", result.error)
            self.assertIn("absent", result.error)
            self.assertEqual(adapter.deliver(request).error, result.error)
            spawn.assert_not_called()
        self.assertTrue(all(call.args == ("/custom/codex",) for call in resolve.call_args_list))
        self.assertEqual(probe.call_count, 2)
        self.assertEqual(probe.call_args.args[0], ["/custom/codex", "debug", "models"])
        self.assertEqual(probe.call_args.kwargs["env"]["CODEX_HOME"], "/lane")
        self.assertEqual(probe.call_args.kwargs["cwd"], Path("/worker"))

    def test_probe_failures_are_bounded_and_redacted(self) -> None:
        for failure in (subprocess.TimeoutExpired("secret", 5), OSError("secret"),
                        mock.Mock(stdout="malformed secret"), mock.Mock(stdout='{"models":[]}')):
            with (
                mock.patch.dict(codex._PREFLIGHT, clear=True),
                mock.patch("adapters.codex.command_exists", return_value="/bin/codex"),
                mock.patch("adapters.codex.subprocess.run",
                           side_effect=[mock.Mock(stdout="codex-cli 0.177.4"), failure]) as probe,
            ):
                error = codex.preflight({}, "test", Path.cwd())[-1]
                self.assertIn("cannot verify", error)
                self.assertNotIn("secret", error)
                self.assertEqual(probe.call_args.kwargs["timeout"], 5)

    def test_startup_hold_expires_and_does_not_cross_model_or_home(self) -> None:
        with (
            mock.patch.dict(codex._PREFLIGHT, clear=True),
            mock.patch("adapters.codex.command_exists", return_value="/bin/codex"),
            mock.patch("adapters.codex.time.monotonic", return_value=5) as clock,
            mock.patch("adapters.codex.subprocess.run", side_effect=[
                mock.Mock(stdout="codex-cli 0.177.4"),
                mock.Mock(stdout='{"models":[{"slug":"first"},{"slug":"other"}]}'),
            ] * 4) as probe,
        ):
            settings = {"config_home": "/laneA"}
            _, key, version, error = codex.preflight(settings, "first", Path.cwd())
            self.assertFalse(error)
            codex.note_startup_failure({"codex_launch_key": key, "codex_version": version}, "rejected")
            self.assertIn("rejected", codex.preflight(settings, "first", Path.cwd())[-1])
            self.assertEqual(probe.call_count, 2)
            self.assertFalse(codex.preflight(settings, "other", Path.cwd())[-1])
            self.assertFalse(codex.preflight({"config_home": "/laneB"}, "first", Path.cwd())[-1])
            clock.return_value += 301
            self.assertFalse(codex.preflight(settings, "first", Path.cwd())[-1])


if __name__ == "__main__":
    unittest.main()
