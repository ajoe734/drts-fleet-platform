# Airport direction / geo SIM：規劃決策與 scope 路由

- Task: `FINAL-EXISTING-AIRPORT-DIRECTION-AND-GEO-SIM-REPAIR-20261112-UNBLOCK-PLANNING-DECISION`
- Parent: `FINAL-EXISTING-AIRPORT-DIRECTION-AND-GEO-SIM-REPAIR-20261112`
- Owner / reviewer: Codex / Claude2（父任務仍由 Claude 實修）
- Date: 2026-12-11
- Disposition: 契約依據充分；兩個 fixture 檔案的 scope 擴充交 Supervisor 核對及落盤。
  父任務維持 `blocked`；本文件不是擴 scope 授權，也不是產品驗收通過。

## 決策及依據

保留機場接送建立時必須明確宣告 `direction` 的契約，不為了舊 fixture 放寬
驗證、不改 error precedence，也不刪除失敗案例。這是既有需求的相容性修補，
沒有需要另請使用者決定的新業務語意：

1. `phase1_prd_detailed_v1.md`「商務子產品擴充需求／信用卡機場接送」及
   `phase1_system_analysis_v1.md` §4.4.1 已要求接機／送機模式。
2. `docs/01-product/credit-card-airport-transfer-requirements-20260610.md`
   FR-BKG-1/2 定義 `pickup` 為 airport → home，`dropoff` 為 home → airport。
3. `docs/02-architecture/partner-eligibility-airport-transfer-spec-20260519.md`
   §6 明定 `direction` 必填，`pickup` 必須有 `flightNo`。
4. 在下述父候選，`OwnedMobilityService._executeCreateTenantBooking()` 先呼叫
   `assertBookingRules()`，才呼叫 `resolvePartnerBookingContext()`。
   `assertBookingRules()` 先拒絕缺 direction 的機場單（`VALIDATION_ERROR`），
   再拒絕缺 flightNo 的接機單（`FLIGHT_NO_REQUIRED`）。因此 subtype 拒絕測試
   必須先具備合法的方向／航班前置資料，才能驗證原本的拒絕邊界。

原文件 FR-BKG-2 對航廈／航班的描述較廣；本次僅補滿現行 §6 及正式函式要求的
接機 flightNo，不新增送機驗證規則或改變 terminal 行為。

## 固定診斷版本及 CI 證據

- 父 PR：[3765](https://github.com/ajoe734/drts-fleet-platform/pull/3765)，OPEN。
- 父 head：`8ca71416ae822eb991b080681c3bcbcc8cd1275e`；branch：
  `final-existing-airport-direction-dev-port-20261211`。
- 本輪起點／fetch 後 dev：`ff3bcd9aff0ce726640d4f823c0b3f6c11dd58fa`。
- 本輪 `git diff origin/dev...8ca71416ae822eb991b080681c3bcbcc8cd1275e --stat`
  為 15 個實際修改檔，屬原 16 個允許檔案；原 scope 的 map-fleets 測試在 dev
  已有對應改動。沒有把「16 個允許檔」誤當成必須產生 16 個 diff。
- 父 task 的 `show` 仍為 `blocked` / `waiting_for=Claude2`，尚無正式
  `candidate_sha`、`candidate_branch`、`pr_url`。父 next 所稱 candidate 是
  已發布 PR head，不等於 lifecycle 已 handoff。

直接讀取上述 head 的原始碼及同 head 的已結束 GitHub jobs，未重啟 workflow：

| Finding                                         | 原始碼／實際呼叫路徑                                                                                                                                                                                                   | 已觀察到的失敗                                                                                                      | 來源                                                                                                                                                                                                                  |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1：assignment 測試無法到達 eligibility recheck | `apps/api/tests/integration/int-elig-002-assignment-recheck.test.ts` 的 `createHarness()` → `OwnedMobilityService.createTenantBooking()`；建單資料有 Taoyuan Airport → Taipei Main Station，沒有 direction 或 flightNo | 建單在 `assertBookingRules` 12617 行丟 `VALIDATION_ERROR`；尚未到 dispatch/assign                                   | [CI API shard 1/2](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48717693275/job/149759565943)、[integration](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48717692772/job/149759778580) |
| F2：wrong-subtype 測試先撞方向驗證              | `tests/e2e/E2E-015-partner-program-variants.sh` 的 `run_variant_case()` → `write_booking_fixture()` → POST tenant bookings；helper 175–236 行沒有 direction 輸入或輸出                                                 | insurance.6 預期 `PARTNER_ENTRY_SUBTYPE_MISMATCH`，實際 `VALIDATION_ERROR`，script exit 1                           | [cross-surface-e2e](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48717692772/job/149759778654)                                                                                                         |
| F3：父 next 提議只補 pickup direction 不足      | `apps/api/src/modules/owned-mobility/owned-mobility.service.ts` 的 `assertBookingRules()` 12626–12643 行；現有 unit fixture 的 pickup 同時提供 flightNo                                                                | 靜態證據：F1 fixture 缺 flightNo，只補 pickup 後仍必然走 `FLIGHT_NO_REQUIRED`；本輪未執行修改版，不能稱為新測試結果 | 同 head `git show`；§6 契約                                                                                                                                                                                           |

API shard **1/2** 是失敗 job，2/2 為 success；兩個流程 aggregate failure 不是
額外產品缺陷。integration 53 檔中 1 fail / 52 pass。其他 job 的 success 不取代
上述失敗，也不等於完整 CI 全綠。此輪沒有兩次獨立 review 的同缺陷退修紀錄；
CI 重複執行同一測試不算 §0.7 的兩輪 reviewer 退修。

機器原始 logs 僅保存新增摘錄，沒有複製舊 `.local` 或 `/tmp` 大型證據：

```text
/home/lupin/workspace/drts-fleet-platform/.local/airport-direction-planning-20261211/ci-failure-excerpts.json
bytes: 6118
sha256: 30ecce3e9a08ef583ca098b5a24613b0299b49042ab60fb6974695c9a8333e37
```

## 建議最小修補邊界（待 Supervisor 授權）

保留原 16 檔範圍及原 required_acceptance，僅增加下列兩個測試檔，總允許範圍為
18 檔。Supervisor 先核對其他活躍任務／write scopes 的衝突，再更新父任務：

1. `apps/api/tests/integration/int-elig-002-assignment-recheck.test.ts`：在原建單
   payload 加 `direction: "pickup"` **及非空 `flightNo`**（例如合成值
   `SIM-INT-ELIG-002`）。不改 constructor、#3741 fare/geo fixtures、路線或
   eligibility 斷言。保留不合格時 409／`ELIGIBILITY_CHANGED_BEFORE_ASSIGNMENT`
   及恢復資格後派遣成功、exact product 保留的兩面驗證。
2. `tests/e2e/E2E-015-partner-program-variants.sh`：讓 `write_booking_fixture()`
   接受顯式 optional direction（例如第 10 個參數，預設空字串），只有提供值時
   才序列化；不是由地址字串或 subtype 默認推斷。
   三個 call sites 分別在 denied-reference（521 行）、wrong-subtype（758 行）、
   正常 booking（776 行）。目前兩個正式變體皆為 non-card，只有
   wrong-subtype probe 顯式傳 `credit_card_airport_transfer`；在該呼叫傳
   `dropoff` 即可通過此契約前置檢查，接著驗證 `PARTNER_ENTRY_SUBTYPE_MISMATCH`。
   這是刻意不匹配 partner entry 的拒絕 probe，不宣稱其非機場路線為合法機場單。
   正常及 denied-reference 的 non-card payload 保持原樣，不能為它們塞入機場
   方向、改地址／座標，或改成接受 `VALIDATION_ERROR`。

若 owner 選用 pickup probe，需同時傳合成 flightNo；不得藉由改 production
驗證順序迴避。若完整 CI 發現其他 callers，先帶具體檔案／觸發證據回 Supervisor
擴 scope，不將兩檔授權解讀為可修改任意呼叫端。

父任務 acceptance 第一條的「最終 diff 只落在 16 個 write_scopes 檔」必須與
scope 一起改為「原 16 檔來源差量，另允許兩個契約 fixture 修補（共 18 檔）；
最終 diff 只落在更新後 write_scopes」。其餘驗收保留，新增 F1/F2 的回歸證據。
原 required key 含 `exact16_source_regressions`，保留其 16 檔來源意義，不能用
改 key、刪 key 或 helper 文件審查取代父任務的產品驗收。

## 原 owner 復工及驗證

授權後，Claude 在父任務既有 branch/worktree 修兩個 fixture，保留發布歷史；
普通 push 更新 PR #3765，不另起產品 PR，不改本 helper 的產品碼。先確認 PR
head／lifecycle 有無新候選；如已正式鎖候選，先走原 reviewer reopen。
trunk 前進本身不構成改寫候選理由；如確需解衝突，普通 merge dev、重新驗證。

- 窄範圍：以真實 `createTenantBooking` 路徑重跑 INT-ELIG-002，保存原失敗與
  修後成功輸出；在 CI／hosted runner 跑原 E2E-015，確認 insurance 和 travel
  的 subtype 拒絕、eligibility 拒絕及成功派遣／invoice chain 全部保留。
- 可用的 repository check：在父 worktree 執行
  `timeout 180s pnpm --filter @drts/api exec vitest run tests/integration/int-elig-002-assignment-recheck.test.ts`；
  shell 語法可用 `timeout 30s bash -n tests/e2e/E2E-015-partner-program-variants.sh`。
  若缺依賴，記錄具體條件，使用既有 hosted CI；不在本 VM install 或啟動服務。
- 重新跑父 task 列出的 API、BFF、tenant-console、lifecycle regressions、
  typecheck/lint；完整 hosted CI 對應新 head。shell 語法檢查不是 E2E 通過。
- 核對 local HEAD＝remote branch＝PR head，記 full SHA/branch/PR，以正式
  handoff 交 Claude2；新 SHA 重新獨立 review、完整 CI、受保護合併及原 acceptance。

## Supervisor 的必要機器狀態更新及合併前置條件

本輪嘗試以 release CLI `AI_NAME=Codex ... note <parent> <concrete next>`
回寫父任務，exit **1**：`Dispatched worker cannot mutate a different task`。
本 worker 的 dispatch role 是 owner、task fence 是本 helper，不能 `assign`
父任務或 helper metadata，不能冒用 Supervisor 或移除 fence。

因此本輪能完成文件、commit/push/PR，**無法自行完成父任務 machine-truth 更新**。
需要 Supervisor 透過同一 release CLI 的既有 `assign` metadata gateway 做下列
更新。必須先設定 helper disposition 再批准／合併 helper，避免 completion
把仍 blocked 的父任務預設變成 todo：

```json
{
  "resolved_parent_status": "blocked",
  "resolved_parent_next": "保留 direction 必填契約。Supervisor 核對衝突後擴 scope 納入 INT-ELIG-002 與 E2E-015，並將 acceptance 的 16 檔限制更新為原16+fixture2。Claude 再在 PR #3765 原分支補 pickup+flightNo 及 wrong-subtype 的顯式方向，保留原拒絕/成功斷言，重跑原回歸與同新SHA完整CI後正式handoff Claude2。詳見 helper artifact。",
  "resolved_parent_waiting_for": "Claude2"
}
```

Supervisor 使用 `TASK_METADATA_JSON` 傳上面的 JSON，執行
`assign <helper-id> Codex Claude2`，保留既有 owner/reviewer、狀態與 candidate。
隨後 `show <helper-id>` 核對三欄。`PARENT_STATUS` 僅傳在 owner handoff process
不會保存這三欄，不能當作替代。

父任務以 `assign <parent-id> Claude Claude2` 合併新增兩個 write_scopes（原
16 個保留）、同步更新 acceptance 範圍敘述，再 `note <parent-id> <next>` 明列
授權結果及 artifact。本 helper 所提 18 檔目前**尚未寫入父 task**。
若未擴 scope，父任務保持 blocked、由 Claude2 轉 Supervisor；不是等待使用者重新授權
一般 fixture 相容性修復。

本輪也實際確認 `blocker <helper-id> <message> Supervisor` 會 exit 1：
`Unknown agent: Supervisor`。Supervisor 是控制角色，不是可放入 waiting_for 的
註冊 agent；上述 metadata 及本 helper 的 blocker 都使用指定 reviewer `Claude2`
作為合法路由入口，由其代轉 Supervisor 權限操作，並非請 reviewer 擴 scope
或代寫產品碼。兩次拒絕都未成功更動父任務。

Supervisor 授權並落盤後才以既有 `resume-blocked` 恢復父 owner 的實作；helper
完成不代表 F1/F2 修好或父 acceptance 通過。此 artifact 沒有提議調降驗收的選項。
本 helper 在 metadata 路由完成前保持 blocked；PR 可以預先開立供檢視，不能
讓它直接進入可合併狀態。路由完成後再鎖 helper 的 full SHA handoff Claude2。

## §0.7 Finding／驗收證據對照

| Finding／驗收項                         | 修改位置／依據                                                       | 舊版 → 本輪結果                                                       | 檢查與證據                                                         | 未驗項／限制                                                 |
| --------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------ |
| Resolve or route missing decision       | 本 artifact 決策及 Supervisor 路由；PRD、§6、正式 assertBookingRules | 舊 next 模糊等待產品裁示 → 契約保留、提出 test-only 兩檔 scope 邊界   | git show 固定父 head；直接讀三個失敗 jobs                          | scope 授權待 Supervisor                                      |
| Record decision / scope cut / follow-up | F1/F2/F3 及原 owner 復工段                                           | 只補 pickup 的不完整建議 → pickup+flightNo；E2E 三個 callers 逐項界定 | 靜態依據與 hosted 原失敗如上                                       | 未修改／執行修正版產品測試；不可宣告 pass                    |
| Task-scoped commit/push/PR              | 本 helper 僅變更此 artifact                                          | 見提交及 PR 的實際 head；handoff 後候選不變                           | 本輪文件內容、引用、格式、consistency 與 trailers 檢查另見下方紀錄 | helper CI 不替代父完整 CI                                    |
| Update parent with concrete next        | 已準備上方 parent next，使用指定 release CLI                         | note exit 1，dispatch fence 拒絕，父狀態未更動                        | 本 helper blocked next 路由 Supervisor，保留本次完整原因           | 必須由 Supervisor 寫 parent 及 helper disposition 才滿足此項 |
| 原 required_acceptance 兩項             | 父 16 檔來源回歸及同候選 review/CI/merge                             | 本輪沒有取得新的產品 pass                                             | 保留原 task gates                                                  | 父實作、review、CI、合併及 acceptance 均待原流程             |

本次是文件／規劃交付，沒有產品碼 diff；未啟動 API、preview、browser、Docker、
dev server 或部署，沒有新增鏡像測試。

### 本輪文件驗證

Anchor `6f59b5c99` 已普通 push。該版本下列檢查全部結束並讀取結果；closeout
更新本驗證紀錄後，對最後 HEAD 重跑相同適用檢查。完整命令及輸出保存於
`/home/lupin/workspace/drts-fleet-platform/.local/airport-direction-planning-20261211/document-checks.log`，
最後 SHA／遠端／草稿 PR head 的比對另由本 helper 的 machine-truth next 記錄。

| 檢查                   | 命令                                                                                                 | anchor 結果                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| 格式                   | `timeout 45s pnpm exec prettier --check <本 artifact>`                                               | exit 0，All matched files use Prettier code style |
| Canonical 引用／一致性 | `timeout 60s python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD` | exit 0，四類檢查皆 0 finding                      |
| Commit trailers        | `timeout 30s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD`            | exit 0，1 commit OK                               |
| Whitespace             | `git diff --check origin/dev...HEAD`                                                                 | exit 0                                            |
| Runtime mirror guard   | `timeout 30s python3 tools/ci/git/check_staged_generated_files.py --staged`                          | exit 0；只 stage 本 artifact                      |
| 範圍核對               | `git diff --name-only origin/dev...HEAD`                                                             | 只有指定 artifact，無產品碼變更                   |

未執行產品回歸（本 helper 無產品修改）、PG、E2E 或部署；上表只有文件驗證。
父 note 的 exit 1 是未滿足的狀態寫入項，不混入上述 pass。
