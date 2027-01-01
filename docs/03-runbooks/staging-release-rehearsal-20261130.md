# stg（staging）上線前彩排環境：定位、發佈流程與簽核

**更新日期：** 2026-11-30
**任務：** STAGING-RELEASE-RAIL-20261130
**執行依據：** `.github/workflows/deploy-staging.yml` 與 `operations/verification/production-release-rail/`
以執行中的 workflow 為準。本文件若與 workflow 不一致，以 workflow 為準，並修正本文件。

---

## 1. 定位（沿用既有決策，不是新決策）

stg 是**上線前的彩排環境**：它跟正式環境跑同一套部署流程、同一套嚴格設定，部署的版本是準備上正式環境的候選版本（`prod/v*` 標籤）。

| 決策                                                                                                                                   | 來源                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| stg 為嚴格模式：`NODE_ENV=production`、`DRTS_ENV=staging`；禁止示範身分、bootstrap header、mock OIDC；不得以非嚴格的 dev 充當 stg 證據 | `docs/02-architecture/iam-minimum-operational-closure-system-design-20260815.md`、`docs/03-runbooks/iam-minimum-operational-closure-execution-tasks-20260815.md` §1 |
| 正式上線前必須有 live staging 驗收與簽核                                                                                               | `docs/02-architecture/stage1-5-identity-access-account-security-hardening-plan-20260801.md` §19.5、§20                                                              |
| stg 只部署已核准的候選版本，且有人工核准點                                                                                             | `docs/ops/branch-strategy.md`、`infra/gcp/staging/README.md`                                                                                                        |
| 平台管理／營運後台以 Cloud IAP 把關                                                                                                    | `docs/02-architecture/entry-iap-workforce-20261005.md`                                                                                                              |
| 租戶、企業派車、機關、車行四個外部入口：Google 登入與帳號密碼（TOTP 兩步驟驗證）並存，dev 與正式環境都要                               | `docs/01-decisions/SD-DP-20261113-001-portal-password-login.md`                                                                                                     |
| 系統間呼叫使用 Google 工作負載身分註冊表，缺少時部署失敗                                                                               | `docs/02-architecture/internal-key-exceptions.md` §13                                                                                                               |

stg 與 dev 的差別：

|          | dev                                                                | stg                                                                        |
| -------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| 部署版本 | 每晚的 `publish/v*` 快照，自動部署                                 | 已升上 main 的 `prod/v*` 標籤，人工核准後部署                              |
| 設定     | 開發模式（`DRTS_ENV=development`），有示範資料、示範登入、測試按鈕 | 嚴格模式，跟正式環境相同的檢查；沒有示範功能                               |
| 部署流程 | `deploy-dev.yml`                                                   | 與正式環境共用的 release rail（`deploy-staging.yml`，`RAIL_TIER=staging`） |
| 資料     | 共用測試資料，會被驗收流程反覆寫入                                 | 獨立資料庫，只放 stg 驗收用的測試資料                                      |

## 2. 發佈流程（dev → stg → 正式環境）

```text
PR 合併到 dev（CI 四道檢查）
  │ 每日 03:00 UTC nightly-publish
  ▼
publish/vYYYY.MM.DD.N  ──自動──▶ deploy-dev（dev 部署 + 自動驗收）
  │ dev 部署綠燈 + 30 分鐘觀察，hourly-promote
  ▼
main + 標籤 prod/vYYYY.MM.DD.N（正式候選版本）
  │ 操作者發動 deploy-staging（tag = 這個 prod/v）
  │ GitHub staging 環境：ajoe734 按 Review deployments 核准
  ▼
stg 部署（release rail）：設定檢查 → 依標籤建置映像 → 資料庫遷移 → 部署 11 個服務 → 驗證
  │ 自動驗證通過後，依 §5 做人工驗收並在簽核 issue 打勾
  ▼
deploy-prod（同一個 prod/v 標籤；production 環境 ajoe734 核准）
```

規則：

1. **只有 `prod/v*` 標籤能部署到 stg。** `deploy-staging.yml` 只接受這種標籤，並把標籤解析成固定的 commit SHA；不接受分支名稱。
2. **staging 環境需要核准。** GitHub `staging` environment 設定了必要審核者（ajoe734），且只允許從 `dev`、`main` 上的 workflow 發動。
3. **正式環境只部署通過 stg 的標籤。** 要部署到正式環境的 `prod/v*`，必須先有同一標籤綠燈的 `deploy-staging` 執行紀錄，以及已簽核的 stg 驗收 issue（§5）。
4. **頻率。** 至少每個要上正式環境的版本都要先過 stg。沒有正式上線計畫時，建議每週把最新的 `prod/v*` 部署到 stg 一次，讓 stg 不落後太多，資料庫遷移也能提早試跑。

## 3. 部署 stg

```bash
# 最新的正式候選版本
git ls-remote --tags origin 'refs/tags/prod/v*' | awk '{print $2}' | sed 's#refs/tags/##' | sort -V | tail -1

# 部署（workflow 從 dev 上的版本執行；標籤決定部署的程式）
gh workflow run deploy-staging.yml --ref dev -f tag=prod/v2026.11.27.0
```

發動後，GitHub 會等 ajoe734 在執行頁面按 **Review deployments → staging → Approve**。核准後 rail 依序執行：

1. **resolve-tag**：確認標籤格式並解析成 40 碼 SHA。
2. **validate-config**：
   - 在不連雲端的情況下檢查所有 `STAGING_*` 設定；
   - 連到 stg 專案檢查必要的 Secret Manager 項目（含工作負載身分註冊表、密碼登入的 pepper／TOTP 金鑰需同時存在或同時不存在）；
   - 用 API 本身的啟動檢查程式驗證嚴格設定；
   - 把每個密鑰鎖定到具體的版本號。
   - 任一項不合格就停止，不會動到任何雲端資源。
3. **build-push**：依標籤的程式碼建置 11 個服務與遷移映像，推到 stg 專案的 Artifact Registry（`drts`）。
4. **migrate**：用同一個映像對 stg 資料庫執行遷移（Cloud Run job）。
5. **deploy**：用固定的映像 digest 與鎖定的密鑰版本部署 11 個服務。
6. **health-check**：
   - 確認每個服務的最新 revision、映像 digest、`DRTS_CANDIDATE_SHA` 都對得上標籤；
   - 公開網站可匿名開啟；
   - IAP 後台匿名會被擋；
   - API 匿名會被拒絕。
   - 結果存成 release evidence artifact（保留 90 天）。

失敗時：看失敗步驟的錯誤訊息（只列設定名稱，不印密鑰值），修正設定或程式後，用同一個標籤重新發動。

**全新 stg 的第一次部署之後**：資料庫裡還沒有任何平台管理員。用 [第一位平台管理員初始化](first-platform-admin-bootstrap.md) 建立第一位（`bootstrap-first-platform-admin.yml`，`target=staging`，同樣需要 ajoe734 核准），之後的人員一律從平台管理後台新增。

## 4. stg 環境現況

| 項目           | 值                                                                                                                                                                                                                                                                                                       |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GCP 專案       | `drts-stg-devcc-20260825`（us-central1），帳務與 dev、正式環境同一個帳務帳戶                                                                                                                                                                                                                             |
| 服務（11 個）  | `drts-api`、`platform-admin-web`、`ops-console-web`、`bank-console-web`、`tenant-console-web`、`enterprise-dispatch-web`、`agency-portal-web`、`fleet-partner-portal-web`、`channel-partner-portal-web`、`passenger-app-web`、`referral-embed-web`                                                       |
| 網址           | 第一階段使用 Cloud Run 網址 `https://<服務名稱>-psabxyprpq-uc.a.run.app`（§7 改成自訂網域）                                                                                                                                                                                                              |
| 資料庫         | Cloud SQL `drts-stg-db`（PostgreSQL 15）                                                                                                                                                                                                                                                                 |
| 映像倉庫       | stg 專案自己的 Artifact Registry `drts`（不讀 dev 的倉庫）                                                                                                                                                                                                                                               |
| 文件與匯款證明 | GCS `drts-stg-devcc-20260825-document-artifacts`、`-remittance-proofs`；掃毒服務 `drts-stg-scanner`（只允許 stg 執行帳號與部署帳號呼叫）                                                                                                                                                                 |
| 密鑰           | Secret Manager，前綴 `drts-staging-`；內部金鑰皆為隨機產生，不與 dev 或正式環境共用                                                                                                                                                                                                                      |
| 部署身分       | GitHub WIF → `github-actions-deployer@drts-stg-devcc-20260825`；執行身分 `drts-stg-runtime@…`（兩者分開）                                                                                                                                                                                                |
| 固定出口 IP    | API 經 `drts-stg-egress-vpc` 子網路 `drts-stg-egress-us-central1` 的 Cloud NAT 對外，使用保留 IP `drts-stg-egress-ip`，給三竹簡訊等以來源 IP 做白名單的服務使用。由變數 `STAGING_GCP_EGRESS_NETWORK`、`STAGING_GCP_EGRESS_SUBNET` 控制（兩個都設或都不設）；部署帳號需要 `roles/compute.networkViewer`。 |

進入方式：

- **平台管理、營運後台、銀行後台、渠道夥伴入口**：Cloud Run IAP。
  - 只有 staging 環境密鑰 `STAGING_IAP_AUTHORIZED_EMAILS` 列出的公司帳號能進入。名單移除的人，下次部署時會被撤銷存取。
  - 進入後還需要系統內對應的權限。
  - 渠道夥伴入口本身沒有使用者登入，所以必須放在 IAP 後面。
- **租戶後台、企業派車、機關入口、車行入口**：帳號密碼加驗證器 App。
  - Google 登入要等 §7 的 stg 登入用戶端建好。目前 stg 暫用 dev 的 Google 用戶端，回呼網址尚未登記 stg，所以 Google 登入會失敗。
- **乘客 App、推薦入口**：公開。乘客登入需要簡訊、Email 或社群登入，第一階段都未開放，所以乘客登入暫不可用。
- **API**：不公開，只接受 stg 網站伺服器端以執行身分呼叫。

第三方服務：

- **金流**：綠界站內付 2.0 測試商店（公開的測試帳號，與 dev 相同）。
- **Email、簡訊**：不寄出。司機註冊通知關閉。
  - 等 dev 部署用的郵件密碼換新，並決定簡訊預算後再開。
  - 開啟時要同步設定 `NOTIFICATION_OUTBOX_TYPE=postgres` 與 SMTP／Twilio 密鑰。
- **地圖**：mock。

資料規則：stg 只放測試資料，不匯入真實乘客、司機或客戶個資；不得把正式環境資料複製到 stg。

設定規則：任何個人資料（例如 Email）都不能放在 GitHub「變數」，只能放在環境密鑰。部署流程會把所有變數傳給 rail，而公開的 Actions 日誌會印出這些變數。

## 5. stg 驗收與簽核

每次要把某個 `prod/v*` 送上正式環境前，在 GitHub 開一張 issue：

- 標題：`stg 驗收 prod/vYYYY.MM.DD.N`
- 內容：附上 `deploy-staging` 執行連結，逐項打勾下表。
- 發現問題：開 issue 並加上 `regression:vYYYY.MM.DD.N` 標籤，這會擋住後續升版。修正後重新跑一次 stg。

| #   | 驗收項目                                                                  | 方式                                          |
| --- | ------------------------------------------------------------------------- | --------------------------------------------- |
| 1   | 部署流程全綠：設定檢查、遷移、11 個服務、驗證                             | `deploy-staging` 執行紀錄與 evidence artifact |
| 2   | 公司帳號經 IAP 登入平台管理後台，依權限看到平台功能；不在名單的帳號進不去 | 人工                                          |
| 3   | 營運後台同上，且營運帳號看不到平台管理專屬功能                            | 人工                                          |
| 4   | 租戶管理員以帳號密碼加驗證器 App 登入、邀請租戶檢視者；檢視者只能讀       | 人工                                          |
| 5   | 提升租戶角色需要再次驗證，舊登入失效                                      | 人工                                          |
| 6   | 停權或降權後，舊登入在 60 秒內失效                                        | 人工                                          |
| 7   | 跨租戶存取被拒絕，且留下拒絕稽核紀錄                                      | 人工                                          |
| 8   | 機關入口以帳號密碼登入，只能唯讀查核                                      | 人工                                          |
| 9   | 車行入口登入與基本操作                                                    | 人工                                          |
| 10  | 企業派車：建立訂單 → 營運派車 → 司機 App 接單 → 完成行程                  | 人工（司機 App 需指到 stg API 的測試版）      |
| 11  | 綠界測試環境綁卡與扣款（乘客登入開放後）                                  | 人工                                          |
| 12  | 稽核紀錄的操作者、對象與原因正確；日誌與畫面不出現密碼、驗證碼或完整個資  | 抽查                                          |

以上第 2 至 8 項對應 Stage 1.5 §19.5 的最少 live staging 驗收路徑。簽核人：產品負責人（ajoe734），以及當次版本的開發負責人。

## 6. 回退

stg 回退：用上一個通過的 `prod/v*` 重新發動 `deploy-staging`。資料庫遷移只往前，回退時通常加 `-f skip_migration=true`；若新版遷移與舊版程式不相容，先修正再部署，不要手動改資料庫。

```bash
gh workflow run deploy-staging.yml --ref dev -f tag=prod/v<上一個通過的版本> -f skip_migration=true
```

## 7. 第二階段：跟正式環境完全相同的網路架構

正式環境的架構是：全球 HTTPS 負載平衡器，每個服務各自一個 serverless NEG 與後端服務，以 IAP 把關，服務只接受負載平衡器流量（`internal-and-cloud-load-balancing`）。第一階段的 stg 先用 Cloud Run 網址與 Cloud Run IAP，第二階段改成跟正式環境一樣：

| 步驟                                                                                                 | 誰做                               |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------- |
| 在 `smarttransport.tw` 新增 stg 子網域記錄，指向 stg 負載平衡器 IP（例如 `*.stg.smarttransport.tw`） | 使用者（DNS 控制權）               |
| 在 Google Cloud Console 建立 stg 專用的 OAuth 用戶端，供 Google 登入與 IAP 使用；回呼網址由我們提供  | 使用者（只能在 Console 建立）      |
| 建立負載平衡器、憑證、NEG、IAP 後端服務；`deploy-staging` 改用正式環境拓撲                           | 開發（腳本化，之後套用到正式環境） |

第二階段完成後，stg 才算完整彩排正式環境的網路與 IAP 設定。

## 8. 已知缺口（正式上線前要處理）

這些是在 stg 彩排時發現、正式環境同樣會遇到的問題，需各自開任務處理：

1. **第一位平台管理員的建立方式（已提供工具）。** 嚴格模式禁止示範身分與 bootstrap header。第一位平台管理員改用 [`bootstrap-first-platform-admin.yml`](first-platform-admin-bootstrap.md) 建立：只能建第一位、需要核准、留稽核紀錄。正式環境上線時同樣使用這個工具。
2. **銀行後台只鎖定一把 IAP 公鑰。** `BANK_IAP_JWT_SECRET` 固定一把 Google IAP 公鑰，Google 會輪換金鑰，會造成間歇性登入失敗。應改用 Google 公開的金鑰集合驗證。
3. **IAP 受眾是每個服務各自的值。** 平台管理與營運後台是兩個不同的 IAP 資源，正式環境的 rail 目前沒有給每個後台設定自己的 `IAP_EXPECTED_AUDIENCE`。stg 模式已逐一設定；正式環境模式需補上。
4. **外部入口與負載平衡器 IAP 的關係。** 正式環境 rail 把租戶等外部入口也放在 IAP 後面，但這些入口的使用者用帳號密碼或外部 Google 帳號登入，需要決定 IAP 對這些後端的開放方式。
5. **正式環境設定未齊。** `PROD_OIDC_*` 仍是佔位值（`auth.prod.drts.internal`），且約有 29 個必要的 `PROD_*` 變數尚未設定。
6. **stg 實體代號。** 車行入口、渠道夥伴入口、企業派車所需的租戶與夥伴代號目前是 `stg-unset`。在 stg 建好對應資料後，要更新 `STAGING_DRTS_*` 變數並重新部署。
