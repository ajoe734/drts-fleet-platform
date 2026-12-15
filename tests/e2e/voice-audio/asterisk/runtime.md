# Controlled start/stop for one isolated Asterisk process, wired to readiness

`VOICE-E2E-ASTERISK-001-DEV-2` under `VOICE-E2E-ASTERISK-001`
([execution plan](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)
§2/§4 A0). The original card keeps its own delivery and external hosted
acceptance; this card only adds an independently verifiable, offline-tested
process-control entry point for `runtime.mjs`. It never starts, configures or
loads Asterisk, PJSIP, ARI, a listener or a container, and never changes the
original card, its candidate, `sip-ua-spike/`, `readiness.mjs`, the PBX
release build or any workflow. Every test in `runtime.test.mjs` runs entirely
offline against an injected process double; none starts a real process on
this or any other machine.

## What this module is

`runtime.mjs` exports `startRuntime(request)`, `stopRuntime(runNamespaceHash)`
and `cancelRuntime(runNamespaceHash)` — the single control entry point
`VOICE-E2E-COMPOSE-001`'s run entry point calls to bring up and tear down one
isolated Asterisk process for one round, and a read-only
`inspectRuntime(runNamespaceHash)` for status queries. It never decides on
its own what command to run, what package is pinned, or what counts as a
passing version or module set — those all come from the caller (an
attestation) or from `readiness.mjs` (a judgment this module reuses, not
redefines).

## Reuse boundary

- **Module and version pins, and the build/pre-start verdict, are
  [`readiness.mjs`](./readiness.mjs)'s job.** `startRuntime` calls its
  exported `checkBuild` and `checkPreStart` directly on the caller's `build`
  attestation and on whatever pre-start evidence the injected driver's
  `probePreStart` eventually observes. This module never re-implements the
  `PINS` comparison, the required-module-set check, or the timing-test
  bounded-wait invariant; a version, module or timing mismatch always
  produces exactly the `fail` reasons `readiness.mjs` would produce for the
  same evidence.
- **`build.preflightExitCode` stays `verify_capture.py`'s attestation, not a
  live call.** Per `readiness.mjs`'s own README, `verify_capture.py
--preflight-package-only` running against the pinned `#3866` package and
  exiting `0` is the caller's job before it ever calls `startRuntime`; this
  module (like `readiness.mjs`) only reads that attestation through
  `checkBuild`. It never shells out to Python, never opens the PBX archive,
  and never re-derives an archive/manifest/ELF digest.
- **What to spawn, and how to tell when Asterisk itself is pre-start ready,
  belong to the caller's injected `driver`, not to this module.** `startRuntime`
  never builds a command line, a config path or an ARI/PJSIP probe; it only
  calls `driver.spawn()` and polls `driver.probePreStart(child)`. The actual
  isolated hosted process, its real readiness probe, and the in-call/post
  -hangup phases `readiness.mjs` also judges remain
  `VOICE-E2E-ASTERISK-001`'s own delivery, wired in by `VOICE-E2E-COMPOSE-001`.

## Request contract

```js
startRuntime({
  isolation: {
    environment: "isolated_hosted", // the only value this module accepts
    runNamespaceHash,                // 64-hex; binds this process to one round
    candidateSha,                    // 40-hex
  },
  build, // passed through unexamined to readiness.mjs's checkBuild
  driver: {
    spawn(),                 // required; returns an EventEmitter-like handle
                              // with once(event, cb), removeListener(event, cb)
                              // and kill(signal)
    probePreStart(child),    // required; undefined while not yet observed,
                              // or a readiness.mjs preStart-shaped record once it is
    now(),                   // optional; default Date.now
    sleep(ms),                // optional; default a real setTimeout wait
    pollIntervalMs,           // optional; default 50
    stopGraceMs,               // optional; default 3000 — SIGTERM-to-SIGKILL grace
  },
  readyTimeoutMs,    // required; bounds the pre-start wait
  stopTimeoutMs,      // optional; default readyTimeoutMs — bounds stopGraceMs
});
```

A malformed `isolation`, `driver` or timeout (wrong shape, a non-isolated
`environment`, a missing driver function) throws `EvidenceError` from
`tests/e2e/voice-audio/evidence/format.mjs` — this is the caller's own wiring
bug, not a round outcome. `build` is passed through unexamined: a missing or
malformed value is **not** a thrown error, it is the same `build_rejected`
outcome `checkBuild`'s own `missing_evidence`/`fail` status produces for any
other caller.

## Namespace, resource and status invariants

- **A `runNamespaceHash` is a single-use identity for exactly one process.**
  Once `startRuntime` has registered a namespace — whether it went on to
  `ready`, `failed` or `cancelled` — no later `startRuntime` call may reuse
  that hash; it is rejected as `namespace_already_used` without calling
  `driver.spawn()` a second time. This is what keeps one round from ever
  adopting or restarting a process that belongs to a different round.
- **A `driver.spawn()` handle must be new to this round, or it is rejected
  before anything ever touches it.** `startRuntime` tracks every process
  handle it has ever taken ownership of, across every namespace this module
  instance has ever registered (`claimedProcesses`). A driver that returns an
  existing, foreign-round, or otherwise reused handle gets `failed` /
  `process_handle_reused` — no listener is attached and no signal is ever
  sent to that handle, so a buggy or malicious driver can never make this
  round terminate (or adopt) a process that belongs to a different round.
  See the F1 fix below.
- **`stopRuntime` and `cancelRuntime` only ever act on the process handle
  this module itself obtained from `driver.spawn()` for that exact
  namespace.** Neither function accepts or discovers an external PID; a
  namespace hash this module never registered (including a hash reused
  across rounds by mistake) is rejected as `unknown_namespace`, and the two
  functions never touch any entry but the one keyed by the hash they were
  given — see `runtime.test.mjs`'s cross-namespace isolation test.
- **Every resource is released exactly once, and never signalled after its
  exit is already known.** `attachExitTracking` records a process's
  exit/error exactly once, permanently, for the entry's whole lifetime — not
  only while one particular wait is in flight. `release()` is memoized on
  `entry.releasePromise`, set synchronously before any `await`, so a
  duplicate `stopRuntime` call, a `cancelRuntime` racing a late failure, and
  a cancellation landing immediately after a passing pre-start probe all
  converge on exactly one termination attempt and share its one outcome.
  `terminate()` never re-sends SIGTERM/SIGKILL once an exit is already
  recorded, including one recorded before `terminate()` was ever called. See
  the F2 and F5 fixes below.
- **Every bounded wait can actually be interrupted, and a late result can
  never retroactively become a success.** `boundedWait`/`pollForObserved`
  race the injected `probePreStart` call itself — never a bare
  `await probe()` — against this round's own exit observation, a
  promise-based cancel signal, and the deadline; a `probePreStart` call
  whose returned promise never settles at all is still bounded by a real,
  driver-independent backstop timer. A probe that only resolves after the
  deadline has passed, or that lets the process exit as a side effect before
  returning a value, is treated as a timeout/failure, never as `ready`. See
  the F3 and F4 fixes below.
- **Status only ever moves forward, and only ever settles once.** `starting`
  -> one of `ready`, `failed`, `cancelled`; `ready` -> `stopped`/`failed`.
  `settleStarting` commits the first terminal result written for a
  `starting` entry and makes every later, differently-computed result for
  that same entry read back the one that actually won — so a cancellation
  racing a success, or two concurrent `stopRuntime`/`cancelRuntime` calls on
  the same entry, always agree. `cancelRuntime` is a no-op once a runtime has
  left `starting` (in particular, it never stops an already-`ready` process
  — that is `stopRuntime`'s job); `stopRuntime` refuses a runtime still
  `starting` (`not_ready` — use `cancelRuntime` instead), and both functions
  return the already-known terminal result on a duplicate call rather than
  erroring. If the process does not confirm its exit within this round's
  `stopTimeoutMs`, the settled status is `failed` (`cancel_timeout` /
  `stop_timeout`), never a false `cancelled` / `stopped`.

## Offline verification

```sh
d=tests/e2e/voice-audio/asterisk
timeout 30s node --test --test-reporter=spec "$d/runtime.test.mjs"
timeout 60s node --test tests/e2e/voice-audio/*/*.test.mjs tests/fixtures/voice-audio-e2e/*.test.mjs
timeout 90s python3 -B tools/ci/check_test_coverage.py
timeout 25s node_modules/.bin/prettier --check "$d/runtime.mjs" "$d/runtime.test.mjs" "$d/runtime.md"
timeout 60s node_modules/.bin/eslint "$d/runtime.mjs" "$d/runtime.test.mjs"
git fetch origin dev && git diff --check origin/dev...HEAD
timeout 15s python3 -B tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
```

36 Node tests (`node --test`) cover the original 25 cases (a happy-path start
reaching `ready`; build rejection never spawning a process; environment/driver
/namespace-hash shape rejection without spawning; single-use-namespace
rejection; a bounded ready timeout; pre-start rejection releasing the
process; partial failure from an unexpected exit, a process error, and a
spawn-time throw; cancellation — including one landing immediately after a
passing probe — and its no-op after `ready`; duplicate stop and delayed-exit
SIGKILL escalation; `stopRuntime` refusing a still-starting namespace; and
cross-namespace isolation), plus 11 new regression cases added against the
retained-rejection findings below: a reused/foreign-round process handle
(F1); no signal sent to an already-exited process, and a bounded
`stop_timeout` instead of hanging (F2); a `probePreStart` that never
resolves being bounded by both the deadline and a cancellation, a probe that
resolves only after the deadline being rejected as a timeout, and a probe
that lets the process exit before returning a value being rejected as a
failure (F3); a `probePreStart` that throws synchronously or returns a
rejected promise being treated as a bounded failure instead of hanging or
throwing uncaught (F4); and two concurrent `stopRuntime` calls, and two
concurrent `cancelRuntime` calls, on the same entry resolving to the exact
same result object (F5). All 512 tests across
`tests/e2e/voice-audio/*/*.test.mjs` and `tests/fixtures/voice-audio-e2e/*.test.mjs`
pass with this module's fixes (was 501 before this round's 11 additions).
Prettier and ESLint both ran clean against the new files in this worktree.

## Retained-rejection fixes (Codex2 review on `f523a25dba9378c5edd08de4ef57a618d1d17bc9`)

This candidate was returned once already; the findings below (F1-F5 in
`runtime.mjs`/`runtime.test.mjs`, F6 in commit trailers/CI) are kept here per
[AI_COLLABORATION_GUIDE.md §0.7](../../../../AI_COLLABORATION_GUIDE.md). Every
row cites the rejected SHA's own code, the fix's new location, and the
regression that proves the old behavior is gone.

| Finding                                                                                                                                                                                                                                                       | Rejected-SHA basis (`f523a25d`)                                                                                                                                                                                                                       | Old repro -> fixed result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Command / evidence                                                                                                                                                                                                                                                                                                                                                | Unverified / limits                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1 cross-round mis-termination: a driver handing back one round's already-claimed `spawn()` handle to another round let that other round's `stop`/`cancel` signal (or readiness judgment) land on the wrong round's process.                                  | `runtime.mjs:48-56,160,207-219,295-304` only checked the caller's own `isolated_hosted`/namespace claims, never whether the `spawn()` handle itself was new.                                                                                          | Repro: `startRuntime(nsA)` reaches `ready` on `sharedProcess`; `startRuntime(nsB)` with its own valid build/namespace but a driver returning that same `sharedProcess`. Old shape: nsB would probe/signal nsA's process. Fixed: nsB gets `failed`/`process_handle_reused` before any listener/signal touches `sharedProcess`; nsA is unaffected and still independently stoppable.                                                                                                                                                                                                                                  | `timeout 30s node --test --test-reporter=spec tests/e2e/voice-audio/asterisk/runtime.test.mjs` -> exit 0, test "startRuntime rejects a process handle already claimed under another namespace, without signalling it" passes; fix at `runtime.mjs:84` (`claimedProcesses`) and `runtime.mjs:405-420`.                                                             | None — both the rejection and nsA's continued independent lifecycle are exercised offline.                                                                                                                                                                                                          |
| F2 exit/stop with no upper bound: an already-exited process could still receive TERM/KILL, and a process that never confirms exit left `stopRuntime`/`cancelRuntime` unbounded.                                                                               | `runtime.mjs:104-137,221-249,265-274`: exit/error listeners were attached only for the in-flight wait window and removed afterward; `terminate()` unconditionally sent SIGTERM/SIGKILL with no bound on the final exit wait.                          | Repro 1: process exits naturally while `ready`, then `stopRuntime` is called — old code still called `child.kill("SIGTERM")`. Repro 2: process never emits `exit` even after SIGKILL — old `terminate()` awaited that forever. Fixed: exit is tracked permanently from spawn via `attachExitTracking`; `terminate()` checks it first and skips signalling; a process that never confirms exit resolves `failed`/`stop_timeout` within `stopTimeoutMs`, never hanging.                                                                                                                                               | Tests "stopRuntime sends no signal when the process already exited naturally..." and "...reports a bounded stop_timeout instead of hanging..." pass; fix at `runtime.mjs:96-138` (tracking) and `runtime.mjs:238-275` (`terminate`).                                                                                                                              | None — both sub-cases (already-exited, never-exits) are reproduced with the offline `FakeProcess` double.                                                                                                                                                                                           |
| F3 readiness race: an unbounded `await probePreStart()`, a late-resolving probe accepted as on-time via `waitedMs` clamping, and a probe that let the process exit before returning a value still read as `ready`.                                            | `runtime.mjs:89-98,235-265,307` awaited `probe()` directly with no race, and computed `waitedMs` via `Math.min(now()-start, timeoutMs)` without checking whether the real elapsed time had already passed the deadline.                               | Repro 1: `probePreStart` returns `new Promise(()=>{})` — old `await probe()` hung past `readyTimeoutMs`. Repro 2: probe resolves to a valid `preStart` only after the deadline — old code still reported `ready` (clamped `waitedMs`). Repro 3: probe emits `exit` then returns a valid `preStart` — old code still reported `ready`. Fixed: the probe call races the exit observation, a promise-based cancel signal, and (for the "never settles" case) a real backstop timer; a late-but-valid probe value, or one following a just-observed exit, is rejected as `ready_timeout`/`process_exited_before_ready`. | 4 new cases pass (never-resolves bounded by deadline, never-resolves interrupted by cancel, late-resolving-past-deadline, exit-before-value); fix at `runtime.mjs:140-229` (`pollForObserved`/`boundedWait`).                                                                                                                                                     | The "never resolves" case's deadline path is bounded by a real `setTimeout` (~65ms wall-clock in the test), not the injected virtual clock — this is intentional (a hung, non-driver-clock-based probe cannot be bounded by a fake clock) and adds real but small wall-clock time to that one test. |
| F4 initialization exceptions: a `probePreStart` that threw synchronously or returned a rejected promise propagated out of `startRuntime` uncaught, leaving the entry stuck `starting` forever (`stopRuntime` then answered `not_ready`).                      | `runtime.mjs:233-249`: no `try`/`catch` around the awaited probe result; an exception unwound past the `finally` listener cleanup without ever releasing the process or settling the entry.                                                           | Repro: `probePreStart: () => { throw new Error(...) }` and `probePreStart: () => Promise.reject(...)`. Old: `startRuntime` itself threw/rejected; `inspectRuntime` stayed `starting`; `stopRuntime` answered `not_ready` forever. Fixed: both are caught inside the bounded wait and reported as `failed`/`pre_start_probe_error`, with the process released and the entry settled.                                                                                                                                                                                                                                 | Sync-throw and rejected-promise cases pass, asserting `result.reason === "pre_start_probe_error"`, `process_.calls === ["SIGTERM"]`, and `inspectRuntime(ns).status === "failed"`. Fix: the probe call is wrapped in `async () => driver.probePreStart(child)` (`runtime.mjs:422`) and raced/`.catch()`-handled inside `pollForObserved` (`runtime.mjs:161-177`). | None — both synchronous-throw and promise-rejection are reproduced offline.                                                                                                                                                                                                                         |
| F5 concurrent stop/cancel: two `stopRuntime` calls issued back-to-back without awaiting between them (or a `cancelRuntime` racing a late failure/success) could each independently compute a different result, or each independently drive the kill sequence. | `runtime.mjs:133-137,256-262,325-373`: `release()`'s `released` flag guarded only the kill sequence, not the result; `stopRuntime`/`cancelRuntime` each separately read `entry.status`/computed their own result object after `await release(entry)`. | Repro: `Promise.all([stopRuntime(ns), stopRuntime(ns)])` (and the same for `cancelRuntime`) on a process whose exit is delayed past the grace period. Old shape risked the two calls disagreeing on status/result identity. Fixed: `release()` is memoized on `entry.releasePromise`; `stopRuntime` additionally memoizes on `entry.stopPromise`; `cancelRuntime`/`startRuntime`'s own terminal writes go through `settleStarting`, which commits the first write and makes every later writer read back that exact same result object.                                                                             | Concurrent-stop and concurrent-cancel cases pass, asserting `first === second` (object identity) and exactly one SIGTERM/SIGKILL pair in `process_.calls`. Fix: `runtime.mjs:284-293` (`release`), `runtime.mjs:301-307` (`settleStarting`), `runtime.mjs:565-595` (`stopRuntime`).                                                                               | None — both concurrency shapes (stop/stop, cancel/cancel) are reproduced offline with a deterministic virtual clock, not a real race.                                                                                                                                                               |
| F6 commit trailers / CI: the rejected SHA was missing `Task-ID`/`LLM-Agent`/`Reviewer` trailers; `check_commit_trailers.py` exited 1; cited GitHub runs were cancelled/skipped/queued, not a passing/merged candidate.                                        | Not code — `f523a25d`'s commit message.                                                                                                                                                                                                               | N/A — this round's new candidate commit carries the required trailers; `check_commit_trailers.py --base origin/dev --head HEAD` must be re-run against the full PR range (not just the newest commit) before handoff.                                                                                                                                                                                                                                                                                                                                                                                               | `timeout 15s python3 -B tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD` — run at handoff time against the actual pushed range; this module's own `.md` cannot assert a future commit's trailers in advance.                                                                                                                                  | CI/merge status (GitHub Actions run outcome, branch-protection merge) is hosted-only and is recorded through the candidate lifecycle (`handoff`/CI bus), not in this file.                                                                                                                          |

| Acceptance                                                                                                                                                             | Implementation                                                                                                                                                                                                                                                               | Pending evidence                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reuse the existing fixed-package precheck and `checkBuild`/`checkPreStart` judgment; reject a wrong version or missing module                                          | `startRuntime` calls `readiness.mjs`'s `checkBuild`/`checkPreStart` directly on caller-supplied/driver-observed evidence; this module defines no second version or module-set comparison                                                                                     | Real hosted `build`/pre-start evidence from `VOICE-E2E-ASTERISK-001`'s own runner                                                                                                                           |
| Manage only this round's isolated process and resources; initialization failure, timeout, interruption and duplicate stop are all bounded, with no cross-round cleanup | Single-use `runNamespaceHash` registry plus handle-reuse rejection (`claimedProcesses`); memoized `release()`/`stopPromise`/`settleStarting`; `boundedWait`/`pollForObserved`'s `timeoutMs`/`waitedMs`/`timedOut` invariant, now interruptible by exit/cancel/deadline       | —                                                                                                                                                                                                           |
| Verify normal and abnormal paths with an injected offline process double; never start a real service                                                                   | 36 `node --test` cases above, all against `FakeProcess`/a virtual clock in `runtime.test.mjs` (one case also uses a real, driver-independent backstop timer for a probe that never settles); no `node:child_process`, PBX, UA, listener or container anywhere in this change | —                                                                                                                                                                                                           |
| Independent review of the same candidate, required CI, and `dev` merge; the original card keeps its real-call acceptance                                               | This round's fixes for F1-F5, 11 new regression cases                                                                                                                                                                                                                        | Codex2 independent review, GitHub CI and `dev` merge on the handoff candidate SHA (new SHA superseding `f523a25d`); `VOICE-E2E-ASTERISK-001`'s own hosted run remains unaffected and unclaimed by this card |
