# 第一位平台管理員初始化（staging／production）

**更新日期：** 2026-11-30 · **任務：** STAGING-ADMIN-BOOTSTRAP-20261130
**執行依據：** `.github/workflows/bootstrap-first-platform-admin.yml`、
`apps/api/src/cli/bootstrap-first-platform-admin.ts`、
`apps/api/src/modules/platform-admin/first-platform-admin-bootstrap.ts`

## 為什麼需要

嚴格模式的環境（stg、正式環境）禁止示範身分與 bootstrap header。平台管理後台的「新增人員」本身需要一位已登入的平台管理員，所以全新資料庫的第一位平台管理員只能用這個工具建立。之後的所有人員一律從平台管理後台新增，不再使用本工具。

## 安全設計

- **只建第一位。** 只要已經有任何一位啟用中的平台管理員（superadmin 或 platform_admin），工具就拒絕執行。
- **同一個 Email 可重跑。** 已建立過時回報 `already_active`，不會重複建立帳號，也不會重複寫稽核紀錄。
- **與後台相同的資料格式。** 帳號資料由平台管理後台「新增人員」共用的同一組函式產生（`platform-admin-workforce-records.ts`），IAP 登入時走正常的「已建立人員」查找流程。
- **不重新啟用被停權的帳號。** 同一個 Email 若屬於鎖定、停權、停用或刪除中的帳號，工具拒絕執行。
- **每次執行都留稽核紀錄。** 寫入 `admin.audit_logs`，動作為 `bootstrap_first_platform_admin`，執行者為 `system:first-platform-admin-bootstrap`，內容包含原因、GitHub 執行連結與遮罩後的 Email。
- **Email 不經過 GitHub。** 本 repo 與 Actions 日誌是公開的，所以 Email 放在 Secret Manager，由工具在雲端讀取。workflow 的輸入與輸出都只有遮罩後的 Email（例如 `a…@example.com`）。
- **需要核准。** workflow 在目標的 GitHub environment（`staging` 或 `production`）下執行，沿用該環境的必要審核者與分支限制。

## 前置條件

1. 目標環境已經用正式 rail 部署過，且 API 映像包含本工具（`deploy-staging` 或 `deploy-prod` 部署了含 STAGING-ADMIN-BOOTSTRAP-20261130 的 `prod/v*`）。
2. 第一位管理員的 Google 帳號，已在目標環境的 IAP 存取名單中（stg：`STAGING_IAP_AUTHORIZED_EMAILS`）。
3. 部署身分可讀取 Cloud Logging（`roles/logging.viewer`），workflow 才能顯示結果；沒有這個權限時，工具仍會執行，只是結果要到 Console 查看。

## 步驟

### 1. 把 Email 放進 Secret Manager（有權限的操作者，在自己的終端機）

```bash
# stg 前綴 drts-staging；正式環境前綴 drts-prod
printf '%s' 'first.admin@your-domain' | gcloud secrets create drts-staging-bootstrap-admin-email \
  --project drts-stg-devcc-20260825 --replication-policy=automatic --data-file=-
# 已存在時改用：gcloud secrets versions add drts-staging-bootstrap-admin-email --data-file=- ...
```

### 2. 發動 workflow 並核准

```bash
gh workflow run bootstrap-first-platform-admin.yml --ref dev \
  -f target=staging -f reason="stg 第一位平台管理員（release rehearsal 初始化）"
```

- 正式環境：用 `-f target=production`，並以正式環境允許的 `release/*` 分支作為 `--ref`。
- 原因：10 到 500 字、一行，不可包含 `@` 或 `~`。

ajoe734 在執行頁面按 **Review deployments** 核准後，workflow 依序：

1. 讀取目標環境目前部署的 API 映像，必須是 digest。
2. 確認 `<prefix>-db-url` 與 `<prefix>-bootstrap-admin-email` 存在。
3. 用該映像建立或更新 Cloud Run job `drts-bootstrap-first-platform-admin`，並以執行身分執行一次。
4. 顯示工具輸出的一行 JSON，內容是遮罩後的 Email、principal／membership／role binding ID 與稽核 ID。

### 3. 登入確認

第一位管理員用自己的 Google 帳號開啟平台管理後台（經過 IAP）。應能看到平台功能，並可在「人員管理」新增其他人員。

## 失敗與錯誤碼

| 結果                         | 意思                                           | 處理                                                 |
| ---------------------------- | ---------------------------------------------- | ---------------------------------------------------- |
| `FIRST_ADMIN_ALREADY_EXISTS` | 已經有啟用中的平台管理員                       | 不用本工具，改從平台管理後台新增                     |
| `PRINCIPAL_NOT_ELIGIBLE`     | 這個 Email 的帳號被鎖定、停權、停用或刪除      | 由現有管理員從後台處理，本工具不重新啟用             |
| `INVALID_INPUT`              | 環境、Email、原因或執行連結格式不對            | 依訊息修正（訊息不含 Email）                         |
| `PERSISTENCE_NOT_ACTIVE`     | 資料庫沒有存成啟用狀態                         | 不會寫稽核；檢查資料庫後重跑                         |
| `UNEXPECTED`                 | 連線或其他錯誤（只顯示錯誤類型與資料庫錯誤碼） | 檢查 Cloud SQL 與密鑰後重跑；同一 Email 重跑是安全的 |

## 事後

- 確認登入成功後，可以刪除 `<prefix>-bootstrap-admin-email` 這個密鑰。
- job 定義可以保留，它不含 Email，也不會自動執行。
