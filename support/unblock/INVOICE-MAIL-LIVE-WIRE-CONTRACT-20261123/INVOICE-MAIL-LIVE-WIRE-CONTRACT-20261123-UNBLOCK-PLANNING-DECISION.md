# INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123：planning-decision unblock 診斷

- Helper：`INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-PLANNING-DECISION`
  （`helper_kind=planning_decision`，`auto_created_by=chairman-blocked-task-triage`）
- Owner / reviewer：Claude2 / Claude
- 查核日期：2026-12-10 UTC
- 查核 source：worktree HEAD `2cbc33560`（`origin/dev`）
- 交付範圍：本文件；未修改產品、E2E、workflow 或控制平面。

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

## 本輪獨立重新核對（非沿用舊證據）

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

### Supervisor 必須在本 helper merge 前執行的動作

本 helper 是受 `ORCH_DISPATCH_ROLE=owner` 派工的 worker；`_guard_worker_command`
只允許 `start/progress/note/handoff/approve/reopen/blocker/system-block/
record-acceptance/request-acceptance-review/decline-acceptance-review`，`assign`
不在清單內，因此本 worker **無法**自己把 `resolved_parent_status`/
`resolved_parent_waiting_for`/`resolved_parent_next` 寫進這張 helper 任務。

這組欄位若留空，`apply_unblock_parent_resolution`（`ai_status.py`
`unblock_parent_resolution_fields`）在 merge 時會退回預設值：
`resolved_parent_status` 預設 `"todo"`、`resolved_parent_next` 預設
`"Unblock resolution complete via ...: <handoff message>"`——這會把仍然卡在外部
授權缺口的父任務誤寫成 `todo`（看起來已解除阻礙），是錯的。

因此，Supervisor 必須在本 helper 進入 merge/`reconcile-candidate` **之前**，用
release CLI 執行（非 dispatched worker context，不受上述守門限制）：

```bash
TASK_METADATA_JSON='{
  "resolved_parent_status": "blocked",
  "resolved_parent_waiting_for": "Codex",
  "resolved_parent_next": "PLANNING-DECISION helper 覆核（2026-12-10）：父任務沒有缺失的 product/contract 決策，acceptance 語意單一且完整。沿用姐妹 helper UNBLOCK-MANUAL-UNBLOCK（2026-12-02 已結案）的定性：剩餘唯一阻礙是外部授權操作者設定缺口，非程式缺陷。candidate 431576debad732361340aeaadc4dd3283dfdf64b（PR #3421）已 approve/CI green/merge=1b428b10a1f9df9ce9e247d8df16ba0e77fbac3a，已隨 2026-11-27 deploy-dev run 45953703847 上線，無需重開。本輪重新核對：gh api 讀回 202 筆 repo variables，DRTS_LIVE_INVOICE_MAIL_* 仍 0/14 命中；live-invoice-mail-acceptance.yml 最近一次 run 仍是 2026-10-07 的舊失敗，未曾針對本候選 dispatch。待授權操作者完成：(1) 於 drts-dev-workload-identity-google-service-principals 新增 tenant_viewer/唯讀與另一 tenant 的 tenant_admin 兩個 WIF grant；(2) 透過既有 tenant onboarding 流程為三個 fixture tenant 各取得一筆真實發票；(3) 把 dev SMTP 信箱 +invoice alias 加入 drts-dev-smtp-recipient-allowlist；(4) 設定 14 個 DRTS_LIVE_INVOICE_MAIL_* repo variables（含 TEST_AUTHORIZED）。完成後由唯一發布主控以該已審不可變 SHA dispatch live-invoice-mail-acceptance.yml，取得真實寄送/收件/重送/受控下載證據後才 record-acceptance。詳見 support/unblock/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-PLANNING-DECISION.md。"
}' ai-status.sh assign INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-PLANNING-DECISION Claude2 Claude
```

這與 `UNBLOCK-MANUAL-UNBLOCK` 已成功寫回父任務的現況逐字一致，只把
`resolved_parent_at`／覆核時間前進到本輪；merge 後 `apply_unblock_parent_resolution`
會用這組欄位把內容**原樣**重新寫回父任務（`last_update` 前進，`status`/`next`/
`waiting_for` 不變）。若 Supervisor 省略此步，請在 merge 後立即核對父任務
`next` 是否被預設值覆蓋成誤導性的 `"todo"`／佔位文字，並手動用同一組 JSON 修正。

## 既有證據引用（未複製，僅引用 canonical root 絕對路徑）

- `support/unblock/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123-UNBLOCK-MANUAL-UNBLOCK.md`
  （同目錄下的姐妹 helper 文件，含完整呼叫路徑與逐項驗收表）
- `/home/lupin/workspace/drts-fleet-platform/.local/system-release-20261123/INVOICE-MAIL-LIVE-WIRE-CONTRACT-20261123.json`
  （父任務 task spec：單一 acceptance、單一 required_acceptance key）
- `/home/lupin/workspace/drts-fleet-platform/.local/system-release-20261123/invoice-mail-live-wire-acceptance-20261128.json`
  （Codex2 2026-11-28：144 筆 repo variables 讀回、14 個缺席變數清單）
- `/home/lupin/workspace/drts-fleet-platform/.local/supervisor-monitor-20261202/1040-invoice-live-workflow-inputs-after-diagnostic-merge.json`
  （2026-12-02：198 筆 repo variables、14/14 人工輸入仍 0/14）

本輪所有主動啟動的本機檢查（上表三項 `gh` 命令）都已完成並讀取結果後才 handoff；
沒有背景執行中的檢查。本輪未新增、修改任何產品碼、測試或 workflow 檔案。
