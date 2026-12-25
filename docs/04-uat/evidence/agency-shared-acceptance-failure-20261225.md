# 共享 dev 機關驗收失敗分析與探針原因代碼修正證據（2026-12-25）

- Task ID：`DEV-FIX-0E07152987158BAC`
- 共用問題：`agency-probe-failure-code-lost`
- 原卡：`SHARED-DEV-RELEASE-WORKFLOW-REPAIR-20261123`（原交付與外部驗收維持不變；本卡**不登錄** `gap_g1_g8_evidence`，也**不以**前一次成功 `51633783187` 抵銷失敗 `51659619007`）
- Owner：`Gemini2`｜Reviewer：`Claude2`
- 分支：`gemini2/dev-fix-0e07152987158bac`
- `origin/dev` 完整基準 SHA：`29945c40b99ff87fd79ef605d33f11226ea41008`（開工時自 `f5851ffd72290ab228d7ce08fd8bdcc9da3e8adc` rebase 至最新 `origin/dev`；經查 `f5851ffd7..29945c40b` 僅含語音與配額時區提交，無其他人修正 `agency-probe-failure-code-lost`）；接續時以一般合併同步最新 `origin/dev`（`eed842335b53e4a2df575f59b594ae375a54830d`），合併提交 `ad3eb95e5bea935dbdfd9f3ad98b85e2692a5d38`（無衝突、無重疊檔案）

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
  1. `checks[*].reason`（固定代碼：`navigation-timeout`、`request-timeout`、`element-not-found`、`text-mismatch`、`connection-failed`、`http-status-mismatch`、`ui-http-200-required`、`http-<status>-expected-<expected>`、`cascaded-from-prior-check-failure`、保留之既有契約／安全代碼或 `native-browser-or-contract-check-failed`）
  2. `checks[*].httpStatus`（若為 HTTP 狀態不符）
  3. `checks[*].startedOffsetMs` 與 `checks[*].durationMs`（判定是否貼齊 30s/60s 逾時邊界，或集中於某時間區間）
  4. `checks[*].failureOrigin`（`"independent"`／`"cascading"`）與 `checks[*].cascadedFrom`
  5. 同時段是否有其他共享驗收或部署 workflow 執行中，並搭配 `drts-dev-agency-portal-web`／`drts-dev-api` 之 Cloud Run 請求日誌（`httpRequest.status`、`httpRequest.latency`、429/5xx）判讀。

## 5. 交付驗證對照表（依 `AI_COLLABORATION_GUIDE.md` §0.7）

| Finding／驗收項                                                | 原始碼依據與修改位置                                                                                                                                                                                                                           | 舊版重現 → 修正版結果                                                                                                                                                                                                                                                          | 命令、退出碼、執行版本與證據位置                                                                                                                                                                         | 未驗項與具體限制                                                                                                                                                                                                   |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 記錄 `origin/dev` 完整基準 SHA，無重複修正                     | Git 歷史 `f5851ffd7..29945c40b`；重核 `shared-dev-trip-record.mjs:607,2079-2085`、`shared-dev-locale.mjs:651-686`                                                                                                                              | 不適用（基準核對）                                                                                                                                                                                                                                                             | `git rev-parse origin/dev` → `29945c40b99ff87fd79ef605d33f11226ea41008`（退出碼 0）                                                                                                                      | 無                                                                                                                                                                                                                 |
| 成品 `17798387426` vs `17788890463` 對照與 SHA-256 核對        | 本地 `.local/shared-dev-release-workflow-repair-20261123-dev-2/`；本文件 §2–§3                                                                                                                                                                 | 129 項逐項比對：8 項差異（4 獨立 + 4 連帶）                                                                                                                                                                                                                                    | `sha256sum -c`（退出碼 0，全部 OK）；Python 比對腳本輸出（退出碼 0）                                                                                                                                     | 無                                                                                                                                                                                                                 |
| 修正前先有會失敗的單元測試（逾時與文字不符皆變成籠統代碼）     | `shared-dev-locale-matrix.test.ts` 新增 `DEV-FIX-0E07152987158BAC` 測試                                                                                                                                                                        | 舊版 `29945c40b` 失敗：`expected 'native-browser-or-contract-check-failed' to be 'navigation-timeout'` → 修正版通過                                                                                                                                                            | RED：`pnpm vitest run tests/unit/agency-portal-business/shared-dev-locale-matrix.test.ts -t "DEV-FIX-0E07152987158BAC"`（退出碼 1，1 failed / 88 skipped）；GREEN：同檔全套 94/94 通過（退出碼 0）       | 無                                                                                                                                                                                                                 |
| 固定錯誤代碼與籠統代碼退回、HTTP 狀態分離                      | `shared-dev-trip-record.mjs`：`assertHttpStatus`、`PROBE_FAILURE_CODES`、`classifyProbeFailureReason`、`INTERNAL_NON_CHECK_REASON_PATTERNS`；`shared-dev-locale.mjs` L168, L280                                                                | 6 類瀏覽器／請求錯誤（含 `request-timeout`）依去色碼後之 `Call log:` 前標頭 API／matcher 判定；真實 `toHaveText` 內容不符記 `text-mismatch`、缺元素記 `element-not-found`；3 個舊版安全代碼保留原碼；無法分類或連字號假秘密回傳籠統代碼；`reload()` 503 記錄 `httpStatus: 503` | `real-errors.mjs` 一般與 `FORCE_COLOR=1` 皆 `WRONG 0 of 29`（退出碼 0）；`receipt-replay.mjs`（退出碼 0）；`--self-test`（退出碼 0）；`shared-dev-locale-matrix.test.ts`（94/94，0 略過，退出碼 0）      | 無                                                                                                                                                                                                                 |
| 相對時間／耗時與連帶失敗區分                                   | `shared-dev-trip-record.mjs`：`CASCADING_FAILURE_REASON`、`resolveCascadedSourceChecks`、`resolveThrownPrerequisiteCascade`、`dailyDispatch`、`probe()`、`main()`；`shared-dev-locale.mjs` L606, L630, L637；`shared-dev-access-audit.test.ts` | 每項檢查具 `startedOffsetMs`、`durationMs`；route-state 與行程紀錄 `R13-dated-daily-dispatch`／`R13-second-fixture-dated-daily-dispatch`（兩角色、主／次行程）在前置缺 row 時標 `cascading`；row 存在但欄位不完整時標 `independent`                                            | `shared-dev-locale-matrix.test.ts`（`--maxWorkers=1`，94/94，0 略過）、`shared-dev-login-receipt.test.ts`（29/29）、`shared-dev-access-audit.test.ts`（`--maxWorkers=1`，111/111，0 略過）（退出碼皆 0） | 無                                                                                                                                                                                                                 |
| 收據與日誌不含原始錯誤、網址參數、信箱、權杖或個資             | `classifyProbeFailureReason` 僅回傳白名單／固定代碼；`probe()` 維持 `hasDisallowedReceiptLeaks` 與既有登入收據消毒                                                                                                                             | 以假信箱、Bearer JWT、查詢參數、身分證號、電話、連字號假秘密測試；新欄位（`reason`、`failureOrigin`、`cascadedFrom`、`httpStatus`、`startedOffsetMs`、`durationMs`）與 `console.error`/`console.log` 皆無洩漏                                                                  | `shared-dev-locale-matrix.test.ts`（`--maxWorkers=1`，退出碼 0，0 略過）、`shared-dev-login-receipt.test.ts`（退出碼 0，0 略過）、`--self-test`（退出碼 0）                                              | 無                                                                                                                                                                                                                 |
| 不放寬既有斷言、不加入自動重試、失敗仍使整體失敗               | `probe()` 維持 `check(result.status !== "fail", "probe-has-failed-checks")`；無 retry 迴圈                                                                                                                                                     | 失敗檢查 `attempts === 1`；`probe()` 均 reject `"probe-has-failed-checks"` 且 `status: "fail"`                                                                                                                                                                                 | `shared-dev-locale-matrix.test.ts` 連帶／重試測試（退出碼 0）                                                                                                                                            | 無                                                                                                                                                                                                                 |
| 失敗原因歸類與下次實跑觀察欄位                                 | 本文件 §4                                                                                                                                                                                                                                      | 證據不足 → 分類 **`未定`**；列出 5 項下次實跑欄位與服務日誌需求                                                                                                                                                                                                                | 本機證據與 `gcloud logging read`（`PERMISSION_DENIED / ACCESS_TOKEN_SCOPE_INSUFFICIENT`）                                                                                                                | 無權讀取同時段 Cloud Run 服務日誌                                                                                                                                                                                  |
| `agency-portal-business` 單元測試與 `--self-test` 全過且零略過 | 範圍內 6 檔（已增列 `shared-dev-access-audit.test.ts`）；未改 `four-portal-password-hosted-journey.test.ts`                                                                                                                                    | `--self-test` PASS；8 份非 `.artifacts/` 敏感測試檔 505/505 全過且 0 略過（詳見 §5.2、§5.6）                                                                                                                                                                                   | `--self-test`（退出碼 0）；三檔型別檢查（退出碼 0，24s）；`prettier --check` 6 檔（退出碼 0）；`eslint --max-warnings=0` 5 檔（退出碼 0）；8 檔 505/505（退出碼 0）                                      | `four-portal-password-hosted-journey.test.ts:277` 工作樹含 `.artifacts/`（3/4，第 2 輪審查已在乾淨複本 4/4），待同 SHA CI；完整 `typecheck:root` 本機達 240s 逾時（退出碼 124），三檔型別檢查退出碼 0，待同 SHA CI |

### 5.1 `shared-dev-access-audit.test.ts:2957` 修正前失敗輸出與嚴格 `toEqual` 修正

在 `95db2c1a79bb513d3c84a92188b86d4e21516da0` 保留之原始失敗輸出（退出碼 1）：

```text
FAIL  tests/unit/agency-portal-business/shared-dev-access-audit.test.ts > shared-dev-trip-record.mjs main() offline replay > keeps the non-owned checks pending without requests when no foreign job is given, and still probes download after a failed status refusal
AssertionError: expected { …(6) } to deeply equal { …(3) }

- Expected
+ Received

  {
    "check": "exporter:R11-non-owned-export-status-refusal",
+   "durationMs": 1,
+   "failureOrigin": "independent",
    "reason": "non-owned-export-job-does-not-exist",
+   "startedOffsetMs": 69,
    "status": "fail",
  }

 ❯ tests/unit/agency-portal-business/shared-dev-access-audit.test.ts:2957:45
```

修正方式：僅修改第 2957–2961 行（同檔其餘 109 項案例未動）。維持對整筆紀錄使用嚴格 `toEqual`（未改為 `toMatchObject`，亦未刪除任何欄位），保留 `check`、`status`、`reason` 原值，固定驗證 `failureOrigin: "independent"`，並額外斷言 `startedOffsetMs` 與 `durationMs` 為不小於 0 的有限數值（`Number.isFinite(...) === true` 且 `>= 0`）。

### 5.2 `tests/unit/agency-portal-business/` 逐檔測試與靜態檢查結果

環境：隔離工作樹 `/home/lupin/workspace/drts-fleet-platform/.artifacts/worktrees/auto/gemini2-dev-fix-0e07152987158bac`（Node `v22.23.2`、Vitest `v4.1.4`；合併 `origin/dev` `eed842335b53e4a2df575f59b594ae375a54830d` 後，主機 8 核負載約 29–32）。

| 檔案                                          | 應跑 | 實跑 | 通過 | 失敗 | 略過 | 備註                                                                                                                                             |
| --------------------------------------------- | ---: | ---: | ---: | ---: | ---: | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `four-portal-failure-summary.test.ts`         |    3 |    3 |    3 |    0 |    0 | 全數通過（`vitest run tests/unit/agency-portal-business/`）                                                                                      |
| `four-portal-password-hosted-journey.test.ts` |    4 |    4 |    3 |    1 |    0 | 第 277 行檢查輸出路徑不含 `.artifacts/`，隔離工作樹路徑含 `.artifacts/` 故失敗（未修改該測試）；同 SHA 乾淨檢出驗證另見 PR／交接或同 SHA CI 結果 |
| `shared-agency-daily-dispatch.test.ts`        |    9 |    9 |    9 |    0 |    0 | 全數通過（引用這兩支工具）                                                                                                                       |
| `shared-dev-access-audit.test.ts`             |  111 |  111 |  111 |    0 |    0 | 第 2957 行嚴格 `toEqual` 修正與 `dailyDispatch` 雙向連帶／獨立測試後全數通過（`--maxWorkers=1`）                                                 |
| `shared-dev-foreign-export.test.ts`           |   55 |   55 |   55 |    0 |    0 | 全數通過（引用 `shared-dev-trip-record.mjs`）                                                                                                    |
| `shared-dev-locale-matrix.test.ts`            |   94 |   94 |   94 |    0 |    0 | 平行跑時 3 筆受 CPU 競爭觸及 5000ms 逾時；單檔 `--maxWorkers=1`（預設 5000ms）全數通過 94/94、0 失敗、0 略過（`Round-2 Finding 5`: 4314ms）      |
| `shared-dev-login-receipt.test.ts`            |   29 |   29 |   29 |    0 |    0 | 全數通過                                                                                                                                         |
| `shared-dev-password-journey-live.test.ts`    |   96 |   96 |   96 |    0 |    0 | 全數通過                                                                                                                                         |
| `shared-dev-password-journey.test.ts`         |  108 |  108 |  108 |    0 |    0 | 全數通過                                                                                                                                         |

其他檢查：

- `node tests/e2e/agency-portal-business/shared-dev-trip-record.mjs --self-test`：退出碼 `0`（`PASS: socket-free fixture, runtime, RFC4180, CSV bytes/hash/readback, masked collision, pagination, null/zero and non-owned export refusal controls`）。
- `node --input-type=module -e 'import { config } from "./tests/e2e/agency-portal-business/shared-dev-trip-record.mjs"; console.log("config-keys:", Object.keys(config()).length);'`：本機非 GitHub runner 預期拋出 `Error: hosted-runner-required`（匯入與環境保護正常）。
- `pnpm exec prettier --check`（6 個授權範圍檔案）：退出碼 `0`（`All matched files use Prettier code style!`）。
- `pnpm exec eslint --max-warnings=0`（5 個 JS/TS 授權範圍檔案）：退出碼 `0`。
- `pnpm exec tsc -p tsconfig.tmp-dev-fix-check.json`（三個變更測試檔之暫存 tsconfig，跑完即刪）：退出碼 `0`（24s，0 錯誤；見 §5.6）。
- `NODE_OPTIONS=--max-old-space-size=4096 timeout 240 pnpm typecheck:root`：本機**未完**（達 240s 逾時，退出碼 `124`），待同 SHA hosted CI 驗證。

### 5.3 `.github/workflows/ci-integ.yml` 第 455–528 行相容性核對

逐行核對 `.github/workflows/ci-integ.yml` L455–528 呼叫方式：

- L455：`node tests/e2e/agency-portal-business/shared-dev-trip-record.mjs --self-test`（不受新欄位影響，退出碼 0）
- L456：`import { config } from "./tests/e2e/agency-portal-business/shared-dev-trip-record.mjs"; config();`（`config()` 回傳契約未變）
- L492：`node tests/e2e/agency-portal-business/shared-dev-trip-record.mjs --runtime-before`（未動）
- L517：`node tests/e2e/agency-portal-business/shared-dev-trip-record.mjs`（僅於 `checks[*]` 新增 `startedOffsetMs`、`durationMs`、`failureOrigin`，選填 `cascadedFrom`、`httpStatus`；退出碼語意與失敗判斷不變）
- L525：`node tests/e2e/agency-portal-business/shared-dev-locale.mjs`（同上）
- L528：`node tests/e2e/agency-portal-business/shared-dev-trip-record.mjs --runtime-after`（未動）
- L529–540：上傳 `.artifacts/agency-shared/*.json` 路徑清單不變。

結論：不需修改 `.github/workflows/ci-integ.yml`。

### 5.4 假秘密值不洩漏驗證

- `shared-dev-locale-matrix.test.ts`（`never leaks raw error text, URL query params, emails, tokens, or PII into receipts or logs`）以假信箱 `fake-agency-secret@example.invalid`、假 Bearer JWT、查詢參數 `?token=fake-secret-tok&email=...`、假身分證號 `A123456789`、假電話 `0912-345-678`、連字號假秘密 `synth-viewer-secret-value` 與 `RAW_ERROR_DETAIL_MUST_NOT_APPEAR` 驗證收據全文與 `console.error`/`console.log` 均不包含任一假秘密值，且 `findSensitiveReceiptLeaks(serialized)` 為空陣列。
- `shared-dev-login-receipt.test.ts` 驗證登入失敗收據欄位維持不變、新欄位僅附加於 check 項目且 `SYNTH_EXPORTER_PASSWORD` 等連字號假秘密仍折疊為 `native-browser-or-contract-check-failed`。
- `shared-dev-trip-record.mjs --self-test` 內建 socket-free 控制測試驗證上述分類規則與非白名單／含假秘密訊息退回籠統代碼。

### 5.5 第 1 輪審查退修紀錄（對照候選 `9b5e22dfd27bfd04e7cd0dd0ba15cbb70d95032d`）

依 `.local/review-dev-fix-0e071529-20261225/REVIEW.md`（`Claude2`，2026-12-25）完成全部退修項目與建議項目：

| 審查項目                                       | 舊候選 `9b5e22dfd27b` 現象                                                                                                                                                                                                                                                                                         | 本輪修正與依據                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 本機驗證結果                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 必修 1：真實 Chromium `Call log:` 與 ANSI 誤判 | `toHaveText`／`toContainText`／`not.toContainText`／`toHaveAttribute` 內容不符、`toHaveCount(0)` 得 1、`toHaveCount(1)` 得 2、strict mode、頁面關閉全記 `element-not-found`；頁面文字含 `status code 404` 記 `http-status-mismatch`；`FORCE_COLOR=1` 下 `toBeOK` 退回籠統代碼（`real-errors.out` `WRONG 7 of 29`） | `shared-dev-trip-record.mjs` 之 `classifyProbeFailureReason` 改為先去除 ANSI 色碼（`stripAnsi`），再以 `Call log:`／`=== logs ===` 之前的標頭 API 或 `expect(...)` matcher 判定類別，不讀頁面文字與 call log 之 `waiting for` 行；第 1 輪僅涵蓋 `element is not enabled`／`element is not editable` 等部分 actionability 文字，漏掉 `<tag> intercepts pointer events` 與 `element is not stable`（已於第 2 輪 §5.6 補齊）；`shared-dev-locale-matrix.test.ts` 與 `selfTest()` 改用真實 Playwright 1.59.1 含 `Call log:` 錯誤字串 | `PLAYWRIGHT_BROWSERS_PATH=/home/lupin/.cache/ms-playwright node .local/review-dev-fix-0e071529-20261225/real-errors.mjs <wt>`（一般與 `FORCE_COLOR=1`）皆退出碼 `0`、**`WRONG 0 of 29`**；`receipt-replay.mjs` `[1]`：`alert-text-differs` → `text-mismatch`、`fare-text-differs` → `text-mismatch`、`unexpected-error-alert-present` → `native-browser-or-contract-check-failed`、`browser-page-closed` → `native-browser-or-contract-check-failed` |
| 必修 2：`dailyDispatch` 連帶失敗標記           | `main()` 呼叫 `dailyDispatch` 未傳 `prerequisiteChecks`，且缺 row 時拋 `daily-dispatch-trip-correlation-fields-required`，導致 `viewer:R13-dated-daily-dispatch` 記 `failureOrigin: "independent"`（`receipt-replay.out` `[2]`）                                                                                   | `dailyDispatch()` 內將 `check(Boolean(row), "detail-prerequisite")` 與欄位完整性檢查拆分；`main()` 對兩個角色（`viewer`/`exporter`）之主要行程（`detail-prerequisite`，前置 `${role}:R11-detail-refresh`）與第二行程（`second-detail-prerequisite`，前置 `${role}:R11-second-fixture-detail-refresh`）補上 `prerequisiteChecks`；`daily-dispatch-trip-correlation-fields-required` 不加入 `PREREQUISITE_CHECK_CODES`，確保 row 存在但欄位不完整時仍記 `independent`                                                              | `shared-dev-access-audit.test.ts` 新增雙向回歸測試（兩角色 × 主／次行程，連帶與獨立兩方向）通過（`111/111`，0 略過）；註：`receipt-replay.mjs` `[2]` 直接以 `dailyDispatch(null, cfg, row)` 呼叫且未傳 `prerequisiteChecks`，因此該腳本顯示 `reason=detail-prerequisite`、`origin=independent`，完整 `main()` 路徑則正確標記 `cascading` 與 `cascadedFrom`                                                                                           |
| 建議：恢復 3 個存取稽核安全代碼                | `observed-viewer-refusal-required`、`viewer-refusal-persistence-override-not-allowed`、`api-error-envelope-unexpected-data` 退回籠統代碼                                                                                                                                                                           | 加入 `INTERNAL_NON_CHECK_REASON_PATTERNS` 精確白名單（不開放任意連字號字串；`synth-viewer-secret-value` 仍退回籠統代碼）                                                                                                                                                                                                                                                                                                                                                                                                         | `receipt-replay.mjs` `[4]` 4 項代碼全數保留原碼；`shared-dev-locale-matrix.test.ts` 與 `--self-test` 通過                                                                                                                                                                                                                                                                                                                                            |
| 建議：`page.request` 與 `waitForResponse` 逾時 | 兩者皆退回籠統代碼                                                                                                                                                                                                                                                                                                 | `PROBE_FAILURE_CODES` 新增 `REQUEST_TIMEOUT: "request-timeout"`，依標頭 API（`apiRequestContext.*`、`waitForResponse`）辨識逾時（與假設 1 相關）                                                                                                                                                                                                                                                                                                                                                                                 | `real-errors.mjs`（一般與 `FORCE_COLOR=1`）兩項皆輸出 `request-timeout`；`shared-dev-locale-matrix.test.ts` 與 `--self-test` 通過                                                                                                                                                                                                                                                                                                                    |

`real-errors.mjs` 全部 7 項 `info` 案例逐項結果（一般與 `FORCE_COLOR=1` 一致）：

- `request timeout (page.request)` → `request-timeout`
- `heading duplicate strict mode` → `native-browser-or-contract-check-failed`
- `click disabled button` → `native-browser-or-contract-check-failed`
- `waitForResponse timeout` → `request-timeout`
- `toHaveCount 1 got 2` → `native-browser-or-contract-check-failed`
- `toHaveCount 0 got 1` → `native-browser-or-contract-check-failed`
- `page closed mid-check` → `native-browser-or-contract-check-failed`

本輪單元測試彙總（Node `v22.23.2`、Vitest `v4.1.4`，全部退出碼 `0`、0 失敗、0 略過）：

- `shared-dev-locale-matrix.test.ts`（`--maxWorkers=1`）：94/94
- `shared-dev-access-audit.test.ts`（`--maxWorkers=1`）：111/111（含新增 `dailyDispatch` 雙向連帶／獨立測試）
- `shared-dev-login-receipt.test.ts`：29/29
- `shared-agency-daily-dispatch.test.ts`：9/9
- `shared-dev-foreign-export.test.ts`：55/55
- `four-portal-failure-summary.test.ts`：3/3
- `shared-dev-password-journey.test.ts`：108/108
- `shared-dev-password-journey-live.test.ts`：96/96
- 合計：8 個檔案 **505/505 通過、0 失敗、0 略過**（未重跑 `four-portal-password-hosted-journey.test.ts`；隔離工作樹路徑含 `.artifacts/`，同 SHA 乾淨檢出由 hosted CI 驗證）
- `node tests/e2e/agency-portal-business/shared-dev-trip-record.mjs --self-test`：退出碼 `0`
- `receipt-replay.mjs` `[3]`（重播成品 `17798387426` 真實 8 項失敗）：4 項獨立 + 4 項連帶不變
- `typecheck:root`：本機未跑（受限於前輪紀錄之 heap／主機負載），待同 SHA CI 驗證。

### 5.6 第 2 輪審查退修紀錄（對照候選 `51001fca2c83df2f6b1c5f58e1d16024d7fbf862`）

依 `.local/review-dev-fix-0e071529-20261225/round2/REVIEW.md`（`Claude2`，2026-12-25）完成全部退修項目（必修 1 項與同輪一併修 3 項）：

| 審查項目                                                         | 舊候選 `51001fca2c83` 現象與原始碼依據                                                                                                                                                                                                            | 本輪修正與回歸測試                                                       | 本機驗證結果                                                                                                                                                                 | 未驗項與具體限制                                                                                                        |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --- |
| 必修：`PROBE_FAILURE_CODES` 型別缺 `REQUEST_TIMEOUT`             | `shared-dev-locale-matrix.test.ts:434-441` 之型別宣告缺 `REQUEST_TIMEOUT`，但 L6177、L6184 引用它，導致 `TS2339`、`tsc` 退出碼 `2`（根 `tsconfig.json` 含 `tests/**/*.ts`，必要 CI `typecheck:root` 會失敗）                                      | 於 `PROBE_FAILURE_CODES` 型別宣告補上 `REQUEST_TIMEOUT: string;`         | 三檔暫存 tsconfig 型別檢查（`shared-dev-locale-matrix.test.ts`、`shared-dev-login-receipt.test.ts`、`shared-dev-access-audit.test.ts`，跑完已刪除）退出碼 `0`（24s，0 錯誤） | 完整 `NODE_OPTIONS=--max-old-space-size=4096 timeout 240 pnpm typecheck:root` 達 240s 逾時（退出碼 `124`），待同 SHA CI |
| 同輪一併修 #1：actionability call log 規則漏判被蓋住與移動中元素 | `shared-dev-trip-record.mjs:897` 要求 `- ` 後緊接 `intercepts pointer events`，對真實訊息 `- <div>cover</div> intercepts pointer events` 永遠不命中；`element is not stable` 亦未列入；兩者誤記 `element-not-found`（`round2/real-errors-2.out`） | 將 actionability 規則改為整行錨定 `/^\s*-\s*(?:element is not (?:enabled | editable                                                                                                                                                                     | stable)                                                                                                                 | element is outside of the viewport | (?:<[^\n]\*\s+ | subtree\s+)?intercepts pointer events)\s\*$/im`；`shared-dev-locale-matrix.test.ts`與`selfTest()`新增`covered`、`moving`、`readonly` 真實 Playwright 1.59.1 訊息測試 | `round2/real-errors-2.mjs`：`click covered button`、`click moving button`、`fill readonly input` 皆回 `native-browser-or-contract-check-failed`；`--self-test` 與 `locale-matrix` 94/94 通過 | `evaluate missing` 與 6 項 `page/context closed mid expect` 為審查明確列「不需處理」項目                             |
| 同輪一併修 #2：`page.request` 重新導向迴圈誤判逾時               | `apiRequestContext.get: Max redirect count exceeded` 僅因含 `exceeded` 被記為 `request-timeout`                                                                                                                                                   | 收緊 §6 `apiRequestContext.*` 規則為 `/\bapiRequestContext\.(?:get       | post                                                                                                                                                                         | put                                                                                                                     | patch                              | delete         | head                                                                                                                                                                 | fetch):\s\*(?:timeout\b                                                                                                                                                                      | [^\n]\*\btimed\s+out\b)/i`，並移除反向規則中單獨之 `exceeded`；補上 `req-redirect-loop`單元測試與`selfTest()` 控制項 | `round2/real-errors-2.mjs`：`request redirect loop` 回 `native-browser-or-contract-check-failed`、`request body never ends` 仍為 `ok`（`request-timeout`） | 無  |
| 同輪一併修 #3：`page.request` 回應傳到一半斷線退回籠統代碼       | `apiRequestContext.get: aborted` 記為 `native-browser-or-contract-check-failed`                                                                                                                                                                   | §4 連線錯誤規則新增 `apiRequestContext\.(?:get                           | post                                                                                                                                                                         | put                                                                                                                     | patch                              | delete         | head                                                                                                                                                                 | fetch):\s\*aborted`；補上 `conn-request-aborted`單元測試與`selfTest()` 控制項                                                                                                                | `round2/real-errors-2.mjs`：`request body cut off` 回 `ok`（`connection-failed`）                                    | 無                                                                                                                                                         |

本輪完整本機驗證彙總（環境：Node `v22.23.2`、Vitest `v4.1.4`、TypeScript `5.9.3`、Playwright `1.59.1` Chromium，隔離工作樹 `gemini2-dev-fix-0e07152987158bac`）：

- 三檔 TypeScript 型別檢查（`tsconfig.tmp-dev-fix-check.json`，跑後即刪）：退出碼 `0`（24s，0 錯誤）
- `NODE_OPTIONS=--max-old-space-size=4096 timeout 240 pnpm typecheck:root`：退出碼 `124`（240s 逾時，未完；待同 SHA CI）
- `real-errors.mjs`（一般與 `FORCE_COLOR=1`）：皆退出碼 `0`、**`WRONG 0 of 29`**
- `round2/real-errors-2.mjs`：退出碼 `0`、**`WRONG 7 of 34`**（僅餘審查明確標示「不需處理」的 6 項 `page/context closed mid expect` 與 1 項 `evaluate missing`；`covered`／`moving`／`readonly`／`redirect loop` 皆為 `native-browser-or-contract-check-failed`，`request body cut off` 為 `connection-failed`，`request body never ends` 為 `request-timeout`）
- `node tests/e2e/agency-portal-business/shared-dev-trip-record.mjs --self-test`：退出碼 `0`（PASS）
- Vitest（8 檔合計 **505/505 通過、0 失敗、0 略過**，全部退出碼 `0`）：
  - `shared-dev-locale-matrix.test.ts`（`--maxWorkers=1`）：94/94
  - `shared-dev-access-audit.test.ts`（`--maxWorkers=1`）：111/111
  - `shared-dev-login-receipt.test.ts`：29/29
  - `shared-agency-daily-dispatch.test.ts`：9/9
  - `shared-dev-foreign-export.test.ts`：55/55
  - `four-portal-failure-summary.test.ts`：3/3
  - `shared-dev-password-journey.test.ts`：108/108
  - `shared-dev-password-journey-live.test.ts`：96/96
- `four-portal-password-hosted-journey.test.ts`：本機工作樹含 `.artifacts/`，未於本輪重跑（第 2 輪審查已在乾淨複本 4/4），待同 SHA hosted CI 驗證。
- `prettier --check`（6 檔）與 `eslint --max-warnings=0`（5 檔）：見交接記錄。

## 6. 接回 `SHARED-DEV-RELEASE-WORKFLOW-REPAIR-20261123` 說明

- 待本卡新候選 SHA 經 `Claude2` 獨審與同 SHA CI 通過後合併 `dev`，把**完整合併 SHA**、原因分類（**`未定`**）與 §4.3 的**下次實跑觀察欄位**回報原卡 `SHARED-DEV-RELEASE-WORKFLOW-REPAIR-20261123`。
- 共享 dev 換到含本修正的版本後，由 Supervisor 確認**沒有其他共享驗收或部署在跑**，再安排一次機關驗收。
- 本卡不修改產品程式、`ci-integ.yml` 或部署，不觸發共享環境實跑，不登錄 `gap_g1_g8_evidence`。
