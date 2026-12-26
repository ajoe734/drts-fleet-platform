# SR-LIVE-FINANCE-001 金流／發卡行／ERP 驗收：執行入口與證據現況

狀態：**待驗**。四個驗收鍵 `authorized_financial_sandbox`、`issuer_eligibility_receipts`、`payment_recovery_reconciliation`、`live_candidate_sha` 都沒有通過，本文件也沒有替任何一鍵登錄結果。

## DEV-7 同次執行的四個付款情境

2026-12-26 在開發 VM 以 `ace7a47fea8556ec3a9db353ecbf4fd2f9dff872` 為基準，先核對既有 [Stage 執行 51936551258](https://github.com/ajoe734/drts-fleet-platform/actions/runs/51936551258) 的遮罩成品，再以本次修改重驗。同一批四份收據的來源版本為 `d315d7c2273d49d38fc61da2612a2cffcb0706a3`，成品編號 `17906854857`，SHA-256 為 `dae409b9b87fe2ec81346120c3fe9d0d340273b4a2bbbc4515bd10ed114d2bf6`。兩次都使用同一組檔案，沒有新交易。

| 付款情境     | 原判定         | DEV-7 離線核對             |
| ------------ | -------------- | -------------------------- |
| 成功扣款     | 可關聯         | 可關聯                     |
| 無效綁卡遭拒 | 可關聯         | 可關聯，仍無發卡行拒絕證據 |
| 逾時後查詢   | 未配對該筆退款 | 可關聯                     |
| 重複回呼     | 未配對該筆退款 | 可關聯                     |

單張退款沿用 `refundRecord`。同批有多筆退款時，使用 `refundRecords` 並將 `refundRecord` 設為空值。每筆退款各自核對訂單、付款、版本、退款識別、來源步驟和兩本帳。混用格式、跨訂單借用或缺少已退款訂單的憑據都不能通過。逾時後由最終查詢確認扣款時，必須有可追溯的主金額，且回應中各項有效金額都須與該訂單一致。

客服重新扣款仍待政策核定。實際 API 在建立補救指令前拒絕請求。符合契約的 HTTP 409 與 `payment_recapture_policy_not_approved` 會列為政策缺件，不會算成成功扣款或補救。若同時宣稱產生新扣款或改變付款狀態，判定器拒絕該回執。

四個付款情境均為 `correlated_offline`。整體判定仍以退出碼 3 停止，欠缺授權證明、正式執行版本、發卡行、實際補救以及 ERP 對帳回執。第 5.2、5.3 節記錄修正前的重現條件。可執行 `pnpm exec vitest run tests/unit/system-remediation/sr-live-finance-001` 檢查回歸，不會發起交易。

## 1. 任務與接回位置

| 項目         | 內容                                                                                                                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 原卡         | [SR-LIVE-FINANCE-001](../../03-runbooks/system-remediation-20260906/SR-LIVE-FINANCE-001.md)，維持 `blocked`。真實外部操作與四個驗收鍵都留在原卡                                               |
| 第一張開發卡 | `SR-LIVE-FINANCE-001-DEV`，PR #3901，候選 `9854a5d99a77c0567883b53029a854525c5c7404`，合併為 `fad0ce3ecef6e2c9ad5162b5f7a8d8a158abcb76`。交付離線判定器 `evidence.ts`                         |
| 第二張開發卡 | `SR-LIVE-FINANCE-001-DEV-2`，PR #4479。補上原卡檢查指令缺少的 `.spec.ts`、證據載入程式、負向測試與本文件                                                                                      |
| 第三張開發卡 | `SR-LIVE-FINANCE-001-DEV-3`，PR #4518，合併為 `9d16482a3193d938e666843fd082ff0f840ddf0b`。把既有綠界 Stage 收據接到同一個判定入口，逐項列出缺件（第 4 節）                                    |
| 第四張開發卡 | `DEV-FIX-DA6F4B60F1876174`，Owner Claude2，Reviewer Gemini。判定器接受綁卡回應沒有操作鍵（第 5.1、8 節）                                                                                      |
| 第五張開發卡 | `PAX-PAYMENT-CORE-20261009-DEV-2`，PR #4569，合併為 `3f41e05609930be387abcdd449c74c53f579ee1f`。補齊 Stage 收據漏記欄位與轉換程式，並取得同版收據（第 5.1、9 節）                             |
| 第六張開發卡 | `PAX-PAYMENT-CORE-20261009-DEV-3`，PR #4606，合併為 `2ce1cdeb79d1f382c9dd56c274dcaa7984af7655`。依綠界實際扣款金額欄位核對扣款，並重判 DEV-2 同版收據與三份舊收據（第 5.1、9.6 節）           |
| 第七張開發卡 | `SR-LIVE-FINANCE-001-DEV-4`，PR #4613，候選 `8bf05b5235ea1f04f815ebed98b72b5a3f57d756`，合併為 `6ecbb2a44b85ea446fc8cf70f269c962796aa8b9`。Stage 流程補錄扣款逾時、重複回呼與拒絕扣款三份收據 |
| 第八張開發卡 | `SR-LIVE-FINANCE-001-DEV-5`，PR #4649，合併為 `52054c86d13c40544545ae588b71a5a18c6f83d2`。入口讀取同一次執行的四份收據並一起判定（第 2、4、5.2、10 節）                                       |
| 本卡         | `SR-LIVE-FINANCE-001-DEV-6`，Owner Claude，Reviewer Claude2。後台付款例外頁依實際付款狀態提供人工補救；重新扣款標示為等待政策核定（第 5.3、11 節）                                            |
| 接回         | 本卡合併後，把完整合併 SHA 與測試結果回報 `SR-LIVE-FINANCE-001` 與 `PAX-PAYMENT-CORE-20261009`。四個驗收鍵由原卡 Owner 另行核對，本卡不登錄                                                   |

第 2 至 5.2 節與第 10 節是 `SR-LIVE-FINANCE-001-DEV-5` 以前的結果：只讀既有收據並執行離線檢查。`SR-LIVE-FINANCE-001-DEV-6` 改的是產品程式，沒有新增收據。兩張卡都沒有呼叫綠界、發卡行或 ERP，沒有觸發 Stage 執行，沒有操作交易，也沒有部署。Stage 收據都由 `psp-sandbox-acceptance.yml` 產生，原始檔不進版本庫，保存於開發 VM 的 `.local/`。

## 2. 執行方式

| 環境變數                          | 內容                                                                                                            |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `DRTS_LIVE_FINANCE_EVIDENCE_PATH` | 三種擇一：去識別證據檔 `SrLiveFinanceEvidenceBundle`（JSON）、一次 Stage 執行解壓後的成品目錄，或其中單一份收據 |
| `DRTS_LIVE_FINANCE_CANDIDATE_SHA` | 候選完整 SHA，必須與證據檔分開提供。也可用 `CANDIDATE_SHA`；兩者同時提供但不同時拒絕                            |

```bash
DRTS_LIVE_FINANCE_EVIDENCE_PATH=<證據檔或成品目錄> \
DRTS_LIVE_FINANCE_CANDIDATE_SHA=<候選完整 SHA> \
pnpm exec playwright test -c playwright.system-remediation.config.ts sr-live-finance-001
```

每個驗收鍵一個案例。失敗訊息只有驗收鍵、狀態、逐項結果與代碼，不含檔案路徑、SHA 或證據內容。`payment_recovery_reconciliation` 會在每個情境底下列出該情境自己的代碼。

提交目錄時，入口讀取其中所有 `evidence.json` 與 `evidence-*.json`，其他檔案不讀。`stage-receipt.ts` 把每份收據轉成它自己的情境，再由同一個判定器一次判斷。規則如下：

- **只搬移**：收據沒有的欄位不補值，以 `stage_receipt_field_missing:<情境>:<欄位>` 列為缺件。
- **一份收據只填自己的情境**：`evidence.json` 是 `success`，其他收據依自己的 `scenario` 欄位。沒有收據的情境列為 `missing_scenario:<情境>`，不由其他情境補上。
- **獨立退款紀錄只取自 `success` 收據**：判定器只有一個 `refundRecord` 欄位，影響見第 5.2 節。
- **候選 SHA、run 與 attempt 都相同才一起判定**：任一份被拒，整組都不填入，四鍵都是 `rejected`。能辨認是哪個情境造成時，代碼也會列在該情境底下。

| 拒絕代碼                                  | 原因                                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `stage_receipt_candidate_sha_mismatch`    | 收據的候選 SHA 與預期不同                                                                               |
| `stage_receipt_set_candidate_sha_differs` | 各份收據的候選 SHA 不同，或沒有記錄                                                                     |
| `stage_receipt_set_run_id_differs`        | 各份收據的 run 不同，或沒有記錄                                                                         |
| `stage_receipt_set_run_attempt_differs`   | 各份收據的 attempt 不同，或沒有記錄                                                                     |
| `stage_receipt_scenario_duplicated`       | 同一情境有兩份以上的收據                                                                                |
| `stage_receipt_scenario_unknown`          | 收據的 `scenario` 不是已知情境                                                                          |
| `stage_receipt_run_not_successful`        | 執行沒有成功：未達成驗收、有步驟失敗或出錯，或沒有執行完。`declined` 的扣款步驟本來就應該失敗，不算在內 |
| `stage_receipt_withheld_leak_detected`    | 內容是 `artifact_withheld_leak_detected`，收據已被扣留                                                  |
| `stage_receipt_unrecognized`              | 目錄內有符合檔名但不是 Stage 收據的檔案                                                                 |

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

## 3. 檢查結果（`SR-LIVE-FINANCE-001-DEV-2`）

`SR-LIVE-FINANCE-001-DEV-3` 的結果在第 7 節，`DEV-FIX-DA6F4B60F1876174` 的結果在第 8 節，`PAX-PAYMENT-CORE-20261009-DEV-2` 與 `PAX-PAYMENT-CORE-20261009-DEV-3` 的結果在第 9 節，`SR-LIVE-FINANCE-001-DEV-5` 的結果在第 10 節。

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

### 4.1 綠界測試環境收據

**目前使用的收據是 run `51726694004` attempt `1`**，四個情境都在同一次執行內。它由 PR #4613 自動觸發，受測版本是該 PR 的候選 `8bf05b5235ea1f04f815ebed98b72b5a3f57d756`。工作流會簽出這個 SHA 並核對；GitHub 顯示的 `workflow_sha` 是合併用的參照，不是受測版本。四份收據記錄的候選 SHA、run 與 attempt 完全相同。

| 檔案（成品 `17825704485`）         | 情境                 | sha256                                                             |
| ---------------------------------- | -------------------- | ------------------------------------------------------------------ |
| 成品 zip，與 GitHub digest 相同    | 全部                 | `9c6c6f04094930b7e20acd82a23eee15e2877cd6b3edfe2e47c90ff799f41a81` |
| `evidence.json`                    | `success`            | `978d7f26a17ca508a73656aaff0179d374bfd358a64030b48d0ad35f935e453e` |
| `evidence-declined.json`           | `declined`           | `6beedd1ad3045ff4881e96293ba992d9f7cce77cb7d4c570c06e7089e4b8303f` |
| `evidence-timeout.json`            | `timeout`            | `2f95a1021e3bc5eac7775845b7e8d30638f124e70be97dd7a22fbd3a1c49149f` |
| `evidence-duplicate-callback.json` | `duplicate_callback` | `7b6965fc4e9b049fd76bd7e9180fed39316c9f789c318f04b6488eea6fee4887` |

檔案在開發 VM 的 `.local/sr-live-finance-001-dev-5-20261225/artifact-17825704485/`。受測版本是 PR 分支上的提交；PR #4613 以 squash 合併，所以它不在 `dev` 的歷史裡。

更早的三份收據只有 `success`，保留作為舊格式的對照。2026-12-24 以唯讀方式向 GitHub 查詢並下載，沒有重跑任何流程。`PAX-PAYMENT-CORE-20261009-DEV-2` 的收據見第 9.5 節。

| run                        | 結果 | 成品 ID       | 候選 SHA                                                      | 成品 zip sha256                                                    | `evidence.json` sha256                                             | 取得情形                                                                                           |
| -------------------------- | ---- | ------------- | ------------------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `47441559851`，attempt `1` | 成功 | `15897292449` | `c3b97066e17a6db4a5ec1c8f8750b49b4e1ad30b`（PR #3612 最終版） | `25bdbe4a6fa72b21263647ae79e19bbdd2d528066b3066f1dfb0ea81fd86889d` | `02872fbac2e1552546623b6860df58c10d97a17757fb3185ea93b8f25feeb522` | 已下載，雜湊與 GitHub 記錄相同。GitHub 保留到 2027-01-03                                           |
| `47435588435`，attempt `1` | 成功 | `15896255332` | `b45c456da8112f26a7a0d9316a738cc2323e9637`（PR #3612 前一版） | `6ae53f275ec9e32fb6609474caae6194fe5c928c2d64fa48604ab9deb048f19a` | `f6e56f8c6648036ae716319e9b628d31322f049d2887092ade0dbb69d3b7bf6a` | 已下載，雜湊與 GitHub 記錄相同。GitHub 保留到 2027-01-03                                           |
| `45114957542`，attempt `1` | 成功 | `14791603165` | `2c0ac4409e9c501c02aa812f7065045786d51397`（PR #3390 最終版） | `cc4d4505be4f2401ff25f94a674691a5f6b761f77dccf6e1b85526eff97e778a` | `812fa14b0e12ed5f2419541a4f6d94174e85392888775b52b2094440d7dd57de` | GitHub 查詢成品回 HTTP 404。使用 2026-11-23 已存在 VM 的原檔，雜湊與當時紀錄相同                   |
| `47519622642`，attempt `1` | 失敗 | 無            | `31079e707f42ad186b1916d955ecb1327ba35cd9`                    | 無                                                                 | 無                                                                 | 這次執行沒有任何 job，也沒有成品，**沒有收據可讀**。因此執行失敗的負向測試改用真實格式的去識別測資 |

- 檔案在開發 VM 的 `.local/sr-live-finance-001-dev-3-20261224/`。11/23 的原檔在 `.local/system-release-20261123/codex2-stage-acceptance/hosted-artifact-14791603165.zip`，只記錄位置，沒有另存一份。原始收據都沒有進版本庫。
- 三份收據分屬三個提交，只能各自判讀，不能拼成同一版。以上 SHA 都是 PR 分支上的提交，不是目前 `dev` 的版本。
- 三份收據的回呼都由測試執行機攔截瀏覽器請求後轉送，沒有驗證綠界對公開網址的伺服器回呼。
- 原卡列出的其他本機檔案與雜湊見 PR #4479 版本的本文件。其中兩份 `pax-3ds-3399-*` 是介面文字檢查紀錄，**不是金流回執**。

### 4.2 逐項缺件

以下是 run `51726694004` 四份收據一起判定的結果。沒有任何一個驗收鍵通過。

| 項目                     | 已有收據                                                         | 入口顯示                              | 還缺什麼                                                                                                  |
| ------------------------ | ---------------------------------------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `success`                | 同一訂單綁卡、3DS、扣款、雙帳本、電子收據、退款                  | `correlated_offline`                  | 退款前查詢的關帳資料，見第 4.4 節                                                                         |
| `declined`               | 扣款前先在綠界移除綁卡，綠界以 `5100088` 拒絕扣款                | `correlated_offline`                  | 判定器沒有列出缺件。**這不是發卡行拒絕**，收據記錄 `isIssuerDecline: false`                               |
| `timeout`                | 扣款已送達綠界，測試丟棄回應；產品以查詢確認扣款成功，之後退款   | `rejected`                            | 被拒來自判定器限制，見第 5.2 節。另缺第 4.4 節的兩項資料                                                  |
| `duplicate_callback`     | 已簽章回呼與完成事件重送，沒有多扣款，也沒有多出資料列；之後退款 | `rejected`                            | 被拒來自判定器限制，見第 5.2 節。另缺退款前查詢的關帳資料                                                 |
| 發卡行資格               | 無                                                               | `missing_issuer_contract_or_evidence` | 簽約發卡行、介面契約與資格回執。**repo 內的示範資格判斷、正式模式拒絕與上述 `declined` 都不是發卡行回執** |
| 支付補救 `retry_capture` | 無                                                               | `missing_payment_recovery_evidence`   | **先缺重新扣款政策的核定**（第 5.3 節），核定並開放後才會有金流商補扣款回執。**退款與逾時查詢都不能代替** |
| 退款                     | `success`、`timeout`、`duplicate_callback` 各一筆                | `stage_refund_receipt_recorded`       | 獨立退款紀錄只有 `success` 那一筆，見第 5.2 節                                                            |
| ERP 對帳                 | 無                                                               | `missing_erp_contract_or_receipt`     | 簽約 ERP 與對帳回執。**退款與內部對帳都不能代替**                                                         |

| 驗收鍵                            | 狀態               | 缺件                                                                                         | 需要誰提供                               |
| --------------------------------- | ------------------ | -------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `authorized_financial_sandbox`    | `rejected`         | 收據不含授權紀錄。缺涵蓋發卡行、支付補救與 ERP 的書面授權及隔離測試環境                      | 財會負責人、各合作商                     |
| `issuer_eligibility_receipts`     | `missing_evidence` | 上表「發卡行資格」                                                                           | 發卡行合作商                             |
| `payment_recovery_reconciliation` | `rejected`         | 上表 `timeout`、`duplicate_callback` 的判定器限制、第 4.4 節的資料、支付補救與 ERP 對帳      | 工程團隊、金流商、ERP 合作商、財會負責人 |
| `live_candidate_sha`              | `missing_evidence` | 四個情境已綁定同一個候選 SHA。仍缺授權紀錄，以及判定器可核對執行與 SHA 的外部來源（第 5 節） | 原卡 Owner                               |

`rejected` 是判定器既有規則：缺授權、情境不齊、必要欄位不完整或紀錄互相對不上都算拒絕，不代表收據造假。

### 4.3 `success` 收據缺的欄位（只適用三份舊收據）

run `51726694004` 的四份收據都沒有缺少判定器需要的欄位，入口沒有列出任何 `stage_receipt_field_missing`。`duplicate_callback` 收據自己的 `missingFields` 仍列出 `calls.08_capture_with_card_id.totalAmount`，這是錄製程式的舊規則；判定器自 `PAX-PAYMENT-CORE-20261009-DEV-3` 起接受 `OrderInfo.TradeAmt`。入口依實際欄位判斷，不採用收據自己的清單。

| 判定器需要的欄位                                 | 收據現況                                                                                     |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `productOrder.currency`                          | 只有名為 `amountTwd` 的金額，沒有幣別欄位                                                    |
| `callbackDelivery.replayCount`                   | 只記錄重送後結果一致，沒有次數                                                               |
| `paymentOutcome.status`、`.errorCode`            | 沒有金流商結果。扣款日誌的 `outcome` 由帳務狀態換算，會把 `pending` 記成 `unknown`，不能代替 |
| `paymentOutcome.readbackCount`、`.nextOperation` | 沒有記錄                                                                                     |
| `calls.08_capture_with_card_id.totalAmount`      | 綠界扣款回應的遮罩紀錄沒有金額                                                               |
| `refundRecord.refundIdempotencyKey`              | 沒有記錄                                                                                     |

另有兩個值來自收據明示的對應關係：收據記錄 `sameOrderAndPaymentLinked` 為真時，兩本帳才使用同一組訂單與付款編號；記錄 `providerCaptureRefMatchesBillingRef` 為真時，帳務端才使用同一個扣款摘要。該旗標不為真時，這些欄位列為缺件。

電子收據的訂單編號取自同一筆 `productOrder` 紀錄，因為下載結果就記在該紀錄內。雙帳本狀態取退款步驟記錄的最後狀態；沒有退款步驟時才取扣款當下的狀態。

### 4.4 錄製時沒有保存的資料

以下兩個代碼的資料在錄製當下就沒有寫進收據。轉換程式無法補回，也沒有推算。

| 代碼                                                        | 出現在                                     | 收據缺少的資料                                                                                                            | 產生位置                                                                                                                                                                                     | 應修改的檔案                                                                                                                                                                    |
| ----------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refund_query_trade_lifecycle_unrecorded_by_masker`         | `success`、`timeout`、`duplicate_callback` | 步驟 `09_refund_attempt` 的 `/1.0.0/CreditDetail/QueryTrade` 回應：`RtnValue` 是否存在，以及 `RtnValue.close_data` 的狀態 | `tests/e2e/pax-psp-sandbox/evidence.ts` 的 `maskedResponseFields`（第 288 行）沒有保存；`sr-live-finance-001/evidence.ts` 的 `classifyRefundCalls`（第 2550 行 `naiveMismatch`）因此列出代碼 | 先改 `tests/e2e/pax-psp-sandbox/evidence.ts`，保存去識別的關帳狀態；再改 `tests/e2e/system-remediation/sr-live-finance-001/evidence.ts` 讀取新欄位；最後取得一次新的 Stage 收據 |
| `capture_readback_trade_status_source_unrecorded_by_masker` | `timeout`                                  | `/1.0.0/Cashier/QueryTrade` 的 `TradeStatus` 來自 `OrderInfo` 還是最上層                                                  | 同一個 `maskedResponseFields` 只留下值；`classifyEcpayReadbackCall`（第 2205 行）因此固定標為來源不明                                                                                        | 同上，另保存 `TradeStatus` 的來源位置                                                                                                                                           |

**為何要保存**：產品的 `parseCreditLifecycle`（`apps/api/src/modules/passenger-app/payment/ecpay-payment-provider.ts` 第 1381 行）優先讀取 `close_data` 來決定退款動作。收據只留下 `status: "Authorized"` 且 `rtnCode` 為 `null`，所以無法核對產品選的動作是否正確。

**最小重現**：對遮罩程式輸入四種關帳狀態，輸出完全相同。

| 輸入 `RtnValue`（`Status` 都是 `Authorized`） | `maskedResponseFields` 輸出 |
| --------------------------------------------- | --------------------------- |
| 沒有 `close_data`                             | `{"status":"Authorized"}`   |
| `close_data[0].status` 為「要關帳」           | `{"status":"Authorized"}`   |
| `close_data[0].status` 為「已關帳」           | `{"status":"Authorized"}`   |
| `close_data[0].status` 為 `FAILED`            | `{"status":"Authorized"}`   |

重現腳本是第 10 節證據目錄的 `harness/refund-slot-repro.mts`，輸出是 `checks/evaluator-repro.txt`。第 5.2 節的重現也在同一個腳本。

## 5. 回報原卡：目前真實回執也無法通過

判定器離線執行時會固定加入缺件代碼，本卡依指示保留。結果是證據檔即使完整且沒有任何拒絕，四個驗收鍵仍不會通過，本入口也就永遠不會轉綠。

最小重現是 `load-evidence.test.ts` 的 `shows that a complete submission still cannot satisfy the current evaluator`：填滿所有欄位後 `rejectionCodes` 為空，但仍剩五個代碼。

| 驗收鍵                            | 固定剩下的代碼                                                                          | `evidence.ts` 位置（基準版本）                                              |
| --------------------------------- | --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `authorized_financial_sandbox`    | `external_live_sandbox_authorization_unverified_offline`                                | `evaluateSrLiveFinanceEvidence`，該鍵的條件固定為 `false`                   |
| `live_candidate_sha`              | `external_live_run_sha_unverified_offline`                                              | 同上                                                                        |
| `issuer_eligibility_receipts`     | `issuer_vendor_contract_undefined_in_repo`                                              | `classifyIssuerEligibilityEvidence` 結尾                                    |
| `payment_recovery_reconciliation` | `retry_capture_psp_provider_not_provisioned`、`erp_provider_contract_undefined_in_repo` | `classifyPaymentRecoveryEvidence`、`classifyErpReconciliationEvidence` 結尾 |

取得真實回執前，不需要為這五個代碼修改判定器。取得後，原卡需要另立開發卡，為判定器加入可核對外部授權與執行 SHA 的方式，並依簽約內容定義發卡行、補扣款與 ERP 的契約。

### 5.1 Stage 收據格式與 `success` 情境判定進度

`SR-LIVE-FINANCE-001-DEV-3` 用三份舊真實收據核對後找到三個原因。經 `DEV-FIX-DA6F4B60F1876174`、`PAX-PAYMENT-CORE-20261009-DEV-2`（PR #4569）與 `PAX-PAYMENT-CORE-20261009-DEV-3`（PR #4606）依序處理後，**三個原因均已針對 DEV-2 同版收據解決**（`items.scenarios.success` 為 `correlated_offline`、`codes: []`）；三份舊收據（`15897292449`、`15896255332`、`14791603165`）因缺少原始欄位仍維持 `rejected`。

| 原因                                                             | 狀態       | 位置                                                                                                                    | 處理                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 判定器要求 `operationKey_present` 為真，三份真實收據都是 `false` | **已修正** | `evidence.ts`，代碼 `pax_source_step_mismatch`                                                                          | `DEV-FIX-DA6F4B60F1876174`：產品綁卡回應沒有 operation key，`false` 是正常值。判定器改為接受布林 `true` 或 `false`，其他型別仍拒絕                                                                                                           |
| 第 4.3 節的欄位沒有寫進收據                                      | **已實測** | `tests/e2e/pax-psp-sandbox/ecpay-stage-sandbox.spec.ts` 步驟 07 至 09、`product-order-harness.ts`、`stage-receipt.ts`   | `PAX-PAYMENT-CORE-20261009-DEV-2`（PR #4569）補記並以 run `51675997274`／成品 `17805410991` 實測回傳；7 個欄位皆已從 `stage_receipt_field_missing:*` 消失，`items.refund` 轉為 `stage_refund_receipt_recorded`。三份舊收據仍維持原缺件       |
| 判定器要求成功的扣款回應帶有金額且只認 `totalAmount`             | **已修正** | `evidence.ts`（`extractCaptureResponseAmounts`）、`stage-receipt.ts`（`CAPTURE_CALL_FIELDS`），`ledger_amount_mismatch` | `PAX-PAYMENT-CORE-20261009-DEV-3`：實測確認綠界回傳 `OrderInfo.TradeAmt` 與 `CardInfo.Amount`（皆 `"85"`），無 `TotalAmount`。改用單一共用函式核對 `totalAmount`、`OrderInfo.TradeAmt` 與交叉核對用的唯一 `CardInfo.Amount`（詳見第 9.6 節） |

`false` 是正常值的依據：

- `payment-method.service.ts` 的 `bind` 只回傳 `{ status, method }`、`{ status: "pending" }` 或 `{ status: "action_required", nextActionUrl }`，沒有 operation key。
- `ecpay-stage-sandbox.spec.ts` 在回應沒有 operation key 時寫入 `false`。

三份舊真實收據仍會出現 `pax_source_step_mismatch`、`ledger_amount_mismatch` 與第 4.3 節的 8 項 `stage_receipt_field_missing:*` 缺件，因為它們是在 `DEV-2` 補記欄位之前產生。DEV-2 同版收據（`51675997274`）在 `DEV-3` 修正後，`items.scenarios.success` 已為 `correlated_offline`（無拒絕代碼、無欄位缺件）。目前四個情境的結果見第 4.2 節。

### 5.2 DEV-5 的兩個判定缺陷與舊版重現

兩個缺陷都在 `tests/e2e/system-remediation/sr-live-finance-001/evidence.ts`。`SR-LIVE-FINANCE-001-DEV-5` 不得修改這個檔案，因此只附重現。

**缺陷一：一次執行有三筆退款，判定器只能核對一筆。** `success`、`timeout` 與 `duplicate_callback` 各有自己的訂單，也各自退款。`SrLiveFinanceEvidenceBundle` 只有一個 `refundRecord`，但第 10974 行起要求每一份「已退款」帳本都有同訂單的退款紀錄。`hasSameOrderConfirmedRefundProof`（第 3030 行）在一起判定時也只看這個欄位，不看收據自己的步驟 `09_refund_attempt`。所以最多只有一個情境對得上。

| 真實收據                                                       | `timeout`    | `duplicate_callback` |
| -------------------------------------------------------------- | ------------ | -------------------- |
| 單獨以 `validatePaymentScenarioReceipt` 判定                   | 沒有拒絕代碼 | 沒有拒絕代碼         |
| 一起判定，`refundRecord` 為 `timeout` 的退款                   | 沒有拒絕代碼 | 被拒                 |
| 一起判定，`refundRecord` 為 `duplicate_callback` 的退款        | 被拒         | 沒有拒絕代碼         |
| 一起判定，`refundRecord` 為 `success` 的退款（入口目前的做法） | 被拒         | 被拒                 |

被拒時的代碼是 `ledger_status_mismatch`、`pax_source_step_mismatch`、`refunded_ledger_missing_refund_receipt`，以及 `timeout_readback_capture_contract_violation` 或 `duplicate_callback_contract_violation`。**這些代碼不代表產品帳本有錯。** 建議讓判定器接受每筆訂單一份退款紀錄。`stage-receipt.test.ts` 的 `is rejected for a refunded order only by the single refund record` 固定了這個原因；判定器修正後，清空同檔的 `SINGLE_REFUND_RECORD` 並改寫該測試即可。

**缺陷二：逾時後的查詢金額沒有核對。** 扣款回應已被丟棄，`/1.0.0/Cashier/QueryTrade` 是金流商唯一回報扣款金額的地方。真實回應的金額在 `tradeAmt`，但第 7242 行只比對 `totalAmount`。把複本的 `tradeAmt` 從 `85` 改成 `1`，`timeout` 的判定結果完全不變，沒有新增任何拒絕或缺件代碼。建議查詢回應改用扣款回應已在使用的 `extractCaptureResponseAmounts`。

### 5.3 DEV-6 的重新扣款政策與舊版判定結果

金流商已經接上：付款核心是 PR #2555（`fc77f579d087c019660128d85c6ec4a8644a989e`），綠界轉接程式是 PR #2998（`ebfc8f424c8c5eadb3ab19dbc9eb5ad5a5070c85`）。因此「沒有接金流商」不再是 `retry_capture` 關閉的理由。

現在缺的是政策。系統的自動重試次數用完後，誰可以再扣乘客的卡、可以扣幾次、哪些拒絕原因可以再扣、要不要先通知乘客，都還沒有核定。核定並記錄在原卡前，伺服器對每一筆付款都回 `payment_recapture_policy_not_approved`，直接呼叫 API 也會被拒，不會開立補救指令，也不會呼叫綠界。

DEV-7 已補上拒絕結果的辨識。原 `evidence.ts` 的 `classifyPaymentRecoveryEvidence`（基準版本第 9768 與 9878 行）只認得舊代碼 `payment_recovery_provider_not_provisioned`。拿正式環境現在的拒絕回應去判定，會得到 `invalid_retry_capture_receipt`。這不是退步：修正前正式接線的回應是 `PAYMENT_RECOVERY_NOT_AVAILABLE`，判定器同樣不認得。`SR-LIVE-FINANCE-001-DEV-6` 不得修改 `tests/e2e/system-remediation/sr-live-finance-001/`，所以只列出位置。

## 6. 驗收項對照（`SR-LIVE-FINANCE-001-DEV-2`）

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

## 7. 驗收項對照（`SR-LIVE-FINANCE-001-DEV-3`）

- 基準：`origin/dev` `232a515a08f3281b130d8d50f2669bde7b2752af`，包含 `df03e0ee414e5518c4c927b48311fbb2b68b70f7`。開工時 `dev` 上沒有 Stage 收據轉換程式，也沒有同範圍的 PR
- 程式碼提交：`8252cd9c4985a26bcc66a294e3c55cab5f8b1d4a`，下表是這個版本的結果。其後只有本文件的變更，最終候選 SHA 以交審紀錄為準
- 環境：開發 VM，Node v22.23.2，2026-12-24，不需要瀏覽器。工作樹共用的 `node_modules` 中 `vitest`、`tsx`、`eslint` 等連結已失效，因此在路徑不含任務名的獨立複本執行，依賴以離線方式安裝在該複本內，沒有在工作樹安裝

| 指令                                                                                           | 輸入                               | 結果                                                              | 退出碼 |
| ---------------------------------------------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------- | ------ |
| `pnpm exec vitest run tests/unit/system-remediation/sr-live-finance-001/stage-receipt.test.ts` | 去識別測資                         | 61 通過                                                           | 0      |
| `pnpm exec vitest run tests/unit/system-remediation/sr-live-finance-001/load-evidence.test.ts` | 測試自建                           | 17 通過。原有 16 個沒有修改                                       | 0      |
| `pnpm exec vitest run tests/unit/system-remediation/sr-live-finance-001/evidence.test.ts`      | 既有測試                           | 141 通過                                                          | 0      |
| `npx eslint --max-warnings=0`（本任務兩個目錄）                                                | 不適用                             | 無錯誤                                                            | 0      |
| `npx tsc -p <窄範圍設定> --noEmit`（本任務兩個目錄）                                           | 不適用                             | 無錯誤。全庫型別檢查由 hosted CI 執行                             | 0      |
| `pnpm exec playwright test -c playwright.system-remediation.config.ts sr-live-finance-001`     | 不提供                             | 4 失敗、0 略過，列出缺件                                          | 1      |
| 同上                                                                                           | 三份真實收據，各配自己的候選 SHA   | 各 4 失敗、0 略過，列出第 4.2、4.3 節的缺件                       | 1      |
| 同上                                                                                           | `47441559851` 的收據配 `b45c456d…` | 4 失敗、0 略過，四鍵都列出 `stage_receipt_candidate_sha_mismatch` | 1      |

完整輸出在開發 VM 的 `.local/sr-live-finance-001-dev-3-20261224/`（`before/`、`after/`、`formal/`、`checks/`、`mutations.txt`、`harness/`）。

| 本卡驗收項                                   | 位置                                              | 舊版 → 本版結果                                                                                                                                                         |
| -------------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 真實格式測資修正前無法判讀，修正後可逐項判讀 | `buildStageReceipt`、`is unreadable as a bundle…` | 三份真實收據在舊版都得到 `invalid_bundle_schema` 與 `missing_scenario:success`，本版列出逐項結果。測資與三份真檔比對 483 個值相同、0 處差異，經入口的輸出與真檔完全相同 |
| 只搬移，不補值                               | `SUCCESS_FIELDS`、`moves %s as recorded…`         | 39 個欄位逐一換成標記值並逐一移除：有就照搬，沒有就列為缺件                                                                                                             |
| 最多只算 `success`                           | `fills only the success scenario…`                | 其餘三個情境維持 `missing`。收據沒有扣款紀錄時，連 `success` 也不填                                                                                                     |
| SHA 不同、執行失敗、收據被扣留都拒絕         | `convertStageReceipt`、`Stage receipt: refusals`  | 各有負向測試，四鍵都是 `rejected`。執行失敗含六種情況                                                                                                                   |
| 退款不得代替其他回執                         | `a refund is only a refund`                       | 有無退款，發卡行、支付補救與 ERP 都同樣缺件                                                                                                                             |
| 收據編號、雜湊與缺件表                       | 第 4 節                                           | 已列出，含一筆沒有成品的失敗執行                                                                                                                                        |
| 四鍵不成立，正式指令非零離開                 | 上表後三列、`Stage receipt: acceptance entry`     | 四鍵都沒有通過，退出碼 1                                                                                                                                                |
| 判定規則與既有測試不放寬                     | `evidence.ts`、`evidence.test.ts`                 | 兩檔相對基準沒有差異                                                                                                                                                    |
| Gemini 獨審、CI、合併 dev                    | 交審紀錄                                          | 待執行，由交審後的流程記錄                                                                                                                                              |

另外暫時改壞轉換與載入程式 27 種方式，例如補上幣別、以日誌代替金流商結果、忽略失敗步驟、不檢查 SHA，每一種都有測試失敗；未改動的對照組全部通過。改動只在複本內，沒有留在版本中。

交審前自查修正一處：退款步驟存在但沒有記錄退款後狀態時，初版會改用退款前的狀態，等於補值。現在列為缺件。

## 8. 驗收項對照（`DEV-FIX-DA6F4B60F1876174`）

- 基準：`origin/dev` `83db0860580ae1c937caebb55ac47373b1af1e49`，包含 `9d16482a3193d938e666843fd082ff0f840ddf0b`
- 程式碼提交：`a849fa9981af0f858c442fa13d4ef0743ca35c7b`，下表是這個版本的結果。其後只有本文件的變更，最終候選 SHA 以交審紀錄為準
- 環境：開發 VM 的任務工作樹，Node v22.23.2，2026-12-24。沒有呼叫綠界，也沒有啟動瀏覽器或服務
- 「修正前」是同一份測試搭配基準版本的 `evidence.ts`

| 指令                                                                                                              | 修正前                     | 修正後                                | 修正後退出碼 |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------- | ------------ |
| `vitest run …/sr-live-finance-001/stage-receipt.test.ts`                                                          | 2 失敗、72 通過，退出碼 1  | 74 通過                               | 0            |
| `vitest run …/sr-live-finance-001/evidence.test.ts`                                                               | 1 失敗、141 通過，退出碼 1 | 142 通過                              | 0            |
| `vitest run …/sr-live-finance-001/load-evidence.test.ts`                                                          | 17 通過                    | 17 通過                               | 0            |
| `eslint --max-warnings=0`（本任務兩個目錄）                                                                       | 未執行                     | 無錯誤                                | 0            |
| `tsc -p <窄範圍設定>`（本任務兩個目錄）                                                                           | 未執行                     | 無錯誤。全庫型別檢查由 hosted CI 執行 | 0            |
| `playwright test -c playwright.system-remediation.config.ts sr-live-finance-001/live-finance.spec.ts`，不提供輸入 | 4 失敗，退出碼 1           | 4 失敗，代碼相同                      | 1            |
| 同上，三份真實收據各配自己的候選 SHA                                                                              | 各 4 失敗，退出碼 1        | 各 4 失敗，代碼相同                   | 1            |

修正前的 3 個失敗都是因為多了 `pax_source_step_mismatch`。

| 本卡驗收項                                                  | 位置                                                                                       | 結果                                                                     |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| `false` 且其他條件不變時不再產生 `pax_source_step_mismatch` | `correlates a real successful receipt…`                                                    | 測資與三份真實收據補滿缺欄後，修正前都只剩這個代碼，修正後都沒有拒絕代碼 |
| `true` 的既有正例仍通過                                     | `still accepts a bind response that carries an operation key`、`evidence.test.ts` 既有案例 | 通過                                                                     |
| 非布林值仍拒絕                                              | `refuses the non-boolean operationKey_present %j`、`accepts either boolean…`               | `null`、字串、數字、陣列、物件共 8 種都拒絕                              |
| 步驟失敗、端點、HTTP 狀態、3DS 網域不符仍拒絕               | `still refuses a bind step %s`                                                             | 四種都在 `false` 的收據上單獨驗證，代碼完全相符                          |
| 缺欄仍列為缺件且不補值                                      | `NEVER_RECORDED`、`lists what the recorder never saves…`                                   | 既有案例未改且通過。`stage-receipt.ts` 沒有修改                          |
| 四個驗收鍵維持未通過，正式指令非零結束                      | 上表最後兩列                                                                               | 四鍵都沒有通過，退出碼 1                                                 |
| 不改會觸發測試站交易的四個路徑                              | 變更檔案清單                                                                               | 只改 `evidence.ts`、兩個測試檔與本文件                                   |
| Gemini 獨審、CI、合併 dev                                   | 交審紀錄                                                                                   | 待執行，由交審後的流程記錄                                               |

另外暫時改壞判定器 8 種方式，包含還原舊判斷、不檢查型別、放行 `null`、只接受 `false`，以及分別拿掉步驟狀態、端點、HTTP 狀態與 3DS 網域檢查。每一種都有測試失敗，未改動的對照組全部通過。改動只在測試載入時套用，沒有寫入檔案。

完整輸出與重跑腳本在開發 VM 的 `.local/dev-fix-da6f4b60f1876174-20261224/`（`before/`、`after/`、`checks/`、`real-*.txt`、`mutations.txt`、`harness/`）。

## 9. 驗收項對照（`PAX-PAYMENT-CORE-20261009-DEV-2`）

- 基準：`origin/dev` `72f78fb581dfb9eabaeeb2887ebf7a0b425892e3`，已包含 `dbba245f527c3625ce0b8d84aae3f99f0d5f886e`。開工時 `dev` 尚無本卡修正。
- 環境：開發 VM 的任務工作樹，Node v22.23.2，2026-12-24。離線檢查未呼叫綠界、未啟動瀏覽器或 PostgreSQL；未修改 `sr-live-finance-001/evidence.ts`、`.github/workflows/psp-sandbox-acceptance.yml` 或產品碼。
- **不宣告任何驗收鍵通過**：`authorized_financial_sandbox`、`issuer_eligibility_receipts`、`payment_recovery_reconciliation`、`live_candidate_sha` 與原卡 `PAX-PAYMENT-CORE-20261009` 的外部條件均維持待驗；正式扣款政策、通知期限與合法通知路由、部分退款規則、實體手機推播、正式特店證據仍留原卡。

### 9.1 前查：run `47519622642` 與 workflow 語法

- `.github/workflows/psp-sandbox-acceptance.yml` 經 PyYAML 驗證語法有效、workflow 狀態為 `active`，且與成功 run `47441559851`（`c3b97066e17a6db4a5ec1c8f8750b49b4e1ad30b`）及 `31079e707f42ad186b1916d955ecb1327ba35cd9` 完全逐字相同。
- run `47519622642` 沒有任何 job，原因是它由 `github-actions[bot]` 透過 `hourly-promote.yml` 開立的 `PR #3615`（`auto-promote: publish/v2026.12.05.0 → main`）觸發：同一 commit 的 6 個 `pull_request` workflow（`47519622597`、`47519622642`、`47519622534`、`47519622689`、`47519622662`、`47519622758`）皆停在 0 job，並於 `2026-12-05T12:53:58Z`（PR #3615 inline merge `12:53:57Z` 後 1 秒）同時標記失敗，符合 `hourly-promote.yml:303` 所述 `GITHUB_TOKEN` PR 事件限制。對 `dev` 的一般 PR 會正常執行 `ecpay-stage-sandbox`。

### 9.2 補記欄位與轉換規則

| 欄位                                                           | 來源                                                                                                                                                                            |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `productOrder.currency`                                        | `passenger.payment_charge_records.currency`（並斷言與 `billing.multi_taxi_passenger_payments.currency` 相同）                                                                   |
| `callbackDelivery.replayCount`                                 | 步驟 `07_bound_card_masked` 實際送出的綁卡回呼重送請求計數（`/ecpay/order-result`、`/ecpay/callback`、`/3ds-complete` 各一次，共 `3`）                                          |
| `paymentOutcome.status`、`paymentOutcome.errorCode`            | `product-order-harness.ts` 的 `observeProviderCapture` 以 `Proxy` 唯讀觀察 `provider.capture` 實際回傳，原樣回傳與拋錯，不使用扣款日誌 `outcome`                                |
| `paymentOutcome.readbackCount`、`paymentOutcome.nextOperation` | `inspectDatabaseState` 補讀 `passenger.payment_charge_records` 的 `readback_count` 與 `next_operation`（V0115 第 61、62 行）                                                    |
| `refund.refundIdempotencyKey`、步驟 09 `refundIdempotencyKey`  | `passenger.payment_idempotency_keys` 實際 `operation = 'refund'` 且 `entity_id = productOrderId` 的列                                                                           |
| 扣款回應金額欄位                                               | `maskedResponseFields` 僅在 `includeCaptureAmountFields: true`（`createRecordingFetch` 限 `/Merchant/CreatePaymentWithCardID`）時加記 `responseAmountFieldNames`（符合 `/amount | amt/i`的鍵名路徑，無則記`"none"`）與官方欄位 `tradeAmt`／`amount`，**絕不**改名寫入 `totalAmount`，也不影響 `QueryTrade`／`DoAction` 的既有遮罩契約 |

`stage-receipt.ts` 調整：`FieldMove` 支援 `allowNull: true`；`paymentOutcome.errorCode`、`paymentOutcome.nextOperation` 與 `refundRecord` 中可為空值的欄位在**明確記錄為 `null`** 時保留並視為已記錄，**省略（`undefined`）** 時仍列為缺件。`refundRecord` 只有在 `acceptance.refund_recorded === true` 且必要欄位齊備（含 `refundIdempotencyKey`）時才填入，否則維持 `null` 並列出缺件。`calls.08_capture_with_card_id.totalAmount` 維持原規則，不以請求金額、帳本金額或 `tradeAmt`／`amount` 代入。

### 9.3 判定器對扣款回應金額欄位的處理結果

- 綠界「站內付 2.0」`CreatePaymentWithCardID` 在 `DEV-2` 同版 Stage 收據（run `51675997274`／成品 `17805410991`）實測回傳 `responseAmountFieldNames="CardInfo.Amount,OrderInfo.TradeAmt"`、`tradeAmt="85"`、`amount="85"`，不含 `TotalAmount`。
- 已於 `PAX-PAYMENT-CORE-20261009-DEV-3` 完成判定器與轉換程式同步修正（見第 9.6 節），不再保留「另開開發卡」或「判定器未改」狀態。

### 9.4 離線檢查結果

| 指令                                                                                                     | 修正前                    | 修正後                                   | 修正後退出碼 |
| -------------------------------------------------------------------------------------------------------- | ------------------------- | ---------------------------------------- | ------------ |
| `vitest run tests/e2e/pax-psp-sandbox/product-order-stage-flow.test.ts`                                  | 3 失敗、4 通過、1 略過，1 | 7 通過、1 略過（`hostedPaymentEnabled`） | 0            |
| `vitest run tests/unit/system-remediation/sr-live-finance-001/stage-receipt.test.ts`                     | 7 失敗、76 通過，1        | 83 通過                                  | 0            |
| `vitest run tests/unit/system-remediation/sr-live-finance-001/evidence.test.ts`                          | 未變動（既有 142）        | 142 通過                                 | 0            |
| `vitest run tests/unit/system-remediation/sr-live-finance-001/load-evidence.test.ts`                     | 未變動（既有 17）         | 17 通過                                  | 0            |
| `npx eslint --max-warnings=0`（6 個修改之 `.ts` 檔）                                                     | 未執行                    | 無錯誤                                   | 0            |
| `npx tsc -p <窄範圍設定> --noEmit`（6 個修改之 `.ts` 檔）                                                | 未執行                    | 無錯誤（全庫型別檢查由 hosted CI 執行）  | 0            |
| `npx prettier --check`（7 個修改檔）                                                                     | 未執行                    | 通過                                     | 0            |
| Playwright 正式入口判讀 3 份舊真實 Stage 收據（`15897292449`、`15896255332`、`14791603165`，各配原 SHA） | 皆 4 失敗，退出碼 1       | 皆 4 失敗、0 略過，仍列出原 8 項缺件     | 1            |

修正中曾發現若在所有 ECPay 呼叫預設加記 `responseAmountFieldNames`，會破壞 `evidence.test.ts` 5 個對 `QueryTrade`／`DoAction` `fields` 的精確斷言（及 `QueryTrade` 遮罩省略語意）；改以 `includeCaptureAmountFields` 限縮於 `/Merchant/CreatePaymentWithCardID` 後，全部 242 個 `sr-live-finance-001` 單元測試通過且未改動 `evidence.test.ts`。

離線輸出位於開發 VM 的 `.local/pax-payment-core-20261009-dev-2-20261224/`（`before/`、`after/`、`checks/`）。

### 9.5 同版 Stage 收據（不進版本庫）

PR #4569 候選 `90e2e4abd34219f76979c4946660d3c196a826ff`（已合併為 `3f41e05609930be387abcdd449c74c53f579ee1f`）由 `psp-sandbox-acceptance.yml` 產出同版 Stage 收據，保存於開發 VM `.local/pax-payment-core-20261009-dev-2-20261224/stage-run-51675997274/`（未進版本庫）。

| 項目                                         | 數值／驗證結果                                                                                                       |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Workflow／Run／Attempt／Job                  | `psp-sandbox-acceptance.yml`／run `51675997274`／attempt `1`／job `159739591292`（`success`）                        |
| 成品 ID                                      | `17805410991`（`pax-psp-sandbox-evidence-90e2e4abd34219f76979c4946660d3c196a826ff-51675997274-1`）                   |
| `candidate.json`／`run-status.json` 候選 SHA | `90e2e4abd34219f76979c4946660d3c196a826ff`                                                                           |
| `artifact-17805410991.zip` sha256            | `d5504050a5a7d2daa1a3984b159444862e92be017f50952a4e0ee98d187942c3`（與 GitHub digest 相符）                          |
| `extracted/evidence.json` sha256             | `4e4e84c9b7c4a2c33caf6ffdbb7463abef4cd8b1235a59b4ce3ab69cf120b923`                                                   |
| `extracted/run-status.json` sha256           | `df57c876e5d515cdfdb3ab6fdcb86e37537e177f1b03d468213bf146a0567916`                                                   |
| `extracted/candidate.json` sha256            | `67a1b7e38fb5e01bbd9fb64dd037c5ec92f614f712b27e5f80e1a1e886299f22`                                                   |
| `run-status.json` 狀態與解綁                 | `satisfied: true`、`stage_card_unbound: true`、`stage_card_unbound_via_product_controller: true`                     |
| `08_capture_with_card_id` 實際欄位           | `responseAmountFieldNames: "CardInfo.Amount,OrderInfo.TradeAmt"`、`tradeAmt: "85"`、`amount: "85"`、無 `totalAmount` |

### 9.6 `PAX-PAYMENT-CORE-20261009-DEV-3` 修正與重判結果

- 基準：`origin/dev` `297b68ab90b81e3faf5a26b6ded36f7f28afef5a`（已包含 `3f41e05609930be387abcdd449c74c53f579ee1f`）。
- 環境：開發 VM 的任務工作樹，Node v22.23.2，2026-12-25。沒有修改會觸發 Stage 的四個路徑，沒有新增 Stage 執行，沒有修改產品碼、憑證、`KNOWN_FIXED_SCHEMA_KEYS` 或綁卡／退款／查詢金額規則；正式 Playwright 入口以 `PLAYWRIGHT_BROWSERS_PATH=/nonexistent` 執行，確認不啟動瀏覽器。
- 證據目錄：開發 VM `.local/pax-payment-core-20261009-dev-3-20261225/`（`before/`、`after/`、`checks/`、`formal-eval/`）。

#### 修正摘要

1. `tests/e2e/system-remediation/sr-live-finance-001/evidence.ts`：新增並匯出 `extractCaptureResponseAmounts(fields)`（單一共用規則）：`totalAmount` 維持為既有主要金額；`tradeAmt` 僅在 `responseAmountFieldNames` 唯一將葉鍵 `TradeAmt` 指向 `OrderInfo.TradeAmt` 時可作為主要金額；`amount` 僅在葉鍵 `Amount` 唯一指向 `CardInfo.Amount` 時作交叉核對，不能單獨成立。每個可採用值皆以既有 `parseWholeTwdScalar` 解析並比對 `expectedTwd`，任一不符或成功扣款無主要金額仍回 `ledger_amount_mismatch`。
2. `tests/e2e/system-remediation/sr-live-finance-001/stage-receipt.ts`：`CAPTURE_CALL_FIELDS` 改呼叫 `extractCaptureResponseAmounts(fields).hasPrimaryAmount` 判斷缺件，並透過 `readSingleCallFields` 維持唯一匹配語意；原始欄位照搬，不把 `tradeAmt` 改名成 `totalAmount`。
3. `tests/unit/system-remediation/sr-live-finance-001/stage-receipt.test.ts`：直接取代舊的只認 `totalAmount` 測試期望為新規則，並補齊五種負例（金額不符、兩欄矛盾、小數或文字、來源名稱缺漏、只有 `amount`）及歧義 `Amount` 搭配有效 `OrderInfo.TradeAmt` 案例。
4. `tests/unit/system-remediation/sr-live-finance-001/evidence.test.ts`：新增 `EE.` 區塊直接驗證 `evaluateSrLiveFinanceEvidence` 的正負例，並保留查詢／退款 `totalAmount` 不符與去識別外洩掃描回歸斷言。

#### 正式入口判讀對照（`playwright.system-remediation.config.ts` 與 `load-evidence.ts`）

| 收據／候選 SHA                                   | `PW`／`load` 退出碼        | `items.scenarios.success`                                                                                       | `items.refund`                  | `gates.payment_recovery_reconciliation` | 四鍵與原卡兩鍵狀態 |
| ------------------------------------------------ | -------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------- | --------------------------------------- | ------------------ |
| `51675997274`（DEV-2，`90e2e4ab…`，**修正前**）  | `1`／`3`                   | `rejected`（`ledger_amount_mismatch`、`stage_receipt_field_missing:calls.08_capture_with_card_id.totalAmount`） | `stage_refund_receipt_recorded` | `rejected`                              | 全部未通過         |
| `51675997274`（DEV-2，`90e2e4ab…`，**修正後**）  | `1`（4 失敗、0 略過）／`3` | `correlated_offline`（`codes: []`）                                                                             | `stage_refund_receipt_recorded` | `missing_evidence`                      | 全部未通過         |
| `15897292449`（舊收據，`c3b97066…`，**修正後**） | `1`（4 失敗、0 略過）／`3` | `rejected`（仍含 `ledger_amount_mismatch` 與原 8 項缺件，含 `calls.08_capture_with_card_id.totalAmount`）       | `not_recorded`                  | `rejected`                              | 全部未通過         |
| `15896255332`（舊收據，`b45c456d…`，**修正後**） | `1`（4 失敗、0 略過）／`3` | 同 `15897292449`                                                                                                | `not_recorded`                  | `rejected`                              | 全部未通過         |
| `14791603165`（舊收據，`2c0ac440…`，**修正後**） | `1`（4 失敗、0 略過）／`3` | 同 `15897292449`                                                                                                | `not_recorded`                  | `rejected`                              | 全部未通過         |

DEV-2 收據 `51675997274` 重判後的剩餘代碼：

- `state`: `rejected`、`passed`: `false`、`inputCodes`: `[]`
- `rejectionCodes`: `missing_sandbox_authorization`、`incomplete_payment_scenarios`（已無 `ledger_amount_mismatch`，亦無 `deidentification_leak_detected`）
- `authorized_financial_sandbox`（`rejected`）：`missing_sandbox_authorization`、`external_live_sandbox_authorization_unverified_offline`
- `issuer_eligibility_receipts`（`missing_evidence`）：`issuer_eligibility_receipt_missing`、`issuer_vendor_contract_undefined_in_repo`
- `payment_recovery_reconciliation`（`missing_evidence`）：`missing_scenario:declined`、`missing_scenario:timeout`、`missing_scenario:duplicate_callback`、`refund_query_trade_lifecycle_unrecorded_by_masker`、`payment_recovery_receipt_missing`、`erp_provider_contract_undefined_in_repo`、`erp_reconciliation_receipt_missing`
- `live_candidate_sha`（`missing_evidence`）：`missing_sandbox_authorization`、`external_live_run_sha_unverified_offline`

**Stage 測試站收據不能代替正式特店、實體手機或人工決議**；四個 `SR-LIVE-FINANCE-001` 金流驗收鍵與原卡 `PAX-PAYMENT-CORE-20261009` 的兩鍵均不得標示通過。合併 `dev` 後須將完整合併 SHA、收據編號（`51675997274`／成品 `17805410991`）與上述剩餘缺件回報 `PAX-PAYMENT-CORE-20261009`（由 Claude2 依兩鍵獨立核對）與 `SR-LIVE-FINANCE-001`。

#### `AI_COLLABORATION_GUIDE.md` §0.7 驗收對照

| Finding／驗收項                | 原始碼依據與修改位置                                                                                                                                               | 舊版重現 → 修正版結果                                                                                                                                         | 命令、退出碼、執行版本與證據位置                                                             | 未驗項與具體限制                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------- |
| 基準 SHA 與前置核對            | `origin/dev` `297b68ab90b81e3faf5a26b6ded36f7f28afef5a`                                                                                                            | 確認含 `3f41e05609930be387abcdd449c74c53f579ee1f` 且金額判定尚未修正                                                                                          | `git merge-base --is-ancestor`，退出碼 `0`                                                   | 無                                 |
| DEV-2 Stage 收據核對           | `.local/pax-payment-core-20261009-dev-2-20261224/stage-run-51675997274/`                                                                                           | 已核對 run `51675997274`／成品 `17805410991`／SHA-256／`satisfied: true`／已解綁／`CardInfo.Amount,OrderInfo.TradeAmt`                                        | 第 9.5 節雜湊表                                                                              | 原始收據留 `.local/`，不進版本庫   |
| TDD 紅燈與單一共用扣款金額規則 | `evidence.ts`（`extractCaptureResponseAmounts`）、`stage-receipt.ts`（`CAPTURE_CALL_FIELDS`、`readSingleCallFields`）、`stage-receipt.test.ts`、`evidence.test.ts` | 修正前 `stage-receipt.test.ts` 8 失敗／96 通過（exit `1`）、`evidence.test.ts` 2 失敗／143 通過（exit `1`） → 修正後三檔 266 通過／0 失敗／0 略過（exit `0`） | `before/*.txt`、`after/vitest-all.txt`（`--fileParallelism=false`，`vitest` exit `0`）       | hosted CI 完整回歸待交審後觸發     |
| ESLint 與窄範圍型別檢查        | 本卡 5 個 `.ts` 檔（含 `load-evidence.test.ts`）                                                                                                                   | 通過，0 錯誤、0 警告                                                                                                                                          | `checks/eslint.txt`／`checks/eslint-final.txt`（exit `0`）、`checks/tsc.txt`（exit `0`）     | 全庫型別檢查由 hosted CI 執行      |
| 四份真實收據正式入口判讀       | `playwright.system-remediation.config.ts`、`live-finance.spec.ts`、`load-evidence.ts`                                                                              | DEV-2 `success` 由 `rejected` 變 `correlated_offline`（exit `1`／`3`）；三份舊收據維持 `rejected` 並含 `ledger_amount_mismatch` 與原缺件（exit `1`／`3`）     | `formal-eval/pw-*.txt`、`formal-eval/load-*.json`（`PLAYWRIGHT_BROWSERS_PATH=/nonexistent`） | 四鍵與原卡兩鍵均維持未通過         |
| 邊界保護與不重跑 Stage         | `git diff --name-only origin/dev`                                                                                                                                  | 僅變更 `write_scopes` 內 5 檔，未改四個 Stage 觸發路徑、產品碼、leak scan 或綁卡／退款／查詢金額規則                                                          | 交審前核對 `git diff --name-only origin/dev`                                                 | 正式特店、實體手機與人工決議留原卡 |

## 10. 驗收項對照（`SR-LIVE-FINANCE-001-DEV-5`）

- 基準：`origin/dev` `70824dbda88fce730f54798212899bf73da0dbfd`，已包含 `6ecbb2a44b85ea446fc8cf70f269c962796aa8b9` 與 `2ce1cdeb79d1f382c9dd56c274dcaa7984af7655`。開工時入口只能轉換 `success`。
- 環境：開發 VM 的任務工作樹，Node v22.23.2，2026-12-25。沒有觸發 Stage，沒有修改 `evidence.ts`、`tests/e2e/pax-psp-sandbox/`、工作流或產品程式。
- 證據目錄：開發 VM 主工作目錄的 `.local/sr-live-finance-001-dev-5-20261225/`（`before/`、`after/`、`checks/`、`harness/`）。
- **不宣告任何驗收鍵通過。**

### 10.1 正式入口對真實收據的結果

```bash
DRTS_LIVE_FINANCE_EVIDENCE_PATH=.local/sr-live-finance-001-dev-5-20261225/artifact-17825704485 \
DRTS_LIVE_FINANCE_CANDIDATE_SHA=8bf05b5235ea1f04f815ebed98b72b5a3f57d756 \
pnpm exec playwright test -c playwright.system-remediation.config.ts sr-live-finance-001/live-finance.spec.ts
```

上方指令的 `.local/` 是主工作目錄的路徑，在其他工作樹執行時請改用絕對路徑。修正後 4 失敗、0 略過，退出碼 `1`；`load-evidence.ts` 子程序退出碼 `3`（已判定、未通過）。`inputCodes` 為空。

| 情境                 | 修正前（提交目錄） | 修正前（單獨提交該檔） | 修正後的狀態         | 修正後的剩餘代碼                                                                                                                                                                                                                                                |
| -------------------- | ------------------ | ---------------------- | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `success`            | 缺件               | `correlated_offline`   | `correlated_offline` | `refund_query_trade_lifecycle_unrecorded_by_masker`                                                                                                                                                                                                             |
| `declined`           | 缺件               | 拒收，缺件             | `correlated_offline` | 無                                                                                                                                                                                                                                                              |
| `timeout`            | 缺件               | 拒收，缺件             | `rejected`           | `ledger_status_mismatch`、`pax_source_step_mismatch`、`timeout_readback_capture_contract_violation`、`refunded_ledger_missing_refund_receipt`、`refund_query_trade_lifecycle_unrecorded_by_masker`、`capture_readback_trade_status_source_unrecorded_by_masker` |
| `duplicate_callback` | 缺件               | 拒收，缺件             | `rejected`           | `ledger_status_mismatch`、`pax_source_step_mismatch`、`duplicate_callback_contract_violation`、`refunded_ledger_missing_refund_receipt`、`refund_query_trade_lifecycle_unrecorded_by_masker`                                                                    |

修正前提交目錄的代碼是 `evidence_file_unreadable`，單獨提交後三份的代碼是 `stage_receipt_run_not_successful`，退出碼都是 `3`。

| 驗收鍵                            | 狀態               | 不屬於情境的剩餘代碼                                                                                                |
| --------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `authorized_financial_sandbox`    | `rejected`         | `missing_sandbox_authorization`、`external_live_sandbox_authorization_unverified_offline`                           |
| `issuer_eligibility_receipts`     | `missing_evidence` | `issuer_eligibility_receipt_missing`、`issuer_vendor_contract_undefined_in_repo`                                    |
| `payment_recovery_reconciliation` | `rejected`         | `payment_recovery_receipt_missing`、`erp_provider_contract_undefined_in_repo`、`erp_reconciliation_receipt_missing` |
| `live_candidate_sha`              | `missing_evidence` | `missing_sandbox_authorization`、`external_live_run_sha_unverified_offline`                                         |

### 10.2 `AI_COLLABORATION_GUIDE.md` §0.7 驗收對照

| Finding／驗收項                                     | 原始碼依據與修改位置                                                                      | 舊版重現 → 修正版結果                                                                                          | 命令、退出碼、執行版本與證據位置                                                                                                | 未驗項與具體限制                                            |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 基準與是否已有人做過                                | `stage-receipt.ts` 原 `convertStageReceipt` 只產生 `success`                              | 基準含兩個指定提交；四種情境尚未支援，繼續施作                                                                 | `git merge-base --is-ancestor`，兩次都是退出碼 `0`                                                                              | 無                                                          |
| 四種收據是否同一次執行                              | run `51726694004` 的四份收據                                                              | 候選 SHA、run、attempt 相同，沒有缺任何一份                                                                    | 第 4.1 節雜湊表                                                                                                                 | 無                                                          |
| 先寫失敗測試                                        | `stage-receipt.test.ts`，提交 `981ce757a6a721fa678127298ed16cf9f0b0bdab`                  | 舊程式 60 失敗、1 通過；通過的一項只檢查測試資料能被錄製程式接受                                               | `before/unit-dev5.txt`，退出碼 `1`                                                                                              | 無                                                          |
| 四份收據一起判定                                    | `stage-receipt.ts` `convertStageReceipts`、`load-evidence.ts` `readStageReceiptDirectory` | 真實收據：四個情境都進入判定，結果見第 10.1 節                                                                 | `after/directory.json`、`after/entry.txt`                                                                                       | `timeout`、`duplicate_callback` 受第 5.2 節缺陷一影響而被拒 |
| SHA、run、attempt 任一不同就拒絕                    | `stage-receipt.ts` `SET_IDENTITY`、`refuseSet`                                            | 四個情境各自換成不同值或拿掉值，都以固定代碼拒絕整組                                                           | `stage-receipt.test.ts`，見下方單元測試列                                                                                       | 無                                                          |
| 缺少、重複、被扣留                                  | `refuseReceipt`、`refuseSet`                                                              | 四個情境各有測試；其他情境不會補上                                                                             | 同上                                                                                                                            | 被扣留的檔案沒有情境名稱，只能列出整組被拒                  |
| 收據沒有的欄位                                      | `SCENARIO_FIELDS`、`CAPTURE_CALL_FIELDS`、`stage_receipt_field_missing:<情境>:<欄位>`     | 逐欄改成 `null` 與刪除，都只列出該路徑                                                                         | 同上                                                                                                                            | 真實收據沒有缺欄位；錄製時沒有保存的資料見第 4.4 節         |
| `refund_query_trade_lifecycle_unrecorded_by_masker` | `maskedResponseFields`、`classifyRefundCalls`                                             | 四種關帳狀態的輸出相同                                                                                         | `harness/refund-slot-repro.mts`、`checks/evaluator-repro.txt`                                                                   | 需要修改錄製程式並取得新收據，不在本卡範圍                  |
| 判定器規則沒有放寬                                  | `evidence.ts` 沒有修改                                                                    | 沙盒授權、發卡行、支付補救、ERP 的缺件照列                                                                     | `git diff --stat origin/dev -- tests/e2e/system-remediation/sr-live-finance-001/evidence.ts tests/e2e/pax-psp-sandbox` 沒有輸出 | 兩個判定器缺陷交 Supervisor 另行安排                        |
| 單元測試                                            | 三個測試檔                                                                                | `stage-receipt.test.ts` 170 通過、`load-evidence.test.ts` 17 通過、`evidence.test.ts` 145 通過；0 失敗、0 略過 | `vitest run`，退出碼 `0`；`checks/unit-stage.txt`、`checks/unit-rest.txt`                                                       | 無                                                          |
| 測試是否真的會失敗                                  | 暫時改壞兩個程式檔 44 種方式，改動只在測試載入時套用                                      | 44 種都有測試失敗，未改動的對照組全部通過                                                                      | `checks/mutants.txt`、`harness/mutants.mts`                                                                                     | 不含正式入口的兩個子程序測試                                |
| 測試資料是否符合真實收據                            | `stage-receipt.test.ts` 的收據產生函式，由錄製程式本身寫檔                                | 共有欄位的型別全部相同；數值只有識別碼、時間與說明文字不同                                                     | `checks/shape.txt`                                                                                                              | 測試資料沒有收錄綁卡前段的步驟                              |
| eslint 與型別檢查                                   | 五個 `.ts` 檔                                                                             | eslint 無錯誤；窄範圍與全庫型別檢查都是 0 個錯誤                                                               | 三項退出碼都是 `0`；`checks/eslint.txt`、`checks/tsc-narrow.txt`、`checks/tsc-root.txt`                                         | 無                                                          |
| 去識別                                              | 本文件與所有輸出                                                                          | 沒有卡號、權杖或完整交易編號                                                                                   | `checks/leak-scan.txt`                                                                                                          | 無                                                          |
| Claude 獨審、CI、合併 dev                           | 交審紀錄                                                                                  | 待執行                                                                                                         | 待執行                                                                                                                          | 由交審後的流程記錄                                          |

## 11. 驗收項對照（`SR-LIVE-FINANCE-001-DEV-6`）

- 基準：`origin/dev` `e3df95239adc4ac52b04f30deca53d6e512bdc99`，已包含 `52054c86d13c40544545ae588b71a5a18c6f83d2` 與 `ee2ba3e2f056e84b12fd101d63c3bf94fb89ad07`。基準上除了 `V0060` 的欄位預設值，沒有任何程式寫入 `available_actions`，也沒有同類修正。
- 目前已同步 `origin/dev` `edf4021fa9f5243fccefa7bddc14c5e4fa9d4ce4`（含 PR #4726）。重查後仍沒有程式寫入 `available_actions`。同步帶入的都是語音與文件驗收的檔案，沒有改到本卡的檔案。
- 環境：開發 VM 的任務工作樹，2026-12-25 與 2026-12-26；另有 GitHub Actions 的 CI。VM 上的 PostgreSQL 是一次性容器（postgis 16-3.4），結構由正式的 `db-apply.sh` 套用全部 migration 產生。沒有觸發 Stage，沒有部署。
- 證據目錄（主工作區）：`.local/sr-live-finance-001-dev-6-20261225/`（下表稱「證據一」）與 `.local/sr-live-finance-001-dev-6-20261226/`（「證據二」）；同步 `edf4021fa9` 後的重跑結果與 hosted 日誌在證據二的 `resync-edf4021fa9/`。
- hosted CI：run `51880887934`，前一個候選 `512b8780c9659048ea22195e2c2dcc6de161c87b`，測的是它與 dev 的合併結果 `c064e834510729e6e2c731d41f83cd71a05f7c19`。本卡的程式與測試在那之後沒有再修改，只同步 dev 並更新本文件。新候選的 CI 由交審後的流程記錄，不以這次結果代替。
- **不宣告任何驗收鍵通過。**

### 11.1 問題與修正

後台付款例外頁的動作原本來自 `billing.multi_taxi_passenger_payments.available_actions`。沒有程式寫過這個欄位，所以每一筆真實的失敗付款都沒有可用動作，直接呼叫 API 也只會得到 `409 PAYMENT_RECOVERY_NOT_AVAILABLE`。

現在由伺服器依付款狀態、待處理作業與補救元件判定，查詢與執行共用同一個函式。欄位保留、不再讀取，沒有新增 migration。停用代碼的完整順序見 [`audit-recovery-providers-20261002.md`](../audit-recovery-providers-20261002.md) 第 1 節。

| 付款狀態                                 | 人工補救                                           | 重新扣款                                      |
| ---------------------------------------- | -------------------------------------------------- | --------------------------------------------- |
| 失敗，沒有待處理的自動作業               | 可執行                                             | 停用，`payment_recapture_policy_not_approved` |
| 結果不明，系統仍會自動查詢               | 停用，`payment_recovery_outcome_check_pending`     | 同上                                          |
| 失敗，系統仍會自動再扣款                 | 停用，`payment_recovery_automatic_capture_pending` | 同上                                          |
| 上面兩種狀態，但這個部署沒有啟用自動扣款 | 可執行，因為沒有程式會再處理                       | 同上                                          |
| 已扣款、已退款、已在人工補救             | 停用，`payment_recovery_status_not_eligible`       | 同上                                          |
| 操作者沒有 `billing:write`               | 停用，`payment_recovery_write_authority_required`  | 同上                                          |

### 11.2 `AI_COLLABORATION_GUIDE.md` §0.7 驗收對照

| Finding／驗收項              | 原始碼依據與修改位置                                                                                                                                                                                    | 舊版重現 → 修正版結果                                                                                                                                                                   | 命令、退出碼、執行版本與證據位置                                                                                                                    | 未驗項與具體限制                                                                                                                                                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 基準與是否已有人做過         | `available_actions` 只出現在 `V0060` 與讀取端                                                                                                                                                           | 基準含兩個指定提交；沒有寫入端，繼續施作                                                                                                                                                | `git merge-base --is-ancestor`，兩次都是退出碼 `0`                                                                                                  | 無                                                                                                                                                                                                                                        |
| 先寫失敗測試                 | `ops-recovery-actions.postgres.test.ts`，提交 `82fe598bb82819eee4ccb0097d7559d817089220`                                                                                                                | 舊程式 12 失敗：動作是空陣列，人工補救回 409                                                                                                                                            | 證據一 `01-before-fix-postgres.log`，退出碼 `1`                                                                                                     | 修正前的重現只在 VM 的真實 PostgreSQL 執行，沒有 hosted run                                                                                                                                                                               |
| 依付款狀態判定動作           | `billing-settlement.service.ts` `paymentRecoveryDisabledReason`、`billing-settlement.repository.ts` 的 `pending_operation`、`payment-recovery.port.ts`，提交 `995a04494b9a1bea5b17c0c901ded2cebfa9226d` | 12 失敗 → 12 通過、0 略過                                                                                                                                                               | VM：證據一 `02-after-fix-postgres.log`，退出碼 `0`。hosted：run `51880887934`、job `160413087154`，12 通過、0 略過                                  | 候選的 run、job 與案例數由交審後的流程記錄                                                                                                                                                                                                |
| 人工補救只生效一次           | 同一測試檔：重送同一冪等鍵、同時送出兩個請求                                                                                                                                                            | 兩本帳同時變為 `manual_recovery`；稽核與回執各一筆；重送回同一回執                                                                                                                      | 同上                                                                                                                                                | 無                                                                                                                                                                                                                                        |
| 結果不明時不漏掉已成功的扣款 | 同一測試檔                                                                                                                                                                                              | 停用時由系統查詢確認扣款成功；自動扣款關閉後才可以轉人工                                                                                                                                | 同上                                                                                                                                                | 無                                                                                                                                                                                                                                        |
| 重新扣款一律拒絕             | `PassengerCoreManualPaymentRecoveryPort.policyHoldReasonCode`                                                                                                                                           | 頁面與 API 都回 `payment_recapture_policy_not_approved`，模擬金流商沒有收到新的呼叫                                                                                                     | 同上，另有 `audit-recovery-providers-20261002.test.ts` 9 通過                                                                                       | 政策核定屬於原卡                                                                                                                                                                                                                          |
| 唯讀人員與不合格狀態         | 同一測試檔                                                                                                                                                                                              | 動作停用並附代碼，直接呼叫也被拒                                                                                                                                                        | 同上                                                                                                                                                | 無                                                                                                                                                                                                                                        |
| 既有 PostgreSQL 測試         | 沒有修改                                                                                                                                                                                                | `recovery-notice` 19 通過；`payment` 19 通過；0 失敗、0 略過                                                                                                                            | VM：證據一 `03-recovery-notice-postgres.log`、`04-payment-postgres.log`。hosted：同一 run，job `160413087187` 與 `160413087200`，各 19 通過、0 略過 | 無                                                                                                                                                                                                                                        |
| 既有單元測試                 | `billing-payment-exception.test.ts` 改用新判定方式並加入 15 列判定表；沒有刪除或放寬斷言                                                                                                                | `apps/api` 26 通過；原卡 `evidence.test.ts` 145 通過，該檔沒有修改                                                                                                                      | `vitest run`，退出碼 `0`                                                                                                                            | 無                                                                                                                                                                                                                                        |
| 後台頁說明停用原因           | `translations.ts` `paymentDisabledReason` 有 7 個代碼的中英文說明，未知代碼顯示通用說明；`payment-exception-detail.tsx` 停用時不再把代碼傳給共用按鈕，改在按鈕下方顯示說明。提交 `5608325ed6`           | 舊頁面直接印出代碼 → 新頁面的 HTML 找不到代碼，按鈕仍停用，唯讀人員仍不能執行。頁面單元測試 18 通過，含 6 個停用原因與未知代碼。真實 Chromium：中英文、三種原因的說明正確，畫面沒有代碼 | VM：證據二 `page-unit-default.txt`（退出碼 `0`）、`browser.txt`、`layout-390.txt`、`page/`。瀏覽器的 API 回應為模擬                                 | `payment-exception.spec.ts` 沒有任何 CI 工作流執行，瀏覽器結果只來自 VM。`browser.txt` 共 17 案，10 通過、7 失敗：1 案是 spec 既有的失敗；6 案是 390px 寬的暫時版面檢查，說明文字與停用都正確，只有卡片位置超出畫面。兩者原因見第 11.3 節 |
| 型別檢查、eslint、prettier   | 所有改動檔                                                                                                                                                                                              | `apps/api`、`platform-admin-web` 與全庫型別檢查都是 0 個錯誤；eslint、prettier 與 i18n 檢查通過                                                                                         | VM：證據二 `static.txt`、`tsc-root.txt`，退出碼都是 `0`                                                                                             | 無                                                                                                                                                                                                                                        |
| Claude2 獨審、CI、合併 dev   | 交審紀錄                                                                                                                                                                                                | 待執行                                                                                                                                                                                  | 待執行                                                                                                                                              | 由交審後的流程記錄                                                                                                                                                                                                                        |

### 11.3 另外發現的事

- 第 5.3 節的判定器代碼需要另一張開發卡。
- `apps/platform-admin-web/tests/e2e/payment-exception.spec.ts` 的 `recovers from a server error only through an authoritative retry` 在開發模式失敗。換回修改前的頁面單獨重跑也失敗，所以不是本卡造成。同檔其餘 4 案通過。這個檔案目前沒有任何 CI 工作流執行。
- 390px 寬時，付款頁的卡片會超出畫面右側。側欄固定 224px，卡片最小寬 280px，新舊頁面的位置相同，所以不是本卡造成。新的說明文字會在卡片內換行；舊頁面的代碼還會再超出卡片。
- 前一個候選的 Voice audio offline list 失敗（run `51880715441`、job `160399170391`），只有 `preflight.test.mjs` 2 案，已由 PR #4726 修正並同步進本分支；同步後在 VM 重跑，14 案全部通過。
- 前一個候選的 `ui-route-e2e` 失敗（run `51880887934`、job `160402031158`），39 案中只有平台後台「稽核」頁 1 案，與本卡無關。該案先試點按鈕成功，正式點擊時等了 3 秒仍不能點。依據：
  - dev 在本卡的基準 `e3df95239adc4ac52b04f30deca53d6e512bdc99` 也有同一案、同一行的失敗（run `51856732379`、job `160332403259`），那個版本不含本卡的任何修改。
  - 本卡沒有修改稽核頁、這個測試或兩者共用的元件。同一次執行中，付款清單頁的案例通過。
  - 這個失敗時有時無：同時段其他分支的同一 job 通過（job `160402448862`、`160403565968`）。CI 沒有保存 trace，所以還不知道按鈕為什麼不能點。目前沒有找到處理它的任務或 PR。
- `payment-detail-minor-precision.test.ts` 第一案要編譯整個頁面。VM 負載約 20 至 28 時會超過預設的 5 秒，後面 17 案跟著失敗。把時限放寬為 60 秒後，負載約 32 時 18 案全部通過；hosted 用預設時限也通過（job `160413087154`，18 案共 11.8 秒）。本卡沒有改編譯頁面的部分，也沒有把放寬的時限寫進版本庫。
