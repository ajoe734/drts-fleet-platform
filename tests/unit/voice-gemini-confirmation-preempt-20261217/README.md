# VOICE-GEMINI-CONFIRMATION-PREEMPT-20261217 Verification & Evidence

## Root Cause Summary

Hosted run `49964927767` (candidate `4fc871a1e3`, already includes #4070): both calls completed
`prepare_booking` and `present_confirmation`, the confirmation summary fully played
(`playback markers=1`), and the caller answered after playback ended. Both calls' only
`respond_to_confirmation` reaching the API carried empty `sourceUtteranceRefs` and was rejected
`CONFIRMATION_SOURCE_AMBIGUOUS` -- 0 orders; receipt showed `connections=1`.

- `apps/voice-media-worker/src/server/native-voice-route.ts` only attaches `confirmationUtterance`
  evidence to `respond_to_confirmation` when the proposal's `confirmationRequestId` matches the
  pending isolated judgment opened by `requestConfirmationDecision` (`claimConfirmation` lines
  `1284-1309`, `enqueueToolProposal` lines `1319-1792`, `isolatedDecision` at lines `1328-1333`).
- For Gemini Live, the isolated judgment runs on a **separate child connection**
  (`GeminiLiveDuplexSession.requestConfirmationDecision`,
  `apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts:248-360`) with
  its own tool catalog restricted to `respond_to_confirmation`. The _main_ dialogue connection is
  untouched: `handleInboundAudio` (`native-voice-route.ts:525-656`) always forwards caller audio
  to it (`lines 530-536`, unconditional), while locally assessing VAD/echo (`line 562`
  `expireStaleReadback`, `lines 594-652` `callerSegment` collection) and only calling
  `requestConfirmationDecision()` (`lines 653-655`, `1240-1282`) after `confirmationSilenceMs >=
turnGapMs` (300ms).
- Gemini's own server-side VAD on the main connection can independently decide to call
  `respond_to_confirmation(confirm)` itself without `confirmationRequestId` in **three** race
  windows (plus the original pending-unclaimed window):
  1. **Post-readback pre-speech (Supervisor F4)**: readback just armed `completedReadback`, caller
     has not spoken yet (`callerSegment` is `undefined`, `confirmationDecision` is `undefined`).
     Previously, `claimConfirmation` fell into `retireConfirmationInput()`, sent empty
     `sourceUtteranceRefs` to `executeToolCall`, and returned `CONFIRMATION_SOURCE_AMBIGUOUS`
     (which prompts the model to replay the summary, risking a loop).
  2. **Collecting phase (F1, `connections=1` race in hosted run `49964927767`)**: caller speech
     started `this.callerSegment` (`native-voice-route.ts:594-652`), but `<300ms` of silence has
     elapsed so `requestConfirmationDecision()` (`line 654`) has not opened socket 2 yet and
     `this.confirmationDecision` is still `undefined`. Previously, `enqueueToolProposal` required
     `!!this.confirmationDecision`, so `claimConfirmation` (`line 1296` `!decision`) called
     `retireConfirmationInput()` (`line 1304`, `lines 1231-1238`), aborting and clearing
     `this.callerSegment` before socket 2 ever opened (`connections=1`).
  3. **Pending unclaimed OR claimed in-flight isolated decision (F2)**: once `sockets[1]` opens,
     `this.confirmationDecision` exists (`claimed: false`); when the isolated child emits
     `respond_to_confirmation(confirm)`, `claimConfirmation` sets `decision.claimed = true`
     (`line 1307`) synchronously while the isolated `executeToolCall` HTTP call is still in
     flight (retired only at `lines 1607-1610`). Previously (`9b2812141c16`),
     `!this.confirmationDecision.claimed` excluded claimed in-flight decisions, so a racing
     main-session `confirm` entered `claimConfirmation` -> `retireConfirmationInput()` -> aborted
     `decision.cancel` (`confirmationSignal` / `isConfirmationCurrent`, `lines 1428-1440` &
     `1474-1495`) -> triggered `GeminiLiveDuplexSession.requestConfirmationDecision`'s abort
     listener (`gemini-live-duplex-session.ts:273-283`), closing the child socket before
     `submitToolResult` could relay `[CONFIRMATION_RESULT]` (`gemini-live-duplex-session.ts:318-336`).

## Design Tradeoffs

1. **Why not an OpenAI-equivalent `beginConfirmationInput` for Gemini**:
   - OpenAI's realtime `session.update` (`openai-realtime-duplex-session.ts:672-707`) toggles
     `turn_detection.create_response` on a _live_ connection without restarting it. Gemini Live's
     `BidiGenerateContentSetup` (`gemini-live-duplex-session.ts` `sendSetup`) is a one-time
     handshake per connection; nothing in `BidiGenerateContent` (`realtimeInput`, `clientContent`,
     `toolResponse`) reconfigures `automaticActivityDetection` mid-connection.
   - Reconnecting the main socket per confirmation would drop live conversation history and any
     in-flight turn.
   - Gating `sendAudioFrame` (`native-voice-route.ts:530-536`) would violate unconditional
     carrier forwarding, drop caller `reject`/`correct` utterances from the main dialogue, and
     still would not cover F4 (pre-speech before any speech frame) or the first speech frame.
2. **Main-session `reject` / `correct` / `unclear` during pending confirmation (Supervisor F4)**:
   - Deliberately kept **unchanged** (NOT short-circuited or deferred): `reject`, `correct`, and
     `unclear` are safe-fail non-committing actions, Acceptance #5 requires keeping their paths
     unchanged, and caller cancellation/correction must succeed immediately both while an
     isolated judgment is pending and after an isolated child fails or times out.
3. **Non-blocking short-circuit scheduling (`native-voice-route.ts:1764-1769`)**:
   - Because `preemptsIsolatedConfirmation` is a pure read-only short-circuit (never calls
     `executeToolCall` and never touches confirmation state), it runs via
     `settle(Promise.resolve().then(runOne))` instead of queuing behind `this.toolMutationTail`.
     During F2 (claimed in-flight isolated `executeToolCall`), the main Gemini session therefore
     receives its `CONFIRMATION_NOT_ARMED` `toolResponse` immediately before
     `[CONFIRMATION_RESULT]` is relayed.

## Changes Made (within `write_scopes`)

`apps/voice-media-worker/src/server/native-voice-route.ts` (`enqueueToolProposal`, lines `1319-1792`):

- Evaluated `preemptsIsolatedConfirmation` (`lines 1388-1410`) **after** the connection,
  `callId`, `activeResponseId`, and `submittedToolCallIds` replay guards (`lines 1335-1375`) so
  rejected/stale/replayed events have zero side effects.
- When Gemini Live's main session proposes `respond_to_confirmation(confirm)` without
  `confirmationRequestId`, calls `this.expireStaleReadback()` (`line 1396`) first and matches
  any active confirmation stage for that `proposal_ref`:
  - `hasActiveReadback`: `this.completedReadback?.proposalRef === proposalRef` (Supervisor F4)
  - `hasActiveCallerSegment`: `!this.callerSegment.signal.aborted && this.completedReadback?.proposalRef === proposalRef` (F1)
  - `hasActiveDecision`: `!this.confirmationDecision.signal.aborted && this.confirmationDecision.readback.proposalRef === proposalRef`, regardless of `claimed` (F2 + pending)
- When `preemptsIsolatedConfirmation` is `true`:
  - Skips `claimConfirmation` (`lines 1412-1414`), preserving armed readback, `callerSegment`, and
    pending/in-flight `confirmationDecision` untouched.
  - Short-circuits `runOne` (`lines 1448-1469`) with fixed, non-PII `CONFIRMATION_NOT_ARMED`
    (`retryable: false`) instructing the model to wait for the caller's spoken response and not
    resend `respond_to_confirmation` or replay the summary; never calls `executeToolCall`.
  - Schedules `runOne` off `toolMutationTail` (`lines 1764-1769`) so F2 replies immediately.
- `reject`/`correct`/`unclear`, unarmed `confirm`, mismatched `proposal_ref`, and OpenAI Realtime
  (`candidateId !== "gemini_live"`) fall through to `claimConfirmation` unchanged.

## Verification Matrix (§0.7)

| Finding / 驗收項                                                                         | 原始碼依據與修改位置                                                                                                                                                           | 舊版重現 → 修正版結果                                                                                                                                                                                                                          | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                                                                                                                                                                                                             | 未驗項與具體限制                                                                                |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| F1 / F3(a): 收集期搶先（`connections=1` 競態，hosted run `49964927767`）                 | `native-voice-route.ts` `handleInboundAudio` (`525-656`)、`enqueueToolProposal` (`1388-1414`)、`retireConfirmationInput` (`1231-1238`)                                         | Base `eb22694ea` & PR #4080 `9b2812141c16`：皆 fail（`confirmCalls` length `1 != 0`，`callerSegment` 被退修，`sockets=1`）→ 修正版：`13/13` passed（`sockets` 開出 `2` 條連線並完成隔離確認）                                                  | `eb22694ea` detached `/tmp` worktree `vitest run` (exit 1, 4 failed / 9 passed); `9b2812141c16` `vitest run` (exit 1, 3 failed / 10 passed); 修正版 `vitest run tests/unit/voice-gemini-confirmation-preempt-20261217/main-session-preempt.test.ts` (exit 0, 13/13 passed)                                                                                                                                                   | 真實通話驗證由 `VOICE-E2E-LIVE-PROVIDER-001-DEV-4` 下一次付費實測執行；本機不連真實 Gemini Live |
| F2 / F3(b): 已 `claimed` 執行中的隔離判斷被主對話 `confirm` 中止                         | `native-voice-route.ts` `claimConfirmation` (`1284-1309`, `claimed=true` at `1307`)、`enqueueToolProposal` (`1404-1409`, `1764-1769`)；`gemini-live-duplex-session.ts:273-283` | Base `eb22694ea` & PR #4080 `9b2812141c16`：皆 fail（主對話阻塞於 `toolMutationTail` 且 `primary.sent.at(-1)` 非 `CONFIRMATION_NOT_ARMED`，child 被 abort）→ 修正版：即時回固定非 PII 結果且 child 存活並送出 `[CONFIRMATION_RESULT]`          | 同上 `vitest run` 命令（`eb22694ea` 與 `9b2812141c16` 皆重現失敗；修正版通過）                                                                                                                                                                                                                                                                                                                                               | 同上                                                                                            |
| Supervisor F4: 播完摘要、來電者尚未開口前主對話搶先送 `confirm`                          | `native-voice-route.ts` `enqueueToolProposal` (`1396-1409`, `1448-1469`)                                                                                                       | Base `eb22694ea` & PR #4080 `9b2812141c16`：皆 fail（主對話 `confirm` 送到 `executeToolCall` 得 `CONFIRMATION_SOURCE_AMBIGUOUS`）→ 修正版：短路回固定非 PII 結果（含 wait / not replay 指引）且 `completedReadback` 保留至後續語音開啟隔離確認 | 同上 `vitest run` 命令（`eb22694ea` 與 `9b2812141c16` 皆重現失敗；修正版通過）                                                                                                                                                                                                                                                                                                                                               | 同上                                                                                            |
| F3(c) + Supervisor F4: `reject` / `correct` / `unclear` 不變、隔離失敗後 `reject` 仍可用 | `native-voice-route.ts` `enqueueToolProposal`（非 `confirm` 不進短路）                                                                                                         | `eb22694ea`、`9b2812141c16`、修正版皆維持通過（4 tests：`reject`、`correct`、`unclear` 及 isolated child close 後 `reject`）                                                                                                                   | `tests/unit/voice-gemini-confirmation-preempt-20261217/main-session-preempt.test.ts`（`13/13` passed, exit 0）                                                                                                                                                                                                                                                                                                               | 無                                                                                              |
| F3(d): 安全邊界反向（未武裝 `confirm`、`proposal_ref` 不符、純回音、播放前語音）         | `native-voice-route.ts` `claimConfirmation`、`handleInboundAudio`、`present_confirmation` 清理                                                                                 | 全部在 Gemini 正式路線被拒或無證據（`sockets=1` 或 `sourceUtteranceRefs=[]` → `CONFIRMATION_SOURCE_AMBIGUOUS`）                                                                                                                                | `tests/unit/voice-gemini-confirmation-preempt-20261217/main-session-preempt.test.ts`（2 tests 涵蓋 d1/d2a/d2b/d3/d4，passed, exit 0）                                                                                                                                                                                                                                                                                        | 無                                                                                              |
| F3(e): 播放中插話失效                                                                    | `native-voice-route.ts` `handleBargeIn`、`activeReadbackCancel`                                                                                                                | 播放中非回音插話中止播放並送 `confirmation_readback_interrupted`，後續語音不開隔離連線，主對話 `confirm` 被拒 `CONFIRMATION_SOURCE_AMBIGUOUS`                                                                                                  | `tests/unit/voice-gemini-confirmation-preempt-20261217/main-session-preempt.test.ts`（`F3(e)` passed, exit 0）                                                                                                                                                                                                                                                                                                               | 無                                                                                              |
| F3(f): 延遲／新發言取代之舊判斷與重播拒收                                                | `native-voice-route.ts` `handleInboundAudio` (`593` 新 onset 淘汰)、`submittedToolCallIds`、接受後清理                                                                         | 新語音 onset 立即關閉舊 child、忽略晚到工具呼叫並由新 child #2 成功；已接受之隔離呼叫重播與事後主對話 `confirm` 皆不重覆接受                                                                                                                   | `tests/unit/voice-gemini-confirmation-preempt-20261217/main-session-preempt.test.ts`（`F3(f)` passed, exit 0）                                                                                                                                                                                                                                                                                                               | 無                                                                                              |
| F3(g) + 受影響回歸套件 + `gemini_isolated_confirmation_accepted_and_merged`              | `NativeVoiceCallRoute` + `OpenAiRealtimeDuplexSession`、`preemptsIsolatedConfirmation` 限 `gemini_live`                                                                        | OpenAI `beginConfirmationInput`（`create_response: false`/`true`）、自動搶先拒收與關聯隔離通過皆不變；所有受影響回歸套件全數通過                                                                                                               | `tests/unit/voice-gemini-confirmation-preempt-20261217/main-session-preempt.test.ts` (`F3(g)`) + 10 檔 332 tests (`voice-r03-confirm-utterance-evidence-20261210`、`f02-confirmation-readback-wiring.test.ts`、`voice-unknown-tool-reply-20261216`、`voice-agent-tool-schema-parity-20261215/providers.test.ts`、`voice-w7-provider-turn-20261212`、`voice-customer-service/gemini.test.ts`)：10 files / 332 passed (exit 0) | 同 SHA 獨立審查（`Codex2`）、hosted CI 與合併於 handoff 後執行                                  |
| 型別 / Lint / 格式                                                                       | `apps/voice-media-worker` 全域與 `tests/unit/voice-gemini-confirmation-preempt-20261217`                                                                                       | 修正後全部乾淨                                                                                                                                                                                                                                 | `pnpm --filter @drts/voice-media-worker exec tsc -p tsconfig.json --noEmit` (exit 0); `eslint src/server/native-voice-route.ts src/providers/native-voice/gemini-live-duplex-session.ts src/providers/native-voice/duplex-transport.ts --max-warnings=0` (exit 0); `eslint tests/unit/voice-gemini-confirmation-preempt-20261217 --max-warnings=0` (exit 0); `prettier --check` (exit 0)                                     | 完整 monorepo CI 於 handoff 後執行                                                              |

## Coordination Notes

- No live or paid calls were placed; no workflow dispatched manually; no shared-dev deployment
  touched. Real-call verification is `VOICE-E2E-LIVE-PROVIDER-001-DEV-4`'s next paid run.
- `packages/contracts` was built locally (`pnpm --filter @drts/contracts build`) into gitignored
  `packages/contracts/dist/` so `@drts/voice-media-worker`'s `tsc --noEmit` resolves the worktree's
  own `@drts/contracts` declarations; no contracts source was modified.
