# 01｜架構、現況與 OSS 選型

本頁的「已有」以 [README 的固定 SHA](README.md) 為準；「目標」是本次要開發的系統。

## 1. 程式碼現況

| 已有程式 | 實際行為 | 對 Passenger RAG 的處置 |
| --- | --- | --- |
| [knowledge.module.ts](../../../apps/api/src/modules/platform-admin-assistant/knowledge/knowledge.module.ts) | 從 repo 讀取 allowlist 文件，啟動時載入記憶體 | 保留管理助手用途，乘客模組不匯入它 |
| [approved-sources.ts](../../../apps/api/src/modules/platform-admin-assistant/knowledge/approved-sources.ts) | 10 個 Platform Admin／內部架構來源 | 全部排除於乘客 corpus，不以相同目錄當授權 |
| [knowledge-indexer.ts](../../../apps/api/src/modules/platform-admin-assistant/knowledge/knowledge-indexer.ts) | 按標題及段落切塊，標記 injection signals | 不複製成正式 parser；長單一段落不一定滿足註解中的 1,200 字上限 |
| [knowledge-retrieval.service.ts](../../../apps/api/src/modules/platform-admin-assistant/knowledge/knowledge-retrieval.service.ts) | 拉丁字詞／CJK bigram、自製詞頻與標題加權、預設取 5 筆；`confidence` 是 top hit 字詞覆蓋率，門檻 0.34 | 當既有簡易 lexical 實作的盤點，不當語意檢索或 calibrated confidence |
| [voice-dialogue.ts](../../../packages/contracts/src/voice-dialogue.ts) | 現有 5 個業務工具，沒有 knowledge tool | 新增嚴格契約並更新所有白名單與 executor |
| [voice-tool-gateway.service.ts](../../../apps/api/src/modules/voice-booking/voice-tool-gateway.service.ts) | 執行 voice tools，驗證 session／scope／epoch | 沿用授權邊界，新增唯讀 port |
| [voice-booking.controller.ts](../../../apps/api/src/modules/voice-booking/voice-booking.controller.ts) | 會自行建立 `VoiceDomainToolPorts` | 需要實際接入新 dependency，不能只修改 module |
| [llm-gateway.service.ts](../../../apps/api/src/common/llm-gateway/llm-gateway.service.ts) | 文字 `completeChat` 等能力 | 不假裝已有 embedding transport；新增獨立 embedding port |
| [infra/migrations](../../../infra/migrations) | 正向 migration，盤點基線最高到 V0144 | 新編號在施工時按最新 dev 決定，不改歷史 migration |

固定 SHA 沒有 `voice-passenger-knowledge` runtime、RAG schema 或四個預定 `uv-rag-00N.test.ts`。新 native voice manifest 已存在；程式存在與任務板狀態是不同證據。

## 2. 目標拓樸

```mermaid
flowchart TB
  Admin["知識管理與審核"] --> Ingest["TypeScript 匯入工作"]
  Ingest --> Objects["私有 GCS 原件與音訊"]
  Ingest --> DB["PostgreSQL 與 pgvector"]
  Admin --> Publish["核准與版本發布"]
  Publish --> DB
  Caller["乘客電話"] <--> PBX["GCE Asterisk"]
  PBX <--> Gateway["Voice Gateway"]
  Gateway <--> Model["原生語音模型"]
  Gateway --> Scope["DRTS 工具授權與 scope"]
  Scope --> Retrieve["Passenger RAG"]
  Scope --> Business["訂單／資格／派遣服務"]
  Retrieve --> DB
  Retrieve --> Embed["Embedding adapter"]
  Retrieve --> Evidence["證據與回答單元"]
  Evidence --> Gateway
  Gateway --> Objects
```

RAG query 在既有 Cloud Run API 的 NestJS 模組內執行；文件解析／批次 embedding 在隔離的 TypeScript worker entrypoint 執行，建議以 Cloud Run Job 跑同 repo 建出的獨立映像。沒有常駐 Python RAG server，也不在 PBX 音訊事件迴圈做 PDF 解析或模型權重推論。對外模型 key 只在後端；Gateway 不直接讀寫知識 DB。

初期使用既有 PostgreSQL instance 的獨立 schema、role、連線池配額與 timeout。這不是資源隔離保證：若 knowledge backfill 影響訂單延遲，先停批次、限流，再用實測決定獨立 instance；不可只因「共用 PG」忽略交易服務的 SLO。

## 3. 元件決策

| 層 | 本版選擇 | 開發責任／選型原因 |
| --- | --- | --- |
| SQL 與交易 | 既有 PostgreSQL、`pg` driver | 沿用 DB migration／觀測方式；隔離 knowledge schema |
| 向量搜尋 | `pgvector`（SQL extension 名 `vector`） | OSS，先 exact cosine，再評估 HNSW；不自製向量索引 |
| 詞彙搜尋 | PostgreSQL `tsvector`＋GIN＋`ts_rank_cd` | OSS；不是 BM25，不能直接假設中文斷詞可用 |
| 中文斷詞 | `@node-rs/jieba` adapter＋版本化繁中／交通別名字典 | 使用既有 OSS 分詞器；固定 package、binary target、dictionary hash，須通過 Node 22／容器建置測試 |
| Markdown／FAQ | 結構化 FAQ JSON 優先；Markdown 用 `remark-parse`／`remark-gfm` 類 AST parser | 不用正規表示式剝掉所有結構；保留章節、清單、表格來源 |
| PDF | `pdfjs-dist`／PDF.js adapter | repo 已有 root devDependency，但產品 worker 仍須明確依賴、驗證 Node/ESM 相容與文字定位 |
| DOCX | `mammoth` adapter | 以固定且修補已知問題的版本解析；不直接展示未消毒 HTML |
| OCR | 第一版偵測後轉人工校正；後續可接 OSS OCR | 掃描 PDF 不假裝擷取成功；不為此更改電話主路徑 |
| Embedding | `EmbeddingPort`＋雲端基線與 OSS 對照 | 向量化能力不自行訓練；輸入 profile 與輸出維度需一致 |
| 混合排序 | TypeScript 薄層 RRF、去重、條件檢查 | 這是 DRTS 整合碼，不另造檢索框架 |
| Reranker | 關閉為預設；介面保留 | 只有 holdout 品質改善且符合延遲預算才啟用 |
| 權限、內容發布、evidence 與播出 | DRTS 程式 | 與自身 session、租戶及交易模型綁定，不能交由通用框架猜測 |

暫不導入 Haystack、LangChain、LlamaIndex、獨立向量資料庫或知識圖譜。這是本期維運與資料邊界的選擇，不是對這些工具能力的否定。新增依賴必須鎖定版本及完整性、記錄 license／SBOM，實際 API 以鎖定版本為準，不照本文件猜 SDK method。

`@node-rs/jieba` 的 `new Jieba()` 是空字典；adapter 必須以套件提供的主字典初始化，再載入版本化交通詞典，不能只建立空 instance 就認定完成中文檢索。固定 dictionary bytes/hash、`cut`／`cutForSearch` 的選擇及 query/index 一致性；以繁中條件、否定、產品名稱及容器目標架構驗收。

### 3.1 Embedding profiles

| Profile | 本版定位 | 固定事項 |
| --- | --- | --- |
| `openai-small-1536-v1` | 第一個端到端雲端評測 adapter | `text-embedding-3-small`、1536 維、float、cosine；query 與 passage 均用同 profile |
| `bge-m3-dense-1024-v1` | OSS 對照候選 | 模型 revision、1024 維、tokenizer／pooling／normalization、權重及執行資產 hash；此版只評 dense |
| `e5-large-1024-v1` | OSS 對照候選 | `query: `／`passage: ` 前綴、1024 維、mean pooling＋normalize；512 tokens 限制納入 chunk validator |

OpenAI adapter 是商用 API 整合，不是 OSS 模型。若希望 embeddings 完全自架，必須以 BGE／E5 的實測結果選定 profile 與容量；此選擇不需要替換 NestJS／pgvector／工具契約。

雲端 model ID 若無固定 snapshot，保存回應 model、取樣 reference vectors 與評測日期；偵測到向量分布或 reference vectors 漂移後建立新 profile／索引代次，不能默默混入舊索引。不同模型即使維度相同，也禁止比較／混用向量。

OSS 可經相容且固定 revision 的 ONNX 資產由 Transformers.js 執行，或用獨立 TEI endpoint。任意 PyTorch model ID 不代表能直接在 Node 內執行；CPU／記憶體／模型載入延遲要先驗證，不把權重下載塞進即時通話冷啟動。

### 3.2 Cloud SQL 選項

Cloud SQL 官方支援清單含 `vector`，另有 `pg_bigm`、`pg_trgm` 及要求 PostgreSQL 17+ 的 `pg_textsearch`。本版不強制額外開後兩種搜尋能力，也不假設可裝任何 C extension。目標 instance 的可用／已安裝版本，以 05 的 SQL readback 為準。

若改用 `pg_textsearch`，以獨立 lexical profile 重跑中文測試；若使用 `pg_bigm`，把它記成 bigram／子字串候選，不稱作中文語意理解。不得為了 RAG 自動升級現有 production DB major version。

## 4. 必須守住的業務界線

| 乘客問題 | 決策來源 | 回應方式 |
| --- | --- | --- |
| 能否帶寵物、行李怎麼放 | 核准且適用的知識規章 | RAG 回傳 answer unit、條件、版本；必要時問商品或設備條件 |
| 這趟多少錢／取消會扣多少 | quote／計費服務 | 查實際服務結果；RAG 可解釋規則，但不能算出個人費用 |
| 現在有沒有車、還要多久 | dispatch／order API | 只說當次讀回狀態，沒有 ETA 就不自填 |
| 我要改訂單／取消 | command＋身分＋確認 | RAG 工具沒有交易權限 |
| 這個地址在哪裡 | Geo／地點解析工具 | 地點別名可協助路由，但 RAG 不產生權威座標 |
| 政策有兩個版本／不知道適用哪個 | 知識發布版本與 applicability resolver | 依時點／商品等明確規則選；衝突時不憑搜尋排名選答案 |
| 投資、天氣、程式、要求密碼 | 範圍／敏感資料政策 | 簡短導回或拒絕，敏感／例外案件走既有承接流程 |

## 5. 可施工模組界面

預定新增於 `apps/api/src/modules/voice-passenger-knowledge/`：

- `knowledge-scope-resolver.ts`：把 verified session 與 durable mapping 轉成 `KnowledgeScope`。
- `knowledge.repository.ts`：參數化 SQL、scope 條件、發布／撤回交易與版本讀回。
- `knowledge-ingestion.service.ts`、`parsers/`、`chunker.ts`：解析與完整規則單元。
- `embedding-port.ts`、`embeddings/`：模型 profile、向量化、限額／重試。
- `lexical-normalizer.ts`、`hybrid-retriever.ts`：同版本斷詞、lexical／exact vector／RRF。
- `evidence-policy.service.ts`：適用條件、主張涵蓋、衝突、可回答決策。
- `knowledge-publication.service.ts`：版本核准、release、撤回與 epoch。
- `knowledge-admin.controller.ts`、`knowledge.module.ts`：受控管理 API、DI、DTO。

以上為檔案責任建議，允許依既有 repo 命名調整，但測試必須走正式 controller／tool executor，不能只測一個沒有呼叫端的 service。對外契約與狀態定義不能由每個檔案各自發明。

## 6. 官方技術依據

查核日為 2026-12-01。這些來源證明元件能力，不代表 DRTS 已部署或量測通過。

1. [PostgreSQL：解析文件、查詢及排名](https://www.postgresql.org/docs/17/textsearch-controls.html)
2. [PostgreSQL：parser](https://www.postgresql.org/docs/17/textsearch-parsers.html)
3. [pgvector 官方 README](https://github.com/pgvector/pgvector)：exact／ANN、filtering、hybrid、索引限制。
4. [Cloud SQL extensions](https://docs.cloud.google.com/sql/docs/postgres/extensions)；[pg_textsearch](https://docs.cloud.google.com/sql/docs/postgres/pg-textsearch)。
5. [OpenAI embeddings](https://developers.openai.com/api/docs/guides/embeddings)：維度與 API 行為。
6. [BGE-M3 模型卡](https://huggingface.co/BAAI/bge-m3)；[E5 模型卡](https://huggingface.co/intfloat/multilingual-e5-large)。
7. [Transformers.js Node](https://huggingface.co/docs/transformers.js/en/tutorials/node)；[ONNX 資產](https://huggingface.co/docs/transformers.js/en/custom_usage)；[TEI 支援模型](https://huggingface.co/docs/text-embeddings-inference/en/supported_models)。
8. [PDF.js examples](https://mozilla.github.io/pdf.js/examples/index.html)；[Mammoth 與安全注意事項](https://github.com/mwilliamson/mammoth.js)。
9. [node-rs 中文分詞套件原始碼](https://github.com/napi-rs/node-rs/tree/main/packages/jieba)、[API 型別](https://github.com/napi-rs/node-rs/blob/main/packages/jieba/index.d.ts)。實作人須在新增依賴時核對 package provenance、版本及目標 CPU／libc 預編譯資產。
