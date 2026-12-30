# VCS-DBQA-001 的 VA-R02 收據核對

本頁補充[原 F2 對照表第 2 節](../../../docs/04-uat/voice-customer-service-dbqa-evidence-f2-20261209.md)，對應[正式 VA-R02](../../fixtures/voice-customer-service/cases-86.json) 的 VC-06、VC-11 和 F06。工單 VOICE-E2E-86-RUN-001-DEV-4 驗證重連後的交易資料與退款金額正確性。沿用 #3885、#4072 的 86 案分母與原簽核流程。VA-A06、VA-R04、VA-R07、VA-R08 仍各一項，以下五列合計只對應 VA-R02 一項。

基線 `1d64278b5fc468c780f3dc73cfb4b2d80472cbc7` 的測試已核對過期建單確認及五種狀態操作。當時只有建單核對實際筆數，狀態操作包含改單，缺少回撥。[原測試入口](./dbqa-v0147.integration.test.ts) 保留建單命令與改單回歸，另把回撥納入狀態測試。收證時分開讀取六種 `statePortEffects` 和五種 `actions`。

## 如何重跑

使用隔離環境、專用的 `UV_BOOKING_TEST_DATABASE_URL`、原生 psql、可建立暫存子庫的 PostgreSQL 16 與 PostGIS 3。依 [ci-integ 的 integration job](../../../.github/workflows/ci-integ.yml) 建置相依套件後執行以下指令。缺少專用 URL 的跳過結果不能用於驗收。

```sh
mkdir -p .artifacts/voice-customer-service-dbqa
pnpm exec vitest run tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts \
  --no-file-parallelism --maxConcurrency=1 --reporter=default --reporter=json \
  --outputFile.json=.artifacts/voice-customer-service-dbqa/postgres-results.json
```

[交易環境](./dbqa-r02-fixtures.ts) 用 `db-apply.sh` 在新庫套用正式 migration。回撥另用 W7 的 V0147 子庫。兩庫都讀取實際 PostGIS 版本，結束時刪除。資料為合成的會話、站點、授權與行程。支付走真實綁定、扣款與退款服務，PSP 使用 `SyntheticPaymentProvider`。回撥用 W7 OTP 替身，只排入佇列。語音橋接使用合成回讀和來電者音訊，不連真人、外線、簡訊或真實金流。

## 重送與衝突

1. [重放程式](./dbqa-r02-replay.ts) 用 worker 的 `buildTrustedExecutionContext` 和正式 `VoiceToolGatewayService`。同一 `prepare_*` 事件重送須取得同一提案，沿用相同執行參照但改動內容須遭 `RESOURCE_NOT_ACCESSIBLE` 拒絕，原提案不得改變。
2. `present_confirmation`、播放完成與來電者證據使確認進入 `awaiting_answer`。`respond_to_confirmation(confirm)` 走正式確認交易，原樣重送同一個 `executionRef`。另將連線世代由 1 升到 2，更新資料庫的 `provider_call_id`，換新 `providerCallId` 和 `executionRef`，保留同一提案，無新語音確認。兩次重送都須回原操作、資源、`succeeded` 和 `idempotent_replay`。
3. [資料庫讀回](./dbqa-r02-readback.ts) 比對整個測試會話、原操作、完成事件的因果參照、資源連結和各域資料。確認與提案均已消耗，活動欄位已清空。改答 `correct` 須遭 `CONFIRMATION_NOT_ARMED` 拒絕，`get_operation_status` 仍須讀回原結果。另以相同建單鍵改確認或快照，以及相同回撥鍵改優先序，驗證 `VOICE_ACTION_PAYLOAD_CONFLICT` 與原收據保持不變。

## 五類讀回對照

每列依確認前、首次成功、同事件重送、重連重送的順序核對。業務效果與成功操作收據各自須為 **0 → 1 → 1 → 1**。收據經 `findOperationReceiptByExecutionRef(session, operationRef)` 和 `findOperationReceiptByActionKey` 雙向核對。前者讀取已持久化的操作參照，重連後的新工具執行參照只用於本次請求的關聯。

| 動作     | 業務效果與相關紀錄                                                            | 持久去重鍵與收據                                                                                   |
| -------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 建單     | 同通訂單一筆，版本 1，稽核一筆                                                | `voice.command_receipt` 的品牌、通話、意圖、動作唯一，另核對命令雜湊及訂單的唯一 `voice_intent_id` |
| 取消     | 同範圍另一通取得原單授權，原單由 created v1 變成 cancelled v2，原建單收據保留 | 已提交的取消意圖與完成事件，原訂單 ID 和版本一起核對                                               |
| 建案     | 一案、一筆建立時間軸、一筆已確認的 CRM 命令                                   | `phase1_complaint_pending_commits.command_key` 主鍵及建案編號唯一                                  |
| 政策退款 | 收款與帳務均為 refunded，金額 125 TWD 最小單位，合成 PSP 只退款一次           | `pax:refund:<order>` 的付款日誌主鍵、唯一退款參照與已完成的收款紀錄                                |
| 排回撥   | 一筆 pending 任務、一筆收件人同意綁定，建立收據成功                           | 任務上的 `<session>:create_callback:<operation>` 唯一，核對建立命令與 payload 雜湊                 |

建單以外的操作收據由已提交的 `voice.intent` 投影，動作鍵為 `operation_ref`。資料庫以會話和操作參照唯一，重複寫入須報 `23505`。提案的 `payload_hash` 另由正式 canonical JSON 函式重算並核對確認快照。唯一索引約束鍵值，服務核對內容雜湊。

## 收證與待核項

檢查 `postgres-results.json` 五項全數通過、零略過，並核對 `evidence-summary.json` 的 `candidateBaseline`、VA-R02 的 `details.candidate_version` 和 `schemaSha256`。在 `details.db_uniqueness_constraints_proof` 可查兩庫的有效唯一索引定義。逐列查看 `actions[].dedup_keys_per_layer` 的 SHA-256、`single_business_effect_counts`、`receiptSha256` 及 `readbackSha256`。首次成功後的雜湊必須保持相同，負例獨立記錄。

開發 VM 只提供隔離 D1 測量。`same_sha_independent_review_ci_dev_merge` 另待 Gemini2 獨立審查、同候選完整 CI 與合併 dev。Hosted run ID、integration job ID、`voice-customer-service-dbqa-<github.sha>` artifact ID 與內容待核。比對 PR head、實際 checkout、工作流 SHA 和合併 SHA，分開記錄不同版本。草稿 checkpoint 不計入。此處未簽署正式案例，未執行 D2 live、D3 或部署。
