"""Decide whether a completed helper still covers a parent's open blocker."""
from __future__ import annotations

import math
import subprocess
from datetime import datetime, timezone
from fnmatch import fnmatchcase
from pathlib import Path
from typing import Any, Mapping

from .dispatch_policy import acceptance_review_snapshot


HELD_RECHECK = "held_recheck"


def _archived_task_ids(board: Mapping[str, Any]) -> set[str]:
    raw = board.get("archived_task_ids") or []
    if isinstance(raw, dict):
        return {str(task_id) for task_id, archived in raw.items() if task_id and archived}
    if isinstance(raw, (list, tuple, set)):
        return {str(task_id) for task_id in raw if task_id}
    return set()


def dependencies_recorded_done(board: Mapping[str, Any], task: Mapping[str, Any]) -> bool:
    """Every dependency is done on the board, or left it as a recorded archive.

    Pruning moves old done cards out of ``tasks`` and keeps only their IDs in
    ``archived_task_ids``. A missing card proves nothing by itself: an ID in
    neither place is unknown and stays unfinished. A card that is on the board
    decides alone, even when an older copy of it was archived.
    """
    statuses = {
        row["id"]: str(row.get("status") or "").lower()
        for row in board.get("tasks") or [] if isinstance(row, dict) and row.get("id")
    }
    archived = _archived_task_ids(board)
    return all(
        statuses[dep] == "done" if dep in statuses else dep in archived
        for dep in task.get("depends_on") or ()
    )


def held_recheck_clock(board: dict[str, Any], task: dict[str, Any]) -> datetime | None:
    """Newest open blocker timestamp (or task last_update when none exist), normalized to UTC."""
    from .chair_policy import open_task_blockers

    rows = open_task_blockers(board.get("blockers"), task["id"])
    stamps = [_timestamp(row.get("created_at")) for row in rows] or [_timestamp(task.get("last_update"))]
    if any(stamp is None for stamp in stamps):
        return None
    return max(stamp.astimezone(timezone.utc) for stamp in stamps if stamp is not None)


def held_recheck_due(
    board: dict[str, Any], task: dict[str, Any], *, now: datetime, min_age_hours: float,
) -> bool:
    """A blocked task whose recorded hold is old enough to verify again.

    A helper that kept its parent blocked reserves its stable ID, so no later
    chair review can look at the same hold a second time. This is only a fresh
    look by the original owner. It never covers an external gate, a release
    hold, a helper task, a parent whose helper is still unfinished, or a merged
    candidate, which has its own acceptance route. The clock is the newest open
    blocker, not last_update: notes and reassignment move last_update without
    anyone checking the hold.
    """
    from .chair_policy import open_task_blockers

    if (isinstance(min_age_hours, bool) or not isinstance(min_age_hours, (int, float))
            or not math.isfinite(min_age_hours) or min_age_hours <= 0):
        return False
    if (task.get("status") != "blocked" or task.get("external_gate") or task.get("merge_sha")
            or task.get("helper_parent") or task.get("auto_generated")
            or task.get("task_class") in ("unblock", "release")
            or task.get("acceptance_review_request") is not None or not task.get("owner")
            or has_unfinished_unblock_helper(board.get("tasks"), task["id"])):
        return False
    if not dependencies_recorded_done(board, task):
        return False
    rows = open_task_blockers(board.get("blockers"), task["id"])
    if any(row.get("kind") == "scope" for row in rows):
        return False
    clock = held_recheck_clock(board, task)
    if clock is None:
        return False
    now_utc = now.replace(tzinfo=timezone.utc) if now.tzinfo is None else now.astimezone(timezone.utc)
    return (now_utc - clock).total_seconds() >= min_age_hours * 3600


def has_unfinished_unblock_helper(tasks: Any, parent_id: str) -> bool:
    """A done or superseded helper has no work left that a parent must wait for."""
    return any(
        isinstance(row, dict) and row.get("task_class") == "unblock"
        and row.get("helper_parent") == parent_id and row.get("status") not in ("done", "superseded")
        for row in tasks or []
    )


def approved_scope_path(board: dict[str, Any], task: dict[str, Any], root: Path) -> str | None:
    """A single pre-authorized file, never a path extracted from worker prose."""
    from .chair_policy import open_task_blockers

    rows = open_task_blockers(board.get("blockers"), task["id"])
    if (len(rows) != 1 or rows[0].get("kind") != "scope" or task.get("status") != "blocked"
            or task.get("task_class", "implementation") != "implementation"
            or task.get("mutates_canonical") is False or task.get("external_gate")
            or task.get("candidate_sha") or task.get("merge_sha") or task.get("helper_parent")
            or task.get("acceptance_review_request") is not None):
        return None
    row = rows[0]
    if (row.get("owner") != task.get("owner") or row.get("waiting_for") != task.get("waiting_for")
            or row.get("message") != task.get("next") or row.get("created_at") != task.get("last_update")):
        return None
    allowed = task.get("auto_scope_extensions")
    path = row.get("scope_path")
    scopes = task.get("write_scopes")
    if (not isinstance(scopes, list) or not scopes or not isinstance(allowed, list)
            or not isinstance(path, str) or path not in allowed
            or not path.startswith(("apps/", "packages/", "tests/"))
            or any(part.startswith(".") or not part for part in path.split("/"))
            or any(char in path for char in "*?[]{}\\:\x00\r\n")):
        return None
    if not dependencies_recorded_done(board, task):
        return None
    for other in {t["id"]: t for t in board.get("tasks", [])}.values():
        if other.get("status") in ("done", "superseded", "cancelled"):
            continue
        patterns = other.get("write_scopes", [])
        if not isinstance(patterns, list):
            return None
        for pattern in patterns:
            if (not isinstance(pattern, str) or not pattern or fnmatchcase(path, pattern)
                    or path.startswith(pattern.rstrip("/") + "/")
                    or ("**" in pattern and path.startswith(pattern.partition("**")[0]))):
                return None
    candidate = root / path
    try:
        # The status checkout can predate a merged test. Never follow a local
        # symlink, a dangling link or a non-directory that masks the Git path.
        entry = root
        for part in candidate.relative_to(root).parts:
            entry = entry / part
            if entry.is_symlink() or (entry != candidate and entry.exists() and not entry.is_dir()):
                return None
        if candidate.exists():
            return path if candidate.resolve(strict=True) == candidate and candidate.is_file() else None
        if not path.startswith("tests/"):
            return None
        if not (root / ".git").exists():
            return None
        blob = subprocess.run(
            ["git", "--literal-pathspecs", "ls-tree", "-z", "refs/remotes/origin/dev", "--", path],
            cwd=root, capture_output=True, timeout=3, check=True,
        ).stdout
        meta, _, name = blob.partition(b"\t")
        if meta.startswith((b"100644 blob ", b"100755 blob ")) and name == path.encode() + b"\0":
            return path
        return None
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
        return None


def _timestamp(value: Any) -> datetime | None:
    try:
        result = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (ValueError, TypeError):
        return None
    return result.replace(tzinfo=timezone.utc) if result.tzinfo is None else result


def parent_resume_blocker(
    status: dict[str, Any], parent: dict[str, Any], helper: dict[str, Any] | None,
) -> str | None:
    """None permits helper-backed resume; a reason requires fresh resolution.

    Explicit Supervisor resumes without a helper remain a separate operation.
    Task last_update is not the blocker clock: notes and reassignment change it.
    """
    if not helper or helper.get("task_class") != "unblock" or helper.get("status") != "done":
        return "helper is not a completed unblock task"
    if helper.get("helper_parent") != parent.get("id"):
        return "helper belongs to a different parent"
    disposition = str(helper.get("resolved_parent_status") or "").lower()
    if disposition and disposition not in {"todo", "backlog", "in_progress"}:
        return f"helper keeps parent {disposition}"
    # Legacy last_update is mutable even after completion (note/progress).
    # Without a resolution clock, the helper cannot prove it covers a blocker.
    completed_at = _timestamp(helper.get("resolved_parent_at"))
    if completed_at is None:
        return "helper has no verifiable parent resolution time"
    from .chair_policy import open_task_blockers

    for blocker in open_task_blockers(status.get("blockers"), parent["id"]):
        blocked_at = _timestamp(blocker.get("created_at"))
        if blocked_at is not None and (completed_at is None or blocked_at > completed_at):
            return "parent has an open blocker newer than the completed helper"
    return None


# Explicit Supervisor-only resume basis for an already reviewed, same-SHA green
# and merged task that was blocked before its acceptance phase. Distinct from
# chair_policy.CANDIDATE_CI_RECOVERED: nothing is re-reviewed or re-merged.
MERGED_RUNTIME_ACCEPTANCE_READY = "merged_runtime_acceptance_ready"


def merged_acceptance_resume_identity(task: dict[str, Any]) -> dict[str, Any] | None:
    """Frozen identity a blocked task must keep to re-enter its acceptance phase.

    Reuses the acceptance-review snapshot rules (independent reviewer, same-SHA
    review and successful CI, full merge SHA) as if the task had reached
    acceptance normally. None means the task has no merged-acceptance route.
    """
    if task.get("status") != "blocked":
        return None
    snapshot = acceptance_review_snapshot({**task, "status": "acceptance"})
    if snapshot is None:
        return None
    required = task.get("required_acceptance")
    evidence = task.get("acceptance_evidence") or {}
    if not isinstance(required, list) or not required or not isinstance(evidence, dict):
        return None
    return {
        **snapshot,
        "owner": task["owner"],
        "candidate_branch": task.get("candidate_branch"),
        "ci_sha": task["ci_sha"],
        "ci_status": task["ci_status"],
        "required_acceptance": list(required),
        "recorded_acceptance": sorted(str(key) for key in evidence),
    }


NOT_APPLICABLE = "not_applicable"


def reviewed_noncanonical_acceptance_resume_identity(task: dict[str, Any]) -> dict[str, Any] | None:
    """Identity for a blocked noncanonical task that already reached acceptance.

    A noncanonical (validation/document) task has no commit to merge: the
    reviewer's approve records candidate, reviewed and merge SHA as
    not_applicable and moves it to acceptance. Recorded acceptance evidence
    proves it got there, since record-acceptance only runs in acceptance.
    Only the Supervisor's board command uses this; the Chair's
    merged_acceptance_resume_context does not.
    """
    if task.get("status") != "blocked" or task.get("mutates_canonical") is not False:
        return None
    if task.get("external_gate") or task.get("task_class") == "release":
        return None
    if any(task.get(key) != NOT_APPLICABLE for key in ("candidate_sha", "reviewed_sha", "merge_sha")):
        return None
    owner, reviewer = task.get("owner"), task.get("reviewer")
    generation = task.get("candidate_generation")
    if any(not isinstance(value, str) or not value.strip() for value in (task.get("id"), owner, reviewer, generation)):
        return None
    if owner == reviewer:
        return None
    required = task.get("required_acceptance")
    evidence = task.get("acceptance_evidence") or {}
    if not isinstance(required, list) or not required or not isinstance(evidence, dict) or not evidence:
        return None
    if not set(evidence) <= set(required) or set(required) <= set(evidence):
        return None
    return {
        "task_id": task["id"],
        "candidate_sha": NOT_APPLICABLE,
        "candidate_generation": generation,
        "reviewed_sha": NOT_APPLICABLE,
        "merge_sha": NOT_APPLICABLE,
        "reviewer": reviewer,
        "owner": owner,
        "mutates_canonical": False,
        "required_acceptance": list(required),
        "recorded_acceptance": sorted(str(key) for key in evidence),
    }


# The candidate fields a resolved acceptance review request names. They are
# copied from acceptance_review_snapshot when the request is made.
_REVIEWED_CANDIDATE_KEYS = ("candidate_sha", "candidate_generation", "merge_sha")


def acceptance_review_request_blocks_resume(request: Any, identity: dict[str, Any]) -> bool:
    """Whether an acceptance review request still stands in the way of a resume.

    A pending request routes the decision to the reviewer and always blocks. A
    declined one never does. A reopened one blocks only while it names the
    candidate being resumed: clear_candidate_evidence keeps a reopened request
    as history when a new candidate replaces the reopened one, so a later,
    independently reviewed and merged candidate is not bound by it. A request
    without a complete candidate identity keeps blocking.
    """
    if request is None:
        return False
    if not isinstance(request, dict):
        return True
    state = request.get("state")
    if state == "declined":
        return False
    if state != "reopened":
        return True
    named = [request.get(key) for key in _REVIEWED_CANDIDATE_KEYS]
    if any(not isinstance(value, str) or not value.strip() for value in named):
        return True
    return named == [identity.get(key) for key in _REVIEWED_CANDIDATE_KEYS]
