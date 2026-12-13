# SR-LIVE-DOC-001 銀行對帳單下載與獨立驗簽

## SR-LIVE-DOC-001-DEV 離線回歸（2026-12-13）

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
