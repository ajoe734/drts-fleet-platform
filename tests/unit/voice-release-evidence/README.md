# 86 案發布證據離線核對

`VCS-RELEASE-001-DEV-3` 接回 `VCS-RELEASE-001` 的位置在凍結 F、各 QA 交回受控材料之後，發布操作員審查之前。原卡保留外部驗收及發布決定。這個入口只讀本機快照，沿用 [reconcileReleaseCoverage](./coverage.ts)、[86 案定義](../../fixtures/voice-customer-service/cases-86.json) 和[評測協定 §7–8](../../../docs/04-uat/voice-customer-service-evaluation-protocol.md)。執行時不連線、不部署、不寫回帳本或驗收。

## 執行與缺件清單

從 repo 根目錄以 Node 22、已安裝的 workspace 相依套件執行。兩個模式共用同一入口，每次只給一個參數。

```sh
pnpm exec tsx tests/unit/voice-release-evidence/run-coverage.ts --initial
pnpm exec tsx tests/unit/voice-release-evidence/run-coverage.ts "$RECEIPT_DIR"
```

`--initial` 直接使用核對器預設的[初始帳本](../../fixtures/voice-customer-service/initial-evidence-ledger.json)。預期退出 1，`issues` 含 `freeze`，86 案共 295 項全部在 `unexecuted` 和 `unresolved`，`verified` 為 0。必要項分布為 D1 契約 78、D1 真 DB 55、D2 正式供應商 77、D3 電話 67、D3 真人音訊 16、D4 切換 2。每案可能跨層。

合併後，原卡可將 stdout 的單份 JSON 留在受控位置。以下從該報告列出缺件，每列依序為案例／層級、判讀、是否未執行、缺件代碼。

```sh
jq -r '.cases[].items[] | select(.verified == false) | [.id, .status, .unexecuted, (.gaps | join(","))] | @tsv' "$REPORT"
```

- `unresolved` 是未核實項目。`unexecuted` 沿用核對器對未執行、略過及預檢的歸屬判斷。只有缺收據時，狀態可能為 `unknown`。
- 頂層 `pr_candidate_sha` 與 `merge_sha` 是核對後的凍結身分。逐項保留 `receiptStatuses` 及同順序的 `receipt_merge_shas`、唯一來源的 PR、candidate、checkout、部署 SHA、測試與部署 run ID、成品 SHA-256，以及量測和 Audio-SIP 判讀。來源不一致時以 `gaps` 為準。
- 只回傳去識別化欄位。非法識別碼顯示為 `null`，不回顯 URI、檔名、帳本文字、審查者、原始音訊嘗試、錯誤路徑或堆疊。每次報告都保留 `full_acceptance_pass_credit=false` 和 `full_service_still_unverified=true`。

| 退出碼 | 意義                                                                                                                                                                         |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0      | 核對器無未決項目、全域問題或遭拒的音訊嘗試，且檔案載入完整。仍無完整驗收授權。                                                                                               |
| 1      | 核對已執行，仍有缺件或核對問題。讀 stdout。                                                                                                                                  |
| 2      | 輸入錯誤。缺檔、無法讀取、未映射、空檔或內容不符時排除該成品，stdout 保留逐項報告與 `inputIssues` 的零起算索引。參數、索引結構或映射衝突等致命錯誤只在 stderr 給固定錯誤碼。 |

## 受控目錄 v1

`RECEIPT_DIR` 指向單一、唯讀且執行期間不變的實體目錄。放入 UTF-8 的 `index.json` 和其列出的成品。不要將受控檔案提交到 repo。可用下列命令從公開 fixture 產生空收據範例，執行完移除這個暫存目錄。

```sh
RECEIPT_DIR=$(mktemp -d)
jq '{version:1, ledger:., frozen:null, receipts:[], artifacts:[]}' \
  tests/fixtures/voice-customer-service/initial-evidence-ledger.json > "$RECEIPT_DIR/index.json"
```

索引只接受下列頂層欄位。欄位型別見 [CoverageInput、Freeze、LevelReceipt](./coverage.ts) 與 [ReleasePins](./reconcile.ts)。

| 欄位                    | 來源與規則                                                                                                                                                    |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`               | 數字 `1`。                                                                                                                                                    |
| `ledger`                | 內嵌完整帳本副本，含 `frozen_candidate_f_sha`、`frozen_candidate_f_manifest_ref` 及 `records`。不要剔除失敗或未執行紀錄。                                     |
| `frozen`                | 尚未凍結時為 `null`，否則取自獨立凍結清單的 `Freeze`，保留 PR head 與實際 merge F。                                                                           |
| `receipts`              | 每案每必要層級的收據陣列，包含未通過嘗試。最短未執行收據為 `{"case_id":"VA-A03","level":"D1_contract_unit","status":"not_run"}`。保留重複提交交由核對器判讀。 |
| `artifacts`             | 映射陣列，每筆恰有 `immutable_ref`、`sha256`、`file`，含帳本附件及收據主成品。                                                                                |
| `deployments`（選填）   | 獨立取得的部署回讀陣列，依 run 和產品範圍對照。不可由收據複製補齊。                                                                                           |
| `cutover`（選填）       | D4 的獨立 `ReleasePins`，工作流和事件內容也須列入映射。                                                                                                       |
| `audioAttempts`（選填） | 完整 Audio-SIP 嘗試陣列，交既有 [Audio reader](../voice-audio-report/reconcile.mjs) 判讀。JSON 無法提供其私有成品驗證憑證。                                   |

`immutable_ref` 逐字比對，接受 URN、HTTPS 或 `voice-evidence://controlled/sha256/<sha256>`，最後一種須與雜湊相符。URI 只作鍵。每個鍵和檔名只能映射一次，共用附件可多處引用同一鍵與同一雜湊。沒有對應聲明的映射、同一鍵的不同雜湊均拒絕。`file` 只允許英數開頭、後續為英數或 `_.-` 的直接子檔名，排除 `index.json`。目錄與檔案不可經符號連結，檔案須為單一硬連結的一般檔。非空原始 bytes 的 SHA-256 必須與 64 位小寫十六進位值相同。

入口拒絕由索引提供 `store`、`calls` 或 `langGeo`。JourneyQA 可從實際 bytes 取雜湊。LangGeoQA 的真人樣本、同意與評分，以及 Telephony 的獨立通話核對仍由各 owner 負責。檔案一致性無法證明外部來源真實或已取得授權。

## 交付核對

基線 `f12a8eeb5145f63aaeb405e3b38edc14b44957c8` 已含 `b0abcf6a0cc85ece92a547e580a91b84d149e20b`，當時只有函式，沒有此 CLI。首次新增入口，無前輪退修。下列檢查對應 [run-coverage.test.ts](./run-coverage.test.ts)，只合成外部資料與檔案。以 Node 22.23.2、pnpm 10.33.0、tsx 4.21.0、Vitest 4.1.4 測試。隔離檔案案例呼叫同一個 `runCoverage`，另用子程序比對初始帳本、收據目錄與無效參數的退出碼、stdout 和 stderr。候選完整 SHA、檢查結果與後續 Gemini 獨審及 CI 以本卡同一候選紀錄為準。

| 驗收項         | 修改及重現方式                                                                                | 本機結果                                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 分母與缺件     | `report`、`--initial` 及空收據目錄                                                            | 與直接呼叫既有核對器逐項一致，退出 1。                                                                           |
| 目錄與成品     | `parseIndex`、`loadDirectory`、`readMember`，比較二進位正例與越界、連結、引用衝突、缺檔、改檔 | 正例僅合成 A03 一項核實。拒絕情境退出 2。                                                                        |
| 來源與獨立查證 | `report` 保留來源判讀。測試混版、部署回讀不符、略過、零樣本與偽造 reader                      | 前四者退出 1，偽造輸入退出 2。均不授予完整驗收。                                                                 |
| 限時檢查       | 下列命令及候選交接紀錄                                                                        | 序列回歸 454/454、範圍型別、ESLint、Prettier 與差異檢查均退出 0。沒有執行真 DB、電話、真人評分、部署或外部驗收。 |

```sh
D=tests/unit/voice-release-evidence
timeout 180 pnpm exec vitest run "$D" --maxWorkers=1
timeout 90 pnpm exec tsc --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --resolveJsonModule --esModuleInterop --strict --skipLibCheck --noUncheckedIndexedAccess --exactOptionalPropertyTypes --isolatedModules --types node "$D"/run-coverage*.ts
timeout 60 pnpm exec eslint --max-warnings=0 "$D"/run-coverage*.ts
timeout 60 pnpm exec prettier --check "$D"/run-coverage*.ts "$D/README.md"
git diff --check origin/dev...HEAD
```
