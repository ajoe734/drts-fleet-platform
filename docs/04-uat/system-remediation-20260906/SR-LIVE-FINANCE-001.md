# SR-LIVE-FINANCE-001 金流／發卡行／ERP 驗收：執行入口與證據現況

狀態：**待驗**。四個驗收鍵 `authorized_financial_sandbox`、`issuer_eligibility_receipts`、`payment_recovery_reconciliation`、`live_candidate_sha` 都沒有通過，本文件也沒有替任何一鍵登錄結果。

## 1. 任務與接回位置

| 項目         | 內容                                                                                                                                                                  |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 原卡         | [SR-LIVE-FINANCE-001](../../03-runbooks/system-remediation-20260906/SR-LIVE-FINANCE-001.md)，維持 `blocked`。真實外部操作與四個驗收鍵都留在原卡                       |
| 前一張開發卡 | `SR-LIVE-FINANCE-001-DEV`，PR #3901，候選 `9854a5d99a77c0567883b53029a854525c5c7404`，合併為 `fad0ce3ecef6e2c9ad5162b5f7a8d8a158abcb76`。交付離線判定器 `evidence.ts` |
| 本卡         | `SR-LIVE-FINANCE-001-DEV-2`，Owner Claude2，Reviewer Gemini。補上原卡檢查指令缺少的 `.spec.ts`、證據載入程式、負向測試與本文件                                        |
| 接回         | 本卡合併後，把完整合併 SHA 回報原卡。原卡再依第 2 節提交真實證據                                                                                                      |

本卡只跑限時離線測試，沒有呼叫綠界、發卡行或 ERP，沒有操作交易，也沒有部署。

## 2. 執行方式

| 環境變數                          | 內容                                                                                 |
| --------------------------------- | ------------------------------------------------------------------------------------ |
| `DRTS_LIVE_FINANCE_EVIDENCE_PATH` | 去識別證據檔（JSON），格式為 `evidence.ts` 的 `SrLiveFinanceEvidenceBundle`          |
| `DRTS_LIVE_FINANCE_CANDIDATE_SHA` | 候選完整 SHA，必須與證據檔分開提供。也可用 `CANDIDATE_SHA`；兩者同時提供但不同時拒絕 |

```bash
DRTS_LIVE_FINANCE_EVIDENCE_PATH=<證據檔> \
DRTS_LIVE_FINANCE_CANDIDATE_SHA=<候選完整 SHA> \
pnpm exec playwright test -c playwright.system-remediation.config.ts sr-live-finance-001
```

每個驗收鍵一個案例。失敗訊息只有驗收鍵、狀態與代碼，不含檔案路徑、SHA 或證據內容。

| 狀態                       | 意思                                         | 退出碼 |
| -------------------------- | -------------------------------------------- | ------ |
| `missing_input`            | 沒有提供證據檔或候選 SHA                     | 非零   |
| `rejected`                 | 證據檔無法使用，或判定器拒絕                 | 非零   |
| `missing_evidence`         | 沒有拒絕，但仍缺回執                         | 非零   |
| `offline_correlation_only` | 只通過離線關聯，**不是實測通過**，四鍵仍待驗 | 非零   |
| `live_accepted`            | 判定器確認實測通過。目前不會出現，見第 5 節  | 零     |

**工作目錄路徑的限制**：Playwright 用絕對路徑比對 `sr-live-finance-001`。工作目錄名稱若含這段文字（例如本卡的 worker 目錄），整個目錄的 spec 都會被選中，其他任務的 spec 在載入時就失敗，結果是 0 個案例。這種目錄請改用較精確的篩選字串 `sr-live-finance-001/live-finance.spec.ts`。

**證據檔不可提交到版本庫**：在 GitHub Actions 的 PR 上執行時，Playwright 會把整份 PR 差異（最多 100,000 字元）寫進 JSON 報告的 `config.metadata.gitDiff`。證據檔若在 PR 裡，內容就會出現在報告中。

**為何使用子程序**：`evidence.ts` 會載入 `payment-method.service.ts`。共用設定直接載入時，實際錯誤是 `Decorators cannot be used to decorate parameters. (40:4)`。因此 spec 以 tsx 子程序執行 `load-evidence.ts`，共用設定沒有修改。子程序若當掉，案例會以 `loader_process_failed` 失敗，不會被當成缺件。

## 3. 檢查結果

- 基準：`origin/dev` `b92928433b229c2abcfcfc9257ff067a97c6010e`
- 程式碼提交：`b9c2bff0922d4a497477e9a0d8d5b9c7957e38ad`。下表是這個版本的結果。其後的程式變更只有第 3.1 節的測試修正，最終候選 SHA 以交審紀錄為準
- 環境：開發 VM，Node v22.23.2，2026-12-24。下表前三列在路徑不含任務名的獨立 checkout 執行，並把 `PLAYWRIGHT_BROWSERS_PATH` 指到不存在的目錄，確認不需要瀏覽器；該 checkout 也沒有 `packages/contracts/dist`

| 指令                                                                                           | 輸入         | 結果                                              | 退出碼 |
| ---------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------- | ------ |
| `pnpm exec playwright test -c playwright.system-remediation.config.ts sr-live-finance-001`     | 都不提供     | 4 失敗、0 略過，四鍵各自列出缺件                  | 1      |
| 同上                                                                                           | 只有候選 SHA | 4 失敗、0 略過，列出 `evidence_path_not_provided` | 1      |
| 同上                                                                                           | 只有證據檔   | 4 失敗、0 略過，列出 `candidate_sha_not_provided` | 1      |
| `pnpm exec vitest run tests/unit/system-remediation/sr-live-finance-001/load-evidence.test.ts` | 測試自建     | 16 通過                                           | 0      |
| `pnpm exec vitest run tests/unit/system-remediation/sr-live-finance-001/evidence.test.ts`      | 既有測試     | 141 通過                                          | 0      |
| `npx eslint --max-warnings=0`（三個新檔）                                                      | 不適用       | 無錯誤                                            | 0      |
| `npx tsc --noEmit`（窄範圍設定，涵蓋本任務兩個目錄）                                           | 不適用       | 無錯誤                                            | 0      |
| `NODE_OPTIONS=--max-old-space-size=4300 npx tsc -p tsconfig.json --noEmit`                     | 不適用       | **未通過**：34 個錯誤，都不在本卡檔案             | 2      |

- 全庫型別檢查的 34 個錯誤，33 個在 `apps/passenger-app-web`，1 個在 `tests/unit/pax-web-auth-ui-20261009/transport-matrix.test.ts`。完整結果以 hosted CI 的 typecheck 為準。
- 前三列的完整輸出在開發 VM 的 `.local/sr-live-finance-001-dev-2-20261224/`。

負向測試都附對照組：同一份資料只差一個條件，對照組沒有任何拒絕代碼。

| 情境                         | 結果代碼                                                        |
| ---------------------------- | --------------------------------------------------------------- |
| 合成資料                     | `synthetic_data_cannot_satisfy_live_acceptance`                 |
| 其他候選 SHA 的證據          | `cross_version_candidate_sha_mismatch`                          |
| 卡號、權杖、密鑰欄位、手機號 | `deidentification_leak_detected`，輸出不含原值                  |
| 只在證據檔內寫 SHA           | `candidate_sha_not_provided`，不採用檔內的 SHA                  |
| 檔案讀不到、不是 JSON        | `evidence_file_unreadable`、`evidence_json_invalid`，不引用內容 |
| 只通過離線關聯               | 四個案例都失敗，狀態 `offline_correlation_only`                 |

另外暫時改壞程式三次，確認測試會失敗，之後已還原：改用證據檔內的 SHA（2 個測試失敗）、缺件時略過（1 個失敗）、把離線關聯當成通過（1 個失敗）。

### 3.1 首個候選的 CI 失敗與修正

| 項目     | 內容                                                                                                                                                                                                        |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 失敗     | 候選 `6826a6ec3ed62e38ec153a9a9914333058e9e834`，run `51528710541`，Unit tests shard 3/4（job `159255992673`）。`load-evidence.test.ts` 的三個入口案例失敗，同一次執行的其他測試檔都沒有失敗                |
| 原因     | 測試檢查「輸出不得含某字串」，而 CI 的 JSON 報告附帶 PR 差異，差異裡有本測試自己的假資料。不是證據內容外洩，也不是偶發                                                                                      |
| 重現     | 在獨立複本以 `GITHUB_ACTIONS=true` 與同格式的 PR 事件檔執行舊候選，同樣三個案例失敗                                                                                                                         |
| 修正     | `e4d0e6ac9dc700a97322292795cbb103e4dc5087`：測試啟動的子程序不帶 `GITHUB_ACTIONS`，因此沒有 PR 差異，也不會執行 `git fetch`。輸出仍整份比對，另加斷言確認報告沒有 `gitDiff`。只改測試檔，入口與載入程式未改 |
| 修正後   | 同一個模擬 CI 環境：`load-evidence.test.ts` 16 通過、`evidence.test.ts` 141 通過；本卡指令 4 失敗、0 略過、退出碼 1，只列代碼；eslint 與窄範圍型別檢查無錯誤                                                |
| 反向檢查 | 讓 spec 印出證據檔內容，外洩案例失敗；拿掉這次修正，新斷言失敗。兩者都已還原                                                                                                                                |

重現與修正後的輸出在開發 VM 的 `.local/sr-live-finance-001-dev-2-20261224/ci-fix/`。

## 4. 證據現況

### 4.1 已有：綠界測試環境回執（2026-11-23）

原卡列出的檔案都讀得到，本卡只讀取，沒有修改。前四個檔案位於開發 VM 的 `.local/system-release-20261123/`。

| 檔案                                                                 | sha256                                                             | 候選 SHA                                                                                           | 內容                                                                                   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `ecpay-stage-same-order-hosted-readback.json`                        | `0caddcb0e5e52f6980d362c683ee5612c5402c823ef61e022ff3d6e5173127d2` | `2c0ac4409e9c501c02aa812f7065045786d51397`                                                         | 綠界測試環境執行的讀回摘要，run `45114957542`、job `137495584651`                      |
| `PAX-PRODUCT-ORDER-ECPAY-STAGE-20261123.json`                        | `7870d61ddd8e56ed2c2e439e7b324b8128cf0238727b9885baa8f26e7e086d19` | 最終 `2c0ac4409e9c501c02aa812f7065045786d51397`，前一版 `3d04fc30b770f1bf5ff9fea84b3b93c014206ef6` | 同一次執行的任務與審查紀錄，PR #3390 合併為 `6d37eb01a74f431850db040aa622dd7b3495bb84` |
| `pax-3ds-3399-hosted-language-failure.json`                          | `0303936e6726d8eb1dac0ba933a5a33c2575dc5dd52130ef629520959a4915a5` | 檔內沒有記載。GitHub run `45129839788` 的版本是 `2231e2c3b78798f620d2e9ac5991c52f31682815`         | PR #3399 的介面文字檢查失敗紀錄。**不是金流回執**                                      |
| `pax-3ds-3399-hosted-language-fix.json`                              | `7200678516fbc99081ecba568dbe7f88f87d512e5b35b4d0ecb9904b45bd2062` | `97f04db505e04fb5a68256f7db37d77c270d2d00`                                                         | 上述問題的修正紀錄，檔內註明綠界傳輸為模擬。**不是金流回執**                           |
| `.local/system-gap-inventory-20261122/external-execution-packet.csv` | `ba13f93b7c65077f4eb167649e1eda07048a57bdd28f75c7c694c52cc23e801c` | 不適用                                                                                             | 外部待辦清單，列出仍缺的發卡行、ERP 與電子發票資源                                     |

這次綠界執行涵蓋的情境：

| 判定器情境           | 是否涵蓋                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------- |
| `success`            | 有。同一筆測試訂單完成綁卡、3DS 驗證、扣款、雙帳本、電子收據、退款與解綁，11 個步驟都通過 |
| `duplicate_callback` | 沒有獨立紀錄。上述訂單有綁卡回呼重送與扣款重送的冪等結果，是否足以作為此情境的回執未判定  |
| `declined`           | 沒有                                                                                      |
| `timeout`            | 沒有                                                                                      |

限制：

- **版本不同**：回執屬於 `2c0ac440`，不能當成目前或日後候選的 `live_candidate_sha` 證據。
- **回呼方式**：加密回呼由測試執行機攔截瀏覽器請求後轉送到產品 controller，沒有驗證綠界對公開網址的伺服器回呼。
- **格式不同**：原始回執是 `pax-psp-sandbox-evidence/v1`，不是本入口要的證據格式。直接提交會得到 `rejected`，代碼包括 `invalid_bundle_schema`、`missing_sandbox_authorization` 與 `incomplete_payment_scenarios`。
- **只剩本機副本**：2026-12-24 查詢時，GitHub 上這次執行已沒有任何產物。原始壓縮檔只剩開發 VM 的 `.local/system-release-20261123/codex2-stage-acceptance/hosted-artifact-14791603165.zip`，sha256 `cc4d4505be4f2401ff25f94a674691a5f6b761f77dccf6e1b85526eff97e778a`，與當時的紀錄相符。

### 4.2 仍缺

| 驗收鍵                            | 缺少的證據                                                                                               | 需要誰提供                     |
| --------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `authorized_financial_sandbox`    | 涵蓋發卡行、支付補救與 ERP 的書面授權及隔離測試環境                                                      | 財會負責人、各合作商           |
| `issuer_eligibility_receipts`     | 簽約發卡行、實際介面契約，以及同一候選 SHA 的資格回執。repo 內的示範判斷與正式模式拒絕都不是發卡行回執   | 發卡行合作商                   |
| `payment_recovery_reconciliation` | 拒絕與逾時情境的回執，以及重複回呼情境的獨立紀錄；外部補扣款（`retry_capture`）回執；簽約 ERP 的對帳回執 | 金流商、ERP 合作商、財會負責人 |
| `live_candidate_sha`              | 上述所有回執綁定同一個候選 SHA，且執行紀錄可追溯                                                         | 原卡 Owner                     |

## 5. 回報原卡：目前真實回執也無法通過

判定器離線執行時會固定加入缺件代碼，本卡依指示保留。結果是證據檔即使完整且沒有任何拒絕，四個驗收鍵仍不會通過，本入口也就永遠不會轉綠。

最小重現是 `load-evidence.test.ts` 的 `shows that a complete submission still cannot satisfy the current evaluator`：填滿所有欄位後 `rejectionCodes` 為空，但仍剩五個代碼。

| 驗收鍵                            | 固定剩下的代碼                                                                          | `evidence.ts` 位置（基準版本）                                              |
| --------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `authorized_financial_sandbox`    | `external_live_sandbox_authorization_unverified_offline`                                | `evaluateSrLiveFinanceEvidence`，該鍵的條件固定為 `false`                   |
| `live_candidate_sha`              | `external_live_run_sha_unverified_offline`                                              | 同上                                                                        |
| `issuer_eligibility_receipts`     | `issuer_vendor_contract_undefined_in_repo`                                              | `classifyIssuerEligibilityEvidence` 結尾                                    |
| `payment_recovery_reconciliation` | `retry_capture_psp_provider_not_provisioned`、`erp_provider_contract_undefined_in_repo` | `classifyPaymentRecoveryEvidence`、`classifyErpReconciliationEvidence` 結尾 |

取得真實回執前，不需要修改判定器。取得後，原卡需要另立開發卡，為判定器加入可核對外部授權與執行 SHA 的方式，並依簽約內容定義發卡行、補扣款與 ERP 的契約。本卡沒有修改 `evidence.ts`。

## 6. 驗收項對照

| 本卡驗收項                         | 位置                                                    | 結果                                        | 未驗項             |
| ---------------------------------- | ------------------------------------------------------- | ------------------------------------------- | ------------------ |
| 指令找得到案例，不啟動瀏覽器或服務 | `live-finance.spec.ts`                                  | 4 個案例。基準版本沒有 spec                 | 無                 |
| 缺件時非零離開，逐鍵列出，不略過   | `live-finance.spec.ts`、`load-evidence.ts`              | 第 3 節前三列                               | 無                 |
| 失敗原因是代碼，不是載入錯誤       | `evaluateInChildProcess`                                | 直接載入會失敗；改用子程序後只出現代碼      | 無                 |
| 合成、跨 SHA、敏感欄位遭拒         | `load-evidence.test.ts`                                 | 各有負向測試與對照組                        | 無                 |
| 摘要不回印證據內容                 | 同上                                                    | 載入層與正式入口都檢查輸出不含原值          | 無                 |
| 離線關聯不顯示為實測通過           | `resolveState`、`load-evidence.test.ts`                 | 狀態為 `offline_correlation_only`，四鍵失敗 | 四鍵維持待驗       |
| 證據文件                           | 本文件                                                  | 第 3、4 節                                  | 無                 |
| 既有測試通過，共用檔案未改         | `evidence.test.ts`、`evidence.ts`、共用 Playwright 設定 | 141 通過；相對基準沒有差異                  | 無                 |
| Gemini 獨審、CI、合併 dev          | 交審紀錄                                                | 待執行                                      | 由交審後的流程記錄 |
