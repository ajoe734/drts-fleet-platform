# R14 Stage B 續期實跑失敗調查與回歸證據（2026-12-25）

> **結論摘要：B 段 run `51691883768`／job `159792053316` 結果為 `failure`，不得記為通過；續期寫入為 0 筆。**
> 主因歸類為 **產品缺陷**：FR-SUP-009 要求司機送審核准時在同一交易建立司機車隊隸屬，但在 `1e57a54869ea6a17f5418d46a9ce986a2087b65e` 上，產品只建立了車輛隸屬、未建立司機隸屬，導致 `SupplyReadinessService` 回傳 `not_ready` / `DRIVER_AFFILIATION_MISSING` 並在 Stage B 觸發 `r14-stage-b:driver-pre-renewal-readiness-reasons-invalid`。產品修正已另行由 `BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025-DEV-3` 落地並合併至 `dev`（完整合併 SHA：`12cc4a85f72aa1914434cbc6b10d7c60dc0ef238`，候選 `68607e6582d0fee5a279b31867ed3a08c0141e47`，PR `#4601`，`Claude2` 獨審核准）。本卡（`DEV-4`）仍不修改產品碼（`apps/**`）。
> 另列 **測試缺口**：Stage A 未核對司機車隊隸屬與 readiness；且 `tests/e2e/pax-review-shared-order/noncore-travel-fixture.ts` 原本在核准後以管理端 POST 手動補建隸屬，在 `12cc4a85f` 合併後會造成重複隸屬。本輪已移除兩處手動補建，改為讀回確認恰有一筆有效隸屬，並補齊 A 段 readiness 接線負向測試與白名單 `reasonCodes` 觀測紀錄。
> **重跑界線：不在 `1e57a548` 或未同時含 `12cc4a85f` 與本卡合併提交的版本上重跑 A 段。** 共享 dev 版本須同時包含 `BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025-DEV-3`（`12cc4a85f72aa1914434cbc6b10d7c60dc0ef238`）與本卡合併提交後，才由原卡 `R14-OWNED-SUPPLY-RENEWAL-HOSTED-CALLER-20261123` 重跑 A 段，跨真實 UTC 日後再跑同版 B 段。

- **開發任務卡**：`R14-OWNED-SUPPLY-RENEWAL-HOSTED-CALLER-20261123-DEV-4`（owner `Gemini`，reviewer `Claude2`，第 2 輪退修）
- **原交付與外部驗收卡**：`R14-OWNED-SUPPLY-RENEWAL-HOSTED-CALLER-20261123`（原候選與外部驗收保留不動）
- **產品修正卡**：`BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025-DEV-3`（已合併至 `origin/dev`，完整合併 SHA `12cc4a85f72aa1914434cbc6b10d7c60dc0ef238`；候選 SHA `68607e6582d0fee5a279b31867ed3a08c0141e47`，PR `#4601`）
- **產品／流程對照卡**：`BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025`
- **第 1 輪候選與退回**：`e0760822bb1bb61025d754caecf48ec6557efd14`（PR `#4588`，`Claude2` 退回，審查紀錄位於主檢出 `.local/r14-owned-supply-renewal-dev-4-review-claude2-e0760822b/README.md`）
- **第 2 輪基底**：沿 `e0760822bb1bb61025d754caecf48ec6557efd14` 普通 merge 最新 `origin/dev`（`eed842335b53e4a2df575f59b594ae375a54830d` -> merge commit `5572bab67c327aac8094764f4571f4f8a5863b5a`），已以 `git merge-base --is-ancestor` 驗證同時包含 `12cc4a85f72aa1914434cbc6b10d7c60dc0ef238` 與 `e0760822bb1bb61025d754caecf48ec6557efd14`。
- **差異核對（第 1 輪開工）**：`git diff 1e57a54869ea6a17f5418d46a9ce986a2087b65e..bde55b162` 在 R14 原三檔為 **0 diff**。
- **界線與限制**：本輪未修改 `ci-integ.yml`、`apps/**`、`protocol.ts` 或部署設定，未操作資料庫，未觸發或重跑任何 hosted workflow，未部署，未登錄驗收。證據檔不含權杖、cookie 或真實個資。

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
- **第一個失敗代碼**：`r14-stage-b:driver-pre-renewal-readiness-reasons-invalid`（`1e57a548` 版本 `tests/e2e/owned-referral-business-journey/r14-approved-renewal.ts:1251` -> `protocol.ts:133`；本輪新增觀測紀錄後移至同區塊對應行）。
- **最後一個成功階段**：
  - `journey-evidence.json` 事件：`owned-public-Demo-order-created`（`orderId: 64d6bd14-6c31-44f4-81e6-79968c312221`）。
  - `runR14StageBRenewalLifecycle` 內部：第 1 步（Fleet／Admin session 驗證）、第 2 步（`restoreDriverAvailable`）與第 3 步（續期前核對）中至 `r14-stage-b:vehicle-affiliation-expiry-provenance-invalid` 皆已通過；停在 **續期前核對（司機 readiness 原因檢查）**，尚未進入第 4 步（候選名單負向對照與 403 `DRIVER_CERT_INVALID` 探測）、第 5 步（三件續期送審）、第 6 步（續期後核對）或第 7 步（重新派車）。

---

## 3. 已送出寫入與清理結果

- **`uiMutationAttempts`**：`[]`（**0 筆續期寫入**；`r14StageB: null`，未進入 `/supply/renewals/new` 或 `/supply-review/*`）。
- **`booking-write-journal.json`**：1 筆自有合成訂單（`state: "acknowledged"`，`orderId: 64d6bd14-6c31-44f4-81e6-79968c312221`，`quoteId: 40f59e61-34da-4420-8294-2d88bca26dee`，`idempotencyKey: 03738afa-86a4-4ff6-8bce-19e6bf1dbfa7`，`bodySha256: 5ea6901e9c9a09820a3f5aab5a376d331aaa8e67d8586c3c854764f39891871f`；該筆已完成正常終結，無 `ack_unknown`）。
- **其他狀態操作**：`restoreDriverAvailable` 將目標司機 `workState` 設為 `available`（Stage B 清理時已設回 `offline`）。
- **司機裝置綁定與邀請**：`deviceId: null`、`bindingId: null`、`invitationIssued: false`（未發行邀請，未建立裝置綁定）。
- **對帳影響說明**：經核准建立的合成司機會留在 `fleet-demo-001` 的司機清單中，其完成訂單可能計入該車隊對帳單。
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

### 4.1 主因：產品缺陷（Product defect）

| 正式條文                 | 規定                                                                      |
| ------------------------ | ------------------------------------------------------------------------- |
| SA 20260619 §4.8 第 5 點 | 核可時須在單一交易內建立 driver／vehicle fleet affiliation                |
| SA §4.12 FR-SUP-009      | 核可後建立 driver affiliation                                             |
| SD 20260619 §5.1         | `approveSubmission` 交易內執行 `affiliationService.provisionAffiliations` |
| SD §11.3、§13 第 3 點    | E2E-019 核可後 affiliations created；完成定義要求 affiliation 可追溯      |

- **修正前產品行為（`1e57a548`）**：`regulatory-registry.service.ts:1382-1389,1428` 核准時僅建立 `vehicleAffiliation`；`supply-review.service.ts:898-902` 僅寫入 `vehicleAffiliations`；`createDriverFleetAffiliation` 僅有管理端 controller 一個呼叫者。
- **最小重現**：見 `.local/r14-owned-supply-renewal-dev-4-review-claude2-e0760822b/README.md`（探針 `product.py`，沿用 `e0760822b` 測試，僅移除手動補建隸屬步驟）：在修正前產品碼下核准 `driver_onboarding` 送審後，送審狀態為 `approved`、司機隸屬 **0 筆**、車輛隸屬 **1 筆**、司機不在車隊司機清單中、`SupplyReadinessService` 司機 readiness 回傳 `not_ready` / `["DRIVER_AFFILIATION_MISSING"]`，車輛為 `ready`。
- **應修改／已修改之產品檔案**（由 `BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025-DEV-3` 完成，完整合併 SHA：`12cc4a85f72aa1914434cbc6b10d7c60dc0ef238`，候選 `68607e6582d0fee5a279b31867ed3a08c0141e47`，PR `#4601`，`Claude2` 獨審核准）：
  - `apps/api/src/modules/regulatory-registry/regulatory-registry.service.ts`
  - `apps/api/src/modules/fleet-partner/supply-review.service.ts`
  - `apps/api/src/modules/fleet-partner/supply-submission.repository.ts`
  - `apps/api/src/modules/fleet-partner/fleet-partner.repository.ts`
  - `apps/api/src/modules/fleet-partner/fleet-partner.service.ts`
- **本卡界線**：`R14-OWNED-SUPPLY-RENEWAL-HOSTED-CALLER-20261123-DEV-4` 仍不修改 `apps/**`。

### 4.2 另列測試缺口（Test gaps）

1. **Stage A 未核對隸屬與 readiness**：`owned-business.spec.ts` 原 `provisionSupply()` 與 `runExistingR14("provision")` 均未確認司機於 `fleet-demo-001` 恰有一筆有效隸屬，也未呼叫 `readDriverReadiness`／`readVehicleReadiness` 驗證皆為 `ready`／`[]`，因此產品缺陷在 Stage A 當日未被攔截，延遲至 Stage B 次日才以 `r14-stage-b:driver-pre-renewal-readiness-reasons-invalid` 失敗。
2. **第 1 輪誤以管理端 POST 補建遮蔽產品缺陷**：`e0760822b` 曾在 `provisionSupply()` 補呼叫 `POST /admin/drivers/:driverId/fleet-affiliations`；在 `12cc4a85f` 合併後會造成司機重複隸屬，本輪已徹底移除（不留開關或備用分支）。
3. **`noncore-travel-fixture.ts` 同類補建**：`tests/e2e/pax-review-shared-order/noncore-travel-fixture.ts:354-366` 原本在司機核准後亦呼叫 `POST admin/drivers/:driverId/fleet-affiliations` 並註解核准不含隸屬。在 `12cc4a85f` 合併後會產生重複隸屬，本輪已依必修 4 移除並改為讀回確認唯一有效隸屬。
4. **觀測限制說明**：hosted `51691883768` 的 `journey-evidence.json` 未留存 readiness `reasonCodes`；本輪已在 A、B 兩段判定 readiness 前新增僅含白名單 `SupplyReadinessReasonCode` 的觀測事件（非白名單／類權杖字串會轉為 `UNALLOWLISTED`，絕不外洩）。

---

## 5. 是否在同版 `1e57a548` 重送 B 段與重跑界線

**決定：不重送。**

| 條件                                                     | 狀態                                           |
| -------------------------------------------------------- | ---------------------------------------------- |
| 原因確定是暫時性環境問題                                 | **不成立**（確定性產品缺陷，重送必定再次失敗） |
| 沒有建立任何續期送件                                     | 成立（`uiMutationAttempts: []`）               |
| 共享 dev 仍是 `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | 成立（run 前後皆同版）                         |
| `publish/v2026.12.24.0` 無其他進行中 `ci-integ`          | 成立（`51691883768` 已完成）                   |
| BUREAU 卡沒有重送                                        | 成立                                           |
| 能在 `02:10Z` 前送出                                     | 無需評估（首項條件已不成立）                   |

**重跑界線**：共享 dev 的版本**必須同時包含** `BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025-DEV-3` 的合併提交（`12cc4a85f72aa1914434cbc6b10d7c60dc0ef238`）**與本卡的合併提交**，才由原卡 `R14-OWNED-SUPPLY-RENEWAL-HOSTED-CALLER-20261123` 重跑 A 段，跨過真實 UTC 日後再跑同版 B 段。本卡不觸發工作流程、不部署、不登錄驗收。

---

## 6. 第 2 輪修正內容、必修 3 變異驗證與 §0.7 對照表

### 修正範圍（嚴格限於 5 個 `write_scopes`，未放寬到期拒派／同車同司機／同版判定）

1. `tests/e2e/owned-referral-business-journey/r14-approved-renewal.ts`：
   - 新增 `R14_ALLOWLISTED_READINESS_REASON_CODES`、`R14ReadinessObservation`、`formatR14AllowlistedReadinessCode` 與 `assertR14DriverFleetAffiliationUniqueActive`（0 筆拋 `r14-stage-a:driver-affiliation-missing`、多於 1 筆拋 `r14-stage-a:driver-affiliation-duplicate`、格式錯誤拋固定代碼）。
   - `assertR14StageAReadinessReady` 與 `runR14StageBRenewalLifecycle` 在判定 readiness **之前** 透過可選 `onReadinessObserved` 回呼紀錄白名單內 `reasonCodes`。
   - 未更動 `ALLOWED_EXPIRED_DRIVER_READINESS_REASONS` 或任何到期／同車同司機／同版檢查。
2. `tests/e2e/owned-referral-business-journey/owned-business.spec.ts`：
   - 移除 `provisionSupply()` 內手動 `POST /admin/drivers/:driverId/fleet-affiliations` 與其專屬檢查／事件；改為核准後以既有 `GET /admin/fleet-partners/${FLEET}/drivers` 讀回並呼叫 `assertR14DriverFleetAffiliationUniqueActive` 驗證恰有一筆有效隸屬（同時涵蓋第一組與共用同一函式的第二組供給）。
   - 在 `runExistingR14` 內加入 `recordR14Readiness` 寫入 `evidence.events`，並傳給 `assertR14StageAReadinessReady` 與 `runR14StageBRenewalLifecycle`。
3. `tests/e2e/pax-review-shared-order/noncore-travel-fixture.ts`：
   - 依 `origin/dev` 重核行號（第 354–366 行），刪除核准後 `POST admin/drivers/:driverId/fleet-affiliations` 與上方說明核准不含隸屬的註解。
   - 比照 `tests/e2e/fleet-human-role-hosted/fleet-human-roles.ts:799-840`，改用 `GET admin/fleet-partners/:fleetPartnerId/drivers` 搭配 `isDriverAffiliationCurrentlyActive` 讀回確認恰有一筆有效 `contracted_under` 隸屬；後面的司機與車輛 readiness 斷言維持不變。
4. `tests/unit/owned-referral-business-journey/r14-approved-renewal.test.ts`：
   - `provisionSupply` AST 整合測試改接含 `fleetPartnerService` 之 `SupplyReviewService`（對齊 `FleetPartnerModule` 實際 DI，不改共享 fixture 檔），移除手動補建 stub，新增 `GET /admin/fleet-partners/:fleetPartnerId/drivers` handler，並同時實測 **第一組與第二組供給**（確認 0 次 `POST .../fleet-affiliations`、2 次讀回 GET、各恰有 1 筆隸屬、Stage A 皆 `ready` / `[]`、Stage B 隔日皆通過續期前嚴格檢查）。
   - 新增 `assertR14DriverFleetAffiliationUniqueActive` 單測（0 筆、重複、過期、未來生效、列表非陣列、型別錯誤）。
   - 在既有 `stageABindings` 路徑新增 6 個 A 段 readiness 接線負向案例（司機 `not_ready`、司機 `not_ready` 空原因、司機 `ready` 帶殘留原因、車輛 `not_ready`、司機 `subjectId` 錯誤、車輛 `subjectId` 錯誤），皆斷言 `runExistingR14("provision")` 拋出對應 `r14-stage-a:*` 代碼、`r14StageADraft === null`、且先記錄白名單 `reasonCodes`。
   - 新增 `formatR14AllowlistedReadinessCode` 隱私過濾單測，並驗證 Stage A 正向及 Stage B 正／負向路徑皆於判定前紀錄白名單 `reasonCodes`。
5. `docs/04-uat/evidence/r14-stage-b-renewal-20261225.md`：本證據文件。

### 必修 3 變異驗證（暫時拿掉 `assertR14StageAReadinessReady` 呼叫）

**變異 1**：暫時將 `owned-business.spec.ts` 的 `assertR14StageAReadinessReady(...)` 整段移除為註解後執行：
`timeout 180s pnpm exec vitest run tests/unit/owned-referral-business-journey/r14-approved-renewal.test.ts -t "fails RED on old source without runExistingR14" --maxWorkers=1`（exit `1`）：

```text
 FAIL  tests/unit/owned-referral-business-journey/r14-approved-renewal.test.ts > actual normal caller AST wiring (old RED -> new GREEN) > fails RED on old source without runExistingR14 and passes GREEN on new source for both Stage A and Stage B
AssertionError: expected [ Array(1) ] to deeply equal [ Array(3) ]

- Expected
+ Received

  [
-   "r14-stage-a-driver-readiness",
-   "r14-stage-a-vehicle-readiness",
    "r14-stage-a-today-expiry-supply-approved",
  ]
 ❯ tests/unit/owned-referral-business-journey/r14-approved-renewal.test.ts:1965:55
```

**變異 2**：保留 `recordR14Readiness` 觀測事件但移除 `assertR14StageAReadinessReady(...)` 斷言後重跑相同命令（exit `1`）：

```text
 FAIL  tests/unit/owned-referral-business-journey/r14-approved-renewal.test.ts > actual normal caller AST wiring (old RED -> new GREEN) > fails RED on old source without runExistingR14 and passes GREEN on new source for both Stage A and Stage B
AssertionError: promise resolved "[]" instead of rejecting

- Expected:
Error {
  "message": "rejected promise",
}

+ Received:
[]
 ❯ tests/unit/owned-referral-business-journey/r14-approved-renewal.test.ts:2157:8
```

兩次變異驗證後均已立即還原 `owned-business.spec.ts`。

### §0.7 驗證對照表

| Finding／驗收項                                             | 原始碼依據與修改位置                                                                                                  | 舊版重現 → 修正版結果                                                                                                                                                                                                 | 命令、退出碼、執行版本與證據                                                                                                                         | 未驗項與具體限制                                                                                                                                                             |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 必修 1：證據檔主因改列產品缺陷並附 `BUREAU DEV-3` 合併 SHA  | 本文件 §4、§5、§7；`BUREAU DEV-3` 合併 SHA `12cc4a85f72aa1914434cbc6b10d7c60dc0ef238`                                 | 舊版誤歸因測試程式缺陷並含「不需改 apps/」 → 改列 FR-SUP-009 產品缺陷為主因、A 段漏驗列測試缺口、刪除「不需改 apps/」、補上對帳單影響說明                                                                             | `git merge-base --is-ancestor 12cc4a85f72aa1914434cbc6b10d7c60dc0ef238 HEAD` exit `0`；`prettier --check`（見 §8）                                   | 同版共享 dev A、B 段待本卡合併後由原卡重跑                                                                                                                                   |
| 必修 2：移除 `provisionSupply` 手動補建並改讀回唯一有效隸屬 | `owned-business.spec.ts` `provisionSupply()`；`r14-approved-renewal.ts` `assertR14DriverFleetAffiliationUniqueActive` | 舊版手動 `POST .../fleet-affiliations` 遮蔽缺陷（合併 `12cc4a85f` 後會重複） → 0 次手動 POST，第一與第二組供給皆由 `GET /admin/fleet-partners/fleet-demo-001/drivers` 讀回恰 1 筆有效隸屬且 Stage A 皆 `ready` / `[]` | `r14-approved-renewal.test.ts`（見 §8 最終紀錄）                                                                                                     | 本機為記憶體 repository + 假時鐘；PostgreSQL 與共享 dev 待 hosted CI／原卡同版 A、B                                                                                          |
| 必修 3：A 段 readiness 接線負向測試與變異驗證               | `r14-approved-renewal.test.ts` `stageABindings` 6 個負向案例                                                          | 第 1 輪 `m2` 移除呼叫仍 55/55 全過 → 第 2 輪移除呼叫（變異 1 與變異 2）皆 exit `1` 攔截；還原後全數通過且 `r14StageADraft === null`                                                                                   | 變異 1/2 輸出見上節；最終整批測試見 §8                                                                                                               | 無                                                                                                                                                                           |
| 必修 4：清理 `noncore-travel-fixture.ts` 同類補建           | `tests/e2e/pax-review-shared-order/noncore-travel-fixture.ts:354-366`                                                 | 舊版核准後手動 POST（合併 `12cc4a85f` 後重複） → 改用 `GET admin/fleet-partners/:id/drivers` + `isDriverAffiliationCurrentlyActive` 斷言恰 1 筆有效 `contracted_under` 隸屬，readiness 斷言不變                       | `git grep -n "fleet-affiliations" -- tests/e2e/` 僅剩 `E2E-014-fleet-partner-revenue-share.sh`（不在清理範圍）；scoped `tsc`、ESLint、Prettier 見 §8 | **使用此檔之隔離版旅程（`pax-review-normal-partner-journey.ts`／`playwright.pax-review-airport-shared-order.config.ts`）未於本機執行，待同版 CI 實際選跑驗證；不得寫成通過** |
| 同輪一併處理：A、B 段判定前紀錄白名單 `reasonCodes`         | `r14-approved-renewal.ts` `formatR14AllowlistedReadinessCode`；`owned-business.spec.ts` `recordR14Readiness`          | 舊版僅留存彙總失敗碼 → 判定前寫入 `r14-stage-a-*`／`r14-stage-b-*` 白名單代碼，非白名單轉 `UNALLOWLISTED`                                                                                                             | `r14-approved-renewal.test.ts` 斷言涵蓋 Stage A 正向／負向、Stage B 正向／`readiness` 負向及隱私過濾單測                                             | hosted 成品待新版 A、B 段重跑時產生                                                                                                                                          |
| 既有回歸與靜態檢查                                          | R14、protocol、exact-run-recovery、r10、API 契約單測、Python 50 測、ESLint、Prettier、scoped `tsc`                    | 詳見 §8                                                                                                                                                                                                               | 見 §8 最終檢查紀錄                                                                                                                                   | 全 repo `tsc` 與隔離版瀏覽器旅程待 hosted CI                                                                                                                                 |

---

## 7. 接回原卡與 BUREAU 卡

- **回報 `R14-OWNED-SUPPLY-RENEWAL-HOSTED-CALLER-20261123`**：
  - `51691883768`／`159792053316` 失敗於 `r14-stage-b:driver-pre-renewal-readiness-reasons-invalid`（主因：FR-SUP-009 產品缺陷，已由 `BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025-DEV-3` 合併提交 `12cc4a85f72aa1914434cbc6b10d7c60dc0ef238` 修復；另列 A 段漏驗測試缺口），0 筆續期寫入且已清理，**未在 `1e57a548` 重送**。
  - `same_release_expiry_denial_and_renewal_dispatch_result_recorded` **不可登錄**。須待共享 dev 版本同時包含 `12cc4a85f72aa1914434cbc6b10d7c60dc0ef238` 與本卡合併提交後，才重跑 Stage A，跨真實 UTC 日後再跑同版 Stage B。合併後將完整合併 SHA 回報原卡。
- **回報 `BUREAU-APPROVED-SUPPLY-RENEWAL-WORKFLOW-20261025`**：
  - 本卡已合併 `12cc4a85f72aa1914434cbc6b10d7c60dc0ef238` 並移除 `owned-business.spec.ts` 與 `noncore-travel-fixture.ts` 兩處手動補建司機隸屬步驟，改為讀回確認恰有一筆有效隸屬。合併後將完整合併 SHA 回報 BUREAU 卡。
- **注意事項**：`tests/e2e/pax-review-shared-order/noncore-travel-fixture.ts` 對應之隔離版旅程尚未於本機執行，同版 CI 若未選到須照實列為未驗。

---

## 8. 最終檢查紀錄（第 2 輪）

執行環境：本機 VM，工作樹分支 `gemini/r14-owned-supply-renewal-hosted-caller-20261123-dev-4`（merge commit `5572bab67c327aac8094764f4571f4f8a5863b5a`，已含 `origin/dev` `eed842335b53e4a2df575f59b594ae375a54830d` 及 `BUREAU DEV-3` `12cc4a85f72aa1914434cbc6b10d7c60dc0ef238`）。

| 檢查項目                              | 命令（摘要）                                                                                                                                                                                                                        | 退出碼／結果                        | 備註                                                                                                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 祖先提交核對                          | `git merge-base --is-ancestor 12cc4a85f72aa1914434cbc6b10d7c60dc0ef238 HEAD` 及 `e0760822bb1bb61025d754caecf48ec6557efd14`                                                                                                          | 皆 exit `0`                         | 確認已含 `BUREAU DEV-3` 合併提交與第 1 輪提交                                                                                                           |
| `tests/e2e` 殘留手動補建掃描          | `git grep -n "fleet-affiliations" -- tests/e2e/` 與 `createDriverFleetAffiliation`                                                                                                                                                  | exit `0`（僅 `E2E-014`）            | 僅剩獨立樣本 `tests/e2e/E2E-014-fleet-partner-revenue-share.sh:152-153`（不在清理範圍）；`createDriverFleetAffiliation` 為 0 筆                         |
| 必修 3 變異驗證 1／2                  | 暫時移除 `assertR14StageAReadinessReady(...)`（含移除事件與保留事件兩種）後跑 `r14-approved-renewal.test.ts -t "fails RED on old source without runExistingR14"`                                                                    | 皆 exit `1`（預期 RED）             | 變異 1 攔截於 `:1965`；變異 2 攔截於 `:2157`（`promise resolved "[]" instead of rejecting`）；皆已還原                                                  |
| R14 單測（最終內容）                  | `timeout 180s pnpm exec vitest run tests/unit/owned-referral-business-journey/r14-approved-renewal.test.ts --maxWorkers=1`                                                                                                          | exit `0`（`56 passed`）             | 含兩處嚴格 TS 修正後之最終重跑                                                                                                                          |
| 相關旅程 Vitest 整批（4 檔）          | `timeout 300s pnpm exec vitest run tests/unit/owned-referral-business-journey/{r14-approved-renewal,protocol,exact-run-recovery}.test.ts tests/e2e/owned-referral-business-journey/r10-operations-downloads.test.ts --maxWorkers=1` | exit `0`（`4 passed / 354 passed`） | `r14` 56、`protocol` 180、`exact-run-recovery` 105、`r10` 13；注意 `r10-operations-downloads.test.ts` 位於 `tests/e2e/owned-referral-business-journey/` |
| API 契約單測                          | `timeout 120s pnpm --filter @drts/api exec vitest run tests/unit/r14-stage-b-registry-contract.test.ts --maxWorkers=1`                                                                                                              | exit `0`（`10 passed`）             | 通過                                                                                                                                                    |
| Python 單元測試                       | `timeout 120s env PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests/unit/owned-referral-business-journey -p 'test_*.py' -v`                                                                                           | exit `0`（`50 passed`）             | 通過                                                                                                                                                    |
| Scoped TypeScript 嚴格檢查（4 TS 檔） | `timeout 180s env NODE_OPTIONS=--max-old-space-size=4096 pnpm exec tsc -p <scratch>/tsconfig.r14-dev4-r2.json --noEmit`（`extends` 根目錄 `tsconfig.json`，`include: []`，`typeRoots` 指至 worktree `node_modules/@types`）         | exit `0`（0 errors）                | 首次漏設 `include: []` 繼承全 repo 逾時；補上後抓出 `noncore-travel-fixture.ts:376` 與 `r14-approved-renewal.test.ts:2337` 兩處嚴格型別問題，修正後通過 |
| ESLint（`--max-warnings=0`）          | `timeout 120s pnpm exec eslint --max-warnings=0 <4 個 TS 檔>`                                                                                                                                                                       | exit `0`                            | 0 errors、0 warnings（修正後已對異動的 2 檔重跑 exit `0`）                                                                                              |
| Prettier（5 檔）                      | `timeout 60s pnpm exec prettier --check <本卡 5 檔>`                                                                                                                                                                                | exit `0`                            | 全數符合格式                                                                                                                                            |
| 未驗項（待 hosted CI／原卡）          | 全 repo `tsc`、使用 `noncore-travel-fixture.ts` 之隔離版瀏覽器旅程、共享 dev 同版 A／B 段實跑                                                                                                                                       | 未於本機執行                        | 隔離版旅程若該次 CI 未選到須照實列為未驗，不得寫成通過                                                                                                  |

_以上最終檢查均於對應檔案最後一次修改後重新執行並確認退出碼；本機使用記憶體 repository 與假時鐘，未啟動共享 dev 服務或操作資料庫。_
