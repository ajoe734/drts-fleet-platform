# VA-A03 單一提交離線核對

供 [完成清單](../../../docs/01-product/drts-finish-line-20261226.md) 的 F20 電話叫車流程核對舊入口與資料正確性。`VCS-RELEASE-001-DEV-6` 交回 `VCS-RELEASE-001`。依據為 [53 項盤點](../../../docs/03-runbooks/voice-architecture-inventory-and-selective-refactoring.md) §4–6、§8、[清理證據](../../../docs/03-runbooks/voice-customer-service-cleanup-evidence.md) §2、§3、§7 和 [候選選取規則](../../../docs/04-uat/voice-customer-service-release-candidate.md) §1。

## 重跑

在含檢查器與既有相依的可信 repo 根目錄，使用 Node 22。`SHA` 填本機已取得的完整 40 位小寫 commit SHA。`EXPECTED_SHA` 從獨立交接紀錄取得。只有一個來源時可省略整段 `--expect "$EXPECTED_SHA"`，此時只驗 Git 物件身分。合併後須以實際 merge SHA 重跑，選版與獨立判讀仍由原案負責。

```sh
df -h /
mkdir -p .local
report=".local/cleanup-a03-$SHA.json"
timeout 210 node --import tsx tests/unit/voice-release-evidence/cleanup-a03.ts "$SHA" --expect "$EXPECTED_SHA" > "$report"
status=$?
echo "$status"
jq '{sha, textFiles, binaryAssets, roots, rows:(.inventory|length), pbxRegistrations, issues, unresolved}' "$report"
jq -r '.inventory[] | [.id, .classification, (.disposition // [] | join(",")), .inventoryLine, .dispositionLine, .manifestRef, .observation.file, .observation.line, .observation.symbol] | @tsv' "$report"
jq -r '.references[] | [.file, .line, .column, .kind, .rule] | @tsv' "$report"
```

保留命令原始退出碼。自動化應直接採用檢查器的退出碼，不能用後續 `jq` 的結果代替。

| 退出碼 | 判讀                                                                                                |
| ------ | --------------------------------------------------------------------------------------------------- |
| 0      | 本次機械檢查無缺件或未解引用。仍須獨立清理審查。                                                    |
| 1      | 有 `issues` 或 `unresolved`，stdout 保留完整 JSON。兩欄都須逐項處理。                               |
| 2      | 參數、版本、Git 讀取、來源解碼或掃描失敗。stderr 僅固定錯誤碼，沒有可採用的局部報告。逾時同樣無效。 |

## 核對界線

- [快照](./cleanup-a03-snapshot.ts) 僅讀指定 commit 的遞迴樹與對應 blob。停用 replace refs 與 Git 網路傳輸。檢查物件編號、類型、長度及數量。工作目錄、index、匯出屬性及候選內程式不參與取樣或執行。受追蹤的二進位資產只掃路徑，無法讀取、非預期二進位檔、符號連結或子模組會中止。
- [盤點](./cleanup-a03-inventory.ts) 以 I01–18、N01–19、D01–13、U01–03 核對兩張表的唯一列、分類、處置欄與任務 manifest 的 `inventory_refs`。報告附兩張表的行號。A 重用、B 重構、C 替換、D 移除、E 待確認。`observation` 標出同版原始碼中一處非 import 的識別字。I03、I04、N03、N05、N18、D02 的保留或替代路徑仍須對照移除責任審閱。識別字存在無法證明實際呼叫、音訊行為或資料正確性。
- [引用與路由](./cleanup-a03-references.ts) 沿用 compose 與 VOICE-LLM-09 的禁止項，擴及相對匯入、舊匯出、測試、設定、部署樣板及文件。將同一快照交給 [既有 factory 分析器](../voice-r03-tool-factory-cleanup-20261211/factory-callers.ts) 追查 13 個已移除的工廠，保留 DBQA primitive。另列真實前端目錄的檔數與控制器上 11 條含 handoffId 的 PBX POST 方法。動態註冊無法解析時列入缺件。
- `references` 逐處列相對檔名、行列與分類。行列從 1 起，0 表示檔名本身。區分註解、既有防回歸斷言、OTP fixture、盤點中繼資料、歷史文件、一般文件引用與可疑執行相依。報告省略命中原文、設定值和原始業務資料。文件分類採文字線索，須覆核操作指示是否仍有效。具名搜尋無法排除任意拼接、改名或同義實作。路由只查靜態宣告，未啟動服務。
- 報告固定 `independent_review_required=true`、`full_acceptance_pass_credit=false`。不更新候選、F5、核准、帳本或 [86 案證據核對](./README.md)。正式 hosted 收據及外部責任照舊。

## 逐處判讀

| 核對對象                      | 何時需要追查                                                                                                            | 可區分的保留用途                                                                                                                   |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| I11 的舊別名 `requestHandoff` | client、controller 重新提供同名出口，或應用與測試仍依賴該名稱。不能辨識用途時也列待解                                   | `handoff_port` 為轉接工具或協調介面，`callback_fixture` 為回撥測試輔助函式或同區塊建立的測試物件呼叫                               |
| 通用轉接路徑                  | 以 session 為範圍的檔案路由即使沒有內文路徑也查檔名。同一行的測試呼叫會另列                                             | 具名 PBX 子路由保留。檔名命中不計入控制器註冊數。`test_resource` 只涵蓋資源比較或特定拒絕案例中的端點值                            |
| 文件與設定                    | 逐處檢查 HTTP 指令、環境變數的鍵與 `name` 欄、程式範例中的建構及呼叫。移除快取後執行舊指令仍列 `document_dependency`    | 歷史章節含子節、明示移除該入口的說明及既有稽核紀錄另列。程式區塊按語言辨識行尾註解，設定值中的井號保留。跨行語法及文字意圖仍須覆核 |
| 處置欄                        | 去除 Markdown 標記、連結網址與「直接確認」「核對結果」欄首後，若內容不足或以待辦開頭，列 `ID:disposition` 並回傳 `null` | 保留表格行號。分類 D 本身不足以證明已移除                                                                                          |
| 編譯器指令                    | 以 TypeScript 解析的有效三斜線指令範圍查核相依，依位置列 `source_dependency` 或 `test_dependency`                       | 一般註解及陳述式後失效的三斜線指令列 `comment`                                                                                     |
| 86 案與衍生索引               | 同欄另一次呼叫或舊符號仍列 `test_dependency`                                                                            | `regression_guard` 僅涵蓋既有否定片語直接指向的模擬訂單符號                                                                        |

## 交接核對

基線 `ace7a47fea8556ec3a9db353ecbf4fd2f9dff872` 留有三處舊引用。[觀測器](../../../tools/voice-d2-live-provider/api-observer-proxy.mjs) 現只記錄控制器已登記的轉接 POST 動作。[分類測試](../../d2/voice-customer-service/loopback-and-scenarios.test.mjs) 和[故障注入測試](../../e2e/voice-audio/faults/fault-api-controls.test.mjs) 的正例均使用具名 PBX 子路徑。分類測試的負例只在符合拒絕斷言時列為 `regression_guard`。若將預期改為接受、在迴圈中加上呼叫或另加舊呼叫，必須重新判讀。

`VCS-RELEASE-001-DEV-7` 在 #4819 與 #4805 合併後重查。觀測器核對 3 個工作階段動作、11 個帶轉接識別碼的 PBX 動作及 1 個 `return-to-ai` 動作。工具名稱對照 20 項契約，包含 `contact_driver`。兩處正例若單獨換成通用入口、未知 PBX 動作或多餘子路徑，掃描器會列出該筆 `test_dependency`。

`return_to_ai` 另列控制器 POST 宣告、管理端路由盤點、API 權限測試與完整情境測試。權限測試只辨認以 POST、指定處理函式與完整路徑核對管理路由的正向斷言。完整情境測試核對整個 URL 樣板中的工作階段及轉接識別碼，或比對路徑的正規表示式。11 個 PBX 註冊仍逐一查核。這些靜態引用不能證明實際轉接、恢復對話或費用。獨立審查與正式 hosted 驗收仍由原案負責。

[合成測試](./cleanup-a03.test.ts) 用小型本機 Git 儲存庫驗證乾淨版、錯版、替換物件、暫存與未追蹤變更、缺失 blob、解碼與解析錯誤。另測同檔正反例、公開回報去識別、處置缺漏與重複、前端範圍、舊模組和路由重新引入。環境、命令、最終 SHA、數量與清場見開發 VM 的 `.local/vcs-release-001-dev-6/`。`same_sha_independent_review_ci_dev_merge` 由原卡同一候選的獨立審查、正式 CI 及合併紀錄核對。

PR #4819 的 Codex 獨審退回 `3496a74f770b576fdd5d9fe6f830cbe03c3fbc6f`。在該版檢查器加入上表的 11 個案例後，原有 5 案通過，新增 11 案均重現缺陷。修正版與實際 dev 的逐項結果見同一證據目錄下的 `review-3496a74f/`。

第二輪 Codex 獨審退回 `1530785dc9f59f9685f2ea077d31f6356e31b01a`。保留原 17 案，另以合成提交逐案比對 `auditInventory`、`auditReferences` 與 `runCleanup`。舊版對 7 個含欄首的待辦與 6 個引用反例均回 0，修正版須各回 1。乾淨對照須回 0，並區分歷史子節、明示移除、註解與否定片語。逐項結果與同版掃描見 `review-1530785d/`。合成案例不改動正式 86 案。

```sh
D=tests/unit/voice-release-evidence
timeout 130 pnpm exec vitest run "$D/cleanup-a03.test.ts" --maxWorkers=1
timeout 240 pnpm exec vitest run "$D" --maxWorkers=1
```

DEV-7 的開發 VM 證據沿用主工作區 `.local/voice-3502-continue-20261226/observer/` 中的 `dev-7-<基線 SHA>/`。正式合併後應按實際合併版本再次核對清單、註冊與未解引用。

### DEV-8 隔離 PBX 與來電片段

`VCS-RELEASE-001-DEV-8` 續 #4819、#4878。依盤點 I11，舊的通用轉接入口已移除。N12 保留帶有兩個識別碼的具名 PBX 協定。#4961 的合併版 `b31d3cb8eb0c905a3028c0bf51c71a66f071a16b` 與 #4962 的 `f789f7ced1905ce0c5dc41cffd55e63f7e67a5e4` 各有 678 筆引用，舊版退出 1。以下八筆原列 `test_dependency`，依各自的語法位置重新分類。

| 位置與用途                                                                                                         | 筆數 | 處置依據                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------ | ---: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [隔離閘道](../../e2e/voice-audio/asterisk/isolated/api-seat.mjs) 的 `MEDIA_ACK` 和 `createSeatProbe` 內的 `signal` |    2 | `isolated_media_ack` 核對有首尾錨點的完整正規表示式，以及送到 [recordPbxMediaAck](../../../apps/api/src/modules/voice-booking/voice-booking.controller.ts) 的完整 URL、參數綁定和 POST 選項。閘道用兩個捕獲群組讀出工作階段與轉接識別碼。 |
| [閘道測試](../../e2e/voice-audio/scenario/api-seat.test.mjs) 的 `ACK_PATH`                                         |    1 | `isolated_media_ack` 僅辨認頂層常數內含兩個固定識別碼的完整測試路徑。                                                                                                                                                                     |
| [來電片段表](../../e2e/voice-audio/scenario/audio-triggers.mjs) 的 `ROWS`                                          |    4 | `caller_clip_role` 標出 H06、H07、H11 的首個 `first` 和 H09 展開 `bookThenConfirm()` 後的 `onPrompt`。角色只作為第一個字串參數，來源均為 `askForAgent()`。H09 另核對 `operation_accepted`。                                               |
| [H06 測試](../../e2e/voice-audio/scenario/trigger-execution.test.mjs) 的預期片段順序                               |    1 | `caller_clip_role` 僅辨認測試本體直接對 `result.commands` 角色序列做的正向 `assert.deepEqual`，核對兩個預期角色及 `slice(0, clips)`。                                                                                                     |

兩個座席檔的路徑比對失敗時仍列待解，避免錯誤識別碼落入通用 PBX 規則。逐處檢查同檔的其他呼叫。合成輸入集中在既有 `examples`，保留測試資料與掃描條件本身的引用。重跑時先在同一基線對照新舊報告，再掃描候選本身，將測試與掃描器新增的引用分開列帳。語法檢查採保守比對，運算式改寫後可能需要重新判讀。

#4967 合併後複驗發現，改用 `alternateApi: api`、`api = send()` 或 `otherGate: gate` 時，原檢查器仍接受 POST。[呼叫端](../../e2e/voice-audio/asterisk/isolated/run.mjs) 具名匯入同步函式 `createSeatProbe`，傳入含 `api`、`gate` 的物件。檢查器要求該函式只接收一個物件解構參數，欄位須為不重複的同名簡寫，無預設值或剩餘參數。變更綁定只會使 POST 列為 `test_dependency`，閘道的 `MEDIA_ACK` 仍獨立判讀。

核對 POST 時也檢查外層函式及 `signal` 內的宣告和寫入，涵蓋兩個外層欄位、`session`、`handoff`、`capability` 與請求用到的全域名稱。外層初始化可能在 `signal` 宣告後才執行，因此兩個函式本體都會檢查。巢狀函式的區域宣告不影響判讀，但對同名目標的寫入仍保守列待解。這項靜態檢查不推算執行順序或追蹤任意別名。`MEDIA_ACK`、`response`、`ACK_PATH` 和 `ROWS` 均須為單一 `const` 宣告，`await using` 不符合。

開發 VM 的重現指令、版本、逐筆差異及去識別雜湊見主工作區 `.local/voice-closeout-20261226/dec29/control-and-speech/d1-current/VCS-RELEASE-001-DEV-8/`。合併後以實際 merge SHA 和獨立取得的 `--expect` 重跑。結果只涵蓋靜態引用，無法證明整個 VA-A03、D2 live、D3 或發布驗收通過。
