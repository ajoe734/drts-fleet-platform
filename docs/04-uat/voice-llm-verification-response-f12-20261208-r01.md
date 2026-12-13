# 連續 LLM 語音客服 F12 回覆與驗證紀錄（R01）

## F12 — 回覆輪次 R01

- 回覆者／原任務 owner：Antigravity（針對 `F12` API reader／writer 多資源投影與回寫路徑補齊；不更動 `PR #3645` 負責之 `apps/ops-console-web` UI）
- 回覆日期與時間（Asia/Taipei）：2026-12-08 16:15（Asia/Taipei）
- 原 VCS 任務及 reviewer：`VCS-UI-001`、`VCS-STATE-001`、`VCS-COMPOSE-001`（原 reviewer 依 `ai-status.json`；本 PR 為 `Reviewer: pending-repository-review`）
- 回覆類型：接受並修正（API reader／writer 與契約範圍；UI 已另由 `PR #3645` 處理）
- 原報告固定連結與具體主張：[`voice-llm-redesign-completion-audit-20261208.md`](voice-llm-redesign-completion-audit-20261208.md) 第 3 節 F12：「多單 UI 的 API reader／writer 未收斂」——包含 `CallcenterAssistDraft` 與 `CallcenterAssistService.getDraft` 僅有單筆 `submittedOrderId`、未投影多筆 `linkedOrderIds` / `submittedOrderIds` / `linkedCaseNos` / `submittedCaseIds` / `authoritativeReceipts` / `conversationMode` / `handoffMediaAcked`，且 `CallcenterService.getCallSessionForRead` / `listCallSessionsForRead` / `linkOrderToExistingSession` / `linkCaseToCallSession` 未保留同一通話的多資源清單，及不得將 queue `connected` 狀態偽裝成 `handoffMediaAcked: true`。
- 原查核產品完整 SHA：`f9ce8667831d729ad844510eee87c0a773b56713`（基準合併點 `9f9cb58fa5d2122646c44e921b930262a1697c0c`）
- 本次修正或反證候選完整 SHA／分支／PR：分支 `fix/voice-llm-f12-callcenter-multi-resource-20261208`（提交與 PR 編號於推送後補附於 PR #3631 討論）
- 必要時的部署來源 SHA／revision／provider profile／資料版本：尚未部署；本輪為 API 類別與單元回歸驗證（受控 PostgreSQL runtime DB 尚未於本機掛載）。
- 同意與不同意的範圍：
  - 同意 F12 所指之 API reader／writer 單筆限制與 `mediaAckAt` 判別規則，並已完成 API 與 `@drts/contracts` 修正。
  - `apps/ops-console-web` 前端畫面屬於開放中 `PR #3645` 寫入範圍，本 PR 刻意不觸碰以維持零衝突；`CallSessionRecord.linkedOrderId` 維持第一筆主單、`linkedCaseNo` 維持最新一筆案件以完全相容既有單筆讀取/重試測試契約，多筆清單則透過 `linkedOrderIds`、`linkedCaseNos` 與 `voiceTaskReceipts` 完整投影。

### 正式呼叫鏈與修正／反證

- 入口 → caller → callee → repository／外部邊界：
  1. `GET /api/callcenter/sessions/:callId/assist` → `CallcenterAssistService.getDraft(callId)` → `loadVoiceCallResources(VoiceBookingRepository, callId)`（讀取 `voice.session`、`voice.call_resource_link`、`voice.intent`、`findOperationReceiptByExecutionRef`）與 `VoiceHandoffQueueService.getHandoffItem` / `findActiveForSession`（嚴格依 `mediaAckAt` 判定 `handoffMediaAcked`）。
  2. `GET /api/callcenter/sessions/:callId` / `GET /api/callcenter/sessions` → `CallcenterService.getCallSessionForRead` / `listCallSessionsForRead` → `enrichCallSessionWithVoiceResources(session)` → `loadVoiceCallResources`。
  3. `POST /api/callcenter/sessions/:callId/link-order` / `linkOrderToExistingSession` / `linkOrderToCallSession` / `linkCaseToCallSession` → `assertLinkOrderVoiceFence` + `applyOrderLinkToSession` / `applyCaseLinkToSession`：當 `allowAdditionalOrder: true` 或 `call_resource_link` / multi-intent 已綁定同通多單時，保留 `linkedOrderId` 並累加 `linkedOrderIds`；未帶 `allowAdditionalOrder` 的未授權異單仍以 `VOICE_ORDER_ALREADY_LINKED` 拒絕；`applyCaseLinkToSession` 累加保留 `linkedCaseNos`。
- 固定 SHA 的檔案、symbol、契約或 migration：
  - [`packages/contracts/src/index.ts`](../../packages/contracts/src/index.ts)（`LinkCallOrderCommand.allowAdditionalOrder`）
  - [`apps/api/src/modules/callcenter/voice-call-resources.ts`](../../apps/api/src/modules/callcenter/voice-call-resources.ts)（`loadVoiceCallResources`, `mapVoiceConversationModeToAssist`, `mergeUniqueStrings`）
  - [`apps/api/src/modules/callcenter-assist/assist-fields.ts`](../../apps/api/src/modules/callcenter-assist/assist-fields.ts)（`CallcenterAssistDraft` 多資源、狀態與收據欄位）
  - [`apps/api/src/modules/callcenter-assist/callcenter-assist.module.ts`](../../apps/api/src/modules/callcenter-assist/callcenter-assist.module.ts)（註冊 `VoiceBookingRepository`）
  - [`apps/api/src/modules/callcenter-assist/callcenter-assist.service.ts`](../../apps/api/src/modules/callcenter-assist/callcenter-assist.service.ts)（`CallcenterAssistService.getDraft`）
  - [`apps/api/src/modules/callcenter/callcenter.service.ts`](../../apps/api/src/modules/callcenter/callcenter.service.ts)（`getCallSessionForRead`, `listCallSessionsForRead`, `linkOrderToExistingSession`, `assertLinkOrderVoiceFence`, `applyOrderLinkToSession`, `linkOrderToCallSession`, `applyCaseLinkToSession`, `enrichCallSessionWithVoiceResources`）
  - [`tests/unit/voice-llm-redesign-20261207/f12-callcenter-multi-resource.test.ts`](../../tests/unit/voice-llm-redesign-20261207/f12-callcenter-multi-resource.test.ts)
- 根因與修正，或原判讀不成立的證據：
  - 原 `CallcenterAssistDraft` 僅定義 `submittedOrderId: string | null`，`getDraft` 未讀取 `voice.session`、`voice.call_resource_link`、`voice.intent` 與 `mediaAckAt`。
  - 原 `CallcenterService.getCallSessionForRead` / `listCallSessionsForRead` 未聚合 voice 多單／多案件／receipt 清單；原 `applyOrderLinkToSession` 無多單許可參數即以單值拒絕或覆寫；`applyCaseLinkToSession` 直接覆寫 `linkedCaseNo`。
- 沿用能力、移除路徑與受影響 consumers：
  - 沿用 `VoiceBookingRepository.findSessionByCallId`、`listCallResourceLinks`、`listSessionIntents`、`findOperationReceiptByExecutionRef` 與 `VoiceHandoffQueueService.getHandoffItem` / `findActiveForSession`。
  - 保留既有單筆 `VOICE_ORDER_ALREADY_LINKED` 防護與 `linkedCaseNo` 最新值語意，確保所有既有 callcenter／durable-ack／durable-link 回歸測試無破壞。

### 修前／修後或反證結果

| Finding 子項／VA 案例 | 原版本結果 | 新版本／反證結果 | 命令、環境、退出碼、run/job/artifact | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| F12-read：`getDraft`、`getCallSessionForRead`、`listCallSessionsForRead` 投影多筆訂單／案件、receipts、`conversationMode` 及嚴格 `mediaAckAt` | failed（原查核靜態指出單筆模型與缺少投影） | passed（2/2 tests passed；`CallcenterAssistService`、`CallcenterService`、`VoiceHandoffQueueService` 真實類別執行，僅 `VoiceBookingRepository` DB 邊界為替身） | `pnpm vitest run tests/unit/voice-llm-redesign-20261207/f12-callcenter-multi-resource.test.ts`（97/97 tests, 5/5 files exit 0） | 真實 PostgreSQL query SQL 與 `ops-console-web` UI 合併後端對端尚待各自回歸／CI |
| F12-write：`linkOrderToExistingSession`／`linkCaseToCallSession` 多筆累加與既有 `VOICE_ORDER_ALREADY_LINKED` 防護 | failed（無多單累加且案件覆寫） | passed（合法多單與 `allowAdditionalOrder` 累加保留，未授權異單維持拒絕，多案件保留 `linkedCaseNos`） | 同上，併測 `tests/unit/callcenter.test.ts`、`assist-service.test.ts`、`durable-link.test.ts`、`durable-ack.test.ts`（97/97 passed） | 真實 PostgreSQL row lock 併發留待 `integration` / DB test 環境 |

- 使用替身的邊界與未替換的受測邏輯：僅在無資料庫單元測試替換 `VoiceBookingRepository` 資料存取邊界；`CallcenterAssistService`、`CallcenterAssistRepository`、`VoiceHandoffQueueService`、`CallcenterService` 與 `AuditNotificationService` 均以正式類別執行。
- 重放、競態、拒絕情境及原有已修項回歸：
  - 合法多筆成功：已測 2 筆 voice 訂單 + 2 筆案件讀取、`ORD-2` resource-link 授權寫入、`ORD-3` `allowAdditionalOrder: true` 寫入、2 筆案件累加。
  - 必要拒絕：未授權 `ORD-ROGUE` 仍拋 `VOICE_ORDER_ALREADY_LINKED`；`connected` 但 `mediaAckAt = null` 時 `handoffMediaAcked === false`。
  - 原有已修項回歸：`callcenter.test.ts`（9 tests）、`assist-service.test.ts`（27 tests）、`durable-link.test.ts`（21 tests）、`durable-ack.test.ts`（38 tests）全部通過。
- 證據內容 hash／受控存取位置（如適用）：未額外寫入受控 PII 證據，全部為去識別化合成測試 ID。
- 尚未完成項、原因與下一個可驗證動作：待本 PR CI 通過並與 `PR #3645`（ops-console-web UI）合流後，進行完整端對端人工接手與多任務工作台驗證。
- 請 ChatGPT 重查的具體問題：請針對 `CallcenterAssistService.getDraft` 與 `CallcenterService` 多資源讀取／寫入之正式程式碼與單元回歸結果複驗 F12 API 範圍是否消除，UI 層請併看 `PR #3645`。

### ChatGPT 複驗紀錄（由實際複驗者填，開發者勿代填）

- 複驗日期／查核候選完整 SHA：尚未複驗
- 複驗者、實際閱讀與重跑範圍：
- 判讀：維持原 finding／部分消除／已消除／原判斷需修訂／仍待證據
- 理由、支持證據與仍未覆蓋項：
- 如須更正原報告：原句、更正內容及證據：
- 原 VCS 任務 required_acceptance 的影響：
