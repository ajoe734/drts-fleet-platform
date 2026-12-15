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
- **`stopRuntime` and `cancelRuntime` only ever act on the process handle
  this module itself obtained from `driver.spawn()` for that exact
  namespace.** Neither function accepts or discovers an external PID; a
  namespace hash this module never registered (including a hash reused
  across rounds by mistake) is rejected as `unknown_namespace`, and the two
  functions never touch any entry but the one keyed by the hash they were
  given — see `runtime.test.mjs`'s cross-namespace isolation test.
- **Every resource is released exactly once.** `release()` guards the actual
  SIGTERM/SIGKILL sequence with a single `released` flag set synchronously
  before any `await`, so a duplicate `stopRuntime` call, a `cancelRuntime`
  racing a late failure, and a cancellation landing immediately after a
  passing pre-start probe all converge on the same single termination
  instead of signalling the process twice.
- **Status only ever moves forward**: `starting` → one of `ready`, `failed`,
  `cancelled`; `ready` → `stopped`. `cancelRuntime` is a no-op once a runtime
  has left `starting` (in particular, it never stops an already-`ready`
  process — that is `stopRuntime`'s job); `stopRuntime` refuses a runtime
  still `starting` (`not_ready` — use `cancelRuntime` instead), and both
  functions return the already-known terminal result on a duplicate call
  rather than erroring.

## Offline verification

```sh
d=tests/e2e/voice-audio/asterisk
timeout 30s node --test "$d/runtime.test.mjs"
timeout 55s node --test tests/e2e/voice-audio/*/*.test.mjs tests/fixtures/voice-audio-e2e/*.test.mjs
timeout 90s python3 -B tools/ci/check_test_coverage.py
timeout 25s node_modules/.bin/prettier --check "$d"
timeout 60s node_modules/.bin/eslint "$d/runtime.mjs" "$d/runtime.test.mjs"
git diff --check origin/dev...HEAD
```

25 Node tests (`node --test`) cover: a happy-path start reaching `ready`
after a bounded poll; build rejection (wrong version, cross-run
`runNamespaceHash`, and missing evidence) never spawning a process; rejection
of any `environment` other than `isolated_hosted` and of a malformed driver
or `runNamespaceHash`, both without spawning; single-use-namespace rejection
after both a `ready` and a `failed` first attempt; a bounded ready timeout
whose `waitedMs` never exceeds `timeoutMs`; pre-start rejection (a missing
required module, and a cross-run `runNamespaceHash`) releasing the process;
partial failure from an unexpected process exit, a process error, and a
spawn-time throw; cancellation of an in-flight start (including one landing
immediately after a passing probe, and one on an unknown namespace);
cancellation after `ready` being a no-op that leaves the process untouched;
duplicate stop and delayed-exit (SIGTERM ignored, SIGKILL escalation)
releasing the process exactly once each; `stopRuntime` refusing a still
-starting namespace; and cross-namespace isolation (an unrelated `stopRuntime`
call, and one namespace's stop, never touching another namespace's process).
All 501 tests across `tests/e2e/voice-audio/*/*.test.mjs` and
`tests/fixtures/voice-audio-e2e/*.test.mjs` continue to pass with this module
added. Prettier and ESLint both ran clean against the new files in this
worktree.

| Acceptance                                                                                                                                                             | Implementation                                                                                                                                                                                                                           | Pending evidence                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reuse the existing fixed-package precheck and `checkBuild`/`checkPreStart` judgment; reject a wrong version or missing module                                          | `startRuntime` calls `readiness.mjs`'s `checkBuild`/`checkPreStart` directly on caller-supplied/driver-observed evidence; this module defines no second version or module-set comparison                                                 | Real hosted `build`/pre-start evidence from `VOICE-E2E-ASTERISK-001`'s own runner                                                                                          |
| Manage only this round's isolated process and resources; initialization failure, timeout, interruption and duplicate stop are all bounded, with no cross-round cleanup | Single-use `runNamespaceHash` registry; `release()`'s idempotent, synchronously-guarded flag; `boundedWait`'s `timeoutMs`/`waitedMs`/`timedOut` invariant; `stopRuntime`/`cancelRuntime` only ever address the namespace they were given | —                                                                                                                                                                          |
| Verify normal and abnormal paths with an injected offline process double; never start a real service                                                                   | 25 `node --test` cases above, all against `FakeProcess`/a virtual clock in `runtime.test.mjs`; no `node:child_process`, PBX, UA, listener or container anywhere in this change                                                           | —                                                                                                                                                                          |
| Independent review of the same candidate, required CI, and `dev` merge; the original card keeps its real-call acceptance                                               | —                                                                                                                                                                                                                                        | Codex2 independent review, GitHub CI and `dev` merge on the handoff candidate SHA; `VOICE-E2E-ASTERISK-001`'s own hosted run remains unaffected and unclaimed by this card |
