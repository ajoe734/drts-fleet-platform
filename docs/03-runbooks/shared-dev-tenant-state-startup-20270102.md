# 共用測試站租戶登入與啟動檢查

SHARED-DEV-TENANT-STATE-STARTUP-20270102 涉及 F18 後台登入與權限隔離，也阻斷部署後驗收。**開發 VM 已重現啟動取連線逾時造成的 401。共用測試站這次 401 的原因仍未知。** 本卡不部署、不更動站上資料、不送供車續約 A、B，也未操作 production。

## 釐清 401

[deploy-dev 53262671042，工作 164950062012](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53262671042/job/164950062012) 使用 `79d86eba4a22f72a2272df97a92841e1f80b82c8`。2027-01-02 07:09:13 UTC 的 `POST /api/auth/token` 回 `401 TENANT_SESSION_SUBJECT_INVALID`。清場缺少 zod 發生在 07:09:18。專案主目錄 `.local/deploy-53262671042/164950062012.log` 第 40、791、1002 行，130,951 bytes，SHA-256 `c7224c556b04c7c1bc184774984cab8e5b547f5eeae04e4d342d168dd46b75ef`。

[同一 run 重跑，工作 164956127301](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53262671042/job/164956127301) 使用同一 SHA，07:28:16 UTC 再次回 `401 TENANT_SESSION_SUBJECT_INVALID`，07:28:21 才出現清場的 zod 錯誤。`.local/deploy-53262671042/164956127301.log` 第 40、819、1030 行，132,691 bytes，SHA-256 `46f28e49dc095f05e2250ef78549cd7de50da22bd7f22100e8eceebb714cfed1`。[該版 API 部署設定](https://github.com/ajoe734/drts-fleet-platform/blob/79d86eba4a22f72a2272df97a92841e1f80b82c8/.github/workflows/deploy-dev.yml#L1689-L1706) 的最少與最多執行個體數均為 1。重跑驗收未必會使 API 重啟或重讀名單，兩次 401 仍無法區分名單未載入與帳號被停用。

[AuthController.issueToken](../../apps/api/src/modules/auth/auth.controller.ts) 驗證身分後，以 `TenantPartnerService.findTenantUser` 查記憶體中租戶與使用者的組合。找不到、`invited`、`suspended` 都會得到上述 401。只有 `active` 才繼續檢查角色。此路徑載入 [V0013](../../infra/migrations/V0013__phase1_source_of_truth_snapshots.sql) 的 JSONB `record`。[V0029](../../infra/migrations/V0029__tenant_user_roles_demo_seed.sql) 和 [V0085](../../infra/migrations/V0085__reconcile_tenant_acceptance_roles.sql) 描述遷移時的狀態，無法證明當時站上仍啟用。

- GitHub 變數核對為 `drts-dev-devcc-20260825`、`us-central1`、`drts-dev-api`。VM 查 07:00–07:10 UTC 的 `gcloud logging read` 和唯讀 `gcloud sql instances list` 均退出 1，既有登入需要重新驗證。**應用程式有無 module init 失敗、帳號是否停用皆未知**。沒有取得站上 SQL 結果。
- [ci-integ 的既有部署身分](../../.github/workflows/ci-integ.yml) 只允許 [固定舊 revision 的啟動日誌](../../operations/verification/read-dev-api-startup-log.py) 或 [請求耗時及執行個體啟動事件](../../operations/verification/read-dev-request-latency.py)。後者不含應用程式輸出。沒有觸發不相符的工作或擴充部署權限。
- 若有該時段的受權唯讀紀錄，依 API revision 和時間比對 `Tenant-partner persistence skipped during module init`、取連線逾時與下列欄位。舊版只記 `Api Request Error` 時仍需其他證據確認是哪種錯誤。事後狀態有異動時，須比對當時的異動紀錄。

```sql
SELECT status, record->>'status' AS loaded_status, role_code, updated_at
FROM admin.phase1_tenant_user_roles
WHERE tenant_id = '10000000-0000-0000-0000-000000000201'
  AND user_id = '10000000-0000-0000-0000-000000000901';
```

## 啟動與部署行為

1. [main.ts](../../apps/api/src/main.ts) 在監聽前以 [DatabaseService.runStartup](../../apps/api/src/common/db/database.service.ts) 執行 `app.init()`。Nest 逐一初始化模組，單一模組內可並行。租戶 `loadState` 單獨就有 18 筆並行查詢，足以讓後面的角色查詢在池 6 排隊。毋須假設所有模組同時啟動。
2. 每次取連線仍限 5 秒。啟動時只重試 pg-pool 的排隊或握手逾時，每次取連線最多 3 次。先取得 client 才執行 SQL，失敗的 statement 會歸還並淘汰該 client。交易只重試外層取得連線，不重送 SQL、交易 callback 或 COMMIT。啟動期間各模組等待的載入若最終取連線失敗，即使模組自行捕捉也會阻止啟動。這個上限不涵蓋已送出的 SQL 或整個啟動時間。一般請求沿用原本的單次取得和可重試 `503 SERVICE_DEGRADED / DATABASE_POOL_ACQUIRE_TIMEOUT`。
3. [TenantPartnerRepository.loadState](../../apps/api/src/modules/tenant-partner/tenant-partner.repository.ts) 必須讀到角色表，該表的 42P01 不走選用資料表的空清單處理。[TenantPartnerService.onModuleInit](../../apps/api/src/modules/tenant-partner/tenant-partner.service.ts) 若載入或套用狀態失敗就拋出。成功讀取空表時保留既有初始化規則。就緒只反映持久化狀態載入，與任何單一帳號是否存在或啟用分開判斷。
4. 在設定資料庫或 Cloud Run 有 `K_SERVICE` 的環境，未就緒就不開埠。`/health` 與 `/api/health` 都不能提前回成功。無資料庫的本機記憶體模式仍可使用，`tenantStateReady` 為 false。[deploy-dev.yml](../../.github/workflows/deploy-dev.yml) 的 `health-check` 保留原探測，新增 `Verify API tenant state`，要求 `/api/health` 回 HTTP 200、單一 API JSON、`status=ok`、本次完整 `candidateSha` 及布林 `tenantStateReady=true`。舊執行個體的 200 也不能通過。檢查失敗會擋住後續驗收，沒有自動回滾。
5. 租戶角色以 `admin.phase1_tenant_user_roles` 為準。HTTP API 在 Nest 發出 `HttpAdapterHost.listen$` 後，才由 `syncIdentityTenantUserRoles` 逐筆呼叫 [IdentityRepository.syncLegacyTenantUserRole](../../apps/api/src/modules/identity/identity.repository.ts)，在 IAM 補上身分與角色。這批工作每次最多用一條連線，取連線仍限 5 秒。失敗會記錄並繼續下一位，不會把錯誤記進已結束的 `runStartup`。模組關閉後不取下一筆。沒有 HTTP 介面的獨立程序在 `onModuleInit` 返回前等這批同步結束，啟動時間會隨人數和資料庫延遲增加。原本須等待身分寫入的角色變更仍會等待並傳回錯誤。

## 其他啟動載入

在 `apps/api/src` 以 `rg 'on(ModuleInit|ApplicationBootstrap)\('` 盤點 41 個初始化與 5 個啟動 hook。所有在 `app.init()` 內透過全域 `DatabaseService` 執行的讀取、直接連線與交易都套用同一取得連線規則。以下以類別名列出，省略 Service 後綴。

| 入口                                                                                                                                                                                                         | 查核結果                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TenantPartner、BillingSettlement、OwnedMobility、RegulatoryRegistry、FleetPartner、SupplyReview、SupplySubmission、PlatformAdmin、Tenants、Forwarder、SandboxGovernance                                      | 多筆快照或多階段讀取。原有 catch 可讓程序繼續。用租戶及帳務兩組真實鎖等待驗證最終失敗會擋下。                                                                                  |
| Assistant、Callcenter、Complaint、DriverProfile、DriverSettings、DriverSos、Incident、Maintenance、MultiTaxi、SafetyOperator、ServiceArea、ShiftAttendance、TeslaIntegration、VehicleEligibility、VoiceUsage | 讀取狀態、清單或費率等，原有錯誤紀錄無法保證載入完成。重試耗盡時共用檢查拒絕啟動。                                                                                             |
| AuditNotification、FareAnomaly、ReportingFiling、ServiceProduct、DriverDeviceSession、IdentityRepository                                                                                                     | 分別已有 allSettled、可用性判斷或失敗傳遞。保留各自的治理與拒絕規則。                                                                                                          |
| OpsDispatchEvents、OwnedMobilityTaskEvents                                                                                                                                                                   | PostgreSQL LISTEN 橋接各可持有一條連線，首次取得同樣受限。保留原有執行中重連。                                                                                                 |
| MultiTaxiModule、OwnedMobilityModule、PlatformAdminModule、ReportingFilingModule、PlatformPresence、PrivilegedRoleGovernanceScheduler、Reporting                                                             | 註冊提供者或排程。另有 OwnedMobility、ReportingFiling、PartnerNotificationWorker、PaymentChargeWorker、VoiceCommandRunner 的啟動工作。未將背景排程或通知送達列為租戶登入前提。 |

本次共用處理限於取得連線。其他模組已取得連線後的個別 SQL、資料解析與選用外部儲存錯誤，仍依各模組規則處理。VM 未配置正式文件儲存，PlatformAdmin 的 `Durable document artifact storage is not configured` 警告在前後版皆有。

## VM 複驗

2027-01-02 使用 Node 22.23.2、pnpm 10.33.0、PostgreSQL 16.4、PostGIS 16-3.4、150 筆正式遷移及編譯後 API。舊版為上述部署 SHA，首版探針在 `f85b885a85dbf8f225b01f625771221683545cc8`。下表是第一輪驗證版 `1d5d075bc9541be9fdc09e72c9c91b9da46655c2` 的結果。機器紀錄在專案主目錄 `.local/shared-dev-tenant-state-startup-20270102/`，含 `commands.txt` 和 `environment.txt`。

[啟動探針](../../tests/unit/shared-dev-tenant-state-startup-20270102/startup.mjs) 每例建立隔離資料庫。鎖表案例鎖住正式 repository 前六張表，從 `pg_locks` 確認讀取在等鎖。[計時器](../../tests/unit/shared-dev-tenant-state-startup-20270102/observe-checkouts.mjs) 只記錄真正 pg-pool 的失敗回呼或 Promise。HTTP 沿用開發環境身分標頭，驗證真正的 token 與 session 路徑。沒有模擬或重播 Google WIF，未驗證線上身分交換。

| 驗收或觸發情境                | 原始碼與舊版 → 修正版                                                                                                                                          | 命令、退出碼與證據                                                                                                           | 限制或待辦                                         |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 401 原因                      | `AuthController.issueToken`。站上 401，無法從該碼區分未載入與停用                                                                                              | 原工作日誌、`job.txt`、`target.txt`、`read-error.txt`                                                                        | 上述兩項雲端事實仍未知                             |
| 池 6，鎖 6.1 秒，帳號 active  | 兩版都量到 12 次逾時，首次 5,000 → 5,001 ms。舊版解鎖後健康 200、登入 401。修正版登入 201、讀回 session 200，租戶與 tenant_admin 相符，跨租戶 401              | 下方 `transient` 退出 1 → 0，`baseline.log`、`transient.log`                                                                 | VM 重現的是可行成因                                |
| 帳號停用                      | VM 副本將欄位與 JSON 同設 suspended。無逾時，名單就緒，登入 401，無 token                                                                                      | `suspended` 退出 0，`suspended.log`                                                                                          | 沒有改動測試站                                     |
| 啟動未完成、帳務捕捉失敗      | 租戶或帳務持續鎖定、角色表缺失、Cloud Run 缺 DB 設定時，API 各退出 1。兩條健康路徑皆無法連線                                                                   | `exhausted`、`billing`、`missing`、`unconfigured` 各退出 0，同名 .log                                                        | 模組盤點如上，未逐一故障注入                       |
| 部署拒絕未就緒版本            | 原流程只檢查 /health 可達。新步驟對實際 VM API 同版退出 0，錯 SHA 退出 1，停止監聽後退出 7。另測缺欄位、false、字串、轉址等                                    | `gate-vm.sh` 退出 0，`gate-vm.log`。下方 `deploy.test.ts` 執行工作流程原文，8 項通過                                         | 只在 VM 執行健康檢查步驟                           |
| 一般請求及資料一致性          | 既有 ci-integ 的 Verify bounded API checkout，6 條連線全持有，14 次取得都回指定 503，無遲到交易，釋放後 6 組巢狀交易恢復，除零保留 22012                       | `bounded.log` 退出 0。API 10 檔 600 項與 PG 租戶權限 3 檔 24 項退出 0，`api.log`、`pg.log`                                   | 單元測試以 pg 替身另外驗證未重送 SQL               |
| 回歸與品質                    | 建置、ESLint、Prettier 皆過。部署及身分組首跑 247/248，既有 healthcheck-identity.test.ts:429 動態匯入派遣支援時超過 5 秒。原時限以 --no-cache 重跑同組 248/248 | `built.log`、`lint.log`、`format.log` 均退出 0。`deploy.log` 退出 1，`deploy-no-cache.log` 退出 0。完整命令見 `commands.txt` | 早期編譯型別及測試 lint 錯誤已修正。未放寬測試逾時 |
| 同候選獨審、必要 CI、合併 dev | 由 Claude2 核對 handoff SHA，GitHub bus 收錄同版結果及 merge SHA                                                                                               | 交接時待執行                                                                                                                 | 草稿快檢不計入必要 CI                              |

### PR #5069 退修複驗

Claude2 在 `f85a97f17044eddf37e0f01c96a5da07ceca9b3d` 發現 `syncIdentityTenantUserRoles` 一次送出所有人的交易，後續模組無法取得連線。即使單筆失敗已被捕捉，`DatabaseService.connect` 仍會寫入 `startup.failure`。審查資料在專案主目錄 `.local/review-shared-dev-tenant-state-startup-20270102-claude2-f85a97f17/` 的 `README.md`、`z1.log`、`h2.log`、`g2.log`。

本輪沿用上列 VM 環境，池上限 6。修正版與探針為 `4230f9dbf67add4eb1b313b2d7cb2665eec53116`，API 原始碼與建置版 `4f23fbb6a9bcfea44d86ee94e8ed11341792e0ea` 相同。以下檔案在專案主目錄 `.local/shared-dev-tenant-state-startup-20270102/rework-f85a97f17/`。命令及退出碼見 `commands.txt`、`results.txt`。兩個舊版使用同一支新版探針，逐例退出碼見 `replay.log`。

`many-users` 在正式遷移的 4 人之外加入指定人數的 `tenant_viewer`，以本機 TCP 代理延遲 API 與 Postgres 的往返。三組修正版探針皆退出 0，管理員登入 201、session 200、跨租戶 401、同版名單就緒，並從 [V0068](../../infra/migrations/V0068__canonical_identity_authority.sql) 的 `iam.identity_role_bindings` 讀到新增使用者的綁定。探針確認背景寫入已開始，不等整批結束。站上人數與資料庫延遲未知。

| 額外使用者與往返延遲 | 退修版 API 結果，探針均退出 1                                         | 修正版取連線逾時 | 退修版與修正版紀錄                                            |
| -------------------- | --------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------- |
| 60 人，100 ms        | 本輪登入 201，但逾時 116 次。Claude2 同條件兩次退出 1，結果隨負載變動 | 0 次             | `replay-f85a97f170-many-users60.log`、`many-users-60.log`     |
| 100 人，100 ms       | 逾時 264 次，開埠前退出 1                                             | 0 次             | `replay-f85a97f170-many-users100.log`、`many-users-100.log`   |
| 2,000 人，3 ms       | 逾時 3,448 次，開埠前退出 1                                           | 0 次             | `replay-f85a97f170-many-users2000.log`、`many-users-2000.log` |

- [單元測試](../../apps/api/tests/unit/shared-dev-tenant-state-startup-20270102.test.ts) 使用 Nest 的監聽事件與真正的兩個 repository。退修版在監聽前就呼叫 8 次同步。修正版在監聽前為 0 次，之後在 pg 邊界讓每筆取得連線都逾時，最高並行數 1。8 筆皆有錯誤紀錄，名單仍可讀。`rejected-unit.log` 退出 1。首版測試的巢狀錯誤比對過嚴，修正後逐筆驗證錯誤碼、原因與重試欄位，見 `fixed-unit.log`、`fixed-unit-match.log`。
- `transient` 兩版各逾時 12 次，`79d86eba4a` 健康 200、登入 401，修正版登入 201、session 200，探針退出 1 → 0。見 `replay-79d86eba4a-transient.log`、`transient.log`。停用帳號仍回 401。租戶與帳務持續鎖定、缺角色表或 Cloud Run 缺 DB 設定均無法開埠。其餘五個原情境各退出 0，見同名紀錄。
- `401.txt` 核對上列兩個工作與部署設定。建置、ESLint、Prettier、一般請求 5 秒與 503 檢查均退出 0。API 650 項、PG 權限 24 項、部署與身分 255 項均通過，見 `fixed-build.log`、`lint.log`、`format.log`、`bounded.log`、`api.log`、`pg.log`、`deploy.log`。交接候選的獨立審查、必要 CI 與合併 dev 仍待確認。

### PR #5069 完整 CI 的邀請人查詢失敗

Claude2 核准 `8f6fe2901a00abb551cef51ebd2867093acf64b2` 後，[API 分片 2/2](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53273369370/job/164979488704) 在 [tenant-user-role-stale-write.pg.test.ts 第 607 行](../../apps/api/tests/unit/tenant-user-role-stale-write.pg.test.ts#L607) 讀取 `membership.principalId` 時取得空的 membership。該分片 2,112 項通過、11 項跳過、1 項失敗。工作 164980691251 與 164980785449 因前置檢查失敗而未通過。以下證據在專案主目錄 `.local/shared-dev-tenant-state-startup-20270102/ci-8f6fe2901/`，含 `ci.json`、`ci-time.txt`、`summary-jobs.json`、`commands.txt`、`results.txt`。

`TenantPartnerRepository.loadState` 依 `updated_at DESC, invited_at DESC` 載入租戶使用者。測試的管理員時間設在一分鐘前。CI 完成 V0085 到該檔執行完只隔 56 秒，依此推算遷移的四人會排在管理員前面。沒有 HTTP 介面時，原候選啟動逐筆同步就返回。測試的 `settle` 只等已送出的寫入，尚未輪到管理員時就可能結束。`findMembershipIdForLegacyTenantUser` 因而查不到已提交的紀錄。V0068 要求邀請人的 `issuer_principal_id` 指向 IAM 的 principal。

修正 `bb96df5e6c4acf2504588a085f8ab677e38f4838` 讓首次建立與重新載入都等候 `syncIdentityTenantUserRoles` 回傳的工作。HTTP 啟動只登記監聽事件就返回，獨立程序才等整批。保留單筆錯誤處理、`bindTenantUserSubject` 的同步回傳契約和原有邀請驗證。未修改既有 PG 測試。

- VM 同上，150 筆正式遷移。依下方步驟建好測試資料庫後，將 `EV` 設為本輪證據目錄的絕對路徑，執行 `export pg EV` 及 `timeout -k 5 90 bash "$EV/repro.sh"`。每次複製本機測試資料庫，用編譯後的服務初始化預設資料，在副本重跑原始 V0085 後立刻跑上述 PG 測試。舊候選同一行失敗，8/9、退出 1。修正版 9/9、退出 0，涵蓋建立邀請、接受與變更角色。加參數 `aged` 保留已超過一分鐘的四筆資料，兩版都 9/9、退出 0。見 `before-warm-pg.log`、`fixed-warm-pg.log`、`before-aged-pg.log`、`fixed-aged-pg.log`。舊候選在未先初始化預設資料的空白環境也曾 9/9，見 `baseline-pg.log`。
- 新增兩例直接在初始化後讀最後一人的 membership 與 principal。使用記憶體 IAM，重新載入案例在 pg 邊界提供名單。只加測試的 `26020e9038fb3aeeb470d37f23579ec11ef822ed` 兩例皆讀到空值，退出 1。修正版連同資料庫共 21 項通過，退出 0。見 `before-unit.log`、`fixed-unit.log` 與下方命令。
- 修正版及只差文件的 `b463063b7576f0cf7582baee02abf9bdb6ae7c4b` 共跑九組啟動探針，均退出 0。鎖 6.1 秒時量到 12 次逾時，解鎖後登入 201、session 200，停用與跨租戶 401。租戶或帳務持續鎖定、缺角色表或未配置 DB 都拒絕開埠。三組多人延遲測試皆零逾時並讀回 IAM 角色。見各情境同名紀錄與 `many-users-*.log`。另以 `timeout -k 5 60 bash "$EV/partial.sh"` 在隔離副本用觸發器拒絕第一筆 IAM 成員寫入，獨立程序記錄失敗、最後一人已提交、跨租戶查不到，`partial.log` 退出 0。
- VM 依 `ci.yml` 執行兩個 API 分片，263 檔無重複或遺漏。分片 1 通過 1,724 項，分片 2 通過 2,113 項，兩者都退出 0。後者跳過的 11 項訂單取消測試只在 integration 工作啟用，於 VM 另設定該工作環境旗標後全部通過。見 `shard.sh`、`shard-summary.txt`、`api-shard-*.log`、`vm-cancellation.log`。根目錄身分測試 104 項、部署檢查 8 項、一般請求 5 秒與 503、建置、ESLint、Prettier 均退出 0，見 `root-identity.log`、`deploy.log`、`bounded.log`、`fixed-build.log`、`lint.log`、`format.log`。

以上結果限開發 VM。測試站兩次 401 的原因仍未知。新候選須由 Claude2 重新獨審，必要 CI 和合併 dev 由 GitHub bus 依新 SHA 確認。

### 重跑方式

在已備妥工作區套件的 repo 根目錄執行。比較舊版時，在該版建置目錄的 repo 根目錄執行同一支新版探針的絕對路徑。`79d86eba4a` 跑 `transient`，退修版 `f85a97f170` 跑 `many-users`。兩者各自的缺陷會令探針退出 1。PostGIS 映像缺 Python 時，db-common 的密碼解析會警告。psql 使用完整本機 URL，務必核對遷移筆數。

```bash
set -euo pipefail
timeout 90 pnpm --filter @drts/control-plane-auth build
timeout 240 pnpm --filter @drts/api build
pg=$(docker run -d -p 127.0.0.1::5432 -e POSTGRES_PASSWORD=probe -e POSTGRES_DB=tenant_startup \
  -v "$PWD/infra/migrations:/repo/infra/migrations:ro" \
  -v "$PWD/operations/database:/repo/operations/database:ro" postgis/postgis:16-3.4)
trap 'docker rm -fv "$pg" >/dev/null' EXIT
timeout 40 docker exec "$pg" bash -c 'until pg_isready -q -h 127.0.0.1 -U postgres -d tenant_startup; do sleep 0.5; done'
timeout 180 docker exec -e DATABASE_URL=postgresql://postgres:probe@127.0.0.1:5432/tenant_startup \
  "$pg" bash /repo/operations/database/db-apply.sh
test "$(docker exec "$pg" psql -U postgres -d tenant_startup -Atc 'SELECT count(*) FROM admin.schema_migrations')" = 150
port=$(docker port "$pg" 5432/tcp | cut -d: -f2)
export STARTUP_PROBE_DATABASE_URL="postgresql://postgres:probe@127.0.0.1:$port/tenant_startup"
probe=tests/unit/shared-dev-tenant-state-startup-20270102
for scenario in transient suspended exhausted billing missing unconfigured; do
  timeout -k 5 60 node "$probe/startup.mjs" "$scenario"
done
# 兩個參數分別為額外加入的使用者數與每次資料庫往返增加的毫秒數
timeout -k 5 65 node "$probe/startup.mjs" many-users 100 100
timeout -k 5 65 node "$probe/startup.mjs" many-users 60 100
timeout -k 5 65 node "$probe/startup.mjs" many-users 2000 3
timeout 100 pnpm --filter @drts/api exec vitest run tests/unit/shared-dev-tenant-state-startup-20270102.test.ts tests/unit/database.service.test.ts
timeout 90 pnpm exec vitest run "$probe/deploy.test.ts"
```
