# Asterisk runtime readiness, process control, and lifecycle correlation

This directory implements the offline-verifiable Asterisk control and verification modules under `VOICE-E2E-ASTERISK-001` ([execution plan](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md) §2/§4 A0, and continuation spec C05 in `ffbef55066ee3f6a3568df140df697515ee1a726:docs/03-runbooks/project-supervisor-continuation-20261216.md`):

- **Original card (`VOICE-E2E-ASTERISK-001`, [`isolated/`](./isolated/))** delivers the [real calls through the pinned PBX](#6-isolated-voice-e2e-asterisk-001). The offline dev cards leave the original card, its candidate, `sip-ua-spike/`, the `#3866` PBX release build, RTP modules, shared `evidence/` modules and workflows unchanged.
- **`VOICE-E2E-ASTERISK-001-DEV` ([`readiness.mjs`](./readiness.mjs))**: Pure data judgment (`judgeReadiness` and phase checkers) for build, pre-start, in-call ARI/Stasis/Bridge/ExternalMedia, and post-hangup cleanup evidence.
- **`VOICE-E2E-ASTERISK-001-DEV-2` ([`runtime.mjs`](./runtime.mjs), [`runtime.md`](./runtime.md))**: Controlled start/stop/cancel/inspect entry point for one isolated Asterisk process via an injected `driver`, wired directly to `checkBuild` and `checkPreStart`.
- **`VOICE-E2E-ASTERISK-001-DEV-3` ([`lifecycle.mjs`](./lifecycle.mjs))**: UA-agnostic offline lifecycle coordinator (`runAsteriskLifecycle`) and cross-artifact evidence correlation verifier (`verifyLifecycleEvidence`), connecting `runtime.mjs` and `readiness.mjs` with injectable `ua` and `probes` adapters and verifying zero-orphan cleanup across both normal hangup and interrupted/abort paths.
- **`VOICE-E2E-ASTERISK-001-DEV-4` ([`lifecycle.mjs`](./lifecycle.mjs), [`rtp-correlation.test.mjs`](./rtp-correlation.test.mjs))**: Tightens `checkRtpCorrelation` inside the existing `verifyLifecycleEvidence` and `runAsteriskLifecycle` entry points (no parallel verification entry point) to align with [`evidence/validate.mjs`](../evidence/validate.mjs): enforces distinct bidirectional `ssrcHash` values, exact fixed G.711 PCMU `160` bytes per received RTP packet (`BigInt` arithmetic), and ensures `lostPackets` never substitutes for received `packets` or `payloadBytes`, while preserving existing ID correlation, missing-vs-contradictory verdicts, cleanup, zero-orphan checks, and failure precedence.
- **`VOICE-E2E-ASTERISK-001-DEV-5`** separates cancellation and process exit from measured cleanup in [`runAsteriskLifecycle`](./lifecycle.mjs). See [pre-call cancellation](#pre-call-cancellation) and the [offline verification record](#dev-5-cancellation-verification).
- **`VOICE-E2E-ASTERISK-001-DEV-6`** requires distinct caller and ExternalMedia channels in [`checkInCall`](./readiness.mjs). See the [channel identity tests](#dev-6-channel-identity-verification).
- **`VOICE-E2E-ASTERISK-001-DEV-7`** checks the measured timing module and the order of SIP and ARI events. See the [offline contract tests](#dev-7-timing-module-and-call-timeline).
- **`VOICE-E2E-ASTERISK-001-DEV-8`** isolates the [active call observer](#active-call-observer) from the ARI record used for correlation. See the [observer tests](#dev-8-observer-isolation).
- **`VOICE-E2E-ASTERISK-001-DEV-9`** binds the [UA session](#ua-session-identity) to the evidence for both hangup and interruption. See the [session tests](#dev-9-ua-session-correlation).
- **`VOICE-E2E-ASTERISK-001-DEV-10`** checks the [hangup event time](#call-timeline) against the ARI channel lifetime. See the [boundary tests](#dev-10-hangup-timeline).
- **`VOICE-E2E-ASTERISK-001-DEV-11`** stops `runAsteriskLifecycle`'s `completed`/`interrupted` return path from reporting zero orphans off an unconfirmed `stopRuntime`. See the [stop-timeout tests](#dev-11-runtime-stop-evidence).
- **`VOICE-E2E-ASTERISK-001-DEV-12`** reads the channel end [after teardown](#in-call-observation-and-channel-end) instead of asking for it during the call. See the [time-ordered tests](#dev-12-channel-end-after-teardown) and the [hosted probe sources](#hosted-probe-sources).
- **`VOICE-E2E-ASTERISK-001-DEV-13` ([`ari-probes.mjs`](./ari-probes.mjs))**: Turns raw ARI events and HTTP readbacks into the records the coordinator's probes return. See the [adapter contract](#4-ari-probesmjs-voice-e2e-asterisk-001-dev-13) and the [offline verification](#dev-13-ari-probe-adapter).
- **`VOICE-E2E-ASTERISK-001-DEV-14` ([`asterisk-driver.mjs`](./asterisk-driver.mjs))**: Controlled isolated Asterisk driver implementing `runtime.md`'s `spawn(authorizedIdentity)` and `probePreStart(child)` contract via injected process, command and clock adapters, reusing `sip-ua-preflight/config.mjs` (`generateConfig`) and parsing CLI output against Asterisk 22.12.0 sources. See the [driver contract](#5-asterisk-drivermjs-voice-e2e-asterisk-001-dev-14) and the [offline verification](#dev-14-asterisk-driver).

> **Where each check runs:** The `*.test.mjs` files run offline on synthetic records or injected doubles. They do not substitute for a real call. [`isolated/`](#6-isolated-voice-e2e-asterisk-001) places real calls through the pinned PBX in a container that has only loopback. `AGENTS.md` has allowed that on the development VM since 2026-12-23. Older sections below that say this VM must not start a PBX describe the rule of their time.

---

## Interface Contracts

### 1. `readiness.mjs` (`VOICE-E2E-ASTERISK-001-DEV`)

- Exports: `PINS`, `PHASES`, `checkBuild(build, path, runNamespaceHash)`, `checkPreStart(preStart, path, runNamespaceHash)`, `checkInCall(inCall, path, runNamespaceHash)`, `checkInCallObservation(observation, path, runNamespaceHash)`, `checkPostHangup(postHangup, path, runNamespaceHash, inCallResourceIds)`, `judgeReadiness(execution)`, `judgePhases(execution, inCallCheck)`, and CLI (`node tests/e2e/voice-audio/asterisk/readiness.mjs <execution-record.json> --candidate-sha <40-hex-sha>`).
- `judgeReadiness(execution)` turns one already-captured **execution record** into a `pass` / `fail` / `blocked` / `not_run` verdict (the same vocabulary as [`tests/e2e/voice-audio/evidence/format.mjs`](../evidence/format.mjs)'s `STATUSES`).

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

`checkPreStart` requires `preStart.timingTest.module === PINS.requiredTimingModule` (`res_timing_timerfd.so`). The build pin, loaded module set and module used by the timing test must each match independently. A different measured module fails readiness even when the test reports success. [`startRuntime`](./runtime.mjs) releases the handle and returns `pre_start_rejected` before the coordinator calls the UA.

For both `completed` and `interrupted` calls, `checkInCall` requires `inCall.ari.externalMediaIdHash !== inCall.ari.channelIdHash`. This matches `validateTransport` in [`evidence/validate.mjs`](../evidence/validate.mjs) and `buildTrackEvidence` in [`rtp/track-evidence.mjs`](../rtp/track-evidence.mjs). Equal hashes produce `fail` without `resourceIds`. Even if cleanup and RTP repeat those hashes and all seven counters are zero, `checkPostHangup` cannot bind the release to a valid channel pair. Both `judgeReadiness` and `verifyLifecycleEvidence` fail, and the latter reports `orphanCheck.zeroOrphans: false`.

`checkInCall` judges the complete record, captured after the channel was released. `checkInCallObservation` applies the same checks to what a probe can know during the call. It rejects `channelEndedMs` and `timeline` as unknown fields and orders only the three start times. `judgePhases` combines an in-call verdict the coordinator already holds with the build, pre-start and post-hangup checks.

##### Bridge and ExternalMedia order

Both in-call checks require `bridgeJoinedMs <= externalMediaStartedMs`, where `bridgeJoinedMs` is the time the caller joined the bridge. Real call sources and the two validators differ on this order.

| Source or validator                                                                                                     | Order                                                                          | Under `checkInCall`           |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ----------------------------- |
| Production Worker, [`stasis-call-controller.ts`](../../../../apps/voice-media-worker/src/pbx/stasis-call-controller.ts) | `addChannelToBridge` for the caller, then `createExternalMediaChannel`         | Accepted                      |
| SIP UA spike, `bridge_call` in [`pbx_peer.py`](../sip-ua-spike/pbx_peer.py)                                             | ExternalMedia is created and enters Stasis, then both channels join the bridge | Rejected unless the times tie |
| Bundle validator, `validateTransport` in [`evidence/validate.mjs`](../evidence/validate.mjs)                            | Either order after channel start and before SIP end                            | Broader than this module      |

`externalMediaStartedMs` is the `StasisStart` of the ExternalMedia channel, the event on which the Worker pairs the channel with its call (`handleExternalMediaStasisStart`). The Worker awaits `addChannelToBridge` for the caller before it requests ExternalMedia. In 22.6.0 [`ast_bridge_impart`](https://github.com/asterisk/asterisk/blob/22.6.0/main/bridge.c#L1947) waits for the channel to be imparted, so the caller's `ChannelEnteredBridge` comes first and the rule fits a real call. The adapter reports the spike order unchanged, and the lifecycle then rejects it with `in_call_rejected`.

This directory judges calls handled by the production Worker, so the stricter rule stays. A capture from the spike peer is outside its scope. Judge that capture with [`verify_capture.py`](../sip-ua-spike/verify_capture.py), and do not adjust its timestamps to fit here.

Every bounded wait (`timingTest`, post-hangup `wait`) carries `timeoutMs`, `waitedMs <= timeoutMs` and `timedOut`. On a timeout the observed-instant field (`completedAtMs` / `settledAtMs`) is **forbidden** and `lastObserved` is **required** instead. `build`, `preStart`, `inCall` and `postHangup` each carry their own `runNamespaceHash`; any mismatch fails as cross-run mixing. `overallStatus`: `fail` outranks `missing_evidence`; all `missing_evidence` yields `not_run`; partial `missing_evidence` yields `blocked`; `postHangup` fails if `releasedResourceIds` cannot bind to an observed `inCall.ari` resource set.

### 2. `runtime.mjs` (`VOICE-E2E-ASTERISK-001-DEV-2`)

- Exports: `RUNTIME_STATUSES` (`["starting", "ready", "failed", "cancelled", "stopped"]`), `startRuntime(request)`, `cancelRuntime(runNamespaceHash)`, `stopRuntime(runNamespaceHash)`, `inspectRuntime(runNamespaceHash)`.
- Enforces `isolation.environment === "isolated_hosted"`, single-use `runNamespaceHash`, fail-closed `foreignAtSpawn` process handle self-reporting, PID/object reuse prevention, bounded readiness wait via `checkBuild`/`checkPreStart`, and bounded idempotent `SIGTERM` -> `SIGKILL` release. See [`runtime.md`](./runtime.md) for the full state machine and race-hardening specification.

### 3. `lifecycle.mjs` (`VOICE-E2E-ASTERISK-001-DEV-3` / `DEV-4` / `DEV-5` / `DEV-7` / `DEV-8` / `DEV-9` / `DEV-10` / `DEV-11` / `DEV-12`)

- Exports:
  - `LIFECYCLE_STATUSES`: `Object.freeze(["pass", "fail", "blocked", "cancelled"])`
  - `NORMAL_CLEARING_CAUSE`: `16` (ITU-T Q.850 Normal Call Clearing)
  - `PCMU_PAYLOAD_BYTES_PER_PACKET`: `160` (fixed G.711 PCMU 8000 Hz / mono / 20 ms payload per received RTP packet, matching [`evidence/validate.mjs`](../evidence/validate.mjs))
  - `verifyLifecycleEvidence(record)`: Pure data validator & cross-artifact correlator.
  - `runAsteriskLifecycle(request)`: Controlled end-to-end call lifecycle coordinator.

#### `verifyLifecycleEvidence(record)`

This pure entry point checks the supplied artifacts alone. Its input and result omit the live UA session. `record.inCall` is the complete record, with the channel end and final timeline. A pass here establishes consistency within the record. Use [`runAsteriskLifecycle`](#runasterisklifecyclerequest) to establish which call the UA started. Both entry points share the same internal `verifyEvidence` checks.

Validates the envelope (`candidateSha`, `runNamespaceHash`, `callOutcome: "completed" | "interrupted"`), delegates phase & readiness checks to `checkPreStart`, `checkInCall`, `checkPostHangup`, and `judgeReadiness`, and performs cross-artifact correlation:

1. **SIP and ARI correlation** uses `observedShape({ sip })`, requires `sip.hangupCause > 0` and `sip.callIdHash === inCall.ari.callIdHash`, and applies the [call timeline](#call-timeline) to both outcomes.
2. **RTP counters <-> ARI/ExternalMedia/SIP correlation** (tightened in `VOICE-E2E-ASTERISK-001-DEV-4` via `checkRtpDirection` / `checkRtpCorrelation`): Validates `rtp` (`runNamespaceHash`, `callIdHash`, `channelIdHash`, `externalMediaIdHash`, `uaToPbx`, `pbxToUa`, `trace` controlled artifact), requires bidirectional non-zero media (`packets > 0 && payloadBytes > 0`, emitting `rtp_<dir>_empty`), requires exact fixed PCMU payload size per received packet (`BigInt(payloadBytes) === BigInt(packets) * BigInt(160)`, emitting `rtp_ua_to_pbx_pcmu_payload_mismatch` / `rtp_pbx_to_ua_pcmu_payload_mismatch`, avoiding safe-integer overflow and never adding `lostPackets` to received `packets`), requires distinct bidirectional SSRC identities (`uaToPbx.ssrcHash !== pbxToUa.ssrcHash`, emitting `rtp_ssrc_not_distinct`), and binds `callIdHash`, `channelIdHash`, and `externalMediaIdHash` to `inCall.ari` and `sip`. Missing `rtp` (`undefined`) remains `missing_evidence` (`blocked` in `verifyLifecycleEvidence`, `reason: "missing_evidence"` in `runAsteriskLifecycle`), distinct from contradictory RTP evidence (`fail` / `reason: "rtp_correlation_failed"`). Existing failure precedence is unchanged (`build` -> `preStart` -> `inCall` -> `orphan` -> `sip` -> `ua` -> `rtp` -> `hangup` -> `missing_evidence`).
3. **Hangup cause <-> SIP/ARI correlation**: Validates `hangup` (`runNamespaceHash`, `callIdHash`, `channelIdHash`, `cause` in `0..127`, `causeText`, `initiatedBy: "ua" | "pbx" | "abort"`, `endedMs`), forbids `cause <= 0`, requires `cause === 16` and `initiatedBy !== "abort"` when `callOutcome === "completed"`, and binds `cause === sip.hangupCause`, `callIdHash`, `channelIdHash`, and the [hangup event time](#call-timeline).
4. **Extended zero-orphan verification**: Combines `checkPostHangup` (`openChannels`, `openBridges`, `openExternalMedia`, `wait.timedOut`, `releasedResourceIds`) with the remaining four `evidence/format.mjs` cleanup counters (`openProviderSessions`, `orphanedFixtures`, `orphanedOffers`, `orphanedRecordings`) so `zeroOrphans === true` only when all seven counters equal `0` and cleanup bound cleanly to `inCall`.

#### Call timeline

The UA, ARI and hangup probes supply integer milliseconds elapsed from the same `execution.startedAt`, as specified by the [evidence collector](../evidence/README.md#collector-interface). The coordinator passes these offsets through unchanged. Both `completed` and `interrupted` calls must satisfy all three constraints.

```text
sip.inviteMs <= sip.answeredMs < sip.endedMs
sip.inviteMs <= ari.channelStartedMs <= ari.bridgeJoinedMs <= ari.externalMediaStartedMs < sip.endedMs <= ari.channelEndedMs
max(sip.answeredMs, ari.externalMediaStartedMs) <= hangup.endedMs <= ari.channelEndedMs
```

`probeHangup` returns the recorded hangup event for the identified call and channel. Set `hangup.endedMs` to the event's offset from `execution.startedAt`. The coordinator reads it after teardown and RTP collection, so using the probe's completion time would include observation delay. The adapter must normalize the event timestamp before returning it. A hangup at 2521 ms can follow SIP end at 2520 ms if the ARI channel remains open until 2522 ms.

After `checkInCall` passes, `checkHangupCorrelation` rejects an event later than channel end with `hangup_after_channel_end`. Both entry points report `correlation.hangup.status` as `fail`. The coordinator returns `hangup_correlation_failed` unless a higher-priority failure applies. An absent hangup record alone yields `missing_hangup_evidence`, a blocked verifier and a coordinator failure with `missing_evidence`. An event missing its required `endedMs` fails validation.

`checkSipCorrelation` enforces the SIP interval even when ARI evidence is absent. After `checkInCall` verifies the channel, bridge and ExternalMedia order, checking ExternalMedia against SIP end also bounds both earlier events. This preserves the bridge-before-or-at-ExternalMedia requirement while applying the shared boundaries from [`validateTransport`](../evidence/validate.mjs). The bundle validator also checks execution duration and Worker readiness.

A zero-length answered interval produces `sip_timeline_non_monotonic`. The existing `sip_ari_timeline_disjoint` code covers any violation of the cross-source bounds, including partially overlapping windows. Either contradiction fails SIP correlation independently of the cleanup verdict. An absent `sip` or `preStart` observation yields `missing_evidence` and blocks an otherwise valid record. A present observation missing a required field fails.

#### `runAsteriskLifecycle(request)`

```js
await runAsteriskLifecycle({
  isolation: { environment: "isolated_hosted", runNamespaceHash, candidateSha },
  build,            // passed through to startRuntime -> checkBuild
  driver,           // passed through to startRuntime (spawn, probePreStart, now?, sleep?, pollIntervalMs?, stopGraceMs?)
  readyTimeoutMs,
  stopTimeoutMs?,
  ua: {
    startCall(ctx),   // -> Promise<{ callIdHash, handle? }>
    hangupCall(ctx),  // -> Promise<{ sip }>
    abortCall(ctx),   // -> Promise<{ sip }>
  },
  probes: {
    probeInCall(ctx),       // -> Promise<observation>, identities and start times only
    probeRtpCounters(ctx),  // -> Promise<rtp>
    probeHangup(ctx),       // -> Promise<hangup>
    probePostHangup(ctx),   // -> Promise<postHangup>
    probeChannelEnd(ctx),   // -> Promise<channelEnd | undefined>, read last, after teardown
    teardownCall?(ctx),     // optional ARI DELETE/cleanup step before probing postHangup
    probePostCancel?(ctx),  // -> cleanup or Promise<cleanup>, required to attest zero orphans on cancellation
  },
  signal?,          // optional AbortSignal (pre-start cancelRuntime, mid-call abortCall)
  onCallActive?,    // optional hook after probeInCall, before hangupCall/abortCall
});
```

Execution guarantees:

- **Zero module-level mutable state**: Concurrent invocations under distinct `runNamespaceHash` values are structurally isolated.
- **Pre-ready cancellation** calls `cancelRuntime(runNamespaceHash)` when the signal fires during startup. The UA stays idle. See the cancellation contract below.
- **Guaranteed teardown & stop**: Once `startRuntime` reaches `"ready"`, `stopRuntime(runNamespaceHash)` always runs in `finally` even if `ua.*`, `onCallActive`, or `probes.*` throws; failures in `stopRuntime` surface as `status: "fail", reason: "runtime_stop_failed"`.

#### UA session identity

`ua.startCall` returns the hash of the Call-ID used for its INVITE as an own `callIdHash` field, plus an optional live `handle`. Before the first in-call probe, `captureUaIdentity` reads that field once and validates it with [`hash`](../evidence/format.mjs) (64 lowercase hexadecimal characters). Contexts carry this string or `undefined` for an unusable ID. Later edits to the returned session or a callback context cannot change the captured identity. The handle keeps its original identity for call control and teardown.

For both outcomes, `checkUaCorrelation` compares the captured ID with the validated SIP Call-ID. The existing checks bind SIP to ARI, RTP and hangup. The coordinator includes `correlation.ua` in the correlation and lifecycle verdicts. A missing ID (`ua_call_id_missing`), malformed or unreadable ID (`ua_call_id_invalid`), or different valid ID (`ua_sip_call_id_mismatch`) fails the call with `ua_correlation_failed` when the other checks pass. Stop, adapter, readiness, measured orphan and SIP failures keep their priority.

An unverified UA session, including missing or invalid SIP evidence, cannot support either `zeroOrphans` flag. An otherwise clean `orphanCheck` becomes `blocked` with `ua_session_unverified` and retains the measured counts. Actual residuals still fail cleanup. The coordinator still calls the appropriate UA end method, configured teardown and post-call probes, then stops the runtime.

#### In-call observation and channel end

A probe that runs before hangup cannot know when the channel will end. The coordinator therefore reads the ARI record in two halves, and both callbacks are required.

```js
// probeInCall, while the caller channel is up
{
  runNamespaceHash,
  ari: { callIdHash, channelIdHash, bridgeIdHash, externalMediaIdHash, source,
         channelStartedMs, bridgeJoinedMs, externalMediaStartedMs },
}

// probeChannelEnd, after hangup or abort, teardownCall, probeRtpCounters,
// probeHangup and probePostHangup, and before stopRuntime
{ runNamespaceHash, callIdHash, channelIdHash, channelEndedMs, timeline }
```

`probeInCall` must not send `channelEndedMs` or `timeline`. Either field fails the call with `lifecycle.inCall.ari: unknown_field`. `probeChannelEnd` reads the end of the caller channel from ARI and returns it with the controlled reference of the complete event log. It returns `undefined` when no end was recorded, never an estimate or its own read time. The coordinator snapshots each half when it arrives.

`joinChannelEnd` compares `runNamespaceHash`, `callIdHash` and `channelIdHash` across the two halves. Only when all three match does it build the `{ runNamespaceHash, ari }` record in the [`observedShape({ ari })`](../evidence/format.mjs) format and pass it to `checkInCall` and the [call timeline](#call-timeline) checks. The coordinator returns that record as `inCall`, ready for `verifyLifecycleEvidence` or an evidence bundle, and `null` when none was built. A record there means only that the identities match. Read the verdict from `status`.

| Channel end                                               | `phases.inCall.status`                                            | `reason` if nothing else fails | `orphanCheck` with seven zero counters |
| --------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------ | -------------------------------------- |
| At or after SIP end and the hangup event                  | `pass`                                                            | `null`                         | `pass`                                 |
| `undefined`                                               | `missing_evidence`, `missing_channel_end_evidence`                | `missing_evidence`             | `blocked`, `channel_end_unverified`    |
| Probe throws or rejects                                   | `missing_evidence`, `missing_channel_end_evidence`                | `probe_channel_end_failed`     | `blocked`, `channel_end_unverified`    |
| From another run, call or channel                         | `fail`, `channel_end_{run_namespace,call_id,channel_id}_mismatch` | `in_call_rejected`             | `blocked`, `channel_end_unverified`    |
| Malformed, including a present record without an end time | `fail`, `lifecycle.channelEnd.<field>: <code>`                    | `in_call_rejected`             | `blocked`, `channel_end_unverified`    |
| Before SIP end                                            | `pass`                                                            | `sip_correlation_failed`       | `blocked`, `channel_end_unverified`    |
| Before the hangup event                                   | `pass`                                                            | `hangup_correlation_failed`    | `blocked`, `channel_end_unverified`    |
| Before ExternalMedia start                                | `fail`, milestones out of order                                   | `in_call_rejected`             | `fail`                                 |

Every row except the first leaves both `zeroOrphans` flags false and keeps the measured counts. A real residual still reports `orphan_resources_remaining` ahead of a missing end, and an unconfirmed stop still reports `runtime_stop_failed` first. A valid in-call observation still binds SIP, RTP, hangup and cleanup evidence when the end is missing, so a contradiction there also outranks it. The failure order is otherwise unchanged.

`verifyLifecycleEvidence` has no second half to join and keeps its verdicts. For a complete record whose channel ends early, it reports the same correlation failure while its `orphanCheck` describes the cleanup counters alone.

#### Active call observer

After `probeInCall` resolves, the coordinator captures the record for verification, then awaits `onCallActive({ runNamespaceHash, candidateSha, callIdHash, handle, inCall, inspectRuntime })` if supplied. The hook receives a writable copy of the in-call observation, including a separate `ari` object. It carries no channel end or timeline. Neither edits to this copy nor later edits to the probe's original object affect verification. An absent observation stays `undefined`. The hook's return value has no effect on evidence.

Supply plain data records, arrays and scalars for evidence. [`captureEvidence`](./lifecycle.mjs) reads each own string field once per snapshot, including non-enumerable fields. Functions and non-record objects such as class instances become invalid `null` values. The coordinator also keeps private copies of build and pre-start evidence before calling the UA, gives `ua.startCall` its own pre-start copy, and captures SIP, RTP, hangup, cleanup and channel end results as each arrives.

Each adapter receives its own context with the same live UA `handle`. `inspectRuntime()` returns current status and candidate SHA. The caller can still abort the original signal during the hook. Cancellation passes its reason to `ua.abortCall`, and a thrown or rejected hook records `on_call_active_failed` with the original detail. Both paths use `interrupted`, run the configured teardown once and stop the runtime in `finally`. Correlation still runs, and a stop failure retains priority.

#### Pre-call cancellation

When a cancellation succeeds, `ok` is false, `status` is `cancelled`, `callOutcome` is `cancelled_before_call`, and `uaCalled` is false. The runtime fields record process state independently of the resource counters. Omitting `probePostCancel` leaves `counts: null` and **both** `zeroOrphans` flags false.

| Phase          | Cancellation reason      | Runtime result                                                  | `orphanCheck.status` without a probe | `orphanCheck.reasons[0]`    |
| -------------- | ------------------------ | --------------------------------------------------------------- | ------------------------------------ | --------------------------- |
| `before_start` | `aborted_before_start`   | No spawn or runtime registration                                | `not_run`                            | `aborted_before_start`      |
| `before_ready` | `cancelled_before_ready` | Start and cancel settle as `cancelled`                          | `missing_evidence`                   | `missing_post_cancel_probe` |
| `after_ready`  | `cancelled_after_ready`  | `stopRuntime` completes before the probe, final state `stopped` | `missing_evidence`                   | `missing_post_cancel_probe` |

An explicit `probePostCancel({ runNamespaceHash, candidateSha, phase })` can supply evidence in any of these phases. Return the cleanup object directly, including a controlled `trace` and all seven nonnegative safe integer counters from [`observedShape({ cleanup })`](../evidence/format.mjs). The coordinator validates a single snapshot. `orphanCheck.counts` contains the seven measured values and excludes the trace.

- All seven zeroes allow `orphanCheck.status: "pass"` and both `zeroOrphans` flags to be true if the runtime never started or confirmed exit. The lifecycle outcome stays `cancelled`.
- Positive counts produce `fail` with `post_cancel_orphans_detected`. The counts and all applicable residual codes are retained.
- A thrown or rejected probe produces `post_cancel_probe_error`. An invalid result, including `undefined`, an incomplete count set or an invalid trace, produces `post_cancel_probe_invalid`. Both fail the lifecycle and the orphan check with null counts.
- A startup `cancel_timeout` remains a failed start with `orphanCheck: null`, `zeroOrphans: false` and no probe. For unconfirmed cancellation or stop, `cancel_state_unconfirmed` or `runtime_stop_failed` takes precedence and even measured zeroes cannot confirm cleanup. Inspect `runtime.cancel`, `runtime.stop` and `runtime.finalStatus` for the process outcome.

Once the UA has started, normal and interrupted calls use `probePostHangup`, [`probeChannelEnd`](#in-call-observation-and-channel-end) and [UA session correlation](#ua-session-identity).

### 4. `ari-probes.mjs` (`VOICE-E2E-ASTERISK-001-DEV-13`)

`createAriProbes(config)` returns `{ probes }` with `probeInCall`, `probeHangup`, `probePostHangup`, `probeChannelEnd`, `teardownCall` and `probePostCancel`. Create one adapter per run, before `ua.startCall`, and add your own `probeRtpCounters`.

```js
import { setTimeout as sleep } from "node:timers/promises";

const { probes } = createAriProbes({
  runNamespaceHash,
  startedAt,          // execution.startedAt, UTC with milliseconds
  application,        // the Stasis application that owns the call
  callerEndpoint,     // PJSIP endpoint of the inbound leg, such as "carrier-trunk"
  request,            // ({ method, path, signal }) => Promise<{ status, body? }>, path below /ari
  subscribe,          // (onMessage, onInterrupted) => void, onMessage takes the raw text frame
  clock: { now: () => performance.now(), sleep: (ms, options) => sleep(ms, undefined, options) },
  hashId,             // createCorrelationHasher(runKey)
  storeArtifact,      // (bytes, { signal }) => Promise, writes to controlled storage
  counters: { openProviderSessions, orphanedFixtures, orphanedOffers, orphanedRecordings },
  requestTimeoutMs?,  // 2000, for each injected call
  waitTimeoutMs?,     // 5000, for each bounded wait
  pollIntervalMs?,    // 50
});
await runAsteriskLifecycle({ ...request, probes: { ...probes, probeRtpCounters } });
```

Importing the module opens no connection and reads no environment variable. Every member without `?` is required, including all four counter readers. A reader that fails or returns anything but a nonnegative integer fails the probe. It is never read as zero.

| Record field                                       | ARI source                                                                                                     |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `callIdHash`                                       | `channel.protocol_id` in the caller's `StasisStart`, which must equal `GET /channels/{id}`                     |
| `channelStartedMs`                                 | `StasisStart` of the one channel named `PJSIP/<callerEndpoint>-<8 hex digits>`                                 |
| `bridgeJoinedMs`                                   | The caller's `ChannelEnteredBridge`                                                                            |
| `externalMediaStartedMs`                           | `StasisStart` of the one `WebSocket/` channel that joined the same bridge                                      |
| `hangup.endedMs`                                   | The caller's earliest `ChannelHangupRequest`                                                                   |
| `hangup.cause`, `causeText`                        | `cause` and `cause_txt` of the caller's `ChannelDestroyed`                                                     |
| `hangup.initiatedBy`                               | `pbx` if that request has `soft: true`, otherwise `abort` for an interrupted call and `ua` for a completed one |
| `channelEndedMs`                                   | The caller's `ChannelDestroyed`                                                                                |
| `timeline`                                         | Every event of the application, sorted by event time. Holds type, time, cause and hashed IDs                   |
| `openChannels`, `openBridges`, `openExternalMedia` | `GET /channels` and `GET /bridges` for the whole isolated PBX, plus each resource by ID                        |

- **Time.** Every time is the event's own `timestamp` minus `startedAt`. Arrival time is not stored. A needed event with a missing or unreadable timestamp fails with `invalid_timestamp`, and one from before `startedAt` with `event_before_execution`. Repeated and reordered events give the same result.
- **Missing or contradictory.** `probeInCall` waits for the start events and then fails with the name of the missing one. `probeHangup` and `probeChannelEnd` return `undefined` when an end event never arrived. `probeChannelEnd` needs the end of both channels and the bridge, so its timeline is closed. Two callers, two bridges, or two different ends for one channel fail.
- **Interrupted stream.** After a gap, an unreadable frame or `ApplicationReplaced`, no event counts as evidence. Teardown and the resource counts still run, because they use HTTP.
- **Teardown.** The adapter first waits for a hangup under way to finish. It then sends `DELETE` for the caller, ExternalMedia and the bridge in turn, reading each back until it answers 404. A failure does not skip the rest. After a failed teardown, `probePostHangup` returns residual counts or fails with `teardown_unverified`, never seven zeroes. It deletes only resources tied to this call and counts any other as a residual.
- **Bounded waits.** One clock reading decides whether the wait held and gives `waitedMs`, rounded up. A settled wait therefore never exceeds `waitTimeoutMs`. Zero counts read after the limit are a timeout.
- **`releasedResourceIds`** names the three resources that were checked. The counters and `wait` say whether they are gone.
- **Cancellation.** The coordinator runs `probePostCancel` once the PBX has exited, when ARI is gone too. If [`inspectRuntime`](./runtime.mjs) shows a confirmed exit, or the run never started, no channel, bridge or ExternalMedia can exist. In any other state the adapter asks ARI and fails if it does not answer. The other four counters are always read.
- **Privacy.** Caller numbers, channel variables and Stasis arguments are dropped on arrival. Errors carry only fixed codes, since an injected function's message may quote a URL or credential.

### 5. `asterisk-driver.mjs` (`VOICE-E2E-ASTERISK-001-DEV-14`)

`createAsteriskDriver(config)` returns a plain, unfrozen `driver` object matching [`runtime.md`](./runtime.md)'s Request contract (`spawn`, `probePreStart`, `now`, `sleep`, and optional `pollIntervalMs`, `stopGraceMs`). It plugs directly into `startRuntime` and `runAsteriskLifecycle` with no second start/stop or readiness entry point. Importing the module spawns nothing and does not import `node:child_process`, `readiness.mjs`, or `PINS`.

```js
const driver = createAsteriskDriver({
  stagingRoot,          // validated solely via sip-ua-preflight/config.mjs generateConfig()
  spawnProcess,         // (binary, args, { cwd, env }) => rawChild (EventEmitter + kill + pid)
  runCommand,           // (binary, args, { cwd, env, timeoutMs, signal }) => Promise<{ exitCode, signal?, stdout, stderr, timedOut?, truncated? }>
  clock: { now, sleep },
  commandTimeoutMs?,    // default 2000 (fast CLI probes)
  timingTestTimeoutMs?, // default 5000 (`timing test`)
  pollIntervalMs?,      // forwarded to runtime.mjs when supplied
  stopGraceMs?,         // forwarded to runtime.mjs when supplied
});
await runAsteriskLifecycle({ ...request, driver });
```

- **Single private staging reuse.** All paths and expected identifiers come directly from `generateConfig(stagingRoot)` in [`sip-ua-preflight/config.mjs`](../sip-ua-preflight/config.mjs): daemon `${root}/opt/drts-pbx/sbin/asterisk`, library directory `${root}/opt/drts-pbx/lib` (`LD_LIBRARY_PATH`), config `${root}/etc/asterisk.conf`, control socket `${astrundir}/asterisk.ctl` (inside `stagingRoot`), PJSIP transport (`spike-transport`, `udp`, `127.0.0.1:15060`), endpoint (`spike-endpoint`, `transport=spike-transport`, `context=sip-ua-spike`), and dialplan (`sip-ua-spike`, `media-spike`).
- **Controlled `spawn(authorizedIdentity)`.** Rejects non-`isolated_hosted` or malformed identities before calling `spawnProcess`. Launches `[daemonPath, "-f", "-C", asteriskConfPath]` with `cwd: stagingRoot` and `env: { LD_LIBRARY_PATH }`. Wraps `rawChild` once (a **module-level** `WeakSet` rejects reuse across both the same driver and distinct driver instances, even after `SIGTERM` exit) into a frozen handle carrying immutable `environment`, `runNamespaceHash`, and `candidateSha` alongside `pid`, `once`, `on`, `removeListener`, and `kill`.
- **Bounded CLI execution.** `probePreStart(child)` rejects unknown handles with `EvidenceError("asteriskDriver.child", "unknown_process_handle")`. Each command runs `[daemonPath, "-C", asteriskConfPath, "-r", "-s", controlSocketPath, "-x", cliCommand]` (`-r` precedes `-s` per Asterisk 22.12.0 `main/asterisk.c:3782-3789`) and receives `{ cwd, env, timeoutMs, signal }`. On timeout the driver aborts `signal` (and never aborts it when the command settles before timeout); the injected `runCommand` adapter **must terminate the spawned CLI client process on abort** because Asterisk 22.12.0 `-x` remote clients (`main/asterisk.c`) otherwise wait up to 60 seconds without output and accumulate across readiness polls. Timeouts (sleep expiry, `timedOut: true`, or late return with `Math.ceil(ended - began) > timeoutMs`), non-zero `exitCode`, signal termination, `truncated: true`, rejected calls, missing trailing newlines, count mismatches, or unknown formats all return `undefined` (never ready).
- **No duplicate pin checks.** `coreVersion`, `moduleShow` (sorted, `Not Running` rows excluded), and `timingTest.module` (mapped from CLI output, never from `PINS`) are passed through to `checkPreStart` in [`readiness.mjs`](./readiness.mjs). Version mismatch, missing/extra/not-running modules, or wrong timing module are rejected by `checkPreStart`, not by the driver.

#### Asterisk 22.12.0 CLI output sources

Pinned tag: [`asterisk/asterisk@22.12.0`](https://github.com/asterisk/asterisk/tree/22.12.0). The [hosted gaps](#hosted-gaps) compare it with the real binary. All fixtures in [`asterisk-driver.test.mjs`](./asterisk-driver.test.mjs) are **synthetic data** modeled after the sources below and do not count as `pinned_runtime_and_ari` or `hosted_pbx_lifecycle` evidence.

| CLI command / flag           | Exact source (tag `22.12.0`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Parser rule & `preStart` mapping                                                                                                                                                                                                                                                                                                                                                               |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-f`, `-C`, `-r`, `-s`, `-x` | [`main/asterisk.c`](https://github.com/asterisk/asterisk/blob/22.12.0/main/asterisk.c#L3716-L3865), [`L4078-L4106`](https://github.com/asterisk/asterisk/blob/22.12.0/main/asterisk.c#L4078-L4106)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Daemon uses `-f -C <conf>`; remote CLI requires `-r` before `-s <ctl>` because `case 's'` only applies when `ast_opt_remote` is already set.                                                                                                                                                                                                                                                   |
| `core show version`          | [`main/asterisk.c`](https://github.com/asterisk/asterisk/blob/22.12.0/main/asterisk.c#L2361-L2380) (`handle_version`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Single line `Asterisk <ver> built by ... @ ... on a ... running ... on ...` ending in `\n` -> `coreVersion`.                                                                                                                                                                                                                                                                                   |
| `module show`                | [`main/cli.c`](https://github.com/asterisk/asterisk/blob/22.12.0/main/cli.c#L897-L914), [`L1011-L1049`](https://github.com/asterisk/asterisk/blob/22.12.0/main/cli.c#L1011-L1049); [`main/loader.c`](https://github.com/asterisk/asterisk/blob/22.12.0/main/loader.c#L2801-L2829), [`L2927-L2937`](https://github.com/asterisk/asterisk/blob/22.12.0/main/loader.c#L2927-L2937)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Requires exact header, footer count matching rows, unique names, valid status/support level. Excludes `Not Running`; returns sorted `Running` names -> `moduleShow`.                                                                                                                                                                                                                           |
| `pjsip show transports`      | [`res/res_pjsip/config_transport.c`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_pjsip/config_transport.c#L668-L1026), [`L1172-L1229`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_pjsip/config_transport.c#L1172-L1229), [`L1714-L1757`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_pjsip/config_transport.c#L1714-L1757); [`pjsip_cli.c`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_pjsip/pjsip_cli.c#L188-L216)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Requires header, separator, matching `Objects found: N` (`N > 0`), bindable protocol (`udp`/`tcp`/`tls`, never `ws`/`wss`/`Unknown`), and exact non-zero configured `bind`. `cli_print_body` returns `-1` if `find_state_by_transport` is `NULL`, which `transport_apply` only links after `PJ_SUCCESS`. Otherwise returns `undefined` (never `transportBound: true`).                         |
| `pjsip show endpoint <name>` | [`res/res_pjsip/pjsip_cli.c`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_pjsip/pjsip_cli.c#L36-L83), [`L152`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_pjsip/pjsip_cli.c#L152) (`context.recurse = 1`), [`L188-L236`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_pjsip/pjsip_cli.c#L188-L236); [`pjsip_configuration.c`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_pjsip/pjsip_configuration.c#L2106-L2214) (`cli_endpoint_print_header`); child headers: [`config_auth.c`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_pjsip/config_auth.c#L660-L673) (`I/OAuth`), [`location.c`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_pjsip/location.c#L1095-L1108), [`L1165-L1189`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_pjsip/location.c#L1165-L1189) (`Contact`, `Aor`), [`config_transport.c`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_pjsip/config_transport.c#L1714-L1727) (`Transport`), [`res_pjsip_endpoint_identifier_ip.c`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_pjsip_endpoint_identifier_ip.c#L854-L879) (`Identify`, `Match`), [`channels/pjsip/cli_commands.c`](https://github.com/asterisk/asterisk/blob/22.12.0/channels/pjsip/cli_commands.c#L247-L269) (`Channel`, `Exten`) | Requires trailing `\n\n`, `Endpoint:` header followed by 0–8 known recursive child headers in emission order and a non-indented `===` separator (rejects missing `===`, unknown header lines, duplicates, or out-of-order headers), endpoint row with non-`Invalid` state, and `ParameterName : ParameterValue` table matching configured `context` and `transport` -> `pjsip.endpointLoaded`. |
| `dialplan show <context>`    | [`main/pbx.c`](https://github.com/asterisk/asterisk/blob/22.12.0/main/pbx.c#L3833-L4142) (`print_ext`, `show_dialplan_helper`, `handle_show_dialplan`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Requires `[ Context '<ctx>' created by ... ]`, footer `-= E extension(s) (P priority/priorities) in C context(s). =-` matching parsed counts, and `<exten>` with priority `1` -> `dialplan.loaded`.                                                                                                                                                                                            |
| `timing test`                | [`main/timing.c`](https://github.com/asterisk/asterisk/blob/22.12.0/main/timing.c#L201-L275); [`res_timing_timerfd.c`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_timing_timerfd.c#L54-L56), [`res_timing_pthread.c`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_timing_pthread.c#L56-L58), [`res_timing_dahdi.c`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_timing_dahdi.c#L56-L58), [`res_timing_kqueue.c`](https://github.com/asterisk/asterisk/blob/22.12.0/res/res_timing_kqueue.c#L61-L63)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Exactly 3 lines (`Attempting...`, `Using the '<iface>'...`, `It has been <ms> milliseconds, and we got <ticks> timer ticks`), `rate > 0`, `elapsedMs > 0`, `ticks > 0`. Explicit map: `timerfd -> res_timing_timerfd.so`, `pthread -> res_timing_pthread.so`, `DAHDI -> res_timing_dahdi.so`, `kqueue -> res_timing_kqueue.so`; unknown names return `undefined`.                              |

#### Hosted gaps

The isolated run answers the four points that this module's tests left open:

1. **Socket.** `ss` shows `127.0.0.1:15060` held by the `asterisk` process of the run. The CLI text alone would not prove this.
2. **CLI output.** The real binary prints what the parsers expect, with one difference. On a host with only loopback, each remote command starts with `No ethernet interface found for seeding global EID.` The driver now drops that line. `module show` also lists 16 built-in modules, which the readiness check now pins.
3. **Timer.** `timing test` reports the `timerfd` module and 50 ticks in 1000 ms.
4. **Wiring.** [`isolated/`](#6-isolated-voice-e2e-asterisk-001) supplies the real process, clock, UA and probes.

### 6. `isolated/` (`VOICE-E2E-ASTERISK-001`)

```bash
tests/e2e/voice-audio/asterisk/isolated/build-pbx.sh \
  NEW_PRIVATE_EVIDENCE_DIRECTORY ASTERISK_ARCHIVE PJPROJECT_ARCHIVE \
  LIBSRTP_ARCHIVE SYSROOT PKG_CONFIG_WRAPPER
tests/e2e/voice-audio/asterisk/isolated/run-isolated.sh \
  NEW_PRIVATE_EVIDENCE_DIRECTORY PBX_PACKAGE BUILD_DIRECTORY \
  [refusal|completed|interrupted|no-return ...]
```

[`build-pbx.sh`](./isolated/build-pbx.sh) makes the PBX package. It runs [`voice-pbx-release-build`](../../../../operations/verification/voice-pbx-release-build/README.md) twice in an image that has the toolchain versions of `inputs.lock.json`, checks both builds and requires identical archives. The image is needed because the development VM has moved to a newer `binutils`, which `build.py` refuses. [`verify_pbx.py`](./isolated/verify_pbx.py) holds the digests of that package and checks it with the spike's own package check. The spike keeps its pin on the older 41-module package.

[`run-isolated.sh`](./isolated/run-isolated.sh) refuses an uncommitted tree and any PBX package but the pinned one. It builds the API and the Worker of `HEAD` in `BUILD_DIRECTORY`, a private clone that later runs reuse, and then starts one container with `--network none`, a read-only root, no capability but `NET_RAW` and a time limit. Only the builds before it use the network. Without case names all four run. A run with fewer cases records `complete: false`.

[`run.mjs`](./isolated/run.mjs) drives each call through the modules above without changing them: `runAsteriskLifecycle`, `createAsteriskDriver` and `createAriProbes`. Every call gets a fresh PBX and Worker. The API and the database last for the whole run.

| Part                  | What runs                                                                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PBX                   | The pinned Asterisk 22.12.0 package, with the configuration that `sip-ua-preflight` generates. [`staging.mjs`](./isolated/staging.mjs) changes the Stasis arguments, the entity ID and, for `refusal`, one `noload` line |
| Caller                | PJSUA2, the UA that `sip-ua-spike` selected, sending a synthetic tone                                                                                                                                                    |
| Worker, API, database | The candidate's own builds, and PostgreSQL 16 with every official migration                                                                                                                                              |
| Provider              | [A stand-in](./isolated/provider-double.mjs) for the provider's WebSocket. It hears the tone, asks for a human agent through the Worker's tool path and answers with another tone                                        |
| Google identity       | [A stand-in](./isolated/google-identity.mjs) for the metadata endpoint and the key set. The API still checks signature, issuer, audience and principal                                                                   |
| ARI events            | [A relay](./isolated/ari-relay.mjs) that copies the Worker's own event stream to the probes, because an application has only one                                                                                         |

| Case          | Must happen                                                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `refusal`     | A wrong build version is refused before the binary starts. The real binary without `res_srtp.so` is refused and stopped, and no call is placed   |
| `completed`   | The caller hears the reply and hangs up. The lifecycle passes with zero orphans, and the handoff in the database belongs to the same SIP Call-ID |
| `interrupted` | The run is aborted while the reply plays. The same checks pass                                                                                   |
| `no-return`   | The provider never sends audio. The lifecycle must fail with `rtp_pbx_to_ua_empty` alone, and still clean up                                     |

In all three calls the caller's number must reach the Worker in the Stasis arguments and must be in the API's call record. Each is its own check, and a call without either one fails.

Before the first call, the API must answer 401 to a request without a token and to one signed with a key that Google never published.

After the last case the runner compares every listening socket and process with those before the first. It also searches the evidence for the credentials it made. The evidence directory holds packet captures and stays private. `summary.json` contains only hashes, counters and verdicts. It names neither the Call-ID nor an SSRC. In each case directory, `worker.log` lists the Worker's API and ARI requests with their status, and `facts.json` holds the control text of the call's media socket.

#### Results

The package was rebuilt each time a module joined the list: `bridge_holding.so` for 44 modules, `res_pjsip_caller_id.so` for 45. The older records below stay as they were written.

##### 45-module package (paired-recording hangup fix, DEV-FIX-81ECBB397F653E13)

Run for `DEV-FIX-81ECBB397F653E13` (original card `VOICE-E2E-COMPOSE-001`; hand back the merged `dev` commit and rebuilt package digests to the GAP1 author to verify `finalize_recording`, unique dispatch, and zero-write rejection before Codex2's single entrypoint) on the development VM on 2026-12-26 (source commit `6188111cc15baad00f83addde55621c8f3d32f99`, lock commit `8f9545569b97aa740011b088e88fe1526effdd7c`, base `origin/dev` `01ff3a9da8989fc2790925f30fedc83085c63920`; supersedes round-1 package `af58d3a6...` reviewed at `fe1caa918d`, round-2 package `2b4e6254...` reviewed at `d6b1798a33`, and round-3 package `b189f915...` reviewed at `18ca8482aa`). `build-pbx.sh` built two bit-for-bit identical 45-module archives:

- `drts-pbx.tar.gz`: `19,234,189` bytes, SHA-256 `a3795d4da93e4823d2b787d2b2dcc8b16b03c00abbd103b7a8ae883ef13f95e7`
- `opt/drts-pbx/share/drts-build.json`: `57,222` bytes, SHA-256 `6ddc2db44860fddf243ed1123ddce66dac55bfc3875323c78c5d1821b08b3855`
- `opt/drts-pbx/lib/asterisk/modules/res_timing_timerfd.so`: `257,224` bytes, SHA-256 `6f23b7da49173766de39cfb99009ea89a4f59ba22091501624fef0b0b4d2ada9` (unchanged)
- `buildoptSum`: `da6642af068ee5e6490c5b1d2cc1d238` (unchanged); `inputs.lock.json` `sourceBytes`: `203,674`

Root causes fixed in `infra/gcp/voice-pbx/asterisk-modules/drts-paired-pilot.patch` (SHA-256 `1009549f67b05cee594f221b903156482a890ed2085f224ec5c984c2aa00f4f7`), `paired-capture-timeline.h`, and `func_drts_paired_recording.c`:

- **RC1 (sample-window clock boundary):** `include/asterisk/drts_paired_clock.h` anchors `utc_epoch` to window-0 start so the kernel timer fires at `utc_epoch + (sample_window + 1) * 20 ms`, ensuring every delivered window's end is already in the past before `StasisEnd`.
- **RC2 (queued-write gap during terminal hangup — refined after Codex round-1 review Finding 1):** `main/channel.c` records `skipped_before_write` and `skipped_hangup_flags` inside `ast_write_stream`'s entry hangup check before returning; `main/bridge_channel.c` calls `ast_drts_paired_recording_closing_window` only when `result < 0 && proof.observations == 0 && !proof.failed_writes && proof.skipped_before_write && ast_drts_paired_terminal_hangup_flags(proof.skipped_hangup_flags)`. Live write failures that induce `AST_SOFTHANGUP_DEV` inside `ast_write_stream` (`channel.c:5541-5542`) no longer masquerade as clean departures and fail the capture.
- **RC3 (softmix closing-window ordering — Codex round-1 review Finding 2):** `paired-capture-timeline.h`, `func_drts_paired_recording.c`, and `bridges/bridge_softmix.c` track `closing`/`closing_sample` separately from real `leg_departed` (`softmix_bridge_leave`). An unpaired softmix tick caused by a non-contributing carrier with terminal hangup records `closing_sample` without prematurely setting `departed`; in-flight windows with `first_sample < closing_sample` continue to be accepted (if proven) or fail the capture (if failed/gapped/invalid), while ticks `>= closing_sample` are ignored on gap and forbidden on accept.
- **RC4 (missed pre-close windows & unresolved gaps — Codex round-2 review Finding 1):** `paired-capture-timeline.h` tracks `closing_epoch`, guards `window->expirations - 1 > window->first_sample / DRTS_PAIRED_WINDOW_SAMPLES`, forbids `expirations != 1` on post-start accept, rejects timer-skipped spans (`missed_start = first_sample - (expirations - 1) * 160`) before closing in both `note_closing` and `note_gap`, and requires `next_sample == closing_sample` at real `note_departure` and `terminal_cutoff`. `bridges/bridge_softmix.c` (`softmix_bridge_leave`) and `main/bridge_channel.c` (`ast_bridge_channel_queue_frame` leaving path) report any in-flight paired frame dropped on terminal hangup via `closing_window` so genuine tail skips resolve `closing_sample` down to `next_sample` without hiding missed windows.
- **RC5 (bridge-scope errors masked by closing — Codex round-2 review Finding 2):** `bridges/bridge_softmix.c` sends `window = NULL` on non-two-party / mismatched-leg unpaired ticks (`softmix_handle_unpaired_window`) and on `softmix_bridge_join` when `bridge->num_channels != 2`; `paired-capture-timeline.h` never ignores `window = NULL` while `closing` is active, so a third leg or scope violation before real carrier departure always invalidates regardless of ordering.
- **RC6 (first-window paired write failure & failed RTP send witness — Codex round-3 review Finding 1):** `paired-capture-timeline.h` adds `drts_capture_note_write_failure` (invalidates even before the first window is committed, after a leading empty softmix tick, mid-call, and while closing; ignored after `carrier_departed`). `func_drts_paired_recording.c` distinguishes genuine leading empty softmix ticks (`carrier_id == NULL` with valid `window`) from authorized paired queueing/write failures (`carrier_id != NULL` with `!inbound || !outbound`), routing the latter to `drts_capture_note_write_failure` (and defensive `inbound && outbound && !carrier_id` to `drts_capture_note_gap(timeline, NULL)`). `include/asterisk/drts_carrier_write.h`, `res/res_rtp_asterisk.c`, and `main/bridge_channel.c` track `failed_writes` so failed/ICE/short `rtp_sendto` attempts taint `matched` and prevent a subsequent send or hangup skip in the same write call from publishing.

| Finding / Acceptance                                                                      | Source & edit location                                                                                                                                                    | Old repro → Fixed result                                                                                                                                                                                                                                                                                                                                                                                                   | Command, exit code, version & evidence                                                                                                                                                                          | Unverified / limit                                           |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Reproduce `SIP BYE` / `ARI DELETE` failure & distinguish RC1 vs RC2                       | `drts_paired_clock.h`, `drts_paired_recording.h`, `bridge_softmix.c`, `bridge_channel.c`, `channel.c`                                                                     | Old `778615da...` 14/14 calls: `live=200`, `final=404`, `raw=404/0`, `ari_delete_mod{9,12,15}` `liveEndMinusStasisMs=+8/+5/+2 ms`; offline probe separated `RC1_CLOCK_BOUNDARY` and `RC2_QUEUED_WRITE_GAP`                                                                                                                                                                                                                 | Isolated `drts-voice-asterisk:local` + offline probe; `.local/dev-fix-81ecbb397f653e13/repro-old/{live-14-cases-old-pkg.{json,log},native-root-causes.log}`                                                     | VM-local only; no external carrier / shared dev deploy       |
| Round-1 Finding 1: write failure setting `DEV` misclassified as departure                 | `drts_carrier_write.h`, `main/channel.c`, `main/bridge_channel.c`, `fixtures/native-provider-fixture.c`                                                                   | Baseline `fe1caa918d` (`write-fail-adds-dev`): `flags_after=0x1 departed=1 failed=0`, published `1280` B → Fixed: `departed=0 failed=1`, rejected (zero files); `hangup-write-fail-{dev,explicit}` still publish `1280` B via real `bridge_channel_write_paired_voice`                                                                                                                                                     | Offline C probe executing production `bridge_channel_write_paired_voice` (exit 0); `.local/dev-fix-81ecbb397f653e13/verify-r2/findings-1-2-repro.log`                                                           | Real network write-error fault injection TBD                 |
| Round-1 Finding 2: softmix premature `departed` drops proven tail window                  | `paired-capture-timeline.h`, `func_drts_paired_recording.c`, `bridges/bridge_softmix.c`, `fixtures/timeline.test.c`                                                       | Baseline `fe1caa918d`: before-written `1280` B (`320` samples) vs after-written `1920` B (`480` samples) → Fixed: **both** orderings publish identical `1920` B (`480` samples); `softmix-close-before-tail-{write-fail,obs0,seq-jump}`, `softmix-peer-missing-with-carrier-dev`, `softmix-both-hangup`, `softmix-close-no-depart` fail                                                                                    | Offline C probe executing production `bridge_channel_write_paired_voice` + `softmix_handle_unpaired_window` (exit 0); `.local/dev-fix-81ecbb397f653e13/verify-r2/findings-1-2-repro.log`                        | VM-local C replay; real SIP matrix below                     |
| Round-2 Finding 1: missed 20 ms window before hangup / unresolved pre-close gap           | `paired-capture-timeline.h`, `bridges/bridge_softmix.c`, `main/bridge_channel.c`, `fixtures/timeline.test.c`, `fixtures/native-provider-fixture.c`                        | Baseline `d6b1798a33` (`f1a`, `f1b`): `next=480 closing=640 invalid=0`, published `1280` B (`320` samples, `terminal=true gapFree=true`) → Fixed: `missed-window-before-softmix-close`, `missed-window-before-write-skip`, `missed-window-write-ok-control`, `unresolved-gap-before-depart` all rejected (0 files); `softmix-close-then-inflight-skip` and `post-close-missed-window` publish `1280` B                     | Offline C probe executing production clock, `softmix_handle_unpaired_window`, `bridge_channel_write_paired_voice`, timeline & spool (exit 0); `.local/dev-fix-81ecbb397f653e13/verify-r3/findings-r2-repro.log` | VM-local C replay; no real SIP clock-stall fault injection   |
| Round-2 Finding 2: third leg before real departure masked by `closing_sample`             | `paired-capture-timeline.h`, `bridges/bridge_softmix.c`, `include/asterisk/drts_paired_recording.h`, `fixtures/timeline.test.c`, `fixtures/native-provider-fixture.c`     | Baseline `d6b1798a33` (`f2_ab`, `f2_softmix_then_third`): `closing_sample=480 invalid=0`, published `1280` B (`f2_ba` rejected) → Fixed: `third-leg-before-write-skip` (B→A), `third-leg-after-write-skip` (A→B), `third-leg-after-softmix-close` all rejected (0 files); `two-leg-control-after-write-skip` publishes `1280` B                                                                                            | Offline C probe & native fixture (exit 0); `.local/dev-fix-81ecbb397f653e13/verify-r3/findings-r2-repro.log`; `verify-r4/native-final.log`                                                                      | VM-local C replay; live third-leg negative below             |
| Round-3 Finding 1: first-window paired RTP write failure / unmatched payload resets start | `paired-capture-timeline.h`, `func_drts_paired_recording.c`, `drts-paired-pilot.patch`, `fixtures/timeline.test.c`, `fixtures/native-provider-fixture.c`, `run-native.py` | Baseline `18ca8482aa` (`w1_sendto_fail_obs0`, `w1_unmatched`): `failed=0 skipped_through=320`, published `1280` B / `366` B cursor (`gapFree=true`, `sampleZeroUtc` shifted `.980Z`→`.000Z`); `w1_double_sendto_fail_then_ok` published `1920` B → Fixed: all three rejected (`failed=1 invalid=1`, 0 files); `three-windows-ok` publishes `1920` B (`.980Z`), `leading-unpaired-then-two-ok` publishes `1280` B (`.000Z`) | Offline C probe with patched `rtp_raw_write` witness snippet & 61-mode native fixture (exit 0); `.local/dev-fix-81ecbb397f653e13/verify-r4/{finding-r3-repro.log,native-final.log}`                             | VM-local C replay; no real SIP network fault injection       |
| Fixed 14 hangup cases (`sip_bye` / `ari_delete` × `mod{0,3,6,9,12,15,18}`)                | Same as above + `asterisk-22.12.0-patched.sha256` + `pinned-source.sh`                                                                                                    | **14/14** `live=200`, `final=200`, `raw=200`, `terminal=true`, `decoded=true`, `cutoff=true`, `distinct=true`, `after=2`, `0 active channels/calls`, `SOCKETS_EMPTY=true`                                                                                                                                                                                                                                                  | Isolated `drts-voice-asterisk:local` (`a3795d4d...`), exit 0; `.local/dev-fix-81ecbb397f653e13/verify-r4/live-14-cases-r4.{json,log}`                                                                           | Real PSTN / carrier jitter & GAP1 `finalize_recording` TBD   |
| Negatives incl. revoked authorization, wrong leg, third leg, peer-first, gap, zero-sample | `func_drts_paired_recording.c`, `paired-capture-timeline.h`, `fixtures/native-provider-fixture.c`, `StasisCallController`                                                 | Live **10/10** rejected (`final=404`, `raw=404/0`, `after=0`, `SOCKETS_EMPTY=true`); native **61/61** provider modes incl. `revoked-grant`, missed-window, unresolved-gap, third-leg orderings, and first-window / mid-window write failures                                                                                                                                                                               | Isolated `drts-voice-asterisk:local` (`negatives`), exit 0; `.local/dev-fix-81ecbb397f653e13/verify-r4/live-negatives-r4.{json,log}`; `verify-r4/native-final.log`                                              | Hosted D2 / live provider authorization excluded             |
| Rebuild 45-module package, sync single-version pins, reject prior & tampered packages     | `pinned-source.sh`, `inputs.lock.json`, `verify_capture.py`, `verify_pbx.py`, `no-return-evidence.{mjs,test.mjs}`, `test_spike.py`, `readiness.test.mjs`, `ci/*.test.mjs` | Dual build `check-1 == check-2` (`a3795d4d...`, `differentEntries: []`, 29/29 ELF negative tests each); `verify_pbx.py` & `verify_capture.py` accept round-4 (exit 0) and refuse old `778615da...`, round-1 `af58d3a6...`, round-2 `2b4e6254...`, round-3 `b189f915...`, and 1-byte tampered copy (exit 1)                                                                                                                 | `build-pbx.sh` (exit 0, 5m33s); `.local/dev-fix-81ecbb397f653e13/pbx-build-4/check-{1,2}/{compare,negative-tests}.log`; `.local/dev-fix-81ecbb397f653e13/verify-r4/package-verify-checks.log`                   | GAP1/COMPOSE pin consumers stay in their own PRs after merge |
| Same-SHA native, unit, isolated 4-case SIP regression & cleanup                           | `tests/e2e/voice-audio/asterisk/isolated/run-isolated.sh`, `fixtures/run-native.py`                                                                                       | Final candidate runs native fixtures, `run-isolated.sh` (`refusal`, `completed`, `interrupted`, `no-return`), Python/Node/Vitest, CI git checks, and cleanup at the exact final PR head SHA with `summary.json.candidateSha === HEAD`, `leftovers: []`, `failures: []`, zero leftover containers or `/tmp/drts-*` dirs                                                                                                     | Same-SHA receipts under `.local/dev-fix-81ecbb397f653e13/verify-r4/{native-final.log,isolated-run-final/summary.json,isolated-run-final.log,unit-tests.log,cleanup.log}`                                        | Independent review (Codex), CI, merge to `dev` pending       |

##### 45-module package

Run for `DEV-FIX-B212534FDBDA69C5` on the development VM on 2026-12-24 at `12d868e6b`. `build-pbx.sh` made the package from source commit `d51047749`. It has 19,235,898 bytes and SHA-256 `778615daaa40e3e26dbf7d85e758fb3d6e4b86496fb0458bcd998213c67e54b6`. All cases pass.

| Case                       | Result                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `refusal`                  | `build_rejected` without starting the binary, then `pre_start_rejected` for the missing module              |
| Identity control           | 401 and 401                                                                                                 |
| `completed`                | Lifecycle `pass`. 138 packets up and 82 down, none lost. 82 reply frames reached the caller                 |
| `interrupted`              | Lifecycle `pass`. 76 packets up and 22 down, none lost. 22 reply frames reached the caller before the abort |
| `no-return`                | RTP correlation fails with `rtp_pbx_to_ua_empty` alone, as intended. 304 packets up and 0 down, none lost   |
| Caller's number            | `sentToWorker` and `storedByApi` are true in all three calls                                                |
| Processes and sockets left | None                                                                                                        |

- **Package.** Compared with the 44-module archive, it has one more file, `res_pjsip_caller_id.so`, and a different build manifest. Every other member is identical. Both builds gave the same archive.
- **Old packages.** `verify_pbx.py` refuses the 43- and 44-module archives. Given the 44-module one, `run-isolated.sh` stops before it creates a directory.
- **Calls.** The other points listed for the 43-module run hold for all three calls here. The last change to the handoff came 105 to 149 ms after the BYE.
- **Number missing.** A diagnostic in a throwaway worktree changed what the runner saw. `completed` ran without `CALLERID(num)` in the dialplan, so both facts were false. In `interrupted` only `storedByApi` was forced to false, in `no-return` only `sentToWorker`. Each case failed on exactly those checks, and everything else in it still passed.
- **Key missing.** A second diagnostic started the API without its key, see [the caller's number](#the-callers-number).

The source commit and `12d868e6b` are on this card's branch only. After the squash merge, `git fetch origin refs/pull/<number of this card's PR>/head` brings them back.

##### Recorded CLI output

[`cli-output-22.12.0.json`](./cli-output-22.12.0.json) holds what the 45-module package printed in `completed` for `core show version`, `module show` and `timing test`. The other two calls printed the same. `module show` ends with `61 modules loaded`: the 45 in the package and 16 built in.

##### 44-module package

Run for `DEV-FIX-0F4CD98381F6E0FB` on the development VM on 2026-12-24 at `5e92e9d96`. `build-pbx.sh` made the package from source commit `f96ec5b3c`. It has 19,053,204 bytes and SHA-256 `892cda83bb14a84573144670d1795e823582e4ae4f3f58a99a8b3e2eb77bb4d9`. All cases pass.

| Case                       | Result                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `refusal`                  | `build_rejected` without starting the binary, then `pre_start_rejected` for the missing module              |
| Identity control           | 401 and 401                                                                                                 |
| `completed`                | Lifecycle `pass`. 135 packets up and 82 down, none lost. 82 reply frames reached the caller                 |
| `interrupted`              | Lifecycle `pass`. 73 packets up and 22 down, none lost. 22 reply frames reached the caller before the abort |
| `no-return`                | RTP correlation fails with `rtp_pbx_to_ua_empty` alone, as intended. 302 packets up and 0 down, none lost   |
| Processes and sockets left | None                                                                                                        |

- **Package.** Compared with the 43-module archive, it has one more file, `bridge_holding.so`, and a different build manifest. Every other member is identical. Both builds gave the same archive.
- **Old package.** `run-isolated.sh` refuses the 43-module archive before it creates a directory.
- **Calls.** The points listed for the 43-module run hold for all three calls here. The last change to the handoff came 90 to 116 ms after the BYE.
- **Dialling an agent.** A separate diagnostic, not a case of `run.mjs`, dialled a stand-in agent on loopback through the Worker's own `AriHttpClient`. The same package ran as built and with `noload=bridge_holding.so`. ARI answered 204 both times. With the module, the agent got the INVITE and its ringing came back as a `Dial` event. Without it, no INVITE was sent and the PBX logged `Could not create class stasis`. The agent never answered, so this does not show a connected handoff.

The source commit and `5e92e9d96` are on this card's branch only. After the squash merge, `git fetch origin refs/pull/4462/head` brings them back.

##### 43-module package

Run on the development VM on 2026-12-24 at `170de259c`, with the 43-module package that `build-pbx.sh` made (SHA-256 `00c2794987bbcbc1e07f480330fa062d71f55c760c8db49d2861633195b0240c`). All cases pass.

| Case                       | Result                                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `refusal`                  | `build_rejected` without starting the binary, then `pre_start_rejected` for the missing module              |
| Identity control           | 401 and 401                                                                                                 |
| `completed`                | Lifecycle `pass`. 133 packets up and 82 down, none lost. 82 reply frames reached the caller                 |
| `interrupted`              | Lifecycle `pass`. 71 packets up and 22 down, none lost. 22 reply frames reached the caller before the abort |
| `no-return`                | RTP correlation fails with `rtp_pbx_to_ua_empty` alone, as intended. 301 packets up and 0 down, none lost   |
| Processes and sockets left | None                                                                                                        |

In each of the three calls:

- The Worker accepts the 22.12.0 media greeting.
- Channels, bridges, ExternalMedia, provider sessions, open handoffs, recordings and fixtures all count zero after the hangup.
- The handoff belongs to the same SIP Call-ID. The caller hangs up while it is `queued`. It ends as `abandoned` with queue status `caller_dropped`, and the session as `closed` with media `ended`. The last change to the handoff came 59 to 108 ms after the BYE.
- `GET /ari/asterisk/info` answers 200.
- The caller's number did not arrive with this package, see [defect 3](#product-defects-found). The runner now fails a call without it.

#### Product defects found

The first run, on 2026-12-23 at `16321ba83`, failed in every call. None of the causes was in this card's write scope.

| #   | Defect                                                                                                                                         | State                                                                                                                                                                                                                                                                                                                      |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The Worker took only the `MEDIA_START` of Asterisk 22.6.0 and hung up on the pinned 22.12.0                                                    | Fixed by #4418. Confirmed in every call above                                                                                                                                                                                                                                                                              |
| 2   | A caller who hung up while waiting for an agent stayed in the queue                                                                            | Fixed by #4418. Confirmed in every call above                                                                                                                                                                                                                                                                              |
| 3   | The Worker does not get the caller's number                                                                                                    | Fixed. #4419 added `func_callerid.so`, which reads the number from the channel. `DEV-FIX-B212534FDBDA69C5` added `res_pjsip_caller_id.so`, which copies it there from the INVITE. Confirmed in every call of the [45-module package](#45-module-package). A deployment needs a key first, see [below](#the-callers-number) |
| 4   | The module list had no `res_ari_asterisk.so`, so `GET /ari/asterisk/info` answered 404                                                         | Fixed by #4419. The 200 is confirmed in every call. In `no-return`, the longest call, the Worker's sweep also read it and registered the caller for recovery. Recovering a detached caller was not exercised                                                                                                               |
| 5   | `deploy-dev.yml` gave the Worker an API address without `/api`. The same setting here made every admission 404 and every call end with SIP 603 | Fixed by #4456. `deploy-dev.yml` now ends `VOICE_API_BASE_URL` with `/api`. The effect was measured here only. The shared dev service was not checked                                                                                                                                                                      |

##### The caller's number

The number and the API's encryption key belong together. The runner sets `VOICE_DIALOGUE_SNAPSHOT_KEY_VERSION` and `VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY` for the API. A diagnostic on 2026-12-24 left them out and ran `completed` with the 45-module package. The API answered 503 `VOICE_CONTACT_REVISION_ENCRYPTION_UNCONFIGURED` each of the 13 times the Worker read the session. The provider got no audio from the caller, no handoff was made and the case failed.

A deployment must therefore give the API its key before it gets this PBX package. The [PBX README](../../../../infra/gcp/voice-pbx/README.md) has the order. `deploy-dev.yml` sets neither variable. What the shared dev service has at run time was not checked.

#### Not shown

- A real provider. The provider here is a stand-in, so nothing here speaks for C04.
- PSTN, a carrier trunk, or the shared dev environment.
- An agent answering the handoff. Every caller here hangs up while it is queued.
- A hangup before the Worker has written the handoff.
- A read-back confirmation. No call here reaches one.

---

## Reuse Boundary

- **Module and version pins** come from [`infra/gcp/voice-pbx/lib/constants.ts`](../../../../infra/gcp/voice-pbx/lib/constants.ts) and [`operations/verification/voice-pbx-release-build/inputs.lock.json`](../../../../operations/verification/voice-pbx-release-build/inputs.lock.json) via `readiness.mjs`'s `PINS`.
- **Archive, manifest, and ELF digests** remain exclusively [`sip-ua-spike/verify_capture.py`](../sip-ua-spike/verify_capture.py)'s responsibility (`build.preflightExitCode === 0` attestation).
- **Process ownership & bounded wait/kill** remain exclusively [`runtime.mjs`](./runtime.mjs)'s responsibility (`startRuntime`, `cancelRuntime`, `stopRuntime`, `inspectRuntime`). `lifecycle.mjs` wraps `driver.probePreStart` solely to observe the passing `preStart` payload without altering `driver`'s descriptor behavior or re-checking `PINS`.
- **Evidence v2 shapes** (`observedShape({ sip, ari, cleanup })`, `controlledArtifact`, `hash`, `commitSha`) are reused directly from [`evidence/format.mjs`](../evidence/format.mjs). The in-call observation is a partial shape defined in `readiness.mjs` from the same field validators. The joined record goes through `observedShape({ ari })` unchanged.
- [`pbx_peer.py`](../sip-ua-spike/pbx_peer.py) remains the reference for real ARI `StasisStart`/bridge/`ExternalMedia`/`DELETE`+`GET` cleanup behavior on hosted runs.

---

## Positive & Negative Verification Matrix

| Scenario                                                                      | Path / Trigger                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Expected Outcome                                                                                                                                                                                                                                                                                                                               | Covered By                                                 |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Normal call + hangup + cleanup                                                | `startRuntime` -> `ua.startCall` -> `probeInCall` -> `ua.hangupCall` -> `teardownCall` -> probes -> `stopRuntime`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `ok: true`, `status: "pass"`, `callOutcome: "completed"`, `zeroOrphans: true`, `finalStatus: "stopped"`                                                                                                                                                                                                                                        | `lifecycle.test.mjs` §1                                    |
| Mid-call interrupt / abort cleanup                                            | `AbortController.abort()` inside `onCallActive` -> `ua.abortCall` -> cause `31` correlated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `ok: true`, `status: "pass"`, `callOutcome: "interrupted"`, `zeroOrphans: true`, `hangupCall` not called                                                                                                                                                                                                                                       | `lifecycle.test.mjs` §2                                    |
| Pre-ready cancel (`cancelRuntime`) with or without counts                     | `AbortController.abort()` while `probePreStart` returns `undefined`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `cancelled_before_ready`, `uaCalled: false`, `finalStatus: "cancelled"`, orphan verdict `pass` for measured zeroes or `missing_evidence` without a probe                                                                                                                                                                                       | `lifecycle.test.mjs` §3                                    |
| Post-cancel orphan / `cancel_timeout` / pre- & post-ready aborts              | `probePostCancel` has `openChannels: 1`, process ignores `SIGTERM`/`SIGKILL`, pre-aborted signal, or `abortedAfterReady` (`cancelled_after_ready` stops runtime before `probePostCancel`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `post_cancel_orphans_detected` (`fail`), `cancel_timeout` (`fail`), `aborted_before_start` (`cancelled`, 0 spawns), `cancelled_after_ready` (`stopped` before `probePostCancel`)                                                                                                                                                               | `lifecycle.test.mjs` §3                                    |
| Build / pre-start version & module mismatch                                   | Wrong `build.asteriskVersion`, missing `res_pjsip.so`, extra `res_timing_pthread.so`, wrong `coreVersion`, timed-out `timingTest`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `status: "fail"` (`build_rejected` / `pre_start_rejected`), `uaCalled: false`, process never spawned or cleanly `SIGTERM`'d                                                                                                                                                                                                                    | `lifecycle.test.mjs` §4                                    |
| Residual orphan controls (`completed` & `interrupted`)                        | Non-zero `openChannels`, `openBridges`, `openExternalMedia`, `openProviderSessions`, `orphanedRecordings`, cross-run `releasedResourceIds`, `wait.timedOut`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `status: "fail"`, `reason: "orphan_resources_remaining"`, `zeroOrphans: false`, `stopRuntime` still runs                                                                                                                                                                                                                                       | `lifecycle.test.mjs` §5                                    |
| RTP counter anomalies                                                         | Missing `rtp`, zero `pbxToUa` packets/bytes, `externalMediaIdHash` mismatch vs `inCall.ari`, `uaToPbx` `120` pkts / `19199` bytes, identical `ssrcHash`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `status: "fail"` (`missing_evidence` / `rtp_correlation_failed`: `rtp_pbx_to_ua_empty`, `rtp_external_media_id_mismatch`, `rtp_ua_to_pbx_pcmu_payload_mismatch`, `rtp_ssrc_not_distinct`)                                                                                                                                                      | `lifecycle.test.mjs` §6                                    |
| RTP PCMU payload, distinct SSRC & `lostPackets` matrix (`DEV-4`)              | `19199`/`19201`/`19360` & `18879`/`18881`/`19040` bytes, identical `ssrcHash`, `lostPackets` substitution/folding, zero `payloadBytes`, safe-int `BigInt` boundary, normal & interrupted RTP regressions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Distinct `pass` / `blocked` (`missing_evidence`) / `fail` (`rtp_correlation_failed`), preserved orphan & SIP precedence, ID correlation, teardown, `zeroOrphans: true`, `SIGTERM` stop                                                                                                                                                         | `rtp-correlation.test.mjs`                                 |
| Hangup cause & SIP correlation anomalies                                      | Missing `hangup` or `sip`, SIP/ARI `hangupCause` mismatch, abnormal cause (`41`) or `initiatedBy: "abort"` on `completed` call, `callIdHash` / `channelIdHash` mismatch, non-monotonic SIP timestamps                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `status: "fail"` (`hangup_correlation_failed` / `sip_correlation_failed` / `missing_evidence`)                                                                                                                                                                                                                                                 | `lifecycle.test.mjs` §7                                    |
| Stop failure & exception safety                                               | `stop_timeout` (`exitOn: []`), `ua.startCall` throws, `ua.hangupCall` throws, `probeInCall` throws                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `runtime_stop_failed` (`fail`) or error code with `teardownCall` + `stopRuntime` still executed                                                                                                                                                                                                                                                | `lifecycle.test.mjs` §8                                    |
| Stop timeout cannot report zero orphans (`completed`/`interrupted`, `DEV-11`) | `exitOn: []`, `stopTimeoutMs: 20`, `stopGraceMs: 5`, all seven measured counters zero                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `status: "fail"`, `reason: "runtime_stop_failed"` ahead of any earlier probe error, `zeroOrphans: false` and `orphanCheck.zeroOrphans: false` (never `pass`), counts preserved, `teardownCall`/`stopRuntime` each run once; confirmed stops and genuine residual orphans unaffected                                                            | `runtime-stop-evidence.test.mjs`                           |
| Channel end after teardown (`completed`/`interrupted`, `DEV-12`)              | ARI events on a virtual clock. End or timeline sent during the call. Absent, throwing, foreign, malformed, early or tied channel end. Seven residual counters, contradictory SIP/RTP/hangup and stop timeout with the end missing                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Time-ordered probes pass and yield the final `ari`. The other cases follow the [channel end table](#in-call-observation-and-channel-end), with zero orphans confirmed only for the tied end                                                                                                                                                    | `in-call-observation.test.mjs`                             |
| ARI probe adapter (`completed`/`interrupted`, `DEV-13`)                       | Simulated PBX on a virtual clock behind the real runtime, readiness and lifecycle modules. Late, repeated, reversed, missing, foreign and unreadable events, stream gaps, faults on every DELETE and readback, counter readers, foreign Call-ID, cross-run mixing and three cancellation phases                                                                                                                                                                                                                                                                                                                                                                                            | Pass for the production order whatever the delivery. Fixed failure codes otherwise, no zero orphans from an unverified cleanup and no raw identifier in any output                                                                                                                                                                             | `ari-probes.test.mjs`                                      |
| Asterisk driver (`spawn` & `probePreStart`, `DEV-14`)                         | Synthetic Asterisk 22.12.0 CLI outputs behind real `startRuntime` and `runAsteriskLifecycle`. Config/staging validation, handle identity & same-/cross-instance reuse rejection, `-r` before `-s`, retry polling, completed & interrupted lifecycles, pre-ready cancel, version/module/`Not Running`/timing-module mismatches, full 9-line recursive endpoint header + subset/1-line positive controls + missing `===`/unknown/duplicate header negatives, timeouts (including fractional sub-ms clock and `timeoutMs`/`AbortSignal` abort-on-timeout without aborting normal completions), non-zero exit, signal, truncation, malformed output, and 13 `transportBound` negative controls | Passes `startRuntime` & both lifecycle outcomes for valid synthetic output; `checkPreStart` rejects version/module/timing mismatches; cross-instance raw-child reuse fails with `process_handle_reused`; timeouts abort `signal` and return `undefined`; failures/unobserved transport never report `ready` or inferred `transportBound: true` | `asterisk-driver.test.mjs`, `asterisk-driver.node.test.ts` |
| Security & concurrent namespace isolation                                     | `environment: "production"` (even pre-aborted), malformed `ua`, concurrent `nsA` pass + `nsB` fail                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `EvidenceError` thrown without spawn; concurrent runs isolated with independent `stopRuntime`                                                                                                                                                                                                                                                  | `lifecycle.test.mjs` §9                                    |
| Pure `verifyLifecycleEvidence` aggregation                                    | Full `completed` & `interrupted`, missing `rtp` (`blocked`), missing `build` + residual bridge (`fail` beats `blocked`), malformed envelope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Exact `pass` / `blocked` / `fail` verdicts and `EvidenceError` throws                                                                                                                                                                                                                                                                          | `lifecycle.test.mjs` §10                                   |

---

## Integration Boundaries: `VOICE-E2E-SIP-UA-SPIKE-001` & `VOICE-E2E-COMPOSE-001`

1. **`VOICE-E2E-SIP-UA-SPIKE-001` (Selected UA Adapter Boundary)**:
   - `lifecycle.mjs` never imports or spawns any SIP binary or library (`baresip`, `pjsua`, `sipp`, Python `caller.py`, etc.).
   - The hosted adapter returns the [UA session identity](#ua-session-identity) from `ua.startCall`. Both `ua.hangupCall` and `ua.abortCall` return `{ sip }` with the same `callIdHash` in the [`observedShape({ sip })`](../evidence/format.mjs) format.
2. **`VOICE-E2E-COMPOSE-001` (Unified COMPOSE Entry Point Boundary)**:
   - [`compose/lifecycle.mjs`](../compose/lifecycle.mjs) owns cross-module resource composition. The parent card's hosted Asterisk stage should pass its `driver`, `ua`, `probes` and `AbortSignal` to `runAsteriskLifecycle`. For cancellation, supply `probes.probePostCancel` with the current run's cleanup evidence and check `orphanCheck` before claiming zero orphans. COMPOSE remains the sole writer of the unified run evidence bundle.
   - `tests/e2e/voice-audio/asterisk/` never defines a second COMPOSE runner, case registry, or workflow.

### Hosted probe sources

[`ari-probes.mjs`](#4-ari-probesmjs-voice-e2e-asterisk-001-dev-13) implements the ARI probes. The parent card supplies the `driver`, `ua`, `probeRtpCounters` and the functions injected into the adapter. The sources below are from [Asterisk 22.6.0](https://github.com/asterisk/asterisk/tree/22.6.0), the pin at the time. The pin is now 22.12.0, and the [isolated run](#confirmed-on-the-running-pbx) checks what the adapter relies on.

#### Event stream

Open the stream before `ua.startCall` and keep it until `probeChannelEnd` returns. Two facts limit where it can come from.

- `StasisStart` is [published only to the application the channel entered](https://github.com/asterisk/asterisk/blob/22.6.0/res/res_stasis.c#L1097). A separate observer application never sees it, even with `subscribeAll=true`.
- An application has [one WebSocket at a time](https://github.com/asterisk/asterisk/blob/22.6.0/rest-api/api-docs/events.json#L382). A second connection to the Worker's application takes its events away and stops it from handling calls.

Feed the adapter a copy of the stream the Worker itself receives, for example from a relay between the Worker and ARI. The stream must use `subscribeAll=true`, as [`ari-event-stream.ts`](../../../../apps/voice-media-worker/src/pbx/ari-event-stream.ts) does. Without it, Asterisk [drops the channel subscription](https://github.com/asterisk/asterisk/blob/22.6.0/res/res_stasis.c#L1149) at `StasisEnd`, and `ChannelDestroyed` may never arrive.

#### Confirmed in the 22.6.0 source

| Fact                                                                                                                                        | Source                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `channel.protocol_id` is the Call-ID of the PJSIP dialog, copied into a 256-byte buffer                                                     | [`stasis_channels.c`](https://github.com/asterisk/asterisk/blob/22.6.0/main/stasis_channels.c#L314), [`chan_pjsip.c`](https://github.com/asterisk/asterisk/blob/22.6.0/channels/chan_pjsip.c#L1291)   |
| The channel variable for the same value is `CHANNEL(pjsip,call-id)`. The adapter does not need it                                           | [`dialplan_functions.c`](https://github.com/asterisk/asterisk/blob/22.6.0/channels/pjsip/dialplan_functions.c#L304)                                                                                   |
| Event times look like `2026-12-23T09:00:00.090+0800`, in the PBX's own zone and without a colon                                             | [`localtime.h`](https://github.com/asterisk/asterisk/blob/22.6.0/include/asterisk/localtime.h#L103)                                                                                                   |
| `ChannelDestroyed` carries `cause` and `cause_txt`                                                                                          | [`app.c`](https://github.com/asterisk/asterisk/blob/22.6.0/res/stasis/app.c#L411)                                                                                                                     |
| ARI `DELETE` on a live channel sets its cause to 16 and publishes a request with `soft: true`, whose `cause` is a flag and not a Q.850 code | [`resource_channels.c`](https://github.com/asterisk/asterisk/blob/22.6.0/res/ari/resource_channels.c#L968-L972), [`channel.c`](https://github.com/asterisk/asterisk/blob/22.6.0/main/channel.c#L2439) |
| The end of a SIP session publishes a request without `soft`                                                                                 | [`chan_pjsip.c`](https://github.com/asterisk/asterisk/blob/22.6.0/channels/chan_pjsip.c#L2941), [`channel.c`](https://github.com/asterisk/asterisk/blob/22.6.0/main/channel.c#L1205)                  |

#### Confirmed on the running PBX

From the [isolated run](#results):

- `protocol_id` equals the Call-ID of the UA's INVITE byte for byte.
- `cause` is 16 after an interrupted call too, on both the SIP and the ARI side. The offline doubles use 31.
- The relay delivers `ChannelDestroyed` for both channels and `BridgeDestroyed` before the waits end.

#### Other sources

- **`driver.probePreStart`** is implemented by [`asterisk-driver.mjs`](#5-asterisk-drivermjs-voice-e2e-asterisk-001-dev-14), which reads the CLI commands (`core show version`, `module show`, `pjsip show transports`, `pjsip show endpoint <name>`, `dialplan show <context>`, and `timing test`) over the staging control socket with injected process, command and clock adapters. See [hosted gaps](#hosted-gaps) for what the real binary showed.
- **`probes.probeRtpCounters`** reads the packet capture of both directions, as [`rtp/track-evidence.mjs`](../rtp/track-evidence.mjs) does. `GET /ari/channels/{id}/rtp_statistics` needs a live channel, so store any cross-check from it before hangup.
- **`counters`** come from the Worker, the isolated database and `GET /ari/recordings/stored`.
- **`ua.*`** reads the SIP UA's own signalling trace. Record the BYE time as `sip.endedMs`. The channel end may not precede it, so a later value such as the time of the BYE response could fail a sound call.

The hosted call, both WAV tracks, the no-return control and the measured zero-orphan cleanup belong to [`isolated/`](#results). Offline results from this directory must not be filed as `hosted_pbx_lifecycle` or `pinned_runtime_and_ari`.

---

## Offline Verification & Results

### DEV-14 Asterisk driver

Parent card `VOICE-E2E-ASTERISK-001` keeps its delivery, candidate and external acceptance. Once merged to `dev`, the parent card reconnects at the `driver` argument of `runAsteriskLifecycle` (or `startRuntime`) in its hosted Asterisk stage, injecting real `spawnProcess`, `runCommand`, and clock adapters alongside the selected SIP UA after `VOICE-E2E-SIP-UA-SPIKE-001`. `readiness.mjs`, `runtime.mjs`, `lifecycle.mjs`, `ari-probes.mjs`, `sip-ua-preflight/`, `sip-ua-spike/`, `compose/`, `ci/`, and production PBX files are unchanged.

Base `badc2f48f8487a73940225b2aa4cb8be4edbbe89`, Node `v22.23.2`, Vitest `4.1.4`, run on the development VM. No Asterisk, SIP UA, Docker, or network service was started. **All CLI outputs are synthetic Asterisk 22.12.0 data** and do not count as `pinned_runtime_and_ari` or `hosted_pbx_lifecycle` evidence.

TDD red-to-green verification: before creating `asterisk-driver.mjs`, `timeout 30s node --test tests/e2e/voice-audio/asterisk/asterisk-driver.test.mjs` exited `1` with `ERR_MODULE_NOT_FOUND` for `asterisk-driver.mjs`. After implementing `asterisk-driver.mjs` and fixing the test double `virtualClock` to advance only when an unaborted sleep completes, all 67 cases pass.

```sh
timeout 60s node --test tests/e2e/voice-audio/asterisk/asterisk-driver.test.mjs
timeout 120s node_modules/.bin/vitest run tests/e2e/voice-audio/asterisk/asterisk-driver.node.test.ts --maxWorkers=1
timeout 180s node --expose-gc --test tests/e2e/voice-audio/asterisk/*.test.mjs
timeout 60s node --test tests/e2e/voice-audio/compose/lifecycle.test.mjs
timeout 120s node_modules/.bin/eslint --max-warnings=0 tests/e2e/voice-audio/asterisk/asterisk-driver.mjs tests/e2e/voice-audio/asterisk/asterisk-driver.test.mjs tests/e2e/voice-audio/asterisk/asterisk-driver.node.test.ts
timeout 60s node_modules/.bin/prettier --check tests/e2e/voice-audio/asterisk/asterisk-driver.mjs tests/e2e/voice-audio/asterisk/asterisk-driver.test.mjs tests/e2e/voice-audio/asterisk/asterisk-driver.node.test.ts tests/e2e/voice-audio/asterisk/README.md
timeout 120s python3 tools/ci/check_test_coverage.py
```

| Check / Acceptance                                                    | Result                                                                                                                                         | Exit   | Still open                                  |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------- |
| `asterisk-driver.test.mjs` (positive + negative synthetic CLI matrix) | `73/73` pass, `0` fail, `0` cancelled, `0` skipped, `0` todo                                                                                   | `0`    | Real Asterisk 22.12.0 CLI transcripts       |
| `asterisk-driver.node.test.ts` (Vitest TAP wrapper)                   | `1/1` pass (verifies `1..73`, `# tests 73`, `# pass 73`, `# fail 0`, `# skipped 0`, `# todo 0`)                                                | `0`    | CI execution on candidate SHA               |
| Full `tests/e2e/voice-audio/asterisk/*.test.mjs` (`--expose-gc`)      | `771/771` pass (`698` pre-existing + `73` new), `0` fail, `0` cancelled, `0` skipped, `0` todo                                                 | `0`    | Live hosted call wiring on parent card      |
| `tests/e2e/voice-audio/compose/lifecycle.test.mjs`                    | `18/18` pass, `0` fail, `0` skipped, `0` todo                                                                                                  | `0`    | None offline                                |
| `eslint --max-warnings=0` (new `.mjs` / `.node.test.ts`)              | `0` errors, `0` warnings                                                                                                                       | `0`    | None                                        |
| `prettier --check` (new `.mjs` / `.node.test.ts` files)               | `3/3` formatted cleanly (skipped whole-file README rewrite to avoid churning unrelated historical sections)                                    | `0`    | None                                        |
| `python3 tools/ci/check_test_coverage.py`                             | `all 130 test files yield tests CI runs`                                                                                                       | `0`    | None                                        |
| `transportBound` & OS socket proof                                    | 13 negative controls return `undefined` (never `transportBound: true`); live kernel socket bind check listed under [hosted gaps](#hosted-gaps) | `pass` | Kernel socket proof + `Claude2` review & CI |

#### Rework of `bec20c767`

Claude2 reopened `bec20c7678f608cebf4eb868e6c46f349c11c1e8` (PR `#4363`) with three findings (evidence: `.local/review-voice-e2e-asterisk-001-dev-14-bec20c767/`). `endpoint.txt` is source-derived from Asterisk `22.12.0`, not a live PBX transcript.

| Finding／驗收項                                                                   | 原始碼依據與修改位置                                                                                                                                                                                                                  | 舊版重現 → 修正版結果                                                                                                                                                                                                                                     | 命令、退出碼、執行版本與證據位置                                                                                                                                                       | 未驗項與具體限制                                                    |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| F1 (blocker): `pjsip show endpoint` rejected Asterisk 22.12.0 9-line header       | `asterisk-driver.mjs` (`PJSIP_ENDPOINT_CHILD_HEADER_PATTERNS`, `parsePjsipEndpoint`); `pjsip_cli.c:152`, `pjsip_configuration.c:2106-2124` + 5 child formatters cited above; `asterisk-driver.test.mjs` 9-line fixture + `Match:` row | `bec20c767`: `probe.mjs` A `ready_timeout` stuck on `pjsip show endpoint spike-endpoint` (`polls: 8`, `signals: 1`) → Fixed: A `ok: true, status: "ready"` (`polls: 1`, `signals: 0`); missing `===`, unknown & duplicate header lines return `undefined` | `node .local/review-voice-e2e-asterisk-001-dev-14-bec20c767/probe.mjs <wt>` exit `0`; `asterisk-driver.test.mjs` `73/73` exit `0` (Node `v22.23.2`)                                    | Live Asterisk `22.12.0` CLI transcript still pending hosted run     |
| F2: Same raw child accepted by a second driver instance after `SIGTERM` exit      | `asterisk-driver.mjs` moved `usedRawProcesses` `WeakSet` to module scope (`spawnedHandles` stays per-driver); added cross-instance reuse test in `asterisk-driver.test.mjs`                                                           | `bec20c767`: `probe.mjs` C2 `ok: true, status: "ready"` (`signals: 1`) → Fixed: C2 `ok: false, status: "failed", reason: "spawn_failed"` (`polls: 0`, `signals: 1`); direct `driver2.spawn()` throws `process_handle_reused`                              | `node .local/review-voice-e2e-asterisk-001-dev-14-bec20c767/probe.mjs <wt>` exit `0`; `asterisk-driver.test.mjs` `73/73` exit `0` (Node `v22.23.2`)                                    | OS-level process identity across separate Node processes is hosted  |
| F3: Timed-out CLI command never signaled adapter to terminate `-x` client process | `asterisk-driver.mjs` `runCli` passes `{ cwd, env, timeoutMs, signal }` and aborts `commandAbort` in `finally` iff `!commandSettled`; README documents adapter abort responsibility; test added in `asterisk-driver.test.mjs`         | `bec20c767`: `probe-timeout.mjs` passed only `["cwd","env"]` (5 timed-out probes left 5 open calls) → Fixed: passes `["cwd","env","timeoutMs","signal"]`; test confirms 5 timeouts abort 5 signals (`openClients: 0`) and normal calls never abort        | `node .local/review-voice-e2e-asterisk-001-dev-14-bec20c767/probe-timeout.mjs <wt>` exit `0` (adapter-less probe keeps its own count `5`); `asterisk-driver.test.mjs` `73/73` exit `0` | Real `runCommand` child termination on `AbortSignal` is parent-card |

### DEV-13 ARI probe adapter

Parent card `VOICE-E2E-ASTERISK-001` keeps its delivery, candidate and external acceptance. It connects this work at the `probes` argument of `runAsteriskLifecycle` in its hosted Asterisk stage, with the inputs listed under [hosted probe sources](#hosted-probe-sources). `lifecycle.mjs`, `readiness.mjs` and `runtime.mjs` are unchanged, and no defect was found in them.

Base `23d654b26d6874b702334b652067f4fc8e6525a5`, Node 22.23.2, Vitest 4.1.4, run on the development VM. No SIP UA, PBX or container was started. The PBX is simulated. The runtime, readiness and lifecycle modules are the real ones.

```sh
v=tests/e2e/voice-audio
d="$v/asterisk"
timeout 60s node --test "$d/ari-probes.test.mjs"
timeout 180s node --expose-gc --test "$d"/*.test.mjs
timeout 180s node --test "$v"/compose/*.test.mjs "$v"/evidence/*.test.mjs "$v"/rtp/*.test.mjs
timeout 120s node_modules/.bin/vitest run "$d/ari-probes.node.test.ts" --maxWorkers=1
```

| Acceptance                                            | Coverage in [`ari-probes.test.mjs`](./ari-probes.test.mjs)                                                                                                 | Result | Still open                         |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------------------------------- |
| Records go straight into the lifecycle, both outcomes | Unedited adapter output through `runAsteriskLifecycle`, and cancellation in all three phases                                                               | pass   | Real UA and PBX                    |
| Event time only                                       | 400 ms delay, reversed and repeated delivery, two time zones, late read, 30 unreadable timestamps per outcome                                              | pass   | Real event stream                  |
| In-call record and channel end                        | Missing start events, foreign channels, `StasisEnd` alone, conflicting ends, spike order                                                                   | pass   | Real event order                   |
| Call-ID read from the PBX                             | Different UA Call-ID fails with `sip_ari_call_id_mismatch`. Absent or changed readback fails                                                               | pass   | Byte equality with a real INVITE   |
| Delete and read back                                  | Seven faults on each of the three resources, late release, foreign residual                                                                                | pass   | Real release times                 |
| Post-hangup wait                                      | A clock that moves 0.6 ms per reading, with the last read at 999 and 1000 of 1000 ms                                                                       | pass   | Real release times                 |
| Injected counters                                     | Missing, failing, hanging, invalid and residual reader for each of the four                                                                                | pass   | Real readers                       |
| Stream gaps, run mixing, privacy                      | Four kinds of gap before and during the call, cross-run cases. Every lifecycle case scans the result, the records and the stored bytes for raw identifiers | pass   | Real relay                         |
| Full suites                                           | New 275/275. Asterisk 698/698, of which 423 existed before. COMPOSE, evidence and RTP 1602/1602. All exit 0, 0 skipped                                     | pass   | Gemini2 review, CI and `dev` merge |

To check that the tests detect faults, 32 small faults were loaded in place of the adapter one at a time, among them arrival time as a fallback, an ignored `DELETE` status and zero for a failed reader. The first run missed three: event order, a release after the wait had ended, and timeline order. After those cases were strengthened, every fault failed at least one test.

#### Rework of `172b49543`

Gemini2 found one blocking defect (F1) and one minor point.

| Finding                                                                                                                                                                                       | Change in [`ari-probes.mjs`](./ari-probes.mjs)                                                                 | `172b49543`                                                                  | Fixed      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ---------- |
| F1. `probePostHangup` read the clock again after `until` had judged the limit, so a settled wait could report 1001 of 1000 ms and `checkPostHangup` rejected it with `waited_exceeds_timeout` | `until` returns `{ settled, waitedMs }` from a single reading, and `probePostHangup` no longer reads the clock | The new suite fails 2 of 275, the 999 ms case of each outcome                | 275/275    |
| The timeline comparator returned 1 for equal events                                                                                                                                           | It returns 0                                                                                                   | Same bytes, since equal events are identical. No test can tell the two apart | Same bytes |

Five faults in the new wait logic, including a second clock reading after the limit was judged, each failed at least two tests.

These results do not show that `pinned_runtime_and_ari` or `hosted_pbx_lifecycle` has passed.

### DEV-12 channel end after teardown

The coordinator captured `probeInCall` before hangup, yet `checkInCall` required `channelEndedMs` in that record. A probe that reported only what had happened could not pass. The older doubles hid this because they returned a prepared end time during the call.

[`in-call-observation.test.mjs`](./in-call-observation.test.mjs) puts the ARI events on a virtual clock that moves only when the coordinator calls an adapter, and its probes read only events at or before that time. The caller's `ChannelDestroyed` falls 10 ms after SIP end. Test-only commit `fe05de475bace4f742e56955cb992a7b20f6d33e` runs this double against the coordinator from base `9c78184af5a29bef21a9d1f9b4a9a2d8e7529958`. Both calls fail with exit 1:

```text
not ok 1 - time-ordered probes: completed call
# lifecycle fail, reason in_call_rejected, in-call fail [lifecycle.inCall.ari.channelEndedMs: invalid_integer], zeroOrphans false
not ok 2 - time-ordered probes: interrupted call
# lifecycle fail, reason in_call_rejected, in-call fail [lifecycle.inCall.ari.channelEndedMs: invalid_integer], zeroOrphans false
```

Commit `d942600418e5427a75d551905de2cf0bd03617e2` splits the record into the [in-call observation and channel end](#in-call-observation-and-channel-end). Every double in this directory now returns the two halves, and no in-call end time is accepted.

One coordinator verdict changed on purpose. A channel that ends before SIP end or the hangup event used to keep `zeroOrphans: true`, and now reports `false` with `channel_end_unverified`. The [hangup](./hangup-timeline.test.mjs) and [contract](./lifecycle-contract.test.mjs) suites assert this for the coordinator and the unchanged verdict for `verifyLifecycleEvidence`.

```sh
v=tests/e2e/voice-audio
d="$v/asterisk"
timeout 30s node --test "$d/in-call-observation.test.mjs"
timeout 100s node --expose-gc --test "$d"/*.test.mjs
timeout 110s node --test "$v"/{compose,evidence,rtp}/*.test.mjs
timeout 60s node_modules/.bin/vitest run "$d/in-call-observation.node.test.ts" --maxWorkers=1
npx eslint --max-warnings=0 "$d"/*.mjs "$d"/*.ts
```

CI's root Vitest run collects only `*.test.ts` files under `tests/e2e`. [`in-call-observation.node.test.ts`](./in-call-observation.node.test.ts) therefore runs the suite in one child process with a 15 s limit and requires 54 passing results with none skipped, todo or cancelled. Update its count when a case is added or removed. The other `.test.mjs` suites here have no CI entry and run only through the commands above.

| Finding or check                         | Source and coverage                                                                                                                                            | Node 22.23.2 offline evidence at `d94260041`                                                        |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| In-call probe asked for a future event   | `runAsteriskLifecycle`, `joinChannelEnd` and `checkInCallObservation`, both outcomes                                                                           | Time-ordered tests 0 passed / 2 failed (exit 1) → new suite 54/54 (exit 0)                          |
| Missing, foreign, malformed or early end | [`in-call-observation.test.mjs`](./in-call-observation.test.mjs), plus a retained channel end in the [observer suite](./lifecycle-observer-isolation.test.mjs) | Nine single-line regressions in the join, snapshot and cleanup checks each failed at least one test |
| Complete records judged as before        | `verifyLifecycleEvidence` and `judgeReadiness` against the base versions                                                                                       | Identical verdicts for 60,000 generated valid, edited and malformed records                         |
| Full Asterisk suite                      | Failure order, seven cleanup counters, stop timeouts, UA identity, RTP and cancellation                                                                        | 423/423 passed, 0 skipped (exit 0). Base 368/368                                                    |
| Adjacent contracts                       | COMPOSE, evidence and RTP suites, not modified                                                                                                                 | 1602/1602 passed, 0 skipped (exit 0)                                                                |
| CI entry                                 | [`in-call-observation.node.test.ts`](./in-call-observation.node.test.ts), added after `d94260041` with the other code unchanged                                | `vitest list` 1394 → 1395 files, the new entry being the only difference. 1/1 passed (exit 0)       |
| CI entry rejects a bad suite             | Isolated copy with one failing, skipped, todo or uncounted case, or a hang                                                                                     | Each exits 1 for the injected reason. The unmodified and restored copies exit 0                     |
| Lint                                     | All `.mjs` and `.ts` files in this directory                                                                                                                   | Exit 0, no findings                                                                                 |

These results are offline evidence only. After merge, `VOICE-E2E-ASTERISK-001` wires its real adapters to `probeInCall` and `probeChannelEnd` from the [hosted probe sources](#hosted-probe-sources).

### DEV-11 runtime stop evidence

`runAsteriskLifecycle`'s completed/interrupted return path (not the separate
cancellation path in `finishCancellation`, which already handled this)
derived `zeroOrphans` from the measured `postHangup` counters alone. When
`stopRuntime` could not confirm a stopped process (`status: "fail"`,
`reason: "runtime_stop_failed"`, `runtime.finalStatus: "failed"`), the
return value still reported `zeroOrphans: true` and `orphanCheck.status:
"pass"` whenever the seven counters happened to be zero at probe time.
Counts taken before a confirmed exit cannot attest that the runtime process
itself left no orphaned resources.

At base `0f6f4a40db48ead20630303c8cc8452e3c63a0df`, running a synthetic
`completed` call through `runAsteriskLifecycle` with `exitOn: []`,
`stopTimeoutMs: 20`, `stopGraceMs: 5` and all-zero cleanup counters
reproduced the misreport directly:

```json
{
  "status": "fail",
  "reason": "runtime_stop_failed",
  "zeroOrphans": true,
  "orphanCheckStatus": "pass"
}
```

`lifecycle.test.mjs`'s own pre-existing "fails with runtime_stop_failed when
stopRuntime times out" case (§8) ran the same `completed` scenario but never
asserted `zeroOrphans` or `orphanCheck`, so it passed without catching the
defect. The `abortAfterReady`-signal variant a few lines above it only
covers the separate `cancelled_after_ready` path, which already had correct
`runtimeError` handling in `finishCancellation`.

At fix `d903cf9ceaefcf74a747a7c917eeac16aec7ac89`, `runAsteriskLifecycle`
forces `orphanCheck.status`/`zeroOrphans` to `fail`/`false` when `stopOk` is
false and the check would otherwise have reported `pass`, leaving an
already-failing `orphanCheck` (a genuine residual orphan, missing evidence,
etc.) and its measured counts untouched. `errors[0]` and `result.reason`
keep `runtime_stop_failed` as the reported cause ahead of any earlier probe
error, matching the existing priority order.

| Scenario                                                               | Base `0f6f4a40d`                                                                                  | Fixed `d903cf9ce`                                                          |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `completed`, stop timeout, 7 counters zero                             | `zeroOrphans: true` / `orphanCheck.status: "pass"` (misreported)                                  | `zeroOrphans: false` / `orphanCheck.status: "fail"`                        |
| `interrupted` (abort in `onCallActive`), stop timeout, 7 counters zero | `zeroOrphans: true` / `orphanCheck.status: "pass"` (misreported)                                  | `zeroOrphans: false` / `orphanCheck.status: "fail"`                        |
| Stop timeout + an earlier `probeRtpCounters` throw                     | `reason` still `"runtime_stop_failed"`, but `zeroOrphans: true` (misreported)                     | `reason: "runtime_stop_failed"` (unchanged priority), `zeroOrphans: false` |
| `completed`/`interrupted`, confirmed `SIGTERM` stop, 7 counters zero   | `zeroOrphans: true` / `orphanCheck.status: "pass"` (correct, unaffected)                          | unchanged                                                                  |
| Confirmed stop with a genuine residual orphan (`openChannels: 1`)      | `zeroOrphans: false`, reason is the orphan check, not `runtime_stop_failed` (correct, unaffected) | unchanged                                                                  |

[`runtime-stop-evidence.test.mjs`](./runtime-stop-evidence.test.mjs) adds the
six cases in the table above as a dedicated suite, reusing the same
`FakeProcess`/`createHarness` shape as `lifecycle.test.mjs` (that file's
own fixtures are not exported: importing a `*.test.mjs` file would
re-register its whole `test()` suite a second time). The existing
`lifecycle.test.mjs` §8 stop-timeout case gained the same `zeroOrphans`/
`orphanCheck` assertions.

```sh
v=tests/e2e/voice-audio
d="$v/asterisk"
timeout 60s node --test "$d/runtime-stop-evidence.test.mjs"
timeout 60s node --expose-gc --test "$d"/*.test.mjs
timeout 60s node --test "$v/compose/lifecycle.test.mjs" "$v/evidence/evidence.test.mjs" "$v/rtp/track-evidence.test.mjs"
npx eslint "$d/lifecycle.mjs" "$d/lifecycle.test.mjs" "$d/runtime-stop-evidence.test.mjs" --max-warnings=0
```

| Finding or check                                        | Source and coverage                                                                                                                    | Node 22.23.2 offline evidence                                                                        |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Stop-timeout zero-orphan misreport                      | `runAsteriskLifecycle`'s completed/interrupted path in [`lifecycle.mjs`](./lifecycle.mjs) ignored `stopOk` when deriving `orphanCheck` | New suite went from 3 passed / 3 failed (exit 1) at `0f6f4a40d` to 6 passed (exit 0) at `d903cf9ce`. |
| Full Asterisk suite, including garbage-collection cases | UA identity, SIP, ARI, RTP, hangup, teardown, runtime stop and cleanup for both outcomes, `--expose-gc`                                | 368/368 passed, 0 skipped, 0 failed (exit 0) at `d903cf9ce`.                                         |
| Adjacent contracts                                      | COMPOSE lifecycle, evidence and RTP track tests, unaffected by this change                                                             | 193/193 passed (exit 0) at `d903cf9ce`.                                                              |
| Lint                                                    | `lifecycle.mjs`, `lifecycle.test.mjs`, `runtime-stop-evidence.test.mjs`                                                                | `eslint --max-warnings=0` exit 0, no findings.                                                       |

Gemini review and full CI must cover the same candidate before merge to
`dev`. This dev card stays scoped to the files under `write_scopes`; the
original `VOICE-E2E-ASTERISK-001` card retains its candidate and hosted
real-PBX acceptance unchanged.

### DEV-10 hangup timeline

The [hangup tests](./hangup-timeline.test.mjs) adapt the synthetic [UA harness](./ua-session-correlation.test.mjs). Only the process handle, UA and probes are doubles. Each case runs `verifyLifecycleEvidence` and `runAsteriskLifecycle` on the same evidence. The latter exercises the real runtime and readiness checks, including an active-call abort for `interrupted`. The probes return captured event offsets. The hosted adapter's clock conversion remains for the parent card to verify.

Both SIP and ARI end at 2520 ms in the eight boundary cases. Each cell shows the verifier and coordinator verdicts in that order.

| Hangup (ms) | Original, both outcomes | Fixed, completed | Fixed, interrupted |
| ----------- | ----------------------- | ---------------- | ------------------ |
| 2510        | pass / pass             | pass / pass      | pass / pass        |
| 2520        | pass / pass             | pass / pass      | pass / pass        |
| 2521        | pass / pass             | fail / fail      | fail / fail        |
| 90000       | pass / pass             | fail / fail      | fail / fail        |

Run the first command at test-only commit `78e4f80a411ec773055dc834077c285ba6f54695` on base `f0eb4fe992b8dc9493a34d863cced5c694e21df5` and at fix `13ae311b53d8f74a53f70492cbf4fdebc14365c6`. The expanded controls are at `cf080e5c820866564ae9a591961c66f8563964be`.

At `47e6e12f34eeced21407f4bc7e45916eb903fa75`, both [DEV-7 SIP controls](./lifecycle-contract.test.mjs#L166-L185) still placed hangup at 9000 ms while ending the channel at 8999 ms. They expected hangup to pass. Commit `5e8fa843d73729d6225c01555224cfed072ca970` moves only those hangups to 8999 ms, leaving SIP end at 9000 ms and all assertions intact. Run all five commands there. The first three checks are subsets of the Asterisk suite.

```sh
v=tests/e2e/voice-audio
d="$v/asterisk"
timeout 30s node --test --test-name-pattern='hangup timeline:' "$d/hangup-timeline.test.mjs"
timeout 30s node --test "$d/hangup-timeline.test.mjs"
timeout 30s node --test "$d/lifecycle-contract.test.mjs"
timeout 60s node --expose-gc --test --test-concurrency=1 "$d"/*.test.mjs
timeout 60s node --test "$v/compose/lifecycle.test.mjs" "$v/evidence/evidence.test.mjs" "$v/rtp/track-evidence.test.mjs"
```

| Finding or check                                            | Source and coverage                                                                                                                                                      | Node 22.23.2 offline evidence                                                                                                                    |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Late hangup accepted                                        | Both entry points share [`verifyEvidence` and `checkHangupCorrelation`](./lifecycle.mjs). The latter checked SIP answer and ExternalMedia start but omitted channel end. | Boundary tests went from 4 passed and 4 failed (exit 1) to 8 passed (exit 0).                                                                    |
| Lower bounds, missing records, failure priority and cleanup | `checkBoth` checks the UA end method, one teardown, post-call probes, one SIGTERM, stopped state and all seven measured counts. SIP, RTP and residuals retain priority.  | Expanded hangup suite passed 20/20 (exit 0). Clean calls retained zero counts even with a late hangup. Two residual offers still failed cleanup. |
| SIP control with channel end 8999 ms                        | [Both outcomes](./hangup-timeline.test.mjs#L258-L277) retain `sip_correlation_failed`. With hangup at 8999 ms only SIP fails. At 9000 ms both checks fail.               | Contract tests went from 20 passed and 2 failed at `47e6e12f3` (exit 1) to 22 passed at `5e8fa843d` (exit 0).                                    |
| Full Asterisk suite                                         | UA identity, SIP, ARI, RTP, hangup, teardown, runtime stop and cleanup for both outcomes                                                                                 | Base 342/342 (exit 0). At `cf080e5c8` 360 passed and 2 failed (exit 1). At `5e8fa843d` all 362 passed (exit 0).                                  |
| Adjacent contracts                                          | COMPOSE lifecycle, evidence and RTP track tests                                                                                                                          | 189/189 passed at `13ae311b5` and `5e8fa843d` (exit 0).                                                                                          |

At `5e8fa843d`, the two full suites ran 551 tests with 551 passes, 0 failures, 0 skips and 0 cancellations.

#### Revalidation after PR #3887

Gemini approved `5fb310dc5`, but [unit shard 2/4](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50629971306/job/156229941376) failed in historical order case 10. With only the `makeOrder` clock controlled, equal timestamps passed (exit 0). Creating the proxy order 1 ms later put it first in the service's newest-first sort and reproduced the failure (exit 1). PR #3887 (`30bef26e3`) fixed the relative timestamps in the fixture. Both offsets passed after merging `dev` at `149d6d74e` into this branch (`a99936266`). Each clock probe selected case 10 and skipped 12 others.

At `a99936266`, the five commands above passed again on Node 22.23.2. Asterisk passed 362/362 and the adjacent suites passed 193/193, including four new RTP track cases. The following checks added 75 ARI and interruption tests and all 13 historical order tests with the unmodified Vitest 4.1.4 configuration. The combined suites passed 643/643 with no failures, skips or cancellations (exit 0).

```sh
v=tests/e2e/voice-audio
timeout 60s node --test "$v/rtp/ari-lifecycle-validation.test.mjs" "$v/rtp/interrupt-evidence-binding.test.mjs"
timeout 90s node_modules/.bin/vitest run tests/unit/voice-r03-history-order-auth-20261210/history-order-auth.test.ts --maxWorkers=1 --reporter=verbose
```

#### Revalidation after PR #4268

On Gemini's approved `c245a385e`, [unit shard 1/4](https://github.com/ajoe734/drts-fleet-platform/actions/runs/50738795761/job/156587803067) failed in the replacement receipt fault test. Shards 2–4 passed. The offline command below reproduced all 25 failures by name (14 passed, exit 1). The fixture lacked the replacement request and preflight evidence required by `verifyStep`, so confirmation returned before `rejectReceiptWrite` could observe the injected fault.

```sh
timeout 90s node_modules/.bin/vitest run tests/unit/voice-w7-rebook-pg-20261212/replacement-fault-observation.test.ts --maxWorkers=1 --reporter=verbose
```

Merging [PR #4268](https://github.com/ajoe734/drts-fleet-platform/pull/4268) from `dev` at `bdc5955a3` into this branch (`0e3893df9`) restored the [fixture's preflight, paired confirmations and separate transactions](../../../unit/voice-w7-rebook-followup-20261212/README.md). The fault observer and Asterisk code stayed unchanged. All 39 original cases and six new controls passed with a simulated database. The seven commands above this section also passed again (362 Asterisk, 193 adjacent, 75 ARI and interruption, 13 historical order). Node 22.23.2 and Vitest 4.1.4 recorded 688 passes overall, zero failures, skips or cancellations (exit 0).

Gemini review and full CI must cover the same candidate before merge to `dev`. After merge, `VOICE-E2E-ASTERISK-001` supplies the real UA and probes to `runAsteriskLifecycle` in its hosted Asterisk stage. That card retains its candidate and real SIP/PBX, bidirectional RTP/WAV and cleanup verification for both outcomes.

### DEV-9 UA session correlation

The fetched `origin/dev` base was `90b12ae6cfb05b2789589739609e510339d3f5ba`. Its [lifecycle harness](./lifecycle.test.mjs) and coordinator match `06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d`. The initial probe ran that revision's `createHarness` in a fresh Node process per case with a fixed namespace. Only the ID returned by `ua.startCall` varied within each outcome. The interrupted runs called `AbortController.abort()` inside `onCallActive`. SIP, ARI, RTP, hangup and cleanup stayed fixed.

| UA ID              | Original completed / interrupted | Fixed completed / interrupted | Both fixed zero-orphan flags |
| ------------------ | -------------------------------- | ----------------------------- | ---------------------------- |
| Original           | pass / pass                      | pass / pass                   | true                         |
| Another valid hash | pass / pass                      | fail / fail                   | false                        |
| Field omitted      | pass / pass                      | fail / fail                   | false                        |
| Malformed          | pass / pass                      | fail / fail                   | false                        |

The [session suite](./ua-session-correlation.test.mjs) exercises `runAsteriskLifecycle` with an in-memory process, UA and probes. It calls `verifyLifecycleEvidence` on the same downstream records as a control. Run the first command at test-only commit `ccf42b4c39fbc660eacfd92450b9e3706901df4b` and at fix `e2aee7d2a37014013416398094f8a6ebfe799090`. The remaining commands cover the expanded suite at `e739f0d5b5022c311533d161e0bcb231bcb76697`.

```sh
v=tests/e2e/voice-audio
d="$v/asterisk"
timeout 30s node --test --test-name-pattern='UA matrix' "$d/ua-session-correlation.test.mjs"
timeout 30s node --test "$d/ua-session-correlation.test.mjs"
timeout 60s node --expose-gc --test --test-concurrency=1 "$d"/*.test.mjs
timeout 60s node --test "$v/compose/lifecycle.test.mjs" "$v/evidence/evidence.test.mjs" "$v/rtp/track-evidence.test.mjs"
```

| Finding or acceptance                                     | Source and test coverage                                                                                                                                                                | Node 22.23.2 offline evidence                                                                                                                                                                                |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unrelated or invalid UA identity                          | `captureUaIdentity` and `checkUaCorrelation` in [lifecycle.mjs](./lifecycle.mjs) bind the session to SIP. Only the two matching calls attest cleanup.                                   | Matrix assertions went from 2 passed and 6 failed (exit 1) to 8 passed (exit 0). All eight standalone records pass.                                                                                          |
| Retained session, late context edits and throwing getters | The suite checks one ID read, the same live handle, one end method, one teardown, one SIGTERM and a stopped runtime. It also checks observer error priority, residuals and missing SIP. | Loading the base coordinator via Node's module loader gave 4 passed and 17 failed (exit 1). All 21 passed after the fix (exit 0). A forwarding counter recorded one actual `stopRuntime` call per namespace. |
| Existing lifecycle and adjacent contracts                 | Observer isolation, SIP, ARI, RTP, hangup, cancellation, readiness and runtime, then COMPOSE, evidence and RTP track tests                                                              | 342/342 and 189/189 passed (both exit 0). No skips or cancellations.                                                                                                                                         |

Gemini review and full CI must cover the handoff SHA before merge to `dev`. The hosted Asterisk stage of `VOICE-E2E-ASTERISK-001` consumes this through `runAsteriskLifecycle` with the real UA and probes. The parent retains its candidate and all hosted obligations, including real SIP/PBX, bidirectional RTP/WAV through the production Worker and measured cleanup after normal hangup and interruption.

### DEV-8 observer isolation

[The observer suite](./lifecycle-observer-isolation.test.mjs) follows [the lifecycle harness](./lifecycle.test.mjs) with an in-memory process, UA and probes. It exercises the real `runAsteriskLifecycle`, runtime, readiness and correlation checks. The existing hook callers in [lifecycle](./lifecycle.test.mjs) and [RTP](./rtp-correlation.test.mjs) tests use runtime inspection or cancellation.

The initial `origin/dev` base was `5621687e845d47608f97a56a9273dfe8f25c1b8d` (#4126). The branch incorporated `395af1e4034a2cdf8cb3c574a22f246fe107143c` (#4128) before handoff. Both bases have identical Asterisk and evidence trees. Loading each base's `lifecycle.mjs` from `git show` with Node's module loader yielded 4 passes and 17 failures (exit 1) against the final 21 observer tests.

Run the first command at test-only commit `80ff511080c9e55a7f0c7f95befa4c369dc38375` and at fix `7106afb695ca7480a3c26804c5fd26e9920d5095` to compare the same four calls. Only `ari.callIdHash` changes after the hook awaits one event-loop turn.

| ARI ID from probe | Hook action             | Original verdict | Fixed verdict |
| ----------------- | ----------------------- | ---------------- | ------------- |
| Matching          | No hook                 | pass             | pass          |
| Matching          | Replace with another ID | fail             | pass          |
| Mismatched        | No hook                 | fail             | fail          |
| Mismatched        | Replace with UA ID      | pass             | fail          |

```sh
v=tests/e2e/voice-audio
d="$v/asterisk"
timeout 30s node --test --test-name-pattern='ARI matrix' "$d/lifecycle-observer-isolation.test.mjs"
timeout 30s node --test "$d/lifecycle-observer-isolation.test.mjs"
timeout 60s node --expose-gc --test --test-concurrency=1 "$d"/*.test.mjs
timeout 60s node --test "$v/compose/lifecycle.test.mjs" "$v/evidence/evidence.test.mjs" "$v/rtp/track-evidence.test.mjs"
```

| Trigger or acceptance                                                              | Implementation and observations                                                                                                                                 | Node 22.23.2 offline evidence                                                                                                                            |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reversed ID after await                                                            | `runAsteriskLifecycle` gives the hook a separate snapshot. Mismatches retain `sip_correlation_failed` with the SIP, RTP and hangup mismatch codes.              | Matrix 2 passed, 2 failed (exit 1) → 4 passed (exit 0)                                                                                                   |
| Synchronous edits, deferred edits during teardown, retained probe or UA references | `captureEvidence` separates nested records before later callbacks. Even edits during process exit cannot clear an orphan or repair a mismatch.                  | First 18 tests at `fd73da886458ed244e07dfea3c3cf2521941d097` had 14 failures (exit 1) → 18 passed at `1a04e5c83af17d222c785478dea801eef5086db7` (exit 0) |
| Hook throws, rejects or cancels                                                    | `abortCall` receives the live handle and reason. Each case verifies one teardown, one SIGTERM, stopped state, zero orphans and the original correlation result. | Both error cases and both cancellation cases pass in the observer suite                                                                                  |
| Hidden getter, invalid ID type, replaced context handle                            | Using the same snapshot routine for both copies preserves own fields and validation errors. Fresh contexts protect subsequent adapters.                         | Final 21 tests with `1a04e5c83` had 3 failures (exit 1) → 21 passed at `7106afb69` (exit 0)                                                              |
| Full regression                                                                    | Asterisk including the observer suite, then COMPOSE lifecycle, evidence and RTP track checks                                                                    | 321/321 and 189/189 passed (both exit 0). No skipped tests in any run above.                                                                             |

Codex review and full CI must match the handoff SHA before merge to `dev`. After merge, `VOICE-E2E-ASTERISK-001` uses `runAsteriskLifecycle` → `verifyLifecycleEvidence` in its hosted Asterisk stage. The original card retains all hosted acceptance, including real SIP/PBX, bidirectional RTP/WAV through the production Worker and measured zero-orphan cleanup after hangup and interruption.

### DEV-7 timing module and call timeline

[`lifecycle-contract.test.mjs`](./lifecycle-contract.test.mjs) uses the valid synthetic records from [`resource-identity.test.mjs`](./resource-identity.test.mjs) with `inviteMs=80` and `sip.endedMs=9000`. Each SIP control isolates one fault per outcome, including [early channel release](#dev-10-hangup-timeline). Coordinator tests inject an in-memory process handle, UA and probes into the real runtime, readiness and lifecycle code.

The Asterisk and evidence trees at `81059554e50ebd2240d9be144a68db6b1ab9f2e2` match the development base `358416e60de2666cee6a424c363f98c6c867b195`. On Node 22.23.2, run the contract test at the test-only commit `bbc4ba2e522ed48025a65a401d5629272a57d1fc` and at the validator fix `7f21984c454fbe241ebf3f09fd02ace78dba63ff` to compare the same cases.

```sh
v=tests/e2e/voice-audio
d="$v/asterisk"
timeout 30s node --test "$d/lifecycle-contract.test.mjs"
timeout 30s node --test "$d/lifecycle.test.mjs"
timeout 30s node --test "$d/rtp-correlation.test.mjs"
timeout 60s node --expose-gc --test --test-concurrency=1 "$d"/*.test.mjs
timeout 60s node --test "$v/compose/lifecycle.test.mjs" "$v/evidence/evidence.test.mjs" "$v/rtp/track-evidence.test.mjs"
```

| Input or check                                                                | Entry point                                                  | Baseline → validator fix                                                                                        | Offline evidence                                                                   | Remaining evidence             |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------ |
| `timingTest.module=res_timing_pthread.so`                                     | `checkPreStart`, `judgeReadiness`, `verifyLifecycleEvidence` | Both outcomes passed → both fail pre-start                                                                      | 2 controls and a coordinator check for `uaCalled: false`                           | Hosted timing probe            |
| `answeredMs=9000`                                                             | `checkSipCorrelation`                                        | Both passed → both fail, also fails without ARI                                                                 | 2 controls and a missing-ARI case                                                  | Hosted SIP trace               |
| `externalMediaStartedMs=9000`, `channelStartedMs=79` or `channelEndedMs=8999` | `checkInCall` → `checkSipCorrelation`                        | All six passed → all fail SIP correlation with cleanup still valid                                              | 6 controls and a coordinator check for `sip_correlation_failed`                    | Hosted ARI timeline            |
| Valid records, equal timestamps, reversed media order and missing fields      | `verifyLifecycleEvidence`                                    | Both baselines and legal ties still pass. Invalid order and malformed records fail. Missing observations block. | Contract suite overall 9 passed, 13 failed (exit 1) → 22 passed (exit 0), no skips | Hosted hangup and interruption |

#### Fixture correction and regression results

At `c4a8fc98005a6d8710af625219bfa5eafebbbbe3`, both older `inCallRecord` fixtures released the ARI channel at 2500 ms while `sipRecord` placed SIP end at 2520 ms. This triggered `sip_correlation_failed` before the coordinator could report RTP or hangup failures. Commit `2a5263e429a5e34acd46d7ceffaee1de58388e5b` changes only the two default `channelEndedMs` values to 2520 ms, exercising the legal equality boundary. The validators, negative inputs and assertions are unchanged from `c4a8fc980`.

| Offline suite                                                                                    | Before fixture correction         | After correction (passed / failed / skipped) |
| ------------------------------------------------------------------------------------------------ | --------------------------------- | -------------------------------------------- |
| [Lifecycle](./lifecycle.test.mjs)                                                                | `c4a8fc980` 30 / 11 / 0 (exit 1)  | 41 / 0 / 0 (exit 0)                          |
| [RTP correlation](./rtp-correlation.test.mjs)                                                    | `c4a8fc980` 2 / 23 / 0 (exit 1)   | 25 / 0 / 0 (exit 0)                          |
| [Timing and call contracts](./lifecycle-contract.test.mjs)                                       | `7f21984c4` 22 / 0 / 0 (exit 0)   | 22 / 0 / 0 (exit 0)                          |
| All Asterisk tests, including the three suites above, cancellation, cleanup and channel identity | `7f21984c4` 266 / 34 / 0 (exit 1) | 300 / 0 / 0 (exit 0)                         |
| COMPOSE lifecycle, evidence and RTP tracks                                                       | `7f21984c4` 189 / 0 / 0 (exit 0)  | 189 / 0 / 0 (exit 0)                         |

The development base passed all 278 original Asterisk tests (exit 0, zero skips). Comparing TAP test names across the 300-test runs confirmed that all 34 previously failing cases passed. For each outcome (`completed` and `interrupted`), the validator accepted the baseline and rejected all five single-field changes. Merge to `dev` requires Gemini's independent review and passing CI on the same PR head.

After merge, `VOICE-E2E-ASTERISK-001` consumes these checks through `runAsteriskLifecycle` → `startRuntime` → `checkPreStart` and `runAsteriskLifecycle` → `verifyLifecycleEvidence`. The parent card retains the hosted real SIP call, bidirectional RTP/WAV capture through the production Worker and measured zero-orphan cleanup for both outcomes.

### DEV-6 channel identity verification

The `origin/dev` baseline was `269294244f29ecf286a392d0f88ef1f335ea9160`, including `d9e96441395dae4b67766272f5270981848b5610`. Commit `bd051b5bbffe8d1c0fcb0cb839eb68d80f1a7c3c` adds only [`resource-identity.test.mjs`](./resource-identity.test.mjs). It uses the valid execution data from [`readiness.test.mjs`](./readiness.test.mjs) with synthetic SIP, RTP and hangup observations. Run the first test command at that commit and at the fix `0f587fe395913e6ca41b774cdc367a202c6f2ded` to compare the same inputs on Node 22.23.2.

```sh
v=tests/e2e/voice-audio
d="$v/asterisk"
timeout 30s node --test "$d/resource-identity.test.mjs"
timeout 60s node --expose-gc --test --test-concurrency=1 "$d"/*.test.mjs
timeout 60s node --test "$v/compose/lifecycle.test.mjs" "$v/evidence/evidence.test.mjs" "$v/rtp/track-evidence.test.mjs"
```

| Scenario                                                                                | Code under test                                                             | Baseline → fixed                                                                                                          | Offline results                                                                         | Remaining evidence                                             |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Caller channel hash copied to ExternalMedia in ARI, released IDs and RTP, both outcomes | `checkInCall`, `judgeReadiness`, `verifyLifecycleEvidence`                  | All three passed with lifecycle `zeroOrphans: true` → all fail, no resource IDs, `zeroOrphans: false`                     | Identity suite 8 passed, 2 failed (exit 1) → 10 passed (exit 0), no skips               | Real ARI channel pair                                          |
| Distinct IDs, matching cleanup, both outcomes                                           | `checkInCall`, `checkPostHangup`, `verifyLifecycleEvidence`                 | Both calls still pass with `zeroOrphans: true`                                                                            | 2 positive cases in the identity suite                                                  | Hosted hangup and interruption                                 |
| Only cleanup or only RTP uses the wrong ID                                              | `checkPostHangup`, `checkRtpCorrelation`                                    | Wrong release still fails readiness and lifecycle. RTP alone still fails lifecycle with `rtp_external_media_id_mismatch`. | 4 cases in the identity suite                                                           | Hosted probes                                                  |
| Missing ID or absent phases                                                             | `observedShape`, `checkInCall`, `judgeReadiness`, `verifyLifecycleEvidence` | Missing ARI ID still fails. Absent in-call and cleanup phases remain `missing_evidence` with overall `blocked`.           | 2 cases in the identity suite                                                           | Hosted observations                                            |
| Offline regression                                                                      | Asterisk, COMPOSE lifecycle, evidence and RTP track tests                   | Existing checks retained                                                                                                  | Asterisk 278/278 including the 10 above, related suites 189/189 (both exit 0, no skips) | Gemini review and full CI on the handoff SHA, then `dev` merge |

After merge, `VOICE-E2E-ASTERISK-001` consumes the check through [`runAsteriskLifecycle` → `verifyLifecycleEvidence`](./lifecycle.mjs). The parent card still needs hosted real SIP and bidirectional RTP/WAV capture through the production Worker, plus measured zero-orphan cleanup after hangup and interruption.

### DEV-5 cancellation verification

`VOICE-E2E-ASTERISK-001-DEV-5` uses the existing [fake process and virtual clock](./lifecycle.test.mjs) through the real lifecycle, runtime and readiness modules. The [counter validation suite](./cancellation-evidence.test.mjs) supplies an explicit pre-start probe without starting any process. `VOICE-E2E-ASTERISK-001` retains hosted PBX delivery and actual zero-orphan acceptance.

The Asterisk tree at `0dbcf0602de306ddb539cc41a9d802386af2b00a` matched `e4e68d6f35a9473c2cb78d87d9d888e47418088b`. Reproduction commit `7bc1d0cd73ad2b54cd0f49e607c054b9756295b2` changes only the lifecycle tests. Run the first filtered test command at that revision for the two failing assertions. The corrected code and both test files are at `e370a9a3b7d9d4a5500698ca7c36c16f26456ed4`. The handoff records the final candidate including this document.

For the second filter, loading the original `lifecycle.mjs` directly from `git show e4e68d6f3:tests/e2e/voice-audio/asterisk/lifecycle.mjs` with Node's module loader reproduced four failures (exit 1). These include the pre-aborted signal and a getter that reports a residual on its first read. All four passed with the corrected module (exit 0).

```sh
d=tests/e2e/voice-audio/asterisk
timeout 30s node --test --test-name-pattern='without probePostCancel' "$d/lifecycle.test.mjs"
timeout 30s node --test --test-name-pattern='without probePostCancel|same counter snapshot|signal is already aborted before start' "$d/lifecycle.test.mjs" "$d/cancellation-evidence.test.mjs"
timeout 30s node --test "$d/lifecycle.test.mjs"
timeout 30s node --test "$d/cancellation-evidence.test.mjs"
timeout 30s node --test "$d/rtp-correlation.test.mjs"
timeout 60s node --expose-gc --test --test-concurrency=1 "$d"/*.test.mjs
timeout 120s node --expose-gc --test --test-concurrency=1 tests/e2e/voice-audio/*/*.test.mjs tests/fixtures/voice-audio-e2e/*.test.mjs
```

| Finding or acceptance                                         | Code and test                                                                | Baseline → corrected result                                                                                                                                     | Node 22.23.2 verification                                                                        | Remaining evidence                           |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------------------------- |
| Missing probe during startup and immediately after ready      | `runAsteriskLifecycle`, `finishCancellation`, lifecycle §3                   | Both returned `pass` and two true flags with null counts → `missing_evidence` and both flags false. Reasons and final states `cancelled` / `stopped` preserved. | Filtered cases, 2 failed (exit 1) → 2 passed (exit 0)                                            | Real process teardown on the parent card     |
| Pre-start abort, confirmed exit, probe rejection and timeouts | `runPostCancelCheck`, lifecycle §3                                           | Unmeasured pre-start success → `not_run`. Valid zeroes pass, residuals and invalid probes fail. Cancel and stop timeouts retain failure.                        | Lifecycle 41/41 (exit 0)                                                                         | Parent hosted adapter                        |
| Seven counters and controlled trace                           | `observedShape`, `extractCleanupCounts`, cancellation-evidence suite         | Re-reading a changing counter could hide a residual → a single validated snapshot. Missing fields, invalid types and unreadable counts fail.                    | Cancellation evidence 17/17 (exit 0)                                                             | Real counters and trace on the parent card   |
| Normal call, interruption, PCMU and SSRC                      | Lifecycle §§1–2, `rtp-correlation.test.mjs`, Asterisk and voice-audio suites | Existing call and media checks retained                                                                                                                         | RTP 25/25, Asterisk 268/268, voice-audio Node suites 998/998 (each exit 0, no failures or skips) | Gemini review and full CI on the handoff SHA |

### DEV-4 verification commands and results

Commands executed in this task worktree (`tests/e2e/voice-audio/asterisk`, `VOICE-E2E-ASTERISK-001-DEV-4` on `origin/dev` `2ef6630d6036fcf5d6318ef57a92b0bcb43c2b2d` containing `738a158c8b791440c05ab741368c9642db89066a`):

```sh
d=tests/e2e/voice-audio/asterisk
timeout 30s node --check "$d/lifecycle.mjs"
timeout 30s node --check "$d/lifecycle.test.mjs"
timeout 30s node --check "$d/rtp-correlation.test.mjs"
timeout 30s node --test "$d/rtp-correlation.test.mjs"
timeout 30s node --test "$d/lifecycle.test.mjs"
timeout 30s node --test "$d/readiness.test.mjs"
timeout 45s node --test "$d/runtime.test.mjs"
timeout 45s node --expose-gc --test "$d/runtime.test.mjs"
timeout 90s node --test tests/e2e/voice-audio/*/*.test.mjs tests/fixtures/voice-audio-e2e/*.test.mjs
timeout 60s python3 -B tools/ci/check_test_coverage.py
timeout 30s node_modules/.bin/prettier --check "$d/lifecycle.mjs" "$d/lifecycle.test.mjs" "$d/rtp-correlation.test.mjs" "$d/README.md"
timeout 60s node_modules/.bin/eslint "$d/lifecycle.mjs" "$d/lifecycle.test.mjs" "$d/rtp-correlation.test.mjs" --max-warnings=0
git diff --check origin/dev...HEAD
python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD
```

Observed results on the `VOICE-E2E-ASTERISK-001-DEV-4` worktree state:

- `rtp-correlation.test.mjs`: **25 / 25 passed**, 0 failed, 0 skipped.
- `lifecycle.test.mjs`: **35 / 35 passed**, 0 failed, 0 skipped.
- `readiness.test.mjs`: **48 / 48 passed**, 0 failed, 0 skipped.
- `runtime.test.mjs`: **123 / 137 passed**, 0 failed, 14 skipped without `--expose-gc` (and **137 / 137 passed**, 0 failed, 0 skipped with `--expose-gc`).
- Full `tests/e2e/voice-audio/*/*.test.mjs tests/fixtures/voice-audio-e2e/*.test.mjs` suite: **910 / 924 passed**, 0 failed, 14 GC-gated skips from `runtime.test.mjs`.
- `tools/ci/check_test_coverage.py`: exited `0` (`all 128 test files yield tests CI runs`).
- `prettier --check`, `eslint --max-warnings=0`, `git diff --check`, `check_commit_trailers.py`, and `check_canonical_consistency.py`: all exited `0`.

## Acceptance Evidence (`AI_COLLABORATION_GUIDE.md` §0.7)

### `VOICE-E2E-ASTERISK-001`

| Acceptance                     | State                                                                                                                                                                                                                  | Basis                                               |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `pinned_runtime_and_ari`       | Met. Package digests, version, modules, PJSIP, dialplan and timer are checked on the real binary, and the ARI, bridge and ExternalMedia records come from real calls. A wrong version and a missing module are refused | [`isolated/` results](#results), run at `170de259c` |
| `hosted_pbx_lifecycle`         | Met in the isolated container on the development VM. Normal and interrupted calls have audio both ways, the silent return leg is caught, and nothing is left behind                                                    | Same run                                            |
| `same_sha_review_ci_dev_merge` | Not started when this was written                                                                                                                                                                                      | The pull request                                    |

Rerun: `isolated/build-pbx.sh` for the package, `isolated/run-isolated.sh` for the calls, `npx vitest run tests/e2e/voice-audio/asterisk/isolated/isolated.test.ts` for the parts around them.

### Offline cards

| Acceptance Item                                                                                                                                     | Implementation & Source Basis                                                                                                                                                                                                                        | Verification Result (Offline)                                                                                                                                    | Pending External / Hosted Evidence                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Reuse `runtime.mjs` & `readiness.mjs` directly without duplicating checks or altering formal PBX                                                    | `lifecycle.mjs` imports `startRuntime`/`cancelRuntime`/`stopRuntime`/`inspectRuntime` and `checkPreStart`/`checkInCall`/`checkPostHangup`/`judgeReadiness`; `readiness.mjs`/`runtime.mjs` untouched                                                  | `lifecycle.test.mjs` (33 pass), `readiness.test.mjs` (48 pass), `runtime.test.mjs` (123 pass / 137 with `--expose-gc`)                                           | —                                                                                                           |
| UA-agnostic lifecycle coordination & evidence correlation (channel, bridge, ARI/Stasis, ExternalMedia, RTP counters, hangup cause)                  | `runAsteriskLifecycle` + `verifyLifecycleEvidence` with injectable `ua`/`probes` and `observedShape({ sip, ari, cleanup })` reuse                                                                                                                    | Positive/negative correlation cases in `lifecycle.test.mjs` §1–2, §6–7, §10 all pass                                                                             | Real hosted SIP UA + Asterisk ARI/ExternalMedia/RTP capture (`VOICE-E2E-ASTERISK-001` & `SIP-UA-SPIKE-001`) |
| Zero-orphan checks & negative controls for normal hangup & interrupted abort (residuals, RTP/hangup missing, version/module mismatch, stop failure) | `checkZeroOrphans` (7 counters + `counts !== null` + `checkPostHangup`), `cancelRuntime` pre-ready abort, `stopRuntime` `finally` before `probePostCancel` on `abortedAfterReady`, `runtime_stop_failed`                                             | Negative controls in `lifecycle.test.mjs` §3–8 all pass                                                                                                          | Hosted interrupted/hangup real-PBX teardown confirmation (`VOICE-E2E-ASTERISK-001`)                         |
| Re-runnable offline `lifecycle.test.mjs` honoring `AGENTS.md` VM ban                                                                                | `lifecycle.test.mjs` uses `FakeProcess` + `virtualClock()` doubles only; zero UA/PBX/DB/container processes                                                                                                                                          | 33/33 pass, 877/891 full voice-audio suite pass (`14` GC-gated skips in `runtime.test.mjs`), `check_test_coverage.py` 127 files pass, `eslint` & `prettier` pass | —                                                                                                           |
| `README.md` documents contracts, positive/negative matrix, test results, UA & COMPOSE boundaries, and non-substitution                              | `tests/e2e/voice-audio/asterisk/README.md`                                                                                                                                                                                                           | `prettier --check`, `git diff --check`, and `check_canonical_consistency.py` pass; content verified against exported symbols                                     | `Gemini` independent review, hosted CI green, and `dev` merge on candidate SHA                              |
| CI remediation (`e572130c92d6` PR #4088 -> `-v2` branch)                                                                                            | `Commit trailers` (non-compliant subject `feat(voice-audio): ...`) & `Canonical consistency` (unmerged runbook path) reproduced locally -> fixed on clean `-v2` branch from `origin/dev` preserving `gemini2/voice-e2e-asterisk-001-dev-3` untouched | `check_commit_trailers.py` (`1 commit(s) OK`, exit 0) and `check_canonical_consistency.py --ci` (`0 finding(s)`, exit 0)                                         | Hosted CI run on `-v2` PR after handoff                                                                     |

### `VOICE-E2E-ASTERISK-001-DEV-4` (§0.7 Baseline-vs-Fixed Evidence)

Parent card: `VOICE-E2E-ASTERISK-001` (unchanged; retains real hosted PBX delivery and external acceptance). Integration seam: existing `verifyLifecycleEvidence` and `runAsteriskLifecycle` in [`lifecycle.mjs`](./lifecycle.mjs) (no parallel entry point; `evidence/` and `rtp/` untouched).

| Finding / Acceptance Item                                                                                                                                | Source Basis & Edit Location                                                                                                                                                                        | Baseline (`2ef6630d6036fcf5d6318ef57a92b0bcb43c2b2d`) -> Fixed Result                                                                                                                                                                | Command, Exit Code, Counts & Evidence Path                                                                                                                                                                              | Pending / External Limits                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Reproduce and reject single-field RTP payload mismatch (`120` pkts / `19199` bytes) and identical bidirectional `ssrcHash` in both existing entry points | `lifecycle.mjs`: `PCMU_PAYLOAD_BYTES_PER_PACKET`, `checkRtpDirection`, `checkRtpCorrelation`, `verifyLifecycleEvidence`, `runAsteriskLifecycle`; aligned with `evidence/validate.mjs` lines 290-312 | Baseline probe: both mutations returned `ok: true, status: "pass", rtp: { status: "pass", reasons: [] }` in both entry points -> Fixed probe: `ok: false, status: "fail", reason: "rtp_correlation_failed"` with exact reason codes  | Node inline probe exit `0` before & after edit; `rtp-correlation.test.mjs` (**25 / 25 pass**, 0 fail, 0 skip) and `lifecycle.test.mjs` §6 (**35 / 35 pass**, 0 fail, 0 skip)                                            | Real hosted SIP UA + Asterisk ARI/ExternalMedia bidirectional PCMU capture (`VOICE-E2E-ASTERISK-001`, `VOICE-E2E-SIP-UA-SPIKE-001`) |
| Distinct SSRCs, exact 160B/pkt PCMU (`BigInt`), `lostPackets` cannot substitute for received packets/bytes, missing vs contradictory verdicts preserved  | `lifecycle.mjs`: `checkRtpDirection` (`BigInt(payloadBytes) !== BigInt(packets) * BigInt(160)`), `checkRtpCorrelation` (`rtp_ssrc_not_distinct`), unchanged `aggregateStatuses` & failure order     | Baseline accepted `19199` bytes and identical `ssrcHash` -> Fixed rejects ±1 byte / ±1 pkt, `lostPackets` substitution/folding, zero `payloadBytes`, safe-int overflow; missing `rtp` stays `blocked` / `missing_evidence` vs `fail` | `rtp-correlation.test.mjs` exit `0` (**25 / 25 pass**); `lifecycle.test.mjs` exit `0` (**35 / 35 pass**); `readiness.test.mjs` (**48 / 48 pass**); `runtime.test.mjs` (**123 / 137**, **137 / 137** with `--expose-gc`) | Offline doubles only; no real Asterisk/SIP/RTP media stack started on this VM per `AGENTS.md`                                       |
| Normal (`completed`) and interrupted (`abort`) regressions retain channel/bridge/ExternalMedia correlation, cleanup, and zero-orphan checks offline      | `rtp-correlation.test.mjs` §4 and `lifecycle.test.mjs` §1–§10 using `FakeProcess` + `virtualClock()` only                                                                                           | Normal & interrupted valid calls pass with `zeroOrphans: true`, `finalStatus: "stopped"`, `SIGTERM`; interrupted contradictory RTP fails cleanly with `teardownCall:interrupted`, `zeroOrphans: true`, `finalStatus: "stopped"`      | Full `tests/e2e/voice-audio/*/*.test.mjs tests/fixtures/voice-audio-e2e/*.test.mjs`: exit `0` (**910 / 924 pass**, 0 fail, 14 GC-gated skips in `runtime.test.mjs`); `check_test_coverage.py`: exit `0` (`128` files)   | Real hosted interrupted/hangup teardown & zero-orphan confirmation (`VOICE-E2E-ASTERISK-001`)                                       |
| Same-SHA independent review, CI, `dev` merge, and documented negative controls + remaining hosted evidence                                               | `tests/e2e/voice-audio/asterisk/README.md` (this file)                                                                                                                                              | Documentation updated with `PCMU_PAYLOAD_BYTES_PER_PACKET`, negative-control matrix, baseline-vs-fixed table, and remaining hosted items                                                                                             | `prettier --check`, `eslint --max-warnings=0`, `git diff --check`, `check_commit_trailers.py`, `check_canonical_consistency.py --ci` (run before push; exact candidate SHA recorded in PR/handoff)                      | Pending same-SHA `Codex` review, hosted CI green, `dev` merge, and `VOICE-E2E-ASTERISK-001` external hosted acceptance              |
