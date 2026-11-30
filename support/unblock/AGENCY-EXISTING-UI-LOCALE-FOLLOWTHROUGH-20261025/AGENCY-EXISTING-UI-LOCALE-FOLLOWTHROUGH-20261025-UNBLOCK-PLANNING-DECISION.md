# Agency locale：規劃阻塞決策與驗收路由

- Task：`AGENCY-EXISTING-UI-LOCALE-FOLLOWTHROUGH-20261025-UNBLOCK-PLANNING-DECISION`
- Owner／reviewer：Codex／Codex2；日期：2026-11-30。
- Parent：`AGENCY-EXISTING-UI-LOCALE-FOLLOWTHROUGH-20261025`，owner Claude2／reviewer Claude。
- 查核 base：`3cc2583f7bd574a5f92fc4a6cd40b62bba9b02c6`（本輪 fetch 後 HEAD = origin/dev）。
- 寫入範圍：本規劃文件與 release CLI 任務交接；不修改產品、契約、畫布、部署或 acceptance keys。

## 決策

本次不另訂 locale 產品契約。Source 已合併，現有 hosted 證據也已超過 2026-10-28「缺登入環境、只做四個匿名 SSR」的階段。解除的是過期的規劃診斷；母任務尚缺第二把 acceptance key 的逐項判定與證據補齊，另有下述 F2 舊金額預期的 supersession 待原 reviewer 判定，不能因此恢復成一般 source 實作或宣告完成。

1. 沿用既有 `zh`／`en` cookie 值與 `zh-Hant`／`en` HTML language；Asia/Taipei、minor 金額、unknown 與 0 的區分及 viewer／exporter 權限不變。
2. 本 helper 只做證據分級與後續路由。原 11 路徑、適用 normal／empty／error／permission、語言切換、窄版及 focus 的驗收不刪減。無新增畫面或樣式，不需要自行補設計。
3. `agency_existing_ui_locale_source_exact_sha` 保留現有證據；`agency_existing_ui_locale_same_release_hosted` **仍未登錄**。母任務維持 `blocked`、`waiting_for=Codex`，保留 owner／reviewer、candidate、generation、CI、merge、keys 與 source phase barriers。
4. 下一步由 Supervisor 路由現有 operator Codex 提供下列差額表，交原 reviewer Claude 判定第二把 key；本 helper 的 reviewer Codex2 只審這份規劃候選。不得把 helper 合併當作母任務 acceptance。
5. 不因舊部署診斷重跑部署，不在本 VM 啟動任何產品或 browser server；只有仍缺的情境才交既有 authorized hosted workflow／operator。

本決策引用新證據更新舊 [manual unblock](AGENCY-EXISTING-UI-LOCALE-FOLLOWTHROUGH-20261025-UNBLOCK-MANUAL-UNBLOCK.md) §1、§3、§4 的「目前狀態／下一步」；其完整驗收清單仍保留，沒有降格為本文件的少數觀察。§3.5 的舊金額數值預期須搭配下述 F2 澄清，不能繼續作為現行格式化的直接對照值。本 helper 僅在原 artifact 路由此漂移供 Claude 判定，不新增產品決策或另改契約文件。

## 實際依據

| 層次             | 已讀來源與 symbol                                                                                                                                                                            | 用途                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 協作與 lifecycle | `AI_COLLABORATION_GUIDE.md` §0.7；`tools/development-orchestrator/skills/candidate-lifecycle.md`                                                                                             | 文件核對、原 reviewer 權責、helper 殘留 blocker disposition 與 frozen SHA          |
| L1               | `phase1_service_contracts_v1.md` §2.2                                                                                                                                                        | UTC 儲存、UI locale、API RFC3339；不由 UI 自訂時間契約                             |
| Agency 設計      | `docs/02-architecture/bureau-agency-readonly-20261024.md` §2、§4                                                                                                                             | 機關身分、唯讀入口及缺值顯示邊界                                                   |
| 既有產品         | `apps/agency-portal-web/lib/locale-config.ts` `AGENCY_LOCALE_COOKIE`；`lib/format.ts` `display`／`displayDateTime`／`displayMinor`／`errorMessage`                                           | 既有 cookie、格式化、known refusal 翻譯；舊文件 API 英文錯誤描述不應取代現在的實作 |
| Hosted 定義      | `.github/workflows/ci-integ.yml` `shared-agency-acceptance`；`tests/e2e/agency-portal-business/shared-dev-locale.mjs` `main`／`publicEntries`／`language`／`verifyLocaleDetail`／`rejection` | 真登入、兩角色、兩語、同筆 detail、真 query refusal；檢查範圍不等於所有路徑狀態    |
| SIM 分界         | `docs/04-uat/agency-portal-business-acceptance-20261111.md`                                                                                                                                  | runner 上的業務驗收不代表真 Google／SMTP；不可拿其他 job 的通過補此缺口            |

### Frozen parent source

2026-11-30 由本次 release CLI `show` 讀取：parent `blocked`；candidate = reviewed SHA `3d1971f7c6b21a45ccd38163127a55d7b22c85ea`；generation `e0df7518cc444aa28b7a33742f0e7987`；CI success；[PR #3024](https://github.com/ajoe734/drts-fleet-platform/pull/3024) MERGED，merge `2755ce2ed6442055f948b2657d27489ce4a0a7d9`。`gh pr view` 獨立核對相同 head／merge。

`git merge-base --is-ancestor 2755ce2ed6442055f948b2657d27489ce4a0a7d9 origin/dev` 與對下列 runtime SHA 的相同檢查均 exit 0。Source 已包含於受測版本，無須重新交 source candidate。

本輪 `show BUREAU-R13-AGENCY-READONLY-PORTAL-20261024` 回覆 `Task not found`；舊 manual 文件的「已 done」是歷史引用，本輪無法從 active task slice 再確認。Supervisor 應核對既有歸檔／merge 收據，不重建同名票、不改寫 helper／parent 的 dependency。此差異不否定已獨立核對的 parent merge 與 hosted evidence。

## 新證據與限制

### 可獨立重取的官方結果

[Run 46156855506](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46156855506) 與 [job 141015309691](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46156855506/job/141015309691) 均 completed／success。Artifact `15268152500`，名稱 `shared-agency-7da5cc83a77c6c6567d9170bdcf56238e30cd755-46156855506`，4,539 bytes，SHA256 `7a4219d26e9a1e6c8ad1390f8dcc90693dedb780250309b2b215c9fb25b1966e`。

本輪透過 GitHub API 在記憶體重取 zip，核對其中五檔與既有 `.local/agency-hosted-20261128/shared-agency-46156855506/` 逐 byte 相等，沒有複製舊檔或重新執行產品：

- definition SHA = runtime SHA = `7da5cc83a77c6c6567d9170bdcf56238e30cd755`，ref `publish/v2026.11.28.0`。
- `locale.json`：32/32 pass。包含匿名 login／invalid invite 兩語、兩角色真登入、主／次 fixture detail、null 與 zero、Taipei、R10 invalid／window 真 400、list query 保留。
- `trip-record.json`：12/12 pass；viewer preview／create 為 403；exporter 真 CSV 834 bytes。
- `runtime-before.json`／`runtime-after.json`：API revision `drts-dev-api-00270-qll`、Agency revision `drts-dev-agency-portal-web-00068-7qp` 及兩者 runtime SHA 前後一致。
- probe 視窗是 **390／1280**，不是舊清單的 360／768；這項差異需保留。

### 補充觀察不可冒充同份官方 artifact

[Run 46201283997](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46201283997) 已獨立查到 success，但 workflow definition 是另一 SHA `535fc8ab31b642af9c876112285038ddf170966d`。

既有 `/home/lupin/workspace/drts-fleet-platform/.local/agency-hosted-20261128/routes-46201283997.jsonl`，16,568 bytes，SHA256 `5a035a72417a2f3266187cef1ec63a9b59c0c68878ac2d1aa432f30fafe4f7de`，本輪解析得 93 行，其中 **72 個不同的 route × role × locale × width**（9 個 authenticated route × 2 角色 × 2 語 × 390／1280）；全部 status 200、focusVisible、noHorizontalOverflow 且無 login bounce。

這是本機 redacted projection；本輪沒有從第二個 run 的完整官方 payload 重建它，也未獨立綁定其 runtime 前後收據。只能作補充觀察。32 是檢查數，72 是組合數，都不能稱作 72 個頁面或全部原始驗收。

## F2：金額格式化漂移與原 manual §3.5 的適用限制

首輪 review：`REVIEWED_SHA=9c156ef250812fd2cf0a8fa4e0f59b9e4680746e`，generation `0c5fa0d5e73f43a7b4b6e20eac056ed3`，Codex2 於 `2026-11-30T05:15:16Z` 以 F1／F2 退修。該候選本檔 SHA256 為 `71f3df0b6116cbfdc1a87382de4da67614e334d147e6d1db5eb8caa43303749b`。以下修正文案對舊金額預期的引用；不修改產品或原 manual，也不替 parent 給第二把 key。

- **舊／現行差異**：原 manual §3.5 要求 minor 原值、不做 `/100`，其 `1250 TWD` 例應顯示 `1,250 TWD`。但現行 `apps/agency-portal-web/lib/format.ts:54` 的 `displayMinor` 使用 `amountMinor / 100`、`maximumFractionDigits: 2`；zh/en 同輸入 `1250` 與幣別 `TWD` 均顯示 `12.5 TWD`，輸入 `125000` 才顯示 `1,250 TWD`，不補成 `12.50`。
- **實際來源**：[PR #3169](https://github.com/ajoe734/drts-fleet-platform/pull/3169) 的 merge `e1a2056c5fceb8555e1962def9a35ed09fca88b4` 將 `displayMinor` 從原值改為 `/100`，並將既有 `agency-locale-format.test.ts` 的 `1,250 TWD` 輸入由 `1250` 改成 `125000`。這是 parent frozen source 之後的既有產品演進，本 helper 不倒改 frozen source 證據。
- **正式受測定義**：runtime／definition `7da5cc83a77c6c6567d9170bdcf56238e30cd755` 的 `tests/e2e/agency-portal-business/shared-dev-locale.mjs:53` `formatMinorLocale` 同樣 `/100`；`verifyLocaleDetail` 用它計算實收車資及 zero toll 預期。官方 32/32 pass 只證明該受測定義的範圍，**沒有驗證舊 manual 的 minor 原值數值預期**，也不表示 hosted fixture 曾有 `1250` 樣本。
- **呼叫端回歸**：現行 `app/trip-records/page.tsx` 對 payable／collected／toll 呼叫 `displayMinor`，`app/trip-records/[recordId]/page.tsx` 對 payable／actual／collected／toll 呼叫它，皆傳入 record 的 minor 原值、currency 與 locale，呼叫端沒有另做 `/100`。其他頁面的日期、百分比與 unknown／zero 仍須逐頁核對，不能由 detail formatter pass 推論全部通過。
- **operator 明確預期**：對受測版本記錄實際 raw minor input、currency、畫面文字及版本；`1250 → 12.5 TWD`、`125000 → 1,250 TWD`、`0 → 0 TWD`，`null`／`undefined`／非有限數字仍是 zh `未提供`／en `Not provided`。保留 Taipei、兩語、其他頁面及原差額表的待驗項；不得為取得樣本在本 VM 啟動產品／browser 或修改資料。
- **supersession 待判**：上述事實澄清取代本 planning artifact 對舊 manual 金額值的無條件引用；**驗收契約是否以 #3169 的既有修正 supersede manual §3.5，仍由原 reviewer Claude 明確裁定並附依據**。若不接受 supersession，須明列 source 修正 follow-up 及原驗收差額，不能拿官方 pass 當舊表通過。本 helper 不自行豁免、不改 manual 或 acceptance keys，第二把 key 持續 pending。

## 交給 operator／原 reviewer 的差額表

| 驗收項                             | 現有證據                                                                                         | 下一個明確動作／未驗限制                                                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source exact SHA                   | frozen parent 的第一把 key、PR #3024、merge ancestry                                             | 保留既有 key，不重開 source                                                                                                                                      |
| 11 路徑兩語與適用狀態              | 官方 32 項包含 login／invite／detail／list／R10 refusal；72 組補充覆蓋 9 個 authenticated routes | 逐列對照原 manual §3.2；補齊第二 run 官方 provenance／runtime 綁定；normal／empty／error／permission 未具官方收據者逐格列 pending，不能由 HTTP200 推論內容全通過 |
| 真 LanguageSwitch／persist／query  | 官方 `language` 比較前後 pathname + search、reload、list query；補充有 language-switch           | 原 §3.4 的 Pager、redirect_uri、invite token、非法 cookie fallback、跨分頁／登出 persistence 仍需逐項收據，不拿 list query 代替全部                              |
| 窄版／Tab focus                    | 官方及補充 390／1280 的 focus／overflow                                                          | 原要求 360／768 尚無本輪證據；補 hosted 差額，或原 reviewer 引用正式適用規範明確判定，helper 不自行豁免                                                          |
| Taipei／minor／unknown vs zero     | 官方主／次 detail 與 null-zero 檢查通過；金額預期為現行 `/100`                                   | 依 F2 記錄 raw input／畫面／版本，Claude 裁定舊 manual §3.5 金額預期的 supersession 或 source follow-up；其他頁面仍逐項待驗，不把官方 pass 當舊數值預期通過      |
| viewer／exporter                   | 官方 viewer 403、exporter CSV 834 bytes                                                          | 另核對原 §3.6 的 audit／download chain 收據及兩語 UI；本輪不聲稱全平台／跨機關負向矩陣已驗                                                                       |
| OAuth／有效邀請／SMTP、外部全域 UX | locale 的 invite 是 invalid-link；password login 不是 production Google                          | 保留原 external／SIM 分界；不拿其他 workflow、source key 或此 helper 充作真外部 acceptance，不替其他任務 key 給分                                                |

具體路由：Supervisor 透過原 guarded CLI 把母任務下一步改成「Codex 對照本表、原 manual §3 與 F2 金額漂移澄清產出差額收據；Claude 先裁定舊金額預期的 supersession 或 source follow-up，再判定第二把 key；仍缺的情境才交既有 hosted workflow」。收到有 provenance 的完整結果後，由原 authorized acceptance context 決定 `record-acceptance`；本 helper 不呼叫 `done`／`resume-blocked`／`record-acceptance`。

helper metadata 須先記錄 `resolved_parent_status=blocked`、上述 `resolved_parent_next`、`resolved_parent_waiting_for=Codex`，防止合併自動把 parent 變成 todo。若 worker fence 拒絕 parent note，保留拒絕原因並由 Supervisor 在同一 helper resolution 套用；不得借用 Supervisor 身分或解除 dispatch guard。

## 逐項驗證與交付

初輪是文件規劃變更；本次續修保留上述首輪 F1／F2，修復證據見文末。產品未改，沒有新增鏡像測試；既有 formatter 測試僅核對現行行為，不作新增 hosted acceptance。

| Finding／本 task acceptance                    | 依據與修改位置                   | 本輪結果                                                                | 命令、版本與證據                                                                      | 未驗限制                                                              |
| ---------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Resolve or route missing decision              | 本文件「決策」與「差額表」       | 路由為既有 acceptance evidence reconciliation                           | `gh run view` 兩個 run；`gh api .../artifacts/15268152500/zip`；base SHA 如上         | 第二個 payload 只核對本機投影，非官方重建                             |
| Record decision／scope cut／explicit follow-up | 本文件前三節                     | 保留原契約、keys 與所有未驗項；列 operator／原 reviewer 下一步          | `AI_COLLABORATION_GUIDE.md` §0.7；原 manual §3；原始 probe symbol                     | helper 不代替 acceptance 判定                                         |
| Update parent concrete next step               | 本文件差額表、helper disposition | 已嘗試；dispatch guard 拒絕，parent next 與 helper disposition 尚未寫入 | `ai-status.sh`，release `orchestrator-3d94cf013c41`                                   | parent frozen source／keys 必須保持；guard 拒絕時只交 Supervisor 套用 |
| Task-scoped commit／push／PR                   | 僅本檔的 task branch             | 以普通 push 發布並交 Codex2，候選 SHA／PR 以 machine truth handoff 為準 | `git diff --check`、Prettier、commit trailers，交付收據記錄退出碼與遠端／PR head 比對 | CI／review／merge 依 candidate lifecycle 待處理                       |

本輪 durable delta（不複製原始檔）：`/home/lupin/workspace/drts-fleet-platform/.local/agency-locale-planning-20261130/readback.py` 與 `readback.json`。可重跑 `timeout 90s python3 .../readback.py`；最終執行 exit 0，含官方 zip hash、五個原始檔路徑／hash／size、32／12 checks、72 組投影與 stable revisions。探索時曾因投影混合行缺 `check` 發生 KeyError（exit 1），已以 `route` 篩選並驗證唯一組合後重跑成功；不是產品缺陷或產品測試。

### 初輪交付收據與尚未完成的狀態路由（歷史）

- Anchor `5d85dd4dd3ac45620476b5b7b928f72c96ef7f49`（完整值以 `git rev-parse 5d85dd4dd` 及 handoff 收據核對），普通 push exit 0；draft [PR #3488](https://github.com/ajoe734/drts-fleet-platform/pull/3488)，base `dev`，head `codex/agency-existing-ui-locale-followthrough-20261025-unblock-planning-decision`。最終候選為本文件收據補登後的正式 closeout commit，由 CLI handoff 記錄完整 SHA；anchor 不是候選。
- **Update parent concrete next step 尚未滿足**：本 release CLI 對 helper 同 owner／reviewer 的 `assign` metadata 回覆 `Dispatched workers must use their assigned task lifecycle commands`（exit 1）；parent `note` 回覆 `Dispatched worker cannot mutate a different task`（exit 1）。沒有改身分、清除 fence 或直接寫 machine-truth JSON。逐欄比對 parent status／roles／waiting_for／candidate／generation／review／CI／merge／keys／source barriers／dependency 均保持不變。
- 自己 task 的 `progress` 已成功（exit 0）記錄拒絕原因與 Supervisor 操作需求。完整請求文字、退出碼與欄位比對在 `/home/lupin/workspace/drts-fleet-platform/.local/agency-locale-planning-20261130/status-transactions.json`；其中 `requested_next` 就是待 Supervisor 套用的 parent next。
- **初輪 draft HOLD 未構成可靠 gate**：review readback 發現 PR 已為 `isDraft=false`。本次已重新轉為 draft 且查得 `autoMergeRequest=null`，但不能用此狀態取代 F1：Supervisor 必須經正常 CLI `assign` 將本 helper 的 `resolved_parent_status=blocked`、`resolved_parent_next=requested_next`、`resolved_parent_waiting_for=Codex` 落盤，再以 `note` 更新 parent next。Codex2 須確認欄位生效後才推進新候選；在此之前不重送、不合併。
- 本輪文件檢查：`prettier --check <本檔>`、`git diff --check`、`check_commit_trailers.py --base 3cc2583f7bd574a5f92fc4a6cd40b62bba9b02c6 --head HEAD`，最終結果與 local／remote／PR exact-head 比對寫入同目錄 `delivery.json`。沒有啟動 unit／PG／browser 測試，因為變更只有文件與路由；hosted acceptance 本輪未重跑。

### 首輪退修的逐項修復與驗證（2026-11-30）

| Finding／驗收項                             | 精確依據與修正邊界                                                                                                                                                                                      | 舊候選 → 本次結果                                                                                                     | 命令／退出碼／delta 證據                                                                                                                                                                                                                                           | 未驗限制                                                                                                      |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| F1／Update parent concrete next step        | release `bin/ai_status.py:718` `transition_after_merge` → `:734` `apply_unblock_parent_resolution` → `:1174` 預設 todo → `:1224` 寫 parent status；真正 Supervisor 正常 assign helper 三欄、note parent | 舊候選三欄缺失且 parent next 過時；本次 readback 仍缺三欄、next 未更新，**未修復**；所有其他 parent 欄位逐項不變      | `timeout 60s python3 .../rework-status-readback.py --verify-resolution` exit **2**（預期未滿足的核對）；`rework-status-readback.json`／`rework-parent-baseline.json`                                                                                               | worker fence 不允許 assign／跨 task note；不借身分、不清 fence、不直接改 JSON；不做 merge／MRE mutation       |
| F2／Record decision 與 explicit follow-up   | 本文件 F2 節及差額表；現行正式 formatter、全部 UI callers、受測 SHA probe、#3169 diff                                                                                                                   | 舊候選無條件引用原表；本次明列 `/100` 來源、具體輸入輸出與 Claude 待判 supersession，null／zero 與 frozen source 保留 | `timeout 90s pnpm --filter @drts/agency-portal-web test tests/unit/agency-money-minor-units.test.ts tests/unit/agency-locale-format.test.ts` exit 0，2 檔 **15/15 pass**；`rework-f2-unit.log`；正式 probe 匯出純函式核對 exit 0，`rework-f2-probe-formatter.json` | 只跑 formatter，不執行 probe main／browser；官方 fixture 不宣稱含 1250；其他頁面與完整 hosted coverage 仍待驗 |
| Resolve／route、scope cut、commit／push／PR | 本文件決策、F2 與差額表；仍保留 PR #3488                                                                                                                                                                | 文件修正只作 checkpoint；F1 完成前不 handoff 新 candidate                                                             | Prettier、diff、trailers、普通 push 與 local／remote／PR head 收據見 `rework-delivery.json`                                                                                                                                                                        | CI／review／merge 非完成；helper 無 parent acceptance credit                                                  |

本次所有 delta 位於 `/home/lupin/workspace/drts-fleet-platform/.local/agency-locale-planning-20261130/`，沿用初輪大檔路徑／hash，不複製原 payload。`timeout 60s python3 .../rework-source-check.py` exit 0，`rework-f2-source.json` 保留來源 hash／size、所有 callers 位置、#3169 前後公式差異；已核對現行正式 formatter 與 probe 的函式內容分別和受測 `7da5cc83` 完全相同。

`rework-supervisor-request.json` 的 `requested_next` 沿用 `status-transactions.json.requested_next` 並加入 F2；`metadata`／`assign_argv`／`assign_env_payload`／`parent_note_argv` 是給真正 Supervisor 的正常 CLI 請求，worker 沒有執行。Supervisor 須先 assign，再 note，然後執行只讀 `rework-status-readback.py --verify-resolution`，須四項 disposition／next 與 parent 保留欄位檢查全為 true、exit 0；比對涵蓋 roles、status／waiting_for、candidate／generation、review／CI／merge、keys、source barriers、dependency（含存在／缺席狀態）及其他 parent 欄位。不得改動原 keys 或建立新 acceptance key 取代路由。

此 helper 首輪已退修，F2 文案已修、F1 仍待真正 Supervisor 落盤，母任務 hosted 第二把 key 仍 pending。以自己 task 的 `blocker ... Supervisor` 落盤嘗試 exit 1：`Unknown agent: Supervisor`；沒有新增 agent 或改身分，改用合法 `progress` 明列 Supervisor 操作需求，維持 `in_progress`。收據見 `rework-blocker.json`。不以 draft、checkpoint、未執行請求或文字規劃冒充完成，不重送同一缺欄候選。
