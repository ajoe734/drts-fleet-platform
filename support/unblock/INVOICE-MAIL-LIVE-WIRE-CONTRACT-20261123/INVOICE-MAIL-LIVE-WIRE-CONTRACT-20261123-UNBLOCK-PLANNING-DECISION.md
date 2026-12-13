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
   `resolved_parent_at=2026-12-02T10:36:44Z`）已經把剩餘阻礙精確定性為**外部授權
   操作者的設定缺口**，不是程式缺陷、也不是產品/contract 決策缺口：
   - 14 個 `DRTS_LIVE_INVOICE_MAIL_*` GitHub repo variables（含 `TEST_AUTHORIZED`）
     全部缺席；
   - 兩個新 WIF grant（`tenant_viewer`/唯讀，另一 tenant 的 `tenant_admin`）尚未寫入
     `drts-dev-workload-identity-google-service-principals`；
   - 三個 fixture tenant 尚未各透過既有 onboarding 流程取得一筆真實發票；
   - dev SMTP 信箱的 `+invoice` alias 尚未加入 `drts-dev-smtp-recipient-allowlist`。

   這四項都是 Secret Manager／GitHub secret-store 寫入或租戶資料佈建，依既有記憶
   「What Claude cannot do here」，不是任何 agent 可以代為決定或執行的「產品/contract
   決策」。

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

於 isolated worktree 內重新查詢 GitHub 與 release CLI 狀態，確認從 2026-12-10 至 2026-12-13 外部現況與父任務決議仍完全一致：

| 檢查項 | 命令 | 結果 |
| --- | --- | --- |
| `DRTS_LIVE_INVOICE_MAIL_*` repo variables 是否已補齊 | `gh api --paginate repos/ajoe734/drts-fleet-platform/actions/variables --jq '{total: (.variables \| length), invoice_mail_vars: [.variables[] \| select(.name \| startswith("DRTS_LIVE_INVOICE_MAIL_")) \| .name]}'` | 分頁共讀回 202 筆（30+30+30+30+30+30+22），`DRTS_LIVE_INVOICE_MAIL_*` 仍 0 命中（0/14） |
| 候選 PR #3421 現況 | `gh pr view 3421 --json number,state,mergedAt,mergeCommit,headRefOid` | `state=MERGED`、`mergedAt=2026-11-23T15:55:38Z`、`headRefOid=431576debad732361340aeaadc4dd3283dfdf64b`、`mergeCommit=1b428b10a1f9df9ce9e247d8df16ba0e77fbac3a` |
| 是否已有人嘗試 dispatch 真實驗收 | `gh run list --workflow=live-invoice-mail-acceptance.yml --limit 5 --json databaseId,status,conclusion,createdAt,headSha,event,url` | 最新 run 仍為 `37689594180`（`2026-10-07T21:28:00Z`，`failure`），2026-11-23 合併後無任何新 dispatch |
| 父卡與 helper `resolved_parent_*` 讀回一致性 | `ai-status.sh show` 比對 `INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-PLANNING-DECISION` 與 `INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123` | `resolved_parent_status == parent.status == "blocked"`、`resolved_parent_waiting_for == parent.waiting_for == "Codex"`、`resolved_parent_next == parent.next` 逐字完全一致 |

## 本輪獨立重新核對（2026-12-10 歷史記錄保留）

為確認過去 8 天（2026-12-02 → 2026-12-10）狀態沒有變化，本輪在 worktree 內重新執行
（未使用 canonical root 絕對路徑，避免 approval broker 卡滿逾時）：

| 檢查項 | 命令 | 結果 |
| --- | --- | --- |
| `DRTS_LIVE_INVOICE_MAIL_*` repo variables 是否已補齊 | `gh api --paginate repos/ajoe734/drts-fleet-platform/actions/variables --jq '.variables[].name'` | 總筆數 202（12/2 時為 198，增加 4 筆與本任務無關的其他變數）；比對 `DRTS_LIVE_INVOICE_MAIL_` 前綴，仍 0 命中 |
| 候選 PR #3421 現況 | `gh pr view 3421 --json state,mergedAt,baseRefName` | `state=MERGED`、`baseRefName=dev`、`mergedAt=2026-11-23T15:55:38Z`，與父任務 `merge_sha` 一致，無需重開 |
| 是否已有人嘗試 dispatch 真實驗收 | `gh run list --workflow=live-invoice-mail-acceptance.yml --limit 5` | 最近兩筆都是 2026-10-07 的舊失敗 run（遠早於候選合併），之後沒有任何新 run；確認仍未 dispatch |

結論：外部授權操作者缺口原樣未變，與 2026-12-02 診斷一致；沒有新的產品/contract
決策需求浮現。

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

### Supervisor 父卡決議狀態（已完成並讀回確認）

- **2026-12-13 讀回結果**：Supervisor 已將 `resolved_parent_*` 寫入本 helper 並與父任務 `INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123` 逐字對齊：
  - `resolved_parent_status == "blocked"`（與父任務 `status="blocked"` 一致）
  - `resolved_parent_waiting_for == "Codex"`（與父任務 `waiting_for="Codex"` 一致）
  - `resolved_parent_next` 與父任務 `next` 逐字完全一致（包含 `2026-12-02 10:40 UTC` 補充核對與 `.local/supervisor-monitor-20261202/1040-invoice-live-workflow-inputs-after-diagnostic-merge.json` 證據路徑）。
- **交付與 merge 原則**：本輪只交付規劃文件；merge 後依既有 `apply_unblock_parent_resolution` 維持父任務 `blocked` / `waiting_for="Codex"`，原有驗收要求（`actual_serialized_invoice_readback_delivery_and_download_follow_the_authorized_hosted_path`）與發布權限均不變；不得將父任務改回 `todo`，亦不得以規劃文件替代真實 hosted 驗收。

<details>
<summary>歷史參考（2026-12-10 初版記錄；Supervisor 已完成上述 resolved_parent_* 寫入並讀回一致，無須再覆寫為舊文字）</summary>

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

## 既有證據引用（未複製，僅引用 canonical root 絕對路徑）

- `support/unblock/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-MANUAL-UNBLOCK.md`
  （同目錄下的姐妹 helper 文件，含完整呼叫路徑與逐項驗收表）
- `/home/lupin/workspace/drts-fleet-platform/.local/system-release-20261123/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123.json`
  （父任務 task spec：單一 acceptance、單一 required_acceptance key）
- `/home/lupin/workspace/drts-fleet-platform/.local/system-release-20261123/invoice-mail-live-wire-acceptance-20261128.json`
  （Codex2 2026-11-28：144 筆 repo variables 讀回、14 個缺席變數清單）
- `/home/lupin/workspace/drts-fleet-platform/.local/supervisor-monitor-20261202/1040-invoice-live-workflow-inputs-after-diagnostic-merge.json`
  （2026-12-02：198 筆 repo variables、14/14 人工輸入仍 0/14）

## AI_COLLABORATION_GUIDE.md §0.7 交付品質與驗收對照表

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| Resolve or route missing product/contract decision & record decision / scope cut / follow-up | `support/unblock/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-PLANNING-DECISION.md`；父卡 `INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123`（spec `.local/system-release-20261123/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123.json`） | `4683e39d3`（PR #3730）已確認無缺失 product/contract 決策 → 本輪重驗外部現況仍未變（202 variables、0/14 `DRTS_LIVE_INVOICE_MAIL_*`、PR #3421 已合併、live workflow 仍無新 dispatch），維持無需修改或裁剪規格 | `gh api --paginate repos/ajoe734/drts-fleet-platform/actions/variables`（exit 0）；`gh pr view 3421`（exit 0）；`gh run list --workflow=live-invoice-mail-acceptance.yml --limit 5`（exit 0）；`python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD`（提交前基線驗證 exit 0，`[consistency] OK`）；`node tools/ci/check-repo-classification.mjs`（exit 0，8441 files）；`python3 -m unittest discover -s tests/unit/system-remediation/sr-live-invoice-mail-20261007 -p 'test_*.py' -v`（exit 0，13/13 OK） | 父任務實質外部驗收 `actual_serialized_invoice_readback_delivery_and_download_follow_the_authorized_hosted_path` 仍待授權操作者補齊 4 項前置設定並由唯一發布主控 dispatch `live-invoice-mail-acceptance.yml`；規劃文件不替代實測 |
| Produce task-scoped commit/push/PR evidence for canonical change & sync stale CI baseline | 本文件（純文件變更，無產品碼、測試或 workflow 修改）；基線由 `2cbc33560` 同步至 `origin/dev` `a9fe501a1`（含 PR #3735 `1b3dd3e9e`）並保留 `4683e39d3` 提交歷史 | 舊候選 `4683e39d3`（PR #3730）在 `CI (integration trunk)` run `48448119677` 因 `dependency-security`（`protobufjs` 1252492/1252494）與 `ci-integ` 失敗 → 同步後繼承 PR #3735 修復（`dev` run `49095540973` `dependency-security` success；PR #3487 `dependency-security` 與 `ci-integ` 均 success） | 本輪先以 `git merge --ff-only origin/dev` 與 `git merge --no-edit 4683e39d3` 保留歷史；提交後將對最終 `HEAD` 重跑 `check_commit_trailers.py`、`check_canonical_consistency.py`、`check_staged_generated_files.py`、`check-repo-classification.mjs` 及 `sr-live-invoice-mail-20261007` Python unittest 並推播新 PR 交審 | 新候選 PR 的遠端 GitHub CI（含 `dependency-security`、`ci-integ`）與 Codex2 獨立審查於 handoff 後執行，不預先宣告通過 |
| Update parent task disposition (`resolved_parent_status=blocked`, `resolved_parent_waiting_for=Codex`, `resolved_parent_next`) | Release CLI `ai-status.sh show` 讀回 `INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-PLANNING-DECISION` 與 `INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123` | 2026-12-10 初版尚無 `resolved_parent_*` → 2026-12-13 Supervisor 已寫入並於 `handoff` 前再次讀回確認三欄與父卡完全一致 | Release `ai-status.sh show` 雙卡比對（exit 0：`status=="blocked"`、`waiting_for=="Codex"`、`next` 逐字相等） | 不適用（中繼資料由 Supervisor 維護，owner 僅讀回驗證且不改權限或狀態） |

本輪未新增鏡像測試，亦未對未變更之產品程式執行無關的 E2E/browser/Docker 檢查；最終候選 SHA 的本地 trailer／檔案範圍／一致性檢查結果與新 PR 編號將於 `handoff` 記錄。
