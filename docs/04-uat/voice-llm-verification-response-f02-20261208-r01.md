# F02 — 開發修正與回歸驗證回覆（R01）

## F02 — 回覆輪次 R01

- 回覆者／原任務 owner：Antigravity（依 `VOICE-LLM-VERIFY-20261208` 稽核結果補齊正式回讀與來源接線；原任務 `VCS-CONFIRM-001`、`VCS-AUDIO-001`、`VCS-COMPOSE-001`）
- 回覆日期與時間（Asia/Taipei）：2026-12-08 17:48
- 原 VCS 任務及 reviewer：`VCS-CONFIRM-001`（PR #3651）、`VCS-AUDIO-001`（PR #3654）、`VCS-COMPOSE-001`（本 PR 候選為 `pending-repository-review`）
- 回覆類型：接受並修正
- 原報告固定連結與具體主張：[F02 — 自然確認缺少回讀完成與音訊來源接線](https://github.com/ajoe734/drts-fleet-platform/blob/ea65b4bdb14c7bda6c4d7f7fc094744087e34304/docs/04-uat/voice-llm-redesign-completion-audit-20261208.md#L81-L90)
- 原查核產品完整 SHA：`f9ce8667831d729ad844510eee87c0a773b56713`
- 本次修正基準／分支：基於 `origin/dev` `3c4499ecff3400b90881e8763e71b91e76576cf0`，分支 `fix/voice-llm-f02-confirmation-readback-20261208`（實際候選完整 SHA 以本 PR 最新提交為準）
- 同意與不同意的範圍：完全同意原報告 F02 判讀（`markProposalReadbackCompleted` 無 caller、`server.ts` 未將 `playConfirmationReadback` 傳入 `attachNativeVoiceCallBridge`，以及正式 native tool executor 未帶非空 `sourceUtteranceRefs`）。

### 正式呼叫鏈與修正

- 入口 → caller → callee → repository／外部邊界：
  1. **回讀完成 arming 鏈**：`NativeVoiceCallRoute.enqueueToolProposal`（`present_confirmation` 成功後 `this.fence.localClear()`，快照 `playbackGeneration`／`playbackSequence` 並綁定 barge-in `AbortController`）→ `createNativeConfirmationReadbackPlayer`（`apps/voice-media-worker/src/server/native-confirmation-wiring.ts`）→ `playAudio`（`createPbxConfirmationReadbackAudioPlayer` 使用 `renderBookingWav` + `wavToMuLawCarrierFrames` + `pbxGateway.sendAudio`，或測試注入之 `nativeConfirmationReadbackAudioPlayer`）→ 僅於完整播完且未被插話／中止後呼叫 `VoiceApiClient.markConfirmationReadbackCompleted` → `POST /callcenter/voice/sessions/:sessionId/confirmations/:confirmationId/readback-completed`（`VoiceBookingController.markConfirmationReadbackCompleted`）→ `VoiceConfirmationService.markProposalReadbackCompleted`（將 `voice.confirmation.state` 由 `readback_playing` 更新為 `awaiting_answer` 並寫入 `armed_after_playback_seq` / `playback_generation`）。
  2. **因果語音來源鏈**：`NativeVoiceCallRoute.handleInboundAudio`（非回音語音起音記錄 `utt_<sessionId>_<seq>`）與 `handleDuplexEvent`（`input_speech_started`／`input_transcript` 記錄 `item:<itemId>`，去重保留最近 8 筆）→ `NativeVoiceCallRoute.enqueueToolProposal` 將 `NativeVoiceToolCallMeta`（`sourceUtteranceRefs`、`playbackGeneration`、`playbackSequence`）傳入 `executeToolCall` → `createNativeToolCallExecutor`（`server.ts`）寫入 `buildTrustedExecutionContext({ sourceUtteranceRefs, providerConnectionGeneration, ... })` → `VoiceApiClient.executeToolCall` → `VoiceBookingController.executeToolCall` → `VoiceConfirmationService.respondToProposalConfirmation`。
- 固定檔與符號：
  - `apps/api/src/modules/voice-booking/voice-booking.controller.ts`：新增 `markConfirmationReadbackCompleted`（驗證 `voiceCapabilityGuard`、`claims.voiceSessionId === sessionId`、`assertVoiceCapabilityScope(claims, "session_execute")`、`playbackSequence >= 0` 與 `playbackGeneration >= 1`）。
  - `apps/voice-media-worker/src/server/voice-api-client.ts`：新增 `VoiceApiClient.markConfirmationReadbackCompleted`。
  - `apps/voice-media-worker/src/server/native-booking-output.ts`：匯出 `wavToMuLawCarrierFrames` 供確認回讀播放共用。
  - `apps/voice-media-worker/src/server/native-voice-route.ts`：匯出 `NativeVoiceToolCallMeta` 與 `NativeConfirmationReadbackMeta`、記錄 `recentCallerUtteranceRefs`、將 barge-in `activeReadbackCancel` 與 `fence.getGeneration()` 傳遞並強制檢查未中斷才回報 `completed: true`（未更動 F03 排程區段 L912–945）。
  - `apps/voice-media-worker/src/server/native-confirmation-wiring.ts`（新增）：抽離 `createNativeToolCallExecutor`、`createNativeConfirmationReadbackPlayer` 與 `createPbxConfirmationReadbackAudioPlayer`。
  - `apps/voice-media-worker/src/server.ts`：將 `executeNativeToolCall` 與 `playNativeConfirmationReadback` 接至 `attachNativeVoiceCallBridge`（未碰觸 PR #3644 修改行）。
- 沿用能力與保留邊界：沿用既有 `VoiceConfirmationService` 的 `readback_playing -> awaiting_answer -> consumed` 狀態機與 `CONFIRMATION_NOT_ARMED`／`CONFIRMATION_SOURCE_AMBIGUOUS` 保護；未將回讀完成假設成直接同意，也未改動 F06 的 `onConfirmed(tx)` 接線（屬 `VCS-COMPOSE-001`）。

### 修前／修後回歸結果

執行正式 `VoiceBookingController`、`VoiceConfirmationService`、`NativeVoiceCallRoute`、`createNativeToolCallExecutor`、`createNativeConfirmationReadbackPlayer` 與 `createPbxConfirmationReadbackAudioPlayer`（以記憶體 SQL tx dispatcher 與 fake duplex/PBX 替身替代 DB 與網路 I/O）：

| Finding 子項／情境                      | 原版本結果（`3c4499ecff`）                                         | 新版本結果（本分支）                                                                                                                                                                | 命令、環境、退出碼                                                                                                                                                                                                | 未驗項與具體限制                                      |
| --------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| 回讀尚未完成前執行確認                  | `failed`（無 caller 可完成 arming，卡在 `CONFIRMATION_NOT_ARMED`） | `passed`（未播完前正確回 `CONFIRMATION_NOT_ARMED`，播完後由 controller → service 轉為 `awaiting_answer`）                                                                           | `pnpm exec vitest run tests/unit/voice-llm-redesign-20261207/f02-confirmation-readback-wiring.test.ts tests/unit/voice-llm-redesign-20261207/voice-llm-redesign.test.ts`（**2 files / 11 tests passed**，exit 0） | 使用記憶體 DB tx dispatcher 與 fake audio/duplex 替身 |
| 播報中發生 caller barge-in 插話         | `not_wired`                                                        | `passed`（`activeReadbackCancel` 中止播放、不呼叫 `markConfirmationReadbackCompleted`、維持 `readback_playing`，後續確認仍回 `CONFIRMATION_NOT_ARMED`）                             | 同上                                                                                                                                                                                                              | 同上                                                  |
| 無前置語音時 `sourceUtteranceRefs` 為空 | `failed`（永遠為空陣列）                                           | `passed`（未說話前傳空陣列並正確拒絕 `CONFIRMATION_SOURCE_AMBIGUOUS`；`handleInboundAudio` + `input_speech_started` 後帶入 `utt_*` 與 `item:*` 並成功轉為 `accepted` / `consumed`） | 同上                                                                                                                                                                                                              | 真麥克風/PSTN 音訊端到端需 D2–D3 實測                 |
| Controller 權限與輸入邊界驗證           | `not_present`                                                      | `passed`（跨 session token 回 403 `VOICE_SESSION_NOT_OWNER`；非法 `playbackSequence`/`playbackGeneration` 回 400 `VOICE_CONFIRMATION_READBACK_INVALID`）                            | 同上                                                                                                                                                                                                              | —                                                     |

- TypeScript / Lint 檢查：
  - `eslint`（7 個修改／新增檔案，`--max-warnings=0`）：0 errors / 0 warnings（exit 0）。
  - `apps/api` 與 `apps/voice-media-worker` `tsc -p tsconfig.json --noEmit`：本 PR 所有修改／新增檔案 **0 錯誤**（僅共用 `node_modules` 缺套件造成既有 `s3-object-store-client.ts`、`driver-completion-json.middleware.ts`、`totp.service.ts`、`remote-smtp-mail.transport.ts` 之 TS2307，待 hosted CI 完整依賴環境確認）。
- 尚未完成項與下游邊界：真 PostgreSQL 之 `markProposalReadbackCompleted` 與 `VCS-COMPOSE-001` 整合（合併 PR #3651 的 `assertValidConfirmationUtteranceEvidence` 及 F06 `onConfirmed(tx)`）、以及真語音 Provider + Asterisk 環境下的 **VA-C02/C04/C05/C07/C11** 仍待 D2–D3 實測。
- 請 ChatGPT 重查的具體問題：請複驗 `VoiceBookingController.markConfirmationReadbackCompleted`、`native-voice-route.ts` 的 `recentCallerUtteranceRefs`／`activeReadbackCancel`、`native-confirmation-wiring.ts` 與 `server.ts` 接線及 `f02-confirmation-readback-wiring.test.ts`，確認 F02 之回讀 arming 與 `sourceUtteranceRefs` 斷鏈是否已於單元回歸層級消除。

### ChatGPT 複驗紀錄（由實際複驗者填，開發者勿代填）

- 複驗日期／查核候選完整 SHA：尚未複驗
- 複驗者、實際閱讀與重跑範圍：尚未複驗
- 判讀：仍待證據
- 理由、支持證據與仍未覆蓋項：尚未複驗
- 如須更正原報告：不適用
- 原 VCS 任務 required_acceptance 的影響：待複驗

---

## F02 / F01 — 回覆輪次 R02 補充修正

- 回覆日期與時間（Asia/Taipei）：2026-12-08 22:50
- 針對 R02 報告具體段落：[`docs/04-uat/voice-llm-redesign-progress-reverification-20261208-r02.md` §3.1 F01/F02](voice-llm-redesign-progress-reverification-20261208-r02.md#31-f01f03正式原生語音入口與自然確認)（strict `/ready` 引用舊 `composition.productionCapable`、標準 `main()` 缺 `renderBookingWav`、以及 player 僅等到 `sendAudio` 完成就標記 arming 而未經 `capturePlaybackFence`／`awaitPlaybackBoundary`）。
- 修正內容：
  1. **實際播放完成邊界（`apps/voice-media-worker/src/server/native-confirmation-wiring.ts`）**：`createPbxConfirmationReadbackAudioPlayer` 於發送 μ-law 音框前呼叫 `pbxGateway.capturePlaybackFence(sessionId)`，全部音框送出後呼叫 `await pbxGateway.awaitPlaybackBoundary(sessionId, fence, signal)` 並檢查 `isRecordingNoticeCurrent(sessionId, fence)`；若 PBX 播放尚未完成、遭插話 flush 或拋錯，回傳 `false` 且不呼叫 `markConfirmationReadbackCompleted`。
  2. **標準啟動確認回讀 renderer（`apps/voice-media-worker/src/server/native-confirmation-wiring.ts`、`apps/voice-media-worker/src/server.ts`）**：新增 `createRuntimeConfirmationWavRenderer(composition.providerFactory, composition.productionCapable)` 並接入 `main()`，當 runtime 具備 production-capable TTS adapter 時可合成確認回讀 WAV；未設定時維持 fail-closed（不製造假音訊）。
  3. **F01 strict `/ready` 一致性（`apps/voice-media-worker/src/server.ts`）**：新增並套用 `computeVoiceRuntimeReadiness(...)`，使 `nativeVoiceRouteDecision.enabled && nativeVoiceDuplexSessionFactory && pbxGateway && voiceApiClient` 成立時不再因舊 ASR/TTS `composition.productionCapable === false` 而令 strict `/ready` 誤報 503。
- 尚未完成與待 COMPOSE／D2–D3 實測項目：實際啟用 OpenAI/Gemini secret、真實 PBX SIP/ARI 音訊回路播放、以及 OpenAI/Gemini caller leg／echo evidence 整合驗收仍待 `VCS-COMPOSE-001` 與 `VCS-INTEGRATION-001`／`VCS-TELEPHONY-001` 收證。
