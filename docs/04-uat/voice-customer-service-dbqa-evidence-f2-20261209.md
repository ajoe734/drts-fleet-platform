# VCS-DBQA-001：凍結候選 F2 真 PostgreSQL / PostGIS 16 與 V0147 驗收證據報告

> **後續實測複驗（ChatGPT，2026-12-09 R03）：**已實讀[#3688 hosted job](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48230547413/job/148053860424)與[f0查核基準dev job](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48294017370/job/148271484274)，本文件新增suite均為5 passed／0 skipped。下文寫作時的local skip保留歷史；本輪未取得獨立DB簽核。實際caller覆蓋限制與後續要求見[R03第6節](voice-llm-redesign-progress-reverification-20261209-r03.md#6-ci真-db部署已經驗到什麼)。

- **任務**：`VCS-DBQA-001`（W7 — 凍結候選的真 DB migration／競態／收據驗證）
- **日期**：2026-12-09（Asia/Taipei）
- **綁定候選**：**`F2`**（產品基線 `7d9ce081a90d29c5b3683b668270a64cee49ed98`，取代原 `F` `527724b19293821ee38ed7005c2158102cbfa33c`；見 [release-candidate.md](./voice-customer-service-release-candidate.md)）
- **Schema Manifest**：`infra/migrations/V0147__voice_continuous_llm_multi_task.sql`（SHA-256：`07cba50f186ddc5dac94201fceb2774db9ac3e9eb6c9156b690907ec37e7c46e`）
- **環境邊界**：遵循 `AGENTS.md`（不在本 VM 啟 PG/Docker Compose）；所有真 DB 驗證一律在 GitHub Actions hosted CI（`postgis/postgis:16-3.4`）或 shared dev Cloud SQL（`drts-dev-devcc-20260825:us-central1:drts-dev-db`）執行，不使用記憶體 mock 替代 DBQA。

---

## 1. 基線 `F2`（`7d9ce081a9`）既有真 PostgreSQL / PostGIS 16 實證

在 `F2` 產品基線 `7d9ce081a90d29c5b3683b668270a64cee49ed98` 合併進 `dev` 後，以下兩條真實 PostgreSQL 執行已實際完成並通過：

1. **Hosted CI PostGIS 16（`CI (integration trunk)` [run 48190712412](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48190712412) → `integration` job [`147919748304`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48190712412/job/147919748304)）**：
   - 資料庫映像：`postgis/postgis:16-3.4`（PostgreSQL 16.4）。
   - `tests/integration/uv-exec-015.integration.test.ts`：**15 passed, 0 skipped**（artifact `voice-booking-command-postgres-7d9ce081a90d29c5b3683b668270a64cee49ed98`，ID `16232521322`）。
   - `tests/integration/unattended-voice-postgres.integration.test.ts`：**32 passed, 0 skipped**（artifact `unattended-voice-postgres-7d9ce081a90d29c5b3683b668270a64cee49ed98`，ID `16230924472`）。
   - `tests/integration/voice-customer-service/compose.integration.test.ts`：**3 passed, 0 skipped**（artifact `voice-customer-service-compose-7d9ce081a90d29c5b3683b668270a64cee49ed98`，ID `16231453900`）。
   - `pnpm db:migrate`（含 `[apply] V0147__voice_continuous_llm_multi_task.sql` → `[ok]`）+ `pnpm run test:integration`（**53 files / 372 passed**）+ `test:integration:postgres-gates`（**2 files / 5 passed**）。
2. **Shared Dev Cloud SQL（`Deploy — Dev` [run 48197643281](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48197643281) → `DB migration` job [`147960255859`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48197643281/job/147960255859)）**：
   - 在真實 Cloud SQL 實例 `drts-dev-devcc-20260825:us-central1:drts-dev-db` 上完成 migration 並驗證部署基線 `7d9ce081a90d29c5b3683b668270a64cee49ed98`。

---

## 2. 本次補齊的 `VCS-DBQA-001` 專屬 V0147 真 PostgreSQL 驗收套件（5 案對照）

既有 `uv-exec-015` / `compose.integration.test.ts` 僅涵蓋部分基礎鎖／雙單 cutover，尚未完整覆蓋 `VCS-DBQA-001` 指派的 **5 個 VA 驗收案**在 `V0147` 下的專屬不變量。因此新增 [`tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts`](../../tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts) 並納入 [`.github/workflows/ci-integ.yml`](../../.github/workflows/ci-integ.yml) 的 `integration` job（`postgis/postgis:16-3.4`，無 fallback、0 skipped 硬門檻）：

| 驗收案 | 規格判準摘要 | `dbqa-v0147.integration.test.ts` 真 DB 驗證設計 |
| --- | --- | --- |
| **VA-A06** | 既有資料 migration dry run：舊資料可追溯、計數守恆、同通多單可行、per-action 去重有效 | 建立獨立子 DB 僅跑至 `V0146`，先寫入 legacy 訂單（`VoiceBookingCommandService` + `VoiceCommandRunnerService`）與 `human_controlled` session／handoff，比對 `preCounts === postCounts`（8 張表）、驗證 `voice.call_resource_link` 回填、`conversation_mode` 映射、3 個舊一通一單 unique index 已卸除，並實測同通第二筆訂單成功寫入與同 action 重複 insert 遭 PG `23505` 拒絕。 |
| **VA-R02** | tool event 重送／斷線換 call ID 重試同一動作，各層去重與 DB 唯一性僅生單筆效果 | 在真實 `V0147` DB 跑完正式 `accept -> execute` 後，模擬 `provider_call_id` 重連變更與過期確認重送仍回傳同一 `commandId`/`orderId`（`orders=1, receipts=1, audits=1`）；並透過 `createVoiceStatePersistencePort` 對 5 類 `V0147` 動作（`create_booking`、`change_booking`、`cancel_booking`、`create_customer_case`、`execute_policy_refund`）驗證 `operation_ref`／`proposal_ref` 去重與 DB `23505` 約束。 |
| **VA-R04** | API timeout 但交易已 commit：以原 `operation_ref` 走 `get_operation_status` 對帳，不換新 key 重做 | 於 `VoiceCommandRunnerService.execute` 的第 2 個 `COMMIT` 注入 `after: true` 故障（PG 已實際落盤），緊接著呼叫真實 `VoiceDomainToolPorts` `get_operation_status` 與 `findOperationReceiptByExecutionRef`，驗證讀回 `succeeded` 與 `resource_ref`、記錄 `convergenceElapsedMs`，且 DB 仍維持 `orders=1, receipts=1`。 |
| **VA-R07** | confirmation 消耗與 commit 前後 3 類 crash barrier（F06 原子性） | **Barrier 1**：`VoiceConfirmationService.respondToProposalConfirmation` 交易內 `onConfirmed` 擲錯回滾，驗證 `voice.confirmation` 維持 `awaiting_answer`（零「確認已耗卻無命令」）。**Barrier 2**：`INSERT INTO ops.phase1_owned_orders` 前崩潰，`runner.execute` 恢復收斂為 `orders=1`。**Barrier 3**：order `COMMIT` 後遺失回應，重試收斂為 `orders=1, receipts=1, audits=1`。 |
| **VA-R08** | 舊查詢晚到或 stale寫入遇較新 `v2` 狀態：不覆蓋 `v2` 並保留原 action receipt | 以 `OwnedMobilityRepository.updateOrderWithCas` 與 `VoiceSessionRepository.casUpdateSessionControl` + `VoiceSessionService.persistDialogueSnapshot` 將訂單與 session 從 `v1` 升版至 `v2`，再送入 stale `v1` 寫入並驗證遭 `OwnedOrderVersionConflictError`／`null` 拒絕，確認最終維持 `v2` 且原 `v1` `voice.command_receipt` 完整保留。 |

---

## 3. 正式閉合條件（Honest Gate Boundary）

- 本文件產出之時，`dbqa-v0147.integration.test.ts` 已通過本機 strict `tsc --noEmit` 與 Vitest 載入檢查（`5 skipped` when `UV_BOOKING_TEST_DATABASE_URL` unset；遵守 `AGENTS.md` 不在本 VM 啟 PG）。
- **`VCS-DBQA-001` 正式宣告 `assigned_cases_passed_on_f`（綁定 F2）須滿足以下兩項外部檢核**：
  1. 本 PR 在 GitHub Actions hosted `postgis/postgis:16-3.4` runner 執行的 `CI (integration trunk)` → `integration` job 實際跑出 **`VCS-DBQA-001 real PostgreSQL suite: 5 passed, none skipped`**（0 skipped），並產出 `voice-customer-service-dbqa-<sha>` artifact（含 `postgres-results.json` 與 `evidence-summary.json`）。
  2. Independent DB reviewer（`Claude`）查核 hosted CI artifact 與本文件後同意簽核。
