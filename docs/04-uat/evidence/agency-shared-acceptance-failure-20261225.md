# 共享 dev 機關驗收失敗分析與探針原因代碼修正證據（2026-12-25）

- Task ID：`DEV-FIX-0E07152987158BAC`
- 共用問題：`agency-probe-failure-code-lost`
- 原卡：`SHARED-DEV-RELEASE-WORKFLOW-REPAIR-20261123`（原交付與外部驗收維持不變；本卡**不登錄** `gap_g1_g8_evidence`，也**不以**前一次成功 `51633783187` 抵銷失敗 `51659619007`）
- Owner：`Gemini2`｜Reviewer：`Claude2`
- 分支：`gemini2/dev-fix-0e07152987158bac`
- `origin/dev` 完整基準 SHA：`29945c40b99ff87fd79ef605d33f11226ea41008`（開工時自 `f5851ffd72290ab228d7ce08fd8bdcc9da3e8adc` rebase 至最新 `origin/dev`；經查 `f5851ffd7..29945c40b` 僅含語音與配額時區提交，無其他人修正 `agency-probe-failure-code-lost`）

## 1. 基準行號重核（對照 task brief 自 `4167b475` 讀出之行號）

- `tests/e2e/agency-portal-business/shared-dev-trip-record.mjs`
  - 第 607 行：`const SAFE_REASON_RE = /^[a-zA-Z0-9-]{1,100}$/;`（吻合）
  - 第 2079–2085 行：`record()` 的非登入 catch 分支僅在 `SAFE_REASON_RE.test(error.message ?? "")` 時保留原始訊息，否則回填 `"native-browser-or-contract-check-failed"`（吻合；因此包含空白的 Playwright 逾時、元素未找到、文字不符、連線失敗等錯誤全部折疊為同一籠統代碼）
- `tests/e2e/agency-portal-business/shared-dev-locale.mjs`
  - 第 651–686 行：`for (const entry of AUTHENTICATED_PATHS)` 對每個頁面 × 語系依序記錄兩項檢查：`${role}:matrix:${entry.key}:${locale}`（頁面適用性與窄視窗檢查）以及 `${role}:matrix:route-state:${entry.key}:${locale}`（`entry.key !== "tripExports"` 時的 §3.2 route-state 收據；其 `normal` 狀態透過 `coveredBy` 引用前者）（吻合）

## 2. 成品來源與 SHA-256 核對

- 本機唯讀來源目錄：`/home/lupin/workspace/drts-fleet-platform/.local/shared-dev-release-workflow-repair-20261123-dev-2/`（依磁碟規範不複製大型檔進版本庫，僅記來源路徑、位元組數與 SHA-256）
- `SHA256SUMS`（8,269 bytes）：`6b7d8bd63174c7466c5a2fc80991f68b3fcca095173ff973d4da989d3ea7f59f`
- `sha256sum -c <(grep -E '17798387426|17788890463|159685377430|159685377428' SHA256SUMS)` 結果全部 `OK`，且 ZIP 內所有檔案與解壓目錄 `x/<artifact_id>/` 位元組完全一致：

| 檔案                             | 大小（bytes） | SHA-256                                                            | 對應 Run／Job                                   |
| -------------------------------- | ------------: | ------------------------------------------------------------------ | ----------------------------------------------- |
| `zips/17798387426.zip`           |        14,785 | `fb7cd491fd9a327fb4f77876a40410ea60aa759b8cfb0e0bc85ebc303ffd1cba` | Run `51659619007`／Job `159685377430`（失敗）   |
| `x/17798387426/locale.json`      |       203,911 | `0f6f731dbc970271aaed763530fef2cb4371bf4fa4fd3b48036e2885529b43c2` | 同上                                            |
| `x/17798387426/trip-record.json` |        15,673 | `7a4aff79a628a9e285a262de72bcd17f7e10983183c60a873b54a8b902c53329` | 同上                                            |
| `jobs/159685377430.json`         |         5,248 | `321e91b61940141180dacc98907a7471b6375fce17d4f016efc824e1c8abc34b` | Job `159685377430` 步驟時間                     |
| `logs/159685377430.log`          |        86,806 | `8d8572852ebc2b922f7535512ce97cea7313c42bc9b7c138cf7c80e4006ca337` | Job `159685377430` 日誌（尾端僅顯示失敗摘要）   |
| `zips/17788890463.zip`           |        14,681 | `240bd0644f18cb2ecf800ad3dd3b4c3b4f95a7a11e36eb58bc5c94a32cdd4dee` | Run `51633783187`／Job `159599318628`（前一次） |
| `x/17788890463/locale.json`      |       203,816 | `3561e584950118ecedf14fb10c0adf7115630c98b2c6f15132ce836b0a7ba0bb` | 同上                                            |
| `x/17788890463/trip-record.json` |        15,671 | `7dd6a8e5d513d741ab1310e13dee118c43d91ba155a9e23437f9e08495781fbe` | 同上                                            |
| `jobs/159599318628.json`         |         5,248 | `f7b16d90533cd9ca414a274f080b3a6db9bc644468d1c561ae97874f4a216714` | Job `159599318628` 步驟時間                     |
| `logs/159599318628.log`          |        86,946 | `3b3bd6c50b41d09161c92cfc306d846404af67d6f1dcb137791fade05c075484` | Job `159599318628` 日誌                         |

## 3. 成品 `17798387426` 之 8 項失敗清單與 `17788890463` 逐項對照

兩次執行對應相同 `runtimeSha=1e57a54869ea6a17f5418d46a9ce986a2087b65e`，且 `runtime-before.json`／`runtime-after.json` 確認期間兩服務 revision 未變：

- `drts-dev-api`：`drts-dev-api-00394-jhf`
- `drts-dev-agency-portal-web`：`drts-dev-agency-portal-web-00109-qsn`

兩份 `locale.json` 皆含**完全相同且順序一致的 129 項檢查**；`trip-record.json` 兩次皆為 15 項（11 pass、4 pending、0 fail）。`locale.json` 統計：

- `17788890463`（run `51633783187`）：91 pass、38 pending、0 fail（整體 `status: "pending"`，job `success`）
- `17798387426`（run `51659619007`）：87 pass、34 pending、8 fail（整體 `status: "fail"`，job `failure`）

以下依實際執行先後順序列出全部 8 項失敗：

| 序號（索引） | 完整檢查名稱                                 | `17788890463`（同版前次）    | `17798387426`（本次）  | `reason`／失敗原因與性質                                                                                                                         |
| ------------ | -------------------------------------------- | ---------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `#104` (103) | `exporter:matrix:complaints:en`              | `pass`                       | `fail`                 | **獨立失敗**：`native-browser-or-contract-check-failed`（原始錯誤訊息遺失）                                                                      |
| `#105` (104) | `exporter:matrix:route-state:complaints:en`  | `pending`（`mixed-pending`） | `fail`（`mixed-fail`） | **連帶失敗（來自 `#104`）**：`empty: verified`、`error: verified`、`permission: pending`，僅 `normal: fail`（`source-check-failed` 引用 `#104`） |
| `#110` (109) | `exporter:matrix:operations:zh`              | `pass`                       | `fail`                 | **獨立失敗**：`native-browser-or-contract-check-failed`（原始錯誤訊息遺失）                                                                      |
| `#111` (110) | `exporter:matrix:route-state:operations:zh`  | `pending`（`mixed-pending`） | `fail`（`mixed-fail`） | **連帶失敗（來自 `#110`）**：`empty: verified`、`error: verified`、`permission: pending`，僅 `normal: fail`（`source-check-failed` 引用 `#110`） |
| `#112` (111) | `exporter:matrix:operations:en`              | `pass`                       | `fail`                 | **獨立失敗**：`native-browser-or-contract-check-failed`（原始錯誤訊息遺失）                                                                      |
| `#113` (112) | `exporter:matrix:route-state:operations:en`  | `pending`（`mixed-pending`） | `fail`（`mixed-fail`） | **連帶失敗（來自 `#112`）**：`empty: verified`、`error: verified`、`permission: pending`，僅 `normal: fail`（`source-check-failed` 引用 `#112`） |
| `#116` (115) | `exporter:matrix:tripRecords:en`             | `pass`                       | `fail`                 | **獨立失敗**：`native-browser-or-contract-check-failed`（原始錯誤訊息遺失）                                                                      |
| `#117` (116) | `exporter:matrix:route-state:tripRecords:en` | `pending`（`mixed-pending`） | `fail`（`mixed-fail`） | **連帶失敗（來自 `#116`）**：`empty: verified`、`error: verified`、`permission: pending`，僅 `normal: fail`（`source-check-failed` 引用 `#116`） |

其餘 **121 項**完全一致（包含全部 `viewer:matrix:*`、`exporter:matrix:complaints:zh`、`dailyDispatch:zh/en`、`tripRecords:zh`、`tripExports:zh/en`、以及 4 個失敗組合緊接著執行的 `route-state` 中之 `empty` 與 `error` 實頁檢查）。

## 4. 時間線、平行負載、服務紀錄與假設判定

### 4.1 步驟耗時與平行執行

| 項目                                                                            | `159599318628`（`17788890463`）              | `159685377430`（`17798387426`）              | 差異          |
| ------------------------------------------------------------------------------- | -------------------------------------------- | -------------------------------------------- | ------------- |
| `locale` 整體（step #15）                                                       | `17:28:21.829Z` → `17:31:50.437Z` (208.608s) | `20:20:41.363Z` → `20:28:19.733Z` (458.370s) | **+249.762s** |
| 前半段（至 `checks[69]` `viewer:matrix:tripExports-forbidden:en` `observedAt`） | `17:30:05.483Z` (+103.654s)                  | `20:23:06.808Z` (+145.445s)                  | +41.791s      |
| 後半段（`checks[69]` 至 `finishedAt`，含 `exporter`）                           | 104.954s                                     | 312.925s                                     | **+207.971s** |

- 後半段 4 個獨立失敗合計多出 `207.971s`，平均每項獨立失敗額外耗時約 `52s`（接近 `context.setDefaultNavigationTimeout(60000)` / `context.setDefaultTimeout(30000)` 量級）。
- 同時段負載：run `51659619007` 另有 `shared-bureau-acceptance`（job `159685377428`，`20:19:09Z`–`20:47:00Z`）於 `20:20:27Z`–`20:46:49Z` 平行存取同一共享 dev 環境。
- 限制：舊版 `locale.json` 未記錄逐項時間戳，無法精確切分 4 個失敗是否各自耗盡 60s 或集中於單一區間。

### 4.2 同時段服務紀錄

- 嘗試唯讀查詢 Cloud Run 日誌（`drts-dev-devcc-20260825`，`2026-12-24T20:20:00Z`–`20:29:00Z`，`drts-dev-agency-portal-web` 與 `drts-dev-api`）：
  - 命令回傳 `ERROR: (gcloud.logging.read) PERMISSION_DENIED`／`ACCESS_TOKEN_SCOPE_INSUFFICIENT`（本 VM 預設服務帳號 `575910922630-compute@developer.gserviceaccount.com` 缺 `logging.googleapis.com` scope）。
- **結論：同時段服務紀錄＝未知**。

### 4.3 三項假設檢核與最終歸類

| 假設                                | 支持證據                                                                                                                                                           | 反證／不足之處                                                                                                                                                                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 某段時間頁面載入逾時或服務回 5xx | 後半段多出 `207.971s`（約 52s/失敗），且前半段亦慢 `41.791s`（當時 `shared-bureau-acceptance` 平行執行）；導覽逾時或連線重設會被舊版 `SAFE_REASON_RE` 吞成籠統代碼 | 無法讀 Cloud Run 日誌；若為單純 `visit()` 回 HTTP 5xx，舊版應拋 `ui-http-200-required` 而非 `native-browser-or-contract-check-failed`                                                                                                    |
| 2. 檢視角色跑完後匯出角色被限流     | 4 項獨立失敗皆落在 `exporter` 階段                                                                                                                                 | `AgencyPortalController` 套用 `READ_HEAVY_RATE_LIMIT`（180 req/min）；單純 API 429 會拋 `http-429-expected-200`，頁面 429 會拋 `ui-http-200-required`，且緊接在後的 `empty`/`error` 皆成功；無服務日誌仍無法完全排除上游/代理限流        |
| 3. 匯出角色在這些頁面有產品缺陷     | 無                                                                                                                                                                 | 同版前次 `17788890463` 全數通過；同一次 `17798387426` 緊接在後的 `empty`/`error` 實頁檢查對同一匯出角色皆通過；檢視 `complaints`/`operations`/`trip-records` 頁面與 `AgencyPortalController` 未見讀取頁面對 `agency_exporter` 有特殊分支 |

- **最終分類：`未定`（Undetermined）**。因舊版探針遺失原因代碼且無權讀取同時段 Cloud Run 服務日誌，證據不足以在環境瞬態逾時／上游限流／其他因素之間定案；依規範不推測、不歸責產品或環境。
- **下次共享 dev 實跑要看的欄位**：
  1. `checks[*].reason`（固定代碼：`navigation-timeout`、`element-not-found`、`text-mismatch`、`connection-failed`、`http-status-mismatch`、`ui-http-200-required`、`http-<status>-expected-<expected>`、`cascaded-from-prior-check-failure` 或 `native-browser-or-contract-check-failed`）
  2. `checks[*].httpStatus`（若為 HTTP 狀態不符）
  3. `checks[*].startedOffsetMs` 與 `checks[*].durationMs`（判定是否貼齊 30s/60s 逾時邊界，或集中於某時間區間）
  4. `checks[*].failureOrigin`（`"independent"`／`"cascading"`）與 `checks[*].cascadedFrom`
  5. 同時段是否有其他共享驗收或部署 workflow 執行中，並搭配 `drts-dev-agency-portal-web`／`drts-dev-api` 之 Cloud Run 請求日誌（`httpRequest.status`、`httpRequest.latency`、429/5xx）判讀。

## 5. 交付驗證對照表（依 `AI_COLLABORATION_GUIDE.md` §0.7）

| Finding／驗收項                                                | 原始碼依據與修改位置                                                                                                                                                                                              | 舊版重現 → 修正版結果                                                                                                                                                | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                                            | 未驗項與具體限制                                                                                                                           |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 記錄 `origin/dev` 完整基準 SHA，無重複修正                     | Git 歷史 `f5851ffd7..29945c40b`；重核 `shared-dev-trip-record.mjs:607,2079-2085`、`shared-dev-locale.mjs:651-686`                                                                                                 | 不適用（基準核對）                                                                                                                                                   | `git rev-parse origin/dev` → `29945c40b99ff87fd79ef605d33f11226ea41008`（退出碼 0）                                                                                                                                                                         | 無                                                                                                                                         |
| 成品 `17798387426` vs `17788890463` 對照與 SHA-256 核對        | 本地 `.local/shared-dev-release-workflow-repair-20261123-dev-2/`；本文件 §2–§3                                                                                                                                    | 129 項逐項比對：8 項差異（4 獨立 + 4 連帶）                                                                                                                          | `sha256sum -c`（退出碼 0，全部 OK）；Python 比對腳本輸出（退出碼 0）                                                                                                                                                                                        | 無                                                                                                                                         |
| 修正前先有會失敗的單元測試（逾時與文字不符皆變成籠統代碼）     | `shared-dev-locale-matrix.test.ts` 新增 `DEV-FIX-0E07152987158BAC` 測試                                                                                                                                           | 舊版 `29945c40b` 失敗：`expected 'native-browser-or-contract-check-failed' to be 'navigation-timeout'` → 修正版通過                                                  | RED：`pnpm vitest run tests/unit/agency-portal-business/shared-dev-locale-matrix.test.ts -t "DEV-FIX-0E07152987158BAC"`（退出碼 1，1 failed / 88 skipped）；GREEN：同檔全套 94/94 通過（退出碼 0）                                                          | 無                                                                                                                                         |
| 5 類固定錯誤代碼與籠統代碼退回、HTTP 狀態分離                  | `shared-dev-trip-record.mjs`：`assertHttpStatus`（L48）、`PROBE_FAILURE_CODES`（L636）、`classifyProbeFailureReason`（L688）；`shared-dev-locale.mjs` L168, L280                                                  | 5 類皆回傳對應固定代碼；`toHaveText` 含 `<element(s) not found>` 歸類 `element-not-found`；無法分類或連字號假秘密回傳籠統代碼；`reload()` 503 記錄 `httpStatus: 503` | `node tests/e2e/agency-portal-business/shared-dev-trip-record.mjs --self-test`（退出碼 0）；`shared-dev-locale-matrix.test.ts`（94/94 通過，0 略過，退出碼 0）                                                                                              | 無                                                                                                                                         |
| 相對時間／耗時與連帶失敗區分                                   | `shared-dev-trip-record.mjs`：`CASCADING_FAILURE_REASON`（L645）、`resolveCascadedSourceChecks`（L813）、`resolveThrownPrerequisiteCascade`（L856）、`probe()`（L2288）；`shared-dev-locale.mjs` L606, L630, L637 | 每項檢查具 `startedOffsetMs`、`durationMs`（非負整數且遞增）；連帶 route-state 標記 `failureOrigin: "cascading"` 與 `cascadedFrom`；獨立失敗標記 `"independent"`     | `shared-dev-locale-matrix.test.ts`（94/94，退出碼 0）；`shared-dev-login-receipt.test.ts`（29/29，退出碼 0）                                                                                                                                                | **待解範圍阻礙**：`shared-dev-access-audit.test.ts:2957` 採嚴格 `toEqual({check,status,reason})`，需擴增範圍更新該斷言（已請求 `--scope`） |
| 收據與日誌不含原始錯誤、網址參數、信箱、權杖或個資             | `classifyProbeFailureReason` 僅回傳白名單／固定代碼；`probe()` 維持 `hasDisallowedReceiptLeaks` 與既有登入收據消毒                                                                                                | 以假信箱、Bearer JWT、查詢參數、身分證號、電話、連字號假秘密測試；收據與 `console.error`/`console.log` 皆無洩漏                                                      | `shared-dev-locale-matrix.test.ts` 與 `shared-dev-login-receipt.test.ts`（退出碼 0，0 略過）                                                                                                                                                                | 無                                                                                                                                         |
| 不放寬既有斷言、不加入自動重試、失敗仍使整體失敗               | `probe()` 維持 `check(result.status !== "fail", "probe-has-failed-checks")`；無 retry 迴圈                                                                                                                        | 失敗檢查 `attempts === 1`；`probe()` 均 reject `"probe-has-failed-checks"` 且 `status: "fail"`                                                                       | `shared-dev-locale-matrix.test.ts` 連帶／重試測試（退出碼 0）                                                                                                                                                                                               | 無                                                                                                                                         |
| 失敗原因歸類與下次實跑觀察欄位                                 | 本文件 §4                                                                                                                                                                                                         | 證據不足 → 分類 **`未定`**；列出 5 項下次實跑欄位與服務日誌需求                                                                                                      | 本機證據與 `gcloud logging read`（`PERMISSION_DENIED / ACCESS_TOKEN_SCOPE_INSUFFICIENT`）                                                                                                                                                                   | 無權讀取同時段 Cloud Run 服務日誌                                                                                                          |
| `agency-portal-business` 單元測試與 `--self-test` 全過且零略過 | 範圍內 4 檔；範圍外 `shared-dev-access-audit.test.ts:2957` 需更新                                                                                                                                                 | `--self-test` PASS；8 份相關檔中 7 份全過（含 `login-receipt` 29/29、`locale-matrix` 94/94、`foreign-export` 55/55）                                                 | 詳見本機 task logs（`--self-test` 退出碼 0；`shared-dev-access-audit.test.ts` 109/110 通過、line 2957 失敗；`four-portal-password-hosted-journey.test.ts` 3/4 通過、line 277 因隔離 worktree 路徑含 `.artifacts/` 失敗，屬既有環境限制，待 hosted CI 驗證） | 範圍外 `shared-dev-access-audit.test.ts` 待 `--scope` 授權後補齊；不觸發共享 dev 實跑                                                      |

## 6. 接回 `SHARED-DEV-RELEASE-WORKFLOW-REPAIR-20261123` 說明

- 待本卡取得 `tests/unit/agency-portal-business/shared-dev-access-audit.test.ts` 寫入範圍、更新第 2957 行斷言並完成 `Claude2` 獨審與 CI 合併 `dev` 後，把**完整合併 SHA**、原因分類（**`未定`**）與 §4.3 的**下次實跑觀察欄位**回報原卡 `SHARED-DEV-RELEASE-WORKFLOW-REPAIR-20261123`。
- 共享 dev 換到含本修正的版本後，由 Supervisor 確認**沒有其他共享驗收或部署在跑**，再安排一次機關驗收。
- 本卡不修改產品程式、`ci-integ.yml` 或部署，不觸發共享環境實跑，不登錄 `gap_g1_g8_evidence`。
