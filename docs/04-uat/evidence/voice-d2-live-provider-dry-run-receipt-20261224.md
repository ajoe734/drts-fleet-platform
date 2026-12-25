# D2 工具乾跑 50649942026 收據留存與事後離線核對紀錄

- 任務：`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211-DEV-2`
- 原卡與接回位置：`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211`（不改原卡或其候選，本交付不解除 `external_gate`，亦不代替八案的真 provider 驗收）
- 核對時間：`2026-12-24T09:31:53Z`（早於成品到期時間 `2026-12-27T16:28:05Z`）
- 執行環境：本開發 VM 唯讀 GitHub API 與本機 Node.js 22 離線驗證（未啟動產品伺服器、未觸發工作流、未呼叫付費 provider）
- 核對規則來源：`tools/voice-d2-live-provider/cli.mjs` 的 `evaluateDryRunVerdict`（基準 `origin/dev` commit `2df9ee85793865b8157d1572d203605eccfb10ba`）
- **核對結論：收據不足（`dry_run_failed`）**。成品 `17376295060` 已成功唯讀留存且未過期，五個已上傳 JSON 檔彼此一致、通過 schema 與隱私掃描，且 `manifest.iam_preflight` 具容器執行期預檢欄位；但因該次執行使用的工具版本 `39f53f0db3378717d999779f1ff15c1378b03be9` 早於導入乾跑核對步驟的 `f5ab5cf58818c5c30e8ec32b8e4919e2c7a573e0`（PR #4243），當時沒有乾跑核對步驟、步驟 14 未輸出 Job 終態、成品亦不包含 `collect-result.json` 與 `job-sanitized-bundle.json`。依 `evaluateDryRunVerdict` 事後離線核對，結果為 `dry_run_failed`，`verified_job_bundle` 與 `zero_provider_sessions_verified` 皆為 `false`（**正式判定上 provider 連線數為 0 未證實**）。

## 1. 來源綁定與版本關係

| 欄位                          | 值                                                                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Workflow                      | `.github/workflows/voice-d2-live-provider-probe.yml`（`event: workflow_dispatch`，`head_branch: dev`）           |
| Run ID / 結論                 | `50649942026` / `completed`、`success`                                                                           |
| Run URL                       | `https://github.com/ajoe734/drts-fleet-platform/actions/runs/50649942026`                                        |
| Run 建立 / 更新時間           | `2026-12-20T16:24:19Z` / `2026-12-20T16:28:26Z`                                                                  |
| Job ID / 名稱 / 結論          | `156288997435` / `Hosted D2 Live Provider Probe` / `completed`、`success`                                        |
| Job 起訖時間                  | `2026-12-20T16:25:22Z` / `2026-12-20T16:28:26Z`                                                                  |
| Artifact ID / 名稱            | `17376295060` / `voice-d2-06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d-50649942026`                                  |
| Artifact 建立 / 到期 / 已過期 | `2026-12-20T16:28:06Z` / `2026-12-27T16:28:05Z` / `false`                                                        |
| Artifact GitHub `digest`      | `sha256:cf530323dbe5a9f72d7d95eca6df9726d48747088ce3e8eacaeec4f8853d3bb9`（大小 `5461` bytes）                   |
| 候選 SHA（`candidate_sha`）   | `06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d`                                                                       |
| 執行時工具 SHA（`tool_sha`）  | `39f53f0db3378717d999779f1ff15c1378b03be9`（PR #4166，`secret_mounts` 修正）                                     |
| 目標 GCP 專案 / 區域          | `drts-dev-devcc-20260825` / `us-central1`                                                                        |
| Cloud Run Job / Execution     | `voice-d2-probe-50649942026` / `voice-d2-probe-50649942026-4dz85`                                                |
| Image digest                  | `sha256:fd18b56f3c4c229434c664a3490e638890526c4822014d0966da908e333587ec`（步驟 13 日誌與 `manifest.json` 一致） |
| 案例 `executed_at`            | `2026-12-20T16:27:57.680Z`                                                                                       |

### 工具版本先後關係

- `git merge-base --is-ancestor 39f53f0db3378717d999779f1ff15c1378b03be9 f5ab5cf58818c5c30e8ec32b8e4919e2c7a573e0` 退出碼 `0`：證明本次執行所用工具 SHA `39f53f0db3378717d999779f1ff15c1378b03be9` 早於導入 `verify-dry-run`／`evaluateDryRunVerdict` 與 `collect-result.json` 的 `f5ab5cf58818c5c30e8ec32b8e4919e2c7a573e0`（PR #4243，合併日期 `2026-12-21T13:56:25+08:00`）。
- `git merge-base --is-ancestor f5ab5cf58818c5c30e8ec32b8e4919e2c7a573e0 origin/dev` 退出碼 `0`：現行 `origin/dev`（`2df9ee85793865b8157d1572d203605eccfb10ba`）已包含 PR #4243 與後續修正 PR #4426（`1dee64222ec22f4bd20dff490223db727e297e99`）。
- 由於 Job `156288997435` 執行時沒有乾跑核對步驟，**本文件第 4 節的 `evaluateDryRunVerdict` 結果屬於事後離線核對**。

## 2. 受控留存與檔案 SHA-256

- 受控留存目錄：`.local/evidence-retention/run-50649942026-artifact-17376295060/`（相對於原專案根目錄 `/home/lupin/workspace/drts-fleet-platform`，已由 `.gitignore:78:.local/` 排除，未提交至 Git）。
- 下載方式：唯讀呼叫 `gh api repos/ajoe734/drts-fleet-platform/actions/artifacts/17376295060/zip`；ZIP 視為不受信任資料，僅檢測與解壓，未執行其中任何內容。
- 磁碟空間檢查：下載前 `df -BM /` 顯示可用 `20000M`（`20G`），本批成品合計僅約 26 KB。

| 檔案（相對受控目錄）                                                | 大小（bytes） | SHA-256                                                            |
| ------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------ |
| `voice-d2-06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d-50649942026.zip` | `5461`        | `cf530323dbe5a9f72d7d95eca6df9726d48747088ce3e8eacaeec4f8853d3bb9` |
| `extracted/manifest.json`                                           | `2414`        | `0df724d2a0ac6cedea8210bdf2e64858aaebccb5f08d0b4c0429dee9d90475d2` |
| `extracted/case-results.json`                                       | `1218`        | `15c6f2f1fa9d37bf67f63a0aa88a60c938a2b5a0dbb2943156328cd035780ee2` |
| `extracted/cohort-report.json`                                      | `10645`       | `951853688165aed39e1c53b14ea62e1eb3d9648394315068e65c76a373fe3db3` |
| `extracted/timeline.json`                                           | `83`          | `0bf2c97778086dbef0477a364c1847d7252b28e668508d2e616f5219c97c5aa8` |
| `extracted/caller-matrix.json`                                      | `6191`        | `48ddf618024c332f072953571ea928f4a12a82098c373a48ce842755ce384105` |

- `SHA256SUMS` 同步留存於受控目錄內。
- 完整性驗證命令與結果：
  - `unzip -t "$Z"` → 退出碼 `0`（5 個成員全部 `OK`，解壓總計 `20551` bytes，無額外檔案）。
  - `sha256sum "$Z"` → 退出碼 `0`，與 GitHub API `digest` 完全一致。
  - `git -C /home/lupin/workspace/drts-fleet-platform check-ignore -v "$Z"` → 退出碼 `0`（命中 `.gitignore:78:.local/`）。

## 3. Job 156288997435 四個步驟與乾跑核對步驟的實際結論與依據

以下依據來自唯讀查詢 `gh api repos/ajoe734/drts-fleet-platform/actions/jobs/156288997435` 與對應日誌（已剔除主控台數字專案參數、runner 憑證暫存檔路徑與任何遮罩欄位）。前置步驟補充：Step 7 離線預檢（`2026-12-20T16:25:38Z`，`success`）輸出 `planned_provider_sessions: 0`、`reserved_usd: 0.02385`、`va_a01_ok/va_a02_ok/va_a05_ok: true`、`tool_count: 19`、`candidate_migration_count: 149`；Step 10 IAM 與服務預檢（`2026-12-20T16:25:57Z`–`16:26:02Z`，`success`）傳入 Step 15 的 `D2_MISSING_PERMISSIONS` 為空；Step 13 映像建置與推送（`2026-12-20T16:26:15Z`–`16:26:21Z`，`success`）推送 `sha256:fd18b56f3c4c229434c664a3490e638890526c4822014d0966da908e333587ec`。

| 步驟角色                | Job Step 編號與名稱                                                                                | 起訖時間（UTC）                          | GitHub 結論 | 實際依據（日誌／成品摘要）                                                                                                                                                                                                                                                                                                                                                   | 證實範圍與限制                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. Job 部署**         | Step 14 `Deploy and execute ephemeral Cloud Run Job`（前半段）                                     | `16:26:21Z` 起；部署完成於 `16:26:24Z`   | `success`   | 日誌明示 `Deploying container to Cloud Run job [voice-d2-probe-50649942026] in project [drts-dev-devcc-20260825] region [us-central1]` → `Creating job... Done.` → `Job [voice-d2-probe-50649942026] has successfully been deployed.`                                                                                                                                        | **已證實**暫時性 Cloud Run Job 以目標映像 digest 部署成功。                                                                                                                                                                                                                                                                                                                                                                                     |
| **2. Job 執行**         | Step 14 `Deploy and execute ephemeral Cloud Run Job`（後半段）                                     | 啟動於 `16:26:25Z`；步驟結束 `16:28:04Z` | `success`   | 日誌明示 `Execution [voice-d2-probe-50649942026-4dz85] is being started asynchronously.`。之後輪詢約 99 秒即結束，但**日誌未印出終態 `succeeded` 或 `failed`**。`manifest.json` 含 `executed_at: 2026-12-20T16:27:57.680Z` 與非阻塞的 `iam_preflight`。                                                                                                                      | **已證實**已建立並啟動 execution `voice-d2-probe-50649942026-4dz85`。**限制（未完全證實）**：工具 SHA `39f53f0db` 的 Step 14 腳本在 `state == "succeeded"` 與 `state == "failed"` 皆執行 `exit 0`，且未將 `D2_JOB_STATUS` 傳入 Step 15，因此單靠 Step 14 日誌無法區分 Job 終態是否為 `succeeded`。                                                                                                                                              |
| **3. 讀回／收集與上傳** | Step 15 `Collect sanitized Job bundle (...)` ＋ Step 16 `Upload verified D2 artifact bundle (...)` | `16:28:04Z`–`16:28:06Z`                  | `success`   | Step 15 傳入 `D2_JOB_EXECUTION: voice-d2-probe-50649942026-4dz85`、`D2_MISSING_PERMISSIONS:`（空）、`D2_BLOCKER_REASON: dry_run`；stdout 僅輸出 `{"ok":true,"schema_check":{"ok":true,"errors":[]},"timeline_rejections":[],"files":{...}}`（無 `bundle_source`／`verified_job_bundle`／`fallback_report`）。Step 16 上傳 5 個 JSON 檔為成品 `17376295060`（`5461` bytes）。 | **部分佐證、正式讀回判定未證實**：`manifest.iam_preflight` 無 `blocked: true` 且含 `metadata_server_reachable`、`metadata_token_obtained`、`api_health_reachable`、`api_sha_match` 與 `negative_config_subprocess_check`，符合容器執行期輸出特徵而非 fallback 報告（fallback 固定寫 `blocked: true`）；但因無 `collect-result.json` 也無 `job-sanitized-bundle.json`，無法滿足 `evaluateDryRunVerdict` 對「同次已驗證 Job bundle 讀回」的要求。 |
| **4. 清理**             | Step 17 `Cancel active execution and delete ephemeral Cloud Run Job`                               | `16:28:06Z`–`16:28:19Z`                  | `success`   | 腳本執行 `gcloud run jobs executions cancel`（輸出被重導為 `>/dev/null 2>&1 \|\| true`）與 `gcloud run jobs delete`；日誌明示 `Deleting [voice-d2-probe-50649942026]...` → `done.` → `Deleted job [voice-d2-probe-50649942026].`。                                                                                                                                           | **已證實**暫時性 Cloud Run Job `voice-d2-probe-50649942026` 已刪除。`executions cancel` 因輸出被抑制，未留存取消結果（且若 execution 已結束屬預期 no-op）。                                                                                                                                                                                                                                                                                     |
| **乾跑核對步驟**        | （Step 不存在於 `39f53f0db`）                                                                      | 不適用                                   | 不存在      | Job `156288997435` 無 `Verify dry-run Job execution, read-back bundle, and zero-session evidence` 步驟。                                                                                                                                                                                                                                                                     | 該步驟由較晚的 `f5ab5cf58818c5c30e8ec32b8e4919e2c7a573e0`（PR #4243）加入；本文件改以第 4 節進行**事後離線核對**。                                                                                                                                                                                                                                                                                                                              |

## 4. 事後離線核對（依 `tools/voice-d2-live-provider/cli.mjs` `evaluateDryRunVerdict`）

因工具版本早於 PR #4243，本節在本地以 `origin/dev`（`2df9ee85793865b8157d1572d203605eccfb10ba`）的 `tools/voice-d2-live-provider/cli.mjs`，配合由 `git archive 06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d` 暫時解出的候選原始碼（核對完已立即刪除暫存目錄），對 `.local/evidence-retention/run-50649942026-artifact-17376295060/extracted` 執行事後離線核對。

### 4.1 `evaluateDryRunVerdict` 實跑結果

| 核對情境                                                                                     | `ok`    | `verdict`        | `reasons`                                                                           | `verified_job_bundle` | `zero_provider_sessions_verified` | `not_vcs_integration_001_acceptance` |
| -------------------------------------------------------------------------------------------- | ------- | ---------------- | ----------------------------------------------------------------------------------- | --------------------- | --------------------------------- | ------------------------------------ |
| **嚴格版（依實際可證欄位）**：`jobStatus: ""`、`collectResultPath: null`、`bundlePath: null` | `false` | `dry_run_failed` | `["job_not_succeeded", "collect_result_missing_or_invalid", "bundle_file_missing"]` | `false`               | `false`                           | `false`（註）                        |
| **診斷版（假設 `jobStatus: "succeeded"`）**：其餘缺檔條件不變                                | `false` | `dry_run_failed` | `["collect_result_missing_or_invalid", "bundle_file_missing"]`                      | `false`               | `false`                           | `false`（註）                        |

> 註：`manifest.json` 檔案本身明確記錄 `"not_vcs_integration_001_acceptance": true`、`"not_f14_human_audio_evidence": true`、`"not_real_pstn_evidence": true`；`evaluateDryRunVerdict` 回傳 `not_vcs_integration_001_acceptance: false` 是因為 `cli.mjs` 僅在成功讀入 `bundlePath`（`job-sanitized-bundle.json`）時才更新該旗標，缺檔時保持預設 `false`。

### 4.2 已上傳 5 檔的獨立檢查結果

| 檢查函式／項目                                      | 結果       | 摘要                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `resolveCandidateToolIdentity(candidateRoot)`       | `ok: true` | `tool_contract_version: "2026-12-07.v1"`，`tool_registry_sha256: "f1d05e304f32ce623dbf0096457f9ef4364e88f1a091544718f30f97f7521c75"`（與 `manifest.json`、`cohort-report.json`、`caller-matrix.json` 一致）                                                                                                                                                     |
| `validateSameRunReportConsistency(...)`             | `ok: true` | `reasons: []`（候選 SHA、`run_id`、`report_id`、`executed_at`、`profile_identity`、`caller_matrix.va_a02`、8 案摘要與 `cohort_report` 完全一致）                                                                                                                                                                                                                |
| `validateAgainstCohortSchema(cohortReport, schema)` | `ok: true` | `errors: []`                                                                                                                                                                                                                                                                                                                                                    |
| `scanObjectForDeniedPatterns(...)`（逐檔掃描 5 檔） | 全部 `ok`  | `manifest.json`、`case-results.json`、`cohort-report.json`、`timeline.json`、`caller-matrix.json` 的 `violations` 皆為 `[]`                                                                                                                                                                                                                                     |
| `evaluateDryRunVerdict` 之 `artifactDir` 欄位比對   | 無錯誤碼   | 未觸發任何 `artifact_*` 錯誤（`artifact_manifest_mismatch` 等皆未發生）                                                                                                                                                                                                                                                                                         |
| `manifest.iam_preflight` 執行期預檢結構             | 具備欄位   | `api_health_reachable: true`、`api_sha_match.exact_match: true`（觀測 SHA `06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d`）、`metadata_server_reachable: true`、`metadata_token_obtained: true`、`negative_config_subprocess_check: { ok: true, health_ok: true, ready_status_code: 503, ready_reason: "voice_runtime_not_production_capable" }`；無 `blocked: true` |
| `caller-matrix.json` 靜態結構檢查                   | 僅靜態     | `va_a01.ok: true`、`va_a02.ok: true`（19 工具）、`va_a05.ok: true`、`migrations.candidate_migration_count: 149`（`latest_version: "V0151"`、`applied_check_status: "hosted_schema_not_queried"`），且各區皆標 `static_only_not_d2_pass: true`                                                                                                                   |

### 4.3 Provider 連線數為 0 之佐證評估：**未證實**

依本任務驗收準則與 `evaluateDryRunVerdict` 規則，必須區分「已上傳 5 檔宣稱的數值」與「正式核對通過的證據」：

- **已上傳成品與步驟輸出確實記錄為 0 的項目**：
  - Step 7 離線預檢日誌與 `manifest.json` `budget_reservation`：`dry_run: true`、`planned_provider_sessions: 0`、`breakdown_usd.provider_sessions_usd: 0`、`breakdown_usd.tts_synthesis_usd: 0`（僅估列 `cloud_run_job_compute_usd: 0.02385`）。
  - `cohort-report.json`：`denominator_integrity.synthetic_audio_or_text_count: 0`、`real_human_audio_count: 0`、`unexecuted_or_blocked_tasks_count: 8`、`metrics.ai_task_completion_rate: { numerator: 0, denominator: 8, rate: null }`。
  - `timeline.json`：`synthetic: true`、`event_count: 0`、`rejected_count: 0`、`events: []`。
  - `case-results.json`：8 案皆為 `status: "not_run"`、`reason: "dry_run"`、`evidence_refs: []`。
- **仍屬未證實的原因**：
  - 依 `cli.mjs` 的 `evaluateDryRunVerdict`，`zero_provider_sessions_verified` 必須同時滿足 `verifiedJobBundle`（需要 `collect-result.json` 確認 `verified_job_bundle: true` 且 `fallback_report: false`、需要 `job-sanitized-bundle.json` 通過完整驗證並與 5 檔深度一致、`jobStatus === "succeeded"`）與全部零連線欄位；本次缺少 `collect-result.json`、`job-sanitized-bundle.json` 與 Step 14 終態輸出，故 `evaluateDryRunVerdict` 輸出 `zero_provider_sessions_verified: false`。
  - 此外，Step 15 僅查詢單筆 `sanitized_bundle` 結構化日誌，無獨立之 provider 端連線計數或帳單明細可供事後交叉驗證。因此本收據結論寫明：**provider 連線數為 0 僅有規劃／成品自述欄位支持，正式乾跑核對結論為「未證實」**。

### 4.4 八案逐案結果（維持 `not_run` / `dry_run`，不得寫成通過）

`case-results.json` 摘要：`total: 8`、`pass: 0`、`fail: 0`、`not_run: 8`、`dry_run: true`、`synthetic: true`。

| 案例 ID  | `status`  | `reason`  | `evidence_refs` |
| -------- | --------- | --------- | --------------- |
| `VA-R01` | `not_run` | `dry_run` | `[]`            |
| `VA-R03` | `not_run` | `dry_run` | `[]`            |
| `VA-R05` | `not_run` | `dry_run` | `[]`            |
| `VA-R06` | `not_run` | `dry_run` | `[]`            |
| `VA-A01` | `not_run` | `dry_run` | `[]`            |
| `VA-A02` | `not_run` | `dry_run` | `[]`            |
| `VA-A04` | `not_run` | `dry_run` | `[]`            |
| `VA-A05` | `not_run` | `dry_run` | `[]`            |

**聲明**：以上八案皆為 `not_run`（原因 `dry_run`），零案通過，不得寫成通過，亦不代表 `VCS-INTEGRATION-001` 驗收或 F14 真人語音／PSTN 證據。

## 5. 成品未包含的檔案與因此無法核對的項目

當時 `.github/workflows/voice-d2-live-provider-probe.yml` 的 `actions/upload-artifact@v4` 上傳清單只列 5 個檔案（`manifest.json`、`case-results.json`、`cohort-report.json`、`timeline.json`、`caller-matrix.json`），且當時工具版本尚未產生 `collect-result.json`。因此以下項目**未包含於成品 `17376295060`，屬無法核對／未證實**：

| 缺少的檔案／步驟輸出                                            | 無法核對的項目（對應 `cli.mjs` `evaluateDryRunVerdict` 檢查）                                                                                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `collect-result.json`（當時 `39f53f0db` 版尚未產出亦未上傳）    | 無法執行 `validateCollectResultObject`；無法確認 `ok === true`、`verified_job_bundle === true`、`fallback_report === false`、`bundle_source === "verified_job_bundle"`、`bundle_rejection_reason === null` 與 `timeline_rejections.length === 0`。                                                                                                                                             |
| `job-sanitized-bundle.json`（不在上傳清單內）                   | 無法核對 `d2_harness_channel === "sanitized_bundle"`、`bundle.ok === true`、`bundle.privacy_blocked !== true`；無法對原始 bundle 執行 `matchesPreparedRun`、`scanObjectForDeniedPatterns`、schema 與一致度檢查；無法與 5 個已上傳檔進行 `artifact_bundle_mismatch` 深度比對；無法透過 `evaluateDryRunVerdict` 確認 `not_vcs_integration_001_acceptance` 與 `zero_provider_sessions_verified`。 |
| Step 14 終態 `status` 輸出（當時未印出且 `failed` 亦 `exit 0`） | 無法單憑 Job `156288997435` 日誌排除 `status === "failed"`（對應 `job_not_succeeded`）。                                                                                                                                                                                                                                                                                                       |
| `verify-dry-run` 步驟輸出（當時尚無此步驟）                     | 無執行當時的 `verdict: "dry_run_verified"` 機讀輸出。                                                                                                                                                                                                                                                                                                                                          |
| 實際執行期資料庫 schema 查詢結果                                | `manifest.schema_check.applied_check_status` 與 `caller-matrix.json` 皆為 `"hosted_schema_not_queried"`，僅能核對候選靜態 migration 數量，無法核對 dev DB 已套用狀態。                                                                                                                                                                                                                         |

## 6. 對照執行紀錄（不得混用）

以下四次執行皆已唯讀讀取 GitHub Actions 資訊與其成品 `manifest.json`／`case-results.json`／`cohort-report.json`／`timeline.json`（未複製進 `.local/`）。四次皆**不得**與 `50649942026` 乾跑收據混用，亦不得計入通過或驗收。

| Run ID        | Job ID         | Artifact ID   | Tool SHA                                   | `dry_run` | Job Execution                      | 摘要與不得混用原因                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------- | -------------- | ------------- | ------------------------------------------ | --------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `50642240561` | `156264819500` | `17371849351` | `5dc60feff7d3b0c087433b3a985906cf35c091de` | `true`    | `not_executed`                     | **不算乾跑通過**。`manifest.iam_preflight` 記錄 `blocked: true`、`blocker_reason: "missing_iam"`、`missing_permissions: []`，8 案皆 `not_run:missing_iam`。實際 Step 14 日誌顯示 `gcloud run jobs deploy` 失敗於 `--set-secrets` 參數語法（`Bad syntax for dict arg: [VOICE_MEDIA_INTERNAL_KEY]`），但 PR #4166 之前的腳本將任一部署失敗一律寫成 `blocker_reason=missing_iam` 並 `exit 0`（使 Run 表面為 `success`）。 |
| `50650451487` | `156290601301` | `17376670060` | `39f53f0db3378717d999779f1ff15c1378b03be9` | `false`   | `voice-d2-probe-50650451487-bgmxm` | **非乾跑（`planned_provider_sessions: 8`），不得混用**。8 案皆 `not_run`（`pass: 0, fail: 0, not_run: 8`；1 案 `provider_protocol_has_no_arguments_delta`、7 案 `no_hosted_evidence`）；`synthetic_audio_or_text_count: 0`、`timeline_event_count: 0`。                                                                                                                                                                |
| `50703973620` | `156459085617` | `17397118961` | `f9595c652b596f07038f9b508ab29362677fe6e9` | `false`   | `voice-d2-probe-50703973620-r6zbw` | **非乾跑（`planned_provider_sessions: 8`），不得混用**。8 案皆 `not_run`（`pass: 0, fail: 0, not_run: 8`；1 案 `provider_protocol_has_no_arguments_delta`、7 案 `no_hosted_evidence`）；`synthetic_audio_or_text_count: 0`、`timeline_event_count: 0`。                                                                                                                                                                |
| `50736618075` | `156562208704` | `17409744682` | `a758ea0a8e25ec6eb242c00e9aea3ee649ab276e` | `false`   | `voice-d2-probe-50736618075-crnn6` | **非乾跑（`planned_provider_sessions: 8`），不得混用**。雖 `worker_boot` 顯示 `worker_ready: true`、`ari_ws_connected: true`、`synthetic_audio_or_text_count: 7`、`timeline_event_count: 15`，但 8 案仍全為 `not_run`（`pass: 0, fail: 0, not_run: 8`；1 案 `provider_protocol_has_no_arguments_delta`、7 案 `no_hosted_evidence`）。                                                                                  |

註：四次對照執行的候選 SHA 皆為 `06dfb32bc7bb8697c1198f05a2c0b4bf26706f8d`，且執行時間皆早於 PR #4243（`f5ab5cf58818c5c30e8ec32b8e4919e2c7a573e0`）合併。

## 7. 收據不足結論與下一次乾跑要補的項目

結論：**既有 `50649942026` 不足以滿足現行 `evaluateDryRunVerdict` 的 `dry_run_verified` 標準**。下一次在已包含 PR #4243（`f5ab5cf58818c5c30e8ec32b8e4919e2c7a573e0`）與後續修正（如 PR #4426 `1dee64222ec22f4bd20dff490223db727e297e99`）的 `dev` 上，經授權手動觸發乾跑時，至少須補齊：

1. **工具版本確認**：`TOOL_SHA` 必須包含 `f5ab5cf58818c5c30e8ec32b8e4919e2c7a573e0`（含 PR #4243 之後修正）。
2. **Job 終態明確輸出**：Step 14 須明確寫出 `status=succeeded`（而非舊版對 `failed` 亦 `exit 0`），並傳遞 `D2_JOB_STATUS=succeeded` 給收集與核對步驟。
3. **執行當時的 `verify-dry-run` 步驟機讀結論**：必須出現 `Verify dry-run Job execution, read-back bundle, and zero-session evidence` 步驟，輸出 `ok: true`、`verdict: "dry_run_verified"`、`verified_job_bundle: true`、`zero_provider_sessions_verified: true`、`not_vcs_integration_001_acceptance: true`、`reasons: []`。
4. **讀回驗證結果（`collect-result.json`）證據**：必須確認 `bundle_source === "verified_job_bundle"`、`verified_job_bundle === true`、`fallback_report === false`、`bundle_rejection_reason === null` 與 `timeline_rejections: []`。
5. **供事後離線重驗之成品完整性（註：本卡不修改工具程式／工作流）**：目前工作流上傳清單仍未含 `collect-result.json` 與 `job-sanitized-bundle.json`；若後續需讓第三者僅靠下載成品即可重跑 `evaluateDryRunVerdict`，應由另行授權的開發任務評估一併上傳經去識別化與隱私掃描的 `collect-result.json`／驗證收據。
6. **清理與零連線佐證留存**：確認 `gcloud run jobs delete` 成功輸出，並記錄 `planned_provider_sessions: 0`、`synthetic_audio_or_text_count: 0`、`timeline.event_count: 0` 及八案維持 `not_run`（`dry_run`）。

## 8. 界線、隱私與交接核對表（依 `AI_COLLABORATION_GUIDE.md` §0.7）

- **界線遵守**：未觸發任何 GitHub workflow、未呼叫付費 provider、未變更 IAM、未修改 `tools/voice-d2-live-provider/**`、`.github/workflows/**`、`VCS-INTEGRATION-001` 或原卡 `VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211`。
- **隱私檢查**：本文件不含任何權杖、API key、完整身分主體（SA email／WIF provider path）、數字專案編號 URL、電話號碼、email 或個資；將以 `scanObjectForDeniedPatterns` 及正則檢查覆核（結果見下表與 PR 紀錄）。

| Finding／驗收項                                                                              | 原始碼依據與修改位置                                                               | 舊版重現 → 修正版結果                                 | 命令、退出碼、執行版本與證據位置                                                                                                 | 未驗項與具體限制                                                      |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| 綁定 run `50649942026`、job `156288997435`、成品 `17376295060`、候選／工具 SHA 與每檔 sha256 | 本文件第 1–2 節；`.local/evidence-retention/run-50649942026-artifact-17376295060/` | 不適用（純證據留存文件）                              | `gh api ...artifacts/17376295060/zip`、`unzip -t`（0）、`sha256sum`（0）、`git check-ignore -v`（0）；工具基準 `2df9ee857938...` | 無（原始 ZIP 僅存 `.local/`，不入 Git）                               |
| 分別列出 Job 部署、執行、讀回與清理四步驟的實際結論與依據                                    | 本文件第 3 節；Job `156288997435` 日誌（Steps 14、15、16、17）                     | 不適用（純證據核對文件）                              | `gh api ...actions/jobs/156288997435` 與 `/logs`（0），確認 Step 14/15/16/17 時間與輸出                                          | 工具 `39f53f0db` 無 `verify-dry-run` 步驟且 Step 14 未印終態          |
| provider 連線數為 0 須有成品或步驟輸出佐證，否則寫未證實                                     | 本文件第 4.3 節；`tools/voice-d2-live-provider/cli.mjs` `evaluateDryRunVerdict`    | 舊執行無正式 `verify-dry-run` → 事後離線判 **未證實** | `node` 呼叫 `evaluateDryRunVerdict`（0）：`zero_provider_sessions_verified: false`、`verdict: "dry_run_failed"`                  | 缺 `collect-result.json`、`job-sanitized-bundle.json` 與 Step 14 終態 |
| 八案維持 `dry_run` 或 `not_run` 且不得寫成通過                                               | 本文件第 4.4 節；`extracted/case-results.json`                                     | 不適用（如實記錄）                                    | `case-results.json` 核對：`total: 8, pass: 0, fail: 0, not_run: 8`，每案皆 `reason: "dry_run"`                                   | 不代表 `VCS-INTEGRATION-001` 或 F14／PSTN 驗收                        |
| 明列成品未包含的檔案與因此無法核對的項目                                                     | 本文件第 5 節；`unzip -l` 與 `cli.mjs` `evaluateDryRunVerdict`                     | 不適用（如實記錄）                                    | `unzip -l` 僅 5 檔；明列缺 `collect-result.json`、`job-sanitized-bundle.json` 及對應無法執行的檢查                               | 另列第 7 節下一次乾跑應補齊事項                                       |
| 文件不含權杖、完整身分主體或個資                                                             | 本文件全文                                                                         | 不適用（交接前本地掃描）                              | `scanObjectForDeniedPatterns`（0）與敏感正則掃描（無命中）                                                                       | 交付前執行並於 PR 說明附上實際結果                                    |
| 同一提交完成 Claude2 獨審與 CI 後合併 `dev`                                                  | 本文件與 PR（草稿建立後由 handoff 觸發正式審查與 CI）                              | 不適用                                                | `CANDIDATE_SHA` 與 `CANDIDATE_BRANCH` 鎖定後 handoff `Claude2`                                                                   | 待 `Claude2` 獨審、CI 全綠與合併 `dev`                                |

## 9. 接回原卡（`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211`）

- 待本 PR 經 `Claude2` 獨立審查、同版 CI 全綠並合併 `dev` 後，由後續流程把合併後的完整 commit SHA、本收據路徑（`docs/04-uat/evidence/voice-d2-live-provider-dry-run-receipt-20261224.md`）、受控留存 URI（`.local/evidence-retention/run-50649942026-artifact-17376295060/`）與「`50649942026` 事後離線核對為收據不足（`dry_run_failed`），需在含 `f5ab5cf58818c5c30e8ec32b8e4919e2c7a573e0` 的 `dev` 重跑乾跑」結論回報 `VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211`，供 `Claude2` 核對該卡驗收。
- **再次聲明**：本交付僅留存並核對歷史乾跑收據，**不代替八案的真 provider 驗收**，也**不解除 `external_gate`**。
