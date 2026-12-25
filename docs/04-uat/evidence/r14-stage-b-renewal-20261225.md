# R14 Stage B 續期實跑失敗調查與回歸證據（2026-12-25）

> **結論摘要：B 段 run `51691883768`／job `159792053316` 結果為 `failure`，不得記為通過。**
> 根因歸類為 **測試程式缺陷**：Stage A `provisionSupply()` 核准司機送審後漏建司機車隊隸屬（`POST /api/admin/drivers/:driverId/fleet-affiliations`），且 Stage A 未核對 `SupplyReadinessService` 為 `ready`，導致 `SupplyReadinessService.evaluateDriverReadiness` 回傳 `DRIVER_AFFILIATION_MISSING` 並在 Stage B 觸發 `r14-stage-b:driver-pre-renewal-readiness-reasons-invalid`。
> **決定：不在 `1e57a54869ea6a17f5418d46a9ce986a2087b65e` 上重送 B 段。** 修正須先經獨立審查、CI 並合併 `dev`，進入新的不可變 `publish/*` 版本後重跑 A 段，跨真實 UTC 日後再於同一新版跑 B 段。

- **開發任務卡**：`R14-OWNED-SUPPLY-RENEWAL-HOSTED-CALLER-20261123-DEV-4`（owner `Gemini`，reviewer `Claude2`）
- **原交付與外部驗收卡**：`R14-OWNED-SUPPLY-RENEWAL-HOSTED-CALLER-20261123`（原候選與外部驗收保留不動）
- **產品／流程對照卡**：`BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025`（其最新 `next` 與 `.local/bureau-supply-renewal-acceptance-20261223/README.md` 僅記錄 00:11Z 送出與 00:13Z 執行中，尚無失敗結論）
- **差異核對**：`git diff 1e57a54869ea6a17f5418d46a9ce986a2087b65e..origin/dev` 在 `tests/e2e/owned-referral-business-journey/r14-approved-renewal.ts`、`tests/e2e/owned-referral-business-journey/owned-business.spec.ts`、`tests/unit/owned-referral-business-journey/r14-approved-renewal.test.ts` 三檔為 **0 diff**。
- **開工基底**：`origin/dev` `bde55b162bba97ddde78918c77f9175c41dd8897`（開工時自 `cbb92f555` 快轉）。
- **環境與限制**：本輪未修改 `ci-integ.yml`、`apps/**` 或部署設定，未操作資料庫，未在本 VM 啟動任何服務或容器，未送出或重跑任何 hosted workflow。證據檔不含權杖、cookie 或真實個資。

---

## 1. Hosted Run 與成品資訊

| 欄位                | 數值／內容                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| Workflow run        | `51691883768`（`CI (integration trunk)`，`publish/v2026.12.24.0`，結論 `failure`）             |
| Job                 | `159792053316`（`owned-referral-business-journey`，結論 `failure`）                            |
| Definition / SHA    | `1e57a54869ea6a17f5418d46a9ce986a2087b65e`（前後五服務 revision 與 100% 流量皆相同）           |
| 對應 Stage A run    | `51599072036`（`publish/v2026.12.24.0`，`1e57a54869ea6a17f5418d46a9ce986a2087b65e`）           |
| 目標車司／原送審    | `drv_7a3c6a09-e2c7-4917-91c8-a988f29be5b6` / `veh_a534d9c0-1f1a-4726-b872-4dd5568abdd2`        |
| Artifact 名稱 / ID  | `owned-referral-business-1e57a54869ea6a17f5418d46a9ce986a2087b65e-51691883768` (`17811174601`) |
| Artifact ZIP 大小   | `6,213` bytes                                                                                  |
| Artifact ZIP SHA256 | `b3fd73b19797f54e89d608c7fb9a65e3aa9ecf6df9cd8eb6ea4c5115fe7a306b`                             |

### 成品內 6 個檔案的 SHA256

| 檔案                                        | SHA256                                                             |
| ------------------------------------------- | ------------------------------------------------------------------ |
| `journey-evidence.json`                     | `a27daa9827842e5ec01b4d59baa628a276f6a8dde91a47dba47498dfe523998e` |
| `booking-write-journal.json`                | `c2da9cd8d8ac648c3b719ffb371917c1cd1dcce48d44a88a0047164ef6892928` |
| `cancellations/run-finalization-facts.json` | `eb7d1cc5e70c6045b230ff44bdf91bc0995ca26c177c23649cc7979109db0186` |
| `TEN03-06-custody.json`                     | `d724fc1f2aa271b0ca187792a37336abae49763c94c9ad5cb23a14c768041e24` |
| `runtime-before.json`                       | `a6d724c9c60956b94a90db33f4e0b80469330a3c410d438551cd5e6ff89dd7a1` |
| `runtime-after.json`                        | `a6d724c9c60956b94a90db33f4e0b80469330a3c410d438551cd5e6ff89dd7a1` |

`runtime-before.json` 與 `runtime-after.json` 摘要相同，亦與 Stage A `51599072036` 記錄的五服務摘要一致（`drts-dev-api-00394-jhf`、`drts-dev-platform-admin-web-00257-72r`、`drts-dev-ops-console-web-00258-hqd`、`drts-dev-fleet-partner-portal-web-00257-99z`、`drts-dev-referral-embed-web-00257-ckt`，皆 100% 流量於 `1e57a548`）。

---

## 2. 時間排除逾時與失敗位置

| 步驟                                                                  | 結論      | 時間（UTC）              | 耗時   |
| --------------------------------------------------------------------- | --------- | ------------------------ | ------ |
| Job `159792053316` 整體                                               | `failure` | `00:12:31Z -> 00:15:37Z` | 3m 06s |
| Step 7 `Discover and validate prior official owned R14 supply target` | `success` | `00:12:45Z -> 00:13:01Z` | 16s    |
| Step 10 `Bind the five existing live services`                        | `success` | `00:13:21Z -> 00:13:28Z` | 7s     |
| Step 19 `Execute one owned synthetic same-order business lifecycle`   | `failure` | `00:14:32Z -> 00:15:23Z` | 51s    |
| Step 20 `Verify all five runtime revisions stayed unchanged`          | `success` | `00:15:23Z -> 00:15:28Z` | 5s     |
| Step 21 `Preserve only this consumer's allowlisted evidence`          | `success` | `00:15:28Z -> 00:15:29Z` | 1s     |

- **排除逾時**：旅程單測上限為 20 分鐘、job 上限為 30 分鐘；實際 Step 19 僅 51 秒、job 總長 3 分 06 秒，非逾時失敗。
- **第一個失敗代碼**：`r14-stage-b:driver-pre-renewal-readiness-reasons-invalid`（`tests/e2e/owned-referral-business-journey/r14-approved-renewal.ts:1251` -> `protocol.ts:133`）。
- **最後一個成功階段**：
  - `journey-evidence.json` 事件：`owned-public-Demo-order-created`（`orderId: 64d6bd14-6c31-44f4-81e6-79968c312221`）。
  - `runR14StageBRenewalLifecycle` 內部：第 1 步（Fleet／Admin session 驗證）、第 2 步（`restoreDriverAvailable`）與第 3 步（續期前核對）中至 `r14-stage-b:vehicle-affiliation-expiry-provenance-invalid`（`r14-approved-renewal.ts:1236-1239`）皆已通過；停在 **續期前核對（司機 readiness 原因檢查）**，尚未進入第 4 步（候選名單負向對照與 403 `DRIVER_CERT_INVALID` 探測）、第 5 步（三件續期送審）、第 6 步（續期後核對）或第 7 步（重新派車）。

---

## 3. 已送出寫入與清理結果

- **`uiMutationAttempts`**：`[]`（**0 筆續期寫入**；`r14StageB: null`，未進入 `/supply/renewals/new` 或 `/supply-review/*`）。
- **`booking-write-journal.json`**：1 筆自有合成訂單（`state: "acknowledged"`，`orderId: 64d6bd14-6c31-44f4-81e6-79968c312221`，`quoteId: 40f59e61-34da-4420-8294-2d88bca26dee`，`idempotencyKey: 03738afa-86a4-4ff6-8bce-19e6bf1dbfa7`，`bodySha256: 5ea6901e9c9a09820a3f5aab5a376d331aaa8e67d8586c3c854764f39891871f`；該筆已完成正常終結，無 `ack_unknown`）。
- **其他狀態操作**：`restoreDriverAvailable` 將目標司機 `workState` 設為 `available`（Stage B 清理時已設回 `offline`）。
- **司機裝置綁定與邀請**：`deviceId: null`、`bindingId: null`、`invitationIssued: false`（未發行邀請，未建立裝置綁定）。
- **清理結果**（`cancellations/run-finalization-facts.json`：`status: "finalized"`，`cleanupErrors: []`，`wholeRunPassed: false`，`unresolved: ["run-failed"]`）：
  - `own-order-normal-terminalization`：`cleaned`（`ownerTerminal: true`，`taskId: null`，`assignmentId: null`）
  - `own-synthetic-driver-offline`：`cleaned`
  - `own-Fleet-session-key-entry-cleanup`：`cleaned`
  - `own-Referral-session-self-revoked`：`cleaned`
  - `own-Ops-session-self-revoked`：`cleaned`
  - `own-Admin-session-revoked`：`cleaned`
  - `browser-context-closed`：`cleaned`
  - `supplemental-custody-persist`：`cleaned`（`written`）

---

## 4. 根因歸類與源碼依據

**歸類：測試程式缺陷（Test program defect）**

1. `SupplyReviewService.approveSubmission`／`RegulatoryRegistryService.provisionFromSubmission` 在車輛核准時會建立 `fleet.vehicle_fleet_affiliations`，但司機首次核准不會自動建立 `admin.phase1_driver_fleet_affiliations`。既有測試均明確呼叫 `POST /api/admin/drivers/:driverId/fleet-affiliations` 建立司機車隊隸屬（見 `tests/e2e/E2E-019-fleet-supply-onboarding.sh:274-279` 與 `tests/e2e/pax-review-shared-order/noncore-travel-fixture.ts:354-366`）。
2. `tests/e2e/owned-referral-business-journey/owned-business.spec.ts` 的 `provisionSupply()` 遺漏呼叫 `POST /api/admin/drivers/:driverId/fleet-affiliations`，且 `runExistingR14("provision")`（Stage A）從未檢查 `readDriverReadiness`／`readVehicleReadiness` 是否為 `state === "ready"` 與 `reasonCodes: []`。
3. `SupplyReadinessService.evaluateDriverReadiness`（`apps/api/src/modules/fleet-partner/supply-readiness.service.ts:418-420`）因此在 Stage A 當日與 Stage B 次日皆確定性地加入 `"DRIVER_AFFILIATION_MISSING"`。
4. `r14-approved-renewal.ts:1012-1015,1251` 的 `ALLOWED_EXPIRED_DRIVER_READINESS_REASONS` 嚴格只允許 `DRIVER_LICENSE_EXPIRED` 與 `DRIVER_REGISTRATION_EXPIRED`，因此必然拋出 `r14-stage-b:driver-pre-renewal-readiness-reasons-invalid`。即使放寬續期前檢查（本卡禁止放寬），續期後 `driverReadinessAfter`（`r14-approved-renewal.ts:1741`）要求 `state === "ready"` 且 `reasonCodes.length === 0`，仍會因 `profile_correction` 不建隸屬而失敗。
5. **觀測限制說明**：hosted `journey-evidence.json` 只留存彙總失敗代碼 `r14-stage-b:driver-pre-renewal-readiness-reasons-invalid`，未留存 API 原始 readiness JSON。因此「線上回傳包含 `DRIVER_AFFILIATION_MISSING`」是透過源碼分支排除法加上正式服務（`SupplySubmissionService`、`SupplyDocumentService`、`SupplyReviewService`、`RegulatoryRegistryService`、`SupplyReadinessService`）的離線重現直接證明。
6. **架構備註（不改產品碼）**：`docs/02-architecture/phase1_delta_sa_supply_eligibility_mobile_reporting_20260619.md` §4.8 第 5 點描述核可時建立 driver／vehicle fleet affiliation；現行系統與 E2E 慣例由平台管理 API `POST /api/admin/drivers/:driverId/fleet-affiliations` 另行建立。本卡依界線不修改 `apps/**`，亦不將此歸咎於 `BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025` 的續期實作。

---

## 5. 是否在同版 `1e57a548` 重送 B 段

**決定：不重送。**

| 條件                                                     | 狀態                                               |
| -------------------------------------------------------- | -------------------------------------------------- |
| 原因確定是暫時性環境問題                                 | **不成立**（確定性測試程式缺陷，重送必定再次失敗） |
| 沒有建立任何續期送件                                     | 成立（`uiMutationAttempts: []`）                   |
| 共享 dev 仍是 `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | 成立（run 前後皆同版）                             |
| `publish/v2026.12.24.0` 無其他進行中 `ci-integ`          | 成立（`51691883768` 已完成）                       |
| BUREAU 卡沒有重送                                        | 成立                                               |
| 能在 `02:10Z` 前送出                                     | 無需評估（首項條件已不成立）                       |

---

## 6. 修正內容與 §0.7 驗證對照表

### 修正範圍（嚴格限於 4 個 `write_scopes`，未放寬任何既有判定）

1. `tests/e2e/owned-referral-business-journey/r14-approved-renewal.ts`：新增匯出 `assertR14StageAReadinessReady`；未更動 `ALLOWED_EXPIRED_DRIVER_READINESS_REASONS` 或任何 Stage B 到期／同車同司機／同版檢查。
2. `tests/e2e/owned-referral-business-journey/owned-business.spec.ts`：
   - 在 `provisionSupply()` 司機核准後呼叫 `adminControl("/admin/drivers/:driverId/fleet-affiliations", { method: "POST", body: { fleetPartnerId: FLEET, affiliationType: "contracted_under", effectiveFrom, effectiveUntil, driverGroupId: null } })` 並核對回傳欄位。
   - 在 `runExistingR14("provision")` Stage A 並行讀取司機／車輛 readiness 並以 `assertR14StageAReadinessReady` 強制要求皆為 `ready` 且無任何原因碼。
3. `tests/unit/owned-referral-business-journey/r14-approved-renewal.test.ts`：新增以 AST 抽取真實 `provisionSupply()` 並接正式 `createFleetFixture()` 服務之最小重現與回歸測試、Stage A／B 嚴格拒絕負向對照，以及 `stageABindings` 補上 `assertR14StageAReadinessReady` 與 readiness `call` mock。
4. `docs/04-uat/evidence/r14-stage-b-renewal-20261225.md`：本證據文件。

| Finding／驗收項                                                 | 原始碼依據與修改位置                                                                                                                           | 舊版重現 → 修正版結果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 命令、退出碼、執行版本與證據                                                                                                                                                                                                                                                                                                                                                                                                                | 未驗項與限制                                                                                    |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Stage A 司機缺車隊隸屬導致 Stage B `DRIVER_AFFILIATION_MISSING` | `owned-business.spec.ts` `provisionSupply()` & `runExistingR14("provision")`；`r14-approved-renewal.ts` `assertR14StageAReadinessReady`        | **`1e57a548` RED**：`R14_TEST_CALLER_GIT_REF=1e57a548...` 實跑正式服務後 `driverReadinessStageA` 回傳 `{ state: "not_ready", reasonCodes: ["DRIVER_AFFILIATION_MISSING"] }`，先後確認拋出 `r14-stage-a:driver-readiness-not-ready` 與精確 `reasonCodes` 不符（exit 1）→ **修正版 GREEN**：Stage A 皆 `ready` / `[]`；推進時鐘至隔日 UTC `2026-12-25T00:15:00.000Z` 後 `driverReadinessStageB` 精確為 `["DRIVER_LICENSE_EXPIRED", "DRIVER_REGISTRATION_EXPIRED"]` 且通過 `runR14StageBRenewalLifecycle` 全部續期前核對 | `R14_TEST_CALLER_GIT_REF=1e57a54869ea6a17f5418d46a9ce986a2087b65e timeout 120s pnpm exec vitest run tests/unit/owned-referral-business-journey/r14-approved-renewal.test.ts -t "provisions Stage A supply with durable own-fleet driver affiliation" --maxWorkers=1`（exit 1）；修正後 `timeout 180s pnpm exec vitest run tests/unit/owned-referral-business-journey/r14-approved-renewal.test.ts --maxWorkers=2`（**55/55 pass，exit 0**） | 本機使用 repo 既有記憶體 repository 與假時鐘；尚未在共享 dev 與 PostgreSQL 上跑新版 Stage A / B |
| 不得放寬到期拒派／Stage A readiness 拒絕保護                    | `r14-approved-renewal.ts` `ALLOWED_EXPIRED_DRIVER_READINESS_REASONS` 未改、`assertR14StageAReadinessReady`                                     | 負向對照確認：`DRIVER_AFFILIATION_MISSING` / `VEHICLE_AFFILIATION_MISSING` 在 Stage A 被拒；`["DRIVER_LICENSE_EXPIRED", "DRIVER_REGISTRATION_EXPIRED", "DRIVER_AFFILIATION_MISSING"]` 在 Stage B 仍拋 `r14-stage-b:driver-pre-renewal-readiness-reasons-invalid`                                                                                                                                                                                                                                                      | 併入上述 `r14-approved-renewal.test.ts`（55/55 pass，exit 0）                                                                                                                                                                                                                                                                                                                                                                               | 無                                                                                              |
| 既有 `owned-referral-business-journey` 與 API 契約回歸          | `protocol.test.ts`、`exact-run-recovery.test.ts`、`r10-operations-downloads.test.ts`、`r14-stage-b-registry-contract.test.ts`、Python unittest | 全數通過（`r14-approved-renewal.test.ts` 首次整批跑時因新測試 `createStageBPorts()` 解構筆誤失敗 1 項，已修正並重跑 55/55 pass）                                                                                                                                                                                                                                                                                                                                                                                      | `protocol.test.ts` 180/180、`exact-run-recovery.test.ts` 105/105、`r10-operations-downloads.test.ts` 13/13（exit 0；該次整批總計 352/353，隨後單檔重跑 `r14-approved-renewal.test.ts` 55/55 exit 0）；`pnpm --filter @drts/api exec vitest run tests/unit/r14-stage-b-registry-contract.test.ts --maxWorkers=1` 10/10 exit 0；Python `unittest discover` 50/50 exit 0                                                                       | 同版 hosted A / B 待合併後執行                                                                  |
| 靜態檢查（ESLint / Prettier / TypeScript）                      | 本卡 4 檔                                                                                                                                      | ESLint (`--max-warnings=0`) exit 0；Prettier (`--check`) 4 檔通過；scoped `tsc --noEmit`（繼承根目錄嚴格設定，涵蓋本卡 3 個 TS 檔）exit 0；**全 repo `tsc -p tsconfig.json --noEmit` 本機兩次逾時（240s／600s，exit 124，VM load ~20），未於本機通過，交由 handoff 後 hosted `ci-integ` `typecheck` 驗證**                                                                                                                                                                                                            | 見下方 §8 最終檢查紀錄                                                                                                                                                                                                                                                                                                                                                                                                                      | 全 repo `tsc` 與完整 monorepo `typecheck` 待 hosted CI                                          |

---

## 7. 接回原卡與 BUREAU 卡

- **回報 `R14-OWNED-SUPPLY-RENEWAL-HOSTED-CALLER-20261123`**：
  - `51691883768`／`159792053316` 失敗於 `r14-stage-b:driver-pre-renewal-readiness-reasons-invalid`（測試程式缺陷：Stage A 漏建司機車隊隸屬與 readiness 檢查），0 筆續期寫入且已清理，**未在 `1e57a548` 重送**。
  - `same_release_expiry_denial_and_renewal_dispatch_result_recorded` **不可登錄**，必須等本卡修正經 `Claude2` 獨審與 CI 通過合併 `dev`、進入新的不可變 `publish/*` 版本後，於該新版重跑 Stage A，跨真實 UTC 日後再跑同版 Stage B，由兩段真實收據登錄。
- **回報 `BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025`**：
  - 本次 `51691883768` 尚未進入續期 UI 或核准 API，**未發現續期產品碼缺陷**（不需改 `apps/`）；請沿用「未在 `1e57a548` 重送」結論，待含本卡合併 SHA 的新發布版完成同版 A、B 段實跑後再接續核對 `bureau_existing_supply_renewal_same_release_hosted_walkthrough`。
- **禁止動作**：不要在不含本卡修正的發布版本上先跑 Stage A。

---

## 8. 最終檢查紀錄

執行環境：本機 VM（load average ~20.13，31 GiB RAM，0 B swap；`node_modules` 連至 canonical root；工作樹基底 `bde55b162bba97ddde78918c77f9175c41dd8897`）。

| 檢查項目                                   | 命令（摘要）                                                                                                                                                                                                                                                         | 退出碼／結果                                 | 備註                                                                                                                                       |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 修正前 RED 重現（`1e57a548`）              | `R14_TEST_CALLER_GIT_REF=1e57a54869ea6a17f5418d46a9ce986a2087b65e timeout 120s pnpm exec vitest run tests/unit/owned-referral-business-journey/r14-approved-renewal.test.ts -t "provisions Stage A supply with durable own-fleet driver affiliation" --maxWorkers=1` | exit `1`（預期 RED）                         | 實際回傳 `{ state: "not_ready", reasonCodes: ["DRIVER_AFFILIATION_MISSING"] }`（先前並確認拋出 `r14-stage-a:driver-readiness-not-ready`）  |
| 修正後 `r14-approved-renewal.test.ts`      | `timeout 180s pnpm exec vitest run tests/unit/owned-referral-business-journey/r14-approved-renewal.test.ts --maxWorkers=2`                                                                                                                                           | exit `0`（`55 passed`）                      | 含 Prettier 格式化後最終重跑確認（見本節末）                                                                                               |
| 相關旅程 Vitest 回歸                       | `protocol.test.ts` / `exact-run-recovery.test.ts` / `r10-operations-downloads.test.ts`                                                                                                                                                                               | exit `0`（各 `180/180`、`105/105`、`13/13`） | 首次整批 4 檔為 `352/353`（唯新測試解構筆誤，修正後單檔重跑 `55/55`）                                                                      |
| API 契約單測                               | `timeout 120s pnpm --filter @drts/api exec vitest run tests/unit/r14-stage-b-registry-contract.test.ts --maxWorkers=1`                                                                                                                                               | exit `0`（`10 passed`）                      | 通過                                                                                                                                       |
| Python 單元測試                            | `timeout 120s env PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests/unit/owned-referral-business-journey -p 'test_*.py' -v`                                                                                                                            | exit `0`（`50 passed`）                      | 通過                                                                                                                                       |
| Scoped TypeScript 嚴格檢查（本卡 3 TS 檔） | `timeout 120s env NODE_OPTIONS=--max-old-space-size=4096 pnpm exec tsc -p <scratch>/tsconfig.r14-dev4.json --noEmit`（`extends` 根目錄 `tsconfig.json`，`typeRoots` 指至 worktree `node_modules/@types`）                                                            | exit `0`（0 errors）                         | 首次未指定 `typeRoots` 回 `TS2688`，補上後通過；繼承 `strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`isolatedModules` |
| 全 repo Root TypeScript                    | `timeout 240s env NODE_OPTIONS=--max-old-space-size=6144 pnpm exec tsc --noEmit` 及 `timeout 600s ... --incremental false --extendedDiagnostics`                                                                                                                     | 兩次皆 exit `124`（逾時，無輸出）            | **未於本機通過**；交由 handoff 後 hosted `ci-integ` 的 `typecheck` job 驗證                                                                |
| ESLint（`--max-warnings=0`）               | `timeout 120s pnpm exec eslint --max-warnings=0 tests/e2e/owned-referral-business-journey/r14-approved-renewal.ts tests/e2e/owned-referral-business-journey/owned-business.spec.ts tests/unit/owned-referral-business-journey/r14-approved-renewal.test.ts`          | exit `0`                                     | 通過（0 errors、0 warnings）                                                                                                               |
| Prettier（4 檔）                           | `timeout 120s pnpm exec prettier --check <本卡 4 檔>`                                                                                                                                                                                                                | exit `0`                                     | 通過                                                                                                                                       |

_以上 Prettier、ESLint（`--max-warnings=0`）與 `r14-approved-renewal.test.ts`（`55 passed`）均於最終編輯後重新執行並確認 exit 0。_
