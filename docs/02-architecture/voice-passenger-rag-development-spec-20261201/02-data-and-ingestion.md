# 02｜資料模型、匯入與知識發布

本頁為預定 schema／行為規格。實際 migration 在 `infra/migrations/` 新增，不修改既有版本；本文件內 SQL／欄位不是已部署的資料庫。

## 1. 資料擁有者與識別原則

- 乘客知識放在獨立 `passenger_knowledge` schema；原件及核准音訊放 private GCS。
- `tenant_key`、`brand_id`、`operating_unit_id`、`line_binding_id` 必須映射到既有權威資料，不從模型、文件內文字或來電自報建立。`binding_kind = tenant_bound | non_tenant_brand`；tenant_key 是權威映射產生的具 namespace 隔離鍵（例如 tenant／brand 兩種 namespace），不是把 brandId 當成 tenantId，也不允許 null 表示全域。
- 以下以 `text` 描述既有系統的外部 ID；施工時核對原表型別與 FK。新知識資料 ID 使用 UUID，由伺服器產生。
- 一個 `partition_id` 代表經核准的 tenant／line／knowledge language 邊界；知識查詢、發布鎖、epoch 與快取都以它為範圍。不同 line 不因屬於同一 brand 就自動互通。
- 共用政策必須明確發給多個 partition，或經權威映射產生核准的共享授權。`NULL` 不代表全部租戶／全部商品。
- 來源文件不得含乘客訂單、地址、電話、證件或付款資料。這些由業務工具查詢，不寫入 embedding corpus。

## 2. 表與索引契約

| 預定表 | 核心欄位 | 必要限制與索引 |
| --- | --- | --- |
| `scope_partition` | id、binding_kind、tenant_key、brand_id、operating_unit_id、line_binding_id、knowledge_locale、mapping_version、enabled | 唯一的權威映射組合；停用後所有檢索拒絕；映射改變產生新版本 |
| `document` | id、tenant_key、policy_key、title、owner_subject、latest_version、row_version、created_at | `tenant_key + policy_key` 唯一；建立下一版在 document row 鎖下比對 expectedDocumentVersion 並遞增 counter；政策識別不以檔名代替 |
| `document_version` | id、document_id、version、row_version、source_object_key、source_generation、source_sha256、parsed_sha256、processing_state、approval_state、review_snapshot_sha256、approved_snapshot_sha256、effective_from、effective_to、policy_time_basis、supersedes_version_id | version 遞增；draft 每次編輯推進 row_version；核准後 review snapshot immutable；時間區間為 `[from,to)`；不可用未核准版本 |
| `version_scope` | version_id、partition_id、product_code、service_area_id、all_products、all_service_areas、conditions_json | 明確列出可用範圍；all flags 必須由內容核准，不靠 null；同 scope 唯一 |
| `chunk` | id、version_id、ordinal、heading_path、source_locator、original_text、retrieval_text、content_sha256、rule_group_id、parser_profile | `(version_id,ordinal)` 唯一；版本 FK；內容 immutable；不能孤立切掉例外 |
| `lexical_profile` | id、segmenter_version、dictionary_sha256、normalization_version、aliases_sha256、stopword_version、text_config、config_sha256 | immutable；換字典或正規化規則就新增 profile |
| `chunk_lexical` | chunk_id、lexical_profile_id、source_content_sha256、lexical_text、lexical_vector、lexical_input_sha256 | `(chunk_id,lexical_profile_id)` 唯一；GIN(lexical_vector)；舊表示保留，不原地重建 |
| `answer_unit` | id、answer_unit_version、version_id、rule_group_id、locale、approved_text、facts_json、required_conditions、source_chunk_ids、content_sha256、approval_state | `(id,answer_unit_version)` 為複合鍵；stable id 的正整數版本遞增；同 document version 的 source chunk 引用；fact／條件與語音正文同批核准 |
| `audio_asset` | id、answer_unit_id、answer_unit_version、content_sha256、audio_sha256、object_key、generation、codec、locale、duration_ms、qa_state、approved_by、approved_at | answer unit 複合 FK；`approved_text` 版本/hash 一致；codec 及內容經聽校；無效／未核准資產不可播放 |
| `embedding_profile` | id、provider、model_id、model_revision、dimensions、input_prefixes、tokenizer_revision、pooling、normalization、artifact_hash、config_hash | immutable；相同維度不代表相容；每次語意變更新增 profile |
| `embedding_1536` | chunk_id、profile_id、source_content_sha256、embedding_input_sha256、embedding `vector(1536)`、created_at | `(chunk_id,profile_id)` 唯一；向量有限非零且長度正確；先無 ANN index |
| `embedding_1024` | 同上，`vector(1024)` | BGE／E5 對照用；不同 profile 分開查，不與 1536 混合 |
| `retrieval_profile` | id、schema_version、mode、lexical_profile_id、embedding_profile_id、reranker_profile_json、candidate_limits、fusion_config、acceptance_config、fallback_config、config_sha256 | immutable；mode 限 lexical／vector_exact／hybrid；完整固定 reranker 模型/revision/設定或 null；lexical mode 允許無 embedding，其餘必填 |
| `release` | id、partition_id、revision、state、lexical_profile_id、embedding_profile_id、retrieval_profile_id、manifest_sha256、created_by、published_at | `(partition_id,revision)` 唯一；release manifest 不可改；lexical-only release 可無 embedding profile，hybrid 不可；發布前驗完整性 |
| `release_member` | release_id、version_id | 唯一；只含核准且完成必要索引的 version；每筆必有適用 scope |
| `partition_head` | partition_id、active_release_id、corpus_epoch、row_version、updated_at | 每 partition 一筆；publish／revoke／rollback 在同一交易更新 |
| `revocation` | id、version_id 或 answer_unit_id＋answer_unit_version、partition_id、reason_code、revoked_by、revoked_at | append-only；target 二擇一；立即禁止新 evidence／播出；回退 release 不能移除撤回紀錄 |
| `evidence_set` | id、decision_id、contract_version、partition_id、session_id、turn_id、input_epoch、lease_epoch、media_generation、scope_hash、mapping_version、line_revision、route_version、locale_revision、policy_context_json、release_id、corpus_epoch、retrieval_profile_id、result_sha256、issued_at、expires_at | 與 head 重驗在同交易寫入；保存當時 serverNow／verifiedPickupTime；不可由模型建立或改寫 |
| `evidence_item` | evidence_set_id、ordinal、document_version_id、chunk_id、answer_unit_id、answer_unit_version、source_sha256、content_sha256、answer_content_sha256、effective_time_basis | 複合 FK 綁定原件/chunk/answer 版本；相同 source chunk 可有多個 unit，但公開 evidence 上限與整體字數仍受 04 限制 |
| `playback_authorization` | id、partition_id、evidence_set_id、session_id、worker_instance_id、lease_epoch、input_epoch、media_generation、playback_task_id、request_sha256、answer_unit_id、answer_unit_version、audio_asset_id、audio_sha256、corpus_epoch、issued_at、start_before、stop_by、state、claimed_at、completed_at | `(session_id,playback_task_id)` 唯一；head 同交易核發；單一可信 worker／lease 綁定；state 為 granted／claimed／completed／cancelled／expired；claim 以 CAS，一次性使用 |
| `ingestion_job` | id、tenant_key、version_id、step、profile_id、idempotency_key、state、attempt、lease_owner、lease_fencing_token、lease_expires_at、next_attempt_at、error_code | 唯一 idempotency_key；有期限 lease；相同步驟可重跑但不能重複發布 |
| `knowledge_outbox` | id、partition_id、corpus_epoch、event_type、payload_hash、delivered_at | 與發布／撤回同交易寫入；至少一次投遞，消費端以 id 去重 |
| `audit_event` | id、actor、operation、target_id、before_hash、after_hash、request_id、occurred_at | append-only；權限／核准／發布／撤回都有 audit；沒有金鑰或原始通話內容 |
| `retrieval_audit` | id、partition_id、session_ref、turn_id、scope_hash、release_id、corpus_epoch、profile_ids、redacted_query、query_hmac、decision、evidence_refs、latency_ms、created_at | 保存版本與決策，採核准保存期限；session_ref 去識別；不能回送管理欄位給模型 |

所有跨表連結要驗證同 tenant／partition：只查 `document_id` 或 `chunk_id` 不足以授權。用複合 FK／唯一鍵或同交易的 repository invariant 防止跨 tenant 參照；DB integration 必須驗證直接錯誤參照也被擋住。即使增加 RLS，也不能使用 table owner／BYPASSRLS 角色後宣稱已有隔離。

Release 中的 lexical／embedding profile 是便於驗證的冗餘欄位，必須與 immutable `retrieval_profile` 完全相等，不能分別更新。以複合 FK 或發布交易的不變量驗證落實；檢索與 rollback 一律從該 release 固定 profile。`review_snapshot_sha256` 涵蓋原件、解析結果、公開標題、scope、時效、條件、所有 answer unit 版本/hash 與 audio refs/hash 的 canonical manifest；`expectedContentHash` 指這個 snapshot，而非只指原件 bytes。核准保存 approved snapshot、approver、時間與 audit，發布再次核對，避免審核後偷改適用範圍。

### 2.1 型別與內容限制

- SHA-256 使用完整 64 位十六進位字串；API 範例為合成值，不能當真實物件雜湊。
- `chunk.content_sha256` 是 UTF-8 canonical chunk envelope（original/retrieval text、heading、source locator、rule group）的 hash；canonical JSON encoder 固定 key 順序、Unicode 與 newline 規則。`source_content_sha256` 指向此值；`embedding_input_sha256` 另外對實際送模型的 UTF-8 bytes 計算，包含 profile 的 title/context/prefix/normalization。`lexical_input_sha256` 對實際斷詞索引輸入計算。重試須同時吻合 source 與 input hash，不把「來源沒變」誤當「向量輸入沒變」。
- `source_sha256` 對指定 GCS generation 的原件 bytes 計算。Answer-unit 的 `content_sha256` 涵蓋 stable ID／版本、document ID／版本、rule group、locale、approved text、facts、required conditions、source chunk IDs 的 canonical envelope；不是只 hash 一段正文。改任何適用條件都需新版本。合成編碼與測試向量見 [examples](examples/README.md)，正式 Node encoder 必須有相同輸入／bytes／hash 的跨實作一致性證據。
- 時間一律 `timestamptz`；輸入須含 offset，顯示為 Asia/Taipei。日界、預約未來生效政策與夏令時間測試由適用時區決定。
- `policy_time_basis = now | pickup_time`。由核准政策定義：即時客服規章用 server time；行程相關政策可用已確認的 draft pickup time。未取得必要行程時間則澄清，不接受模型隨意指定查詢日期。
- `conditions_json` 限制為版本化的具名 predicate AST，例如 product、area、equipment、trip time；禁止任意 JavaScript、SQL 或模型提供的程式。
- `facts_json` 為核准的條件式主張，如「在商品 X、寵物置於提籠時可申請」；它不是費率、資格或交易引擎的另一份真值。
- GCS object key／generation／管理者資料只留 server side；模型 evidence 只取得 opaque ID、標題、章節、版本與核准內容。

## 3. 狀態機

### 3.1 文件處理狀態與核准狀態分開

```mermaid
stateDiagram-v2
  [*] --> Uploaded
  Uploaded --> Parsing
  Parsing --> NeedsCorrection: 解析不完整或 OCR
  Parsing --> Parsed: 保留完整結構
  NeedsCorrection --> Parsing: 送出新輸入版本
  Parsed --> Indexed: 目標 profile 所需索引完成
  Indexed --> ReviewReady: 完整性檢查
  ReviewReady --> Rejected: 內容不適用
  ReviewReady --> Approved: 內容負責人核准
  Approved --> Released: 原子發布
  Released --> Revoked: 撤回
```

實作使用兩組欄位避免把 `indexed` 當成 `approved`：`processing_state` 為 uploaded／parsing／needs_correction／parsed／indexed／failed；`approval_state` 為 draft／in_review／approved／rejected／retired。Released 是 release membership 與 partition head 的結果，不可單改一個 boolean 就把文件公開。

改原文、scope、適用條件、語言、時效、answer unit 或音訊都產生新的待審版本。只重建相同內容的 embedding 可建立新 profile／release，仍需技術與品質驗證，不可重新解釋內容。

### 3.2 管理員流程

管理介面最小交付：文件清單 → 新版本上傳 → 解析預覽／來源對照 → 設定 scope／日期／條件 → 編修 answer units → 對照前版本 → 送審 → 核准 → 發布預檢 → 發布 → 回讀結果。

核准者需看得到原件與解析結果差異，包含表格、否定、例外與數字。Uploader／editor 不因有上傳權就具有發布權；是否要求不同人核准由 tenant 的內容治理政策決定，第一版權限能力必須可分開。正常叫車仍不增加逐單真人批准。

## 4. 匯入 pipeline

1. 管理 API 驗證使用者及 tenant／line 寫入權，建立 document version 和限用途上傳授權。
2. 上傳至 quarantine prefix；伺服器讀回 object generation、大小、magic bytes 與 SHA-256，確認授權用途、租戶及版本相符。不能只信副檔名或瀏覽器回報的 MIME。
3. 將 parse job 與 audit 寫入 DB。API 回 202；不在同步 request 或 voice worker 解析整本文件。
4. 解析 worker 用限定記憶體、CPU、頁數、解壓大小、timeout 的隔離程序處理。外部 URI／file reference 不讀取；不執行巨集、JavaScript、任意 HTML。
5. 保存結構化 blocks、source locator、parser version／warnings；表格需保存 header 與 row 關聯。無文字／掃描 PDF／混亂閱讀順序回 `needs_correction`。
6. 依完整規則、條件及例外建立 rule groups；切 chunk 只服務檢索，回覆時仍帶相依條件與例外。
7. 建 lexical 表示與版本化 alias；建立 embedding 工作，逐批處理、驗維度／有限值／回傳 index／profile，失敗重試有上限。
8. 建立或由內容人員編修 answer unit；機器可提草稿，但發布前仍由內容負責人確認其主張、來源與適用條件。
9. 檢查每個 source version 的 chunks 及目標 retrieval profile 所需索引都完成，再進入 review-ready；lexical-only 不要求 embedding，vector／hybrid 必須驗證全部必要 embeddings。不能因一批 embedding 成功就發布半份文件。
10. 需要受控語音的 answer units 先產生固定版本音訊並聽校；來源、文字、語言、音訊 hash 一起核准。

初始可配置上限：每件 20 MiB、200 頁、解壓後 100 MiB；每 parse job 120 秒，最大 3 次可重試的暫時性失敗。這些是待壓測的工程預設，不是已證明容量。檔案超限可拆分或由管理員轉為結構化 FAQ，不能偷偷截斷後發布。

### 4.1 Chunk 與正規化規則

- 以 heading／完整政策條文為邊界；每塊帶文件標題與 heading path。
- 比較模型時採共同保守基線：目標約 300 tokenizer tokens、上限 450，計入 prefix／標題。每個 profile 以自己的 tokenizer 再驗一次，不能用字數估計冒充 tokens。
- 長條文拆成檢索子塊，保留 rule_group_id、父條件與例外來源引用。若完整回答單元超出 context 預算，回澄清／轉人工，不只回有利的一半。
- 保留原文與展示文；NFKC／空白／標點正規化只用於檢索副本，數字、否定詞、單位不可省略。
- 臺／台、寵物／毛小孩等由核准 alias 字典處理。地址、站點 alias 只供找到適用規章或轉 Geo，不能將近似地點當成已確認上車地址。
- overlap 只為保留上下文，不使一段重複文字有多票投票權；結果以 rule_group／version 去重。

## 5. 原子發布與撤回

### 發布

`publish(partitionId, draftReleaseId, expectedEpoch, idempotencyKey)` 必須在同一 DB transaction：

1. 驗證發布能力，鎖定 `partition_head`；expectedEpoch 不符回 409，要求管理員重讀。
2. 驗證每個版本 approved、scope 完整、來源 hash、chunk／embedding profile 一致，必要音訊 QA 通過。
3. 執行同 policy_key／scope／時間的重疊與矛盾檢查；只有顯式 supersedes 與不重疊生效區間可替換。無法自動判斷的衝突先阻擋，不用 top score 決定。
4. 建立 immutable release manifest 與 member rows，計算 manifest hash。
5. 更新 active_release_id、`corpus_epoch += 1`，寫 audit、outbox、idempotency receipt。
6. commit 後回讀 active head／epoch／manifest hash，API 才顯示「已發布」。事件送達延遲不影響 DB 為真值。

### 撤回

撤回交易增加 revocation、推進同 partition epoch、寫 audit／outbox。Evidence 與 playback permit 的核發在同 partition head 鎖／CAS 交易中重驗 epoch 並持久化，與撤回有明確先後序；撤回 commit 後不能再核發該內容的新 authorization。不能用「先 read、放鎖後再 issue」留下 TOCTOU。快取只是加速，不能靠 TTL 才讓撤回生效。

撤回完成前已開始播放的音訊無法收回。系統需標示撤回與核發權限的線性化時點：新播出 permit 必須在同 head 交易內核發；撤回事件到 Gateway 需丟棄待播音訊並中止相關 response。若目前無法驗證 head 或 permit 已到期，禁止開始新的受控音訊。05 分開量測「禁止新播出」與「在途音訊停止」延遲，不能宣稱物理上的瞬間撤回。

### 回退

回退是以目前權限、revocation set 及時效重新發布舊 release 的可用內容，產生新 epoch；不是把 DB 指標倒回且沿用舊 token。任何 retired／revoked version 都必須重新核准新版本才可能恢復。

## 6. 工作重試與物件儲存

- Job idempotency key = tenant＋version＋step＋source hash＋profile/config hash。重送同 key 返回既有 job，不新增版本或重複收費工作。
- lease 過期才允許另一個 worker 接手；寫回需驗 lease owner、source version 及 fencing token。晚到 worker 不可覆蓋新結果。
- 429／暫時 5xx 才做有 jitter 的有限重試；檔案錯誤、scope 錯誤、embedding 維度不符不可盲重試。
- 跨 GCS／DB 無分散式原子交易：先寫 immutable object，再寫 DB reference；孤兒物件由有保留期的清理 job 處理。清理前確定沒有 release／audit reference，不能把暫時失敗物件立刻刪掉。
- 物件寫入使用 generation precondition；讀回驗指定 generation＋SHA-256。不能用 mutable URL 或「上傳成功」替代版本證據。
- 匯入 worker 不持有訂單寫入角色；檢索角色沒有發布／撤回／寫 embedding 權限；發布角色不等於 migration owner。

## 7. 個資與稽核

Provider query embedding 僅送最小政策問題。先以可信路由排除個人訂單、完整地址／電話、付款／OTP 類輸入；無法可靠去識別且對政策檢索不必要時，不送外部 embedding，改用安全澄清或受控 lexical 路徑。不能只用一條電話 regex 就宣稱沒有個資。

`query_hmac` 使用服務端密鑰防止短問題字典逆推；不要把一般 SHA hash 當匿名保證。一般 application log 只寫 decision、duration、opaque evidence refs；有需要的 redacted query 放受權限與保存政策控制的 audit store。保存期限由營運政策提供，缺少設定時不得默認永久保存。

本文件對 GCS 的版本讀回要求也適用 knowledge/audio assets；通話錄音仍沿用原 UV-REC 工作與規範，不重造錄音系統。
