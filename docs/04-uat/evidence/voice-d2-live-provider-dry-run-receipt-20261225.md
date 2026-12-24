# D2 工具在目前 dev 的單次乾跑收據（run 51665481309）

- 任務：`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211-DEV-3`
- 原卡與接回位置：`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211`（原卡及其候選未改動）
- 前一份收據：`docs/04-uat/evidence/voice-d2-live-provider-dry-run-receipt-20261224.md`，保留不改。本次補它第 7 節列出的項目。
- 執行環境：GitHub Actions `environment: dev`，GCP 專案 `drts-dev-devcc-20260825`、區域 `us-central1`。本開發 VM 只用來觸發、下載與離線核對。
- 時間一律為 UTC。

**結論：乾跑通過。** 工作流程的核對步驟輸出 `verdict: "dry_run_verified"`、`reasons: []`。候選與工具同為 `ab8fe92efaf1cfd5c52de2bea8a566f7d67518f4`。八案都是 `not_run`，原因 `dry_run`，沒有任何案例通過。

當時 dev API 執行的是另一版 `1e57a54869ea6a17f5418d46a9ce986a2087b65e`，因此本次**不是同版驗證**。run 結束後再查，期間沒有新的 `deploy-dev` run。

## 1. 觸發前核對

| 項目                                                      | 結果                                                                                         |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 候選 SHA                                                  | `ab8fe92efaf1cfd5c52de2bea8a566f7d67518f4`，觸發當下 `git fetch` 後的 `origin/dev`           |
| 包含 `f5ab5cf58818c5c30e8ec32b8e4919e2c7a573e0`           | 是，PR #4243，`git merge-base --is-ancestor` 退出碼 0                                        |
| 包含 `1dee64222ec22f4bd20dff490223db727e297e99`           | 是，PR #4426，退出碼 0                                                                       |
| 包含 `31eb75c8c51fddfe6682a3b5770beeacc2a108be`           | 是，PR #4457，退出碼 0                                                                       |
| 排隊或執行中的 `voice-d2-live-provider-probe.yml`         | 0 個                                                                                         |
| 排隊或執行中的 `deploy-dev.yml`                           | 0 個；最近一次為 `51560880604`，已於 `2026-12-24T11:14:53Z` 成功結束                         |
| 工作流程註冊狀態                                          | workflow `461472174`，`state: active`                                                        |
| 本機離線測試 `tests/d2/voice-customer-service/*.test.mjs` | Node.js 22.23.2，396 項通過、0 項失敗                                                        |
| 本機離線預檢 `cli.mjs preflight`                          | 退出碼 0，`planned_provider_sessions: 0`、`reserved_usd: 0.02385`，provider 與語音合成皆為 0 |

觸發指令：

```bash
gh workflow run voice-d2-live-provider-probe.yml --ref dev \
  -f candidate_sha=ab8fe92efaf1cfd5c52de2bea8a566f7d67518f4 \
  -f cases=VA-R01,VA-R03,VA-R05,VA-R06,VA-A01,VA-A02,VA-A04,VA-A05 \
  -f dry_run=true
```

## 2. 來源綁定

| 欄位                  | 值                                                                                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------- |
| Run                   | `51665481309`，第 1 次嘗試，`workflow_dispatch`，分支 `dev`，結論 `success`                                    |
| Run URL               | `https://github.com/ajoe734/drts-fleet-platform/actions/runs/51665481309`                                      |
| Run 建立／結束        | `2026-12-24T20:55:33Z`／`2026-12-24T20:58:34Z`（台北時間 12 月 25 日，檔名採此日期）                           |
| Job                   | `159704774535`，`Hosted D2 Live Provider Probe`，`success`                                                     |
| 成品                  | `17801151464`，`voice-d2-ab8fe92efaf1cfd5c52de2bea8a566f7d67518f4-51665481309`                                 |
| 成品到期              | `2026-12-31T20:58:26Z`                                                                                         |
| 候選 SHA              | `ab8fe92efaf1cfd5c52de2bea8a566f7d67518f4`                                                                     |
| 工具 SHA（`headSha`） | `ab8fe92efaf1cfd5c52de2bea8a566f7d67518f4`，與候選相同，所以第 1 節三項祖先核對同樣適用                        |
| Cloud Run Job／執行   | `voice-d2-probe-51665481309`／`voice-d2-probe-51665481309-k49br`                                               |
| Image digest          | `sha256:d8eaccea579392e5c980845d8f7cdda30617b6ceb5061da3aad9478f0e307a87`                                      |
| dev API 觀測版本      | `1e57a54869ea6a17f5418d46a9ce986a2087b65e`，`exact_match: false`，`api_candidate_sha_differs_dry_run_observed` |

輸入核對：步驟 4 與步驟 17 的日誌都顯示 `DRY_RUN: true` 與原八案。GitHub 在 job 結束前不提供日誌，執行中查詢回 404，所以這項核對是結束後才完成，執行當下只能依觸發指令判斷。

## 3. 各步驟實際結果

| 項目     | 步驟 | 時間                  | 實際結果                                                                                                                                                              |
| -------- | ---- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 部署     | 14   | `20:56:56`–`20:56:57` | 日誌：`Job [voice-d2-probe-51665481309] has successfully been deployed.`                                                                                              |
| 執行終態 | 14   | `20:56:58`–`20:58:25` | 啟動 `…-k49br` 後輪詢到終態，傳給後續步驟的 `D2_JOB_STATUS` 為 `succeeded`。此版工具遇到 `failed` 或逾時會以非零退出，本步驟為 `success`。                            |
| 讀回     | 15   | `20:58:25`–`20:58:26` | `ok: true`、`bundle_source: "verified_job_bundle"`、`verified_job_bundle: true`、`fallback_report: false`、`bundle_rejection_reason: null`、`timeline_rejections: []` |
| 上傳     | 16   | `20:58:26`            | 五個檔案上傳為成品 `17801151464`，5560 bytes                                                                                                                          |
| 乾跑核對 | 17   | `20:58:26`            | `dry_run_verified`，完整輸出見第 4 節                                                                                                                                 |
| 清理     | 19   | `20:58:26`–`20:58:29` | 日誌：`Deleted job [voice-d2-probe-51665481309].`。事後在本 VM 用 `gcloud run jobs describe` 唯讀查詢，回 `Cannot find job`；同區域清單也沒有此 Job。                 |

步驟 18 `Verify live Job bundle collection succeeded` 為 `skipped`，它只在 `dry_run=false` 時執行。其餘步驟皆為 `success`，沒有失敗步驟。

## 4. `verify-dry-run` 步驟輸出

步驟 17 `Verify dry-run Job execution, read-back bundle, and zero-session evidence` 在 `2026-12-24T20:58:26.776Z` 的輸出，只加上換行：

```json
{
  "ok": true,
  "verdict": "dry_run_verified",
  "reasons": [],
  "job_status": "succeeded",
  "verified_job_bundle": true,
  "zero_provider_sessions_verified": true,
  "not_vcs_integration_001_acceptance": true,
  "candidate_sha": "ab8fe92efaf1cfd5c52de2bea8a566f7d67518f4",
  "tool_sha": "ab8fe92efaf1cfd5c52de2bea8a566f7d67518f4",
  "job_execution": "voice-d2-probe-51665481309-k49br",
  "selected_cases": [
    "VA-R01",
    "VA-R03",
    "VA-R05",
    "VA-R06",
    "VA-A01",
    "VA-A02",
    "VA-A04",
    "VA-A05"
  ]
}
```

## 5. 成品內容

原始成品、job 日誌與離線核對輸出放在原專案根目錄的 `.local/evidence-retention/voice-d2-dry-run-20261224-dev3/run-51665481309/`，已由 `.gitignore` 排除，不進版本庫。

| 檔案                 | bytes | SHA-256                                                            |
| -------------------- | ----- | ------------------------------------------------------------------ |
| 成品 ZIP             | 5560  | `cf65c668633337a150f67254447a848e97cd2dce11fc0fd234e618c9b6bbafff` |
| `manifest.json`      | 2723  | `64fca5eb909a2907f83fb3e6c7ad47ca3d6d1bc57cde1f6f0a8770f66297677b` |
| `case-results.json`  | 1218  | `0e789c4a25a8eae9804a30c4299405d930963bbb8b0501acbea58b43aa6eb36e` |
| `cohort-report.json` | 10645 | `c5366b80f91f6dba613f40106cc629d5184e417701cdbf36762db5c1af83b3ff` |
| `timeline.json`      | 83    | `0bf2c97778086dbef0477a364c1847d7252b28e668508d2e616f5219c97c5aa8` |
| `caller-matrix.json` | 6191  | `cfa6e7677fb87f2b75eb97dcc73d0208562d550bc3e0ccc05909acdef65aa55a` |

ZIP 的雜湊與 GitHub 回報的 `digest` 相同，`unzip -t` 五個檔案都正常。

**未上傳的檔案**：`collect-result.json` 與 `job-sanitized-bundle.json` 不在工作流程的上傳清單內。兩者只能由步驟輸出佐證：前者由步驟 15 印出，後者由步驟 15 與步驟 17 的判定佐證。因此只靠下載的成品無法重跑完整的 `evaluateDryRunVerdict`。

在本 VM 用同一版工具程式離線核對五個檔案：

- `validateSameRunReportConsistency`：`ok: true`、`reasons: []`
- `validateAgainstCohortSchema`：`ok: true`、`errors: []`
- `scanObjectForDeniedPatterns`：五個檔案都沒有命中

## 6. 八案與零連線佐證

八案 `VA-R01`、`VA-R03`、`VA-R05`、`VA-R06`、`VA-A01`、`VA-A02`、`VA-A04`、`VA-A05` 全部是 `status: "not_run"`、`reason: "dry_run"`、`evidence_refs: []`。合計 `total: 8`、`pass: 0`、`fail: 0`、`not_run: 8`。這不是案例通過，也不是 `VCS-INTEGRATION-001` 驗收。

| 零連線欄位                                                | 值                                               |
| --------------------------------------------------------- | ------------------------------------------------ |
| `planned_provider_sessions`                               | 0                                                |
| `provider_sessions_usd`、`tts_synthesis_usd`              | 皆為 0                                           |
| `reserved_usd`                                            | 0.02385，全為 Cloud Run Job 運算的預留值，非帳單 |
| `synthetic_audio_or_text_count`、`real_human_audio_count` | 皆為 0                                           |
| `timeline.event_count`                                    | 0                                                |
| `worker_boot.spawned`、`executed_synthetic_calls`         | `false`、0                                       |

本次沒有涵蓋的範圍：

- 零連線由工具規則與同次讀回資料判定，沒有另外比對 provider 端的連線紀錄或帳單。
- 乾跑沒有啟動正式 worker，也沒有連上 ARI。它只做了缺設定時的負向檢查，結果符合預期：`/health` 正常、就緒檢查回 503 `voice_runtime_not_production_capable`。
- dev 資料庫實際套用的 migration 沒有查詢，欄位為 `hosted_schema_not_queried`。

## 7. 原卡 `gate_reason` 兩個條件的實證

原卡 `gate_reason` 記於 2026-12-13，當時工作流程與 main 上的檔案都回 404。以下只列現況證據，是否解除 `external_gate` 由 Supervisor 決定。

| 條件                  | 現況證據                                                                                                                                                                                                                                                                         |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 工作流程已註冊        | GitHub API 回報 workflow `461472174`、`state: active`。`origin/main` 的 `9a39214850edec8d63216aba708de79bab31feea` 含此檔，blob `bae641a43fc15bdfdb16b2519a8e5a3e6eb8a20e` 與本次工具 SHA 上的 blob 相同。`workflow_dispatch` 觸發成功。                                         |
| 既有 dev Job 授權可用 | 步驟 8 以既有 WIF 登入成功；步驟 10 的 `D2_MISSING_PERMISSIONS` 為空；步驟 13 推送映像、步驟 14 部署並執行 Job、步驟 15 讀取執行紀錄、步驟 19 刪除 Job 都成功。Job 內 `metadata_token_obtained: true`。過程沒有改 IAM。乾跑不呼叫 Vertex，所以 Vertex 的呼叫權限不在本次實證內。 |

## 8. 界線與接回

- 本次只觸發一次，輸入 `dry_run=true`，案例只有原八案，沒有加入 `VA-C07`、`VA-G08`、`VA-G11`。
- 沒有觸發部署，沒有改 IAM、工作流程、工具程式、原卡或其候選。
- 本文件不解除 `external_gate`，不登錄原卡驗收，也不代替 F4 或後續凍結版的八案真 provider 驗收。
- 合併後回報 `VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211`：合併 SHA、run、job、成品編號與結論。

## 9. 驗收對照

本卡只新增這份文件，沒有產品行為變更，因此「舊版重現 → 修正版結果」不適用。

| 驗收項                                          | 依據        | 結果                                           |
| ----------------------------------------------- | ----------- | ---------------------------------------------- |
| 只觸發一次且 `dry_run` 為 true，記錄編號        | 第 1、2 節  | 符合                                           |
| 候選與工具 SHA，工具含三個指定提交              | 第 1、2 節  | 符合                                           |
| 部署、終態、讀回、乾跑核對、清理的實際結果      | 第 3 節     | 符合                                           |
| 照實抄錄 `verify-dry-run` 輸出                  | 第 4 節     | 符合                                           |
| 只有 `dry_run_verified` 且無 `reasons` 才寫通過 | 第 4 節     | 符合，結論寫乾跑通過                           |
| 八案維持 `not_run`、原因 `dry_run`              | 第 6 節     | 符合                                           |
| 成品各檔 sha256 與未上傳檔案說明                | 第 5 節     | 符合                                           |
| 不含權杖、身分主體、電話、信箱                  | 全文掃描    | `scanTextForDeniedPatterns` 與補充樣式皆無命中 |
| `Claude2` 獨審與 CI 後合併                      | 本文件的 PR | 交審時尚待完成                                 |
