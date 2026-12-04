# BUREAU-OPS-MAP-BANQIAO-TILES-20261123：manual unblock 診斷

- Helper：`BUREAU-OPS-MAP-BANQIAO-TILES-20261123-UNBLOCK-MANUAL-UNBLOCK`
- Owner / reviewer：`Gemini` / `Gemini2`
- 查核日期：2026-12-03 UTC（`13:55Z`）
- 查核 source：`bb07e1980a7bfe8ed115d99f4f98081b89a1efb6`（本輪 worktree HEAD / `origin/dev`）
- 交付範圍：本文件；未修改產品、E2E、workflow 或控制平面。

## 結論與剩餘阻礙

父任務 `BUREAU-OPS-MAP-BANQIAO-TILES-20261123` 沒有未完成的 dependency（`depends_on=[]`）。
其產品候選 `aa396bdd794027fffd3ad1abf9170832a98b3e02`（generation
`04d67d7fcb0e4ceaac924afca727c714`，PR
[#3397](https://github.com/ajoe734/drts-fleet-platform/pull/3397)，分支
`gemini2/bureau-ops-map-banqiao-tiles-20261123`）已由 `Codex2` 獨立 approve、CI
通過（run
[45124711469](https://github.com/ajoe734/drts-fleet-platform/actions/runs/45124711469/job/137526296878)）、
已合併至 `dev`（merge `aa33794689146a5c8def95485250dd5c5df73869`），且該 merge 已包含於：

- 目前 `origin/dev`（`bb07e1980a7bfe8ed115d99f4f98081b89a1efb6`，10 個相關地圖／路由／UI／fixture
  檔案及 1,212 檔靜態圖磚樹 `c5f862797e6e322174e6661ff419459c1f2fce19` 與前輪 Next 16.4.6
  離線驗證版完全 byte-identical）；
- 前一輪綠燈 shared-dev 部署 `99cbd71fd0f7`（run
  [46369766409](https://github.com/ajoe734/drts-fleet-platform/actions/runs/46369766409)，revision
  `drts-dev-ops-console-web-00221-46t`）；
- 最新 shared-dev 部署 `1b9f3364d854`（`publish/v2026.12.03.0`，run
  [47015068053](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47015068053)，revision
  `drts-dev-ops-console-web-00222-kz6`，Ops build／deploy／Dev health check 均成功，operational
  acceptance 僅於無關之 step 28 失敗）。

產品面無缺陷證據，不需要、也不應該重開父任務候選。
本輪於 `2026-12-03T13:55Z` 獨立重核 GitHub Actions runs、repo variables、開放 PR、任務板與實際原始碼後，
確認自 `Gemini2` `08:45Z`/`08:51Z` 兩輪查核以來無新部署或 hosted 驗收變化，且補齊一項關鍵的
build-time 設定依據；剩餘阻礙為 hosted 驗證與環境組態缺口，而非程式缺陷：

1. **現有 GitHub Actions workflow 無此路徑實測**：
   [deploy-dev.yml](../../../.github/workflows/deploy-dev.yml)、
   [ops-shell-acceptance.yml](../../../.github/workflows/ops-shell-acceptance.yml)、
   [ops-review-recovery-acceptance.yml](../../../.github/workflows/ops-review-recovery-acceptance.yml)、
   [live-entry-map-acceptance.yml](../../../.github/workflows/live-entry-map-acceptance.yml)
   與 `ci-integ.yml` 均未在登入後以板橋車站／新北市政府案例（`25.0142, 121.4636` ↔
   `25.012, 121.4654`）實測調度地圖（`720x360`）與共用客服互動地圖（`640x280`）的縮放 3–18、
   四向平移與 `/mock-map-tiles/{z}/{x}/{y}.svg` HTTP 200 SVG 回應。任務板與開放 PR 亦尚無承接此
   hosted 驗證的新任務。
2. **Shared dev `ops-console-web` 採外部地圖模式、未內嵌 mock tile build-arg 且不公開；staging/prod 尚未部署同版**：
   - Live repo variables 讀回確認 `DEV_GCP_PROJECT_ID=drts-dev-devcc-20260825`、
     `DEV_GCP_REGION=us-central1`、`DEV_GCP_OPS_CONSOLE_SERVICE=drts-dev-ops-console-web`、
     `DEV_OPS_CONSOLE_ALLOW_UNAUTHENTICATED=false`（匿名直連 403；WIF 僅存在於 GitHub Actions）。
   - [deploy-dev.yml](../../../.github/workflows/deploy-dev.yml) 第 593 行建置 `ops-console-web`
     僅傳入 `DRTS_CANDIDATE_SHA`，未傳入 `NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE`，且第 1636 行在
     Google Maps secret 已配置時以 `MAP_PROVIDER_MODE=external` 部署。
   - **關鍵原始碼依據（build-time vs runtime 解析差異）**：
     - [apps/ops-console-web/app/dispatch/page.tsx](../../../apps/ops-console-web/app/dispatch/page.tsx)
       第 2637 行於 Server Component 呼叫 `resolveOpsMapTileUrlTemplate(process.env)`（執行期讀入
       `MAP_PROVIDER_TILE_URL_TEMPLATE`、`NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE` 或 `MAP_PROVIDER_MODE`）。
     - [apps/ops-console-web/app/callcenter/page.tsx](../../../apps/ops-console-web/app/callcenter/page.tsx)
       第 1 行為 `"use client"`，第 185–189 行呼叫
       `resolveOpsMapTileUrlTemplate({ NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE: process.env.NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE, NODE_ENV: process.env.NODE_ENV })`。
       在 `NODE_ENV=production` 建置下若未於 `next build`／Docker build 階段注入
       `NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE`（[apps/ops-console-web/Dockerfile](../../../apps/ops-console-web/Dockerfile)
       第 33–34 行），即使執行期設定 `MAP_PROVIDER_MODE=mock`，客服端 `CALLCENTER_MAP_TILE_URL_TEMPLATE`
       仍會於 client bundle 內被內嵌為空字串 `""`。
   - 相對地，[deploy-staging.yml](../../../.github/workflows/deploy-staging.yml)（第 48–49、235 行，
     `STAGING_MAP_PROVIDER_BACKEND=mock`、`STAGING_MAP_TILE_URL_TEMPLATE=https://ops-console-web-psabxyprpq-uc.a.run.app/mock-map-tiles/{z}/{x}/{y}.svg`）
     與 [deploy-prod.yml](../../../.github/workflows/deploy-prod.yml)（第 33–34、217 行，
     `PROD_MAP_PROVIDER_BACKEND=mock`、`PROD_MAP_TILE_URL_TEMPLATE=https://ops.smarttransport.tw/mock-map-tiles/{z}/{x}/{y}.svg`）
     皆會於 build 階段帶入該 build-arg，但 `deploy-staging.yml`（最新 run `31930534031`，2026-08-16
     failed）與 `deploy-prod.yml`（最新 run `25988293601`，2026-05-17 failed；尚缺 34 個 `PROD_*`
     變數且 `https://ops.smarttransport.tw` 受 IAP 保護回 401）皆尚未部署此版本。
3. **VM 限制與 scope 邊界**：
   本 VM 依 `AGENTS.md` 禁止啟動產品伺服器、預覽／瀏覽器測試伺服器或 Docker Compose；
   `.github/workflows/**` 與 `tests/e2e/**` 均超出父任務 `write_scopes` 與本 unblock helper 範圍。

## 保留的產品候選與證據

| 欄位                          | 本輪讀回                                                                                                                               |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 父任務 status / owner         | `blocked` / `Gemini2`（`reviewer=Codex2`，`registered_by=Codex`，目前無 `waiting_for` 欄位）                                           |
| Candidate / reviewed / CI SHA | `aa396bdd794027fffd3ad1abf9170832a98b3e02`                                                                                             |
| Candidate generation          | `04d67d7fcb0e4ceaac924afca727c714`                                                                                                     |
| Candidate branch              | `gemini2/bureau-ops-map-banqiao-tiles-20261123`                                                                                        |
| Product PR / merge            | [#3397](https://github.com/ajoe734/drts-fleet-platform/pull/3397) / `aa33794689146a5c8def95485250dd5c5df73869`                         |
| Required CI                   | `ci_status=success`（[45124711469](https://github.com/ajoe734/drts-fleet-platform/actions/runs/45124711469/job/137526296878)）         |
| 最新 shared-dev Ops 部署      | [47015068053](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47015068053)，source `1b9f3364d854`，`ops-console-web-00222` |
| Required acceptance key       | `configured_mock_map_serves_the_bureau_case_at_supported_zoom_and_pan`（未滿足）                                                       |

此 helper 的文件候選不能取代父任務的產品候選或 merge SHA，也不應觸發產品重審或重開。

## 精確呼叫路徑

1. [apps/ops-console-web/next.config.ts](../../../apps/ops-console-web/next.config.ts) 第 31–51 行：
   `rewrites()` 在 `afterFiles` 保留 `/downloads/:kind/:subjectId` 代理，於 `fallback` 將缺檔之
   `/mock-map-tiles/:z(\d+)/:x(\d+)/:y(\d+).svg` 導向 `/mock-map-tiles/0/0/0.svg`。
2. [apps/ops-console-web/app/dispatch/ops-map-board.ts](../../../apps/ops-console-web/app/dispatch/ops-map-board.ts)
   第 123–125、269–288 行：`OPS_MAP_MIN_ZOOM=3`、`OPS_MAP_MAX_ZOOM=18`、
   `OPS_MAP_MOCK_TILE_URL_TEMPLATE="/mock-map-tiles/{z}/{x}/{y}.svg"` 與
   `resolveOpsMapTileUrlTemplate(env)`。
3. [apps/ops-console-web/app/dispatch/page.tsx](../../../apps/ops-console-web/app/dispatch/page.tsx) 第 2637 行：
   Server Component 以 `resolveOpsMapTileUrlTemplate(process.env)` 取得調度地圖（`720x360`）圖磚樣板。
4. [apps/ops-console-web/app/callcenter/page.tsx](../../../apps/ops-console-web/app/callcenter/page.tsx) 第 1、185–189、3328、3364 行與
   [apps/ops-console-web/app/callcenter/callcenter-interactive-map.tsx](../../../apps/ops-console-web/app/callcenter/callcenter-interactive-map.tsx)
   第 33、125、144–150 行：Client Component 以 build-time `process.env.NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE`
   注入共用客服互動地圖（`640x280`）圖磚樣板。
5. [apps/ops-console-web/Dockerfile](../../../apps/ops-console-web/Dockerfile) 第 33–34、57–60 行：
   宣告 `ARG/ENV NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE` 並將 `public` 目錄複製進 standalone runtime 映像。
6. [deploy-dev.yml](../../../.github/workflows/deploy-dev.yml) 第 587–598、1636、1686–1707 行 vs
   [deploy-staging.yml](../../../.github/workflows/deploy-staging.yml) 第 48–49、235 行 vs
   [deploy-prod.yml](../../../.github/workflows/deploy-prod.yml) 第 33–34、217 行 vs
   [ops-shell-acceptance.yml](../../../.github/workflows/ops-shell-acceptance.yml) 第 72–74、117–148 行：
   確認僅 staging/prod 傳入 `NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE`，且現有 `ops-shell-acceptance.yml`
   亦未於 `NODE_ENV=production` 建置時設定 `NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE`。

## 逐項驗收與未驗項（`AI_COLLABORATION_GUIDE.md` §0.7）

| Finding／驗收項                                                | 原始碼依據與修改位置                                                                                                              | 舊版重現 → 本輪結果                                                                                                                                                                                                                                                                                         | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                                                               | 未驗項與具體限制                                                                                                                                            |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 診斷 dependency-ready 父任務仍 blocked                         | 父任務 `depends_on=[]`；candidate/CI/merge/deploy 欄位；上述 6 段呼叫路徑                                                         | 獨立重核與 `Gemini2` `08:45Z`/`08:51Z` 診斷一致，並補充 `callcenter/page.tsx` build-time `NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE` 約束                                                                                                                                                                           | `ai-status.sh show`（父任務＋helper）、`gh run list`（6 條 workflow）、`gh api .../actions/variables`、`gh pr list`（全 exit 0）                                                                                                                                               | 尚未取得實際 hosted 登入後圖磚實測證據                                                                                                                      |
| 核對 `origin/dev` 產品與靜態圖磚一致性                         | `apps/ops-console-web/next.config.ts` 等 10 檔與 `public/mock-map-tiles`（1,212 檔）                                              | `merge_sha` 仍為 `origin/dev` (`bb07e1980`) 祖先；10 檔 SHA-256 與靜態樹 `c5f862797e6e` 與前輪完全一致                                                                                                                                                                                                      | `git merge-base --is-ancestor`、`git rev-parse`、`git ls-tree`、`sha256sum`（全 exit 0；紀錄於 `.local` delta JSON）                                                                                                                                                           | 本輪不重複執行產品 unit test（無產品碼異動）；既有離線證據不充當 hosted acceptance                                                                          |
| 僅做 task-scoped unblock 文件與 commit/push/PR                 | 本文件（`support/unblock/BUREAU-OPS-MAP-BANQIAO-TILES-20261123/BUREAU-OPS-MAP-BANQIAO-TILES-20261123-UNBLOCK-MANUAL-UNBLOCK.md`） | 僅新增本文件，未動產品／E2E／workflow／控制平面                                                                                                                                                                                                                                                             | 本輪 commit 前完成 Prettier、Commit trailers、Repo classification、Canonical consistency、`git diff --check` 與連結存在核對；本機完整 SHA／遠端／PR head 一致                                                                                                                  | Hosted CI（`ci.yml` / `ci-integ.yml`）由 push/PR 觸發，handoff 時列 pending；文件合併不授予產品 acceptance                                                  |
| 修正 PR #3571 `Canonical consistency` CI 失敗（`cited-paths`） | 本文件上列欄位原以省略號縮寫自身路徑，觸發 `check_canonical_consistency.py` 報缺檔                                                | 舊候選 `ea8667f7a258aed286ceec65c598ec1adb6f9320`：CI run [47122170123](https://github.com/ajoe734/drts-fleet-platform/actions/runs/47122170123/job/144312091102) 與本機 `check_canonical_consistency.py --ci` 皆回 `cited-paths: 1 finding(s)`（exit 1）→ 改為完整路徑後本機通過（`0 finding(s)`，exit 0） | `python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD`（舊 SHA exit 1 → 新 SHA exit 0）、`check_commit_trailers.py`、`prettier --check`、`check-repo-classification.mjs`、`check_staged_generated_files.py`、`git diff --check`（全 exit 0） | Hosted CI 新 run 由本次 push 觸發，handoff 時列 pending；父任務 `resolved_parent_*` metadata 與 PR ready 狀態已由 Supervisor 落盤，產品 acceptance 仍未滿足 |
| 更新父任務具體下一步並保留 blocked disposition                 | release `control_plane/usecases/task_board_commands.py:82-90`；`bin/ai_status.py:1158-1230`                                       | 本 worker 受 `ORCH_DISPATCH_ROLE=owner`／`ORCH_DISPATCH_TASK_ID` 隔離圍欄限制，禁止跨任務 `note`/`assign` 父任務                                                                                                                                                                                            | `env` 核對與 release 源碼讀取；下方提供完整 `TASK_METADATA_JSON` 與兩條可執行解阻路徑                                                                                                                                                                                          | Supervisor 必須於本 helper merge 前寫入 `resolved_parent_status: blocked`，否則 `apply_unblock_parent_resolution` 會把仍受阻的父任務預設改成 `todo`         |

本輪僅新增診斷文件，未新增鏡像測試，未啟動本機產品或瀏覽器伺服器，亦未宣稱
`configured_mock_map_serves_the_bureau_case_at_supported_zoom_and_pan` 已通過。

## Supervisor 可執行的下一步（解阻路徑與 merge 前置）

### 1. 本 helper 合併前必做（防止父任務誤轉 `todo`）

1. 在 operator context 讀回父任務與本 helper，確認鎖定候選 `aa396bdd794027fffd3ad1abf9170832a98b3e02`、
   `merge_sha=aa33794689146a5c8def95485250dd5c5df73869` 與上述 hosted 缺口未變。
2. 在本 helper **merge 前**，用 release CLI 的 `assign`（保留 `Gemini` / `Gemini2`）於 `TASK_METADATA_JSON`
   寫入下方三個欄位（`resolved_parent_at` 留給 merge transaction 自動寫入），並以父任務 `note` 同步寫入同一個
   `resolved_parent_next`（若實際負責發布主控之代理非 `Codex`，由 Supervisor 調整 `resolved_parent_waiting_for`；
   勿留空，否則 `ai_status.py:1192-1193` 會退回 `parent.owner` 即 `Gemini2`）：

   ```json
   {
     "resolved_parent_status": "blocked",
     "resolved_parent_waiting_for": "Codex",
     "resolved_parent_next": "Acceptance 仍受阻於 hosted 驗證缺口，非產品缺陷：鎖定候選 aa396bdd794027fffd3ad1abf9170832a98b3e02（PR #3397，merge aa33794689146a5c8def95485250dd5c5df73869）已 approve/CI green 並隨 shared-dev 1b9f3364d854（run 47015068053，drts-dev-ops-console-web-00222-kz6）上線，勿重開。剩餘必要條件：由 Supervisor／發布主控二擇一補齊 configured_mock_map_serves_the_bureau_case_at_supported_zoom_and_pan——(A 建議) 另立含 .github/workflows/** 與 tests/e2e/** write_scopes 的 hosted 驗證任務，建置 @drts/ops-console-web 時明確帶入 NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE=/mock-map-tiles/{z}/{x}/{y}.svg（因 callcenter/page.tsx 為 client component，NODE_ENV=production 未內嵌此 build-time 變數會回空字串）與 MAP_PROVIDER_MODE=mock，於 GitHub-hosted runner 實測登入後板橋車站／新北市政府案例於調度(720x360)及客服(640x280)縮放 3–18、四向平移與 /mock-map-tiles/* HTTP 200 SVG，並可透過 WIF 驗證已部署 drts-dev-ops-console-web 之 /mock-map-tiles/* 22 個缺檔座標回 200 SVG；或 (B) 補齊 staging/prod 部署前置後，對配置 mock tile 的同版 deployed 目標執行登入後實測。取得實際 run/job/artifact 證據後再由 Supervisor 走既有 merged-acceptance 流程恢復並記錄 acceptance。詳見 support/unblock/BUREAU-OPS-MAP-BANQIAO-TILES-20261123/BUREAU-OPS-MAP-BANQIAO-TILES-20261123-UNBLOCK-MANUAL-UNBLOCK.md。"
   }
   ```

3. 讀回確認 `resolved_parent_*` metadata 與父任務 `note` 已落盤後，再解除本 helper PR 的 draft gate 並完成
   review/merge。文件合併只交付診斷，不授予產品 acceptance。

### 2. 實際清除父任務 acceptance 阻礙的兩條具體路徑（二擇一）

- **路徑 A（建議，最快且不依賴 staging/prod 尚未補齊的 34 項部署變數）**：
  1. Supervisor 另行登錄一個 dedicated hosted verification 任務（`write_scopes` 包含 `.github/workflows/**`
     與 `tests/e2e/**`，不動父任務鎖定候選）。
  2. 參照 [ops-shell-acceptance.yml](../../../.github/workflows/ops-shell-acceptance.yml) 建立 opt-in
     `workflow_dispatch` workflow（接受 `candidate_sha`／不可變 release ref）：
     - 建置 `@drts/ops-console-web` 時**務必同時傳入**
       `NEXT_PUBLIC_MAP_TILE_URL_TEMPLATE=/mock-map-tiles/{z}/{x}/{y}.svg`（使 client component
       `callcenter/page.tsx` 於 `NODE_ENV=production` 正確解析內建示意圖磚）以及執行期 `MAP_PROVIDER_MODE=mock`。
     - 以已登入調度／客服會話在真實瀏覽器實測板橋車站／新北市政府案例於調度地圖（`720x360`）與客服互動地圖（`640x280`）的縮放
       3–18、北／南／西／東四向平移，記錄每個 `/mock-map-tiles/{z}/{x}/{y}.svg` 回應為 HTTP 200 且為有效
       SVG，同時核對標示（訂單／上下車／司機）、既有下載路由與示意底圖狀態區分。
     - 同步透過 GitHub Actions WIF ID token 向已部署之 `drts-dev-ops-console-web`（同版 release）請求 22 個原本缺檔之
       zoom 15–18 `/mock-map-tiles/{z}/{x}/{y}.svg` URL，佐證正式 Cloud Run standalone 映像同樣回傳 HTTP 200 SVG。
  3. 由發布主控以已審不可變 release SHA 觸發該 workflow，取得綠燈 run/job/artifact。
- **路徑 B（同版 staging/prod 部署後實測）**：
  1. 先讀 `deploy-staging.yml`／`deploy-prod.yml`、`docs/ops/branch-strategy.md` 與
     `docs/03-runbooks/smarttransport-tw-custom-domains.md` 並核對 live variables（prod 尚缺 34 個
     `PROD_*` 變數，詳見 `.local/system-release-20261123/prod-mock-map-config-applied.json`）。
  2. 以含 `aa33794689146a5c8def95485250dd5c5df73869` 之不可變發布版本部署已設定
     `*_MAP_PROVIDER_BACKEND=mock` 與 `*_MAP_TILE_URL_TEMPLATE` 的 staging 或 prod 環境，再執行登入後同版
     板橋案例調度＋客服縮放 3–18／四向平移與圖磚 HTTP 200 SVG 驗證。

取得路徑 A 或 B 之實際 hosted run/job/artifact 證據後，由 Supervisor 依既有 merged-acceptance 流程保留原候選
身分恢復父任務為 `acceptance`（勿直接 `start` 或改成 `todo`），再記錄
`configured_mock_map_serves_the_bureau_case_at_supported_zoom_and_pan` 驗收通過。

## 本輪 delta 與既有證據引用（未複製舊檔，路徑皆相對 canonical root）

本輪增量證據：
`/home/lupin/workspace/drts-fleet-platform/.local/system-release-20261123/bureau-ops-map-unblock-manual-20261203.json`
（`9556` bytes，SHA-256 `606cea80d497c769d01b8d052a6486c409ff3f20b9539d96fa41a6390ee32496`）。

| 既有證據（相對 `/home/lupin/workspace/drts-fleet-platform`）                               | bytes | SHA-256                                                            |
| ------------------------------------------------------------------------------------------ | ----: | ------------------------------------------------------------------ |
| `.local/system-release-20261123/bureau-ops-map-acceptance-recheck-20261203.json`           |  6316 | `f53ff3ce198554f81b0648434d8cda06228a17836f0062aad148f53f6cdc6035` |
| `.local/system-release-20261123/BUREAU-OPS-MAP-BANQIAO-TILES-20261123-verification.md`     | 12292 | `5801bac2d76d601cebd47e5f198197540c9be81d559d75a04537aa01a3d497d2` |
| `.local/system-release-20261123/prod-mock-map-config-applied.json`                         |  3199 | `a18dacd17a7f5857c628dc39d4cfc1444d120e44c11ea0990ea778d95a4c9c4b` |
| `.local/supervisor-monitor-20261202/1130-bureau-map-same-release-coverage-and-access.json` |  2041 | `5972b4995a5607eb3e7fc5c78dd2af7abc62333fdff59bac413bea86ef7f886d` |
| `.local/supervisor-monitor-20261202/1129-bureau-map-release-next-16.4.6-exact-unit.json`   |  1950 | `d15bd666fe00db5f00a6d38323e8d61a6ac3bc2db27a01567387dff171bf9870` |

所有本輪主動啟動的本機檢查均須完成並讀回結果後才 handoff；由 push/PR 觸發的 hosted CI 另列 pending。
PR draft 僅用於上述未落盤的 Supervisor `resolved_parent_*` 前置門檻，不代表產品已獲補證。
