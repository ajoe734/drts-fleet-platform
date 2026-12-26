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

- **Phase 1（本 PR，合併前）**: 已完成四項 `write_scopes` 檔案實作、審查 `20930b273` 五項必修修正與驗證（離線 `deepToSnakeCase` harness 測試、舊候選失敗重現、及本機完整 NestJS API + PostgreSQL raw snake_case 實跑），等待 `Claude` 複審、hosted CI 通過並合併至 `dev`。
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

| 用途               | 方法與路徑                                                                 | 關鍵要求與欄位保留                                                                                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 開啟管理員工作階段 | `POST {adminOrigin}/control-plane-proxy/auth/token`                        | Cloud Run ID Token（`X-Serverless-Authorization`）；若回應含 `sessionId` 即刻登錄；`finally` 必呼叫 `POST /api/auth/sessions/revoke` 並驗 `401/inactive`                                           |
| 驗證工作階段身分   | `GET {apiOrigin}/api/auth/session`                                         | 先從 `identity.sessionId` 記下 `sessionId`，再驗證 `active: true`、`realm: "platform"`、`actorType: "platform_admin"`（確保身分不符時 `finally` 仍會撤銷剛開的工作階段）                           |
| 讀回四類主檔       | `GET /api/regulatory-registry/{vehicles,contracts,policies,exclusivities}` | `callJson` 解析後先以 `camelWire` 將官方 `SnakeCaseInterceptor` 底線命名轉回駝峰；核對 `x-drts-candidate-sha` 一致且不漂移                                                                         |
| 合約續期           | `POST /api/regulatory-registry/contracts/:contractId/activate`             | 帶入原有 `approvedBy`、`startAt` 與目標 `endAt`（避免 `stageActivateContract` 將 `approvedBy` 覆寫為 `null`）；省略 `approvedAt` 由系統產生                                                        |
| 保單續期           | `POST /api/regulatory-registry/policies/:policyId/activate`                | 帶入原有 `startAt` 與目標 `endAt`；省略 `activatedAt` 由系統產生 `updatedAt`                                                                                                                       |
| 專屬送審           | `POST /api/regulatory-registry/exclusivities/:vehicleId/submit-review`     | 帶入原有 `declarationFileId`、`exclusiveOperatorId`、`exclusiveProviderName`、`effectiveStart` 與目標 `effectiveEnd`；送審後短暫處於待審                                                           |
| 取得 step-up 證明  | `POST /api/identity/step-up-proofs`                                        | `step-up.policy.ts:297-305` 規定 `approve` 必須帶同 session 證明（`actionId: "platform:regulatory-exclusivities:approve"`）                                                                        |
| 專屬核准           | `POST /api/regulatory-registry/exclusivities/:vehicleId/approve`           | Header 帶 `x-drts-step-up-reference`；body 帶原有 `reviewerId`（接續模式用 `beforeDemo` 快照原值）、`exclusiveOperatorId`；省略 `reviewedAt` 由系統產生；失敗後以讀回 `afterSnapshot` 決定待審狀態 |

### 3.1 去識別化、待審判定與秘密防護

- **命名轉換**：API 全域經 `apps/api/src/common/snake-case.interceptor.ts` 輸出 snake_case，`callJson` 解析 JSON 後立即執行 `camelWire` 轉回 camelCase（含錯誤物件與換發登入回應）。
- **失敗後待審狀態判定**：`transientlyPendingReview` 型別為 `boolean | "unknown"`。中途失敗後，`vehicles[]` 與 `failure` 兩處都依讀回的 `afterSnapshot` 實際 `reviewStatus`/`lifecycleStatus` 判定；若讀回失敗（`afterSnapshot === null`），一律標示 `"unknown"`，絕不誤報 `false`。
- **完整去識別化（公開產物安全）**：`beforeDemo` / `afterDemo` 僅保留與 `regulatory-registry.service.ts` 已知示範常數（`KNOWN_DEMO_VALUES`）完全相符的值（含車牌、保單號、保險公司、`approvedBy`、`reviewerId`、`partnerId`、專屬業者名稱、`declarationFileId`）；其餘值一律輸出 `sha256:<12-hex>` 雜湊，`offboarding` 文字欄位亦雜湊，`lastTrace.relatedEntityId` 經 `deidentifyId` 處理。
- **非示範 `reviewerId` 停下回報**：若任一待續期（或待接續）目標車的 `reviewerId` 不是已知示範值（亦含雜湊值），工具於 preflight 以 `status: "refused_inventory_mismatch"`、`failure.code: "NON_DEMO_REVIEWER_ID"` 停止且 **0 筆寫入**，絕不將非示範 `reviewerId` 寫入公開產物。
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
5. **若中途失敗與接續恢復（`pending_review`）**：
   - 立即檢查 `receipt.json` 的 `failure.code`、`failure.vehicleId`、`failure.step`、`failure.transientlyPendingReview`（`true` / `false` / `"unknown"`）、`completedVehicles`、`untouchedVehicles` 與 `deidentifiedSnapshots.afterDemo`。
   - 若 `failure.code === "NON_DEMO_REVIEWER_ID"`，代表目標車存在非示範 `reviewerId`，工具已在 0 筆寫入前停止，請停下回報（不可寫進公開產物）。
   - 若 `transientlyPendingReview === "unknown"`，代表失敗後讀回失敗，請先重新執行一次 `mode=dry-run` 確認實際狀態。
   - 若讀回確認**三台目標車之一**停在 `pending_review` 且 `effectiveEnd === 2036-12-31T23:59:59.000Z`（例如 `submit-review` 已寫入但回應遺失，或 `approve` 被拒），且首次收據的 `beforeDemo` 保留原核准快照與已知示範 `reviewerId`（且其他欄位完全一致、唯一阻擋原因為 `exclusivity_pending_review`），可直接以 `resume_from_run_id` 接續（僅補 step-up 與 `approve`，不重送 `submit-review`，並還原原 `reviewerId`）：
     ```bash
     gh workflow run shared-dev-demo-supply-renewal.yml --ref dev \
       -f mode=apply \
       -f definition_sha="$DEV_SHA" \
       -f expected_runtime_sha="$RUNTIME_SHA" \
       -f resume_from_run_id="$FAILED_RUN_ID"
     ```
     （本機 CLI 等效用法：`DEMO_RENEWAL_RESUME_RECEIPT_PATH=<path-to-failed-receipt.json> pnpm exec tsx operations/verification/renew-demo-supply-expiry.ts`。）
   - 其他任何待審狀態（無首次收據、`effectiveEnd` 非目標日期、欄位漂移、有多餘阻擋原因、非示範／雜湊 `reviewerId`、或反例 `veh-demo-002`）皆會以 `refused_inventory_mismatch` 且 0 筆寫入拒絕。

## 5. Verification Matrix（`AI_COLLABORATION_GUIDE.md` §0.7）

- **Base `origin/dev` SHA**: `84ef2d6ccd399791c782f130ac2fe0d296a95958`
- **前次被退回候選 SHA**: `20930b273269b3b299cdb2c4ddfe2866d150bb7c`（獨立審查：`Claude`，`.local/demo-supply-renewal-20261226-review-claude-20930b273/README.md`）
- **執行環境**:
  - 離線測試：本機 VM isolated worktree（Node `v22.23.2`, `tsx v4.21.0`, `vitest v4.1.4`）；`test-harness.ts` 全回應經正式 `deepToSnakeCase`。
  - 實機模擬：開發 VM 完整 NestJS API（`build.cjs` 轉譯）+ PostgreSQL 16（`postgis/postgis:16-3.4`，150 個 migrations，2026-12-31 種子），驅動採 **raw snake_case 模式**（無任何駝峰轉換 shim）；證據位於 `.local/demo-supply-renewal-20261226-verify-round2/README.md`（**註**：實跑時 `DRTS_CANDIDATE_SHA` 為父提交 `20930b273269b3b299cdb2c4ddfe2866d150bb7c`，受測程式碼為本輪 round-2 修正後工作樹；**未連線共享 dev**）。

| Finding／驗收項                                                             | 原始碼依據與修改位置                                                                                                                                                | 舊版 `20930b273` 重現 → 修正版結果                                                                                                                                                                                | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                        | 未驗項與具體限制                                       |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| 審查必修 1：snake_case wire 解析與 harness 對齊正式轉換                     | `renew-demo-supply-expiry.ts` (`camelWire`, `callJson`), `test-harness.ts` (`deepToSnakeCase`)                                                                      | 舊版在 `deepToSnakeCase` harness 上 `status=failed`, `failureCode=SESSION_IDENTITY_MISMATCH`, `mutationCount=0`, `sessionRevoked=false`, `harnessSessionStillActive=true` → 修正版離線與真實 API raw 模式皆通過   | `OLD_CANDIDATE_REPRO` exit 0（斷言舊版失敗）；`vitest run tests/unit/demo-supply-renewal-20261226` exit 0 (2 files, 26/26 pass, 0 skip)；實機 `dry-run.json`/`apply-first.json`/`apply-rerun.json`                                      | 共享 dev 實際執行待 Phase 2                            |
| 審查必修 2：身分核對失敗仍撤銷工作階段                                      | `renew-demo-supply-expiry.ts` (核對前自 `tokenReply` 與 `identity.sessionId` 記錄 `sessionId`)                                                                      | 舊版實跑後 DB session 仍 `active` → 修正版 `SESSION_IDENTITY_MISMATCH` 時 `session.revoked=true`, `revokeVerified=true`, `harness.sessionActive()=false`；實機兩座 DB `iam.identity_sessions` active 計數皆為 `0` | 26/26 pass（含 Finding 2 專測）；實機 `drts_main_active_sessions=0`, `drts_resume_active_sessions=0`                                                                                                                                    | 無                                                     |
| 審查必修 3：失敗後 `transientlyPendingReview` 依 `afterSnapshot` 決定       | `renew-demo-supply-expiry.ts` (`TransientPendingReviewState`, `inspectExclusivityPendingState`, `aggregateTransientPendingState`)                                   | 舊版 `d2` 誤報 `false`、`d4` 誤報 `true` → 修正版 `submit-review` 遺失回應報 `true`、`approve` 遺失回應報 `false`、讀回失敗報 `"unknown"`（`vehicles[]` 與 `failure` 兩處一致）                                   | 26/26 pass（Finding 3a/3b/3c）；實機 `resume-d3-first.json` 兩處皆為 `true`                                                                                                                                                             | 無                                                     |
| 審查必修 4：目標車停在 `pending_review` 時可安全接續                        | `renew-demo-supply-expiry.ts` (`validatePreExecutionInventory`, `loadResumeBeforeDemoFromReceiptFile`), `shared-dev-demo-supply-renewal.yml` (`resume_from_run_id`) | 舊版 `d3` 重跑被拒且 `reviewerId=null` → 修正版僅針對三台目標車在符合 8 項嚴格條件時補 step-up 與 `approve` 並還原 `reviewerId`；其餘 6 種待審情境皆 0 寫入拒絕                                                   | 26/26 pass（Finding 4 正向 d2/d3、dry-run 接續、6 種拒絕案例與收據讀取）；實機 `resume-d3-recovered.json` (`mutationCount=9`, `resumed_approve`, `reviewerId="platform-admin-demo-001"`, `dispatchableFlag=true`)；YAML parse `YAML_OK` | 共享 dev 接續流程僅在必要時由 Phase 2 人工觸發         |
| 審查必修 5：`beforeDemo`/`afterDemo` 完整去識別化與非示範 `reviewerId` 阻擋 | `renew-demo-supply-expiry.ts` (`KNOWN_DEMO_VALUES`, `deidentifyDemo*`, `NON_DEMO_REVIEWER_ID`)                                                                      | 舊版原樣輸出 `plateNo`/`policyNo`/`approvedBy`/`reviewerId` → 修正版僅保留已知示範值，其餘雜湊為 `sha256:<12-hex>`；非示範 `reviewerId` 以 `NON_DEMO_REVIEWER_ID` 拒寫（0 寫入且不回顯原文）                      | 26/26 pass（Finding 5a/5b + `official-expiry-2027.test.ts` 雜湊收據評估案例）                                                                                                                                                           | 共享 dev 實際欄位是否為示範值待 Phase 2 `dry-run` 核對 |
| 驗收 1. 執行前後正式 API 讀回、去識別化收據與版本綁定                       | `renew-demo-supply-expiry.ts`, `shared-dev-demo-supply-renewal.yml`                                                                                                 | 離線與本機真實 API+PG raw 模式皆通過                                                                                                                                                                              | `.local/demo-supply-renewal-20261226-verify-round2/README.md` (`dry-run.json`, `apply-first.json`, `apply-rerun.json`)                                                                                                                  | 需合併 `dev` 且避讓 R14/deploy-dev 後於共享 dev 實跑   |
| 驗收 2. 三台示範車合約、保單、專屬延至 `2036-12-31T23:59:59.000Z`           | `renew-demo-supply-expiry.ts` + `renew-demo-supply-expiry.test.ts`                                                                                                  | 本機真實 API+PG 12 筆寫入後讀回全數為目標日期                                                                                                                                                                     | `apply-first.json`: `status=succeeded`, `mutationCount=12`, 3 台 `completed`；`apply-rerun.json`: `mutationCount=0`, 3 台 `skipped`                                                                                                     | 共享 dev 實際資料尚未讀回／寫入                        |
| 驗收 3. `veh-demo-003` 保單過期、`veh-demo-002` 專屬待審                    | `validatePreExecutionInventory`, `verifyCounterexamplesUnchanged`, allowlist guards                                                                                 | 離線與本機真實 API+PG 皆驗證反例不變                                                                                                                                                                              | `apply-first.json` / `apply-rerun.json` / `resume-d3-recovered.json`: `counterexamples.verifiedUnchanged=true`                                                                                                                          | 共享 dev 實際資料尚未讀回                              |
| 驗收 4. 除到期日與系統時間戳外欄位不變、非目標車未變動                      | `verifyContractPreserved`, `verifyPolicyPreserved`, `verifyExclusivityPreserved`, `computeNonTargetDigests`                                                         | 離線與本機真實 API+PG 皆驗證欄位保留與非目標摘要相等                                                                                                                                                              | `apply-first.json`: `fieldsPreserved=true` (全項), `nonTargetIntegrity.unchanged=true`                                                                                                                                                  | 共享 dev 實際資料尚未讀回                              |
| 驗收 5. 只用正式 API、不直接寫 DB、不改到期判斷                             | 差異範圍僅限 4 個 `write_scopes`；無 `apps/**` 或 DB 操作                                                                                                           | `git status --short` 確認僅改動 4 個 `write_scopes` 內檔案                                                                                                                                                        | `eslint --max-warnings=0` exit 0；scoped strict `tsc --noEmit` exit 0；`prettier --check` exit 0                                                                                                                                        | 無                                                     |
| 驗收 6. 離線測試涵蓋中途失敗即停止、重跑跳過、清單不符拒絕                  | `tests/unit/demo-supply-renewal-20261226/renew-demo-supply-expiry.test.ts`                                                                                          | 全 21 案例通過（含 snake_case、身分不符撤銷、d2/d4/unknown 待審狀態、d2/d3 接續與 6 種拒絕、去識別化與非示範 `reviewerId` 阻擋）                                                                                  | `vitest run tests/unit/demo-supply-renewal-20261226` exit 0 (26/26 pass, 0 skip)                                                                                                                                                        | 無                                                     |
| 驗收 7. 以 `2027-01-02` 套用正式到期判斷，三台車皆未過期                    | `tests/unit/demo-supply-renewal-20261226/official-expiry-2027.test.ts`                                                                                              | 以真實 API+PG 產出的 `apply-first.json` 評估通過（三台皆 `eligible=true`, `blockedReasons=[]`, 必要 bucket 為 `true`；反例皆 `false`）                                                                            | `DEMO_SUPPLY_RENEWAL_RECEIPT_PATH=.../apply-first.json vitest run .../official-expiry-2027.test.ts` exit 0 (5/5 pass)；輸出 `official-expiry-2027-01-02.json`                                                                           | 共享 dev 真實收據待 Phase 2 workflow 自動評估          |
| 驗收 8. 獨立審查、CI 通過後合併 `dev`                                       | PR `#4786` → handoff `Claude`                                                                                                                                       | 待 `Claude` 複審與 hosted CI                                                                                                                                                                                      | 本輪推送新候選 SHA 後 handoff                                                                                                                                                                                                           | 合併前不得對共享 dev 執行 `apply`                      |
