# 共享 dev 第二租戶的臨時唯讀登入

- 工單：`SR-LIVE-DOC-001-DEV-6`（原卡 `SR-LIVE-DOC-001`）
- 開發基準：`origin/dev` `eed842335b53e4a2df575f59b594ae375a54830d`，已確認含
  `02ccf46a00fad4f343230f20ddfb7a10898e80b2`
- 日期：2026-12-25

**狀態：程式與離線測試完成，尚未在共享 dev 執行過。離線測試不等於現場驗收。**
本卡沒有觸發工作流、寄信、部署，也沒有改 GitHub 設定、白名單、IAM 或產品程式，
也不登錄任何正式驗收項目。

## 先決問題：種子租戶可能不在共享 dev

工單指定第二租戶為 `10000000-0000-0000-0000-000000000202`。從程式推論，
**第一次現場執行很可能停在「讀回租戶」，此時還沒有寄信，也沒有建立任何資料。**

| 依據                                                                  | 內容                                                                         |
| :-------------------------------------------------------------------- | :--------------------------------------------------------------------------- |
| `infra/seeds/S0002__demo_operational_seed.sql:10`                     | 這個租戶只寫在種子檔的 `core.tenants`                                        |
| `Dockerfile.migrate:20`                                               | 部署用的遷移映像檔只複製 `infra/migrations/`，不執行種子檔                   |
| `apps/api/src/modules/platform-admin/platform-admin.repository.ts:95` | 平台租戶目錄讀的是 `admin.phase1_platform_tenants`，不是 `core.tenants`      |
| `apps/api/src/modules/platform-admin/tenants.service.ts:860`          | 經 API 建立的租戶，ID 一律是 `tenant-<code>`，所以無法用既有 API 補建這個 ID |

這是讀程式得到的推論，沒有查共享 dev 資料庫。若現場結果是 `tenant_not_found`，需要另外
決定：把 0202 登錄進平台租戶目錄，或改用目錄裡已有的租戶。租戶 ID 集中在
`second-tenant-session.ts` 的 `SECOND_TENANT_ID` 一處。

其他來源已在
[文件驗收說明的「A second tenant on shared dev」](../system-remediation-20260906/live-document-acceptance-runner.md)
查過，結論是沒有現成的第二租戶登入，本卡沒有重查。

## 做法

程式：`tests/e2e/shared-dev-second-tenant/second-tenant-session.ts`。共享 dev 的 API、
信箱與版本讀取沿用 `shared-dev-password-journey-live.ts` 匯出的 `createLiveApi`、
`createLiveMailbox`、`createDeploymentReader`，該檔沒有修改或複製。

`run` 把「取得登入、執行檢查、收回登入」包成一個命令：

1. 讀 API、管理後台、租戶後台三個服務的部署版本，都必須是預期 SHA。
2. 確認收件別名在寄信白名單內。
3. 讀回租戶 0202，必須存在且狀態為 `active`。不符就停止，不建立租戶。
4. 讀租戶成員清單。沒有同信箱成員就邀請；有的話，顯示名稱與角色都相符才接手，
   否則停止且不修改。
5. 收信、設定一次性密碼、登入租戶後台，取得 `drts_tenant_session`。
6. 用這個 cookie 向租戶後台讀回租戶、角色（只能有 `tenant_viewer` 一個）與
   `tenant:billing:read`。任一不符就不執行後面的命令。
7. 執行指定的命令，只有該程序的環境變數含工作階段。
8. 不論命令成功、失敗、逾時或中斷，都登出、停用成員，並直接向 API 確認工作階段已失效。

工作階段不寫入檔案、步驟輸出或日誌，所以沒有「先發放、之後另一步再撤銷」的空窗。
命令的輸出逐行遮蔽密碼、權杖、邀請連結與信箱地址後才印出。

## 呼叫方式

```bash
# 前面不要接其他命令；exec 讓取消訊號直接送到這個程式
exec node --import tsx \
  tests/e2e/shared-dev-second-tenant/second-tenant-session.ts \
  run -- <程式> [參數]
```

另外加一個 `if: always()` 的步驟。`run` 被強制終止時，由它收尾：

```bash
node --import tsx \
  tests/e2e/shared-dev-second-tenant/second-tenant-session.ts cleanup
```

GitHub 取消工作時大約只給十秒，不一定夠 `run` 自己收完，所以這個步驟不能省略。
沒有殘留成員，或成員已停用時，`cleanup` 不做任何修改並回傳 0。

### 輸入

| 環境變數                               | 必填 | 說明                                                                  |
| :------------------------------------- | :--- | :-------------------------------------------------------------------- |
| `GITHUB_ACTIONS`                       | 是   | 必須是 `true`。信箱讀取也只接受 hosted runner                         |
| `DEV_GCP_PROJECT_ID`、`DEV_GCP_REGION` | 是   | `drts-dev-devcc-20260825`、`us-central1`                              |
| `EXPECTED_RUNTIME_SHA`                 | 是   | 預期部署版本，完整 40 碼                                              |
| `SECOND_TENANT_API_ID_TOKEN`           | 是   | Google ID token，audience 為 API 的網址                               |
| `SECOND_TENANT_ADMIN_ID_TOKEN`         | 是   | Google ID token，audience 為平台管理後台的網址                        |
| `SECOND_TENANT_TIME_LIMIT_SECONDS`     | 否   | 命令的時間上限，預設 1800，最多 2400。ID token 只有一小時，收尾還要用 |

執行身分需要能讀 Cloud Run 服務與寄信、收信的 secret，和
`shared-dev-password-journey.yml` 相同。兩個 ID token 不會傳給被執行的命令。

### 輸出

- 命令收到 `SR_LIVE_DOC_LIVE_SESSION_COOKIE_CROSS_TENANT`，值是工作階段本身，不含 cookie 名稱。
- 結束碼：全部成功且收尾已確認才是 0，其餘都是 1。
- 收據：`.artifacts/shared-dev-second-tenant/receipt.json`，`cleanup` 另寫 `cleanup.json`。
  只有步驟、狀態碼與收尾結果；`formalAcceptance` 固定為 `not_decided_here`。

### 常見停止原因

| 代碼                    | 意思與處理                                                                             |
| :---------------------- | :------------------------------------------------------------------------------------- |
| `tenant_not_found`      | 見上方「先決問題」。沒有寄信，也沒有建立資料                                           |
| `recipient_not_allowed` | 別名不在 `drts-dev-smtp-recipient-allowlist`。訊息會列出要加的別名；本程式不修改白名單 |
| `member_not_ours`       | 這個信箱在 0202 已有別人的成員紀錄，沒有修改                                           |
| `deployment_mismatch`   | 有回應缺少 `x-drts-candidate-sha`，或版本不同                                          |
| `cleanup_not_confirmed` | 收尾沒有確認。執行 `cleanup`；若版本已換，`EXPECTED_RUNTIME_SHA` 填目前部署的版本      |

收尾期間即使看到其他版本也會繼續停用成員，最後仍以非零結束。若此時停下，帳號會留在啟用狀態。

## 不能同時執行

- **與四入口密碼走訪必須依序執行。** 兩者共用 `pwd-tenant` 別名與同一個信箱。入口登入頁不帶
  租戶 ID 時，API 只試最近更新的那一筆身分（`identity.repository.ts:1647`、
  `auth.controller.ts:809`）；同時執行會讓對方登入失敗。本程式登入時一律帶租戶 ID。
- **本命令自己也不能同時跑兩個。** 第二個會把第一個的成員當成上次的殘留而接手，並結束它的登入。
- 接線時兩個工作流要用同一個 `concurrency` 群組，或由操作者依序啟動。目前
  `shared-dev-password-journey.yml` 的群組是 `shared-dev-password-journey`，
  `live-document-acceptance.yml` 則依 SHA 分組，兩者不會互相等待。

## 查證結果

| 問題                                      | 結論                                                                                       | 依據                                                                                                                                                                                                                                                                                                      |
| :---------------------------------------- | :----------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 同一信箱能否加入第二個租戶                | 可以，且各有自己的密碼。不需要新增別名                                                     | 只擋同租戶同信箱：`tenant-partner.service.ts:8141-8149`。身分的 subject 含租戶：`identity.repository.ts:5366`。唯一鍵是 issuer 加 subject：`V0068__canonical_identity_authority.sql:16`。測試 `lets one address be a member of two tenants`、`does not touch the same mailbox's member in another tenant` |
| `tenant_viewer` 是否走到預期的 404 與 403 | 會。帳單清單 200、他人帳單 404 `NOT_FOUND`、報表檔 403 `REPORT_JOB_TENANT_SCOPE_FORBIDDEN` | 角色含 `tenant:billing:read` 與 `reports:read`：`iam-policy-catalog.ts:1035`。拒絕點：`billing-settlement.service.ts:2135`、`reporting-filing.service.ts:3513`。測試經過真實的登入、後台代理、權限守門與服務                                                                                              |
| 反例                                      | 少了那兩個讀取權限時，三個請求都提前變成 403 `AUTH_SCOPE_DENIED`                           | 測試 `would refuse a session without the two read scopes earlier`。目錄裡每個租戶角色都有這兩個權限，所以反例的工作階段是人造的                                                                                                                                                                           |
| 為何不用管理者角色                        | 產品拒絕停用租戶最後一位管理者，可能留下無法清理的帳號                                     | `tenant-partner.service.ts:8804` `CANNOT_REMOVE_LAST_ADMIN`                                                                                                                                                                                                                                               |

## 驗收條件與證據

測試檔：`tests/unit/shared-dev-second-tenant/second-tenant-session.test.ts`。
API 的 controller、service、權限守門、二次驗證，以及租戶後台的登入處理與代理都是產品原始碼。
替身只有資料庫（各 repository 的記憶體模式）、Nest 的 HTTP 路由、Google、`gcloud`、信箱與
管理後台的登入。

| 驗收條件             | 測試                                                                                                                         |
| :------------------- | :--------------------------------------------------------------------------------------------------------------------------- |
| 租戶存在且啟用才開始 | `nothing is changed when`：不存在、已暫停、回傳其他租戶。確認沒有寫入、沒有寄信                                              |
| 登入後讀回三項       | `the session is not handed over when the readback shows`：八種不符都不執行命令，並完成收尾                                   |
| 只接手自己的測試成員 | 名稱不同、角色不同、兩筆同信箱都停止且不修改；邀請中、已停用、仍啟用的自有成員都能接手                                       |
| 四種結束情境都收尾   | `the account is closed when`：命令失敗、無法啟動、逾時、執行中斷、等信中斷、請求途中中斷、信件不符、邀請沒有回應、各步驟被拒 |
| 收尾未確認就非零結束 | `the result is a failure when the cleanup is not confirmed`：停用被拒、回應成功但沒存、工作階段仍有效、管理者工作階段未關閉  |
| 每個回應都核對版本   | `the version of every response`：從實際執行收集全部請求，逐一拿掉或改錯版本，每一個都非零結束                                |
| 日誌與收據不含秘密   | 每個測試結束後都檢查全部輸出與收據；另外讓命令、API、網路與信箱的錯誤主動帶出秘密值                                          |

### 檢查結果

全部在開發用 VM 上離線執行，沒有連到共享 dev。

| 檢查                                                                                             | 結果                                                                   |
| :----------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------- |
| 新測試，對照只有空殼的模組                                                                       | 85 項中 84 項失敗；通過的 1 項是「同信箱可加入兩個租戶」，只驗產品行為 |
| 新測試，正式模組：`vitest run tests/unit/shared-dev-second-tenant/second-tenant-session.test.ts` | 102 通過，0 失敗，0 略過；限制在兩個 CPU 核心重跑 3 次，結果相同       |
| 四入口密碼走訪的兩個測試檔                                                                       | 204 通過，0 略過                                                       |
| 文件驗收執行器的測試檔 `live-document-runner.test.ts`                                            | 131 通過，0 略過                                                       |
| 逐一移除或改壞 85 處檢查                                                                         | 85 處都有測試失敗；未改壞的對照組全部通過                              |
| 型別檢查，根目錄設定，只收這兩個檔案與其引用                                                     | 0 錯誤                                                                 |
| 型別檢查，完整根目錄                                                                             | **沒有跑完**：超過本機工作程序的記憶體上限。以 CI 的結果為準           |
| `eslint --max-warnings=0`、`prettier`、文件一致性檢查                                            | 通過                                                                   |

其中一項測試照上面的呼叫方式真的啟動程式並送出 `SIGTERM`，確認它會自行結束並留下收據。

## 尚未驗證

- 共享 dev 是否有啟用中的租戶 0202（見「先決問題」）。
- `pwd-tenant` 是否在目前部署的寄信白名單內。執行時會先檢查，不在就停止。
- 真實寄信、收信、Cloud Run 權限，以及取消工作時的實際時間。
- `cleanup` 沒有工作階段的值，無法像 `run` 那樣直接確認它已失效。它確認的是成員已停用；
  API 對停用成員的任何工作階段都拒絕（`jwt-auth.service.ts:1094`）。

## 接回 `SR-LIVE-DOC-001`

- 合併後由 Supervisor 把完整合併 SHA、上面的呼叫方式與輸入記到原卡。
- 工作流接線不在本卡，由 Supervisor 另排。`DOC-LIVE-RUNNER-UPGRADE-20261005-DEV-6` 已由 PR #4611
  併入 `dev`（`31566ea94`），以下依該版的 `live-document-acceptance.yml` 核對：
  - **正式驗收模式取出的是 `candidate_sha`，不是工作流的版本。** DEV-6 工單記載的部署版本
    `1e57a54869ea6a17f5418d46a9ce986a2087b65e` 沒有本程式。要先部署含本卡的版本，或在接線時
    另外取出工具版本。
  - 用 `run --` 包住 `harness` 步驟裡的 `pnpm exec vitest …`，後面的 `| tee` 留在外面。接了管線就不能用
    `exec`，取消時的收尾要靠 `if: always()` 的 `cleanup` 步驟。
  - 工作上限是 40 分鐘，前面等連結過期最長可用掉 20 分鐘。`SECOND_TENANT_TIME_LIMIT_SECONDS`
    要設得比剩下的時間短，不要用預設的 1800。
  - 工作流已有 API 與平台管理後台的 ID token（`id_token_api`、`id_token_platform`）。它們的 audience
    必須等於上面「輸入」要求的網址。
  - 本程式只遮蔽命令印出的內容，不處理命令自己寫的檔案。工作階段是 JWT，現行的
    `Record run status` 步驟會依樣式從證據檔移除，接線後要保留這個步驟。
- `SR-LIVE-INVOICE-MAIL-20261007` 也缺第二租戶，但它需要第二租戶的 `tenant_admin`
  （見[該卡說明](../system-remediation-20260906/SR-LIVE-INVOICE-MAIL-20261007.md)）。
  本程式的角色固定為 `tenant_viewer`，不能直接拿去用。
