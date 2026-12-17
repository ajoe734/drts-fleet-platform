# VOICE-GEMINI-CONFIRMATION-PREEMPT-20261217 Verification & Evidence

## Root Cause Summary

Hosted run `49964927767` (candidate `4fc871a1e3`, already includes #4070): both calls completed
`prepare_booking` and `present_confirmation`, the confirmation summary fully played
(`playback markers=1`), and the caller answered after playback ended. Both calls' only
`respond_to_confirmation` reaching the API carried empty `sourceUtteranceRefs` and was rejected
`CONFIRMATION_SOURCE_AMBIGUOUS` -- 0 orders.

- `apps/voice-media-worker/src/server/native-voice-route.ts` only attaches `confirmationUtterance`
  evidence to `respond_to_confirmation` when the proposal's `confirmationRequestId` matches the
  pending isolated judgment opened by `requestConfirmationDecision` (`claimConfirmation`,
  `enqueueToolProposal`).
- For Gemini Live, the isolated judgment runs on a **separate child connection**
  (`GeminiLiveDuplexSession.requestConfirmationDecision`,
  `apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts:248-360`) with
  its own tool catalog restricted to `respond_to_confirmation`. The _main_ dialogue connection is
  untouched: `handleInboundAudio` always forwards caller audio to it too
  (`native-voice-route.ts:530-536`, unconditional), and Gemini's own server-side VAD on that
  connection can independently decide to call `respond_to_confirmation` itself, using its full
  (non-isolated) tool catalog, with no evidence attached.
- Unlike the OpenAI Realtime path -- which implements `beginConfirmationInput`
  (`openai-realtime-duplex-session.ts:672-707`) to turn off the main session's own
  `turn_detection.create_response` for the duration of the isolated input, via `session.update` --
  `GeminiLiveDuplexSession` has no equivalent. The Gemini Live `BidiGenerateContent` wire protocol
  has no session-update message after `setup` is sent once at connection start (no grep hit for
  any Gemini analogue of `session.update` in this codebase, and the Live API's `setup` message is
  documented as a one-time handshake); `realtimeInputConfig.automaticActivityDetection.disabled`
  can only be set at `setup` time, never toggled mid-connection. Implementing an OpenAI-equivalent
  `beginConfirmationInput` for Gemini's main connection is therefore not feasible without a wire
  capability this provider does not expose -- see "Design tradeoff" below.
- Before this fix, any main-session `respond_to_confirmation` proposal that did not match the
  pending isolated decision's `requestId` -- including the main session's own self-triggered call,
  whose `confirmationRequestId` is always `undefined` -- made `claimConfirmation` call
  `retireConfirmationInput()` unconditionally. That aborts `ConfirmationDecision.cancel`, which is
  the same `AbortSignal` passed into `GeminiLiveDuplexSession.requestConfirmationDecision`'s
  `signal` parameter, so the isolated child connection's `close()` fires and the child socket is
  torn down (`gemini-live-duplex-session.ts:273-283`) before it can ever deliver its own,
  worker-verified result. The main session's own call then proceeds through `executeToolCall` with
  `sourceUtteranceRefs: []` (no `decision`/evidence survives the retirement), which the real API
  correctly rejects as `CONFIRMATION_SOURCE_AMBIGUOUS` -- but by then the one judgment that could
  ever have carried evidence is gone, so every subsequent attempt also fails. Hence 0 orders on
  both calls.

## Design Tradeoff: why not an OpenAI-equivalent `beginConfirmationInput` for Gemini

The task's first preference was parity with OpenAI: suspend the main session's own response
generation for the duration of the isolated input, so the main model never gets a chance to call
`respond_to_confirmation` itself. This is infeasible for Gemini Live as currently integrated:

- OpenAI's realtime `session.update` can change `turn_detection.create_response` on a _live_
  connection without restarting it. Gemini Live's `BidiGenerateContentSetup` message
  (`gemini-live-duplex-session.ts`'s `sendSetup`) is sent exactly once per connection, and nothing
  in this adapter (or the wire messages it already handles: `realtimeInput`, `clientContent`,
  `toolResponse`) reconfigures `automaticActivityDetection` afterward. The isolated-judgment
  design already in this codebase (a dedicated child `GeminiLiveDuplexSession` with
  `automaticActivityDetection.disabled` set only at that child's own `setup`) exists precisely
  _because_ the main connection's activity detection cannot be toggled per-utterance.
- Tearing down and reconnecting the main connection to flip that one setting would drop the live
  call's own session state (conversation history, any in-flight turn) for the whole duration of
  every confirmation -- a materially worse user-facing regression than the bug being fixed.

Given that, this fix instead implements the behavior the task brief specifies as the required
fallback: the main session's own `respond_to_confirmation(confirm)` call, while an isolated
judgment is pending, is answered with a fixed, non-PII result
(`CONFIRMATION_NOT_ARMED`, `retryable: false`) and is **never** forwarded to `executeToolCall`
(no real API call, so no additional `CONFIRMATION_SOURCE_AMBIGUOUS` noise and nothing to leak).
The isolated judgment is left completely untouched and eventually delivers its own
worker-verified `respond_to_confirmation` call, exactly as `present_confirmation`/
`requestConfirmationDecision` already intended. The isolated judgment also already relays its
result to the main session as a `[CONFIRMATION_RESULT]` conversation message
(`gemini-live-duplex-session.ts:318-336`, pre-existing, unchanged) once it resolves, so the main
model is told the outcome without needing to call the tool itself.

## Changes Made (within `write_scopes`)

`apps/voice-media-worker/src/server/native-voice-route.ts` (`enqueueToolProposal`):

- Added `preemptsIsolatedConfirmation`: true only when Gemini Live's main-session connection
  proposes `respond_to_confirmation(confirm)` for the exact `proposal_ref` of an unclaimed,
  in-flight isolated decision, with no `confirmationRequestId` (i.e. not itself the isolated
  channel's own correlated event).
- When true, `claimConfirmation` (and its unconditional `retireConfirmationInput()` on mismatch)
  is skipped entirely for that proposal -- the isolated decision, its child connection, and the
  caller's recorded utterance segment all survive untouched.
- `runOne` short-circuits before any real tool execution: it calls
  `this.duplexSession.submitToolResult` directly with the fixed `CONFIRMATION_NOT_ARMED` result
  and returns, so `executeToolCall` is never invoked for this proposal.
- `reject`/`correct`/`unclear` decisions from the main session, and any main-session `confirm`
  when no isolated decision is pending or it is already claimed, are unaffected -- they fall
  through to the pre-existing `claimConfirmation` path exactly as before this fix.
- No change to `gemini-live-duplex-session.ts` or `duplex-transport.ts` was needed: the `tradeoff`
  above explains why `beginConfirmationInput` is not implemented for Gemini, and the existing
  `[CONFIRMATION_RESULT]` relay already covers informing the main model of the isolated outcome.

New test: `tests/unit/voice-gemini-confirmation-preempt-20261217/main-session-preempt.test.ts`,
wiring the real `NativeVoiceCallRoute` + real `GeminiLiveDuplexSession` over an in-memory `Wire`
transport double (same level as `voice-r03-confirm-utterance-evidence-20261210/confirmation-providers.test.ts`),
driving `present_confirmation` -> readback completion -> real local-VAD caller speech ->
isolated-judgment child connection -> main-session race, end to end.

## Verification Matrix (§0.7)

| Finding / 驗收項                                                                                     | 原始碼依據與修改位置                                                                                                                              | 舊版重現 → 修正版結果                                                                                                                                                                                                     | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 未驗項與具體限制                                                                                |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 主對話自觸發 confirm 搶先隔離判斷，取消 child 連線、空證據送 API                                     | `native-voice-route.ts` (`claimConfirmation`, `enqueueToolProposal`); `gemini-live-duplex-session.ts` (`requestConfirmationDecision`'s `close()`) | Base `eb22694ea`: `main-session-preempt.test.ts` "preserves the isolated judgment..." 1 failed (`isolated.closed` became `true`) / 2 passed (reject/no-pending cases already behaved correctly) → fix applied: 3/3 passed | `git diff -- apps/voice-media-worker/src/server/native-voice-route.ts > /tmp/voice-gemini-preempt-fix.diff && git apply -R /tmp/...diff` then `pnpm exec vitest run tests/unit/voice-gemini-confirmation-preempt-20261217/main-session-preempt.test.ts` (exit 1, 1/3 failed) → `git apply /tmp/...diff` then same command (exit 0, 3/3 passed)                                                                                                                                                                                                                                    | 真實通話驗證由 `VOICE-E2E-LIVE-PROVIDER-001-DEV-4` 下一次付費實測執行；本機不連真實 Gemini Live |
| 主對話的 confirm 收到固定、非 PII 的結果，不送真 API                                                 | `native-voice-route.ts` `runOne` 短路分支                                                                                                         | 修正後：`confirmCalls` 不含該 callId（`executeToolCall` 從未被呼叫），`primary.sent` 末筆為固定 `CONFIRMATION_NOT_ARMED` `toolResponse`，內容不含 proposal_ref 或讀back 摘要文字                                          | 同上測試檔第一案例內的斷言（3/3 passed）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 無                                                                                              |
| 隔離判斷之後仍帶可信證據送到 API 並被接受                                                            | `native-voice-route.ts` `claimConfirmation` 對 `isolatedDecision` 的既有判斷（未改動）                                                            | 修正後：child 之後送出的 `respond_to_confirmation` 的 `meta.confirmationUtterance` 已定義、`sourceUtteranceRefs` 長度 1，模擬 API 回傳 `ok`                                                                               | 同上測試檔第一案例內的斷言（3/3 passed）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | 無                                                                                              |
| 安全邊界：reject/correct/unclear 路徑不變，主對話 confirm 永遠不能直接通過（無隔離判斷時仍走原路徑） | `native-voice-route.ts`（本次改動刻意不涉及這兩類）                                                                                               | 修正前後行為一致：reject 案例仍會 retire 隔離判斷並正常執行；無隔離判斷時的 confirm 仍走空證據的 `executeToolCall` 並被模擬拒絕                                                                                           | `main-session-preempt.test.ts` 第二、三案例（3/3 passed，兩版行為相同，未隨修正改變）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 無                                                                                              |
| 播放中插話仍使確認失效、延遲／重播舊判斷仍被拒、OpenAI Realtime 路徑不變                             | 本次改動不觸及這些路徑（`preemptsIsolatedConfirmation` 僅限 `candidateId === "gemini_live"`）                                                     | 既有通過的回歸套件覆蓋這些情境，未因本次改動而變化                                                                                                                                                                        | `tests/unit/voice-r03-confirm-utterance-evidence-20261210`（含 `confirmation-providers.test.ts` OpenAI/Gemini 關聯測試）、`voice-llm-redesign-20261207/f02-confirmation-readback-wiring.test.ts`、`voice-agent-tool-schema-parity-20261215/providers.test.ts`、`voice-unknown-tool-reply-20261216/unknown-tool-reply.test.ts`、`voice-w7-provider-turn-20261212`、`voice-customer-service/gemini.test.ts`：10 檔 322 passed (exit 0)                                                                                                                                              | 不另加鏡像測試；上述套件已覆蓋這些既有斷言                                                      |
| 型別／Lint／格式                                                                                     | `apps/voice-media-worker` 全域、新測試檔                                                                                                          | 修正前後皆乾淨                                                                                                                                                                                                            | `pnpm --filter @drts/voice-media-worker tsc -p tsconfig.json --noEmit`（exit 0）；`eslint src/server/native-voice-route.ts src/providers/native-voice/gemini-live-duplex-session.ts src/providers/native-voice/duplex-transport.ts --max-warnings=0`（exit 0）；`eslint tests/unit/voice-gemini-confirmation-preempt-20261217 --max-warnings=0`（exit 0）；`prettier --check`（exit 0，一次 `--write` 修正格式後）；根目錄 `tsc -p tsconfig.json --noEmit` 對新測試檔案無新增錯誤（exit 0；其餘既有無關檔案錯誤為此環境既有 canonical node_modules symlink 缺口，與本次改動無關） | 完整 monorepo CI 於 push／handoff 後由 hosted CI 執行                                           |

## Coordination Notes

- No live or paid calls were placed; no workflow dispatched manually; no shared-dev deployment
  touched. Real-call verification is `VOICE-E2E-LIVE-PROVIDER-001-DEV-4`'s next paid run.
- `packages/contracts` was rebuilt locally (`pnpm --filter @drts/contracts build`) only to unblock
  `apps/voice-media-worker`'s own `tsc --noEmit` (stale `dist/` in this worktree); no contracts
  source was touched -- `voiceToolExecutionResultSchema`'s existing `outcome`/`error_code` enums
  already cover the fixed result used here (`rejected` / `CONFIRMATION_NOT_ARMED`).
