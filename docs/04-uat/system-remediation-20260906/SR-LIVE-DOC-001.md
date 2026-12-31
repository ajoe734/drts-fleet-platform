# SR-LIVE-DOC-001 銀行對帳單下載與獨立驗簽

## SR-LIVE-DOC-001-DEV-11 修正後正式五案重跑收據與四項驗收判定（2026-12-31）

> **正式五案重跑全數通過**：本次唯一一次共享 dev 正式模式送出為 run `52931274192`（attempt `1`，無重跑、無部署、無額外寄信），結論 `success`；全套 431 項測試 **431 passed / 0 failed / 0 skipped**，五個正式案例 **5 過 / 0 敗 / 0 略過**，同次執行之 GCS 檔案往返步驟亦通過（`status: passed`）。**本卡不修改原卡 `SR-LIVE-DOC-001` 或其候選，不自行登錄原卡任何 `required_acceptance` 鍵。**

- Owner：`Gemini`
- Reviewer：`Claude2`
- 分支：`gemini/sr-live-doc-001-dev-11`（起點 `origin/dev` 完整 SHA：`4ab4ea9198258ddec63f9ae706e40b9a2ccd6fba`；送出時 `dev`／`tool_sha`：`db78d580db24c2201f40818f6f223c15d612fcc9`；兩者皆已驗證包含 `#5023` 合併提交 `c79c9d109b29ac7b75a3e6edaaf0b336b4ba12ad`；本機送出前 anchor commit：`794027fb8a1f65fe331cd073a6f466e372b7c0cb`）
- 範圍：完成清單 `F16`；只在 `SR-LIVE-DOC-001.md` 新增本節，舊節不改；不修改原卡 `SR-LIVE-DOC-001` 或其候選，不自行登錄原卡任何 `required_acceptance` 鍵。

### 核對 `#5023`（`c79c9d109b`）對 run `52902652342` 三項失敗之修正與本次實測驗證

| run `52902652342` 失敗案例與原因 | `#5023`（`c79c9d109b29ac7b75a3e6edaaf0b336b4ba12ad`）修正位置 | 修正內容核實與 run `52931274192` 實測結果 |
| --- | --- | --- |
| 案例 2：`Test timed out in 5000ms`（實際 `5003.90 ms`，驗簽結果未知） | `live-document-runner.ts`、`live-document-acceptance.test.ts` | 新增並匯出 `LIVE_CASE_TIMEOUT_MS = 90_000`，套用至四個會連線的正式案例（4 × 90 s = 360 s ≤ `SECOND_TENANT_TIME_LIMIT_SECONDS=480`）；本次實測耗時 `6298.78 ms`（超過舊 5000 ms 上限）並 `passed` |
| 案例 4（連帶案例 5）：`AssertionError: expected 401 to be 410`；Google ID token 誤放 `authorization: Bearer`，被 `BootstrapAuthGuard.populateOpenRouteIdentity` 回 `401 JWT_INVALID` | `live-document-runner.ts`、`live-document-acceptance.test.ts` | 新增 `buildControlledDownloadHeaders(apiIdToken)`，僅將 Google ID token 放入 `x-serverless-authorization`、絕不放入 `authorization`；套用至案例 4、案例 5 及 `verifyPlacardAndReportRejections` 預設標頭；本次案例 4 通過逾期 `410` 與重發下載並於 `908.22 ms` `passed` |
| 案例 5：`report-validator.ts:58` 的 `six_month_operations_summary`（`JOB-b4793d57-74f5-4ee5-8b8d-896a03e5ffb1`）PDF 文字不符；`deepToCamelCase` 改寫 `complaints_by_category` 原始鍵名 | `live-document-runner.ts` | 在 `decodeReportJobDetailWire` 內改用 `decodeReportWireValue`，遇到 `complaintsByCategory` 純物件時淺拷貝保留原始鍵名與鍵序；`deepToCamelCase` 本身維持不變；本次案例 5（樣本 `JOB-62030ecb-a97c-4218-9ee2-276bb622aded`）完成報表比對、標章重發下載與六項拒絕檢查，耗時 `3305.75 ms` 並 `passed` |

### 送出前四項唯讀確認與實際送出輸入

| 檢查項 | 狀態 | 紀錄值 |
| --- | --- | --- |
| 1. `deploy-dev.yml` run `52916115292` 已結束，`Deploy services` 與 `Dev health check` 成功 | 已滿足（整體結論 `failure`，部署與健康檢查皆 `success`） | run `52916115292`（attempt `1`，`head_sha` `c79c9d109b29ac7b75a3e6edaaf0b336b4ba12ad`，目標部署版 `4958a54c5736816d2e9c362e1885a9f45980a284`）於 `2026-12-31T07:13:06Z` 結束；`Deploy services`（`163828312748`）、`Dev health check`（`163831200470`）、`Candidate SHA quote-expiry acceptance`（`163832231835`）皆 `success`；`Candidate SHA operational acceptance`（`163832231885`）於 step 27 `failure`。其後同目標版 `deploy-dev.yml` run `52920803233`（attempt `1`，`4958a54c5736816d2e9c362e1885a9f45980a284`）於 `2026-12-31T07:51:16Z` 結束，21/22 jobs `success`（含 `Deploy services` `163844921993` 與 `Dev health check` `163848779749`），唯一失敗為 `Candidate SHA operational acceptance`（`163849769604`，`07:51:05Z`）；其後至執行結束與查核時（`09:40:51Z`）均無新 `deploy-dev` |
| 2. 共享 dev 四個服務回報部署版皆為 `4958a54c5736816d2e9c362e1885a9f45980a284` | 已滿足（依 Supervisor `2026-12-31 08:22Z` 裁定略過 `readonly_dev_metadata`） | 為避免在 dev CI 佇列排隊，未另送 `ci-integ.yml readonly_dev_metadata=true`。送出前（`08:25:24Z`）以 `deploy-dev 52920803233` 部署版次紀錄＋公開端點探測確認：`drts-dev-api`（`/api/health` HTTP `200`）與 `drts-dev-tenant-console-web`（`/` HTTP `200`）皆回 `x-drts-candidate-sha=4958a54c5736816d2e9c362e1885a9f45980a284`；`platform-admin-web` 與 `bank-console-web` 匿名回 `403`，改由 run `52931274192` 同次執行內授權回應標頭核對，並於 step 29 取得 `drts-dev-api-00433-msn` 雲端中繼資料讀回 |
| 3. 無部署、夜間發布、續期、機關、九身分、機場旅行社、密碼旅程或另一筆文件驗收在執行或排隊 | 已滿足 | 送出前查核（`08:25:24Z`）：`nightly-publish` 最新為 `52730516097`（`2026-12-30T10:27:13Z`）；先前 `owned-referral-business-journey`（`52921831291`、`52929587005`）已結束 `failure`；其餘活躍 `ci-integ` 的五項共享 dev jobs 皆已完成 `skipped`。執行後查核（`09:40:51Z`）：`08:20Z` 起共享 dev 相關工作流僅有 run `52931274192` 本身 |
| 4. 送出時間早於 `09:15Z`（工作上限 48 分鐘，須在夜間發布前結束） | 已滿足 | 查核時間 `2026-12-31T08:25:24Z`；送出時間 `2026-12-31T08:26:49Z`（建立 `08:26:51Z`）；完成時間 `2026-12-31T08:51:06Z`（早於 `09:15Z` 截止線與夜間發布） |

實際送出 `live-document-acceptance.yml`（`ref: dev`，`tool_sha` `db78d580db24c2201f40818f6f223c15d612fcc9`，含 `c79c9d109b`），輸入沿用 `52902652342` 並僅將 `candidate_sha` 換為 `4958a54c5736816d2e9c362e1885a9f45980a284`（未傳 `shared_dev_bank_check_origin`）：

- `candidate_sha`: `4958a54c5736816d2e9c362e1885a9f45980a284`
- `bank_login_source`: `shared_dev_demo_login`
- `live_bank_code`: `acme`
- `live_statement_path`: `/artifacts/statements/settlement-statement-tenant-demo-001-2026-03.pdf`
- `live_target_origin`: `https://drts-dev-bank-console-web-r6ykdme3wa-uc.a.run.app`
- `live_api_origin`: `https://drts-dev-api-r6ykdme3wa-uc.a.run.app`
- `live_tenant_console_origin`: `https://drts-dev-tenant-console-web-r6ykdme3wa-uc.a.run.app`
- `live_platform_admin_origin`: `https://drts-dev-platform-admin-web-r6ykdme3wa-uc.a.run.app`

### 正式執行版本、成品雜湊與樣本紀錄

| 項目 | 紀錄值 |
| --- | --- |
| Workflow / Ref | `live-document-acceptance.yml` / `dev` |
| Run / Attempt / Job | `52931274192` / attempt `1`（無重跑） / job `163874457016` |
| 時間（UTC） | 送出 `2026-12-31T08:26:49Z`；建立 `08:26:51Z`；開始 `08:32:14Z`；完成 `08:51:06Z`（更新 `08:51:07Z`） |
| 結論 / `run-status.json` | `success` / `mode: live_acceptance`、`status: passed` |
| 工具版本（`workflow_sha` / `tool_sha` / `checked_out_sha`） | `db78d580db24c2201f40818f6f223c15d612fcc9`（已確認包含 `#5023` `c79c9d109b29ac7b75a3e6edaaf0b336b4ba12ad`） |
| 部署版本（`candidate_sha`） | `4958a54c5736816d2e9c362e1885a9f45980a284`（經回應標頭與 step 29 雲端中繼資料核實） |
| 成品 ID / 名稱 / 大小 | `18317551600` / `live-document-acceptance-4958a54c5736816d2e9c362e1885a9f45980a284` / `37,629` bytes |
| 成品 zip SHA-256 | `baf53306fccb24e639003a516f7856f06d8ab84d265c58f337ee6df02995de32`（下載重算與 GitHub digest 一致） |
| `verify_artifact.py` SHA-256 | `a9d0cd24b937eeeac2b548f48bc7f32501368952852b439d1545f4c10d833dde` |
| 沿用既有發票 / 標章 / 報表 / 對帳單樣本 | 租戶 `10000000-0000-0000-0000-000000000201`；既有發票 `invoice-7b771541-bdca-4a77-8808-a227b716d09f`（連結於 `2026-12-31T08:48:11.491Z` 逾期）；既有標章 `placard_0f2dca3b-bde5-44e9-9fea-b59997743029`（連結於 `2026-12-31T08:48:17.979Z` 逾期；兩連結於 `08:48:48.060Z` 確認均已逾期）；既有報表 `JOB-62030ecb-a97c-4218-9ee2-276bb622aded`（completed、有資料列；註：與 `52902652342` 之 `JOB-b4793d57-74f5-4ee5-8b8d-896a03e5ffb1` 不同之較新報表樣本）；銀行對帳單 `acme`／`/artifacts/statements/settlement-statement-tenant-demo-001-2026-03.pdf`。無改日期、無換租戶、無造發票、無重發車行邀請、無另寄郵件 |

### 執行前後四服務版本一致性核對

依 Supervisor `2026-12-31 08:22Z` 裁定，本次未另送 `ci-integ.yml readonly_dev_metadata=true` 取得執行前後獨立雲端中繼資料快照（避免在 dev CI 佇列排隊）。四服務版本一致性以 `deploy-dev 52920803233` 部署版次紀錄、送出前（`08:25:24Z`）與執行後（`09:40:51Z`）公開端點探測、run `52931274192` 同次執行內各服務授權回應 `x-drts-candidate-sha` 斷言、step 29 雲端中繼資料讀回（`drts-dev-api`）及期間無新 `deploy-dev` 佐證：

| 服務 | `deploy-dev 52920803233` 部署版次 | 執行前觀測（`08:25:24Z`） | 執行中觀測（`08:32Z–08:51Z`） | 執行後觀測（`09:40:54Z–09:40:55Z`） | 前後一致 |
| --- | --- | --- | --- | --- | --- |
| `drts-dev-api` | `drts-dev-api-00433-msn` | `/api/health` HTTP `200`，`4958a54c5736816d2e9c362e1885a9f45980a284` | 案例 4／5 標頭斷言＋step 29 Cloud Run 讀回 `drts-dev-api-00433-msn`、`4958a54c5736816d2e9c362e1885a9f45980a284` | `/api/health` HTTP `200`，`4958a54c5736816d2e9c362e1885a9f45980a284` | **是** |
| `drts-dev-tenant-console-web` | `drts-dev-tenant-console-web-00270-qhw` | `/` HTTP `200`，`4958a54c5736816d2e9c362e1885a9f45980a284` | step 25 與案例 4／5 標頭斷言 `4958a54c5736816d2e9c362e1885a9f45980a284` | `/` HTTP `307`，`4958a54c5736816d2e9c362e1885a9f45980a284` | **是** |
| `drts-dev-platform-admin-web` | `drts-dev-platform-admin-web-00270-2jw` | 匿名 HTTP `403`（無標頭） | step 25、案例 5 與 step 29 授權標頭斷言 `4958a54c5736816d2e9c362e1885a9f45980a284` | 匿名 HTTP `403`（無新 `deploy-dev`） | **是**（無獨立執行後雲端快照） |
| `drts-dev-bank-console-web` | `drts-dev-bank-console-web-00270-vx2` | 匿名 HTTP `403`（無標頭） | step 22 `bank-login.json` 與案例 2／3 授權標頭斷言 `4958a54c5736816d2e9c362e1885a9f45980a284` | 匿名 HTTP `403`（無新 `deploy-dev`） | **是**（無獨立執行後雲端快照） |

> 判定規則：執行前後任一服務版本不同即整筆不計入。查核 `08:20Z–09:40Z` 無任何新 `deploy-dev` 或 `nightly-publish` 觸發，且所有可觀測回應與部署版次均為 `4958a54c5736816d2e9c362e1885a9f45980a284`。

### 五個正式案例逐案結果

全套測試 84 個測試檔共 **431 passed / 0 failed / 0 skipped**（step 27 gate 輸出：`Live document acceptance: 431 passed, 0 of 5 live cases skipped (live_target_origin supplied: True).`）；五個正式案例結果為 **5 passed / 0 failed / 0 skipped**：

| # | 正式案例名稱（不可更名） | 狀態 | 耗時 | 實際結果 |
| --- | --- | --- | --- | --- |
| 1 | `checks for missing evidence sessions and requires non-zero exit if any are missing without injecting identity` | `passed` | `0.14 ms`（`0.1353 ms`） | 通過：所有必要 session 與輸入皆齊備 |
| 2 | `downloads a real bank statement and requires SIGNED status and candidate SHA match` | `passed` | `6298.78 ms` | 通過：下載 `application/pdf` 對帳單、核對 `x-drts-candidate-sha` 與 `CANDIDATE_SHA` 一致，並通過 `verify_artifact.py` `SIGNED`＋OpenSSL 獨立驗簽關卡 |
| 3 | `rejects bank_ops_viewer from accessing bank statements with business denial and rejects forged sessions` | `passed` | `257.38 ms` | 通過：`bank_ops_viewer`、`?role=bank_finance` 竄改參數、偽造簽章與空白 cookie 四項皆回 `403 FORBIDDEN` 且版本一致（採 `shared_dev_demo_login`，限制見下） |
| 4 | `tenant invoice download/reissue via authorized metadata` | `passed` | `908.22 ms` | 通過：逾期連結回 `410 CONTROLLED_DOWNLOAD_EXPIRED`、保留原 `manifest_hash` 重發下載回 `200` PDF 且雜湊／金額／發票編號／租戶文字核對相符、第二租戶（`tenant_viewer`）跨租戶讀取回 `404 NOT_FOUND` |
| 5 | `placard and report download via authorized metadata` | `passed` | `3305.75 ms` | 通過：報表 `JOB-62030ecb-a97c-4218-9ee2-276bb622aded` 詳情與實檔內容驗證、標章逾期連結回 `410` 與平台管理員重發／重新整理回 `200` PDF 且雜湊與標頭文字一致、並通過全部六項拒絕檢查 |

### 角色下載與拒絕、檔案摘要、獨立公鑰驗簽分列

#### 1. 角色下載與應拒絕結果

下列全部檢查皆於 run `52931274192` 同次執行通過，且每一筆回應均於測試斷言中核對 `x-drts-candidate-sha = 4958a54c5736816d2e9c362e1885a9f45980a284`：

| 目標文件／端點 | 身分／情境 | 預期 | 實際狀態與錯誤碼 | `x-drts-candidate-sha` | 備註／限制 |
| --- | --- | --- | --- | --- | --- |
| 銀行對帳單 | `bank_finance`（`shared_dev_demo_login`） | `200` PDF | `200` `application/pdf`（通過） | `4958a54c5736816d2e9c362e1885a9f45980a284` | 示範登入不核對身分且無撤銷機制，限制同 DEV-8/DEV-10 |
| 銀行對帳單 | `bank_ops_viewer` | `403 FORBIDDEN` | `403 FORBIDDEN`（含 `is not authorized to export statements`） | `4958a54c5736816d2e9c362e1885a9f45980a284` | 示範登入限制同上 |
| 銀行對帳單 | `bank_ops_viewer`＋`?role=bank_finance` | `403 FORBIDDEN` | `403 FORBIDDEN`（含 `Role parameter tampering detected`） | `4958a54c5736816d2e9c362e1885a9f45980a284` | — |
| 銀行對帳單 | 偽造簽章 cookie／空白 cookie | `403 FORBIDDEN` | `403 FORBIDDEN`（`Invalid or forged session signature`／`is not authorized to export statements`） | `4958a54c5736816d2e9c362e1885a9f45980a284` | — |
| 租戶發票 | 過期連結 → 授權租戶（`tenant_admin`）重發下載 | `410` → `200` PDF | `410 CONTROLLED_DOWNLOAD_EXPIRED` → `200` PDF | `4958a54c5736816d2e9c362e1885a9f45980a284` | 含 `manifest_hash` 保留、金額、發票編號與租戶文字 PDF 核對 |
| 租戶發票 | 第二租戶（`tenant_viewer`）跨租戶讀取 | `404 NOT_FOUND` | `404 NOT_FOUND`（清單 `200` 核對 SHA 後讀目標回 `404`） | `4958a54c5736816d2e9c362e1885a9f45980a284` | 走工作流程內建第二租戶步驟並完成清理 |
| 標章 | 過期連結 → 平台管理員重發下載與重新整理 | `410` → `200` PDF | `410 CONTROLLED_DOWNLOAD_EXPIRED` → `200` PDF（重發與 refresh 兩次皆過） | `4958a54c5736816d2e9c362e1885a9f45980a284` | 核對 PDF 標頭 `Version Code`、`Placard ID`、`Public Info Source` |
| 平台標章清單 API | 授權租戶直連 `/api/platform-admin/placards` | `403 AUTH_REALM_DENIED` | `403 AUTH_REALM_DENIED`（無檔案內容） | `4958a54c5736816d2e9c362e1885a9f45980a284` | — |
| 標章受控下載 | 竄改 `subjectId`／竄改 `sig` | `403 CONTROLLED_DOWNLOAD_SIGNATURE_INVALID` | `403 CONTROLLED_DOWNLOAD_SIGNATURE_INVALID`（無檔案內容） | `4958a54c5736816d2e9c362e1885a9f45980a284` | — |
| 報表 | 平台管理員讀取詳情與實檔 | `200` | `200`（格式、資料列與實檔內容完全一致） | `4958a54c5736816d2e9c362e1885a9f45980a284` | 平台層級報表，未證明租戶對租戶自有報表隔離 |
| 報表 | 授權租戶／第二租戶／未登入 | `403` / `403` / `401` | `403 REPORT_JOB_TENANT_SCOPE_FORBIDDEN` / `403 REPORT_JOB_TENANT_SCOPE_FORBIDDEN` / `401` | `4958a54c5736816d2e9c362e1885a9f45980a284` | 三項皆確認無檔案內容與 JSON 錯誤回應 |

#### 2. 檔案摘要（SHA-256 / 內容）

**正式五案（Case 2／4／5）程式內即時核對**（註：`live-document-acceptance.test.ts` 在通過時不會將單檔位元組數或 SHA-256 hex 明文寫入 `test-report.json`／`execution-log.txt`，本節不挪用舊執行 `51870902718` 之數值充數）：

| 文件 | 編號／路徑 | 程式內斷言結果 | 實測摘要落盤狀態 |
| --- | --- | --- | --- |
| 銀行對帳單 | `acme`／`/artifacts/statements/settlement-statement-tenant-demo-001-2026-03.pdf` | `verify_artifact.py` 斷言 `[*] SHA-256 Match:    PASSED`（`passed`） | 測試通過時未印出位元組數與 SHA-256 hex |
| 租戶發票 PDF | `invoice-7b771541-bdca-4a77-8808-a227b716d09f` | `sha256Hex(bytes) === manifestHash`、重發前後 `manifest_hash` 一致、PDF 含金額／發票編號／租戶文字（`passed`） | 測試通過時未印出位元組數與 SHA-256 hex |
| 標章 PDF | `placard_0f2dca3b-bde5-44e9-9fea-b59997743029` | `sha256Hex(bytes) === manifestHash`、重發／重新整理雜湊一致、PDF 標頭三欄相符（`passed`） | 測試通過時未印出位元組數與 SHA-256 hex |
| 報表實檔 | `JOB-62030ecb-a97c-4218-9ee2-276bb622aded` | `validateReportArtifact` 非空且與重繪結果逐字／逐格一致（`passed`） | 測試通過時未印出格式／位元組數與 SHA-256 hex |

**同次執行（step 29 `shared-dev-artifact-roundtrip.json`）實際落盤摘要與 GCS 物件代次**（儲存桶 `drts-dev-devcc-20260825-remittance-proofs`／`drts-dev-devcc-20260825-document-artifacts`，雲端執行版 `drts-dev-api-00433-msn`，掃描器 `cloud-run-clamd` `https://drts-dev-scanner-r6ykdme3wa-uc.a.run.app`）：

| 文件 | ID / 版本 | 位元組數 | 實測 SHA-256 / `manifest_hash` | GCS Generation | 一致／狀態 |
| --- | --- | --- | --- | --- | --- |
| 乾淨匯款憑證 PDF | `b0414c33-6637-46e9-a25d-429951c03c5d` | `383` | `3fa2665d9708a72ad76b6b66efe4e825a8fcace59be20eef49bfa1c986d5ec24`（上傳＝下載） | `1798706982565070` | **是**（`scan_state: clean`） |
| EICAR 惡意樣本 | `0fed8715-4e0e-4d99-a3a9-0446bc3b336b` | `68` | `275a021bbfb6489e54d471899f7db9d1663fc695ec2fe2a2c4538aabf651fd0f` | `1795398992834897` | 已攔截（`MALWARE_DETECTED`／讀回 `409 REMITTANCE_PROOF_NOT_CLEAN`） |
| 受控標章 PDF | `placard_1238e545-4d7f-4f4d-8f85-6e3d4a2de1d6`（`v-uat-gcs-5b187c18`） | `3402` | `60631a2b827743b685bcc803d8dca660ce5d62f87f48d69e261aa2d92be7d75d`（`manifest_hash`＝下載） | `1798707050984041` | **是**（`hash_matches_manifest: true`） |

#### 3. 獨立公鑰驗簽

| 項目 | 紀錄值 |
| --- | --- |
| 驗簽工具與 SHA-256 | `tests/unit/system-remediation/sr-bank-003/verify_artifact.py`（SHA-256：`a9d0cd24b937eeeac2b548f48bc7f32501368952852b439d1545f4c10d833dde`） |
| 公鑰來源 | GitHub Actions secret（step 17 `Write live public key from secret` `success`，寫入 `SR_LIVE_DOC_LIVE_PUBLIC_KEY_PATH`） |
| 簽章金鑰代號 / 公鑰指紋 | **成品未印出明文**：`live-document-runner.ts` 之 `runIndependentBankVerifier` 僅在驗簽失敗時輸出 `responseKeyId` 與 `publicKeyFingerprint`；且工作流規定 `live_target_origin` 與 `shared_dev_bank_check_origin` 互斥。本節不以舊 run `51870902718` 之金鑰代號與指紋代替本次輸出 |
| 驗簽結束碼 / 狀態 | 案例 2 `passed`（`6298.78 ms`）；`liveSigningGatePassed(verifierOutcome) === true` 強制要求 `exitCode === 0`、`[*] SHA-256 Match:    PASSED`、`[*] Signature Status: SIGNED` 與 `[+] OpenSSL Cryptographic Signature Verification: PASSED (Verified OK)`（**`UNSIGNED` 與下載連結 HMAC 均無法通過此關卡，不算驗簽通過**） |

### 工作階段撤銷、測試租戶清理與機密掃描

| 項目 | 結果與收據 |
| --- | --- |
| 租戶驗收登入（`tenant-session.json`） | `issued=true`、`verified=true`、`revoked=true`、`errors=[]` |
| 第二租戶臨時成員與登入（`receipt.json`） | 租戶 `tenant-sr-live-doc-second-tenant`（角色 `tenant_viewer`）：`outcome=passed`、`commandExitCode=0`、`cleanup: { session: revoked, member: suspended, adminSessions: closed, confirmed: true }` |
| 第二租戶額外清理確認（`cleanup.json`） | `outcome=passed`、`cleanup: { session: not_checked, member: suspended, adminSessions: closed, confirmed: true }` |
| 銀行示範登入兩份（`bank_finance`、`bank_ops_viewer`） | **無法撤銷**：產品對共享 dev 示範登入無撤銷機制（依已知限制照實記錄） |
| 檔案往返步驟（`shared-dev-artifact-roundtrip.json`） | `status=passed`、`missing=[]`；`teardown: { driver_invitation_revoked: true, ops_session_revoked: true }` |
| 解壓成品與日誌機密掃描 | 全部 9 份解壓成品零命中（`unpacked_total_hits: 0`）；`903,917` bytes 完整 job log 零命中（僅出現 30 次既有的服務帳戶網域文字 `drts-dev-runtime@drts-dev-devcc-20260825.iam.gserviceaccount.com`，無 JWT、無私鑰、無 Bearer token、無原始 cookie／簽章 hex、無 API key） |

### 對照原卡 `SR-LIVE-DOC-001` 四個 `required_acceptance` 與 P09 PDF 涵蓋

> **本卡不自行登錄原卡任何驗收鍵。** 以下僅逐項對照本次實跑收據判定足以登錄或仍缺項目，實際登錄與最終裁定交回原卡 `SR-LIVE-DOC-001` 與審查者 `Claude2`。

| 原卡驗收鍵 | 本次實際證據（run `52931274192`） | 判定（足以登錄／仍缺）與原因 |
| --- | --- | --- |
| `authorized_storage_and_signer` | 同次執行取得 step 29 雲端中繼資料（`drts-dev-api-00433-msn`、GCS 雙儲存桶與 `cloud-run-clamd` 掃描器）、三筆 GCS 實檔雜湊與物件代次，以及正式五案發票／標章／報表／已簽章銀行對帳單真實下載與驗證通過 | **足以登錄**（細度註記：正式案 2／4／5 測試通過時未將單檔 SHA-256 明文印入 `test-report.json`，已於上方如實區分） |
| `role_scoped_artifact_download` | 正式五案全部正向下載與銀行四項拒絕、發票跨租戶 `404 NOT_FOUND`、平台標章 API `403 AUTH_REALM_DENIED`、竄改 `subjectId`／`sig` 兩項 `403 CONTROLLED_DOWNLOAD_SIGNATURE_INVALID`、報表三項拒絕（授權租戶／第二租戶 `403`、未登入 `401`）皆同次通過 | **足以登錄（附已知範圍限制，待原卡審查者裁定銀行示範登入）**：保留兩項限制——① 銀行角色採 `shared_dev_demo_login` 不核對真實身分且無法撤銷；② 報表樣本屬平台層級報表，未證明甲租戶讀不到乙租戶自有報表 |
| `independent_signature_verification` | 正式案 2 以未改動 `verify_artifact.py`（SHA-256 `a9d0cd24b937...`）與外部公鑰實際通過 `SIGNED`＋OpenSSL 獨立驗簽關卡，未以 `UNSIGNED` 或下載 HMAC 折抵 | **足以登錄**（細度註記：正式模式通過時未印出 `key_id` 與公鑰指紋明文至成品，若原卡要求明文並列須由原卡審查者另行裁定） |
| `live_candidate_sha` | 同次執行全部回應斷言 `x-drts-candidate-sha=4958a54c5736816d2e9c362e1885a9f45980a284`、step 29 雲端讀回 `drts-dev-api-00433-msn`（`DRTS_CANDIDATE_SHA=4958a54c57...`）、`08:20Z–09:40Z` 無新部署且執行前後公開端點一致 | **足以登錄**（說明：依 Supervisor `08:22Z` 裁定未另送 `ci-integ readonly_dev_metadata` 前後獨立快照；非匿名之 `platform-admin-web` 與 `bank-console-web` 依 `52920803233` 版次、期間無新部署及執行中授權標頭佐證） |
| P09 PDF 實際取回與權限（另列） | 正式案 4 已實測發票 PDF 逾期 `410`、保留 `manifest_hash` 重發下載 `200`、金額／發票編號／租戶文字與跨租戶 `404`；正式案 2 與案 5 亦涵蓋對帳單與標章 PDF 取回與權限 | **PDF 實際取回與權限已涵蓋**；帳單郵件寄達與收件仍由 `SR-LIVE-INVOICE-MAIL-20261007` 處理，推播由各自原卡處理 |

### 交付驗證對照（`§0.7`）

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| `#5023` 三項工具修正核對 | `c79c9d109b`：`live-document-runner.ts`、`live-document-acceptance.test.ts` | run `52902652342` 為 2 過 3 敗 → run `52931274192`（`tool_sha` `db78d580db`）為 5 過 0 敗 0 略過（含案例 2 `6298.78 ms`、案例 4 `908.22 ms`、案例 5 `3305.75 ms`） | `git merge-base --is-ancestor c79c9d109b29ac7b75a3e6edaaf0b336b4ba12ad HEAD` exit `0`；主工作區 .local/sr-live-doc-001-dev-11/offline-prep.json | 報表樣本為 `JOB-62030ecb-a97c-4218-9ee2-276bb622aded`（較 `52902652342` 之樣本新） |
| 正式五案單一部署版實跑 | `live-document-acceptance.yml`（`ref: dev`） | 修正前 `52902652342` 失敗 → 修正後 `52931274192`（部署版 `4958a54c5736816d2e9c362e1885a9f45980a284`）成功，431/431 全過、GCS 往返通過、撤銷與清理確認 | GH Actions run `52931274192`（job `163874457016`）；成品 `18317551600` zip SHA-256 `baf53306fccb24e639003a516f7856f06d8ab84d265c58f337ee6df02995de32`；主工作區 .local/sr-live-doc-001-dev-11/runs/52931274192/SHA256SUMS | 銀行採示範登入；平台層級報表範圍限制；正式模式未印單檔 SHA-256／`key_id`／公鑰指紋明文 |
| 執行後查核與機密掃描 | `postcheck.json`、`secret-scan.json` | 期間無新 `deploy-dev`／`nightly-publish` 或衝突共享工作；解壓 9 檔與 903,917 bytes 日誌零機密命中 | 主工作區 .local/sr-live-doc-001-dev-11/runs/52931274192/postcheck.json 與 secret-scan.json | 無執行前後獨立 `readonly_dev_metadata` 快照 |
| 文件與一致性檢查 | `docs/04-uat/system-remediation-20260906/SR-LIVE-DOC-001.md`（僅改 DEV-11 新節） | 不適用（純文件） | `git diff --check`、`python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD`、`./scripts/ci/check-no-real-institutions.sh` 皆 exit `0`（送交 PR 後再由 hosted CI 驗證） | 待 `Claude2` 獨審與同版 CI |

### 接回位置

本 PR 經 `Claude2` 獨立審查與同版必要 CI 通過並合併 `dev` 後，把 run `52931274192`、成品 `18317551600`（SHA-256 `baf53306fccb24e639003a516f7856f06d8ab84d265c58f337ee6df02995de32`）與上方四項判定交回原卡 `SR-LIVE-DOC-001`，並供 `DOC-LIVE-RUNNER-UPGRADE-20261005` 共用同一份收據，不重複執行。

## SR-LIVE-DOC-001-DEV-10 首次正式五案實跑收據與驗收工具三項修正（2026-12-31）

**本卡唯一一次共享 dev 正式模式送出為 run `52902652342`（無重跑、無部署、無額外寄信），首次實跑五個正式案例結果為 2 過、3 敗、0 略過。** 三項失敗皆源自驗收工具自身缺陷，而非已確認的產品缺陷；本 PR 已在同一分支一併修正該三項缺陷，並在本機以正式條件重現修正前失敗、驗證修正後五案全過（`local_dev_vm`，不計入正式驗收）。**原卡 `SR-LIVE-DOC-001` 的四項 `required_acceptance` 皆仍缺完整共享 dev 證據，本卡不登錄任何原卡驗收鍵，也不以舊執行或本機結果補缺項。**

- Owner：`Gemini2`
- Reviewer：`Claude`
- 分支：`gemini2/sr-live-doc-001-dev-10`（併入最新 `origin/dev` 完整基準 SHA：`7fd27e2a888e781340f209a93becb75718246f7d`）

### 首次正式執行（run `52902652342`）版本與成品

| 項目 | 紀錄值 |
| --- | --- |
| Workflow / Ref | `live-document-acceptance.yml` / `dev` |
| Run / Job | `52902652342`（第 1 次執行，無重跑） / `163780889128` |
| 時間（UTC） | 送出 `2026-12-31T04:37:45Z`；建立 `04:37:47Z`；開始 `04:37:55Z`；結束 `04:55:29Z` |
| 結論 | `failure` |
| 工具版本（`workflow_sha` / `tool_sha`） | `63ab657a659641af2bf43e5c4813f3dce28637df` |
| 部署版本（`candidate_sha`） | `32d444a60dc1db331bd2e1295c9a88a9146f6d7a` |
| 成品 | ID `18304749518`（`live-document-acceptance-32d444a60dc1db331bd2e1295c9a88a9146f6d7a`，29,732 bytes） |
| 成品 zip SHA-256 | `c163042236bc60f22c3f75f25c0b292b3b8a5903ada7fcbec18612d85a81c875` |
| `verify_artifact.py` SHA-256 | `a9d0cd24b937eeeac2b548f48bc7f32501368952852b439d1545f4c10d833dde` |
| 銀行登入來源 / 銀行代碼 / 對帳單 | `shared_dev_demo_login` / `acme` / `/artifacts/statements/settlement-statement-tenant-demo-001-2026-03.pdf` |
| 檔案往返步驟 | `skipped`（未寫入測試資料） |

### 執行前後四服務快照與無衝突窗口

| 快照 | `ci-integ` run / job | 觀測時間（UTC） | 成品 ID | zip SHA-256 | `snapshot.json` SHA-256 |
| --- | --- | --- | --- | --- | --- |
| 執行前 | `52902278932` / `163779664185` | `2026-12-31T04:36:20.255654+00:00` | `18304430862` | `92a3266f887fce79ec6fa75cc3f31d411714e401d1a9930777664889cbec7d27` | `e5205492960c7e2746189821dc10c93708e98d4be599c4be5415355f1264f65b` |
| 執行後 | `52905165886` / `163789151697` | `2026-12-31T05:00:49.325114+00:00` | `18303939402` | `be72fd760655c1c374c124a2c533fdb5f9adbbcdb5bdcdb5ae1f31bc7dea51c3` | `2aa5549c150cd7d8fdd166a04cbe0c846be7f385b05a88ddf39075dd886704fa` |

執行前後四個服務版本與版次完全一致，期間未發生部署或其他衝突共享驗收：

| 服務 | 執行前版次 | 執行後版次 | 部署版本 SHA |
| --- | --- | --- | --- |
| `drts-dev-api` | `drts-dev-api-00427-pgz` | `drts-dev-api-00427-pgz` | `32d444a60dc1db331bd2e1295c9a88a9146f6d7a` |
| `drts-dev-tenant-console-web` | `drts-dev-tenant-console-web-00268-2k9` | `drts-dev-tenant-console-web-00268-2k9` | `32d444a60dc1db331bd2e1295c9a88a9146f6d7a` |
| `drts-dev-platform-admin-web` | `drts-dev-platform-admin-web-00268-zzf` | `drts-dev-platform-admin-web-00268-zzf` | `32d444a60dc1db331bd2e1295c9a88a9146f6d7a` |
| `drts-dev-bank-console-web` | `drts-dev-bank-console-web-00268-hzc` | `drts-dev-bank-console-web-00268-hzc` | `32d444a60dc1db331bd2e1295c9a88a9146f6d7a` |

窗口核對：最近一次 `deploy-dev` 為 run `52742985867`（`2026-12-30T12:59:24Z` 結束）；最近一次 `nightly-publish` 為 run `52730516097`（`2026-12-30T10:27:13Z` 結束）；執行期間衝突執行清單為空（`[]`）。

### 既有發票與樣本紀錄

| 項目 | 紀錄 |
| --- | --- |
| 租戶 | `10000000-0000-0000-0000-000000000201` |
| 發票編號（重用既有，未觸發開立） | `invoice-7b771541-bdca-4a77-8808-a227b716d09f` |
| 是否來自 run `52149259229` | **是**，吻合 `52149259229` 的 `travel_group` 案例 |
| 發票期間 | `2026-12-27T18:19:22.086Z` 至 `2026-12-27T18:21:54.205Z` |
| 發票金額與內容摘要 | `TWD 0.00`（`amountMinor: 0`），6 列明細；非草稿（由 `live-document-samples.mjs` 的 `isUsableInvoice()` 驗證，取樣日誌未另記精確狀態字串） |
| 標章樣本 | `placard_0f2dca3b-bde5-44e9-9fea-b59997743029` |
| 報表樣本 | `JOB-b4793d57-74f5-4ee5-8b8d-896a03e5ffb1`（`six_month_operations_summary`，PDF） |
| 簽章連結到期時間（UTC） | `2026-12-31T04:54:27.304Z`（已自然逾期後才進入五案） |

### 清理收據與既有已知限制

| 項目 | 結果與收據 |
| --- | --- |
| 租戶驗收登入 | `tenant-session.json`：`issued=true`、`verified=true`、`revoked=true`、`errors=[]` |
| 第二租戶臨時成員與登入（執行內清理） | `receipt.json`（租戶 `tenant-sr-live-doc-second-tenant`，角色 `tenant_viewer`）：`session=revoked`、`member=suspended`、`adminSessions=closed`、`confirmed=true` |
| 第二租戶清理作業（額外確認） | `cleanup.json`：`session=not_checked`、`member=suspended`、`adminSessions=closed`、`confirmed=true` |
| 銀行示範登入兩份（`bank_finance`、`bank_ops_viewer`） | **無法撤銷**：共享 dev 示範登入產品無撤銷機制，且不會核對身分，不能證明正式登入會核發正確角色 |
| 報表案例範圍限制 | 所選為不屬於任一租戶的平台層級報表，僅能證明租戶讀不到平台報表，不能證明甲租戶讀不到乙租戶自己的報表 |
| 機密掃描 | 解壓成品目錄掃描零洩漏（`unpacked_artifacts_hits: 0`）；`job.log` 僅出現既有的服務帳戶網域文字（無 JWT、無簽章 hex、無原始 cookie） |

### 五個正式案例逐案結果（run `52902652342`）

全套測試 424 項中 **421 passed / 3 failed / 0 skipped**；五個正式案例結果為 **2 passed / 3 failed / 0 skipped**：

| # | 正式案例名稱（不可更名） | 狀態 | 耗時 | 實際結果與未執行到之子步驟 |
| --- | --- | --- | --- | --- |
| 1 | `checks for missing evidence sessions and requires non-zero exit if any are missing without injecting identity` | `passed` | 0.13 ms | 通過 |
| 2 | `downloads a real bank statement and requires SIGNED status and candidate SHA match` | `failed` | 5003.90 ms | **逾時**（`Test timed out in 5000ms`），**驗簽結果未知**；不得推論為通過或以舊 run 折抵 |
| 3 | `rejects bank_ops_viewer from accessing bank statements with business denial and rejects forged sessions` | `passed` | 311.16 ms | 通過（採 `shared_dev_demo_login`，限制見上） |
| 4 | `tenant invoice download/reissue via authorized metadata` | `failed` | 72.33 ms | 失敗：`AssertionError: expected 401 to be 410`。受控下載連結 `/api/downloads/...` 將 Google ID token 放入 `authorization: Bearer`，被 `BootstrapAuthGuard.populateOpenRouteIdentity` 誤驗回 `401 JWT_INVALID`。重發下載、`TWD 0.00` PDF 金額與租戶文字核對、跨租戶 `404 NOT_FOUND` **均未執行到** |
| 5 | `placard and report download via authorized metadata` | `failed` | 2130.09 ms | 失敗：`report-validator.ts:58` 的 `six_month_operations_summary — JOB-b4793d57-74f5-4ee5-8b8d-896a03e5ffb1` PDF 文字不符。`deepToCamelCase` 將 `complaints_by_category` 內原始鍵（`fare_dispute`、`driver_service`、`lost_and_found`）改寫為 camelCase，導致重繪 PDF 文字與原檔不一致。標章過期 `410`、重發下載與六項拒絕檢查 **均未執行到** |

### 驗收工具三項修正與同目錄直連 API 清查

不改產品程式、不改 `.github/workflows/live-document-acceptance.yml`、不改五個正式案例名稱、不改 `deepToCamelCase` 共用規則：

1. **明確案例時限（90 秒）**：在 `live-document-runner.ts` 匯出 `LIVE_CASE_TIMEOUT_MS = 90_000`（4 × 90 s = 360 s ≤ 工作流程 `SECOND_TENANT_TIME_LIMIT_SECONDS=480`），並傳入 `live-document-acceptance.test.ts` 四個會連線的正式案例；移除 `local-stack-acceptance.mjs` 的 `--testTimeout=30000`（外層 watchdog 同步調為 `480000` ms），讓兩個入口使用同一組時限。
2. **受控下載 Google 身分標頭**：在 `live-document-runner.ts` 新增共用 `buildControlledDownloadHeaders(apiIdToken)`，只將 Google ID token 放入 `x-serverless-authorization`，絕不放 `authorization`。套用於案例 4（發票 `apiHeaders`）、案例 5（標章 `apiHeaders`），並作為 `verifyPlacardAndReportRejections` 內竄改 `subjectId`／`sig` 兩項檢查的預設標頭。後台網站（租戶／平台／銀行主控台）標頭維持不變。
3. **報表解碼保留 `complaintsByCategory` 原始鍵**：在 `live-document-runner.ts` 新增內部函式 `decodeReportWireValue`，僅在 `decodeReportJobDetailWire` 內遇到 `complaintsByCategory` 純物件時淺拷貝保留原始鍵與鍵序，其餘欄位照舊轉 camelCase；`deepToCamelCase` 與 `snakeToCamelCase` 維持不變。

**同目錄直連 API 標頭清查結果**（`tests/e2e/system-remediation/sr-live-doc-001/`）：

- `live-document-acceptance.test.ts`：案例 4 與案例 5 的 `/api/downloads/` 直連已改用 `buildControlledDownloadHeaders(apiIdToken)`；四處銀行後台、兩處租戶後台與一處平台後台標頭屬 Web BFF 呼叫，維持原狀。
- `live-document-runner.ts`：`/api/auth/token` 使用 `x-drts-google-id-token`；`/api/auth/session` 與 `/api/auth/logout` 使用租戶 bearer token；`/api/platform-admin/placards` 使用 `buildDirectApiSessionHeaders`；兩處竄改標章下載檢查改預設使用 `buildControlledDownloadHeaders(apiIdToken)`。
- `live-document-samples.mjs`：直連 API 發票清單與開立使用 `buildDirectApiSessionHeaders`（`x-serverless-authorization` + `authorization: Bearer <tenantSession>`）；Web BFF 清單維持 `consoleHeaders`。
- `shared-dev-artifact-roundtrip.mjs`：已有註解與 `buildApiHeaders` 規定 `@OpenRoute()` 下載只送 `X-Serverless-Authorization`，無誤放。
- `shared-dev-bank-check.mjs`：僅呼叫銀行後台 Web origin，無直連 API `/api/downloads/`。

### 本機正式條件重現與修正後驗證（`§0.7` 交付驗證對照）

本機驗證環境為 `local_dev_vm`（基準 SHA `7fd27e2a888e781340f209a93becb75718246f7d`，`official_acceptance_satisfied: false`）。`local-stack-acceptance.mjs` 已同步補上合成 `SR_LIVE_DOC_ID_TOKEN_API`、`2026-02` 零元發票（`TWD 0.00`）、含底線投訴類別（`fare_dispute`、`driver_service`）的 `six_month_operations_summary` PDF，並移除 `--testTimeout=30000`；原有 CSV 負例保留於單元測試。

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| 案例 2 時限逾時 | `live-document-runner.ts`（`LIVE_CASE_TIMEOUT_MS`）、`live-document-acceptance.test.ts`、`local-stack-acceptance.mjs` | 本機 `dev10-pre-fix-repro` 於 `5064.87 ms` 逾時（`5000ms`）→ `dev10-post-fix-verify` 通過（`2885.50 ms`，時限 `90_000 ms`） | `node tests/e2e/system-remediation/sr-live-doc-001/local-stack-acceptance.mjs`（SHA `7fd27e2a888e781340f209a93becb75718246f7d`）：前 exit `1`（2 過 3 敗 0 略過）→ 後 exit `0`（5 過 0 敗 0 略過）；主工作區 `.local/sr-live-doc-001-dev-10/local-repro/` | 共享 dev `52902652342` 驗簽結果仍未知，待第二次正式執行 |
| 案例 4／5 直連 API `401` | `live-document-runner.ts`（`buildControlledDownloadHeaders`、`verifyPlacardAndReportRejections`）、`live-document-acceptance.test.ts` | 本機 `dev10-pre-fix-repro` 案例 4 回 `401`（預期 `410`）且 `BootstrapAuthGuard` 單測拋 `JWT_INVALID` → `dev10-post-fix-verify` 案例 4 通過（`410`、重發下載、`TWD 0.00` PDF 金額與租戶文字、跨租戶 `404`） | 同上；單測 `live-document-runner.test.ts`（exit `0`） | 共享 dev 實際重發下載與跨租戶 `404` 待第二次正式執行 |
| 案例 5 報表類別鍵名改寫 | `live-document-runner.ts`（`decodeReportWireValue`、`decodeReportJobDetailWire`；未動 `deepToCamelCase`） | 本機 `dev10-pre-fix-repro` 與單測皆重現 `fare_dispute`/`driver_service` 被轉成 `fareDispute`/`driverService` 導致 PDF 文字不符 → `dev10-post-fix-verify` 案例 5 通過（含 `six_month_operations_summary` PDF、標章到期 `410`、重發下載與六項拒絕檢查） | 同上；單測 `local-stack-acceptance.test.ts` 保留全部 CSV 負例並新增 PDF 正反例（exit `0`） | 共享 dev 實際標章到期、拒絕檢查與 PDF 比對待第二次正式執行 |
| 本機整套秘密掃描與環境清理 | `local-stack-acceptance.mjs`（`secrets` 含合成 `SR_LIVE_DOC_ID_TOKEN_API`） | `local-repro/` 四份輸出經正規式掃描零命中；執行後無殘留容器與本機服務；`git` 追蹤檔 `next-env.d.ts` 已自動還原 | `SHA256SUMS` 記錄於主工作區 `.local/sr-live-doc-001-dev-10/local-repro/SHA256SUMS`：`pre-fix-evidence.json`（`4d2dfc25192a4933840d03dafa4c6e150fa0cda11d05d39c4470466ee184651e`）、`post-fix-evidence.json`（`2348ee8a2ec142287ffbb0fb839a7f81c229c1df58dbed241482255cf99218ad`） | 本機 `platform-admin-web` 關閉 IAP，不能證明正式 IAP 登入 |
| `52902652342` 原始收據與前後快照 | 主工作區 `.local/sr-live-doc-001-dev-10/` | 完整保存 `run-meta.json`、`failure-diagnosis.json`、`repro/`、`metadata/pre-52902278932/`、`metadata/post-52905165886/`、`unpacked/` 與 `SHA256SUMS` | 見上方 run `52902652342` 各表 | 只記摘要與雜湊，原始檔不進版本庫 |

### 對照原卡 `SR-LIVE-DOC-001` 四個 `required_acceptance`

**四項皆仍缺完整正式證據，本卡不登錄任何原卡驗收鍵。**

| 原卡驗收鍵 | 已取得（run `52902652342`） | 仍缺（需第二次正式執行） |
| --- | --- | --- |
| `authorized_storage_and_signer` | 執行前後四服務版本與版次固定為 `32d444a60dc1db331bd2e1295c9a88a9146f6d7a` | 銀行對帳單逾時未取得 `SIGNED` 證據；發票與標章未下載成功；報表未通過文字比對；檔案往返步驟略過 |
| `role_scoped_artifact_download` | 案例 3 通過（銀行檢視者、竄改角色、偽造與空白登入皆拒，但使用示範登入） | 跨租戶發票 `404` 未執行到；報表兩個租戶 `403`／未登入 `401`／平台標章清單 `403`／竄改標章連結 `403` 均未執行到 |
| `independent_signature_verification` | 無（案例 2 在 `5003.90 ms` 逾時，**驗簽結果未知**） | 正式案例執行 `verify_artifact.py` 與指定公鑰驗簽並回傳 `SIGNED` 通過；不以舊 run `51870902718` 或本機結果折抵 |
| `live_candidate_sha` | 快照 `52902278932` 與 `52905165886` 確認四服務前後同為 `32d444a60dc1db331bd2e1295c9a88a9146f6d7a` | 案例 2 逾時、案例 4／5 未跑完，缺五案全部回應的 `x-drts-candidate-sha` 完整核對 |

### 接回位置

本 PR 經 `Claude` 獨立審查與同版必要 CI 通過並合併 `dev` 後，交回 Supervisor，由原卡 `SR-LIVE-DOC-001` 以合併後的新工具版本進行第二次共享 dev 正式執行；收據由 `DOC-LIVE-RUNNER-UPGRADE-20261005` 共用。

## SR-LIVE-DOC-001-DEV-9 正式文件驗收失敗原因核實（2026-12-26）

**run `51895070684` 失敗，原因是驗收租戶在 12 個已結束的月份都沒有可開票行程，不是取樣程式的缺陷。** 五個正式案例都沒有執行，四個驗收鍵仍缺正式證據。這次執行沒有建立發票，臨時登入也已撤銷。本卡沒有改程式，也沒有補跑：在 2027-01-01 00:00 UTC 之前，同一版本補跑只會得到相同結果。Owner `Claude`，Reviewer `Pi`。

### 執行與版本

run `51895070684`，第 1 次執行，job `160445219567`，2026-12-26T04:24:51Z 至 04:26:28Z，結論 `failure`。成品 `17891627266`，SHA-256 `f0b33d979e4cec41b1dc183fc09f7a33bd449dd976390318adc9cae0becf2f01`，下載後重算相符。

| 項目 | 版本 | 依據 |
| --- | --- | --- |
| 工具 | `20cc24bd5242acf941e9038bc8c5e80190dd4377` | `run-status.json` 的 `tool_sha`。含 DEV-8 的 #4742；取樣程式、測試與工作流到本卡基準 `2152c0cafb0658a3c8d63bbd3a1e45bc120fd0fc` 都沒有變動 |
| API | `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef` | 每次產生發票的回應都核對 `x-drts-candidate-sha`，不符就停止 |
| 租戶後台 | 同上 | 發票清單的回應標頭 |
| 平台後台 | 同上 | 標章與報表清單的回應標頭 |
| 銀行後台 | 同上 | 示範登入的回應標頭，`bank-login.json` |

四個服務的版本都在同一次執行中讀回，沒有借用其他執行的結果。部署來源是 `deploy-dev` run `51767835731`，2026-12-25T13:35:32Z 結束，到 2026-12-26T05:25Z 沒有新的部署。

### 失敗分類

第一個錯誤出在找文件樣本的步驟：

```text
Placard placard_0f2dca3b-bde5-44e9-9fea-b59997743029: product link expires at 2026-12-26T04:41:09.369Z.
Report JOB-6c040161-ec6f-4094-81c8-2465d3d0c20c: completed, with rows.
::error::Missing: a tenant invoice with a manifest hash and a download link (0 listed). None was made: no eligible trips in the closed months asked for (2026-11, 2026-10, 2026-09, 2026-08, 2026-07, 2026-06, 2026-05, 2026-04, 2026-03, 2026-02, 2026-01, 2025-12).
```

之後的案例檢查關卡也失敗，但那只是因為沒有測試報告，不是另一個缺陷。

用同一份取樣程式離線重放各種回應，六類原因各印出不同的訊息，離開碼都是 1：

| 可能原因 | 判定 | 取樣程式遇到時會印出 |
| --- | --- | --- |
| 沒有合格行程 | **是**，重放結果與正式記錄逐字相同 | `None was made: no eligible trips in the closed months asked for (…)` |
| 權限不足 | 不是 | `… refused this run's identity: HTTP 403 (…)` |
| 版本不符 | 不是 | `… runs version …, not the candidate …` |
| 請求結果不明 | 不是 | `No invoice is listed for … after an unclear answer (…)` |
| 文件缺欄 | 不是 | `… was made for …, but it has no manifest hash or download link` |
| 產品以其他理由拒絕 | 不是 | `… did not make an invoice for …: HTTP 400 (VALIDATION_ERROR)` |

### 已查月份與筆數

租戶 `10000000-0000-0000-0000-000000000201`：

| 範圍 | 結果 |
| --- | --- |
| 現有發票 | 0 張。API 只有一個執行個體，清單不會因個體不同而漏列 |
| 2025-12 至 2026-11，共 12 個月 | 每月可開票行程 0 筆 |
| 2026-12 | **未查**。當月尚未結束，工具不會要求開票，所以不知道有沒有行程 |

取樣程式只有收到狀態 400、代碼 `VALIDATION_ERROR`、文字完全相符且版本正確的回應，才會記成「沒有行程」。產品讀資料庫失敗時回的是另一個錯誤（503），不會混進來。

核對過的兩類共享 dev 自動化流程都沒有替這個租戶完成行程，與上面的結果一致：

- 每次部署的操作驗收只建立、修改、取消訂單，或把訂單送到人工派車頁，沒有完成行程的步驟。
- R14 旅程有完成行程，但訂單屬於 `tenant-demo-001`。run `51599072036` 與 `51819101783` 的收據都是如此，後者的行程在 2026-12-25T17:27:31Z 完成。

本卡沒有讀共享 dev 的資料庫，也沒有取得 11 月以前的旅程收據，它們已過保存期。

### 產生與清理

| 項目 | 結果 |
| --- | --- |
| 建立的發票 | 沒有。產品在寫入發票與檔案之前就回覆沒有行程；取樣程式若建立發票會留下 `made by this run` 記錄，這次沒有 |
| 結果不明的請求 | 沒有，因此沒有需要追查或重送的請求 |
| 租戶驗收登入 | 已簽發、驗證並撤銷 |
| 第二租戶的臨時成員與登入 | 這次沒有建立。清理步驟查無該成員，`confirmed: true`；停用成員的流程因此未驗證 |
| 清理用的平台管理登入 | 已關閉 |
| 銀行示範登入兩份 | 產品沒有撤銷機制。日誌與成品掃描沒有找到登入權杖 |
| 檔案往返步驟 | 略過，沒有寫入測試資料 |

### 文件可取得性與角色權限

「本次」指 run `51895070684`。旁證都來自同一部署版本，但不是正式案例，不能抵算。

| 文件 | 本次是否有樣本 | 本次下載與權限 | 同版旁證 |
| --- | --- | --- | --- |
| 租戶發票 | **沒有** | 未執行：下載、P09 的 PDF 內容、過期 410、跨租戶 404 都缺件 | 無 |
| 標章 | 有，連結到期時間可讀 | 未執行：下載、過期 410、竄改 403 都缺件 | 無 |
| 報表 | 有，已完成且有資料列 | 未執行：下載與兩個租戶的 403 都缺件 | run `51819101783`：營運報表的 CSV、XLSX、PDF 下載成功，沒有報表權限的車隊身分讀取回 403 |
| 銀行對帳單 | 對帳單編號已提供 | 未執行：下載、驗簽與角色拒絕都缺件 | run `51870902718`：驗簽通過，檢視者、竄改角色與偽造登入都回 403 |

部署 run `51767835731` 的操作驗收另有車隊文件的旁證：15 份 PDF 與圖片實際上傳、掃描並下載，讀回的雜湊相符；非授權角色都被拒絕。它不含發票、標章與報表。

### 五個正式案例

應執行 5 項，實際執行 0 項，通過 0 項。

| 案例 | 結果 |
| --- | --- |
| 必要登入與輸入齊備 | 未執行 |
| 銀行對帳單下載，`SIGNED` 且獨立驗簽通過 | 未執行 |
| `bank_ops_viewer`、竄改角色與偽造登入都被拒絕 | 未執行 |
| 租戶發票下載與過期重發，跨租戶讀取回 404 | 未執行，缺發票樣本 |
| 標章與報表下載，跨租戶讀取報表回 403 | 未執行 |

五案在同一個測試步驟，缺任何一種樣本就全部不跑。

### 對照原卡四個驗收鍵

| 原卡驗收鍵 | 已核實 | 仍缺 |
| --- | --- | --- |
| `authorized_storage_and_signer` | **儲存**：API 使用 GCS 儲存桶 `drts-dev-devcc-20260825-document-artifacts`，執行身分為 `drts-dev-runtime@drts-dev-devcc-20260825.iam.gserviceaccount.com`（快照 run `51871182226`，版本相同）。**簽署**：銀行後台回應的金鑰代號為 `drts-dev-bank-20261010` | 發票、標章與報表從這個儲存桶下載的正式證據。檔案往返會寫入測試資料，本卡沒有明確授權，所以沒有執行 |
| `role_scoped_artifact_download` | 只有上表的旁證 | 五案中的各角色下載與拒絕。銀行兩個角色來自示範登入，不核對身分，能否採用由原卡審查者決定 |
| `independent_signature_verification` | 獨立銀行檢查 run `51870902718`：對帳單 `settlement-statement-tenant-demo-001-2026-03`，SHA-256 `28419c3da615ad9d6d7887cd7e3761247ac234c3dc76303d56fdf6f1bd827049`；公鑰指紋 `398dec186a2a68eef037ef3d24819aeffcbed9b65abf506dd18e597b9196bb0c`；`verify_artifact.py` 離開碼 0，狀態 `SIGNED`。下載連結的 HMAC 沒有計入 | 正式驗簽案例。該檢查的工具版本是 `5aa3009506ccc9191984a34dd0aea4b3f2de5449`，收據寫明 `official_acceptance_satisfied: false` |
| `live_candidate_sha` | 上方版本表 | 五案對每個回應的版本核對 |

原規格 `ffbef55066ee3f6a3568df140df697515ee1a726` 的 C15 P09 要求 PDF 檔案可取回，並有推播、郵件的實際收件證據。本卡只涵蓋 PDF；發票 PDF 仍未取回，P09 義務不變。推播與郵件由各自的原卡處理。

### 為什麼沒有補跑，下次需要什麼

2026-12-26T05:25Z 查核時，沒有部署或其他共享驗收在執行，API 與租戶後台仍是同一版本。缺的是合格行程：現在才完成的行程算在 2026-12，工具要等該月結束才會要求開票。因此沒有送出新的執行，也沒有另外取得版本快照。

下次送出前要同時成立：

1. 租戶 `...0201` 至少有一筆已完成的 `business_dispatch` 行程，且完成月份已結束。若行程在 2026 年 12 月完成，最早可在 2027-01-01 00:00 UTC 後送出。
2. 沒有部署、其他共享驗收或同身分的執行，且四個服務的新快照是同一版本。
3. 原卡同意再送出一次。

第 1 項**需要原卡決定**。建議由獲得授權的共享 dev 旅程，以這個租戶實際訂車、派車並完成行程；取樣程式與工作流都不用改。另一個作法是讓驗收登入改用已有行程的 `tenant-demo-001`，但要新增身分授權，不建議。

### 對照本卡驗收項

原始檔案都在主工作區 `.local/sr-live-doc-001-dev-9/`，不進版本庫。

| 驗收項 | 結果 | 證據 |
| --- | --- | --- |
| 核對 run `51895070684` 的錯誤、版本、樣本與清理，保留去識別證據 | 完成 | `run-51895070684/` |
| 逐項判定四類文件的可取得性與角色權限，未執行者維持缺件 | 完成 | 上方文件表；`r14-51819101783/`、`deploy-51767835731/` |
| 若有取樣缺陷，先重現再修正 | 不適用，沒有缺陷。六類原因的離線重放與正式記錄相符；既有取樣測試 92 項、關卡測試 61 項通過 | `.local/sr-live-doc-001-dev-9/tools/classify-probe.mjs`、`classify-probe.json`、`samples-test.log`、`gate-test.log` |
| 條件成立時完成五項正式案例 | **未達成**。缺合格行程，條件不成立 | 上方「為什麼沒有補跑」 |
| 保留四個驗收鍵與 P09 義務，經獨審與同版 CI | 四鍵與 P09 都未登錄；獨審與 CI 在交接後進行 | PR 與 GitHub 紀錄 |

### 候選退修紀錄

候選 `052107b672110a545cade0900bc5323288754117` 已由 Pi 核准，但 CI run `51903402948` 的 `Canonical consistency`（job `160477140285`）失敗：上表把離線重放腳本寫成倉庫根目錄的路徑，而它只在 `.local/`，不進版本庫。現已改成完整位置。只改這處引用並新增本節，事實與判定不變。

2026-12-26T06:40Z 再查一次：沒有新的部署或正式驗收執行，兩張原卡也沒有新的決定，所以仍不補跑。

### 接回位置

合併後把完整合併 SHA、run `51895070684`、成品雜湊與上方「下次需要什麼」回報 `SR-LIVE-DOC-001` 與 `DOC-LIVE-RUNNER-UPGRADE-20261005`。兩張原卡的候選、獨審與驗收鍵都沒有變更。

## SR-LIVE-DOC-001-DEV-8 共享 dev 正式文件驗收實跑（2026-12-26）

**獨立銀行檢查通過；正式模式失敗，五個正式案例都沒有執行。** 正式模式停在找文件樣本：共享 dev 的驗收租戶一張發票都沒有。正式模式只送出這一次，沒有重跑。標示「未執行」的欄位沒有結果，不得引用為證據。本卡只收證與寫文件，不改程式、不部署，也不登錄原卡的驗收鍵。Owner `Claude`，Reviewer `Gemini`。

### 版本

| 項目 | 完整 SHA | 來源 |
| --- | --- | --- |
| 工具版本（`workflow_sha`） | 兩次執行都是 `5aa3009506ccc9191984a34dd0aea4b3f2de5449` | 送出時的 `origin/dev`，須含 `0119c3648e9eea6b7c36bb704797a6556ef7e856` |
| 部署版本（`candidate_sha`） | 兩次執行都是 `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef` | 送出當時的共享 dev 讀回，部署 run `51767835731` |

`live-document-acceptance.yml` 在獨立銀行檢查與正式模式都取出 `github.sha`，並要求它在 `origin/dev` 的歷史中。部署版另以每個回應的 `x-drts-candidate-sha` 核對 `candidate_sha`。

### 送出前查核

| 查核 | 獨立銀行檢查 | 正式模式 |
| --- | --- | --- |
| 查核時間（UTC） | 2026-12-26T00:28:22Z 至 00:28:31Z，00:28:31Z 送出 | 2026-12-26T00:33:03Z 至 00:33:09Z，00:33:09Z 送出 |
| 部署執行中或排隊 | 沒有。最近一次 `deploy-dev` 為 run `51767835731`，2026-12-25T13:35:32Z 成功結束 | 沒有，最近一次同左 |
| 其他共享驗收執行中或排隊 | 沒有。查核前後各掃描一次；當時另有兩個手動觸發的 `ci-integ`，其中會動到共享 dev 的工作都已結束 | 沒有，查法同左；R14 旅程與本卡銀行檢查都已結束 |
| R14 續期 B 段已結束並留下結果 | 已結束，見下方說明 | 已結束，見下方說明 |
| 銀行後台、API、租戶後台、平台後台為同一版本 | 是，都是 `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef`。快照 run `51868940276`，讀回時間 00:15:17Z，成品 `17881201831`，SHA-256 `4d81170fc6f8f43146c4bc314944a941cf1ee546a4c67ca557ea8e1b9d14558f` | 是，版本同左。快照 run `51871182226`，讀回時間 00:32:44Z，成品 `17880983641`，SHA-256 `2609fbcc3f97fa79e42e256bafcb342f7c28af34ad99ecaeb063802af812773f` |

API 與租戶後台由公開回應標頭讀回。銀行後台與平台後台不開放匿名存取，匿名請求回 403 且沒有版本標頭，因此每次送出前另以 `ci-integ.yml` 的 `readonly_dev_metadata` 讀回四個服務。該工作只讀雲端設定，不呼叫產品網址，任一服務的版本不符就失敗。兩次送出各用一份新快照：快照不得超過 90 分鐘，之後不得有新的部署；正式模式的快照須在銀行檢查結束後讀取。run `51846716282` 在 2026-12-25T21:18:30Z 的快照只用來確認輸出格式，不作為送出依據。

兩份快照所在的 `ci-integ` 執行各有結論，與快照無關，見下方「快照所在的 CI 執行」。

R14 續期 B 段為 run `51868383202`，2026-12-26T00:05:30Z 送出。旅程 job `160359359747` 於 00:06:07Z 至 00:09:32Z 執行，結論為 `failure`，並留下成品 `17880554310`（SHA-256 `2dabd232d42334ec5835bffc3986be5fd23d54427b912371c3efb9af85791784`）。收據中的七個清理步驟都是 `cleaned`，執行前後五個服務都是 `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef`。本卡只確認它已結束並留下結果；失敗原因由 R14 原卡判讀。

### 獨立銀行檢查

**通過。** run `51870902718`，job `160367633762`，2026-12-26T00:28:41Z 至 00:30:35Z，結論 `success`。只送出一次。

| 項目 | 結果 |
| --- | --- |
| 銀行代碼與對帳單 | `acme`，`settlement-statement-tenant-demo-001-2026-03`（18,920 bytes，SHA-256 `28419c3da615ad9d6d7887cd7e3761247ac234c3dc76303d56fdf6f1bd827049`） |
| 獨立驗簽 | `verify_artifact.py` 離開碼 0；狀態 `SIGNED`，簽章與內容雜湊都相符 |
| 公鑰 | 回應的金鑰代號為 `drts-dev-bank-20261010`；驗證用公鑰的 SHA-256 指紋為 `398dec186a2a68eef037ef3d24819aeffcbed9b65abf506dd18e597b9196bb0c`，並以它驗過簽章，兩者成對 |
| `bank_ops_viewer`、竄改角色、偽造登入 | 三者都回 403 `FORBIDDEN`，回應不含檔案內容，版本都是 `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef` |
| 收據成品 | `17881612885`，SHA-256 `978d5eda595b269803ebd88bee0eb516911185aa3e6595d0fb67b408715fd9b8` |
| 紀錄成品 | `17881912143`，SHA-256 `dae423d8c20f0f63dacb3324a227274dd3158bd1cc5dfebfebfd5c6f8728d1ef` |

同一 run 的離線測試 380 項通過、5 項略過。略過的就是五個正式案例，所以這次通過不算正式驗收；收據也寫明 `official_acceptance_satisfied: false`。

舊 run `51760018513` 綁定部署版 `1e57a54869ea6a17f5418d46a9ce986a2087b65e`，五個正式案例全部略過。它只用來預先了解銀行代碼與對帳單編號，不補足本節任何缺項。

### 正式模式

**失敗。** run `51871442058`，job `160369363015`，2026-12-26T00:34:01Z 至 00:35:21Z，結論 `failure`，第 1 次執行，沒有重跑。

| 項目 | 結果 |
| --- | --- |
| 工具版本與部署版本 | `5aa3009506ccc9191984a34dd0aea4b3f2de5449`；`a8a8440a91ed3a017dd55e4f47660e9f7bf948ef` |
| 成品 | `17881319904`，SHA-256 `7a7e507200b6ba4efb52948e0cfedb6a17ddf8575c38ffa290ab92babb39b8be`，下載後重算相符 |
| 示範登入 | 成功，`bank_finance` 與 `bank_ops_viewer` 都取得登入 |
| 租戶驗收登入 | 已簽發並驗證，租戶 `10000000-0000-0000-0000-000000000201` |
| 找文件樣本 | **失敗**，00:34:59Z 至 00:35:08Z。這是第一個錯誤，後面的步驟因此沒有執行 |
| 五個正式案例所在的測試步驟 | 略過 |
| 案例檢查關卡 | 失敗，因為沒有測試報告。這是前一步失敗的結果，不是另一個缺陷 |
| 檔案往返步驟 | 略過，沒有在共享 dev 寫入測試資料 |

#### 停在哪一步

樣本步驟的三行紀錄：

```text
Placard placard_0f2dca3b-bde5-44e9-9fea-b59997743029: product link expires at 2026-12-26T00:50:04.540Z.
Report JOB-6c040161-ec6f-4094-81c8-2465d3d0c20c: completed, with rows.
::error::Missing: a tenant invoice with a manifest hash and a download link (0 listed).
```

**缺的是租戶發票；標章與報表都有可用的樣本。** 腳本先檢查回應狀態、版本與清單格式，都通過才會印出這句錯誤，所以能排除其他原因：

| 可能原因 | 判定 | 依據 |
| --- | --- | --- |
| 樣本缺失 | **是** | 發票清單回 200，內容是 0 筆 |
| 存取拒絕 | 不是 | 401 或 403 會印出 `refused this run's identity` |
| 版本不符 | 不是 | 會印出 `runs version …, not the candidate`。清單回應只能核對主控台的版本；API 版本由清理步驟另外讀回，見下方 |
| 連結時效 | 不是 | 有發票才會讀到期時間，這次沒有走到；標章連結的到期時間可讀，但因缺少發票，沒有進入等待 |

#### 缺件原因與重現

產品只列出 `billing.phase1_tenant_invoices` 的發票，唯一會新增資料的是產生發票的 API（`POST /api/tenant/invoices/generate`），而它要求該租戶在已結束的月份有可開票行程。示範種子 `S0002` 為同一租戶寫入的發票在另一張表 `billing.tenant_invoices`，產品不讀。因此只載入種子的環境，發票清單一定是空的。

在開發機以拋棄式 PostgreSQL 重現，用的是正式 migration、正式種子、正式的帳務服務與本次的樣本腳本。帳務模組、種子與 migration 在部署版本和工具版本之間沒有差異。標章與報表清單以固定內容代替。

| 情境 | 結果 |
| --- | --- |
| 載入種子後直接找樣本 | `billing.tenant_invoices` 1 筆、`billing.phase1_tenant_invoices` 0 筆；離開碼 1，錯誤與上方逐字相同 |
| 對該租戶最近 12 個已結束的月份各呼叫一次產生發票的服務 | 全部回 400 `No eligible trips found for the requested billing period.` |
| 對照組：產品的表多一筆該租戶的發票 | 離開碼 0，三個輸入都寫出 |

樣本腳本既有的 53 項測試也全部通過，其中包括 401、403、版本不符與到期時間無法讀取。重現腳本與輸出在 `repro/`。

本卡沒有讀共享 dev 的資料庫，所以不能斷定那裡是否有可開票的行程。目前能確定的是：清單為 0 筆，而工具只讀不建，驗收前也沒有任何步驟保證發票存在。

再次執行正式模式前，須先讓驗收租戶經產品流程產生一張發票。`live-invoice-mail-acceptance.yml` 對同一租戶已有「選用既有發票，沒有就呼叫產生 API」的作法，可以參考；它在沒有可開票行程時同樣會停止。補樣本與再次送出都不在本卡範圍，由原卡與 `DOC-LIVE-RUNNER-UPGRADE-20261005` 決定。

#### 五個正式案例

| 案例 | 結果 | 這個案例查什麼 |
| --- | --- | --- |
| 必要登入與輸入齊備 | 未執行 | 缺任何一項登入或輸入就失敗，不代填身分 |
| 銀行對帳單下載，`SIGNED` 且獨立驗簽通過 | 未執行 | 以 `bank_finance` 下載回 200，再由 `verify_artifact.py` 用公鑰驗簽 |
| `bank_ops_viewer`、竄改角色與偽造登入都被拒絕 | 未執行 | 四種請求都要回 403 `FORBIDDEN`：檢視者下載、檢視者以網址參數改成 `bank_finance`、偽造簽章的登入、空白登入 |
| 租戶發票下載與過期重發，跨租戶讀取回 404 | 未執行，缺發票樣本 | 過期連結回 410；重發後內容雜湊不變，PDF 內的金額、發票編號與租戶相符；第二租戶讀同一張發票回 404 `NOT_FOUND` |
| 標章與報表下載，跨租戶讀取報表回 403 | 未執行 | 過期標章回 410，重發後可下載；兩個租戶讀報表都回 403 `REPORT_JOB_TENANT_SCOPE_FORBIDDEN`，未登入回 401；竄改標章連結的編號或簽章回 403 |

未執行不算通過。只有發票案例缺樣本，但五案在同一個測試步驟，缺任何一種樣本就全部不跑，這是工具既有的設計。

日後五案執行時還有一項限制：報表案例挑選的是不屬於任何租戶的平台報表，所以兩個租戶都應被拒絕。它證明租戶讀不到平台報表，不能證明甲租戶讀不到乙租戶自己的報表。

### 臨時登入的清理與殘留

| 項目 | 結果 |
| --- | --- |
| 第二租戶的臨時成員 | 本次沒有建立。建立它的指令在被略過的測試步驟內；清理步驟查詢後回報 `not_found`，`confirmed: true` |
| 第二租戶的登入 | 本次沒有建立，所以沒有可撤銷的登入；收據寫 `not_checked`，不是「已撤銷」 |
| 第二租戶本身 | 本次沒有建立或修改。收據無法分辨租戶不存在或只是沒有該成員 |
| 清理用的平台管理登入 | 已關閉 |
| 租戶驗收登入 | 已撤銷 |
| 銀行示範登入兩份 | 產品沒有撤銷機制，簽章內容也不含到期時間。日誌與成品的掃描沒有找到它們的內容 |

清理步驟在 00:35:09Z 至 00:35:14Z 讀回 API、平台後台與租戶後台的部署版本，三者都是 `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef`。沒有需要人工清除的測試資料。「成員已停用、登入已撤銷」的實際流程這次沒有走到，不能當作已驗證。

### 快照所在的 CI 執行

版本快照借用 `ci-integ.yml`，每次都會連帶跑一輪 CI。兩次的快照工作都成功，CI 本身的結論分列如下，都不是本文件候選的 CI：

| run | 測試版本 | CI 結果 |
| --- | --- | --- |
| `51868940276` | `6ad37d2de59436fe1dd888caa40ea598cf5f3742` | `cancelled`。本卡在同一分支送出第二份快照時，流程的同分支規則取消了它；取消前 `integration` 已失敗 |
| `51871182226` | `eb8ce9e58a697bdbcd32cde37c17d93bdc9ab112` | 有兩處測試失敗，見下 |

run `51871182226` 的失敗：

- `integration`（job `160369286800`）：`w7-r03-case-cancel-obligations.integration.test.ts` 的 VA-L05 與 VA-B08，預期 `ok`，實際 `rejected`。
- `Unit tests (shard 3/4)`（job `160369614522`）：`sr-live-finance-001/stage-receipt.test.ts` 的 `decides gaps from the fields, not from what the receipt says it lacks`。彙整工作 `Unit tests` 因此也失敗。

該版本與 `dev` 只差這份文件，這些失敗與本卡的變更無關，由各自的工單處理。

### 對照原卡四個驗收鍵

| 原卡驗收鍵 | 本次證據 | 仍缺或有限制 |
| --- | --- | --- |
| `authorized_storage_and_signer` | 正式模式沒有結果。獨立銀行檢查證明部署中的銀行後台簽出 `SIGNED` 對帳單，且與驗證用公鑰成對 | 五案未執行；發票、標章與報表的儲存下載沒有證據 |
| `role_scoped_artifact_download` | 正式模式沒有結果。獨立銀行檢查中 `bank_finance` 下載成功，檢視者、竄改角色與偽造登入都回 403 | 跨租戶發票 404 與報表 403 沒有證據；銀行兩個角色來自示範登入，見下方限制 |
| `independent_signature_verification` | 正式模式沒有結果。獨立銀行檢查以 `verify_artifact.py` 驗簽通過，離開碼 0 | 正式驗簽案例未執行；該檢查的收據寫明 `official_acceptance_satisfied: false` |
| `live_candidate_sha` | 送出前四個服務都是 `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef`；獨立銀行檢查的回應版本相符；正式模式的清理步驟讀回三個服務，版本相同 | 五案對每個回應的版本核對未執行 |

依這次結果，四個鍵都還沒有正式模式的證據。獨立銀行檢查只能當作旁證，是否採用由原卡審查者決定。

**示範登入的限制**：共享 dev 的示範登入依呼叫者指定的銀行與角色簽發，不核對身分，因此不能證明正式登入會核發正確角色。能否作為角色證據，由原卡審查者決定。

### 對照本卡驗收項

原始收據、送出前查核與 `SHA256SUMS` 都在主工作區 `.local/sr-live-doc-001-dev-8/`，不進版本庫。下表路徑以該目錄為準。

| 驗收項 | 結果 | 證據 |
| --- | --- | --- |
| 兩個完整 SHA；工具版本在 `origin/dev` 並含 DEV-7 | 符合 | `prechecks/`、`runs/<run>/summary.json` |
| 送出前查核與 UTC 時間 | 符合 | `prechecks/bank-20261226T002822Z.json`、`prechecks/live-20261226T003303Z.json`、`metadata/` |
| 先做一次獨立銀行檢查，取得銀行代碼與對帳單編號，公鑰相符 | 符合 | `runs/51870902718/`、`bank-check-result.json` |
| 正式模式最多送出一次；附 run、job、成品與雜湊、整體結論 | 符合。只送出 run `51871442058`，結論失敗 | `dispatched-live.json`、`runs/51871442058/summary.json` |
| 五個正式案例逐案結果 | **未達成**。已逐案列出，五案都未執行 | 上方案例表、`runs/51871442058/verdict.json` |
| 銀行驗簽與三種拒絕 | 獨立銀行檢查通過；正式案例未執行 | `runs/51870902718/`、上方案例表 |
| 跨租戶 404 與 403；每個回應的版本相符 | **未達成**，沒有執行 | 上方案例表 |
| 臨時成員停用、登入撤銷；未確認時列出殘留 | 本次沒有建立臨時成員與第二租戶登入，清理已確認沒有該成員；停用與撤銷流程未驗證 | 上方清理一節 |
| 示範登入的限制 | 已寫明 | 上方限制說明 |
| 失敗時保留收據並判讀停在哪一步；不重跑到通過；不用舊 run 補缺項 | 符合。停在找文件樣本，缺租戶發票 | `runs/51871442058/`、`repro/`；`dispatched-bank.json`、`dispatched-live.json` 各只有一個 run |
| 新增一節、不改寫既有各節、不登錄原卡驗收鍵 | 符合 | 本次差異只有新增行 |
| 不改程式、不部署、不含憑證或信箱 | 符合 | 本次差異只有這份文件；下載的成品與日誌另經憑證掃描 |
| Gemini 獨審與 CI 後合併 | 交接後進行 | PR 與 GitHub 紀錄 |

### 接回位置

合併後把完整合併 SHA、run 編號、成品雜湊與上表回報 `SR-LIVE-DOC-001` 與 `DOC-LIVE-RUNNER-UPGRADE-20261005`。登錄哪些鍵由原卡審查者決定。

## SR-LIVE-DOC-001-DEV-5 驗收流程自行取得銀行財務與銀行檢視者登入（2026-12-24）

**手動觸發 `live-document-acceptance.yml` 時，現在要選擇銀行登入來源 `bank_login_source`：預存 cookie（`stored_cookie`，預設）或共享 dev 示範登入（`shared_dev_demo_login`）。** 兩者不會自動互換。本卡沒有觸發該流程，也沒有重新部署，以下都是開發機的離線結果，不是正式驗收。

選擇示範登入時，流程向已部署的銀行後台登入入口各登入一次銀行財務與銀行檢視者。登入被拒、沒有 cookie、角色或銀行不符、版本不符時，流程以非零結束，不執行後續案例。操作方式、驗簽失敗的判讀、逐項驗收證據都在 [live-document-acceptance-runner.md](live-document-acceptance-runner.md) 的「Bank login source」「Reading a failed signature check」與最後一則更新。

- **基準**：`origin/dev` `5b825772457af952966444ccd6e8f0d0adc8b8a8`，包含 `73fa8070` 與 `79e61b74`，開工前沒有同類修正或 PR。Owner `Claude`，Reviewer `Gemini2`。
- **待 Claude2 判斷**：示範登入會依呼叫者指定的角色簽發，不核對身分，因此不能證明正式登入會核發正確角色。它能否作為 `role_scoped_artifact_download` 的證據，由 Claude2 在原卡獨審時決定。結果檔 `bank-login.json` 會註明這項限制。
- **跨租戶登入仍缺**：種子資料有第二個租戶 `...0202`，但版本庫、部署帳號的授權文件與 GitHub 設定名稱中，都找不到可登入它的帳號或授權。共享 dev 資料庫與實際授權內容沒有查看。缺少這個登入時，整次執行仍判定失敗。
- **預存 cookie 目前也沒有**：GitHub 只有 `SR_LIVE_DOC_LIVE_PUBLIC_KEY_PEM`，沒有任何銀行登入的 secret。以預設來源執行，第一個案例會列出缺件並失敗。
- **接回位置**：合併後由 Supervisor 把完整合併 SHA 記到 `SR-LIVE-DOC-001` 與 `DOC-LIVE-RUNNER-UPGRADE-20261005`。流程會取出與部署版本相同的程式，所以要等共享 dev 部署到包含本修正的版本才能實測。原卡的候選、獨審與四項正式驗收鍵都沒有變更。

## SR-LIVE-DOC-001-DEV-4 標章與報表角色／跨租戶／簽章拒絕檢查（2026-12-24）

**本機開發機結果：在既有第五個現場案例 `placard and report download via authorized metadata` 內新增六項角色、跨租戶、未登入與連結竄改拒絕檢查（不新增或改名任何案例，不修改 `.github/workflows/live-document-acceptance.yml`、`apps/` 或 `packages/`）。** 所有判斷抽成 `tests/e2e/system-remediation/sr-live-doc-001/live-document-runner.ts` 的共用函式並先補會失敗的單元測試。完整候選 SHA、乾淨工作樹 `local-stack-acceptance.mjs` 五案實跑證據（初版 `04-final-candidate-evidence.json`／`04-final-candidate.log`；typecheck 修正候選 `06-typecheck-fix-evidence.json`／`06-typecheck-fix.log`／`07-final-typecheck.log`／`08-final-tests.log`）與 sha256 記錄於 `/home/lupin/workspace/drts-fleet-platform/.local/sr-live-doc-001-dev-4/sha256sums.txt` 及本輪 PR #4476 handoff 摘要（避免跑後再修改文件使 `HEAD` 變動）。

- **基準與與 `2b042c7f` 核對**：分支 `gemini2/sr-live-doc-001-dev-4`，起點 `origin/dev`（`b133e14154f1ead32a50f99950b8ec7ccf56103a`），已確認包含 `a4ea281e9caa989acb55697ba240926dd582711c`（SR-LIVE-DOC-001-DEV-3）與 `2b042c7fab916be237a190c987284b99e9da8aec`（DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-3）。`2b042c7f` 未加入標章與報表拒絕檢查，並已將舊環境變數 `SR_LIVE_DOC_LIVE_SESSION_COOKIE_TENANT` 全面改為 `TENANT_SESSION_ENV_KEY`（`SR_LIVE_DOC_TENANT_SESSION_TOKEN`）；本卡第五案沿用 `TENANT_SESSION_ENV_KEY`，不重引舊變數名。
- **本機平台後台 IAP 揭露**：`local-stack-acceptance.mjs` 啟動的本機 `platform-admin-web` 關閉 IAP（`CONTROL_PLANE_IAP_ENABLED=false`、`STRICT_IAP_MODE=false`），平台管理員身分由代理預設帶入，因此本機實跑**不能證明正式 IAP 登入**。
- **原卡狀態不變**：原卡 [SR-LIVE-DOC-001](../../03-runbooks/system-remediation-20260906/SR-LIVE-DOC-001.md) 的候選、Claude2 獨立審查與四項正式驗收鍵（`authorized_storage_and_signer`、`role_scoped_artifact_download`、`independent_signature_verification`、`live_candidate_sha`）皆維持待驗、未代填。本機結果（`environment: "local_dev_vm"`、`official_acceptance_satisfied: false`）**不等於**正式驗收。

### 第五案新增六項拒絕檢查

| 檢查項目 | 目標路徑與身分標頭 | 預期狀態與錯誤碼 | 額外嚴格斷言 |
| --- | --- | --- | --- |
| 報表（租戶工作階段） | `GET ${tenantConsoleOrigin}/control-plane-proxy/tenant/reports/${jobId}/artifact`（`cookie: drts_tenant_session=<TENANT_SESSION_ENV_KEY>`，部署環境另附 `authorization: Bearer <tenantIdToken>`） | `403` `REPORT_JOB_TENANT_SCOPE_FORBIDDEN` | 無附件標頭／二進位檔頭／檔案內容欄位、核對 `x-drts-candidate-sha` |
| 報表（跨租戶工作階段） | 同上路徑（`cookie: drts_tenant_session=<SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT>`，部署環境另附 `authorization: Bearer <tenantIdToken>`） | `403` `REPORT_JOB_TENANT_SCOPE_FORBIDDEN` | 同上 |
| 報表（未帶工作階段） | 同上路徑（不帶 `cookie`，部署環境僅附 `authorization: Bearer <tenantIdToken>`） | `401` `AUTHENTICATION_REQUIRED`（任一非空錯誤碼） | 無檔案內容、核對 `x-drts-candidate-sha` |
| 標章清單（租戶直呼 API） | `GET ${apiOrigin}/api/platform-admin/placards`（`authorization: Bearer <tenantSession>`；部署環境 Google 身分權杖放 `x-serverless-authorization: Bearer <apiIdToken>`，互不覆蓋） | `403` `AUTH_REALM_DENIED` | 無檔案內容、核對 `x-drts-candidate-sha` |
| 標章下載連結（只改 `subjectId`） | 沿用剛取得的有效連結，僅替換 `/placard/<subjectId>` 區段，保留所有查詢參數 | `403` `CONTROLLED_DOWNLOAD_SIGNATURE_INVALID` | 無檔案內容、核對 `x-drts-candidate-sha` |
| 標章下載連結（只改 `sig`） | 沿用剛取得的有效連結，僅反轉 `sig` 最後一碼，保留路徑與其他參數；保留原有過期 `410` 檢查 | `403` `CONTROLLED_DOWNLOAD_SIGNATURE_INVALID` | 無檔案內容、核對 `x-drts-candidate-sha` |

共用函式（`tests/e2e/system-remediation/sr-live-doc-001/live-document-runner.ts`）：`extractReportJobId`、`requireLiveSessionValue`、`buildDirectApiSessionHeaders`、`tamperPlacardDownloadSubjectId`、`tamperPlacardDownloadSignature`、`assertRejectedResponse`、`verifyPlacardAndReportRejections`。任一必要工作階段、origin 或 `CANDIDATE_SHA` 缺漏時直接拋錯失敗，絕不略過。`local-stack-acceptance.mjs` 另將 `x-serverless-authorization` 納入 `SENSITIVE_KEY_RE` 去識別化，並在 `notes` 揭露本機關閉 IAP 限制。

### §0.7 交付驗證對照

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| 共用拒絕檢查函式（TDD 紅→綠） | `live-document-runner.ts`、`live-document-runner.test.ts` | 紅燈 `01-unit-red.log`：35 failed（未定義新函式；2 個 regex `.toThrow` 誤撞函式名 TypeError）、74 skipped → 綠燈 `02-unit-green.log`：6 檔 236 passed、5 skipped（離線未設 live env）、0 failed | `timeout 180s pnpm exec vitest run tests/unit/system-remediation/sr-live-doc-001/ tests/e2e/system-remediation/sr-live-doc-001/live-document-acceptance.test.ts --maxWorkers=1 --testTimeout=20000`（exit 0） | 單元測試涵蓋 200、錯誤碼不符、CSV/PDF/ZIP 偽裝與 JSON 檔案欄位洩漏、缺／錯 SHA、缺工作階段失敗 |
| 五案例名稱與工作流程契約不變 | `live-document-acceptance.test.ts`、`live-document-gate.test.ts` | 未改動任何案例名、`it.runIf(...)` 條件或 `.github/workflows/live-document-acceptance.yml` | `live-document-gate.test.ts` 40/40 passed；`local-stack-acceptance.test.ts` 30/30 passed；ESLint `--max-warnings=0`（exit 0） | Hosted CI 與 Gemini 獨審於單次 push handoff 後追蹤 |
| 本機真實服務五案實跑 | `local-stack-acceptance.mjs`（含六項新拒絕檢查） | dry-run 初次因直接跑 `tsc` 漏 `postbuild` 缺 `common-passwords.txt` 未起 API；補跑 `postbuild` 後 dry-run（`03-dry-run-evidence.json`）：5/5 passed、0 failed、0 skipped、0 missing | 乾淨 commit 同 SHA 實跑見 `.local/sr-live-doc-001-dev-4/04-final-candidate-evidence.json`、`04-final-candidate.log` 與 `sha256sums.txt` | 本機 `platform-admin-web` 關閉 IAP，不等於正式 IAP 登入與正式驗收 |
| 去識別與清理 | `local-stack-acceptance.mjs`、`local-stack-acceptance.test.ts` | 新增 `x-serverless-authorization` 鍵名去識別與 IAP 關閉揭露；結束後自動停 `drts-postgres` 並還原三個 `next-env.d.ts` | `docker ps` 無 `drts-postgres`；`git status --porcelain=v1 --untracked-files=no` 為空；`git diff --check origin/dev...HEAD`（exit 0） | 未修改主工作區 `node_modules` 或既有 Docker 卷 |
| CI typecheck TS2379（`exactOptionalPropertyTypes`） | `live-document-runner.ts`（`AssertRejectedResponseOptions`）、`live-document-runner.test.ts`（`fails when file content is returned`） | `033ca5427783` 在 CI `typecheck`（run `51523949022` / job `159234972349`）因傳入 `expectedErrorCode: string \| undefined` 報 TS2379 → 修正後繼承根 `tsconfig.json`（含 `exactOptionalPropertyTypes: true`）之 `sr-live-doc-001` 範圍 `tsc --noEmit` 退出 0；全倉 `tsc -p tsconfig.json --noEmit`（4GB heap，205.75s）於 `sr-live-doc-001` 零錯誤（僅餘 34 筆本機未執行 `pnpm install` 導致缺 `apps/passenger-app-web/node_modules` 之既有環境錯誤）；同 SHA `local-stack-acceptance.mjs` 5/5 passed、0 failed、0 skipped | `.local/sr-live-doc-001-dev-4/06-typecheck-fix-evidence.json`、`06-typecheck-fix.log`、`07-final-typecheck.log`、`08-final-tests.log`、`sha256sums.txt` | Hosted CI 與 Gemini 獨審待新候選單次 push handoff 後核對；本機關閉 IAP 不代表正式驗收 |

### 接回位置（原卡 SR-LIVE-DOC-001）

- **合併後回報原卡 [SR-LIVE-DOC-001](../../03-runbooks/system-remediation-20260906/SR-LIVE-DOC-001.md)**：記錄完整合併 SHA、五案通過／略過數及上述六項拒絕檢查（含 `x-serverless-authorization` 與 `authorization` 分離契約），供正式資源到位時直接沿用。原卡四項正式驗收鍵、候選與 Claude2 獨審維持不變。

## SR-LIVE-DOC-001-DEV-3 開發機真實服務五案例實跑（2026-12-23）

**本機開發機結果：經 Claude2 獨立審查（`2b1c56bd`，`review.md` sha256 `56b49c7d0e5bf0b97cd4023bb06c112a3cbec734af36c211265022692d270d07`）退修 F1–F4 與輕微項目後，本輪已改為建立非空合成 `incident_register` CSV 報表（1 列、18 欄、非 0 位元組）並以 `deepToCamelCase` 解碼線上鍵名後完整核對欄位、順序、列數與值，同時補齊本機資料庫 loopback 保護、`CANDIDATE_SHA === HEAD` 綁定與髒狀態紀錄、啟動前相依性檢查、結束／中斷還原 `next-env.d.ts` 及中斷寫出證據。** 完整候選 SHA、乾淨工作樹實跑（`05-final-candidate-v2-evidence.json`／`05-final-candidate-v2-run.log`）、SIGTERM 中斷探測（`06-sigterm-probe-evidence.json`／`06-sigterm-probe-run.log`）與 sha256 記錄於 `/home/lupin/workspace/drts-fleet-platform/.local/sr-live-doc-001-dev-3/sha256sums.txt` 及本輪 PR #4406 handoff 摘要（避免跑後再修改文件使 HEAD 變動）。

原卡 [SR-LIVE-DOC-001](../../03-runbooks/system-remediation-20260906/SR-LIVE-DOC-001.md) 的狀態、候選與四項正式驗收鍵（`authorized_storage_and_signer`、`role_scoped_artifact_download`、`independent_signature_verification`、`live_candidate_sha`）均未變更、未代填。本機通過**不代表**原卡正式驗收（`environment: "local_dev_vm"`、`official_acceptance_satisfied: false`）。

分支 `gemini2/sr-live-doc-001-dev-3`，基準 `origin/dev`（`38b819ea98946aa29a03d09d8c1236038c64efcf`），Owner `Gemini2`，Reviewer `Claude2`。未修改 `.github/workflows/live-document-acceptance.yml`、產品碼（`apps/`、`packages/`）、`report-validator.ts` 或既有 Docker 卷。

### 單一入口與執行前置條件（標準 worker 工作樹可重跑）

在標準隔離 worker 工作樹中，`apps/*/node_modules` 通常是指向主工作區的 symlink（且主工作區部分 `@drts/tenant-auth` 可能指向已刪除的舊工作樹）。執行前**先僅於本隔離工作樹內**重建四個 app 的 `@drts/*` 連結（不碰主工作區），再建置相依套件與 API：

```bash
# 1. 僅於隔離工作樹內將四個 app 的 @drts/* 連向本工作樹 packages/*（不修改主工作區）
node -e '
const fs = require("fs");
const path = require("path");
const wt = process.cwd();
for (const app of ["apps/api", "apps/bank-console-web", "apps/tenant-console-web", "apps/platform-admin-web"]) {
  const nm = path.join(wt, app, "node_modules");
  if (!fs.lstatSync(nm).isSymbolicLink()) continue;
  const absTarget = path.resolve(path.dirname(nm), fs.readlinkSync(nm));
  fs.unlinkSync(nm);
  fs.mkdirSync(nm);
  for (const entry of fs.readdirSync(absTarget)) {
    if (entry === "@drts") continue;
    fs.symlinkSync(path.join(absTarget, entry), path.join(nm, entry));
  }
  fs.mkdirSync(path.join(nm, "@drts"));
  const pkg = JSON.parse(fs.readFileSync(path.join(wt, app, "package.json"), "utf8"));
  for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((k) => k.startsWith("@drts/"))) {
    fs.symlinkSync(path.join(wt, "packages", dep.slice("@drts/".length)), path.join(nm, "@drts", dep.slice("@drts/".length)));
  }
}
'

# 2. 編譯 API 及其 workspace 相依產物
pnpm --filter @drts/contracts --filter @drts/control-plane-auth --filter @drts/api build

# 3. 單一入口（預設自動啟停本機 Postgres 與 4 個服務，結束或中斷時自動清理並還原 next-env.d.ts）
node tests/e2e/system-remediation/sr-live-doc-001/local-stack-acceptance.mjs \
  --run-label final-candidate-v2 \
  --evidence-out /home/lupin/workspace/drts-fleet-platform/.local/sr-live-doc-001-dev-3/05-final-candidate-v2-evidence.json \
  --log-out /home/lupin/workspace/drts-fleet-platform/.local/sr-live-doc-001-dev-3/05-final-candidate-v2-run.log
```

若外部已先以原生 Docker 指令啟動**本機 loopback** 資料庫，可傳入 `DATABASE_URL`（搭配或不搭配 `--no-manage-db`）以略過 Docker 操作；腳本會於啟動任何服務前拒絕非 loopback 主機、非 postgres/postgresql 協定、多主機連線字串或 `host`/`hostaddr` 非 loopback 參數，且 `--no-manage-db` 缺少 `DATABASE_URL` 時亦會拒絕。已移除無作用的 `--no-ephemeral-db` 參數與未使用的 `keepRunningOnFail` 欄位。

| 項目                 | 本機執行設定與清理方式                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 啟動前檢查（F2–F4）  | 在啟動 Docker 或任何服務前，依序核對：(1) `CANDIDATE_SHA` 若有設定必須等於 `git rev-parse HEAD` 40 碼完整 SHA；(2) `DATABASE_URL` 必須為嚴格 loopback PostgreSQL URL 且 `--no-manage-db` 不得缺 URL；(3) 記錄已追蹤檔案是否有未提交修改（`git_tracked_dirty`、`git_tracked_dirty_files`）；(4) 檢查 `apps/api/dist/main.js`、`packages/{contracts,control-plane-auth}/dist/index.js` 與四個 app 的 `@drts/*`／`next` 可解析，缺項或懸空 symlink 立即失敗退出。                                                                                                                                                                                           |
| Docker 映像與用途    | 沿用既有 `docker-compose.dev.yml` 的 `postgres` 服務（`postgis/postgis:16-3.4`），僅作為臨時驗收資料庫宿主（隔離資料庫 `sr_live_doc_001_local_<id>`），不碰 `drts_fleet_platform`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 綁定埠               | `127.0.0.1:5432`（Postgres）；API、銀行後台、租戶後台、平台後台均動態綁定 `127.0.0.1:<freePort>`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 清理與訊號處理       | `finally` 與 `SIGINT`/`SIGTERM` 均先終止子程序群組（含非同步啟動的 Vitest），再將三個受 `next dev` 改寫的已追蹤檔 `apps/{bank-console,tenant-console,platform-admin}-web/next-env.d.ts` 還原為啟動前原始內容，執行 `DROP DATABASE IF EXISTS "sr_live_doc_001_local_<id>" WITH (FORCE)`，僅當本次腳本啟動 Postgres 時執行 `docker compose -f docker-compose.dev.yml stop postgres`，移除含暫存公鑰之臨時目錄，並寫出證據 JSON 與去識別 log（中斷時標記 `interrupted_by_signal` 且 `overall_passed: false`）。既有卷 `drts-fleet-platform-dev_postgres-data`、`drts-fleet-platform-dev_redis-data` 全程保留。                                       |
| 合成前置與真實登入   | **平台管理員身分揭露**：臨時資料庫套用 `S0001__reference_seed.sql` 後，腳本以 SQL 直接寫入合成 `pa-admin-001` 的 `iam.identity_principals`、`iam.identity_memberships`（`membership_local_pa_admin_001`）與 `iam.identity_role_bindings`（`platform_admin`），僅供 `POST /api/auth/token` 簽發真實本機會話。銀行 `bank_finance`／`bank_ops_viewer` 由 `POST /api/auth/login` 簽發；租戶正例與跨租戶由 `POST /api/auth/token`＋`POST /api/identity/step-up-proofs`（僅本機 `DRTS_DEV_MFA_WAIVED=true`）→ `POST /api/tenant/users` → `FileMailOutbox`（`NOTIFICATION_OUTBOX_DIRECTORY`）取得真實 `ti_*` 邀請碼 → `POST /api/auth/tenant/invitation/accept-with-password` → `POST /api/auth/tenant/password-login` 取得。 |
| 過期連結與暫時金鑰   | **過期連結揭露**：`SR_LIVE_DOC_LIVE_EXPIRED_INVOICE_PATH` 與 `SR_LIVE_DOC_LIVE_PLACARD_PATH` 由 `local-stack-acceptance.mjs` 使用當次產生的 `CONTROLLED_DOWNLOAD_SIGNING_SECRET` 與 60 分鐘前的時間戳（`ttlMinutes: 15`）簽出，供驗證真實 API 410 `CONTROLLED_DOWNLOAD_EXPIRED` 與後續重取。RSA-2048 金鑰對當次產生、不提交；私鑰僅注入銀行後台程序環境變數，公鑰寫入暫存檔交獨立 Python 驗證器。                                                                                                                                                                                                                                                  |
| 候選綁定與環境標示   | `DRTS_CANDIDATE_SHA` 與 `CANDIDATE_SHA` 強制綁定當次 `HEAD` 完整 40 碼 SHA，四服務健康檢查逐一核對回應標頭 `x-drts-candidate-sha`。證據明確標記 `environment: "local_dev_vm"`、`official_acceptance_satisfied: false`、`git_tracked_dirty`、`git_tracked_dirty_files` 與 `interrupted_by_signal`，且不包含原卡四項正式驗收鍵；所有秘密、cookie、JWT、私鑰、密碼與邀請碼均經去識別化。                                                                                                                                                                                                                                                               |

### 五個現場案例：原樣重現與逐項修正

證據位於主工作區 `/home/lupin/workspace/drts-fleet-platform/.local/sr-live-doc-001-dev-3/`。未放寬或略過任何斷言，亦未更改五個案例名稱（符合 `live-document-gate.test.ts` 契約）。

| 現場案例（原名）                                                                                                | Run 0 原樣（`01-as-is-*`，1/5）                                             | Fix 1（`02-after-fix-1-*`，3/5）                                                           | 首輪退修前 `2b1c56bd` r3（非空 `incident_register` 4/5） | 本輪修正（非空 `incident_register`＋`deepToCamelCase` 解碼） |
| --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------- |
| `checks for missing evidence sessions and requires non-zero exit if any are missing without injecting identity` | passed                                                                      | passed                                                                                     | passed                                                   | 四種真實 session 與各 URL/路徑齊備且含 `.`                    |
| `downloads a real bank statement and requires SIGNED status and candidate SHA match`                            | failed（`Missing injected WIF ID token for audience http://127.0.0.1:...`） | passed（2292 ms）                                                                          | passed                                                   | 經銀行後台下載 RSA-2048 簽署 PDF，獨立 Python 驗簽通過        |
| `rejects bank_ops_viewer from accessing bank statements with business denial and rejects forged sessions`       | failed（同上 WIF 檢查）                                                     | passed（92 ms）                                                                            | passed                                                   | 拒絕 `bank_ops_viewer`、角色竄改、偽造與空白 cookie（403）    |
| `tenant invoice download/reissue via authorized metadata`                                                       | failed（同上 WIF 檢查）                                                     | failed（`expected undefined to be 'invoice-...'`，`live-document-acceptance.test.ts:908`） | passed                                                   | 過期 410、重取 PDF、摘要一致、金額（TWD 3,500.00）與跨租戶 404 |
| `placard and report download via authorized metadata`                                                           | failed（同上 WIF 檢查）                                                     | failed（`Missing jobId in job detail`，`report-validator.ts:161`）                         | failed（`report-validator.ts:65`：`created_at` vs `createdAt`） | 非空 `incident_register` CSV（1 列、18 欄、非 0 位元組）通過；空 `rows`／0 位元組一律拒絕 |

- **Fix 1（`live-document-runner.ts`）**：`getGoogleIdToken(audience)` 僅在 `SR_LIVE_DOC_ALLOW_LOCAL_LOOPBACK_NO_WIF === "true"`、無 WIF 憑證（`GOOGLE_APPLICATION_CREDENTIALS`／`GOOGLE_GHA_CREDS_PATH`）且 `audience` 為嚴格 loopback `http://`（`127.0.0.1`／`localhost`／`::1`）時回傳 `null`；非 loopback 或未顯式 opt-in 時仍拋錯（fail-closed）。`live-document-acceptance.yml` 不設定此變數。
- **Fix 2（`live-document-acceptance.test.ts`）**：相容讀取 `apps/api` 全域 `SnakeCaseInterceptor` 輸出之 `snake_case` 欄位（包含發票與告示牌外層）。
- **Round 2 Fix（Claude2 退修 F1–F4＋輕微項）**：
  - **F1（`live-document-runner.ts`、`live-document-acceptance.test.ts`、`local-stack-acceptance.mjs`）**：`apps/api` 全域 `SnakeCaseInterceptor` 將 JSON wire 鍵轉為 `snake_case`，`packages/api-client/src/index.ts` 以 `deepToCamelCase` 解碼為 camelCase，而報表輸出（CSV/PDF/XLSX）直接採用 camelCase 欄位名。於 `live-document-runner.ts` 新增與 `packages/api-client/src/index.ts` 同規則之 `snakeToCamelCase`、`deepToCamelCase`、`decodeReportJobDetailWire` 及 `createDecodedReportFetch`（預設 `requireNonEmpty: true`，空 `rows` 或 0 位元組檔案直接拋錯），`local-stack-acceptance.mjs` 改為透過 `POST /control-plane-proxy/incidents` 建立合成事故並產生非空 `incident_register` CSV 報表（1 列、18 欄），由 `fetchAndValidateReport` 完整比對欄位、順序、列數與值。未改動 `report-validator.ts` 或產品碼。
  - **F2（`local-stack-acceptance.mjs`）**：新增 `assertLoopbackDatabaseUrl` 與 `resolveDatabaseConfig`，啟動前拒絕非 loopback 主機、非 postgres/postgresql 協定、多主機連線字串及非 loopback `host`/`hostaddr` 參數，並拒絕 `--no-manage-db` 缺少 `DATABASE_URL`。
  - **F3（`local-stack-acceptance.mjs`）**：新增 `resolveCandidateShaBinding`、`parseTrackedDirtyFiles`、`getTrackedDirtyState`；`CANDIDATE_SHA` 與 `git rev-parse HEAD` 不同即拒絕，證據記錄 `git_tracked_dirty` 與 `git_tracked_dirty_files`。
  - **F4（`local-stack-acceptance.mjs`＋本文件）**：新增 `checkWorkspacePrerequisites` 在啟動前檢查編譯產物與四個 app 的 `@drts/*`／`next` 可解析（缺項或懸空 symlink 立即報錯）；新增 `snapshotTrackedFiles`／`restoreTrackedFiles` 在結束與訊號中斷時還原三個 `next-env.d.ts`；上方補齊標準 worker 工作樹可照做的前置指令。
  - **輕微項**：移除 `--no-ephemeral-db` 與 `keepRunningOnFail`；本文件揭露平台管理員 SQL 寫入與過期連結腳本簽出；Vitest 改非同步 `spawn` 並註冊至 `children`，`SIGINT`/`SIGTERM` 時執行清理、還原檔案並寫出證據與 log（`interrupted_by_signal`、`overall_passed: false`）。

### §0.7 交付驗證對照

| Finding／驗收項                                | 原始碼依據與修改位置                                                                                    | 舊版重現 → 修正版結果                                                                                                                                                       | 命令、退出碼、執行版本與證據位置                                                                                                                                        | 未驗項與具體限制                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| F1 非空報表驗證與 `deepToCamelCase` 解碼       | `live-document-runner.ts`（`snakeToCamelCase`/`deepToCamelCase`/`createDecodedReportFetch`）、`live-document-acceptance.test.ts`、`local-stack-acceptance.mjs` | `2b1c56bd`：`trip_summary` 空報表 0 位元組假通過；r3 改 1 列 `incident_register` 為 4/5（`created_at` vs `createdAt`）→ 本輪非空 1 列 18 欄通過，空 `rows`／0 位元組／改欄名／換順序／改值／多列／少列單測皆拒絕 | `local-stack-acceptance.test.ts`（F1 9 案）；同候選實跑見 `.local/sr-live-doc-001-dev-3/05-final-candidate-v2-evidence.json` 與 `sha256sums.txt`                         | 僅驗開發機本機 CSV 1 列 18 欄；共享 dev／正式報表另案       |
| F2 `DATABASE_URL` loopback 限制                | `local-stack-acceptance.mjs`（`assertLoopbackDatabaseUrl`/`resolveDatabaseConfig`）                     | `2b1c56bd`：`192.0.2.1` 未被拒絕且啟動四服務 → 啟動前立即拒絕 `192.0.2.1`、多主機、`?host=`/`?hostaddr=` 與缺 URL 的 `--no-manage-db`                                     | 單測＋同候選負例探測退出非零且未啟 Docker/服務（詳見本輪 handoff 與 `05-*`）                                                                                             | 僅保護本機腳本；不影響共享 dev 部署設定                      |
| F3 `CANDIDATE_SHA` 綁定 `HEAD` 與髒樹紀錄      | `local-stack-acceptance.mjs`（`resolveCandidateShaBinding`/`parseTrackedDirtyFiles`/`getTrackedDirtyState`） | `2b1c56bd`：`ffff...` 40 碼被接受 → 與 `HEAD` 不符即拒絕；證據記錄 `git_tracked_dirty`／`git_tracked_dirty_files`                                                           | 單測＋同候選負例探測退出非零；乾淨 commit 實跑 `git_tracked_dirty: false`（`05-final-candidate-v2-evidence.json`）                                                      | 開發機 HEAD 綁定不等於共享 dev 部署標頭 `live_candidate_sha` |
| F4 工作樹前置檢查、文件步驟與 `next-env.d.ts` 還原 | `local-stack-acceptance.mjs`（`checkWorkspacePrerequisites`/`snapshotTrackedFiles`/`restoreTrackedFiles`）、本文件前置指令 | `2b1c56bd` r1：2 分 23 秒後 0/5 且改寫三個 `next-env.d.ts` → 啟動前 0.5 秒內報錯缺項與懸空 symlink；照前置執行後結束與 SIGTERM 均還原三個 `next-env.d.ts`                  | 重建前啟動實測立即列出缺編譯檔與 `@drts/tenant-auth` 懸空 symlink；單測涵蓋缺項/通過/還原；實跑與 SIGTERM 後 `git status --porcelain=v1 --untracked-files=no` 為空 | 主工作區 symlink 未修改，僅於隔離工作樹重建                  |
| 輕微：CLI 清理／文件揭露／中斷寫紀錄           | `local-stack-acceptance.mjs`（`parseCliArgs`、非同步 Vitest `spawn`、`writeOutputsOnce`/`onSignal`）、本文件 | `--no-ephemeral-db` 原無作用、SIGTERM 不寫證據 → `--no-ephemeral-db` 回報未知參數；SIGTERM 清理、還原並寫出 `interrupted_by_signal: "SIGTERM"` 與 `overall_passed: false`   | 單測＋同候選 SIGTERM 實測見 `.local/sr-live-doc-001-dev-3/06-sigterm-probe-evidence.json` 與 `06-sigterm-probe-run.log`                                                | 中斷探測僅驗證本機 SIGTERM 清理流程                          |
| 單測、離線 e2e、ESLint 與同候選 CI             | `tests/unit/system-remediation/sr-live-doc-001/`、`sr-bank-003/`、`live-document-acceptance.test.ts`    | 全數通過（無 formal key、無秘密外洩、15 passed / 5 skipped 離線、ESLint 0 warnings）                                                                                        | `pnpm exec vitest run ... --maxWorkers=1 --testTimeout=20000`、`pnpm exec eslint ... --max-warnings=0`、`git diff --check origin/dev...HEAD`                            | Hosted CI 與 Claude2 獨審於本輪單次 push handoff 後追蹤      |

歷史基準證據仍保留於 `.local/sr-live-doc-001-dev-3/`（`01-as-is-*`、`02-after-fix-1-*`、`02-after-fix-2-*`、`03-final-candidate-*`）供追溯，未覆寫或複製大檔。

### 接回位置（原卡與後續沿用）

- **交回原卡 [SR-LIVE-DOC-001](../../03-runbooks/system-remediation-20260906/SR-LIVE-DOC-001.md)**：合併後將本卡合併 SHA、入口 `tests/e2e/system-remediation/sr-live-doc-001/local-stack-acceptance.mjs` 與各案例結果回填為開發機前測參考；四項正式驗收鍵仍須由正式部署、WIF、真實簽署來源與授權公鑰另行取得。
- **供 [DOC-LIVE-RUNNER-UPGRADE-20261005](live-document-acceptance-runner.md) 沿用**：本輪修正之 `snake_case` wire format 相容讀取（`live-document-acceptance.test.ts`）、共用 `deepToCamelCase` 報表解碼與非空斷言（`live-document-runner.ts`），以及嚴格限定 loopback opt-in 的 `getGoogleIdToken`（`live-document-runner.ts`）可直接沿用於正式資源就緒時。

## SR-LIVE-DOC-001-DEV-2 分離式 PDF 簽章（2026-12-13）

**離線結果為 5 檔 140 項通過，0 略過。正式驗收仍待授權。** 銀行下載路由在既有檢查通過後簽署原始 PDF。正式驗收端只交付原始位元組和公開欄位，由獨立 Python 程序使用外部指定公鑰核對。未變更原卡 [SR-LIVE-DOC-001](../../03-runbooks/system-remediation-20260906/SR-LIVE-DOC-001.md) 的狀態、候選或驗收門檻。

分支 `codex2/sr-live-doc-001-dev-2` 起點 `8594f3ffb7de4a255b6782b879d2346a460ae7db` 含 #3874 和 #3891。與指定基準 `2756d655f8410f52b7412b80acb1d4a299cd4966` 相比只多 #3890 的 `SR-ACCEPT-001.md`，本卡十個檔案相同。首輪回歸使用 `bacada2f3197961bff714b065e6ad48b2e29866a`，首輪交審只再補本文件。完整候選 SHA 以本卡交接記錄為準，須與遠端分支、PR head、Codex 獨審與 CI 一致。合併由 GitHub bus 另記。

### 下載與驗簽契約

`apps/bank-console-web/app/artifacts/statements/[id]/route.ts` 的 `GET` 沿用工作階段、角色及租戶檢查，核對帳單、上游回應、PDF 檔頭與 MIME，再由 `validateSignedArtifactHeaders` 核對八個下載標頭、時效與實際檔案摘要。只有成功回應才呼叫 `artifact-crypto.ts` 的 `createPdfSignatureHeaders` 與 `signPayloadBytes`。簽署範圍為整份 PDF，含檔尾、換行和非 UTF-8 位元組。檔案內容、檔名與既有下載標頭均保留。

| 欄位                                                                       | 用途與驗證方式                                                                                                                                                                                            |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `X-DRTS-Signature` 及原下載金鑰 ID、版本與時間                             | API 對受控下載宣告計算的 HMAC-SHA256。銀行路由沿用原格式與時效檢查，未取得共用密鑰重算。                                                                                                                  |
| `X-DRTS-Statement-Manifest-Hash`                                           | 帳單資料摘要，與可用的帳單中繼資料核對。                                                                                                                                                                  |
| `X-DRTS-Artifact-Sha256`                                                   | PDF 原始位元組的 SHA-256（64 個十六進位字元），同時為下載 HMAC 的輸入。Python 重新計算並核對。                                                                                                            |
| `X-DRTS-PDF-Signature` 與其 `-Version`、`-Status`、`-Algorithm`、`-Key-Id` | 版本 `1`，狀態 `SIGNED`，演算法 `RSASSA-PKCS1-v1_5-SHA256`，簽章為標準 Base64。金鑰 ID 僅供識別。無金鑰、簽署失敗或識別值不可用時回傳 `UNSIGNED`、演算法與金鑰 ID 均為 `NONE`，不附簽章、金鑰或內部錯誤。 |

正式接回點為 `tests/e2e/system-remediation/sr-live-doc-001/live-document-acceptance.test.ts` 的銀行下載案例。`live-document-runner.ts` 的 `downloadArtifact` 保留 `requireLiveStatementCandidate` 核對，從 PDF 回應只取 `version`、`status`、`algorithm`、`keyId`、`sha256`、`signature` 六欄組成 JSON。版本為字串，未簽署時簽章為 `null`。`runIndependentBankVerifier` 將 PDF、JSON 與來自 `SR_LIVE_DOC_LIVE_PUBLIC_KEY_PATH` 的公鑰分開傳入驗證器，忽略回應自帶的公鑰。正式案例要求 PDF，保留部署 SHA 及 `liveSigningGatePassed` 的程序成功、摘要相同、已簽署、公鑰驗簽通過四個條件。

```bash
python3 tests/unit/system-remediation/sr-bank-003/verify_artifact.py statement.pdf --pdf-manifest pdf-manifest.json --public-key trusted.pem
```

`verify_artifact.py` 要求 `%PDF-` 與分離清單同時存在。PDF 缺清單、格式錯誤或未簽署均非零退出。原文字清單仍使用不帶 `--pdf-manifest` 的介面，明示未簽署的合法文字即使摘要正確，也不能通過正式門檻。

### 缺陷重現與修正證據

紀錄位於主工作區 `.local/sr-live-doc-001-dev-2/`。下表的數字為檔名開頭，完整指令、版本與退出碼見各檔。窄範圍測試未選案例不計為通過。

| 觸發情境與驗收項                                 | 程式依據與測試                                                                                                                                  | 舊版重現與修正結果                                                                                                                                                                          | 限制                                                                                   |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 合法 PDF 未提供簽署狀態，或未通過原下載檢查      | 銀行 `GET`、`statements-artifacts.test.ts` 及 `bank-statement-dispute-and-signed-artifact.test.ts` 的 F6                                        | `cef424f2d` 的 04 退出 1，3 項缺標頭。05 退出 0，3 項通過。14 退出 0，63 項通過，含角色、租戶、失效及錯誤摘要拒絕，實際成功回應逐位元組相同，Node 與 Python 均可驗簽                        | 模擬上游與 HTTP 傳輸。下載 HMAC 另由 15 的正式 API 程式驗證                            |
| 獨立工具只接受文字                               | `sr-bank-003.test.ts` 呼叫 Python CLI 及 OpenSSL                                                                                                | `1a78cc5f3` 加新案例後，07 退出 1，舊 CLI 不認得 PDF 參數。08 退出 0，3 項通過。15 亦涵蓋缺清單、文字與 PDF 混用、非 RSA、錯版、異常編碼與夾帶公鑰                                          | 臨時 RSA-2048 金鑰，未接正式簽署來源                                                   |
| 正式 runner 未傳獨立簽章，或僅憑 HMAC 就嘗試通過 | `live-document-runner.test.ts` 使用 `BillingSettlementController.downloadTenantSettlementStatementArtifact`、正式 PDF 產生器、簽署函式與 Python | `56b78464e` 加新案例後，09 退出 1，2 項失敗。10 退出 0，14 項通過。15 退出 0，兩目錄共 77 項通過。錯誤或缺公鑰、缺簽章、未簽署、換用帳單摘要、變更一個位元組後重算摘要、錯誤部署 SHA 均拒絕 | 合成租戶 `tenant-offline`、帳期 `2026-08`、金鑰 ID `offline-pdf`，記憶體儲存及模擬傳輸 |
| 同候選交付與回歸                                 | 14、15 全部指定單測，16 八檔 ESLint，17 根 tsconfig 下四個相關測試與 runner 入口及其依賴，18 銀行端 tsc，19 分支差異                            | 均退出 0。初次 01 因共用依賴連結失效找不到 zod，未執行任何測試。02 以工作樹內隔離依賴、鎖檔及離線快取恢復後才重現                                                                           | 僅本機結果。CI、獨審及合併依本卡候選流程追蹤                                           |

Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、TypeScript 5.9.3、Python 3.12.3、OpenSSL 3.0.13。在任務工作樹根目錄以 `env -i HOME="$HOME" PATH="$PATH" LANG=C.UTF-8 CI=1` 隔離測試環境，使用以下指令。

```bash
timeout 150s pnpm --filter @drts/bank-console-web exec vitest run tests/unit/statements-artifacts.test.ts tests/unit/bank-statement-dispute-and-signed-artifact.test.ts --maxWorkers=1 --testTimeout=20000
timeout 210s pnpm exec vitest run tests/unit/system-remediation/sr-bank-003/ tests/unit/system-remediation/sr-live-doc-001/ --maxWorkers=1 --testTimeout=20000
timeout 100s pnpm --filter @drts/bank-console-web exec tsc --noEmit --incremental false
timeout 30s git diff --check 8594f3ffb7de4a255b6782b879d2346a460ae7db...HEAD
```

### P1 退修與重驗（文字對帳單的測試金鑰）

Codex 獨審 [PR #3903](https://github.com/ajoe734/drts-fleet-platform/pull/3903) 的首輪候選 `5f3a3b974aea5570e05f83a5bef4b505b6d5bcc4`（generation `3e6f906827f94f41ac5a0bd8c917aed1`）時發現，`live-document-acceptance.test.ts` 的 `generateTestEcdsaKeyPair` 提供 P-256 私鑰。`buildArtifactText` 經 `signPayloadBytes` 拒絕非 RSA 金鑰後產生 `UNSIGNED`，Python 只核對文字摘要。首輪 5 檔單測未執行這些 HTTP 案例。

修正提交 `1ff82064263efe64736f012ab011667d685429d8` 只改文字替身的 `generateTestRsaKeyPair` 與呼叫端。每次產生臨時 RSA-2048 金鑰對，錯誤公鑰取自另一對。保留非 RSA 拒絕、正式 PDF 下載、獨立驗證器及 `liveSigningGatePassed`。新候選為此提交後緊接的本文件更新，完整 SHA 見同一 PR 的本輪交接與主工作區 `.local/sr-live-doc-001-dev-2/40-final-text.log` 首行。

| 文字驗收情境 | 首輪重現（31，探針退出 1）                      | 修正結果（33，探針退出 0）                                                                                               |
| ------------ | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 正確公鑰     | 摘要相符，`UNSIGNED`，驗簽值為 `null`，門檻拒絕 | Python 退出 0，摘要相符，`SIGNED`，驗簽成功，門檻通過                                                                    |
| 另一對公鑰   | 同樣回傳 `UNSIGNED`，未嘗試驗簽                 | Python 退出 1，摘要仍相符，驗簽失敗，`TAMPERED`，門檻拒絕                                                                |
| 下載後異動   | 原件為 `UNSIGNED`，異動後僅憑摘要不符即被拒絕   | 先用正確公鑰確認原件通過，再將帳單 ID 的月份從 08 改為 09，僅改一個位元組。Python 退出 1，摘要不符，`TAMPERED`，門檻拒絕 |
| 未配置私鑰   | 無金鑰時 Python 退出 0，`UNSIGNED`，門檻拒絕    | 呼叫端明確指定 `privateKeyPem: null`，相同結果，不受環境簽署設定影響                                                     |

探針 30 取用驗收檔的金鑰函式、合成帳單與異動片段，以記憶體 `Response` 代替 HTTP，未測連線與工作階段。實際執行 `downloadArtifact`、`runIndependentBankVerifier`、Python、OpenSSL 與原門檻。於各版本工作樹根目錄執行下列命令，`D` 指向上述主工作區證據目錄。

```bash
env -i HOME="$HOME" PATH="$PATH" LANG=C.UTF-8 CI=1 timeout 25s node --input-type=module < "$D/30-text-probe.mjs"
```

沿用上列版本與回歸命令。34、35 分別通過 63 與 77 項，0 失敗、0 略過。36 至 39 的八檔 ESLint、根目錄四個入口與依賴的 TypeScript 檢查、銀行端 tsc、分支差異檢查均退出 0。新候選的探針、兩組回歸與差異檢查分別記於 40 至 43。完整 HTTP 案例留待同候選 hosted CI，另需 Codex 獨審。舊版 runs `49119979332`、`49119979610` 不作為新候選證據。

### 原卡仍需四項正式證據

| 原卡驗收鍵                           | 授權流程待取得                                                                              |
| ------------------------------------ | ------------------------------------------------------------------------------------------- |
| `authorized_storage_and_signer`      | 同版授權儲存物件、實際簽署來源及金鑰對應紀錄。                                              |
| `role_scoped_artifact_download`      | 正式 WIF 與四種工作階段的去識別紀錄，涵蓋銀行財務、銀行受限檢視、租戶及跨租戶的下載與拒絕。 |
| `independent_signature_verification` | 正式下載的原始 PDF、分離式簽章及摘要、外部授權公鑰來源和獨立驗簽結果。                      |
| `live_candidate_sha`                 | 正式候選、實際部署、回應標頭與執行紀錄的同版對照，另記 workflow SHA。                       |

本輪未啟動服務，未執行瀏覽器、正式驗收或部署，未讀取實際金鑰或調整權限。以下保留 #3891 當時的結果，供比較。

## SR-LIVE-DOC-001-DEV 離線回歸（2026-12-13，歷史基準）

**目前下載的 PDF 可通過受控下載 HMAC 驗證，交給原獨立驗證器仍失敗。** 原因是驗證器先以 UTF-8 讀取文字清單。實際 PDF 觸發 `UnicodeDecodeError`，程序退出 1，尚未計算清單摘要，也沒有執行 OpenSSL。這個結果不能判定 PDF 遭竄改，也不能證明簽署人身分。

本卡由 Codex2 實作，交 Codex 依同一候選獨審。查證基準為 `a9fe501a14bc84e17fd06f0c7728892095e9c16d`，任務分支 `codex2/sr-live-doc-001-dev` 起點為 `0c84d3253a17231f8d0509260d324b53bef24c4c`。以 `git diff --exit-code` 逐段比對 #3874（`a7e370ab06fbd30d42590f96a3f60f41ab8a4175`）至基準、基準至分支起點，以下服務、控制器、下載路由、受控下載函式、Next 設定、驗收測試、runner、單元測試與 Python 驗證器均相同（兩段皆退出 0）。

### 兩套契約

1. **PDF 與受控下載。** `apps/api/src/modules/billing-settlement/billing-settlement.service.ts` 的 `downloadTenantSettlementStatementArtifact` 以 `renderBillingDocumentPdf` 產生 PDF，經 `documentArtifactStore.put` 取得檔案 SHA-256。`apps/api/src/common/controlled-download.ts` 的 `createControlledDownloadMetadata` 用共用密鑰對 `report`、檔案 ID、檔案摘要、簽發與到期時間、金鑰 ID 和版本計算 HMAC-SHA256。`billing-settlement.controller.ts` 的同名方法回傳 PDF 和標頭。`X-DRTS-Artifact-Sha256` 是上述簽署輸入，`X-DRTS-Statement-Manifest-Hash` 則來自 `buildTenantSettlementStatement` 的帳單資料。兩者不能互換。
2. **銀行後台轉送。** `apps/bank-console-web/app/artifacts/statements/[id]/route.ts` 的 `GET` 檢查租戶、角色、PDF MIME 與檔頭。`validateSignedArtifactHeaders` 核對檔案 ID、實際摘要、可用的帳單摘要、標頭格式及時效，轉送八個 `X-DRTS-*` 標頭，未轉送下載 URL。此處沒有以共用密鑰重算 HMAC，也沒有用公鑰驗簽。`x-drts-candidate-sha` 另由 `apps/bank-console-web/next.config.ts` 的 `headers()` 取自 `DRTS_CANDIDATE_SHA`，未配置時為 `unconfigured`。
3. **獨立驗簽。** `tests/e2e/system-remediation/sr-live-doc-001/live-document-acceptance.test.ts` 的本機替身用 `buildArtifactText` 產生附有 `DIGITAL SIGNATURE & AUDIT MANIFEST` 的文字。正式銀行案例下載原始位元組、比對部署 SHA，再呼叫同目錄 `live-document-runner.ts` 的 `runIndependentBankVerifier`。`tests/unit/system-remediation/sr-bank-003/verify_artifact.py` 解析文字、比對 payload SHA-256，對 `SIGNED` 使用指定公鑰執行 OpenSSL 驗簽。`liveSigningGatePassed` 仍要求程序成功、摘要相符、`SIGNED` 且公鑰驗簽成功。沒有把 PDF 轉成文字或重新簽製。

### 驗收逐項對照

| 驗收項與觸發情境                         | 原始碼與修正                                                                                                                         | 舊版重現與修正版結果                                                                                                                                                                                            | 命令、退出碼與證據                                           | 限制                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| HMAC 有效的 PDF 交給原驗證器             | 新單元測試經 `handleOwnedMobilityTripCompleted`、正式控制器、`downloadArtifact`、`verifyControlledDownloadSignature`、原 Python 程序 | HMAC 有效，改用帳單資料摘要為 `signature_invalid`。原驗證器退出 1、stdout 空、`UNKNOWN`。修正後仍拒絕，另報 `PDF_UNSUPPORTED_BY_TEXT_VERIFIER`，摘要和簽章兩項均為 `null`                                       | A 退出 0，B 退出 1 → 0，C、D 退出 0                          | 使用記憶體儲存、合成行程、臨時密鑰和模擬 HTTP 回應。D 另測真正的路由，模擬其上游                  |
| 缺少獨立簽章或候選證據                   | `runIndependentBankVerifier` 分類解析失敗。`downloadArtifact` 僅對指定正式對帳單的成功回應呼叫 `requireLiveStatementCandidate`       | 純文字缺清單回報 `INVALID_TEXT_MANIFEST`。缺公鑰或簽章位元組均拒絕。原下載函式只回傳 SHA，由外層斷言比對。現於讀取內容前區分缺少或無效的 `CANDIDATE_SHA`、缺少或不符的回應標頭，拒絕空白、`unconfigured` 及錯版 | B 六個 SHA 案例原先均回傳 200，修正後均依原因拒絕。C 退出 0  | 測試 SHA 為合成值。`GITHUB_SHA`、`WORKFLOW_SHA` 不能替代部署證據。保留原驗收斷言及非 2xx 錯誤處理 |
| 公鑰正反例                               | 既有 `buildArtifactText`、Python 與 `liveSigningGatePassed`                                                                          | 保留正確公鑰通過、錯誤公鑰與內容異動拒絕。`UNSIGNED` 明確停用測試私鑰，摘要正確且程序退出 0 仍不通過簽章門檻                                                                                                    | C 退出 0                                                     | RSA 測試金鑰僅驗證文字契約                                                                        |
| 限時離線回歸、差異檢查、同候選 CI 及獨審 | 下列版本、指令及本卡候選紀錄                                                                                                         | 本機回歸及差異檢查通過。候選以交接時完整 HEAD、遠端分支和 PR head 核對                                                                                                                                          | C 至 E 退出 0。CI 與 Codex 審查由本卡同一 SHA 的交付紀錄追蹤 | 本文未宣告 CI、獨審、合併或正式驗收通過                                                           |

### 重跑與證據

Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、Python 3.12.3、OpenSSL 3.0.13。執行紀錄位於主工作區 `.local/sr-live-doc-001-dev/`，以下指令自任務工作樹根目錄執行。篩選未執行的案例不列為通過。

- A 在 `4436a952e8ab3ec20e83f26a2726d2bccded0359` 保留原 runner，1 通過、37 未選（`02-anchor.log`）。
- B 將新斷言套用到 A 的 runner，限時 90 秒，結果為 7 失敗、37 未選（`04-red.log`）。修正至 `0d9b63e1c7cf7450e9d7649cbdfde6cb57c522f2` 後限時 100 秒， 7 通過、37 未選（`05-green.log`）。
- C 在 `8df7499dd5c0ea7866ae7a47ea7aef83ecafecc4` 跑兩個完整單元測試目錄，3 檔 74 通過、0 略過（`09-units.log`）。
- D 在 `0d9b63e1c` 另跑銀行路由 6 通過、55 未選，API 1 通過、13 未選（`07-bank.log`、`08-api.log`）。後續沒有改這兩個套件。
- E 在 `8df7499dd` 檢查兩個 TypeScript 檔及分支差異。另以 TypeScript 5.9.3 讀取根 `tsconfig.json`，限兩檔的語法與語意診斷為 0（`11-types.log`）。

```bash
unit=tests/unit/system-remediation/sr-live-doc-001/live-document-runner.test.ts
runner=tests/e2e/system-remediation/sr-live-doc-001/live-document-runner.ts
# A
timeout 90s pnpm exec vitest run "$unit" -t 'verifies the PDF download HMAC'
# B
timeout 100s pnpm exec vitest run "$unit" -t 'SR-LIVE-DOC-001-DEV'
# C
timeout 210s pnpm exec vitest run tests/unit/system-remediation/sr-live-doc-001/ tests/unit/system-remediation/sr-bank-003/ --maxWorkers=1 --testTimeout=20000
# D
timeout 150s pnpm --filter @drts/bank-console-web exec vitest run tests/unit/statements-artifacts.test.ts tests/unit/bank-statement-dispute-and-signed-artifact.test.ts --maxWorkers=1 --testTimeout=20000 -t 'allows bank_finance and bank_program_admin to download statement|GET /artifacts/statements|R2.4:|R4.3:'
timeout 150s pnpm --filter @drts/api exec vitest run tests/unit/bank-statement-dispute-and-signed-artifact.test.ts --testTimeout=20000 -t 'renders a real signed PDF artifact'
# E
timeout 75s pnpm exec eslint "$runner" "$unit" --max-warnings=0
git diff --check origin/dev...HEAD
```

### 接回原驗收

[SR-LIVE-DOC-001](../../03-runbooks/system-remediation-20260906/SR-LIVE-DOC-001.md) 仍須補足四項正式來源。本卡不變更原卡、候選、產品簽章、IAM 或工作流程，未啟服務、執行瀏覽器測試或操作外部驗收資源。

| 原卡證據                             | 仍需取得的資料                                                                                      |
| ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `authorized_storage_and_signer`      | 同一部署版本的授權儲存與簽署來源、實際檔案識別及金鑰對應。既有共享環境檔案往返只涵蓋當時的儲存行為  |
| `role_scoped_artifact_download`      | 既有 WIF 與正式角色工作階段的去識別下載及拒絕紀錄，含銀行匯出、受限角色和跨租戶案例                 |
| `independent_signature_verification` | 可綁定實際下載內容的獨立簽章、授權公鑰及相容驗證契約。現行 PDF 標頭未提供原文字驗證器需要的簽章清單 |
| `live_candidate_sha`                 | 正式候選、部署版本、實際回應標頭與同版執行紀錄，另記工作流程 SHA                                    |

[DOC-LIVE-RUNNER-UPGRADE-20261005](live-document-acceptance-runner.md) 可在 `live-document-acceptance.test.ts` 的正式銀行下載案例接回上述診斷。原候選 `992975969b8e32c402d9a776ee7b090c20724a82` 與歷史審查紀錄不變。仍需取得同版 WIF、四角色及各文件正反例、缺證據非零退出紀錄，依原流程核對同候選 CI 與獨審。HMAC、離線測試資料與本卡的 CI 都不抵扣正式驗收。
