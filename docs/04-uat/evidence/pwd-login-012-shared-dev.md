# PWD-LOGIN-012 共享 dev 四入口密碼走訪去識別收證紀錄

## 1. 任務定位與接回原卡

- **本卡**：`PWD-LOGIN-012-DEV-3`（Owner：`Gemini2`，Reviewer：`Claude2`）
- **原卡與接回位置**：`PWD-LOGIN-012`
- **證據類別（`evidenceClass`）**：`shared_dev_run`
- **正式驗收判定（`formalAcceptance`）**：`not_decided_here`

本文件僅交付共享 dev 實測走訪的去識別收證紀錄與受控檔案索引，不代為登錄 `pwd-login-012_ready`，也不修改原卡 `PWD-LOGIN-012` 狀態或其候選。本候選經 `Claude2` 同版獨立審查且 CI 通過並合併至 `dev` 後，由 `Claude2` 依本紀錄判斷原卡是否認列驗收。

---

## 2. 執行總覽與版本對照

### 2.1 提交 SHA 與部署來源

| 項目                                                     | 值                                                  | 說明                                                                                                                                         |
| -------------------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 走訪程式／Workflow 定義 SHA（`EXPECTED_DEFINITION_SHA`） | `5b825772457af952966444ccd6e8f0d0adc8b8a8`          | `dev` 分支，含 `PWD-LOGIN-012-DEV-2` 合併 `e79385f904d76b6cd3873b9d79e246113b8e2b37`                                                         |
| 共享 dev 部署產品 SHA（`EXPECTED_RUNTIME_SHA`）          | `1e57a54869ea6a17f5418d46a9ce986a2087b65e`          | 由 `deploy-dev` run `51560880604` 自 `publish/v2026.12.24.0` 部署（`success`），已 promote 至 `main` `9a3921485`（tag `prod/v2026.12.24.0`） |
| 執行工作流                                               | `.github/workflows/shared-dev-password-journey.yml` | 僅由 GitHub Actions `workflow_dispatch` 觸發；使用 `ubuntu-24.04` 無頭 Chromium（`1440 x 1000`）直連共享 dev                                 |
| `receipt.json` `generatedAt`                             | `2026-12-24T18:10:21.992Z`                          | 正式走訪完成寫出時間                                                                                                                         |

### 2.2 執行紀錄（GitHub Actions Runs）

| 階段     | Run ID        | `check_only` | `headSha`                                  | Job ID         | 起訖時間（UTC）                      | 結論      | Artifact ID   |
| -------- | ------------- | ------------ | ------------------------------------------ | -------------- | ------------------------------------ | --------- | ------------- |
| 前置檢查 | `51639539045` | `true`       | `f63c990ccbb435be91c497dc5f802df488ab391a` | `159618545085` | `2026-12-24T18:00:30Z` – `18:03:59Z` | `success` | `17789947340` |
| 正式走訪 | `51640145495` | `false`      | `5b825772457af952966444ccd6e8f0d0adc8b8a8` | `159620542857` | `2026-12-24T18:04:19Z` – `18:10:33Z` | `success` | `17789619349` |

正式走訪 `51640145495` 關鍵步驟時間（取自 `gh run view 51640145495 --json jobs`）：

| 步驟編號 | 步驟名稱                                                       | 結論      | 開始（UTC）            | 完成（UTC）            |
| -------- | -------------------------------------------------------------- | --------- | ---------------------- | ---------------------- |
| 5        | Refuse overlap with an active or scheduled dev deployment      | `success` | `2026-12-24T18:05:22Z` | `2026-12-24T18:05:24Z` |
| 9        | Verify the runner, its live parts and the leak checks offline  | `success` | `2026-12-24T18:05:48Z` | `2026-12-24T18:05:52Z` |
| 14       | Read the deployed versions before the journey (`before`)       | `success` | `2026-12-24T18:06:35Z` | `2026-12-24T18:06:39Z` |
| 15       | Check that the three aliases may receive mail (`preflight`)    | `success` | `2026-12-24T18:06:39Z` | `2026-12-24T18:06:42Z` |
| 18       | Refuse a deployment that started in the meantime               | `success` | `2026-12-24T18:06:43Z` | `2026-12-24T18:06:45Z` |
| 19       | Walk the four portals and disable the test members (`run`)     | `success` | `2026-12-24T18:06:45Z` | `2026-12-24T18:10:22Z` |
| 20       | Require the same deployed versions after the journey (`after`) | `success` | `2026-12-24T18:10:22Z` | `2026-12-24T18:10:24Z` |
| 21       | Look for addresses and credentials in the evidence (`scan`)    | `success` | `2026-12-24T18:10:24Z` | `2026-12-24T18:10:24Z` |
| 22       | Keep the redacted evidence                                     | `success` | `2026-12-24T18:10:24Z` | `2026-12-24T18:10:26Z` |

### 2.3 受測目標參數（去識別）

- GCP 專案／區域：`drts-dev-devcc-20260825` / `us-central1`
- 收件別名標籤：`pwd-tenant`、`pwd-agency`、`pwd-fleet`（允許清單密鑰 `drts-dev-smtp-recipient-allowlist` version 4，於 `2026-12-24T03:15:00Z` 啟用；不列出任何完整信箱位址或操作者帳號）
- 租戶識別碼（`PWD_JOURNEY_TENANT_ID`）：`10000000-0000-0000-0000-000000000201`
- 監理機關識別碼（`PWD_JOURNEY_AGENCY_ID`）：`agency_1f1710fc6d5041e785f9ed529d2fcdd0`
- 車隊夥伴／入口代稱（`PWD_JOURNEY_FLEET_PARTNER_ID` / `PWD_JOURNEY_FLEET_ENTRY_SLUG`）：`fleet-demo-001`

---

## 3. 共享 dev 六服務執行前後部署 Revision 一致性

資料來源：`runtime-before.json`（`2026-12-24T18:06:38Z`）與 `runtime-after.json`（`2026-12-24T18:10:24Z`）。兩檔經 `diff -u` 比對退出碼為 `0`（位元組完全相同），`receipt.json` 之 `runtimeUnchanged` 為 `true`，`api.failure` 為 `null`。

| 邏輯鍵       | Cloud Run 服務                      | Origin                                                              | 執行前 SHA                                 | 執行前 Revision                               | 執行後 SHA                                 | 執行後 Revision                               | 一致 |
| ------------ | ----------------------------------- | ------------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------- | ------------------------------------------ | --------------------------------------------- | ---- |
| `tenant`     | `drts-dev-tenant-console-web`       | `https://drts-dev-tenant-console-web-r6ykdme3wa-uc.a.run.app`       | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-tenant-console-web-00257-26w`       | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-tenant-console-web-00257-26w`       | 是   |
| `enterprise` | `drts-dev-enterprise-dispatch-web`  | `https://drts-dev-enterprise-dispatch-web-r6ykdme3wa-uc.a.run.app`  | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-enterprise-dispatch-web-00257-8vk`  | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-enterprise-dispatch-web-00257-8vk`  | 是   |
| `agency`     | `drts-dev-agency-portal-web`        | `https://drts-dev-agency-portal-web-r6ykdme3wa-uc.a.run.app`        | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-agency-portal-web-00109-qsn`        | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-agency-portal-web-00109-qsn`        | 是   |
| `fleet`      | `drts-dev-fleet-partner-portal-web` | `https://drts-dev-fleet-partner-portal-web-r6ykdme3wa-uc.a.run.app` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-fleet-partner-portal-web-00257-99z` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-fleet-partner-portal-web-00257-99z` | 是   |
| `api`        | `drts-dev-api`                      | `https://drts-dev-api-r6ykdme3wa-uc.a.run.app`                      | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-api-00394-jhf`                      | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-api-00394-jhf`                      | 是   |
| `admin`      | `drts-dev-platform-admin-web`       | `https://drts-dev-platform-admin-web-r6ykdme3wa-uc.a.run.app`       | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-platform-admin-web-00257-72r`       | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-platform-admin-web-00257-72r`       | 是   |

---

## 4. 四入口逐入口走訪實際結果與時間

> 時間欄位說明：`receipt.json` 本身只記錄整體 `generatedAt`（`2026-12-24T18:10:21.992Z`），未為個別步驟保存欄位時間；有截圖步驟的 UTC 時間取自 Artifact ZIP 內 PNG 檔的寫入時間（`zipinfo -T`，runner UTC 時鐘，DOS 時間解析度為 2 秒）。無截圖步驟未另捏造精確秒數，以相鄰區間標註（全體走訪區間為 `2026-12-24T18:06:45Z` – `18:10:22Z`）。

整體結果：`outcome: passed`（四入口共 39 步全部通過：`11 + 6 + 11 + 11`，失敗 0 步、`not_run` 0 步）。

### 4.1 入口一：`tenant-console-web`（realm: `tenant`，status: `passed`，11 步）

- 邀請模型：`direct_invitation`（`sharedWithPortal: null`、`hasSeparateInvitationUrl: true`、`passwordResetEmailPortal: tenant-console-web`）
- 觀察版本／Revision：`1e57a54869ea6a17f5418d46a9ce986a2087b65e` / `drts-dev-tenant-console-web-00257-26w`

| 步驟       | 路徑                                     | HTTP | 實際結果（`outcome`）                               | TOTP 來源         | 截圖／略過原因         | UTC 時間（來源）                |
| ---------- | ---------------------------------------- | ---- | --------------------------------------------------- | ----------------- | ---------------------- | ------------------------------- |
| `1_invite` | `/invite?token=[REDACTED_TOKEN]`         | 201  | `invitation_issued_and_new_mail_received`           | —                 | `null`（避免入圖）     | `18:06:45Z`–`18:07:12Z`（區間） |
| `1a`       | `/invite?token=[REDACTED_TOKEN]`         | 201  | `invitation_accepted_and_password_persisted`        | —                 | `null`（避免入圖）     | `18:06:45Z`–`18:07:12Z`（區間） |
| `1b`       | `/login`                                 | 200  | `initial_password_login`                            | —                 | `1b.png`               | `2026-12-24T18:07:12Z`（ZIP）   |
| `1c`       | `/account/security/totp`                 | 201  | `totp_enrolled_confirmed_and_recovery_codes_issued` | RFC 6238 模擬裝置 | `null`（密鑰／復原碼） | `18:07:12Z`–`18:07:22Z`（區間） |
| `1d`       | `/account/security`                      | 200  | `session_inventory_verified_and_signed_out`         | —                 | `1d.png`               | `2026-12-24T18:07:22Z`（ZIP）   |
| `1d2`      | `/login`                                 | 401  | `enrolled_second_factor_is_required`                | —                 | `1d2.png`              | `2026-12-24T18:07:22Z`（ZIP）   |
| `1e`       | `/login`                                 | 200  | `password_and_totp_login`                           | RFC 6238 模擬裝置 | `1e.png`               | `2026-12-24T18:07:24Z`（ZIP）   |
| `1e2`      | `/account/security`                      | 200  | `session_inventory_verified_and_signed_out`         | —                 | `1e2.png`              | `2026-12-24T18:07:30Z`（ZIP）   |
| `1f`       | `/reset-password?token=[REDACTED_TOKEN]` | 201  | `password_reset_confirmed`                          | —                 | `1f.png`               | `2026-12-24T18:07:38Z`（ZIP）   |
| `1f2`      | `/login`                                 | 401  | `replaced_password_rejected_with_a_valid_code`      | RFC 6238 模擬裝置 | `1f2.png`              | `2026-12-24T18:07:40Z`（ZIP）   |
| `1g`       | `/login`                                 | 200  | `reauthenticated_with_new_password_and_totp`        | RFC 6238 模擬裝置 | `1g.png`               | `2026-12-24T18:07:42Z`（ZIP）   |

### 4.2 入口二：`enterprise-dispatch-web`（realm: `tenant`，status: `passed`，6 步）

- 邀請模型：`shared_invitation`（`sharedWithPortal: tenant-console-web`、`hasSeparateInvitationUrl: false`、`passwordResetEmailPortal: tenant-console-web`）。本入口依產品設計共用 `tenant-console-web` 的成員身分與邀請流程，無獨立邀請信連結；走訪直接驗證門檻導向登入、共用帳密與 TOTP 登入、登出與會話失效、經 tenant 入口重設密碼、舊密碼配有效 TOTP 遭拒、新密碼與 TOTP 重登。
- 觀察版本／Revision：`1e57a54869ea6a17f5418d46a9ce986a2087b65e` / `drts-dev-enterprise-dispatch-web-00257-8vk`

| 步驟  | 路徑                                     | HTTP | 實際結果（`outcome`）                                     | TOTP 來源         | 截圖      | UTC 時間（來源）              |
| ----- | ---------------------------------------- | ---- | --------------------------------------------------------- | ----------------- | --------- | ----------------------------- |
| `2a`  | `/ -> /login`                            | 200  | `auth_required_gate_navigated_to_login`                   | —                 | `2a.png`  | `2026-12-24T18:07:48Z`（ZIP） |
| `2b`  | `/login`                                 | 200  | `shared_tenant_member_password_and_totp_login`            | RFC 6238 模擬裝置 | `2b.png`  | `2026-12-24T18:08:02Z`（ZIP） |
| `2c`  | `/account/security`                      | 200  | `session_inventory_verified_and_signed_out`               | —                 | `2c.png`  | `2026-12-24T18:08:04Z`（ZIP） |
| `2d`  | `/reset-password?token=[REDACTED_TOKEN]` | 201  | `shared_tenant_password_reset_confirmed_on_tenant_portal` | —                 | `2d.png`  | `2026-12-24T18:08:14Z`（ZIP） |
| `2d2` | `/login`                                 | 401  | `replaced_password_rejected_with_a_valid_code`            | RFC 6238 模擬裝置 | `2d2.png` | `2026-12-24T18:08:30Z`（ZIP） |
| `2e`  | `/login`                                 | 200  | `reauthenticated_with_new_password_and_totp`              | RFC 6238 模擬裝置 | `2e.png`  | `2026-12-24T18:08:32Z`（ZIP） |

### 4.3 入口三：`agency-portal-web`（realm: `agency`，status: `passed`，11 步）

- 邀請模型：`direct_invitation`（`sharedWithPortal: null`、`hasSeparateInvitationUrl: true`、`passwordResetEmailPortal: agency-portal-web`）
- 觀察版本／Revision：`1e57a54869ea6a17f5418d46a9ce986a2087b65e` / `drts-dev-agency-portal-web-00109-qsn`

| 步驟       | 路徑                                     | HTTP | 實際結果（`outcome`）                               | TOTP 來源         | 截圖／略過原因         | UTC 時間（來源）                |
| ---------- | ---------------------------------------- | ---- | --------------------------------------------------- | ----------------- | ---------------------- | ------------------------------- |
| `3_invite` | `/invite?token=[REDACTED_TOKEN]`         | 201  | `invitation_issued_and_new_mail_received`           | —                 | `null`（避免入圖）     | `18:08:32Z`–`18:08:44Z`（區間） |
| `3a`       | `/invite?token=[REDACTED_TOKEN]`         | 201  | `invitation_accepted_and_password_persisted`        | —                 | `null`（避免入圖）     | `18:08:32Z`–`18:08:44Z`（區間） |
| `3b`       | `/login`                                 | 200  | `initial_password_login`                            | —                 | `3b.png`               | `2026-12-24T18:08:44Z`（ZIP）   |
| `3c`       | `/account/security/totp`                 | 201  | `totp_enrolled_confirmed_and_recovery_codes_issued` | RFC 6238 模擬裝置 | `null`（密鑰／復原碼） | `18:08:44Z`–`18:08:46Z`（區間） |
| `3d`       | `/account/security`                      | 200  | `session_inventory_verified_and_signed_out`         | —                 | `3d.png`               | `2026-12-24T18:08:46Z`（ZIP）   |
| `3d2`      | `/login`                                 | 401  | `enrolled_second_factor_is_required`                | —                 | `3d2.png`              | `2026-12-24T18:08:48Z`（ZIP）   |
| `3e`       | `/login`                                 | 200  | `password_and_totp_login`                           | RFC 6238 模擬裝置 | `3e.png`               | `2026-12-24T18:08:48Z`（ZIP）   |
| `3e2`      | `/account/security`                      | 200  | `session_inventory_verified_and_signed_out`         | —                 | `3e2.png`              | `2026-12-24T18:08:52Z`（ZIP）   |
| `3f`       | `/reset-password?token=[REDACTED_TOKEN]` | 201  | `password_reset_confirmed`                          | —                 | `3f.png`               | `2026-12-24T18:08:58Z`（ZIP）   |
| `3f2`      | `/login`                                 | 401  | `replaced_password_rejected_with_a_valid_code`      | RFC 6238 模擬裝置 | `3f2.png`              | `2026-12-24T18:09:00Z`（ZIP）   |
| `3g`       | `/login`                                 | 200  | `reauthenticated_with_new_password_and_totp`        | RFC 6238 模擬裝置 | `3g.png`               | `2026-12-24T18:09:00Z`（ZIP）   |

### 4.4 入口四：`fleet-partner-portal-web`（realm: `partner`，status: `passed`，11 步）

- 邀請模型：`direct_invitation`（`sharedWithPortal: null`、`hasSeparateInvitationUrl: true`、`passwordResetEmailPortal: fleet-partner-portal-web`）
- 觀察版本／Revision：`1e57a54869ea6a17f5418d46a9ce986a2087b65e` / `drts-dev-fleet-partner-portal-web-00257-99z`

| 步驟       | 路徑                                     | HTTP | 實際結果（`outcome`）                               | TOTP 來源         | 截圖／略過原因         | UTC 時間（來源）                |
| ---------- | ---------------------------------------- | ---- | --------------------------------------------------- | ----------------- | ---------------------- | ------------------------------- |
| `4_invite` | `/invite?token=[REDACTED_TOKEN]`         | 201  | `invitation_issued_and_new_mail_received`           | —                 | `null`（避免入圖）     | `18:09:00Z`–`18:09:16Z`（區間） |
| `4a`       | `/invite?token=[REDACTED_TOKEN]`         | 201  | `invitation_accepted_and_password_persisted`        | —                 | `null`（避免入圖）     | `18:09:00Z`–`18:09:16Z`（區間） |
| `4b`       | `/login`                                 | 200  | `initial_password_login`                            | —                 | `4b.png`               | `2026-12-24T18:09:16Z`（ZIP）   |
| `4c`       | `/account/security/totp`                 | 201  | `totp_enrolled_confirmed_and_recovery_codes_issued` | RFC 6238 模擬裝置 | `null`（密鑰／復原碼） | `18:09:16Z`–`18:09:36Z`（區間） |
| `4d`       | `/account/security`                      | 200  | `session_inventory_verified_and_signed_out`         | —                 | `4d.png`               | `2026-12-24T18:09:36Z`（ZIP）   |
| `4d2`      | `/login`                                 | 401  | `enrolled_second_factor_is_required`                | —                 | `4d2.png`              | `2026-12-24T18:09:38Z`（ZIP）   |
| `4e`       | `/login`                                 | 200  | `password_and_totp_login`                           | RFC 6238 模擬裝置 | `4e.png`               | `2026-12-24T18:09:44Z`（ZIP）   |
| `4e2`      | `/account/security`                      | 200  | `session_inventory_verified_and_signed_out`         | —                 | `4e2.png`              | `2026-12-24T18:09:58Z`（ZIP）   |
| `4f`       | `/reset-password?token=[REDACTED_TOKEN]` | 201  | `password_reset_confirmed`                          | —                 | `4f.png`               | `2026-12-24T18:10:06Z`（ZIP）   |
| `4f2`      | `/login`                                 | 401  | `replaced_password_rejected_with_a_valid_code`      | RFC 6238 模擬裝置 | `4f2.png`              | `2026-12-24T18:10:06Z`（ZIP）   |
| `4g`       | `/login`                                 | 200  | `reauthenticated_with_new_password_and_totp`        | RFC 6238 模擬裝置 | `4g.png`               | `2026-12-24T18:10:14Z`（ZIP）   |

### 4.5 走訪後清理與會話關閉

| 帳號     | 成員狀態   | TOTP 狀態 | 可重用（`reusable`） |
| -------- | ---------- | --------- | -------------------- |
| `tenant` | `disabled` | `removed` | `true`               |
| `agency` | `disabled` | `removed` | `true`               |
| `fleet`  | `disabled` | `removed` | `true`               |

- 平台管理員臨時會話關閉（`Admin sessions closed`）：`yes`（取自 run `51640145495` step 19 輸出）。

---

## 5. 去識別收證檔案受控位置與 SHA-256 雜湊

### 5.1 來源 Artifact 與受控目錄

- GitHub Actions Artifact ID：`17789619349`
- 名稱：`shared-dev-password-journey-1e57a54869ea6a17f5418d46a9ce986a2087b65e-51640145495-1`
- 大小／Digest：`1373752` bytes / `sha256:ed192ffc9aa07eb7541ca3d677d6eab067da73bff6d0cc106deec2937bfad7da`
- 建立／到期時間：`2026-12-24T18:10:26Z` / `2027-01-07T18:10:24Z`
- 主工作區受控目錄：`.local/PWD-LOGIN-012/run-51640145495-artifact-17789619349/`（相對於 `/home/lupin/workspace/drts-fleet-platform`）
- 排除確認：`git -C /home/lupin/workspace/drts-fleet-platform check-ignore -v` 回傳 `.gitignore:78:.local/`（exit 0，原件未提交至 Git）
- 完整性確認：`unzip -t` 通過（33 個成員，0 錯誤）；所有 30 張截圖均經 `file` 驗證為有效 `PNG image data, 1440 x 1000, 8-bit/color RGB, non-interlaced`，且與 `receipt.json` 引用集合完全一致。

### 5.2 壓縮檔與結構化收據雜湊

| 相對路徑（相對於受控目錄）                                                               | 大小（bytes） | SHA-256                                                            |
| ---------------------------------------------------------------------------------------- | ------------- | ------------------------------------------------------------------ |
| `shared-dev-password-journey-1e57a54869ea6a17f5418d46a9ce986a2087b65e-51640145495-1.zip` | `1373752`     | `ed192ffc9aa07eb7541ca3d677d6eab067da73bff6d0cc106deec2937bfad7da` |
| `extracted/runtime-before.json`                                                          | `1505`        | `95b8712883a3c77574b6f4cd16eed870bc80938fe054a577af824cfb42bd1a47` |
| `extracted/runtime-after.json`                                                           | `1505`        | `95b8712883a3c77574b6f4cd16eed870bc80938fe054a577af824cfb42bd1a47` |
| `extracted/receipt.json`                                                                 | `15038`       | `7d486e4e8aec2432de8059f02cdb090effa109bc19d0172c8b4ffaec5b4b4d23` |

### 5.3 四入口去識別截圖雜湊（共 30 張 PNG）

> 部分同頁遮罩後截圖（如 `1b.png` 與 `1e.png`、`1d.png` 與 `1e2.png`、`1d2.png` 與 `1f2.png`、`1f.png` 與 `2d.png` 等）具有相同雜湊，係因 `saveRedactedScreenshot` 遮蔽輸入框、圖片、地址與主內容區後，同版面狀態畫面位元組一致。

| 入口                       | 相對路徑（相對於受控目錄）      | 大小（bytes） | SHA-256                                                            |
| -------------------------- | ------------------------------- | ------------- | ------------------------------------------------------------------ |
| `tenant-console-web`       | `extracted/screenshots/1b.png`  | `41032`       | `32a9f657e2744e715b7676e5b221b6fcb4390169a3e3e11e9beb70ee6adc48c3` |
| `tenant-console-web`       | `extracted/screenshots/1d.png`  | `52690`       | `97067ac5a7a97886652080390c83f412c51bf4874b5d9b493b41fcfb0a91f888` |
| `tenant-console-web`       | `extracted/screenshots/1d2.png` | `75052`       | `375e68f64211f6b14af9b2d798ef342c0ea3762ab54b899acafae28f64930d40` |
| `tenant-console-web`       | `extracted/screenshots/1e.png`  | `41032`       | `32a9f657e2744e715b7676e5b221b6fcb4390169a3e3e11e9beb70ee6adc48c3` |
| `tenant-console-web`       | `extracted/screenshots/1e2.png` | `52690`       | `97067ac5a7a97886652080390c83f412c51bf4874b5d9b493b41fcfb0a91f888` |
| `tenant-console-web`       | `extracted/screenshots/1f.png`  | `62332`       | `3549443ffb63622a85969d834e70e3a81c11638fcd2a8fc88ab5058872240a37` |
| `tenant-console-web`       | `extracted/screenshots/1f2.png` | `75052`       | `375e68f64211f6b14af9b2d798ef342c0ea3762ab54b899acafae28f64930d40` |
| `tenant-console-web`       | `extracted/screenshots/1g.png`  | `41177`       | `cbbcfcb39a563a385fa8c62fc17f2c9a0fc210e46616adbad079b033a38875bc` |
| `enterprise-dispatch-web`  | `extracted/screenshots/2a.png`  | `58035`       | `289837758535aa69e7377794091b7928411d8490aac661419ef9b526e860f6df` |
| `enterprise-dispatch-web`  | `extracted/screenshots/2b.png`  | `38431`       | `589a2a5eca1576fb6d5249484dde900d7eb68235b45d255ac484b2d662761bc1` |
| `enterprise-dispatch-web`  | `extracted/screenshots/2c.png`  | `58035`       | `289837758535aa69e7377794091b7928411d8490aac661419ef9b526e860f6df` |
| `enterprise-dispatch-web`  | `extracted/screenshots/2d.png`  | `62332`       | `3549443ffb63622a85969d834e70e3a81c11638fcd2a8fc88ab5058872240a37` |
| `enterprise-dispatch-web`  | `extracted/screenshots/2d2.png` | `83716`       | `99ba447638112cf965cbb74f2852d6e818c60dae4f264136cdee8132935e52fc` |
| `enterprise-dispatch-web`  | `extracted/screenshots/2e.png`  | `38431`       | `589a2a5eca1576fb6d5249484dde900d7eb68235b45d255ac484b2d662761bc1` |
| `agency-portal-web`        | `extracted/screenshots/3b.png`  | `37182`       | `dd86c23d8985dd9fd061df92091dc0dd862a6569b639ab943f3923529cabcf1f` |
| `agency-portal-web`        | `extracted/screenshots/3d.png`  | `45090`       | `b33b6d9daf40e3655e2c17dd64d2f813d6de200e10149f8622d4ef30b996996e` |
| `agency-portal-web`        | `extracted/screenshots/3d2.png` | `71561`       | `20c84321beb2152a2ce336ed63760d35577ee0b11a5f3a687a16ebc8432bb4b9` |
| `agency-portal-web`        | `extracted/screenshots/3e.png`  | `37182`       | `dd86c23d8985dd9fd061df92091dc0dd862a6569b639ab943f3923529cabcf1f` |
| `agency-portal-web`        | `extracted/screenshots/3e2.png` | `45090`       | `b33b6d9daf40e3655e2c17dd64d2f813d6de200e10149f8622d4ef30b996996e` |
| `agency-portal-web`        | `extracted/screenshots/3f.png`  | `35786`       | `aba3b53d1105279b89a0ff7591406bf392736cb3a2cd7f4bf40b0b5cf5aa3c69` |
| `agency-portal-web`        | `extracted/screenshots/3f2.png` | `71561`       | `20c84321beb2152a2ce336ed63760d35577ee0b11a5f3a687a16ebc8432bb4b9` |
| `agency-portal-web`        | `extracted/screenshots/3g.png`  | `37182`       | `dd86c23d8985dd9fd061df92091dc0dd862a6569b639ab943f3923529cabcf1f` |
| `fleet-partner-portal-web` | `extracted/screenshots/4b.png`  | `47331`       | `6a594448480a049227e6435c8e31f2522532b4958397eba0b9e3ffa663d228c8` |
| `fleet-partner-portal-web` | `extracted/screenshots/4d.png`  | `46457`       | `ef1dca5f87edf1f32141cf0a98ea0e9340f81d473ad0564c3a98301c853868f7` |
| `fleet-partner-portal-web` | `extracted/screenshots/4d2.png` | `68863`       | `fe6ef6311498784cf8c28cfc33eb1f2f58360acd43c16833e8030f7a4f6914b3` |
| `fleet-partner-portal-web` | `extracted/screenshots/4e.png`  | `47331`       | `6a594448480a049227e6435c8e31f2522532b4958397eba0b9e3ffa663d228c8` |
| `fleet-partner-portal-web` | `extracted/screenshots/4e2.png` | `46457`       | `ef1dca5f87edf1f32141cf0a98ea0e9340f81d473ad0564c3a98301c853868f7` |
| `fleet-partner-portal-web` | `extracted/screenshots/4f.png`  | `31723`       | `b345704afe4a0e14dc3d49d8fdf95d5b51313814b58fab5f12dc57165498af7d` |
| `fleet-partner-portal-web` | `extracted/screenshots/4f2.png` | `68862`       | `47f9e0434a9ddc6efbdbc3fcc7e6bf689e9b95bcd41c92b0567887f12a766501` |
| `fleet-partner-portal-web` | `extracted/screenshots/4g.png`  | `47331`       | `6a594448480a049227e6435c8e31f2522532b4958397eba0b9e3ffa663d228c8` |

---

## 6. TOTP 模擬裝置標示與交由 Claude2 判定事項

- 本次走訪之 TOTP 動態驗證碼**並非由實體手機驗證器 App 產生**，而是由 `SimulatedTotpAuthenticatorDevice` 依 RFC 6238 標準演算法程式產生：
  - `totpSource.kind`：`programmatic`
  - `totpSource.label`：`simulated_totp_authenticator_fixture (real_backend_rfc6238_verification)`
  - `totpSource.physicalAuthenticator`：`false`
- 所有 TOTP 綁定、缺失拒絕（401）、登入通過（200）與重設後再登入（200）均經共享 dev 真實後端驗證。
- **待 `Claude2` 判定**：是否接受以 RFC 6238 模擬裝置產生的 TOTP 證據認列原卡 `PWD-LOGIN-012` 之 `pwd-login-012_ready`，交由 `Claude2` 審查判定；本卡不代行決定。

---

## 7. 失敗、未執行與非替代項目照實紀錄

- **走訪失敗步驟**：0 步（run `51640145495` 四入口全部 39 步均為 `passed`，`failure: null`）。
- **未執行入口步驟**：0 步（`notRunReason: null`）；未以任何本機伺服器、本機 SMTP 或離線 mock 結果替代共享 dev 實測。
- **刻意不截圖之步驟（9 步）**：`1_invite`、`1a`、`1c`、`3_invite`、`3a`、`3c`、`4_invite`、`4a`、`4c`。依執行器設計，邀請寄發／接受與 TOTP 綁定頁可能顯示一次性連結、TOTP 密鑰或復原碼，故設為 `screenshot: null`。
- **非本次自動流程項目**：
  1. 實體裝置驗證器 App 操作（本輪採 RFC 6238 模擬裝置並明確標示，交 `Claude2` 判定）。
  2. `enterprise-dispatch-web` 獨立邀請連結（產品採 `shared_invitation` 模型，與 `tenant-console-web` 共用成員身分與重設信入口）。
- **歷史前置紀錄**：`.local/PWD-LOGIN-012/precheck-20261223.md` 為 allowlist version 4 與 workflow 進 `main` 前之查核紀錄，僅留作歷程參考，非本次驗收證據。

---

## 8. 去識別化與洩漏掃描確認

本文件、收證 JSON 與 workflow log 均不含密碼、6 位數驗證碼、復原碼、TOTP 密鑰、OTPAuth URI、JWT、不透明 token、信件內文或完整信箱位址。

- Hosted 掃描（run `51640145495` step 21）：`runtime-before.json: clean`、`runtime-after.json: clean`、`receipt.json: clean`（退出碼 0）。
- 本機複掃（`findEvidenceLeaks`）：對主工作區 `.local/PWD-LOGIN-012/run-51640145495-artifact-17789619349/extracted/` 下三份 JSON 與本文件 `docs/04-uat/evidence/pwd-login-012-shared-dev.md` 執行掃描，均回傳 `[]`（0 項洩漏，退出碼 0）。

---

## 9. 本機檢查與 §0.7 交接驗收矩陣

本輪未啟動任何本機產品伺服器、資料庫或瀏覽器程序（無背景殘留程序）；未修改任何既有 `.ts` 或 `.py` 原始碼，亦未重跑 hosted workflow。

- 既有單元測試：`pnpm exec vitest run tests/unit/agency-portal-business/shared-dev-password-journey.test.ts tests/unit/agency-portal-business/shared-dev-password-journey-live.test.ts`（工作樹 `5b8257724`）→ 退出碼 0，`Test Files 2 passed (2)`，`Tests 189 passed (189)`。
- 格式檢查：`pnpm exec prettier --check docs/04-uat/evidence/pwd-login-012-shared-dev.md` → 退出碼 0。
- 洩漏掃描：`findEvidenceLeaks`（三份 JSON 與本文件）→ 退出碼 0，全數回傳 `[]`。

| 驗收項                                                             | 原始碼依據與修改位置                                                                                                | 舊版重現 → 修正版結果                         | 命令、退出碼、執行版本與證據位置                                                                                             | 未驗項與具體限制                                         |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| 逐入口列出邀請信、設密碼、TOTP、登入登出與重設後再登入之結果與時間 | `docs/04-uat/evidence/pwd-login-012-shared-dev.md` §4；資料源自 `shared-dev-password-journey.yml` run `51640145495` | 不適用（純收證文件新增，沿用 DEV-2 合併入口） | `gh run view 51640145495`、artifact `17789619349` `receipt.json`（exit 0）；`5b8257724` 執行，產品 SHA `1e57a5486`           | 無截圖 9 步僅具區間時間；見 §4 註記                      |
| 載明執行提交 SHA 與四入口執行前後部署 revision 且前後一致          | `docs/04-uat/evidence/pwd-login-012-shared-dev.md` §2–§3                                                            | 不適用（收錄前未產出收證）                    | `diff -u runtime-before.json runtime-after.json`（exit 0，完全一致）；run `51640145495` steps 14/20 皆 `success`             | 無                                                       |
| 每個入口皆有去識別截圖或 trace 之受控位置與雜湊                    | `docs/04-uat/evidence/pwd-login-012-shared-dev.md` §5                                                               | 不適用                                        | `sha256sum`、`stat -c %s`、`unzip -t`、`file`、`git check-ignore -v`（exit 0）；30 張 PNG 於主工作區 `.local/PWD-LOGIN-012/` | artifact 將於 `2027-01-07T18:10:24Z` 到期，已本機留存    |
| 失敗或未執行步驟照實列出，不以本機或模擬結果替代                   | `docs/04-uat/evidence/pwd-login-012-shared-dev.md` §7                                                               | 不適用                                        | `receipt.json` 驗證：39 步 `passed`、失敗 0、`not_run` 0；9 步刻意不截圖已列明                                               | 實體裝置驗證器與 `enterprise` 獨立邀請模型已照實註明     |
| TOTP 由 RFC 6238 模擬裝置產生一事明確標示並交 Claude2 判斷         | `docs/04-uat/evidence/pwd-login-012-shared-dev.md` §6                                                               | 不適用                                        | `receipt.json` `totpSource.kind = programmatic`、`physicalAuthenticator = false`                                             | 是否接受用於原卡 `pwd-login-012_ready` 待 `Claude2` 判定 |
| 紀錄與日誌不含密碼、驗證碼、信件內文或完整信箱位址                 | `docs/04-uat/evidence/pwd-login-012-shared-dev.md` §8                                                               | 不適用                                        | run `51640145495` step 21 `clean`；本機 `findEvidenceLeaks` 掃描 3 份 JSON 與本文件皆 `[]`（exit 0）                         | 無                                                       |
| 候選經 Claude2 同版獨審且 CI 通過後合併至 dev                      | 分支 `gemini2/pwd-login-012-dev-3` 草稿 PR                                                                          | 待審查與合併                                  | 交接時鎖定 `CANDIDATE_SHA`；本機單元測試 189 passed（exit 0）、Prettier exit 0                                               | 尚未經 `Claude2` 審查與 hosted CI 合併                   |
