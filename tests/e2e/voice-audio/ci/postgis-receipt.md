# 隔離 PostGIS 收據核對

`VOICE-E2E-CI-001-DEV-5` 從 `origin/dev` 的 `fe8e9f40bceff6eb43bb2479b3b9ada83c45a195` 開發。合併後交回 `VOICE-E2E-CI-001` 和 `VOICE-E2E-COMPOSE-001`，接到 [hosted 範例的 postgis 步驟](hosted-workflow.yml.example)。本卡只提供[離線核對函式](postgis-receipt.mjs)。正式 workflow 接線由 COMPOSE 負責，實際 hosted 驗收留在原卡。

## 控制端須保存的證據

[ci.yml 的 voice-audio-d1](../../../../.github/workflows/ci.yml) 以 PR head checkout，執行 [fixture.hosted.test.ts](../api-db/fixture.hosted.test.ts)。工作流程核對 Vitest 只跑一個指定 suite、只有一個通過的 assertion、沒有失敗、略過或待辦，且只有一行合格的原始收據。它驗完隔離、清理、預約、派遣與轉接欄位才上傳 `voice-audio-d1.json`，保留七天。

COMPOSE 在 [preflightHostedPlan](hosted-plan.mjs) 之後獨立核對來源，與 [verifyOfflineReceipt](offline-receipt.mjs) 的離線分數分開。採集端需保存兩份資料，使用普通資料物件，所有 ID 和 attempt 均為無前導零的正十進位字串。

1. **control** 來自控制端鎖定的候選及來源 CI 紀錄。在選檔前先固定來源 repo、PR、完整候選 `candidateSha`、實測 `checkoutSha`、三個獨立鎖定且實測的元件版本 `workerSha`、`apiSha`、`schemaSha`、來源 workflow run ID 與 attempt。以該次工作的可信上傳紀錄固定 artifact ID。首次受控採集時，核實該上傳的來源和封存檔完整性，保存唯一成員的原始位元組摘要、收據摘要及 schema，存放在候選及後續下載端無法改寫的位置。不可從待驗下載重建這些值，禁止由 `candidateSha`／`checkoutSha` 自動補值，禁止把 `schema.migrationSha256`（64 hex 或截斷 40 hex）當成 `schemaSha`，且不保留接受缺少元件版本的舊相容旁路。
2. **source** 來自同一 repo、PR 與來源 attempt 的獨立查核。取得該次事件的 PR head（`prHeadSha`）、來源作業實測的 `checkoutSha`、三個獨立觀測的元件版本 `workerSha`、`apiSha`、`schemaSha`、workflow 路徑、run 與 job 結論。將 `Voice audio D1 (isolated PostGIS)` 對回已核實的 job key `voice-audio-d1`。保留該 key 的所有作業、該次 D1 的所有上傳及每個封存成員，連失敗與重複項一起傳入。避免以檔名字典覆寫重名項，或先挑成功項。來源 run 及 job 都須結束且成功。
3. **既有 `voice-audio-d1.json` artifact 格式維持不變**。`ci.yml` 輸出之去識別 JSON 僅含 `sourceSha`、`workflowRunId`、`workflowRunAttempt`、`job`、`passed: 1`、`receiptSha256` 與 `schema`（`postgres`、`postgis`、`migrationCount`、`migrationSha256`），不含 `workerSha`／`apiSha`／`schemaSha`。`verifyArtifactBytes` 與 `expectedBytes` 持續以原始位元組逐一比對；若在 JSON 內塞入元件 SHA 即使重算摘要仍會因 `receipt_mismatch` 拒絕。

來源與消費端可能是兩個 workflow。不要用消費端的 `GITHUB_RUN_ID`、`GITHUB_RUN_ATTEMPT`、PR merge ref 或最新一次成功紀錄補值。來源重跑時另行固定 attempt 和上傳身分，重新取得全部證據，舊 attempt 的成功 job 不可沿用。

**來源端已量測元件版本**：[#4614](https://github.com/ajoe734/drts-fleet-platform/pull/4614)（`d16c8ef729c28973adf8a14322973c03e19b4150`）起，[ci.yml](../../../../.github/workflows/ci.yml) 的 `voice-audio-d1` 在測試後以 `git rev-parse` 逐目錄量測 `checkoutSha`、`workerSha`、`apiSha`、`schemaSha`。目錄有修改、有隱藏的索引旗標，或版本與 PR head 不同，該工作即失敗。結果連同 run 與 attempt 寫入 `postgis-component-revisions.json`，另外上傳為 `postgis-component-revisions-<head>-<run>-<attempt>`，保留七天。`workerSha` 只代表原始碼版本，該工作不執行 worker（`workerExecuted: false`）。

**COMPOSE 接線缺件**：還沒有程式取回這兩份上傳，也沒有控制端保存 `control` 的鎖定值並呼叫 `verifyPostgisReceipt`。[hosted-workflow.yml.example](hosted-workflow.yml.example) 的 `jobs.postgis` 因此仍為佔位 `exit 1`。接線前須維持阻擋，缺任一版本欄位時 `verifyPostgisReceipt` 一律拒絕（`realDbPassed: false`、`passed: 0`）。

## COMPOSE 呼叫

以下變數由控制端提供。函式同步核對，沒有下載、解壓、執行 job 或資料庫操作。`control` 與 `source` 的五個版本欄位必須全部為相同且非零的小寫 40 hex。

```js
import { verifyPostgisReceipt } from "./ci/postgis-receipt.mjs";

const result = verifyPostgisReceipt(
  {
    candidateSha: lockedHead,
    checkoutSha: lockedCheckoutSha,
    workerSha: lockedWorkerSha,
    apiSha: lockedApiSha,
    schemaSha: lockedSchemaSha,
    workflowRunId: lockedRunId,
    workflowRunAttempt: lockedAttempt,
    artifactId: registeredId,
    artifact: registeredFileRef,
    receiptSha256: registeredReceiptHash,
    schema: registeredSchema,
  },
  {
    event: run.event,
    workflow: run.path,
    prHeadSha: eventHead,
    checkoutSha: measuredHead,
    workerSha: measuredWorkerSha,
    apiSha: measuredApiSha,
    schemaSha: measuredSchemaSha,
    workflowRunId: run.id,
    workflowRunAttempt: run.attempt,
    conclusion: run.conclusion,
    jobs: d1Jobs, // [{ job, workflowRunId, workflowRunAttempt, conclusion }]
    artifacts: d1Uploads, // [{ id, name, expired, files: [{ name, bytes }] }]
  },
);
if (!result.realDbPassed)
  throw new Error([result.path, result.reason].join(" "));
```

- 唯一上傳名為 `voice-audio-d1-<head>-<run>-<attempt>`，要求 `expired: false`。唯一檔案 `voice-audio-d1.json` 以 Buffer 或 Uint8Array 傳入。[artifactRef](../evidence/format.mjs) 用**受控首份 JSON 檔**的 SHA-256 建立 `registeredFileRef`。[verifyArtifactBytes](../evidence/store.mjs) 核對下載快照，含縮排及末尾 LF。GitHub 封存檔的摘要另存，不可拿來代替檔案摘要。
- `receiptSha256` 是 producer 計算的原始日誌單行中 `voice-audio-d1 ` 之後、不含換行的 payload 摘要。消費端只比對已登錄的 64 位小寫十六進位值。原始 payload、Vitest 報告、清理旗標與 booking readback 均未上傳，不能在此重算或要求補入 JSON。
- `schema` 只含 `postgres`（16.x）、`postgis`（3.4.x）、正安全整數 `migrationCount` 及 64 位小寫十六進位 `migrationSha256`。版本取自去除套件後綴的結果，精確比對已保存的版本。[migrate](../api-db/postgres-run.ts) 核對正式 migration 檔案並對依版本排序的 ledger rows 計算摘要。消費端不以檔案數推算遷移數。
- `expectedBytes` 依現行 Python 輸出順序及縮排，以控制值和固定的 `passed: 1` 重建唯一合法檔案，再逐位元組比對同一快照。重複鍵、額外欄位、重新排版或不同數值表示均拒絕。若 producer 調整格式或服務映像系列，須重新對讀契約及正例。
- **缺件時停止計分。** JSON 本身無法證明 repo、事件、實際 checkout、run/job 結論、上傳歸屬、唯一性、有效期或獨立的檔案摘要。控制端缺任一來源證明時記錄缺件，勿由檔名或 JSON 自證。函式遇缺欄、缺檔或不匹配回傳 `realDbPassed: false`、`passed: 0` 和第一個失敗的 `path`、`reason`。例外亦須停止。只有 `realDbPassed: true` 可給此 `D1_real_db` 工作一個通過，保留回傳的候選、run、attempt、artifact ID、兩個摘要及 schema。不得外推逐案覆蓋、音訊或 D2 信用。

## 離線重跑與交審

程式和[單元測試](postgis-receipt.test.mjs) 版本 `5d7bfdd132f82b25fb3244f9a4ee3d69bd5247b2`。從 repo 根目錄以 Bash、Node v22.23.2、Python 3.12.3 執行。GitHub 來源資料與下載邊界使用合成輸入。正例取自 [test_hosted_report_and_receipt_gate](../../../../tools/ci/test_voice_audio_pr_checks.py) 以模擬 Vitest 輸出執行正式驗證及遮蔽步驟所產生的檔案。

```bash
ci=tests/e2e/voice-audio/ci
timeout 20s node --test "$ci/postgis-receipt.test.mjs"
timeout 60s node --test "$ci"/{discovery,hosted-plan,offline-receipt,postgis-receipt}.test.mjs "$ci/../evidence/evidence.test.mjs"
timeout 60s python3 -B -m unittest -v tools/ci/test_voice_audio_pr_checks.py
timeout 10s node --check "$ci/postgis-receipt.mjs"
timeout 10s node --check "$ci/postgis-receipt.test.mjs"
timeout 30s node_modules/.bin/eslint --max-warnings=0 "$ci"/postgis-receipt*.mjs
timeout 20s node_modules/.bin/prettier --check "$ci"/postgis-receipt*
timeout 15s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
timeout 10s git diff --check fe8e9f40bceff6eb43bb2479b3b9ada83c45a195 HEAD
```

本工作樹證據位於 `.local/VOICE-E2E-CI-001-DEV-5/`。下表測試檔相對於 `5d7bfdd132f8/`，含文件的候選複驗另按 SHA 前 12 碼存放，完整候選與 PR 見 handoff。

| 驗收與觸發情境               | 基線與依據                                                                                                                                      | 本版驗證及證據                                                                                                | 未驗項                                                    |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 同 SHA 重跑、來源錯版        | 基線以 `timeout 15s node --input-type=module` 呼叫預檢及檔案驗證，舊 attempt 1 摘要正確，但兩者無 attempt 2 參數。退出 0，見上層 `baseline.log` | `verifyPostgisReceipt` 逐層核對 run、job、名稱及內容。測試 2、4、5、8 拒絕錯版與缺件，完整 attempt 2 通過     | 真實來源綁定由控制端提供                                  |
| 同名替換與收據內容           | 基線 `verifyArtifactBytes` 已擋尾端加空格。上層 `producer.log` 留存 Python 離線正例與檔案摘要                                                   | 測試 1、3、9–11 核對兩個摘要、版本、遷移、唯一 assertion，換檔或另給匹配檔案摘要但內容不合皆零分              | 未讀原始 hosted 收據                                      |
| 缺件、重複、略過、取消、失敗 | 基線只有 producer 的報告與 PR 彙整檢查                                                                                                          | `sourceRun`、`expectedBytes`，測試 5–7、11。整套 `unit.tap` 11 過，Python `producer-tests.log` 4 過，均退出 0 | 未執行 DB 或服務                                          |
| COMPOSE 接回與回歸           | 範例 postgis 步驟尚未接線                                                                                                                       | 五套合計 `regression.tap` 170 過、0 敗、0 略過、0 取消，語法、lint、格式與 diff 均退出 0，見 `summary.log`    | Gemini 同版獨審、CI、dev 合併及原卡 hosted 驗收待既有流程 |

## VOICE-E2E-CI-001-DEV-20 候選與元件版本核對

`VOICE-E2E-CI-001-DEV-20` 對照初始基準 `46feec28824cebae323a78db93ed8ac07428584b`（已含 PR [#4273](https://github.com/ajoe734/drts-fleet-platform/pull/4273) 合併提交 `75b8988a56b5a32d9039ab11c691328f0c04104a`）與快轉後之最新 `origin/dev` `0f6f4a40db48ead20630303c8cc8452e3c63a0df`（兩者於 `tests/e2e/voice-audio/ci/` 無差異）。母卡 `VOICE-E2E-CI-001` 保留原交付與外部驗收，未修改原卡、其候選、`ci.yml` 或 COMPOSE。

程式與測試提交版為 `1598913c03a8a7a650c91453c597e29702ad3d64`（Node `v22.23.2`、Python `3.12.3`）。以 `git grep -n -E 'verifyMediaReceipt|verifyPostgisReceipt|media-receipt|postgis-receipt' -- ':!*.md'` 盤點全部非文件呼叫端：除 [postgis-receipt.mjs](postgis-receipt.mjs) 本體外，唯一既有呼叫端為 [postgis-receipt.test.mjs](postgis-receipt.test.mjs)，已同步更新並新增共用回歸 [diagnostic-component-revisions.test.mjs](diagnostic-component-revisions.test.mjs)，無任何接受缺元件 SHA 的舊相容入口殘留。

機器證據位於本工作樹 `.local/VOICE-E2E-CI-001-DEV-20/`（含基線重現、紅燈 `red-diagnostic-component-revisions.tap`、舊測試反例 `after-old-postgis-test.log`、呼叫端清單 `callers.log`、`1598913c03a8/` 與最終候選 SHA 前 12 碼分目錄複驗結果）。

```bash
ci=tests/e2e/voice-audio/ci
voice=tests/e2e/voice-audio
base=46feec28824cebae323a78db93ed8ac07428584b
# 基線首個正例重現（缺元件 SHA 仍通過）
timeout 30s node --test --test-reporter=tap --test-name-pattern="^the CI producer's single sanitized assertion matches both independent digests$" "$ci/postgis-receipt.test.mjs"
# 修正後執行舊版測試反例（首個正例失敗）
git show "$base:$ci/postgis-receipt.test.mjs" | (cd "$ci" && timeout 30s node --input-type=module)
# 修正後離線單測與回歸
timeout 30s node --test --test-reporter=tap "$ci/diagnostic-component-revisions.test.mjs"
timeout 30s node --test --test-reporter=tap "$ci/postgis-receipt.test.mjs"
timeout 120s node --test --test-reporter=tap "$ci"/*.test.mjs
timeout 90s node --test --test-reporter=tap "$voice"/{rtp/track-analysis,rtp/payload-validation,rtp/track-evidence,sip-ua-preflight/no-return-evidence,evidence/evidence}.test.mjs
timeout 60s python3 -B -m unittest -v tools/ci/test_voice_audio_pr_checks.py
timeout 15s node --check "$ci/media-receipt.mjs" "$ci/media-receipt.test.mjs" "$ci/media-payload-boundary.test.mjs" "$ci/postgis-receipt.mjs" "$ci/postgis-receipt.test.mjs" "$ci/diagnostic-component-revisions.test.mjs"
timeout 45s node_modules/.bin/eslint --max-warnings=0 "$ci/media-receipt.mjs" "$ci/media-receipt.test.mjs" "$ci/media-payload-boundary.test.mjs" "$ci/postgis-receipt.mjs" "$ci/postgis-receipt.test.mjs" "$ci/diagnostic-component-revisions.test.mjs"
timeout 30s node_modules/.bin/prettier --check "$ci/media-receipt.mjs" "$ci/media-receipt.test.mjs" "$ci/media-payload-boundary.test.mjs" "$ci/media-receipt.md" "$ci/postgis-receipt.mjs" "$ci/postgis-receipt.test.mjs" "$ci/postgis-receipt.md" "$ci/diagnostic-component-revisions.test.mjs"
timeout 30s node tools/ci/check-repo-classification.mjs
timeout 30s python3 tools/ci/check_spec_source_archive.py
timeout 15s python3 -B tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
timeout 15s git diff --check origin/dev...HEAD
```

| Finding／驗收項                                          | 原始碼依據與修改位置                                                                                                                    | 舊版重現 → 修正版結果                                                                                                                                                                                           | 命令、退出碼、執行版本與證據位置                                                                                                 | 未驗項與具體限制                                   |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `control` 與 `source` 缺少元件 SHA 仍通過 `D1_real_db`   | [postgis-receipt.mjs](postgis-receipt.mjs)：`ZERO_SHA`、`revisionKeys`、`sourceRevisionKeys`、`componentRevisions`、`pins`、`sourceRun` | 基線首個正例 1/1 通過（退出 0）；紅燈 `diagnostic-component-revisions.test.mjs` 0 過 5 敗（退出 1）；修正後執行舊 `postgis-receipt.test.mjs` 2 過 9 敗（退出 1，首例 `control.checkoutSha` 缺欄失敗）           | `baseline-postgis-first-positive.tap`、`red-diagnostic-component-revisions.tap`、`after-old-postgis-test.log`（Node `v22.23.2`） | 離線合成資料，未執行真實 PostGIS 或 GitHub API     |
| 區分控制端紀錄、來源、既有 artifact 與 `migrationSha256` | `verifyPostgisReceipt` 保留原 `expectedBytes`；`diagnostic-component-revisions.test.mjs`                                                | 同候選五項非零 SHA 通過並回傳五項 SHA；`migrationSha256`（64 hex 或截斷 40 hex）替代 `schemaSha` 拒絕；在既有 `voice-audio-d1.json` 塞入元件 SHA 即使重算摘要仍拒絕 `receipt_mismatch`                          | `1598913c03a8/`：`diagnostic-component-revisions` 5/5、`postgis-receipt` 11/11（均 0 敗/略過/取消，退出 0）                      | 既有 `ci.yml` 未產出元件 SHA，屬 COMPOSE 缺件      |
| 逐欄缺失、全零、異版、重複鍵、跨候選替換與獨立計分       | `verifyPostgisReceipt`、`postgis-receipt.test.mjs`、`diagnostic-component-revisions.test.mjs`                                           | 逐欄缺失、畸形、巢狀包裝、全零、單邊／雙邊異版、混合漂移、重複 JSON 鍵、跨候選替換、舊 attempt、尾端空白篡改、`receiptSha256`／schema 異動、`expired: true` 及非成功結論皆得 `realDbPassed: false`、`passed: 0` | `1598913c03a8/`：`ci/*.test.mjs` 235/235、相關 5 套 316/316、Python PR checks 4/4（均 0 敗/略過/取消/todo，退出 0）              | 不外推逐案覆蓋、音訊或 D2 信用                     |
| 移除舊缺欄入口、更新呼叫端與明列 COMPOSE 接線缺件        | [postgis-receipt.test.mjs](postgis-receipt.test.mjs)、本文 `控制端須保存的證據` 與 `COMPOSE 接線缺件`                                   | 全庫 `git grep` 確認無未更新呼叫端；無任何相容旁路或自動補值；已明列 `ci.yml` 與 `jobs.postgis` 缺件                                                                                                            | `callers.log` 與最終候選 SHA 分目錄語法、ESLint、Prettier、分類、歸檔、trailers 與 diff check 結果                               | 來源生產端補齊五項獨立量測前維持阻擋（`exit 1`）   |
| 同候選獨立審查、CI 與 `dev` 合併交回母卡                 | 僅異動本卡 8 個 `write_scopes` 檔案；最終候選 SHA 與草稿 PR 見 handoff                                                                  | 程式、測試與文件已完成                                                                                                                                                                                          | 最終候選 SHA 分目錄複驗與 handoff 之 `CANDIDATE_SHA`／PR head 核對                                                               | 待 Claude2 同版獨審、完整 CI、`dev` 合併與母卡驗收 |

母卡 `VOICE-E2E-CI-001` 接回位置：由 COMPOSE（`tests/e2e/voice-audio/compose/`）既有負責人在 `hosted-workflow.yml.example` 的 `jobs.postgis` 接線，保管五個獨立非零同版 SHA（`candidateSha`、`checkoutSha`、`workerSha`、`apiSha`、`schemaSha`）後呼叫 `verifyPostgisReceipt`。後四項的來源量測已由 #4614 補齊，見[控制端須保存的證據](#控制端須保存的證據)。本卡不修改母卡、COMPOSE 或 `.github/workflows/ci.yml`。
