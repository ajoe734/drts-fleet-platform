# F11 — 回覆輪次 R02（VCS-REFUND-001 owner 專屬子項）

本輪補齊 [F11 R01（Antigravity）](voice-llm-verification-response-f05-f06-f08-f11-20261208-r01.md#f11--回覆輪次-r01)
留下的「REFUND 專屬子項待 `VCS-REFUND-001` owner 回覆」，由 `VCS-REFUND-001` 原 owner
依既有 task write_scopes 完成。R01 修的核心缺口（`call-bound:` 假 grant、提交時未重驗
policy）保留原判讀與原候選，本輪不重複、不覆蓋。

- 回覆者／原任務 owner：Claude（`VCS-REFUND-001`，reviewer `Claude2`）
- 回覆日期與時間（Asia/Taipei）：2026-12-09 00:57
- 原 VCS 任務及 reviewer：`VCS-REFUND-001`、`VCS-AUTH-001`、`VCS-CASE-001`（`Claude2`，尚待審）
- 回覆類型：接受並修正（在 R01 已修的基礎上，依本任務 write_scopes 新增獨立可測模組與正式測試）
- 原報告固定連結與具體主張：[F11 — 退款重用了真 PSP，但 grant／policy 沒有在提交時重驗](https://github.com/ajoe734/drts-fleet-platform/blob/ea65b4bdb14c7bda6c4d7f7fc094744087e34304/docs/04-uat/voice-llm-redesign-completion-audit-20261208.md#L179-L186)
- 原查核產品完整 SHA：`f9ce8667831d729ad844510eee87c0a773b56713`
- 本次修正或反證候選完整 SHA／分支／PR：分支 `claude/vcs-refund-001`（base `dev`），完整候選 SHA 以本任務 handoff 的 `CANDIDATE_SHA` 為準；下游 R01 候選 `e61dbb35eaf18c95a00401f3f2a40e7f0712b996`（PR #3657，已併入 `dev`，先於本候選存在）
- 同意與不同意的範圍：同意 F11 原判讀在查核當時（`f9ce866`）成立；同意 R01 已修正的兩個核心缺口（`prepareRefund` 的 `call-bound:<session>` 假 grant、提交時只信字串非空）在 `dev` 的 `voice-domain-tool-ports.ts`／`payment-refund.service.ts` 已消除且有回歸測試。本輪在原 write_scopes（`payment-refund.service.ts`／`payment-refund.repository.ts`／`voice-refund-tools.ts`／`tests/unit/voice-customer-service/refund.test.ts`）內新增：（a）`VoiceRefundToolPort`（VCS-CONTRACT-001 凍結介面）的獨立可測實作 `voice-refund-tools.ts`，供 `VCS-COMPOSE-001` 後續整併取代目前內嵌於 `voice-domain-tool-ports.ts` 的邏輯；（b）本任務自身 write_scope 的正式測試 `refund.test.ts`（36 tests），覆蓋 `required_acceptance` 列出的 VA 案例。

## 正式呼叫鏈與修正

- 入口 → caller → callee → repository／外部邊界：
  `prepare_refund` → `createVoiceRefundToolPort(...).prepareRefund` → `PaymentRefundService.evaluateVoiceRefundEligibility` + `VoiceBookingRepository.listActiveIdentityGrants("refund_access")` → `VoiceBookingRepository.createOrGetTaskIntent`/`createProposal`。
  `respond_to_confirmation`（`execute_policy_refund`）→ `createVoiceRefundAutoEffectHandler(...).executeConfirmedEffect` → 重新 `listActiveIdentityGrants` 與一個注入的 `resolveAutoRefundPolicyMaxMinor` 授權來源 → `PaymentRefundService.executeVoicePolicyRefund` → `PaymentRefundRepository`（`beginRefund`/`finishRefund`，同一 refund journal/idempotency key）→ `PaymentProviderPort`（PSP 邊界）。
- 固定 SHA 的檔案、符號：
  - `apps/api/src/modules/passenger-app/payment/payment-refund.service.ts`：`evaluateVoiceRefundEligibility`、`executeVoicePolicyRefund`（R01 已修正，本輪未再變更邏輯，僅新增測試覆蓋）。
  - `apps/api/src/modules/voice-booking/voice-refund-tools.ts`（新增）：`createVoiceRefundToolPort`、`createVoiceRefundAutoEffectHandler`、`isRefundGrantAuthorizedForOrder`、`RefundPolicyMaxResolver`。
  - `apps/api/src/modules/voice-booking/voice-customer-service-ports.ts`（唯讀引用，未修改）：`VoiceRefundToolPort`、`VoiceConfirmationEffectHandler`（VCS-CONTRACT-001 凍結介面）。
- 根因與修正：
  1. `execute_policy_refund` 的身分與政策重驗（R01 已於 `voice-domain-tool-ports.ts` 完成，本輪在 `voice-refund-tools.ts` 以相同不信任規則重做一次獨立、可被 `VCS-COMPOSE-001` 替換掉前者的實作：commit 時重新查詢 `listActiveIdentityGrants("refund_access")`，核對未撤銷／未過期／`allowedResourceRefs` 涵蓋目標訂單；`policyAutoMaxMinor` 一律由注入的 `resolveAutoRefundPolicyMaxMinor(voiceSessionId)` 重新讀取，絕不採用 proposal payload 裡快取的值。`PaymentRefundService.executeVoicePolicyRefund` 自身再對同一鎖定交易中剛讀回的 `charge.amountMinor` 核對一次上限（VA-C09 的交易內重驗）。
  2. VA-S01 強化：`prepareRefund` 把 `refund_access` 身分檢查移到**任何** `evaluateVoiceRefundEligibility` 呼叫之前。目前已併入 `dev` 的 `voice-domain-tool-ports.ts#handlePrepareRefund`（`e61dbb35e`）是先算 eligibility（可能揭露 ineligible 的具體原因與原付款狀態），再查 `refund_access` grant；只有訂單層級的 `authorizedOrderIds`（可能來自較弱的 `booking_access` 驗證或 ANI 關聯）即可取得這些付款細節。本模組將順序對調，避免只具訂單可見性、尚未取得退款專屬身分的來電者提前得知付款狀態／金額／是否已退款。這是本輪在原判讀之外新發現的殘留揭露面，建議 `VCS-COMPOSE-001` 於整併時採用本模組的順序。
  3. `submit_refund_review` 的 commit 階段（呼叫 `ComplaintService`／未來 `VoiceCustomerCaseToolPort.createLinkedReviewCaseForRefund`）維持由 `VCS-CASE-001`／`VCS-COMPOSE-001` 負責；`createLinkedReviewCaseForRefund` 目前僅是尚未有任何實作呼叫的凍結介面宣告，本任務不替它造一個未經其 owner 驗證的實作。`voice-refund-tools.ts` 只提供 `prepareRefund`（已正確分流 `execute_policy_refund`／`submit_refund_review` 兩個不同 effect，`submit_refund_review` 的 authoritative_readback 明確寫出「審核結果出來前尚未退款」）與 `execute_policy_refund` 的 effect handler。
- 沿用能力、移除路徑與受影響 consumers：沿用既有 `payment-refund.repository.ts` 的 refund journal／idempotency／PSP readback；未移除任何既有路徑。`voice-refund-tools.ts` 目前無任何 caller（如 `voice-callback-tools.ts` 一樣，是尚待 `VCS-COMPOSE-001` 整併的獨立模組），不影響目前已上線於 `voice-domain-tool-ports.ts` 的行為。

## 修前／修後或反證結果

| Finding 子項／VA 案例 | 原版本結果 | 新版本／反證結果 | 命令、環境、退出碼、run/job/artifact | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| F11 核心缺口（`call-bound:` 假 grant、提交時未重驗 policy） | `failed`（`f9ce866`） | `passed`（R01 `e61dbb35e`，`f05-f06-f08-f11-fixes.test.ts`） | 既有證據，見 R01；本輪未重跑 | 不在本輪重複驗證範圍 |
| VA-B10：`eligible_auto` → 確認後經受限 domain command 執行，核對金額／政策，無 platform_admin | passed（R01 既有覆蓋） | passed（`voice-refund-tools.ts` 獨立模組 + `refund.test.ts`：`VA-B10` 群組） | `pnpm exec vitest run tests/unit/voice-customer-service/refund.test.ts`，本機 36/36 通過，見下方執行紀錄 | 真 PSP／PG hosted 驗收仍待 `VCS-INTEGRATION-001`／`VCS-JOURNEYQA-001`／`VCS-DBQA-001` |
| VA-B09：`review_required` → 建立審核申請，不宣稱已核准／已退款 | 未在獨立模組驗證 | passed（`submit_refund_review` readback 斷言含「尚未退款」；`amountBasis: estimate`） | 同上 | commit 階段（實際建立審核案件）屬 `VCS-CASE-001`／`VCS-COMPOSE-001`，本輪只驗 prepare 階段的分流與用語 |
| VA-B12：能力未接線回具體 `unavailable`／無業務副作用 | 既有覆蓋（`handlePrepareRefund` 的 `this.unavailable(...)`） | 不適用於本模組直接測試（`voice-refund-tools.ts` 的選項皆為必填依賴，由呼叫端負責能力探測後才建構 port）；本輪未新增/移除相關行為 | — | 由 `VCS-COMPOSE-001` 整併時沿用既有 `unavailable()` 分支 |
| VA-C09：確認後政策／金額版本改變需重新核對 | passed（R01：`authoritativePolicyMax` 重讀） | passed（`createVoiceRefundAutoEffectHandler`：斷言 `executeVoicePolicyRefund` 收到的是重新解析的新政策值而非 proposal 快取值） | 同上 | 真實資源版本／派單版本變更情境仍待 `VCS-COMPOSE-001`/`VCS-ORDERCORE-001` 的跨資源整合驗收 |
| VA-R04：timeout 但交易其實成功，走 readback 而非新 key | passed（既有 `payment-refund.repository.ts`/`PaymentRefundSession`） | passed（新增以 `FakePaymentProvider` 模擬 PSP 邊界：lost-ack 後 `readRefund` 用同一 idempotency key 讀回） | 同上 | 僅模擬 PSP 邊界（fake provider + 合成 PG 回覆），非 hosted PG／真 PSP |
| VA-S01：未取得 `refund_access` 身分前不揭露付款細節 | **未驗**（`dev` 現況是先算 eligibility 才查 grant，見上方「根因與修正」第 2 點） | passed（`voice-refund-tools.ts`：無 grant 時 `evaluateVoiceRefundEligibility` 完全不被呼叫） | 同上 | 本模組尚未被 `VCS-COMPOSE-001` 接線取代現行 `voice-domain-tool-ports.ts` 實作；現行上線路徑的揭露順序仍待 COMPOSE 採用本輪順序 |
| VA-S03：文字 `reason` 不得改寫 scope／grant／金額 | 既有覆蓋（結構化欄位與 LLM 工具參數分離） | passed（惡意 `reason` 字串原樣存入 payload，不影響 `grantRef`／`policyAutoMaxMinor`／`refundableAmountMinor`） | 同上 | — |

**本機執行紀錄**：`cd` 到本候選 worktree 後執行
`timeout 170 pnpm exec vitest run tests/unit/voice-customer-service/refund.test.ts` → `Test Files 1 passed (1)`、`Tests 36 passed (36)`；
另以 `cd apps/api && pnpm exec tsc -p tsconfig.json --noEmit` 確認 `voice-refund-tools.ts` 與
`refund.test.ts` 本身零型別錯誤（需先於 `packages/contracts` 執行 `pnpm run build` 更新 dist；
其餘既有、與本任務 write_scopes 無關的型別錯誤為既有環境缺口，如 `otplib`/`nodemailer`/`express`
型別套件在本機未安裝——與本任務無因果關係，CI 環境不受影響）；
同時以既有 `tests/unit/pax-payment-core-20261009/refund-workflow.test.ts`、
`refund-realm-guard.test.ts`、`tests/unit/voice-llm-redesign-20261207/f05-f06-f08-f11-fixes.test.ts`
一併重跑（103 tests）確認無回歸，合計 139 tests 全數通過。

- 使用替身的邊界與未替換的受測邏輯：PSP 邊界以既有 `FakePaymentProvider` 模擬（真 money movement 由其內部帳本模擬，非 mock 掉被驗證邏輯）；PG 以合成 row 回覆模擬，SQL 順序／鎖／衝突規則仍是正式 `PaymentRefundRepository`/`PaymentRefundSession` 程式碼路徑（沿用既有 `refund-workflow.test.ts` 的驗證手法）。`voice-refund-tools.ts` 測試對 repository/paymentRefund 的依賴是手寫 `vi.fn()` 替身，被驗證的邏輯（grant 重驗、政策重讀、effect 分流）全部是正式程式碼執行，未被替身取代。
- 重放、競態、拒絕情境及原有已修項回歸：見上表；未涵蓋真實併發/crash-barrier（屬 `VCS-DBQA-001`）。
- 尚未完成項、原因與下一個可驗證動作：
  1. `voice-refund-tools.ts` 尚未被 `VCS-COMPOSE-001` 接線取代 `voice-domain-tool-ports.ts` 現行內嵌邏輯；下一步由 COMPOSE 依本文件「正式呼叫鏈與修正」整併，並採用本輪身分先於揭露的順序。
  2. `submit_refund_review` commit 階段與 `createLinkedReviewCaseForRefund` 的真實實作屬 `VCS-CASE-001`；本任務不代為實作未經其 owner 驗證的介面。
  3. 真 PSP／hosted PG／競態的最終驗收仍待 `VCS-INTEGRATION-001`／`VCS-DBQA-001`／`VCS-JOURNEYQA-001`。
- 請 ChatGPT 重查的具體問題：F11 原文只指出 grant/policy 未重驗；本輪額外發現「現行已上線的 `voice-domain-tool-ports.ts#handlePrepareRefund` 在查 `refund_access` 之前就先揭露 eligibility/付款狀態」是否也應納入 F11 或另立 finding？若應納入，請確認本文件提出的「身分檢查前移」是否為正確修法方向。

### ChatGPT 複驗紀錄（由實際複驗者填，開發者勿代填）

- 複驗日期／查核候選完整 SHA：尚未複驗
- 複驗者、實際閱讀與重跑範圍：尚未複驗
- 判讀：仍待證據
- 理由、支持證據與仍未覆蓋項：尚未複驗
- 如須更正原報告：原句、更正內容及證據：尚未複驗
- 原 VCS 任務 required_acceptance 的影響：尚未複驗
