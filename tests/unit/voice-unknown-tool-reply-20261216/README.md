# VOICE-UNKNOWN-TOOL-REPLY-20261216 Verification & Evidence

## Root Cause Summary

In hosted run `49702843105` (`6fc6ab568`, scenario `B01-reject`), Gemini Live sent a `functionCall` at sequence 86 with a valid wire `id`, an undeclared tool `name`, and arguments. Previously:

1. `parseVoiceProviderToolCall(name, args)` in `packages/contracts/src/voice-agent-tools.ts` returned `{ success: false, feedback: undefined }` whenever `name` was not in `VOICE_AGENT_TOOL_NAMES` or `args` was not a plain object (`[]`, string, number, boolean, `null`, or unparseable JSON).
2. `GeminiLiveDuplexSession.receiveTools` (`apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts`) and `OpenAiRealtimeDuplexSession.handleServerEvent` (`apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts`) therefore sent neither `toolResponse` nor `function_call_output`, leaving the provider waiting in silence (`stall_code=model_no_audio`).

## Changes Made (Within `write_scopes`)

1. `packages/contracts/src/voice-agent-tools.ts` (`parseVoiceProviderToolCall`):
   - Unknown tool names now return fixed feedback with `tool: "unknown"`, `outcome: "invalid_input"`, `error_code: "UNKNOWN_TOOL"`, `retryable: false`, `data: {}`, and `error_message` stating the tool does not exist, only declared tools may be used, and enumerating `VOICE_AGENT_TOOL_NAMES`.
   - Declared tools with non-object / unparseable `args` now return `INVALID_TOOL_ARGUMENTS` (`retryable: true`) with fixed schema guidance stating arguments must be a JSON object.
   - Zero model-supplied tool name, args, keys, or Zod issue strings ever enter `feedback`.
2. `apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts` (`receive`, `receiveTools`):
   - Tracks same-frame `toolCallCancellation.ids` (`cancelledIds`) and fences both valid and feedback replies against `cancelledIds` and `this.mutedTurn`.
   - When replying to an unknown tool (`result.feedback.tool === "unknown"`), sets `functionResponses[0].name` on the Gemini wire to the non-empty `call.name` (<= 160 chars, falling back to `"unknown"`) solely because Gemini Live's `BidiGenerateContent` `FunctionResponse` requires `name` to match `FunctionCall.name`; `response`, duplex `error` events, and `native-provider-observation.ts` never record the unknown name.
   - Preserves `validId`, `this.toolCalls.has(id)` deduplication, `!this.isolatedInstructions`, and `MAX_TOOL_CALLS` (512) bounds.
3. `apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts` (`interruptedResponseId`, `cancelResponse`, `handleServerEvent`):
   - Tracks `interruptedResponseId` on `cancelResponse()` and `input_audio_buffer.speech_started` and clears it with `activeResponseId`, preventing late `function_call_output` replies after cancellation or caller barge-in while still allowing mixed valid+unknown turns to reply for invalid/unknown calls.
   - Preserves isolated confirmation exclusion (`!isolated`), `validId`, `pendingToolCalls` deduplication, and `argumentRecovery` / `correctionAttempted` single-retry convergence.
4. Updated in-scope tests:
   - `tests/unit/voice-unknown-tool-reply-20261216/unknown-tool-reply.test.ts` (18 cases covering Gemini + OpenAI: B01-reject reproduction, non-object/unparseable args, non-string/empty/long unknown names, invalid call IDs, mixed valid+unknown in both orders, duplicate wire IDs, cancel/barge-in/reconnect fencing, isolated confirmation invalidation, and `MAX_TOOL_CALLS` / `correctionAttempted` convergence).
   - `tests/unit/voice-customer-service/gemini.test.ts`: updated the `#3910` test assertion from 1 `toolResponse` to 3 fixed error `toolResponse` replies while retaining `tool_proposal === []`, 3 `error` events, and `sendToolResponse` rejection assertions.
   - `tests/unit/voice-agent-tool-schema-parity-20261215/providers.test.ts`: updated malformed/unknown assertions to verify `UNKNOWN_TOOL` and `INVALID_TOOL_ARGUMENTS` replies without leakage.
   - `tests/unit/voice-w7-provider-wire-20261212/dispatcher.test.ts`: updated `bad-json` assertion to expect 1 `INVALID_TOOL_ARGUMENTS` `function_call_output` without dispatching to `executeToolCall`.

## Verification Matrix (§0.7)

| Finding / 驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| B01-reject 未知名稱不沉默，恰回覆一次固定錯誤 (`UNKNOWN_TOOL`) 且不執行 | `packages/contracts/src/voice-agent-tools.ts` (`parseVoiceProviderToolCall`)、`gemini-live-duplex-session.ts` (`receiveTools`)、`openai-realtime-duplex-session.ts` (`handleServerEvent`) | Base `4630a8978`: `unknown-tool-reply.test.ts` 12 failed / 6 passed (exit 1; 0 replies sent) → 修正後 18 passed (exit 0) | `timeout 120 pnpm vitest run tests/unit/voice-unknown-tool-reply-20261216/unknown-tool-reply.test.ts` → exit 0 (`18 passed`) | Hosted 真實通話驗證由 `VOICE-E2E-LIVE-PROVIDER-001-DEV-4` 執行；本機不連真實 provider。 |
| 已宣告工具但非物件／壞 JSON args 恰回覆一次 `INVALID_TOOL_ARGUMENTS` | 同上 | Base `4630a8978`: 0 replies → 修正後 Gemini & OpenAI 皆回覆 `INVALID_TOOL_ARGUMENTS` | `tests/unit/voice-unknown-tool-reply-20261216/unknown-tool-reply.test.ts`, `tests/unit/voice-agent-tool-schema-parity-20261215/providers.test.ts`, `tests/unit/voice-w7-provider-wire-20261212/dispatcher.test.ts` | 無 |
| 安全邊界：不執行 API、不猜測工具、不外洩名稱／args／key／Zod issue；id 不合法不回覆 | `parseVoiceProviderToolCall`, `gemini-live-duplex-session.ts`, `openai-realtime-duplex-session.ts` | Gemini 僅 wire `functionResponses[0].name` 依協定帶回呼名；`response`、duplex event 與 `createNativeProviderProjection` 零外洩 | `unknown-tool-reply.test.ts`, `providers.test.ts`, `gemini.test.ts` | 無 |
| 既有語意：確認階段作廢、重複 id、取消／打斷／重連、混合呼叫、防迴圈上限 | `gemini-live-duplex-session.ts` (`receive`, `receiveTools`, `MAX_TOOL_CALLS`), `openai-realtime-duplex-session.ts` (`interruptedResponseId`, `correctionAttempted`) | 同 frame 取消、barge-in、reconnect 後舊連線、isolated confirmation 皆不送回覆；Gemini 上限 512、OpenAI 連續未知 1 次後收斂 | `unknown-tool-reply.test.ts` (18/18 passed), `confirmation-providers.test.ts` (24/24 passed), `uv-native-001.test.ts` (45/45 passed), `provider-turn.test.ts` (13/13 passed) | 無 |
| 範圍內單元測試全集與型別／Lint 檢查 | `@drts/contracts`, `@drts/voice-media-worker`, in-scope tests | 修正後全數通過 | `vitest run` 7 檔 176 passed (exit 0); `pnpm --filter @drts/contracts typecheck && lint` (exit 0); `pnpm --filter @drts/voice-media-worker typecheck && lint` (exit 0) | 同儕分支 `VOICE-LOCATION-SELECT-GUIDANCE-20261216` 與 `VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212` 尚未合併至 `dev`，合併前需以最新 `dev` 整合。 |
| 範圍外既有語音測試回歸 | `tests/unit/voice-w7-provider-wire-20261212/observation.test.ts:128,149`（不在 `write_scopes`） | 9 檔中 8 檔 332 tests 全過；僅 `observation.test.ts` 因預期 Gemini `list_bookings` 非物件 args (`[[], "{}", 42, false]`) 回覆 0 筆 `tool_result_sent` 而失敗（實得 4 筆 `tool_result_sent`） | `timeout 120 pnpm vitest run ...` → exit 1 (8 files / 332 tests passed; `observation.test.ts` 1 failed / 9 passed) | **Blocked**: 需授權新增 `tests/unit/voice-w7-provider-wire-20261212/observation.test.ts` 至 `write_scopes` 後更新該測試斷言，方能交付完整綠燈候選。 |
