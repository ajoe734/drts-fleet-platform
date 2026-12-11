# Planned Passenger RAG 契約與合成測試資料

**本目錄全部為待實作契約、人工編寫的合成政策與假資料。它不是 DRTS 真實服務規則、正式 corpus、已完成 runtime 或上線驗收證據。不得把 fixture 匯入正式環境。**

Canonical 定義以 [04 API 與原生語音](../04-api-and-native-voice.md) 為準。本目錄只補充機器可讀的 JSON Schema 與可重跑的範例驗證。Schema 描述 knowledge tool proposal／result payload，不取代既有 HTTP envelope、capability、session guard 或交易工具契約。

## 1. 檔案

| 檔案 | 用途 |
| --- | --- |
| [search-service-knowledge-proposal.schema.json](search-service-knowledge-proposal.schema.json) | Draft 2020-12；query-only tool proposal，兩層 strict |
| [passenger-knowledge-result.schema.json](passenger-knowledge-result.schema.json) | Draft 2020-12；四種 result、status／reason／action 聯動與巢狀 strict objects |
| [proposal.synthetic.json](proposal.synthetic.json) | 一個合成 query-only proposal |
| [result-grounded.synthetic.json](result-grounded.synthetic.json) | 有完整合成條件與引用的 grounded 範例 |
| [result-no-answer.synthetic.json](result-no-answer.synthetic.json) | 缺商品條件，要求核准模板澄清 |
| [result-conflict.synthetic.json](result-conflict.synthetic.json) | 衝突時承接人工，沒有可播 evidence |
| [result-out-of-scope.synthetic.json](result-out-of-scope.synthetic.json) | 即時資料改走受授權業務工具 |
| [corpus-fixture.synthetic.json](corpus-fixture.synthetic.json) | 5 份極小合成來源版本、3 個假 partition、固定時鐘及真實計算的合成內容雜湊 |
| [holdout-cases.synthetic.json](holdout-cases.synthetic.json) | 12 個公開合成測試規格；包含否定、條件、隔離、時效、衝突、語言與撤回競態 |
| [validate_examples.py](validate_examples.py) | 離線驗 schema／範例／反例與 fixture 一致性；不啟動產品、不連 DB、不呼叫模型 |

Payload 本身不能加 `synthetic` 等 schema 未定義欄位。其合成屬性由檔名、本說明、fixture metadata 與內容標記表示；所有 UUID 都是由固定合成名稱產生的假 ID。

## 2. v1 狀態聯動

| status | reasonCode | action | clarification |
| --- | --- | --- | --- |
| grounded | GROUNDED | answer | null |
| no_answer | NEEDS_CLARIFICATION | clarify | 必填 field／promptKey |
| no_answer | NO_GROUNDED_ANSWER | handoff | null |
| no_answer | LANGUAGE_UNAVAILABLE | clarify | field 必須是 language，並有 promptKey |
| no_answer | LANGUAGE_UNAVAILABLE | handoff | null |
| conflict | KNOWLEDGE_CONFLICT | handoff | null |
| out_of_scope | USE_OPERATIONAL_TOOL | use_operational_tool | null |
| out_of_scope | SERVICE_SCOPE_ONLY | decline | null |
| out_of_scope | SENSITIVE_REQUEST | decline | null |

Grounded 的 evidenceSetId、releaseId、corpusEpoch 均不可為 null，必須有 1–6 筆 evidence，每筆至少一個 answer unit。其他三種 status 必須 `evidence=[]`、`evidenceSetId=null`。Release ID 與 corpus epoch 成對提供；尚未讀 corpus 的前置拒答可同為 null。

每個 object 層均拒絕未知欄位。未列出的 status／reason／action 組合不屬於本版契約，不能靠 adapter 自行擴張。DB、權限、deadline 等錯誤由既有 tool execution／HTTP error envelope 表達，不新增第五種「成功 payload」來掩蓋故障。

## 3. Schema 與 runtime 各自負責什麼

Schema 要求 UUID、64 位小寫十六進位 SHA-256、UTC RFC 3339 時間（`Z` 結尾）、正整數文件／answer-unit 版本、非負 corpus epoch、非空且最多 500 字元的 query、最多 6 筆 evidence。使用 JSON Schema validator 時必須開啟 `format` 驗證；只讀 annotation 不能驗證日期或 UUID。

以下仍須由 planned runtime 驗證，不能聲稱 schema 已證明：

- `expiresAt > issuedAt` 且有效期最多 30 秒；`effectiveTo` 非 null 時必須晚於 `effectiveFrom`。
- **所有 `evidence[*].answerUnits[*].text` 合計最多 4,000 Unicode code points。** Schema 的個別 `maxLength` 不能限制跨陣列總和；validator 有另一個明確的合計檢查。
- query 依 04 先驗原始字串最多 500 Unicode code points 且含非空白，通過 strict 驗證後才 trim。JavaScript 實作不可誤用 UTF-16 `.length` 取代 code-point 計數；validator 包含非 BMP 字元的 500／501 邊界案例。
- Scope、release membership、revocation、locale、profile、source／answer-unit hash 與權限來自可信後端；格式正確的 UUID 或 hash 不代表資料真實或已授權。
- `promptKey` 必須存在於目前 route／locale 的核准模板 allowlist；非空字串本身不代表可播放。
- 來源是否適用，依文件的 `policy_time_basis` 與私有可信 context 決定。**不能一律要求 issuedAt 落在來源有效期內**：已確認的未來上車時間可能適用未來政策。Payload 不暴露該 context；runtime 必須按 02／03 的規則判斷並限制實際 applicability window。
- Evidence text 不等於已驗證語音或播放完成；這些範例沒有音訊、permit 或乘客確認。即使 grounded，也不允許直接繞過 04 的受控播出路徑。

本目錄 validator 實際執行時間關係、總文字長度及合成 fixture hash/reference 檢查；它不會宣稱已執行上述 DB、授權、檢索或語音 runtime 檢查。

### 3.1 合成雜湊的可重現編碼

Fixture 的 `canonicalEncoding` 明訂 `synthetic-canonical-json-v1`：object keys 遞迴依字典序排列（本 fixture 的 keys 為 ASCII）；JSON 不加縮排或空白，使用 `,`／`:` 分隔；Unicode code points 不正規化、不轉成 ASCII escapes；UTF-8 無 BOM，不在 canonical JSON bytes 尾端補換行。允許 object、array、string、integer、boolean、null，不允許浮點數。字串內原有 LF 保留。

- `sourceHash`：對 `sourceText` 的原始 UTF-8 bytes 計 SHA-256，包含該合成原件明載的尾端 LF。
- Evidence `contentHash`：對 `chunkEnvelope` 計算，包含 original／retrieval text、heading、source locator、rule group，與 02 的內容範圍一致；不是只 hash 正文。
- Answer-unit `contentHash`：對對應 `answerUnitEnvelope` 計算，包含 stable answer-unit ID／版本、document ID／版本、rule group、locale、approved text、facts、required conditions、source chunk IDs；不是 text-only hash。

Pet v1／v2 使用同一個 stable answerUnitId、不同正整數版本。此編碼與 hash fixture 可作未來跨 Node／Python 一致性測試的向量；本次沒有把 canonical encoder 接入正式程式。核准音訊及完整 review snapshot 尚不存在，不以這些 hash 冒充音訊或發布證據。

## 4. 重跑驗證

需要 Python 3 與 `jsonschema`，不需產品 server。若環境尚無套件，請安裝至自己的隔離開發環境；它不是本次新增的產品依賴。

從 repo root 執行：

```bash
python docs/02-architecture/voice-passenger-rag-development-spec-20261201/examples/validate_examples.py
```

程式會載入兩份 draft-2020-12 schema、啟用 format checker、驗證 5 個 JSON payload 範例與允許的狀態組合、拒絕刻意加入的錯誤、驗證 12 個案例的 proposal／來源引用，再輸出精確計數。日期 checker 明確使用標準庫驗證 UTC 日期，避免缺少 optional RFC 3339 套件時靜默跳過日期驗證。任何檢查失敗都以非零 exit code 結束。

## 5. 合成案例的正確用法

`trustedContextFixture` 是未來測試 harness 對受授權後端狀態的模擬，**不是模型 tool args**。固定時鐘為 `2026-12-01T08:00:00Z`。內容刻意使用 SYNTH 商品、租戶、區域與假 ID；沒有真實乘客資料、外部模型憑證、embedding 向量或營運數據。

正常 partition A 同時收錄目前版本及下一日生效的版本，用以驗證 effective-time 篩選。Partition B 的唯一標記只供隔離斷言。Conflict partition 則故意放入同政策時間重疊的版本，是 fault injection：正式發布前檢查應先擋下它；此 fixture 另測既有壞快照被讀到時能否拒答。

第 11 案例的 `languageRequestFixture` 是 resolver 前的語言切換請求；既有合法 context 仍為 zh-TW。沒有核准的 nan-TW partition／內容時應要求選擇可用語言，不把此請求假裝成已驗證的 nan-TW KnowledgeScope。

第 12 案例描述「先檢索、後撤回、再申請播出」的 planned 競態測試。`evidenceCorpusEpoch` 指 server-side evidence record，不是新增 request body 欄位。案例預期 stale error family 與禁止新 permit／新播出，不自創正式 error code。離線 validator 只核對此規格結構與引用，不執行 DB transaction、模擬語音播放或宣稱延遲達標。

這 12 個公開案例是 **synthetic holdout 格式範本與固定 smoke cases**。因設計者已知預期答案，不能將其當作獨立盲測集，也不能用它調完門檻後聲稱正式 holdout 通過。正式標註集、盲測隔離、品質與容量門檻依 [05](../05-evaluation-and-operations.md) 執行。
