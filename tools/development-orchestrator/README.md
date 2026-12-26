# Development Orchestrator

This directory contains the development control plane used to dispatch workers,
observe lane health, and expose the local operations dashboard. It is tooling
for repository development and is not part of the product runtime.

Run its complete test suite from the repository root:

```bash
python3 -m unittest discover -s tools/development-orchestrator -p 'test_*.py'
```

## Ready dispatch and helper claims

The ready dispatcher uses one queue for assigned work and helper claims.
Within a dispatch class and priority, finishing the last dependency of
more ready children ranks first. Existing independent verification tasks
can fill spare helper slots. A running, deferred-retry or pending delivery
reserves its task across roles until the attempt is released.

`ready_dispatcher.helper_claim.task_statuses` opts lanes into claims.
Include `review` for unstarted reviews. Include `acceptance` and set
`acceptance_fallbacks` by display name (for example
`{"Gemini2": ["Gemini"]}`) to move outstanding evidence collection during
a quota pause. This requires a reviewed, green and merged candidate.
Preserve the original reviewer, evidence and instructions. Set
`external_gate` for work awaiting an external event and clear it only
after verifying readiness. Reassignment rechecks the observed task under
the board lock. An optional `target_load_by_lane` map uses lowercase lane
IDs and positive integers to order idle helpers by load divided by target.
The configured hard limits and eligibility rules still apply.

Supervisor may preauthorize a list of exact existing repository paths in
`auto_scope_extensions` when assigning a task. For a single missing path,
the implementation owner saves progress, then uses
`blocker <task-id> "<reason with evidence>" <waiting-for> --scope <path>`.
The dispatcher resumes the original owner only after rechecking the one
open request, unchanged task, dependencies, file and other live write
scopes under the board lock.

`ready_dispatcher.held_recheck` returns an old hold to its original owner
for a fresh look when the chair has no route left, for example because the
completed helper kept the parent blocked. The clock is the newest open
blocker (`min_age_hours`, default 72) and the board resumes at most one task
per `interval_minutes` (default 120). It skips tasks marked `external_gate`,
release holds, helper tasks, merged candidates and paused owners, and grants
no new authorization. Reserve `external_gate` for a physical device, a
payment authorization or a person's own identity. Page acceptance is not an
external gate.

## Claude permission MCP stdio

`claude_permission_prompt_mcp.py` reads and flushes UTF-8 JSON-RPC messages
delimited by newlines, as required by the
[MCP stdio transport specification](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports#stdio).
The first message selects framing for that subprocess session. Existing
`Content-Length` callers retain header-framed responses with UTF-8 byte lengths;
framing cannot change mid-session. Notifications receive no response. Message
bodies are limited to 1 MiB and legacy headers to 8 KiB. Malformed, oversized or
truncated frames close the transport with a diagnostic on stderr and a nonzero
exit; clean EOF exits successfully. Protocol stdout contains only responses.

This codec does not change `evaluate_tool_request`, approval queue decisions,
request-specific `remember=false`, or task/reviewer/candidate/generation fences.
An initialize success grants no approval and does not resume a deferred worker.
Run the hermetic codec, subprocess and decision regressions with:

```bash
python3 -m unittest discover -s tools/development-orchestrator -p 'test_claude_permission_prompt_mcp.py' -v
```

## Reviewed tooling activation boundary

A source fix follows the normal task branch, exact-SHA review, matching CI,
protected merge and task acceptance lifecycle. A running supervisor and its
workers remain pinned to their existing release until coordinated activation;
merging source alone does not repair their loaded tooling.

After review and CI, a maintainer prepares a new detached immutable release
worktree from the merged `origin/dev` commit and verifies its full source SHA
and bridge hash. `bin/release-lifecycle.py --repo-root <canonical-root> activate
<orchestrator-release>` runs that artifact's orchestrator tests, checks integration
branch reachability, and atomically updates the `active` selector with an audit
record. `systemd/drts-supervisor-release-pointer.conf` selects that release on
service startup. Existing processes still require a separately coordinated safe
transition and fresh initialize/approval evidence. Never edit an active release
in place. A bounded codec repair does not authorize activation, supervisor
restart, worker termination, config changes or product deployment; record the
old release identity and outstanding maintainer continuation when it stays live.

### Idle recovery and unattended tooling updates

When the ready dispatcher has no active worker, delivery, maintenance hold or
chair review, it starts a five-minute idle clock. The existing dispatch loop
still handles dependencies, authorized single-file scopes and eligible quota
fallbacks on every pass. A missing test file in the status checkout can be
matched to a regular blob at the exact pre-authorized path in origin/dev.
The board lock rechecks conflicts. No path is inferred from task prose.

After five uninterrupted idle minutes the dispatcher rechecks one explicit
candidate CI wait against the live PR. Workers, deliveries, maintenance,
disabled dispatch, disk holds and successful scope grants restart the clock.
The read-only check logs new successful observations as `idle_ci_observed`.
The GitHub bus records CI evidence. Only an explicit Chair decision can
restore the original review handoff. That path rechecks GitHub and compares
the task snapshot, dependencies and open blockers under the board lock.
An independent system hold keeps the task blocked even after CI recovers,
including when the owner reports the first CI wait after the hold.
A failed Chair launch can be reconsidered when a lane returns. See
`idle_recovery_checked` and `deadlock_recovery.idle` for the last check.

Unattended activation is off by default. Set the local supervisor option
`auto_activate_reviewed_tooling` to true and restart via the reviewed release
procedure. An eligible ORCH- tooling task must still be in acceptance with
only active_release_dispatch_verified outstanding. Its review_ci_merge proof
must identify an independent approval receipt and the exact merged tree.
The dispatcher skips malformed receipts and continues checking other tasks.
The transient drts-tooling-activation unit invokes the reviewed subcommand of
release-lifecycle. It checks PR head, dev merge, CI, tool-only changes, release
lineage, detached tree, isolated suite and approval broker before taking the
tick lock. Both paths of a rename must stay inside the tooling directory.
After stopping the idle supervisor, the controller confirms the stopped PID
and rechecks the task, opt-in, workers, queues and current tooling version.
It verifies the target path, detached SHA and clean tooling tree again
before selection, holding the board, approval and event queue locks.
If the target has changed and the stopped identity still matches, it keeps
the previous selector and starts the previous service. A replacement PID
takes priority over pending work. Once the controller sees a replacement,
it leaves the service and selector alone even if that process later exits.

Activation requires the launched PID and an advancing heartbeat. An exit
ends the health check immediately so an idle failed launch can be stopped
before systemd retries. If the first MainPID read is zero, recovery requires
the original stopped state and an absent supervisor PID file. Before rollback,
the controller checks the startup identity, independent worker units and
queues even when the supervisor has exited. In-flight work or uncertain
identity requires operator review. A crash can leave the original shutdown
PID in state. The restored service must still publish its own PID and an
advancing heartbeat. No automatic acceptance evidence is written.

Check the release-lifecycle audit, the unit journal and the board to follow a
deferred attempt. Each merge SHA gets one automatic attempt, recorded in
`deadlock_recovery.release_attempts` even if launch fails. The same idle
pass still checks CI waits. Use manual activation for a coordinated retry,
a multi-component merge or an installation whose approval receipt expired.

## Scratch space

Worker leftovers in the shared temp directory belong to the supervisor. Do not
add host timers or scripts for them; change `supervisor.scratch_cleanup`.

- Each worker launch gets its own `TMPDIR` (`/tmp/orch-<id>`). It is removed
  `run_dir_idle_hours` after the last change once the run is over.
- Every `interval_seconds` the supervisor starts `bin/scratch-cleanup.py`,
  which removes other top-level entries idle for `idle_hours`. Entries that a
  process uses and linked git worktrees are always kept. Unsaved git work and
  paths named in the board or runtime state are kept until
  `protected_idle_hours`. `exclude` adds name patterns to the built-in list.
- The newest `pytest_keep_runs` pytest runs are kept.
- With `docker_volumes` configured, the same run also removes unnamed Docker
  volumes that no container refers to, `min_age_hours` after their creation.
  These are what `docker rm -f` leaves of a test database; `docker rm -fv`
  leaves nothing. Named volumes, volumes of stopped containers and volumes an
  open card mentions are always kept. `exclude` takes volume name patterns.
- With `docker_build_cache` configured, it also drops build cache that no build
  has used for `min_idle_hours`. Images, containers and volumes are not touched;
  the next build of something idle for that long takes longer.

The section is off when absent and is read at supervisor start. The last result
is `disk_guard.scratch_cleanup` in the runtime state, and removed entries are
listed in `.orchestrator/scratch-cleanup/<date>.jsonl`. To preview the policy
without deleting anything:

    python3 tools/development-orchestrator/bin/scratch-cleanup.py --config .orchestrator/config.json

## CI boundary

Pull requests to `dev` that change only development-orchestrator paths or
documentation use the tool-only CI path. That path runs the orchestrator test
suite and the stable aggregate checks while skipping product build, product
test, and product E2E jobs.

Mixed changes, unknown paths, workflow or classifier changes, pushes, and pull
requests to other base branches fail closed to the full product CI path. The
canonical branch policy and required checks are documented in
[`docs/ops/branch-strategy.md`](../../docs/ops/branch-strategy.md).
