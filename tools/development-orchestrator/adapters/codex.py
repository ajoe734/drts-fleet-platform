from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import time
from collections.abc import Callable
from pathlib import Path

from adapters.base import BaseAdapter, DeliveryCapability, DeliveryRequest, DeliveryResult
from common import (
    agent_config_for,
    apply_worker_unit_env,
    apply_orchestrator_runtime_env,
    background_process_pid,
    command_exists,
    delivery_workspace_root,
    new_runtime_id,
    runtime_log_path,
    spawn_background_process,
    worker_result_path,
    worker_result_schema_path,
)


# One short-lived verdict per executable, login home, model and launch policy.
# Keep secrets and the (large) model catalog out of worker state and logs.
_PREFLIGHT: dict[str, tuple[float, str, str]] = {}
PREFLIGHT_PREFIX = "codex_preflight:"


def resolve_codex_model(settings: dict, preference: object) -> str:
    """Use the same model for quota admission, CLI preflight and delivery."""
    return str(preference or settings.get("model") or "").strip()


def codex_env(settings: dict) -> dict[str, str]:
    env = os.environ.copy()
    if settings.get("config_home"):
        env["CODEX_HOME"] = os.path.expanduser(settings["config_home"])
    return env


def _stamp(path: Path) -> tuple:
    try:
        info = path.stat()
        return info.st_ino, info.st_mtime_ns, info.st_size
    except OSError:
        return ()


def preflight(settings: dict, model: str, cwd: Path) -> tuple[str, str, str, str]:
    """Return the resolved CLI, fingerprint, version and safe deferral reason."""
    cli = command_exists(settings.get("cli") or "codex")
    if not cli:
        return "", "", "", PREFLIGHT_PREFIX + " configured CLI unavailable"
    cli = os.path.abspath(cli)
    env = codex_env(settings)
    home = Path(env.get("CODEX_HOME") or Path.home() / ".codex")
    identity = (cli, _stamp(Path(cli)), str(home), _stamp(home / "auth.json"),
                _stamp(home / "config.toml"), model, settings.get("ask_for_approval"),
                settings.get("sandbox_mode"), settings.get("dangerously_bypass"))
    key = hashlib.sha256(repr(identity).encode()).hexdigest()
    now = time.monotonic()
    for expired in [k for k, entry in _PREFLIGHT.items() if entry[0] <= now]:
        del _PREFLIGHT[expired]
    if key in _PREFLIGHT:
        _, version, error = _PREFLIGHT[key]
        return cli, key, version, error

    def probe(*args: str) -> str:
        return subprocess.run(
            [cli, *args], env=env, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, check=True, timeout=5,
        ).stdout

    version, error = "", ""
    try:
        match = re.fullmatch(r"codex(?:-cli)?\s+(\d+\.\d+\.\d+[\w.+-]*)", probe("--version").strip())
        if not match:
            raise ValueError("missing version")
        version = match.group(1)
        if model:
            catalog = json.loads(probe("debug", "models"))
            rows = catalog.get("models") if isinstance(catalog, dict) else None
            if not isinstance(rows, list) or not rows:
                raise ValueError("empty model catalog")
            if not any(isinstance(row, dict) and row.get("slug") == model for row in rows):
                error = f"{PREFLIGHT_PREFIX} CLI {version} does not list model {model!r}"
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        stage = f"CLI {version} model catalog" if version else "CLI version"
        error = f"{PREFLIGHT_PREFIX} cannot verify {stage} ({type(exc).__name__})"
    _PREFLIGHT[key] = now + 60, version, error
    return cli, key, version, error


def note_startup_failure(metadata: dict, reason: str) -> None:
    """Suppress only the launch that failed, even if another lane shares it."""
    key = metadata.get("codex_launch_key")
    if key:
        version = metadata.get("codex_version", "")
        _PREFLIGHT[key] = time.monotonic() + 300, version, f"{PREFLIGHT_PREFIX} CLI {version} {reason}"


class CodexAdapter(BaseAdapter):
    name = "codex"

    def _settings(self, agent_id: str) -> dict:
        provider = agent_config_for(self.config, agent_id).get("provider", "codex")
        return self.config.get("providers", {}).get(provider, {}).get("codex", {})

    def capability(self, agent_id: str) -> DeliveryCapability:
        cli = command_exists(self._settings(agent_id).get("cli") or "codex")
        supported = bool(cli)
        return DeliveryCapability(
            adapter=self.name,
            supported=supported,
            requires_manual_confirmation=not supported,
            can_auto_deliver=supported,
            can_auto_approve_edits=supported,
            delivery_mode="codex",
            verified="verified" if supported else "unavailable",
            host="Codex CLI",
            notes="Uses verified Codex CLI approval flags for orchestrated runs." if supported else "Codex CLI is not installed.",
        )

    def deliver(
        self, request: DeliveryRequest, *, launch_guard: Callable[[], str | None] | None = None,
    ) -> DeliveryResult:
        def refused(reason: str) -> DeliveryResult:
            return DeliveryResult(
                ok=False, adapter=self.name, mode="codex", target=request.agent_id,
                auto_delivered=False, manual_confirmation_required=False, error=reason,
            )

        codex_settings = self._settings(request.agent_id)
        workspace_root = delivery_workspace_root(self.config, request.metadata)
        codex_model = resolve_codex_model(codex_settings, request.metadata.get("model_preference"))
        cli, key, version, error = preflight(codex_settings, codex_model, workspace_root)
        if error:
            # A request withdrawn during the probes should not be requeued.
            return refused((launch_guard() if launch_guard else None) or error)
        run_id = new_runtime_id("codex")
        result_path = worker_result_path(self.config, run_id)
        command = [
            cli,
            "--ask-for-approval",
            codex_settings.get("ask_for_approval", "never"),
            "exec",
            "-C",
            str(workspace_root),
            "-s",
            codex_settings.get("sandbox_mode", "workspace-write"),
            "--skip-git-repo-check",
            "--json",
            "--output-schema",
            str(worker_result_schema_path()),
            "--output-last-message",
            str(result_path),
        ]
        if codex_model:
            command.extend(["--model", codex_model])
        if codex_settings.get("dangerously_bypass"):
            command.append("--dangerously-bypass-approvals-and-sandbox")
        command.append(request.message)

        env = codex_env(codex_settings)
        apply_orchestrator_runtime_env(env, self.config, request.metadata)

        log_path = runtime_log_path("codex", request.agent_id)
        worker_unit = apply_worker_unit_env(env, self.config, run_id, request.metadata)
        if launch_guard and (reason := launch_guard()):
            return refused(reason)
        process, _ = spawn_background_process(
            command,
            cwd=workspace_root,
            log_path=log_path,
            env=env,
        )

        return DeliveryResult(
            ok=True,
            adapter=self.name,
            mode="codex",
            target=agent_config_for(self.config, request.agent_id).get("display_name", request.agent_id),
            auto_delivered=True,
            manual_confirmation_required=False,
            notes="Codex CLI wake-up started in the background.",
            command=command,
            log_path=str(log_path),
            pid=background_process_pid(process),
            run_id=run_id,
            metadata={"result_path": str(result_path), "worker_unit": worker_unit,
                      "codex_launch_key": key, "codex_version": version, "codex_model": codex_model},
        )
