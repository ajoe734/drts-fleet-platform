"""Policy and safe handover for reviewed tooling. Called by release-lifecycle only."""
from __future__ import annotations

from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from time import sleep

from common import hold_jsonl_lock
from control_plane.domain.chair_policy import open_task_blockers, validate_string_list
from control_plane.domain.dispatch_policy import acceptance_review_snapshot
from control_plane.domain.worker_lifecycle import is_active_worker
from control_plane.infra.approval_repo import ApprovalRepository
from control_plane.infra.task_board_repo import task_board_transaction

PACKAGE = "tools/development-orchestrator"
UNIT = "drts-supervisor.service"


def reviewed_release(task: dict) -> str | None:
    previous_owners = task.get("previous_owners", [])
    if (task.get("phase") != "Tooling" or not str(task.get("id")).startswith("ORCH-")
            or task.get("external_gate") or task.get("acceptance_review_request")
            or task.get("task_class") != "implementation"
            or not validate_string_list(previous_owners) or task.get("reviewer") in previous_owners
            or not acceptance_review_snapshot(task)):
        return None
    evidence = task.get("acceptance_evidence")
    gates = task.get("required_acceptance")
    if (not isinstance(evidence, dict) or not validate_string_list(gates)
            or set(gates) - set(evidence) != {"active_release_dispatch_verified"}):
        return None
    proof = evidence.get("review_ci_merge")
    if (not isinstance(proof, dict) or proof.get("base") != "dev"
            or not isinstance(proof.get("tree"), str) or not re.fullmatch(r"[0-9a-f]{40}", proof["tree"])
            or not str(task.get("pr_url")).startswith(
                "https://github.com/ajoe734/drts-fleet-platform/pull/")):
        return None
    for k in ("candidate_sha", "candidate_generation", "reviewed_sha", "reviewer", "ci_sha",
              "ci_status", "merge_sha", "pr_url"):
        if not task.get(k) or task[k] != proof.get(k):
            return None
    run_id = proof.get("review_run")
    outcomes = task.get("worker_outcomes")
    if not isinstance(run_id, str) or not run_id.strip() or not isinstance(outcomes, dict):
        return None
    receipt = outcomes.get(run_id)
    if (not isinstance(receipt, dict) or receipt.get("command") != "approve" or receipt.get("outcome") != "advanced"
            or receipt.get("role") != "reviewer" or receipt.get("agent") != task["reviewer"]
            or any(receipt.get(k) != task[k] for k in ("candidate_sha", "candidate_generation"))):
        return None
    return task["merge_sha"]


def idle(state, approvals):
    return (not any(is_active_worker(w) for w in state["workers"].values())
            and not state["queue"]["events"] and not approvals["pending"]
            and not state.get("chair_review", {}).get("active_review")
            and not any(x.get("kind") == "maintenance" for x in state["provider_pauses"].values())
            and not state.get("disk_guard", {}).get("dispatch_blocked")
            and state["supervisor"]["focus_mode"] == "execution")


def run(*args, cwd=None, timeout=35, env=None):
    return subprocess.check_output(args, cwd=cwd, env=env, timeout=timeout, text=True).strip()


def require(ok, label):
    if not ok:
        raise RuntimeError(label)


def check_git(root, source, task):
    def git(*args):
        return run("git", *args, cwd=root)
    head = reviewed_release(task)
    require(head, "review no longer current")
    candidate = task["candidate_sha"]
    tree = task["acceptance_evidence"]["review_ci_merge"]["tree"]
    # dev uses squash merges. Bind the GitHub PR to both full SHAs and
    # verify tree identity below, independent of merge topology.
    pr = json.loads(run("gh", "pr", "view", task["pr_url"], "--json",
                       "url,baseRefName,state,headRefOid,mergeCommit", cwd=root))
    require(pr["url"] == task["pr_url"] and pr["state"] == "MERGED" and pr["baseRefName"] == "dev"
            and pr["headRefOid"] == candidate and pr["mergeCommit"]["oid"] == head, "PR identity")
    checks = json.loads(run("gh", "pr", "checks", task["pr_url"], "--json", "bucket,name", cwd=root))
    require(checks and all(j["bucket"] in ("pass", "skipping") for j in checks)
            and any(j["name"] == "orchestrator-tests" and j["bucket"] == "pass" for j in checks),
            "required checks")
    require(git("rev-parse", head + "^{tree}") == git("rev-parse", candidate + "^{tree}") == tree,
            "merged tree does not match reviewed tree")
    git("merge-base", "--is-ancestor", head, "origin/dev")
    current = run("git", "rev-parse", "HEAD", cwd=source)
    git("merge-base", "--is-ancestor", current, head)
    check_current_tooling(root, head)
    require(git("rev-parse", current + ":" + PACKAGE) == git("rev-parse", head + "^1:" + PACKAGE),
            "intervening tooling requires coordinated release")
    # Report moves as deletion + addition. NUL-delimited status/path pairs
    # preserve both paths verbatim, including whitespace in file names.
    paths = git("diff", "--no-renames", "--name-status", "-z", head + "^1", head).split("\0")[1::2]
    require(paths and all(p.startswith(PACKAGE + "/") for p in paths), "not tooling only")
    return head


def control(*args):
    return run("systemctl", "--user", *args, timeout=55)


def pid():
    return int(control("show", UNIT, "-p", "MainPID", "--value"))


def load(file):
    return json.loads(file.read_text())


@contextmanager
def selection_transaction(root):
    # The tick lock does not cover CLI and broker writers. Shutdown itself
    # reads the event queue, so acquire these locks only after stop returns.
    # Match prune_stale_approvals, which reads the queue under approval.lock.
    d = root / ".orchestrator"
    with (task_board_transaction(root / "ai-status.json"),
          ApprovalRepository(d / "approval-queue.json").lock(),
          hold_jsonl_lock(d / "event-queue.jsonl")):
        yield


def check_work(root, state):
    """Independent workers and pending deliveries can outlive MainPID."""
    d = root / ".orchestrator"
    require(not control("list-units", "--no-legend", "--plain", "--state=active,activating,deactivating",
                        "drts-worker-*"), "live worker unit")
    require(idle(state, load(d / "approval-queue.json")), "busy")
    require(not (d / "event-queue.jsonl").read_text().strip(), "pending delivery")


class SupervisorChanged(RuntimeError):
    """A different service instance was observed. Only an operator may intervene."""


def recorded_pid(root):
    try:
        return (root / ".orchestrator/supervisor.pid").read_text().strip()
    except FileNotFoundError:
        return None


def check_stopped_identity(root, live, *expected_pids):
    if (live["pid"] is not None or pid() != 0 or live.get("last_pid") not in expected_pids
            or recorded_pid(root) is not None):
        raise SupervisorChanged("different supervisor during shutdown")


def check_source_identity(root, expected_pid, *, stopped=False):
    state = load(root / ".orchestrator/state.json")
    live = state["supervisor"]
    if stopped:
        check_stopped_identity(root, live, expected_pid)
    elif (live["pid"] != expected_pid or pid() != expected_pid
          or recorded_pid(root) not in (None, str(expected_pid))):
        raise SupervisorChanged("different supervisor")
    return state


def check_idle(root, expected_pid, task, *, stopped=False):
    # A busy original service can be restarted after a cancelled switch.
    # A replacement must never take that recovery path, even when busy.
    state = check_source_identity(root, expected_pid, stopped=stopped)
    check_work(root, state)
    board = load(root / "ai-status.json")
    rows = {row["id"]: row for row in board["tasks"]}
    require(rows.get(task["id"]) == task and all(rows.get(k, {}).get("status") == "done"
            for k in task.get("depends_on", [])), "task changed")
    require(not open_task_blockers(board["blockers"], task["id"]), "blocked")
    require(reviewed_release(task), "review changed")
    require(load(root / ".orchestrator/config.local.json").get("supervisor", {}).get(
        "auto_activate_reviewed_tooling") is True, "activation disabled")


def check_startup_identity(root, live, previous_pids, launched, *, stale_pid=None):
    """Allow a missing first tick or clean exit, but never a replacement."""
    if launched == 0:
        # Type=simple may exit before the first MainPID query. Only the
        # original stopped state, with no PID file, is safe to recover.
        check_stopped_identity(root, live, *previous_pids)
        return 0, False
    current = pid()
    if (not launched or launched in previous_pids or current not in (0, launched)
            or live["pid"] not in (None, launched, stale_pid)
            or live.get("last_pid") not in (None, launched, *previous_pids)):
        raise SupervisorChanged("different supervisor")
    recorded = recorded_pid(root)
    if recorded not in (None, str(launched)) and not (stale_pid and recorded == str(stale_pid)):
        raise SupervisorChanged("different supervisor PID file")
    return current, current == live["pid"] == launched and recorded == str(launched)


def check_rollback(root, old_pid, launched, *, stopped=False):
    path = root / ".orchestrator/state.json"
    state = load(path)
    check_startup_identity(root, state["supervisor"], (old_pid,), launched)
    check_work(root, state)
    current, _ = check_startup_identity(root, load(path)["supervisor"], (old_pid,), launched)
    if stopped and current:
        raise SupervisorChanged("supervisor still running")


def check_health(root, old_pid, target, launched, *, failed_pid=None):
    path = root / ".orchestrator"
    # Only graceful shutdown writes last_pid. A crash can leave both the
    # original shutdown record and the failed process's files until the
    # restored supervisor publishes its own PID and first tick.
    previous_pids = (old_pid, failed_pid) if failed_pid else (old_pid,)
    first = None
    for _ in range(45):
        if launched:
            sleep(1)
        live = load(path / "state.json")["supervisor"]
        current, ready = check_startup_identity(root, live, previous_pids, launched, stale_pid=failed_pid or None)
        # Do not sleep through RestartSec and mistake a retry for a takeover.
        require(current, "no fresh supervisor heartbeat (supervisor exited)")
        if ready:
            failed_pid = None
            stamp = live["last_heartbeat_at"]
            if first and stamp > first:
                require((root / ".artifacts/releases/active").resolve() == target, "selector changed")
                return launched, stamp
            first = first or stamp
    raise RuntimeError("no fresh supervisor heartbeat")


def isolated_environment(root, target, sandbox):
    # The status checkout can be dirty and its local branch stale. No test
    # reads live state or writes a worker's checkout.
    run("git", "clone", "--quiet", "--shared", "--no-checkout", root, sandbox, timeout=90)
    head = run("git", "rev-parse", "HEAD", cwd=target)
    run("git", "checkout", "--quiet", "--detach", head, cwd=sandbox, timeout=90)
    default = run("git", "symbolic-ref", "refs/remotes/origin/HEAD", cwd=root)
    run("git", "update-ref", default, run("git", "rev-parse", default, cwd=root), cwd=sandbox)
    run("git", "symbolic-ref", "refs/remotes/origin/HEAD", default, cwd=sandbox)
    env = {**os.environ, "PYTHONDONTWRITEBYTECODE": "1", "PYTHONPATH": str(target / PACKAGE)}
    for key in ("ORCH_STATUS_ROOT", "AI_STATUS_ROOT", "ORCH_CANONICAL_ROOT", "ORCH_WORKSPACE_ROOT"):
        env[key] = str(sandbox)
    return env


def bridge(target, root):
    requests = [{"jsonrpc": "2.0", "id": 1, "method": "initialize",
                 "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                            "clientInfo": {"name": "release-check", "version": "1"}}},
                {"jsonrpc": "2.0", "method": "notifications/initialized"},
                {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}]
    proc = subprocess.run([sys.executable, "-B", target / PACKAGE / "claude_permission_prompt_mcp.py",
                           "--config", root / ".orchestrator/config.json"], timeout=12, check=True,
                          text=True, cwd=root, input="".join(json.dumps(m) + "\n" for m in requests),
                          capture_output=True, env={**os.environ, "ORCH_STATUS_ROOT": str(root),
                          "AI_STATUS_ROOT": str(root), "PYTHONPATH": str(target / PACKAGE)})
    replies = {m.get("id"): m for m in map(json.loads, proc.stdout.splitlines())}
    require(replies[1]["result"]["serverInfo"]["name"] == "orchestrator_approval_broker"
            and "approval_prompt" in {t["name"] for t in replies[2]["result"]["tools"]}, "bridge unavailable")


def verify_tree(target, head):
    require(target.resolve() == target
            and run("git", "rev-parse", "--show-toplevel", cwd=target) == str(target)
            and run("git", "rev-parse", "HEAD", cwd=target) == head
            and run("git", "rev-parse", "--abbrev-ref", "HEAD", cwd=target) == "HEAD"
            and not run("git", "status", "--porcelain", "--ignored", "--untracked-files=all",
                        "--", PACKAGE, cwd=target), "release drift")


def check_current_tooling(root, head):
    require(run("git", "rev-parse", "origin/dev:" + PACKAGE, cwd=root)
            == run("git", "rev-parse", head + ":" + PACKAGE, cwd=root), "newer tooling merged")


def activate_reviewed(args, lifecycle):
    """One transient operation. Only the fixed service on this host is eligible."""
    import tempfile
    root = args.repo_root
    active = args.releases_dir / "active"
    source = Path(__file__).resolve().parents[4]
    require(active.resolve() == source and root / ".artifacts" == args.artifact_root, "wrong checkout")
    require(args.pid > 0, "missing supervisor PID")
    task = next(t for t in load(root / "ai-status.json")["tasks"] if t["id"] == args.task)
    old_pid = args.pid
    check_idle(root, old_pid, task)
    head = check_git(root, source, task)
    target = args.releases_dir / ("orchestrator-" + head[:12])
    require(target != source and target.resolve() == target, "stale release")
    if not target.exists():
        run("git", "worktree", "add", "--detach", "--lock", "--reason", "Reviewed tooling release",
            target, head, cwd=root, timeout=90)

    verify_tree(target, head)
    with tempfile.TemporaryDirectory(dir=root / ".local", prefix="release-test-") as tmp:
        env = isolated_environment(root, target, Path(tmp) / "status")
        ok, detail = lifecycle.verify_release(target, root, "origin/dev", env=env)
        require(ok, detail)
    verify_tree(target, head)
    bridge(target, root)
    require(head == check_git(root, source, task), "review changed")
    # Same lock as the supervisor tick. A new delivery during validation
    # cancels the switch. Never wait for a worker or stop an occupied unit.
    with (root / ".orchestrator/rollover.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        require(active.resolve() == source and head == reviewed_release(task), "stale target")
        check_current_tooling(root, head)
        check_idle(root, old_pid, task)
        switch_and_check(args, lifecycle, source, target, lock, detail, task)


def switch_and_check(args, lifecycle, source, target, lock, detail, task):
    root = args.repo_root
    active = args.releases_dir / "active"
    selected = False
    launched = None
    # Work checks and selector updates can take time. Recheck identity at
    # the point of each service operation, including a cancelled switch.
    check_source_identity(root, args.pid)
    try:
        control("stop", UNIT)
        with selection_transaction(root):
            require(active.resolve() == source, "selector changed")
            check_idle(root, args.pid, task, stopped=True)
            check_current_tooling(root, task["merge_sha"])
            verify_tree(target, task["merge_sha"])
            check_source_identity(root, args.pid, stopped=True)
            lifecycle.select_release(args, target, verified=True, expected=source.name)
            selected = True
        check_source_identity(root, args.pid, stopped=True)
        # Type=simple publishes MainPID before the first tick writes state.
        control("start", UNIT)
        launched = pid()
        fcntl.flock(lock, fcntl.LOCK_UN)
        new_pid, heartbeat = check_health(root, args.pid, target, launched)
        lifecycle._audit(args, {"mode": "healthy", "task": args.task, "ts": lifecycle.now(),
                                "release": target.name, "pid": new_pid, "heartbeat": heartbeat, "tests": detail})
    except SupervisorChanged:
        # A later clean exit cannot make a previously observed replacement
        # safe to stop, roll back or restart.
        raise
    except Exception:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if selected:
            require(active.resolve() == target, "selector changed")
            check_rollback(root, args.pid, launched)
            # Cancel a pending systemd restart even if the process has exited.
            control("stop", UNIT)
            with selection_transaction(root):
                check_rollback(root, args.pid, launched, stopped=True)
                require(active.resolve() == target, "selector changed")
                lifecycle.select_release(args, source, verified=False, expected=target.name)
                check_rollback(root, args.pid, launched, stopped=True)
        else:
            check_source_identity(root, args.pid, stopped=True)
        if active.resolve() == source and not pid():
            fcntl.flock(lock, fcntl.LOCK_UN)
            control("start", UNIT)
            check_health(root, args.pid, source, pid(), failed_pid=launched)
        raise
