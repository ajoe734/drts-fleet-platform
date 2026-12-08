# 持續對話式 LLM 語音客服：R02 複驗修正與正式 caller 收斂回覆

- 回覆日期（Asia/Taipei）：2026-12-08
- 對應驗證報告：[`docs/04-uat/voice-llm-redesign-progress-reverification-20261208-r02.md`](voice-llm-redesign-progress-reverification-20261208-r02.md)（`VOICE-LLM-VERIFY-20261208-R02`）
- 對應審查討論串：[PR #3631](https://github.com/ajoe734/drts-fleet-platform/pull/3631#issuecomment-7519168104)、[PR #3675](https://github.com/ajoe734/drts-fleet-platform/pull/3675)
- 本次基準 `dev` 完整 SHA：`fd1c40e9c56d534b9ba2c860fcae99f939cc51b3`
- 沿用既有任務邊界：保留 R02 已給予修復信用之 F01 main hosted access、F03 scheduler、F10 ownership／await persistence、F12 多資源 API 投影；本輪集中修正 R02 指出的正式 caller／transaction／replay／playback／readiness 缺口，不覆寫 ChatGPT R01/R02 報告與 probe 證據。

## 1. 本輪修正涵蓋範圍與 PR 索引

| Finding                                                                                              | 原報告對應   | 處置       | 候選分支／PR                                                  | 關鍵修正檔案                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------- | ------------ | ---------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **F07**（PBX takeover lease/attempt 重綁與測試契約型別）                                             | R02 §3.3     | 接受並修正 | PR #3668 (`fix/voice-llm-f07-pbx-rebind-20261208`)            | `pbx-handoff-worker.ts`, `pbx-gateway.ts`, `voice-api-client.ts`, `f07-pbx-handoff-rebind.test.ts`                                               |
| **F02 / F01**（回讀實際播放邊界、標準啟動 WAV renderer、strict `/ready` 一致性與測試契約）           | R02 §3.1     | 接受並修正 | PR #3669 (`fix/voice-llm-f02-confirmation-readback-20261208`) | `native-confirmation-wiring.ts`, `server.ts`, `native-voice-route.ts`, `voice-booking.controller.ts`, `f02-confirmation-readback-wiring.test.ts` |
| **F04, F05, F06, F08, F09, F10, F11**（domain caller 交易、replay、OTP、政策額度、資格與回撥鎖邊界） | R02 §3.2–3.4 | 接受並修正 | 本分支 `fix/voice-llm-r02-domain-caller-20261208`             | `voice-confirmation.service.ts`, `voice-domain-tool-ports.ts`, `voice-identity-tool-ports.ts`, `r02-domain-caller-fixes.test.ts`                 |

---

## 2. 逐項修正說明與正式呼叫鏈

### 2.1 F01 & F02（PR #3669）

- **播放完成邊界**：`NativeVoiceCallRoute.enqueueToolProposal` → `createNativeConfirmationReadbackPlayer` → `createPbxConfirmationReadbackAudioPlayer`（`apps/voice-media-worker/src/server/native-confirmation-wiring.ts`）：
  1. 送出任何 μ-law 音框前，先呼叫 `pbxGateway.capturePlaybackFence(sessionId)` 擷取播放邊界。
  2. 全數音框送出後，呼叫 `await pbxGateway.awaitPlaybackBoundary(sessionId, fence, signal)` 並驗證 `pbxGateway.isRecordingNoticeCurrent(sessionId, fence)`；若 PBX 播放未完成、遭插話 flush 或拋錯即回 `false`，不呼叫 `markConfirmationReadbackCompleted`。
- **標準啟動確認回讀與 strict `/ready`（`apps/voice-media-worker/src/server.ts`）**：
  - 新增 `createRuntimeConfirmationWavRenderer(composition.providerFactory, composition.productionCapable)` 作為 `renderBookingWav` 未注入時之 runtime TTS renderer（當 `composition.productionCapable === false` 時維持 fail-closed，不製造假音訊）。
  - 新增 `computeVoiceRuntimeReadiness(...)`：當 `nativeVoiceRouteDecision.enabled && nativeVoiceDuplexSessionFactory && pbxGateway && voiceApiClient` 成立時，`voiceRuntimeProductionCapable` 為 `true`，避免 strict `/ready` 因舊 ASR/TTS `composition.productionCapable === false` 誤回 503。

### 2.2 F06 — 確認重播、移除相容 fallback 與鎖邊界

- **正式呼叫鏈**：`VoiceBookingController.executeToolCall` → `VoiceToolGatewayService` → `VoiceDomainToolPorts.handleRespondToConfirmation` → `VoiceConfirmationService.respondToProposalConfirmation` → `VoiceBookingRepository.findOperationReceiptByExecutionRef` / `executeConfirmedProposalEffect` → `VoiceBookingRepository.bindIntentResource` / `appendApplicationEvent`。
- **修正**：
  1. `VoiceConfirmationService.respondToProposalConfirmation` 對已處於 `consumed`/`executed` 且具終態 `recoveredReceipt`（`succeeded` / `failed` / `rejected`）之 proposal 直接回 `{ ok: true, status: "accepted", idempotentReplay: true, recoveredReceipt }`，不執行 `onConfirmed`。
  2. `VoiceDomainToolPorts.handleRespondToConfirmation` 優先檢查 `if (res.idempotentReplay)`，直接格式化回傳既有 `recoveredReceipt`（**0 次 effect 呼叫、0 次重複 `appendApplicationEvent`**）；並**移除「`onConfirmed` 未執行就再呼叫 `executeConfirmedProposalEffect`」的相容 fallback**（若無 `executionResult` 且非 replay，一律拒絕 `OPERATION_PENDING`）。
  3. 支援 `releaseSessionLockBeforeEffect: true`：在確認交易內完成 `voice.confirmation` / `voice.proposal` 消耗、`voice.session` 更新與 `voice.intent = 'pending'` 後即 commit 並釋放 `voice.session FOR UPDATE` 鎖，再執行下游多交易領域效果（消除 F08 巢狀鎖等待 3 秒 timeout），同時保留 `releaseSessionLockBeforeEffect` 未開啟時之原有原子交易相容性。
  4. `handleGetOperationStatus` 優先查詢 `repo.findOperationReceiptByExecutionRef`，避免只讀未更新投影。

### 2.3 F04 — 跨請求 OTP 持久驗證與真實 `PassengerOtpService` 邊界

- **正式呼叫鏈**：`VoiceBookingController.executeToolCall`（每次請求新建 `VoiceDomainToolPorts`）→ `handleBeginIdentityVerification` / `handleCompleteIdentityVerification` → `PassengerOtpService.request` / `verify` + `VoiceBookingRepository.appendApplicationEvent` / `listApplicationEvents` / `createIdentityGrant`。
- **修正**：
  1. 移除只依賴 instance-local `this.challenges` / `this.verifiedContactDestinations` Map 及本地 `randomInt` 假碼的實作。
  2. `handleBeginIdentityVerification` 強制要求 `this.domain?.otp.request` 可用，直接呼叫真實 OTP 邊界送出驗證碼；`contact_ref` 透過 `repo` 對應之已驗證聯絡資料或 `VoiceContactService.getEffectiveContactsDurable` 解析真實號碼，**絕不將 `maskedDestination` 當作電話**。
  3. 驗證 challenge descriptor（不含明文 OTP 碼；DB 事件若具 `VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY` 則以 AES-GCM 加密目標電話）存於 `repo` 事件與 `WeakMap<repo>`，跨請求新建立之 `VoiceDomainToolPorts` 實例可正確完成 `complete_identity_verification` 並呼叫 `PassengerOtpService.verify`。
  4. `createVoiceIdentityToolPort`（`voice-identity-tool-ports.ts`）新增可選 `challengeStore?: VoiceIdentityChallengeStore`，供 COMPOSE 接線時注入跨 worker 持久儲存。

### 2.4 F05 — Canonical 資格與 `reservationWindowStart`

- **修正**：
  1. `create_booking` 於 `timing.mode === "scheduled"` 時驗證預約視窗（5 分鐘後至 30 天內），並將 canonical `reservationWindowStart` 寫入 `requestedAtIso`（不再寫 `null`），使預約列表與排序可直接讀取。
  2. 具 candidate ID 時優先呼叫 `VoiceBookingDraftService.qualify(...)`；否則要求 `drafts.areas.evaluate(...)` 回傳 `serviceable`，**移除無 evaluator 時硬編碼 `"taipei-metro"` + `"serviceable"` 的假 fallback**（缺乏 evaluator 一律 fail closed `CAPABILITY_UNAVAILABLE`）。

### 2.5 F08 — 回撥非巢狀鎖與聯絡人修訂／同意綁定

- **修正**：
  1. 承接 F06 `releaseSessionLockBeforeEffect: true`，`schedule_callback` 呼叫 `handoffService.cancelHandoff` 與 `callbacks.createCallbackDurable` 時已不在 `voice.session FOR UPDATE` 外層交易鎖內。
  2. 提交前透過 `contacts.updateContactRole({ role: "callbackRecipient", phone, consentRef: confirmationId, invalidateConfirmation: false })` 取得最新 `contactRevisionNumber` 並連同 `consentRef` 傳入 `callbacks.createCallbackDurable`；已驗證聯絡電話跨請求自 `repo` 對應儲存／`getEffectiveContactsDurable` 解析。

### 2.6 F09 — 取消 fail-closed 與改單 canonical 欄位驗證

- **修正**：
  1. `cancel_booking` 移除 `getOrderForRead` / `getOrder` 的 `.catch(() => null)`：讀取失敗或無 reader 回傳 `CAPABILITY_UNAVAILABLE`、查無訂單回 `RESOURCE_NOT_ACCESSIBLE`（**0 次 `cancelOwnedOrder` 呼叫**），並嚴格檢查版本、可取消視窗與費用快照。
  2. `change_booking` 若地點具備 `pickupPointOptions`，驗證 `changes.pickup_point_ref` 必屬已驗證選項（否則拒絕 `LOCATION_AMBIGUOUS`）；時間變更寫入 canonical `reservationWindowStart`/`reservationWindowEnd` 與 `bookingQualification.requestedAt`（不寫非 canonical root `requestedAt`），並於地點或時間異動時重跑 `areas.evaluate`；`change_booking` 與 `cancel_booking` 成功後皆呼叫 `bindIntentResource` 與 `upsertCallResourceLink`。

### 2.7 F10 & F11 — 案件 command identity 與退款政策撤除 fail-closed

- **F10**：`create_customer_case`、`append_customer_case`、`submit_refund_review` 呼叫 `ComplaintService.createComplaintCase` / `addComplaintCaseNote` 時皆傳入 `commandIdentity: { scope: "voice_operation", key: `${sid}:${proposal.operationRef}` }`，對齊案件端冪等去重鍵。
- **F11**：`execute_policy_refund` 嚴格以當前 `context.verifiedCallScope?.resourceScope.runtimeMapping?.voiceAutoRefundMaxMinor` 為準（缺值或 `<= 0` 一律視為 `0` 並拒絕 `REFUND_NOT_ELIGIBLE`，**0 次 `executeVoicePolicyRefund` 呼叫**），**移除對 `proposal.payload.policyAutoMaxMinor` 的舊上限 fallback**。

---

## 3. R02 同觸發條件修前／修後對照

| R02 診斷情境                                                        | R02 原觀察結果（`56aa5fa…`）                                     | 本分支修後結果（`r02-domain-caller-fixes.test.ts`）                                                                                                              |
| ------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. `recovered_confirmation_replay`                                  | `createCaseCalls: 2`（預期 `0`），回傳 `new-case-1`/`new-case-2` | `createCaseCalls: 0`，回傳 `case_ref: "already-created-case"`、`idempotent_replay: true`、0 重複 event                                                           |
| 2. `identity_cross_request`                                         | `otpCalls: 0`，第 2 個 instance 回 `IDENTITY_REQUIRED`           | 第 1 instance 呼叫 `otp.request` 1 次；跨 instance 第 2/3 請求呼叫 `otp.verify`（錯碼拒絕、正碼成功）；無 OTP 服務 fail closed；`contact_ref` 僅有 masked 時拒絕 |
| 3. `refund_policy_limit_removed`（`runtimeMapping: {}`、舊 `500`）  | `refundCalls: 1`，回 `ok`                                        | `refundCalls: 0`，拒絕 `REFUND_NOT_ELIGIBLE`                                                                                                                     |
| 4. `cancellation_read_failure`（`getOrderForRead` 拋錯或回 `null`） | `cancelCalls: 1`，回 `ok`                                        | `cancelCalls: 0`，拋錯拒絕 `CAPABILITY_UNAVAILABLE`、`null` 拒絕 `RESOURCE_NOT_ACCESSIBLE`                                                                       |

---

## 4. 誠實邊界與尚未完成事項（不越權宣告）

本輪修正全部於受控單元測試與 typecheck 層級完成驗證；以下項目仍依原分工待後續整合與實測閉合：

1. **`VCS-COMPOSE-001` 與 `VCS-CLEANUP-001`**：
   - 正式 `VoiceBookingController` 仍未將 `voice-identity-tool-ports.ts`、`voice-confirmation-tool-ports.ts`（或各 leaf port factory）與 `createNaturalRecordingConsentRecorder` 統一收斂並移除舊組裝路徑（`server.ts` 舊 `VoiceSessionComposer` attach 路徑與 53 項 inventory 處置報告）。
2. **外部設定與真環境啟用（`VCS-INTEGRATION-001` / `VCS-TELEPHONY-001` / `VCS-DBQA-001`）**：
   - shared dev 部署目前 `native_route_enabled="false"`（缺 OpenAI/Gemini/Internal secrets）、未於本 VM 啟動 PostgreSQL／PBX／瀏覽器（遵守 VM 限制），尚需於同一凍結候選 **F** 執行真 DB 交易與真 Asterisk/SIP 雙向音訊＋人工承接驗收。
3. **真人語料與場域定位（`VCS-LANGGEOQA-001` / `VCS-JOURNEYQA-001` / `VCS-RELEASE-001`）**：
   - 真人國語／台語／混語音訊 holdout corpus（130 段）與 Google Geo verified metadata／場域可上車點資料接入，以及同一凍結候選 **F** 的完整 86 案 W7 驗收包與上線切換演練。
