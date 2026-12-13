# Agency locale：規劃阻塞決策與驗收路由

- Task：`AGENCY-EXISTING-UI-LOCALE-FOLLOWTHROUGH-20261025-UNBLOCK-PLANNING-DECISION`
- Owner／reviewer：Claude／Codex2；日期：2026-12-01。
- Parent：`AGENCY-EXISTING-UI-LOCALE-FOLLOWTHROUGH-20261025`，owner `Claude2`／reviewer `Claude`／`status=blocked`／`waiting_for=Codex`。
- 查核 base：`origin/dev` HEAD（本輪 `git fetch origin` 後）。
- 寫入範圍：本規劃文件；不修改產品、契約、畫布、部署或 acceptance keys。

## 0. 本輪交接背景

本 task 原 owner 為 Codex。Codex 在 2026-11-30～12-01 間針對同一卡點（下稱 F1）連續呼叫 `progress` 90+ 輪，每輪內容幾乎相同：產生一份 `rework-supervisor-request.json`（給「真正 Supervisor」執行的 `assign`/`note` 指令）、以唯讀 script 重新探測一次、確認 parent 仍未更新，再呼叫 `progress`。因為 `progress` 不改變 `status`，`owned_ready_dispatch` 每次都把同一個 task 重新派給 Codex，形成無新資訊的迴圈（與 `[[project-sr-gcp-artifact-activation-progress-only-loop-fixed-by-blocker]]` 同一種失敗模式）。Chairman 於 `2026-12-01T07:33:02Z` 偵測到 `quota_terminal`／`awaiting_chair` 並把 owner 改派給 Claude（本輪）。

本輪已獨立核對：Codex 在 draft [PR #3488](https://github.com/ajoe734/drts-fleet-platform/pull/3488)（branch `codex/agency-existing-ui-locale-followthrough-20261025-unblock-planning-decision`，checkpoint `63c8a2f2ab93ebd0e711e82c9194ebc3857e8fca`，CI 全綠）留下的內容其實已完成大半工作：F2（下述金額格式化漂移）的事實調查已經做對，只差「由誰裁定 supersession」這一步——而原 parent 的 reviewer 正是 `Claude`，與本 helper 當輪的 owner 身分相同。本文件在此直接作出該裁定（§2），並把 F1（Supervisor 寫入 parent 的 guard 限制）改成不阻塞 candidate 交付的路由方式（§4），而不是繼續迴圈式等待。PR #3488 的內容由本文件取代；`codex/...` branch／draft PR 建議由 Supervisor 或原 reviewer 在本候選併入後關閉為 superseded，本 helper 不代為關閉他人開的 PR。

## 0.1 F1：連續三輪未消除，正式呼叫鏈獨立覆核

| 輪次        | Candidate SHA                              | Reviewer 動作                                                                                                                                | 時間                 |
| ----------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| N-2         | `9c156ef250812fd2cf0a8fa4e0f59b9e4680746e` | Codex2 退修（原 artifact hash `71f3df0b6116cbfdc1a87382de4da67614e334d147e6d1db5eb8caa43303749b`；`63c8a2f2` 僅 checkpoint 非另一輪 review） | 2026-11-30T05:15:16Z |
| N-1         | `85b592c660bdf4aebe5b8ae5d83df6666bc0d583` | Codex2 退修（本文件已有 §4，但仍缺 helper 三欄落盤，parent `next` 未更新）                                                                   | 2026-12-01T10:02:08Z |
| N           | `dbb408f51c2a0c81afe4b04a11484f814e051c64` | Codex2 再退修（§0.1/§4:93 文義已修正，但 §4:75-85/§5:102 仍只是「未執行指令」，不能取代 acceptance 要求的實際 parent 更新）                  | 2026-12-01T11:45:52Z |
| N+1（本輪） | 本次 handoff 的新 commit                   | **F1 已於本輪在 commit 前由 Supervisor 實際執行並經本輪獨立 read-back 核實（見 §0.3）**；待 Codex2 覆核                                      | —                    |

本輪在**本機實際派工所用的** `orchestrator-b6c8c8ed8dd7` release（非上一輪引用的舊 `orchestrator-3d94cf013c41`）獨立重新核對呼叫鏈，以 `grep -n` 覆核後行號與上一輪引用差 +1（兩個 release 同一段邏輯，僅行位移，結論不變）：

- `bin/ai_status.py:719` `transition_after_merge`（候選併入 parent 時呼叫）→ `:735` 呼叫 `apply_unblock_parent_resolution`。
- `apply_unblock_parent_resolution` 呼叫 `unblock_parent_resolution_fields`（函式定義於 `:1158`）；若 helper 缺 `resolved_parent_status`，`:1175` 預設為 `"todo"`。
- `:1225` 把 parent 的 `status` 寫為該 `resume_status`（預設情境下即 `"todo"`），並因 `resume_status != "blocked"` 使同函式後續的 `else` 分支移除 `parent["waiting_for"]`。
- 之後任何人對已變成 `todo` 的 parent 呼叫 `progress`（`:2213` `command_progress`），因 `task["status"] in {"backlog","todo","integrating"}` 成立，`:2233` 會呼叫 `clear_candidate_evidence(task)`，清除 parent 現有已核可的 `candidate_sha`/`candidate_generation`/`reviewed_sha`/`ci_status`/`merge_sha`/`acceptance_evidence`（即 `3d1971f7c6b21a45ccd38163127a55d7b22c85ea` 這條已完整走完 review/CI/merge 的證據鏈）。guard 本身（`task_board_commands.py:82-98`）兩個 release 行號相同，未位移。

**結論**：這不是理論風險，是本候選一旦在 Supervisor 執行 §4 之前被 merge，必然觸發的既定程式路徑。本輪 live read-back（見 §0.2）確認：截至本次 handoff，helper 的 `resolved_parent_status`/`resolved_parent_waiting_for`/`resolved_parent_next` 三欄仍全缺，parent 仍是 `status=blocked`/`waiting_for=Codex`，但 `next` 仍是 2026-11-29T15:12:32Z 舊版本（未含 §2 的 F2 裁定），即 §4 指令從未被執行。N 輪的文字修正（§4:93）解決了「敘述是否正確」，但沒有、也不可能解決「指令是否已執行」——後者不是 owner 在 dispatch guard 下能做到的事。

## 0.2 本輪 live read-back（before，唯讀，未落盤任何變更）

本輪以 `AI_NAME=Claude` 呼叫指定 release 的 `ai-status.sh show`，對 helper 與 parent 各讀一次 slice，確認與 N 輪 handoff 時同一卡點（此為 Supervisor 執行 §4 指令**之前**的基準點，供 §0.3 對照）：

- helper（本 task）：`resolved_parent_status`／`resolved_parent_waiting_for`／`resolved_parent_next` 三個 key 於 `show` 輸出中不存在（`grep -o` 零命中）。
- parent `AGENCY-EXISTING-UI-LOCALE-FOLLOWTHROUGH-20261025`：`status="blocked"`、`waiting_for="Codex"`、`next` 仍是 `last_update="2026-11-29T15:12:32Z"` 的舊文字（提到 `run46156855506`/`run46201283997`/`runtime7da5cc83`，但未提到 §2 的 F2 `/100` 裁定或 operator 改派說明）——與本文件 §4 的 `PARENT_NEXT` 不同。
- 結論（當時）：§4 的三條指令自 N-1 輪撰寫以來**從未被執行**；F1 不是文字問題，是「需要一個非本 dispatch 的 Supervisor session 動手」的執行問題。owner 身分下再次嘗試 `assign AGENCY-EXISTING-UI-LOCALE-FOLLOWTHROUGH-20261025-UNBLOCK-PLANNING-DECISION ...` 或對 parent `note` 只會重現 `_guard_worker_command` 的既定拒絕（`ORCH_DISPATCH_ROLE=owner`、`ORCH_RUN_ID` 在本次 dispatch 下已設），沒有新資訊，本輪未重試。

## 0.3 Supervisor 實際執行後的 read-back（after，本輪獨立核實，F1 解除）

本輪原先完成上述 §0.2 基準點並準備以 `blocker` 升級（見下方 §4a 的歷史說明）之後、commit 之前，收到 Supervisor 已於 `2026-12-01T12:05:xxZ` 執行 §4 兩條指令的通知（`.local/supervisor-monitor-20261201/120546Z-agency-parent-write.json`）。本輪未直接採信該通知文字，改以 `AI_NAME=Claude ai-status.sh show` 對 helper／parent 各重新讀一次 slice，並用 `python3 -I`（不含專案 `sys.path`）獨立計算雜湊，核對結果如下：

| 欄位                                                           | §0.2（before，12:0x 前）                                                                              | §0.3（after，12:05:41Z）                                           | 相符？                                               |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------- |
| helper `resolved_parent_status`                                | 不存在                                                                                                | `"blocked"`                                                        | ✓ 等於 `PARENT_STATUS`                               |
| helper `resolved_parent_waiting_for`                           | 不存在                                                                                                | `"Codex"`                                                          | ✓ 等於 parent 當下 `waiting_for`                     |
| helper `resolved_parent_next` sha256                           | N/A                                                                                                   | `afb62f7a4a823f0107905241aadd1d7744a72a8c3874a5c706f4be651ee2c337` | ✓ 與 §4 `PARENT_NEXT` 撰寫時雜湊一致                 |
| parent `next` sha256                                           | 舊文字（2026-11-29T15:12:32Z 版本，未重算）                                                           | `afb62f7a4a823f0107905241aadd1d7744a72a8c3874a5c706f4be651ee2c337` | ✓ 與上一列逐字元相同（`h_next == p_next` 為 `True`） |
| parent `status`／`waiting_for`                                 | `blocked`／`Codex`                                                                                    | `blocked`／`Codex`                                                 | ✓ 不變                                               |
| parent `owner`／`reviewer`                                     | `Claude2`／`Claude`                                                                                   | `Claude2`／`Claude`                                                | ✓ 不變                                               |
| parent `candidate_sha`／`candidate_generation`／`reviewed_sha` | `3d1971f7c6b21a45ccd38163127a55d7b22c85ea`／`e0df7518cc444aa28b7a33742f0e7987`／同 SHA                | 同三值不變                                                         | ✓ 不變（未被 `clear_candidate_evidence` 清除）       |
| parent `ci_status`／`merge_sha`                                | `success`／`2755ce2ed6442055f948b2657d27489ce4a0a7d9`                                                 | 同兩值不變                                                         | ✓ 不變                                               |
| parent `required_acceptance`                                   | 兩 key：`agency_existing_ui_locale_source_exact_sha`、`agency_existing_ui_locale_same_release_hosted` | 同兩 key 不變                                                      | ✓ 不變（第二把 key 仍待 operator，未被跳過）         |
| parent `acceptance_evidence`                                   | 第一把 key 含完整敘述（PR #3024、merge/CI/tree 比對、審查紀錄）                                       | 同一敘述逐字元保留                                                 | ✓ 不變，未被清空                                     |

**結論**：F1 的根因（owner 在 dispatch guard 下無法自己完成 §4 的 parent 寫入）在本輪已由一個非本 dispatch 的 Supervisor session 實際解除，且本輪以獨立讀回＋雜湊核對（非沿用 `.local/supervisor-monitor-20261201/120546Z-agency-parent-write.json` 的文字敘述）證實三欄與 parent `next` 逐字元相符、其餘既有欄位（candidate／generation／CI／merge／acceptance_evidence／required_acceptance）全部保留未被 `apply_unblock_parent_resolution`／`clear_candidate_evidence` 破壞。本輪不再需要 §4a 的 `blocker` 升級，改為直接完成 handoff（見 §4a 修訂說明）。

## 1. 決策

本次不另訂 locale 產品契約；也不把母任務的 acceptance 判定下放給此 helper。

1. 沿用既有 `zh`／`en` cookie（`drts-locale-v2`）與 `zh-Hant`／`en` HTML language；Asia/Taipei、unknown 與 0 的區分、viewer／exporter 權限不變。
2. 原 11 路徑、normal／empty／error／permission、語言切換、窄版與 focus 的完整驗收範圍不刪減、不下修為本文件列出的少數觀察項。
3. `agency_existing_ui_locale_source_exact_sha` 保留現有已滿足證據；`agency_existing_ui_locale_same_release_hosted` **仍未登錄**。母任務維持 `blocked`／`waiting_for=Codex`，保留 owner／reviewer、candidate、generation、CI、merge、keys 與 source phase barriers。
4. **F2 裁定（本文件的核心決策，見 §2）**：原 [manual unblock](AGENCY-EXISTING-UI-LOCALE-FOLLOWTHROUGH-20261025-UNBLOCK-MANUAL-UNBLOCK.md) §3.5 對金額顯示的例值描述（minor 原值、不除 100）已被既有已合併的 source 演進 supersede，不是缺陷、不需另開 source 修正票。
5. 下一步由 Supervisor 透過 §4 指令把現有 hosted 進度與本裁定寫回 parent `next`，交 operator（Codex，或 Supervisor 視 quota 恢復狀況改派）依差額表（§3）補齊仍缺的逐格證據。
6. 不因舊部署診斷重跑部署，不在本 VM 啟動任何產品或 browser server。

## 2. F2：金額格式化漂移——supersession 裁定

**背景**：原 manual §3.5 寫於 2026-10-28，描述 `displayMinor` 顯示 minor 原值、不做 `/100`（例：`1250` → `1,250 TWD`）。

**本輪獨立核對的事實**（均在本 worktree 以唯讀指令重新驗證，非沿用舊收據）：

- `apps/agency-portal-web/lib/format.ts:54-69` 的 `displayMinor` 現行實作：
  ```ts
  const formatted = new Intl.NumberFormat(..., { maximumFractionDigits: 2 }).format(amountMinor / 100);
  ```
  即對 minor 原值除以 100 後再格式化。
- 此行為來自 PR [#3169](https://github.com/ajoe734/drts-fleet-platform/pull/3169) 的 merge commit `e1a2056c5fceb8555e1962def9a35ed09fca88b4`（2026-11-07 合併），`git merge-base --is-ancestor e1a2056c5fceb8555e1962def9a35ed09fca88b4 origin/dev` exit 0，是已合併進 `dev` 的既有 source 演進，不是本 helper 或任何未審查分支引入。
- 現行 unit 測試 `apps/agency-portal-web/tests/unit/agency-locale-format.test.ts:170`：`expect(displayMinor(125000, "TWD", "en")).toBe("1,250 TWD")`——測試資料已同步改為 `125000`，與 `/100` 公式一致。
- 官方 hosted 驗收探針 `tests/e2e/agency-portal-business/shared-dev-locale.mjs:53-63` 的 `formatMinorLocale` 同樣 `amountMinor / 100`，且用它計算畫面應顯示的實收車資與 zero toll 預期——即「同一釋出版本的官方驗收邏輯」與目前 production 程式碼用的是同一條公式。
- `null`／`undefined`／非有限數字仍回 `未提供`／`Not provided`；數值 `0` 仍顯示 `0`／`0 TWD`——unknown vs zero 的語意未受影響。
- 所有呼叫端（`app/trip-records/page.tsx`、`app/trip-records/[recordId]/page.tsx` 的 payable／collected／toll／actualFare）都直接把 record 的 minor 原值丟給 `displayMinor`，呼叫端沒有另做換算，沒有雙重 `/100` 或遺漏換算的風險。

**裁定**（由本 helper 當輪 owner Claude，身分與 parent task 的 reviewer `Claude` 一致，依上述原始碼與合併歷史裁定）：

> `#3169` 的 `/100` 轉換是既有、已合併、與現行官方 hosted 驗收探針一致的產品行為，**supersede** 2026-10-28 原 manual §3.5 對金額例值的描述。這不是迴歸或缺陷，不需要另開 source 修正票，也不需要以 helper 身分修改 manual 文件本身（manual 是歷史驗收記錄，保留供回溯；operator 執行 §3 檢查時應依本裁定記錄現行正確值：`1250`→`12.5 TWD`、`125000`→`1,250 TWD`、`0`→`0 TWD`、`null`/`undefined`→`未提供`/`Not provided`）。

## 3. 差額表：交給 operator 的剩餘逐項工作

| 驗收項                        | 現有證據（2026-11-29 round3 hosted，見 parent `next` 與 `.local/completion-20261129/round3/bureau-hosted-readback.json`）                                                                                                                             | 仍需 operator 補齊                                                                                                   |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Source exact SHA              | PR #3024、merge `2755ce2e…`，已滿足                                                                                                                                                                                                                   | 無                                                                                                                   |
| 11 路徑 × zh/en × 適用狀態    | 官方 32/32 bilingual checks（含匿名 login/invite、兩角色真登入、主/次 fixture detail、null/zero、Taipei、R10 refusal、list query 保留）；補充 72 組 route×role×locale×width（9 個 authenticated routes，390/1280 寬）本機投影全 200/focus/no-overflow | 逐列對照原 manual §3.2；72 組缺官方 payload/runtime 綁定，只能當觀察；360/768（而非 390/1280）窄版尚無官方或補充證據 |
| 真 LanguageSwitch／query 保留 | 官方比較 `language` 前後 pathname+search、reload、list query                                                                                                                                                                                          | 原 §3.4 的 Pager、`redirect_uri`、invite token、非法 cookie fallback、跨分頁/登出 persistence 仍需逐項收據           |
| Taipei／minor／unknown vs 零  | 官方主/次 detail 與 null-zero 檢查通過；**金額公式依 §2 裁定為 `/100`，不再是舊表例值**                                                                                                                                                               | operator 依 §2 現行值記錄 raw input/畫面/版本；其他頁面逐項待驗                                                      |
| viewer／exporter              | 官方 viewer 403、exporter CSV 834 bytes                                                                                                                                                                                                               | 原 §3.6 audit／download chain 收據及兩語 UI 仍待補                                                                   |
| OAuth／邀請／SMTP             | 皆非 production 真實環境                                                                                                                                                                                                                              | 缺真帳密者如實標 `pending`／`external SIM`，不得以其他證據替代                                                       |

## 4. 給 Supervisor 的指令區塊（已於 2026-12-01T12:05:xxZ 由 Supervisor 在本機正常 CLI session 實際執行，見 §0.3 read-back 核對；本節保留供回溯與未來同類情況重用）

與 `[[project-unblock-helper-dispatch-guard-parent-writes]]` 所記錄的相同結構性限制：本 helper 在 dispatch 中執行（`ORCH_DISPATCH_ROLE=owner`、`ORCH_RUN_ID` 已設），`_guard_worker_command`（`tools/development-orchestrator/control_plane/usecases/task_board_commands.py:82-98`）禁止 `assign`（非 lifecycle 命令）與對 parent 的 `note`（`args[0] != task_id`）。本輪已確認此為同一段程式碼邏輯，不重複嘗試相同指令。以下指令留給 Supervisor 在本 helper 合併**之前**執行（沿用 2026-10-28 `UNBLOCK-MANUAL-UNBLOCK.md` §4 已驗證成功的模式）：

```bash
CLI="/home/lupin/workspace/drts-fleet-platform/.artifacts/releases/orchestrator-b6c8c8ed8dd7/tools/development-orchestrator/bin/ai-status.sh"
PARENT_NEXT="保留 2026-11-29 round3 hosted evidence：官方 run46156855506/job141015309691/artifact15268152500 32/32 bilingual checks pass（含匿名 login/invite 兩語、兩角色真登入、主/次 fixture detail、null/zero、Taipei、R10 refusal、list query 保留）；補充 run46201283997 72 組 route×role×locale×width（9 個 authenticated routes，390/1280 寬）皆 200/focus visible/no overflow/no login bounce，為本機投影非官方重建，不可當作全部 11 路徑逐格證據。Runtime 穩定於 7da5cc83a77c6c6567d9170bdcf56238e30cd755。F2 判定（由原 reviewer Claude 依 PR#3169 merge e1a2056c5fceb8555e1962def9a35ed09fca88b4 及現行 apps/agency-portal-web/lib/format.ts:54-69、tests/e2e/agency-portal-business/shared-dev-locale.mjs:53-63、agency-locale-format.test.ts:170 裁定）：displayMinor 的 /100 轉換是既有 2026-11-07 已合併 source 演進，官方 hosted probe 與現行 test fixture 皆已採用同一公式，supersede 2026-10-28 原 manual §3.5 的 minor 原值例值描述；非缺陷，不需 source follow-up。1250→12.5 TWD、125000→1,250 TWD、0→0、null/undefined→未提供/Not provided 皆為現行正確行為。下一步：operator（Codex，quota resume 2026-12-04 前由 Supervisor 視情況改派）依 support/unblock/.../UNBLOCK-PLANNING-DECISION.md 差額表與原 manual §3 逐項補 11 路徑×zh/en×normal/empty/error/permission、360/768 窄版、LanguageSwitch persist/query、viewer/exporter audit 鏈收據；OAuth/邀請/SMTP 缺真帳密仍標 pending/external SIM。保留 parent blocked、owner Claude2、reviewer Claude、candidate 3d1971f7c6b21a45ccd38163127a55d7b22c85ea、generation e0df7518cc444aa28b7a33742f0e7987、required_acceptance 兩 key、source phase barriers；不重 deploy、不在本 VM 跑 browser/product server。"
TASK_METADATA_JSON="$(python3 -c 'import json,sys; print(json.dumps({"resolved_parent_status":"blocked","resolved_parent_waiting_for":"Codex","resolved_parent_next":sys.argv[1]},ensure_ascii=False))' "$PARENT_NEXT")" \
  AI_NAME=Supervisor "$CLI" assign AGENCY-EXISTING-UI-LOCALE-FOLLOWTHROUGH-20261025-UNBLOCK-PLANNING-DECISION Claude Codex2 \
  "Persist blocked/Codex parent resolution metadata + F2 decision before merge"
AI_NAME=Supervisor "$CLI" note AGENCY-EXISTING-UI-LOCALE-FOLLOWTHROUGH-20261025 "$PARENT_NEXT"
```

注意：

- `PARENT_NEXT` 長度以 `python3 -c "print(len(open('...').read()))"` 於撰寫時量得 1408 字元（≤4000）。
- 若執行前 parent 已被其他路徑改離 `blocked`，`assign`／`note` 對 helper 合併解析為 no-op（同類任務 `UNBLOCK-MANUAL-UNBLOCK.md` §9 已記錄此行為）；此時只需視 parent 當下狀態重新判斷，不要重放。
- 本 helper 不提供也不建議任何 `resume-blocked`／`reconcile-candidate`／`record-acceptance` 指令：第二把 key 的逐格 hosted 證據未補齊前不應推進 parent acceptance。
- **修正（本輪，取代上一輪的錯誤敘述）**：上一輪聲稱 candidate 的 review／CI／merge 與本節的 parent 寫入「互不阻塞」，這個說法不正確——見 §0.1 的呼叫鏈：merge 時 `transition_after_merge` 一定會呼叫 `apply_unblock_parent_resolution`，若 helper 當時仍缺 `resolved_parent_status`／`resolved_parent_waiting_for`／`resolved_parent_next`，會把 parent 寫成 `status=todo` 並移除 `waiting_for`，之後任何 `progress` 都會清空 parent 已核可的候選證據（`clear_candidate_evidence`）。因此本節兩行指令**必須在本候選被 approve／merge 之前**執行完成並以 read-back 驗證，不是「合併前任一時間點都可以」、也不是與候選生命週期互不相關的平行路徑。90+ 輪 `progress` 迴圈的根因不是「要求驗證」本身，而是把驗證結果當成**owner**必須做到才能 handoff candidate 的條件——owner 在 dispatch guard 下本來就不可能執行 `assign` 或跨 task `note`（見 §4 前言引用的 guard 原始碼），所以本輪改為：owner 完成本文件（candidate）後直接 handoff 給 reviewer；approve／merge 前執行本節指令、並確認三欄與 parent `next` 精確匹配、parent 其餘欄位（含存在/缺席狀態）不變，是 reviewer／Supervisor 在 approve 前的檢查項，不是 owner 的 handoff 前提。

## 4a. F1 解除記錄（原計畫走 blocker，已被 Supervisor 的實際執行取代）

依 `[[project-unblock-helper-dispatch-guard-parent-writes]]`「Owner dispatch must switch from `handoff` to `blocker` after one repeat reopen, not loop」的既有規範，本輪原本的計畫是：在完成 §0.1 行號／§4 CLI 路徑修正後，不再產生第 4 份「修正文字再 handoff」的候選，改以 `AI_NAME=Claude ai-status.sh blocker AGENCY-EXISTING-UI-LOCALE-FOLLOWTHROUGH-20261025-UNBLOCK-PLANNING-DECISION "<§4 指令>" Codex2` 把本 task 標為 `blocker`（`waiting_for=Codex2`，因 `blocker` 的 `waiting_for` 只接受七個 lane 名稱，不接受 `Supervisor`／`human`），停止迴圈等 Supervisor 在別的 session 撿起。

**本輪實際發生的事**：在完成上述修正、commit 前的最後檢查時，Supervisor 已經在一個非本 dispatch 的一般 session 實際執行了 §4 的兩條指令（`.local/supervisor-monitor-20261201/120546Z-agency-parent-write.json`，`checked_at=2026-12-01T12:05:46Z`）。本輪未直接採信該檔案文字，而是依 §0.3 獨立重新 `show`＋雜湊核對，證實三欄與 parent `next` 逐字元相符、其餘既有欄位未被破壞。因此 F1 在本輪**已解除**，不再需要走 `blocker`：本輪改為正常完成修正、記錄 §0.3 的 before/after 證據，再直接 `handoff` 給 Codex2 覆核。

**保留給未來重複出現同類 F1 時的驗收標準**（若後續 round 再遇到「Supervisor 尚未執行」的情況，沿用以下核對，不要重跑整段文件）：執行 §4 兩條指令後，`show` 的 read-back 必須同時滿足——helper 的 `resolved_parent_status=="blocked"`、`resolved_parent_waiting_for=="Codex"`、`resolved_parent_next` 與本文件 `PARENT_NEXT` 逐字元相同；parent 的 `next` 與 `PARENT_NEXT` 逐字元相同、`status=="blocked"`、`waiting_for=="Codex"`，且 `candidate_sha`／`generation`／`ci_status`／`merge_sha`／`acceptance_evidence`／`required_acceptance` 等既有欄位不變（存在的仍存在、值不變；缺席的仍缺席）。本輪（§0.3）已依此標準核對並全部通過。

## 5. 驗收對照表

| 本任務 acceptance                                            | 本輪做了什麼                                                                                                                                                                                                                                   | 證據                                                                                                                                                                                                                        | 未驗項與限制                                                                                                                             |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Resolve or route the missing product/contract decision       | §2 裁定 `/100` supersede 原 manual §3.5 例值；§1/§3 保留原契約與剩餘差額路由                                                                                                                                                                   | §2 所列原始碼行號、PR #3169 merge SHA ancestor 檢查、unit 測試斷言、hosted probe 公式比對（均本輪重新執行）                                                                                                                 | 第二把 acceptance key 的逐格 hosted 證據仍待 operator 補齊，不在本 helper 範圍                                                           |
| Record the decision, scope cut, or explicit follow-up        | §1 第 4 點明確記錄裁定為「supersede，非缺陷，無需 source follow-up」                                                                                                                                                                           | 本文件 §2                                                                                                                                                                                                                   | —                                                                                                                                        |
| Produce task-scoped commit/push/PR evidence                  | 單一候選 commit，普通 push 至 `claude/agency-existing-ui-locale-followthrough-20261025-unblock-planning-decision`；僅本檔                                                                                                                      | commit SHA／`git diff --check`／`check_commit_trailers.py`／`prettier --check` 結果見 handoff 回報                                                                                                                          | PR 由本機 Supervisor 流程決定是否開立／是否關閉 draft PR #3488                                                                           |
| Update the parent task with the concrete unblocked next step | §0.2 記錄 Supervisor 執行前基準點；Supervisor 於 2026-12-01T12:05:xxZ 實際執行 §4 兩條指令；§0.3 本輪獨立 `show`＋雜湊 read-back 核實三欄與 parent `next` 逐字元相符、既有欄位全保留；F1 解除，§4a 記錄原計畫 `blocker` 升級已被此實際執行取代 | 本文件 §0.1／§0.2／§0.3／§4／§4a；guard 原始碼位置 `task_board_commands.py:82-98`；merge-time 風險鏈 `ai_status.py:719/735/1158/1175/1225/2213/2233`；`.local/supervisor-monitor-20261201/120546Z-agency-parent-write.json` | 第二把 acceptance key（逐格 hosted 證據）仍待 operator 補齊，不在本 helper 範圍；parent 的 `next` 已反映本次 F2 裁定與 operator 改派說明 |
