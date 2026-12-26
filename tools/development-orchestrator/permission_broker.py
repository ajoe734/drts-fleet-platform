#!/usr/bin/env python3
from __future__ import annotations

import argparse
import fnmatch
import glob
import hashlib
import json
import os
import re
import shlex
import sys
from collections.abc import Iterable
from pathlib import Path, PurePosixPath
from typing import Any

THIS_DIR = Path(__file__).resolve().parent
if str(THIS_DIR) not in sys.path:
    sys.path.insert(0, str(THIS_DIR))

from approval_queue import (
    _approval_signature,
    approval_denial_message,
    consume_resume_override,
    create_approval,
    find_resume_override,
)
from common import (
    ROOT,
    canonical_workspace_root,
    load_config,
    load_json,
    utc_now,
    write_activity_log,
    write_json,
)
from provider_permissions import CLAUDE_LOCAL_SETTINGS_PATH, _verified_claude_policy
from control_plane.infra.approval_repo import load_approval_state
from worker_tree_guard import check_chatbox_tree_guard


_WORKSPACE_ROOTS_CACHE: list[Path] | None = None


def workspace_roots() -> list[Path]:
    """Roots a worker may legitimately touch.

    `ROOT` is the directory holding this file. The supervisor runs from a
    reviewed runtime bundle that is not the canonical checkout, so a boundary
    derived from `ROOT` points every path check at the bundle — while machine
    truth, task worktrees, and the repository workers are told to edit all live
    under the canonical workspace.

    Every adapter stamps ORCH_CANONICAL_ROOT and ORCH_WORKSPACE_ROOT into the
    worker environment (see common.apply_orchestrator_runtime_env), and this
    broker runs as a hook inside that worker, so the environment is the
    authoritative answer here. `load_config()` is not: it reads the config file
    sitting next to the code, which in the bundle is not the config the
    supervisor was started with.
    """
    global _WORKSPACE_ROOTS_CACHE
    if _WORKSPACE_ROOTS_CACHE is not None:
        return _WORKSPACE_ROOTS_CACHE

    roots: list[Path] = []
    for name in ("ORCH_CANONICAL_ROOT", "ORCH_WORKSPACE_ROOT"):
        raw = (os.environ.get(name) or "").strip()
        if raw:
            roots.append(Path(raw).expanduser().resolve(strict=False))
    if not roots:
        try:
            roots.append(
                canonical_workspace_root(load_config()).resolve(strict=False)
            )
        except Exception:  # noqa: BLE001 - a hook must not die on config problems
            roots.append(ROOT.resolve(strict=False))

    _WORKSPACE_ROOTS_CACHE = []
    for root in roots:
        if root not in _WORKSPACE_ROOTS_CACHE:
            _WORKSPACE_ROOTS_CACHE.append(root)
    return _WORKSPACE_ROOTS_CACHE


def workspace_root() -> Path:
    """The primary workspace root — the canonical checkout when one is known."""
    return workspace_roots()[0]


_HOOK_CWD: Path | None = None


def set_hook_cwd(raw: Any) -> None:
    """Set this tool call's cwd, clearing any previous hook's value."""
    global _HOOK_CWD
    text = str(raw or "").strip()
    _HOOK_CWD = Path(text).expanduser().resolve(strict=False) if text else None


def worker_cwd() -> Path:
    """Resolve commands from the hook cwd, then the assigned worker workspace.

    workspace_root remains the canonical boundary. Starting a relative git
    command there instead of in the worker's worktree incorrectly defers a
    normal merge into a task branch as a canonical-checkout head move.
    """
    return _HOOK_CWD if _HOOK_CWD is not None else workspace_roots()[-1]


SAFE_BASH_PATTERNS = [
    re.compile(r"^pwd$"),
    re.compile(r"^echo(\s|$)"),
    re.compile(r"^printf(\s|$)"),
    re.compile(r"^ls(\s|$)"),
    re.compile(r"^find(\s|$)"),
    re.compile(r"^grep(\s|$)"),
    re.compile(r"^rg(\s|$)"),
    re.compile(r"^cat(\s|$)"),
    re.compile(r"^sed(\s|$)"),
    re.compile(r"^head(\s|$)"),
    re.compile(r"^tail(\s|$)"),
    re.compile(r"^wc(\s|$)"),
    re.compile(r"^sort(\s|$)"),
    re.compile(r"^uniq(\s|$)"),
    re.compile(r"^awk(\s|$)"),
    re.compile(r"^jq(\s|$)"),
    re.compile(r"^ps(\s|$)"),
    re.compile(r"^pgrep(\s|$)"),
    re.compile(r"^which(\s|$)"),
    re.compile(r"^type(\s|$)"),
    re.compile(r"^date(\s|$)"),
    re.compile(r"^sleep(\s|$)"),
    re.compile(r"^git status(\s|$)"),
    re.compile(r"^git diff(\s|$)"),
    re.compile(r"^git show(\s|$)"),
    re.compile(r"^git log(\s|$)"),
    re.compile(r"^git branch(\s|$)"),
    # Read-only git queries. Kept separate from the mutating subcommands
    # below so the read set can grow without widening write access.
    re.compile(r"^git worktree list(\s|$)"),
    re.compile(r"^git rev-parse(\s|$)"),
    re.compile(r"^git ls-tree(\s|$)"),
    re.compile(r"^git ls-files(\s|$)"),
    re.compile(r"^git for-each-ref(\s|$)"),
    re.compile(r"^git describe(\s|$)"),
    re.compile(r"^git rev-list(\s|$)"),
    re.compile(r"^git shortlog(\s|$)"),
    re.compile(r"^git blame(\s|$)"),
    re.compile(r"^git tag -l(\s|$)"),
    # Object and ancestry lookups. `cherry` needs the boundary: `cherry-pick`
    # writes.
    re.compile(r"^git cat-file(\s|$)"),
    re.compile(r"^git merge-base(\s|$)"),
    re.compile(r"^git check-ignore(\s|$)"),
    re.compile(r"^git name-rev(\s|$)"),
    re.compile(r"^git show-ref(\s|$)"),
    re.compile(r"^git cherry(\s|$)"),
    re.compile(r"^git tag --list(\s|$)"),
    # `--check` reports whether a patch applies and writes nothing.
    re.compile(r"^git apply(?!.*\s--apply(?:\s|$))(?:\s+--3way|\s+-3)?\s+--check(\s|$)"),
    re.compile(
        r"^git -C \S+ (rev-parse|ls-files|ls-tree|merge-base|cat-file|for-each-ref"
        r"|show-ref|rev-list|describe|blame|grep|branch --show-current)(\s|$)"
    ),
    # Text filters that write only to stdout.
    re.compile(r"^diff(\s|$)"),
    re.compile(r"^cmp(\s|$)"),
    re.compile(r"^cut(\s|$)"),
    re.compile(r"^tr(\s|$)"),
    # `--get-all` and `--get-regexp` ask the same question of more than one
    # value; the `(\s|$)` boundary excluded them for no reason.
    re.compile(r"^git config --get"),
    re.compile(r"^git grep(\s|$)"),
    # Read-only inspection. These report on the tree without touching it, and
    # each was costing a review to answer a question about a symlink or a size.
    # Safe to recognise only now that a prefix can no longer smuggle something
    # else in behind them.
    re.compile(r"^readlink(\s|$)"),
    re.compile(r"^realpath(\s|$)"),
    re.compile(r"^basename(\s|$)"),
    re.compile(r"^dirname(\s|$)"),
    re.compile(r"^stat(\s|$)"),
    re.compile(r"^file(\s|$)"),
    re.compile(r"^du(\s|$)"),
    re.compile(r"^df(\s|$)"),
    re.compile(r"^nl(\s|$)"),
    re.compile(r"^column(\s|$)"),
    re.compile(r"^comm(\s|$)"),
    re.compile(r"^md5sum(\s|$)"),
    re.compile(r"^sha256sum(\s|$)"),
    # `pnpm` and `npx` are already allowed in full; `npm run <script>` is the
    # same class of thing, and typecheck, lint and build all arrive by it.
    re.compile(r"^npm run(\s|$)"),
    # Shell scaffolding runs nothing on its own: the commands it wraps are
    # split into their own segments and judged there. A loop whose body is
    # `sudo rm -rf /` is still denied.
    re.compile(r"^for\s+\w+\s+in\b"),
    re.compile(r"^(?:do|done|then|else|fi|esac)$"),
    re.compile(r"^test\s"),
    re.compile(r"^git push(\s|$)"),
    # Read-only observability. A worker that operates a service and a cloud
    # project cannot see either of them: every `systemctl show`, `journalctl`
    # and `gcloud … list/describe` became an approval request and a chairman
    # review, for commands that change nothing. Only the query verbs are listed;
    # `systemctl start/stop/restart`, `gcloud … create/update/deploy/delete` and
    # `journalctl --vacuum*`/`--rotate` are not, and still need review.
    re.compile(
        r"^systemctl( --user)? (list-units|list-unit-files|list-timers|list-sockets"
        r"|status|show|show-environment|cat|is-active|is-enabled|is-failed)(\s|$)"
    ),
    re.compile(r"^journalctl(\s|$)(?!.*--(vacuum|rotate|flush|relinquish))"),
    re.compile(
        r"^gcloud\s+(?!.*\s(create|update|delete|deploy|add|remove|set|apply|import|replace)(\s|$))"
        r"[a-z0-9-]+(\s+[a-z0-9-]+)*\s+(list|describe|get-iam-policy|get-value|versions list)(\s|$)"
    ),
    # Rebasing is ordinary work here — every branch is expected to land on a
    # current `dev` — and it stays inside the repository. Deferring it turned a
    # routine step into a chairman review, which approved it every time.
    #
    # This does not widen what git can destroy. `reset --hard` is denied
    # elsewhere, and `push --force` is already allowed by the `^git push` entry
    # above, including to shared branches — a separate gap, not one this entry
    # opens.
    #
    # `-i` is allowed too. Without an editor configured it blocks rather than
    # damages anything, which is a worker-liveness matter, not a permission one.
    re.compile(r"^git rebase(\s|$)"),
    re.compile(r"^git -C .+ rebase(\s|$)"),
    # Published task branches catch up using normal merges (branch strategy
    # §11.4). classify_command still guards canonical-checkout head moves.
    re.compile(r"^git merge( --ff-only| --no-edit| --ff| --no-ff)* origin/dev$"),
    re.compile(r"^git merge --abort$"),
    re.compile(r"^git -C .+ (status|diff|show|log|remote -v|submodule status)(\s|$)"),
    re.compile(r"^gh issue comment(\s|$)"),
    re.compile(r"^gh pr create(\s|$)"),
    re.compile(r"^git remote -v$"),
    re.compile(r"^git -C .+ (add|commit|push|remote set-url|submodule|rm)"),
    re.compile(r"^git rm(\s|$)"),
    re.compile(r"^python3 tools/development-orchestrator/bin/ai_status\.py(\s|$)"),
    re.compile(r"^python3 -m unittest(\s|$)"),
    re.compile(r"^cd .+ && python3 -m unittest(\s|$)"),
    re.compile(r"^python3 -m unittest discover(\s|$)"),
    re.compile(r"^cd .+ && python3 -m unittest discover(\s|$)"),
    re.compile(r"^python3 -m pytest(\s|$)"),
    re.compile(r"^cd .+ && python3 -m pytest(\s|$)"),
    re.compile(r"^pytest(\s|$)"),
    re.compile(r"^cd .+ && pytest(\s|$)"),
    re.compile(r"^apt(?:-get)? install(?:\s+-\S+)*\s+python3-pytest(?=\s|$)"),
    re.compile(r"^npm test(\s|$)"),
    re.compile(r"^cd .+ && npm test(\s|$)"),
    re.compile(r"^npm run test(\s|$)"),
    re.compile(r"^cd .+ && npm run test(\s|$)"),
    re.compile(r"^cargo test(\s|$)"),
    re.compile(r"^cd .+ && cargo test(\s|$)"),
    re.compile(r"^go test(\s|$)"),
    re.compile(r"^cd .+ && go test(\s|$)"),
    re.compile(r"^python3 -m py_compile(\s|$)"),
    re.compile(r"^cd .+ && python3 -m py_compile(\s|$)"),
    re.compile(r"^python3 (?:[A-Za-z0-9_./-]+/)?smoke_test\.py(?:\s|$)"),
    re.compile(r"^python3 (?:[A-Za-z0-9_./-]*/)?smoke_test[A-Za-z0-9_./-]*\.py(?:\s|$)"),
    re.compile(r"^cd .+ && python3 smoke_test\.py(?:\s|$)"),
    re.compile(r"^cd .+ && python3 (?:[A-Za-z0-9_./-]*/)?smoke_test[A-Za-z0-9_./-]*\.py(?:\s|$)"),
    re.compile(r"^python3 tools/development-orchestrator/approval_queue\.py(\s|$)"),
    re.compile(r"^python3 tools/development-orchestrator/control_plane/runtime/supervisor_runtime\.py(\s|$)"),
    re.compile(r"^nohup python3 tools/development-orchestrator/control_plane/runtime/supervisor_runtime\.py"),
    re.compile(r"^nohup python3 -m http\.server"),
    re.compile(r"^fuser \d+"),
    re.compile(r"^lsof -i\s*:"),
    re.compile(r"^kill \d+"),
    re.compile(r"^pkill -f supervisor_runtime\.py"),
    re.compile(r"^pkill -f [\"']dashboard_server\.py[\"']"),
    re.compile(r"^python3 .+/tools/development-orchestrator/bin/dashboard_server\.py(\s|$)"),
    re.compile(r"^nohup python3 .+/tools/development-orchestrator/bin/dashboard_server\.py"),
    re.compile(r"^curl(?:\s+-[A-Za-z0-9-]+)*\s+http://127\.0\.0\.1:\d+"),
    re.compile(r"^curl(?:\s+-[A-Za-z0-9-]+)*\s+http://localhost:\d+"),
    # file operations
    re.compile(r"^cp(\s|$)"),
    re.compile(r"^mv(\s|$)"),
    re.compile(r"^mkdir(\s|$)"),
    re.compile(r"^touch(\s|$)"),
    # node / pnpm / npx development commands
    re.compile(r"^node(\s|$)"),
    re.compile(r"^pnpm(\s|$)"),
    re.compile(r"^npx(\s|$)"),
    re.compile(r"^tsc(\s|$)"),
    re.compile(r"^vitest(\s|$)"),
    re.compile(r"^jest(\s|$)"),
    re.compile(r"^cd .+ && pnpm(\s|$)"),
    re.compile(r"^cd .+ && npx(\s|$)"),
    re.compile(r"^cd .+ && node(\s|$)"),
    re.compile(r"^git (add|commit|checkout|fetch|pull|stash|clone|ls-remote)(\s|$)"),
    re.compile(r"^curl(\s|$)"),
    re.compile(r"^gh(\s|$)"),
    re.compile(r"^bash(\s|$)"),
    # general python3 — consistent with node/bash being broadly allowed
    re.compile(r"^python3(\s|$)"),
    # tmux — needed for supervisor / dashboard session management
    re.compile(r"^tmux(\s|$)"),
    re.compile(r"^TERM=\S+ tmux(\s|$)"),
    # multi-line for loops reading package.json — safe read-only pattern
    re.compile(r"^for app in .+; do\s*$", re.MULTILINE),
    re.compile(r"^for \w+ in .+; do"),
]
DEFER_BASH_PATTERNS = [
    re.compile(r"^git (add|commit|remote set-url|submodule)(\s|$)"),
    re.compile(r"^(curl|wget)(\s|$)"),  # kept for deferred approval by default; override by adding to SAFE above if needed
    re.compile(r"^(apt|apt-get)(\s|$)"),
    re.compile(r"^npm install(\s|$)"),
    re.compile(r"^pip install(\s|$)"),
    re.compile(r"^docker(\s|$)"),
]
DENY_BASH_PATTERNS = [
    re.compile(r"^git reset --hard"),
    re.compile(r"^git checkout --(\s|$)"),
    re.compile(r"^sudo(\s|$)"),
    re.compile(r"^rm -rf /\*?$"),
    re.compile(r"^chmod 777(\s|$)"),
]

# ScheduleWakeup only sets when this session resumes. BashOutput and
# TaskOutput read output of a command or task that was itself already judged.
SAFE_TOOLS = {"Read", "Grep", "Glob", "LS", "Task", "TodoRead", "TodoWrite", "ReadNotebook", "ToolSearch",
              "ExitPlanMode", "EnterPlanMode", "AskUserQuestion", "ExitWorktree", "EnterWorktree",
              "ScheduleWakeup", "BashOutput", "TaskOutput"}
# Monitor runs its `command` in a shell exactly as Bash does, so it is judged
# by the same rules rather than deferred by name.
SHELL_TOOLS = {"Bash", "Monitor"}
EDIT_TOOLS = {"Edit", "MultiEdit", "Write"}
NETWORK_TOOLS = {"WebFetch", "WebSearch"}
CLOUD_RELAY_TRIGGER_ACTIONS = {"create", "get", "list_runs", "get_run_log"}

SAFE_PYTHON_ONE_LINER_MARKERS = (
    "print(",
    "with open(",
)
SAFE_PYTHON_JSON_LOAD_MARKERS = (
    "json.load",
    "json.loads",
)
UNSAFE_PYTHON_ONE_LINER_MARKERS = (
    ".write(",
    "write_text(",
    "write_bytes(",
    "append(",
    "unlink(",
    "rmdir(",
    "mkdir(",
    "rename(",
    "replace(",
    "chmod(",
    "chown(",
    "subprocess",
    "os.system",
    "requests.",
    "urllib.",
    "socket.",
)

SAFE_PYTEST_VERIFY_PATTERNS = (
    re.compile(r"^python3 -m pytest(\s|$)"),
    re.compile(r"^pytest(\s|$)"),
    re.compile(r"^pip3? show pytest(\s|$)"),
)

SAFE_JS_TEST_PACKAGE_PATTERNS = (
    re.compile(r"^vitest(?:[@=<>!~].+)?$"),
    re.compile(r"^@vitest/[A-Za-z0-9._-]+(?:[@=<>!~].+)?$"),
    re.compile(r"^jest(?:[@=<>!~].+)?$"),
    re.compile(r"^@types/jest(?:[@=<>!~].+)?$"),
    re.compile(r"^ts-jest(?:[@=<>!~].+)?$"),
    re.compile(r"^jest-environment-jsdom(?:[@=<>!~].+)?$"),
    re.compile(r"^@testing-library/[A-Za-z0-9._-]+(?:[@=<>!~].+)?$"),
    re.compile(r"^@playwright/test(?:[@=<>!~].+)?$"),
    re.compile(r"^playwright(?:[@=<>!~].+)?$"),
    re.compile(r"^cypress(?:[@=<>!~].+)?$"),
    re.compile(r"^mocha(?:[@=<>!~].+)?$"),
    re.compile(r"^chai(?:[@=<>!~].+)?$"),
    re.compile(r"^ava(?:[@=<>!~].+)?$"),
    re.compile(r"^tap(?:[@=<>!~].+)?$"),
    re.compile(r"^nyc(?:[@=<>!~].+)?$"),
    re.compile(r"^supertest(?:[@=<>!~].+)?$"),
    re.compile(r"^jsdom(?:[@=<>!~].+)?$"),
)

SAFE_DIRECT_TEST_RUNNERS = {"vitest", "jest"}
PNPM_OPTION_TAKES_VALUE = {"--filter", "-F", "--dir", "-C"}
PNPM_STANDALONE_FLAGS = {"-r", "--recursive", "--stream", "--parallel", "--aggregate-output", "-w", "--workspace-root"}


def _normalize_shell_command(shell_command: str) -> str:
    lines = []
    for line in shell_command.replace("\r\n", "\n").split("\n"):
        if line.strip().startswith("#"):
            continue
        lines.append(line)
    command = "\n".join(lines).replace("\\\n", " ")
    command = _separate_lines(command)
    return command.strip()


# `<<`, an optional `-`, then the delimiter word. Quoting any part of the
# delimiter makes the body literal; a bare one lets the body expand.
_HEREDOC_START_RE = re.compile(r"<<(-?)[ \t]*('[^'\n]*'|\"[^\"\n]*\"|\\?[^\s;&|<>()'\"]+)")
# A line that ends in one of these continues on the next line.
_LINE_CONTINUATION_TAILS = ("|", "&&", "||")
# `${name@P}` expands its value as a prompt string, and a prompt string runs
# `$(...)`. The other `@` operators are inert but not worth telling apart.
_PARAMETER_TRANSFORM_RE = re.compile(r"\$\{[^}]*@")


def _separate_lines(command: str) -> str:
    """End a command at every newline the shell would end it at.

    Folding every newline into a space let a second line ride along as the
    arguments of the first: `ls` newline `sudo reboot` was read as `ls sudo
    reboot` and allowed. An unquoted newline now becomes `;`. Newlines inside
    quotes are text, such as a multi-line commit message, and still fold into
    a space; so does a newline after `|`, `&&` or `||`, where the command
    carries on.

    `$(...)` starts a fresh command context even inside double quotes, so it
    is scanned the same way, recursively: `git commit -m "$(cat <<'EOF' ...)"`
    is a command with a heredoc, not a long string.

    A heredoc body is data rather than commands and is dropped. With a bare
    delimiter the shell expands `$(...)` and backticks in it, so such a body
    leaves a backtick behind instead, which every splitter here refuses.
    """
    text, _, _ = _scan_lines(command, 0, nested=False)
    return text


def _scan_lines(command: str, index: int, *, nested: bool) -> tuple[str, int, bool]:
    """Scan from `index`; when nested, stop after the `)` closing a `$(`.

    Returns the rewritten text, the index after it, and whether a nested scan
    found its `)`. An unclosed one is left unclosed, so that later checks see
    an unbalanced substitution rather than one this scan invented.
    """
    out: list[str] = []
    quote: str | None = None
    heredocs: list[tuple[str, bool, bool]] = []
    depth = 0
    length = len(command)
    while index < length:
        char = command[index]
        if quote == "'":
            out.append(" " if char == "\n" else char)
            if char == "'":
                quote = None
            index += 1
            continue
        if char == "\\" and index + 1 < length:
            out.append(command[index : index + 2])
            index += 2
            continue
        if command.startswith("$(", index):
            inner, index, closed = _scan_lines(command, index + 2, nested=True)
            out.append("$(" + inner + (")" if closed else ""))
            continue
        if quote == '"':
            if char == '"':
                quote = None
            out.append(" " if char == "\n" else char)
            index += 1
            continue
        if char in ("'", '"'):
            quote = char
            out.append(char)
            index += 1
            continue
        if char == "#" and (index == 0 or command[index - 1] in " \t;&|()\n"):
            # A comment runs to the end of the line. An apostrophe in it is
            # not a quote, or `# it's` would swallow the next line as text.
            newline = command.find("\n", index)
            index = length if newline < 0 else newline
            continue
        if nested and char == "(":
            depth += 1
        elif nested and char == ")":
            if depth == 0:
                return "".join(out), index + 1, True
            depth -= 1
        if command.startswith("<<", index) and not command.startswith("<<<", index):
            match = _HEREDOC_START_RE.match(command, index)
            if match:
                word = match.group(2)
                literal = any(mark in word for mark in ("'", '"', "\\"))
                delimiter = word.replace("\\", "").strip("'\"")
                heredocs.append((delimiter, literal, match.group(1) == "-"))
                out.append(command[index : match.end()])
                index = match.end()
                continue
        if char != "\n":
            out.append(char)
            index += 1
            continue
        index += 1
        # After a heredoc body too: `cat <<EOF | bash` pipes into the line
        # that follows the body.
        tail = "".join(out).rstrip()
        out.append(" " if tail.endswith(_LINE_CONTINUATION_TAILS) else " ; ")
        while index < length and command[index] in " \t":
            index += 1
        for delimiter, literal, strip_tabs in heredocs:
            body: list[str] = []
            closed = False
            while index < length:
                newline = command.find("\n", index)
                end = length if newline < 0 else newline
                line = command[index:end]
                index = end + 1
                if (line.lstrip("\t") if strip_tabs else line) == delimiter:
                    closed = True
                    break
                body.append(line)
            text = "\n".join(body)
            if not closed or (
                not literal
                and ("$(" in text or "`" in text or _PARAMETER_TRANSFORM_RE.search(text))
            ):
                out.append(" ` ")
        heredocs = []
    return "".join(out), index, not nested


def _matches_workspace_script(path_token: str, relative_path: str) -> bool:
    candidate = Path(path_token)
    root = workspace_root()
    expected = root / relative_path
    try:
        resolved = candidate.resolve(strict=False) if candidate.is_absolute() else (root / candidate).resolve(strict=False)
    except OSError:
        return False
    return resolved == expected.resolve(strict=False)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Deterministic permission broker for Claude hooks and local approval broker flows.")
    subparsers = parser.add_subparsers(dest="command", required=True)

    classify = subparsers.add_parser("classify", help="Classify a shell command as allow/defer/deny.")
    classify.add_argument("shell_command")

    evaluate = subparsers.add_parser("evaluate", help="Evaluate a Claude tool request.")
    evaluate.add_argument("tool_name")
    evaluate.add_argument("tool_input_json")

    hook = subparsers.add_parser("hook", help="Handle a Claude hook event.")
    hook.add_argument("event_name")

    log_hook = subparsers.add_parser("log-hook", help="Backward-compatible logging-only hook entrypoint.")
    log_hook.add_argument("event_name")

    remember = subparsers.add_parser("remember", help="Persist a suggested allow/deny rule into .claude/settings.local.json.")
    remember.add_argument("decision", choices=["allow", "deny", "ask"])
    remember.add_argument("rule")

    subparsers.add_parser("print-policy", help="Print the deterministic Claude permission policy as JSON.")
    return parser.parse_args()


def hook_payload() -> dict[str, Any]:
    raw = sys.stdin.read().strip()
    if not raw:
        return {}
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return {"raw": raw}


# `&&`, `||`, `;`, `|` and a trailing `&` all start a new command. Splitting on
# them is what keeps an unreviewed tail from riding along behind a safe prefix:
# SAFE_BASH_PATTERNS are anchored with ^ but not $ and are applied with
# .search(), and `rm`/`bash`/`curl` are themselves in the safe set.
_REDIRECT_TARGET_RE = re.compile(r"(?<![0-9<>])>{1,2}\s*(?!&\s*[0-9])([^\s;|&]+)")


def _writes_outside_workspace(segment: str) -> bool:
    """True when the segment redirects into a path we would not let it edit.

    Writing under the workspace or /tmp is ordinary; writing to a home dotfile
    or a system path is not, and used to pass because only the leading token
    was ever inspected.
    """
    for target in _REDIRECT_TARGET_RE.findall(segment):
        cleaned = target.strip("\"'")
        if not cleaned or cleaned == "/dev/null":
            continue
        candidate = Path(cleaned).expanduser()
        try:
            resolved = candidate.resolve(strict=False) if candidate.is_absolute() else (workspace_root() / candidate).resolve(strict=False)
        except OSError:
            return True
        if resolved.is_relative_to(Path("/tmp")):
            continue
        if _paths_within_workspace([resolved]):
            continue
        return True
    return False


def _split_shell_segments(
    shell_command: str, *, opaque_substitution: bool = False
) -> list[str] | None:
    """Split a command on shell separators, honouring quotes.

    Returns None when the command contains a construct whose real behaviour is
    not visible to static inspection, so the caller must not treat it as safe.

    `opaque_substitution` keeps `$(...)` in the segment text instead of
    refusing the whole command. Callers that use it must inspect the
    substitution bodies themselves — see `substitution_bodies`.
    """
    command = _normalize_shell_command(shell_command)
    if not command:
        return []

    segments: list[str] = []
    buffer: list[str] = []
    quote: str | None = None
    index = 0
    length = len(command)

    while index < length:
        char = command[index]
        if quote:
            buffer.append(char)
            if char == "\\" and quote == '"' and index + 1 < length:
                buffer.append(command[index + 1])
                index += 2
                continue
            if char == quote:
                quote = None
            index += 1
            continue
        if char in ("'", '"'):
            quote = char
            buffer.append(char)
            index += 1
            continue
        if char == "\\" and index + 1 < length:
            buffer.append(char)
            buffer.append(command[index + 1])
            index += 2
            continue
        if char == "`":
            return None
        if char == "$" and command[index + 1 : index + 2] == "(":
            if not opaque_substitution:
                return None
            end = _matching_paren(command, index + 1)
            if end is None:
                return None
            buffer.append(command[index:end + 1])
            index = end + 1
            continue
        if char in ("<", ">") and command[index + 1 : index + 2] == "(":
            return None
        if command[index : index + 2] in ("&&", "||"):
            segments.append("".join(buffer))
            buffer = []
            index += 2
            continue
        if char in (";", "|", "\n"):
            segments.append("".join(buffer))
            buffer = []
            index += 1
            continue
        if char == "&":
            # `2>&1` duplicates a descriptor; a bare `&` backgrounds the command.
            previous = "".join(buffer).rstrip()
            if previous.endswith(">"):
                buffer.append(char)
                index += 1
                continue
            segments.append("".join(buffer))
            buffer = []
            index += 1
            continue
        buffer.append(char)
        index += 1

    if quote:
        return None
    segments.append("".join(buffer))
    return [segment.strip() for segment in segments if segment.strip()]


def _segment_is_safe(segment: str, *, _depth: int = 0) -> bool:
    """A single separator-free command that needs no human review."""
    if _writes_outside_workspace(segment):
        return False
    if _cd_target_is_within_workspace(segment):
        return True
    if _is_shell_scaffolding(segment):
        return True
    # The stripped form only: a prefix must not carry an unrecognised command
    # past a pattern that would not have matched it.
    inner = _inline_shell_program(segment)
    if inner is not None:
        return classify_command(inner, _depth=_depth + 1) == "allow" if _depth < 2 else False
    if _reads_outside_workspace(segment):
        return False
    candidate = _strip_invocation_prefixes(segment)
    return any(pattern.search(candidate) for pattern in SAFE_BASH_PATTERNS)


def _cd_target_is_within_workspace(segment: str) -> bool:
    try:
        tokens = shlex.split(segment)
    except ValueError:
        return False
    if len(tokens) != 2 or tokens[0] != "cd":
        return False
    return _paths_within_workspace([Path(tokens[1])])


# An interpreter reading its program from a pipe is exactly as opaque as
# `$(...)`, which this module already refuses: nothing on the command line says
# what will actually run. `curl https://x | bash` splits into two segments that
# are each individually safe — a fetch and a shell — and was allowed on that
# basis, which is the standard way to run somebody else's code on this machine.
_STDIN_PROGRAM_INTERPRETERS = frozenset(
    {
        "bash",
        "sh",
        "zsh",
        "dash",
        "ksh",
        "fish",
        "python",
        "python2",
        "python3",
        "node",
        "perl",
        "ruby",
        "php",
        "Rscript",
    }
)

# Flags that move the program out of stdin and onto the command line, where it
# is visible to inspection like any other argument.
_INTERPRETER_INLINE_PROGRAM_FLAGS = frozenset({"-c", "-e", "-m"})


def _reads_its_program_from_stdin(segment: str) -> bool:
    """True when this segment is an interpreter whose program arrives on stdin.

    Stripped before tokenising, because this guard decides that something is
    dangerous: `curl … | timeout 5 bash` must be read as a pipe into `bash`,
    not as a pipe into `timeout`. Without this the safety checks downstream
    would see the stripped form, match it, and grant an outright allow.
    """
    try:
        tokens = shlex.split(_strip_invocation_prefixes(segment))
    except ValueError:
        return True
    if not tokens:
        return False
    if Path(tokens[0]).name not in _STDIN_PROGRAM_INTERPRETERS:
        return False
    for token in tokens[1:]:
        if token in _INTERPRETER_INLINE_PROGRAM_FLAGS:
            return False
        if token == "-":
            return True
        if token.startswith("-"):
            # `-s`, `-u`, `-x` and friends leave stdin as the program source.
            continue
        # A script path: the program is a file, not whatever the pipe carries.
        return False
    return True


def _pipes_program_into_interpreter(shell_command: str) -> bool:
    """True when any stage of a pipeline feeds a program into an interpreter."""
    command = _normalize_shell_command(shell_command)
    stages: list[str] = []
    buffer: list[str] = []
    quote: str | None = None
    index = 0
    length = len(command)
    while index < length:
        char = command[index]
        if quote:
            if char == "\\" and quote == '"' and index + 1 < length:
                buffer.append(command[index : index + 2])
                index += 2
                continue
            if char == quote:
                quote = None
            buffer.append(char)
            index += 1
            continue
        if char in ("'", '"'):
            quote = char
            buffer.append(char)
            index += 1
            continue
        if char == "\\" and index + 1 < length:
            buffer.append(command[index : index + 2])
            index += 2
            continue
        if command[index : index + 2] == "||":
            # A fallback, not a pipe: it ends the pipeline without feeding it.
            stages.append("".join(buffer))
            buffer = []
            stages.append("")
            index += 2
            continue
        if char == "|":
            stages.append("".join(buffer))
            buffer = []
            index += 1
            continue
        if char in (";", "&", "\n") or command[index : index + 2] == "&&":
            stages.append("".join(buffer))
            buffer = []
            stages.append("")
            index += 2 if command[index : index + 2] == "&&" else 1
            continue
        buffer.append(char)
        index += 1
    stages.append("".join(buffer))

    # Only a stage that something was piped *into* can read a program from the
    # pipe. An empty marker resets that, so `bash` after `;` is not a sink.
    for position, stage in enumerate(stages):
        if position == 0 or not stages[position - 1].strip():
            continue
        if _reads_its_program_from_stdin(stage.strip()):
            return True
    return False


def _matching_paren(command: str, open_index: int) -> int | None:
    """Index of the `)` closing the `(` at open_index, or None when unbalanced."""
    depth = 0
    index = open_index
    quote: str | None = None
    while index < len(command):
        char = command[index]
        if quote:
            if char == "\\" and quote == '"' and index + 1 < len(command):
                index += 2
                continue
            if char == quote:
                quote = None
            index += 1
            continue
        if char in ("'", '"'):
            quote = char
        elif char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                return index
        index += 1
    return None


def substitution_bodies(shell_command: str) -> list[str] | None:
    """The commands inside `$(...)`, or None when they cannot be delimited."""
    command = _normalize_shell_command(shell_command)
    bodies: list[str] = []
    index = 0
    quote: str | None = None
    while index < len(command):
        char = command[index]
        if quote:
            if char == "\\" and quote == '"' and index + 1 < len(command):
                index += 2
                continue
            if char == quote:
                quote = None
            index += 1
            continue
        if char in ("'", '"'):
            quote = char
            index += 1
            continue
        if char == "$" and command[index + 1 : index + 2] == "(":
            end = _matching_paren(command, index + 1)
            if end is None:
                return None
            bodies.append(command[index + 2 : end])
            index = end + 1
            continue
        index += 1
    return bodies


# Stands in for a judged `$(...)` once its body has passed.
_SUBSTITUTION_PLACEHOLDER = "__orch_substituted__"
_ASSIGNMENT_WORD_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)=")
_SUBSTITUTED_ASSIGNMENT_PREFIX_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)=(\"?)$")
# Names that change what the shell itself, or a program started after it,
# does: search paths, preloads, hooks, pagers, editors, credentials, locale.
_SENSITIVE_VARIABLE_RE = re.compile(
    r"^(?:PATH|IFS|PS\d|PROMPT_COMMAND|ENV|BASH\w*|SHELLOPTS|CDPATH|GLOBIGNORE|HOME|SHELL"
    r"|TMPDIR|HIST\w*|MAIL\w*|OPT\w*|LD_\w*|DYLD_\w*|GIT_\w*|GH_\w*|GITHUB_\w*|PYTHON\w*"
    r"|NODE_\w*|NPM_\w*|PERL\w*|RUBY\w*|JAVA_\w*|_JAVA_\w*|\w*PAGER|EDITOR|VISUAL|BROWSER"
    r"|LESS\w*|SSH_\w*|ORCH_\w*|AI_STATUS\w*|CLAUDE\w*|ANTHROPIC\w*|CODEX\w*|OPENAI\w*"
    r"|GOOGLE\w*|CLOUDSDK\w*|GCLOUD\w*|XDG_\w*|LANG|LC_\w*|TERM\w*|TZ)$"
)


def _assignment_name_is_inert(name: str) -> bool:
    """True when assigning `name` cannot change what any command runs.

    A plain assignment sets a shell variable; it reaches a program only when
    the name is already exported, and the shell itself reacts only to its own
    names. So: not in the environment, and not one of the names above.
    """
    lowered = name.lower()
    if lowered.endswith("_proxy") or lowered.startswith("npm_config_"):
        return False
    return name not in os.environ and not _SENSITIVE_VARIABLE_RE.match(name)


# Words that leave the next word in command position.
_COMMAND_POSITION_KEYWORDS = frozenset({"do", "then", "else", "elif", "while", "until", "if", "!", "{"})
# Flags whose value git and gh treat as message text. `git commit -m
# "$(cat <<'EOF' ...)"` is how a multi-line message is written.
_MESSAGE_VALUE_FLAGS = frozenset({"-m", "--message", "--body", "--title", "--notes", "--subject"})
_MESSAGE_VALUE_PROGRAMS = frozenset({"git", "gh"})
_MESSAGE_VALUE_PREFIX_RE = re.compile(r"^(?:--message|--body|--title|--notes|--subject)=\"")
# Integers the shell keeps itself. Any other name in `$((...))` is evaluated
# as an expression in turn, and a value such as `a[$(cmd)]` runs `cmd`.
_SHELL_INTEGERS = ("SECONDS", "EPOCHSECONDS", "RANDOM", "LINENO")
_INERT_ARITHMETIC_RE = re.compile(r"^[0-9\s+\-*/%<>=!&|^~?:(),]*$")
_INTEGER_LITERAL_RE = re.compile(r"^-?[0-9]+$")
_FOR_VARIABLE_RE = re.compile(r"(?:^|[\s;&|(])for\s+([A-Za-z_]\w*)")
_FOR_INTEGER_LIST_RE = re.compile(r"(?:^|[\s;&|(])for\s+([A-Za-z_]\w*)\s+in\s+([^;&|]*?)\s*;")
_ASSIGNMENT_ANYWHERE_RE = re.compile(r"(?:^|[\s;&|(])([A-Za-z_]\w*)(\+?)=(\S*)")
_OTHER_ASSIGNER_RE = re.compile(
    r"\b(?:printf\s+-v|read|mapfile|readarray|declare|typeset|local|export|let|getopts|select)"
    r"(?:\s+-\S+)*\s+([A-Za-z_]\w*)"
)
_DEFAULT_ASSIGNMENT_RE = re.compile(r"\$\{([A-Za-z_]\w*):?=")


def _integer_only_names(command: str) -> set[str]:
    """Names this command only ever sets to integers, such as a `for` over numbers.

    Any other way of setting a name -- from command output, `printf -v`,
    `read`, `${x:=...}`, a non-numeric value -- marks it untrusted, and that
    wins over every integer assignment of the same name.
    """
    verdict: dict[str, bool] = {}

    def mark(name: str, ok: bool) -> None:
        verdict[name] = verdict.get(name, True) and ok

    integer_loops = {match.start(1): match for match in _FOR_INTEGER_LIST_RE.finditer(command)}
    for match in _FOR_VARIABLE_RE.finditer(command):
        loop = integer_loops.get(match.start(1))
        words = loop.group(2).split() if loop else []
        mark(match.group(1), bool(words) and all(_INTEGER_LITERAL_RE.match(word) for word in words))
    for match in _ASSIGNMENT_ANYWHERE_RE.finditer(command):
        value = match.group(3)
        mark(
            match.group(1),
            not match.group(2) and bool(_INTEGER_LITERAL_RE.match(value) or value.startswith("$((")),
        )
    for pattern in (_OTHER_ASSIGNER_RE, _DEFAULT_ASSIGNMENT_RE):
        for match in pattern.finditer(command):
            mark(match.group(1), False)
    return {name for name, ok in verdict.items() if ok and name not in os.environ}


def _arithmetic_is_inert(body: str, integer_names: set[str]) -> bool:
    names = "|".join(re.escape(name) for name in (*_SHELL_INTEGERS, *sorted(integer_names)))
    reduced = re.sub(rf"\$?\{{?\b(?:{names})\b\}}?", "0", body)
    return bool(_INERT_ARITHMETIC_RE.match(reduced))


def _reveal_substitutions(command: str, *, _depth: int) -> tuple[str | None, str]:
    """Judge each `$(...)` and `$((...))`, and return the line without them.

    A substitution is read the way `$VAR` already is, and no further. Its body
    must classify as allow on its own, and its output may land only where it
    cannot become a program or an option:

    - the whole value of an assignment to an inert name: `out=$(gh pr checks 12)`;
    - any argument of `echo`, or of `printf` without `-v`, which only print;
    - quoted message text for git or gh: `git commit -m "$(cat <<'EOF' ...)"`.

    Anywhere else -- the program itself, an argument such as `--output=` --
    stays a reviewer's call. Double quotes do not hide one: `echo "$(touch
    ~/x)"` runs `touch` all the same, and is judged by its body.

    Returns (text, verdict). text is None when a substitution cannot be
    judged, and verdict then says whether that is a deny or a defer.
    """
    out: list[str] = []
    quote: str | None = None
    word_start = 0
    command_position = True
    program: str | None = None
    words: list[str] = []
    integer_names = _integer_only_names(command)
    index = 0
    length = len(command)

    def close_word(end: int) -> None:
        nonlocal command_position, program
        word = command[word_start:end]
        if not word:
            return
        if command_position:
            if word in _COMMAND_POSITION_KEYWORDS or _ASSIGNMENT_WORD_RE.match(word):
                return
            command_position = False
            program = Path(word.strip("'\"")).name
            words.clear()
            return
        words.append(word)

    def substitution_may_land_here(prefix: str) -> bool:
        if command_position:
            match = _SUBSTITUTED_ASSIGNMENT_PREFIX_RE.match(prefix)
            return bool(
                match
                and _assignment_name_is_inert(match.group(1))
                and (match.group(2) == '"') == (quote == '"')
            )
        if program in ("echo", "[", "test") or (program == "printf" and "-v" not in words):
            return True
        if program in _MESSAGE_VALUE_PROGRAMS and quote == '"':
            if prefix.startswith('"') and words and words[-1] in _MESSAGE_VALUE_FLAGS:
                return True
            return bool(_MESSAGE_VALUE_PREFIX_RE.match(prefix))
        return False

    while index < length:
        char = command[index]
        if quote == "'":
            out.append(char)
            if char == "'":
                quote = None
            index += 1
            continue
        if char == "\\" and index + 1 < length:
            out.append(command[index : index + 2])
            index += 2
            continue
        if char == "`":
            return None, "defer"
        if command.startswith("${", index):
            close = command.find("}", index)
            if close < 0 or "@" in command[index:close]:
                return None, "defer"
        if command.startswith("$((", index):
            end = _matching_paren(command, index + 1)
            if (
                end is None
                or command[end - 1] != ")"
                or not _arithmetic_is_inert(command[index + 3 : end - 1], integer_names)
            ):
                return None, "defer"
            out.append("0")
            index = end + 1
            continue
        if command.startswith("$(", index):
            end = _matching_paren(command, index + 1)
            if end is None or _depth >= 2 or not substitution_may_land_here(command[word_start:index]):
                return None, "defer"
            body = command[index + 2 : end]
            verdict = classify_command(body, _depth=_depth + 1)
            if verdict != "allow":
                return None, verdict
            body_segments = _split_shell_segments(body, opaque_substitution=True) or [body]
            if any(_is_outward_action(segment) for segment in body_segments):
                return None, "defer"
            out.append(_SUBSTITUTION_PLACEHOLDER)
            index = end + 1
            continue
        if char == "'" and quote is None:
            quote = "'"
        elif char == '"':
            quote = None if quote == '"' else '"'
        elif quote is None and (char.isspace() or char in ";&|()<>"):
            close_word(index)
            word_start = index + 1
            if char in ";&|(\n":
                command_position = True
                program = None
                words.clear()
        out.append(char)
        index += 1
    if quote:
        return None, "defer"
    return "".join(out), "allow"


# gh subcommands that only read. Everything else -- merge, close, rerun,
# `workflow run`, `variable set`, an `api` call with a method or fields -- acts
# on GitHub.
_GH_READ_VERBS = {
    "pr": {"view", "checks", "list", "diff", "status", "checkout"},
    "run": {"view", "list", "watch", "download"},
    "workflow": {"view", "list"},
    "repo": {"view", "list", "clone"},
    "issue": {"view", "list", "status"},
    "release": {"view", "list", "download"},
    "variable": {"list", "get"},
    "secret": {"list"},
    "auth": {"status", "token"},
    "label": {"list"},
    "cache": {"list"},
    "ruleset": {"list", "view", "check"},
    "gist": {"list", "view"},
    "extension": {"list"},
    "config": {"get", "list"},
    "search": None,
    "status": None,
    "browse": None,
    "version": None,
    "help": None,
    "completion": None,
}
# Carry their text in `--body`/`--title`/`-m`; the old broker let these through
# with a `"$(cat <<'EOF' ...)"` body, and they stay as they were.
_GH_MESSAGE_VERBS = {("pr", "create"), ("pr", "comment"), ("pr", "edit"), ("pr", "review"),
                     ("issue", "create"), ("issue", "comment"), ("issue", "edit")}
_GH_API_WRITE_FLAGS = ("-f", "-F", "--field", "--raw-field", "--input")
_CURL_WRITE_FLAGS = ("-d", "--data", "-F", "--form", "-T", "--upload-file", "--json")
_OUTWARD_PROGRAMS = frozenset({"gh", "curl"})
# Programs that run a command given in their own arguments. `xargs gh pr merge`
# merges as surely as `gh pr merge` does.
_COMMAND_RUNNERS = frozenset({
    "xargs", "parallel", "find", "nohup", "command", "exec", "builtin", "nice",
    "ionice", "time", "watch", "sudo", "doas", "stdbuf", "setsid", "flock",
    "env", "timeout", "unbuffer", "chronic", "retry",
})
_GRAPHQL_MUTATION_RE = re.compile(r"\bmutation\b", re.IGNORECASE)


def _is_outward_action(segment: str) -> bool:
    """True when the segment changes something on GitHub or a remote server.

    A merge, a workflow dispatch, a rerun, closing a PR or writing to the
    GitHub API acts outside this checkout with the repository's credentials,
    and cannot be taken back by resetting a worktree. On 2026-12-11 the user
    decided these always go to review, however the line is written. Creating,
    editing and commenting on a PR or issue stay allowed: that is how a worker
    reports its work, and the broker allowed it before this rule.
    """
    try:
        tokens = shlex.split(_strip_invocation_prefixes(segment))
    except ValueError:
        return True
    if not tokens:
        return False
    tokens[0] = tokens[0].lstrip("(")
    if Path(tokens[0]).name in _COMMAND_RUNNERS:
        # The runner's own options come first; the program it runs is the
        # first token that names one of ours.
        return any(
            _invokes_outward_action(tokens[index:])
            for index, token in enumerate(tokens[1:], start=1)
            if Path(token).name in _OUTWARD_PROGRAMS
        )
    return _invokes_outward_action(tokens)


def _option_value(tokens: list[str], names: tuple[str, ...]) -> str | None:
    """The last value given to an option, in any of `-X V`, `-XV`, `--long=V`."""
    value = None
    for index, token in enumerate(tokens):
        for name in names:
            if token == name and index + 1 < len(tokens):
                value = tokens[index + 1]
            elif name.startswith("--") and token.startswith(name + "="):
                value = token[len(name) + 1 :]
            elif not name.startswith("--") and token.startswith(name) and len(token) > len(name):
                value = token[len(name) :]
    return value


def _invokes_outward_action(tokens: list[str]) -> bool:
    program = Path(tokens[0]).name
    if program == "gh":
        if len(tokens) < 2:
            return False
        group = tokens[1]
        verb = tokens[2] if len(tokens) > 2 else ""
        if group in ("--version", "--help", "-h"):
            return False
        if group == "api":
            method = _option_value(tokens, ("-X", "--method"))
            if any(token == "--input" or token.startswith("--input=") for token in tokens):
                return True
            if verb == "graphql" and (method is None or method.upper() == "POST"):
                # A GraphQL query goes out as a POST field but only reads. A
                # mutation may write, and so may a query read from a file
                # (`-F query=@file`) that nobody here has seen.
                return any(_GRAPHQL_MUTATION_RE.search(token) or "=@" in token for token in tokens)
            if method is not None:
                # With an explicit GET, gh sends fields as query parameters.
                return method.upper() != "GET"
            # Without one, any field turns the call into a POST.
            return any(
                token in _GH_API_WRITE_FLAGS
                or token.startswith(("--field=", "--raw-field="))
                or re.match(r"^-[fF].", token)
                for token in tokens
            )
        if (group, verb) in _GH_MESSAGE_VERBS:
            return False
        if group in _GH_READ_VERBS:
            verbs = _GH_READ_VERBS[group]
            return verbs is not None and verb not in verbs
        return True
    if program == "curl":
        method = _option_value(tokens, ("-X", "--request"))
        if method is not None and method.upper() not in ("GET", "HEAD"):
            return True
        # `-G` sends `-d`/`--data*` as the query string of a GET.
        as_query = any(token in ("-G", "--get") for token in tokens)
        for token in tokens:
            if as_query and (token in ("-d", "--data") or token.startswith("--data")):
                continue
            if token in _CURL_WRITE_FLAGS or token.startswith(("--data", "--form", "--json", "--upload-file")):
                return True
    return False


_SCAFFOLDING_PATTERNS = (
    re.compile(r"^(?:do|done|then|else|fi|esac|\{|\})$"),
    re.compile(r"^(?:true|false|:)$"),
    re.compile(r"^(?:break|continue)(?:\s+[0-9]+)?$"),
    # The `[` builtin compares strings and numbers; it runs nothing. `<` and
    # `>` are left out because unescaped they redirect.
    re.compile(r"^\[\s[^<>]*\s\]$"),
)


def _is_shell_scaffolding(segment: str) -> bool:
    """Control flow and plain assignments, which run no program of their own.

    Read off the segment with only control keywords removed. Stripping an
    environment prefix as well would let `PATH=/x true` pass as `true`. An
    assigned path is held to the same read boundary as a path operand, or
    `F=/etc/shadow; cat "$F"` would read around it.
    """
    text = segment.strip()
    while True:
        match = _CONTROL_KEYWORD_PREFIX_RE.match(text)
        if not match:
            break
        text = text[match.end() :].lstrip()
    if any(pattern.match(text) for pattern in _SCAFFOLDING_PATTERNS):
        return True
    if not text or "<" in text or ">" in text:
        return False
    try:
        assignments = shlex.split(text)
    except ValueError:
        return False
    for word in assignments:
        match = _ASSIGNMENT_WORD_RE.match(word)
        if not match or not _assignment_name_is_inert(match.group(1)):
            return False
        value = word[match.end() :]
        if value.startswith(("/", "~")) and _reads_outside_workspace(f": {shlex.quote(value)}"):
            return False
    return bool(assignments)


def command_hard_boundary_reason(shell_command: str) -> str | None:
    """Why no reviewer may wave this command through, or None if it is theirs to judge.

    `classify_command` answers "can this run with nobody looking". This answers
    the narrower question an approval gate needs: is this beyond what a reviewer
    is allowed to permit at all.

    The gap between them matters. A command the classifier does not recognise is
    `defer` — meaning "I cannot tell, ask someone" — and that is precisely the
    case a reviewer exists to decide. Treating `defer` as forbidden makes the
    reviewer able to approve only what would already have run unreviewed, so an
    unrecognised-but-harmless command deadlocks instead of being waved through.

    `$(...)` is judged the same way as `$VAR`. Neither value exists until the
    command runs, so neither is something a static check can rule on: `git -C
    "$WT" status` is already permitted here, and refusing `WT=$(pwd)` alongside
    it drew the line by syntax rather than by risk. What stays refusable is what
    is statically visible — a denied pattern or a write outside the workspace —
    and that is checked inside substitution bodies too, since `^`-anchored
    patterns would otherwise skip over them.
    """
    normalized = _normalize_shell_command(shell_command)
    if not normalized:
        return "the command is empty"
    bodies = substitution_bodies(normalized)
    if bodies is None:
        return "an unbalanced command substitution cannot be read"
    segments = _split_shell_segments(normalized, opaque_substitution=True)
    if segments is None:
        return "a backtick or process substitution hides what would actually run"
    for segment in [*segments, *bodies]:
        # Same forms as classify_command. This surface gates the supervisor's
        # own approvals, so a spelling that slips past here is auto-approved.
        for form in _segment_forms(segment):
            for pattern in DENY_BASH_PATTERNS:
                if pattern.search(form):
                    return f"a denied pattern matches: {segment[:100]}"
        if _writes_outside_workspace(segment):
            return f"it writes outside the workspace: {segment[:100]}"
    return None


# Branches other people's work is built on. `dev` and `main` are additionally
# protected on the remote (`allow_force_pushes: false`), so a force push there
# is already refused by the server; `publish/*` and `release/*` are not, and a
# publish snapshot is exactly what `deploy-dev.yml` deploys.
_SHARED_BRANCH_NAMES = frozenset({"dev", "main", "master", "design"})
_SHARED_BRANCH_PREFIXES = ("publish/", "release/")
_FORCE_PUSH_FLAGS = ("--force", "-f", "--force-with-lease")


def _push_destination_branch(tokens: list[str]) -> str | None:
    """The branch a `git push` writes to, or None when it cannot be read."""
    positional = [
        token
        for token in tokens[2:]
        if not token.startswith("-")
    ]
    if len(positional) < 2:
        # No refspec: git pushes the current branch, which is not visible here.
        return None
    refspec = positional[1]
    destination = refspec.rsplit(":", 1)[-1]
    for prefix in ("refs/heads/", "refs/remotes/origin/"):
        if destination.startswith(prefix):
            destination = destination[len(prefix) :]
    return destination or None


def _force_pushes_a_shared_branch(shell_command: str) -> bool:
    """True when this rewrites history on a branch other people build on."""
    for segment in _split_shell_segments(shell_command, opaque_substitution=True) or []:
        try:
            # Stripped for the same reason as the pipe-sink guard: a prefix
            # must not hide a forced push onto a shared branch.
            tokens = shlex.split(_strip_invocation_prefixes(segment))
        except ValueError:
            continue
        if len(tokens) < 2 or tokens[0] != "git" or tokens[1] != "push":
            continue
        forced = any(
            token == flag or token.startswith(f"{flag}=")
            for token in tokens
            for flag in _FORCE_PUSH_FLAGS
        )
        if not forced:
            continue
        destination = _push_destination_branch(tokens)
        if destination is None:
            # Cannot tell which branch this lands on, and a forced push is not
            # something to guess about.
            return True
        if destination in _SHARED_BRANCH_NAMES or destination.startswith(
            _SHARED_BRANCH_PREFIXES
        ):
            return True
    return False


_ENV_ASSIGNMENT_PREFIX_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=(?:\"[^\"]*\"|'[^']*'|[^\s]*)\s+")
_TIMEOUT_PREFIX_RE = re.compile(r"^timeout\s+(?:-[A-Za-z-]+\s+|--[A-Za-z-]+(?:=\S+)?\s+)*[0-9]+[smhd]?\s+")
_CONTROL_KEYWORD_PREFIX_RE = re.compile(r"^(?:do|then|else|elif|while|until|if|!|\{)\s+")
_INVOCATION_PREFIX_RES = (
    _ENV_ASSIGNMENT_PREFIX_RE,
    _TIMEOUT_PREFIX_RE,
    _CONTROL_KEYWORD_PREFIX_RE,
)


def _strip_invocation_prefixes(segment: str) -> str:
    """`segment` with leading env assignments, `timeout <dur>` and keywords removed.

    Every check in this broker reads the first token of a segment to decide
    what it is looking at, so a prefix in front of that token hid the command
    from all of them at once.
    """
    stripped = segment.strip()
    while True:
        for pattern in _INVOCATION_PREFIX_RES:
            match = pattern.match(stripped)
            if match:
                stripped = stripped[match.end():].lstrip()
                break
        else:
            return stripped


_SHELL_INTERPRETERS = frozenset({"bash", "sh", "zsh", "dash", "ksh", "fish"})


def _inline_shell_program(segment: str) -> str | None:
    """The shell program a `-c` hands to a shell interpreter, if any.

    `-c` puts the program somewhere inspectable, which is why a pipe feeding a
    `-c` invocation stays allowed -- the pipe then carries data, not a program.
    But inspectable only helps if something inspects it: `bash -c "curl x | sh"`
    matched the broad bash pattern and was allowed outright, so the inner pipe-into-shell
    never met the guard that exists to catch exactly that. The text is visible,
    so read it.
    """
    try:
        tokens = shlex.split(_strip_invocation_prefixes(segment))
    except ValueError:
        return None
    if not tokens or Path(tokens[0]).name not in _SHELL_INTERPRETERS:
        return None
    for index, token in enumerate(tokens[1:], start=1):
        if token == "-c" and index + 1 < len(tokens):
            return tokens[index + 1]
    return None


def _reads_outside_workspace(segment: str) -> bool:
    """True when a path operand names something outside the boundary.

    `_writes_outside_workspace` keeps a redirection inside the workspace or
    /tmp, but nothing asked the same of a path a command *reads*, so
    `cat /etc/shadow` and `cat ~/.ssh/id_rsa` were allowed outright. A boundary
    that only covers writes does not protect a secret. Relative operands are
    inside by construction -- the worker's cwd is its worktree -- so only
    absolute and `~` paths are judged here.
    """
    try:
        tokens = shlex.split(_strip_invocation_prefixes(segment))
    except ValueError:
        return False
    for token in tokens[1:]:
        if not token.startswith(("/", "~")):
            continue
        candidate = Path(token).expanduser()
        try:
            resolved = candidate.resolve(strict=False)
        except OSError:
            return True
        if resolved.is_relative_to(Path("/tmp")):
            continue
        if _paths_within_workspace([resolved]):
            continue
        return True
    return False


# git accepts its own global options *between* the program name and the
# subcommand, so `^git reset --hard` never sees `git -C /repo reset --hard`.
# The operation is identical; the spelling that names a target repository is
# the more dangerous of the two, because it acts on a tree the caller is not
# standing in. Measured before the fix: `git reset --hard origin/dev` denied,
# `git -C /home/lupin/drts-fleet-platform reset --hard HEAD` merely asked.
_GIT_GLOBAL_VALUE_OPTIONS = frozenset({
    "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env",
})
_GIT_GLOBAL_FLAGS = frozenset({
    "-p", "-P", "--paginate", "--no-pager", "--bare", "--no-replace-objects",
    "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs",
    "--icase-pathspecs", "--no-optional-locks",
})


def _strip_git_global_options(segment: str) -> str:
    """`segment` with git's own global options folded away.

    Only ever used to produce an *additional* form for the deny scan, so the
    worst case of a misparse is that a pattern fails to match something it
    already failed to match.
    """
    text = segment.strip()
    try:
        tokens = shlex.split(text)
    except ValueError:
        return text
    if not tokens or PurePosixPath(tokens[0]).name != "git":
        return text
    index = 1
    while index < len(tokens):
        token = tokens[index]
        if token in _GIT_GLOBAL_VALUE_OPTIONS:
            index += 2
            continue
        if any(token.startswith(f"{option}=") for option in _GIT_GLOBAL_VALUE_OPTIONS):
            index += 1
            continue
        if token in _GIT_GLOBAL_FLAGS:
            index += 1
            continue
        break
    if index == 1:
        return text
    return " ".join(["git", *tokens[index:]])


def _segment_forms(segment: str) -> list[str]:
    """The segment as written, and its form with invocation prefixes removed.

    The asymmetry is the point. A check that grants safety must satisfy itself
    on the *stripped* form, or a prefix smuggles a command past a pattern. A
    check that refuses must look at *both*, or a prefix hides it. Reversing
    that would turn `timeout 5 git push --force origin dev` into an allow.
    """
    forms = [segment]
    stripped = _strip_invocation_prefixes(segment)
    if stripped != segment:
        forms.append(stripped)
    # Applied to both, so `timeout 5 git -C /repo reset --hard` reduces too.
    for form in list(forms):
        without_git_options = _strip_git_global_options(form)
        if without_git_options not in forms:
            forms.append(without_git_options)
    return forms


def classify_command(shell_command: str, *, _depth: int = 0) -> str:
    # Refused before any check below can answer `defer`. A worker in auto
    # permission mode hands `ask` to Claude Code's own classifier instead of the
    # approval queue, and on 2026-12-23 that classifier let such an install
    # through. That line began with a status update, so a refusal placed further
    # down was never reached.
    shared_installs = _shared_install_targets(shell_command)
    if any(shared_installs):
        return "deny"
    # Checked before the allow-list: `^git push` covers every push, including a
    # forced one onto a shared branch. Rewriting a worker's own branch is
    # routine and stays allowed; rewriting the branch everyone else builds on
    # is a person's decision.
    if _force_pushes_a_shared_branch(shell_command):
        return "defer"
    # Checked before every allow-list below: whatever the rest of the line looks
    # like, if a program arrives through a pipe then nothing here has seen it.
    if _pipes_program_into_interpreter(shell_command):
        return "defer"
    if _mentions_status_cli(shell_command) and not _only_reads_status_cli_source(shell_command):
        return _classify_status_command(shell_command, _depth=_depth)
    # Before the shortcut allows below, which read the raw line and would wave
    # `python3 -m pytest "$(touch ~/x)"` through on its first word.
    normalized, revealed = _reveal_substitutions(
        _normalize_shell_command(shell_command), _depth=_depth
    )
    if normalized is None:
        # A substitution whose output becomes part of a command, or whose
        # body is not itself allowed.
        return revealed
    # The shortcut allows would wave `pnpm add -D vitest` through. Acted on
    # after the deny scan so it cannot soften a refusal.
    if not shared_installs:
        if _is_safe_python_one_liner(shell_command):
            return "allow"
        if _is_safe_test_dependency_install_command(shell_command):
            return "allow"
        if _requires_review_dependency_command(shell_command):
            return "defer"
        if _is_safe_python_command(shell_command):
            return "allow"
        if _is_safe_test_run_command(shell_command):
            return "allow"
        if _is_safe_workspace_mkdir_command(shell_command):
            return "allow"
    segments = _split_shell_segments(normalized)
    if segments is None:
        # Backtick or process substitution hides what actually runs.
        return "defer"
    for segment in segments:
        # Both forms: a prefix must not hide a denied command.
        for form in _segment_forms(segment):
            for pattern in DENY_BASH_PATTERNS:
                if pattern.search(form):
                    return "deny"
    # After the deny scan, never before it: `git reset --hard` on the canonical
    # checkout has to stay a refusal rather than soften into a prompt.
    if _moves_head_in_the_canonical_checkout(normalized):
        return "defer"
    if shared_installs:
        return "defer"
    # A merge, a deploy dispatch, a rerun or a GitHub API write goes to review
    # on every line, including a plain one-line `gh pr merge` that the broad
    # `^gh` allow below would otherwise let through.
    if any(_is_outward_action(s) for s in segments):
        return "defer"
    if len(segments) > 1:
        # Every part has to stand on its own, otherwise a safe prefix would
        # carry the rest of the line past the gate.
        return "allow" if all(_segment_is_safe(segment, _depth=_depth) for segment in segments) else "defer"
    single = segments[0] if segments else normalized
    if _writes_outside_workspace(single):
        return "defer"
    if _is_shell_scaffolding(single):
        return "allow"
    inner = _inline_shell_program(single)
    if inner is not None:
        return classify_command(inner, _depth=_depth + 1) if _depth < 2 else "defer"
    if _reads_outside_workspace(single):
        return "defer"
    candidate = _strip_invocation_prefixes(single)
    for pattern in SAFE_BASH_PATTERNS:
        if pattern.search(candidate):
            return "allow"
    for pattern in DEFER_BASH_PATTERNS:
        if pattern.search(candidate):
            return "defer"
    return "defer"


def _is_safe_python_one_liner(shell_command: str) -> bool:
    command = _normalize_shell_command(shell_command)
    if not (command.startswith('python3 -c "') or command.startswith("python3 -c '")):
        return False
    if any(marker in command for marker in UNSAFE_PYTHON_ONE_LINER_MARKERS):
        return False
    return True


def _is_safe_python_command(shell_command: str) -> bool:
    segments = _command_segments(shell_command)
    if not segments:
        return False
    for segment in segments:
        fragment = _primary_shell_fragment(segment)
        if not fragment:
            return False
        try:
            tokens = shlex.split(fragment)
        except ValueError:
            return False
        index = 0
        while index < len(tokens) and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=.*$", tokens[index]):
            index += 1
        if index >= len(tokens) or tokens[index] != "python3":
            return False
    return True


def _requires_review_dependency_command(shell_command: str) -> bool:
    segments = _command_segments(shell_command)
    if not segments:
        return False
    for segment in segments:
        fragment = _primary_shell_fragment(segment)
        if not fragment:
            continue
        try:
            tokens = shlex.split(fragment)
        except ValueError:
            continue
        index = 0
        while index < len(tokens) and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=.*$", tokens[index]):
            index += 1
        remaining = tokens[index:]
        if remaining[:4] == ["python3", "-m", "pip", "install"]:
            return True
        if remaining[:2] in (["pip", "install"], ["pip3", "install"]):
            return True
        if len(remaining) >= 2 and remaining[0] == "pnpm" and remaining[1] == "add":
            return True
    return False


# This is a routing predicate, never a trust predicate. In particular a fake
# status script must not fall through to the broad Python/Bash allow patterns.
_STATUS_CLI_MENTION = re.compile(r"(?:ai-status\.sh|ai_status\.py)(?![A-Za-z0-9_.-])")


def _mentions_status_cli(command: str) -> bool:
    if _STATUS_CLI_MENTION.search(command):
        return True
    try:
        lexer = shlex.shlex(command, posix=True, punctuation_chars=True)
        lexer.whitespace_split = True
        return any(Path(token).name in {"ai-status.sh", "ai_status.py"} for token in lexer)
    except ValueError:
        return False


# Programs that only read the files they are given: no write flag, no hook
# that runs another program. `rg --pre` and `sed`'s `w`/`e` commands are why
# rg and general sed are not here.
_STATUS_SOURCE_READERS = frozenset(
    {"grep", "cat", "head", "tail", "wc", "nl", "stat", "ls", "file",
     "sha256sum", "md5sum", "diff", "cmp", "readlink", "realpath"}
)
_SED_PRINT_RANGE_RE = re.compile(r"^(?:[0-9]+|\$)(?:,(?:[0-9]+|\$))?p$")


def _reads_status_cli_source(segment: str) -> bool:
    """True when the segment reads the status CLI's text and runs nothing."""
    for target in _REDIRECT_TARGET_RE.findall(segment):
        if target.strip("\"'") != "/dev/null":
            return False
    try:
        tokens = shlex.split(_strip_invocation_prefixes(segment))
    except ValueError:
        return False
    if not tokens:
        return False
    if tokens[0] == "sed":
        options = [token for token in tokens[1:] if token.startswith("-")]
        scripts = [token for token in tokens[1:] if _SED_PRINT_RANGE_RE.match(token)]
        return options == ["-n"] and len(scripts) == 1
    return tokens[0] in _STATUS_SOURCE_READERS


def _only_reads_status_cli_source(command: str) -> bool:
    """True when every mention of the status CLI is a file being read.

    `grep -n record_acceptance bin/ai_status.py` names the CLI without running
    it, but was routed to the status-invocation check, which grants only an
    invocation, and so deferred. Such a line now takes the ordinary path, where
    grep is judged like any other grep. A line that runs the CLI anywhere, or
    reads it with something able to write, stays on the status path.
    """
    segments = _split_shell_segments(command, opaque_substitution=True)
    if not segments:
        return False
    mentioned = False
    for segment in segments:
        if _mentions_status_cli(segment):
            if not _reads_status_cli_source(segment):
                return False
            mentioned = True
    return mentioned


def _visible_status_shell(command: str) -> str | None:
    """Keep real separators, refuse expansions, and preserve literal arguments.

    The general normalizer folds newlines, and its splitter treats double quoted
    substitutions as opaque text. Neither is sufficient for granting a status
    invocation. Single quoted JSON and escaped/double quoted literal text remain
    inert. This stricter scan is confined to commands mentioning the status CLI.
    """
    command = command.replace("\r\n", "\n").replace("\\\n", "")
    result: list[str] = []
    quote: str | None = None
    index = 0
    while index < len(command):
        char = command[index]
        if quote == "'":
            result.append(char)
            if char == quote:
                quote = None
        elif char == "\\" and index + 1 < len(command):
            result.append(command[index:index + 2])
            index += 1
        elif char in ("$", "`"):
            return None
        elif quote == '"':
            result.append(char)
            if char == quote:
                quote = None
        elif char in ("'", '"'):
            quote = char
            result.append(char)
        elif char in "()<{}*?[]~":
            # Includes process substitution, input/heredoc programs, grouping,
            # globbing and brace/tilde expansion. No unseen program/path grants.
            return None
        elif char == "#" and (index == 0 or command[index - 1].isspace()):
            newline = command.find("\n", index)
            if newline < 0:
                break
            index = newline - 1
        else:
            result.append(";" if char == "\n" else char)
        index += 1
    return None if quote else "".join(result).strip()


def _matches_status_script(path_token: str, name: str, cwd: Path) -> bool:
    """Only assigned workspace source or the peer of this loaded release.

    Runtime discovery never consults a caller-supplied release name, a glob of
    installed releases, or a status-root script. Both lexical and resolved paths
    must match so an escaping symlink cannot inherit workspace/bundle authority.
    The adapter's assigned workspace is authoritative alongside canonical;
    hook cwd resolves relative paths but never grants another root authority.
    """
    canonical = workspace_root()
    expected = [root / "tools" / "development-orchestrator" / "bin" / name
                for root in workspace_roots()]
    release = THIS_DIR.parent.parent
    if (release.parent == canonical / ".artifacts" / "releases"
            and THIS_DIR == release / "tools" / "development-orchestrator"):
        expected.append(THIS_DIR / "bin" / name)
    raw_candidate = cwd / path_token
    candidate = Path(os.path.abspath(raw_candidate))
    try:
        resolved_candidate = raw_candidate.resolve(strict=True)
        return any(candidate == path and resolved_candidate == path and path.resolve(strict=True) == path
                   and path.is_file() for path in expected)
    except (OSError, RuntimeError):
        return False


def _is_safe_status_sync_command(shell_command: str, *, cwd: Path | None = None) -> bool:
    """Recognize one complete literal invocation; lifecycle authority stays native."""
    visible = _visible_status_shell(shell_command)
    if visible is None:
        return False
    segments = _split_shell_segments(visible)
    if segments is None or len(segments) != 1:
        return False
    try:
        lexer = shlex.shlex(visible, posix=True, punctuation_chars=";&|<>")
        lexer.whitespace_split = True
        lexer.commenters = ""
        parts = list(lexer)
    except ValueError:
        return False
    # Validate all redirections, including adjacent fd forms the general
    # redirection regex does not see (e.g. 2>/etc/file). Input is refused above.
    redirect_operands: set[int] = set()
    for index, token in enumerate(parts):
        if index in redirect_operands:
            continue
        if token in {">", ">>", ">&"}:
            if index + 1 == len(parts):
                return False
            target = parts[index + 1]
            redirect_operands.update((index, index + 1))
            if token == ">&":
                if not target.isdigit():
                    return False
            else:
                try:
                    resolved = ((cwd or worker_cwd()) / target).resolve(strict=False)
                except (OSError, RuntimeError):
                    return False
                if (resolved != Path("/dev/null") and not resolved.is_relative_to(Path("/tmp"))
                        and not _paths_within_workspace([resolved])):
                    return False
        elif token and all(char in ";&|<>" for char in token):
            return False
    operands = [part for index, part in enumerate(parts) if index not in redirect_operands]
    if _reads_outside_workspace(shlex.join(operands)):
        return False
    index = 0
    if parts and parts[0] == "env":
        index += 1
        if index < len(parts) and parts[index] == "--":
            index += 1
    while index < len(parts) and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", parts[index]):
        name = parts[index].split("=", 1)[0]
        # These are execution/fence overrides, not inert lifecycle arguments.
        if (name in {"PATH", "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS",
                     "ORCH_RUN_ID", "ORCH_STATUS_ROOT", "AI_STATUS_ROOT",
                     "ORCH_CANONICAL_ROOT", "ORCH_WORKSPACE_ROOT"}
                or name.startswith(("LD_", "PYTHON", "ORCH_DISPATCH_"))):
            return False
        index += 1
    remaining = parts[index:]
    if not remaining:
        return False
    if remaining[0] in {"python3", "bash"}:
        name = "ai_status.py" if remaining[0] == "python3" else "ai-status.sh"
        return len(remaining) > 1 and _matches_status_script(remaining[1], name, cwd or worker_cwd())
    return any(_matches_status_script(remaining[0], name, cwd or worker_cwd())
               for name in ("ai-status.sh", "ai_status.py"))


def _classify_status_command(shell_command: str, *, _depth: int) -> str:
    """Apply the original shell guards to the entire status command composition."""
    command = _visible_status_shell(shell_command)
    if command is None:
        return "defer"
    segments = _split_shell_segments(command)
    if not segments:
        return "defer"
    for segment in segments:
        for form in _segment_forms(segment):
            if any(pattern.search(form) for pattern in DENY_BASH_PATTERNS):
                return "deny"
    if _moves_head_in_the_canonical_checkout(command) or _shared_install_targets(command):
        return "defer"
    cwd = worker_cwd()
    # Support one inert cwd wrapper. Other control flow involving cd cannot
    # establish the cwd of a relative trusted entrypoint statically.
    if segments[0].startswith("cd "):
        prefix = command.split("&&", 1)
        try:
            tokens = shlex.split(segments[0])
        except ValueError:
            return "defer"
        if (len(prefix) != 2 or prefix[0].strip() != segments[0]
                or len(tokens) != 2):
            return "defer"
        cwd = _resolve_workspace_path(cwd, tokens[1])
        if not _paths_within_workspace([cwd]):
            return "defer"
        segments = segments[1:]
    for segment in segments:
        if _writes_outside_workspace(segment):
            return "defer"
        if _mentions_status_cli(segment):
            if not _is_safe_status_sync_command(segment, cwd=cwd):
                return "defer"
        elif segment.startswith("cd ") or not _segment_is_safe(segment, _depth=_depth):
            return "defer"
    return "allow" if segments else "defer"


def _is_safe_workspace_mkdir_command(shell_command: str) -> bool:
    command = _normalize_shell_command(shell_command)
    if not command.startswith("mkdir -p "):
        return False
    raw_paths = [item for item in command[len("mkdir -p ") :].split() if item]
    if not raw_paths:
        return False
    return _paths_within_workspace([Path(item) for item in raw_paths])


def _is_pytest_package_spec(token: str) -> bool:
    return bool(re.match(r"^pytest(?:[-_.A-Za-z0-9]*)(?:[=<>!~].+)?$", token))


def _strip_workspace_cd_prefix(shell_command: str) -> str:
    command = _normalize_shell_command(shell_command)
    if not command:
        return command
    try:
        parts = shlex.split(command)
    except ValueError:
        return command
    if "&&" not in parts:
        return command
    amp_index = parts.index("&&")
    if amp_index != 2 or parts[0] != "cd":
        return command
    if not _paths_within_workspace([Path(parts[1])]):
        return command
    return " ".join(parts[amp_index + 1 :])


def _command_segments(shell_command: str) -> list[str]:
    command = _strip_workspace_cd_prefix(shell_command)
    return [segment.strip() for segment in command.split("&&") if segment.strip()]


def _resolve_workspace_path(base: Path, raw_path: str) -> Path:
    candidate = Path(raw_path)
    if candidate.is_absolute():
        return candidate.resolve(strict=False)
    return (base / candidate).resolve(strict=False)


def _primary_shell_fragment(segment: str) -> str:
    return segment.split("|", 1)[0].strip()


def _pnpm_command_index(tokens: list[str]) -> int:
    index = 1
    while index < len(tokens):
        token = tokens[index]
        if token in PNPM_OPTION_TAKES_VALUE and index + 1 < len(tokens):
            index += 2
            continue
        if any(token.startswith(f"{prefix}=") for prefix in PNPM_OPTION_TAKES_VALUE):
            index += 1
            continue
        if token in PNPM_STANDALONE_FLAGS:
            index += 1
            continue
        if token.startswith("-"):
            index += 1
            continue
        break
    return index


# Moving HEAD is not destructive on its own -- nothing is lost -- but the
# canonical checkout is a working tree that several sessions share, and a
# branch switch under someone else's feet makes their next commit land on the
# wrong branch. That happened twice on 2026-08-19 alone: `git status` in one
# session showed another's staged rename, and HEAD moved to
# ci/canonical-consistency-v2 mid-task, so commits had to be made with explicit
# pathspecs to avoid capturing an index nobody here owned.
#
# `defer` rather than `deny`: the operation is legitimate, it just needs to
# happen in a tree the session owns. ORCH-SESSION-CLAIM-001 made owning one
# possible, and the same command inside a worktree is untouched.
_HEAD_MOVING_GIT_SUBCOMMANDS = frozenset({"checkout", "switch", "reset", "rebase", "merge"})


def _enclosing_main_checkout(path: Path) -> Path | None:
    """The main checkout containing `path`, or None if a linked worktree does.

    git writes `.git` as a directory in the main checkout and as a file naming
    the admin dir in every linked worktree, so this distinguishes them without
    running git -- which matters on a hook that fires on every tool call.
    """
    try:
        current = path.resolve()
    except OSError:
        return None
    for candidate in [current, *current.parents]:
        marker = candidate / ".git"
        if marker.is_dir():
            return candidate
        if marker.is_file():
            return None
    return None


def _git_head_move_targets_canonical(tokens: list[str], cwd: Path) -> bool:
    """Does this one command move HEAD in the canonical checkout?"""
    if not tokens or PurePosixPath(tokens[0]).name != "git":
        return False
    effective_cwd = cwd
    index = 1
    while index < len(tokens):
        token = tokens[index]
        if token == "-C" and index + 1 < len(tokens):
            effective_cwd = _resolve_workspace_path(cwd, tokens[index + 1])
            index += 2
            continue
        if token.startswith("-C="):
            effective_cwd = _resolve_workspace_path(cwd, token.split("=", 1)[1])
            index += 1
            continue
        if token in _GIT_GLOBAL_VALUE_OPTIONS and index + 1 < len(tokens):
            index += 2
            continue
        if any(token.startswith(f"{option}=") for option in _GIT_GLOBAL_VALUE_OPTIONS):
            index += 1
            continue
        if token in _GIT_GLOBAL_FLAGS:
            index += 1
            continue
        break
    if index >= len(tokens) or tokens[index] not in _HEAD_MOVING_GIT_SUBCOMMANDS:
        return False
    return _enclosing_main_checkout(effective_cwd) == workspace_root()


def _moves_head_in_the_canonical_checkout(shell_command: str) -> bool:
    """Walk the line carrying cwd, because `cd <worktree> && git switch` is one
    of the shapes this has to get right -- reading the git segment alone would
    resolve it against the canonical root and prompt on work that is already
    correctly isolated.
    """
    normalized = _normalize_shell_command(shell_command)
    segments = _split_shell_segments(normalized)
    if segments is None:
        return False
    cwd = worker_cwd()
    for segment in segments:
        try:
            tokens = shlex.split(_strip_invocation_prefixes(segment))
        except ValueError:
            continue
        if not tokens:
            continue
        if tokens[0] == "cd":
            if len(tokens) >= 2:
                cwd = _resolve_workspace_path(cwd, tokens[1])
            continue
        if _git_head_move_targets_canonical(tokens, cwd):
            return True
    return False


# Subcommands that relink or prune node_modules. `--lockfile-only` touches only
# the lockfile and is how a worker updates it, so it is handled separately.
_NODE_MODULES_WRITERS = frozenset({
    "install", "i", "ci", "install-test", "it", "add", "remove", "rm",
    "uninstall", "un", "update", "up", "upgrade", "link", "ln", "unlink",
    "dislink", "dedupe", "prune", "fetch", "patch-commit", "patch-remove",
})
_PACKAGE_MANAGERS = frozenset({"pnpm", "npm", "yarn"})
_PACKAGE_MANAGER_DIR_OPTIONS = ("-C", "--dir", "--prefix", "--cwd")
_PACKAGE_MANAGER_VALUE_OPTIONS = PNPM_OPTION_TAKES_VALUE | {
    "--prefix", "--cwd", "--filter-prod", "--reporter", "--loglevel",
    "--registry", "--store-dir", "--modules-dir", "--virtual-store-dir",
    "--workspace-concurrency", "--network-concurrency",
}


def _shared_install_targets(shell_command: str) -> list[Path | None]:
    """The installs on this line that may write node_modules other workers use.

    The supervisor links each task worktree's `node_modules` -- the root one
    and those of `apps/*` and `packages/*` -- to the canonical checkout's. An
    install in such a worktree writes through those links: it repoints the
    canonical packages into the worktree, and when the worktree is reaped every
    worker's vitest and tsc stop resolving. That happened on 2026-10-15,
    2026-10-23, 2026-12-14 and 2026-12-23.

    One entry per install. A path is a workspace known to have links into
    another checkout, and that install is refused outright. None is a
    reviewer's call: an install whose directory only the shell would know
    (`cd "$W"`, often a fresh worktree with no links yet), or one in the
    canonical checkout itself, which writes its own packages.

    Judged by where the links really lead, so a worktree with node_modules of
    its own keeps installing without review.
    """
    return _line_install_targets(shell_command, [worker_cwd()], depth=0)


# Deeper than `classify_command` follows nested programs, so an install it
# refuses in one of those is also found, and explained, from the top.
_INSTALL_WALK_DEPTH = 5
_QUOTED_TEXT_RE = re.compile(r"'[^']*'|\"(?:\\.|[^\"\\])*\"|\\.", re.DOTALL)


def _line_install_targets(
    shell_command: str, cwds: list[Path | None], *, depth: int
) -> list[Path | None]:
    """Walk the line carrying every directory it may be in; None is one only the shell knows.

    There can be several because an install is judged in each directory that any
    reading of the line gives it, and one shared directory is enough to refuse.
    """
    text, bodies = _lift_substitutions(_normalize_shell_command(shell_command))
    targets: list[Path | None] = []
    enclosing: list[list[Path | None]] = []
    for segment in _split_shell_segments(text) or []:
        unquoted = _QUOTED_TEXT_RE.sub("", segment)
        enclosing.extend([cwds] * unquoted.count("("))
        count = segment.count(_SUBSTITUTION_PLACEHOLDER)
        if depth < _INSTALL_WALK_DEPTH:
            # `_reveal_substitutions` judges a body where the worker stands,
            # whatever `cd` came before it.
            inside = _distinct([*cwds, worker_cwd()])
            for body in bodies[:count]:
                targets.extend(_line_install_targets(body, inside, depth=depth + 1))
        del bodies[:count]
        found, cwds = _segment_install_targets(segment, cwds, depth=depth)
        targets.extend(found)
        for _ in range(min(unquoted.count(")"), len(enclosing))):
            # A `cd` inside `( ... )` ends with it. The directory it led to
            # stays a candidate: the parenthesis may belong to a comment or a
            # `case` pattern instead.
            cwds = _distinct([*enclosing.pop(), *cwds])
    return _distinct(targets)


def _distinct(paths: Iterable[Path | None]) -> list[Path | None]:
    return list(dict.fromkeys(paths))


def _lift_substitutions(command: str) -> tuple[str, list[str]]:
    """The line with a placeholder for each substitution, and their bodies in order.

    `$(...)`, backticks and `<(...)` make `_split_shell_segments` give up on the
    whole line, and a line nobody could split counted as one without an install.
    """
    out: list[str] = []
    bodies: list[str] = []
    quote: str | None = None
    index = 0
    while index < len(command):
        char = command[index]
        if quote == "'":
            quote = None if char == "'" else quote
        elif char == "\\":
            out.append(command[index : index + 2])
            index += 2
            continue
        elif (
            char == "`"
            or command.startswith("$(", index)
            or (quote is None and command.startswith(("<(", ">("), index))
        ):
            start = index + (1 if char == "`" else 2)
            if char == "`":
                closing = re.compile(r"(?<!\\)`").search(command, start)
                end = closing.start() if closing else None
            else:
                end = _matching_paren(command, index + 1)
            if end is None:
                # The lone mark `_separate_lines` leaves for a heredoc that
                # expands. What follows still runs, so keep it in sight.
                out.append(" ")
                index = start
                continue
            bodies.append(command[start:end])
            out.append(_SUBSTITUTION_PLACEHOLDER)
            index = end + 1
            continue
        elif char == '"':
            quote = None if quote else '"'
        elif char == "'" and quote is None:
            quote = "'"
        out.append(char)
        index += 1
    return "".join(out), bodies


def _segment_install_targets(
    segment: str, cwds: list[Path | None], *, depth: int
) -> tuple[list[Path | None], list[Path | None]]:
    """The installs one command runs, and the directories it may leave behind."""
    try:
        tokens = shlex.split(_strip_invocation_prefixes(segment))
    except ValueError:
        return [], cwds
    tokens = [token for token in map(_without_group_parens, tokens) if token]
    if not tokens:
        return [], cwds
    if tokens[0] in ("cd", "pushd", "popd"):
        target = tokens[1] if len(tokens) > 1 else None
        return [], _distinct(_followed_directory(cwd, target) for cwd in cwds)
    starts = [0]
    if PurePosixPath(tokens[0]).name in _COMMAND_RUNNERS | {"npx", "corepack"}:
        starts = list(range(1, len(tokens)))
    targets: list[Path | None] = []
    program: str | None = None
    for start in starts:
        for cwd in cwds:
            targets.extend(_install_targets(tokens[start:], cwd))
        program = program or _inline_shell_program(shlex.join(tokens[start:]))
    if program and depth < _INSTALL_WALK_DEPTH:
        targets.extend(_line_install_targets(program, cwds, depth=depth + 1))
    return targets, cwds


def _without_group_parens(word: str) -> str:
    """`(cd` and `install)` carry the parentheses of a group around the command.

    A pair of its own stays: `bash -c "(cd x); y"` hands over that whole text.
    """
    while word.startswith("(") and word.count("(") > word.count(")"):
        word = word[1:]
    while word.endswith(")") and word.count(")") > word.count("("):
        word = word[:-1]
    return word


def _followed_directory(cwd: Path | None, target: str | None) -> Path | None:
    """Where a `cd` or `-C` leads, or None when only running it would tell."""
    if target is None or target == "-" or "$" in target or _SUBSTITUTION_PLACEHOLDER in target:
        return None
    path = Path(target).expanduser()
    if path.is_absolute():
        return path.resolve(strict=False)
    return None if cwd is None else _resolve_workspace_path(cwd, target)


def _install_targets(tokens: list[str], cwd: Path | None) -> list[Path | None]:
    # `npx pnpm@10 install` names the version with the program.
    if PurePosixPath(tokens[0]).name.split("@", 1)[0] not in _PACKAGE_MANAGERS:
        return []
    index = 1
    while index < len(tokens) and tokens[index].startswith("-"):
        index += 2 if tokens[index] in _PACKAGE_MANAGER_VALUE_OPTIONS else 1
    if index >= len(tokens):
        return []
    if tokens[index] in ("exec", "dlx"):
        rest = tokens[index + 1 :]
        return _install_targets(rest, cwd) if rest else []
    if tokens[index] not in _NODE_MODULES_WRITERS:
        return []
    directory = _option_value(tokens, _PACKAGE_MANAGER_DIR_OPTIONS)
    if directory is not None:
        cwd = _followed_directory(cwd, directory.removeprefix("="))
    if cwd is None:
        # An install somewhere this cannot see is a reviewer's call.
        return [None]
    root = _install_root(cwd)
    if root == workspace_root():
        return [None]
    if "--lockfile-only" in tokens or not _has_foreign_node_modules(root):
        return []
    return [root]


def _install_root(cwd: Path) -> Path:
    """The directory an install run in `cwd` acts on: its enclosing workspace.

    pnpm looks upwards for `pnpm-workspace.yaml`, so an install in `apps/api`
    relinks the whole workspace. A directory that does not exist yet has no
    links to write through, and its parents say nothing about what it will be.
    """
    if cwd.is_dir():
        for candidate in (cwd, *cwd.parents):
            if (candidate / "pnpm-workspace.yaml").is_file():
                return candidate
    return cwd


def _has_foreign_node_modules(root: Path) -> bool:
    """Does an install in this workspace write anywhere outside it?

    A package link inside node_modules is replaced, not written through. What
    an install does write into are the directories around those links: a
    node_modules, its `@scope` directories, and its dot entries such as `.pnpm`
    and `.bin`. Worktrees with only one of those linked exist too.
    """
    modules = [root / "node_modules"]
    if (root / "pnpm-workspace.yaml").is_file():
        for pattern in ("*/node_modules", "*/*/node_modules"):
            modules.extend(Path(match) for match in glob.glob(str(Path(glob.escape(str(root))) / pattern)))
    try:
        candidates = [path for path in modules for path in (path, *path.glob("[.@]*"))]
        home = root.resolve()
        return any(
            path.is_symlink() and not path.resolve().is_relative_to(home) for path in candidates
        )
    except (OSError, RuntimeError):
        return True


def _unlink_foreign_node_modules_command(root: Path) -> str:
    """One command that removes every link `_has_foreign_node_modules` looks at.

    `find` neither follows a link nor, with `-type l`, deletes anything else, so
    what the links lead to stays. Without a workspace file only the one
    node_modules counts, and a search from the directory itself could reach
    checkouts below it.
    """
    start, depth = (root, 4) if (root / "pnpm-workspace.yaml").is_file() else (root / "node_modules", 1)
    return (
        f"find {shlex.quote(str(start))} -maxdepth {depth} -type l"
        r" \( -name node_modules -o -regex '.*/node_modules/[.@][^/]*' \) -delete"
    )


def _extract_package_specs(tokens: list[str], start_index: int) -> list[str]:
    return [
        token
        for token in tokens[start_index:]
        if token and not token.startswith("-") and not re.match(r"^\d?>&\d+$", token)
    ]


def _is_safe_test_package_spec(token: str) -> bool:
    if _is_pytest_package_spec(token):
        return True
    return any(pattern.match(token) for pattern in SAFE_JS_TEST_PACKAGE_PATTERNS)


def _is_safe_test_run_segment(segment: str) -> bool:
    fragment = _primary_shell_fragment(segment)
    if not fragment:
        return False
    try:
        tokens = shlex.split(fragment)
    except ValueError:
        return False
    if not tokens:
        return False

    if tokens[0] in SAFE_DIRECT_TEST_RUNNERS:
        return True
    if tokens[:2] in (["npx", "vitest"], ["npx", "jest"]):
        return True

    if tokens[0] == "npm":
        if len(tokens) >= 2 and tokens[1] == "test":
            return True
        if len(tokens) >= 3 and tokens[1] == "run" and tokens[2].startswith("test"):
            return True
        if len(tokens) >= 3 and tokens[1] == "exec" and tokens[2] in SAFE_DIRECT_TEST_RUNNERS:
            return True

    if tokens[0] == "yarn":
        if len(tokens) >= 2 and (tokens[1].startswith("test") or tokens[1] in SAFE_DIRECT_TEST_RUNNERS):
            return True
        if len(tokens) >= 3 and tokens[1] == "run" and (tokens[2].startswith("test") or tokens[2] in SAFE_DIRECT_TEST_RUNNERS):
            return True

    if tokens[0] == "pnpm":
        index = _pnpm_command_index(tokens)
        if index >= len(tokens):
            return False
        subcommand = tokens[index]
        if subcommand.startswith("test"):
            return True
        if subcommand == "run" and index + 1 < len(tokens) and tokens[index + 1].startswith("test"):
            return True
        if subcommand in SAFE_DIRECT_TEST_RUNNERS:
            return True
        if subcommand == "exec" and index + 1 < len(tokens) and tokens[index + 1] in SAFE_DIRECT_TEST_RUNNERS:
            return True

    return False


def _is_safe_test_run_command(shell_command: str) -> bool:
    segments = _command_segments(shell_command)
    if not segments:
        return False
    return all(_is_safe_test_run_segment(segment) for segment in segments)


def _is_safe_test_dependency_install_command(shell_command: str) -> bool:
    command = shell_command.strip()
    if not command:
        return False

    segments = _command_segments(command)
    if not segments:
        return False

    install_fragment = _primary_shell_fragment(segments[0])
    try:
        tokens = shlex.split(install_fragment)
    except ValueError:
        return False

    package_tokens: list[str]
    if tokens[:4] == ["python3", "-m", "pip", "install"]:
        package_tokens = tokens[4:]
    elif tokens[:2] in (["pip", "install"], ["pip3", "install"]):
        package_tokens = tokens[2:]
    elif tokens[:3] == ["apt-get", "install", "-y"] or tokens[:2] == ["apt-get", "install"] or tokens[:3] == ["apt", "install", "-y"] or tokens[:2] == ["apt", "install"]:
        package_tokens = tokens[2:] if tokens[1] == "install" else tokens[3:]
    elif tokens[:2] == ["npm", "install"]:
        package_tokens = tokens[2:]
    elif tokens[:2] == ["npm", "add"]:
        package_tokens = tokens[2:]
    elif tokens[:2] == ["yarn", "add"]:
        package_tokens = tokens[2:]
    elif tokens[:1] == ["pnpm"]:
        index = _pnpm_command_index(tokens)
        if index >= len(tokens) or tokens[index] not in {"add", "install"}:
            return False
        package_tokens = tokens[index + 1 :]
    else:
        return False

    package_specs = _extract_package_specs(package_tokens, 0)
    if not package_specs or not all(_is_safe_test_package_spec(token) for token in package_specs):
        return False

    for remainder in segments[1:]:
        remainder = remainder.strip()
        if not remainder:
            continue
        if any(pattern.search(remainder) for pattern in SAFE_PYTEST_VERIFY_PATTERNS):
            continue
        if _is_safe_test_run_command(remainder):
            continue
        return False

    return True


def _collect_paths(tool_input: dict[str, Any]) -> list[Path]:
    candidates: list[Path] = []
    for key, value in tool_input.items():
        if key not in {"path", "file_path", "old_path", "new_path", "paths", "files"}:
            continue
        if isinstance(value, str):
            candidates.append(Path(value))
        elif isinstance(value, list):
            candidates.extend(Path(item) for item in value if isinstance(item, str))
    return candidates


def _resolve_candidate_path(path: Path, root: Path) -> Path | None:
    """Absolute, normalised form of `path`, or None when it cannot be judged.

    `~/.ssh` and `../../etc` are not absolute, so joining them onto the root
    without expanding or normalising produced `<root>/~/.ssh` and
    `<root>/../../etc` -- both inside the workspace by inspection and outside it
    in fact, because `_is_relative_to` compares lexically while the shell that
    runs the command expands and normalises. Every escape hatch read as safe.

    A path still carrying a shell variable cannot be judged by static
    inspection at all, so it is never treated as inside.
    """
    text = str(path)
    if "$" in text:
        return None
    expanded = Path(text).expanduser()
    if not expanded.is_absolute():
        expanded = root / expanded
    try:
        return expanded.resolve(strict=False)
    except OSError:
        return None


def _paths_within_workspace(paths: list[Path]) -> bool:
    if not paths:
        return True
    root = workspace_root()
    # Task worktrees usually live under the canonical root, but a worker may be
    # dispatched into one elsewhere, so honour every root we were handed.
    allowed_roots = [*workspace_roots(), root.parent / "pantheon", root.parent / "tenant-commute-hub", Path.home() / ".claude", Path.home() / ".codex"]
    # Normalise the boundary too: an allowed root carrying `~` or a symlink
    # would otherwise never match a resolved candidate.
    allowed_roots = [candidate.expanduser().resolve(strict=False) for candidate in allowed_roots]
    for path in paths:
        resolved = _resolve_candidate_path(path, root)
        if resolved is None:
            return False
        if not any(
            _is_relative_to(resolved, allowed) for allowed in allowed_roots
        ):
            return False
    return True


def _is_relative_to(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _check_claude_allow_rules(tool_name: str, tool_input: dict[str, Any]) -> bool:
    """Return True if a Claude settings allow rule matches this tool call."""
    try:
        settings_path = Path.home() / ".claude" / "projects" / "-home-edna-workspace-drts-fleet-platform" / "settings.json"
        local_settings_path = workspace_root() / ".claude" / "settings.local.json"
        for path in (local_settings_path, settings_path):
            if not path.exists():
                continue
            data = json.loads(path.read_text())
            allow_rules = data.get("permissions", {}).get("allow", [])
            for rule in allow_rules:
                rule = str(rule)
                if rule == f"{tool_name}(*)":
                    return True
                if rule.startswith(f"{tool_name}(") and rule.endswith(")"):
                    pattern = rule[len(tool_name) + 1:-1]
                    if tool_name == "Bash":
                        cmd = tool_input.get("command") or ""
                        if fnmatch.fnmatch(cmd, pattern) or pattern == "*":
                            return True
    except Exception:
        pass
    return False


def _cloud_relay_decision(tool_name: str, tool_input: dict[str, Any]) -> tuple[str, str] | None:
    """Rules for a Claude cloud relay session (adapters/claude_cloud_relay.py).

    The adapter marks a relay with ORCH_EXECUTION=cloud_relay and the cloud
    environment it may use. A relay hands the task to one run-once Claude Code
    routine in that environment and follows it; it never edits files here.
    Every other session gets no RemoteTrigger rule, so the call defers.
    """
    if (os.environ.get("ORCH_EXECUTION") or "").strip() != "cloud_relay":
        return None
    if tool_name in EDIT_TOOLS or tool_name == "NotebookEdit":
        return "deny", "A cloud relay does not edit locally; the Claude Code cloud session implements the task."
    if tool_name != "RemoteTrigger":
        return None
    action = str(tool_input.get("action") or "").strip()
    if action not in CLOUD_RELAY_TRIGGER_ACTIONS:
        return None
    if action == "create":
        body = tool_input.get("body") if isinstance(tool_input.get("body"), dict) else {}
        ccr = ((body.get("job_config") or {}) if isinstance(body.get("job_config"), dict) else {}).get("ccr") or {}
        expected = (os.environ.get("ORCH_CLOUD_ENVIRONMENT_ID") or "").strip()
        if (
            not str(body.get("run_once_at") or "").strip()
            or str(body.get("cron_expression") or "").strip()
            or not expected
            or not isinstance(ccr, dict)
            or str(ccr.get("environment_id") or "").strip() != expected
        ):
            return None
    return "allow", f"Cloud relay may {action} its run-once Claude Code routine."


def evaluate_tool_request(tool_name: str, tool_input: dict[str, Any] | None, config: dict[str, Any]) -> dict[str, Any]:
    tool_input = tool_input or {}
    decision = "defer"
    reason = f"Deferred by default for {tool_name}."
    risk_class = "unknown"
    suggested_rule = None

    relay_decision = _cloud_relay_decision(tool_name, tool_input)
    if relay_decision is not None:
        decision, reason = relay_decision
        return {
            "decision": decision,
            "reason": reason,
            "risk_class": "cloud_relay",
            "suggested_rule": None,
            "tool_name": tool_name,
            "tool_input": tool_input,
            "evaluated_at": utc_now(),
            "policy_default_mode": config.get("providers", {}).get("claude", {}).get("approval", {}).get("rule_default_mode", "acceptEdits"),
        }

    shell_command = ""
    if tool_name in SHELL_TOOLS:
        shell_command = str(
            tool_input.get("command") or tool_input.get("cmd") or tool_input.get("raw_command") or ""
        )
    # Rules such as `Bash(pnpm exec vitest*)` match the whole line, so they
    # would also cover `pnpm exec vitest run x || pnpm install`.
    shared_installs = _shared_install_targets(shell_command) if shell_command else []
    if not shared_installs and _check_claude_allow_rules(tool_name, tool_input):
        return {"decision": "allow", "reason": "Matched Claude settings allow rule.", "risk_class": "settings_allowed", "suggested_rule": None}

    if tool_name in SAFE_TOOLS:
        decision = "allow"
        reason = f"{tool_name} is read-only."
        risk_class = "safe_read"
    elif tool_name in EDIT_TOOLS:
        if _paths_within_workspace(_collect_paths(tool_input)):
            decision = "allow"
            reason = f"{tool_name} stays within the repository workspace."
            risk_class = "repo_write"
        else:
            decision = "deny"
            reason = f"{tool_name} targets a path outside {workspace_root()}."
            risk_class = "out_of_workspace"
    elif tool_name in SHELL_TOOLS:
        decision = classify_command(shell_command)
        risk_class = {
            "allow": "safe_bash",
            "deny": "destructive_bash",
            "defer": "needs_review",
        }[decision]
        reason = f"{tool_name} command classified as {decision}: {shell_command}"
        if shared_installs and decision in ("defer", "deny"):
            reason += (
                " -- this install may rewrite the node_modules that every worker shares, which"
                " breaks their vitest and tsc. Task worktrees link node_modules to the canonical"
                " checkout; `--lockfile-only` updates the lockfile without touching it."
            )
            linked = [root for root in shared_installs if root is not None]
            if linked:
                # The install may be meant for none of these: a `cd` that ended
                # with its `( ... )` counts too. Then the first sentence is
                # enough, and no other worker's links need to go.
                reason += (
                    " To install for real, run the install as a command of its own, in the"
                    " worktree it is for."
                )
            for root in linked:
                reason += (
                    f" For {root}, first give it node_modules of its own: run"
                    f" `{_unlink_foreign_node_modules_command(root)}` as one command, then the"
                    " install as the next command."
                )
        suggested_rule = f"{tool_name}({shell_command})" if shell_command else None
    elif tool_name in NETWORK_TOOLS:
        decision = "defer"
        reason = f"{tool_name} requires network approval."
        risk_class = "network"

    return {
        "decision": decision,
        "reason": reason,
        "risk_class": risk_class,
        "suggested_rule": suggested_rule,
        "tool_name": tool_name,
        "tool_input": tool_input,
        "evaluated_at": utc_now(),
        "policy_default_mode": config.get("providers", {}).get("claude", {}).get("approval", {}).get("rule_default_mode", "acceptEdits"),
    }


def remember_rule(config: dict[str, Any], *, decision: str, rule: str) -> dict[str, Any]:
    settings = load_json(CLAUDE_LOCAL_SETTINGS_PATH, default={}) or {}
    permissions = settings.get("permissions", {})
    bucket = permissions.get(decision, []) or []
    if rule not in bucket:
        bucket.append(rule)
    permissions[decision] = bucket
    settings["permissions"] = permissions
    write_json(CLAUDE_LOCAL_SETTINGS_PATH, settings)
    write_activity_log(
        config,
        {
            "type": "permission_rule_remembered",
            "provider": "claude",
            "message": f"Remembered Claude rule in {decision}: {rule}",
            "decision": decision,
            "rule": rule,
        },
    )
    return settings


def _parse_permission_rule(rule: str) -> tuple[str | None, str | None]:
    match = re.match(r"^([A-Za-z0-9_]+)\((.*)\)$", rule)
    if match:
        return match.group(1), match.group(2)
    if rule:
        return rule, None
    return None, None


def _bash_rule_matches(rule_content: str, shell_command: str) -> bool:
    if "*" in rule_content:
        return fnmatch.fnmatchcase(shell_command, rule_content)
    return shell_command == rule_content


def _permission_rule_matches(rule: str, *, tool_name: str, tool_input: dict[str, Any]) -> bool:
    parsed_tool_name, rule_content = _parse_permission_rule(rule)
    if not parsed_tool_name or parsed_tool_name != tool_name:
        return False
    if rule_content is None:
        return True
    if tool_name == "Bash":
        shell_command = str(tool_input.get("command") or tool_input.get("cmd") or tool_input.get("raw_command") or "")
        return _bash_rule_matches(rule_content, shell_command)
    return False


def suspend_matching_rules(
    config: dict[str, Any],
    *,
    bucket: str,
    tool_name: str,
    tool_input: dict[str, Any],
) -> list[str]:
    settings = load_json(CLAUDE_LOCAL_SETTINGS_PATH, default={}) or {}
    permissions = settings.get("permissions", {})
    existing_rules = list(permissions.get(bucket, []) or [])
    removed_rules = [rule for rule in existing_rules if _permission_rule_matches(rule, tool_name=tool_name, tool_input=tool_input)]
    if not removed_rules:
        return []
    permissions[bucket] = [rule for rule in existing_rules if rule not in removed_rules]
    settings["permissions"] = permissions
    write_json(CLAUDE_LOCAL_SETTINGS_PATH, settings)
    write_activity_log(
        config,
        {
            "type": "permission_rule_temporary_removed",
            "provider": "claude",
            "message": f"Temporarily removed Claude {bucket} rule(s): {', '.join(removed_rules)}",
            "bucket": bucket,
            "rules": removed_rules,
        },
    )
    return removed_rules


def restore_rules(config: dict[str, Any], *, bucket: str, rules: list[str]) -> list[str]:
    if not rules:
        return []
    settings = load_json(CLAUDE_LOCAL_SETTINGS_PATH, default={}) or {}
    permissions = settings.get("permissions", {})
    existing_rules = list(permissions.get(bucket, []) or [])
    restored: list[str] = []
    for rule in rules:
        if rule not in existing_rules:
            existing_rules.append(rule)
            restored.append(rule)
    if not restored:
        return []
    permissions[bucket] = existing_rules
    settings["permissions"] = permissions
    write_json(CLAUDE_LOCAL_SETTINGS_PATH, settings)
    write_activity_log(
        config,
        {
            "type": "permission_rule_temporary_restored",
            "provider": "claude",
            "message": f"Restored Claude {bucket} rule(s): {', '.join(restored)}",
            "bucket": bucket,
            "rules": restored,
        },
    )
    return restored


def add_temporary_allow_rule(config: dict[str, Any], *, rule: str | None) -> bool:
    if not rule:
        return False
    settings = load_json(CLAUDE_LOCAL_SETTINGS_PATH, default={}) or {}
    permissions = settings.get("permissions", {})
    allow_rules = list(permissions.get("allow", []) or [])
    if rule in allow_rules:
        return False
    allow_rules.append(rule)
    permissions["allow"] = allow_rules
    settings["permissions"] = permissions
    write_json(CLAUDE_LOCAL_SETTINGS_PATH, settings)
    write_activity_log(
        config,
        {
            "type": "permission_rule_temporary_added",
            "provider": "claude",
            "message": f"Temporarily added Claude allow rule: {rule}",
            "rule": rule,
        },
    )
    return True


def remove_temporary_allow_rule(config: dict[str, Any], *, rule: str | None) -> bool:
    if not rule:
        return False
    settings = load_json(CLAUDE_LOCAL_SETTINGS_PATH, default={}) or {}
    permissions = settings.get("permissions", {})
    allow_rules = list(permissions.get("allow", []) or [])
    if rule not in allow_rules:
        return False
    permissions["allow"] = [entry for entry in allow_rules if entry != rule]
    settings["permissions"] = permissions
    write_json(CLAUDE_LOCAL_SETTINGS_PATH, settings)
    write_activity_log(
        config,
        {
            "type": "permission_rule_temporary_removed",
            "provider": "claude",
            "message": f"Removed temporary Claude allow rule: {rule}",
            "rule": rule,
        },
    )
    return True


def emit_hook_response(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False))


def _sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _truncate_preview(value: str, limit: int = 240) -> str:
    preview = value[:limit]
    return preview + ("..." if len(value) > limit else "")


def _sanitize_hook_value(value: Any, *, key: str = "", depth: int = 0) -> Any:
    if depth > 4:
        return {"type": type(value).__name__}
    if isinstance(value, str):
        if value and (key in {"content", "stdout", "stderr", "old_string", "new_string", "structuredPatch", "raw"} or len(value) > 240):
            return {
                "preview": _truncate_preview(value),
                "chars": len(value),
                "sha256": _sha256_text(value),
                "truncated": len(value) > 240 or key in {"content", "stdout", "stderr", "old_string", "new_string", "structuredPatch", "raw"},
            }
        return value
    if isinstance(value, list):
        if len(value) > 12:
            serialized = json.dumps(value, ensure_ascii=False, sort_keys=True)
            return {
                "items": len(value),
                "sha256": _sha256_text(serialized),
                "preview": [_sanitize_hook_value(item, depth=depth + 1) for item in value[:4]],
                "truncated": True,
            }
        return [_sanitize_hook_value(item, depth=depth + 1) for item in value]
    if isinstance(value, dict):
        sanitized: dict[str, Any] = {}
        for subkey, subvalue in value.items():
            sanitized[subkey] = _sanitize_hook_value(subvalue, key=str(subkey), depth=depth + 1)
        return sanitized
    return value


def sanitize_hook_payload(payload: dict[str, Any]) -> dict[str, Any]:
    return _sanitize_hook_value(payload, depth=0)


def hook_log_message(event_name: str, payload: dict[str, Any]) -> str:
    message = payload.get("tool_name") or payload.get("toolName")
    if message:
        return str(message)
    raw = payload.get("raw")
    if isinstance(raw, str) and raw:
        return f"raw:{_truncate_preview(raw)} sha256={_sha256_text(raw)} chars={len(raw)}"
    return event_name


def log_event(config: dict[str, Any], event_name: str, payload: dict[str, Any]) -> None:
    message = hook_log_message(event_name, payload)
    write_activity_log(
        config,
        {
            "type": "permission_hook",
            "provider": "claude",
            "message": f"{event_name}: {message}",
            "hook_event": event_name,
            "hook_payload": sanitize_hook_payload(payload),
            "ts_local": utc_now(),
        },
    )


def _approval_context(payload: dict[str, Any], config: dict[str, Any]) -> dict[str, Any]:
    return {
        "provider": "claude",
        "task_id": os.environ.get("ORCH_TASK_ID") or payload.get("task_id") or payload.get("taskId"),
        "worker_run_id": os.environ.get("ORCH_RUN_ID"),
        "session_id": payload.get("session_id") or payload.get("sessionId") or os.environ.get("ORCH_SESSION_ID"),
        "tool_use_id": payload.get("tool_use_id") or payload.get("toolUseId"),
        "expires_at": None,
    }


def _decision_response(event_name: str, permission_decision: str, reason: str) -> dict[str, Any]:
    return {
        "hookSpecificOutput": {
            "hookEventName": event_name,
            "permissionDecision": permission_decision,
            "permissionDecisionReason": reason,
        }
    }


def _permission_request_response(
    behavior: str,
    *,
    message: str | None = None,
    updated_input: dict[str, Any] | None = None,
    updated_permissions: list[dict[str, Any]] | None = None,
    interrupt: bool | None = None,
) -> dict[str, Any]:
    decision: dict[str, Any] = {"behavior": behavior}
    if behavior == "allow":
        if updated_input is not None:
            decision["updatedInput"] = updated_input
        if updated_permissions:
            decision["updatedPermissions"] = updated_permissions
    elif behavior == "deny":
        if message:
            decision["message"] = message
        if interrupt is not None:
            decision["interrupt"] = interrupt
    return {
        "hookSpecificOutput": {
            "hookEventName": "PermissionRequest",
            "decision": decision,
        }
    }


def _permission_rule(tool_name: str, tool_input: dict[str, Any]) -> dict[str, Any] | None:
    if not tool_name:
        return None
    if tool_name == "Bash":
        shell_command = tool_input.get("command") or tool_input.get("cmd") or tool_input.get("raw_command")
        if shell_command:
            return {"toolName": "Bash", "ruleContent": str(shell_command)}
    return {"toolName": tool_name}


def _session_allow_updates(tool_name: str, tool_input: dict[str, Any]) -> list[dict[str, Any]]:
    rule = _permission_rule(tool_name, tool_input)
    if not rule:
        return []
    return [
        {
            "type": "addRules",
            "rules": [rule],
            "behavior": "allow",
            "destination": "session",
        }
    ]


def _chatbox_tree_guard_reason(block: dict[str, Any]) -> str:
    """Build the human-readable deny reason for a chatbox guard hit."""
    paths = list(block.get("dirty_paths") or [])
    head = paths[:5]
    extra = ""
    if len(paths) > 5:
        extra = f" (+{len(paths) - 5} more)"
    sample = ", ".join(head) if head else "(no paths)"
    return (
        "Working tree has uncommitted edits on fragile surfaces — "
        f"{sample}{extra}. "
        "Anchor-commit them on a task branch (branch from origin/dev) before "
        "adding more edits. See docs/ops/branch-strategy.md §11 and the "
        "anchor-commit protocol (OPS-GIT-WORKFLOW-004)."
    )


def _maybe_apply_chatbox_tree_guard(
    config: dict[str, Any],
    payload: dict[str, Any],
    tool_name: str,
) -> bool:
    """Run the chatbox tree guard and emit a deny if it fires.

    Returns True when the caller should stop processing the event (the
    hook response has been emitted). Returns False when the caller should
    fall through to the normal PreToolUse flow — either the guard is off,
    not applicable to this tool, in log_only canary mode, or the tree is
    clean.

    Fails open on any unexpected exception: the guard is a safety net, it
    must never break Claude Code's hook pipeline if its own logic crashes.
    """
    try:
        block = check_chatbox_tree_guard(config, tool_name=tool_name)
    except Exception as exc:  # noqa: BLE001 — fail open
        log_event(
            config,
            "PreToolUse",
            {
                **payload,
                "broker_decision": {
                    "decision": "fail_open",
                    "reason": f"chatbox_tree_guard_error: {exc.__class__.__name__}",
                },
                "effective_decision": "fail_open",
                "effective_reason": "chatbox_tree_guard_error",
            },
        )
        return False
    if block is None:
        return False
    log_payload = {
        **payload,
        "broker_decision": {
            "decision": "deny",
            "reason": "chatbox_tree_guard_blocked",
        },
        "effective_decision": "log_only" if block["log_only"] else "deny",
        "effective_reason": "chatbox_tree_guard_blocked",
        "tree_guard": {
            "dirty_paths": list(block.get("dirty_paths") or [])[:5],
            "matched_globs": list(block.get("matched_globs") or []),
            "total_dirty": len(block.get("dirty_paths") or []),
            "log_only": bool(block.get("log_only")),
        },
    }
    log_event(config, "PreToolUse", log_payload)
    if block["log_only"]:
        return False
    emit_hook_response(
        _decision_response("PreToolUse", "deny", _chatbox_tree_guard_reason(block))
    )
    return True


def _matching_approval(
    config: dict[str, Any],
    *,
    session_id: str | None,
    tool_name: str,
    tool_input: dict[str, Any],
) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    state = load_approval_state(config)
    signature = _approval_signature(session_id, tool_name, tool_input)
    pending_match = None
    history_match = None
    for item in state.get("pending", []):
        item_signature = _approval_signature(item.get("session_id"), item.get("tool_name") or "", item.get("tool_input") or {})
        if item_signature == signature:
            pending_match = item
    for item in reversed(state.get("history", [])):
        if item.get("mcp_invocation") and item.get("decision") == "allow":
            continue  # A live prompt's result does not grant future calls.
        item_signature = _approval_signature(item.get("session_id"), item.get("tool_name") or "", item.get("tool_input") or {})
        if item_signature == signature:
            history_match = item
            break
    return pending_match, history_match


def is_orchestrated_session() -> bool:
    """True only inside a worker the supervisor launched.

    Every Claude adapter exports ORCH_RUN_ID into the worker's environment, and
    a hook command inherits the environment of the CLI that fired it, so this
    is the one signal that separates a supervised worker from a person typing
    in a chatbox in the same checkout. The repo-local hook file cannot tell the
    two apart on its own: it applies to every session whose cwd is this
    project.

    Interactive sessions used to take the full broker path. Their deferred
    commands were queued as approvals that no chair review can resolve, since
    they belong to no task and no worker; the chair then retried on every lane,
    each attempt holding the supervisor loop for about two minutes, and the
    person at the keyboard saw either a hang or a denial that their own
    approval in the conversation could not lift. One session produced a
    hundred such approvals in a day. A person already has a permission system:
    Claude Code's own prompt.
    """
    return bool((os.environ.get("ORCH_RUN_ID") or "").strip())


def hook_mode(config: dict[str, Any], event_name: str, payload: dict[str, Any]) -> int:
    orchestrated = is_orchestrated_session()
    if event_name in {"PostToolUse", "PostToolUseFailure"}:
        if not orchestrated:
            return 0
        tool_name = payload.get("tool_name") or payload.get("toolName") or ""
        tool_input = payload.get("tool_input") or payload.get("toolInput") or {}
        session_id = payload.get("session_id") or payload.get("sessionId")
        active_override = find_resume_override(
            config,
            session_id=session_id,
            tool_name=tool_name,
            tool_input=tool_input,
        )
        if active_override:
            consumed = consume_resume_override(
                config,
                approval_id=active_override["approval_id"],
                reason=f"{event_name}:{tool_name}",
            )
            log_event(
                config,
                event_name,
                {
                    **payload,
                    "resume_override": {
                        "approval_id": active_override.get("approval_id"),
                        "consumed_at": consumed.get("resume_override_consumed_at") if consumed else None,
                        "reason": consumed.get("resume_override_consumed_reason") if consumed else None,
                    },
                },
            )
            return 0
        log_event(config, event_name, payload)
        return 0

    if event_name in {"PreToolUse", "PermissionRequest"}:
        tool_name = payload.get("tool_name") or payload.get("toolName") or ""
        tool_input = payload.get("tool_input") or payload.get("toolInput") or {}
        session_id = payload.get("session_id") or payload.get("sessionId")
        set_hook_cwd(payload.get("cwd"))
        # Chatbox tree guard fires before override/approval lookups so a
        # dirty fragile working tree can't be auto-allowed by a prior
        # session approval. Only PreToolUse; PermissionRequest is the
        # user-facing prompt path and the guard already blocked at
        # PreToolUse if applicable.
        if event_name == "PreToolUse" and _maybe_apply_chatbox_tree_guard(
            config, payload, tool_name
        ):
            return 0
        if not orchestrated:
            # A person's tool call: no broker verdict, no approval queued, no
            # response emitted. Claude Code's own permission prompt decides,
            # exactly as it would in a checkout without these hooks.
            return 0
        prompt_owner = os.environ.get("ORCH_MCP_APPROVAL")
        active_override = None if prompt_owner else find_resume_override(
            config,
            session_id=session_id,
            tool_name=tool_name,
            tool_input=tool_input,
        )
        pending_match, history_match = _matching_approval(
            config,
            session_id=session_id,
            tool_name=tool_name,
            tool_input=tool_input,
        )
        decision = evaluate_tool_request(
            tool_name,
            tool_input,
            config,
        )
        # Recognition is not permission to replay an already refused/pending
        # status request. Keep that exact request on its existing approval path.
        command = str(tool_input.get("command") or tool_input.get("cmd") or tool_input.get("raw_command") or "")
        if tool_name == "Bash" and _mentions_status_cli(command) and decision["decision"] == "allow":
            if history_match and history_match.get("decision") == "deny":
                decision = {**decision, "decision": "deny", "reason": approval_denial_message(history_match)}
            elif pending_match:
                decision = {**decision, "decision": "defer", "reason": "This exact status request is still pending approval."}
        effective_decision = decision["decision"]
        effective_reason = decision["reason"]
        matched_approval_id = None
        if prompt_owner:
            # Neither the hook nor a previous command may grant the new prompt.
            if history_match and history_match.get("decision") == "allow":
                history_match = None
            if prompt_owner == "unavailable" and decision["decision"] == "defer":
                decision = {**decision, "decision": "deny", "reason": "Approval prompt unavailable."}

        if event_name == "PermissionRequest":
            if active_override:
                effective_decision = "allow"
                effective_reason = active_override.get("note") or f"Resuming approved {tool_name} request."
                matched_approval_id = active_override.get("approval_id")
                log_event(
                    config,
                    event_name,
                    {
                        **payload,
                        "broker_decision": decision,
                        "effective_decision": effective_decision,
                        "effective_reason": effective_reason,
                        "matched_approval_id": matched_approval_id,
                        "updated_permissions": _session_allow_updates(tool_name, tool_input),
                    },
                )
                emit_hook_response(
                    _permission_request_response(
                        "allow",
                        updated_input=tool_input,
                        updated_permissions=_session_allow_updates(tool_name, tool_input),
                    )
                )
                return 0
            if history_match:
                behavior = "allow" if history_match.get("decision") == "allow" else "deny"
                message = (
                    approval_denial_message(history_match)
                    if behavior == "deny"
                    else history_match.get("note") or decision["reason"]
                )
                effective_decision = behavior
                effective_reason = message
                matched_approval_id = history_match.get("approval_id")
                log_event(
                    config,
                    event_name,
                    {
                        **payload,
                        "broker_decision": decision,
                        "effective_decision": effective_decision,
                        "effective_reason": effective_reason,
                        "matched_approval_id": matched_approval_id,
                    },
                )
                emit_hook_response(_permission_request_response(behavior, message=message))
                return 0
            if decision["decision"] in {"allow", "deny"}:
                behavior = "allow" if decision["decision"] == "allow" else "deny"
                effective_decision = behavior
                effective_reason = decision["reason"]
                log_event(
                    config,
                    event_name,
                    {
                        **payload,
                        "broker_decision": decision,
                        "effective_decision": effective_decision,
                        "effective_reason": effective_reason,
                    },
                )
                emit_hook_response(_permission_request_response(behavior, message=decision["reason"]))
            else:
                # Defer: log it but don't emit a hook response.
                # This lets Claude Code's native approval UI ask the user,
                # instead of silently denying.
                effective_decision = "defer"
                effective_reason = decision["reason"]
                log_event(
                    config,
                    event_name,
                    {
                        **payload,
                        "broker_decision": decision,
                        "effective_decision": effective_decision,
                        "effective_reason": effective_reason,
                    },
                )
                # No emit_hook_response → Claude Code falls through to its own prompt
            return 0

        if active_override:
            effective_decision = "allow"
            effective_reason = active_override.get("note") or f"Resuming approved {tool_name} request."
            matched_approval_id = active_override.get("approval_id")
            log_event(
                config,
                event_name,
                {
                    **payload,
                    "broker_decision": decision,
                    "effective_decision": effective_decision,
                    "effective_reason": effective_reason,
                    "matched_approval_id": matched_approval_id,
                },
            )
            emit_hook_response(_decision_response(event_name, "allow", effective_reason))
            return 0

        if decision["decision"] in {"allow", "deny"}:
            effective_decision = decision["decision"]
            effective_reason = decision["reason"]
            log_event(
                config,
                event_name,
                {
                    **payload,
                    "broker_decision": decision,
                    "effective_decision": effective_decision,
                    "effective_reason": effective_reason,
                },
            )
            emit_hook_response(_decision_response(event_name, decision["decision"], decision["reason"]))
            return 0

        # PreToolUse still enforces policy and emits ask. Only the synchronous
        # prompt will queue and wait, even when Claude omits the tool use ID.
        if not prompt_owner and pending_match is None:
            create_approval(
                config,
                {
                    **_approval_context(payload, config),
                    "tool_name": decision["tool_name"],
                    "tool_input": decision["tool_input"],
                    "risk_class": decision["risk_class"],
                    "suggested_rule": decision.get("suggested_rule"),
                },
            )
        effective_decision = "defer"
        effective_reason = decision["reason"]
        log_event(
            config,
            event_name,
            {
                **payload,
                "broker_decision": decision,
                "effective_decision": effective_decision,
                "effective_reason": effective_reason,
            },
        )
        # PreToolUse accepts allow, deny or ask. "defer" is the broker's own
        # word for "a person must decide", and the harness cannot read it: the
        # tool call stalls until it is torn down as an internal error instead
        # of prompting, taking the worker with it. The sibling path above
        # already defers correctly by letting Claude Code's own prompt ask;
        # "ask" does the same here and carries the reason with it.
        emit_hook_response(_decision_response(event_name, "ask", decision["reason"]))
        return 0

    if not orchestrated:
        return 0
    log_event(config, event_name, payload)
    return 0


def main() -> int:
    args = parse_args()
    config = load_config()

    if args.command == "classify":
        print(classify_command(args.shell_command))
        return 0

    if args.command == "evaluate":
        tool_input = json.loads(args.tool_input_json)
        print(json.dumps(evaluate_tool_request(args.tool_name, tool_input, config), indent=2, ensure_ascii=False))
        return 0

    if args.command == "print-policy":
        print(json.dumps(_verified_claude_policy(config), indent=2, ensure_ascii=False))
        return 0

    if args.command == "remember":
        remember_rule(config, decision=args.decision, rule=args.rule)
        print(json.dumps({"ok": True, "decision": args.decision, "rule": args.rule}, ensure_ascii=False))
        return 0

    payload = hook_payload()
    if args.command == "log-hook":
        log_event(config, args.event_name, payload)
        return 0
    return hook_mode(config, args.event_name, payload)


if __name__ == "__main__":
    raise SystemExit(main())
