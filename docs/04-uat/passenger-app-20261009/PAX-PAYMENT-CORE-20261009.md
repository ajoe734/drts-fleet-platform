# PAX-PAYMENT-CORE-20261009

## 2026-12-25 同版證據對帳與目前結論（`PAX-PAYMENT-CORE-20261009-DEV-4`）

> [!IMPORTANT]
> **目前結論（維持 `blocked` / `HOLD`）**：本文件已依最新 `origin/dev` 完整基準 SHA `897540401c6ec0c6f245bce4bf05b276bc19fa97`（經 `git merge-base --is-ancestor` 確認包含 DEV-2 合併 `3f41e05609930be387abcdd449c74c53f579ee1f`、DEV-3 合併 `2ce1cdeb79d1f382c9dd56c274dcaa7984af7655` 與 PR #4348 合併 `6a830c3d165e33d07e3e12091d58089dd2f30d3e`）更新託管 PostgreSQL / HTTP 證據、DEV-2 綠界 Stage 收據與正式入口重判結果。本文件前次修改為 PR #4417（`8136dd566`），DEV-3 未更新本文件，故直接於現況段完成對帳。
>
> - **託管 PG / HTTP 已證實（主表採用最新完成之 `dev` `push`：`ci-integ.yml` run `51736939441` attempt `1`，checkout `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef`，彙整 job `159971653173`，artifact `17833703195`，`unit-test-results.json` SHA-256 `559cbbe9c7ce97a2709babd0b6055d8d4bc9581ca4bb05f56dd5b9eb820a0523`）**：`tests/unit/pax-qa-20261009/payment.postgres.test.ts` **19/19 passed（0 failed / 0 skipped）**、`tests/unit/pax-qa-20261009/payment-http.test.ts` **8/8 passed（0 failed / 0 skipped）**；另列 `tests/unit/pax-payment-core-20261009/binding.postgres.test.ts` **6/6 passed（0 failed / 0 skipped）**（不與 19+8 混計）。`a8a8440a` 與基準 `89754040` 在付款／訂車／帳號／帳務／migrations 差異為 0。DEV-2 同版 `ci-integ.yml` run `51677695967`（`e3c821e3`）、DEV-3 PR #4606 run `51720934235`（`39ee56b4`）與先前 `5fed50e4` run `51404743184` 皆已**分列**，不合併計數；基準 `89754040` 的 `ci-integ.yml` run `51757066340` 已於 `2026-12-25T08:51:27Z` 結束為 `cancelled`（0 個 job，無成品）。
> - **Stage 收據現況（取代先前「查無同版收據」敘述）**：DEV-2（PR #4569，候選 `90e2e4abd34219f76979c4946660d3c196a826ff`，workflow merge ref `e3c821e3dbe750c11ea677cd9cbe974bd03031b3`）已產出綠界 Stage `success` 同版收據：**`psp-sandbox-acceptance.yml` run `51675997274` attempt `1`**（job `159739591292`，成品 `17805410991`，`evidence.json` SHA-256 `4e4e84c9b7c4a2c33caf6ffdbb7463abef4cd8b1235a59b4ce3ab69cf120b923`，`run-status.json` 原值 `hosted_same_product_order_stage_binding_capture_and_ledger: true`、`satisfied: true`）。`90e2e4ab`／`e3c821e3` 與基準 `89754040` 在付款／訂車／帳號／帳務／migrations 及上述測試套件**差異為 0**。DEV-2 合併 `3f41e056`、DEV-3 候選 `9e0b11ca`／合併 `2ce1cdeb` 與基準 `89754040` 本身皆為 **0 次 Stage 執行**。並行任務 `SR-LIVE-FINANCE-001-DEV-4`（PR #4613，`psp-sandbox-acceptance.yml` run `51726694004` attempt `1`，候選 `8bf05b5235ea1f04f815ebed98b72b5a3f57d756`／workflow merge ref `8aef84d1953a0018b2fe809630a587d5ba55b199`）本身即為單一版本四情境 run（`scenarios_passed: true`，涵蓋 `success`、`declined`、`timeout`、`duplicate_callback`），且與基準 `89754040` 在付款／訂車／帳號／帳務／migrations／兩支測試套件共七個目錄差異為 **0**；已與 DEV-2 `51675997274` **分列**且不拼接（`declined` 屬扣款前先解除綁定造成的卡片失效 `isIssuerDecline: false`，非發卡行拒絕）。
> - **基準版正式入口重判結果（不手改收據、不拼接）**：以 `89754040` 的 `tests/e2e/system-remediation/sr-live-finance-001/` 正式入口重判 DEV-2 `51675997274` 的 `evidence.json`（配其原受測 SHA `90e2e4ab`），Playwright exit `1`（4 failed / 0 skipped）、`load-evidence.ts` exit `3`：**`items.scenarios.success` 為 `correlated_offline`（`codes: []`）、`items.refund` 為 `stage_refund_receipt_recorded`**；但整份仍為 **`state: "rejected"`、`passed: false`**，缺沙盒書面授權、`declined`/`timeout`/`duplicate_callback` 三情境、`refund_query_trade_lifecycle_unrecorded_by_masker`、發卡行資格、支付補救、ERP 對帳與離線不可驗證之外部授權／SHA 代碼（跨版本以 `89754040` 判讀則遭 `stage_receipt_candidate_sha_mismatch` 拒絕，exit `3`）。另以同版重判 PR #4613 `51726694004`（`8bf05b52`）的 `evidence.json` 經 `load-evidence.ts` 亦為 `success: correlated_offline`（`codes: []`），其三份情境收據因 `stage-receipt.ts` 只轉 `success` 而被 `load-evidence.ts` 回 `stage_receipt_run_not_successful`；改以基準版 `validatePaymentScenarioReceipt` 直接讀三份原始收據則均無拒絕代碼（`rejectionCodes: []`），`duplicate_callback` 已通過 DEV-3 `OrderInfo.TradeAmt` 金額規則，剩餘 masker 缺件為 `refund_query_trade_lifecycle_unrecorded_by_masker`（`timeout`、`duplicate_callback`）與 `capture_readback_trade_status_source_unrecorded_by_masker`（`timeout`）。
> - **仍缺其他外部／政策／實機項目**：正式扣款政策、通知期限與合法第一方路由、部分退款金額單位與狀態規則、FCM 與真機通知、已簽章 App 實機 3DS 返回 7 項、正式特店證據、沙盒書面授權、發卡行與 ERP 簽約回執（詳見兩鍵分類與缺件對照表）。
> - **任務與接回邊界**：本卡為 `PAX-PAYMENT-CORE-20261009-DEV-4`（Owner: `Gemini2`；Reviewer: `Claude2`），只修改本文件，不改產品碼、判定器或工作流程，不觸發 Stage 執行、不建立新交易、不標記任何驗收鍵通過、不解除 `HOLD`。原卡 `PAX-PAYMENT-CORE-20261009`（Owner: `Codex`；Reviewer: `Claude2`；候選 `91686102c6b5f3be8764b59092e19f66bef9a06e`；合併 `a6890213c907017e3c1be8761d5cd94ba601e3c0`）維持 `blocked`，本文件合併後把完整 SHA、兩鍵三分類結果與剩餘缺件回報原卡，由 `Claude2` 依原兩鍵另行核對。

### 固定版本、DEV-2/DEV-3 與 3DS 返回交付核對（引用不重抄）

| 項目                                      | 完整識別碼 / 結果                                                                                 | 備註                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 固定完整基準 SHA（`origin/dev`）          | `897540401c6ec0c6f245bce4bf05b276bc19fa97`                                                        | 經 `git merge-base --is-ancestor` 確認包含 `3f41e05609930be387abcdd449c74c53f579ee1f`、`2ce1cdeb79d1f382c9dd56c274dcaa7984af7655` 與 `6a830c3d165e33d07e3e12091d58089dd2f30d3e`。其 `ci-integ.yml` `push` run `51757066340` 已於 `2026-12-25T08:51:27Z` 結束為 `cancelled`（0 個 job，無成品）；付款相關目錄與最新完成之 `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef`（run `51736939441`）差異為 0                                                                                                                                                                                                                                                                                                                                                                             |
| DEV-2（PR #4569，`done`）                 | 候選 `90e2e4abd34219f76979c4946660d3c196a826ff` / 合併 `3f41e05609930be387abcdd449c74c53f579ee1f` | 補齊 Stage 收據漏記欄位並同步更新 `stage-receipt.ts`。PR 自動觸發 `psp-sandbox-acceptance.yml` run `51675997274`（`satisfied: true`，成品 `17805410991`）與 `ci-integ.yml` run `51677695967`（PG 19/19、HTTP 8/8、binding PG 6/6）；原始收據僅唯讀存放於主檢出 `.local/pax-payment-core-20261009-dev-2-20261224/stage-run-51675997274/`，不進版本庫                                                                                                                                                                                                                                                                                                                                                                                                                          |
| DEV-3（PR #4606，`done`）                 | 候選 `9e0b11ca2342e1cff1831fc782dbb61273a10cc4` / 合併 `2ce1cdeb79d1f382c9dd56c274dcaa7984af7655` | 修正 `evidence.ts` / `stage-receipt.ts` 以 `extractCaptureResponseAmounts` 核對綠界實際回傳之 `OrderInfo.TradeAmt` 與 `CardInfo.Amount`。未觸發 Stage（0 次執行）；其 `ci-integ.yml` run `51720934235`（`39ee56b4`）已完成 `success`（PG 19/19、HTTP 8/8、binding PG 6/6）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 3DS 返回交付（PR #4348，引用）            | 候選 `edb32f9a68cb2f6d71d3553eafc1a6a4c199c180` / 合併 `6a830c3d165e33d07e3e12091d58089dd2f30d3e` | `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123`（Codex2 獨審合併，僅新增 opt-in 測試 `native-payment-return.test.tsx`，`PAX_NATIVE_RETURN_BROWSER=1` 15 passed 含 7 項 Chromium；涵蓋真實 Web BFF `OrderResultURL`、完成／失敗／未確認／偽造、關閉／取消、已登入 Web 乘客與 PG 讀回；ECPay API 與 OS `drtspassenger://` 轉交為模擬）。本機證據：`.local/pax-native-3ds-browser-20261223/verification.md`。<br>**實機缺件仍照列（7 項）**：(1) 簽章 App 版號／SHA／Stage 環境紀錄、(2) 實體 iPhone 完成 3DS 返回、(3) 同次伺服器讀回（`/me` 與 `/payment-methods`）、(4) 取消 3DS 返回待確認、(5) 直接關閉瀏覽器待確認、(6) 換帳號 B 隔離讀回、(7) 真實 Google/Apple 登入返回（未開放記未測）。後續模擬器 PR #4572（`f3ffb591`）與 PR #4609（`4e0fce4b`）不能代替實體裝置 |
| 原卡 `PAX-PAYMENT-CORE-20261009` 保留紀錄 | 候選 `91686102c6b5f3be8764b59092e19f66bef9a06e` / 合併 `a6890213c907017e3c1be8761d5cd94ba601e3c0` | 維持 `blocked`、`external_gate=true`、`HOLD` 未解除；本文件不更動原卡狀態或候選                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

### 託管證據索引（依版本分列，嚴禁合併計數）

#### A. DEV-2 同版證據（候選 `90e2e4ab`／workflow merge ref `e3c821e3` — Stage 與 PG/HTTP 同版）

| Workflow / 檔案                           | Run / Attempt               | Trigger / Head SHA                                          | 實際 Checkout SHA                                                                                                                                           | 狀態 / Passenger PG Gate 實際執行點                                                                                                                                                                                                                                                                      | Artifact / SHA-256                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------- | --------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `psp-sandbox-acceptance.yml`              | `51675997274` / attempt `1` | `pull_request` / `90e2e4abd34219f76979c4946660d3c196a826ff` | `e3c821e3dbe750c11ea677cd9cbe974bd03031b3`（`Merge 90e2e4ab into 72f78fb5`；`candidate.json` 記 `candidate_sha=90e2e4ab`）                                  | `success`，job `159739591292` (`ecpay-stage-sandbox`)；`run-status.json` 原值 `hosted_same_product_order_stage_binding_capture_and_ledger: true`、`satisfied: true`、`stage_card_unbound: true`、`stage_card_unbound_via_product_controller: true`                                                       | 成品 `17805410991`（保留於主檢出 `.local/pax-payment-core-20261009-dev-2-20261224/stage-run-51675997274/`，只讀不複製）；zip SHA-256 `d5504050a5a7d2daa1a3984b159444862e92be017f50952a4e0ee98d187942c3`；`evidence.json` SHA-256 `4e4e84c9b7c4a2c33caf6ffdbb7463abef4cd8b1235a59b4ce3ab69cf120b923`；`run-status.json` SHA-256 `df57c876e5d515cdfdb3ab6fdcb86e37537e177f1b03d468213bf146a0567916`；`candidate.json` SHA-256 `67a1b7e38fb5e01bbd9fb64dd037c5ec92f614f712b27e5f80e1a1e886299f22` |
| `ci-integ.yml` (`CI (integration trunk)`) | `51677695967` / attempt `1` | `pull_request` / `90e2e4abd34219f76979c4946660d3c196a826ff` | `e3c821e3dbe750c11ea677cd9cbe974bd03031b3`（彙整 job `159770278311` log 核對；shards 1–4 jobs `159760667050`/`159760667142`/`159760667088`/`159760667114`） | `success`，彙整 job `159770278311`：`Passenger App QA: 9 suites; native PG=122; HTTP=38; business=160; adapter=1; total=161; failed=0; skipped=0`（`numTotalTestSuites=5118`、`numPassedTests=28671`、`numFailedTests=0`、`numPendingTests=767`）；三支套件：**19/19、8/8、6/6（0 failed / 0 skipped）** | Artifact `ci-integ-unit-test-results-51677695967`（ID `17807968896`，1,367,677 bytes）zip SHA-256 `f36732cff76000495b1754f50c96c87311001ab4ecfed1018e428863286cd435`；`unit-test-results.json`（13,255,782 bytes）SHA-256 `fbba75796168bbf1c1efb7ed7ea1c7e03430217b5aac0c7ba2d734824f5aaffc`；`verify_passenger_app_postgres_gate.py` exit `0`                                                                                                                                                 |

#### B. 最新已完成之 `dev` `push`（含 `3f41e056` 與 `2ce1cdeb`，供下方逐案表採用）

| Workflow / 檔案                           | Run / Attempt               | Trigger / Head SHA                                          | 實際 Checkout SHA                                                                                                                                                                                                                                                                      | 狀態 / Passenger PG Gate 實際執行點                                                                                                                                                                                                               | Artifact / SHA-256                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------- | --------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci-integ.yml` (`CI (integration trunk)`) | `51736939441` / attempt `1` | `push` (`dev`) / `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef` | `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef`（shard 3 job `159952609217` log `PaymentCore binding migrations: checkout=a8a8440a91ed3a017dd55e4f47660e9f7bf948ef run=51736939441`；shards 1–4 jobs `159952609228`/`159952609215`/`159952609217`/`159952609211`；彙整 job `159971653173`） | `success`，彙整 job `159971653173`：`Passenger App QA: 9 suites; native PG=122; HTTP=38; business=160; adapter=1; total=161; failed=0; skipped=0`（`numTotalTestSuites=5168`、`numPassedTests=29208`、`numFailedTests=0`、`numPendingTests=790`） | 彙整 artifact `ci-integ-unit-test-results-51736939441`（ID `17833703195`，1,389,969 bytes）zip SHA-256 `7179760f7087f397dae4c96537a8a864781711b64e88980047ce1421b3e54ecb`；解壓 `unit-test-results.json`（13,489,418 bytes）SHA-256 `559cbbe9c7ce97a2709babd0b6055d8d4bc9581ca4bb05f56dd5b9eb820a0523`。<br>分組核對：shard 1 `17832073837`（含 `payment.postgres.test.ts` 19/19）、shard 2 `17833438010`（含 `payment-http.test.ts` 8/8）、shard 3 `17833054318`（含 `binding.postgres.test.ts` 6/6）、shard 4 `17833626379`（不含上述三支）。`verify_passenger_app_postgres_gate.py` exit `0` |
| `ci-integ.yml` (`CI (integration trunk)`) | `51757066340` / attempt `1` | `push` (`dev`) / `897540401c6ec0c6f245bce4bf05b276bc19fa97` | 無（0 個 job）                                                                                                                                                                                                                                                                         | `cancelled`（`2026-12-25T08:51:27Z` 結束，0 個 job，不會再有結果；`a8a8440a` 至 `89754040` 在付款／訂車／帳號／帳務／migrations／三支測試差異為 0）                                                                                               | 無成品                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

#### C. 其他版本與並行任務紀錄（分列、嚴禁合併計數或拼接）

| Workflow / 來源                                  | Run / Attempt               | Trigger / Head SHA                                          | 實際 Checkout SHA                                                                                  | 狀態 / 重點結果                                                                                                                                                                                                                                                                                                                                                                             | Artifact / SHA-256                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------ | --------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ci-integ.yml`（DEV-3 PR #4606）                 | `51720934235` / attempt `1` | `pull_request` / `9e0b11ca2342e1cff1831fc782dbb61273a10cc4` | `39ee56b4c7fd2f1c804995714abb7a5634eb8abf`（彙整 job `159928043010` log 核對）                     | `success`：`Passenger App QA: 9 suites; native PG=122; HTTP=38; business=160; adapter=1; total=161; failed=0; skipped=0`（`numTotalTestSuites=5150`、`numPassedTests=29029`、`numFailedTests=0`、`numPendingTests=767`）；三支套件：**19/19、8/8、6/6（0 failed / 0 skipped）**                                                                                                             | Artifact `ci-integ-unit-test-results-51720934235`（ID `17828028905`，1,382,344 bytes）zip SHA-256 `ed94aaaf7e7f4da36bd27925c7ceb6e8c0aea4a599e23a784dabcfb4e2c18508`；`unit-test-results.json`（13,411,154 bytes）SHA-256 `25afd146f28b6b3d232d5552e518d972e7e91404e2aebf9207eec2dd60fbc6de`；`verify_passenger_app_postgres_gate.py` exit `0`                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `psp-sandbox-acceptance.yml`（並行 PR #4613）    | `51726694004` / attempt `1` | `pull_request` / `8bf05b5235ea1f04f815ebed98b72b5a3f57d756` | `8aef84d1953a0018b2fe809630a587d5ba55b199`（`SR-LIVE-FINANCE-001-DEV-4`；已合併為 `6ecbb2a44b85`） | `success`，job `159905900545` (`ecpay-stage-sandbox`)；`run-status.json` 原值 `hosted_same_product_order_stage_binding_capture_and_ledger: true`、`satisfied: true`、`scenarios_passed: true`（單一版本四情境 run：`success`／`declined`／`timeout`／`duplicate_callback`；`8bf05b52`／`8aef84d1` 與基準 `89754040` 七個付款相關目錄差異為 **0**，**與 DEV-2 `51675997274` 分列、不拼接**） | 成品 `17825704485`（513,018 bytes，原檔位於 `.local/sr-live-finance-001-dev-4-20261225/run-51726694004/`，只讀不複製）；zip SHA-256 `9c6c6f04094930b7e20acd82a23eee15e2877cd6b3edfe2e47c90ff799f41a81`；`candidate.json` `920268e6db9da9ecbb133eeec1d82461a14191445215ae35849c60c2187a6e30`；`run-status.json` `c7dfff3d2fe0a1127a645ec9e1d0c446fe22211390de6f518a392239188a4473`；`evidence.json` `978d7f26a17ca508a73656aaff0179d374bfd358a64030b48d0ad35f935e453e`；`evidence-declined.json` `6beedd1ad3045ff4881e96293ba992d9f7cce77cb7d4c570c06e7089e4b8303f`；`evidence-timeout.json` `2f95a1021e3bc5eac7775845b7e8d30638f124e70be97dd7a22fbd3a1c49149f`；`evidence-duplicate-callback.json` `7b6965fc4e9b049fd76bd7e9180fed39316c9f789c318f04b6488eea6fee4887` |
| `ci-integ.yml`（前基準 `5fed50e4`，PR #4417）    | `51404743184` / attempt `1` | `push` (`dev`) / `5fed50e431d243a555e08b08cc7647780acc73ad` | `5fed50e431d243a555e08b08cc7647780acc73ad`（彙整 job `158849914457`）                              | `success`：`Passenger App QA: 9 suites; native PG=117; HTTP=38; business=155; adapter=1; total=156; failed=0; skipped=0`（其後 PR #4502 `b19350095` 新增 5 個帳號刪除推播裝置 PG 案例，故上方 `native PG` 增為 `122`）                                                                                                                                                                      | Artifact `17694534777`、`unit-test-results-51404743184.json` SHA-256 `2b355aa1cb1372567e72072e9c91321184965461d1ddb42eaebf4a5932e141c8`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ci-integ.yml`（PR #4384 試算，不含 `35348310`） | `51394221782` / attempt `1` | `pull_request` / `af80dff91b1cccb543c06efa8f8f8c2e70e495f4` | `4c5638c539015817d64eab053a579ddfdb272056`（彙整 job `158810873499`）                              | `success`：`Passenger App QA: 9 suites; native PG=117; HTTP=38; business=155; adapter=1; total=156; failed=0; skipped=0`（舊版紀錄，保留參考；對應 `ci.yml` run `51394221774` 為委派 skipped）                                                                                                                                                                                              | Artifact `17690253594`、`unit-test-results.json` SHA-256 `b070526ba8880fa42074bc209d10e418aec5dbfecc25535d32d3b629bef5879b`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

> 本輪下載的 CI 彙整 zip、驗證輸出與重判日誌存於 `/home/lupin/workspace/drts-fleet-platform/.local/pax-payment-core-20261009-dev-4-20261225/`（共約 43 MB）；DEV-2 與 `SR-LIVE-FINANCE-001-DEV-4` 的既有 Stage 收據皆原地唯讀引用、未複製。已確認本文件不含卡號、token、金鑰或完整交易／訂單編號。

### 託管付款 PG 19 案與 HTTP 8 案逐案結果

以下逐案清單全部取自**同一次執行**之單一報告 `ci-integ/run-51736939441/unit-test-results.json`（`ci-integ.yml` run `51736939441` attempt `1`，actual checkout `a8a8440a91ed3a017dd55e4f47660e9f7bf948ef`，彙整 job `159971653173`，artifact ID `17833703195`，report SHA-256 `559cbbe9c7ce97a2709babd0b6055d8d4bc9581ca4bb05f56dd5b9eb820a0523`），並以 `python3 tools/ci/verify_passenger_app_postgres_gate.py` 驗證 exit `0`。分組來源亦已交叉核對：`payment.postgres.test.ts`（19 案）位於 shard 1 artifact `17832073837`、`payment-http.test.ts`（8 案）位於 shard 2 artifact `17833438010`、`binding.postgres.test.ts`（6 案）位於 shard 3 artifact `17833054318`、shard 4 artifact `17833626379` 不含上述三支套件。另 DEV-2 同版 run `51677695967`（`e3c821e3`）與 DEV-3 run `51720934235`（`39ee56b4`）亦個別驗證 19/19、8/8、6/6（0 failed / 0 skipped），見上表分列，不與本表合併計數。

#### 表一：`tests/unit/pax-qa-20261009/payment.postgres.test.ts`（19 passed / 0 failed / 0 skipped）

| #   | 完整案例名稱（`fullName`）                                                                                                   | 結果     | 耗時      |
| --- | ---------------------------------------------------------------------------------------------------------------------------- | -------- | --------- |
| 1   | `PAX QA Payment production PostgreSQL commits the bind claim before PSP and encrypts an owner-bound token`                   | `passed` | 405.4 ms  |
| 2   | `PAX QA Payment production PostgreSQL concurrent same-credential binding converges and foreign replay is refused`            | `passed` | 1551.1 ms |
| 3   | `PAX QA Payment production PostgreSQL default changes serialize and foreign card mutation cannot change the owner`           | `passed` | 2198.9 ms |
| 4   | `PAX QA Payment production PostgreSQL binding final-write failure rolls back token insertion and retains the original claim` | `passed` | 1140.3 ms |
| 5   | `PAX QA Payment production PostgreSQL captures actual completion fare once with durable dual billing and journal state`      | `passed` | 1474.9 ms |
| 6   | `PAX QA Payment production PostgreSQL rejects mismatched completion authority before any payment or PSP write`               | `passed` | 863.7 ms  |
| 7   | `PAX QA Payment production PostgreSQL foreign-method FK failure rolls back capture claim and first billing insert`           | `passed` | 844.5 ms  |
| 8   | `PAX QA Payment production PostgreSQL failed finish rolls back both authorities and resumes by original-key readback`        | `passed` | 666.7 ms  |
| 9   | `PAX QA Payment production PostgreSQL two independent PG sessions cannot concurrently present one order to PSP`              | `passed` | 1016.9 ms |
| 10  | `PAX QA Payment production PostgreSQL operation UUID CAS fences late capture and allows the newer readback result`           | `passed` | 715.7 ms  |
| 11  | `PAX QA Payment production PostgreSQL definitive decline exhausts synthetic policy and blocks booking, deletion and removal` | `passed` | 802.5 ms  |
| 12  | `PAX QA Payment production PostgreSQL retryable definitive failure uses one original key then enters manual recovery`        | `passed` | 1177.6 ms |
| 13  | `PAX QA Payment production PostgreSQL lost capture ACK reads the original key without another capture`                       | `passed` | 891.2 ms  |
| 14  | `PAX QA Payment production PostgreSQL unknown readbacks exhaust separately without presenting new money`                     | `passed` | 1216.1 ms |
| 15  | `PAX QA Payment production PostgreSQL missing financial policy persists the obligation without PSP contact`                  | `passed` | 1108.6 ms |
| 16  | `PAX QA Payment production PostgreSQL full Ops refund updates both authorities and same-reason replay is read-only`          | `passed` | 1244.6 ms |
| 17  | `PAX QA Payment production PostgreSQL lost refund ACK preserves captured status and resumes by refund readback`              | `passed` | 1146.5 ms |
| 18  | `PAX QA Payment production PostgreSQL refund final-write failure rolls back refunded status then uses original-key readback` | `passed` | 952.0 ms  |
| 19  | `PAX QA Payment production PostgreSQL settled method removal clears token but retains financial history`                     | `passed` | 684.3 ms  |

#### 表二：`tests/unit/pax-qa-20261009/payment-http.test.ts`（8 passed / 0 failed / 0 skipped）

| #   | 完整案例名稱（`fullName`）                                                                                                  | 結果     | 耗時     |
| --- | --------------------------------------------------------------------------------------------------------------------------- | -------- | -------- |
| 1   | `PAX QA Payment mounted HTTP PostgreSQL bind list default and remove use mounted routes and canonical success envelopes`    | `passed` | 595.0 ms |
| 2   | `PAX QA Payment mounted HTTP PostgreSQL anonymous forged bootstrap and revoked passenger sessions receive denial envelopes` | `passed` | 364.1 ms |
| 3   | `PAX QA Payment mounted HTTP PostgreSQL foreign card IDs and nonexistent IDs return the same rejection without mutation`    | `passed` | 448.4 ms |
| 4   | `PAX QA Payment mounted HTTP PostgreSQL card-shaped and extra-field commands are refused before PSP or persistence`         | `passed` | 335.9 ms |
| 5   | `PAX QA Payment mounted HTTP PostgreSQL provider failure keeps the bind claim and sanitizes the HTTP error`                 | `passed` | 489.9 ms |
| 6   | `PAX QA Payment mounted HTTP PostgreSQL refund HTTP rejects passenger authority and missing billing scope before PSP`       | `passed` | 385.1 ms |
| 7   | `PAX QA Payment mounted HTTP PostgreSQL full refund HTTP uses the production amount and exposes a replayable receipt`       | `passed` | 414.1 ms |
| 8   | `PAX QA Payment mounted HTTP PostgreSQL uncertain refund HTTP returns pending then reads the original refund key`           | `passed` | 429.3 ms |

#### 另行分列：`tests/unit/pax-payment-core-20261009/binding.postgres.test.ts`（6 passed / 0 failed / 0 skipped；不與 19+8 混計）

此套件取自同一份 `ci-integ/run-51736939441/unit-test-results.json`（run `51736939441` attempt `1`，shard 3 artifact `17833054318`）：

| #   | 完整案例名稱（`fullName`）                                                                                                                      | 結果     | 耗時    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------- |
| 1   | `PaymentCore binding production PostgreSQL regression binds first/default and second/nondefault cards with encrypted metadata on formal schema` | `passed` | 41.0 ms |
| 2   | `PaymentCore binding production PostgreSQL regression preserves same-key service and repository completion replay after default changes`        | `passed` | 49.7 ms |
| 3   | `PaymentCore binding production PostgreSQL regression rejects another account's credential and completion claim without mutation`               | `passed` | 43.7 ms |
| 4   | `PaymentCore binding production PostgreSQL regression rejects an inactive account before PSP exchange or claim creation`                        | `passed` | 8.4 ms  |
| 5   | `PaymentCore binding production PostgreSQL regression rolls back a real V0115 card CHECK failure, retaining the pending claim for valid retry`  | `passed` | 47.1 ms |
| 6   | `PaymentCore binding production PostgreSQL regression preserves the full 100-character passenger id through insert and default comparison`      | `passed` | 22.4 ms |

> 限制說明：上述 19+8+6 案皆於真實託管 PostgreSQL + 正式 migrations 下執行，但外部 PSP 邊界並非同一實作：(1) `payment.postgres.test.ts`（19 案）與 `payment-http.test.ts`（8 案）使用 `tests/unit/pax-qa-20261009/payment-postgres-harness.ts:L386-L427` 之測試腳手架 `SyntheticPaymentProvider`（`name="qa_synthetic_psp"`，`L606` 建立、`L616` 注入），**不證明 `FakePaymentProvider` 或 ECPay adapter 的行為**；(2) 僅 `binding.postgres.test.ts`（6 案）使用非 production `FakePaymentProvider`（`tests/unit/pax-payment-core-20261009/binding.postgres.test.ts:L19,L136`，合成憑證與合成卡號）。三支套件皆不構成真實 ECPay Stage／正式特店、真實 3DS 銀行頁、FCM 送達或實機通知證據。

### DEV-2／DEV-3 Stage 執行紀錄、正式入口重判與版本差異核對

#### 1. `psp-sandbox-acceptance.yml` 執行清單（DEV-2、DEV-3 與基準 SHA）

| 範圍／任務                                   | 受測 SHA（`headSha`）                      | Run / Attempt / Job                              | 成品 ID / 雜湊（SHA-256）                                                                                                                                                                    | `hosted_same_product_order_stage_binding_capture_and_ledger` | `satisfied` | 備註                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------- | ------------------------------------------ | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DEV-2 PR #4569 候選                          | `90e2e4abd34219f76979c4946660d3c196a826ff` | `51675997274` / attempt `1` / job `159739591292` | `17805410991`；zip `d5504050...42c3`、`evidence.json` `4e4e84c9...b923`、`run-status.json` `df57c876...7916`、`candidate.json` `67a1b7e3...9f22`                                             | `true`                                                       | `true`      | `success` 收據；`replayCount: 3`、`currency: "TWD"`、`paymentOutcome: completed`；僅覆蓋 `success` 情境與一次退款                                                                                                                                                                                                                                                                                                             |
| DEV-2 PR #4569 合併提交                      | `3f41e05609930be387abcdd449c74c53f579ee1f` | **無（0 次執行）**                               | 無                                                                                                                                                                                           | 無（缺件）                                                   | 無（缺件）  | merge commit 未觸發                                                                                                                                                                                                                                                                                                                                                                                                           |
| DEV-3 PR #4606 候選                          | `9e0b11ca2342e1cff1831fc782dbb61273a10cc4` | **無（0 次執行）**                               | 無                                                                                                                                                                                           | 無（缺件）                                                   | 無（缺件）  | 未觸發四個 Stage 路徑，本卡亦不自行 dispatch                                                                                                                                                                                                                                                                                                                                                                                  |
| DEV-3 PR #4606 合併提交                      | `2ce1cdeb79d1f382c9dd56c274dcaa7984af7655` | **無（0 次執行）**                               | 無                                                                                                                                                                                           | 無（缺件）                                                   | 無（缺件）  | merge commit 未觸發                                                                                                                                                                                                                                                                                                                                                                                                           |
| 目前 `origin/dev` 基準                       | `897540401c6ec0c6f245bce4bf05b276bc19fa97` | **無（0 次執行）**                               | 無                                                                                                                                                                                           | 無（缺件）                                                   | 無（缺件）  | 與 `90e2e4ab` 之付款相關差異為 0（見下節）                                                                                                                                                                                                                                                                                                                                                                                    |
| 並行 PR #4613（`SR-LIVE-FINANCE-001-DEV-4`） | `8bf05b5235ea1f04f815ebed98b72b5a3f57d756` | `51726694004` / attempt `1` / job `159905900545` | `17825704485`；zip `9c6c6f04...1a81`、`evidence.json` `978d7f26...453e`、`run-status.json` `c7dfff3d...4473`（另附 `declined`/`timeout`/`duplicate_callback` 三份 JSON，完整雜湊見上方表 C） | `true`                                                       | `true`      | 單一版本四情境 run（`scenarios_passed: true`；`8bf05b52`／`8aef84d1` 與 `89754040` 七個付款相關目錄差異為 **0**），與 `51675997274` 分列不拼接；`run-status.json` 原值記 `duplicate_callback` 缺 `calls.08_capture_with_card_id.totalAmount`（該 run 產出時原值；DEV-3 後基準版已改讀 `OrderInfo.TradeAmt` 並通過金額核對）；`declined` 為扣款前先解除綁定造成的卡片失效（`isIssuerDecline: false`、`5100088`），非發卡行拒絕 |

> 歷史 Stage 執行（`2c0ac4409e9c` run `45114957542` 2026-11-23、`b45c456da811` run `47435588435` 2026-12-04、`c3b97066e17a` run `47441559851` 2026-12-04，以及 0 job 失敗之 `31079e707f42` run `47519622642` 2026-12-05）皆屬**不同提交版本**，僅列為歷史參考，**不得計入本版或與 DEV-2 `51675997274` 拼接**。

#### 2. 基準版 `89754040` 正式判定入口重判 DEV-2 `51675997274` 結果

未修改收據、未拼接其他版本，於 `origin/dev` `897540401c6ec0c6f245bce4bf05b276bc19fa97` 執行（`PLAYWRIGHT_BROWSERS_PATH=/nonexistent`，輸出保存於 `.local/pax-payment-core-20261009-dev-4-20261225/`）：

```bash
# 1) 正式 Playwright 入口（同版：受測 SHA 90e2e4ab）-> exit 1（4 failed / 0 skipped）
PLAYWRIGHT_BROWSERS_PATH=/nonexistent \
DRTS_LIVE_FINANCE_EVIDENCE_PATH="/home/lupin/workspace/drts-fleet-platform/.local/pax-payment-core-20261009-dev-2-20261224/stage-run-51675997274/extracted/evidence.json" \
DRTS_LIVE_FINANCE_CANDIDATE_SHA="90e2e4abd34219f76979c4946660d3c196a826ff" \
pnpm exec playwright test -c playwright.system-remediation.config.ts sr-live-finance-001/live-finance.spec.ts

# 2) 直接呼叫 load-evidence.ts（同版）-> exit 3
TSX_TSCONFIG_PATH="...loader.tsconfig.json" \
DRTS_LIVE_FINANCE_EVIDENCE_PATH=".../stage-run-51675997274/extracted/evidence.json" \
DRTS_LIVE_FINANCE_CANDIDATE_SHA="90e2e4abd34219f76979c4946660d3c196a826ff" \
node --import tsx tests/e2e/system-remediation/sr-live-finance-001/load-evidence.ts

# 3) 跨版本負向驗證（以基準 SHA 89754040 判讀 90e2e4ab 收據）-> exit 3
#    inputCodes: ["stage_receipt_candidate_sha_mismatch"]
#    rejectionCodes: ["cross_version_candidate_sha_mismatch", "missing_sandbox_authorization", "incomplete_payment_scenarios"]
```

- **同版重判摘要**：`state: "rejected"`、`passed: false`、`inputCodes: []`
- **已通過離線關聯項目**：`items.scenarios.success`: **`correlated_offline`**（`codes: []`，已無 `ledger_amount_mismatch` 與 `stage_receipt_field_missing:*`）、`items.refund`: **`stage_refund_receipt_recorded`**
- **剩餘 `rejectionCodes`**：`missing_sandbox_authorization`、`incomplete_payment_scenarios`
- **剩餘 `missingEvidence` / 各驗收鍵代碼**：
  - `authorized_financial_sandbox`（`rejected`）：`missing_sandbox_authorization`、`external_live_sandbox_authorization_unverified_offline`
  - `issuer_eligibility_receipts`（`missing_evidence`）：`issuer_eligibility_receipt_missing`、`issuer_vendor_contract_undefined_in_repo`
  - `payment_recovery_reconciliation`（`missing_evidence`）：`missing_scenario:declined`、`missing_scenario:timeout`、`missing_scenario:duplicate_callback`、`refund_query_trade_lifecycle_unrecorded_by_masker`、`payment_recovery_receipt_missing`、`erp_provider_contract_undefined_in_repo`、`erp_reconciliation_receipt_missing`
  - `live_candidate_sha`（`missing_evidence`）：`missing_sandbox_authorization`、`external_live_run_sha_unverified_offline`

- **並行 PR #4613 四情境 run `51726694004`（`8bf05b52`）以基準版 `89754040` 判定結果（與 `51675997274` 分列、不手改不拼接）**：
  - `load-evidence.ts` 讀 `evidence.json`（配受測 SHA `8bf05b52`）：`items.scenarios.success` 為 `correlated_offline`（`codes: []`）、`items.refund` 為 `stage_refund_receipt_recorded`；整份仍為 `state: "rejected"`、`passed: false`（與 `51675997274` 相同原因）。
  - `load-evidence.ts` 讀 `evidence-declined.json`、`evidence-timeout.json`、`evidence-duplicate-callback.json`：一律回 `inputCodes: ["stage_receipt_run_not_successful"]`（`rejectionCodes: ["missing_sandbox_authorization", "incomplete_payment_scenarios"]`），原因為 `tests/e2e/system-remediation/sr-live-finance-001/stage-receipt.ts` 檔頭明定只搬欄位、不補值且目前只轉 `success`；真正缺口是轉換程式尚未支援三種情境收據。
  - 以基準版 `89754040` 的 `validatePaymentScenarioReceipt` 直接讀三份原始收據（配其受測 SHA `8bf05b5235ea1f04f815ebed98b72b5a3f57d756`；輸出保存於 `.local/pax-payment-core-20261009-dev-4-20261225/round2-judge-raw.txt` 與審查目錄 `judge-raw.txt`）：
    - `declined`：`rejectionCodes: []`、`missingEvidence: []`（收據自記 `isIssuerDecline: false`、`cause: "card_binding_removed_at_ecpay_before_capture"`、`providerRtnCode: 5100088`，屬扣款前先解除綁定造成的卡片失效，**不是發卡行拒絕**）。
    - `timeout`：`rejectionCodes: []`、`missingEvidence: ["refund_query_trade_lifecycle_unrecorded_by_masker", "capture_readback_trade_status_source_unrecorded_by_masker"]`。
    - `duplicate_callback`：`rejectionCodes: []`、`missingEvidence: ["refund_query_trade_lifecycle_unrecorded_by_masker"]`（已通過 DEV-3 後基準版改讀 `OrderInfo.TradeAmt` 之金額規則；`run-status.json` 原值 `missing_fields: ["calls.08_capture_with_card_id.totalAmount"]` 屬該 run 產出時原值）。
    - 跨版本負向對照（改傳基準 SHA `89754040`）：三份皆回 `rejectionCodes: ["cross_version_candidate_sha_mismatch"]`。
  - **masker 缺件根因**：`refund_query_trade_lifecycle_unrecorded_by_masker` 與 `capture_readback_trade_status_source_unrecorded_by_masker` 所需的狀態來源欄位，在 `tests/e2e/pax-psp-sandbox/evidence.ts` 的 `maskedResponseFields`（第 288 行起）寫入收據時即已丟棄；`stage-receipt.ts` 只搬欄位、不補值，改 `stage-receipt.ts` 補不回來。若未先修 masker 就重跑 Stage，會多跑一次真實 Stage 交易且缺件不變。

#### 3. 收據受測 SHA 與基準版之模組／migrations 差異分析

| 比對範圍                                                                                                                                                                    | 異動檔數 | 差異摘要                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `90e2e4ab` vs `89754040`（`payment`、`booking`、`account`、`billing-settlement`、`infra/migrations`、`tests/unit/pax-qa-20261009`、`tests/unit/pax-payment-core-20261009`） | **0 檔** | 無任何差異（`multi-taxi.repository.ts`、`review-demo.controller.ts` 與三份相關 `packages/contracts` 檔案亦為 0 差異）                                                            |
| `e3c821e3`（PR #4569 merge ref）vs `89754040`（GitHub compare，上述目錄）                                                                                                   | **0 檔** | `status=diverged`（`ahead_by=52`、`behind_by=2`），上述目錄 `matched_files: []`                                                                                                  |
| `39ee56b4`（PR #4606 merge ref）vs `89754040`（GitHub compare，上述目錄）                                                                                                   | **0 檔** | `status=diverged`（`ahead_by=28`、`behind_by=2`），上述目錄 `matched_files: []`                                                                                                  |
| `8bf05b52`／`8aef84d1`（PR #4613 `SR-LIVE-FINANCE-001-DEV-4`）vs `89754040`（上述七個目錄）                                                                                 | **0 檔** | `8bf05b52` 直接 `git diff --stat` 為 0 檔；`8aef84d1` 經 GitHub API 核對七個目錄樹雜湊與 `89754040` 完全相同                                                                     |
| `5fed50e4` vs `89754040`（上述目錄 + 額外引用檔）                                                                                                                           | 3 檔     | 僅 `b19350095`（PR #4502）：`passenger-account.repository.ts` +6 行（刪帳號停用推播裝置）與兩支帳號測試；下方 V0115/V0056/V0060/V0084 SQL 對照表引用檔案**差異為 0、無行號飄移** |

- **DEV-2 收據（`51675997274`）目前還能證明什麼**：證明在與基準 `89754040` 完全相同的付款、訂車、帳號、帳務程式碼與 migrations 下，綠界 Stage 可完成單一訂單的綁卡、3DS（回呼由 runner 攔截並轉送控制器）、冪等檢查、未結清卡刪卡 409 擋下、扣款（`OrderInfo.TradeAmt` / `CardInfo.Amount`）、雙表一致、電子收據、單次全額退款與解綁。
- **DEV-2 收據不能證明什麼**：不能證明 `declined`／`timeout`／`duplicate_callback`、公開網址伺服器回呼、正式特店（`PSP_SANDBOX=false`）、沙盒書面授權、發卡行資格、支付補救、ERP 對帳、FCM／真機通知、正式扣款政策或部分退款規則。
- **並行 PR #4613 四情境收據（`51726694004`，`8bf05b52`／`8aef84d1`；與 `51675997274` 分列、不拼接）能證明與不能證明什麼**：證明在與基準 `89754040` 七個付款相關目錄差異為 0 下，單一版本可執行四情境 Stage 流程（`success`、`declined`、`timeout`、`duplicate_callback`），且三份情境收據經基準版 `validatePaymentScenarioReceipt` 直接判定皆為 `rejectionCodes: []`（`duplicate_callback` 通過 DEV-3 `OrderInfo.TradeAmt` 金額規則）。**不能證明**：發卡行拒絕（`declined` 屬扣款前先解除綁定造成卡片失效 `isIssuerDecline: false`、`5100088`）、公開網址伺服器回呼、正式特店（`PSP_SANDBOX=false`）、沙盒書面授權、發卡行資格／ERP 對帳契約、FCM／真機通知、正式扣款政策／部分退款規則，以及被 `tests/e2e/pax-psp-sandbox/evidence.ts` `maskedResponseFields` 丟掉的兩種狀態來源（`refund_query_trade_lifecycle_unrecorded_by_masker` 與 `capture_readback_trade_status_source_unrecorded_by_masker`）；此外 `stage-receipt.ts` 尚未支援將三份非 `success` 情境收據轉入 `load-evidence.ts`。

### 付款狀態寫入欄位逐欄對照（`897540401c6ec0c6f245bce4bf05b276bc19fa97`；與 `5fed50e4` 在下列檔案差異為 0、無行號飄移）

供獨立審查者 `Claude2` 逐欄重做比對。路徑省略共同前綴處分別為：`infra/migrations/`、`apps/api/src/modules/passenger-app/payment/`、`apps/api/src/modules/billing-settlement/`。

#### 1. `passenger.psp_tokens`（`V0115__passenger_payment_core.sql:L5-L27`）

| 欄位（型別／限制）                                                                               | 讀寫位置與精確行號                                                                                                                                                                                                                              | 寫入語意／核對要點                                                                             |
| ------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `payment_method_id uuid PK`                                                                      | `payment-method.repository.ts:L67-L71,L128-L131,L144-L146,L195,L238-L252,L261,L456-L459,L488-L490,L537-L540,L557-L559`；`payment-charge.repository.ts:L250`                                                                                     | 取自 `payment_idempotency_keys.entity_id`；所有查詢／更新皆與 `drts_passenger_id` 並列過濾     |
| `drts_passenger_id varchar(100) NOT NULL FK`                                                     | `payment-method.repository.ts:L67,L129,L145,L195,L221,L238-L244,L261,L452,L456,L489,L538,L558`（INSERT 雙處 `$2::varchar` 無長度截斷，保留欄位 100 字元檢查）；`payment-charge.repository.ts:L250`                                              | 避免 PostgreSQL 對未知參數型別推斷衝突；外鍵指向 `passenger.accounts(drts_passenger_id)`       |
| `provider text NOT NULL`                                                                         | `payment-method.repository.ts:L238-L245,L488,L537`；`payment-charge.repository.ts:L243`                                                                                                                                                         | 僅內部辨識原 PSP，不回傳於公開方法清單投影                                                     |
| `token_envelope jsonb`（CHECK `version='1'` 且含 `keyId/nonce/ciphertext/tag`）                  | `payment-token-cipher.ts:L61-L122`（AES-256-GCM，12B nonce，16B tag，AAD 綁定 `["passenger.psp_tokens",1,keyId,passengerId,methodId]`）；`payment-method.repository.ts:L240,L246,L488,L494,L537,L543,L557`；`payment-charge.repository.ts:L243` | `active` 時非 NULL；`removed` 時必置 `NULL`                                                    |
| `last4 varchar(4)`、`card_type varchar(40)`、`expiry_month varchar(2)`、`expiry_year varchar(4)` | `payment-method.repository.ts:L67-L70,L128-L131,L144-L146,L238-L251,L456-L458`                                                                                                                                                                  | 格式由 V0115 CHECK 鎖定；效期檢查以 `expiry_year::int` / `expiry_month::int` 與 `now()` 比較   |
| `status text`（`active`/`removed`）                                                              | `payment-method.repository.ts:L68,L129,L145,L195,L221,L238-L241,L261,L456,L489,L538,L557-L559`（預設 `active`；移除更新 `removed`）；`payment-charge.repository.ts:L243`                                                                        | CHECK 保證 `removed` 時 `token_envelope IS NULL AND removed_at IS NOT NULL AND NOT is_default` |
| `is_default boolean`（partial unique `WHERE status='active' AND is_default`）                    | `payment-method.repository.ts:L241`（`NOT EXISTS` 計算）、`L452-L459`（先清後設）、`L557`（移除置 `false`）                                                                                                                                     | 在 `withAccount` 鎖住帳戶列後序列化更新                                                        |
| `created_at timestamptz`、`removed_at timestamptz`                                               | `V0115:L16-L17`；`payment-method.repository.ts:L130`（排序）、`L557`（`removed_at=now()`）                                                                                                                                                      | 皆採資料庫時間戳                                                                               |

#### 2. `passenger.payment_idempotency_keys`（`V0115__passenger_payment_core.sql:L32-L47`）

| 欄位（型別／限制）                                                                             | 讀寫位置與精確行號                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 寫入語意／核對要點                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `idempotency_key text PK`                                                                      | `payment-method.repository.ts:L171-L183,L212-L215,L254-L257,L282-L285,L297-L315,L377-L386`；`payment-charge.repository.ts:L186-L198,L253,L262,L325-L333,L398-L411`；`payment-refund.repository.ts:L47,L56,L97,L106-L114,L134-L137,L204-L213`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 固定前綴 `pax:bind:<sha256>`、`pax:capture:<orderId>`、`pax:refund:<orderId>`                                                                                                                                                                                                                                                                                                                                                              |
| `operation text`（`bind`/`capture`/`refund`）                                                  | 同上各處寫入字面值與 WHERE 條件檢查                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `load()` 與 `loadRefund()` 均強制再驗 `operation`（不只依賴 FK）                                                                                                                                                                                                                                                                                                                                                                           |
| `drts_passenger_id varchar(100) NOT NULL FK`                                                   | 同上各處寫入與擁有者比對                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 跨帳號重播於呼叫 PSP 前拒絕                                                                                                                                                                                                                                                                                                                                                                                                                |
| `entity_id uuid NOT NULL`                                                                      | `bind` 為預留 `payment_method_id`（`payment-method.repository.ts:L174-L177` 寫入、`L180,L212,L216,L297-L315,L377-L386` 讀取）；`capture`/`refund` 為 `order_id`（`payment-charge.repository.ts:L189-L192,L195,L202,L248,L266,L326,L399`；`payment-refund.repository.ts:L45,L59,L106-L108,L111,L120,L135,L205`）                                                                                                                                                                                                                                                                                                                                                                                                                              | `load()` / `loadRefund()` 必驗 `entity_id === orderId`                                                                                                                                                                                                                                                                                                                                                                                     |
| `credential_digest varchar(64)`（CHECK 僅 `bind` 非 NULL，unique partial index）               | `payment-method.repository.ts:L168-L177`；`V0115:L43-L47`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `capture`/`refund` 不寫入（維持 NULL）                                                                                                                                                                                                                                                                                                                                                                                                     |
| `outcome text`（`pending`/`completed`/`action_required`/`failed`/`unknown`）                   | `V0115:L38-L39`（DB 預設 `pending`）；`bind`：`payment-method.repository.ts:L173-L178`（INSERT 初始 `pending`）、`L180,L192`、`L211-L219`（`FOR UPDATE` + 程式判斷 `!== 'completed'`）、`L254-L257`（轉 `completed`）、`L281-L285`（`outcome<>'completed'` 保護）、`L297-L315,L377-L386`（查詢）；`capture`：`payment-charge.repository.ts:L87-L100,L188-L193`（INSERT 初始 `pending`）、`L248,L277`、`L324-L334`（送 PSP 前轉 `unknown` + `rowCount !== 1` 衝突檢查）、`L397-L412`（收斂 + `rowCount !== 1` 衝突檢查）；`refund`：`payment-refund.repository.ts:L45,L60,L105-L109`（INSERT 初始 `pending`）、`L111,L121`、`L133-L138`（送 PSP 前轉 `unknown` + `rowCount !== 1` 衝突檢查）、`L203-L214`（收斂 + `rowCount !== 1` 衝突檢查） | 依操作區分：`bind` 於呼叫 PSP 前以 DB 預設 `pending` 提交，完成寫入（`L254`）靠 `L211-L219` 之 `FOR UPDATE` 與程式判斷防重寫，`bindingOutcome`（`L282-L283`）採 `outcome<>'completed'` 保護（`payment-method.repository.ts` 全檔不檢查 `rowCount`）；`capture` 與 `refund` 先 INSERT 預設 `pending`，呼叫 PSP 前於 `begin`/`beginRefund` 提交 `unknown`，僅收到有效完成憑證才轉 `completed`，且其 UPDATE 皆檢 `rowCount !== 1` 丟 conflict |
| `error_code text`（CHECK `card_declined`/`invalid_credential`/`unavailable`/`invalid_method`） | `payment-method.repository.ts:L254,L275-L285`；`payment-charge.repository.ts:L325,L398-L407`（`unknown` 時寫 NULL）；`payment-refund.repository.ts:L134,L204-L209`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 白名單分類，不存原始 PSP 錯誤字串                                                                                                                                                                                                                                                                                                                                                                                                          |
| `created_at`、`updated_at timestamptz`                                                         | `V0115:L41-L42`；`updated_at=now()` 寫入：`payment-method.repository.ts:L254,L282`、`payment-charge.repository.ts:L325,L398`、`payment-refund.repository.ts:L134,L204`；排序讀取：`payment-method.repository.ts:L314,L386`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | 資料庫時間戳                                                                                                                                                                                                                                                                                                                                                                                                                               |

#### 3. `passenger.payment_charge_records`（`V0115__passenger_payment_core.sql:L51-L91`）

| 欄位（型別／限制）                                                                                                                                                                   | 讀寫位置與精確行號                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | 寫入語意／核對要點                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `order_id uuid PK FK`、`payment_id varchar(255) UNIQUE FK`                                                                                                                           | `payment-charge.repository.ts:L187,L212-L226,L249-L262,L287,L312-L315,L353,L370-L375,L447,L504,L521`；`payment-refund.repository.ts:L46-L48,L80,L126-L130,L165,L185-L188`；`billing-settlement.repository.ts:L1057,L1074-L1076`；`apps/api/src/modules/multi-taxi/multi-taxi.repository.ts:L1190-L1201`（唯讀恢復通知資格）；`apps/api/src/modules/passenger-app/review-demo/review-demo.controller.ts:L184`（唯讀演練查詢）                                                           | `payment_id` 固定 `pax-payment:<orderId>`；與 `billing.multi_taxi_passenger_payments` JOIN 並雙重核對 |
| `drts_passenger_id varchar(100)`、`payment_method_id uuid`（複合 FK 指向 `psp_tokens`）                                                                                              | `payment-charge.repository.ts:L212-L222,L250,L263,L272`；`billing-settlement.repository.ts:L1057`（唯讀）；`apps/api/src/modules/passenger-app/review-demo/review-demo.controller.ts:L184`（唯讀演練查詢）                                                                                                                                                                                                                                                                             | 綁定 `booking_histories` 權威擁有者與訂單內 `paymentMethodTokenRef`                                   |
| `idempotency_key text UNIQUE FK`                                                                                                                                                     | `payment-charge.repository.ts:L213,L222,L253,L262`                                                                                                                                                                                                                                                                                                                                                                                                                                     | 指向 `capture` 類冪等鍵                                                                               |
| `amount_minor bigint >= 0`、`currency char(3) = 'TWD'`                                                                                                                               | `payment-charge.repository.ts:L64-L65,L146-L148,L214-L224,L268-L270`；`payment-refund.repository.ts:L92,L178`                                                                                                                                                                                                                                                                                                                                                                          | 採完成任務實收車資 `task_record.fare.amountMinor`；遵循 V0084 單一幣別 `TWD`                          |
| `status text`（P5 §12 六狀態：`not_selected`/`authorized`/`captured`/`failed`/`refunded`/`manual_recovery`）                                                                         | `payment-charge.repository.ts:L215`（初始 `failed`）、`L312`（`begin` 置 `failed`）、`L370-L377`（`decision.status`）、`L447,L504,L521`；`payment-refund.repository.ts:L185-L189`（僅 `completed` 才轉 `refunded`）；`billing-settlement.repository.ts:L1069,L1082,L1090-L1093`；`apps/api/src/modules/multi-taxi/multi-taxi.repository.ts:L1199`；`apps/api/src/modules/passenger-app/review-demo/review-demo.controller.ts:L184`（唯讀演練查詢）                                     | 與 `billing.multi_taxi_passenger_payments.status` 在同交易內同步更新且讀回必驗相等                    |
| `attempt_count integer >= 0`、`readback_count integer >= 0`                                                                                                                          | `payment-charge.repository.ts:L305-L315`（僅 `capture` 加 `attempt_count`；`readback` 只加 `readback_count`）、`L271`（對帳 `billing_attempts`）；`apps/api/src/modules/passenger-app/review-demo/review-demo.controller.ts:L184`（唯讀演練查詢 `attempt_count`）                                                                                                                                                                                                                      | 讀回與人工交接不重複灌水 `attempt_count`                                                              |
| `next_operation text`（`capture`/`readback`/NULL）、`operation_id uuid`                                                                                                              | `payment-charge.repository.ts:L214-L215,L304,L312-L315,L363,L370-L381`                                                                                                                                                                                                                                                                                                                                                                                                                 | `operation_id` 為 CAS 圍籬，逾期回應因 `WHERE operation_id=$2` 影響 0 列而拒絕                        |
| `provider_capture_ref text`                                                                                                                                                          | `payment-charge.repository.ts:L273,L370,L378`；`payment-refund.repository.ts:L91-L93,L177`                                                                                                                                                                                                                                                                                                                                                                                             | 僅 `captured` 寫入並與 `billing.provider_payment_ref` 強制一致                                        |
| `refund_idempotency_key`、`refund_reason varchar(500)`、`refund_actor_id`、`refund_status`（`unknown`/`completed`/`failed`）、`refund_operation_id uuid`、`provider_refund_ref text` | `payment-refund.repository.ts:L42-L62,L126-L131,L185-L189`；`V0115:L68-L88` CHECK                                                                                                                                                                                                                                                                                                                                                                                                      | 全額單次退款；`unknown` 時不改原 `captured` 狀態，僅憑 `refund_operation_id` 圍籬讀回                 |
| `last_error_code text`（`card_declined`/`unavailable`/`invalid_method`/`unknown`）、`retry_at timestamptz`                                                                           | `payment-charge.repository.ts:L215,L313,L370-L381,L521-L525`；`apps/api/src/modules/passenger-app/review-demo/review-demo.controller.ts:L184`（唯讀演練查詢）                                                                                                                                                                                                                                                                                                                          | 初始 `unavailable`；送出前 `unknown`；到期掃描索引 `passenger_charge_retry_idx`                       |
| `completed_at timestamptz NOT NULL`、`recovery_notice_requested_at timestamptz`、`created_at`、`updated_at`                                                                          | `V0115:L75-L78`；`completed_at`：`payment-charge.repository.ts:L214-L224`（`event.completedAt`）；`recovery_notice_requested_at`：`payment-charge.repository.ts:L372,L382`（`COALESCE` 寫一次）、`L504-L508`（補送掃描）、`apps/api/src/modules/multi-taxi/multi-taxi.repository.ts:L1200`（唯讀資格檢查）；`created_at`：`payment-charge.repository.ts:L524`（排序讀取）；`updated_at=now()` 寫入：`payment-charge.repository.ts:L313,L373`、`payment-refund.repository.ts:L128,L187` | `recovery_notice_requested_at` 僅標記請求，不等於 FCM 已送達                                          |

#### 4. `billing.multi_taxi_passenger_payments`（`V0056:L135-L148`、`V0060:L6-L22`、`V0084:L33-L34,L50-L51`）

| 欄位（來源／型別／限制）                                                                 | 讀寫位置與精確行號                                                                                                                                                                                                                                                                                                                                                | 寫入語意／核對要點                                                                                                                      |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `payment_id varchar(255) PK`（V0056:L136）、`order_id varchar(255) UNIQUE`（V0056:L137） | `payment-charge.repository.ts:L206-L210,L251,L261,L291,L319-L321,L357,L387-L390`；`payment-refund.repository.ts:L84,L169,L193-L195`；`billing-settlement.repository.ts:L852,L1057,L1074-L1076,L1120-L1134`；`apps/api/src/modules/multi-taxi/multi-taxi.repository.ts:L1193,L2464-L2465,L2851-L2854,L3748-L3751,L4027-L4028,L4063-L4064`（唯讀）                  | `order_id` 在 `billing` 為 `varchar(255)`，與 `payment_charge_records.order_id` 透過 `c.order_id::text` 關聯                            |
| `provider_payment_ref text`（V0056:L138）                                                | `payment-charge.repository.ts:L246,L273,L387,L392`；`payment-refund.repository.ts:L194,L197`；`billing-settlement.repository.ts:L1073,L1087-L1088`                                                                                                                                                                                                                | 僅 `captured` 時寫入 `decision.providerRef`；退款讀回前強制與 `provider_capture_ref` 相符                                               |
| `payment_method_token_ref text`（V0056:L139）                                            | `payment-charge.repository.ts:L207-L209,L246,L272`                                                                                                                                                                                                                                                                                                                | 存內部 `payment_method_id` UUID，**絕非明文 PSP token**                                                                                 |
| `status text`（V0056:L140-L144，P5 §12 六狀態）                                          | `payment-charge.repository.ts:L208,L244,L267,L319,L387-L391`；`payment-refund.repository.ts:L193-L194`；`billing-settlement.repository.ts:L1069,L1082,L1090-L1093,L1117-L1135`；`unpaid-payment.guard.ts:L14-L22`；`payment-method.repository.ts:L474-L480,L520-L526`；`apps/api/src/modules/multi-taxi/multi-taxi.repository.ts:L2852,L3749,L4022,L4058`（唯讀） | `billing-settlement.repository.ts:L1117` 的 `!owner` 分支確保受管乘客款項不由舊補救交易獨立改寫；未付款擋叫車／刪帳號／刪卡皆讀此權威表 |
| `amount_minor bigint`（V0056:L145）                                                      | `payment-charge.repository.ts:L207-L209,L244,L268`；`payment-refund.repository.ts:L194,L198`；`billing-settlement.repository.ts:L1071,L1084`；`apps/api/src/modules/multi-taxi/multi-taxi.repository.ts:L2852,L3749,L4023,L4059`（唯讀）                                                                                                                          | 強制與 `payment_charge_records.amount_minor` 字串值一致                                                                                 |
| `currency char(3)`（V0056:L146 原預設 `NTD` → **V0084:L33-L34,L50-L51 改為 `TWD`**）     | `payment-charge.repository.ts:L208,L245,L270`；`billing-settlement.repository.ts:L1072,L1085-L1086`；`apps/api/src/modules/multi-taxi/multi-taxi.repository.ts:L2852`（唯讀）                                                                                                                                                                                     | 全部寫入固定 `'TWD'`，讀回強制驗 `'TWD'`                                                                                                |
| `attempt_count integer >= 0`（V0060:L7,L13-L15）                                         | `payment-charge.repository.ts:L245,L271,L319-L321,L388,L393`；`billing-settlement.repository.ts:L1070,L1083,L1117,L1127-L1130`                                                                                                                                                                                                                                    | 受管乘客款項不由舊補救交易重複遞增                                                                                                      |
| `available_actions jsonb` array（V0060:L8,L20-L22）                                      | 付款核心不寫入，保留 formal 預設 `'[]'::jsonb`；讀取於 `billing-settlement.repository.ts:L848`                                                                                                                                                                                                                                                                    | 未開放 Ops 任意 `retry_capture`                                                                                                         |
| `updated_at timestamptz`（V0056:L147）                                                   | `payment-charge.repository.ts:L319,L388`、`payment-refund.repository.ts:L193`、`billing-settlement.repository.ts:L851,L1131`（各 UPDATE 設 `updated_at=now()`）                                                                                                                                                                                                   | 資料庫時間戳                                                                                                                            |

### 兩個驗收鍵逐條核對（不得自行標記通過或解除 `HOLD`）

每項條件依序分為 **已實測**、**可自行實測但未做（建議執行方式，交 Supervisor 安排）**、**外部條件（缺項與提供者）** 三類。

#### 驗收鍵 1：`pax-payment_bind_charge_and_states` — **未通過（維持 `HOLD`）**

1. **已實測**：
   - 綁卡 claim 先提交、AES-256-GCM 擁有者綁定加密、同憑證併發收斂與跨帳號重播拒絕、預設卡序列化與異動隔離、失敗回滾保留 claim（`ci-integ.yml` run `51736939441` `payment.postgres.test.ts` #1–#4、`payment-http.test.ts` #1–#3、另列 `binding.postgres.test.ts` #1–#6；DEV-2 同版 run `51677695967` 亦同結果）。
   - 依實際完成車資單次扣款、雙表（`payment_charge_records` / `billing.multi_taxi_passenger_payments`）與冪等日誌一致、權威不符拒絕、外鍵失敗回滾、finish 失敗後改走原鍵讀回、雙 session 鎖互斥、operation UUID CAS 圍籬（`payment.postgres.test.ts` #5–#10）。
   - 全額 Ops 退款雙表同步與同原因唯讀重播、遺失 ACK 保持 `captured` 並改走讀回、退款 final-write 失敗回滾後原鍵讀回、權限與 scope 拒絕（`payment.postgres.test.ts` #16–#18、`payment-http.test.ts` #6–#8）。
   - V0115 / V0056 / V0060 / V0084 欄位與 P5 §12 六狀態、`TWD` 幣別逐欄行號對照（基準 `89754040` 與 `5fed50e4` 零行號飄移）。
   - 綠界 Stage `success` 同版收據：`psp-sandbox-acceptance.yml` run `51675997274`（`90e2e4ab`／`e3c821e3`，成品 `17805410991`，與 `89754040` 付款相關差異為 0）；經 `89754040` 正式入口重判，`items.scenarios.success` 為 `correlated_offline`（`codes: []`）、`items.refund` 為 `stage_refund_receipt_recorded`。
   - 綠界 Stage 單一版本四情境收據（**另列於並行 PR #4613，不與 `51675997274` 拼接**）：`psp-sandbox-acceptance.yml` run `51726694004` attempt `1`（`8bf05b52`／`8aef84d1`，成品 `17825704485`，七個付款相關目錄與 `89754040` 差異為 **0**，`scenarios_passed: true`）；`evidence.json` 經 `load-evidence.ts` 亦為 `success: correlated_offline`（`codes: []`）、`refund: stage_refund_receipt_recorded`。三份情境收據以基準版 `validatePaymentScenarioReceipt` 直接判讀皆為 `rejectionCodes: []`：`declined`（`missingEvidence: []`，但屬扣款前先解除綁定造成的卡片失效 `isIssuerDecline: false`、`5100088`，**不是發卡行拒絕**）、`timeout`（缺 `refund_query_trade_lifecycle_unrecorded_by_masker`、`capture_readback_trade_status_source_unrecorded_by_masker`）、`duplicate_callback`（已通過 DEV-3 `OrderInfo.TradeAmt` 金額規則；缺 `refund_query_trade_lifecycle_unrecorded_by_masker`）。
   - 3DS 返回瀏覽器流程（PR #4348，候選 `edb32f9a`／合併 `6a830c3d`）：`native-payment-return.test.tsx` 15 passed（含 7 項 Chromium 經真實 Web BFF、付款 API 與 PG 讀回）。
2. **可自行實測但未做（建議執行方式，交 Supervisor 安排）**：
   - **`stage-receipt.ts` 支援三種情境收據轉換（可離線驗證，不需新交易）**：擴充 `tests/e2e/system-remediation/sr-live-finance-001/stage-receipt.ts` 支援 `declined`、`timeout`、`duplicate_callback` 收據（目前 `load-evidence.ts` 因只轉 `success` 而一律回 `stage_receipt_run_not_successful`）；完成後可直接以現有 run `51726694004` 收據離線驗證，不需觸發新 Stage 交易。
   - **`tests/e2e/pax-psp-sandbox/evidence.ts` masker 補記兩種狀態來源後再授權一次 Stage**：在 `tests/e2e/pax-psp-sandbox/evidence.ts` 的 `maskedResponseFields`（第 288 行起）補記退款查詢生命週期（`refund_query_trade_lifecycle_unrecorded_by_masker`）與扣款讀回交易狀態來源（`capture_readback_trade_status_source_unrecorded_by_masker`）（`stage-receipt.ts` 只搬欄位不補值，改它補不回來）；待 masker 補齊後，再由 Supervisor 授權一次單一 SHA `psp-sandbox-acceptance.yml` `workflow_dispatch`。
   - **確認並修正綠界錯誤碼對應**：`SR-LIVE-FINANCE-001-DEV-4` 記錄 `ecpay-payment-provider.ts` 在 Stage 解除綁定後扣款回 `5100088` 未列 `INVALID_METHOD_CODES`（目前記成 `card_declined`），且重覆解綁回傳碼尚未實測。建議由 Supervisor 另派開發卡以 Stage／單元測試核對後修正（不在本文件修改產品碼）。
   - **整合版 `dev` 3DS 返回自動化回歸**：可在 VM 執行 `PAX_NATIVE_RETURN_BROWSER=1` 針對 `89754040`（含 PR #4348/#4572/#4609）跑回歸測試（仍不能代替實體裝置）。
3. **外部條件（缺項與提供者）**：
   - **正式扣款政策值與部署啟用綁定**（`PAX_PAYMENT_CAPTURE_ENABLED` / `PAX_PAYMENT_CAPTURE_POLICY`）：由產品／財務決策者核定、部署維運注入。
   - **部分退款的金額單位與狀態規則決策**（目前 API 僅收 `reason` 並全額退款）：由產品／財務與契約架構負責人核定，核定後另案實作。
   - **涵蓋完整情境的沙盒書面授權**（`missing_sandbox_authorization`）：由財會負責人與各合作商提供。
   - **簽約發卡行資格與 ERP 對帳契約／回執**（`issuer_vendor_contract_undefined_in_repo`、`erp_provider_contract_undefined_in_repo`）：由發卡行與 ERP 合作商提供。
   - **正式特店證據（`PSP_SANDBOX=false`）與真實扣款／退款／公開網址伺服器回呼收據**：由金流商務／特店管理者與財務授權人員提供。
   - **原卡兩鍵獨立核對結論**：本文件合併接回後由 `Claude2` 依 `pax-payment_bind_charge_and_states` 另行核對。

#### 驗收鍵 2：`pax-payment_security_and_recovery` — **未通過（維持 `HOLD`）**

1. **已實測**：
   - 卡號欄位與多餘欄位在進 PSP 或寫 DB 前拒絕；匿名／偽造 bootstrap／已撤銷 session 拒絕；跨帳號與不存在卡號回傳相同拒絕且不變動資料；PSP 失敗保留 claim 並遮蔽 HTTP 錯誤（`ci-integ.yml` run `51736939441` `payment-http.test.ts` #2–#5）。
   - `FakePaymentProvider` 僅允許明確非 production `DRTS_ENV`（`fake-payment-provider.ts:L15-L21`、`payment-runtime.config.ts:L42`）；AES-256-GCM 加密與 AAD 綁定（`payment-token-cipher.ts:L61-L122`）。
   - 確定性拒付耗盡合成政策後擋叫新車、刪帳號與刪卡；可重試失敗沿用原鍵後進 `manual_recovery`；遺失扣款 ACK 與 unknown readback 分離預算且不重送扣款；缺政策時保留義務且不接觸 PSP；結清卡片移除清空 token 但保留財務歷史（`payment.postgres.test.ts` #11–#15, #19）。
   - DEV-2 Stage `success` 同版收據（`51675997274`）已確認遮罩（截圖無明文卡號）、解綁（`stage_card_unbound_via_product_controller: true`）與回呼重送（`replayCount: 3`），正式入口重判無 `deidentification_leak_detected`。
   - 綠界 Stage 單一版本四情境恢復收據（**另列於並行 PR #4613，不與 `51675997274` 拼接**）：`psp-sandbox-acceptance.yml` run `51726694004` attempt `1`（`8bf05b52`／`8aef84d1`，成品 `17825704485`，七個付款相關目錄與 `89754040` 差異為 **0**，`scenarios_passed: true`）；基準版 `validatePaymentScenarioReceipt` 直接判讀三情境皆為 `rejectionCodes: []` — `declined`（先解除綁定造成卡片失效 `isIssuerDecline: false`、`5100088`，**不是發卡行拒絕**）、`timeout`（讀回恢復，缺 `refund_query_trade_lifecycle_unrecorded_by_masker`、`capture_readback_trade_status_source_unrecorded_by_masker`）、`duplicate_callback`（重覆回呼冪等與 DEV-3 `OrderInfo.TradeAmt` 金額規則通過，缺 `refund_query_trade_lifecycle_unrecorded_by_masker`）。
   - **合成恢復通知管線單元測試（模擬資料庫回應、模擬傳輸）**：同版 `ci-integ.yml` run `51736939441` 報告已包含 `tests/unit/pax-payment-core-20261009/recovery-notice-producer.test.ts`（**23/23 passed**）、`recovery-notice-scan.test.ts`（**3/3 passed**）、`recovery-notice-transport.test.ts`（**19/19 passed**）、`charge-worker.test.ts`（**6/6 passed**），全數 0 failed / 0 skipped；涵蓋期限注入（`PAX_PAYMENT_RECOVERY_NOTICE_EXPIRES_AT`）、排入 outbox、訊息組裝、缺值／無效／過期期限拒絕與模擬 provider 傳輸，但**資料庫回應與推播傳輸皆為模擬**，不代表真實 PostgreSQL 串接或真實 FCM 送達。
   - 3DS 返回瀏覽器安全與隔離檢查（PR #4348，`edb32f9a`／`6a830c3d`）：涵蓋失敗／未確認／偽造結果不顯示成功、取消與關閉維持待確認、跨帳號隔離讀回。
2. **可自行實測但未做（建議執行方式，交 Supervisor 安排）**：
   - **`stage-receipt.ts` 支援三種情境收據轉換（可離線驗證，不需新交易）**：擴充 `tests/e2e/system-remediation/sr-live-finance-001/stage-receipt.ts` 支援 `declined`、`timeout`、`duplicate_callback` 收據（目前 `load-evidence.ts` 回 `stage_receipt_run_not_successful`），完成後以現有 `51726694004` 收據離線驗證，不需新 Stage 交易。
   - **`tests/e2e/pax-psp-sandbox/evidence.ts` masker 補記兩種狀態來源後再授權一次 Stage**：在 `tests/e2e/pax-psp-sandbox/evidence.ts` 的 `maskedResponseFields`（第 288 行起）補記退款查詢生命週期（`refund_query_trade_lifecycle_unrecorded_by_masker`）與扣款讀回交易狀態來源（`capture_readback_trade_status_source_unrecorded_by_masker`）（`stage-receipt.ts` 無法補回），完成後再由 Supervisor 授權一次 `psp-sandbox-acceptance.yml` `workflow_dispatch`。
   - **真實 PostgreSQL 恢復通知整條串接測試**：上述 `recovery-notice-producer`（23）／`scan`（3）／`transport`（19）／`charge-worker`（6）案的資料庫回應皆為模擬；尚未做的是在真實 PostgreSQL + 正式 migrations 上，從 `payment_charge_records.recovery_notice_requested_at` 寫入一路串到 producer 掃描、outbox 與模擬傳輸的整條流程（仍須標註為模擬傳輸，不得冒充真實 FCM 送達）。
   - **綠界 Stage 錯誤分類與重覆解綁測試**：對 `5100088` 與重複 `unbind` 回應碼補做單元／Stage 邊界核對（由 Supervisor 決定排程）。
3. **外部條件（缺項與提供者）**：
   - **正式扣款與重試政策**（`retryDelaysMs`、`retryDefinitiveDeclines`、`unknownReadbackDelaysMs`）：由產品／財務決策者核定、部署維運注入。
   - **通知期限與合法第一方通知路由**（`PAX_PAYMENT_RECOVERY_NOTICE_EXPIRES_AT`、`PASSENGER_PUSH_FIRST_PARTY_ENABLED` 與裝置路由）：由產品／營運決策者與平台推播維運提供。
   - **真實 FCM 憑證送達與實體手機通知（`payment_recovery_required`）**：由持真實 FCM 憑證與實體手機之驗收人員提供。
   - **實體手機簽章 App 3DS 返回 7 項實機證據**（含簽章版號／SHA／Stage 環境、完成 3DS 返回、同次 `/me` 與 `/payment-methods` 讀回、取消與直接關閉待確認、換帳號 B 隔離、真實 Google/Apple 登入返回）：由持實體手機與簽章 App 之測試者提供（先完成模擬器與 PR #4348 Chromium 自動驗證；另待使用者決定測試環境與是否納入 Android 實機）。
   - **沙盒書面授權與離線無法驗證之外部授權／執行 SHA 核對**：由財會負責人、合作商與後續核對流程提供。
   - **正式特店證據（`PSP_SANDBOX=false`）與簽約發卡行／補扣款／ERP 回執**：由金流商務、財務授權人員與各合作商提供。
   - **原卡兩鍵獨立核對結論**：本文件合併接回後由 `Claude2` 依 `pax-payment_security_and_recovery` 另行核對。

### 仍缺項目與提供者對照表

| #   | 仍缺項目                                                                                                                  | 對應程式／契約依據                                                                                                                                                                     | 狀態                                                                                                                                                                                                                                                                                                                              | 應由誰提供                                                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | 正式扣款政策（`PAX_PAYMENT_CAPTURE_ENABLED` / `PAX_PAYMENT_CAPTURE_POLICY`）                                              | `payment-capture.config.ts:L11-L39`、`payment-capture.policy.ts:L7-L11`、`payment-charge.service.ts:L35-L37`                                                                           | 缺件（目前預設關閉，不捏造數值）                                                                                                                                                                                                                                                                                                  | 產品／財務決策者與 Supervisor 核定數值；部署維運注入環境變數                                                                                     |
| 2   | 通知期限與合法第一方通知路由（`PAX_PAYMENT_RECOVERY_NOTICE_EXPIRES_AT`、`PASSENGER_PUSH_FIRST_PARTY_ENABLED`）            | `payment-recovery-notice.config.ts:L2-L11`、`payment-charge.repository.ts:L486-L493`、`packages/contracts/src/phase1-p5-s3-multi-taxi.ts:L690`                                         | 缺件（缺值時停用 producer）                                                                                                                                                                                                                                                                                                       | 產品／營運決策者核定期限；平台維運／推播線提供合法路由組態                                                                                       |
| 3   | 部分退款的金額單位與狀態規則                                                                                              | `packages/contracts/src/passenger-app.ts:L286-L290`（`amount?: number`）、`payment-refund.service.ts:L36-L46`（目前僅收 `reason` 並全額退）                                            | 缺件（拒絕部分退款請求）                                                                                                                                                                                                                                                                                                          | 產品／財務與契約架構負責人核定正式規則（另案開發，本卡不改產品碼）                                                                               |
| 4   | FCM 與真機通知（實體手機收到 `payment_recovery_required`）                                                                | `packages/contracts/src/passenger-notification-channel.ts:L326`、`payment-charge.repository.ts:L504-L508`                                                                              | 缺件（目前僅有 DB `recovery_notice_requested_at` 標記與模擬測試）                                                                                                                                                                                                                                                                 | 持真實 FCM 憑證與實體手機之人工／外部驗收者（原卡外部閘門）                                                                                      |
| 5   | 綠界 Stage 收據與判定器／masker 缺口（`success` 已有 DEV-2 `51675997274`；四情境另有 PR #4613 `51726694004`，分列不拼接） | `.github/workflows/psp-sandbox-acceptance.yml`、`tests/e2e/pax-psp-sandbox/evidence.ts`（`maskedResponseFields`）、`tests/e2e/system-remediation/sr-live-finance-001/stage-receipt.ts` | **部分已收錄（`51675997274` `success` 與 `51726694004` 四情境皆與基準七目錄差異為 0）；仍缺 `stage-receipt.ts` 三情境轉換（可離線驗證）、masker 補記 `refund_query_trade_lifecycle_unrecorded_by_masker` 與 `capture_readback_trade_status_source_unrecorded_by_masker`、發卡行拒絕（現有 `declined` 屬解綁失效）與沙盒書面授權** | Supervisor 先安排 `stage-receipt.ts` 與 `pax-psp-sandbox/evidence.ts` masker 開發卡，masker 補齊後再授權一次 Stage；財會／合作商提供沙盒書面授權 |
| 6   | 正式特店證據（`PSP_SANDBOX=false` 正式特店設定、金鑰／白名單與真實金流收單／退款／解綁／公開網址回呼收據）                | `payment-runtime.config.ts:L55-L78`                                                                                                                                                    | 缺件（外部付費授權閘門）                                                                                                                                                                                                                                                                                                          | 金流商務／特店管理者與財務授權人員                                                                                                               |
| 7   | 已簽章 App 實機 3DS 返回（7 項實機證據；PR #4348 已覆蓋瀏覽器與 BFF 模擬）                                                | `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123`（PR #4348 `edb32f9a`／`6a830c3d`）                                                                                                 | 缺件（實體裝置閘門）                                                                                                                                                                                                                                                                                                              | 持實體手機與已簽章 App 之人工驗收者（環境選擇與 Android 範圍待使用者決定）                                                                       |
| 8   | 發卡行資格與 ERP 對帳契約／回執（`issuer_vendor_contract_undefined_in_repo`、`erp_provider_contract_undefined_in_repo`）  | `tests/e2e/system-remediation/sr-live-finance-001/evidence.ts`                                                                                                                         | 缺件（外部契約未定義）                                                                                                                                                                                                                                                                                                            | 發卡行合作商、ERP 合作商與財會負責人                                                                                                             |

### §0.7 交接證據總表（`PAX-PAYMENT-CORE-20261009-DEV-4`）

前輪 `PAX-PAYMENT-CORE-20261009-DEV`（PR #4417）之 F1–F5 退修紀錄請參閱 PR #4417 與 `.local/pax-payment-core-20261009-dev-review-20261223/review-6fa406ca.md`；本表對應本卡 `DEV-4` 全部 9 項驗收條件。

| 驗收條件                                                         | 原始碼／證據依據                                                                                                                      | 舊版狀態 → 本次對帳結果                                                                                                                                                                                  | 命令／退出碼／版本／證據位置                                                                                                                                      | 未驗項與具體限制                                                                                          |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| 記錄 `origin/dev` 完整基準 SHA 並確認含 `3f41e056`、`2ce1cdeb`   | `897540401c6ec0c6f245bce4bf05b276bc19fa97`                                                                                            | 舊版停在 `5fed50e4`（DEV-3 未更新本文件） → 已更新為 `89754040`，確認含 `3f41e056`、`2ce1cdeb` 與 `6a830c3d`                                                                                             | `git merge-base --is-ancestor` 皆 exit `0`；`.local/pax-payment-core-20261009-dev-4-20261225/base-sha.txt`                                                        | 無                                                                                                        |
| 列出 DEV-2 與 DEV-3 每次 `psp-sandbox-acceptance` 執行與原值     | run `51675997274` attempt `1`（成品 `17805410991`）；`3f41e056`/`9e0b11ca`/`2ce1cdeb`/`89754040` 皆 0 次；PR #4613 `51726694004` 分列 | 舊版寫「Stage 查無執行紀錄」 → 已更正並列出 run/attempt/job/受測 SHA/成品雜湊與 `satisfied: true` 等原值；未觸發執行者照實寫缺件；`51726694004` 註明四情境、`declined` 非發卡行拒絕與 `totalAmount` 原值 | `gh run list --workflow psp-sandbox-acceptance.yml` exit `0`；`.local/pax-payment-core-20261009-dev-4-20261225/dev2-stage-sha256.txt`                             | 原始收據原地唯讀引用不入版庫；兩 run 分列不拼接                                                           |
| 以基準版正式入口重判同版收據（不手改、不拼接）                   | `tests/e2e/system-remediation/sr-live-finance-001/{live-finance.spec.ts,load-evidence.ts,evidence.ts}`（`89754040`）                  | `51675997274`：`PW` exit `1`、`load` exit `3`、`success`=`correlated_offline`；`51726694004`：`load` 拒收非 `success` 收據，直呼叫 `validatePaymentScenarioReceipt` 三情境皆 `rejectionCodes: []`        | `.local/pax-payment-core-20261009-dev-4-20261225/{pw-51675997274.txt,load-51675997274.json,load-cross-version.json,eval-exits.txt,round2-judge-raw.txt}`          | 整份仍 `rejected` / `passed: false`；缺 masker 兩欄位與外部授權等                                         |
| 附收據受測 SHA 與基準版在付款／訂車／帳號／帳務／migrations 差異 | `90e2e4ab`/`e3c821e3`/`39ee56b4`/`8bf05b52`/`8aef84d1`/`a8a8440a`/`5fed50e4` vs `89754040`                                            | 未核對 → `90e2e4ab`、`e3c821e3`、`39ee56b4`、`8bf05b52`、`8aef84d1`、`a8a8440a` 差異皆為 **0 檔**；`5fed50e4` 僅差 `b19350095` 帳號 6 行與兩測試，SQL 表檔案 0 差異                                      | `.local/pax-payment-core-20261009-dev-4-20261225/module-diffs.txt`（exit `0`）；`8bf05b52` 與 `8aef84d1` 核對見 `round2-verify.txt`                               | 待 masker 補齊後再由 Supervisor 決定是否授權一次 Stage                                                    |
| 更新 PG 19 案與 HTTP 8 案同版託管結果（零失敗零略過、版本分列）  | `ci-integ.yml` run `51736939441`（主表），另分列 `51677695967`、`51720934235`、`51404743184`、`51394221782`、`51757066340`            | 舊版 `51404743184`（`native PG=117`） → 主表更新為 `51736939441`（`native PG=122`），逐案 19/19、8/8、另列 6/6（0 failed / 0 skipped）；各版本嚴格分列                                                   | `python3 tools/ci/verify_passenger_app_postgres_gate.py` 三份皆 exit `0`；`.local/pax-payment-core-20261009-dev-4-20261225/ci-integ/payment-cases-extracted.json` | `89754040` run `51757066340` 已於 `2026-12-25T08:51:27Z` 結束為 `cancelled`（0 個 job）；PSP 為合成／Fake |
| 兩鍵逐條分成已實測／可自行實測但未做／外部條件三類               | 上方兩鍵專節與缺件對照表（8 項）                                                                                                      | 舊版僅分兩類 → 已全數改為三類，列入 `51726694004` 三情境與模擬通知管線單元測試；未做項拆開 `stage-receipt.ts`、masker 與真實 PG 通知串接                                                                 | 純文件對帳；通知測試計數核對見 `round2-verify.txt`                                                                                                                | 不得自行填值或推定正式政策／期限／部分退款規則                                                            |
| 3DS 返回改引用 PR #4348 `edb32f9a` 與 `6a830c3d`（實機缺件照列） | `PAX-NATIVE-3DS-RETURN-TO-PAYMENT-METHODS-20261123`（`.local/pax-native-3ds-browser-20261223/verification.md`）                       | 舊版引用 PR #4384 DEV-4 → 已改引 PR #4348 候選 `edb32f9a` 與合併 `6a830c3d`，並完整列出 7 項實機缺件                                                                                                     | `git show --stat 6a830c3d` exit `0`、`gh pr view 4348` exit `0`                                                                                                   | 模擬器 PR #4572/#4609 與本機 Chromium 不能代替實體裝置                                                    |
| 不標記驗收鍵通過、不解除 HOLD、無敏感資料                        | 本文件全文                                                                                                                            | 兩鍵維持未通過／`HOLD`，原卡 `PAX-PAYMENT-CORE-20261009` 維持 `blocked`                                                                                                                                  | 敏感欄位掃描腳本（無卡號、token、金鑰、完整交易／訂單編號）                                                                                                       | 歷史章節（`---` 起至文末）原樣保留                                                                        |
| `prettier`、`git diff --check`、獨審與 CI 後合併 `dev`           | `docs/04-uat/passenger-app-20261009/PAX-PAYMENT-CORE-20261009.md`                                                                     | 本機完成格式與差異檢查，修正第 1 輪獨審 F1–F3 與 `51757066340` 後待交 `Claude2` 第 2 輪獨審                                                                                                              | `pnpm exec prettier --check`、`git diff --check`、`git diff --name-only origin/dev`                                                                               | 尚未取得 `Claude2` 第 2 輪獨審與交接後 CI 結論                                                            |

#### 第 1 輪獨審（候選 `27820d07`）退修逐項核對表

審查依據：`.local/pax-payment-core-20261009-dev-4-review-20261225/review-27820d07.md`（審查者：`Claude2`；基準：`897540401c6ec0c6f245bce4bf05b276bc19fa97`）。

| Finding／驗收項                       | 原始碼依據與修改位置                                                                                                                                                                        | 舊版重現 → 修正版結果                                                                                                                                                                                                                                            | 命令、退出碼、執行版本與證據位置                                                                                                        | 未驗項與具體限制                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| F1：多情境 Stage 與 masker 缺件誤列   | `tests/e2e/pax-psp-sandbox/evidence.ts:L288`（`maskedResponseFields`）、`sr-live-finance-001/{stage-receipt.ts,evidence.ts}`；本文件開頭、表 C、Stage 表、重判／差異節、兩鍵與缺件表第 5 項 | 誤將 `51726694004` 列為未做、漏列 `capture_readback_trade_status_source_unrecorded_by_masker`、建議改 `stage-receipt.ts` 補值 → 列入已實測（分列、`declined` 非發卡行拒絕），拆開 `stage-receipt.ts`（離線可驗）與 masker 兩件，註明 `totalAmount` 為該 run 原值 | `validatePaymentScenarioReceipt` exit `0`（`89754040`）；`git diff`/GitHub tree SHA 0 差異；`round2-judge-raw.txt`、`round2-verify.txt` | `stage-receipt.ts` 轉換與 masker 補記需另開開發卡，補齊後才需授權一次 Stage |
| F2：合成通知管線誤列整條未做          | `tests/unit/pax-payment-core-20261009/{recovery-notice-producer,recovery-notice-scan,recovery-notice-transport,charge-worker}.test.ts`；本文件驗收鍵 2                                      | 整條列為未做 → 移入已實測（producer 23、scan 3、transport 19、charge-worker 6 全過，模擬 DB 與模擬傳輸），未做僅留真實 PostgreSQL 整條串接                                                                                                                       | `run-51736939441/unit-test-results.json` 核對（51/51 passed、0 failed / 0 skipped）；`round2-verify.txt`                                | 真實 PostgreSQL 串接與真實 FCM／實體手機通知仍未測                          |
| F3：歷史章節指引「2026-12-23 對帳節」 | 本文件分隔線 `---` 前現況段（歷史原文第 302 行起未動）                                                                                                                                      | 改標題為 2026-12-25 後舊指引失效 → 在 `---` 前新增對應說明，指明即本節、最新收據為 `51736939441`、`51404743184` 見表 C                                                                                                                                           | 歷史章節（`---` 至文末）逐位元組比對 `PASS`；`round2-verify.txt`                                                                        | 歷史原文依規定不改動                                                        |
| 順手更新：run `51757066340` 狀態      | 本文件摘要、固定版本表、表 B、§0.7 表                                                                                                                                                       | 三處寫 `pending`、表 B 寫「待執行完成」 → 全數更新為 `cancelled`（`2026-12-25T08:51:27Z`，0 個 job，無成品）                                                                                                                                                     | 審查目錄 `run-51757066340.txt`；全文無殘留 `51757066340` pending 敘述                                                                   | 不影響 `a8a8440a`（`51736939441`）與基準七目錄 0 差異之結論                 |

> **歷史章節索引對應說明**：下方分隔線以下（2026-10-11 至 2026-10-14）之歷史實作檢查點全文原樣保留、未改動。其中多處所稱「上方 2026-12-23 同版證據對帳與目前結論／2026-12-23 對帳節」即對應本節（現標題為「2026-12-25 同版證據對帳與目前結論」）；其所稱新收據 run `51404743184`（`5fed50e4`）見上方表 C，最新已完成之託管 PG／HTTP 收據一律以本節 run `51736939441`（`a8a8440a`）為準。

---

## Historical implementation checkpoints (2026-10-11 to 2026-10-14; preserved verbatim)

> 以下為 2026-10-11 至 2026-10-14 之歷史實作檢查點紀錄。所有歷史失敗、略過、舊 SHA 與環境限制均**原樣保留**；下方僅於四處逐列加註交叉引用（`Required coordination / remaining work` 段落、`SQL field comparison for binding` 標題、`Field-by-field charge / billing SQL audit` 標題，以及 2026-10-14 驗證表 `Lawful bind rejected by mixed $2 inference` 列），本章其餘過時之 hosted PG/HTTP 待執行敘述一律以上方「2026-12-23 同版證據對帳與目前結論」的新收據（run `51404743184`，actual checkout `5fed50e431d243a555e08b08cc7647780acc73ad`）為準，且 PSP／Stage／FCM／真機／正式扣款政策／通知期限／部分退款規則／獨立審查等非 PG/HTTP 項目**不因此視為完成**。

Owner: Codex. Reviewer: Codex2. Source base:
`62a73710e87c0163c7e82a5956612be558e554bf` (real Booking PR #2553 delivery).
This is an implementation checkpoint, **not a candidate or acceptance**.

## Authority and actual callers

- Full original task/common and registered supplement
  `.local/continue-completion-frontier-20261011T0710Z/PAX-PAYMENT-ORIGINAL-SOURCE-AFTER-REAL-BOOKING-DELIVERY.md`
  were read; user 2026-10-10 decision prohibits all cancellation charges.
- SA/SD §4 uses `PSP_TOKEN_ENCRYPTION_KEY_NAME`; §8 requires encrypted tokens,
  completion capture, the existing billing authority, recovery, and unpaid fences.
- P5 source `docs/02-architecture/phase1-p5-s3-multi-taxi-20260720/source_specs/01_system_development_team_spec_20260720.md`
  §12 defines `not_selected/authorized/captured/failed/refunded/manual_recovery`.
- Formal allocation is V0115, `V0115__passenger_payment_core.sql`, primary tables
  `passenger.psp_tokens`, `passenger.payment_idempotency_keys`,
  `passenger.payment_charge_records`. V0056, V0060 and V0084 govern existing billing
  columns, attempt count/actions, and currency `TWD`.
- `OwnedMobilityService.buildMultiTaxiCertificateEvent` supplies `fareMinor` from
  committed driver-completion fare (`task.fare`), not a passenger fare quote.
  `executeDriverCompletionOutboxEffect` / `publishMultiTaxiCertificateEvent`
  emit `owned-mobility.multi-taxi-trip.completed` through a durable completion
  outbox. A listener can be added inside the authorized payment directory.
- `PassengerBookingService.createRide` and
  `PassengerBookingRepository.commitBooking` are the valid payment-method and
  unpaid-create seams. Preserve the existing transaction callback and cancellation.
- `PassengerAccountService.deleteAccount` and
  `PostgresPassengerAccountTransaction.anonymize` are deletion seams. The latter
  is also called by `FacebookDataDeletionService.delete`, so a defensive guard
  there must cover that alternate path without editing the OAuth directory.
- Billing recovery currently uses `PlatformManualPaymentRecoveryPort`; its
  repository independently changes the billing authority. A new adapter must
  preserve state agreement and avoid treating `accepted` as a successful capture.

## First independently verifiable unit (2026-10-11)

Added `PaymentProviderPort` (bind/3DS, capture/refund, explicit readback and
unknown acknowledgement), `FakePaymentProvider`, `PaymentTokenCipher` and
`paymentRuntimeFromEnv`. No network calls, API/module registration, financial
ledger, production migration or booking/account changes in this checkpoint.

Cipher uses AES-256-GCM, fresh 12-byte nonces and 16-byte tags. AAD binds schema,
version, key ID, passenger and method. The secret slot is exactly
`PSP_TOKEN_ENCRYPTION_KEY_NAME`, whose proposed internal value is a JSON keyring
`{activeKeyId,keys:{id:base64_32_bytes}}`; old keys must be retained during rotation.
No plaintext token/cipher/key/error-cause logging. No Secret Manager access.
The configuration helper requires explicit `PSP_PROVIDER=fake`, complete SD §4
settings and sandbox=true. `DRTS_ENV` is the product environment: shared dev's
`NODE_ENV=production,DRTS_ENV=development` is permitted; absent/unknown/production
`DRTS_ENV` rejects fake selection even with missing settings. Uncontracted real
adapters remain unavailable. Startup enforcement still requires module wiring.

## Verification ledger (retain unresolved rows)

| Finding / acceptance                               | Source / change                               | Old → new                                                                                                                               | Command / exit / version / evidence                                                                                                                                                                                         | Unverified / concrete limits                                                                                                                             |
| -------------------------------------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token confidentiality/integrity/rotation           | `payment-token-cipher.ts` encrypt/decrypt/AAD | No payment implementation at source base → production cipher called by unit tests, tamper and wrong-owner/method rejected               | `pnpm exec vitest run tests/unit/pax-payment-core-20261009/security-boundary.test.ts`, exit 0, 1 file / 26 tests passed; `.local/pax-payment-core-20261009/security-boundary.log`; Node 22.23.2, pnpm 10.33.0, Vitest 4.1.4 | No persisted tokens / real key rotation / hosted PG claim                                                                                                |
| Fake production/config matrix                      | `payment-runtime.config.ts`, fake constructor | No provider → production/unknown/absent rejected; all partial groups disabled; test/development/staging enabled with synthetic settings | Same 26-test run, exit 0; production helper and constructor are real, no mocked selection                                                                                                                                   | API startup module registration not yet implemented                                                                                                      |
| One-use binding / 3DS / money idempotency readback | `fake-payment-provider.ts`                    | No provider → synthetic credential exchange, replay, changed payload refusal, 3DS/pending/declined, capture/refund readback covered     | Same 26-test run, exit 0; fake is the external PSP boundary, not persistence evidence                                                                                                                                       | Contracted PSP hosted fields, browser, challenge callback, real money remain external gate                                                               |
| Source lint                                        | New payment directory and test                | New files checked                                                                                                                       | `pnpm exec eslint apps/api/src/modules/passenger-app/payment tests/unit/pax-payment-core-20261009 --max-warnings=0`, exit 0; `.local/pax-payment-core-20261009/security-lint.log`; Prettier write exit 0                    | Scoped only                                                                                                                                              |
| `pax-payment_bind_charge_and_states`               | Original task, SD §8, V0115/V0056/V0060/V0084 | Not implemented yet beyond provider boundary                                                                                            | Pending                                                                                                                                                                                                                     | Binding SQL/API, completion capture, durable attempts, full state mapping/refunds and independent review/CI remain                                       |
| `pax-payment_security_and_recovery`                | Original task/common/P5 §12                   | Cipher/config tests passed; financial fences/recovery remain                                                                            | Pending                                                                                                                                                                                                                     | Missing canonical retry count/delay policy; production startup, notification, unpaid booking/delete fences and hosted PG/HTTP/provider acceptance remain |

Repository dependencies were installed in this isolated worktree from the local
pnpm cache (`pnpm install --offline --frozen-lockfile --ignore-scripts --filter
drts-fleet-platform --filter @drts/api...`, exit 0). The supplied canonical-root
node*modules links were removed without touching their targets. Contracts and
control-plane-auth builds both exited 0. The untracked `.husky/*`delegation
wrappers use the installed Husky 9.1.7`husky` script, so the installed task guard
delegates the original tracked pre-commit/commit-msg chain; core.hooksPath and
tracked hooks/configuration were not changed or bypassed.

## Required coordination / remaining work

The original task says failures retry "依政策"; SD §8 and P5 §12 do not define
the retry maximum, interval/backoff, or handling of definitive decline versus
unknown acknowledgement. Search of current canonical architecture/decision and
payment recovery code found no approved payment retry schedule. This is a
financial business policy, so no arbitrary numeric default is introduced. Owner
recorded the exact gap through the active release `progress` command for Supervisor
coordination. Safe independent token/provider work continues; this checkpoint is
not a full source handoff. No previous Payment candidate/review/PR exists.

All hosted PG, API/HTTP, browser, notification and contracted PSP acceptance are
unexecuted _(歷史狀態；託管 PG 19 案與 HTTP 8 案已改指向本文件上方「2026-12-23 同版證據對帳與目前結論」的 run `51404743184`（`5fed50e4`）收據，Stage／FCM／真機／正式特店仍缺件)_. No servers, containers, cloud authentication, external secrets,
real provider calls or deployments were started on this VM.

## Second checkpoint: persisted binding and defensive deletion guard

First published anchor: `93cf5bb92351543af5db84ced1086be7a8ae25b6`.
Added V0115, `PaymentMethodRepository`, `PaymentMethodService`,
`PaymentMethodController` and the append-only module providers/controller.
GET/POST/DELETE payment-methods and PUT default use `PassengerAccountService.getMe`
to validate the actual live passenger identity. Repository mutations lock the
active account in a transaction. The binding claim is committed before provider
exchange; replay with another owner is refused before contacting the PSP.
Exchange errors retain the pending claim, and completion atomically writes the
encrypted method and journal outcome. Responses explicitly project metadata or
3DS/pending status, never a provider object with extra token fields.

Removal clears the encrypted token only after checking owned noncancelled
financial obligations; expired cards remain removable. Default mutation requires
an active unexpired owned card and serializes on the account row. Fake refunds
now refuse totals above the original capture even with another refund key.

`PostgresPassengerAccountTransaction.anonymize` checks unpaid/active obligations
inside its existing transaction. This covers both DELETE /me and the existing
last-identity Facebook deletion caller; refusal rolls back session revocations
and leaves anonymization/financial retention unchanged. The new helper's booking
mode is **not wired yet**. No cancellation handler or fee was changed.

### SQL field comparison for binding (PG still unexecuted — 歷史紀錄；最新逐欄對照與託管 PG 收據見上方 2026-12-23 對帳節)

| Formal V0115 column / type                                                                      | Production SQL arguments / projection                                                                                                                                     |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `psp_tokens.payment_method_id uuid`                                                             | claim `entity_id`; INSERT $1; `row.payment_method_id` → `paymentMethodId`                                                                                                 |
| `drts_passenger_id varchar(100)`                                                                | authenticated owner, INSERT $2; every method lookup/update filters owner; matches V0109 account key                                                                       |
| `provider text`                                                                                 | INSERT $3; provider name from configured backend; not in public projection                                                                                                |
| `token_envelope jsonb`                                                                          | INSERT $4::jsonb; AES-GCM envelope only; no plaintext credential/token argument to SQL                                                                                    |
| `last4 varchar(4), card_type varchar(40)`                                                       | INSERT $5/$6, validated provider display metadata; `last4/cardType` projection                                                                                            |
| `expiry_month varchar(2), expiry_year varchar(4)`                                               | INSERT $7/$8; string/format and expiry validated; numeric SQL comparison uses these actual columns                                                                        |
| `is_default boolean`                                                                            | INSERT computed NOT EXISTS under account lock; default change clears then sets; public boolean projection                                                                 |
| `status text, removed_at timestamptz`                                                           | defaults active; removal sets removed, clears envelope/default, stamps now; constraint enforces removal shape                                                             |
| `created_at timestamptz`                                                                        | default now; list ordering only; no fabricated API timestamp                                                                                                              |
| `payment_idempotency_keys.idempotency_key text`                                                 | `pax:bind:` + SHA256(provider/credential); INSERT $1; replay filters operation=bind and locks row                                                                         |
| `operation text, drts_passenger_id varchar(100), entity_id uuid, credential_digest varchar(64)` | literal bind, owner $2, reserved random method UUID $3, digest $4; global unique credential index; no raw credential stored                                               |
| `outcome text, error_code text, created_at/updated_at timestamptz`                              | pending default; completed/pending/action_required/failed updates scoped to owner; fixed error classification; concurrent incomplete responses cannot overwrite completed |
| `payment_charge_records` / existing billing authority                                           | DDL reservation only; **no charge/state writer yet**. Its SQL/row/state acceptance remains pending; do not treat the reservation as financial delivery.                   |

### Additional findings / checks

| Finding / acceptance                         | Source / change                                                        | Old → new                                                                                                                         | Commands / exits / evidence                                                                                                                                                                                                                                                                                                                                                                                                               | Limits                                                                                                                           |
| -------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Unpaid account deletion                      | `anonymize`, `assertNoUnpaidPassengerRides`                            | Actual repository at anchor 93cf5bb permits deletion → current repository rejects with pending_payment_block and no anonymization | `PAX_PAYMENT_ACCOUNT_SOURCE="$PWD/.local/pax-payment-core-20261009/account-repository-93cf5bb.ts" pnpm exec vitest run tests/unit/pax-payment-core-20261009/historical-deletion-probe.test.ts`: exit 1, **1 actual failing test**, old promise resolves; `deletion-old-93cf5bb-retry.log`. Current same probe included in regression: pass. Historical source extracted with git show, only imports rewritten; active worktree not reset. | Database replies mocked; no PG engine/constraint/concurrency proof. Both production deletion paths share this repository method. |
| Binding journal/ownership/confidentiality    | binding repository/service/controller/module                           | Absent at 93cf5bb → real service and production SQL orchestration tested with database/PSP boundaries mocked                      | `pnpm exec vitest run tests/unit/pax-payment-core-20261009 tests/unit/pax-account-session-20261009 tests/unit/pax-facebook-login-20261009 tests/unit/pax-booking-history-20261009`: exit 0, **15 files / 419 tests passed**; `checkpoint-regression.log`                                                                                                                                                                                  | No HTTP server, provider contract, 3DS browser, actual PG or billing capture evidence                                            |
| Typecheck and lint                           | All second-checkpoint source/test changes                              | First binding typecheck exit 2 (strict indexing of body key) → fixed, final API typecheck exit 0                                  | `pnpm --filter @drts/api typecheck`: exit 0, `checkpoint-typecheck.log`; original failure `binding-typecheck.log`. Scoped `pnpm exec eslint ... --max-warnings=0`: exit 0, `checkpoint-lint.log`                                                                                                                                                                                                                                          | Scoped source + API compiler; no full hosted CI claim                                                                            |
| Historical probe initial environment failure | Historical extracted repository import                                 | Initial missing Nest package → rewrote import to isolated installed API dependency → actual test executes/fails as above          | `deletion-old-93cf5bb.log`: exit 1, **0 tests**, not a valid behavioral reproduction; retained separately from successful reproduction setup                                                                                                                                                                                                                                                                                              | No canonical-root dependencies linked; no claimed pass from fixture failure                                                      |
| Repository classification/whitespace         | task-owned files                                                       | Current tracked repository classification validated                                                                               | `node tools/ci/check-repo-classification.mjs`: exit 0, `checkpoint-classification.log`; `git diff --check`: exit 0                                                                                                                                                                                                                                                                                                                        | New files also checked on staged commit via original hooks; not full CI                                                          |
| `pax-payment_bind_charge_and_states`         | Binding source available; completion/recovery/refund source incomplete | Partial implementation only                                                                                                       | No acceptance recorded                                                                                                                                                                                                                                                                                                                                                                                                                    | Real billing/state writer, retry/manual recovery/notice, platform refund, PG/HTTP/independent same-SHA review/CI remain          |
| `pax-payment_security_and_recovery`          | Cipher/config/bind ownership/deletion guard verified in scoped tests   | Security source advances; entire recovery incomplete                                                                              | No acceptance recorded                                                                                                                                                                                                                                                                                                                                                                                                                    | Unpaid booking transaction guard and approved retry policy remain, plus hosted tests/external provider gate                      |

All local evidence files above are under this isolated worktree's
`.local/pax-payment-core-20261009/`; final test/tool versions remain Node 22.23.2,
pnpm 10.33.0, Vitest 4.1.4. Every launched local check finished and its results
were read. No review candidate is locked, no `done`/acceptance was written.

### Exact Supervisor coordination requests before remaining shared integration

1. Provide/cite the approved payment retry maximum and delay/backoff, and the
   treatment of unknown acknowledgement versus definitive decline. Existing
   original/SD/P5 authority only says retry by policy, so financial defaults are
   absent. No policy values were fabricated in source or configuration.
2. Extend the original task's test scope (after overlap check) to
   `tests/unit/pax-booking-history-20261009/`. Its
   `production-booking-fixture.ts` creates `paymentMethodId: "payment-unit"`,
   `booking-history-spec.test.ts` creates `"pm-1"`, and
   `booking-atomicity.test.ts` assumes no account FOR UPDATE during commit.
   These are actual callers of the production service/repository that must be
   updated to supply an owned valid method/account-locked payment transaction
   when the required unpaid/method guards are wired. Current task scopes permit
   only `tests/unit/pax-payment-core-20261009/` and API tests, so those predecessor
   fixtures were read but not edited. Preserve their R2/R9 assertions and add
   proper positive payment prerequisites; do not relax them or insert fallback
   payment IDs just to keep old mocks passing.

The original owner continues this task; these are coordination gaps, not a new
helper task, external PSP gate waiver, candidate or source completion claim.

## Publication and CI repair checkpoint

Published binding/deletion source checkpoint:
`f549b8be3c9b95be89059579d9b77278338b667e`.
Draft PR: <https://github.com/ajoe734/drts-fleet-platform/pull/2555>.
Local, remote branch and draft head were checked equal before publication;
base62 → HEAD trailer checker ran with `COMMIT_TRAILER_BYPASS` unset (2 commits
OK), and the worktree was clean. This remains an incomplete draft, not handoff.

Both automatically started hosted runs for f549b8be finished and were read:

- CI [38127142993](https://github.com/ajoe734/drts-fleet-platform/actions/runs/38127142993):
  **failure**, 11 SUCCESS / 2 FAILURE. Product smoke root typecheck found three
  test-only errors in this task (two exactOptionalPropertyTypes call-record
  fields storing undefined, one unchecked Buffer index). Aggregate Smoke
  acceptance also failed. Exact log retained in
  `.local/pax-payment-core-20261009/ci-38127142993-failed.log`.
- CI integration
  [38127143023](https://github.com/ajoe734/drts-fleet-platform/actions/runs/38127143023):
  workflow success, **5 SUCCESS / 12 SKIPPED**. Build/typecheck/unit/integration
  and individual E2E gates were skipped; `e2e` only ran the aggregate step.
  This is explicitly **not full CI or runtime acceptance**.

The three test typing errors were corrected without changing product behavior.
`pnpm exec vitest run tests/unit/pax-payment-core-20261009` passed 4 files / 52
tests, exit 0 (`type-fix-unit.log`); test lint exit 0 (`type-fix-lint.log`). First
local `pnpm typecheck:root` retry exited 2 because the earlier API-only filtered
installation omitted other workspace packages; it contained no remaining errors
in this task (`root-typecheck-fixed.log`). Installed all workspace dependencies
from the offline cache with `pnpm install --offline --frozen-lockfile
--ignore-scripts` (exit 0, no source/lockfile change). Then
`pnpm typecheck:root` **passed, exit 0** (`root-typecheck-full-install.log`).
This corrects the earlier omission: API typecheck alone never validated the root
test files. CI for the newly published typing-fix head must be read separately;
the failed f549b8be result is retained, not overwritten or reported as success.

The approved retry-policy and Booking test-scope coordination requests above
remain unresolved; full charge/recovery/refund/booking source is not complete.
Neither acceptance key, candidate handoff, independent approval nor `done` has
been recorded.

## Caller regression and UUID reference repair

Adjacent published checkpoint:
`2b8934762dd117e33ff71bb415cc596527e42751`. Its CI
[38127675470](https://github.com/ajoe734/drts-fleet-platform/actions/runs/38127675470)
finished/read: root/workspace typecheck and migration application passed, root
unit step passed, API units **1665 passed / 1 failed (174 files)**. The sole
failure was the preexisting Facebook caller test forbidding any billing SQL,
which now conflicts with the required unpaid authority read. The product guard
was retained; within the original allowed API test scope, the test now explicitly
checks the owner's unpaid read and still forbids all financial writes. A new
negative test invokes the real `FacebookDataDeletionService.delete` and real
account repository, refuses debt, rolls back, and returns no deletion receipt.
`pnpm --dir apps/api exec vitest run tests/unit/facebook-data-deletion.repository.test.ts`
passed **5 tests**, exit 0; `facebook-caller-unit.log`. Old CI failure log is
`ci-38127675470-failed.log`. Integration run 38127675482 succeeded with the same
draft skip limitation; it is not full source acceptance.

An additional finding during caller/SQL inspection: the UUID PK admits
case-equivalent input, while the previous method-removal obligation query compared
the order JSON string literally. An upper/lowercase spelling could therefore
miss a reference even though owned-method lookup resolves the same UUID.
`PaymentMethodService.paymentMethodId` now canonicalizes the UUID, and
`PaymentMethodRepository.remove` compares both order reference and parameter in
lowercase. This protects references saved by the current Booking caller, which
previously forwarded the request spelling verbatim. No payment IDs are invented.

| Finding / requirement               | Actual boundary / repair                                                                                      | Old → new evidence                                                                                                                                                                                      | Commands / limits                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Case-equivalent removal/default IDs | production service `paymentMethodId`, repository `remove`, formal V0115 uuid PK and OwnedOrder JSON reference | Extracted real 2b893476 service forwards uppercase; same service probe expects canonical owner-scoped argument and fails **1 executed test / 1 other probe passes** → current real service probe passes | `PAX_PAYMENT_METHOD_SOURCE="$PWD/.local/pax-payment-core-20261009/payment-method-service-2b893476.ts" pnpm exec vitest run tests/unit/pax-payment-core-20261009/historical-deletion-probe.test.ts`, exit 1, `method-case-old-2b893476.log`; source snapshot imports only rewritten, no active-tree reset. Repository query examined against formal UUID/JSON fields; actual PG case/race behavior still unverified. |
| Direct Facebook caller / retention  | API unit file, existing real service+repository                                                               | Old blanket no-billing-read assertion fails exact CI SHA → updated no-financial-write and debt refusal cases pass                                                                                       | 5 API caller tests pass, exit 0; PostgreSQL replies are mocked, not a fabricated PG engine. Preserve other-owner/stale-identity/remaining-login/rollback checks.                                                                                                                                                                                                                                                    |
| Affected regression                 | root Payment + Booking + Account + Facebook suites                                                            | All previous scoped cases plus new normalization probe pass                                                                                                                                             | Same four-suite command, **15 files / 421 tests**, exit 0; `uuid-caller-regression.log`                                                                                                                                                                                                                                                                                                                             |
| Compiler/lint                       | Current product normalization and caller-test changes                                                         | root and API compiler both pass                                                                                                                                                                         | `pnpm typecheck:root`, exit 0 (`uuid-root-typecheck.log`); `pnpm --filter @drts/api typecheck`, exit 0 (`uuid-api-typecheck.log`); scoped ESLint exit 0 (`uuid-caller-lint.log`)                                                                                                                                                                                                                                    |

Canonical L1/L2 product/spec/execution bundles were also searched for payment
retry policy during the CI wait; no approved maximum/delay was found. Both
Supervisor coordination requests remain. These repaired source checkpoints still
do not implement the pending completion/dual-state/retry/recovery/notice/refund/
booking work or supply either original acceptance key.

## Exact Booking prerequisite grant and transaction guard

Latest binding checkpoint `ab167c2cad6a789f5c3fd576d6b95e99f275abc4`
hosted CI [38128935251](https://github.com/ajoe734/drts-fleet-platform/actions/runs/38128935251)
completed/read **13 SUCCESS / 0 FAILURE**. Integration
[38128935252](https://github.com/ajoe734/drts-fleet-platform/actions/runs/38128935252)
completed/read **5 SUCCESS / 12 SKIPPED**, not full integration/runtime acceptance.
Both JSON results are retained under `.local/pax-payment-core-20261009/` as
`ci-ab167c2-main.json` and `ci-ab167c2-integration.json`.

Supervisor updated the original task's spec to
`.local/continue-completion-frontier-20261011T0710Z/PAX-PAYMENT-EXACT-ORIGINAL-BOOKING-FIXTURE-PAYMENT-PREREQUISITE-SUPPLEMENT.md`
and granted only the three explicitly listed Booking fixture/test files. This
resolves coordination request 2 above; the broader Booking test directory remains
outside the write scope. Full supplement was read. The retry-policy gap remains,
with explicit validated injected policy and synthetic test policy authorized;
there are no invented real financial default values.

`PassengerBookingService.createRide` requires and canonicalizes a UUID method,
without constructing a fake/fallback reference. `commitBooking` now rechecks
active account, unpaid obligations and owned active/unexpired method, under
account/method locks on the SAME PoolClient before order/token/history writes.
Method lookup uses the existing production `requireActivePaymentMethod` query
against formal V0115 fields. Account/default/remove and Booking share the account
lock order. Cancellation handlers/fees, dispatch and transaction failure cleanup
are unchanged. Financial completion writers still await implementation, so this
is not an end-to-end concurrency/charge claim.

| Finding / requirement                               | Real boundary / change                                                                                                                         | Old → new execution                                                                                                                                                                                                                                                                                                                                          | Verification / concrete limits                                                                                                                                                                                                                                                                              |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unpaid new-booking fence                            | `PassengerBookingRepository.commitBooking`, `assertPassengerCanBook`, existing unpaid authority query                                          | Real ab167c2 repository git-show snapshot, with imports only rewritten, allows unpaid booking and resolves persist callback → current repository rejects debt before callback                                                                                                                                                                                | Old probe exit 1, **1 executed FAIL / 11 filtered SKIP**, `booking-debt-old-ab167c2.log`; initial Nest import setup failure exit 1 / **0 tests** retained separately as `booking-debt-old-ab167c2-setup.log`, not behavioral evidence. Actual PostgreSQL/HTTP unexecuted.                                   |
| Exact delivered Booking fixtures need valid methods | Three granted test files; genuine Account/Booking/MultiTaxi/Owned/repository paths retained                                                    | Unmodified test files checked equal to immutable source62 before changes; applying new Payment guards executes **62 FAIL / 96 PASS**, `booking-original-prerequisite-failure.log` → first prerequisite repair **157 PASS / 1 FAIL**, `booking-prerequisite-fixed.log` → complete positive account-owner SQL responses **158 Booking PASS**, no skipped cases | Initial remaining account-switch failure came from fixture SQL hardcoding OWNER instead of the configured fixture account. Only granted fixture was repaired; no access/realm/cancellation tests edited. Each exact method lookup remains UUID+owner matched, not unconditional rows.                       |
| R2/R9 unchanged financial/ownership authority       | Original four lead values, all nine fault groups, lost COMMIT/rollback eviction, pending-history, terminal compensation and cancellation cases | Existing cases pass with owned formal method rows; positive assertions now require account/debt/method reads in order before any insert on same transaction. Failed persistence still has no compensating order lock/write                                                                                                                                   | Payment+Booking **10 files / 224 PASS**, `booking-payment-regression.log`; all affected Payment+Booking+Account+Facebook **16 files / 433 PASS**, `booking-full-affected-regression.log`; exit 0, no skips.                                                                                                 |
| Required method/account negative paths              | Real service+repository and SQL response boundary                                                                                              | Missing/malformed IDs, foreign/nonmatching/expired/removed method responses, deleted account and unpaid obligations refuse all inserts and publication; valid owned method succeeds                                                                                                                                                                          | New `booking-payment.test.ts`, 12 tests; expiry/status filtering is PG's external boundary (mocked rows), not an engine simulation. Root/API typecheck and scoped ESLint exit 0: `booking-root-typecheck.log`, `booking-api-typecheck.log`, `booking-lint.log`; Node 22.23.2 / pnpm 10.33.0 / Vitest 4.1.4. |

Completion capture, actual dual billing/charge status writes, durable retry,
unknown acknowledgement, recovery notices, platform refunds, PG/HTTP and full
same-SHA independent review remain. Neither original acceptance key is recorded;
this is still an incomplete draft/source checkpoint, not candidate or `done`.

## Explicit injected capture policy decision boundary

Booking source checkpoint:
`aff151fb531869396acbdb3fd81d5191f42bfeab` (ordinary non-force push, PR head
verified equal). `payment-capture.policy.ts` now defines the explicitly injected
`PaymentCapturePolicy` and validates ALL three fields:
`retryDelaysMs`, `retryDefinitiveDeclines`, `unknownReadbackDelaysMs`.
Missing/partial/unknown fields, sparse arrays, noninteger/negative/nonfinite
delays and nonboolean decline policy fail without a fallback. The capture maximum
is one initial request plus the supplied retry schedule length. Schedules are
copied and frozen. No configuration name, environment default, production retry
numbers or deployment settings are invented.

`captureDisposition` distinguishes definitive retryable failures from unknown
acknowledgement. Unknown/pending can only schedule a readback of the original
order key, on its separate supplied readback budget; exhausting either applicable
budget requests `manual_recovery` and a recovery notice. Nonretryable failures
never schedule another capture. `accepted`, invalid provider results and an empty
completion reference cannot produce captured status. Only completed acknowledgement
or completed readback yields captured. The output is a decision, NOT an actual
ledger write/attempt increment, refund, notification, scheduler or retry executor.
This boundary is not wired into a money workflow yet.

| Finding / requirement                               | Source / formal boundary                                                                          | Verification / evidence                                                                                                                                                                                                                                                                                                                                                         | Remaining limit                                                                                                                                                                                                   |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retry business values absent                        | Supervisor's exact supplement permits validated explicit injection and synthetic TEST policy only | `pnpm exec vitest run tests/unit/pax-payment-core-20261009/capture-policy.test.ts`, exit 0, **25 PASS**, `capture-policy-unit-final.log`; missing/invalid policy refuses, caller mutation cannot change schedule                                                                                                                                                                | Approved real policy values still need Supervisor coordination; no product defaults created. New capability did not exist at source62; no behavioral old-policy probe is claimed.                                 |
| Unknown acknowledgement / durable count distinction | Real `captureDisposition`, real FakePaymentProvider capture/readback                              | Lost-response test calls the real fake once, classifies local unknown as failed/readback, then classifies original-key completed readback as captured; definitive decline boolean/budget exhaustion/notice cases covered                                                                                                                                                        | Synthetic PSP boundary only. Durable DB persistence, crashes, replica races, automatic execution and delivery remain unimplemented/unverified.                                                                    |
| Source checks                                       | All affected source/tests                                                                         | **17 files / 458 PASS**, exit 0, `policy-affected-regression.log`; root and API typecheck exit 0 (`capture-policy-root-typecheck.log`, `capture-policy-api-typecheck.log`). First scoped ESLint exit 1 for `no-control-regex` (`capture-policy-lint.log`) → equivalent code-point validation, final lint exit 0 (`capture-policy-lint-fixed.log`) and final policy unit 25 PASS | The 458-test run preceded that equivalent lint-only expression repair; final 25-test run exercises repaired source. Node 22.23.2 / pnpm 10.33.0 / Vitest 4.1.4. Hosted CI for each published SHA read separately. |

The first Booking checkpoint commit-message guard refused lowercase agent trailer
`codex`; the staged source was preserved and publication succeeded with actual
owner trailer `Codex` / reviewer `Codex2`, without bypassing or modifying either
the task guard or original Husky chain. Source62 → aff151fb trailer checker then
passed all five commits with bypass unset. Remaining full financial workflow and
both acceptance keys from prior rows are still pending, not waived by these
decision tests or the earlier green binding CI.

## Completion, durable capture/readback, and manual recovery checkpoint

Dispatch resumed from published `1a735f573746d71560d0809ea7c79cc7a32f04d1`.
The initial completion source anchor is
`dfc9f7edae89096b5ff4b76b85a7dec2455f2bcd`, ordinarily pushed to the same
draft PR [#2555](https://github.com/ajoe734/drts-fleet-platform/pull/2555).
This section records the subsequent tested repair; the final published source
identity/run results are recorded through the active-release task `progress`
and `.local/pax-payment-core-20261009/charge-published-identity.json`.
There is still **no candidate, handoff, acceptance or done**.

`PaymentChargeService.onTripCompleted` subscribes to the actual durable
`owned-mobility.multi-taxi-trip.completed` event, not the tenant-only settlement
event. `PaymentChargeSession.initialize` resolves the owner from formal V0113
Booking history, locks that account first, and reads the completed order/task
from formal V0011/V0056. The runtime, owner, completed states, task fare/currency
and completion time must agree. The selected method UUID is taken from the
server order. The actual task fare is used, matching CertificateSupport's
receipt total; the quote and separately reported toll are never added to it.
Guest orders, including legacy non-UUID guest IDs, acquire no first-party
financial records. Cancellation never enters this writer.

The one-order capture key is `pax:capture:<canonical order UUID>`. Its journal,
billing authority and charge ledger are committed before PSP execution. Since
the card is already selected, an unpresented obligation is `failed` with
`unavailable` and attempt zero, rather than the P5 UI's `not_selected` (which
means no method selected). No PSP authorization is fabricated. Missing policy,
provider or cipher leaves that debt unpaid and sends no money request. The
production module currently has **no approved PAYMENT_CAPTURE_POLICY binding**;
it remains disabled for money until Supervisor supplies the real policy.

A dedicated PG session holds an order advisory lock across short transactions
and PSP I/O; there is no open transaction during PSP I/O. Before capture, the
writer reserves the attempt and commits `failed/unknown`, next operation
`readback`, and an operation UUID in both relevant ledgers/journal. A lost
pre-request COMMIT acknowledgement may reserve without sending; the conservative
recovery still reads the original key and never sends another capture. Readbacks
increment their separate durable count. UUID fencing rejects late writes after
another worker advances the operation. Billing/status/amount/currency/method/
capture-ref/count disagreement refuses processing, not silent reconciliation.
SQL/crypto/PSP exceptions are scrubbed; tokens appear only in memory at the PSP
boundary, never in repository SQL, returned objects, errors or logs.

`captureDisposition` now drives real writes: definitive eligible failures retry
under the same key at the explicitly supplied delays; unknown/pending/invalid
acknowledgements read back under their own budget; only completed acknowledgement
with a valid reference writes captured. Exhaustion atomically writes
`manual_recovery` in both tables and stamps `recovery_notice_requested_at` once
on the owned charge ledger. The owner and order are already recorded there.
The first a985 publication incorrectly inserted a new consumer outbox event;
the contract correction below removes that unsupported shared-transport write.
This is a durable notice request, **not completed notification delivery**.
The hosted `PaymentChargeWorker` scans due durable state at startup and every
second (operational polling, not a financial retry default); it requires DB,
PSP, cipher and explicit validated policy. Unit lifecycle checks use a fake
clock. No actual API/worker product runtime was started on this VM.

`PassengerCoreManualPaymentRecoveryPort` wires the existing authorized platform
Billing recovery caller to that same charge writer and notice request. Legacy manual
handoff remains accepted without pretending PSP success. The Billing receipt
transaction locks the account, verifies matching ledgers and records only the
recovery receipt for managed passenger payments; it cannot independently rewrite
their status or increment their attempt count. A legacy port claiming a core
result is refused. Existing platform `billing:write`, command-idempotency and
audit checks remain in the actual Billing service. Ops `retry_capture` remains
unavailable; automatic retries use the fenced worker. Platform refund API and
durable refund workflow are the next unfinished source unit.

### Field-by-field charge / billing SQL audit (PG unexecuted — 歷史紀錄；最新逐欄對照與託管 PG 收據見上方 2026-12-23 對帳節)

| Formal migration column / type                                                          | Actual writer / argument / read mapping                                                                                                                                                          |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| V0115 journal `idempotency_key text, operation text`                                    | initialize $1=`pax:capture:<order UUID>`, literal capture; replay SELECT locks and verifies operation                                                                                            |
| Journal `drts_passenger_id varchar(100), entity_id uuid, credential_digest varchar(64)` | authoritative history owner $2, canonical order $3; capture has NULL credential digest as formal CHECK requires                                                                                  |
| Journal `outcome, error_code, created_at, updated_at`                                   | pending default; unknown committed before request; completed only after acknowledged capture; failure enum errors, unknown uses NULL error_code; DB timestamps                                   |
| Charge `order_id uuid, payment_id varchar(255)`                                         | initialize $1 order, $2 deterministic `pax-payment:<order>`; formal history/payment FK; load matches billing order text and ID                                                                   |
| Charge `drts_passenger_id varchar(100), payment_method_id uuid`                         | initialize $3 history owner, $4 order method UUID; composite method-owner FK; method join has both fields                                                                                        |
| Charge `idempotency_key text`                                                           | initialize $5, references committed journal; immutable one-order provider key                                                                                                                    |
| Charge `amount_minor bigint, currency char(3)`                                          | initialize $6 validated safe integer from completed task/event; literal TWD; load bigint converted with safe-integer check and compared to billing                                               |
| Charge `status text`                                                                    | initialized failed/unavailable, never artificial authorization; failed/captured/manual_recovery transitions use real validated disposition                                                       |
| Charge `attempt_count integer`                                                          | default 0; begin $2 reserves only capture; finish preserves count; readback/manual handoff never adds a capture                                                                                  |
| Charge **new** `readback_count integer`                                                 | default 0, nonnegative CHECK; begin $3 increments readback/reset on definitive capture retry; policy uses separate budget                                                                        |
| Charge **new** `next_operation text, operation_id uuid`                                 | allowed capture/readback or NULL; initial capture; begin readback + $4 UUID; finish decision operation or NULL and clears UUID; WHERE old UUID fences late writes                                |
| Charge `provider_capture_ref text, provider_refund_ref text`                            | validated completed reference goes to finish $4 and public billing ref; refund reference reserved, not yet written                                                                               |
| Charge `last_error_code text, retry_at timestamptz`                                     | initial unavailable; pre-request unknown; finish $5/$7 classified error/explicit-policy deadline; no raw provider error                                                                          |
| Charge `completed_at timestamptz`                                                       | initialize $7 matches authoritative completed task; no wall-clock replacement                                                                                                                    |
| Charge `recovery_notice_requested_at timestamptz, created_at, updated_at`               | notice flag finish $8 stamps COALESCE once, DB creation/update timestamps                                                                                                                        |
| V0056 billing `payment_id, order_id, payment_method_token_ref`                          | initialize $1/$2/$3; method-token-ref is our method UUID, never PSP token; verified against the charge ledger                                                                                    |
| Billing `status, amount_minor, currency, provider_payment_ref`                          | initialize failed/$4/TWD; real disposition status + validated capture ref; dual-table transaction; currency follows V0084                                                                        |
| V0060 billing `attempt_count integer, available_actions jsonb`                          | count equals reserved charge captures; available_actions remains formal [] default; managed Billing receipt never increments count again                                                         |
| V0056 consumer outbox                                                                   | a985's invented event INSERT removed after contract verification; no current payment write to the shared consumer transport. A typed payment event/transport needs Supervisor scope coordination |

### Findings, failures and verified scope

All paths below are relative to this isolated task cwd. Versions: Node 22.23.2,
pnpm 10.33.0, Vitest 4.1.4. Full commands/cwd are the dispatched workspace and
the named test paths; logs are `.local/pax-payment-core-20261009/`.

| Finding / acceptance                                                                                    | Actual source and result                                                                                                                                                                                                                                                                           | Command / exit / evidence                                                                                                                                                                                                                                                                                                              | Remaining limitation                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Previously absent completion/capture writer                                                             | real completion service, charge session/repository, fake PSP; committed request precedes PSP, actual fare rather than quote/toll, duplicate completion sends once, refusal branches execute                                                                                                        | Initial `pnpm exec vitest run tests/unit/pax-payment-core-20261009/charge-workflow.test.ts`: **17 PASS**, exit 0, `charge-unit-initial.log`; expanded workflow/worker: **33 PASS**, exit 0, `charge-unit-status-final.log`                                                                                                             | New capability absent at 1a735; no invented old behavior reproduction. SQL replies/PSP are external mocks, not PG engine/race/transaction evidence                                         |
| Unknown / crash / due retry / manual notice                                                             | real repository and policy; lost PSP response, lost pre-send COMMIT response, failed completion write, restarted service, readback budget, future retry deadline, stale operation UUID, foreign owner/provider, billing drift all exercised                                                        | `pnpm exec vitest run tests/unit/pax-payment-core-20261009 tests/unit/audit-recovery-providers-20261002.test.ts`: **10 files / 141 PASS**, exit 0, `charge-core-recovery-regression.log`; final affected suite below covers later source tightening                                                                                    | Dedicated-session locks, replicas, real lost COMMIT and rollback effects still need hosted PG. Fixture supplies potentially committed snapshots; it is explicitly not a rollback simulator |
| Legacy Billing receipt writer would diverge or double-count core ledger                                 | actual new port invokes real core service; real Billing repository accepts managed matching status/count/amount/currency/ref, rejects drift or unmanaged claim; legacy internal manual adapter retained                                                                                            | Final `pnpm exec vitest run tests/unit/pax-payment-core-20261009/billing-recovery-writer.test.ts`: **8 PASS**, exit 0, `charge-billing-writer-final.log`; no copied SQL implementation or mock core writer in these repository tests                                                                                                   | Provider/auth boundary HTTP acceptance pending; Ops retry command still disabled; platform refund unfinished                                                                               |
| Existing Billing caller sequence prerequisite                                                           | original API suite preserved; one SELECT for passenger ledger added before the legacy receipt write                                                                                                                                                                                                | Original unchanged assertion: **10 PASS / 1 FAIL**, exit 1, `charge-billing-fixture-original.log` → `pnpm --dir apps/api exec vitest run tests/unit/billing-payment-exception.test.ts tests/unit/facebook-data-deletion.repository.test.ts`: **16 PASS**, exit 0, `charge-final-api-caller-regression.log`                             | Original financial-no-token-write assertions retained; this is fixture sequence repair, not a claimed PG reproduction                                                                      |
| Original Booking R2/R9, realm/account switch, unpaid/create/delete, binding/cipher/provider regressions | all original suites plus current payment/manual-recovery/worker source                                                                                                                                                                                                                             | `pnpm exec vitest run tests/unit/pax-payment-core-20261009 tests/unit/pax-booking-history-20261009 tests/unit/pax-account-session-20261009 tests/unit/pax-facebook-login-20261009 tests/unit/audit-recovery-providers-20261002.test.ts`: **21 files / 508 PASS**, exit 0, `charge-final-affected-regression.log`; no skips             | No browser/HTTP/server/DB/provider acceptance inferred from unit passes                                                                                                                    |
| Compiler failures preserved and repaired                                                                | initial canonical-root symlinks supplied at dispatch caused missing dependencies; isolated offline reinstall/build fixed that. dfc9 anchor had TS2366 in withOrder; explicit return fixed it. A new test's explicit undefined optional flag violated exactOptionalPropertyTypes; omission fixes it | initial typecheck exit 2 `charge-initial-api-typecheck.log`; install exit 0 `charge-dependency-install.log`; builds exit 0; TS2366 `charge-initial-api-typecheck-fixed.log`; API final exit 0 `charge-final-api-typecheck.log`; root test failure exit 2 `charge-final-root-typecheck.log`, final root check recorded separately       | No source/lockfile/config alteration for dependency setup; worktree-only symlinks removed, targets untouched                                                                               |
| First published anchor CI was genuinely red                                                             | dfc9 hosted Typecheck failed on TS2366, no root/workspace pass claimed                                                                                                                                                                                                                             | [CI 38133163242](https://github.com/ajoe734/drts-fleet-platform/actions/runs/38133163242): completed/read **11 SUCCESS / 2 FAILURE**, `charge-ci-first.json`, `charge-ci-first-failed.log`; [integration 38133163172](https://github.com/ajoe734/drts-fleet-platform/actions/runs/38133163172): completed/read **5 SUCCESS / 12 SKIP** | Draft integration is not full runtime acceptance. The repair must obtain new same-SHA CI, recorded with the final published identity                                                       |
| `pax-payment_bind_charge_and_states`                                                                    | Binding + actual capture/status source now present; whole task still incomplete                                                                                                                                                                                                                    | **Not recorded**; all previous failure/skip/limits retained                                                                                                                                                                                                                                                                            | Durable platform refund, approved deployed policy binding, exact-SHA independent reviewer, full hosted CI/PG/HTTP and protected merge remain                                               |
| `pax-payment_security_and_recovery`                                                                     | Previous encryption/fake/unpaid fences preserved; durable retry/readback/manual writer and notice request now present                                                                                                                                                                              | **Not recorded**                                                                                                                                                                                                                                                                                                                       | Actual notification delivery/first-party route readiness, full financial crash/concurrency matrix and contracted PSP remain unverified; refund/recovery source and policy gate unfinished  |

Final root typecheck after the test-only omission repair **passed, exit 0**:
`pnpm typecheck:root`, `charge-final-root-typecheck-fixed.log`. The final
8-test Billing writer run and its lint also passed, exit 0. Scoped source/test
ESLint passed, exit 0 (`charge-final-lint.log`), and repository classification
passed, exit 0 (`charge-final-classification.log`). Every listed check is
completed/read. Whitespace and full range/individual role+scope checks are
captured again with final publication identity.

The generic dispatch `wip(...)` anchor subject was rejected by the existing
literal Task-ID publication guard. Owner then read the exact original-source
supplement/guard and used its required literal subject with genuine Codex/Codex2
trailers. The original installed Husky 9.1.7 delegation wrappers were recreated
in this isolated worktree, preserving core.hooksPath and both tracked hooks;
the successful commit ran the original staged-file, Prettier, ESLint and trailer
chain. No HUSKY/hook/task-guard bypass, rebase, amend, force push or reset occurred.

## Adjacent checkpoint correction: closed notification contract

Further actual caller/contract reading found that
`packages/contracts/src/phase1-p5-s3-multi-taxi.ts::ConsumerNotificationOutboxRecord.eventType`
admits only assignment/disclosure/ETA/arrival/receipt/cancellation events. The
new `payment_recovery_required` event in a985 was unsupported and outside this
task's shared-contract authority. It is removed from the production SQL; the
original V0115 `recovery_notice_requested_at` field remains an atomic, once-only
request record with authoritative owner/order on the same ledger. Manual
recovery/status/attempt behavior remains, and no delivery success is claimed.

Exact Supervisor coordination boundary: adding a typed payment recovery notice
to `packages/contracts/src/phase1-p5-s3-multi-taxi.ts`, the real notification
event mapper/transport under `apps/api/src/modules/multi-taxi/`, and its formal
recipient/channel/delivery tests requires scope reconciliation with the owning
notification tasks. Those paths are not in this Payment dispatch. Do not relabel
a payment notice as receipt_ready or edit that foreign contract without the
Supervisor grant. Approved real capture-policy binding is still separately
missing. Neither gap waives either original acceptance key.

| Finding                                             | Real old source → repair                                                                                                                                                                           | Repro command / exit / evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Limits                                                                                                                                                                                                       |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| a985 emits an unsupported shared notification event | immutable `a985f951359bbabf908ec323a9036924f7ba6737` real `PaymentChargeRepository` calls the shared outbox INSERT; repaired real repository retains ledger request and emits no unsupported event | Source extracted with git show, only imports relocated, no active reset. `PAX_PAYMENT_CHARGE_REPOSITORY_SOURCE="$PWD/.local/pax-payment-core-20261009/charge-repository-a985.ts" pnpm exec vitest run tests/unit/pax-payment-core-20261009/charge-workflow.test.ts -t 'keeps recovery notice requests'`: **1 executed FAIL / 29 filter SKIP**, exit 1, `charge-notice-old-a985.log` → same probe current source **1 executed PASS / 29 filter SKIP**, exit 0, `charge-notice-fixed.log` | Narrow filter skips are not full regression. Both probes call the real repository/service/policy and synthetic PSP/SQL replies; no missing-package or 0-test reproduction, no claimed PG/delivery acceptance |

The earlier 508-test and hosted a985 results remain evidence for their actual
version; the contract repair receives a new full affected regression and new
ordinary published SHA/CI before the final progress report. No acceptance or
candidate is inferred from either version's scoped passes.

After the contract repair, the same full affected command completed/read:
**21 files / 509 PASS / 0 SKIP**, exit 0,
`charge-notice-affected-regression.log`. Root/API typecheck both passed, exit 0
(`charge-notice-root-typecheck.log`, `charge-notice-api-typecheck.log`), and scoped
Payment ESLint passed, exit 0 (`charge-notice-lint.log`). The unchanged API
Billing/Facebook caller suite's 16 PASS remains applicable; no caller source or
fixture changed in this notice-only correction. The current final source identity
will bind these checks, scope/role audit and hosted results in the referenced
publication evidence and machine-truth progress.

## 2026-10-11 continuation: platform full refund checkpoint

Adjacent source baseline remains `4230964c7c0e64d5b5cf43a12fb3a4f598084f6e`,
ordinary published draft PR #2555, not a locked candidate. This unit implements
the previously absent platform refund path required by common A8 and the
canonical SD API table: `POST /api/passenger-app/platform/rides/:id/refund`.
It calls the production controller/service/session and original provider port.
The route and direct service require platform_admin, platform realm, a null
tenant, an actor ID and billing:write. Guest/partner or missing passenger ledger
cannot enter this core.

The minimal API accepts only a reason and refunds the full durable captured
amount in TWD. `RefundPassengerRideCommand.amount` is optional but has no
canonical unit or partial-refund state rule. Explicit amount/partial requests
are refused rather than assigning units or calling a partial refund refunded.
Supervisor must reconcile that exact contract boundary before partial support;
full refund is implemented, partial refund is not claimed. No financial refund
retry policy was supplied: definitive failure remains captured and terminal for
this refund operation; unknown/pending/malformed/thrown results resume by reading
the original refund key only. No automatic or second-money retry is invented.

`PaymentRefundRepository` reuses PaymentChargeRepository's original order
advisory lock (`pax:capture:<order>`), account-first transactions, sanitized DB
failures and session eviction. It commits `pax:refund:<order>`, original actor,
reason and a refund UUID before PSP I/O. Only completed provider acknowledgement
with a validated reference atomically changes both charge and Billing authority
to refunded; original capture reference/amount/attempt counters remain intact.
Removed card tokens/deleted accounts do not prevent reading or refunding a
previous capture, and no token decryption is needed. Late response UUIDs and
foreign/orphan journal claims refuse. Refund metadata is added only to the
allocated, unmerged V0115 charge table; no new migration number/table is invented.

| Finding / acceptance                      | Source and SQL audit                                                                                                                                                                                                                                                              | Executed evidence                                                                                                                                                                                                                                                                                    | Remaining limit                                                                                                                                                            |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Previously absent Ops refund              | PaymentRefundController/Service/Session; PassengerAppModule appended registration; exact auth route appended                                                                                                                                                                      | `pnpm exec vitest run tests/unit/pax-payment-core-20261009/refund-workflow.test.ts`: **49 PASS / 0 SKIP**, exit 0, `.local/pax-payment-core-20261009/refund-unit-fixed.log`                                                                                                                          | New functionality absent from baseline; no fabricated old dynamic failure. Actual HTTP/PG/provider acceptance not run.                                                     |
| Full-refund durability and refusal matrix | Real repository beginRefund/finishRefund with mock SQL replies and fake PSP                                                                                                                                                                                                       | Same 49 tests execute pre-PSP commit, duplicate, lost PSP acknowledgement, lost pre/final COMMIT acknowledgement, unknown/pending/malformed/failed outcomes, forbidden realms/scopes/actor/tenant, foreign journal, missing/drifted payment, changed reason, late UUID and zero-row final writes     | SQL/PSP are external boundaries, not a PG engine/rollback/concurrency simulation. Lost-COMMIT fixtures represent committed response loss; no rollback correctness claimed. |
| SQL columns and constraints               | V0115 c.refund_idempotency_key FK/unique, refund_reason varchar(500), refund_actor_id text, refund_status unknown/completed/failed, refund_operation_id UUID and existing provider_refund_ref; V0056/V0060/V0084 billing status/ref/amount/attempts; idempotency operation=refund | Every inserted/selected/updated column read against the formal migrations and allocation primary_tables; Billing amount/reference compared and capture attempts untouched                                                                                                                            | Independent reviewer must repeat audit; hosted formal schema PG behavior unverified. V0115 requires fresh schema, not applied-schema patching.                             |
| Dependency/tooling failures retained      | Dispatch restored worktree dependency links into canonical root; absent Nest packages prevented compilation                                                                                                                                                                       | Initial API tsc **exit 2**, `refund-initial-api-typecheck.log`. Removed only worktree node_modules symlinks, preserved targets; `pnpm install --offline --frozen-lockfile` **exit 0**, `refund-dependency-install.log`; contracts/auth builds exit 0; API tsc **exit 0**, `refund-api-typecheck.log` | Tooling setup is not product proof. No lockfile/source/config changes or runtime started.                                                                                  |
| Test import repair                        | Root package does not declare reflect-metadata; Nest's real decorators already load it                                                                                                                                                                                            | Initial refund suite **0 executed / suite FAIL**, exit 1, `refund-unit-initial.log`; removed direct undeclared root import, final **49 PASS**, exit 0                                                                                                                                                | Initial suite/import failure is not a behavioral reproduction.                                                                                                             |
| `pax-payment_bind_charge_and_states`      | Full refund added; previous bind/capture/Booking fixes retained                                                                                                                                                                                                                   | **Not recorded**                                                                                                                                                                                                                                                                                     | Full affected regression, same-source CI, independent review, protected merge, hosted HTTP/PG and policy binding still required.                                           |
| `pax-payment_security_and_recovery`       | Original encryption/fake/unpaid/claim/notice request boundaries preserved                                                                                                                                                                                                         | **Not recorded**                                                                                                                                                                                                                                                                                     | Approved actual capture policy, typed notice recipient/transport scope and actual delivery remain pending; full financial fault matrix not yet complete.                   |

Evidence cwd is the dispatched isolated worktree; Node 22.23.2, pnpm 10.33.0,
Vitest 4.1.4. This is a recoverable source checkpoint, not handoff/done; final
source identity, full regression and hosted checks are recorded after publication.

### Adjacent refund checkpoint repair: terminal journal identity

The initial refund checkpoint is
`a5c5666605b1dcdfb1e4d364aaaf7461b2d0db85`. Further production-path fault
testing identified that terminal replay checked the charge/refund fields but
did not revalidate the idempotency journal's operation/account/order/outcome.
V0115's simple FK proves key existence, not matching ownership. The original
refund owner fixes this within PaymentRefundSession.loadRefund: LEFT JOIN the
formal journal and check deterministic order key, operation=refund, account,
entity and matching outcome before returning any saved receipt or readback.
The original source history is retained; no active reset/rebase occurred.

| Finding                                              | Actual old source -> repair                                                                                                                                                      | Executed evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Limits                                                                                                                                                                                                                                                                                               |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Completed refund replay with a foreign journal owner | Production service/repository completes a refund, then external SQL replies expose a foreign journal owner; old source incorrectly returns success, repair refuses invalid_state | Immutable a5c5 extracted with git show, import paths only relocated; `PAX_PAYMENT_REFUND_REPOSITORY_SOURCE="$PWD/.local/pax-payment-core-20261009/refund-repository-a5c5.ts" pnpm exec vitest run tests/unit/pax-payment-core-20261009/refund-workflow.test.ts -t 'refuses completed replay'`: **1 executed FAIL / 49 filter SKIP**, exit 1, `refund-replay-old-immutable.log`; same case current source **1 executed PASS / 49 filter SKIP**, exit 0, `refund-replay-fixed.log`. First working-old probe also fails, exit 1, retained in `refund-replay-old-working.log`. | Actual production logic runs; supplied PG row corruption tests ownership checks, not engine constraints. Filter skips do not count as full regression.                                                                                                                                               |
| Complete refund fault matrix at the mock boundary    | Original 49 tests plus terminal key/operation/entity/outcome refusal, final persistence/readback/provider-switch/pre-request/lock/release failures                               | Expanded real refund suite **61 PASS / 0 SKIP**, exit 0, `refund-unit-expanded.log`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | No DB transaction/race engine or contracted PSP acceptance; unknown refunds await operator readback, with no invented financial refund retry policy.                                                                                                                                                 |
| Real route guard legal/refusal paths                 | Actual BootstrapAuthGuard, JwtAuthService/PassengerJwtService signing/verification and actual refund controller metadata/policy; development/staging/production                  | `pnpm exec vitest run tests/unit/pax-payment-core-20261009/refund-realm-guard.test.ts`: initial **6 PASS / 24 FAIL**, exit 1, `refund-guard.log`; fixture initially omitted canonical session claims, so failures were JWT_INVALID. Adding sid/jti/version/auth_time/amr/acr/policy claims yields **30 PASS / 0 SKIP**, exit 0, `refund-guard-fixed.log`                                                                                                                                                                                                                   | Auth logic is real; signed claims are synthetic and no IAM repository is supplied. This verifies guard decisions, not persisted IAM/session or HTTP acceptance. Positive platform billing, read-only scope denial, all foreign realms, actual passenger issuer and anonymous rejection are retained. |

Before this adjacent repair, initial checkpoint full affected regression was
**22 files / 558 PASS / 0 SKIP**, exit 0, `refund-affected-regression.log`;
the existing API caller suite was **2 files / 16 PASS**, exit 0,
`refund-api-caller-regression.log`. Initial root/API typecheck, scoped lint,
classification, canonical consistency and whole source62 range trailers all
passed, exit 0. `refund-range-audit.json` recorded 42 exact-scope files / 10
literal owner/reviewer commits / bypass env unset at a5c5. The new repair gets
its own full affected regression and ordinary published SHA/CI. No candidate,
approval, merge, acceptance or task completion is inferred from either version.

Final affected regression after the journal repair and complete guard fixtures:
`pnpm exec vitest run tests/unit/pax-payment-core-20261009 tests/unit/pax-booking-history-20261009 tests/unit/pax-account-session-20261009 tests/unit/pax-facebook-login-20261009 tests/unit/audit-recovery-providers-20261002.test.ts`
completed/read **23 files / 600 PASS / 0 SKIP**, exit 0,
`refund-final-affected-regression.log`. Root/API typecheck and final scoped
Payment/module/policy/refund-test ESLint passed, exit 0,
`refund-final-root-typecheck.log`, `refund-final-api-typecheck.log`,
`refund-final-lint.log`. Unchanged API caller fixtures/source retain the 16 PASS.

Publication identity, final source62 range scope/role audit, clean local/remote/
draft-PR head matching and every completed hosted run/job are bound in
`.local/pax-payment-core-20261009/refund-published-identity.json`; initial and
final run evidence are kept separately, with success/failure/skip/cancellation
as actually returned. This continuation's raw evidence is also copied under
canonical machine root
`.local/pax-payment-core-20261011-refund-evidence/` to survive worker-worktree
replacement. Prior charge logs named above were not present at their worktree
or canonical-root `.local/pax-payment-core-20261009/` paths in this dispatch;
the original UAT entries/SHA/run links remain unchanged and no historical logs
are recreated or substituted. This limitation is not a new historical pass.

Source is still in progress: approved actual capture-policy binding and typed
payment notice recipient/transport/tests require Supervisor reconciliation of
the exact previously reported scopes. Optional refund amount units/partial
semantics also remain unresolved. No PG/HTTP/notification delivery or contracted
PSP acceptance, independent review, protected merge or either named acceptance
is claimed; no handoff/done or VM product runtime is started.

## 2026-10-11 continuation: capture journal and durable write fences

Adjacent source checkpoint `b6a06bb018982ee5ea91076e6ba3e76c1cafe460`
checked capture journal ownership only during completion initialization. Actual
`PaymentChargeService.processOrder` and `beginManualRecovery` load persisted
charges directly, and the inherited load also serves refunds. A V0115 FK proves
key existence but does not prove operation/account/order identity. The real
retry probe first initializes an unpaid obligation with policy disabled, then
supplies a foreign journal owner at the SQL boundary and runs the actual service,
repository, cipher and fake PSP. Immutable b6a06bb incorrectly completes it.

Repair in `PaymentChargeSession.load` checks the deterministic order/payment/key,
booking-history owner and capture journal operation/owner/entity/outcome before
returning either pending or terminal state. Account-first short transactions and
the existing order advisory lock remain in place. Critical capture begin writes
and capture journal finish now require exactly one affected row, with journal
updates additionally fenced by owner/order/previous outcome.

| Finding / acceptance                     | Source and old -> repaired evidence                                                                                                                                      | Commands/results and evidence                                                                                                                                                                                                                                                                                                                                                                   | Limits                                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Retry with foreign capture journal owner | Immutable b6a06bb production repository resolves success; repaired repository refuses `payment_state_conflict` before PSP                                                | `PAX_PAYMENT_CHARGE_REPOSITORY_SOURCE="$PWD/.local/pax-payment-core-20261011-capture-fences/charge-repository-b6a06bb.ts" pnpm exec vitest run tests/unit/pax-payment-core-20261009/charge-workflow.test.ts -t 'refuses retry whose capture journal'`: **1 FAIL / 30 filter SKIP**, exit 1, `foreign-journal-old-executed.log`. Snapshot uses original source with import paths only relocated. | SQL replies/PSP are mocked boundaries; no PG corruption, transaction or concurrency acceptance claimed.                 |
| Initial tooling failures                 | Dispatch restored dependency symlinks to canonical root, where Nest was missing; extracted snapshot additionally required resolving the Nest import from the API package | Initial/ready probes **0 executed / suite FAIL**, exit 1, `foreign-journal-old.log`, `foreign-journal-old-ready.log`; worktree symlinks only unlinked, targets preserved; offline frozen install exit 0, `dependency-install.log`.                                                                                                                                                              | Tooling/import failures are not behavioral reproductions. No tracked dependency changes, root edits or runtime startup. |
| Initial repaired regression              | Real charge/refund tests preserve terminal/refusal paths; refund fixtures supply the existing valid capture journal prerequisite                                         | Two intermediate fixture runs exit 1 (**4 FAIL / 88 PASS**, then **1 FAIL / 91 PASS**) in `journal-repair-unit.log`, `journal-repair-unit-fixed.log`; valid journal state for ineligible refunds fixed without changing expected errors; final **2 files / 92 PASS / 0 SKIP**, exit 0, `journal-repair-unit-final.log`.                                                                         | Full affected regression and expanded write-fault matrix follow this checkpoint.                                        |
| `pax-payment_bind_charge_and_states`     | Source advances, not recorded                                                                                                                                            | Existing binding/completion/retry/refund evidence retained                                                                                                                                                                                                                                                                                                                                      | Approved policy binding, hosted PG/HTTP, exact-SHA independent review and protected merge remain.                       |
| `pax-payment_security_and_recovery`      | Source advances, not recorded                                                                                                                                            | Existing encryption/fake/unpaid guards and once-only ledger notice request retained                                                                                                                                                                                                                                                                                                             | Typed notice contract/recipient/transport scope and delivery, approved policy and external PSP acceptance remain.       |

Evidence directory is worktree `.local/pax-payment-core-20261011-capture-fences/`;
the final evidence bundle will also be copied to canonical `.local/`. This is a
source checkpoint, not a candidate or handoff. No policy values or notification
events are invented.

### Expanded financial write and caller regression

The first repair checkpoint is
`bc9e85f2f6f76d0b831021a12b86afeb352cf9db` (ordinary push). The
dispatch-requested `wip(...)` subject was rejected by the active publication
guard, which requires a literal Task-ID prefix for this task. No bypass was
used; the successful anchor uses `PAX-PAYMENT-CORE-20261009: ...` and the actual
Codex/Codex2 trailers. Hook-managed temporary backups were cleaned normally;
no owner design-intent stash, history rewrite or force push occurred.

| Finding / verification                                 | Formal path and old -> fixed behavior                                                                                                                                                                                                                                                                                                                  | Completed command/result / evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Unverified boundary                                                                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Capture begin or final journal writes affect zero rows | Immutable b6a06bb real repository either calls PSP after failed begin writes or acknowledges capture despite missing journal finish; current source refuses with ROLLBACK                                                                                                                                                                              | `PAX_PAYMENT_CHARGE_REPOSITORY_SOURCE="$PWD/.local/pax-payment-core-20261011-capture-fences/charge-repository-b6a06bb.ts" pnpm exec vitest run tests/unit/pax-payment-core-20261009/charge-workflow.test.ts -t 'zero-row begin write\|journal zero-row final write'`: **4 FAIL / 43 filter SKIP**, exit 1, `capture-writes-old.log`. Expanded current two-suite command: **114 PASS / 0 SKIP**, exit 0, `expanded-unit.log`.                                                                        | SQL reply faults exercise real refusal/transaction commands; fixture does not simulate PG rollback restoration.                |
| Refund journal begin or finish affects zero rows       | Immutable b6a06bb refund repository and inherited b6a06bb charge repository call PSP after missing begin write or return success after missing final journal write; current source requires one row before sending/acknowledging                                                                                                                       | `PAX_PAYMENT_REFUND_REPOSITORY_SOURCE="$PWD/.local/pax-payment-core-20261011-capture-fences/refund-repository-b6a06bb.ts" pnpm exec vitest run tests/unit/pax-payment-core-20261009/refund-workflow.test.ts -t 'zero-row refund journal'`: **2 FAIL / 65 filter SKIP**, exit 1, `refund-journal-old-immutable.log`; first probe with current superclass also fails **2 FAIL / 65 filter SKIP**, retained separately as `refund-journal-old.log`. Current **114 PASS** includes both repaired cases. | Import paths only relocated; immutable refund probe binds its immutable superclass explicitly. No real PSP money moved.        |
| All persisted-charge consumption paths                 | Real retry, readback, duplicate completion, manual recovery and inherited refund load refuse mismatched capture key/payment/account/booking owner/operation/entity/outcome                                                                                                                                                                             | Current **47 charge + 67 refund PASS**, `expanded-unit.log`. Legal capture, duplicate, retry, manual recovery, removed-card readback/refund and terminal refund replay remain positive controls.                                                                                                                                                                                                                                                                                                    | Real concurrent PG writers, lost COMMIT semantics and HTTP persistence still need hosted acceptance.                           |
| SQL field/ownership comparison                         | Load uses V0113 `booking_histories.order_id/drts_passenger_id`; formal V0115 capture idempotency FK and operation/account/UUID entity/outcome; billing columns remain V0056/V0060/V0084 authority. Capture/refund journal CAS predicates use existing PK, owner, entity and previous outcome; all writes remain in existing account-first transactions | Read formal migrations and actual repository SELECT/UPDATE columns. No migration/schema change; initial pending, capture/readback unknown, captured/refunded completed, definitive failed/manual recovery failed (unknown recovery stays unknown) map to existing journal outcomes.                                                                                                                                                                                                                 | Independent reviewer must repeat column audit; no new PG test claimed. No authorization or PSP authorization state fabricated. |
| Full affected regressions                              | Payment, original Booking R2/R9, Account, Facebook, audit recovery provider suite                                                                                                                                                                                                                                                                      | `pnpm exec vitest run tests/unit/pax-payment-core-20261009 tests/unit/pax-booking-history-20261009 tests/unit/pax-account-session-20261009 tests/unit/pax-facebook-login-20261009 tests/unit/audit-recovery-providers-20261002.test.ts`: **23 files / 623 PASS / 0 SKIP**, exit 0, `affected-regression.log`.                                                                                                                                                                                       | Same mock/guard scopes as original evidence; not hosted PG/browser/delivery acceptance.                                        |
| API callers                                            | Original Billing exception and Facebook deletion repositories                                                                                                                                                                                                                                                                                          | `pnpm --filter @drts/api exec vitest run tests/unit/billing-payment-exception.test.ts tests/unit/facebook-data-deletion.repository.test.ts`: **2 files / 16 PASS / 0 SKIP**, exit 0, `api-callers.log`.                                                                                                                                                                                                                                                                                             | No API HTTP server started.                                                                                                    |
| Root compiler and lint                                 | Actual source/test changes                                                                                                                                                                                                                                                                                                                             | `pnpm typecheck:root`: exit 0, `root-typecheck.log`; scoped `pnpm exec eslint` on both repositories and both workflow tests with `--max-warnings=0`: exit 0, `lint.log`.                                                                                                                                                                                                                                                                                                                            | API compiler/publication identity and hosted CI recorded in the final sidecar, never inferred from root checks.                |
| Restored API dependency declarations                   | First API check lacked built worktree `@drts/control-plane-auth` declarations after offline install                                                                                                                                                                                                                                                    | `pnpm --filter @drts/api typecheck`: initial exit 2, `api-typecheck-initial.log`; build the existing auth package and rerun API compiler, results in `auth-package-build.log` / `api-typecheck.log`.                                                                                                                                                                                                                                                                                                | Tooling repair only; no package/lockfile/source changes.                                                                       |

Runtime versions remain Node 22.23.2, pnpm 10.33.0, Vitest 4.1.4.
API dependency-package build and compiler rerun both completed with exit 0;
the initial exit 2 remains in the ledger. Final same foreign-journal probe is
**1 PASS / 46 filter SKIP**, exit 0, `foreign-journal-final.log`, against the
expanded 47-test charge file. Filter skips are not full regression passes.
Final source
SHA/local/remote/PR equality, whole source62 range scopes/trailers, exact command
results, full hosted job/log results and content hashes are recorded in
`.local/pax-payment-core-20261011-capture-fences/published-identity.json` and
copied to canonical `.local/pax-payment-core-20261011-capture-fences/`.
All started checks must finish and be read before dispatch closeout; pending
checks are not passes. The source remains in progress until Supervisor supplies
approved real capture-policy values/binding and coordinates typed notice
contract/recipient/transport/test scopes. Both original acceptance keys remain
unrecorded; independent review, protected merge and PG/HTTP/notice delivery are
still pending. This checkpoint does not initiate handoff or `done`.

## Binding connection cleanup errors (2026-10-11 dispatch)

Baseline is published checkpoint `38a28a49e18a2c892a00d42230721814afc8f620`
and the same draft PR #2555, not a review candidate. The approved deployed
`PAYMENT_CAPTURE_POLICY` values/binding and typed payment notice
recipient/transport/test scope are still missing; no business defaults or
unsupported notification event have been introduced.

The actual `PaymentMethodRepository.withAccount` caught SQL/connect failures
but invoked `client.release()` outside any sanitizer. A release exception could
therefore escape the repository with its raw message/stack, both after COMMIT
and after a transaction/ROLLBACK failure. The HTTP exception filter already
uses a generic unknown-error response; this finding concerns the raw exception
crossing the payment boundary, not evidence of a real HTTP or log disclosure.
The shared `persistenceUnavailable` helper now covers connection, transaction
and release errors, without attaching their cause. COMMIT acknowledgement
still prevents ROLLBACK; uncertain/failed transactions still attempt ROLLBACK
and evict the connection. There is no second release or implicit PSP retry.
SQL, constructor, DI, public contracts and migration are unchanged. Actual
callers remain PaymentMethodService bind/list/default/remove and the existing
PassengerAppModule/controller wiring; no foreign caller fixture changed.

Evidence directory:
`.local/pax-payment-core-20261011-binding-release/` in this worktree, copied
to the same canonical `.local/` directory before closeout. Node 22.23.2,
pnpm 10.33.0, Vitest 4.1.4. All card/token/error values are synthetic.

| Finding / acceptance                                                      | Source / boundary                                                                                                     | Old reproduction → repaired result                                                                                                                                     | Command / result / evidence                                                                                                                                                                                                                                                                                                                                                                                                                                | Still unverified                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Release throws after successful COMMIT, failed COMMIT, or failed ROLLBACK | Real `PaymentMethodRepository.claimBinding` → `withAccount`; SQL replies/release fault are the external mock boundary | Immutable `38a28a49e18a2c892a00d42230721814afc8f620`: **3 FAIL / 23 filter SKIP**, exit 1, raw release error; current full binding file: **26 PASS / 0 SKIP**, exit 0  | `PAX_PAYMENT_METHOD_REPOSITORY_SOURCE="$PWD/.local/pax-payment-core-20261011-binding-release/payment-method-repository-38a.ts" pnpm exec vitest run tests/unit/pax-payment-core-20261009/binding.test.ts -t 'sanitizes connection release'`, `old-immutable-corrected.log`; same file without override/filter, `binding-fixed-final.log`. Immutable git-show source changed only import paths, including resolution of Nest from isolated API node_modules | No real PG release/transaction acknowledgement or HTTP/log delivery test; filter skips are not full regression                                                                                                                       |
| Probe setup failures, retained                                            | Initial missing API dependency, then missing Nest resolution for relocated immutable source                           | 0 executed tests / suite import failure, **not** a defect reproduction                                                                                                 | `old-head-probe.log`, `old-immutable-probe.log`, `old-immutable-installed.log`                                                                                                                                                                                                                                                                                                                                                                             | No false pass or reproduction claim                                                                                                                                                                                                  |
| Initial repaired probe used the wrong exception assertion                 | `ApiRequestError.message` is generic; intended message lives in `getResponse().error.message`                         | **23 PASS / 3 FAIL**, exit 1; assertion corrected to check actual code/class/envelope plus no private message/stack/cause; final 26 PASS above                         | `binding-fixed.log`; original immutable result rerun with corrected assertion in `old-immutable-corrected.log`                                                                                                                                                                                                                                                                                                                                             | Fixture assertion correction, not an additional product defect                                                                                                                                                                       |
| Tooling isolation mistake                                                 | Existing worktree root/API/package node_modules were symlinks to canonical root                                       | First offline install aborted for no TTY; second TTY install followed shared symlink and completed a canonical node_modules reinstall before interruption was observed | `dependency-install.log` (exit 1); PTY session 64662 (exit 0, 14.5s). This violated the supplement's canonical-dependency isolation instruction; it is not product evidence                                                                                                                                                                                                                                                                                | No attempt to reconstruct/restore shared dependencies or alter canonical source. Canonical root has unrelated dirty source and was only inspected afterward; no before-snapshot exists to claim an unchanged shared dependency state |
| Isolated tooling repair                                                   | Removed only 22 node_modules symlinks inside this worker cwd; no shared target deleted                                | Worktree-only `pnpm install --offline --frozen-lockfile` completed, exit 0                                                                                             | `dependency-symlinks.json`, `isolated-install.log`; root/API node_modules now real directories in this worktree. No hook bypass or package/lockfile diff                                                                                                                                                                                                                                                                                                   | Setup only, not runtime/payment acceptance                                                                                                                                                                                           |
| `pax-payment_bind_charge_and_states`                                      | Existing bind/capture/refund source plus this cleanup correction                                                      | **Not recorded**                                                                                                                                                       | Previous financial/SQL evidence retained; wider checks and publication identity follow below                                                                                                                                                                                                                                                                                                                                                               | Approved actual policy binding, hosted PG/HTTP, independent exact-SHA review and protected merge remain                                                                                                                              |
| `pax-payment_security_and_recovery`                                       | Raw payment-boundary cleanup failures now sanitized; existing cipher/fake/unpaid/recovery fences retained             | **Not recorded**                                                                                                                                                       | The three new refusal scenarios retain the legal successful claim tests                                                                                                                                                                                                                                                                                                                                                                                    | Typed notice contract/recipient/transport scope and delivery, approved policy and external PSP acceptance remain                                                                                                                     |

This is an independently verified repair unit and an anchor checkpoint. Full
affected regression, compiler/lint results and matching publication/hosted
checks will be appended after completion. No VM product runtime was started.

### Completed local checks and publication follow-up

Checkpoint `b18071e5eac402411947209b9b9d4fc33db5a9ee` was normally pushed.
The first automatic `wip(...)` message was denied by the installed task-specific
message guard (exit 1, `anchor-commit.log`), which requires the literal
`PAX-PAYMENT-CORE-20261009:` subject and actual Codex/Codex2 trailers. The
corrected task-prefixed checkpoint passed that guard and the original Husky
chain (exit 0, `anchor-commit-corrected.log`); no bypass was used. The hooks'
own transient lint-staged backup was cleaned by lint-staged, not used to park
design intent. Initial root typecheck then reported TS2366 for the helper
call's explicit return and TS2749 for using a dynamically loaded repository
value as a type (exit 2, `root-typecheck.log`). `return persistenceUnavailable()`
and a separate type-only import fix both without changing runtime decisions.

| Check                                                                   | Completed result / evidence                                                                                                                                                                                                                                                                                  | Boundary                                                                                                                                       |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Full affected Payment/Booking/account/Facebook/recovery unit regression | `pnpm exec vitest run tests/unit/pax-payment-core-20261009 tests/unit/pax-booking-history-20261009 tests/unit/pax-account-session-20261009 tests/unit/pax-facebook-login-20261009 tests/unit/audit-recovery-providers-20261002.test.ts`: **23 files / 626 PASS / 0 SKIP**, exit 0, `affected-regression.log` | Preceded the two compile-only corrections above; final real binding suite afterward **26 PASS / 0 SKIP**, exit 0, `binding-compiler-fixed.log` |
| Existing API callers                                                    | `pnpm --filter @drts/api exec vitest run tests/unit/billing-payment-exception.test.ts tests/unit/facebook-data-deletion.repository.test.ts`: **2 files / 16 PASS / 0 SKIP**, exit 0, `api-callers.log`                                                                                                       | No HTTP server                                                                                                                                 |
| Root/API compilers                                                      | `pnpm typecheck:root`: exit 0, `root-typecheck-final.log`; worktree-only auth/contracts builds: exit 0, `auth-package-build.log`, `contracts-package-build.log`; `pnpm --filter @drts/api typecheck`: exit 0, `api-typecheck.log`                                                                            | Original exit 2 preserved above, no source/package changes in build dependencies                                                               |
| Payment source/test lint                                                | `pnpm exec eslint apps/api/src/modules/passenger-app/payment/payment-method.repository.ts tests/unit/pax-payment-core-20261009/binding.test.ts --max-warnings=0`: exit 0 before and after compiler corrections, `lint.log`, `lint-final.log`                                                                 | Actual changed files                                                                                                                           |
| Repository delivery gates                                               | Whole `62a73710e87c0163c7e82a5956612be558e554bf..HEAD` trailers, canonical consistency and classification passed locally; final per-commit exact scopes/literal message/trailer audit and whitespace results stored with publication identity                                                                | Checkpoints are not candidates; old-SHA gates never substitute for final identity                                                              |

Final local/remote/draft-PR head equality, scope/message audits, all hosted run
IDs/full completed job results/logs, their hashes and command results are in
`.local/pax-payment-core-20261011-binding-release/published-identity.json` and
the same canonical `.local/` directory after closeout. Anchor CI
`38140718487` and integration `38140718490` belong to **b18071e5e**, not the
subsequent compiler-corrected source. Every check started during this dispatch
must finish and be read; canceled/failing/skipped jobs remain separate from
successful jobs. No local source handoff, independent review, protected merge
or acceptance is implied by these checks. Original two acceptance keys remain
unrecorded, with the same approved-policy and notice integration coordination
requests and hosted PG/HTTP/delivery limits.

## 2026-10-11 encryption error boundary checkpoint

Continuing original owner Codex / reviewer Codex2 from published source
`bad5d1b42cde73aab49551b362da38e70b1c2917`, still without a candidate.
Actual `PaymentMethodService.bind` calls `PaymentTokenCipher.encrypt` before
`PaymentMethodRepository.completeBinding`. Unlike decrypt, encrypt did not
sanitize errors from nonce generation, cipher construction, AAD, update, final
or authentication-tag retrieval. This is a raw crypto exception crossing the
payment boundary under injected faults, not evidence of a real HTTP/log leak.
Encrypt now uses the existing generic error helper without a retained cause.
AES-GCM, owner/method/key AAD, envelope, constructors and API contracts are
unchanged. Callers were searched across apps/packages/tests: binding is the
production encryption caller; capture uses decrypt; runtime constructs cipher.

Evidence: `.local/pax-payment-core-20261011-encryption-errors/` in this worktree,
backed up at the same canonical `.local/` path before closeout. All values are
synthetic. Crypto fault injection wraps the actual Node crypto boundary, while
the production cipher and binding service execute. Binding's storage boundary
is mocked; this does not verify real PostgreSQL persistence or transaction races.

| Finding / acceptance                                                     | Source and boundary                                                           | Old → repaired result                                                                                                                                                                                  | Command / completed evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Remaining limit                                                                                                  |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Raw encryption failure on nonce/create/setAAD/update/final/getAuthTag    | Real `PaymentTokenCipher.encrypt`, external crypto faults only                | Immutable bad5d1b: **8 FAIL / 0 SKIP**, exit 1; repaired cipher/binding/security files: **60 PASS / 0 SKIP**, exit 0                                                                                   | `PAX_PAYMENT_TOKEN_CIPHER_SOURCE="$PWD/.local/pax-payment-core-20261011-encryption-errors/payment-token-cipher-bad5.ts" pnpm exec vitest run tests/unit/pax-payment-core-20261009/encryption-failure.test.ts`, `old-immutable-final.log`; same test plus `security-boundary.test.ts` and `binding.test.ts` without override, `fixed-narrow-final.log`. Immutable source extracted with git show, unchanged. Initial 7-case old failure and 59-case narrow pass retained in `old-immutable.log` / `fixed-narrow.log` | Injected error confidentiality, not real crypto failure/HTTP/log evidence                                        |
| Valid encryption and same-claim binding replay after rejected encryption | Actual AES-GCM/decrypt and real service/fake PSP; only storage replies mocked | Successful ciphertext decrypts for original owner and rejects foreign owner; failed binding does not complete storage or mutate outcome; recovery replays original key and stores only encrypted token | Included above; no raw error message/stack/cause, no plaintext token property or value persisted                                                                                                                                                                                                                                                                                                                                                                                                                    | No real PSP or PG                                                                                                |
| `pax-payment_bind_charge_and_states`                                     | Original bind/capture/refund and billing authority                            | **Not recorded**                                                                                                                                                                                       | Prior source/migration/reproduction evidence remains binding; broader checks and publication identity recorded below/with local evidence                                                                                                                                                                                                                                                                                                                                                                            | Approved actual capture policy/binding, hosted PG/HTTP, independent exact-SHA review and protected merge pending |
| `pax-payment_security_and_recovery`                                      | Symmetric encrypt/decrypt error confidentiality; existing guards retained     | **Not recorded**                                                                                                                                                                                       | Existing fake-production, token/AAD and account/unpaid tests remain applicable                                                                                                                                                                                                                                                                                                                                                                                                                                      | Typed notice contract/recipient/transport scope and delivery plus original external PSP gate remain pending      |

No financial defaults or notification event invented; no VM product runtime.
This repair checkpoint does not authorize source handoff or satisfy either
original acceptance key. Completed broader checks, exact publication identity
and hosted results will be retained in the evidence directory before closeout.

### Completed checks and tooling boundaries

Node 22.23.2 / pnpm 10.33.0 / Vitest 4.1.4. Initial root compiler exited 2:
the external crypto mock's overloaded return type omitted GCM methods.
A type-only `CipherGCM` narrowing fixes the test boundary; runtime is unchanged.
Initial API compiler exited 2 for missing worktree auth build declarations;
the premature rerun had the same failure. Building auth/contracts into this
worktree's real `packages/*/dist` directories followed by API typecheck passed.

This dispatch inherited root/API/package node_modules **symlinks** to canonical
dependencies (timestamps 13:10 UTC), contrary to the prior dispatch's final
real-directory observation. No install, removal of links or canonical source
edit was performed in this dispatch; build output realpaths were checked inside
this worker cwd. The original claim of no canonical dependency write was too
broad: Vitest also uses shared `node_modules/.vite/vitest/.../results.json`
through those links. API result-cache mtime 13:15:23 UTC matches this dispatch's
API tests, while root cache mtime 13:20:39 UTC is later than its last root run
and can include other workers. There is no before-snapshot to attribute all
shared-cache changes or claim those directories unchanged. No shared cache or
dependency restoration/deletion was attempted. This is tooling isolation
evidence, not product persistence evidence.

First anchor `a243328eaf97d1dbe9d6176bf0f1813957ddce38` passed the Supervisor's
task message guard, but inspection afterward found `.husky/_` absent. The
guard's optional delegation therefore did **not** execute original Husky
pre-commit/trailer checks; this anchor cannot claim that chain passed.
Copied canonical's existing generated `.husky/_` scripts into this worktree
only; `h` SHA-256 equals the installed Husky distribution's script
`70200b200ca709b0622784f93839a5b2872333a917a09afddefd7dc2d8cdc680`.
The existing Supervisor `core.hooksPath` was preserved, no HUSKY/hook override
or no-verify used. Original trailer script was run on the first anchor's saved
message (exit 0); successor commit uses the restored original delegation chain.
No published history was amended or rewritten.

| Check                                                         | Completed result / evidence                                                                                                                                                                                                                                                                                  | Limit                                                                                                    |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Affected Payment/Booking/account/Facebook/recovery regression | `pnpm exec vitest run tests/unit/pax-payment-core-20261009 tests/unit/pax-booking-history-20261009 tests/unit/pax-account-session-20261009 tests/unit/pax-facebook-login-20261009 tests/unit/audit-recovery-providers-20261002.test.ts`: **24 files / 634 PASS / 0 SKIP**, exit 0, `affected-regression.log` | Before type-only narrowing; final narrow suite afterward retained separately in `fixed-narrow-typed.log` |
| Existing API callers                                          | `pnpm --filter @drts/api exec vitest run tests/unit/billing-payment-exception.test.ts tests/unit/facebook-data-deletion.repository.test.ts`: **2 files / 16 PASS / 0 SKIP**, exit 0, `api-callers.log`                                                                                                       | No HTTP server                                                                                           |
| Root/API compilers                                            | `pnpm typecheck:root`: exit 0, `root-typecheck-final.log`; auth/contracts build: exit 0, `auth-build.log` / `contracts-build.log`; API typecheck: exit 0, `api-typecheck-built.log`                                                                                                                          | Original failures retained in `root-typecheck.log`, `api-typecheck.log` / `api-typecheck-final.log`      |
| Changed source/test lint                                      | `pnpm exec eslint apps/api/src/modules/passenger-app/payment/payment-token-cipher.ts tests/unit/pax-payment-core-20261009/encryption-failure.test.ts --max-warnings=0`: initial exit 0, `lint.log`; final result retained in `lint-final.log`                                                                | Scoped check                                                                                             |

Same-source remote/PR identity, full source-base scope/subject/trailer audit,
canonical/classification/whitespace and completed hosted CI job results/logs
will be stored in `published-identity.json` and associated logs at the evidence
path before closeout. They are checkpoint checks, not candidate acceptance.

Supervisor coordination remains concrete: provide approved values for
`retryDelaysMs`, `retryDefinitiveDeclines`, `unknownReadbackDelaysMs` and an
approved `PAYMENT_CAPTURE_POLICY` provider binding (absent from actual
PassengerAppModule); approve the typed payment recovery notice event,
authoritative recipient/channel and durable delivery integration/test scopes.
`ConsumerNotificationOutboxRecord.eventType` has no payment event. Existing
`NotificationDeliveryService.sendPlatformMail` is immediate/non-outbox OTP
delivery, not a durable financial-notice consumer. The ledger's request marker
does not satisfy passenger notification. No invented event, tenant, recipient
fallback or financial schedule can close those remaining requirements.

## 2026-10-11 Supervisor supplement: explicit disabled policy binding

Fresh task slice changed `task_spec_ref` to
`PAX-PAYMENT-EXACT-RECOVERY-NOTICE-AND-DISABLED-POLICY-BINDING-SUPPLEMENT.md`
(SHA-256 `86c81f5b55be0a141354279e3d3afa38634beb8c46bae3fb198c762683824365`).
This authorizes the exact notification integration files and source/config DI
engineering without numerical decisions. Previous coordination requests above
are historical evidence; notice implementation can now proceed within those
seven exact additional files. Actual retry policy and notice expiry remain open.

Encryption checkpoint `561d52b6b7dbeb47808d80f5d8eefa911874ec8b` CI
`38142871937` completed/read **13 SUCCESS**: formal V0115 migration applied,
root **7371 PASS / 51 SKIP**, **572 files PASS / 9 SKIP**; API **1667 PASS /
0 SKIP**, 174 files. Integration `38142871858`: **5 SUCCESS / 12 SKIP**.
Earlier a97 CI `38142673466`: **11 SUCCESS / 1 CANCELLED / 1 aggregate FAIL**;
integration `38142673442`: **5 SUCCESS / 12 SKIP**. All four runs ended and
their full jobs/logs were read and retained under the encryption evidence path.
These are checkpoints, not candidates or runtime/PG transaction acceptance.

The real PassengerAppModule now registers `PAYMENT_CAPTURE_POLICY` with
`PAYMENT_RUNTIME` as its factory dependency. `paymentCapturePolicyFromEnv`
returns null when disabled; the actual service accepts this explicit disabled
binding. When explicitly enabled, missing/malformed policy or unavailable
provider/cipher rejects configuration before the service can present money.
No actual schedule, environment-derived policy, provider default or notice
lifetime is selected.

| Explicit configuration        | Schema / behavior                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PAX_PAYMENT_CAPTURE_ENABLED` | Missing or literal `false`: disabled; literal `true`: requires explicit validated policy and usable runtime; other values reject configuration                                                                                                                                                                                                                 |
| `PAX_PAYMENT_CAPTURE_POLICY`  | JSON object with exactly `retryDelaysMs` (array of nonnegative safe integer milliseconds), `retryDefinitiveDeclines` (boolean), `unknownReadbackDelaysMs` (array of nonnegative safe integer milliseconds). No default object or schedule. Explicit arrays retain the existing validator semantics; unknown acknowledgement remains original-key readback only |
| Runtime prerequisite          | Original selected provider available plus configured token cipher. Existing production fake prohibition remains enforced by the runtime factory                                                                                                                                                                                                                |

| Finding / acceptance                                        | Actual source and old → new                                                                                                                                                                                                                               | Completed evidence / limits                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Module's policy injection seam unreachable                  | Immutable 561d module's real registrations through Nest injector: **1 FAIL / 16 filter SKIP**, exit 1, missing factory; new actual module/runtime/policy factory/service resolution: **17 PASS / 0 SKIP**, exit 0                                         | API `payment-capture-config.test.ts`; `PAX_PAYMENT_PASSENGER_MODULE_SOURCE="$PWD/.local/pax-payment-core-20261011-policy-binding/passenger-app-module-561d.ts" pnpm --filter @drts/api exec vitest run tests/unit/payment-capture-config.test.ts -t 'resolves an explicitly enabled synthetic'`, `old-module-probe.log`; unfiltered current `config-final.log`. Relocated immutable source changes only import resolution |
| Legitimate synthetic enabled execution and disabled refusal | Real Nest injector, module factories, cipher, PaymentChargeService and fake PSP; repository/session replies are mocked external persistence. Enabled test reaches actual capture/finish; disabled with the same unpaid charge calls neither begin nor PSP | No application/context bootstrap, worker, HTTP, DB or network. Synthetic schedule only; real provider/PG/financial acceptance is not implied                                                                                                                                                                                                                                                                              |
| Original two required acceptance keys                       | **Not recorded**; DI source seam is repaired, actual policy decisions and recovery notice source still outstanding                                                                                                                                        | Prior full source/fault matrices remain binding; independent exact-SHA review/merge and external runtime gates pending                                                                                                                                                                                                                                                                                                    |

Policy evidence: `.local/pax-payment-core-20261011-policy-binding/`, backed up
to canonical `.local/` before closeout. Broader checks and exact checkpoint
publication will be recorded there after completion. No candidate handoff.

## 2026-10-11 authorized recovery notice source checkpoint

Continuing from policy checkpoint `c2232213ab97541212cee55679cf5d008d6be9b3`.
Its completed CI `38144215379` has 13 SUCCESS, integration `38144215382` has
5 SUCCESS / 12 SKIP; full logs retained in the policy evidence directory.
Smoke tests used GitHub's PR merge checkout
`6fab3289ae62bd3a27f25daae03fff3c623d8e37`, with candidate-head metadata c223:
root 7476 PASS / 51 SKIP (575 files PASS / 9 SKIP), API 1684 PASS / 0 SKIP.
The merge checkout includes advancing base changes; it is not the owner SHA
or a protected merge. No candidate or acceptance is inferred.

The newly authorized source unit appends `payment_recovery_required` only to
the consumer event union and first-party wire event. Partner event aliases
exclude it; all six partner names/maps/TTLs remain unchanged. Direct partner
transport refuses it before route/facade IO; consumer dispatch routes it through
the actual captured first-party channel even if a legacy port is present.
Completed orders remain eligible only with actual manual-recovery/unpaid
billing, account, booking and captured owner/route authority. The same relevance
and device/owner checks repeat after credential IO. Now-paid/refunded/foreign,
ambiguous or revoked targets cannot become provider-accepted notices.

`PAX_PAYMENT_RECOVERY_NOTICE_EXPIRES_AT` is an optional, explicitly supplied
absolute deadline. Missing disables producer; invalid/past rejects configuration.
No business TTL is inferred from existing partner or FCM retry defaults.
The first outbox payload persists the validated deadline; retries/restarts do
not extend it. Actual value and lawful captured route/provider authority remain
open. The existing first-party retry parameter snapshot is retained unchanged.

Actual PaymentChargeSession.finish enqueues via the existing production
MultiTaxiRepository on the SAME account-first PoolClient before the financial
transaction's COMMIT. Existing consumer schema, one deterministic outbox ID,
atomic sequence allocation and CAS checks prevent a second event/sequence on
replay. No route/device/tenant/receipt is invented. Missing route leaves the
ledger request marked, with no outbox; the existing hosted Payment worker may
scan those requests after legitimate configuration/route coordination. That
worker may process notices with financial capture disabled; it creates no new
consumer claim/fence/timer or delivery evidence.

MultiTaxiModule exports only its service. To preserve its ungranted module file,
the owned passenger module wires a stateless instance of the actual repository
under the notice adapter token. It uses DatabaseService and the passed payment
PoolClient, not duplicate business SQL, an alternate table or a memory producer.
The existing consumer dispatcher/claim/FCM transport remains delivery authority.

| Finding / acceptance                                                                                                                                            | Production boundary / old → repaired result                                                                                                                                                                                                | Completed evidence / remaining limit                                                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Completed unpaid payment notice obsolete under old event relevance                                                                                              | Real FirstPartyNotificationTransport and MultiTaxiRepository: immutable c223 transport **1 FAIL / 10 filter SKIP**, exit 1 → new transport **11 PASS / 0 SKIP**, exit 0                                                                    | `PAX_PAYMENT_FIRST_PARTY_TRANSPORT_SOURCE="$PWD/.local/pax-payment-core-20261011-recovery-notice/first-party-transport-c223.ts" pnpm exec vitest run tests/unit/pax-payment-core-20261009/recovery-notice-transport.test.ts -t 'sends completed unpaid'`, `old-transport-probe.log`; unfiltered `transport-final.log`. Immutable body retained, imports relocated only         |
| Same-client producer / sequence / finish, dedupe, restart, lost COMMIT acknowledgement, route refusal, owner/journal, CAS/sequence failures and explicit expiry | Actual PaymentChargeService/Repository/Session and MultiTaxiRepository; crypto/clock, PG replies and device/provider boundary mocked as disclosed. Combined new producer, transport and existing worker files **39 PASS / 0 SKIP**, exit 0 | `pnpm exec vitest run tests/unit/pax-payment-core-20261009/recovery-notice-producer.test.ts tests/unit/pax-payment-core-20261009/recovery-notice-transport.test.ts tests/unit/pax-payment-core-20261009/charge-worker.test.ts`, `producer-expanded.log`. PG replies are not a transaction/constraint/race engine. Provider acknowledgement is synthetic, not real FCM delivery |
| Initial transport assertion error                                                                                                                               | Server context legitimately contains owner; wire must not                                                                                                                                                                                  | `transport-initial.log`: 10 PASS / 1 FAIL; corrected to assert original owner in captured server context and no owner/token in wire; final 11 PASS above                                                                                                                                                                                                                       |
| Initial partner route fixture error                                                                                                                             | Formal route mapper needs identity_linked_at and all required fields                                                                                                                                                                       | `producer-initial.log`: 31 PASS / 1 FAIL; formal partner row prerequisites repaired, `producer-fixture-fixed.log`: 32 PASS; expanded 39 PASS above. No product guard removed                                                                                                                                                                                                   |
| Original two acceptance keys                                                                                                                                    | **Not recorded**; engineering progress only                                                                                                                                                                                                | Broader original Payment/Booking/account/Facebook, channel/FCM/partner regressions and final publication pending below/evidence directory. Real PG/HTTP/FCM/PSP/device, independent review/merge and actual policy/expiry remain pending                                                                                                                                       |

Evidence: `.local/pax-payment-core-20261011-recovery-notice/`, backed up to
canonical `.local/` before closeout. No VM product runtime; no real provider,
secret, device route enrollment or Booking snapshot producer was taken over.

### Recovery notice dispatcher and module verification continuation

Notice source anchor `de96f53a5d6529eadb627fc5fc010ff02d465775` was ordinarily
pushed. Its CI `38145994641` completed and was read: product-smoke typecheck
failed on the new provider mock's widened string literal and two existing
partner governance fixture callers. Integration `38145994646` completed;
complete jobs/logs are retained in the notice evidence directory. Product smoke
checked PR merge tree `9d39298a9` (full identity in raw log), not the owner tree.
No green CI or candidate is inferred from this failed run.

The owned mock now uses the actual provider function type. The foreign errors
remain at `sr-partner-notify-transport-20260918/governance.test.ts:229,427`:
the partner-only harness labels its row with the widened consumer event union.
Supervisor scope coordination requested ONLY
`tests/unit/system-remediation/sr-partner-notify-transport-20260918/transport-harness.ts`:
type import and `ConsumerNotificationOutboxRecord & { eventType:
PartnerPassengerEventType }` for `harness.row`. Governance calls, old six-event
catalogs and the production facade are preserved. This exact helper is not in
the current grant; no unauthorized fixture/source change was made. Root
typecheck after owned fixes still exits 2 on these two errors only
(`root-typecheck-own-final.log`).

Actual MultiTaxiService dispatcher tests now traverse the real channel resolver,
claim, first-party transport/context, receipt and outcome repositories. A live
competing claim prevents provider IO; a reclaimed fence after synthetic ack
cannot insert a receipt. Receipt/status/COMMIT exceptions remain unresolved.
Missing provider/device produces typed failed outcomes and never uses the
present legacy port. Provider/device/DB replies and clock are external mocks;
this does not prove PG rollback/constraints/races or actual device delivery.
Producer/transport/worker regression: **48 PASS / 0 SKIP**, 3 files, exit 0
(`dispatcher-final.log`). Initial dispatcher fixture omitted the multiline
claim SELECT reply: **16 PASS / 3 FAIL**, retained in `dispatcher-initial.log`;
reply matcher corrected without changing production guards. Initial new
dispatcher compiler errors (optional createdAt/index) were corrected and
retained in `root-typecheck-dispatcher.log`.

The actual PassengerAppModule notice factories and Nest injector are also
tested without application bootstrap, timer, DB or HTTP. The real repository
adapter receives the explicit synthetic expiry; absent expiry/disabled channel
exposes disabled configuration for the existing worker guard. The initial
fixture incorrectly called the low-level selector without its required limit,
then assumed that selector itself was the configuration guard; both failed
runs are retained (`notice-module-initial.log`, `api-final.log`). The test now
checks the actual repository configuration seam; worker refusal remains covered
by its existing production-worker test. API typecheck after the new file passed
(`api-typecheck-module-final.log`). Commands with mistyped billing/caller file
names selected only the matching tests; those logs are not full caller evidence.
The final command uses the actual `billing-payment-exception.test.ts`,
`facebook-data-deletion.repository.test.ts` and
`passenger-push-devices.repository.test.ts` alongside both module config files.
It finished/read **66 PASS / 0 SKIP**, 5 files, exit 0
(`api-actual-callers-final.log`). Notice module configuration is **5 PASS**;
no application bootstrap or network was used.

Full affected Payment/Booking/Account/Facebook/Billing and existing
channel/FCM/route/partner/sequence/registry regression finished/read:
**953 PASS / 14 SKIP**, **45 files PASS / 2 PG files SKIP**, exit 0
(`affected-final.log`). Lint on all changed notice/payment contracts, source
and owned tests passed (`lint-final.log`). The generated normal hook formatted
pre-existing methods in the scoped repository file; a compiler-emitted AST
comparison against c223 verified **50 repository / 117 service unchanged
members**, and identical partner runtime catalogs/maps/TTL
(`audit-preserved-members.cjs`, `preserved-members-final.log`). Initial audit
scanner/SourceFile text mismatches are retained; the final AST excludes trivia
and SourceFile raw text, retains all executable child nodes and literal values.

Actual policy/expiry, lawful captured route/device/provider authority, real PG
payment transaction/concurrency, HTTP/FCM/PSP acceptance and independent
review/merge remain open. The original two acceptance keys remain unrecorded;
no handoff, candidate, done or VM product hosting is claimed.

## 2026-10-11 continuation: incompatible policy deadline validation

Adjacent baseline is `d3b6742aa28b457e1d1c988673045518583b780a`, freshly
equal to local HEAD, live remote branch and draft PR #2555. This dispatch
does not have the requested foreign partner harness scope; its two root
TS2345 errors remain open. The original scope-boundary probe and exact two-hunk
request remain under canonical `.local/pax-payment-core-20261011-recovery-notice/`.

Within already-owned Payment source, the actual policy validator accepted safe
integer delays that cannot produce a finite JavaScript Date deadline. The
registered supplement requires incompatible enabled policy to fail configuration
before PSP execution. The real PassengerAppModule factories/Nest injector
accepted both `Number.MAX_SAFE_INTEGER` and Date's maximum timestamp magnitude
as a delay in either schedule. Adding a positive current epoch to either exceeds
the date range. This is a representation defect, not an approved financial
schedule or a change to retry counts, unknown-only readback or business policy.

`validatePaymentCapturePolicy` now verifies that each explicit delay produces a
finite Date deadline from the validation clock, before copying/freezing the
schedule. The existing per-outcome deadline check remains in place. Actual module
factory and service injection use that same validator; configuration errors stay
sanitized and disabled configuration remains null.

Evidence directory: `.local/pax-payment-core-20261011-policy-date-range/`, copied
to canonical `.local/` before closeout. All commands use the assigned worker cwd,
Node 22.23.2 / pnpm 10.33.0 / Vitest 4.1.4.

| Finding / acceptance                                       | Actual source and old → repaired result                                                                                                                                                                                                | Completed command / result / evidence                                                                                                                                                                                                                                                                                                                                                   | Unverified limits                                                                                                                          |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Incompatible capture/readback deadline accepted at startup | Actual PassengerAppModule factories, configuration, validator and Nest injector; unchanged d3 product source **4 FAIL / 17 filter SKIP**, resolves configuration instead of rejecting → repaired full config file **21 PASS / 0 SKIP** | `pnpm --filter @drts/api exec vitest run tests/unit/payment-capture-config.test.ts -t 'rejects an unrepresentable'`, exit 1, `old-head-module-projected.log`; unfiltered same command, exit 0, `module-fixed.log`. Test body/prod diff and SHA retained; no active tree reset. Provider/session persistence are disclosed synthetic boundaries, not startup of an application or server | No actual policy values, deployment or PSP evidence supplied                                                                               |
| Original policy and financial decision controls            | Production validator/disposition and charge workflow, including legal synthetic capture, retry, readback and manual recovery                                                                                                           | `pnpm exec vitest run tests/unit/pax-payment-core-20261009/capture-policy.test.ts tests/unit/pax-payment-core-20261009/charge-workflow.test.ts`: **72 PASS / 0 SKIP**, exit 0, `policy-charge-fixed.log`                                                                                                                                                                                | Database and fake PSP replies remain external mocks                                                                                        |
| Initial assertion exposed synthetic fixture internals      | Vitest printed the resolved test runtime's synthetic cipher key bytes in its failed promise diff                                                                                                                                       | Initial identical **4 FAIL / 17 filter SKIP**, exit 1, `old-head-module.log`, retained. Assertion now projects success to undefined before comparing rejection; corrected old result rerun above no longer prints runtime/key objects                                                                                                                                                   | Synthetic fixture only, no real secret retrieved; initial log is not hidden or replaced                                                    |
| Tooling / original hook chain                              | Dispatch again supplied root/API node*modules symlinks to canonical dependencies and omitted generated `.husky/*`                                                                                                                      | No install, relink or deletion performed; Vitest may write shared result cache. Existing canonical generated Husky wrappers copied into worktree only; `h` equals installed Husky script SHA256 `70200b200ca709b0622784f93839a5b2872333a917a09afddefd7dc2d8cdc680`; original Supervisor hooksPath preserved                                                                             | No claim that shared cache is unchanged; tooling is not product acceptance                                                                 |
| pax-payment_bind_charge_and_states                         | Existing original bind/charge/refund/dual-state matrix retained; configuration defect repaired                                                                                                                                         | **Not recorded**; broader checks/publication results retained in this evidence bundle after completion                                                                                                                                                                                                                                                                                  | Foreign harness exact scope/root green CI, independent Codex2 review/protected merge and genuine PG/HTTP/PSP acceptance remain             |
| pax-payment_security_and_recovery                          | Enabled incompatible policy now refused; original guards/token/claim/route matrix retained                                                                                                                                             | **Not recorded**                                                                                                                                                                                                                                                                                                                                                                        | Approved actual capture policy, explicit expiry, lawful persisted route/provider/device authority and real PG/FCM/PSP evidence remain open |

This is a source checkpoint, not a candidate or handoff. All newly started
checks must finish and be read before closeout; their final results and published
identity are recorded in the evidence bundle. No VM product runtime was started.

## 2026-10-11 continuation: retained recovery requests blocked later scans

Baseline `c1132296fe4203296184aa272781714f004fb91a` was freshly equal to local
HEAD, remote task branch and draft PR #2555. The existing partner harness scope
blocker and original two acceptance keys remain open.

`PaymentChargeWorker.drain` previously selected the same first 25 un-enqueued
manual-recovery requests on every poll. A missing/ambiguous/partner route
correctly retains the request without creating an outbox; a full page of such
requests therefore prevented later eligible orders from ever reaching the real
producer. This is scan starvation, separate from any financial retry policy or
notice lifetime decision.

`PaymentChargeRepository.listRecoveryNoticeOrders` now uses a parameterized UUID
keyset in order-ID order. The existing worker advances its scan position after a
completed page and wraps after an empty page. A failed database page read keeps
the same position. The cursor is ephemeral scan progress only: restart begins a
new scan; all delivery/request/owner/expiry/claim/sequence authority remains in
the unchanged production ledger and notice producer. No new timer, claim,
financial schedule, route, event or delivery acknowledgement is introduced.

| Finding / acceptance                                                  | Actual source and old → repaired result                                                                                                                                                    | Completed command / evidence                                                                                                                                                                                                                                                                                                                           | Limits                                                                                                                                                                     |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Full page of retained non-deliveries starves a later eligible request | Actual PaymentChargeWorker and PaymentChargeRepository; baseline **3 FAIL / 0 SKIP**, repaired **3 PASS / 0 SKIP** for later-page progress, wrap/retry and failed-page cursor preservation | `pnpm exec vitest run tests/unit/pax-payment-core-20261009/recovery-notice-scan.test.ts`: old exit 1, `old-head.log`; same file in `scoped.log`, exit 0                                                                                                                                                                                                | DB page replies and notice processing are external mocks. This tests actual scan orchestration, not SQL execution, PG races or notice delivery                             |
| Original notice producer/transport and worker controls                | Actual unchanged producer/transport guards, same-client outbox and original worker lifecycle tests                                                                                         | `pnpm exec vitest run tests/unit/pax-payment-core-20261009/recovery-notice-scan.test.ts tests/unit/pax-payment-core-20261009/charge-worker.test.ts tests/unit/pax-payment-core-20261009/recovery-notice-producer.test.ts tests/unit/pax-payment-core-20261009/recovery-notice-transport.test.ts`: **4 files / 51 PASS / 0 SKIP**, exit 0, `scoped.log` | Existing PG/provider/credential/device replies remain synthetic boundaries                                                                                                 |
| Original two required acceptance keys                                 | **Not recorded**                                                                                                                                                                           | Full regression, publication and CI follow-up are retained in `.local/pax-payment-core-20261011-notice-scan/`, copied to canonical `.local/` before closeout                                                                                                                                                                                           | Exact foreign helper scope/root CI, independent Codex2 review/protected merge, approved real policy/expiry/lawful route and genuine PG/HTTP/FCM/PSP acceptance remain open |

This is another original-task source checkpoint. This dispatch again inherited
canonical dependency symlinks and omitted generated Husky wrappers. Only the
canonical generated wrappers were copied into the worktree; `h` matches the
installed Husky script hash `70200b200ca709b0622784f93839a5b2872333a917a09afddefd7dc2d8cdc680`.
The Supervisor hooksPath is unchanged; no hook bypass, dependency install or
canonical dependency mutation was performed. Unit runners may update their
shared result cache. No product/dev/preview/API/PG/browser/Docker runtime was
started; the worker lifecycle tests use fake timers and mocked dependencies.

## 2026-10-11 continuation: partner-only harness type boundary

Supervisor registered
`PAX-PAYMENT-EXACT-PARTNER-ONLY-TEST-HARNESS-TYPE-SUPPLEMENT.md` and added only
`tests/unit/system-remediation/sr-partner-notify-transport-20260918/transport-harness.ts`
to the original task's exact scope after checking parallel ownership. Baseline
`19d41b3a4c628b21c27ced9f4bfed7642857436b` was freshly equal to the local,
remote and draft PR #2555 heads. An initial evidence audit expected the old
missing scope and exited 1 when the fresh slice revealed this coordination;
the initial snapshot is retained, not treated as a product failure.

The existing partner-only helper's row annotation included the first-party-only
payment event through the consumer union. Actual production
`PartnerNotificationDispatchFacade.resolveNotificationRoute` correctly accepts
only `PartnerPassengerEventType`. Fresh `pnpm typecheck:root` on unchanged
19d41b3 exited 2 with exactly TS2345 at `governance.test.ts:229,427`.
This is a compiler/fixture failure, not a reproduced runtime payment defect.

The authorized repair adds the authoritative type-only import and intersects
the row's consumer record type with `{ eventType: PartnerPassengerEventType }`.
Every fixture value, assertion, caller, facade, external mock, runtime guard,
six-event partner map and TTL remains unchanged. No payment event becomes a
partner webhook. No new mirror test is added for this type-only correction.

| Finding / acceptance                 | Actual source / verification boundary                                                                                   | Commands and evidence                                                                                                                                                                                           | Remaining limit                                                                                                                       |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Partner-only caller type mismatch    | Actual root compiler and helper; baseline exit 2, exactly two TS2345 errors                                             | `pnpm typecheck:root`, `root-baseline.log`; repaired compiler, original transport and affected Payment/Booking/account/Billing/channel/FCM checks retained with completed exits in the evidence directory below | Compiler success is not runtime payment or PG acceptance                                                                              |
| Runtime preservation                 | Type-only import and row intersection; compare baseline and repaired transpilation, retain exact diff and helper hashes | `runtime-equivalence.log`, `source.diff`; whole immutable62 range exact scopes/trailers/bypass/whitespace and publication identity retained with final results                                                  | No facade/caller/contract/TTL runtime change                                                                                          |
| `pax-payment_bind_charge_and_states` | Original formal SQL/source/fault matrix preserved; not recorded                                                         | Final check results, matching source SHA, remote/PR identity and hosted CI are retained in the same evidence directory                                                                                          | Independent Codex2 review/protected merge and genuine PG/HTTP/PSP remain pending                                                      |
| `pax-payment_security_and_recovery`  | Original security, unknown-ack readback-only and disabled policy/expiry guards preserved; not recorded                  | Original tests and failures/skips remain visible; this checkpoint does not supply financial policy or expiry values                                                                                             | Approved real policy/explicit expiry, lawful captured first-party route/device/provider and genuine PG/FCM/PSP acceptance remain open |

Evidence: canonical `.local/pax-payment-core-20261011-partner-harness/`, continuing
the original recovery-notice scope-boundary and notice-scan artifacts. Actual
completed result counts/exits and published SHA belong to its final sidecar;
pending checks are not passes. Node 22.23.2, pnpm 10.33.0, TypeScript 5.9.3,
Vitest 4.1.4. Existing generated Husky wrappers were copied only into the
worktree; Supervisor hooksPath and original hook chain are preserved. Inherited
canonical dependency symlinks were not installed/relinked/removed; unit runners
may write their shared results cache. No VM product/dev/preview/API/PG/browser/
Docker runtime, real provider, secrets or deployment was started.

## 2026-10-14 continuation: actual PostgreSQL binding parameter inference

Original owner Codex normally reopened the original task before editing, then
started this precise repair under the frozen source specification
`PAX-PAYMENT-CORE-ACTUAL-PG-BINDING-SQL-REPAIR-20261014.md` (SHA256
`e0a025dd3216a8ae4aa60579642bd76afb43f627a09d9c44ff48481cd7530c9f`).
Independent reviewer remains Codex2. The accepted old candidate
`bed2fa8baafefeaa243283a68915eb36374165f7`, generation
`764b3e32d40248f892938258fbf24eda`, PR #2555 and protected merge
`fc77f579d087c019660128d85c6ec4a8644a989e` remain historical evidence;
their review/CI credit does not apply to this new candidate.
This isolated branch starts at accepted dev
`32eb87f19e2a7ccb978057785bfad4116246916f`.

The real call path is `PaymentMethodService.bind` → committed
`PaymentMethodRepository.claimBinding` → external PSP exchange → encrypted
`PaymentMethodRepository.completeBinding` → account-first transaction → token
INSERT and completed journal UPDATE. V0115 declares
`passenger.psp_tokens.drts_passenger_id varchar(100)` referencing the V0109
account. In the INSERT, the same unknown `$2` occurred in the varchar target
assignment and the default-card comparison inside `NOT EXISTS`. PostgreSQL
deduced incompatible text/varchar types before executing the INSERT; the
repository sanitized the exception and the lawful mounted bind returned 503.

Immutable QA source `7c65bc2ab66922d97997eebe31ab2b320763fe1d`, hosted run
[38507808648](https://github.com/ajoe734/drts-fleet-platform/actions/runs/38507808648),
job `115669387402`, executed 27 cases: **2 PASS / 25 FAIL / 0 SKIP** after
verifying all **115 formal files / 114 distinct checksum payloads**.
Production checkout was synthetic merge
`ddbe6e74e2536cdc1d6de589724a761a8655fa7c`, tree-equal to 7c65.
The first binding/default PG case and lawful mounted POST both failed at this
SQL prerequisite. Twenty-six log occurrences are not 26 cases; downstream
charge/refund behavior was not proved. The earlier migration-beforeAll failure
with 27 skips is separate history. Qualification is retained at canonical
`.local/goal-continuation-20261014T0238-root/qa-payment-prerequisite/hosted-ci/corrected-H1/genuine-binding-SQL-failure-qualification.json`.

The only production change explicitly types both occurrences as `$2::varchar`.
There is no length typmod on either cast; the existing column still enforces
100 characters rather than silently truncating an identifier. The statement's
nine columns, eight parameter values, default predicate, encrypted envelope,
account/claim locks, replay branch, journal outcome and rollback/error handling
are retained. No schema, migration, financial policy, PSP interface, QA harness,
workflow, notice or security mechanism changes accompany this repair.

`tests/unit/pax-payment-core-20261009/binding.postgres.test.ts` calls the actual
service, repository, DatabaseService and cipher with the existing nonproduction
fake provider as the external PSP boundary. It uses the formal `db-apply.sh`
runner in a randomly named, owned hosted database, verifies every checkout
migration signature and checks filename/version provenance. It neither copies
business SQL nor creates substitute tables. Native psql is required before the
runner, preventing Docker fallback. Each case has distinct synthetic accounts;
cleanup drops only the successfully created test database. On this VM the whole
file skips before opening any connection, even with an inherited database URL.
On GitHub Actions missing DATABASE_URL or psql is a failure.

| Finding / acceptance                          | Source and old → repaired result                                                                                                                                                                                                                                                                                                                                           | Commands / completed evidence                                                                                                                                                                                                                                                                                                                                                                                               | Remaining limits                                                                                                                                                                                                                                |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lawful bind rejected by mixed `$2` inference  | `PaymentMethodRepository.completeBinding` INSERT, V0115 varchar(100); actual old hosted failure above → six own repaired-source PG cases pending hosted execution                                                                                                                                                                                                          | New PG file tests first/default + second/nondefault encrypted storage, same-key service/repository replay after default change, foreign claim refusal, inactive-account refusal, real V0115 CHECK rollback with pending-claim retry, full 100-character owner. VM result: **6 SKIP**, no PG pass claimed _(歷史本機 VM 紀錄保留；後續託管 PG 6/6 通過結果見上方 2026-12-23 對帳節「另行分列：`binding.postgres.test.ts`」)_ | New hosted results must identify actual production checkout and executed cases; original QA owns unchanged 19 PG / 8 HTTP predicates after accepted source integration _(後續 run `51404743184`（`5fed50e4`）逐案結果見上方 2026-12-23 對帳節)_ |
| Existing affected Payment regression          | Actual original binding/charge/refund/guards/cipher/notice units; DB/provider responses remain disclosed external mocks                                                                                                                                                                                                                                                    | `pnpm exec vitest run tests/unit/pax-payment-core-20261009`: exit 0, **15 files / 305 PASS**, new PG file **6 SKIP**; `payment-units.log`                                                                                                                                                                                                                                                                                   | Unit pass does not prove PostgreSQL or HTTP behavior                                                                                                                                                                                            |
| Existing API config regression                | Actual module factories/injection with mocked external dependencies                                                                                                                                                                                                                                                                                                        | `pnpm --filter @drts/api exec vitest run tests/unit/payment-capture-config.test.ts tests/unit/payment-recovery-notice-config.test.ts`: exit 0, **2 files / 26 PASS / 0 SKIP**; `api-units.log`                                                                                                                                                                                                                              | No real financial policy or notice expiry supplied                                                                                                                                                                                              |
| Static checks / inherited build prerequisites | Scoped ESLint exit 0; first API typecheck exit 2 from absent/stale branch-local contract/auth dist outputs → own-worktree package builds and API typecheck exit 0. Original root typecheck exit 2 from inherited foreign-worktree ApiClient type identity / missing passenger-client output → identical root include/options with explicit own-source package paths exit 0 | `lint.log`, `api-typecheck.log`, `contracts-build.log`, `auth-build.log`, `api-typecheck-fixed.log`, `root-typecheck.log`, `source-typecheck.log`, `tsconfig.source-check.json` in the sidecar                                                                                                                                                                                                                              | Both initial compiler failures retained; the own-source follow-up is not a claim that the original unmodified root command passed                                                                                                               |
| `pax-payment_bind_charge_and_states`          | **Unrecorded**, original source/SQL/fault matrix preserved                                                                                                                                                                                                                                                                                                                 | Exact new SHA, remote/PR identity, completed checks and matching CI are retained in canonical `.local/pax-payment-binding-sql-20261014/`                                                                                                                                                                                                                                                                                    | Codex2 independent review, protected merge, unchanged full Payment PG/HTTP/PSP acceptance still required                                                                                                                                        |
| `pax-payment_security_and_recovery`           | **Unrecorded**, existing account/claim/encryption/refusal/unknown/readback controls retained                                                                                                                                                                                                                                                                               | Original rejection/rollback tests plus new hosted binding cases above; full result sidecar preserves fail/pass/skip separately                                                                                                                                                                                                                                                                                              | Approved actual financial policy/explicit notice expiry/lawful captured route/device/provider and genuine native/manual/global acceptance remain open                                                                                           |

Commands run in the assigned isolated worker cwd on 2026-10-14 UTC using
Node 22.23.2, pnpm 10.33.0, Vitest 4.1.4 and TypeScript 5.9.3. Publication
identity and final result logs/hashes are recorded in the canonical sidecar to
avoid a self-referential commit SHA. Existing generated Husky wrappers were
copied into this worktree so the original hook chain executes; hooksPath,
canonical dependency symlinks and guard configuration remain intact. Package
builds generate ignored outputs only in this worktree. Unit runners may write
shared caches. No VM product/API/PG/preview/browser/Docker runtime, real
provider call, deployment, acceptance credit or owner self-review occurred.
