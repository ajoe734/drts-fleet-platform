# SR-LIVE-DOC-001 銀行對帳單下載與獨立驗簽

## SR-LIVE-DOC-001-DEV-3 開發機真實服務五案例實跑（2026-12-23）

**本機開發機結果：五個現場案例 5/5 通過（0 失敗、0 略過、0 缺漏），`live-document-acceptance.test.ts` 全檔 20/20 通過。** 原卡 [SR-LIVE-DOC-001](../../03-runbooks/system-remediation-20260906/SR-LIVE-DOC-001.md) 的狀態、候選與四項正式驗收鍵（`authorized_storage_and_signer`、`role_scoped_artifact_download`、`independent_signature_verification`、`live_candidate_sha`）均未變更、未代填。本機通過**不代表**原卡正式驗收。

分支 `gemini2/sr-live-doc-001-dev-3`，基準 `origin/dev`（`38b819ea98946aa29a03d09d8c1236038c64efcf`），Owner `Gemini2`，Reviewer `Claude2`。未修改 `.github/workflows/live-document-acceptance.yml`、產品碼（`apps/`、`packages/`）或既有 Docker 卷。

### 單一入口與執行條件

```bash
# 前置（若尚無編譯產物）
pnpm --filter @drts/api build

# 單一入口（預設自動啟停本機 Postgres 與 4 個服務，結束時自動清理）
node tests/e2e/system-remediation/sr-live-doc-001/local-stack-acceptance.mjs \
  --run-label final-candidate \
  --evidence-out /home/lupin/workspace/drts-fleet-platform/.local/sr-live-doc-001-dev-3/03-final-candidate-evidence.json \
  --log-out /home/lupin/workspace/drts-fleet-platform/.local/sr-live-doc-001-dev-3/03-final-candidate-run.log
```

若外部已先以原生 Docker 指令啟動資料庫，可傳入 `DATABASE_URL` 或 `--no-manage-db`，腳本會完全略過 Docker 操作。

| 項目               | 本機執行設定與清理方式                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docker 映像與用途  | 沿用既有 `docker-compose.dev.yml` 的 `postgres` 服務（`postgis/postgis:16-3.4`），僅作為臨時驗收資料庫宿主（隔離資料庫 `sr_live_doc_001_local_<id>`），不碰 `drts_fleet_platform`。                                                                                                                                                                                                                                                                                                                             |
| 綁定埠             | `127.0.0.1:5432`（Postgres）；API、銀行後台、租戶後台、平台後台均動態綁定 `127.0.0.1:<freePort>`。                                                                                                                                                                                                                                                                                                                                                                                                              |
| 清理方式           | `finally` 與 `SIGINT`/`SIGTERM` 均終止 4 個服務程序群組、`DROP DATABASE IF EXISTS "sr_live_doc_001_local_<id>" WITH (FORCE)`；僅當本次腳本啟動 Postgres 時執行 `docker compose -f docker-compose.dev.yml stop postgres`；移除含暫存公鑰之臨時目錄。既有卷 `drts-fleet-platform-dev_postgres-data`、`drts-fleet-platform-dev_redis-data` 全程保留。                                                                                                                                                              |
| 真實登入與暫時金鑰 | 銀行 `bank_finance`／`bank_ops_viewer` 由 `POST /api/auth/login` 簽發；租戶正例與跨租戶由 `POST /api/auth/token`＋`POST /api/identity/step-up-proofs`（僅本機 `DRTS_DEV_MFA_WAIVED=true`）→ `POST /api/tenant/users` → `FileMailOutbox`（`NOTIFICATION_OUTBOX_DIRECTORY`）取得真實 `ti_*` 邀請碼 → `POST /api/auth/tenant/invitation/accept-with-password` → `POST /api/auth/tenant/password-login` 取得。RSA-2048 金鑰對當次產生、不提交；私鑰僅注入銀行後台程序環境變數，公鑰寫入暫存檔交獨立 Python 驗證器。 |
| 候選綁定與環境標示 | `DRTS_CANDIDATE_SHA` 與 `CANDIDATE_SHA` 均設為當次 `HEAD` 完整 40 碼 SHA，四服務健康檢查逐一核對回應標頭 `x-drts-candidate-sha`。證據明確標記 `environment: "local_dev_vm"`、`official_acceptance_satisfied: false`，且不包含原卡四項正式驗收鍵；所有秘密、cookie、JWT、私鑰、密碼與邀請碼均經去識別化。                                                                                                                                                                                                        |

### 五個現場案例：原樣重現與逐項修正

證據位於主工作區 `/home/lupin/workspace/drts-fleet-platform/.local/sr-live-doc-001-dev-3/`。本輪僅修正驗收程式本身（`live-document-runner.ts` 與 `live-document-acceptance.test.ts`），未放寬或略過任何斷言，亦未更改五個案例名稱（符合 `live-document-gate.test.ts` 契約）。

| 現場案例（原名）                                                                                                | Run 0 原樣（`01-as-is-*`，1/5）                                             | Fix 1 後（`02-after-fix-1-*`，3/5）                                                        | Fix 2 後（`02-after-fix-2-*`，5/5） | 說明                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checks for missing evidence sessions and requires non-zero exit if any are missing without injecting identity` | passed                                                                      | passed                                                                                     | passed                              | 四種真實 session 與各 URL/路徑均齊備且含 `.`                                                                                                                                                                                                                                                 |
| `downloads a real bank statement and requires SIGNED status and candidate SHA match`                            | failed（`Missing injected WIF ID token for audience http://127.0.0.1:...`） | passed（2292 ms）                                                                          | passed                              | 實際經銀行後台下載 RSA-2048 簽署 PDF，由獨立 Python `verify_artifact.py` 以外部公鑰驗簽通過且 `x-drts-candidate-sha` 一致                                                                                                                                                                    |
| `rejects bank_ops_viewer from accessing bank statements with business denial and rejects forged sessions`       | failed（同上 WIF 檢查）                                                     | passed（92 ms）                                                                            | passed                              | 實際銀行後台拒絕 `bank_ops_viewer`、角色竄改 `?role=bank_finance`、偽造 cookie 與空白 cookie（403 `FORBIDDEN`）                                                                                                                                                                              |
| `tenant invoice download/reissue via authorized metadata`                                                       | failed（同上 WIF 檢查）                                                     | failed（`expected undefined to be 'invoice-...'`，`live-document-acceptance.test.ts:908`） | passed                              | 實際 API 套用全域 `SnakeCaseInterceptor`，回應欄位為 `subject_id`、`invoice_id`、`artifact_download_metadata`、`manifest_hash`、`artifact_url`、`amount_minor`、`tenant_id`；於驗收測試端相容讀取 snake_case 後，過期 410、重取 PDF、摘要一致、內文金額核對與跨租戶 404 `NOT_FOUND` 全數通過 |
| `placard and report download via authorized metadata`                                                           | failed（同上 WIF 檢查）                                                     | failed（`Missing jobId in job detail`，`report-validator.ts:161`）                         | passed                              | `GET /control-plane-proxy/reports/:jobId` 回傳 `job_id`／`job_type`，且告示牌列表回傳 `placard_version_id`、`version_code`、`public_info_version_id`、`download_metadata`；於驗收測試端正規化外層 envelope 後，過期 410、重取告示牌 PDF 與報表下載驗證均通過                                 |

- **Fix 1（`live-document-runner.ts`）**：`getGoogleIdToken(audience)` 僅在 `SR_LIVE_DOC_ALLOW_LOCAL_LOOPBACK_NO_WIF === "true"`、無 WIF 憑證（`GOOGLE_APPLICATION_CREDENTIALS`／`GOOGLE_GHA_CREDS_PATH`）且 `audience` 為嚴格 loopback `http://`（`127.0.0.1`／`localhost`／`::1`）時回傳 `null`；非 loopback 或未顯式 opt-in 時仍拋錯（fail-closed）。`live-document-acceptance.yml` 不設定此變數。
- **Fix 2（`live-document-acceptance.test.ts`）**：相容讀取 `apps/api` 全域 `SnakeCaseInterceptor` 輸出之 `snake_case` 欄位（包含發票、告示牌，以及報表外層 `job_id`／`job_type`）；**刻意不轉換**報表 `rows` 內鍵名，並剝離重組 JSON 回應的 stale `content-length`／`content-encoding` 標頭。

### 本機實跑揭露之限制與待 Supervisor 評估事項（未改產品碼）

1. **非空報表 `rows` 大小寫不一致風險**：`apps/api/src/common/snake-case.interceptor.ts` 會遞迴將 `GET /api/reports/:jobId` 回應中的 `rows` 鍵名轉成 `snake_case`，但 `apps/api/src/modules/reporting-filing/reporting-filing.service.ts` 的 `renderReportArtifactForRead` 直接使用未轉換的 camelCase 欄位（如 `buildTripSummaryRows` 的 `serviceProduct`、`totalOrders`；`buildIncidentRegisterRows` 的 `incidentId`）產生 CSV/PDF/XLSX 表頭。本機臨時資料庫僅載入 `S0001__reference_seed.sql`，`trip_summary` 回傳 0 列（`rows: []`），故空報表通過驗證；**若在具非空列資料之共享 dev 或正式環境執行**，`report-validator.ts` 的欄位比對可能因大小寫不一致失敗。未改動 `apps/` 或放寬 `report-validator.ts`，留待 Supervisor 評估契約歸屬。
2. **本機工作樹啟動環境觀察**（僅供後續跑者參考，未動主工作區）：
   - `operations/database/db-apply.sh` 對 150 個遷移檔逐一呼叫 `docker compose ps`／`docker compose exec`（實測 65/150 耗時 300s），`local-stack-acceptance.mjs` 改以單一 `docker exec -i psql -v ON_ERROR_STOP=1` 串流執行同一組 `infra/migrations/V*.sql` 與 `admin.schema_migrations` 紀錄＋`S0001__reference_seed.sql`，數秒完成。
   - Next.js 16 預設 Turbopack 在工作樹 symlink `node_modules` 下無法解析 `next/package.json`，改傳 `--webpack`（與各 app `package.json` 的 `next build --webpack` 一致）。
   - 主工作區 `apps/bank-console-web/node_modules/@drts/tenant-auth` 指向已刪除之舊工作樹（dangling symlink），本次僅於隔離任務工作樹內重建三個 web app 的 `node_modules` 目錄連結並以暫存 `-r resolve-workspace.cjs` 讓 API 解析本工作樹 `packages/*/dist/`，未觸及主工作區。

### §0.7 交付驗證對照

| 驗收項                                         | 依據與修改位置                                                                                        | 舊版重現 → 修正版結果                                                                                                                                                                              | 命令／證據與 sha256                                                                                                                                                                                                                                                                                     | 未驗項與限制                                                                                                  |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| 單一入口啟停本機 DB 與四服務                   | `local-stack-acceptance.mjs`（支援預設 `docker-compose.dev.yml` 與 `DATABASE_URL`／`--no-manage-db`） | 40s～59s 完成 DB 遷移、4 服務健康檢查（含 `x-drts-candidate-sha`）及自動清理（`drts-postgres Exited (0)`、4 埠釋放、既有卷未刪）                                                                   | `01-as-is-evidence.json` (`83877697a1e00df1c1200f1655e182232d4f2bef165b9740c6f8dfe1252610ec`) / `01-as-is-run.log` (`d13b9d16d9af1f215d8d14f7c5a0f270df5fd5c7f183f4553316419c3cb4d367`)                                                                                                                 | 僅限開發機 VM，非共享 dev／正式部署                                                                           |
| 五個現場案例逐一實跑並修驗收程式缺陷           | `live-document-runner.ts`、`live-document-acceptance.test.ts`                                         | 1/5（Run 0）→ 3/5（Fix 1）→ 5/5（Fix 2，全檔 20/20 passed）                                                                                                                                        | `02-after-fix-1-evidence.json` (`c0e7a23eba215c625faa1f40c53615c359132f106feb9450d6c2643883956163`)、`02-after-fix-2-evidence.json` (`23415779632b812f359399de8685d242ef834d7d53008be9bfb0d8f672b2051c`)、`02-after-fix-2-run.log` (`e7c61f6160fac04066d94387c096b80a8512802572ccf47bab7dda317a5fac1c`) | 同候選 commit 最終實跑見 `03-final-candidate-*` 與 `sha256sums.txt`；非空報表 `rows` 大小寫待 Supervisor 確認 |
| 缺輸入拒絕、環境標示、去識別單測（無服務依賴） | `tests/unit/system-remediation/sr-live-doc-001/local-stack-acceptance.test.ts`                        | 涵蓋缺/錯 SHA、缺/未簽章 cookie、非 loopback 拒絕、四項正式鍵排除、skip/missing 不算通過、secrets/JWT/PEM/cookie/invitation token 去識別、`parseSetCookieValue`、`getGoogleIdToken` loopback guard | `pnpm exec vitest run tests/unit/system-remediation/sr-live-doc-001/ tests/unit/system-remediation/sr-bank-003/ --maxWorkers=1 --testTimeout=20000`                                                                                                                                                     | Hosted CI 與 Claude2 獨審於 handoff 後追蹤                                                                    |

### 接回位置（原卡與後續沿用）

- **交回原卡 [SR-LIVE-DOC-001](../../03-runbooks/system-remediation-20260906/SR-LIVE-DOC-001.md)**：合併後將本卡合併 SHA、入口 `tests/e2e/system-remediation/sr-live-doc-001/local-stack-acceptance.mjs` 與各案例結果回填為開發機前測參考；四項正式驗收鍵仍須由正式部署、WIF、真實簽署來源與授權公鑰另行取得。
- **供 [DOC-LIVE-RUNNER-UPGRADE-20261005](live-document-acceptance-runner.md) 沿用**：本輪修正之 `snake_case` wire format 相容讀取（`live-document-acceptance.test.ts`）與嚴格限定 loopback opt-in 的 `getGoogleIdToken`（`live-document-runner.ts`）可直接沿用於正式資源就緒時。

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
