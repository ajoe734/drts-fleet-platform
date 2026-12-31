# D2 語音真實供應端探測收據與八案判讀（run 52924353361）

- **任務**：`VCS-INTEGRATION-001-DEV-13`（完成清單 **F20** 收據判讀）
- **原卡與接回位置**：`VCS-INTEGRATION-001`（保留原交付與外部驗收；本卡不改原卡、不改其候選、不自行登錄原卡驗收。合併後交回 `VCS-INTEGRATION-001`，由 `Claude` 核對、`Claude2` 獨審）
- **分支與基準**：分支 `gemini/vcs-integration-001-dev-13`，建自最新 `origin/dev` SHA `e0150d03340ffff43dc20fac0efa37d8f11247a2`
- **執行環境（被讀回之探測）**：GitHub Actions `environment: dev`、GCP 專案 `drts-dev-devcc-20260825`、區域 `us-central1`（本開發 VM 僅唯讀查詢 GitHub API、受控留存成品與離線核對，未觸發或重跑任何工作流程）
- **時間基準**：一律為 UTC

## 既有人員讀回核對摘要

- `origin/dev` 的 `docs/` 下**尚無** run `52924353361` 的收據文件。
- 主工作區 `.local/voice-full-scenarios-e20261226/shared-dev-verification-20261231/report.md`（大小 `9396` bytes，SHA-256 `a76b1f71d1a7a88bde02f1b2a109418f34eeed341a947729200d4b7b6e87067a`）第 4 節與同目錄 `d2-probe-52924353361/` 已有該次探測的摘要與 5 份解壓 JSON 檔（與本次重新下載之成品 `18313545700` 逐位元組完全一致）。
- 既有 `.local/.../report.md` 仍缺：`run_attempt`、成品編號與 ZIP SHA-256、`tool_sha` 與工具祖先核對、`provider_sessions_opened` 逐案數值、`timeline.json` 11 筆事件明細、與先前三次非乾跑探測（`50650451487`、`50703973620`、`50736618075`）之對照、預留金額與實際帳單分離判定，以及原卡四項 `required_acceptance` 逐項判定。本文件引用既有檔案並補齊上述全部缺項。

## 總結判讀（Job 執行／供應端／八案／費用）

| 面向 | 判定 | 核心依據 |
| --- | --- | --- |
| **Cloud Run Job** | **已實際建置並執行完成** | Job `voice-d2-probe-52924353361`／執行 `voice-d2-probe-52924353361-gppm5`，`D2_JOB_STATUS: succeeded`，步驟 20 輸出 `live_collect_verified`、`verified_job_bundle: true`；`worker_boot.spawned: true`、`worker_ready: true`、`ari_ws_connected: true`、`executed_synthetic_calls: 5`。 |
| **正式 shared-dev API** | **已連通且同版，但入場遭 fail-closed 拒收** | `api_health_http_status: 200`、`api_sha_match.exact_match: true`（觀測 SHA `4958a54c5736816d2e9c362e1885a9f45980a284`）；但 5 案入場均回 **HTTP 503 `VOICE_PBX_ADMISSION_STOPPED`**（`apps/api/src/modules/voice-booking/voice-policy.service.ts:665`）。 |
| **真供應端（Vertex Gemini Live）** | **實際開啟連線數：0** | `manifest.iam_preflight.worker_boot.provider_sessions_opened` 對五案皆記錄 `0`，其餘三案未啟動。合成呼叫在入場階段被 503 拒收並於約 15.2 秒逾時（`media_ws_timeout`），未開啟任何供應端會話。 |
| **八案結果** | **0 通過、0 失敗、8 未執行／受阻** | `case-results.json`：`total: 8, pass: 0, fail: 0, not_run: 8`。不構成 `VCS-INTEGRATION-001` 通過，亦不代表 F14 真人語音或真實 PSTN 電信線路證據。 |
| **實際費用** | **未知** | 成品 5 個檔案與工作流日誌均無實際帳單或 token／音訊秒數計量。成品僅含執行前保守上限預留 `reserved_usd: 0.36633`（上限 `5` USD），依規範不推估為實際帳單。 |

---

## 1. Run 來源綁定、輸入與版本一致性核對

| 欄位 | 值 |
| --- | --- |
| Workflow | `.github/workflows/voice-d2-live-provider-probe.yml`（workflow ID `461472174`，`event: workflow_dispatch`，`head_branch: dev`） |
| Run ID / Run Number / Attempt | `52924353361` / `11` / **`1`** |
| Status / Conclusion | `completed` / `success` |
| Run URL | `https://github.com/ajoe734/drts-fleet-platform/actions/runs/52924353361` |
| Run 建立／開始／更新（UTC） | `2026-12-31T07:33:53Z` / `2026-12-31T07:33:53Z` / `2026-12-31T07:38:23Z` |
| Job ID / 名稱 / 結論 | `163851772664` / `Hosted D2 Live Provider Probe` / `completed`、`success`（`07:33:58Z`–`07:38:23Z`） |
| 輸入 `candidate_sha` | `4958a54c5736816d2e9c362e1885a9f45980a284` |
| 輸入 `cases`（**僅 7 案，未含 `VA-R06`**） | `VA-R01,VA-R03,VA-R05,VA-A01,VA-A02,VA-A04,VA-A05` |
| 輸入 `dry_run` | `false` |
| 工具 SHA（`tool_sha` / `headSha`） | `4ab4ea9198258ddec63f9ae706e40b9a2ccd6fba` |
| GCP 專案 / 區域 | `drts-dev-devcc-20260825` / `us-central1` |
| Cloud Run Job / Execution | `voice-d2-probe-52924353361` / `voice-d2-probe-52924353361-gppm5` |
| Image digest | `sha256:b2db3ac973db381103a80e9bb6feea1fb24fe8765d99d67e0f06200438887e22` |
| 案例 `executed_at` | `2026-12-31T07:36:37.571Z` |
| Profile identity | `provider: "vertex_gemini_live"`、`model_version: "gemini-live-2.5-flash-native-audio"`、`audio_config_version: "2026-12-12.synthetic.v1:ulaw-8khz-20ms"`、`prompt_version: "2026-12-12.synthetic.v1"` |
| Tool contract / registry | `tool_contract_version: "2026-12-07.v1"`、`tool_count: 20`、`tool_registry_sha256: "719cef4b0afe7bd7d0434d014c64ebf07b7d34c4c01b7530e9d8c69a1be866cc"` |
| Candidate migration（靜態檢查） | `candidate_migration_count: 151`、`latest_version: "V0153"`、`unapplied_versions: []`、`applied_check_status: "hosted_schema_not_queried"` |
| Artifact ID / 名稱 | `18313545700` / `voice-d2-4958a54c5736816d2e9c362e1885a9f45980a284-52924353361` |
| Artifact 建立 / 到期 / 狀態 | `2026-12-31T07:38:14Z` / `2027-01-07T07:38:13Z`（保留 7 天）/ `expired: false` |
| Artifact ZIP 大小 / GitHub `digest` | `6627` bytes / `sha256:55e376360539d65b0c9e9ea894bbc3fa3ad0f0275272cd31520209dfc64d8d7c` |

### 版本先後與祖先關係（`git merge-base --is-ancestor`）

- `40d45326c3`（`VCS-INTEGRATION-001-DEV-12`，R03/R06 觸發語音）為候選 `4958a54c5736816d2e9c362e1885a9f45980a284` 的祖先（退出碼 `0`）。
- `4958a54c5736816d2e9c362e1885a9f45980a284`、`d8d0fb5900`（`DEV-10` 工具目錄 20 項判定）、`331c72a82d`（`DEV-11` R05 插話時序）皆為工具 `4ab4ea9198258ddec63f9ae706e40b9a2ccd6fba` 的祖先（退出碼 `0`）。
- `4ab4ea9198258ddec63f9ae706e40b9a2ccd6fba` 為本次基準 `origin/dev`（`e0150d03340ffff43dc20fac0efa37d8f11247a2`）的祖先（退出碼 `0`）。

### 成品內一致性與離線程式核對

對從成品 `18313545700` 解壓的 5 份 JSON 檔，搭配 `git archive 4958a54c5736816d2e9c362e1885a9f45980a284` 暫時解出的候選原始碼（核對後已立即移除暫存目錄），以現行 `tools/voice-d2-live-provider/` 驗證函式離線核對，全部通過：

| 檢查項目 | 結果 | 摘要 |
| --- | --- | --- |
| 候選 SHA／工具 SHA／Run ID 交叉核對 | 一致 | `manifest.json`、`case-results.json`、`cohort-report.json` 皆為 `candidate_sha: 4958a54c5736816d2e9c362e1885a9f45980a284`、`manifest.tool_sha: 4ab4ea9198258ddec63f9ae706e40b9a2ccd6fba`、`manifest.run_id: "52924353361"`、`cohort-report.report_id: "voice-d2-4958a54c5736-52924353361"`，與 GitHub Actions API 及步驟日誌完全相符。 |
| `resolveCandidateToolIdentity(candidateRoot)` | `ok: true` | `tool_contract_version: "2026-12-07.v1"`、`tool_registry_sha256: "719cef4b0afe7bd7d0434d014c64ebf07b7d34c4c01b7530e9d8c69a1be866cc"`（與 `manifest.json`、`cohort-report.json`、`caller-matrix.json` 一致）。 |
| `validateSameRunReportConsistency(...)` | `ok: true` | `reasons: []`。 |
| `validateAgainstCohortSchema(cohortReport, schema)` | `ok: true` | `errors: []`（對照 `tests/fixtures/voice-customer-service/cohort-report.schema.json`）。 |
| `scanObjectForDeniedPatterns(...)`（逐檔掃描 5 檔） | 全部 `ok: true` | 5 檔 `violations` 皆為 `[]`。 |

> **欄位語意提醒**：`manifest.json` 中的 `"not_vcs_integration_001_acceptance": false` **不是**「驗收通過」旗標；依 `tools/voice-d2-live-provider/report-builder.mjs:247`，該欄位直接等於 `parsed.dry_run`（本次 `dry_run: false` 故為 `false`）。`not_f14_human_audio_evidence` 與 `not_real_pstn_evidence` 皆為 `true`。

---

## 2. 受控留存與成品 SHA-256 核對

- **新建受控留存目錄**：`.local/evidence-retention/run-52924353361-artifact-18313545700/`（相對於主工作區根目錄 `/home/lupin/workspace/drts-fleet-platform`，已由 `.gitignore:78:.local/` 排除，未提交至 Git；下載前確認 `/` 可用空間 `34G` / `33869M` ≥ 20G）。
- **下載方式**：唯讀呼叫 `gh api repos/ajoe734/drts-fleet-platform/actions/artifacts/18313545700/zip`；`unzip -t` 退出碼 `0`（5 個成員全部 `OK`）。

| 檔案（相對受控留存目錄） | 大小（bytes） | SHA-256 | 與既有 `.local/.../d2-probe-52924353361/` 比對 |
| --- | --- | --- | --- |
| `voice-d2-4958a54c5736816d2e9c362e1885a9f45980a284-52924353361.zip` | `6627` | `55e376360539d65b0c9e9ea894bbc3fa3ad0f0275272cd31520209dfc64d8d7c` | 與 GitHub API `digest` 完全一致 |
| `extracted/manifest.json` | `3214` | `71c7ec757f7a2779f7a70673cc6167e09f56117efd9e3d41cc134b53263b65e2` | `cmp` 完全一致 |
| `extracted/case-results.json` | `8672` | `eaba689a5a6cd80237db7f963b7ba7a45837761cc35f3eb6d829327a633bad4b` | `cmp` 完全一致 |
| `extracted/cohort-report.json` | `10617` | `d34417bcef633e703a7a0d80382a390c29c145fdd74ec1e70b5c388626aad403` | `cmp` 完全一致 |
| `extracted/timeline.json` | `1236` | `9d184b7107d70e550e9bb5464be29fed614325b81092a07e0122a9d08fec73a8` | `cmp` 完全一致 |
| `extracted/caller-matrix.json` | `6348` | `faaa89bc7d74328930ea5da9d29fc38d70a1a3149c05ef1b51234ba37042c1e5` | `cmp` 完全一致 |

- 同目錄保存 `SHA256SUMS`。既有 `.local/voice-full-scenarios-e20261226/shared-dev-verification-20261231/report.md` 僅記錄引用（`9396` bytes，SHA-256 `a76b1f71d1a7a88bde02f1b2a109418f34eeed341a947729200d4b7b6e87067a`），未重複複製。
- **未上傳檔案**：工作流程上傳清單仍只含上述 5 個 JSON 檔，不含 `collect-result.json` 與 `job-sanitized-bundle.json`；兩者之驗證結果僅能由 Job `163851772664` 的步驟 17 與步驟 20 stdout 佐證（見第 3 節）。

---

## 3. Job、正式 API 與真供應端是否實際執行判定

`.github/workflows/voice-d2-live-provider-probe.yml` 在缺少 `VA-C07`、`VA-G08`、`VA-R06` 的 `PGSERVICE_SECRET_VERSION` 設定時，會在步驟 11 輸出 `ok=false`、`blocker_reason=fixture_unavailable` 並 `exit 0`——因此**流程結論顯示 `success` 不代表 Job 或案例有跑**。同日較早的 run `52923796748` 即是流程 `success` 但 `job_execution: "not_executed"`、`image_digest: "not_built"` 的反例。

### 3.1 Job `163851772664` 關鍵步驟結論

| Step | 名稱 | 時間（UTC） | 結論 | 關鍵輸出／依據 |
| --- | --- | --- | --- | --- |
| 4 | Validate dev target and basic dispatch shape | `07:34:20` | `success` | `CANDIDATE_SHA: 4958a54c5736816d2e9c362e1885a9f45980a284`、`DRY_RUN: false` |
| 8 | Mask sensitive principals and validate dispatch inputs | `07:34:34` | `success` | `CASES: VA-R01,VA-R03,VA-R05,VA-A01,VA-A02,VA-A04,VA-A05`（未含 `VA-R06`） |
| 10 | Verify candidate checkout SHA | `07:34:43` | `success` | `HEAD` 核對為 `4958a54c5736816d2e9c362e1885a9f45980a284` |
| 11 | Run offline budget reservation and static candidate inspection | `07:34:43` | `success` | 因未選 `VA-R06` 而未觸發 `fixture_unavailable`；預算預留 `ok: true`（`7` sessions / 上限 `8`，`reserved_usd: 0.36633` / 上限 `5`） |
| 12 | Check GCP IAM and service prerequisites | `07:34:43`–`07:34:48` | `success` | `D2_MISSING_PERMISSIONS` 為空 |
| 15 | Build and push candidate D2 harness image | `07:34:58`–`07:35:44` | `success` | 推送 `sha256:b2db3ac973db381103a80e9bb6feea1fb24fe8765d99d67e0f06200438887e22` |
| 16 | Deploy and execute ephemeral Cloud Run Job | `07:35:44`–`07:38:12` | `success` | `Job [voice-d2-probe-52924353361] has successfully been deployed.`；啟動 `voice-d2-probe-52924353361-gppm5` 並輪詢至 `D2_JOB_STATUS: succeeded` |
| 17 | Collect sanitized Job bundle | `07:38:12`–`07:38:13` | `success` | `{"ok":true,"schema_check":{"ok":true,"errors":[]},"timeline_rejections":[],"bundle_source":"verified_job_bundle","verified_job_bundle":true,"fallback_report":false,"bundle_rejection_reason":null}` |
| 18 | Upload verified D2 artifact bundle (7-day retention) | `07:38:13`–`07:38:14` | `success` | 上傳 5 個 JSON 檔為成品 `18313545700` |
| 19 | Verify dry-run Job execution, read-back bundle, and zero-session evidence | `07:38:14` | `skipped` | 預期略過（條件為 `dry_run == 'true'`） |
| 20 | Verify live Job bundle collection succeeded | `07:38:14` | `success` | `{"ok":true,"verdict":"live_collect_verified","reasons":[],"verified_job_bundle":true}` |
| 21 | Cancel active execution and delete ephemeral Cloud Run Job | `07:38:14`–`07:38:17` | `success` | `Deleting [voice-d2-probe-52924353361]...` → `Deleted job [voice-d2-probe-52924353361].` |

### 3.2 三層分開判定與採計結論

| 層級 | 是否真的執行 | 證據 |
| --- | --- | --- |
| **1. Cloud Run Job** | **是** | 實際建置映像並部署執行 `voice-d2-probe-52924353361-gppm5`（終態 `succeeded`），讀回來源為 `verified_job_bundle`；`metadata_server_reachable: true`、`metadata_token_obtained: true`、`negative_config_subprocess_check: { ok: true, health_ok: true, ready_status_code: 503, ready_reason: "voice_runtime_not_production_capable" }`、`worker_boot: { spawned: true, worker_ready: true, ari_ws_connected: true, executed_synthetic_calls: 5 }`；結束後已刪除 Job。 |
| **2. 正式 API（`drts-dev-api`）** | **是（於入場關卡拒收）** | `api_health_reachable: true`、`api_health_http_status: 200`、`api_probe_ok: true`、`api_sha_match: { ok: true, exact_match: true, observed_sha: "4958a54c5736816d2e9c362e1885a9f45980a284" }`。五案發起入場時，正式 API 回傳 **HTTP 503 `VOICE_PBX_ADMISSION_STOPPED`**（對應 `voice-policy.service.ts:665` 之 admission stop 旗標）。另 `schema_check.applied_check_status: "hosted_schema_not_queried"`，未查詢 dev DB 實際已套用之 migration。 |
| **3. 真供應端（`vertex_gemini_live`）** | **否（0 次會話）** | `worker_boot.provider_sessions_opened` 對 `VA-A01`、`VA-A02`、`VA-A04`、`VA-A05`、`VA-R03` 皆為 `0`，`provider_disconnect: "not_requested"`；`timeline.json` 的 11 筆事件僅含 1 筆 `configuration_rejected` 與 5 組 `worker_started`/`session_closed`，無任何模型會話、工具呼叫或音訊往返事件。 |

**能否採計結論**：本次結果**可採計為「受阻狀態下的真實環境診斷證據」**（證實 D2 工具鏈、Cloud Run Job 執行與讀回驗證、正式 API 同版探針與 admission stop 的 fail-closed 行為均正常運作），但**不可採計為 `VCS-INTEGRATION-001` 的真供應端整合通過證據**。此外，本 harness 使用本機環回合成語音，不能代替真人語料（F14 五語層 `real_human_audio_count: 0`、`taiwanese_output_evaluation.evaluated: false`）或真實電信線路（PSTN）。

---

## 4. 八案逐案結果、證據等級與第一個失敗／受阻原因

`case-results.json` 彙總：`total: 8`、`pass: 0`、`fail: 0`、`not_run: 8`、`dry_run: false`、`synthetic: true`。
**判定原則**：乾跑、略過、靜態盤點與只有連線開關紀錄（`worker_started`/`session_closed`）的案例都不算通過。

| 案例 ID | 是否選入 `inputs.cases` | 成品 `status`／判讀 | 供應端連線數 | `timeline` 事件數與內容 | 證據等級 | 第一個失敗／受阻原因（成品欄位） |
| --- | --- | --- | --- | --- | --- | --- |
| `VA-A01` | 是 | `not_run`（受阻，不算通過） | `0` | `2`：`worker_started` → `session_closed`（`15222` ms） | 靜態盤點通過＋入場被拒（無供應端／正式 main 啟動鏈證據） | `reason: "admission_http_error"`；`media_attach_stage_admission` 回 HTTP `503` `VOICE_PBX_ADMISSION_STOPPED`，後續 `bridge`／`external_media`／`media_websocket`（`media_ws_timeout`）皆 `not_observed`；`hosted_formal_main_boot_trace: false` |
| `VA-A02` | 是 | `not_run`（受阻，不算通過） | `0` | `2`：`worker_started` → `session_closed`（`15181` ms） | 靜態盤點通過＋入場被拒（無供應端 setup 確認） | `reason: "admission_http_error"`；`media_attach_stage_admission` 回 HTTP `503` `VOICE_PBX_ADMISSION_STOPPED`，後續媒體階段 `not_observed`（`media_ws_timeout`）；`live_provider_setup_acknowledged: false` |
| `VA-A04` | 是 | `not_run`（受阻，不算通過） | `0` | `3`：`configuration_rejected`＋`worker_started` → `session_closed`（`15252` ms） | 靜態／負向啟動檢查通過＋入場被拒（無供應端工具迴圈） | `reason: "admission_http_error"`；`media_attach_stage_admission` 回 HTTP `503` `VOICE_PBX_ADMISSION_STOPPED`，後續媒體階段 `not_observed`（`media_ws_timeout`）；`live_provider_tool_loop_executed: false` |
| `VA-A05` | 是 | `not_run`（受阻，不算通過） | `0` | `2`：`worker_started` → `session_closed`（`15174` ms） | 靜態盤點通過＋入場被拒（無隔離 fixture API/DB 呼叫） | `reason: "admission_http_error"`；`media_attach_stage_admission` 回 HTTP `503` `VOICE_PBX_ADMISSION_STOPPED`，後續媒體階段 `not_observed`（`media_ws_timeout`）；`isolated_fixture_api_db_invocation_observed: false` |
| `VA-R01` | 是 | `not_run`（供應端協定邊界） | 未啟動 | `0` | 協定邊界判定（未呼叫供應端） | `reason: "provider_protocol_has_no_arguments_delta"`；`gemini_live_no_arguments_delta_protocol_boundary: false` |
| `VA-R03` | 是 | `not_run`（受阻，不算通過） | `0` | `2`：`worker_started` → `session_closed`（`15250` ms） | 入場被拒（僅有 `inbound_call` 與 `admission` 拒收紀錄） | `reason: "admission_http_error"`；`media_attach_stage_admission` 回 HTTP `503` `VOICE_PBX_ADMISSION_STOPPED`，後續 `bridge`／`external_media`／`media_websocket`（`media_ws_timeout`）皆 `not_observed` |
| `VA-R05` | 是 | `not_run`（缺 fixture DB） | 未啟動 | `0` | 未執行（`fixture_gaps` 攔截） | `reason: "fixture_unavailable"`；`manifest.iam_preflight.worker_boot.fixture_gaps["VA-R05"] = "fixture_database_not_mounted"` |
| `VA-R06` | **否** | `not_run`（未選入本次執行） | 未啟動 | `0` | 未執行 | `reason: "not_selected"` |

### 逐案補充說明

- **五案共同靜態／負向通過子項（皆標示 `static_only_not_d2_pass: true`，不可代替真供應端通過）**：
  - `VA-A01`：`static_sole_entry_and_no_legacy_router: true`（`caller-matrix.json#va_a01` 確認 4 段呼叫鏈與無舊路由）。
  - `VA-A02`：`tool_schema_and_catalog_matrix: true`（`caller-matrix.json#va_a02` 確認 `tool_count: 20`，Gemini 與 OpenAI 皆用共用 catalog）。
  - `VA-A04`：`formal_main_started_without_test_factory: true`、`negative_missing_config_rejected_503: true`（對應 `timeline.json` 第 1 筆 `configuration_rejected`）。
  - `VA-A05`：`static_abcde_formal_caller_matrix: true`（`A`–`E` 盤點存在、`memory_fallback_detected: false`）；成品同時明確列出 4 個 `unverified_branches`：`real_pstn_pbx_carrier_activation`、`real_psp_refund_settlement`、`real_human_agent_audio_handoff`、`real_pbx_paired_recording_spool`。
  - 五案之 `media_attach_stage_inbound_call` 皆為 `observed`（`passed: true`），`media_attach_no_ari_refusal_observed` 皆為 `passed: true`（`unauthorized: "not_observed"`, `unsupported_route: "not_observed"`）。
- **`VA-R05` 第二道邊界提示**：依 `tools/voice-d2-live-provider/r05-pending-fixture.mjs:470-473`，第一個攔截點為 `!database` → `fixture_database_not_mounted`；即使掛載 fixture DB，在 `provider !== "openai_realtime"`（即目前 `gemini_live`）時仍會被下一道檢查攔下並回 `provider_responses_not_named`。
- **`VA-R06` 未選入原因**：同日 run `52923796748` 選入八案時，因缺少 `VOICE_D2_R06_PGSERVICE_SECRET_VERSION` 觸發 `fixture_unavailable`，且 `planned_provider_sessions` 為 `12` 超過上限 `8`（`reason: "budget_exhausted"`, `detail_code: "session_count_exceeds_envelope"`），因此 run `52924353361` 移除了 `VA-R06`。
- **`timeline.json` 完整 11 筆事件（`rejected_count: 0`）**：
  - `7831` ms：`VA-A04` `configuration_rejected`
  - `7834` → `23084` ms：`VA-R03` `worker_started` → `session_closed`（`15250` ms）
  - `23085` → `38266` ms：`VA-A02` `worker_started` → `session_closed`（`15181` ms）
  - `38266` → `53518` ms：`VA-A04` `worker_started` → `session_closed`（`15252` ms）
  - `53518` → `68692` ms：`VA-A05` `worker_started` → `session_closed`（`15174` ms）
  - `68692` → `83914` ms：`VA-A01` `worker_started` → `session_closed`（`15222` ms）

---

## 5. 與先前三次非乾跑探測及同日 `52923796748` 之對照

> 註：`50650451487`、`50703973620`、`50736618075` 的 GitHub Actions 成品已逾 7 天保留期（`gh api .../artifacts` 回傳空陣列），其數值引用自 [`voice-d2-live-provider-dry-run-receipt-20261224.md`](voice-d2-live-provider-dry-run-receipt-20261224.md) §6 與原卡 `VCS-INTEGRATION-001` 紀錄；本次另以 `gh run view` 唯讀確認三筆 run 的 `attempt: 1`、`conclusion: success`、`createdAt` 與 `headSha`。

| Run ID | 建立時間（UTC） | Candidate SHA | Tool SHA | `selected_cases` | Job Execution | `verify_live_collect` | 合成呼叫／`timeline` 事件 | 通過／失敗／未執行 | 主要原因 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `50650451487` | `2026-12-20T16:29:03Z` | `06dfb32bc7` | `39f53f0db3` | 8 案 | `…-bgmxm` | 無（早於 PR #4243） | `0` / `0` | `0 / 0 / 8` | 1 案 `provider_protocol_has_no_arguments_delta`、7 案 `no_hosted_evidence` |
| `50703973620` | `2026-12-21T00:55:00Z` | `06dfb32bc7` | `f9595c652b` | 8 案 | `…-r6zbw` | 無（早於 PR #4243） | `0` / `0` | `0 / 0 / 8` | 1 案 `provider_protocol_has_no_arguments_delta`、7 案 `no_hosted_evidence` |
| `50736618075` | `2026-12-21T05:37:16Z` | `06dfb32bc7` | `a758ea0a8e` | 8 案 | `…-crnn6` | 無（早於 PR #4243） | `7` / `15` | `0 / 0 / 8` | 雖 `worker_ready: true`、`ari_ws_connected: true`，仍 1 案 `provider_protocol_has_no_arguments_delta`、7 案 `no_hosted_evidence` |
| `52923796748` | `2026-12-31T07:29:40Z` | `4958a54c57` | `4ab4ea9198` | 8 案（含 `VA-R06`） | **`not_executed`** | 未執行 | `0` / `0` | `0 / 0 / 8` | preflight 遭 `fixture_unavailable`（缺 `VOICE_D2_R06_PGSERVICE_SECRET_VERSION`）＋ `budget_exhausted`（`12 > 8`）擋下；Workflow 仍顯示 `success` |
| **`52924353361`** | `2026-12-31T07:33:53Z` | `4958a54c57` | `4ab4ea9198` | 7 案（無 `VA-R06`） | **`…-gppm5`（`succeeded`）** | **`live_collect_verified`** | `5` / `11` | **`0 / 0 / 8`** | 5 案 `admission_http_error`（HTTP `503 VOICE_PBX_ADMISSION_STOPPED`）、`VA-R01` 協定邊界、`VA-R05` `fixture_database_not_mounted`、`VA-R06` `not_selected` |

### 這次改變了什麼 vs 尚未改變什麼

- **已改變（診斷透明度與版本推進）**：
  1. **候選與工具版本推進**：從舊候選 `06dfb32bc7`（149 migrations、19 工具）推進到 `4958a54c57`（151 migrations、20 工具，含 `DEV-12`），工具 `4ab4ea9198` 已含 `DEV-10`（20 工具判定）與 `DEV-11`（R05 插話時序）及 PR #4243 之後的讀回驗證機制。
  2. **讀回證據閉環**：先前三次執行無 `D2_JOB_STATUS` 終態與 `verify_live_collect`；本次明確驗證 `D2_JOB_STATUS: succeeded` 與 `{"ok":true,"verdict":"live_collect_verified","reasons":[],"verified_job_bundle":true}`，證明容器實跑與 bundle 讀回無偽造或 fallback。
  3. **失敗原因從籠統的 `no_hosted_evidence` 進到明確階段與錯誤碼**：直接定位出 5 案擋在正式 shared-dev API 的 HTTP `503 VOICE_PBX_ADMISSION_STOPPED`（含 `inbound_call` 已觀測、`bridge`/`external_media`/`media_websocket` 未觀測），`VA-R05` 擋在 `fixture_database_not_mounted`，`VA-R06` 未選入（前一次 `52923796748` 暴露缺少 secret version 與 `12 > 8` 會話上限）。
- **尚未改變**：八案結果仍為 `0 通過、0 失敗、8 未執行／受阻`，實際開啟之真供應端會話數仍為 `0`，五語層真人語料仍為 `0`（`insufficient_not_acquired`），尚不足以登錄 `VCS-INTEGRATION-001` 驗收通過。

---

## 6. 供應端連線數與費用紀錄

| 類別 | 數值 | 說明 |
| --- | --- | --- |
| **實際供應端連線數（成品容器回報）** | **`0`** | `VA-A01: 0`、`VA-A02: 0`、`VA-A04: 0`、`VA-A05: 0`、`VA-R03: 0`；`VA-R01`、`VA-R05`、`VA-R06` 未啟動。註：未另外查詢 Vertex AI 後台帳務／呼叫日誌交叉核對。 |
| **執行前保守上限預留（非實際帳單）** | `0.36633` USD（上限 `5` USD） | `budget_reservation`：`pricing_version: "2026-12-12.conservative-upper-bound.v1"`、`provider: "gemini_live"`、`planned_provider_sessions: 7`（上限 `8`）。明細：`cloud_run_job_compute_usd: 0.02385`、`provider_sessions_usd: 0.30408`、`tts_synthesis_usd: 0.0384`。 |
| **實際費用（帳單／用量計量）** | **未知** | 成品 5 份 JSON 與工作流日誌均不包含 Cloud Run 實計帳單、Vertex AI token／音訊秒數計量或 TTS 實計費用。依規範記為「未知」，不將 `reserved_usd` 或 0 次連線推估為實際帳單金額。 |

---

## 7. 原卡 `VCS-INTEGRATION-001` 四項 `required_acceptance` 逐項判定

> 本卡**不自行登錄原卡**；以下僅整理本次 run `52924353361` 的客觀依據與仍缺條件，合併後交回 `VCS-INTEGRATION-001` 由 `Claude` 核對、`Claude2` 獨審。

| `required_acceptance` | 本次是否足以登錄 | 已有證據 | 仍缺什麼 |
| --- | --- | --- | --- |
| `frozen_release_candidate_identity` | **不足以登錄** | 本次記錄了實測候選 `4958a54c5736816d2e9c362e1885a9f45980a284`（工具 `4ab4ea9198258ddec63f9ae706e40b9a2ccd6fba`），且與 live `drts-dev-api` 觀測 SHA 完全一致。 | 仍缺涵蓋八案的凍結候選 `F` 正式核定，以及涵蓋該候選、案例、環境、模型與金額的有效付費授權（既有 `#3633 comment 7593615818` 僅涵蓋 `F3`）。 |
| `integration_real_environment_evidence` | **不足以登錄** | 已證實 Cloud Run Job 實跑（`live_collect_verified`）、正式 `drts-dev-api` 可達且同版（HTTP `200 /health`）、入場停止開關 fail-closed（HTTP `503 VOICE_PBX_ADMISSION_STOPPED`）與負向啟動檢查正常。 | 真供應端連線數為 `0`、未查詢 dev DB 已套用 migration（`hosted_schema_not_queried`）、`VA-R05` 未掛載 fixture DB、`VA-R06` 未選入，且屬本機環回合成語音，非真人語料或真實 PSTN。 |
| `assigned_cases_passed_on_f` | **不足以登錄** | 無任何案例通過。 | 八案為 `0 通過、0 失敗、8 未執行／受阻`；需於核准之同一凍結候選 `F` 上完成獲准八案實測且全數通過才可登錄。 |
| `unexecuted_cases_explicit` | **本收據已備妥判定依據（交原卡核對，本卡不自行登錄）** | 本文件第 4 節已逐案列出 `VA-A01`、`VA-A02`、`VA-A04`、`VA-A05`、`VA-R01`、`VA-R03`、`VA-R05`、`VA-R06` 全部 8 案之未執行／受阻狀態與成品原因。 | 須由原卡 `VCS-INTEGRATION-001` 合併接收後，經 `Claude` 核對與 `Claude2` 獨審決定是否登錄。 |

---

## 8. 界線、隱私檢查與交接核對表（依 `AI_COLLABORATION_GUIDE.md` §0.7）

- **界線遵守**：未觸發或重跑任何 GitHub Actions workflow，未產生新費用，未修改工具、產品程式碼、IAM 或雲端設定，未改動原卡 `VCS-INTEGRATION-001` 或其候選。
- **隱私聲明**：本文件不含任何逐字稿、電話號碼、API 金鑰、權杖、服務帳號 email、WIF provider 路徑或含數字專案參數之主控台 URL。
- **接回方式**：本 PR 經 `Claude` 獨立審查與同版必要 CI 通過並合併 `dev` 後，將合併 commit SHA、本文件路徑（`docs/04-uat/evidence/voice-d2-live-provider-run-receipt-20261231.md`）、受控留存路徑（`.local/evidence-retention/run-52924353361-artifact-18313545700/`）與八案／費用／四項 `required_acceptance` 判讀交回 `VCS-INTEGRATION-001`，由 `Claude` 核對、`Claude2` 獨審。

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| 記錄 run `52924353361` attempt、輸入、候選 SHA、工具 SHA、image digest 與成品 SHA-256 | 本文件第 1–2 節；`.local/evidence-retention/run-52924353361-artifact-18313545700/` | 不適用（純收據判讀文件） | `gh run view 52924353361`、`gh api ...artifacts/52924353361`、`gh api ...artifacts/18313545700/zip`、`unzip -t`（0）、`sha256sum`（0）、`cmp`（0）、`git check-ignore -v`（0） | 原始 ZIP 僅存 `.local/`，不入 Git；`collect-result.json` 與 `job-sanitized-bundle.json` 不在上傳清單 |
| 八案逐案列出通過／失敗／受阻／未執行與成品原因 | 本文件第 4 節；`extracted/case-results.json`、`timeline.json`、`caller-matrix.json` | 不適用（如實判讀） | `resolveCandidateToolIdentity`、`validateSameRunReportConsistency`、`validateAgainstCohortSchema`、`scanObjectForDeniedPatterns` 皆 `ok: true`（0） | 0 通過、0 失敗、8 未執行／受阻；不含真人語音或真實 PSTN |
| 分開寫明 Job 是否真的執行、供應端連線數與費用（無欄位記未知） | 本文件第 3、6 節；`extracted/manifest.json`、Job `163851772664` 日誌 | 不適用（如實判讀） | `gh run view 52924353361 --log`（0）確認 `D2_JOB_STATUS: succeeded`、`live_collect_verified`、`Deleted job`；實際費用無計量記未知 | 未另查 Vertex AI 獨立後台帳務日誌 |
| 四項 `required_acceptance` 逐項判定且不自行登錄原卡 | 本文件第 7 節 | 不適用 | 對照 `VCS-INTEGRATION-001` 任務狀態（`ai-status.sh show VCS-INTEGRATION-001`） | 未改動原卡，留待合併後由 `Claude` 核對、`Claude2` 獨審 |
| 不觸發／重跑 workflow、不產生新費用 | 全程僅唯讀查詢與本機離線驗證 | 不適用 | 未執行 `gh workflow run` 或 `gh run rerun` | 無 |
| 文件不含敏感資訊 | 本文件全文 | 不適用（交接前本地掃描） | `scanTextForDeniedPatterns` 與補充正則檢查（無命中，結果見 PR 紀錄） | 待 `Claude` 獨立審查與同版必要 CI 通過後合併 `dev` |
