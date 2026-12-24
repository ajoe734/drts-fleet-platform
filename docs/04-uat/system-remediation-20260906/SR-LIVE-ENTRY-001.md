# SR-LIVE-ENTRY-001：共享 dev 登入走訪收據對帳與入口驗收缺件紀錄

- 本卡：`SR-LIVE-ENTRY-001-DEV-2`（Owner：`Gemini2`，Reviewer：`Claude2`）
- 原卡與接回位置：`SR-LIVE-ENTRY-001`（Owner：`Codex`，Reviewer：`Claude2`，狀態保留 `blocked`；Google 登入前置與四項 `required_acceptance` 仍由原卡依原生流程登錄，本卡不代簽）
- 開發基底 SHA（`origin/dev`）：初始 `4cb6f2b8d`（已確認包含 `94ad3e8252df42744517315fdb55ec095d66ee7e`），並已同步合併 `origin/dev` `ae76584cd`（包含 PR `#4559` / `ab8fe92ef`）
- `docs/04-uat/system-remediation-20260906/SR-LIVE-ENTRY-001.md` 建檔前不存在於 `dev`，本次為首度建立；原卡規則文件仍位於 [docs/03-runbooks/system-remediation-20260906/SR-LIVE-ENTRY-001.md](../../03-runbooks/system-remediation-20260906/SR-LIVE-ENTRY-001.md)
- **重要聲明**：本文件與核對工具 [entry-receipt-reconciliation.ts](../../../tests/e2e/system-remediation/sr-live-entry-001/entry-receipt-reconciliation.ts) **均不宣告** `SR-LIVE-ENTRY-001` 正式結案（`formalAcceptance: "not_decided_here"`），四項驗收鍵僅標示為「有候選證據（部分）」或「缺件」。

---

## 1. 證據來源與雜湊核對

| 來源                           | 識別／位置                                                                                                                                                                       | 雜湊／期限與核對結果                                                                                                                                   |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 共享 dev 四入口密碼走訪收據    | 主檢出 `.local/supervisor-interactive-20261225/journey-51640145495/shared-dev-password-journey-1e57a54869ea6a17f5418d46a9ce986a2087b65e-51640145495-1/receipt.json`              | 重算 SHA-256 為 `7d486e4e8aec2432de8059f02cdb090effa109bc19d0172c8b4ffaec5b4b4d23`，與派工單一致；原始收據與 30 張截圖不進版本庫                       |
| 同一份成品（GitHub Actions）   | Run [`51640145495`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51640145495)，Artifact ID `17789619349`                                                          | GitHub 保留 14 天，`2027-01-07T18:10:24Z` 到期                                                                                                         |
| 步驟表與截圖雜湊整理（不重做） | `PWD-LOGIN-012-DEV-4`，PR `#4559`（已合併 dev `ab8fe92ef`），候選 `ad0b3adf0630555068465be2fd8ee633334eb144`，檔案 `docs/04-uat/portal-password-login-20261113/PWD-LOGIN-012.md` | 引用其 39 步對照表、9 個無截圖步驟說明、30 張截圖雜湊及 `PWD-LOGIN-009`／`010`／`011` 合併版本 CI 狀態；本卡未修改該檔                                 |
| 受測部署版本與營運驗收         | `deploy-dev` run [`51560880604`](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51560880604)，`headSha` `1e57a54869ea6a17f5418d46a9ce986a2087b65e`                  | `2026-12-24T09:59:41Z` 至 `11:14:53Z`，整體 `success`；逐 job 實際結果與略過步驟見 §2                                                                  |
| 入口對帳工具                   | `tests/e2e/system-remediation/sr-live-entry-001/entry-receipt-reconciliation.ts`                                                                                                 | 直接沿用 `tests/e2e/agency-portal-business/shared-dev-password-journey.ts` 匯出的 `JourneyReceipt` 等型別，不另定格式                                  |
| `runtime-before.json`／`after` | 主檢出同目錄（不進版本庫）                                                                                                                                                       | 收據記錄 `runtimeUnchanged: true`；除四入口與 API 外，亦記錄 `drts-dev-platform-admin-web-00257-72r`（SHA `1e57a54869ea6a17f5418d46a9ce986a2087b65e`） |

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

## 3. 真實收據實跑結果（run `51640145495`）

執行指令（退出碼 `0`）：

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

### 3.1 逐入口結果

| 入口                       | realm     | 邀請模型            | 觀測 SHA                                   | 觀測 revision                                 | 核對已驗證登入步驟             | 遺漏步驟 | 結果     | 備註                                                                                      |
| -------------------------- | --------- | ------------------- | ------------------------------------------ | --------------------------------------------- | ------------------------------ | -------- | -------- | ----------------------------------------------------------------------------------------- |
| `tenant-console-web`       | `tenant`  | `direct_invitation` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-tenant-console-web-00257-26w`       | `1b`, `1d2`, `1e`, `1f2`, `1g` | 無       | `passed` | 角色 `tenant_viewer`；驗證碼來自程式模擬裝置                                              |
| `enterprise-dispatch-web`  | `tenant`  | `shared_invitation` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-enterprise-dispatch-web-00257-8vk`  | `2a`, `2b`, `2d2`, `2e`        | 無       | `passed` | 沿用 `tenant-console-web` 的邀請、設密碼與 TOTP 註冊（`hasSeparateInvitationUrl: false`） |
| `agency-portal-web`        | `agency`  | `direct_invitation` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-agency-portal-web-00109-qsn`        | `3b`, `3d2`, `3e`, `3f2`, `3g` | 無       | `passed` | 角色 `agency_exporter`；驗證碼來自程式模擬裝置                                            |
| `fleet-partner-portal-web` | `partner` | `direct_invitation` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `drts-dev-fleet-partner-portal-web-00257-99z` | `4b`, `4d2`, `4e`, `4f2`, `4g` | 無       | `passed` | 角色 `fleet_partner_ops`；驗證碼來自程式模擬裝置                                          |

> 完整 39 步狀態碼、9 個無截圖步驟原因與截圖雜湊請見 `PWD-LOGIN-012-DEV-4`（PR `#4559`，候選 `ad0b3adf0630555068465be2fd8ee633334eb144`）。

### 3.2 驗證碼來源、共用邀請與 2026-10-05 MFA 裁定

- **程式模擬裝置**：收據 `totpSource.kind = "programmatic"`、`physicalAuthenticator = false`、`label = "simulated_totp_authenticator_fixture (real_backend_rfc6238_verification)"`。後端確實執行 RFC 6238 驗證與防重放，但驗證碼並非來自實體手機驗證器。
- **企業入口共用邀請**：`enterprise-dispatch-web` 的 `invitationModel.kind = "shared_invitation"`、`sharedWithPortal = "tenant-console-web"`、`hasSeparateInvitationUrl = false`，沒有獨立 `/invite`、設密碼與 TOTP 註冊步驟；重設密碼信件亦導向租戶入口。
- **2026-10-05 原卡裁定（C003 dev 免 2FA）**：依 `SR-LIVE-ENTRY-001` 的 `integration_notes`，原卡擁有者已裁定 **dev 環境不強制兩步驟驗證（允許外部 Google 帳號登入租戶）**，因此 C003 的 MFA 證明在 dev 已獲免除，本文件如實註記，不偽造實體 MFA 紀錄。

---

## 4. 四項 `required_acceptance` 對照矩陣

> 以下狀態僅反映現有候選證據與缺件，**不代表任何一項已核准結案**。

| 驗收鍵                          | 工具輸出狀態           | 說明與現有候選證據                                                                                                                                                         | 仍缺證據（Gap）                                                                                                                                                                                                                         |
| ------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorized_environment_change` | **缺件**（`missing`）  | 密碼走訪收據不含 IAM、OAuth、Cloud Run IAP 或網域對應變更授權紀錄。                                                                                                        | 1. 共享 dev 自訂公開網域 mapping 與 DNS CNAME 切換授權紀錄。<br>2. Cloud Run IAP 啟用、具名 principals 與 `DEV_IAP_CLIENT_ID` 設定紀錄。<br>3. Google OAuth 用戶端 redirect URIs 變更紀錄。                                             |
| `public_dns_tls_readback`       | **缺件**（`missing`）  | 走訪收據僅覆蓋 `*.a.run.app`（不得取代公開網域）。唯讀 DNS/TLS 查核結果詳見 §5。                                                                                           | 1. 共享 dev 控制台／入口尚未配置自訂公開網域 DNS/TLS（`DEV_*_ORIGIN` 皆為 `run.app`）。<br>2. `agency.smarttransport.tw` 無 DNS 紀錄且 TLS 失敗。<br>3. 其他 8 個 `*.smarttransport.tw` 指向 prod SHA `5a7a5a95...`，非共享 dev。       |
| `legitimate_role_accounts`      | **有候選證據（部分）** | run `51640145495` 涵蓋三個密碼登入角色（`tenant_viewer` 共用於企業入口、`agency_exporter`、`fleet_partner_ops`）且結束後皆已停用與清除 TOTP。                              | 1. 驗證碼為程式模擬裝置（`physicalAuthenticator: false`）。<br>2. 企業入口沿用租戶邀請／設密碼／TOTP 註冊。<br>3. 缺真人 Google OIDC 與 IAP workforce 登入紀錄。<br>4. 缺 §6 所列其餘角色及未授權拒絕（negative）帳號。                 |
| `live_candidate_sha`            | **有候選證據（部分）** | run `51640145495` 中 API 與 4 入口 `observedSha` 均為 `1e57a54869ea6a17f5418d46a9ce986a2087b65e` 且 `runtimeUnchanged=true`；`deploy-dev` run `51560880604` 亦核對同 SHA。 | 1. 收據未覆蓋 `platform-admin-web`、`ops-console-web`、`bank-console-web`、`channel-partner-portal-web`、`partner-booking-web`、`referral-embed-web`、`passenger-app-web`。<br>2. 證據綁定 `*.a.run.app`，未涵蓋共享 dev 自訂公開網域。 |

---

## 5. `public_dns_tls_readback` 唯讀查詢紀錄

- **查詢時間（UTC）**：`2026-12-24T20:47:52Z`
- **GitHub repo variables 核對**：
  - `DEV_CONTROL_PLANE_API_ORIGIN`、`DEV_TENANT_CONSOLE_ORIGIN`、`DEV_ENTERPRISE_DISPATCH_ORIGIN`、`DEV_FLEET_PARTNER_PORTAL_ORIGIN`、`DEV_OPS_CONSOLE_ORIGIN`、`DEV_PLATFORM_ADMIN_ORIGIN`、`DEV_CHANNEL_PARTNER_PORTAL_ORIGIN` 全部指向 `https://*-r6ykdme3wa-uc.a.run.app`（**不列為公開網域通過證據**）。
  - `DEV_AGENCY_PORTAL_ORIGIN`、`DEV_AGENCY_PORTAL_HOST`、`DEV_PAX_BUREAU_ENTRY_HOST`、`DEV_IAP_CLIENT_ID` 均未設定；`DRTS_LIVE_ENTRY_*` 變數與 `DRTS_LIVE_ENTRY_ROLE_SESSION_TOKEN` secret 均未設定。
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

1. `platform_admin`
2. `platform_workforce (IAP)`
3. `ops_dispatcher`
4. `ops_workforce (IAP)`
5. `tenant_admin`
6. `tenant_ops`
7. `agency_admin`
8. `fleet_partner_admin`
9. `bank_finance`
10. `bank_ops_viewer`
11. `channel_partner`
12. `driver`
13. `passenger`
14. `unauthorized`（未授權負向測試帳號）

### 6.3 未涵蓋驗證路徑

- 真人 Google OIDC 登入（含外部 Google 帳號登入租戶與企業派車）
- Cloud Run IAP workforce 登入（`platform-admin-web`、`ops-console-web`）
- 企業入口獨立 `/account/security/totp` 註冊頁、以及機關入口頁首的一般登出按鈕（見 `PWD-LOGIN-012-DEV-4`）

---

## 7. `entry-acceptance` 靜態工作階段密鑰衝突與替代接法

### 7.1 與原卡 2026-10-05 裁定不符之處

- `.github/workflows/live-entry-map-acceptance.yml`（`jobs.entry-acceptance`，第 80 行）與 `tests/e2e/system-remediation/sr-live-entry-001/entry-acceptance-runner.ts` 目前仍讀取靜態 secret `DRTS_LIVE_ENTRY_ROLE_SESSION_TOKEN`（目前 repository secrets 亦尚未建立此項）。
- 這與 `SR-LIVE-ENTRY-001` 的 2026-10-05 裁定直接衝突：
  > "The runner must not call private tenant URLs anonymously or depend on a static session secret. A human-run browser login with captured security events is the expected evidence."
- **必須保留的護欄**：
  - **不可**借用 `drts-dev-live-map-observer`（它是 `SR-LIVE-MAP-001` 地圖驗收專用的觀察帳號）。
  - **不可**移除 `94ad3e8252df42744517315fdb55ec095d66ee7e` 加入的 `DRTS_LIVE_ENTRY_FORBIDDEN_ROUTE`（`403`）禁止路徑權限邊界檢查。
- 本卡依界線未修改工作流程或 `entry-acceptance-runner.ts`。

### 7.2 可行的替代接法

| 方案                                                         | 做法                                                                                                                                                                                                                  | 優點與限制                                                                                                     |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| A. 真人互動瀏覽器登入 + 單次安全事件擷取（推薦主路線）       | 依 2026-10-05 裁定，由具合法身分人員在瀏覽器執行 Google OIDC／IAP／密碼登入，擷取去識別安全事件與當次會話的 `2xx` 正向、`401`/`403` 未登入、`403` 禁止路徑邊界結果，結束即登出撤銷。                                  | 完全符合原卡裁定，零靜態密鑰，亦能證明 C001/C003 的真人登入語意；需要本人身分操作（`external_gate`）。         |
| B. 專用最小權限 `entry-acceptance` WIF + `session-bootstrap` | 僅供自動化 API 權限邊界回歸：建立獨立於 `live-map-observer` 的專用服務帳號與 WIF registry 條目，每次執行透過 `session-bootstrap` 換發短效工作階段，結束強制 `teardown`，並完整保留 `94ad3e82` 的 `403` 禁止路徑檢查。 | 移除靜態長效 secret，可自動化執行；**但單獨不足以**結案真人 Google OIDC／IAP 入口驗收，且需額外 IAM 授權變更。 |
| C. 離線收據核對閘門（本卡已交付）                            | 以 `entry-receipt-reconciliation.ts` 驗證走訪／登入收據的 schema、`evidenceClass`、`phase`、`outcome`、版本一致性、登入步驟與測試成員停用狀態，並輸出四項驗收鍵的候選證據或缺件。                                     | 零網路、零密鑰、可重複執行且 fail-closed；僅負責收據對帳，不取代真人登入或 DNS/TLS 證據。                      |

---

## 8. 驗證矩陣（`AI_COLLABORATION_GUIDE.md` §0.7）

| 驗收項                                                | 原始碼依據與修改位置                                                                                           | 舊版重現 → 修正版結果                                                                                                                                                    | 命令、退出碼與執行版本                                                                                                                                                                                                                                                                                                                                                              | 未驗項與具體限制                                                    |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| schema／`evidenceClass`／`phase`／`outcome` 嚴格過濾  | `tests/e2e/system-remediation/sr-live-entry-001/entry-receipt-reconciliation.ts` (`reconcileEntryReceipt`)     | RED 階段：模組尚不存在，Vitest exit `1`（`Cannot find module`） → GREEN：拒絕所有非 `shared-dev-password-journey/v1`／`shared_dev_run`／`completed`／`passed`            | `pnpm exec vitest run tests/unit/system-remediation/sr-live-entry-001/`（exit `0`，2 files / 40 tests passed；既有 32 測全過）                                                                                                                                                                                                                                                      | 僅本機單元測試；未重跑線上走訪                                      |
| API 與四入口 `observedSha` 及 `runtimeUnchanged=true` | 同上 (`reconcileEntryReceipt`, `reconcilePortal`)                                                              | API/入口版本不符或 `runtimeUnchanged` 為 `false`/`null` 均回 `failed` 且 `live_candidate_sha` 標 `missing`                                                               | 同上                                                                                                                                                                                                                                                                                                                                                                                | 不涵蓋未入收據的 7 個 Web 入口                                      |
| 五類必要負向測試                                      | `tests/unit/system-remediation/sr-live-entry-001/entry-receipt-reconciliation.test.ts`                         | `offline_test`、版本不符、缺登入步驟、入口未執行（`not_run` 或遺漏）、測試成員未停用皆各具獨立拒絕案例                                                                   | 同上                                                                                                                                                                                                                                                                                                                                                                                | 無                                                                  |
| run `51640145495` 真實收據實跑                        | 主檢出 `.local/.../receipt.json`（SHA-256 `7d486e4e8aec2432de8059f02cdb090effa109bc19d0172c8b4ffaec5b4b4d23`） | 實跑退出碼 `0`，`receiptCheckStatus: passed`，`formalAcceptance: not_decided_here`，四入口結果見 §3.1                                                                    | `pnpm exec tsx .../entry-receipt-reconciliation.ts --receipt ... --expected-sha 1e57a548... --expected-receipt-sha256 7d486e4e... --json`（exit `0`）                                                                                                                                                                                                                               | 原始收據與截圖不進版本庫；GitHub 成品 `2027-01-07` 到期             |
| 四項驗收鍵狀態與禁止輸出通過判定                      | `buildAcceptanceItems`、`AcceptanceEvidenceStatus` 型別（僅允許 `"candidate_evidence" \| "missing"`）          | `authorized_environment_change` 與 `public_dns_tls_readback` 標 `missing`；另兩項標 `candidate_evidence`（`partial: true`）                                              | 單元測試斷言序列化 JSON 不含任何正式核准或通過字樣（見 `entry-receipt-reconciliation.test.ts`）                                                                                                                                                                                                                                                                                     | 原卡四項外部驗收仍未完成                                            |
| 未涵蓋入口／角色、模擬 TOTP 與共用邀請                | `UNCOVERED_ENTRIES`、`UNCOVERED_ROLES`、`caveats`、本文件 §3.2 與 §6                                           | 已逐一列舉，並保留 2026-10-05 dev 免 2FA 裁定說明                                                                                                                        | 單元測試與內容核對                                                                                                                                                                                                                                                                                                                                                                  | 待原卡補齊其餘入口與合法角色                                        |
| 靜態密鑰與 2026-10-05 裁定衝突                        | 本文件 §7                                                                                                      | 未改工作流程、未借用 `live-map-observer`、保留 `94ad3e82` 禁止路徑檢查，已列替代接法                                                                                     | 內容與檔案範圍核對（`git status`）                                                                                                                                                                                                                                                                                                                                                  | 替換實作需另案授權 IAM／workflow                                    |
| 無個資／密鑰洩漏與原始檔不進版控                      | `assertReportContainsNoLeaks`、`assertNoLeakedSecretsInEvidence`、email regex 掃描                             | 掃描本文件、工具與測試檔，無信箱／密碼／權杖／TOTP 密鑰／復原碼                                                                                                          | `tsx -e` 執行 `assertNoLeakedSecretsInEvidence` 與 email／secret／禁用字樣掃描（exit `0`：`emails: 0`、`hasSecretAssign: false`、`hasPassPhrase: false`）                                                                                                                                                                                                                           | 無                                                                  |
| 型別、Lint、格式與 diff 檢查                          | 僅限 3 個 `write_scopes` 檔案                                                                                  | scoped `tsc --noEmit`、ESLint（`--max-warnings=0`）、Prettier、`git diff --check` 全數 exit `0`；root `typecheck` 於 `sr-live-entry-001` **0 錯誤**                      | scoped `tsc --noEmit --strict --skipLibCheck --types node`（exit `0`）、`eslint --max-warnings=0`（exit `0`）、`prettier --check`（exit `0`）、`git diff --check`（exit `0`）；`NODE_OPTIONS=--max-old-space-size=4096 pnpm typecheck:root` exit `2`（僅 `write_scopes` 外 `tests/unit/pax-web-auth-ui-20261009/{fixture.ts,transport.test.ts}` 之 2 筆 worktree symlink `TS2345`） | clean checkout 完整 `typecheck:root` 與 hosted CI 於 handoff 後執行 |
| `Canonical consistency` CI 失敗修復                   | 本文件第 17 行引用 `docs/04-uat/portal-password-login-20261113/PWD-LOGIN-012.md`                               | 舊候選 `939685fd42e3` CI run `51666402599` job `159707835375` 失敗（`cited-paths`：分支尚未同步 PR `#4559` / `ab8fe92ef`） → 合併 `origin/dev` `ae76584cd` 後 0 findings | `python3 tools/ci/git/check_canonical_consistency.py --ci --base origin/dev --head HEAD`（exit `0`，`l1-edit-authority`／`cited-paths`／`cited-decisions`／`task-claims` 全為 0 finding）                                                                                                                                                                                           | 新候選完整 hosted CI 於 handoff 後執行                              |

---

## 9. 接回原卡 `SR-LIVE-ENTRY-001`

本 PR 合併至 `dev` 後，需將以下資訊回報原卡 `SR-LIVE-ENTRY-001`（本卡不代簽、不更改原卡狀態）：

1. 本卡合併至 `dev` 的完整 SHA 與獨立審查（`Claude2`）結果。
2. 新工具路徑：`tests/e2e/system-remediation/sr-live-entry-001/entry-receipt-reconciliation.ts`（含 run `51640145495` 收據 SHA-256 `7d486e4e8aec2432de8059f02cdb090effa109bc19d0172c8b4ffaec5b4b4d23` 對帳結果）。
3. §4 四項驗收鍵缺件清單、§5 公開網域唯讀查核結果（特別是 `api.smarttransport.tw` 變數歸屬 `PROD_*` 卻導向共享 dev 之現象、`agency.smarttransport.tw` 缺失、其餘 8 域指向 prod）、§6 未涵蓋入口／角色，以及 §7 `entry-acceptance` 靜態工作階段密鑰替代接法。
4. Google 登入前置與四項 `required_acceptance` 仍由 `SR-LIVE-ENTRY-001` 依原生流程登錄。
