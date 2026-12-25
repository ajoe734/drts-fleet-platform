# ENTRY-TENANT-GOOGLE-OIDC-20261005 共享 dev 租戶與企業派車 Google 登入入口唯讀核對首次收據

## 1. 任務定位與接回原卡

- **本卡**：`ENTRY-TENANT-GOOGLE-OIDC-20261005-DEV`（Owner：`Gemini2`，Reviewer：`Claude`）
- **原卡與接回位置**：`ENTRY-TENANT-GOOGLE-OIDC-20261005`（Owner：`Codex`，Reviewer：`Claude2`，`status: acceptance`，`external_gate: true`）
- **證據類別**：`shared_dev_readonly_probe`（僅發送 HTTP `GET` 且 `redirect: "manual"`；未使用任何 Google 帳號、未寄邀請、未修改產品程式、未修改 `operations/verification/verify-iam-staging-live.mjs`、未修改 OAuth／IAM／DNS／部署設定）
- **邊界聲明**：本收據在同 SHA 獨立審查與 CI 通過並合併至 `dev` 後交回原卡 `ENTRY-TENANT-GOOGLE-OIDC-20261005`。**本收據不能代替原卡的三項真人登入驗收與未綁定帳號拒絕驗收。**

依據原始碼：`packages/tenant-auth/src/route-handlers.ts` 第 84–238 行（登入發起與回呼狀態驗證共用處理）、`packages/tenant-auth/src/constants.ts`（狀態 cookie 名稱 `drts_tenant_oidc_state`、工作階段 cookie 名稱 `drts_tenant_session`），以及 `apps/tenant-console-web/app/api/auth/[...auth]/route.ts`（失敗導向預設 `/login`）與 `apps/enterprise-dispatch-web/app/api/auth/[...auth]/route.ts`（失敗導向 `/auth-required`）。

---

## 2. 服務來源與換版視窗核對

1. **走訪來源檔**：GitHub Actions run `51690273324`（`Shared Dev Password Journey (PWD-LOGIN-012)`，`headSha: 8a1250578e90c1ae70cb9b246e1ea3de9084651d`，artifact `17811022906`）內之 `runtime-before.json`：
   `/home/lupin/workspace/drts-fleet-platform/.local/supervisor-interactive-20261225/journey-51690273324/shared-dev-password-journey-1e57a54869ea6a17f5418d46a9ce986a2087b65e-51690273324-1/runtime-before.json`
2. **現行 GitHub Repository Variables 核對**（`gh variable list`，`2026-12-25T00:28:52Z`）：
   - `DEV_GCP_PROJECT_ID`: `drts-dev-devcc-20260825`
   - `DEV_GCP_REGION`: `us-central1`
   - `DEV_TENANT_CONSOLE_ORIGIN`: `https://drts-dev-tenant-console-web-r6ykdme3wa-uc.a.run.app`（與 `runtime-before.json` 一致）
   - `DEV_ENTERPRISE_DISPATCH_ORIGIN`: `https://drts-dev-enterprise-dispatch-web-r6ykdme3wa-uc.a.run.app`（與 `runtime-before.json` 一致）
   - `DEV_OIDC_CLIENT_ID`: 已設定（本文件不揭露值）
3. **換版視窗核對**：預定換版時段為 `2026-12-25T03:00Z`。本次實跑區間為 `2026-12-25T00:29:18.673Z` 至 `2026-12-25T00:29:23.819Z`（距預定換版約 2.5 小時，已避開換版時段）。

---

## 3. 共享 dev 首次實跑去識別收據

- **工具路徑**：`operations/verification/verify-tenant-google-login-entry.mjs`
- **執行環境**：Node `v22.23.2`（本機 VM 直連共享 dev Cloud Run 公開入口與 `accounts.google.com`，未啟動任何本機服務／瀏覽器／Docker）
- **執行命令**：
  ```bash
  timeout 60 node operations/verification/verify-tenant-google-login-entry.mjs \
    --runtime-before /home/lupin/workspace/drts-fleet-platform/.local/supervisor-interactive-20261225/journey-51690273324/shared-dev-password-journey-1e57a54869ea6a17f5418d46a9ce986a2087b65e-51690273324-1/runtime-before.json \
    --json \
    --out .local/entry-tenant-google-oidc-20261005-dev/live-receipt.json
  ```
- **退出碼**：`0`（`ok: true`，`readOnly: true`）
- **本機留存收據**：`.local/entry-tenant-google-oidc-20261005-dev/live-receipt.json`
- **初次試跑修正說明**：`2026-12-25T00:28:55Z` 首跑時工具對 Google 回傳的真實 `/v3/signin/identifier` 頁面誤判為 `indeterminate (challenge_or_interstitial)`，原因是 Google 登入頁內嵌 JS 含有 `window.grecaptcha.enterprise` 字串，而原規則以寬鬆的 `/recaptcha/i` 比對。已將 `CHALLENGE_MARKER_REGEX` 收斂為真實阻擋頁特徵（`sorry/index`、`unusual traffic`、`our systems have detected`、`class="g-recaptcha"`），並補上兩項回歸測試，隨後於 `00:29:18Z` 重跑取得下方一致且完整通過之收據。

### 3.1 執行前後完整部署 SHA 一致性（`x-drts-candidate-sha`）

> 註：兩入口的 `/healthz` 目前回 404 且未帶 `x-drts-candidate-sha`；依 `next.config.ts` 的 `source: "/:path*"` 設定，工具以 `GET /` 取得執行前後之 `x-drts-candidate-sha`，並交叉核對 `GET /api/auth/tenant/login` 回應標頭。

| 入口邏輯鍵   | Origin                                                             | 執行前 `GET /` HTTP／SHA                           | 登入發起回應 SHA                           | 執行後 `GET /` HTTP／SHA                           | 40 碼完整 SHA 一致 |
| ------------ | ------------------------------------------------------------------ | -------------------------------------------------- | ------------------------------------------ | -------------------------------------------------- | ------------------ |
| `tenant`     | `https://drts-dev-tenant-console-web-r6ykdme3wa-uc.a.run.app`      | `307` / `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `307` / `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | 是                 |
| `enterprise` | `https://drts-dev-enterprise-dispatch-web-r6ykdme3wa-uc.a.run.app` | `200` / `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | `200` / `1e57a54869ea6a17f5418d46a9ce986a2087b65e` | 是                 |

- `deploymentSha.verifiedSha`: `1e57a54869ea6a17f5418d46a9ce986a2087b65e`
- `deploymentSha.consistent`: `true`
- `deploymentSha.invalidatedDueToShaDrift`: `false`

### 3.2 登入發起核對（`GET /api/auth/tenant/login?redirect_uri=/bookings`，不跟隨轉址）

| 檢查項目                             | `tenant`                                                                               | `enterprise`                                                                                |
| ------------------------------------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| HTTP 狀態                            | `307`                                                                                  | `307`                                                                                       |
| `Cache-Control`                      | `no-store`                                                                             | `no-store`                                                                                  |
| `Location` origin + path             | `https://accounts.google.com/o/oauth2/v2/auth`                                         | `https://accounts.google.com/o/oauth2/v2/auth`                                              |
| `response_type`                      | `code`                                                                                 | `code`                                                                                      |
| `scope`                              | `openid`, `profile`, `email`                                                           | `openid`, `profile`, `email`                                                                |
| `code_challenge_method`              | `S256`                                                                                 | `S256`                                                                                      |
| `code_challenge` / `nonce` / `state` | 皆存在（去識別，不記錄原值）                                                           | 皆存在（去識別，不記錄原值）                                                                |
| `client_id`                          | 存在（不記錄原值）                                                                     | 存在（不記錄原值）                                                                          |
| `redirect_uri`                       | `https://drts-dev-tenant-console-web-r6ykdme3wa-uc.a.run.app/api/auth/tenant/callback` | `https://drts-dev-enterprise-dispatch-web-r6ykdme3wa-uc.a.run.app/api/auth/tenant/callback` |
| 狀態 cookie `drts_tenant_oidc_state` | 存在，`HttpOnly=true`、`Secure=true`、`SameSite=lax`、`Path=/api/auth`（不記錄原值）   | 存在，`HttpOnly=true`、`Secure=true`、`SameSite=lax`、`Path=/api/auth`（不記錄原值）        |
| 是否發出工作階段 cookie              | 否（`false`）                                                                          | 否（`false`）                                                                               |
| 整體判定                             | `PASS`                                                                                 | `PASS`                                                                                      |

### 3.3 回呼負例核對（`GET /api/auth/tenant/callback`）

| 負例情境                          | `tenant` 結果                                                                     | `enterprise` 結果                                                                         |
| --------------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| 缺 `code`（無 cookie）            | HTTP `400`，未發出工作階段 cookie（`PASS`）                                       | HTTP `400`，未發出工作階段 cookie（`PASS`）                                               |
| 有 `code` 與 `state` 但缺 cookie  | HTTP `400`，未發出工作階段 cookie（`PASS`）                                       | HTTP `400`，未發出工作階段 cookie（`PASS`）                                               |
| 帶本次狀態 cookie 但 `state` 不符 | HTTP `307` → 同源 `/login?error=AUTH_STATE_MISMATCH`，無工作階段 cookie（`PASS`） | HTTP `307` → 同源 `/auth-required?error=AUTH_STATE_MISMATCH`，無工作階段 cookie（`PASS`） |

### 3.4 Google 授權端點未登入核對（僅於 `accounts.google.com` 內跟隨轉址）

| 入口邏輯鍵   | Hop 1                                                                  | Hop 2                                            | 判定（三態）       | 原因                         | 是否見 `redirect_uri_mismatch` / `invalid_client` |
| ------------ | ---------------------------------------------------------------------- | ------------------------------------------------ | ------------------ | ---------------------------- | ------------------------------------------------- |
| `tenant`     | `302` `accounts.google.com/o/oauth2/v2/auth` → `/v3/signin/identifier` | `200` `accounts.google.com/v3/signin/identifier` | 接受（`accepted`） | `google_signin_page_reached` | 否（無拒絕訊號，已到達登入畫面）                  |
| `enterprise` | `302` `accounts.google.com/o/oauth2/v2/auth` → `/v3/signin/identifier` | `200` `accounts.google.com/v3/signin/identifier` | 接受（`accepted`） | `google_signin_page_reached` | 否（無拒絕訊號，已到達登入畫面）                  |

- 本次實跑 Google 端點對兩個共享 dev 回呼網址皆回傳 `accepted`（無 `redirect_uri_mismatch` 或 `invalid_client`，故無缺漏回呼網址需提報修改 OAuth 設定）。
- **去識別核對聲明**：工具內建 `assertNoSensitiveValuesLeaked` 檢查 `21` 項敏感原值（含實際回應的 `state`、`nonce`、`code_challenge`、`client_id`、狀態 cookie 值、合成測試 `code`/`state` 及 Google 轉址參數），確認輸出與本文皆**不含任何 `state`、`nonce`、`cookie`、`code` 或 `code_challenge` 原值**（`rawSecretsIncluded: false`）。

---

## 4. 仍待驗項目與真人操作清單

> **仍待驗（本人身分操作，不能由本收據代替）**：
>
> 1. 外部 Google 帳號經新邀請連結完成一次性綁定（含重放拒絕）。
> 2. 租戶後台以已綁定 Google 帳號完成 PKCE 登入。
> 3. 企業派車以同一已綁定 Google 帳號共用登入。
> 4. 未綁定之外部 Google 帳號在租戶後台與企業派車皆被拒絕且未發出工作階段 cookie。
>
> 說明：上述項目涉及本人 Google 帳號身分與實際收信授權；已完成之自動唯讀前置核對見第 3 節。

> **邀請有效期提醒**：依 `apps/api/src/modules/tenant-partner/tenant-partner.service.ts` 第 18197 行：
> `const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();`
> 租戶邀請有效期為 **24 小時**。先前（`2026-12-03` 前後記錄）寄出的測試邀請已超過有效期，**執行真人綁定前必須重新寄送邀請**。

### 真人操作順序與證據留存清單

| 步驟 | 操作內容                                                                                                                                                                                                                                          | 應留存之去識別證據（禁貼 token／cookie／code／email 原值）                                                                                            |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | **重寄租戶邀請**：以有權限的租戶管理員登入租戶後台 `/users`，對目標測試成員執行「重寄邀請」（對應 `POST /api/tenant/users/:userId/invitation/resend`）。確認新邀請信已寄達且有效期更新為 24 小時內。                                              | 執行時間（UTC）、目標部署完整 `x-drts-candidate-sha`、`deliveryStatus` 與新 `expiresAt`（不記錄收件者完整信箱或邀請連結原值）、操作截圖（遮蔽 PII）。 |
| 2    | **邀請綁定**：以目標外部 Google 帳號（須與邀請收件信箱相符且為 Google verified email）開啟新邀請信中的 `/invite?token=[REDACTED]`，點擊 Google 登入完成一次性綁定；再嘗試重開同一邀請連結確認被拒絕。                                             | 完成綁定後的目標頁面狀態與 UTC 時間、完整部署 SHA、是否成功寫入綁定並進入租戶後台、重放舊邀請連結遭拒的 HTTP 狀態／錯誤碼（遮蔽 token 與帳號）。      |
| 3    | **租戶後台 Google 登入**：登出或開無痕視窗前往 `https://drts-dev-tenant-console-web-r6ykdme3wa-uc.a.run.app/login`，點選 Google 登入並選擇已綁定帳號，確認經 `/api/auth/tenant/callback` 登入成功進入後台，檢查僅發 host-only session cookie。    | UTC 時間、完整部署 SHA、登入後頁面去識別截圖、cookie 名稱與屬性核對（`HttpOnly`、`Secure`，不記錄 cookie 值）、登出後再訪受保護頁回導向登入頁。       |
| 4    | **企業派車共用登入**：前往 `https://drts-dev-enterprise-dispatch-web-r6ykdme3wa-uc.a.run.app/`（`/auth-required` 或 `/login`），點選 Google 登入並選擇同一已綁定帳號，確認經企業派車自己的 `/api/auth/tenant/callback` 登入並可進入 `/bookings`。 | UTC 時間、完整部署 SHA、登入後 `/bookings` 去識別截圖、確認兩個入口各自持有獨立 host-only 工作階段 cookie 且權限一致、登出核對。                      |
| 5    | **未綁定帳號被拒**：另開無痕視窗，使用一個**未受邀且未綁定**的外部 Google 帳號分別從租戶後台與企業派車嘗試 Google 登入，確認兩個入口都拒絕建立工作階段、未發出 `drts_tenant_session` cookie，且畫面顯示拒絕訊息。                                 | 兩個入口各自之 UTC 時間、完整部署 SHA、回呼回應 HTTP 狀態與錯誤碼、瀏覽器 DevTools 確認無 `drts_tenant_session` cookie、去識別拒絕畫面截圖。          |

完成上述 5 步後，將去識別證據交回原卡 `ENTRY-TENANT-GOOGLE-OIDC-20261005`（Owner：`Codex`，Reviewer：`Claude2`）評估解除 `external_gate` 與正式結案。

---

## 5. 交接核對表（依 `AI_COLLABORATION_GUIDE.md` §0.7）

| Finding／驗收項                                                                      | 原始碼依據與修改位置                                                                    | 舊版重現 → 修正版結果                                                                                    | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                               | 未驗項與具體限制                                                                                                                                                              |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 租戶後台與企業派車各自核對導向 `accounts.google.com` 且使用 `S256`、`nonce`、`state` | `operations/verification/verify-tenant-google-login-entry.mjs:verifyLoginInitiation`    | 新增工具；共享 dev 實跑兩入口皆 `307` → `https://accounts.google.com/o/oauth2/v2/auth` 且全過            | `verify-tenant-google-login-entry.mjs` exit `0`（`1e57a54869ea6a17f5418d46a9ce986a2087b65e`）；`.local/entry-tenant-google-oidc-20261005-dev/live-receipt.json`                                                                                | 僅入口層核對，不含真實帳號授權                                                                                                                                                |
| 兩個入口的 `redirect_uri` 都等於自己的來源加上 `/api/auth/tenant/callback`           | `verifyLoginInitiation`（嚴格字串相等比對）                                             | 兩入口各自完全一致；單元測試覆蓋錯 origin 拒絕                                                           | 同上 live run exit `0`；`tests/unit/entry-tenant-google-login-entry.test.ts`                                                                                                                                                                   | 不修改 OAuth client 設定                                                                                                                                                      |
| 狀態 cookie 具 `HttpOnly` 與 `Secure` 且回應為 `no-store`                            | `verifyLoginInitiation`（檢查 `drts_tenant_oidc_state` 屬性與 `Cache-Control`）         | 兩入口皆具 `HttpOnly`、`Secure`、`SameSite=lax` 與 `Cache-Control: no-store`                             | 同上 live run exit `0`；單元測試覆蓋缺 `HttpOnly`／`Secure`／`no-store`                                                                                                                                                                        | 無                                                                                                                                                                            |
| 缺 `code`、缺 cookie、`state` 不符三種回呼都被拒絕且沒有發出工作階段 cookie          | `verifyCallbackNegatives`、`hasSessionCookie`                                           | 兩入口三種負例全數 `PASS`（400／400／307→`/login` 或 `/auth-required` + `AUTH_STATE_MISMATCH`）          | 同上 live run exit `0`；單元測試覆蓋 200／session cookie 外洩／錯導向路徑                                                                                                                                                                      | 不送有效授權碼，不執行 token exchange                                                                                                                                         |
| 入口回 `200` 或導向其他網域或缺 `S256` 時工具必須以非零結束並各有負向測試            | `verifyLoginInitiation`、`runCli`；`tests/unit/entry-tenant-google-login-entry.test.ts` | 3 項皆以真實子行程 `node` CLI 連本機 HTTP mock server 驗證退出碼為 `1`，並另測 lookalike host 與 `plain` | `pnpm exec vitest run tests/unit/entry-tenant-google-login-entry.test.ts`（9 pass，exit `0`）；`eslint --max-warnings=0`（exit `0`）；`prettier --check`（exit `0`）；scoped strict `tsc --noEmit`（exit `0`，符合 `tsconfig.base.json` 旗標） | 本機全量 `pnpm run typecheck:root` 因 monorepo 測試樹超過 VM 預設 2GB heap（exit `134`）或 300s 逾時（6GB heap，exit `124`），完整 `typecheck` 交由 handoff 後 hosted CI 驗證 |
| 收據綁定執行前後一致的完整部署 SHA 並列出 Google 端結果（接受／拒絕／無法判定）      | `readCandidateSha`、`classifyGoogleAuthResponse`、`verifyGoogleAuthorizationEndpoint`   | 首跑因 `window.grecaptcha` 誤判 `indeterminate` → 收斂規則後實跑兩入口皆 `accepted` 且 SHA 一致          | live run exit `0`；`verifiedSha=1e57a54869ea6a17f5418d46a9ce986a2087b65e`（`consistent=true`）                                                                                                                                                 | 僅覆蓋實跑當下版本；2026-12-25T03:00Z 後換版需視需要重跑                                                                                                                      |
| 輸出與文件不含 `state`、`nonce`、`cookie` 或 `code` 原值                             | `assertNoSensitiveValuesLeaked`；本文件去識別審視                                       | 工具驗證 `21` 項敏感原值皆未出現在輸出或收據 JSON；測試以高熵 canary 驗證零外洩                          | `rawSecretsIncluded: false`；單元測試 `assertZeroCanaryLeak`                                                                                                                                                                                   | 無                                                                                                                                                                            |
| 文件明列真人登入與邀請綁定及未綁定帳號拒絕仍待驗                                     | 本文件第 1 節與第 4 節                                                                  | 明列 4 項待驗項目、24 小時邀請有效期與 5 步真人操作與留證清單                                            | 本文件 `docs/04-uat/evidence/entry-tenant-google-login-entry-shared-dev.md`                                                                                                                                                                    | 真人實測須待操作者執行後交回原卡                                                                                                                                              |
| 同 SHA 獨審與 CI 通過後合併 `dev`                                                    | 草稿 PR → handoff `Claude` 獨審與 hosted CI                                             | 本輪交付候選後交由 `Claude` 獨審與 GitHub bus 啟動完整 CI                                                | 待 commit / push / draft PR / handoff                                                                                                                                                                                                          | 獨審、CI 與 merge 均尚未完成，本文件不宣告結案                                                                                                                                |

---

## 6. 登入失敗改導回說明頁後的核對方式（ENTRY-TENANT-GOOGLE-OIDC-20261005-DEV-2）

本節只補充，不改寫第 1 至 5 節。原卡 `ENTRY-TENANT-GOOGLE-OIDC-20261005` 的三項真人登入驗收與未綁定帳號實測仍待驗。本卡未部署、未寄信、未使用 Google 帳號，也未在本機啟動服務、瀏覽器或 Docker。代碼與情境對照見 `docs/02-architecture/entry-tenant-google-oidc-20261005.md` 的「登入失敗改導回說明頁」。

### 6.1 工具適用版本

第 3.3 節記錄的「缺 `code` 與缺 cookie 回 `400`」是修正前的行為。更新後的 `verify-tenant-google-login-entry.mjs` 改要求三種回呼負例都以 `302`／`307` 導回該入口的失敗頁，網址只能有一個 `error` 參數，且沒有工作階段 cookie：

| 負例                              | 預期代碼              | 租戶後台 | 企業派車         |
| --------------------------------- | --------------------- | -------- | ---------------- |
| 缺 `code`                         | `AUTH_LOGIN_FAILED`   | `/login` | `/auth-required` |
| 有 `code` 與 `state` 但缺 cookie  | `AUTH_STATE_EXPIRED`  | `/login` | `/auth-required` |
| 帶本次狀態 cookie 但 `state` 不符 | `AUTH_STATE_MISMATCH` | `/login` | `/auth-required` |

**新工具只適用於含本修正的部署版。** 對較早的部署版執行會以退出碼 `1` 結束，那是工具正確指出該版本仍回 JSON，不是新的故障。要核對較早的版本，請用該版本 SHA 裡的工具。

### 6.2 修改工具前的共享 dev 唯讀核對（基準版工具）

- 工具版本：`origin/dev` `61ecf581791d1c10a0a5f85ef59ebfdf4416f0dc`，檔案 sha256 `87318ebc1ef47f9bb947b285083938631c75db21596b1679afd1cfa7f5a2eac2`。
- 執行區間：`2026-12-25T14:39:41.426Z` 至 `2026-12-25T14:39:45.821Z`，Node `v22.23.2`，參數同第 3 節，退出碼 `0`。
- 部署版：兩個入口執行前後皆為 `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef`，未換版。最近一次部署 run `51767835731` 已於 `2026-12-25T13:35:32Z` 成功結束。
- 收據：`.local/entry-tenant-google-oidc-20261005-dev-2/baseline-live-receipt.json`，sha256 `a3afbbe81d573f79c6ad57b60aea6f6c938568e9a1416cdc8608db319ba8d1b2`。

| 入口         | 登入發起 | 缺 `code` | 缺 cookie | `state` 不符                                       | 工作階段 cookie | Google 端  |
| ------------ | -------- | --------- | --------- | -------------------------------------------------- | --------------- | ---------- |
| `tenant`     | `307`    | `400`     | `400`     | `307` → `/login?error=AUTH_STATE_MISMATCH`         | 無              | `accepted` |
| `enterprise` | `307`    | `400`     | `400`     | `307` → `/auth-required?error=AUTH_STATE_MISMATCH` | 無              | `accepted` |

兩個 `400` 就是本卡要消除的 JSON 畫面。含本修正的版本部署後，以新工具重跑的結果尚未取得。

### 6.3 更新後的真人操作步驟

第 4 節的步驟 1、3、4 不變。下列兩步改用含本修正的部署版執行，先以 `x-drts-candidate-sha` 確認版本。

| 步驟 | 改變之處                                                                                                                                                                                                                                                                                                                    | 應留存之去識別證據                                                                                                                |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 2    | 綁定成功後再次使用同一邀請連結時，Google 登入結束會回到租戶後台 `/login?error=AUTH_SESSION_EXCHANGE_DENIED`，畫面說明請管理員重新寄送邀請，不再是 JSON。                                                                                                                                                                    | UTC 時間、完整部署 SHA、畫面截圖（遮蔽權杖與帳號）、確認沒有新的 `drts_tenant_session` cookie。                                   |
| 5    | 未受邀且未綁定的帳號從租戶後台登入會回到 `/login?error=AUTH_SESSION_EXCHANGE_DENIED`，從企業派車登入會回到 `/auth-required?error=AUTH_SESSION_EXCHANGE_DENIED`。兩頁都顯示「無法完成 Google 登入…」的說明，且不說明帳號是否存在。可另在 Google 同意畫面按取消，確認回到同一頁並顯示已取消（`error=AUTH_LOGIN_CANCELLED`）。 | 兩個入口各自的 UTC 時間、完整部署 SHA、回呼回應的 `307` 與網址代碼、沒有 `drts_tenant_session` cookie、中文與英文各一張說明畫面。 |

### 6.4 接回

合併後把完整 SHA、新工具對共享 dev 的唯讀核對結果與上述步驟，回報原卡 `ENTRY-TENANT-GOOGLE-OIDC-20261005` 與 `SR-LIVE-ENTRY-001`。
