# INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123：planning-decision unblock 診斷

- Helper：`INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-PLANNING-DECISION`
  （`helper_kind=planning_decision`，`auto_created_by=chairman-blocked-task-triage`）
- 現任 Owner / reviewer：`Gemini` / `Codex2`（原分工 `Claude2` / `Claude` 額度暫停；歷史候選 `4683e39d3249e2cc8df11b5f252453dfea21ee13`，分支 `claude2/invoice-mail-live-wire-contract-20261123-unblock-planning-decision`，[PR #3730](https://github.com/ajoe734/drts-fleet-platform/pull/3730)）
- 查核日期：原查核 `2026-12-10 UTC`；本輪重驗 `2026-12-13 UTC`
- 同步基線：`a9fe501a14bc84e17fd06f0c7728892095e9c16d`（`origin/dev`，含 [PR #3735](https://github.com/ajoe734/drts-fleet-platform/pull/3735) `1b3dd3e9e`；原查核基線 `2cbc33560966871bcdb1e38f904ef737bb4f55c7`）
- 交付範圍：僅本規劃文件；未修改產品、E2E、workflow、控制平面、權限或外部環境，未執行寄送、交易、合併或部署操作。

## 結論：沒有缺失的 product/contract 決策

本 helper 的觸發假設是父任務卡在「missing product/contract decision」。逐項核對後，
這個假設不成立——父任務的 product 範疇、acceptance 語意與 contract 介面從未模糊：

1. **Task spec 本身單一且完整。**
   `.local/system-release-20261123/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123.json`
   的 `acceptance`／`required_acceptance` 只有一句、一個 key
   （`actual_serialized_invoice_readback_delivery_and_download_follow_the_authorized_hosted_path`），
   `write_scopes` 鎖定兩個測試檔，沒有任何待填的 TBD／open question／競爭 contract
   版本。
2. **產品候選已完成，不是被某個設計分歧卡住。**
   Candidate `431576debad732361340aeaadc4dd3283dfdf64b`（PR
   [#3421](https://github.com/ajoe734/drts-fleet-platform/pull/3421)，base=`dev`，
   `mergedAt=2026-11-23T15:55:38Z`）已由 Gemini2 獨立 approve、四項 required CI
   全部 success、merge=`1b428b10a1f9df9ce9e247d8df16ba0e77fbac3a`，並已包含在
   2026-11-27 的成功 shared-dev deploy run 45953703847。沒有任何 reviewer 或
   owner 在這條候選上留下「設計方向不確定」「需要產品決策」的記錄。
3. **同一父任務已有專門的 manual-unblock helper 完整診斷過，而且已經結案。**
   `INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-MANUAL-UNBLOCK`
   （`status=done`，merge=`b239d48c0f467ff5fa0cce6807cd4886c69c944e`，
   `resolved_parent_at=2026-12-02T10:36:44Z`）已將剩餘阻礙定性為**外部授權操作者的
   前置核對與設定缺口**，不是程式缺陷、也不是產品/contract 決策缺口。依
   `.local/system-release-20261123/invoice-mail-live-wire-acceptance-20261128.json`
   的 `blocker.unverified_prerequisites`、`docs/04-uat/system-remediation-20260906/SR-LIVE-INVOICE-MAIL-20261007.md`（L421–456，#3225）
   及既有實作，須嚴格區分「已由唯讀查核確認缺席」與「待授權操作者核對、缺時才補」兩類條件：
   - **已由唯讀 GitHub 查核確認的外部缺口**：
     - 14 個 `DRTS_LIVE_INVOICE_MAIL_*` GitHub repo variables（含 `TEST_AUTHORIZED`）
       在 202 筆變數中仍為 0/14（`DRTS_LIVE_INVOICE_MAIL_READ_ONLY_RECIPIENT` 由
       `tests/e2e/system-remediation/sr-live-invoice-mail-20261007/session-bootstrap.ts`
       L485–488 自導出之 `+invoice` alias 寫入 `GITHUB_ENV`，非第 15 個手動變數）；
     - PR #3421（2026-11-23）合併後，`live-invoice-mail-acceptance.yml` 尚無任何新 dispatch。
   - **待授權操作者核對、缺時才補的前置條件**（對應 `blocker.unverified_prerequisites`；本 worker 無法且不存取 Secret Manager／租戶資料，未直接證實以下項目缺席）：
     - **WIF `ciTenantActorGrants` 與實際租戶角色**（依 `SR-LIVE-INVOICE-MAIL-20261007.md:430–438` 與 `session-bootstrap.ts:453–464`）：核對 `drts-dev-workload-identity-google-service-principals` 是否已具備主帳號、唯讀帳號與負向帳號三組精確 `{tenantId, actorType, actorId}` tuple（對應 `resolveCiTenantActorGrant`）。須明確區分：`session-bootstrap.ts:453–464` 在三個情境送出的 WIF mint 請求字面皆為 `actorType: "tenant_admin"`，但**這不是授予唯讀帳號管理權**；實質簽發出的唯讀 session（`DRTS_LIVE_INVOICE_MAIL_READ_ONLY_TOKEN`）必須解析為真實 `tenant_viewer` 角色、包含 `tenant:billing:read` 且排除 `tenant:billing:write`，而主帳號與負向帳號須滿足真實 `tenant_admin` 角色與 `tenant:billing:read`/`write` 權限；僅寫入 WIF registry 不代表已建立真實租戶成員。缺漏時才依正常流程補齊。
     - **租戶、帳單設定與發票 fixture**（依 `SR-LIVE-INVOICE-MAIL-20261007.md:421–456` [#3225] 與 `tests/e2e/system-remediation/sr-live-invoice-mail-20261007/live-invoice-mail.spec.ts:101–175, 260–287`）：三個情境（`TEST_INVOICE_ID`、`READ_ONLY_INVOICE_ID`、`NON_ALLOWLISTED_INVOICE_ID`）不要求三個獨立租戶或三張不同發票。當主帳號與唯讀帳號屬於**同一租戶**且唯讀權限與帳單收件設定（綁定導出之受控 `+invoice` alias）均符合時，**可共用同一租戶與同一張發票**；僅負向（non-allowlisted／跨租戶拒絕）情境須使用**獨立的核准租戶與其發票**（綁定非 allowlist 收件設定）。主租戶與負向租戶各須僅暴露其選中的**單一張發票**（滿足 `items.length === 1` 的 dedicated-fixture preflight）。操作者應先核對既有 dev 租戶／成員／發票資料，無須為了過時的「三個 fixture tenant 各一張發票」說法額外佈建，確有缺漏時才透過既有正常路徑（`apps/platform-admin-web/app/tenants`、`POST /api/tenant/users`、`POST /api/tenant/invoices/generate`）補齊。
     - **受控 `+invoice` alias 與 allowlist／環境邊界**：核對導出之受控 `+invoice` alias 是否已存在於實測 `drts-dev-smtp-recipient-allowlist`，並確認授權 origins／allowed targets、目前部署的不可變 source SHA、部署閒置視窗與 session teardown 準備狀態；缺漏時才補齊。

   註記：姐妹 helper `UNBLOCK-MANUAL-UNBLOCK`（PR #3461）與現行父卡 `next`／本卡 `resolved_parent_next` 承襲了「三個 fixture tenant 各取得一筆真實發票」以及將待核實前置條件一律寫成「尚缺」的舊措辭；本輪已在下方提供修正後的下一步文字，交 Supervisor 同步兩卡並讀回。以上均屬 Secret Manager／GitHub secret-store 寫入、授權核對或租戶資料佈建，依既有記憶「What Claude cannot do here」，不是任何 agent 可以代為決定或執行的「產品/contract 決策」。

## 歷史候選與同步原因（PR #3730 → 本次候選）

- **歷史候選保留**：
  - Candidate SHA：`4683e39d3249e2cc8df11b5f252453dfea21ee13`
  - Branch：`claude2/invoice-mail-live-wire-contract-20261123-unblock-planning-decision`（[PR #3730](https://github.com/ajoe734/drts-fleet-platform/pull/3730)，base=`dev` `2cbc33560966871bcdb1e38f904ef737bb4f55c7`）
  - 既有審查：`reviews=[]`（尚無 PR 審查結論，原分工額度暫停後交由 `Gemini` 接續、`Codex2` 獨立審查）。
  - 本輪分支 `gemini/invoice-mail-live-wire-contract-20261123-unblock-planning-decision` 已先快轉對齊 `origin/dev`（`a9fe501a14bc84e17fd06f0c7728892095e9c16d`）並 merge 保留 `4683e39d3249e2cc8df11b5f252453dfea21ee13` 提交歷史；未改寫或 force-push 原分支 `claude2/...`。
- **PR #3730 必要 CI 失敗原因與 dev 基線修復**：
  - `CI` run `48448119681` 全數通過（`Smoke acceptance`、`Product smoke acceptance`、`Commit trailers`、`Runtime mirror guard` 等）。
  - `CI (integration trunk)` run `48448119677` 失敗於 `dependency-security`（job `148817792592`：`protobufjs` 未豁免弱點 `1252492` [moderate] 與 `1252494` [low]）及其彙總 `ci-integ`（job `148848619636`）；其餘 `unit`、`lint`、`build`、`e2e`、`integration` 等均通過。
  - 上游修復已由 [PR #3735](https://github.com/ajoe734/drts-fleet-platform/pull/3735)（`1b3dd3e9e`，`CI-DEPENDENCY-PROTOBUFJS-20261210: upgrade protobufjs to 7.6.6 and css-what to 8.1.0`）合入 `dev`，且已在 `dev` run `49095540973`（`dependency-security` success）及近期 merge PR #3487（`dependency-security`、`ci-integ` 均 success）驗證恢復綠燈。

## 2026-12-13 UTC 獨立重驗（Gemini）

於 isolated worktree 內重新查詢 GitHub 與 release CLI 狀態，並以本機 `gate-evidence.py evaluate()` probe 核對兩租戶共用發票邊界：

- **GitHub 唯讀查核證明範圍**：12/13 的 GitHub 查核僅證實目前 202 個 repo variables 內仍為 0/14 `DRTS_LIVE_INVOICE_MAIL_*`、PR #3421 維持已合併，以及 2026-11-23 合併後無任何新的 `live-invoice-mail-acceptance.yml` dispatch。
- **未由 worker 直接查核的項目**：WIF `ciTenantActorGrants`、dev 租戶／發票 fixture 與 `+invoice` allowlist 屬 `invoice-mail-live-wire-acceptance-20261128.json` 的 `blocker.unverified_prerequisites`（本 worker 不存取 Secret Manager 或租戶資料），交授權操作者核對、缺時才補。

| 檢查項 | 命令 | 結果 |
| --- | --- | --- |
| `DRTS_LIVE_INVOICE_MAIL_*` repo variables 是否已補齊（已確認缺口） | `gh api --paginate repos/ajoe734/drts-fleet-platform/actions/variables --jq '{total: (.variables \| length), invoice_mail_vars: [.variables[] \| select(.name \| startswith("DRTS_LIVE_INVOICE_MAIL_")) \| .name]}'` | 分頁共讀回 202 筆（30+30+30+30+30+30+22），`DRTS_LIVE_INVOICE_MAIL_*` 仍 0 命中（0/14） |
| 候選 PR #3421 現況 | `gh pr view 3421 --json number,state,mergedAt,mergeCommit,headRefOid` | `state=MERGED`、`mergedAt=2026-11-23T15:55:38Z`、`headRefOid=431576debad732361340aeaadc4dd3283dfdf64b`、`mergeCommit=1b428b10a1f9df9ce9e247d8df16ba0e77fbac3a` |
| 是否已有人嘗試 dispatch 真實驗收 | `gh run list --workflow=live-invoice-mail-acceptance.yml --limit 5 --json databaseId,status,conclusion,createdAt,headSha,event,url` | 最新 run 仍為 `37689594180`（`2026-10-07T21:28:00Z`，`failure`），2026-11-23 合併後無任何新 dispatch |
| 父卡與 helper `resolved_parent_*` 讀回一致性 | `ai-status.sh show` 比對 `INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-PLANNING-DECISION` 與 `INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123` | `resolved_parent_status == parent.status == "blocked"`、`resolved_parent_waiting_for == parent.waiting_for == "Codex"`、`resolved_parent_next == parent.next` 逐字相等；惟兩者目前仍沿用 PR #3461 舊版措辭（「三個 fixture tenant 各取得一筆真實發票」且未區分已確認缺口與 `unverified_prerequisites`），須由 Supervisor 依下方修正文字同步更新 |
| 兩租戶共用發票之本機 `gate-evidence.py evaluate()` probe（未實寄） | 以 `test_hosted_gate.py` `HostedGateTest.setUp()` 為基底，同步將 `DRTS_LIVE_INVOICE_MAIL_READ_ONLY_TENANT_ID`、`DRTS_LIVE_INVOICE_MAIL_READ_ONLY_INVOICE_ID`、`readOnlyInvoiceId`、`roInvoiceData.data` 與 `read_only_portal` 證據換成主租戶與主發票（保留不同 actor `a1` vs `a2` 及獨立負向租戶 `...789` / `a3`），再將 `roInvoiceData.data.invoiceId` 改回原值做對照 | 共用組 `gate.evaluate()` 回傳 `passed`；僅改回 `roInvoiceData.data.invoiceId` 不一致時回傳 `failed`（exit 0；純本機模擬證據驗證，未對 hosted 環境發請求或寄信） |

## 本輪獨立重新核對（2026-12-10 歷史記錄保留）

為確認過去 8 天（2026-12-02 → 2026-12-10）狀態沒有變化，本輪在 worktree 內重新執行
（未使用 canonical root 絕對路徑，避免 approval broker 卡滿逾時）：

| 檢查項 | 命令 | 結果 |
| --- | --- | --- |
| `DRTS_LIVE_INVOICE_MAIL_*` repo variables 是否已補齊 | `gh api --paginate repos/ajoe734/drts-fleet-platform/actions/variables --jq '.variables[].name'` | 總筆數 202（12/2 時為 198，增加 4 筆與本任務無關的其他變數）；比對 `DRTS_LIVE_INVOICE_MAIL_` 前綴，仍 0 命中 |
| 候選 PR #3421 現況 | `gh pr view 3421 --json state,mergedAt,baseRefName` | `state=MERGED`、`baseRefName=dev`、`mergedAt=2026-11-23T15:55:38Z`，與父任務 `merge_sha` 一致，無需重開 |
| 是否已有人嘗試 dispatch 真實驗收 | `gh run list --workflow=live-invoice-mail-acceptance.yml --limit 5` | 最近兩筆都是 2026-10-07 的舊失敗 run（遠早於候選合併），之後沒有任何新 run；確認仍未 dispatch |

結論：GitHub 查核確認之缺口（14 個 repo variables 0/14、無新 dispatch）原樣未變，其餘 `blocker.unverified_prerequisites`（WIF grants／實際角色、租戶與發票 fixture、受控 `+invoice` allowlist）仍待授權操作者核對、缺時才補；沒有新的產品/contract 決策需求浮現。

## 本次 triage 的性質：分類失準，不是新阻礙

`chairman-blocked-task-triage` 把這張父任務同時產生了兩個 helper：
`UNBLOCK-MANUAL-UNBLOCK`（已於 2026-12-02 結案）與本張
`UNBLOCK-PLANNING-DECISION`。父任務唯一的阻礙類型（外部授權操作者設定缺口）在
triage 當下已經被前一個 helper 精確定性並寫回 `resolved_parent_*`；本 helper 的
「missing product/contract decision」分類與實際情況不符——這是分類器對同一個長期
`blocked` 任務重複觸發、猜測成另一種阻礙類型，而非父任務出現了第二個獨立阻礙。

## 路由結果

- 不需要新增、修改或裁剪任何 product/contract 範疇；父任務的單一 acceptance
  語意維持原樣。
- 不需要變更父任務的 `status`／`waiting_for`；兩者（`blocked`／`Codex`）在本輪重新
  核對下仍準確反映「等待外部授權操作者」這個唯一事實。
- 若未來真的出現需要產品決策的情境（例如：授權操作者希望用不同的 tenant 分帳策略，
  或驗收語意需要調整），應該另開一張新的、精確描述該決策內容的 unblock 任務，而不是
  沿用本 helper。

### Supervisor 同步父卡 next 與 helper resolved_parent_next 之修正下一步

- **2026-12-13 讀回現況**：`resolved_parent_status="blocked"`、`resolved_parent_waiting_for="Codex"` 與父卡一致，但父卡 `next` 與本 helper `resolved_parent_next` 目前仍沿用舊版文字（第 (2) 項要求「三個 fixture tenant 各取得一筆真實發票」、未區分已確認缺口與 `blocker.unverified_prerequisites`，且未區分 WIF 請求 `actorType` 與唯讀 session `tenant_viewer` 角色／scope）。
- **Worker 權限邊界**：本 worker 受 `ORCH_DISPATCH_ROLE=owner` 派工限制，不跨卡寫入父卡、不自行修改 `resolved_parent_*`、不存取秘密亦不 dispatch workflow。
- **請 Supervisor 透過 release CLI 執行以下同步並讀回驗證**（保留父卡 `status="blocked"`、`waiting_for="Codex"`、既有 merge `1b428b10a1f9df9ce9e247d8df16ba0e77fbac3a`、唯一 `required_acceptance` 與既有驗收／發布權限；不重開父卡，亦不得改為 `todo`）：
  1. 以 release CLI 同步更新父卡 `INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123` 的 `next` 與本 helper `INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-PLANNING-DECISION` 的 `resolved_parent_next` 為下方逐字一致文字，並維持 `resolved_parent_status="blocked"`、`resolved_parent_waiting_for="Codex"`；
  2. 同步後以 release CLI `ai-status.sh show` 讀回父卡與本 helper，確認 `resolved_parent_status == parent.status == "blocked"`、`resolved_parent_waiting_for == parent.waiting_for == "Codex"`、`resolved_parent_next == parent.next` 逐字一致，且父卡 `candidate_sha`／`reviewed_sha`／`ci_sha`／`merge_sha`／`required_acceptance` 均未被改寫；
  3. 合併本規劃文件 PR 後維持父卡 `blocked`/`Codex`；待授權操作者完成核對與補齊並就緒後，才由 Supervisor 依既有 merged-acceptance 流程恢復 `acceptance` 並交唯一發布主控以已審不可變部署 SHA dispatch `live-invoice-mail-acceptance.yml`，取得真實證據後方可 `record-acceptance`。

**修正後 `next` 與 `resolved_parent_next` 同步文字（1,762 字元，符合 4,000 字元上限）**：

```text
Acceptance 受阻於外部授權操作者前置核對與配置缺口，非程式或產品契約缺陷：candidate 431576debad732361340aeaadc4dd3283dfdf64b（PR #3421）已 approve/CI green/merge=1b428b10a1f9df9ce9e247d8df16ba0e77fbac3a，且已隨 2026-11-27 deploy-dev run 45953703847（source 47a20f0103163a0065c855b464b32e1997fa8b0d）上線，無需重開。已確認缺口（2026-11-28 144 筆、2026-12-02 198 筆、2026-12-13 202 筆 GitHub repo variables 唯讀查核）：14 個 DRTS_LIVE_INVOICE_MAIL_* 變數（含 TEST_AUTHORIZED）均為 0/14（READ_ONLY_RECIPIENT 由 bootstrap 導出 +invoice alias，非第 15 個手動輸入），且 PR #3421 合併後無新 live-invoice-mail-acceptance.yml dispatch。待授權操作者核對、缺時才補（原 blocker.unverified_prerequisites）：(1) 核對 drts-dev-workload-identity-google-service-principals 是否具備主/唯讀/負向三組精確 ciTenantActorGrants {tenantId, actorType, actorId}（bootstrap 三情境 WIF 請求字面皆送 actorType="tenant_admin"，不代表授予唯讀管理權；唯讀 session 實質須為真實 tenant_viewer 且具 tenant:billing:read、不含 tenant:billing:write，主/負向須為真實 tenant_admin 具 read/write）；(2) 先核對既有 dev 租戶、帳單收件設定與發票——主帳號與唯讀帳號在同租戶且權限與受控 +invoice 收件資料符合時可共用同張發票，負向情境須獨立核准租戶與其發票；主與負向租戶各僅須單張選中發票，勿為舊版三租戶說法額外佈建，缺時才走既有 onboarding/POST /api/tenant/users/POST /api/tenant/invoices/generate；(3) 核對受控 +invoice alias 是否已在實測 drts-dev-smtp-recipient-allowlist，及授權 origins/allowed targets、目前不可變部署 SHA、部署閒置視窗與 teardown 就緒。確認無缺並補齊 14 個 repo variables 後，由 Supervisor 恢復 acceptance，交唯一發布主控以已審不可變部署 SHA dispatch live-invoice-mail-acceptance.yml，取得真實寄送/收件/重送/受控下載與 teardown 證據後才 record-acceptance。詳見 support/unblock/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-PLANNING-DECISION.md、docs/04-uat/system-remediation-20260906/SR-LIVE-INVOICE-MAIL-20261007.md:421-456、.local/system-release-20261123/invoice-mail-live-wire-acceptance-20261128.json 與 .local/supervisor-monitor-20261202/1040-invoice-live-workflow-inputs-after-diagnostic-merge.json。
```

<details>
<summary>歷史參考（2026-12-10 初版記錄；已由上方 2026-12-13 修正文字取代，切勿再覆寫回舊版範例）</summary>

本 helper 是受 `ORCH_DISPATCH_ROLE=owner` 派工的 worker；`_guard_worker_command`
只允許 `start/progress/note/handoff/approve/reopen/blocker/system-block/
record-acceptance/request-acceptance-review/decline-acceptance-review`，`assign`
不在清單內，因此 worker 無法自行修改 `resolved_parent_*`。2026-12-10 初版曾建議 Supervisor 於 merge 前補寫 `resolved_parent_*` 以避免 `apply_unblock_parent_resolution` 預設轉為 `todo`；截至 2026-12-13，Supervisor 已實際寫入與父卡現行狀態逐字一致的 `resolved_parent_status="blocked"`、`resolved_parent_waiting_for="Codex"` 與 `resolved_parent_next`，merge 前僅需再次確認該三欄位與父卡仍一致即可，切勿用下方舊版日期範例覆蓋現行父卡內容。

```bash
TASK_METADATA_JSON='{
  "resolved_parent_status": "blocked",
  "resolved_parent_waiting_for": "Codex",
  "resolved_parent_next": "PLANNING-DECISION helper 覆核（2026-12-10）：..."
}' ai-status.sh assign INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-PLANNING-DECISION Claude2 Claude
```

</details>

## 既有證據引用（未複製，僅引用 canonical root 絕對路徑與 repo 規範路徑）

- `docs/04-uat/system-remediation-20260906/SR-LIVE-INVOICE-MAIL-20261007.md`
  （L421–456，#3225：主／唯讀共用同租戶同發票與負向獨立租戶規範、WIF `actorType` 請求與 `tenant_viewer` 角色區分）
- `tests/e2e/system-remediation/sr-live-invoice-mail-20261007/live-invoice-mail.spec.ts`
  （L101–175、260–287：三情境 preflight、主與負向單張發票約束與唯讀檢查）
- `tests/e2e/system-remediation/sr-live-invoice-mail-20261007/session-bootstrap.ts`
  （L453–464、485–488：三情境 WIF 請求字面 `actorType="tenant_admin"`、各別 expected role/scopes 與導出 `+invoice` alias）
- `tests/e2e/system-remediation/sr-live-invoice-mail-20261007/gate-evidence.py`（L150–285）與 `tests/unit/system-remediation/sr-live-invoice-mail-20261007/test_hosted_gate.py`（`HostedGateTest.setUp()`）
  （正式 `evaluate()` 對兩租戶共用發票之驗證規則）
- `support/unblock/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-MANUAL-UNBLOCK.md`
  （同目錄下的姐妹 helper 文件，含完整呼叫路徑與逐項驗收表；其舊版第 (2) 項三租戶說法已由本文件修正）
- `/home/lupin/workspace/drts-fleet-platform/.local/system-release-20261123/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123.json`
  （父任務 task spec：單一 acceptance、單一 required_acceptance key）
- `/home/lupin/workspace/drts-fleet-platform/.local/system-release-20261123/invoice-mail-live-wire-acceptance-20261128.json`
  （Codex2 2026-11-28：144 筆 repo variables 讀回、14 個缺席變數清單、`blocker.unverified_prerequisites`）
- `/home/lupin/workspace/drts-fleet-platform/.local/supervisor-monitor-20261202/1040-invoice-live-workflow-inputs-after-diagnostic-merge.json`
  （2026-12-02：198 筆 repo variables、14/14 人工輸入仍 0/14）

## AI_COLLABORATION_GUIDE.md §0.7 交付品質與驗收對照表

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| PR #3883 Finding 1：兩租戶可共用主／唯讀發票，負向須獨立租戶 | `docs/04-uat/system-remediation-20260906/SR-LIVE-INVOICE-MAIL-20261007.md:421–456`（#3225）；`tests/e2e/system-remediation/sr-live-invoice-mail-20261007/live-invoice-mail.spec.ts:101–175, 260–287`；`gate-evidence.py:150–285`；`test_hosted_gate.py` `HostedGateTest.setUp()`；本文件結論／重驗／同步下一步段落 | 舊候選 `d30442ec1` 將「三個 fixture tenant 各一張發票」寫成必要條件 → 本輪修正為先核對既有資料，主與唯讀同租戶且權限／受控 `+invoice` 收件資料符合時可共用同張發票、負向情境須獨立租戶、主與負向各僅一張；本機 `gate-evidence.py evaluate()` probe 實測共用主租戶與主發票（保留不同 actor 與獨立負向租戶）回傳 `passed`，僅將 `roInvoiceData.data.invoiceId` 改回原不同 ID 則回傳 `failed` | 本輪 worktree 內執行 `timeout 30s python3 -c ... HostedGateTest.setUp() + gate.evaluate()`（exit 0，`shared_status: passed mismatch_status: failed`）；純本機模擬證據驗證，未修改產品／測試碼 | 本機證據驗證，未對 hosted 環境發送真實 HTTP／寄信；不構成真實外部驗收 |
| PR #3883 Finding 2：區分已確認缺口與待核實前提、區分 WIF `actorType` 與唯讀 `tenant_viewer` 角色 | `.local/system-release-20261123/invoice-mail-live-wire-acceptance-20261128.json`（`blocker.unverified_prerequisites`）；`SR-LIVE-INVOICE-MAIL-20261007.md:430–438`；`session-bootstrap.ts:453–464`；本文件結論／重驗／同步下一步段落 | 舊候選 `d30442ec1` 把 WIF grant／發票／`+invoice` allowlist 均寫成確認尚缺且未區分 WIF 請求 `actorType` 與唯讀角色 → 本輪修正為明確區分 GitHub 查核已確認項（202 變數內 0/14、PR #3421 後無新 dispatch）與待授權操作者核對、缺時才補的 `unverified_prerequisites`，並釐清 bootstrap 送出字面 `actorType="tenant_admin"` 不代表授予唯讀管理權，唯讀 session 實質須為 `tenant_viewer`（具 `tenant:billing:read`、不含 `tenant:billing:write`） | 2026-12-13 GitHub 唯讀查詢（`gh api --paginate .../actions/variables`、`gh pr view 3421`、`gh run list --workflow=live-invoice-mail-acceptance.yml` 均 exit 0）與文件內容／原始碼行號逐項核對 | 本 worker 不存取 Secret Manager、GCP IAM 或 dev 租戶資料，WIF grants、既有發票與 allowlist 實況須由授權操作者核對 |
| Resolve or route missing product/contract decision & record decision / scope cut / follow-up | 本文件；父卡 `INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123`（spec `.local/system-release-20261123/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123.json`） | `4683e39d3`（PR #3730）與 `d30442ec1`（PR #3883）均確認無缺失 product/contract 決策 → 本輪同步修正前置條件與兩租戶規範，維持無需修改產品碼或裁剪父任務規格 | GitHub 唯讀查詢、`gate.evaluate()` probe、`check_canonical_consistency.py`、`check-repo-classification.mjs` 及 `sr-live-invoice-mail-20261007` Python unittest（13/13）均將於最終提交 `HEAD` 重跑讀回確認 | 父任務實質外部驗收 `actual_serialized_invoice_readback_delivery_and_download_follow_the_authorized_hosted_path` 仍待授權操作者核對並補齊缺口後，由唯一發布主控 dispatch `live-invoice-mail-acceptance.yml`；規劃文件不替代實測 |
| Produce task-scoped commit/push/PR evidence for canonical change & sync stale CI baseline | 本文件（純文件變更，無產品碼、測試或 workflow 修改）；基線為 `origin/dev` `a9fe501a1`（含 PR #3735 `1b3dd3e9e`）並保留 `4683e39d3` 與 `d30442ec1` 歷史 | 繼承已修復 `protobufjs` 弱點（1252492/1252494）之 `dev` 基線，本輪於原 PR #3883 分支正常 append 新 commit（不 rebase/amend/force-push） | 提交後對最終 `HEAD` 重跑單檔差異、`git diff --check`、`check_commit_trailers.py`、`check_canonical_consistency.py`、`check_staged_generated_files.py`、`check-repo-classification.mjs` 與 Python 13/13，推播並核對 `HEAD == remote == PR #3883 head` 後交審 | PR #3883 新候選 SHA 的遠端 GitHub CI（含 `dependency-security`、`ci-integ`）與 Codex2 獨立審查於 `handoff` 後執行，不預先宣告通過 |
| Update parent task disposition (`resolved_parent_status=blocked`, `resolved_parent_waiting_for=Codex`, `resolved_parent_next`) | Release CLI `ai-status.sh show` 讀回雙卡及本文件「Supervisor 同步父卡 next 與 helper resolved_parent_next 之修正下一步」 | 現行 `parent.next` 與 `resolved_parent_next` 雖一致但仍含舊版三租戶與未區分 `unverified_prerequisites` 措辭 → 本輪給出 1,762 字元修正後同步文字，交 Supervisor 透過 release CLI 同步更新雙卡並讀回，保留 `blocked`/`Codex`、既有 merge、驗收與發布權限 | 本輪 `ai-status.sh show` 雙卡讀回（exit 0）；worker 不跨卡寫入或執行 `assign` | 雙卡同步寫入與讀回驗證待 Supervisor 執行；merge 後維持 `blocked`/`Codex`，不得轉成 `todo` |

本輪未新增鏡像測試，亦未對未變更之產品程式執行無關的 E2E/browser/Docker 檢查；最終候選 SHA 的本地 trailer／檔案範圍／一致性檢查結果將於 `handoff` 記錄。
