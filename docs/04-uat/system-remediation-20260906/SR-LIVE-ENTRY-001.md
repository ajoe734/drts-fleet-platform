# SR-LIVE-ENTRY-001：共享 dev 登入走訪收據對帳與入口驗收缺件紀錄

- 本卡：`SR-LIVE-ENTRY-001-DEV-3`（接續 `SR-LIVE-ENTRY-001-DEV-2`；Owner：`Gemini2`，Reviewer：`Claude2`）
- 原卡與接回位置：`SR-LIVE-ENTRY-001`（Owner：`Codex`，Reviewer：`Claude2`，狀態保留 `blocked`；Google 登入前置與四項 `required_acceptance` 仍由原卡依原生流程登錄，本卡不代簽）
- 本卡開發基底 SHA（`origin/dev`）：`ccdde575e5d51d41c6f20925902851d1c9e0593e`（已透過 `git merge-base --is-ancestor` 確認包含 `297b68ab90b81e3faf5a26b6ded36f7f28afef5a` 與 `b44718eb6317d65fdd24148278f6c22de3fa1b85`；不以 `4167b475` 舊版走訪程式作為格式來源）
- 歷史 `SR-LIVE-ENTRY-001-DEV-2` 開發基底：`4cb6f2b8d`（含 `94ad3e8252df42744517315fdb55ec095d66ee7e`）並合併 `ae76584cd`（PR `#4559` / `ab8fe92ef`）
- `docs/04-uat/system-remediation-20260906/SR-LIVE-ENTRY-001.md` 由 `SR-LIVE-ENTRY-001-DEV-2` 建立並經 PR `#4561`（`b44718eb6`）合併至 `dev`，本次由 `SR-LIVE-ENTRY-001-DEV-3` 更新；原卡規則文件仍位於 [docs/03-runbooks/system-remediation-20260906/SR-LIVE-ENTRY-001.md](../../03-runbooks/system-remediation-20260906/SR-LIVE-ENTRY-001.md)
- **重要聲明**：本文件與核對工具 [entry-receipt-reconciliation.ts](../../../tests/e2e/system-remediation/sr-live-entry-001/entry-receipt-reconciliation.ts) **均不宣告** `SR-LIVE-ENTRY-001` 正式結案（`formalAcceptance: "not_decided_here"`），四項驗收鍵僅標示為「有候選證據（部分）」或「缺件」。

---

## 1. 證據來源與雜湊核對

| 來源                                            | 識別／位置                                                                                                                                                                       | 雜湊／期限與核對結果                                                                                                                                                                    |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 共享 dev 四入口密碼走訪收據（舊 6 步，已失效）  | 主檢出 `.local/supervisor-interactive-20261225/journey-51640145495/shared-dev-password-journey-1e57a54869ea6a17f5418d46a9ce986a2087b65e-51640145495-1/receipt.json`              | 重算 SHA-256 為 `7d486e4e8aec2432de8059f02cdb090effa109bc19d0172c8b4ffaec5b4b4d23`；**新版 10 步規則已拒絕**（缺少企業入口自有 TOTP 註冊步驟），原始收據與截圖不進版本庫                |
| 未合併版企業走訪收據（run `51703659526`，只讀） | 主檢出 `.local/supervisor-interactive-20261225/journey-51703659526/shared-dev-password-journey-1e57a54869ea6a17f5418d46a9ce986a2087b65e-51703659526-1/receipt.json`              | 由未合併之 `c310a042f6b3952606cc43aa8956ef16c48cffd1` 產生；重算 SHA-256 為 `53d2c6a99fe193d40ff54f671cd8d1e0d18d0be4dccce4a3f8aa519abe2176fb`；**無法通過合併版 10 步規則**，詳見 §3.3 |
| 同一份成品（GitHub Actions）                    | Run [`51640145495`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51640145495)，Artifact ID `17789619349`                                                          | GitHub 保留 14 天，`2027-01-07T18:10:24Z` 到期                                                                                                                                          |
| 步驟表與截圖雜湊整理（不重做）                  | `PWD-LOGIN-012-DEV-4`，PR `#4559`（已合併 dev `ab8fe92ef`），候選 `ad0b3adf0630555068465be2fd8ee633334eb144`，檔案 `docs/04-uat/portal-password-login-20261113/PWD-LOGIN-012.md` | 引用其 39 步對照表、9 個無截圖步驟說明、30 張截圖雜湊及 `PWD-LOGIN-009`／`010`／`011` 合併版本 CI 狀態；本卡未修改該檔                                                                  |
| 受測部署版本與營運驗收                          | `deploy-dev` run [`51560880604`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51560880604)，`headSha` `1e57a54869ea6a17f5418d46a9ce986a2087b65e`                  | `2026-12-24T09:59:41Z` 至 `11:14:53Z`，整體 `success`；逐 job 實際結果與略過步驟見 §2                                                                                                   |
| 入口對帳工具                                    | `tests/e2e/system-remediation/sr-live-entry-001/entry-receipt-reconciliation.ts`                                                                                                 | 直接沿用 `tests/e2e/agency-portal-business/shared-dev-password-journey.ts` 匯出的 `JourneyReceipt` 等型別，不另定格式                                                                   |
| `runtime-before.json`／`after`                  | 主檢出同目錄（不進版本庫）                                                                                                                                                       | 收據記錄 `runtimeUnchanged: true`；除四入口與 API 外，亦記錄 `drts-dev-platform-admin-web-00257-72r`（SHA `1e57a54869ea6a17f5418d46a9ce986a2087b65e`）                                  |

> 註：主檢出 `.local/` 下的 `receipt.json` 位於解壓子目錄 `shared-dev-password-journey-1e57a54869ea6a17f5418d46a9ce986a2087b65e-51640145495-1/receipt.json`。

---

## 2. `deploy-dev` run `51560880604` 實際結果與略過步驟

本卡不憑整體 `success` 採信，逐一核對 job 與 step：

| Job                                     | ID             | 結論      | 實際執行與略過明細                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------- | -------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Deploy services`                       | `159363921018` | `success` | 略過 `Enforce no public access`：step 22（`fleet-partner-portal-web`）、step 30（`passenger-app-web`）、step 33（`agency-portal-web`），因對應 `DEV_*_ALLOW_UNAUTHENTICATED=true`；略過 step 31（`Grant Cloud IAP service agent run.invoker — passenger-app-web`）。`platform-admin-web`、`ops-console-web`、`channel-partner-portal-web` 維持 `ALLOW_UNAUTHENTICATED=false`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Dev health check`                      | `159368064317` | `success` | 以 WIF ID token 探測 `*.a.run.app` 各現役服務並核對 `x-drts-candidate-sha=1e57a54869ea6a17f5418d46a9ce986a2087b65e`（含 `agency-portal-web` 的 `/login` 與 `/invite`）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `Candidate SHA operational acceptance`  | `159372322675` | `success` | step 22（`Execute candidate-bound operational journeys`）：`operational-candidate.spec.ts` **15 passed**（0 failed、0 skipped；含 11 服務檢查，不含 `agency-portal-web` 與 `passenger-app-web`、bank demo 登入、2 退休服務 404、partner booking 入口）；`operational-browser-acceptance.spec.ts` **17 passed**（0 failed、0 skipped）。<br>step 27/28/31/33：`pax-review-shared-order-demo.spec.ts` **3 passed**、`pax-review-additional-branches.spec.ts` **1 passed**、`pax-real-dispatch-timeout.spec.ts` **1 passed**、`ops-review-recovery.spec.ts` **1 passed**。<br>**略過**：step 23（`Refresh identity token — driver provisioning cleanup (operational candidate)`）與 step 24（`Revoke operational role sessions and driver device invitation`），條件為 `if: always() && env.DRTS_OPERATIONAL_ROLE_SESSIONS_CLEANUP_STATUS != 'passed'`，因主步驟內清理狀態均已為 `passed` 而略過。 |
| `Candidate SHA quote-expiry acceptance` | `159372322673` | `success` | 報價逾期專項。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `Deploy outcome`                        | `159394770006` | `success` | 彙總 `deployed=yes; all stages passed`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

**限制**：`operational acceptance` 使用 WIF 與部署端核發的工作階段在 `*.a.run.app` 執行，**未驗證**真人 Google OIDC 登入、Cloud Run IAP workforce 登入，或共享 dev 控制台／入口的自訂公開網域。

---

## 3. 收據核對規則更新與實跑結果

### 3.0 合併版企業入口必要步驟（取自 `origin/dev` `tests/e2e/agency-portal-business/shared-dev-password-journey.ts`）

`SR-LIVE-ENTRY-001-DEV-3` 已在 [entry-receipt-reconciliation.ts](../../../tests/e2e/system-remediation/sr-live-entry-001/entry-receipt-reconciliation.ts) 直接以合併版 `297b68ab90b81e3faf5a26b6ded36f7f28afef5a` 的 10 步規則取代舊 6 步規則，**不保留新舊並存或相容分支**：

| 步驟  | 類別  | 狀態碼 | 結果代碼（`outcome`）                                     | `shared-dev-password-journey.ts` 行號 |
| ----- | ----- | ------ | --------------------------------------------------------- | ------------------------------------- |
| `2a`  | login | `200`  | `auth_required_gate_navigated_to_login`                   | `1243-1248`                           |
| `2b`  | login | `200`  | `shared_tenant_member_password_login`                     | `1249-1250`                           |
| `2c`  | other | `201`  | `totp_enrolled_confirmed_and_recovery_codes_issued`       | `1217-1223`                           |
| `2d`  | other | `200`  | `session_inventory_verified_and_signed_out`               | `1225`, `1103-1125`                   |
| `2d2` | login | `401`  | `enrolled_second_factor_is_required`                      | `1226-1232`                           |
| `2e`  | login | `200`  | `password_and_totp_login`                                 | `1233-1236`                           |
| `2e2` | other | `200`  | `session_inventory_verified_and_signed_out`               | `1237`, `1103-1125`                   |
| `2f`  | other | `201`  | `shared_tenant_password_reset_confirmed_on_tenant_portal` | `1238`, `1159-1166`                   |
| `2f2` | login | `401`  | `replaced_password_rejected_with_a_valid_code`            | `1170-1178`                           |
| `2g`  | login | `200`  | `reauthenticated_with_new_password_and_totp`              | `1179-1191`                           |

### 3.1 歷史實跑紀錄：run `51640145495`（舊 6 步規則時代）

> **注意**：以下為 `SR-LIVE-ENTRY-001-DEV-2` 使用舊 6 步規則時之歷史結果。改用合併版 10 步規則後，對 run `51640145495` 實跑退出碼已變為 **`1`**（`enterprise-dispatch-web` 缺少 `2b, 2d2, 2e, 2f2, 2g` 與 `2c, 2d, 2e2, 2f`）。

執行指令（舊版退出碼 `0`）：

```bash
pnpm exec tsx tests/e2e/system-remediation/sr-live-entry-001/entry-receipt-reconciliation.ts \
  --receipt /home/lupin/workspace/drts-fleet-platform/.local/supervisor-interactive-20261225/journey-51640145495/shared-dev-password-journey-1e57a54869ea6a17f5418d46a9ce986a2087b65e-51640145495-1/receipt.json \
  --expected-sha 1e57a54869ea6a17f5418d46a9ce986a2087b65e \
  --expected-receipt-sha256 7d486e4e8aec2432de8059f02cdb090effa109bc19d0172c8b4ffaec5b4b4d23 \
  --json
```

頂層摘要：

- `receiptCheckStatus`: `passed`（**僅代表收據格式、SHA、登入步驟與測試成員停用檢查符合工具規則，不代表正式入口驗收完成**）
- `formalAcceptance`: `not_decided_here`
- `receiptSha256`: `7d486e4e8aec2432de8059f02cdb090effa109bc19d0172c8b4ffaec5b4b4d23`
- `expectedSha`: `1e57a54869ea6a17f5418d46a9ce986a2087b65e`
- `generatedAt`: `2026-12-24T18:10:21.992Z`
- `runtimeUnchanged`: `true`
- `api`: `passed` — `https://drts-dev-api-r6ykdme3wa-uc.a.run.app`，`observedSha` 與期望值相同，revision `drts-dev-api-00394-jhf`
- `cleanup`: `passed` — `tenant`、`agency`、`fleet` 三個測試成員皆為 `member: "disabled"`、`totp: "removed"`、`reusable: true`

### 3.1.1 逐入口結果（歷史 6 步規則）

| 入口                       | realm     | 邀請模型            | 觀測 SHA                                   | 觀測 revision                                 | 核對已驗證登入步驟             | 遺漏步驟     | 結果               | 備註                                                                  |
| -------------------------- | --------- | ------------------- | ------------------------------------------ | --------------------------------------------- | ------------------------------ | ------------ | ------------------ | --------------------------------------------------------------------- |
| `tenant-console-web`       | `tenant`  | `direct_invitation` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-tenant-console-web-00257-26w`       | `1b`, `1d2`, `1e`, `1f2`, `1g` | 無           | `passed`           | 角色 `tenant_viewer`；驗證碼來自程式模擬裝置                          |
| `enterprise-dispatch-web`  | `tenant`  | `shared_invitation` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-enterprise-dispatch-web-00257-8vk`  | `2a`, `2b`, `2d2`, `2e`        | 無（舊規則） | `passed`（舊規則） | 當時尚未涵蓋企業自有 TOTP 註冊；改用合併版 10 步規則後已改判 `failed` |
| `agency-portal-web`        | `agency`  | `direct_invitation` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-agency-portal-web-00109-qsn`        | `3b`, `3d2`, `3e`, `3f2`, `3g` | 無           | `passed`           | 角色 `agency_exporter`；驗證碼來自程式模擬裝置                        |
| `fleet-partner-portal-web` | `partner` | `direct_invitation` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-fleet-partner-portal-web-00257-99z` | `4b`, `4d2`, `4e`, `4f2`, `4g` | 無           | `passed`           | 角色 `fleet_partner_ops`；驗證碼來自程式模擬裝置                      |

> 完整 39 步狀態碼、9 個無截圖步驟原因與截圖雜湊請見 `PWD-LOGIN-012-DEV-4`（PR `#4559`，候選 `ad0b3adf0630555068465be2fd8ee633334eb144`）。

### 3.2 驗證碼來源、共用邀請與 2026-10-05 MFA 裁定

- **程式模擬裝置**：收據 `totpSource.kind = "programmatic"`、`physicalAuthenticator = false`、`label = "simulated_totp_authenticator_fixture (real_backend_rfc6238_verification)"`。後端確實執行 RFC 6238 驗證與防重放，但驗證碼並非來自實體手機驗證器。
- **企業入口共用邀請與自有 TOTP 註冊**：`enterprise-dispatch-web` 的 `invitationModel.kind = "shared_invitation"`、`sharedWithPortal = "tenant-console-web"`、`hasSeparateInvitationUrl = false`，**邀請與初始設定密碼仍與租戶入口共用**（重設密碼信件亦導向租戶入口）；但合併版 `297b68ab` 起，企業入口在移除租戶既有 TOTP 後，**自行於 `/account/security/totp` 註冊並驗證 TOTP**（步驟 `2c`）。
- **2026-10-05 原卡裁定（C003 dev 免 2FA）**：依 `SR-LIVE-ENTRY-001` 的 `integration_notes`，原卡擁有者已裁定 **dev 環境不強制兩步驟驗證（允許外部 Google 帳號登入租戶）**，因此 C003 的 MFA 證明在 dev 已獲免除，本文件如實註記，不偽造實體 MFA 紀錄。

### 3.3 run `51703659526`（未合併 `c310a042f6b3952606cc43aa8956ef16c48cffd1`）核對結果

- **收據路徑（只讀，未進版控）**：`/home/lupin/workspace/drts-fleet-platform/.local/supervisor-interactive-20261225/journey-51703659526/shared-dev-password-journey-1e57a54869ea6a17f5418d46a9ce986a2087b65e-51703659526-1/receipt.json`
- **重算 SHA-256**：`53d2c6a99fe193d40ff54f671cd8d1e0d18d0be4dccce4a3f8aa519abe2176fb`
- **實跑指令（退出碼 `1`）**：
  ```bash
  ./apps/api/node_modules/.bin/tsx tests/e2e/system-remediation/sr-live-entry-001/entry-receipt-reconciliation.ts \
    --receipt /home/lupin/workspace/drts-fleet-platform/.local/supervisor-interactive-20261225/journey-51703659526/shared-dev-password-journey-1e57a54869ea6a17f5418d46a9ce986a2087b65e-51703659526-1/receipt.json \
    --expected-sha 1e57a54869ea6a17f5418d46a9ce986a2087b65e \
    --expected-receipt-sha256 53d2c6a99fe193d40ff54f671cd8d1e0d18d0be4dccce4a3f8aa519abe2176fb \
    --json
  ```
- **結論**：**無法通過合併版 10 步規則**（`receiptCheckStatus: "failed"`、`formalAcceptance: "not_decided_here"`）。本卡依界線**不為它增加相容分支**；`tenant-console-web`、`agency-portal-web`、`fleet-partner-portal-web`、`api`、`runtimeUnchanged`、`cleanup` 皆為 `passed`，僅 `enterprise-dispatch-web` 為 `failed`（`missingLoginSteps: ["2b", "2d2", "2e", "2f2", "2g"]`、`missingOtherSteps: ["2c", "2d", "2e2", "2f"]`）。
- **逐項差異**：

| 步驟  | 合併版 `origin/dev`（`297b68ab`，10 步）                        | run `51703659526`（`c310a042`，12 步）                                  | 差異說明                             |
| ----- | --------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------------------ |
| `2a`  | `200` `auth_required_gate_navigated_to_login`                   | `200` `auth_required_gate_navigated_to_login`                           | 吻合                                 |
| `2b`  | `200` `shared_tenant_member_password_login`                     | `200` `shared_tenant_member_password_and_totp_login`                    | `outcome` 不同（先以租戶 TOTP 登入） |
| `2c`  | `201` `totp_enrolled_confirmed_and_recovery_codes_issued`       | `200` `session_inventory_verified_and_signed_out`                       | 狀態碼與 `outcome` 皆不同            |
| `2d`  | `200` `session_inventory_verified_and_signed_out`               | `201` `shared_tenant_password_reset_confirmed_on_tenant_portal`         | 狀態碼與 `outcome` 皆不同            |
| `2d2` | `401` `enrolled_second_factor_is_required`                      | `401` `replaced_password_rejected_with_a_valid_code`                    | `outcome` 不同                       |
| `2e`  | `200` `password_and_totp_login`                                 | `200` `reauthenticated_with_new_password_and_totp`                      | `outcome` 不同                       |
| `2e2` | `200` `session_inventory_verified_and_signed_out`               | （無此步驟）                                                            | 缺少                                 |
| `2f`  | `201` `shared_tenant_password_reset_confirmed_on_tenant_portal` | `200` `session_inventory_verified_and_signed_out`                       | 狀態碼與 `outcome` 皆不同            |
| `2f2` | `401` `replaced_password_rejected_with_a_valid_code`            | （無此步驟）                                                            | 缺少                                 |
| `2g`  | `200` `reauthenticated_with_new_password_and_totp`              | `200` `password_only_login_after_recovery_code_removed_the_tenant_totp` | `outcome` 不同                       |
| `2h`  | （無此步驟）                                                    | `201` `totp_enrolled_on_enterprise_page_and_recovery_codes_issued`      | 未合併版額外步驟（合併版移至 `2c`）  |
| `2i`  | （無此步驟）                                                    | `200` `session_inventory_verified_and_signed_out`                       | 未合併版額外步驟（合併版為 `2d`）    |
| `2i2` | （無此步驟）                                                    | `401` `enrolled_second_factor_is_required`                              | 未合併版額外步驟（合併版為 `2d2`）   |
| `2j`  | （無此步驟）                                                    | `200` `password_and_enterprise_enrolled_totp_login`                     | 未合併版額外步驟（合併版為 `2e`）    |

- **後續動作**：**需要以已合併的 `origin/dev`（含 `297b68ab`）重跑 `shared-dev-password-journey.yml`**，由 Supervisor 安排；本卡依界線不重跑。

---

## 4. 四項 `required_acceptance` 對照矩陣

> 以下狀態僅反映現有候選證據與缺件，**不代表任何一項已核准結案**。

| 驗收鍵                          | 工具輸出狀態                                                                                       | 說明與現有候選證據                                                                                                                                                                                                                                                                                                                      | 仍缺證據（Gap）                                                                                                                                                                                                                                                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorized_environment_change` | **缺件**（`missing`）                                                                              | 密碼走訪收據不含 IAM、OAuth、Cloud Run IAP 或網域對應變更授權紀錄。                                                                                                                                                                                                                                                                     | 1. 共享 dev 自訂公開網域 mapping 與 DNS CNAME 切換授權紀錄。<br>2. Cloud Run IAP 啟用、具名 principals 與 `DEV_IAP_CLIENT_ID` 設定紀錄。<br>3. Google OAuth 用戶端 redirect URIs 變更紀錄。                                                                                     |
| `public_dns_tls_readback`       | **缺件**（`missing`）                                                                              | 走訪收據僅覆蓋 `*.a.run.app`（不得取代公開網域）。離線工具僅輸出指向 §5 的通用缺件說明，不寫死特定網域的瞬時查詢結果；具查詢時間戳（`2026-12-24T20:47:52Z` 與 `2026-12-25T07:16:51Z`）的唯讀 DNS/TLS 查核結果分別詳見 §5.1 與 §5.2。                                                                                                    | 1. 共享 dev 控制台／入口尚未配置自訂公開網域 DNS/TLS（`DEV_*_ORIGIN` 皆為 `run.app`）。<br>2. `agency.smarttransport.tw` 於 §5.1 與 §5.2 查詢時均無 DNS 紀錄且 TLS 失敗。<br>3. 其餘 8 個 `*.smarttransport.tw` 於 §5.1 與 §5.2 查詢時指向 prod SHA `5a7a5a95...`，非共享 dev。 |
| `legitimate_role_accounts`      | **缺件／待合併版重跑**（`missing`）                                                                | 新版 10 步規則已拒絕舊 6 步 run `51640145495` 與未合併 run `51703659526`；待以合併版 `297b68ab` 重跑後重新對帳。                                                                                                                                                                                                                        | 1. 驗證碼為程式模擬裝置（`physicalAuthenticator: false`）。<br>2. 企業入口沿用租戶邀請／設密碼（但自有 TOTP 註冊已納入合併版步驟 `2c`）。<br>3. 缺真人 Google OIDC 與 IAP workforce 登入紀錄。<br>4. 缺 §6 所列其餘角色及未授權拒絕（negative）帳號。                           |
| `live_candidate_sha`            | **有候選證據（部分）**（`candidate_evidence`，`partial: true`；整體 `receiptCheckStatus: failed`） | 以工具實跑 run `51640145495` 與 run `51703659526` 皆回傳 `candidate_evidence`（`partial: true`），因 API 與 4 個入口的 `observedSha` 均為 `1e57a54869ea6a17f5418d46a9ce986a2087b65e` 且 `runtimeUnchanged=true`（`*.a.run.app`）；惟整體 `receiptCheckStatus` 為 `failed`（企業入口未過合併版 10 步），且短效工作階段亦不涵蓋自訂網域。 | 1. 收據未覆蓋 `platform-admin-web`、`ops-console-web`、`bank-console-web`、`channel-partner-portal-web`、`partner-booking-web`、`referral-embed-web`、`passenger-app-web`。<br>2. 證據綁定 `*.a.run.app`，未涵蓋共享 dev 自訂公開網域。                                         |

---

## 5. `public_dns_tls_readback` 唯讀查詢紀錄

### 5.1 2026-12-24T20:47:52Z 歷史唯讀查詢紀錄

- **查詢時間（UTC）**：`2026-12-24T20:47:52Z`
- **GitHub repo variables 核對**：
  - `DEV_CONTROL_PLANE_API_ORIGIN`、`DEV_TENANT_CONSOLE_ORIGIN`、`DEV_ENTERPRISE_DISPATCH_ORIGIN`、`DEV_FLEET_PARTNER_PORTAL_ORIGIN`、`DEV_OPS_CONSOLE_ORIGIN`、`DEV_PLATFORM_ADMIN_ORIGIN`、`DEV_CHANNEL_PARTNER_PORTAL_ORIGIN` 全部指向 `https://*-r6ykdme3wa-uc.a.run.app`（**不列為公開網域通過證據**）。
  - `DEV_AGENCY_PORTAL_ORIGIN`、`DEV_AGENCY_PORTAL_HOST`、`DEV_PAX_BUREAU_ENTRY_HOST`、`DEV_IAP_CLIENT_ID` 均未設定；`DRTS_LIVE_ENTRY_*` 變數與已移除之舊靜態工作階段密鑰均未設定。
  - `domain-mappings-dev.yml` 最近 5 次執行均為 `failure`（最新 run `39174718375` 失敗原因：`DEV_PAX_BUREAU_ENTRY_HOST is not set`）。
  - 僅 `ride.smarttransport.tw` 出現在 `DEV_*` 變數（`DEV_MAP_PROVIDER_ALLOWED_ORIGINS`）。

| 網域                         | GitHub 變數來源                               | DNS 解析                                           | TLS 憑證主體／簽發者                                        | 憑證有效期間（GMT）                             | HTTP 狀態與 `x-drts-candidate-sha`                                                   | 與共享 dev `1e57a548...` 判定                                   |
| ---------------------------- | --------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `ride.smarttransport.tw`     | `DEV_MAP_PROVIDER_ALLOWED_ORIGINS`            | CNAME `ghs.googlehosted.com.` → A `74.125.203.121` | `CN = ride.smarttransport.tw` / Google Trust Services `WR3` | `Dec 18 18:35:05 2026` – `Mar 18 19:25:36 2027` | `HTTP/2 200`，`1e57a54869ea6a17f5418d46a9ce986a2087b65e`                             | 唯讀觀測吻合（僅乘客入口）                                      |
| `api.smarttransport.tw`      | `PROD_CONTROL_PLANE_API_ORIGIN`（非 `DEV_*`） | CNAME `ghs.googlehosted.com.` → A `74.125.203.121` | `CN = api.smarttransport.tw` / Google Trust Services `WR3`  | `Dec  6 13:27:05 2026` – `Mar  6 14:16:57 2027` | `/api/health`：`HTTP/2 200`，`1e57a54869ea6a17f5418d46a9ce986a2087b65e`              | 變數屬 `PROD_*`，但實測目前導向共享 dev；待原卡與 operator 釐清 |
| `fleets.smarttransport.tw`   | `PROD_PLATFORM_ADMIN_ORIGIN`                  | A `8.233.119.14`                                   | `CN = fleets.smarttransport.tw` SAN 憑證 / `WR3`            | `Oct 18 23:36:24 2026` – `Jan 17 00:28:34 2027` | `HTTP/2 302`（IAP OAuth redirect）                                                   | **非共享 dev**（prod 路由）                                     |
| `ops.smarttransport.tw`      | `PROD_OPS_CONSOLE_ORIGIN`                     | A `8.233.119.14`                                   | 同上 SAN 憑證                                               | 同上                                            | `HTTP/2 302`（IAP OAuth redirect）                                                   | **非共享 dev**（prod 路由）                                     |
| `partners.smarttransport.tw` | `PROD_FLEET_PARTNER_PORTAL_ORIGIN`            | A `8.233.119.14`                                   | 同上 SAN 憑證                                               | 同上                                            | `HTTP/2 307` → `/dashboard`，`5a7a5a95c08d8e7f7f1a8710d97d093e6ede3570`              | **非共享 dev**                                                  |
| `dispatch.smarttransport.tw` | `PROD_ENTERPRISE_DISPATCH_ORIGIN`             | A `8.233.119.14`                                   | 同上 SAN 憑證                                               | 同上                                            | `HTTP/2 200`，`5a7a5a95c08d8e7f7f1a8710d97d093e6ede3570`                             | **非共享 dev**                                                  |
| `bank.smarttransport.tw`     | `PROD_BANK_CONSOLE_ORIGIN`                    | A `8.233.119.14`                                   | 同上 SAN 憑證                                               | 同上                                            | `HTTP/2 200`，`5a7a5a95c08d8e7f7f1a8710d97d093e6ede3570`                             | **非共享 dev**                                                  |
| `channel.smarttransport.tw`  | `PROD_CHANNEL_PARTNER_PORTAL_ORIGIN`          | A `8.233.119.14`                                   | 同上 SAN 憑證                                               | 同上                                            | `HTTP/2 307` → `/dashboard`，`5a7a5a95c08d8e7f7f1a8710d97d093e6ede3570`              | **非共享 dev**                                                  |
| `tenant.smarttransport.tw`   | `PROD_TENANT_CONSOLE_ORIGIN`                  | A `8.233.119.14`                                   | 同上 SAN 憑證                                               | 同上                                            | `HTTP/2 307` → `/login?redirect_uri=%2F`，`5a7a5a95c08d8e7f7f1a8710d97d093e6ede3570` | **非共享 dev**                                                  |
| `refer.smarttransport.tw`    | `PROD_REFERRAL_EMBED_ORIGIN`                  | A `8.233.119.14`                                   | 同上 SAN 憑證                                               | 同上                                            | `HTTP/2 307` → `/embed/yuhe-residence`，`unconfigured`                               | **非共享 dev**                                                  |
| `agency.smarttransport.tw`   | 未設定（建議選配網域）                        | 無解析紀錄                                         | 無憑證（TLS 交握失敗）                                      | —                                               | 連線失敗                                                                             | **缺件**                                                        |

結論：共享 dev 的 `public_dns_tls_readback` 維持**缺件**；本卡未修改任何 DNS 或 mapping。

### 5.2 `2026-12-25T07:16:51Z` 最新唯讀查詢紀錄（與 §5.1 分開列示）

- **查詢時間（UTC）**：`2026-12-25T07:16:51Z`
- **當時共享 dev API 版本**：`GET https://drts-dev-api-r6ykdme3wa-uc.a.run.app/health` 回傳 HTTP `200`，`x-drts-candidate-sha: 1e57a54869ea6a17f5418d46a9ce986a2087b65e`（對應最新成功之 `deploy-dev` run `51560880604`）。

| 網域                         | DNS 解析（CNAME / A）                              | TLS 憑證主體／簽發者                                        | 憑證有效期間（GMT）                             | HTTP 狀態與 `x-drts-candidate-sha`                                                        | 與共享 dev `1e57a548...` 判定               |
| ---------------------------- | -------------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------- |
| `ride.smarttransport.tw`     | CNAME `ghs.googlehosted.com.` → A `74.125.204.121` | `CN=ride.smarttransport.tw` / Google Trust Services `WR3`   | `Dec 18 18:35:05 2026` – `Mar 18 19:25:36 2027` | `/`：`HTTP/2 200`，`1e57a54869ea6a17f5418d46a9ce986a2087b65e`                             | 唯讀觀測吻合（僅乘客入口）                  |
| `api.smarttransport.tw`      | CNAME `ghs.googlehosted.com.` → A `74.125.204.121` | `CN=api.smarttransport.tw` / Google Trust Services `WR3`    | `Dec  6 13:27:05 2026` – `Mar  6 14:16:57 2027` | `/api/health`：`HTTP/2 200`，`1e57a54869ea6a17f5418d46a9ce986a2087b65e`                   | 變數屬 `PROD_*`，實測仍導向共享 dev；待釐清 |
| `fleets.smarttransport.tw`   | A `8.233.119.14`                                   | `CN=fleets.smarttransport.tw` / Google Trust Services `WR3` | `Oct 18 23:36:24 2026` – `Jan 17 00:28:34 2027` | `/`：`HTTP/2 302`（redirect 至 IAP OAuth）                                                | **非共享 dev**（prod 路由）                 |
| `ops.smarttransport.tw`      | A `8.233.119.14`                                   | 同上 SAN 憑證                                               | 同上                                            | `/`：`HTTP/2 302`（redirect 至 IAP OAuth）                                                | **非共享 dev**（prod 路由）                 |
| `partners.smarttransport.tw` | A `8.233.119.14`                                   | 同上 SAN 憑證                                               | 同上                                            | `/`：`HTTP/2 307` → `/dashboard`，`5a7a5a95c08d8e7f7f1a8710d97d093e6ede3570`              | **非共享 dev**                              |
| `dispatch.smarttransport.tw` | A `8.233.119.14`                                   | 同上 SAN 憑證                                               | 同上                                            | `/`：`HTTP/2 200`，`5a7a5a95c08d8e7f7f1a8710d97d093e6ede3570`                             | **非共享 dev**                              |
| `bank.smarttransport.tw`     | A `8.233.119.14`                                   | 同上 SAN 憑證                                               | 同上                                            | `/`：`HTTP/2 200`，`5a7a5a95c08d8e7f7f1a8710d97d093e6ede3570`                             | **非共享 dev**                              |
| `channel.smarttransport.tw`  | A `8.233.119.14`                                   | 同上 SAN 憑證                                               | 同上                                            | `/`：`HTTP/2 307` → `/dashboard`，`5a7a5a95c08d8e7f7f1a8710d97d093e6ede3570`              | **非共享 dev**                              |
| `tenant.smarttransport.tw`   | A `8.233.119.14`                                   | 同上 SAN 憑證                                               | 同上                                            | `/`：`HTTP/2 307` → `/login?redirect_uri=%2F`，`5a7a5a95c08d8e7f7f1a8710d97d093e6ede3570` | **非共享 dev**                              |
| `refer.smarttransport.tw`    | A `8.233.119.14`                                   | 同上 SAN 憑證                                               | 同上                                            | `/`：`HTTP/2 307` → `/embed/yuhe-residence`，`unconfigured`                               | **非共享 dev**                              |
| `agency.smarttransport.tw`   | 無解析紀錄                                         | `TLS_ERR: gaierror`（無憑證）                               | —                                               | 連線失敗（`CURL_ERR(6)`）                                                                 | **缺件**                                    |

> 四項 `required_acceptance`（`authorized_environment_change`、`public_dns_tls_readback`、`legitimate_role_accounts`、`live_candidate_sha`）皆仍為**未完成**；本卡未修改任何 DNS、IAM、OAuth 或 GitHub 變數。

---

## 6. 收據未涵蓋之入口、角色與登入路徑

### 6.1 未涵蓋入口

1. `platform-admin-web`（私有，需 IAP workforce）
2. `ops-console-web`（私有，需 IAP workforce）
3. `bank-console-web`
4. `channel-partner-portal-web`（私有）
5. `partner-booking-web`
6. `referral-embed-web`
7. `passenger-app-web`
8. `driver-app (native mobile)`
9. `passenger-app (native mobile)`
10. `custom public domains (*.smarttransport.tw for dev consoles/portals)`

### 6.2 未涵蓋角色

已與核對工具的 `UNCOVERED_ROLES`（結構化 `UncoveredRoleEntry[]`）及 `@drts/contracts` 正式匯出對齊，並與非 IAM 角色碼之顯示角色及說明標籤分開列示。收據已涵蓋的 3 個正式角色碼為 `tenant_viewer`（共用至企業入口）、`agency_exporter`、`fleet_partner_ops`。

#### 6.2.1 正式契約角色碼（`canonical_role_code`，18 項）

| 角色碼                  | 權威來源                                                                                                                                               | 對應入口／用途說明                                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `platform_admin`        | `packages/contracts/src/iam-policy-catalog.ts` (`IAM_ACTOR_POLICY_DEFINITIONS`)                                                                        | 平台管理員預設角色（`platform-admin-web`）                                                                                   |
| `ops_user`              | `packages/contracts/src/iam-policy-catalog.ts` (`IAM_ACTOR_POLICY_DEFINITIONS`)                                                                        | 營運控制台基本登入角色（`ops-console-web`）                                                                                  |
| `ops_observer`          | `packages/contracts/src/iam-policy-catalog.ts` (`IAM_ACTOR_POLICY_DEFINITIONS`)                                                                        | 唯讀營運角色（不可同時持有 Ops 職務角色）                                                                                    |
| `ops_dispatcher`        | `packages/contracts/src/ops-job-roles.ts` (`OPS_JOB_ROLES`)                                                                                            | Ops 職務角色（疊加於 `ops_user` 上）                                                                                         |
| `ops_manager`           | `packages/contracts/src/ops-job-roles.ts` (`OPS_JOB_ROLES`)                                                                                            | Ops 職務角色（疊加於 `ops_user` 上）                                                                                         |
| `ops_approval_triage`   | `packages/contracts/src/ops-job-roles.ts` (`OPS_JOB_ROLES`)                                                                                            | Ops 職務角色（疊加於 `ops_user` 上）                                                                                         |
| `ops_compliance`        | `packages/contracts/src/ops-job-roles.ts` (`OPS_JOB_ROLES`)                                                                                            | Ops 職務角色（疊加於 `ops_user` 上）                                                                                         |
| `ops_finance_reviewer`  | `packages/contracts/src/ops-job-roles.ts` (`OPS_JOB_ROLES`)                                                                                            | Ops 職務角色（疊加於 `ops_user` 上）                                                                                         |
| `tenant_admin`          | `packages/contracts/src/iam-policy-catalog.ts` (`IAM_TENANT_ROLE_POLICY_DEFINITIONS`)                                                                  | 租戶管理員（`tenant-console-web` / `enterprise-dispatch-web`）                                                               |
| `tenant_ops_admin`      | `packages/contracts/src/iam-policy-catalog.ts` (`IAM_TENANT_ROLE_POLICY_DEFINITIONS`)                                                                  | 租戶營運管理員（**非** `tenant_ops`）                                                                                        |
| `tenant_finance_admin`  | `packages/contracts/src/iam-policy-catalog.ts` (`IAM_TENANT_ROLE_POLICY_DEFINITIONS`)                                                                  | 租戶財務管理員                                                                                                               |
| `agency_viewer`         | `packages/contracts/src/index.ts` (`AGENCY_ROLE_CODES`) / `packages/contracts/src/iam-policy-catalog.ts` (`IAM_AGENCY_ROLE_POLICY_DEFINITIONS`)        | 監理機關唯讀角色（`agency-portal-web`；契約僅有 `agency_viewer` 與 `agency_exporter`，**無** `agency_admin`）                |
| `fleet_partner_admin`   | `packages/contracts/src/index.ts` (`FLEET_STAFF_ROLE_CODES`) / `packages/contracts/src/iam-policy-catalog.ts` (`IAM_FLEET_ROLE_POLICY_DEFINITIONS`)    | 車隊夥伴管理員（`fleet-partner-portal-web`）                                                                                 |
| `fleet_partner_finance` | `packages/contracts/src/index.ts` (`FLEET_STAFF_ROLE_CODES`) / `packages/contracts/src/iam-policy-catalog.ts` (`IAM_FLEET_ROLE_POLICY_DEFINITIONS`)    | 車隊夥伴財務角色（`fleet-partner-portal-web`）                                                                               |
| `partner_user`          | `packages/contracts/src/iam-policy-catalog.ts` (`IAM_ACTOR_POLICY_DEFINITIONS`)                                                                        | 個人車主 Host（`fleet-partner-portal-web` 的 `/host/*`）                                                                     |
| `partner_api_key`       | `packages/contracts/src/iam-policy-catalog.ts` (`IAM_ACTOR_POLICY_DEFINITIONS`) / `apps/channel-partner-portal-web/lib/referral-bootstrap-identity.ts` | `channel-partner-portal-web` 實際使用之 bootstrap 身分（標頭 `x-roles: "partner"`）；程式碼中**無** `channel_partner` 角色碼 |
| `driver_user`           | `packages/contracts/src/iam-policy-catalog.ts` (`IAM_ACTOR_POLICY_DEFINITIONS`)                                                                        | 駕駛端預設角色                                                                                                               |
| `referral_passenger`    | `packages/contracts/src/iam-policy-catalog.ts` (`IAM_ACTOR_POLICY_DEFINITIONS`)                                                                        | 推薦嵌入／夥伴叫車預設角色                                                                                                   |

> **更正說明**：舊版草稿誤列之 `agency_admin`、`tenant_ops`、`channel_partner` 均不存在於正式契約角色表，已移除並改以正式角色碼取代。`tests/unit/bureau-r13-agency-readonly/iam-agency-catalog.test.ts:89` 亦斷言 `getAgencyRoleScopes("agency_admin")` 為 `null`。

#### 6.2.2 銀行控制台顯示角色（`console_display_role`，非獨立 IAM 角色碼，3 項）

依 `apps/bank-console-web/lib/bank-dev-read-models.ts`（`BankConsoleRole`）與 `apps/bank-console-web/lib/users-data.ts`（`bankUserDisplayRole`），銀行控制台僅將既有正式租戶角色映射為下列顯示角色：

| 顯示角色             | 對應之正式租戶角色碼                 |
| -------------------- | ------------------------------------ |
| `bank_program_admin` | `tenant_admin`                       |
| `bank_ops_viewer`    | `tenant_ops_admin` / `tenant_viewer` |
| `bank_finance`       | `tenant_finance_admin`               |

#### 6.2.3 非正式角色碼之身分／存取類別（`descriptive_identity_label`，4 項）

下列項目僅作驗收準備與說明標籤，**不是** IAM `roleCode`：

1. `platform_workforce_iap`（`platform-admin-web` 的 Cloud Run IAP workforce 身分）
2. `ops_workforce_iap`（`ops-console-web` 的 Cloud Run IAP workforce 身分）
3. `passenger_app_account`（`passenger-app-web`／native `passenger-app` 乘客登入身分，不在 IAM 角色目錄內）
4. `unauthorized_negative_account`（無授權角色綁定的負向拒絕測試帳號）

### 6.3 未涵蓋驗證路徑

- 真人 Google OIDC 登入（含外部 Google 帳號登入租戶與企業派車）
- Cloud Run IAP workforce 登入（`platform-admin-web`、`ops-console-web`）
- 企業入口獨立 `/account/security/totp` 註冊頁的**已合併版**共享 dev 實跑收據（run `51703659526` 為未合併 `c310a042` 所產，編號與步數不符合併版 `297b68ab`）、以及機關入口頁首的一般登出按鈕（見 `PWD-LOGIN-012-DEV-4`）

---

## 7. `entry-acceptance` 改用每次執行換發之短效工作階段與剩餘缺口

### 7.1 移除舊靜態工作階段密鑰與新設計

`SR-LIVE-ENTRY-001-DEV-3` 已從程式、工作流、測試與現行說明文件中**完全移除**舊的靜態工作階段密鑰（全庫 `git grep` 結果為 **0 筆命中**），並改由 [entry-session.ts](../../../tests/e2e/system-remediation/sr-live-entry-001/entry-session.ts) 與 [entry-acceptance-runner.ts](../../../tests/e2e/system-remediation/sr-live-entry-001/entry-acceptance-runner.ts) 執行以下生命週期：

1. **沿用既有預先登錄身分（零新增 IAM/SA/registry）**：沿用既有 `DEV_WIF_PROVIDER`／`DEV_WIF_SERVICE_ACCOUNT` 與 `WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED=true` 下已登錄的 `(tenantId: 10000000-0000-0000-0000-000000000201, actorType: "tenant_admin", actorId: 10000000-0000-0000-0000-000000000901)`。
2. **禁止借用 map observer**：`validateWifServiceAccount` 明確拒絕 `drts-dev-live-map-observer@*` 與 `drts-dev-live-map@*`。
3. **權杖僅留同一程序**：短效 session token **不寫入 `GITHUB_ENV` 或 `GITHUB_OUTPUT`**。
4. **保留全部既有護欄**：保留 `94ad3e82` 加入的 `DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE`（`403`）檢查、未登入拒絕檢查、單一斜線同源路徑檢查與 `x-drts-candidate-sha` 部署版本標頭檢查。
5. **保證撤銷、訊號取消與非零結束**：`auth/token` 回 2xx 時會先取出權杖、遮罩並登記撤銷句柄，**之後**才檢查 `x-drts-candidate-sha`（標頭不符或缺少仍會立即撤銷並以失敗結束，不放寬標頭檢查）。`withEntryRoleSession` 在 `finally` 強制呼叫 `POST /api/auth/logout`（成功、失敗、逾時、`SIGINT`/`SIGTERM` 取消與 `auth/token`／`auth/session` 驗證失敗皆會執行）；若撤銷未回傳 HTTP 2xx 且 `{ data: { revoked: true, logged_out: true } }`，則強制以非零退出。`entry-acceptance-runner.ts` 會攔截 `SIGINT`／`SIGTERM`（工作流步驟以 `exec` 啟動 `tsx`，確保取消與 `timeout-minutes: 15` 訊號直接送達程序），中止檢查並走同一撤銷路徑、寫出 `failed` 證據（即使訊號於登出進行中才抵達亦同）後以非零結束；證據日誌會記錄 `issued=true` 與 `revocation_confirmed`（`true` 或 `false`，不含權杖），且 runner 在啟動子程序 `verify-iam-staging-live.mjs` 時會剔除其環境變數中的 `GH_TOKEN`、`GITHUB_TOKEN` 與 WIF 權杖／服務帳號設定。**強制終止限制**：若遭 `SIGKILL` 或執行主機突然消失，程序內撤銷無法執行；已換發之 `tenant_admin` 權杖有效期為 API 端上限 **8 小時**（`auth.controller.ts` `capOpsSessionExpiry("8h", ...)`），除非被同一測試身分重新換發取代或於外部撤銷。
6. **並發重疊拒絕啟動**：同一測試 `tenant_admin` 身分重新換發會使另一個執行中的工作階段失效，因此 `entry-session.ts` 在 `preflight` 與換發前皆會查詢 `deploy-dev.yml`、`live-mail-acceptance.yml`、`live-invoice-mail-acceptance.yml`、`live-document-acceptance.yml`，若有任何執行中／排隊中 run 即拒絕啟動；操作者在 `entry-acceptance` 執行期間亦不可同時啟動上述工作流。
7. **證據界線**：短效 WIF 工作階段**只證明 API 權限邊界，不能當成真人登入證據**。登入證據以走訪收據為準；真人 Google OIDC 與 Cloud Run IAP workforce 登入仍列缺件。

### 7.2 `operations/verification/verify-iam-staging-live.mjs` 匿名請求審計（剩餘缺口，本卡未修改該檔）

經逐行核對，該檔目前與「不可對私有網址送出匿名請求」之裁定有下列衝突，列為剩餘缺口交後續獨立修復：

| 行號                                       | 檢查項 / 位置                        | 問題說明                                                                                                                                                       |
| ------------------------------------------ | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `60`, `92-106`                             | `iapToken` 與 `request()` helper     | 已定義帶 `Authorization: Bearer` 的 `request()` helper，但僅 Check 1（`/health`，第 112 行）呼叫它；其餘檢查皆直接呼叫裸 `fetch()`，繞過身分憑證。             |
| `220-223`, `226`                           | Check 6（`platformOrigin` 私有服務） | 直接對私有網址 `platformOrigin`（目前 `DEV_PLATFORM_ADMIN_ALLOW_UNAUTHENTICATED=false`）送出匿名裸 `fetch()`，且第 226 行同時接受 `401`/`302`/`403`/`200`。    |
| `149-152`, `173-177`, `199-207`, `236-239` | Check 3、4、5、7（`tenantOrigin`）   | 直接對 `tenantOrigin` 送出匿名裸 `fetch()`。目前 `DEV_TENANT_CONSOLE_ALLOW_UNAUTHENTICATED=true`（`2026-11-14`），但若目標改回私有網址即違反 2026-10-05 裁定。 |
| `54-58`                                    | `opsOrigin`（`--ops-origin`）        | 有接收參數但未送出任何檢查請求。                                                                                                                               |

### 7.3 尚缺授權與操作前置（未新增 IAM／服務帳號）

- Repository variables `DRTS_LIVE_ENTRY_*`（`ALLOWED_TARGETS`、`API_ORIGIN`、`TENANT_ORIGIN`、`PLATFORM_ORIGIN`、`OPS_ORIGIN`、`AUTHORIZED_ROLES`、`AUTHORIZED_ROLE=tenant_admin`、`POSITIVE_ROUTE`、`POSITIVE_EXPECTED_STATUS`、`NEGATIVE_ROUTE`、`NEGATIVE_EXPECTED_STATUS`、`FORBIDDEN_ROUTE`）目前尚未建立；本卡依界線不修改 GitHub 變數或密鑰。
- 除已登錄之 `tenant_admin` tuple 外，其餘角色尚無 CI WIF 授權；若未來需自動化驗證其他角色，需另案核准並登錄。

### 7.4 可行的驗收分工

| 方案                                                  | 做法                                                                                                           | 優點與限制                                                                                   |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| A. 真人互動瀏覽器登入 + 單次安全事件擷取（主路線）    | 由具合法身分人員在瀏覽器執行 Google OIDC／IAP／密碼登入，擷取去識別安全事件與權限邊界結果，結束即登出撤銷。    | 符合原卡裁定，零靜態密鑰，可證明 C001/C003 真人登入語意；需本人身分操作（`external_gate`）。 |
| B. `entry-acceptance` 短效 WIF 工作階段（本卡已交付） | 以既有部署身分與預先登錄 `tenant_admin` 每次換發短效工作階段、程序內使用、強制撤銷、保留 `94ad3e82` 403 檢查。 | 零靜態密鑰、可自動化驗證 API 權限邊界；**不足以**代替真人 Google OIDC／IAP 登入。            |
| C. 離線收據核對閘門（已更新至合併版 10 步規則）       | 以 `entry-receipt-reconciliation.ts` 驗證合併版走訪收據，拒絕舊 6 步與未合併 12 步收據。                       | 零網路、零密鑰、fail-closed；不取代真人登入或 DNS/TLS 證據。                                 |

---

## 8. 驗證矩陣（`AI_COLLABORATION_GUIDE.md` §0.7）

### 8.1 本卡驗證矩陣（`SR-LIVE-ENTRY-001-DEV-3`，含第 1 輪退修 F1–F4 與第 2 輪退修 G1–G3）

| 驗收項 / Finding                                                   | 原始碼依據與修改位置                                                                                                                                                    | 舊版重現 → 修正版結果                                                                                                                                                                                                                                                                                                                                                            | 命令、退出碼與執行版本                                                                                                                                                                                      | 未驗項與具體限制                                                               |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 企業 10 步規則取代舊 6 步                                          | `entry-receipt-reconciliation.ts` (`PORTAL_EXPECTATIONS`), `entry-receipt-reconciliation.test.ts`                                                                       | 修改前舊規則：拒絕合併版 10 步（缺 `2b,2d2,2e` 與 `2c,2d`）且誤判舊 6 步為 `passed` → 修改後：通過合成合併版 10 步，拒絕舊 6 步、缺 `2c` 與未合併 run `51703659526`（exit `1`）                                                                                                                                                                                                  | `timeout 120 pnpm exec vitest run tests/unit/system-remediation/sr-live-entry-001/` ＋ CLI 實跑 run `51703659526`／`51640145495`（皆 exit `1`）                                                             | 需由 Supervisor 以合併版 `297b68ab` 重跑 `shared-dev-password-journey.yml`     |
| 移除靜態密鑰改短效 WIF 工作階段                                    | `entry-session.ts`, `entry-acceptance-runner.ts`, `.github/workflows/live-entry-map-acceptance.yml`（`jobs.entry-acceptance`）                                          | 已移除所有舊靜態密鑰引用；改為程序內換發短效 `tenant_admin` 工作階段，含並發重疊保護、禁止 `live-map-observer`、成功／失敗／逾時／取消撤銷、撤銷未確認非零結束、假秘密值洩漏負向測試                                                                                                                                                                                             | 全庫搜尋舊靜態密鑰名稱（0 命中，exit `1`）＋ `jobs.map-acceptance` 與 `origin/dev` 逐字相同                                                                                                                 | 尚未設定 `DRTS_LIVE_ENTRY_*` vars，未送出線上執行；真人 Google/IAP 登入仍缺件  |
| 公開網域唯讀讀回（`2026-12-25T07:16:51Z`）                         | 本文件 §5.2                                                                                                                                                             | 與 `2026-12-24T20:47:52Z` 分開列示；確認共享 dev API 為 `1e57a548...`、`agency.smarttransport.tw` 仍無 DNS/TLS、8 個控制台／入口域仍指向 prod、`api.smarttransport.tw` 變數歸屬仍待釐清                                                                                                                                                                                          | `dig`／Python `ssl`／`curl -sSI`（exit `0`）                                                                                                                                                                | 四項 `required_acceptance` 皆仍未完成                                          |
| 第 1 輪退修 F1：`auth/token` 2xx 但版本標頭不符／缺少未撤銷        | `entry-session.ts` (`apiRequest`, `mintEntryTenantAdminSession`), `entry-session.test.ts`, `entry-acceptance-runner.test.ts`                                            | `271b86f1e404`：先檢查 `x-drts-candidate-sha` 再讀 body，`issued=1, logout=0` → 修正後：先取出權杖、遮罩並登記撤銷再檢查標頭（標頭檢查未放寬）；單元與正式 CLI 子程序測試皆 `issued=1, logout=1, evidence=failed, exit=1`                                                                                                                                                        | `timeout 120 pnpm exec vitest run tests/unit/system-remediation/sr-live-entry-001/`（exit `0`，3 files / 148 passed，0 skipped）                                                                            | 線上部署實際回應待 `SR-LIVE-ENTRY-001` 執行                                    |
| 第 1 輪退修 F2：取消或作業逾時（`SIGINT`/`SIGTERM`）未撤銷         | `entry-session.ts` (`EntrySessionCancelledError`, `withEntryRoleSession`), `entry-acceptance-runner.ts` (`realInvokeVerifier`, `main`), `live-entry-map-acceptance.yml` | `271b86f1e404`：`hang-kill` 送 `SIGTERM` 得 exit `143, logout=0`、無證據檔 → 修正後：攔截 `SIGINT`/`SIGTERM` 並於工作流用 `exec` 啟動 `tsx`；子程序送 `SIGTERM`（經 `bash exec`）與 `SIGINT` 皆 `issued=1, logout=1, evidence=failed, exit=1`                                                                                                                                    | 同上（含 `SIGTERM via bash exec` 與 `SIGINT direct` 子程序回歸；YAML 解析與 `jobs.map-acceptance` 比對 exit `0`）                                                                                           | `SIGKILL`／主機消失無法程序內撤銷，權杖有效期上限 8 小時                       |
| 第 1 輪退修 F3：11 個存活變異補測                                  | `entry-session.test.ts`, `entry-acceptance-runner.test.ts`                                                                                                              | `271b86f1e404`：40 變異 11 存活（4 處 SHA 檢查、`auth/session` `active`/`actor_id`/`tenant_id`/`roles`、僅 replay 重試、`main()` 退出碼、`runEntryAcceptance` 內 `assertEvidenceHasNoSecrets`） → 修正後：逐項補獨立會失敗案例，退出碼以正式 CLI 子程序驗證                                                                                                                      | 同上（`entry-session.test.ts` 44 passed、`entry-acceptance-runner.test.ts` 50 passed、`entry-receipt-reconciliation.test.ts` 54 passed，合計 148 passed / 0 skipped）                                       | 無                                                                             |
| 第 1 輪退修 F4：文件與工具實際輸出一致及歷史標示                   | 本文件第 7 行、§4、§8.1／§8.2                                                                                                                                           | `271b86f1e404`：第 7 行仍寫「首度建立」、§4 `live_candidate_sha` 誤寫 `missing`、§8 未區分 DEV-2 歷史列 → 修正後：標明 PR `#4561` (`b44718eb6`)、`live_candidate_sha` 改對齊工具輸出 `candidate_evidence (partial)`、§8 拆出 DEV-2 歷史區塊                                                                                                                                      | CLI 實跑 run `51640145495`／`51703659526` 皆 exit `1`、`receiptCheckStatus: failed`、`legitimate_role_accounts: missing`、`live_candidate_sha: candidate_evidence (partial: true)`                          | 仍不代表正式入口驗收完成                                                       |
| 建議項（證據撤銷紀錄、verifier 環境剝離、單次請求逾時分類）        | `entry-acceptance-runner.ts` (`buildVerifierEnv`, `runEntryAcceptance`), `entry-session.ts` (`isAbortTimeoutError`, `safeErrorClass`)                                   | 已補：`issued=true` 與 `revocation_confirmed`（`true` 或 `false`，不含權杖）紀錄；runner 啟動 verifier 子程序時剔除 `GH_TOKEN`/`GITHUB_TOKEN`/WIF env；`TimeoutError` 分類為 `EntrySessionTimeoutError`／`TimeoutError`                                                                                                                                                          | 同上 Vitest（exit `0`，148 passed，含 `verifier-env` 子程序斷言與 `TimeoutError` 分類測試）                                                                                                                 | 無                                                                             |
| 第 2 輪退修 G1：`exactOptionalPropertyTypes` 型別錯誤修復          | `entry-session.ts` (lines 499, 508, 716), `entry-acceptance-runner.ts` (line 527)                                                                                       | `17b8d1046bb1`：以根 `tsconfig.json`（`exactOptionalPropertyTypes=true`）編譯報 `entry-session.ts:632 TS2379` 與 `:776 TS2379`（2 errors） → 修正後：宣告 `abortSignal?: AbortSignal \| undefined`，6 檔 0 errors                                                                                                                                                                | 根 `tsconfig.json` 選項檢查（`exactOptionalPropertyTypes = true`, 6 files, `0 errors`, exit `0`）＋審查工具 `types.mjs`（commit 後複驗，0 errors）                                                          | 完整 `pnpm typecheck:root` 本機受記憶體／逾時限制，待託管 CI 執行              |
| 第 2 輪退修 G2：取消測試斷言與 `auth/token` 中止撤銷及非阻擋建議項 | `entry-acceptance-runner.ts`, `entry-acceptance-runner.test.ts`, `entry-session.test.ts`                                                                                | `17b8d1046bb1`：拿掉 runner `abortSignal` 接線或令 `auth/token` 可中止時測試仍全過；登出期間訊號到時證據仍寫 `passed` → 修正後：兩項訊號子程序案例斷言 `evidence.errors` 含 `interrupted by termination signal` 且不含 `timed out`，新增 `auth/token` 進行中收到中止訊號仍登記並撤銷單元案例、登出期間收到訊號寫出 `failed` 證據單元案例與 `GITHUB_ACTIONS=false` 子程序拒絕案例 | `timeout 120 pnpm exec vitest run tests/unit/system-remediation/sr-live-entry-001/`（exit `0`，3 files / 148 passed，0 skipped）＋ `sr-live-map-001`（exit `0`，279 passed / 6 skipped）                    | 無                                                                             |
| 第 2 輪退修 G3 與文件精準度                                        | 本文件 §7.1、§8.1，`live-entry-map-acceptance-runner.md`                                                                                                                | `17b8d1046bb1`：§8.1 第 328 列未跳脫直線符號切成六欄錯位且缺型別檢查列；文件主語誤寫 verifier 自行剔除 env → 修正後：修復為五欄並補齊型別檢查與 G1–G3 紀錄，更正為 runner 啟動子程序時剔除 env 並註明登出期間訊號寫出 `failed` 證據                                                                                                                                              | 表格欄數檢查（exit `0`）、`prettier --check`（exit `0`）、`git diff --check`（exit `0`）、`check_canonical_consistency.py`（exit `0`，0 findings）                                                          | 無                                                                             |
| 型別檢查、Lint、格式與一致性檢查                                   | 本卡修改之 `.ts` 與 `.md` 檔                                                                                                                                            | 全部通過                                                                                                                                                                                                                                                                                                                                                                         | 根 `tsconfig.json` 選項（6 檔 `0 errors`）、`eslint --max-warnings=0`（exit `0`）、`prettier --check`（exit `0`）、`git diff --check`（exit `0`）、`check_canonical_consistency.py`（exit `0`，0 findings） | 完整 `pnpm typecheck:root` 本機記憶體／逾時受限，完整託管 CI 於 handoff 後執行 |

### 8.2 歷史驗證紀錄（`SR-LIVE-ENTRY-001-DEV-2`，PR `#4561` / `b44718eb6`，已被 DEV-3 取代）

> **注意**：下表全數為 `SR-LIVE-ENTRY-001-DEV-2`（舊 6 步規則、未改工作流程時期）的**歷史結果**，不代表 `SR-LIVE-ENTRY-001-DEV-3` 現況。例如 run `51640145495` 在 DEV-3 新版 10 步規則下實跑已改判 `failed`（exit `1`），且 DEV-3 已修改 `.github/workflows/live-entry-map-acceptance.yml` 之 `jobs.entry-acceptance`。

| 驗收項（歷史 DEV-2）                                   | 原始碼依據與修改位置                                                                                                                                                  | 舊版重現 → 修正版結果（DEV-2 歷史）                                                                                                                                      | 命令、退出碼與執行版本（DEV-2 歷史）                                                                                                                                                                                                                                                                        | 未驗項與具體限制                                                    |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| schema／`evidenceClass`／`phase`／`outcome` 嚴格過濾   | `tests/e2e/system-remediation/sr-live-entry-001/entry-receipt-reconciliation.ts` (`reconcileEntryReceipt`)                                                            | RED 階段：模組尚不存在，Vitest exit `1`（`Cannot find module`） → GREEN：拒絕所有非 `shared-dev-password-journey/v1`／`shared_dev_run`／`completed`／`passed`            | `pnpm exec vitest run tests/unit/system-remediation/sr-live-entry-001/`（exit `0`，2 files / 40 tests passed；既有 32 測全過）                                                                                                                                                                              | 僅本機單元測試；未重跑線上走訪                                      |
| API 與四入口 `observedSha` 及 `runtimeUnchanged=true`  | 同上 (`reconcileEntryReceipt`, `reconcilePortal`)                                                                                                                     | API/入口版本不符或 `runtimeUnchanged` 為 `false`/`null` 均回 `failed` 且 `live_candidate_sha` 標 `missing`                                                               | 同上                                                                                                                                                                                                                                                                                                        | 不涵蓋未入收據的 7 個 Web 入口                                      |
| 五類必要負向測試                                       | `tests/unit/system-remediation/sr-live-entry-001/entry-receipt-reconciliation.test.ts`                                                                                | `offline_test`、版本不符、缺登入步驟、入口未執行（`not_run` 或遺漏）、測試成員未停用皆各具獨立拒絕案例                                                                   | 同上                                                                                                                                                                                                                                                                                                        | 無                                                                  |
| run `51640145495` 真實收據實跑（DEV-2 舊 6 步）        | 主檢出 `.local/.../receipt.json`（SHA-256 `7d486e4e8aec2432de8059f02cdb090effa109bc19d0172c8b4ffaec5b4b4d23`）                                                        | DEV-2 舊 6 步實跑退出碼 `0`，`receiptCheckStatus: passed`（**DEV-3 改用 10 步規則後已改判 `failed`、exit `1`**）                                                         | `pnpm exec tsx .../entry-receipt-reconciliation.ts --receipt ... --expected-sha 1e57a548... --expected-receipt-sha256 7d486e4e... --json`（DEV-2 歷史 exit `0`）                                                                                                                                            | 原始收據與截圖不進版本庫；GitHub 成品 `2027-01-07` 到期             |
| 四項驗收鍵狀態與禁止輸出通過判定                       | `buildAcceptanceItems`、`AcceptanceEvidenceStatus` 型別（僅允許 `"candidate_evidence" \| "missing"`）                                                                 | `authorized_environment_change` 與 `public_dns_tls_readback` 標 `missing`；另兩項標 `candidate_evidence`（`partial: true`）                                              | 單元測試斷言序列化 JSON 不含任何正式核准或通過字樣（見 `entry-receipt-reconciliation.test.ts`）                                                                                                                                                                                                             | 原卡四項外部驗收仍未完成                                            |
| 未涵蓋入口／角色、模擬 TOTP 與共用邀請                 | `UNCOVERED_ENTRIES`、`UNCOVERED_ROLES`、`caveats`、本文件 §3.2 與 §6                                                                                                  | 已逐一列舉，並保留 2026-10-05 dev 免 2FA 裁定說明                                                                                                                        | 單元測試與內容核對                                                                                                                                                                                                                                                                                          | 待原卡補齊其餘入口與合法角色                                        |
| 靜態密鑰與 2026-10-05 裁定衝突（DEV-2 狀態）           | 本文件 §7                                                                                                                                                             | **DEV-2 歷史紀錄**：當時未改工作流程、僅列替代接法（**DEV-3 已移除靜態密鑰並修改 `jobs.entry-acceptance`**）                                                             | 內容與檔案範圍核對（`git status`，DEV-2 歷史）                                                                                                                                                                                                                                                              | 已被 DEV-3 取代                                                     |
| 無個資／密鑰洩漏與原始檔不進版控                       | `assertReportContainsNoLeaks`、`assertNoLeakedSecretsInEvidence`、email regex 掃描                                                                                    | 掃描本文件、工具與測試檔，無信箱／密碼／權杖／TOTP 密鑰／復原碼                                                                                                          | `tsx -e` 執行 `assertNoLeakedSecretsInEvidence` 與 email／secret／禁用字樣掃描（exit `0`：`emails: 0`、`hasSecretAssign: false`、`hasPassPhrase: false`）                                                                                                                                                   | 無                                                                  |
| 型別、Lint、格式與 diff 檢查（DEV-2）                  | 僅限 3 個 `write_scopes` 檔案                                                                                                                                         | scoped `tsc --noEmit`、ESLint（`--max-warnings=0`）、Prettier、`git diff --check` 全數 exit `0`；root `typecheck` 於 `sr-live-entry-001` **0 錯誤**                      | scoped `tsc --noEmit --strict --skipLibCheck --types node`（exit `0`）、`eslint --max-warnings=0`（exit `0`）、`prettier --check`（exit `0`）、`git diff --check`（exit `0`）；`NODE_OPTIONS=--max-old-space-size=4096 pnpm typecheck:root` exit `2`（僅 `write_scopes` 外 2 筆 worktree symlink `TS2345`） | clean checkout 完整 `typecheck:root` 與 hosted CI 於 handoff 後執行 |
| `Canonical consistency` CI 失敗修復（DEV-2）           | 本文件第 19 行引用 `docs/04-uat/portal-password-login-20261113/PWD-LOGIN-012.md`                                                                                      | 舊候選 `939685fd42e3` CI run `51666402599` job `159707835375` 失敗（`cited-paths`：分支尚未同步 PR `#4559` / `ab8fe92ef`） → 合併 `origin/dev` `ae76584cd` 後 0 findings | `python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD`（exit `0`，0 findings）                                                                                                                                                                                            | 歷史 DEV-2 結果                                                     |
| `cce73407f167` 退修 F1：正式角色表對齊與分類（DEV-2）  | `entry-receipt-reconciliation.ts` (`COVERED_ROLE_CODES`, `UNCOVERED_ROLES`, `buildAcceptanceItems`)、本文件 §6.2、回歸測試 `entry-receipt-reconciliation.test.ts`     | 修正為 18 個 `canonical_role_code` + 3 個 `console_display_role` + 4 個 `descriptive_identity_label`，並動態組裝 `missingGaps`                                           | `pnpm exec vitest run tests/unit/system-remediation/sr-live-entry-001/`（DEV-2 歷史 exit `0`，2 files / 75 tests passed）                                                                                                                                                                                   | 歷史 DEV-2 結果                                                     |
| `cce73407f167` 退修 F2：移除寫死 DNS 事實並驗證 origin | `entry-receipt-reconciliation.ts` (`isExpectedSharedDevOrigin`, `PORTAL_EXPECTATIONS`, `reconcilePortal`, `reconcileEntryReceipt`, `buildAcceptanceItems`)、本文件 §4 | 移除寫死 DNS 事實改指 §5；強制檢查 API 與四入口精確 `SHARED_DEV_SERVICES` HTTPS `*.a.run.app` origin                                                                     | 真實收據 CLI 實跑（DEV-2 歷史 exit `0`）＋ `api.origin` 竄改 probe ＋ Vitest 11 組負向案例                                                                                                                                                                                                                  | 歷史 DEV-2 結果                                                     |
| `cce73407f167` 退修 F3：關鍵檢查表格式負向回歸測試     | `tests/unit/system-remediation/sr-live-entry-001/entry-receipt-reconciliation.test.ts`                                                                                | 補齊表格式負向測試（每列斷言具體 reason/欄位）                                                                                                                           | `pnpm exec vitest run tests/unit/system-remediation/sr-live-entry-001/`（DEV-2 歷史 exit `0`，2 files / 75 tests passed）                                                                                                                                                                                   | 歷史 DEV-2 結果                                                     |

---

## 9. 接回原卡 `SR-LIVE-ENTRY-001`

本 PR 合併至 `dev` 後，需將以下資訊回報原卡 `SR-LIVE-ENTRY-001`（本卡不代簽、不更改原卡狀態）：

1. 本卡（`SR-LIVE-ENTRY-001-DEV-3`）合併至 `dev` 的完整 SHA 與獨立審查（`Claude2`）結果。
2. 更新後工具路徑：`tests/e2e/system-remediation/sr-live-entry-001/entry-receipt-reconciliation.ts`（合併版 10 步規則）、`tests/e2e/system-remediation/sr-live-entry-001/entry-session.ts` 與 `tests/e2e/system-remediation/sr-live-entry-001/entry-acceptance-runner.ts`（短效 WIF `tenant_admin` 工作階段，無靜態密鑰）。
3. 收據核對結果：run `51703659526`（SHA-256 `53d2c6a99fe193d40ff54f671cd8d1e0d18d0be4dccce4a3f8aa519abe2176fb`）與舊 run `51640145495`（SHA-256 `7d486e4e8aec2432de8059f02cdb090effa109bc19d0172c8b4ffaec5b4b4d23`）皆無法通過合併版 10 步規則；需由 Supervisor 以合併版 `297b68ab` 安排重跑 `shared-dev-password-journey.yml`。
4. §5.2 `2026-12-25T07:16:51Z` 公開網域唯讀讀回缺件、§7.2 `verify-iam-staging-live.mjs` 匿名請求私有網址缺口（含行號）、§7.3 尚缺 `DRTS_LIVE_ENTRY_*` 變數與非 `tenant_admin` 角色 WIF 授權。
5. Google OIDC／Cloud Run IAP 真人登入與四項 `required_acceptance` 仍由 `SR-LIVE-ENTRY-001` 依原生流程登錄。

---

## 10. `SR-LIVE-ENTRY-001-DEV-4`：以部署版 `a8a8440a` 重查入口（2026-12-25）

- 本卡：`SR-LIVE-ENTRY-001-DEV-4`（Owner：`Claude`，Reviewer：`Claude2`）。原卡與接回位置：`SR-LIVE-ENTRY-001`。本節不登錄四項驗收鍵。
- 受測部署版：`a8a8440a91ed3a017dd55e4f47660e9f7bf948ef`，部署 run [`51767835731`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51767835731)，`2026-12-25T13:35:32Z` 結束，21 個 job 全部成功。
- 工具版本：`992b9b922f93cc0e1ab828eace9ba6718fbff18e`，即開工時的 `origin/dev`，已含 `ef049e8182b46c172f37043cf32ae5a58046d4ba`。
- 原始收據與讀回：主檢出 `.local/sr-live-entry-001-dev-4/`，不進版本庫。

### 10.1 舊收據重讀（只當歷史對照）

兩份收據都綁 `1e57a548`。以工具版本的 `entry-receipt-reconciliation.ts` 核對，工具未修改。

| Run           | 收據 SHA-256                                                       | 退出碼 | 不符項目                                                             |
| ------------- | ------------------------------------------------------------------ | ------ | -------------------------------------------------------------------- |
| `51640145495` | `7d486e4e8aec2432de8059f02cdb090effa109bc19d0172c8b4ffaec5b4b4d23` | `1`    | 企業入口缺 `2b`、`2d2`、`2e`、`2f2`、`2g` 與 `2c`、`2d`、`2e2`、`2f` |
| `51690273324` | `71109e14a5377de000fb3c2202c3a56f3e445f6606c780a86b9490fbe64d9dbf` | `1`    | 同上                                                                 |

兩份的租戶、機關、車行入口、API、版本不變與成員清理都是 `passed`。

### 10.2 部署版與工具版本比對

- 走訪流程檔、`shared-dev-password-journey.ts`、`shared-dev-password-journey-live.ts`、驗證器模擬程式與部署防護程式，兩個版本的內容相同。
- 部署版含 `297b68ab90b81e3faf5a26b6ded36f7f28afef5a`，也有企業入口的 `app/account/security/totp/page.tsx`，所以企業入口可自行註冊驗證器。
- 兩版之間，登入、身分、租戶與企業、機關入口的程式及資料庫遷移都沒有差異。車行入口只差供給頁與譯文，平台管理只差供給審核頁與譯文，共用 API 用戶端只新增可選的 `fetch` 設定。走訪不依賴部署版缺少的行為。

### 10.3 四入口走訪

對現行部署版正式送出一次，結果通過，沒有重跑。

| 項目           | 結果                                                                                                                                                                                           |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run 與 job     | Run [`51846612545`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51846612545)，第 1 次執行，job `160289531465`，`success`。`20:54:19Z` 送出，`20:58:36Z` 開始，`21:03:34Z` 結束 |
| 成品           | ID `17872881058`，1,509,481 bytes，SHA-256 `f160ce86f1ef0bf3df49962f0c67e1130f81c484c080c8356ff5fb6abf4d7800`，`2027-01-08T21:03:29Z` 到期                                                     |
| 收據           | SHA-256 `4f4608952dd25afea5d10e349ca543b35d31d0f6c9538f49c86ed6bf625b3f6a`                                                                                                                     |
| 以工具版本核對 | 退出碼 `0`，`receiptCheckStatus: passed`，`formalAcceptance: not_decided_here`，沒有缺少的步驟                                                                                                 |
| 前後版本       | 六項服務的 SHA 與修訂都相同；`runtime-before.json` 與 `runtime-after.json` 的 SHA-256 都是 `1612b991ce309c80a9eef89540b0b331eed643fb8c81a7a8208fad37399980a4`                                  |
| 清理           | 租戶、機關、車行三個測試成員都是 `disabled`，驗證器都是 `removed`；管理工作階段已關閉                                                                                                          |
| 個資與憑證     | 流程的掃描結果是 `clean`；另掃公開日誌，沒有電子郵件或權杖                                                                                                                                     |

| 入口                       | 結果            | 修訂                                          | 走過的內容                                                                        |
| -------------------------- | --------------- | --------------------------------------------- | --------------------------------------------------------------------------------- |
| `tenant-console-web`       | `passed`，11 步 | `drts-dev-tenant-console-web-00258-lk6`       | 邀請、設密碼、註冊驗證器、登入、登出、重設密碼；缺第二因素與舊密碼都以 `401` 拒絕 |
| `enterprise-dispatch-web`  | `passed`，10 步 | `drts-dev-enterprise-dispatch-web-00258-pj7`  | 沿用租戶邀請與密碼；`2c` 在企業入口自行註冊驗證器；同樣驗過兩種 `401`             |
| `agency-portal-web`        | `passed`，12 步 | `drts-dev-agency-portal-web-00110-5xl`        | 同租戶，另含邀請頁                                                                |
| `fleet-partner-portal-web` | `passed`，11 步 | `drts-dev-fleet-partner-portal-web-00258-wd6` | 同租戶                                                                            |

另外兩項服務是 `drts-dev-api-00397-tv2` 與 `drts-dev-platform-admin-web-00258-zj7`。§3 要求的「以合併版重跑」由這次執行完成，舊收據缺少的企業入口步驟都已補上。

送出前三項查核（`20:54:14Z` 至 `20:54:18Z`）：

| 查核                   | 結果                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 部署流程               | 沒有執行中或排隊                                                                                                                                                                                 |
| 其他共享驗收或郵件驗收 | 沒有執行中或排隊。機場與 Travel 旅程 run `51843935205` 已在 `20:53:59Z` 結束；兩筆手動 `ci-integ` 的共享環境 job 都已結束或略過。`20:54:26Z` 再查一次，仍沒有重疊                                |
| 六項服務的部署版       | API、租戶、企業、機關、車行入口都以 `200` 讀回 `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef`。平台管理是私有服務，不匿名呼叫；走訪流程在建立任何資料前讀取 Cloud Run 服務設定，確認六項都是這個版本 |

### 10.4 公開網域（`2026-12-25T18:58:28Z`）

| 網域                       | DNS                          | 憑證有效期（GMT）        | HTTP 與 `x-drts-candidate-sha`   | 目前歸屬                                    |
| -------------------------- | ---------------------------- | ------------------------ | -------------------------------- | ------------------------------------------- |
| `ride.smarttransport.tw`   | CNAME `ghs.googlehosted.com` | 2026-12-18 至 2027-03-18 | `200`，`a8a8440a…`               | 共享 dev                                    |
| `api.smarttransport.tw`    | CNAME `ghs.googlehosted.com` | 2026-12-06 至 2027-03-06 | `/api/health` `200`，`a8a8440a…` | 共享 dev；變數名稱屬正式環境                |
| `partners`、`channel`      | A `8.233.119.14`             | 2026-10-18 至 2027-01-17 | `307`，`5a7a5a95…`               | 正式環境                                    |
| `dispatch`、`bank`         | 同上                         | 同上                     | `200`，`5a7a5a95…`               | 正式環境                                    |
| `tenant`                   | 同上                         | 同上                     | `307` 至 `/login`，`5a7a5a95…`   | 正式環境                                    |
| `refer`                    | 同上                         | 同上                     | `307`，`unconfigured`            | 正式環境                                    |
| `fleets`、`ops`            | 同上                         | 同上                     | `302` 至 Google 登入，無版本標頭 | 正式環境（依 IP、憑證與 `PROD_*` 變數判定） |
| `agency.smarttransport.tw` | 無紀錄                       | 無                       | 無法連線                         | 缺件                                        |

有憑證的網域都通過主機名稱驗證。正式環境的完整 SHA 是 `5a7a5a95c08d8e7f7f1a8710d97d093e6ede3570`。

**`api.smarttransport.tw` 的歸屬**：

- 目前由共享 dev 回應。網域 runbook §1 也把它對應到 `drts-dev-api`。
- `PROD_CONTROL_PLANE_API_ORIGIN` 與 `PROD_RUNTIME_API_ORIGIN` 仍指向這個網域，正式負載平衡器的憑證也仍包含它。使用這兩個變數的正式建置會連到共享 dev。
- `2026-12-04T07:25Z` 的讀回沒有網域對應（`NOT_FOUND`），現行憑證自 `2026-12-06T13:27:05Z` 生效，12 月 9 日已由共享 dev 回應。切換發生在 12 月 4 日至 9 日之間。
- `domain-mappings-dev.yml` 在這段期間沒有執行紀錄，任務板、任務封存與 12 月 3 日至 9 日的活動紀錄也查不到授權。**授權來源列為缺件。**

### 10.5 入口開放設定、IAP 與授權來源

來源有三個：

- **唯讀讀回**：`ci-integ` run [`51846716282`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51846716282) 的 `readonly-dev-metadata`（job `160289851570`，`success`），`2026-12-25T21:18:30Z`。成品 ID `17872464785`，`snapshot.json` 的 SHA-256 是 `1e0017b469411a1177def639c5b876cdea6a0495e11ce58d3e95317e1810eadb`。讀取期間沒有變更，也沒有呼叫產品網址。
- **變數比對**：以 `21:19:57Z` 的 GitHub 變數執行 `read-dev-cloud-metadata.py --compare-exposure`，退出碼 `0`，13 項服務的實際設定都與變數或流程檔預設值相符。
- **部署紀錄與匿名讀取**：部署 run `51767835731` 的 `Deploy services`（job `160063809386`），以及 `2026-12-25T19:01:47Z` 對公開服務的讀取。

| 服務                                                                  | 設定               | 本版證據                               | 授權來源                                                                                                              |
| --------------------------------------------------------------------- | ------------------ | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `platform-admin-web`、`ops-console-web`、`channel-partner-portal-web` | 私有               | 讀回與部署步驟都確認沒有 `allUsers`    | 使用者 2026-10-05 同意，見 `CI-DEPLOY-DEV-PRIVATE-CONSOLES-20261005`（`ai-task-archive.jsonl`）                       |
| `partner-booking-web`                                                 | 私有（預設）       | 同上                                   | 流程檔預設值                                                                                                          |
| `bank-console-web`                                                    | 私有（預設）       | 變數未設定；讀回確認沒有 `allUsers`    | 流程檔預設值                                                                                                          |
| `tenant-console-web`、`enterprise-dispatch-web`                       | 公開，產品強制登入 | 讀回有 `allUsers`；匿名 `/login` `200` | 使用者 2026-11-14 決定，見 PR `#3239`                                                                                 |
| `fleet-partner-portal-web`                                            | 公開，產品強制登入 | 讀回有 `allUsers`；匿名 `/login` `200` | 同上；取代 2026-10-05 的私有設定                                                                                      |
| `passenger-app-web`                                                   | 公開               | 讀回有 `allUsers`；匿名 `/login` `200` | 使用者 2026-10-18 要求，見 `docs/03-runbooks/passenger-bureau-browser-entry-20261018.md`                              |
| `agency-portal-web`                                                   | 公開               | 讀回有 `allUsers`；匿名 `/login` `200` | 設計 `docs/02-architecture/bureau-agency-readonly-20261024.md` §3 為公開且不經 IAP；2026-10-25 開啟變數的指示**缺件** |
| `drts-dev-api`、`referral-embed-web`                                  | 公開               | 讀回有 `allUsers`；匿名 `200`、`307`   | `CI-DEPLOY-DEV-PRIVATE-CONSOLES-20261005` 驗收第三項：維持現狀                                                        |

- **IAP**：13 項服務都未啟用 IAP。`DEV_IAP_CLIENT_ID` 仍未設定，部署流程也沒有啟用 IAP 的步驟。
- **IAM**：公開的 7 項都只有 `allUsers` 的 `roles/run.invoker`，其餘 6 項（含 `voice-media-worker`）沒有服務層級的綁定。讀回不含個人帳號；專案層級的授權不在讀取範圍。
- **Google 登入**：本版 API 已啟用 OIDC，使用 Google 端點，模擬模式關閉。這只證明設定存在，不代表真人登入通過。
- **網域對應**：沒有直接讀回。hosted 流程沒有唯讀的網域對應讀取，`domain-mappings-dev.yml` 會改設定，所以沒有使用；本機 `gcloud` 需要帳號本人重新驗證，也沒有改用其他憑證。目前以 10.4 的版本標頭佐證 `ride` 與 `api` 由共享 dev 回應。
- **匿名請求紀錄**：本次核對版本時，對私有的 `platform-admin-web` 送出過一次匿名請求，得到 `403`。原卡 2026-10-05 的規則要求驗收程式不得匿名呼叫私有網址，之後沒有再送。

### 10.6 短效登入流程的前置缺件

以目前的變數執行 `entry-session.ts --preflight`，在輸入檢查階段停止，退出碼 `1`，沒有換發工作階段。

| 項目                                                                                                                                                                                                                                                              | 現況                                                                                         |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `DEV_WIF_PROVIDER`、`DEV_WIF_SERVICE_ACCOUNT`、`DEV_GCP_PROJECT_ID`                                                                                                                                                                                               | 已具備                                                                                       |
| 測試租戶與 `tenant_admin` 身分編號                                                                                                                                                                                                                                | 已具備，沿用 `DRTS_LIVE_MAIL_*`                                                              |
| `DEV_WORKLOAD_IDENTITY_CI_TENANT_ACTOR_ENABLED`                                                                                                                                                                                                                   | 已具備，`true`                                                                               |
| `DRTS_LIVE_ENTRY_` 開頭的 `ALLOWED_TARGETS`、`API_ORIGIN`、`TENANT_ORIGIN`、`PLATFORM_ORIGIN`、`OPS_ORIGIN`、`AUTHORIZED_ROLES`、`AUTHORIZED_ROLE`、`POSITIVE_ROUTE`、`POSITIVE_EXPECTED_STATUS`、`NEGATIVE_ROUTE`、`NEGATIVE_EXPECTED_STATUS`、`FORBIDDEN_ROUTE` | 12 項都缺                                                                                    |
| 含本流程的部署版                                                                                                                                                                                                                                                  | 缺。流程以 `candidate_sha` 同時取出程式並比對部署版本，而 `a8a8440a` 沒有 `entry-session.ts` |
| `tenant_admin` 以外的角色                                                                                                                                                                                                                                         | 缺授權                                                                                       |

需要新增變數，因此本卡沒有執行。

### 10.7 四個驗收鍵現況

| 驗收鍵                          | 已證實                                                                                                                | 仍缺                                                                           |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `authorized_environment_change` | 10.5 所列有來源的開放設定                                                                                             | `api` 網域切換與機關入口開啟的授權；IAP 啟用與具名人員；OAuth 回呼網址變更紀錄 |
| `public_dns_tls_readback`       | `ride` 與 `api` 由共享 dev 回應，憑證有效                                                                             | 四個走訪入口、平台管理與營運都沒有共享 dev 的公開網域；`agency` 沒有 DNS       |
| `legitimate_role_accounts`      | 三個測試帳號在四個入口走完密碼與驗證器流程：`tenant_viewer`（租戶、企業共用）、`agency_exporter`、`fleet_partner_ops` | 真人 Google 登入、IAP 員工登入、實體驗證器、§6.2 其餘角色與未授權帳號          |
| `live_candidate_sha`            | 13 項部署服務都綁 `a8a8440a`；走訪的六項服務前後版本與修訂一致                                                        | 走訪以外入口的實際登入；公開網域只有 `ride` 與 `api`                           |

- 走訪使用程式模擬的驗證器，不是實體手機。
- 真人 Google 登入**未驗**，IAP 員工登入**未驗**。

### 10.8 本卡驗收對照

| 驗收項                         | 結果                                                                                                 | 證據     |
| ------------------------------ | ---------------------------------------------------------------------------------------------------- | -------- |
| 基準 SHA                       | `992b9b922f93cc0e1ab828eace9ba6718fbff18e`，`git merge-base --is-ancestor ef049e81… HEAD` 退出碼 `0` | 本節開頭 |
| 舊收據重讀                     | 兩份都是退出碼 `1`，工具未修改                                                                       | 10.1     |
| 送出前三項查核                 | 三項都通過，附 UTC 時間                                                                              | 10.3     |
| 走訪一次、版本一致、清理       | 送出一次並通過；前後一致；三個成員已停用、驗證器已移除                                               | 10.3     |
| 新收據核對                     | 退出碼 `0`，編號與雜湊已列出                                                                         | 10.3     |
| 公開網域重查                   | 11 個網域已重查並標示歸屬                                                                            | 10.4     |
| 開放設定、IAP、網域對應        | 13 項設定與 IAP 已讀回；授權缺件已標示；網域對應未直接讀回，以公開網域佐證                           | 10.5     |
| 短效登入流程                   | 缺 12 個變數、合用的部署版與其他角色授權，未執行                                                     | 10.6     |
| 四鍵現況                       | 已並列；未登錄驗收鍵                                                                                 | 10.7     |
| 真人 Google 登入、IAP 員工登入 | **未驗**，需要帳號本人的身分                                                                         | 10.7     |

本卡只改這份文件，沒有部署，也沒有修改 GitHub 變數、IAM、OAuth 或 DNS。

### 10.9 接回

合併後把合併 SHA、10.3 的 run 與收據雜湊、10.7 的缺件回報原卡 `SR-LIVE-ENTRY-001`。10.4 的 `api` 網域歸屬與 10.5 的 Google 入口設定一併通知 `ENTRY-TENANT-GOOGLE-OIDC-20261005`。
