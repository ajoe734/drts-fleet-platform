# DRTS Passenger RAG 完整開發規格

- 文件代號：UV-RAG-SPEC-20261201；版本：1.0。
- 日期：2026-12-01（Asia/Taipei）。
- 程式盤點基線：`dev @ 75b908d7cb138d1c428877c3e2abe161fa3a4538`。
- 文件狀態：開發設計與驗收規格；實作、canonical task board 狀態及外部實測須各自查證。
- 本次交付範圍：將使用者接受的「PostgreSQL + pgvector + hybrid retrieval + DRTS 權限／政策治理」細化為可實作的文件。沒有在本變更執行資料庫 migration、雲端建置、模型付費呼叫或電話測試。

## 1. 給 Codex／實作人員的讀取順序

| 文件 | 用途 |
| --- | --- |
| [01-architecture-and-oss.md](01-architecture-and-oss.md) | 已有程式、目標架構、OSS 與自製部分、技術決策及依據 |
| [02-data-and-ingestion.md](02-data-and-ingestion.md) | 資料模型、文件解析、知識審核、版本發布／撤回、索引與工作佇列 |
| [03-retrieval-and-answer-policy.md](03-retrieval-and-answer-policy.md) | 中文檢索、向量、RRF、證據判斷、快取與失敗行為 |
| [04-api-and-native-voice.md](04-api-and-native-voice.md) | 管理 API、語音工具契約、可信 scope、原生音訊整合與播出控制 |
| [05-evaluation-and-operations.md](05-evaluation-and-operations.md) | 測試集、量測定義、驗收門檻、GCP 部署、監控與回退 |
| [06-work-packages-and-handoff.md](06-work-packages-and-handoff.md) | 對應既有任務、缺少的可寫範圍、實作順序、交付檢查與待確認資料 |
| [examples/README.md](examples/README.md) | 可解析的 JSON 範例；全部為合成資料，不能當正式政策或實測結果 |

先閱讀專案 [AGENTS.md](../../../AGENTS.md) 與 [branch strategy](../../ops/branch-strategy.md)。所有標示「新增」「預定」的模組、API、測試與設定，是要實作的契約，不是宣稱已存在。

## 2. 決定要做的系統

1. 建立獨立的 `voice-passenger-knowledge` NestJS 模組，提供唯讀 `search_service_knowledge` 工具。
2. PostgreSQL 保存核准知識、版本、適用範圍、審核紀錄與檢索稽核；pgvector 保存向量。
3. 中文先經固定版本的分詞／別名處理，再用 PostgreSQL FTS；向量與詞彙結果以 RRF 合併。第一版先有 exact vector baseline，ANN 與 reranker 依實測開啟。
4. Embedding 以可替換介面接入；第一個雲端評測 profile 使用 `text-embedding-3-small` 的 1536 維輸出。BGE-M3／multilingual-e5-large 為 1024 維 OSS 對照，獨立建索引及量測，不把候選模型說成已部署。
5. Native audio 維持主要對話路徑；文字 query、tool JSON、evidence 與可選逐字稿是控制／檢索資料，沒有把每輪通話改回 ASR → 文字 LLM → TTS。
6. 政策、服務說明由 RAG 提供；價格計算、資格判定、地址解析、個人訂單、派遣與 ETA 仍由 DRTS 權威服務提供。
7. 缺資料、適用條件不足、來源衝突、逾時或無法安全播出時，有明確的澄清／無法確認／客服承接路徑。

向量檢索是本版目標實作的一部分；**啟用到乘客流量**仍以相同語料、相同問句的 lexical／vector／hybrid 對照及安全驗收決定。不能把「評測後才啟用」解讀為不用做向量 adapter，也不能把安裝 extension 當成品質驗收完成。

## 3. 與既有任務及架構的關係

目前 repo 已有 [17 項 native voice 任務 manifest](../../../tools/task-dispatch/manifests/voice-native-sip-gcp-20261130.json) 及 [執行說明](../../03-runbooks/voice-native-sip-gcp-execution-tasks-20261130.md)，其中含 `UV-RAG-001`～`UV-RAG-004`。本文件細化這四項與相關 voice／GCS 工程，不另行初始化任務板，也不宣稱這些任務在 canonical runtime 的當前執行狀態。

原 manifest 的 RAG-001 是詞彙 baseline，RAG-004 負責向量評估；本版增加完整 hybrid target、模型 profile、發布治理與管理介面。實作前由 supervisor 依 [06 的對照表](06-work-packages-and-handoff.md) 處理依賴與 `write_scopes`。已註冊規格不可直接覆寫 hash，完成的舊任務不可重開冒充新增交付。

既有架構繼續作為電話與部署邊界：

- [Native voice／SIP／GCP 架構](../voice-native-sip-gcp-architecture-20261130.md)
- [原 RAG 治理方向](../voice-rag-and-dialogue-governance-20261130.md)
- [SIP 與 GCP 建置 runbook](../../03-runbooks/voice-sip-trunk-gcp-provisioning-runbook-20261130.md)
- [原整體實作計畫](../../03-runbooks/voice-native-sip-gcp-implementation-plan-20261130.md)

舊 dispatcher 會核對上述來源文件的固定 Git blob。本變更以新目錄提供增補規格，保留原文件、manifest、dispatcher 與 execution runbook 的位元內容，避免破壞原波次重跑／驗證。

## 4. 本版必須修正的解讀

| 容易誤解的說法 | 本版規格 |
| --- | --- |
| PostgreSQL FTS 裝好就能理解中文 | 明確做中文分詞、別名及中文 holdout；FTS 不是語意模型 |
| `confidence = 0.8` 代表八成正確 | 相似度、字詞覆蓋率、RRF 只供排序；可回答需另有 evidence、coverage、適用條件與驗收 |
| 有 RAG 就不會亂講 | 後端限制工具／資料範圍、綁定來源版本、控制播出；仍需測 unsupported claims |
| Transcript 檢查等於音訊檢查 | Provider 自報文字不能證明實際語音；受控播出機制見 04 |
| 把 `tenantId` 放進 tool arguments 即完成隔離 | Scope 從驗證後的 session、line binding、resource mapping 與政策解析，模型只能提出 query |
| 原任務固定 32 張 | 舊 UV-EXEC manifest 有 29 張，32 是 FR 數；新 native wave 是 17 張。不能據此推導 runtime 已註冊或完成 |
| 在 Cloud Run 開 SIP port 就能接 trunk | 本專案公開 HTTPS Cloud Run service 繼續承載 API；Carrier SIP/RTP 由專用 GCE/Asterisk 處理 |

## 5. 第一版完成條件

- 能以受控管理流程匯入、預覽、審核、發布及撤回知識，並回讀確定版本。
- 能在可信 scope 內執行 lexical、vector、hybrid 三種模式；每個結果有版本、hash 與適用條件。
- 同一文件的例外、否定及條件不因切段遺失；未知服務條件先澄清。
- 語音工具完成端到端接線；權限、角色、session、epoch 與 source revision 都實際生效。
- 跨租戶／跨專線／撤回資料／過期政策／敏感輸入／未授權交易的負向案例有證據。
- 部署與回退不會復活被撤回政策，不把模型或 DB 故障解讀為「政策允許」。
- 交付同一 SHA 的測試、實際測量、source bundle、profile 與環境資訊；fixture、hosted DB、模型 API、PSTN 各自標示。

量測門檻與樣本量見 05。文件完成不等於上述功能完成，沒有實測的欄位保持 `not_run`。
