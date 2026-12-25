# 共享 dev 獨立銀行對帳單簽章與公鑰成對實跑收據（2026-12-25）

- 工單：`DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-7`（原卡 `DOC-LIVE-RUNNER-UPGRADE-20261005`，關聯 `SR-LIVE-DOC-001`）
- Owner：`Gemini2`／Reviewer：`Claude2`
- 日期：`2026-12-25`
- 寫入範圍：`docs/04-uat/evidence/shared-dev-bank-check-20261225.md`（單檔新增）

## 摘要判定

- **實跑結論：通過（`mode: "shared_dev_bank_check"`、`status: "passed"`）。**
  - GitHub repository secret `SR_LIVE_DOC_LIVE_PUBLIC_KEY_PEM`（SPKI DER SHA-256 指紋 `398dec186a2a68eef037ef3d24819aeffcbed9b65abf506dd18e597b9196bb0c`）與共享 dev 部署版本 `1e57a54869ea6a17f5418d46a9ce986a2087b65e` 掛載之銀行簽章私鑰（回應 key ID：`drts-dev-bank-20261010`）**成對**。
  - 下載之對帳單 PDF（`settlement-statement-tenant-demo-001-2026-03`）通過未修改的獨立驗證程式 `tests/unit/system-remediation/sr-bank-003/verify_artifact.py` 驗簽（`exit_code: 0`、`hash_match: true`、`signature_status: "SIGNED"`、`signature_verified: true`、`diagnostic: null`）。
  - `bank_ops_viewer`、竄改角色（`&role=bank_finance`）、偽造工作階段三種請求皆回傳 `HTTP 403 FORBIDDEN`，且均無夾帶檔案內容（`response_contains_file_content: false`）。
  - 所有回應（送出前 API `/health` 與本次 7 個銀行後台請求）之 `x-drts-candidate-sha` 標頭皆精確等於 `1e57a54869ea6a17f5418d46a9ce986a2087b65e`，無缺少或不符。
- **邊界與限制（重要）：**
  - 角色來自共享 dev 示範登入（`role_source: "dev_demo_login"`、`BANK_CONSOLE_DEMO_LOGIN=true`），該入口會依呼叫者指定的銀行代碼與角色簽發工作階段，不核對真人身分。
  - **`official_acceptance_satisfied: false`**。本證據**不得**算成五個正式現場驗收案例通過或真人角色核發證據。
  - 本卡未部署、未修改 IAM／密鑰／變數／工作流／產品程式，未於本機啟動服務、瀏覽器或 Docker；未改動原卡 `DOC-LIVE-RUNNER-UPGRADE-20261005` 或 `SR-LIVE-DOC-001` 之候選與四項正式驗收鍵。

## 一、開發基準與既有實跑收據核對

- 分支：`gemini2/doc-live-runner-upgrade-20261005-dev-7`
- `origin/dev` 完整基準 SHA（開工與送出當下）：`70824dbda88fce730f54798212899bf73da0dbfd`
- 包含 `DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-6`（PR #4611）核對：
  - `git merge-base --is-ancestor 31566ea94eb642e1497478f5bbeb253a187d9b25 70824dbda88fce730f54798212899bf73da0dbfd` → 退出碼 `0`（確認已包含）。
  - `git merge-base --is-ancestor 31566ea94eb642e1497478f5bbeb253a187d9b25 origin/dev` → 退出碼 `0`。
- 既有實跑收據查核（`2026-12-25T09:04:44Z`，本機原始紀錄 `.local/doc-live-runner-upgrade-20261005-dev-7/pre-dispatch.txt`）：
  - 查詢最近 5 筆 `live-document-acceptance.yml` 執行：`51694172119`、`51691939914`、`51687825522`、`45124285777`、`45106331718`，全部為 `push` 觸發，且皆非針對 `1e57a54869ea6a17f5418d46a9ce986a2087b65e` 之 `shared_dev_bank_check` 實跑收據。
  - 全部 `workflow_dispatch` 歷史紀錄核對（`gh run list --workflow live-document-acceptance.yml --event workflow_dispatch --limit 20`），共 3 筆：
    - `51760018513`（`2026-12-25T09:05:06Z`，`headSha: 70824dbda88fce730f54798212899bf73da0dbfd`，本次實跑）
    - `41563576542`（`2026-11-03T02:02:18Z`，`headSha: 85629f05c44a2a13b94b90cc9f187801808e86ec`）
    - `38917609272`（`2026-10-16T14:40:04Z`，`headSha: 6a5bf01d2a7ae2be9a0991332ba8d3fd2c66a6f5`）
    - 可確認送出前並無針對部署 SHA `1e57a54869ea6a17f5418d46a9ce986a2087b65e` 之既有 `shared_dev_bank_check` 收據。
  - 結論：尚無同一部署版本之獨立銀行檢查收據，故依工單執行一次；run `51760018513` 完成並取得收據後，不再重跑。

## 二、送出前共享 dev 狀態與併行查核

原始紀錄位於 `/home/lupin/workspace/drts-fleet-platform/.local/doc-live-runner-upgrade-20261005-dev-7/pre-dispatch.txt`（查詢區間：`2026-12-25T09:04:44Z` – `2026-12-25T09:04:47Z`）。

### 2.1 共享 dev 當時部署版本

- 查詢時間：`2026-12-25T09:04:46Z`（回應 `date: Fri, 25 Dec 2026 09:04:47 GMT`）
- 端點：`GET https://drts-dev-api-r6ykdme3wa-uc.a.run.app/health`
- 結果：HTTP `200`
  - 標頭 `x-drts-candidate-sha`: `1e57a54869ea6a17f5418d46a9ce986a2087b65e`
  - 回應本文：`service: "api"`、`status: "ok"`、`candidate_sha: "1e57a54869ea6a17f5418d46a9ce986a2087b65e"`

### 2.2 銀行後台網址來源（非猜測）

- Repository variables（`gh variable list`）：`DEV_GCP_PROJECT_ID=drts-dev-devcc-20260825`、`DEV_GCP_REGION=us-central1`、`DEV_GCP_BANK_CONSOLE_SERVICE=drts-dev-bank-console-web`。
- 部署紀錄來源：最近一次成功的 `deploy-dev.yml` run `51560880604`（`headSha: 1e57a54869ea6a17f5418d46a9ce986a2087b65e`，`2026-12-24T09:59:41Z` – `2026-12-24T11:14:53Z`，`conclusion: success`）之 `Dev health check`（job `159368064317`）日誌紀錄 `id_token_audience: https://drts-dev-bank-console-web-r6ykdme3wa-uc.a.run.app`。
- 採用網址：`https://drts-dev-bank-console-web-r6ykdme3wa-uc.a.run.app`。

### 2.3 併行工作流查核

- 查詢時間：`2026-12-25T09:04:47Z`
- 活躍工作流總數（`queued` 23、`pending` 5、`in_progress` 4）：共 32 筆。
  - `.github/workflows/ci-integ.yml`: 17
  - `.github/workflows/ci.yml`: 10
  - `.github/workflows/ops-shell-acceptance.yml`: 1
  - `.github/workflows/driver-ios-trip-map-simulator.yml`: 1
  - `driver-android-activation-emulator.yml`（來自其他 PR 分支，非 `dev` 檔案）: 1
  - `driver-android-lifecycle-emulator.yml`（來自其他 PR 分支，非 `dev` 檔案）: 1
  - `.github/workflows/passenger-ios-return-simulator.yml`: 1
- **`deploy-dev.yml`：0 筆**
- **`live-document-acceptance.yml`：0 筆**
- **其他共享 dev 驗收工作流：0 筆**

## 三、單次獨立銀行檢查執行資訊

已依 [live-document-acceptance-runner.md](../system-remediation-20260906/live-document-acceptance-runner.md) 與 `.github/workflows/live-document-acceptance.yml`（DEV-6 合併後欄位契約）以單次原生核准送出；未填入 `live_target_origin`、`live_api_origin`、`live_tenant_console_origin` 或 `live_platform_admin_origin`。

送出指令參數（紀錄於 `.local/doc-live-runner-upgrade-20261005-dev-7/dispatched-run.json`，送出時間 `2026-12-25T09:05:03Z`）：

```sh
gh workflow run live-document-acceptance.yml \
  --ref dev \
  -f candidate_sha=1e57a54869ea6a17f5418d46a9ce986a2087b65e \
  -f shared_dev_bank_check_origin=https://drts-dev-bank-console-web-r6ykdme3wa-uc.a.run.app
```

| 欄位                                        | 值                                                                                                                                        |
| :------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------- |
| Workflow                                    | `Live Document Acceptance (SR-LIVE-DOC-RUNNER-001)` (`live-document-acceptance.yml`)                                                      |
| Run ID / Run Number                         | `51760018513` / `44`                                                                                                                      |
| Run URL                                     | `https://github.com/ajoe734/drts-fleet-platform/actions/runs/51760018513`                                                                 |
| Attempt                                     | `1`                                                                                                                                       |
| Job ID / Name                               | `160012806257` / `acceptance`                                                                                                             |
| Job URL                                     | `https://github.com/ajoe734/drts-fleet-platform/actions/runs/51760018513/job/160012806257`                                                |
| 時間軸（UTC）                               | 建立 `09:05:06Z` → job 開始 `09:17:48Z` → 完成 `09:19:14Z`（`conclusion: success`）                                                       |
| 檢查時間（`checked_at`）                    | `2026-12-25T09:18:59.164Z`                                                                                                                |
| 工具版本 SHA（`workflow_sha` / `tool_sha`） | `70824dbda88fce730f54798212899bf73da0dbfd`                                                                                                |
| 檢出與離線測試歸屬                          | `checkout_target: "workflow_sha"`、`checked_out_sha: "70824dbda88fce730f54798212899bf73da0dbfd"`、`offline_tests_subject: "tool_version"` |
| 部署版本 SHA（`candidate_sha`）             | `1e57a54869ea6a17f5418d46a9ce986a2087b65e`                                                                                                |
| `live_target_origin`                        | 未填入                                                                                                                                    |
| 目標銀行後台 / 銀行代碼                     | `https://drts-dev-bank-console-web-r6ykdme3wa-uc.a.run.app` / `acme`（預設）                                                              |
| 獨立驗證程式                                | `tests/unit/system-remediation/sr-bank-003/verify_artifact.py`（未修改）                                                                  |
| 獨立驗證程式 SHA-256                        | `a9d0cd24b937eeeac2b548f48bc7f32501368952852b439d1545f4c10d833dde`                                                                        |
| 離線套件結果（針對 `tool_sha`）             | `371 passed \| 5 skipped (376)`；5 個正式現場案例全部 skipped（`live_target_origin supplied: False`）                                     |
| 其他步驟隔離結果                            | `bank_login` / `tenant_session` / `document_samples` / `shared_dev_roundtrip` 全部 `skipped`                                              |

`verify_checkout` 日誌實證：

- `Resolved HEAD: 70824dbda88fce730f54798212899bf73da0dbfd`
- `Checkout target: workflow_sha`
- `Target candidate SHA (verified via x-drts-candidate-sha): 1e57a54869ea6a17f5418d46a9ce986a2087b65e`
- `Verified workflow SHA 70824dbda88fce730f54798212899bf73da0dbfd is in origin/dev history.`

## 四、每個回應之部署版本標頭（`x-drts-candidate-sha`）核對

| #   | 請求                                                                                                                 | 預期部署版本 SHA                           | 實際 HTTP | `x-drts-candidate-sha` 核對方式與實測值                                                                         | 判定 |
| :-- | :------------------------------------------------------------------------------------------------------------------- | :----------------------------------------- | :-------- | :-------------------------------------------------------------------------------------------------------------- | :--- |
| 1   | 前置 `GET https://drts-dev-api-r6ykdme3wa-uc.a.run.app/health`                                                       | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `200`     | 實測標頭 `1e57a54869ea6a17f5418d46a9ce986a2087b65e`（紀錄於 `pre-dispatch.txt`）                                | 相符 |
| 2   | `POST /api/auth/login`（`bank: "acme"`, `role: "bank_finance"`）                                                     | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `303`     | `requestBankDemoLogin`（`live-document-runner.ts:880-886`）嚴格相等斷言通過；缺少或不符即拋錯中止               | 相符 |
| 3   | `POST /api/auth/login`（`bank: "acme"`, `role: "bank_ops_viewer"`）                                                  | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `303`     | `requestBankDemoLogin`（`live-document-runner.ts:880-886`）嚴格相等斷言通過；缺少或不符即拋錯中止               | 相符 |
| 4   | `GET /statements?bank=acme&locale=en`（`bank_finance`）                                                              | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `200`     | `shared-dev-bank-check.mjs:456-463` 嚴格相等斷言通過；缺少或不符即拋錯中止                                      | 相符 |
| 5   | `GET /artifacts/statements/settlement-statement-tenant-demo-001-2026-03.pdf`（`bank_finance`）                       | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `200`     | `shared-dev-bank-check.mjs:501-505` 嚴格相等斷言通過；缺少或不符即拋錯中止                                      | 相符 |
| 6   | `GET /artifacts/statements/settlement-statement-tenant-demo-001-2026-03.pdf?bank=acme`（`bank_ops_viewer`）          | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `403`     | 收據原值 `rejections.bank_ops_viewer.candidate_sha = "1e57a54869ea6a17f5418d46a9ce986a2087b65e"`                | 相符 |
| 7   | `GET /artifacts/statements/settlement-statement-tenant-demo-001-2026-03.pdf?bank=acme&role=bank_finance`（竄改角色） | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `403`     | 收據原值 `rejections.bank_ops_viewer_role_tampering.candidate_sha = "1e57a54869ea6a17f5418d46a9ce986a2087b65e"` | 相符 |
| 8   | `GET /artifacts/statements/settlement-statement-tenant-demo-001-2026-03.pdf?bank=acme`（偽造工作階段）               | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `403`     | 收據原值 `rejections.forged_session.candidate_sha = "1e57a54869ea6a17f5418d46a9ce986a2087b65e"`                 | 相符 |

全部 8 個回應皆具相符的 `x-drts-candidate-sha`，無缺少或不符。

## 五、公鑰指紋、回應 Key ID、內容雜湊與簽章驗證判讀

- 發現並下載之已簽章對帳單：
  - `statement_id`: `settlement-statement-tenant-demo-001-2026-03`
  - `statement_download_path`: `/artifacts/statements/settlement-statement-tenant-demo-001-2026-03.pdf`
  - `pdf_byte_length`: `18920`
  - `pdf_sha256`: `28419c3da615ad9d6d7887cd7e3761247ac234c3dc76303d56fdf6f1bd827049`
- 金鑰與驗簽結果（來源：`shared-dev-bank-check.json`）：
  - `public_key_fingerprint`（`SR_LIVE_DOC_LIVE_PUBLIC_KEY_PEM` 之 SPKI DER SHA-256 指紋）：`398dec186a2a68eef037ef3d24819aeffcbed9b65abf506dd18e597b9196bb0c`
  - `response_key_id`：`drts-dev-bank-20261010`
  - `verification.verifier_script`：`tests/unit/system-remediation/sr-bank-003/verify_artifact.py`
  - `verification.verifier_script_sha256`：`a9d0cd24b937eeeac2b548f48bc7f32501368952852b439d1545f4c10d833dde`
  - `verification.exit_code`：`0`
  - `verification.passed`：`true`
  - `verification.hash_match`：`true`
  - `verification.signature_status`：`"SIGNED"`
  - `verification.signature_verified`：`true`
  - `verification.diagnostic`：`null`

### 依 runner 文件對照表判讀

[live-document-acceptance-runner.md](../system-remediation-20260906/live-document-acceptance-runner.md) 的「Reading a failed signature check」對照表用於判讀簽章未通過（`SR-BANK-003: signature not verified`）的四種情形：

| Content matches | Fingerprints | Meaning（失敗情境）                                                  |
| :-------------- | :----------- | :------------------------------------------------------------------- |
| `no`            | any          | The content was changed after its hash was set                       |
| `yes`           | differ       | The run was given the wrong public key                               |
| `yes`           | equal        | The signature was changed, or the content and its hash were together |
| `not checked`   | any          | The verifier could not read the file or its signature headers        |

本次實跑並未觸發任何失敗情境：內容雜湊核對為 `hash_match: true`（`Content matches = yes`），且以 `SR_LIVE_DOC_LIVE_PUBLIC_KEY_PEM`（指紋 `398dec186a2a68eef037ef3d24819aeffcbed9b65abf506dd18e597b9196bb0c`）執行 OpenSSL 簽章驗證直接成功（`signature_status: "SIGNED"`、`signature_verified: true`、`exit_code: 0`、`diagnostic: null`）。

**判定：公鑰與部署中簽章私鑰（key ID `drts-dev-bank-20261010`）成對，無需更新 `SR_LIVE_DOC_LIVE_PUBLIC_KEY_PEM` 或雲端簽章金鑰設定。**

## 六、三種拒絕請求核對結果

| 情境鍵（`shared-dev-bank-check.json`） | 請求條件                                                             | 實際狀態碼 | 錯誤碼      | `x-drts-candidate-sha`                     | 夾帶檔案內容（`response_contains_file_content`） | `passed` | 程式斷言之拒絕訊息（`shared-dev-bank-check.mjs:563-627`） |
| :------------------------------------- | :------------------------------------------------------------------- | :--------- | :---------- | :----------------------------------------- | :----------------------------------------------- | :------- | :-------------------------------------------------------- |
| `bank_ops_viewer`                      | 以 `bank_ops_viewer` 示範工作階段請求下載                            | `403`      | `FORBIDDEN` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `false`                                          | `true`   | 含 `is not authorized to export statements`               |
| `bank_ops_viewer_role_tampering`       | 以 `bank_ops_viewer` 示範工作階段請求下載並附加 `&role=bank_finance` | `403`      | `FORBIDDEN` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `false`                                          | `true`   | 含 `Role parameter tampering detected`                    |
| `forged_session`                       | 以偽造簽章工作階段（全 `0` 64 碼簽章）請求下載                       | `403`      | `FORBIDDEN` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `false`                                          | `true`   | 含 `Invalid or forged session signature`                  |

## 七、成品清單、SHA-256 與 `run-status.json` 原值

兩個 GitHub Actions 成品已下載至 `/home/lupin/workspace/drts-fleet-platform/.local/doc-live-runner-upgrade-20261005-dev-7/run-51760018513/` 並以 `sha256sum -c sha256sums.txt` 逐檔驗證全數 `OK`：

### 7.1 壓縮成品（與 GitHub API `digest` 相符）

| 成品名稱                                                            | Artifact ID   | 大小（bytes） | ZIP SHA-256                                                        |
| :------------------------------------------------------------------ | :------------ | :------------ | :----------------------------------------------------------------- |
| `shared-dev-bank-check-1e57a54869ea6a17f5418d46a9ce986a2087b65e`    | `17839715137` | `1289`        | `8453e7e0b9f9e0ebf72a0d8f7bab6e4d311b2a04bba015ca468e5d62115da4e4` |
| `live-document-acceptance-1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `17839252728` | `21553`       | `e5797d79b2bf5fc23b2fb4dae9f774dda13708ec3ed240ae43c8df863ae9c57c` |

### 7.2 解壓檔案清單與 SHA-256

| 來源成品                               | 檔名                          | 大小（bytes） | SHA-256                                                            |
| :------------------------------------- | :---------------------------- | :------------ | :----------------------------------------------------------------- |
| `shared-dev-bank-check-1e57a548...`    | `shared-dev-bank-check.json`  | `2950`        | `936b75f0ef0608f981604b74d3e33efeee5bcaed284454783b5c8601b9ec0c64` |
| `live-document-acceptance-1e57a548...` | `run-status.json`             | `1397`        | `b43d1b3cd3e44de552aa0d9fe36a7d636604707eb1fdd321a47702edb2627e15` |
| `live-document-acceptance-1e57a548...` | `execution-log.txt`           | `21765`       | `f267d5d220f3801a4ea0c80f32b4de9ae35cbb35e542892cb7a21e9667577d83` |
| `live-document-acceptance-1e57a548...` | `test-report.json`            | `225478`      | `772737fcc2c096fd71556a16d9e396d0c45cb9c64c89cfe9817fbcd24f20dac9` |
| `live-document-acceptance-1e57a548...` | `evidence-runner-record.json` | `121`         | `d17676145f70902bbafb37c594600028ec29d7262175d986c19ce1ef11cfdbc9` |

### 7.3 `run-status.json` 原值

```json
{
  "candidate_sha": "1e57a54869ea6a17f5418d46a9ce986a2087b65e",
  "workflow_sha": "70824dbda88fce730f54798212899bf73da0dbfd",
  "tool_sha": "70824dbda88fce730f54798212899bf73da0dbfd",
  "checkout_target": "workflow_sha",
  "checked_out_sha": "70824dbda88fce730f54798212899bf73da0dbfd",
  "offline_tests_subject": "tool_version",
  "offline_tests_sha": "70824dbda88fce730f54798212899bf73da0dbfd",
  "verify_artifact_path": "tests/unit/system-remediation/sr-bank-003/verify_artifact.py",
  "verify_artifact_sha256": "a9d0cd24b937eeeac2b548f48bc7f32501368952852b439d1545f4c10d833dde",
  "mode": "shared_dev_bank_check",
  "status": "passed",
  "validate_inputs_outcome": "success",
  "verify_checkout_outcome": "success",
  "install_outcome": "success",
  "harness_outcome": "success",
  "gate_outcome": "success",
  "bank_login_source": "stored_cookie",
  "bank_login_outcome": "skipped",
  "tenant_session_outcome": "skipped",
  "tenant_session_revoke_outcome": "skipped",
  "document_samples_outcome": "skipped",
  "shared_dev_bank_check_enabled": true,
  "shared_dev_bank_check_outcome": "success",
  "shared_dev_bank_check_status": "passed",
  "shared_dev_bank_check_evidence_present": true,
  "shared_dev_roundtrip_enabled": false,
  "shared_dev_roundtrip_outcome": "skipped",
  "shared_dev_roundtrip_status": null,
  "shared_dev_roundtrip_evidence_present": false,
  "report_present": true
}
```

失敗原因：無（`shared-dev-bank-check.json` 之 `errors: []`、`missing_items: []`）。註：`bank_login_source: "stored_cookie"` 為 workflow input 預設值，因未填入 `live_target_origin`，`bank_login_outcome` 為 `"skipped"`，未讀取亦未傳入任何預存銀行 cookie。

## 八、角色來源揭露、正式驗收界線與敏感資料排查

- `role_source`: `"dev_demo_login"`
- `official_acceptance_satisfied`: `false`
- `missing_real_role_sessions`（收據原值）：
  - `SR_LIVE_DOC_LIVE_SESSION_COOKIE`
  - `SR_LIVE_DOC_LIVE_SESSION_COOKIE_BANK_OPS_VIEWER`
  - `SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT`
- `missing_for_official_acceptance`（收據原值）：
  - 上述三項 secret 名稱
  - `official_5_case_live_acceptance_run`
- **明確聲明**：本收據角色來自共享 dev 示範登入（`BANK_CONSOLE_DEMO_LOGIN=true`），僅證明公鑰成對、對帳單 PDF 簽章有效、各回應部署版本標頭相符與三種拒絕請求回傳 `403 FORBIDDEN` 無檔案內容；**不可**當作五個正式現場驗收案例通過或真人角色核發證據。
- **敏感資料排查**：本檔僅記錄中繼資料、SHA、公鑰 SPKI SHA-256 指紋、對帳單 ID／路徑／PDF SHA-256 與 HTTP 狀態碼；**不含任何 cookie、token、JWT、簽章下載連結（`sig=`）、PEM 內容或對帳單內文**。

## 九、接回位置

本檔合併至 `dev` 後，請回報以下兩張原卡：

- `DOC-LIVE-RUNNER-UPGRADE-20261005`
- `SR-LIVE-DOC-001`

回報內容：本卡完整合併 SHA、run `51760018513`（attempt `1`、job `160012806257`）、工具版本 SHA `70824dbda88fce730f54798212899bf73da0dbfd`、部署版本 SHA `1e57a54869ea6a17f5418d46a9ce986a2087b65e`，以及判定「`SR_LIVE_DOC_LIVE_PUBLIC_KEY_PEM` 與部署簽章金鑰（`drts-dev-bank-20261010`）成對、`verify_artifact.py` 驗簽 `SIGNED` 通過、三種越權／偽造請求均回 `403 FORBIDDEN` 且無檔案內容（示範登入、`official_acceptance_satisfied: false`）」。

四個正式驗收鍵（`authorized_storage_and_signer`、`role_scoped_artifact_download`、`independent_signature_verification`、`live_candidate_sha`）與原卡候選皆保留未改、未代填，由 `Claude2` 依原契約另行核對。

## 十、交付驗證對照（`AI_COLLABORATION_GUIDE.md` §0.7）

| Finding／驗收項                                                        | 原始碼依據與修改位置                                                                                                                                            | 舊版重現 → 修正版結果                                                                                                                                                                        | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                                                                                                                                                                   | 未驗項與具體限制                                                                     |
| :--------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------- |
| 1. `origin/dev` 基準 SHA 含 DEV-6 且確認無重複收據                     | `31566ea94eb642e1497478f5bbeb253a187d9b25`、`70824dbda88fce730f54798212899bf73da0dbfd`                                                                          | 送出前無 `1e57a548...` 獨立收據 → 僅執行一次並沿用 run `51760018513`                                                                                                                         | `git merge-base --is-ancestor 31566ea9... 70824dbd...`（exit 0）；`.local/doc-live-runner-upgrade-20261005-dev-7/pre-dispatch.txt`                                                                                                                                                                                                                                                 | 本文件撰寫時 `origin/dev` 已另行前進至 `b718227c...`，本分支保留原基準 `70824dbd...` |
| 2. 送出前部署版本與無併行部署／驗收                                    | `deploy-dev.yml` run `51560880604`、`GET /health`                                                                                                               | 純文件核對，不適用舊版重現                                                                                                                                                                   | `2026-12-25T09:04:46Z`–`09:04:47Z` 查核紀錄於 `pre-dispatch.txt`（`deploy-dev`: 0、`live-doc`: 0）                                                                                                                                                                                                                                                                                 | 僅證明送出當下狀態                                                                   |
| 3. 單次獨立銀行檢查模式執行資訊                                        | `.github/workflows/live-document-acceptance.yml`、`dispatched-run.json`                                                                                         | 純實跑收據紀錄                                                                                                                                                                               | run `51760018513` attempt `1` job `160012806257`（`conclusion: success`），`tool_sha: 70824dbd...`、`candidate_sha: 1e57a548...`                                                                                                                                                                                                                                                   | 未填入 `live_target_origin`；未跑五個正式現場案例                                    |
| 4. 每個回應之 `x-drts-candidate-sha` 標頭核對                          | `live-document-runner.ts:880-886`、`shared-dev-bank-check.mjs:456-505,544-628`                                                                                  | 8/8 回應皆相符，無缺少或不符                                                                                                                                                                 | `/health` 實測標頭 + 7 個銀行後台請求嚴格斷言與 `shared-dev-bank-check.json`                                                                                                                                                                                                                                                                                                       | `login`/`/statements`/下載通過係依程式嚴格斷言不拋錯推得                             |
| 5. 公鑰指紋、key ID、雜湊與簽章成對判定                                | `tests/unit/system-remediation/sr-bank-003/verify_artifact.py`、`live-document-acceptance-runner.md`                                                            | 未修改獨立驗證程式驗證通過（`SIGNED`）                                                                                                                                                       | `public_key_fingerprint: 398dec18...`、`response_key_id: drts-dev-bank-20261010`、`hash_match: true`、`exit_code: 0`                                                                                                                                                                                                                                                               | 不等於正式環境金鑰或跨租戶驗證                                                       |
| 6. 三種拒絕請求狀態碼與是否夾帶檔案內容                                | `shared-dev-bank-check.mjs:544-628`                                                                                                                             | 3/3 皆回 `403 FORBIDDEN`、`response_contains_file_content: false`                                                                                                                            | `shared-dev-bank-check.json` `rejections.*`                                                                                                                                                                                                                                                                                                                                        | 角色來自示範登入，非真人角色工作階段                                                 |
| 7. 成品名稱、SHA-256 與 `run-status.json` 原值                         | GitHub Actions artifact IDs `17839715137`、`17839252728`                                                                                                        | 下載並逐檔雜湊驗證全數 `OK`                                                                                                                                                                  | `.local/doc-live-runner-upgrade-20261005-dev-7/run-51760018513/sha256sums.txt`（`sha256sum -c` exit 0）                                                                                                                                                                                                                                                                            | 原始成品僅存 `.local/`，不入 git                                                     |
| 8. 示範登入與 `official_acceptance_satisfied: false` 揭露              | `shared-dev-bank-check.json`                                                                                                                                    | 明列三項缺漏真人 session 與 `official_5_case_live_acceptance_run`                                                                                                                            | 本文件摘要判定與第八節                                                                                                                                                                                                                                                                                                                                                             | 四項正式驗收鍵由 `Claude2` 另行核對                                                  |
| 9. 不含 cookie、token、簽章連結或對帳單內文                            | 本文件全文                                                                                                                                                      | 以 regex 掃描驗證零命中                                                                                                                                                                      | 見 PR 交付紀錄本機掃描結果                                                                                                                                                                                                                                                                                                                                                         | 不適用                                                                               |
| 10. `prettier` 與 `git diff --check`、trailer 檢查與獨審合併           | 本文件（單檔新增）                                                                                                                                              | 本機 4 項檢查全數 exit `0`（不適用舊版重現）                                                                                                                                                 | `./node_modules/.bin/prettier --check docs/04-uat/evidence/shared-dev-bank-check-20261225.md`（exit `0`）；`git diff --check` 與 `git diff --check origin/dev...HEAD`（exit `0`）；`python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD`（exit `0`）；`python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD`（exit `0`） | 本次新候選 SHA 之 hosted CI 與 `Claude2` 獨審將於 handoff 後執行                     |
| 第 1 輪退修 Finding 1（Claude2）：第 2.3 節引用非 `dev` 工作流完整路徑 | `docs/04-uat/evidence/shared-dev-bank-check-20261225.md` 第 2.3 節；審查紀錄 `.local/doc-live-runner-upgrade-20261005-dev-7-review-claude2-a5f408344/review.md` | 舊候選 `a5f4083441bee2e18fb35863957be5e84320798d` 跑 `check_canonical_consistency.py` exit `1`（`cited-paths` 2 項） → 改寫為僅檔名並註明來自其他 PR 分支後，本輪候選 exit `0`（0 findings） | `python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD`（exit `0`）；`./node_modules/.bin/prettier --check docs/04-uat/evidence/shared-dev-bank-check-20261225.md`（exit `0`）                                                                                                                                                                    | Hosted CI `Canonical consistency` 於 handoff 後以新候選 SHA 驗證                     |
