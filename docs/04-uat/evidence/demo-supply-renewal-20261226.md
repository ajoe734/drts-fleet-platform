# DEMO-SUPPLY-RENEWAL-SHARED-DEV-20261226 — Shared Dev 示範車輛正式 API 續期工具與驗證紀錄

- **Task ID**: `DEMO-SUPPLY-RENEWAL-SHARED-DEV-20261226`
- **Owner**: `Gemini` / **Reviewer**: `Claude`
- **Task Branch**: `gemini/demo-supply-renewal-shared-dev-20261226` (base: `dev`)
- **對應完成清單**: F09（派車）與資料正確性
- **目標期限**: 2026-12-31T23:59:59Z（台北 2027-01-01 07:59:59）；建議於 2026-12-30T12:00Z 前完成共享 dev 正式執行與讀回
- **目標到期日**: `2036-12-31T23:59:59.000Z`
- **跨年到期判斷基準時間**: `2027-01-02T00:00:00.000Z`
- **上游背景**: `DEV-FIX-FDD492CA42ACBD32`（PR `#4768`，merge `70ae47c97151dd32316ddaf1702459cb104348cb`）已將程式內種子到期日改為 `2036-12-31T23:59:59.000Z`，但 `RegulatoryRegistryService.onModuleInit()` 在資料庫已有資料時會直接沿用既有紀錄，故共享 dev 仍須透過正式 API 續期。

## 1. 階段狀態

- **Phase 1（本 PR，合併前）**: 已完成四項 `write_scopes` 檔案實作與離線驗證，等待 `Claude` 獨立審查、hosted CI 通過並合併至 `dev`。
  - **未**連線共享 dev、**未**觸發任何 hosted workflow、**未**修改 `apps/**`、**未**直接寫入資料庫、**未**修改到期判斷邏輯、**未**觸發部署。
- **Phase 2（合併後正式執行 — 尚未執行）**: 必須待本 PR 審查核准、CI 綠燈並合併 `dev`，且確認 `deploy-dev.yml`、`BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025` / `R14-OWNED-SUPPLY-RENEWAL-HOSTED-CALLER-20261123`（`ci-integ.yml` `workflow_dispatch`）與其他會動到車輛的驗收皆無執行中／排隊作業後，才由 `refs/heads/dev` 執行 `dry-run` 核對與唯一一次 `apply`。
  - `required_acceptance`：`demo_supply_expiry_2036_applied_and_read_back_on_shared_dev` — **PENDING（待 Phase 2 共享 dev 實際執行與讀回）**。

## 2. 範圍與不變性設計

### 2.1 允許續期清單（嚴格白名單、逐車執行）

| 順序 | Vehicle ID        | 預期合約 ID            | 預期保單 ID          | 必要可派車 service buckets           |
| ---: | ----------------- | ---------------------- | -------------------- | ------------------------------------ |
|    1 | `veh-demo-001`    | `contract-demo-001`    | `policy-demo-001`    | `standard_taxi`, `business_dispatch` |
|    2 | `veh-demo-004`    | `contract-demo-004`    | `policy-demo-004`    | `business_dispatch`                  |
|    3 | `veh-av-demo-001` | `contract-av-demo-001` | `policy-av-demo-001` | `business_dispatch`                  |

- 每次寫入前皆通過 `assertTargetContractAllowed`、`assertTargetPolicyAllowed`、`assertTargetExclusivityAllowed` 檢查；任何不在白名單內的 ID（含 `veh-demo-002`、`veh-demo-003`、`policy-demo-002` 與其他車輛）一律拒絕。
- 每完成一台車的合約、保單、專屬資格更新後，立即呼叫四支讀取 API 讀回並比對欄位不變性與筆數；任何錯誤或 `x-drts-candidate-sha` 漂移立刻停止，後續車輛保持不動，並盡力擷取失敗後快照。
- 若執行前盤點發現與上述預期清單不符（缺件、多出重複有效件、到期日既非 `2026-12-31T23:59:59.000Z` 亦非 `2036-12-31T23:59:59.000Z`、或反例狀態遭破壞），回傳 `status: "refused_inventory_mismatch"` 且 **0 筆寫入**。
- 若發現白名單外另有到期日 `<= 2027-01-01T00:00:00.000Z` 的紀錄，僅去識別化列於 `preflight.otherYearEndExpiringFindings`（`veh-demo-*` / `veh-av-demo-*` 保留 ID，其餘車輛／紀錄以 `sha256:<12-hex>` 呈現），絕不自行擴大寫入。

### 2.2 不可變反例

- `veh-demo-003`：`policy-demo-002` 維持 `expired`（`endAt` 早於 `2026-12-31`），無有效保單，派車資格 `false` 且阻擋原因含 `insurance_expired`。
- `veh-demo-002`：專屬資格維持 `reviewStatus: "pending"`、`lifecycleStatus: "pending_review"`，`exclusivityApproved: false`，派車資格 `false` 且阻擋原因含 `exclusivity_pending_review`。

## 3. 已核對的正式 API 與欄位保留契約

依據原始碼核對（`apps/api/src/modules/regulatory-registry/regulatory-registry.controller.ts`、`regulatory-registry.service.ts`、`apps/api/src/common/auth/step-up.policy.ts`）：

| 用途               | 方法與路徑                                                                 | 關鍵要求與欄位保留                                                                                                                                                                              |
| ------------------ | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 開啟管理員工作階段 | `POST {adminOrigin}/control-plane-proxy/auth/token`                        | Cloud Run ID Token（`X-Serverless-Authorization`）；`finally` 必呼叫 `POST /api/auth/sessions/revoke` 並驗 `401/inactive`                                                                       |
| 驗證工作階段身分   | `GET {apiOrigin}/api/auth/session`                                         | 必須為 `active: true`、`realm: "platform"`、`actorType: "platform_admin"`                                                                                                                       |
| 讀回四類主檔       | `GET /api/regulatory-registry/{vehicles,contracts,policies,exclusivities}` | 核對 `x-drts-candidate-sha` 一致且不漂移                                                                                                                                                        |
| 合約續期           | `POST /api/regulatory-registry/contracts/:contractId/activate`             | 帶入原有 `approvedBy`、`startAt` 與目標 `endAt`（避免 `stageActivateContract` 將 `approvedBy` 覆寫為 `null`）；省略 `approvedAt` 由系統產生                                                     |
| 保單續期           | `POST /api/regulatory-registry/policies/:policyId/activate`                | 帶入原有 `startAt` 與目標 `endAt`；省略 `activatedAt` 由系統產生 `updatedAt`                                                                                                                    |
| 專屬送審           | `POST /api/regulatory-registry/exclusivities/:vehicleId/submit-review`     | 帶入原有 `declarationFileId`、`exclusiveOperatorId`、`exclusiveProviderName`、`effectiveStart` 與目標 `effectiveEnd`；送審後短暫處於待審，標記 `transientlyPendingReview: true`                 |
| 取得 step-up 證明  | `POST /api/identity/step-up-proofs`                                        | `step-up.policy.ts:297-305` 規定 `approve` 必須帶同 session 證明（`actionId: "platform:regulatory-exclusivities:approve"`）                                                                     |
| 專屬核准           | `POST /api/regulatory-registry/exclusivities/:vehicleId/approve`           | Header 帶 `x-drts-step-up-reference`；body 帶原有 `reviewerId`、`exclusiveOperatorId`（避免 `reviewerId` 被覆寫為 `null`）；省略 `reviewedAt` 由系統產生；成功後清除 `transientlyPendingReview` |

### 3.1 去識別化與秘密防護

- 收據（`receipt.json`）僅保留 5 台已知示範車的 `beforeDemo` / `afterDemo` 快照，供 `official-expiry-2027.test.ts` 直接以正式 `RegulatoryRegistryService` 判斷。
- 非示範車輛與紀錄只保留筆數與正規化 SHA-256 摘要（僅排除會隨讀取時間變動的 `supplyLifecycle.dispatch.evaluatedAt`），不含車牌、保單號、夥伴名稱等敏感欄位。
- 所有 ID token、session token、session ID、step-up reference 皆登錄於 `SecretGuard`：在 `GITHUB_ACTIONS=true` 時輸出 `::add-mask::`，落盤前檢查並阻擋任何追蹤秘密、`eyJ...` JWT 或 `Bearer ` 字串。

## 4. Phase 2 執行手冊（合併後執行）

1. **前置避讓檢查**：
   - 確認本 PR 已核准並合併至 `dev`，取得合併 SHA（`DEV_SHA`）與目前共享 dev 部署的 40 碼 SHA（`RUNTIME_SHA`）。
   - 確認 `deploy-dev.yml`、`shared-dev-noncore-journey-acceptance.yml`、`shared-dev-finish-line-acceptance.yml`、`dev-owned-operational-fixture-cleanup.yml`、`live-document-acceptance.yml` 及 `ci-integ.yml` (`workflow_dispatch`，含 R14 Stage A/B) 皆無執行中／排隊作業。
   - workflow 本身亦共用 `concurrency.group: shared-dev-owned-referral-business-journey`（`cancel-in-progress: false`），並拒絕非 `refs/heads/dev` ref 及任何重疊執行。
2. **先執行唯讀盤點 (`dry-run`)**：
   ```bash
   gh workflow run shared-dev-demo-supply-renewal.yml --ref dev \
     -f mode=dry-run \
     -f definition_sha="$DEV_SHA" \
     -f expected_runtime_sha="$RUNTIME_SHA"
   ```
   下載 artifact，核對 `status: "dry_run_ready"`、`mutationCount: 0`、`preflight.ok: true`、`otherYearEndExpiringFindings`（若發現其他年底到期示範車，以 `ai-status.sh note` 列出回報，不自行擴大）。
3. **執行一次正式續期 (`apply`)**：
   ```bash
   gh workflow run shared-dev-demo-supply-renewal.yml --ref dev \
     -f mode=apply \
     -f definition_sha="$DEV_SHA" \
     -f expected_runtime_sha="$RUNTIME_SHA"
   ```
   workflow 會在續期後驗證 `drts-dev-api` 與 `drts-dev-platform-admin-web` 版本未漂移，並自動以 `official-expiry-2027.test.ts` 讀取真實 `receipt.json` 套用正式 `RegulatoryRegistryService` 判斷 `2027-01-02T00:00:00.000Z`，產出 `official-expiry-2027-01-02.json`。
4. **收據核對與登錄驗收**：
   - 核對 `receipt.json`：`status === "succeeded"`、`completedVehicles` 為三台目標車、`counterexamples.verifiedUnchanged === true`、`nonTargetIntegrity.unchanged === true`、`session.revokeVerified === true`。
   - 核對 `official-expiry-2027-01-02.json`：三台目標車 `eligible === true`、`blockedReasons === []`、各必要 bucket 為 `true`；`veh-demo-003` 為 `expired`/`false`、`veh-demo-002` 為 `pending_review`/`false`。
   - 如需重跑確認冪等性，第二次執行應 `mutationCount === 0` 且三台皆為 `skipped`。
   - 確認無誤後再補記共享 dev run ID、revision、SHA 至本文件並登錄 `demo_supply_expiry_2036_applied_and_read_back_on_shared_dev`。
5. **若中途失敗**：
   - 立即檢查 `receipt.json` 的 `failure.vehicleId`、`failure.step`、`failure.transientlyPendingReview`、`completedVehicles`、`untouchedVehicles` 與 `deidentifiedSnapshots.afterDemo`。
   - 若 `transientlyPendingReview === true`，代表該車已呼叫 `submit-review` 但尚未完成 `approve`，須優先確認並恢復該車專屬資格狀態，再決定是否重跑（已達 `2036-12-31` 的項目重跑時會自動跳過）。

## 5. Verification Matrix（`AI_COLLABORATION_GUIDE.md` §0.7）

- **Base `origin/dev` SHA**: `84ef2d6ccd399791c782f130ac2fe0d296a95958`
- **執行環境**: 本機 VM isolated worktree（Node `v22.23.2`, `tsx v4.21.0`, `vitest v4.1.4`）；**未連線共享 dev**

| Finding／驗收項                                              | 原始碼依據與修改位置                                                                                          | 舊版重現 → 修正版結果                                                                                                                                                                                   | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                                                                          | 未驗項與具體限制                                     |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| 1. 執行前後正式 API 讀回、去識別化收據與版本綁定             | `operations/verification/renew-demo-supply-expiry.ts`, `.github/workflows/shared-dev-demo-supply-renewal.yml` | 離線模擬驗證通過；真實共享 dev 待 Phase 2                                                                                                                                                               | `vitest run tests/unit/demo-supply-renewal-20261226` exit 0 (2 files, 14/14 pass, 0 skip); YAML parse `YAML_OK ['offline', 'shared-dev-renewal']`                                                                                                                                         | 需合併 `dev` 且避讓 R14/deploy-dev 後於共享 dev 實跑 |
| 2. 三台示範車合約、保單、專屬延至 `2036-12-31T23:59:59.000Z` | `renew-demo-supply-expiry.ts` + `renew-demo-supply-expiry.test.ts`                                            | 離線模擬 12 筆正式 API 寫入後讀回全數為目標日期                                                                                                                                                         | `vitest run tests/unit/demo-supply-renewal-20261226/renew-demo-supply-expiry.test.ts` (included in 14/14 pass, 0 skip)                                                                                                                                                                    | 共享 dev 實際資料尚未讀回／寫入                      |
| 3. `veh-demo-003` 保單過期、`veh-demo-002` 專屬待審          | `validatePreExecutionInventory`, `verifyCounterexamplesUnchanged`, allowlist guards                           | 離線驗證反例不變，且破壞反例時拒寫（0 POST）                                                                                                                                                            | Included in 14/14 pass (`renew-demo-supply-expiry.test.ts`), plus `seed-validity.test.ts` exit 0 (6/6 pass, 0 skip)                                                                                                                                                                       | 共享 dev 實際資料尚未讀回                            |
| 4. 除到期日與系統時間戳外欄位不變、非目標車未變動            | `verifyContractPreserved`, `verifyPolicyPreserved`, `verifyExclusivityPreserved`, `computeNonTargetDigests`   | 離線驗證保留 `approvedBy`/`reviewerId`/起始日/保額；非目標車摘要相等且不含敏感欄位                                                                                                                      | Included in 14/14 pass (`renew-demo-supply-expiry.test.ts`)                                                                                                                                                                                                                               | 共享 dev 實際資料尚未讀回                            |
| 5. 只用正式 API、不直接寫 DB、不改到期判斷                   | 差異範圍僅限 4 個 `write_scopes`；無 `apps/**` 或 DB 操作                                                     | `git status --short` 確認僅新增 6 檔於 4 個 `write_scopes` 內                                                                                                                                           | `eslint --max-warnings=0` exit 0; scoped strict `tsc --noEmit` exit 0 (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`); `prettier --check` exit 0                                                                                                                     | 無                                                   |
| 6. 離線測試涵蓋中途失敗即停止、重跑跳過、清單不符拒絕        | `tests/unit/demo-supply-renewal-20261226/renew-demo-supply-expiry.test.ts`                                    | 全案例離線驗證通過（含 `policy_activate` 失敗、`exclusivity_approve` 失敗標記 `transientlyPendingReview: true`、SHA 漂移、5 種清單不符、冪等重跑 0 POST、`dry-run` 0 POST、額外年底到期車僅回報不寫入） | `vitest run tests/unit/demo-supply-renewal-20261226` exit 0 (14/14 pass, 0 skip); `tsx operations/verification/renew-demo-supply-expiry.ts --help` exit 0; `check_test_coverage.py` exit 0 (135 files); `test_workflow_timeouts.py` + `test_check_commit_trailers.py` exit 0 (11/11 pass) | 無                                                   |
| 7. 以 `2027-01-02` 套用正式到期判斷，三台車皆未過期          | `tests/unit/demo-supply-renewal-20261226/official-expiry-2027.test.ts`                                        | 續期前全阻擋（`contract_expired`, `insurance_expired`, `exclusivity_expired`）→ 續期後全可派車 → `2037-01-02` 全過期                                                                                    | `vitest run tests/unit/demo-supply-renewal-20261226/official-expiry-2027.test.ts` (included in 14/14 pass, 0 skip;含 receipt JSON 載入與評估輸出驗證)                                                                                                                                     | 共享 dev 真實收據待 Phase 2 workflow 自動評估        |
| 8. 獨立審查、CI 通過後合併 `dev`                             | PR（draft）→ handoff `Claude`                                                                                 | 待 `Claude` 獨審與 hosted CI                                                                                                                                                                            | 本機 `check_commit_trailers.py` 與 draft PR 待 Step 7                                                                                                                                                                                                                                     | 合併前不得對共享 dev 執行 `apply`                    |
