# 隔離 PostGIS 收據核對

`VOICE-E2E-CI-001-DEV-5` 從 `origin/dev` 的 `fe8e9f40bceff6eb43bb2479b3b9ada83c45a195` 開發。合併後交回 `VOICE-E2E-CI-001` 和 `VOICE-E2E-COMPOSE-001`，接到 [hosted 範例的 postgis 步驟](hosted-workflow.yml.example)。本卡只提供[離線核對函式](postgis-receipt.mjs)。正式 workflow 接線由 COMPOSE 負責，實際 hosted 驗收留在原卡。

## 控制端須保存的證據

[ci.yml 的 voice-audio-d1](../../../../.github/workflows/ci.yml) 以 PR head checkout，執行 [fixture.hosted.test.ts](../api-db/fixture.hosted.test.ts)。工作流程核對 Vitest 只跑一個指定 suite、只有一個通過的 assertion、沒有失敗、略過或待辦，且只有一行合格的原始收據。它驗完隔離、清理、預約、派遣與轉接欄位才上傳 `voice-audio-d1.json`，保留七天。

COMPOSE 在 [preflightHostedPlan](hosted-plan.mjs) 之後獨立核對來源，與 [verifyOfflineReceipt](offline-receipt.mjs) 的離線分數分開。採集端需保存兩份資料，使用普通資料物件，所有 ID 和 attempt 均為無前導零的正十進位字串。

1. **control** 來自控制端鎖定的候選及來源 CI 紀錄。在選檔前先固定來源 repo、PR、完整 head SHA、來源 workflow run ID 與 attempt。以該次工作的可信上傳紀錄固定 artifact ID。首次受控採集時，核實該上傳的來源和封存檔完整性，保存唯一成員的原始位元組摘要、收據摘要及 schema，存放在候選及後續下載端無法改寫的位置。不可從待驗下載重建這些值。
2. **source** 來自同一 repo、PR 與來源 attempt 的獨立查核。取得該次事件的 PR head、來源作業實測的 `git rev-parse HEAD`、workflow 路徑、run 與 job 結論。將 `Voice audio D1 (isolated PostGIS)` 對回已核實的 job key `voice-audio-d1`。保留該 key 的所有作業、該次 D1 的所有上傳及每個封存成員，連失敗與重複項一起傳入。避免以檔名字典覆寫重名項，或先挑成功項。來源 run 及 job 都須結束且成功。

來源與消費端可能是兩個 workflow。不要用消費端的 `GITHUB_RUN_ID`、`GITHUB_RUN_ATTEMPT`、PR merge ref 或最新一次成功紀錄補值。來源重跑時另行固定 attempt 和上傳身分，重新取得全部證據，舊 attempt 的成功 job 不可沿用。

## COMPOSE 呼叫

以下變數由控制端提供。函式同步核對，沒有下載、解壓、執行 job 或資料庫操作。

```js
import { verifyPostgisReceipt } from "./ci/postgis-receipt.mjs";

const result = verifyPostgisReceipt(
  {
    candidateSha: lockedHead,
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
