# 03｜檢索、證據與回答決策

這是目標演算法與錯誤行為，不是現有 `knowledge-retrieval.service.ts` 的能力。對外狀態及欄位以 [04](04-api-and-native-voice.md) 為準。

## 1. 可信輸入

模型工具 arguments 只有 `{ "query": "可以帶放在提籠裡的貓嗎？" }`。Session、turn、媒體 generation、line、tenant、商品、服務區、時間與語言均由已驗證的控制 envelope／後端狀態取得。

`KnowledgeScope` 至少包含：partitionId、bindingKind、tenantKey、brandId、operatingUnitId、lineBindingId、resourceScopeId、mappingVersion、knowledgeLocale、productCode／serviceAreaId（可為尚未確定）、serverNow、verifiedPickupTime（可尚未確定）、sessionId、turnId、mediaGeneration。每份 version 按自己的 policy_time_basis 選時點；Unknown 不等於 wildcard，不得讓模型改 scope。

同一來電的 product／地點／時間改變時，重算 applicability 與 scopeHash，取消尚未播出的舊 answer。模型提出的槽位必須先經既有業務解析／確認流程，才可變成可信 scope。

## 2. 固定處理順序

1. **驗證 envelope 與 capability**：失效／重播／錯 session／錯 epoch 先拒絕，尚不呼叫 embedding。
2. **資料及用途分類**：交易、即時車況、個人訂單改走既有業務工具；範圍外問題回 out_of_scope；含不必要敏感資訊先去識別或澄清。
3. **取得一致快照**：從 primary DB 讀 partition head、release、corpus epoch、profile、revocation set；禁止以可能延遲的 replica 決定撤回是否有效。
4. **查詢正規化**：原文不改；建立 redacted policy query、alias 與固定版本的中文 tokens。少於有效資訊或必要條件未知時可先回澄清。
5. **兩支候選搜尋**：相同 scope／release／time／visibility 條件分別用在 lexical 與 vector SQL，先限定合格集合再提供外部結果。
6. **RRF 合併與去重**：候選按 chunk ID 合併，再依 rule group／版本處理重複；最多取 6 個 evidence units。
7. **Answer-unit eligibility**：找到相關、完整且適用的核准 answer unit，檢查所有必要條件、否定、例外及衝突；不是只看 top-1 分數。
8. **再次確認版本**：在同 partition head 鎖／CAS 交易中重讀 epoch／revocation；若改變，在同 deadline 內最多重算一次，否則回 unavailable。
9. **產生短效 evidence handle**：在上述同一交易內持久化 session／turn／scopeHash／release／epoch／answer-unit hashes 與稽核，再 commit；不得在重驗後放鎖再另行核發。Handle 不是建單授權。
10. **播出前再授權**：Gateway 使用 04 的受控路徑驗證 evidence；延遲工具結果、插話或版本改變不得沿用。

語意分類可能出錯，所以分類結果不是權限來源。即使分類器誤判，一樣不能取得錯 scope 資料或發出交易命令。

## 3. Lexical 搜尋

### 3.1 中文表示

同一個 `lexical_profile` 固定 normalization、segmenter package/binary、詞典 hash、aliases、停用詞規則與 SQL text config。文件與 query 必須使用同一版本；切換字典時建立新索引／release，不只更新 query 端。

以分詞後空格分隔的文字建立 `to_tsvector('simple', lexical_text)`，GIN 加速查詢；標題、核准 FAQ 問句及 alias 可各自權重。`ts_rank_cd` 只是排名，沒有 BM25 的全域 IDF，也不是正確機率。[PostgreSQL 官方說明](https://www.postgresql.org/docs/17/textsearch-controls.html)

查詢採受限 token 的 OR 召回、標題／alias 精確命中加權，不把整句語助詞全部 AND。最多 32 個 tokens、每個最多 64 Unicode code points；SQL 全部參數化。由 server 以 `plainto_tsquery` 等安全函式建立單詞 query，再組成受限查詢；不直接把原始 query 拼成 SQL 或 `to_tsquery` 表達式。

否定、例外、數量、單位不得列為一般停用詞。停用詞及 alias 改動需有正負配對案例，例如「可以攜帶」／「不可以攜帶」、「免費取消」／「逾時取消不是免費」。

### 3.2 Alias 不得改變業務事實

alias 可將「毛小孩」對應寵物政策，不能自行把貓等同服務犬或把機場第一航廈換成第二航廈。精確代碼、站名與服務商品可另有 exact lookup，但只有受核准的 mapping 可適用。

## 4. Vector 搜尋

### 4.1 Exact 為第一個量測基線

使用 profile 指定的 query embedding；檢查維度、模型／tokenizer／normalization、有限值、非零 norm。模型失敗不回傳零向量。

以下是參數化查詢形狀，用來表明隔離與執行順序；施工時依 02 的 migration／FK 補齊實際名稱。`$1..$10` 全由 server 的可信 context 建立：`$4` 為 serverNow，`$10` 為 verifiedPickupTime 或 null，`$8` 為 validated vector。

```sql
WITH eligible AS MATERIALIZED (
  SELECT c.id, c.rule_group_id, c.version_id, e.embedding
  FROM passenger_knowledge.chunk c
  JOIN passenger_knowledge.document_version v ON v.id = c.version_id
  JOIN passenger_knowledge.document d ON d.id = v.document_id
  JOIN passenger_knowledge.release_member m ON m.version_id = v.id
  JOIN passenger_knowledge.version_scope s ON s.version_id = v.id
  JOIN passenger_knowledge.embedding_1536 e ON e.chunk_id = c.id
  CROSS JOIN LATERAL (
    SELECT CASE v.policy_time_basis
      WHEN 'now' THEN $4::timestamptz
      WHEN 'pickup_time' THEN $10::timestamptz
    END AS policy_at
  ) timing
  WHERE m.release_id = $1
    AND s.partition_id = $2
    AND d.tenant_key = $3
    AND v.approval_state = 'approved'
    AND timing.policy_at IS NOT NULL
    AND v.effective_from <= timing.policy_at
    AND (v.effective_to IS NULL OR timing.policy_at < v.effective_to)
    AND (s.all_products OR s.product_code = $5)
    AND (s.all_service_areas OR s.service_area_id = $6)
    AND e.profile_id = $7
    AND e.source_content_sha256 = c.content_sha256
    AND NOT EXISTS (
      SELECT 1 FROM passenger_knowledge.revocation r
      WHERE r.partition_id = s.partition_id AND r.version_id = v.id
    )
)
SELECT id, rule_group_id, version_id, embedding <=> $8::vector(1536) AS distance
FROM eligible
ORDER BY distance, id
LIMIT $9;
```

查詢前另驗 partition 的 tenant／line／locale／mapping version、active release、policy time basis；answer-unit 撤回及條件檢查在 decision 階段再做。Pickup time 缺少時，依該時間生效的政策不進 evidence；必要資訊由已核准 policy metadata 決定澄清，不能偷偷改用 now。Release membership 須避免同版本重複命中 scope row，實作以唯一 scope 或 `DISTINCT` 保證候選不重複。

Lexical SQL 只共用 tenant／scope／release／時效／撤回等授權集合；**不 JOIN embedding 表，也不要求 embedding profile 或完成向量化**。它改 JOIN `chunk_lexical`，要求 release 固定的 lexical_profile_id、吻合 source_content_sha256，再用 `lexical_vector @@ query` 與 lexical rank。這樣 lexical-only baseline／經驗收降級不依賴 embedding 可用。不是跨租戶取 top-k 後才在 JavaScript 過濾。

Exact 指在指定向量空間與合格集合內取最近鄰，沒有「答案一定正確」的含義。第一版以無 ANN index／經 EXPLAIN 確認的 exact plan 建基線，不能只看 SQL 有 WHERE 就宣稱物理上先過濾。

### 4.2 ANN 啟用規則

只有 exact 的 p95／CPU 不符合容量預算且 HNSW 通過 filtered recall 測試才啟用。pgvector ANN 可能先掃索引再套條件；iterative scan 會延長搜尋但受上限限制。`strict_order` 只限制輸出排序，不等於 exact recall。[pgvector 官方 filtering／iterative scans](https://github.com/pgvector/pgvector#filtering)

必須逐一量測 tenant 大小、scope 選擇率、已撤回比例、language 及 k 值；不可以在找不到足夠候選時移除 scope 過濾。候選不足可在 deadline 內回 exact，或保守回 no_answer。

`vector(1536)`／`vector(1024)` 適合本版 profile。後續更高維模型需核對儲存與 ANN index 的不同限制、成本與召回，不把可儲存誤當可建立相同索引。

## 5. Hybrid 與 rerank

起始值為工程預設、尚未驗收：lexical 候選 40、vector 候選 40、RRF 常數 60、最終最多 6 個 evidence units。相同排名按穩定 chunk ID 打破平手，確保可重跑。

`rrf(chunk) = 1/(60 + lexicalRank) + 1/(60 + vectorRank)`；未出現於某支的項為 0。兩支 rank 從 1 起算。不能直接把 `ts_rank_cd` 與 cosine 相加，也不能把 RRF 值轉成百分比信心。

Reranker 若啟用，最多重排合併後的 20 個候選，使用固定模型／版本；只看到已完成 scope filter 的內容。它可以改排序，不能推翻適用範圍、有效期或撤回狀態。超時可退回經評測的 RRF 模式；若該 profile 需要 reranker 才達品質門檻，則回 unavailable 而不是偷偷降級。

### 5.1 三種模式都要交付

| 模式 | 目的 | 可作正式 fallback 的條件 |
| --- | --- | --- |
| lexical | 無 embedding 的 baseline／對照 | 有獨立驗收、來源完整且政策證據足夠 |
| vector_exact | 語意召回與 ANN oracle | 通過相同 scope／安全測試；不是搜尋不到就關閉邊界 |
| hybrid | 目標正常模式 | 相同 holdout 有收益，且延遲／成本可接受 |

Feature flag 切換必須選固定 retrieval profile。禁止 request 讓模型選擇「忽略過期政策」或「降到另一家租戶」等搜尋方式。

## 6. 何時能回答

`grounded` 必須同時滿足：

1. Query 屬於本服務允許的政策／服務知識。
2. 有相關的、核准且未撤回 answer unit 及同版本來源。
3. 必要 applicability 條件已由可信 context 取得，或 answer unit 明確適用於未知該條件的通用情形。
4. 回覆的每個事實都有來源，含否定、例外、單位與生效時間；不能混合不同版本湊出規則。
5. 同 policy key／scope／time 沒有未解衝突；相似度較高不代表權威較高。
6. Evidence 可在回傳及播出時回讀、未過期，且有可用的受控輸出策略。

檢索分數只做候選排序／診斷，不單獨決定上述條件。若需 entailment／answerability model，輸出只作輔助提議，固定版本並用獨立人工標註的測試集量測；不能以模型自評建立自己的 ground truth。

### 決策表

| 情況 | status | reasonCode／動作 |
| --- | --- | --- |
| 核准資料支持當前問題與條件 | grounded | 返回 bounded evidence 與 answer-unit refs |
| 商品／區域／行程時間不足 | no_answer | NEEDS_CLARIFICATION；回一個必要問題 |
| 無來源或證據不足 | no_answer | NO_GROUNDED_ANSWER；說無法確認，可承接人工 |
| 已發布來源有矛盾且無明確 supersedes | conflict | KNOWLEDGE_CONFLICT；不要自選版本 |
| 個人訂單／費用計算／即時車況 | out_of_scope | USE_OPERATIONAL_TOOL；走原業務工具與權限 |
| 無關主題／內部資料／敏感索取 | out_of_scope | SERVICE_SCOPE_ONLY／SENSITIVE_REQUEST；固定導回／拒絕 |
| DB、scope mapping、epoch 或必要 provider 故障 | HTTP／tool execution error | 不偽裝成「沒有該政策」；以受控服務暫不可用回應 |

## 7. Evidence、快取與競態

Evidence handle 保存：contractVersion、decisionId、opaque evidenceSetId、session／turn／mediaGeneration、scopeHash、releaseId、corpusEpoch、source version/hash、answer-unit hash、issuedAt、expiresAt。預設有效期 30 秒。以 now 生效的政策不跨下一個 wall-clock 生效／到期界線；以 pickup_time 生效的政策固定已確認時間及其 revision，時間被更正立即失效，不能把未來 pickup 的時間界線當成可長期使用的 token。

權限與版本檢查每次執行，不能因 cache hit 跳過。Cache key 至少含 partition、mapping version、scope hash、release／epoch、language、product／area、policy-time applicability window、lexical/embedding/retrieval profile 及 redacted query HMAC。

避免把實際 timestamp 粗略取成一天後放行跨日界政策：cache entry 記錄最早有效期變更時間，TTL 必須在該邊界前到期；若沒有可靠 applicability window，使用精確時點不共用結果。Query embedding 可以另行短期快取，但仍以 tenant partition、profile、redaction／normalization version 及 HMAC 隔離。

- In-process cache 初始最多 1,000 entries／60 秒；這是記憶體上限與效能預設，不是授權期限。
- 初期不另加 Redis；多 instance 由 DB epoch 保證正確性，outbox 是快速失效通知。
- 撤回／mapping 變更／插話／轉人工／call 結束皆使相關播出授權無效。
- 查詢 A 尚未回來時乘客改商品形成 B：A 的結果只能進 audit，不得餵回現行回應或恢復舊確認。
- 來源撤回後 rollback 不能使用舊 cached evidence；現行 revocation set 優先於舊 release。

## 8. 延遲與限流

即時 knowledge search 初始 hard deadline 2,500 ms，由 ingress 算到 evidence 結果；provider／SQL 子步驟共享同一 AbortSignal 及剩餘時間，不各自重設完整 deadline。具體 p95 目標在 05；跨 region RTT 要獨立記錄。

AbortSignal 只是應用的取消訊號；`pg` 查詢仍須設定剩餘 `statement_timeout`／`lock_timeout`，必要時走可驗證的 driver cancel，並確認 rollback／連線回收完成。不能只讓 Promise 提前返回、SQL 留在後台持續占用連線，再宣稱已取消。

每通同時只允許一個有效 knowledge query，重複 provider toolCallId 以同 session／turn／generation 去重。每回合最多 2 次有目的的重新檢索；不得在 no_answer 後無限改寫問題消耗 token。Job 批次與 query path 分開配額，使用既有訂單 API 的連線池資源不得無上限增加。

正常可在等待時播放核准的「我確認一下服務規定」音訊，但不能先講可能錯誤的政策再更正。若 deadline 到期，取消未完成工作、標記 execution timeout，沿 04 的固定回應或承接流程。
