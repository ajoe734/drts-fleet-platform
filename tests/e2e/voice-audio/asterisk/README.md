# Asterisk runtime readiness and channel/bridge/ExternalMedia cleanup judgment

`VOICE-E2E-ASTERISK-001-DEV` under `VOICE-E2E-ASTERISK-001`
([execution plan](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)
§2/§4 A0, [`#3885`](https://github.com/ajoe734/drts-fleet-platform/pull/3885)).
The original card keeps its own delivery and external hosted acceptance; this
card only adds an independently verifiable, offline-tested data judgment
entry point. It never starts, configures or loads Asterisk, PJSIP, ARI or any
runner, never opens a PCAP or the PBX archive, and never changes the original
card, its candidate, `sip-ua-spike/`, the PBX release build or any workflow.

`readiness.mjs` exports `judgeReadiness(execution)`, which turns one already
-captured **execution record** into a `pass` / `fail` / `blocked` / `not_run`
verdict (the same vocabulary as
[`tests/e2e/voice-audio/evidence/format.mjs`](../evidence/format.mjs)'s
`STATUSES`). An execution record binds four phases of the _same_ run — build,
pre-start, in-call and post-hangup — to one `runNamespaceHash` and one set of
channel/bridge/ExternalMedia resource ids, so a hosted runner cannot pass by
mixing evidence across runs, by reporting only the build pin, or by presenting
an empty object as a completed call.

## Reuse boundary

- **Module and version pins** come from
  [`infra/gcp/voice-pbx/lib/constants.ts`](../../../../infra/gcp/voice-pbx/lib/constants.ts)
  (the same `ASTERISK_PINNED_VERSION`, `ASTERISK_REQUIRED_MODULES` and
  `ASTERISK_PILOT_CUSTOM_MODULES` [`config.mjs`](../sip-ua-preflight/config.mjs)
  already uses) plus `res_timing_timerfd.so`, and from the already-merged
  [`#3866` lock file](../../../../operations/verification/voice-pbx-release-build/inputs.lock.json)
  (`sourceCommit`, `pjproject.version`, `libsrtp.version`). `PINS` exposes the
  combined, read-only result.
- **Archive, manifest and ELF digests stay exclusively
  [`sip-ua-spike/verify_capture.py`](../sip-ua-spike/verify_capture.py)'s job.**
  This module never re-parses the `#3866` tarball or recomputes a SHA-256 for
  it; `build.preflightExitCode` is the caller's attestation that
  `verify_capture.py --preflight-package-only` already ran against that exact
  package and exited `0`. A non-zero or missing attestation fails or blocks —
  it is never treated as a substitute pass.
- **ARI/Stasis/Bridge/ExternalMedia and cleanup shapes are not redefined
  here.** `inCall.ari` and `postHangup.cleanup` are validated with the real
  `observedShape({ ari, cleanup }, path)` from `evidence/format.mjs` — the
  same validator `tests/e2e/voice-audio/provider/native-tool-events.test.ts`
  already uses for the same reason ("Shape conformance against the real
  evidence v2 contract"). Only the readiness-specific fields that have no
  existing contract (pre-start PJSIP/dialplan/timing-test health, the bounded
  wait envelopes, and the resource-id binding between `inCall` and
  `postHangup`) are defined in this module.
- [`pbx_peer.py`](../sip-ua-spike/pbx_peer.py) is the reference for what a
  real Stasis/Bridge/ExternalMedia lifecycle on this pinned PBX looks like
  (its `bridge_call` and the `cleanup` list in `run`'s `finally` block); this
  module's `inCall`/`postHangup` phases judge the same four milestones and the
  same three resource kinds it manages, from data, not from a live ARI
  connection.

## Execution record

```js
{
  candidateSha,       // 40-hex, the checkout under judgment
  runNamespaceHash,    // 64-hex, binds every phase below to one isolated run
  callOutcome,         // "completed" | "interrupted" — judged identically either way
  build: {
    runNamespaceHash, sourceCommit, asteriskVersion, pjprojectVersion,
    srtpVersion, requiredTimingModule, preflightExitCode,       // must be 0
  },
  preStart: {
    runNamespaceHash, coreVersion, moduleShow,                   // "core show version" / "module show"
    timingTest: { module, timeoutMs, waitedMs, timedOut, completedAtMs?, lastObserved?, result? },
    pjsip: { transport, transportBound, endpoint, endpointLoaded },
    dialplan: { context, extension, loaded },
  },
  inCall: {
    runNamespaceHash,
    ari: { callIdHash, channelIdHash, bridgeIdHash, externalMediaIdHash, source,
           channelStartedMs, bridgeJoinedMs, externalMediaStartedMs, channelEndedMs, timeline },
  },
  postHangup: {
    runNamespaceHash,
    wait: { timeoutMs, waitedMs, timedOut, settledAtMs?, lastObserved? },
    releasedResourceIds: { channelIdHash, bridgeIdHash, externalMediaIdHash },
    cleanup: { openChannels, openBridges, openExternalMedia, openProviderSessions,
               orphanedFixtures, orphanedOffers, orphanedRecordings, trace },
  },
}
```

Every bounded wait (`timingTest`, post-hangup `wait`) carries `timeoutMs`,
`waitedMs ≤ timeoutMs` and `timedOut`. On a timeout the observed-instant field
(`completedAtMs`/`settledAtMs`) is **forbidden** and `lastObserved` (a short,
free-form description of the last known state) is **required** instead — a
timed-out wait can never be reported as if it had actually observed
completion. `build`, `preStart`, `inCall` and `postHangup` each carry their
own `runNamespaceHash`; any phase whose value differs from the execution's
`runNamespaceHash` fails as cross-run mixing, not as a pass.

## Verdict

| Phase status       | Meaning                                                                                                          |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `pass`             | Shape-conformant, pinned-value-matching, same-run evidence.                                                      |
| `fail`             | Evidence was present but contradicts the pin, is malformed, is empty (`{}`), or crosses a run/resource boundary. |
| `missing_evidence` | The phase key was entirely absent — nothing was attempted or recorded for it.                                    |

`judgeReadiness` returns `pass` only if all four phases pass. If any phase
`fail`s, the overall status is `fail`, even if other phases are merely
missing — a confirmed contradiction always outranks an absent observation. If
no phase fails but at least one is missing, the status is `blocked` (this is
what rejects "build evidence alone" — `build: pass`, the other three missing,
is `blocked`, never `pass`). If every phase is missing, the status is
`not_run`. `postHangup` additionally fails whenever it cannot bind its
`releasedResourceIds` to an actually-observed `inCall.ari` resource set (no
preceding `inCall` pass, or a resource id mismatch), so "cleanup" can never be
judged on its own, detached from a real call.

## How `VOICE-E2E-ASTERISK-001` wires this to the real lifecycle and COMPOSE

Per the execution plan's two stages: **stage one** gives
`VOICE-E2E-SIP-UA-SPIKE-001` a minimal PJSIP/ARI runtime; **stage two**
connects the real Stasis/Bridge/ExternalMedia/Worker path. Both stages
produce the same four-phase shape this module judges — only the source of the
values changes:

1. After the runner has started Asterisk from the `#3866` package (preceded
   by `verify_capture.py --preflight-package-only`, per
   [`sip-ua-spike/README.md`](../sip-ua-spike/README.md)'s "受控 hosted 重跑"
   step 1), it records `build` (the attestation) and `preStart` (`core show
version`, `module show`, a loaded `timing test`, and the PJSIP
   transport/endpoint and dialplan context it configured, e.g. via
   [`sip-ua-preflight/config.mjs`](../sip-ua-preflight/config.mjs)'s plan).
2. Stage one's SPIKE call (or stage two's real Worker-driven call) is the
   runner's own ARI/Stasis session — `pbx_peer.py`'s `bridge_call`, or its
   stage-two successor — and the runner records `inCall.ari` from that
   session's real `StasisStart`/bridge-join/`ExternalMedia`-start timestamps
   and ids.
3. After hangup (normal or runner-interrupted), the runner waits (bounded) for
   its own ARI `DELETE`+`GET` cleanup pass — the same cleanup `pbx_peer.py`'s
   `run` performs in its `finally` block — and records `postHangup` from that
   same channel/bridge/ExternalMedia ids and counts.
4. COMPOSE's single test entry point is the natural place to call
   `judgeReadiness(execution)` (or invoke this file's CLI) once per run,
   after capturing the above from the real runner, and to gate the rest of
   the audio chain's readiness/cleanup claim on its `status`.

This module supplies that gate; the hosted runner, the real PJSIP/ARI session
and COMPOSE's wiring remain `VOICE-E2E-ASTERISK-001`'s own delivery.

## CLI

```sh
node tests/e2e/voice-audio/asterisk/readiness.mjs <execution-record.json> --candidate-sha <40-hex-sha>
```

Prints the verdict as JSON to stdout and exits `0` only when `status` is
`pass`; exits `1` for every other status, an unreadable record, a
`candidateSha` mismatch against `--candidate-sha`, or malformed usage.

## Offline verification

```sh
d=tests/e2e/voice-audio/asterisk
timeout 30s node --test "$d/readiness.test.mjs"
timeout 55s node --test tests/e2e/voice-audio/*/*.test.mjs tests/fixtures/voice-audio-e2e/*.test.mjs
timeout 90s python3 -B tools/ci/check_test_coverage.py
timeout 25s node_modules/.bin/prettier --check "$d"
git diff --check origin/dev...HEAD
```

48 Node tests (`node --test`) cover each phase checker in isolation — pass,
missing, contradiction (wrong version, wrong `sourceCommit`, missing/extra
module, non-monotonic ARI milestones, an invalid hash rejected by the real
`observedShape`), the bounded-wait timeout/last-observed and
waited-exceeds-timeout invariants, cross-run `runNamespaceHash` mixing,
cross-run resource-id mixing, residual channel/bridge/ExternalMedia resources
after both a `completed` and an `interrupted` outcome, the empty-object and
missing-phase distinction, full aggregation (`pass`/`fail`/`blocked`/
`not_run`), and the CLI's exit codes — plus a conformance check that `PINS`
reads the real `infra/gcp/voice-pbx/lib/constants.ts` and `#3866` lock values
rather than a second hardcoded copy. ESLint could not be run in this worktree:
the shared `node_modules/eslint` symlink under the canonical checkout
currently resolves into another task's already-archived worktree
(`.pnpm/eslint@9.39.4_jiti@2.7.0` under a worktree that no longer exists), and
`@eslint/js` is unresolvable from `packages/eslint-config/base.mjs` for the
same reason — a pre-existing, shared dependency-link break unrelated to this
change; Prettier, both `node --test` suites and the CI test-coverage
discovery script all ran and passed.

| Acceptance                                                                                                      | Implementation                                                                                                                                                                            | Pending evidence                                                                        |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Read-only reuse of the merged package/module manifest contract, build vs. runtime distinction                   | `PINS` from `constants.ts`/`inputs.lock.json`; `build.preflightExitCode` attests `verify_capture.py`'s own result instead of re-deriving it; `build` and `preStart` are judged separately | —                                                                                       |
| Version, required modules, timing, PJSIP, dialplan, ARI, Stasis, Bridge, ExternalMedia observation completeness | `checkBuild`, `checkPreStart` (exact `moduleShow` set, bounded `timingTest`, PJSIP/dialplan presence), `checkInCall` (real `observedShape` `ari` shape + monotonic milestone check)       | Real hosted values from a PJSIP/ARI runner; this module never generates them            |
| Normal and interrupted cleanup both detect unreleased channel/bridge/media resources                            | `checkPostHangup` runs identically for `callOutcome: "completed"` and `"interrupted"`; both reject nonzero `openChannels`/`openBridges`/`openExternalMedia`                               | Hosted no-return/interrupted control-group runs supplying real `postHangup` evidence    |
| Missing observation, version error, cross-run mixing and residual resources never judged as pass                | `overallStatus` (`fail` beats `missing_evidence`; `missing_evidence` beats `pass`); `runNamespaceHash` and resource-id binding across phases                                              | —                                                                                       |
| Time-bounded offline positive/negative tests, same-SHA CI, independent review, dev merge                        | 48 `node --test` cases above; `check_test_coverage.py` discovery confirmed                                                                                                                | Codex2/Claude2 independent review, GitHub CI and dev merge on the handoff candidate SHA |
