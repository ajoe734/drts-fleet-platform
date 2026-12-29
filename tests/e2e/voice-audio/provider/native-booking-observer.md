# VA-B01 native booking transport-hook observer (DEV-9)

Base: `origin/dev` `29210c3f6d90b977a9f3197e8aa894fc87cc1b8a` (baseline call-site audit recorded in canonical `.local/voice-closeout-20261226/dec29/control-and-speech/controller/result.json`, confirming `judgeNativeBooking` had no caller outside `native-booking-tools.test.mjs`). Continues #4899 / DEV-8 without modifying `native-booking-tools.mjs`, `compose/native-readonly.mjs`, `native-booking-tools.test.mjs`, DEV-5/6, `sip-budget`, workflows, `run.mjs`, or any product code.

This is an **offline, read-only, fail-closed in-memory observer** that connects the real `GeminiLiveDuplexSession`, `hosted-native-websocket`, and `native-provider-observation` (composed with `compose/native-readonly.mjs`'s `extendProjection`) directly to `judgeNativeBooking`. It is **not** a D2 live call, D3 acceptance, deployment, or permission to dial. `liveAuthorized` is always `false`, `livePasses` is always `0`, and `openai_transcription_unproven` remains explicitly retained.

## API and usage

- `createNativeBookingObserver({ projection, transport, scope = "factory", transportFactory, limits, timeoutMs, signal, nowMs })`
  - `projection`: real `native-provider-observation` module (must export `createNativeProviderProjection`).
  - `transport`: real `hosted-native-websocket` module (must export `subscribeNativeProviderObservation`).
  - `scope`:
    - `"factory"` (default): wrap each session's `NativeVoiceTransportFactory` via `observer.wrapTransportFactory(baseFactory)` (or pass `transportFactory` directly). Attribution uses a synchronous stack around the factory invocation so `createHostedNativeVoiceTransportFactory` binds both main and confirmation child sockets (plus any reconnects) to the owning observer without timing, socket index, or cross-talk between concurrent async sessions.
    - `"process"`: observes all connections opened while active. Any unhooked or extra socket in the same process is preserved (bounded) and causes `judgeNativeBooking` to fail closed.
  - `limits`: overrides for `DEFAULT_OBSERVER_LIMITS` (`maxConnections: 4`, `maxFramesPerConnection: 64`, `maxEvents: 256`, `maxSessions: 16`, `maxFrameBytes: 131072`, `maxTotalBytes: 524288`, `maxCancelIds: 64`).
  - `timeoutMs` / `signal`: auto-dispose listeners and wipe all in-memory buffers on expiry or abort, failing closed with `observer_timed_out` / `observer_aborted`.
- `withNativeBookingObserver(options, run)`: runs `run(observer)` and guarantees `observer.dispose()` in `finally`.
- `await observer.judge({ approved, buildInstructions, voiceSessionId, apiObserver | observeApi, observeSlot, observeReadback })`:
  - Rejects caller-supplied `wire` or `observation` (`caller_provenance_not_allowed`).
  - Requires independent API observer (`apiObserver.readonly()`, directly compatible with `compose/drive-call.mjs`'s `observeBookingApi()`, or `observeApi`), DB slot observer (`observeSlot`), and readback/answer verifier (`observeReadback` returning `{ armed, judgment, judgePromptSha256 }`).
  - Always calls `dispose()` in `finally` regardless of success, timeout, abort, or error.
  - Returns only a frozen de-identified summary (`version: 1`, `kind: "native_booking_observer_summary"`, `liveAuthorized: false`, `livePasses: 0`, `openaiProven: false`, `limitations: OBSERVER_LIMITATIONS`, hashed `voiceSessionSha256`, `judgePromptSha256`, role/digest `connections` and `calls`, and integer `counts`).
- `observer.stats()`: integer counters and lifecycle flags only; never returns frames, text, IDs, or audio.
- `observer.dispose()` / `observer.close()`: idempotently unsubscribes, clears timers/abort listeners, restores `projection.createNativeProviderProjection` when the last observer detaches, and wipes all buffered events, sessions, failures, and projected frames.

## Provenance and privacy invariants

1. **Same-hook binding**: `createNativeBookingObserver` wraps `projection.createNativeProviderProjection` using a local shim passed through the real `compose/native-readonly.mjs` `extendProjection` (preserving `output_sha256` and `tool_choice` without mutating the original function). Each socket closure captures its `connection_sha256` exclusively from its own `provider_connected` event inside that same hook — never from socket ordering, timing, caller claims, or reconstructed transcripts.
2. **Pre-open failures and unattributed frames**: Frames arriving before `provider_connected` record `unattributed_wire_frame`; closes/errors before `open` preserve `provider_disconnected` (when emitted) and record `connection_closed_before_open`; events with mismatched digests record `mismatched_event_connection`. All fail closed in `judgeNativeBooking` via `observation.failures`.
3. **Allowlisted minimal wire projection**:
   - Outbound (`sent`): `setup` (tools declarations, `systemInstruction.parts[].text`, `realtimeInputConfig.automaticActivityDetection.disabled`, `inputAudioTranscription` marker), `realtimeInput.activityEnd` marker only, and `toolResponse.functionResponses` (`id`, `name`, `response`). Audio frames, `activityStart`, `audioStreamEnd`, and `clientContent` relays are discarded immediately.
   - Inbound (`message`): `setupComplete` marker, `toolCall.functionCalls` (`id`, `name`, and only `{ proposal_ref, decision }` for `respond_to_confirmation`; all other tool args stripped), `toolCallCancellation.ids` (hashed, bounded by `maxCancelIds`), `serverContent.interrupted === true` marker only, and `goAway` marker. Audio `inlineData`, `inputTranscription`, `outputTranscription`, and normal `modelTurn` frames are discarded immediately.
4. **Non-interference**: Capture errors are caught internally and recorded as failures without throwing into `FramedNetworkTransport`. Outbound frames and session behavior are byte-for-byte unchanged.
5. **Bounded memory and full cleanup**: Connection, frame, byte, event, and session caps fail closed without silently dropping prior events. No raw frames, audio, transcripts, or PII leave memory or enter the returned summary.

## Worker single-file mount and process boundary (future wiring)

`compose/native-readonly.mjs` is currently mounted into the native Worker container as **one read-only file** (`/native-readonly.mjs`) loaded via `--import file:///native-readonly.mjs?observe-worker`. `compose/native-worker-stage.mjs` enforces:

- exact `exec_argv: ["--import", observerUrl]` (no extra `--import` or `--eval`),
- matching `observer_sha256` against the harness copy, and
- matching `entry_sha256` / `program_sha256` from the approved immutable Worker image digest.

Because `native-booking-observer.mjs` statically imports `../compose/native-readonly.mjs` and `./native-booking-tools.mjs` (and runs in-process with `judgeNativeBooking`), it **cannot** simply be dropped into the existing single-file Worker mount as-is. A future integration card must preserve the two-process trust boundary:

- **Worker process**: owns only `GeminiLiveDuplexSession`, `FramedNetworkTransport`, the `createNativeProviderProjection` hook (extended by `extendProjection`), and `subscribeNativeProviderObservation`. It must **not** receive API observer state, DB credentials, readback verifier outputs, or approval controller secrets.
- **Harness / controller process**: owns `observeBookingApi`, DB `readSlot`, the independent readback/answer verifier, and `judgeNativeBooking`. It must **not** trust self-attested frames or summaries originating outside the authenticated preload hook.

Wiring steps required in that future card (outside DEV-9 scope):

1. Either inline/bundle the minimal allowlisted wire-marker projection into the single pinned preload file or extend the Worker read-only mount + `workerIdentityProblem` hash pinning to cover the additional module(s) without weakening `exec_argv` or `readProgram` checks.
2. Extend the authenticated loopback TCP protocol (`VOICE_NATIVE_OBSERVER_KEY` on `127.0.0.1:<port>`) to stream only the bounded projected markers tagged with each socket's `connection_sha256` from the Worker preload hook into harness memory (never raw audio, transcripts, `clientContent`, or persisted raw frames; wipe on disconnect/timeout/error).
3. Keep `judgeConnection` strictly single-socket for the main dialogue stream and keep `judgeNativeBooking` strictly read-only, fail-closed, and `liveAuthorized: false`.

## Retained limitations

- Offline memory join only; no real provider WebSocket, paid API, SIP dial, 38th call, RTP capture, deployment, or environment change was executed.
- `liveAuthorized: false` and `livePasses: 0` remain enforced.
- `openai_transcription_unproven` remains explicitly refused; OpenAI's separate transcription socket and main `response.create` tool link are not proven here.
- Does not relax #4877 (`missing_sip_booking_bounds`), the two-Gemini-socket boundary, or the original #3885/#4072 test cases and acceptance denominators.
- Does not prove autonomous model tool selection, provider-signed socket identity, real caller audio, or PostgreSQL integration.

## Verification (§0.7)

| Item / acceptance | Source / symbols | Result (offline VM, Node v22.23.2, pnpm 10.33.0) | Remaining / unverified |
| --- | --- | --- | --- |
| Hook-to-`judgeNativeBooking` integration (confirm & reject, main tools, relay, non-interference) | `native-booking-observer.mjs` (`createNativeBookingObserver`, `withNativeBookingObserver`, `judge`); `native-booking-observer.test.mjs` | Exercised with real `GeminiLiveDuplexSession`, `createHostedNativeVoiceTransportFactory`, `native-provider-observation.ts`, `extendProjection`, `observeBookingApi({ inline: true })`, `projectToolExecutionObservation`, and `judgeNativeBooking`; exact byte parity with/without observer | Synthetic `MemorySocket`, loopback API handler, DB slot, and readback; no live provider or real RTP |
| Concurrent async isolation & negative matrix | Same files | Interleaved concurrent sessions, isolated failure, cross-call mismatch, stray process socket, reconnect, unwrapped factory, pre-open close, unattributed frame, caller `wire`/`observation` override, missing `toolResponse`/`setupComplete`, duplicate `toolCall`/`setupComplete`, `toolCallCancellation`, barge-in `interrupted` (with audio/transcript stripped), `goAway`, audio/transcript exclusion, overflow limits (`maxFramesPerConnection`, `maxFrameBytes`, `maxTotalBytes`, `maxEvents`, `maxConnections`), missing API/DB/readback observers, `openai_transcription_unproven`, tampered main/judge results, API disagreement, and disposal on finish/timeout/abort/error | Real Worker-to-harness TCP streaming and pinned mount wiring deferred to future integration card |
| Regression & denominator preservation | `native-booking-tools.test.mjs`, `native-readonly.test.mjs`, `native-worker-stage.test.mjs`, `native-tool-events.test.ts`, `ci/run-offline.mjs` | Original DEV-8 test file untouched; exact commands, exit codes, pass/fail/skip counts, candidate SHA, and de-identified hashes recorded in canonical `.local/voice-native-booking-dev9/verification.txt` | Hosted CI, independent `Codex` same-SHA review, and `dev` merge pending after handoff |
| `same_sha_independent_review_ci_dev_merge` | Candidate lifecycle | Pending fresh draft PR, same-SHA `Codex` review, full CI, and merge to `dev` | Not D2 live or D3 |
