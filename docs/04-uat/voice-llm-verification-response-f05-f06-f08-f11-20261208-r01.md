# F05、F06、F08、F09、F10、F11 — 開發修正與回歸驗證回覆（R01）

- 總說明：本文件對應 [PR #3631（`VOICE-LLM-VERIFY-20261208`）](https://github.com/ajoe734/drts-fleet-platform/pull/3631)，涵蓋主報告中無寫入衝突的 API domain／repository／qualification／complaint／refund 缺口。
- 回覆者／處理人：Antigravity（依 `VOICE-LLM-VERIFY-20261208` 稽核結果修正；對應任務 `VCS-ORDERCORE-001`、`VCS-BOOK-001`、`VCS-STATE-001`、`VCS-CALLBACK-001`、`VCS-CHANGE-001`、`VCS-CASE-001`、`VCS-REFUND-001`）
- 回覆日期與時間（Asia/Taipei）：2026-12-08 15:35
- 原查核產品完整 SHA：`f9ce8667831d729ad844510eee87c0a773b56713`
- 本次修正基準／分支：基於 `origin/dev` `e59ec5ba000262cf9b3fff4980ee279cb93c8064`，分支 `fix/voice-llm-f05-f06-f08-f11-20261208`（實際候選完整 SHA 以本 PR 最新提交為準）
- 測試與編譯統一紀錄：
  - `pnpm vitest run tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts tests/unit/voice-llm-redesign-20261207/voice-llm-redesign.test.ts tests/unit/voice-customer-service/state.test.ts` → **3 files / 21 tests 通過**（Node v22.23.2，Vitest v4.1.4，exit 0）。
  - `pnpm --filter @drts/api typecheck`（`tsc -p tsconfig.json --noEmit`）→ **本 PR 修改的 4 個檔案皆為 0 錯誤**；因本機共用的 `node_modules` 缺少既有套件宣告，出現 4 筆無關的既有環境錯誤（`driver-completion-json.middleware.ts` `express`、`totp.service.ts` `otplib`、`remote-smtp-mail.transport.ts` `nodemailer`），完整專案編譯與真 PostgreSQL CI 由 GitHub PR checks 覆核。

---

## F05 — 回覆輪次 R01

- 原 VCS 任務及 reviewer：`VCS-ORDERCORE-001`、`VCS-BOOK-001`（`pending-repository-review`）
- 回覆類型：接受並修正
- 原報告固定連結與具體主張：[F05 — 新建單資料不符合實際 domain validator，預約也仍被拒絕](https://github.com/ajoe734/drts-fleet-platform/blob/ea65b4bdb14c7bda6c4d7f7fc094744087e34304/docs/04-uat/voice-llm-redesign-completion-audit-20261208.md#L117-L126)
- 同意與不同意的範圍：完全同意；不移除 `applyVoiceBookingQualification` 產品資格檢查，改為補齊正式建單欄位並合法支援 `ordinary_taxi` 即時與預約兩種模式。

### 正式呼叫鏈與修正

- 入口 → caller → callee → 外部邊界：
  `respond_to_confirmation` → `VoiceDomainToolPorts.executeConfirmedProposalEffect`（`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts` `create_booking`）→ `OwnedMobilityService.createVoiceOrder` → `applyVoiceBookingQualification`（`apps/api/src/modules/owned-mobility/voice-booking-qualification.ts`）→ `assertAutonomousServiceArea`
- 根因與修正：
  1. `voice-domain-tool-ports.ts` 移除缺電話時的假 fallback `"+886900000000"`，未取得 `assertedCallerPhone` 時回傳 `IDENTITY_REQUIRED`。
  2. 補齊 `OwnedOrderRecord` 必要欄位（`orderDomain: "owned"`、`orderSource: "phone"`、`serviceBucket: "standard_taxi"`、`dispatchSemantics: "realtime" | "reservation"`、`runtimeProfileCode: "ordinary_taxi"`、`serviceProductCode: "taxi_realtime" | "taxi_reservation"`、`timingMode`、`pickup`、`dropoff`、`passenger`、`luggageCount`），並將原無效 `serviceArea` 佔位物件改為優先呼叫 `VoiceBookingDraftService.areas.evaluate(...)`（無注入時依有限經緯度組出符合 `ServiceAreaEvaluationResult` 契約的結構）。
  3. `voice-booking-qualification.ts` 之 `applyVoiceBookingQualification` 改為分別驗證即時（`realtime` + `taxi_realtime` + `on_demand`）與預約（`reservation` + `taxi_reservation` + `scheduled`）兩種合法組合，同時保留跨產品／跨模式轉換的 `VOICE_PRODUCT_HANDOFF_REQUIRED` 拒絕邏輯。

### 修前／修後回歸結果

| 子項 | 原版本結果 | 本分支結果 | 證據 | 未驗項 |
| --- | --- | --- | --- | --- |
| 即時單通過真實 `applyVoiceBookingQualification` | `failed`（缺欄位＋假 `serviceArea` 遭拒絕） | `passed` | `f05-f06-f08-f11-fixes.test.ts`（exit 0） | 真 PG `insertVoiceOrder` 與派遣 outbox 需由 `VCS-DBQA-001`／hosted CI 驗證 |
| 預約單（`scheduled`/`taxi_reservation`）通過驗證 | `failed`（被 `dispatchSemantics !== "realtime"` 拒絕） | `passed` | 同上 | 同上 |
| 缺來電號碼拒絕建單（無 `+886900000000` fallback） | `failed` | `passed`（`IDENTITY_REQUIRED`） | 同上 | — |
| 跨產品／予約轉即時仍被拒絕 | `passed` | `passed`（拋出 `ApiRequestError`） | 同上 | — |

### ChatGPT 複驗紀錄（由實際複驗者填，開發者勿代填）

- 複驗日期／查核候選完整 SHA：尚未複驗
- 複驗者、實際閱讀與重跑範圍：尚未複驗
- 判讀：仍待證據
- 理由、支持證據與仍未覆蓋項：尚未複驗

---

## F06 — 回覆輪次 R01

- 原 VCS 任務及 reviewer：`VCS-CONFIRM-001`、`VCS-STATE-001`、`VCS-ORDERCORE-001`（`pending-repository-review`）
- 回覆類型：接受並修正
- 原報告固定連結與具體主張：[F06 — 確認先消耗、業務後執行，收據恢復與 DB 狀態不一致](https://github.com/ajoe734/drts-fleet-platform/blob/ea65b4bdb14c7bda6c4d7f7fc094744087e34304/docs/04-uat/voice-llm-redesign-completion-audit-20261208.md#L127-L138)
- 同意與不同意的範圍：完全同意。另註記 PR #3640（`VCS-STATE-001`）雖已補充 `VoiceStatePersistencePort` 與 `proposal_ref` 衝突 readback，但未處理 `updateProposalStatus` 的 CHECK 約束與 `execution_ref` 跨請求去重，本分支接續補齊。

### 正式呼叫鏈與修正

- 入口 → caller → callee → 資料庫邊界：
  `prepare_*` / `respond_to_confirmation` → `VoiceDomainToolPorts` → `VoiceConfirmationService.respondToProposalConfirmation({ ..., onConfirmed })` → `VoiceBookingRepository.updateProposalStatus` / `createOrGetTaskIntent` / `createProposal`
- 根因與修正：
  1. `voice-booking.repository.ts`：`updateProposalStatus` 於 `isEnabled()` 判斷前先驗證 `status` 必須屬於 `V0147` `CHECK` 集合（`prepared`、`presenting`、`awaiting_confirmation`、`confirmed`、`invalidated`、`expired`、`consumed`），非法值立即拋出 `INVALID_PROPOSAL_STATUS`。
  2. `voice-domain-tool-ports.ts`：`handleRespondToConfirmation` 移除非法的 `repo.updateProposalStatus(..., "executed")` 與 `"failed"` 寫入，改將 `executeConfirmedProposalEffect` 傳入 `respondToProposalConfirmation` 的 `onConfirmed` callback 內執行（若遇舊單測 mock 未呼叫 `onConfirmed` 則安全 fallback 執行一次），失敗改記錄 `intent.status = "failed"` 與 `${effect}_failed` event。
  3. `voice-domain-tool-ports.ts`：新增 `deterministicRef`，讓 6 個 `prepare_*` 工具在收到相同 `(voiceSessionId, toolName, executionRef)` 時產生穩定 `operationRef`／`proposalRef`／`taskRef`，配合 `createOrGetTaskIntent` 與 `createProposal` 達成跨 HTTP request 冪等。

### 修前／修後回歸結果

| 子項 | 原版本結果 | 本分支結果 | 證據 | 未驗項 |
| --- | --- | --- | --- | --- |
| `VoiceBookingRepository.updateProposalStatus` 拒絕 `"executed"`／`"failed"` | `failed`（直接送 SQL 觸發 V0147 CHECK 失敗） | `passed`（拋出 `INVALID_PROPOSAL_STATUS`，接受 `"consumed"`） | `f05-f06-f08-f11-fixes.test.ts` | 真 PG crash-barrier 測試需由 `VCS-DBQA-001` 覆核 |
| `respond_to_confirmation` 使用 `onConfirmed` 且維持 `"consumed"` | `failed` | `passed` | 同上 | 仍需搭配真實 `VoiceConfirmationService` + PG `withTransaction` 實測 |
| 同 `executionRef` 跨請求重放不重複建 intent/proposal | `failed`（每次 `randomUUID()`） | `passed`（複用同 `operationRef`／`proposalRef`） | 同上 | — |

### ChatGPT 複驗紀錄（由實際複驗者填，開發者勿代填）

- 複驗日期／查核候選完整 SHA：尚未複驗
- 複驗者、實際閱讀與重跑範圍：尚未複驗
- 判讀：仍待證據
- 理由、支持證據與仍未覆蓋項：尚未複驗

---

## F08 — 回覆輪次 R01

- 原 VCS 任務及 reviewer：`VCS-CALLBACK-001`、`VCS-AUTH-001`、`VCS-HANDOFF-001`（`pending-repository-review`）
- 回覆類型：接受並修正（部分環境待真 DB 實測）
- 原報告固定連結與具體主張：[F08 — 回撥接到記憶體方法，時段和取代排隊未完成](https://github.com/ajoe734/drts-fleet-platform/blob/ea65b4bdb14c7bda6c4d7f7fc094744087e34304/docs/04-uat/voice-llm-redesign-completion-audit-20261208.md#L149-L158)
- 同意與不同意的範圍：同意。指定號碼的跨請求持久聯絡解析仍依賴 `VCS-AUTH-001`（PR #3648）與 `VCS-COMPOSE-001` controller 接線。

### 正式呼叫鏈與修正

- 入口 → caller → callee → 外部邊界：
  `respond_to_confirmation` → `VoiceDomainToolPorts.executeConfirmedProposalEffect`（`schedule_callback`）→ `VoiceHandoffService.cancelHandoff` → `VoiceCallbackService.createCallbackDurable` / `createCallback`
- 根因與修正（`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`）：
  1. 先檢查 `this.domain?.callbacks` 與 `dialablePhone` 可用，**之後**才執行 `handoffService.cancelHandoff`，避免缺回撥服務或電話時先誤刪專員排隊。
  2. 新增 `parseCallbackWindowSchedule` 解析 ISO 時段／時間窗（`start..end` 或單一 ISO 時間）為 `scheduledAt`／`dueAt`，不偽造假時間戳；原文字描述保留於 `reason`。
  3. 偵測到 `createCallbackDurable` 且具 DB 支援（或無記憶體 `createCallback`）時優先呼叫 `createCallbackDurable` 寫入持久任務與同意書雜湊快照。

### 修前／修後回歸結果

| 子項 | 原版本結果 | 本分支結果 | 證據 | 未驗項 |
| --- | --- | --- | --- | --- |
| 缺 callback service／電話時不取消既有 handoff | `failed`（先呼叫 `cancelHandoff`） | `passed`（未呼叫 `cancelHandoff`） | `f05-f06-f08-f11-fixes.test.ts` | 真 PG 斷線重啟與併發取代競態待 `VCS-DBQA-001`／`VCS-INTEGRATION-001` |
| 持久 `createCallbackDurable` 與 `callback_window` 時段傳遞 | `failed`（呼叫記憶體 `createCallback` 且無 `scheduledAt`） | `passed` | 同上 | 真 DB 與 `VCS-AUTH-001` controller 跨請求電話解析待 `VCS-COMPOSE-001` |

### ChatGPT 複驗紀錄（由實際複驗者填，開發者勿代填）

- 複驗日期／查核候選完整 SHA：尚未複驗
- 複驗者、實際閱讀與重跑範圍：尚未複驗
- 判讀：仍待證據
- 理由、支持證據與仍未覆蓋項：尚未複驗

---

## F09 — 回覆輪次 R01

- 原 VCS 任務及 reviewer：`VCS-CHANGE-001`、`VCS-ORDERCORE-001`（`pending-repository-review`）
- 回覆類型：接受並修正
- 原報告固定連結與具體主張：[F09 — 改單有欄位未寫入；取消缺少已確認費用與版本的重驗](https://github.com/ajoe734/drts-fleet-platform/blob/ea65b4bdb14c7bda6c4d7f7fc094744087e34304/docs/04-uat/voice-llm-redesign-completion-audit-20261208.md#L159-L168)

### 正式呼叫鏈與修正

- `change_booking`（`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`）：將 `luggage_count`、`luggage_size`、`required_capabilities` 寫入 `bookingRequirements`／`luggageCount`，並寫入 `pickup_point_ref` 與 `timing` 模式切換欄位（`timingMode`／`dispatchSemantics`／`serviceProductCode`）。
- `prepare_booking_cancellation` + `cancel_booking`（同檔）：區分明確 `cancellationFeeMinor === 0`（`fee_known: true`）與未取得費用欄位（`fee_known: false`、`fee_minor: null`、`amountBasis: "estimate"`，不再宣稱免收手續費）；提交取消前重讀訂單並檢查 `aggregateVersion`、`cancelable`、`feeKnown`、`feeMinor` 是否於預覽後變動，若變動則以 `ORDER_VERSION_CHANGED` 拒絕。

### 修前／修後回歸結果

| 子項 | 原版本結果 | 本分支結果 | 證據 | 未驗項 |
| --- | --- | --- | --- | --- |
| `change_booking` 寫入行李／輪椅／`pickup_point_ref` | `failed`（忽略欄位） | `passed` | `f05-f06-f08-f11-fixes.test.ts` | 真 PG 更新與派遣條件重算待 `VCS-JOURNEYQA-001` |
| 未知取消費用預覽不宣稱免費 | `failed`（預設為 0 並宣稱免收手續費） | `passed`（`fee_known: false`, `fee_minor: null`） | 同上 | — |
| 預覽後訂單版本／取消費用變動於提交時拒絕 | `failed` | `passed`（`ORDER_VERSION_CHANGED`） | 同上 | — |

### ChatGPT 複驗紀錄（由實際複驗者填，開發者勿代填）

- 複驗日期／查核候選完整 SHA：尚未複驗
- 複驗者、實際閱讀與重跑範圍：尚未複驗
- 判讀：仍待證據
- 理由、支持證據與仍未覆蓋項：尚未複驗

---

## F10 — 回覆輪次 R01

- 原 VCS 任務及 reviewer：`VCS-CASE-001`、`VCS-AUTH-001`（`pending-repository-review`）
- 回覆類型：接受並修正
- 原報告固定連結與具體主張：[F10 — 案件 append 缺少 case ownership，成功也可能早於持久提交](https://github.com/ajoe734/drts-fleet-platform/blob/ea65b4bdb14c7bda6c4d7f7fc094744087e34304/docs/04-uat/voice-llm-redesign-completion-audit-20261208.md#L169-L178)

### 正式呼叫鏈與修正

- `handlePrepareCustomerCase`（`mode === "append"`）與 `executeConfirmedProposalEffect`（`create_customer_case` / `append_customer_case` / `submit_refund_review`）：
  1. 新增 `isCaseAuthorizedForSession`，在 prepare 與 commit 兩階段都驗證目標 `case_ref` 是否屬於本通 `call_resource_link`、`case_access` grant 或所關聯訂單在 `authorizedOrderIds` 內，未授權者以 `RESOURCE_NOT_ACCESSIBLE` 拒絕。
  2. 呼叫 `ComplaintService.addComplaintCaseNote`／`createComplaintCase` 時傳入 `{ captureAudit: true }` 並透過 `unwrapComplaintCaseResult` 解包，確保在 `ComplaintService.finishOrdinaryComplaintAction` 等待 `persistence` 承諾完成後才標記為 `succeeded`。

### 修前／修後回歸結果

| 子項 | 原版本結果 | 本分支結果 | 證據 | 未驗項 |
| --- | --- | --- | --- | --- |
| 他人 `case_ref` append 拒絕 | `failed`（未驗證 `case_ref` 歸屬） | `passed`（prepare 與 commit 皆拒絕） | `f05-f06-f08-f11-fixes.test.ts` | 真 DB `ComplaintRepository` 寫入延遲／故障注入待 `VCS-DBQA-001` |
| 合法補件傳入 `captureAudit: true` 並可由 timeline 讀回 | `failed`（非同步背景寫入即回成功） | `passed` | 同上 | — |

### ChatGPT 複驗紀錄（由實際複驗者填，開發者勿代填）

- 複驗日期／查核候選完整 SHA：尚未複驗
- 複驗者、實際閱讀與重跑範圍：尚未複驗
- 判讀：仍待證據
- 理由、支持證據與仍未覆蓋項：尚未複驗

---

## F11 — 回覆輪次 R01

- 原 VCS 任務及 reviewer：`VCS-REFUND-001`、`VCS-AUTH-001`、`VCS-CASE-001`（`pending-repository-review`）
- 回覆類型：接受並修正
- 原報告固定連結與具體主張：[F11 — 退款重用了真 PSP，但 grant／policy 沒有在提交時重驗](https://github.com/ajoe734/drts-fleet-platform/blob/ea65b4bdb14c7bda6c4d7f7fc094744087e34304/docs/04-uat/voice-llm-redesign-completion-audit-20261208.md#L179-L186)

### 正式呼叫鏈與修正

- `handlePrepareRefund` 與 `executeConfirmedProposalEffect`（`execute_policy_refund`）＋ `PaymentRefundService.executeVoicePolicyRefund`（`apps/api/src/modules/passenger-app/payment/payment-refund.service.ts`）：
  1. `handlePrepareRefund` 移除 `call-bound:<session>` 假造 grant fallback，無有效且涵蓋目標訂單的 `refund_access` grant 即以 `IDENTITY_REQUIRED` 拒絕。
  2. `execute_policy_refund` 提交時重新查詢 `repo.listActiveIdentityGrants(sid, "refund_access")`，驗證 grant 尚未撤銷、未過期且 `allowedResourceRefs` 包含目標 `bookingRef`，並重新讀取 `verifiedCallScope.resourceScope.runtimeMapping.voiceAutoRefundMaxMinor` 檢查金額上限。
  3. `PaymentRefundService.executeVoicePolicyRefund` 在驗證層明確拒絕任何 `call-bound:` 前綴之合成 grant 字串。

### 修前／修後回歸結果

| 子項 | 原版本結果 | 本分支結果 | 證據 | 未驗項 |
| --- | --- | --- | --- | --- |
| 無 `refund_access` grant 時拒絕 `prepare_refund` | `failed`（自動造 `call-bound:`） | `passed`（`IDENTITY_REQUIRED`） | `f05-f06-f08-f11-fixes.test.ts` | 真 PSP + PG refund journal／unknown recovery 仍待 `VCS-INTEGRATION-001`／`VCS-JOURNEYQA-001` |
| 預覽後撤銷 grant 於提交時拒絕 | `failed` | `passed`（`IDENTITY_REQUIRED`） | 同上 | — |
| 正式 `PaymentRefundService` 拒絕合成 `call-bound:` grant | `failed` | `passed`（`REFUND_NOT_ELIGIBLE`） | 同上 | — |

### ChatGPT 複驗紀錄（由實際複驗者填，開發者勿代填）

- 複驗日期／查核候選完整 SHA：尚未複驗
- 複驗者、實際閱讀與重跑範圍：尚未複驗
- 判讀：仍待證據
- 理由、支持證據與仍未覆蓋項：尚未複驗
