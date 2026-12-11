# 04｜API、可信範圍與原生語音

下列新增契約皆待實作。基線的 voice 工具入口已存在，但尚無 knowledge tool、管理 API、evidence repository 或 playback permit。

## 1. 模型只有一個新增唯讀工具

在 [canonical voice contract](../../../packages/contracts/src/voice-dialogue.ts) 增加：

```ts
const searchServiceKnowledgeProposalSchema = z.object({
  name: z.literal("search_service_knowledge"),
  args: z.object({
    query: z.string().min(1)
      .refine(value => /\S/u.test(value), "query must contain text")
      .refine(value => Array.from(value).length <= 500, "query too long")
      .transform(value => value.trim()),
  }).strict(),
}).strict();
```

兩層 strict，不先 strip unknown fields。禁止由模型指定 tenant、line、language、product、area、effectiveAt、orderId、SQL、URL、topK、minScore、evidence ID 或 allowedTools。URL 放在 query 也不觸發網頁抓取。JSON Schema 與合成範例見 [examples](examples/README.md)。

長度以 Unicode code points 計算，原始 query 上限 500，驗證後 trim；空白字串拒絕。JavaScript UTF-16 `.length` 不直接當成 JSON Schema 的字元長度，避免 emoji／非 BMP 輸入在不同 adapter 出現相反判定。

新增 `knowledge_read_passenger` scope，與 `session_execute` 同時要求；issuer、worker 和 gateway 都要接入，不能只有 enum。模型看不到 capability token。此 scope 不授予 corpus 管理、訂單／draft 寫入或交易確認能力。

## 2. 既有 HTTP 工具入口

沿用 [voice-booking.controller.ts](../../../apps/api/src/modules/voice-booking/voice-booking.controller.ts) 的 route：

```http
POST /api/callcenter/voice/sessions/{voiceSessionId}/handoffs
Authorization: Bearer {short-lived-voice-capability}
Content-Type: application/json
```

雖然 route 名是 handoffs，目前實際執行整批 voice tools。不要新增不受 session guard 保護的 public search API。既有 body 的 `inputEpoch`、`deadlineMs`、`output` 結構保留；在 output 的 tool union 加入 query-only proposal，規劃新增 `service_policy` intent 並更新所有 exhaustive consumers。

Worker 取得 inputEpoch；模型不可設定。每輪既有總工具上限 3 保留；同一 response 最多 1 次 knowledge query，每回合至多 2 次有目的的知識檢索且仍受原總預算限制。RAG deadline 取呼叫方剩餘時間與 2,500 ms 的較小值，不改變其他工具的既有 deadline。

path session 與 capability 必須相等；精確 lease epoch、input epoch、AI control owner、route profile version 與 resource scope 在工具前後重驗。body 的 usage／intent／slot 都是模型提議，不能當權限或費用的唯一真值。緊急／投訴／明確要求真人仍依既有路由優先承接。

## 3. KnowledgeScopeResolver

| Context | 權威來源與限制 |
| --- | --- |
| Session／resource scope／lease／route version | 經驗證 capability 加 `voice.session` durable row；錯 session、過期、AI 已失去控制權均拒絕 |
| Line／provider account／brand | session → `voice.line_binding` → active resource scope；line 必須 enabled，版本變化使 evidence 失效 |
| Tenant／operating unit | 經核准的 runtime/brand-to-tenant mapping；brand ID 不等於 tenant ID。非 tenant-bound brand 必須有明確獨立 partition，不能 null＝全租戶 |
| Route profile | 從 `voice.route_profile(profile_id,version)` 讀固定版本。現有 `VoicePolicyService.getRouteProfile()` 只查 process Map，不能作此 authority |
| Product／service area | 已驗證商品 binding／qualification 與 Geo／service-area 結果；query 提到地名不產生 area 權限 |
| Locale | 受控語言選擇 revision 加 route 核准語言；detector 只提議，不授予新語言能力 |
| Policy time | server clock，或政策明定且已確認的 pickup time；依 02 的 `policy_time_basis`，模型不可任意回看或讀未生效政策 |

書寫語言 `zh-TW` 與語音 `cmn-TW` 可經明確 alias 對應；`nan-TW`／`hak-TW` 需要核准內容變體與聽校音訊。不可把國語文字換音色視為台語政策。未知商品／區域只可用明確核准的 all-products／all-areas 知識；其他回 NEEDS_CLARIFICATION。

Scope resolver 同時產生可稽核 `scopeHash`，包含 mapping／route／語言／已確認條件版本。Hash 是一致性識別，不代替每次授權。正式 runtime 缺 DB authority 或映射時 fail closed，不 new fixture 或 fallback 全域 corpus。

## 4. 結果契約 v1

Canonical wire 名稱固定為 `contractVersion = passenger-knowledge-result.v1`。對外欄位如下；不能各 adapter 自行改成 `confidence`／`publicationRevision` 等近似名稱。

| 欄位 | 型別／規則 |
| --- | --- |
| contractVersion | 固定字串 |
| status | grounded、no_answer、conflict、out_of_scope |
| reasonCode | GROUNDED、NEEDS_CLARIFICATION、NO_GROUNDED_ANSWER、LANGUAGE_UNAVAILABLE、KNOWLEDGE_CONFLICT、USE_OPERATIONAL_TOOL、SERVICE_SCOPE_ONLY、SENSITIVE_REQUEST |
| decisionId | UUID；每個決策皆有，可稽核 |
| evidenceSetId | grounded 時 UUID，其餘 null；opaque server-side handle |
| issuedAt／expiresAt | 含 UTC 的時間；有效期最多 30 秒且不跨 source 生效／到期界線 |
| releaseId／corpusEpoch | 已取 corpus 時為 UUID／非負整數；前置拒答可為 null |
| action | answer、clarify、decline、use_operational_tool、handoff；必須符合 status/reason |
| clarification | null 或 `{field,promptKey}`；field 限 product、service_area、pickup_time、language；promptKey 指核准問題模板 |
| evidence | 最多 6 筆；非 grounded 為空陣列 |

每筆 evidence：documentId、documentVersion、chunkId、sourceHash、contentHash、effectiveFrom、effectiveTo、language、publicTitle、answerUnits。每個 answer unit：answerUnitId、answerUnitVersion、contentHash、text。總 evidence text 上限 4,000 Unicode 字元，每次播出只選一個可獨立正確的 unit；必要條件太長則分成核准的完整單元，不能任意截字。

Grounded 最少有一個有效來源與 answer unit，action=answer、reasonCode=GROUNDED、clarification=null；no_answer 若缺必要條件，action=clarify 且有對應模板；conflict→handoff；out_of_scope 依 reason 進既有業務工具或用途導回。資料庫／權限／deadline 異常走 execution error，不偽裝成「查無政策」。

| status | reasonCode | action／clarification |
| --- | --- | --- |
| grounded | GROUNDED | answer／null；releaseId、corpusEpoch 不可 null |
| no_answer | NEEDS_CLARIFICATION | clarify／必要欄位與核准模板 |
| no_answer | NO_GROUNDED_ANSWER | handoff／null |
| no_answer | LANGUAGE_UNAVAILABLE | clarify／language 模板，或 handoff／null |
| conflict | KNOWLEDGE_CONFLICT | handoff／null |
| out_of_scope | USE_OPERATIONAL_TOOL | use_operational_tool／null |
| out_of_scope | SERVICE_SCOPE_ONLY、SENSITIVE_REQUEST | decline／null |

這是 knowledge tool **payload**；HTTP 外層沿用既有 API success／error envelope 和 tool outcome union，新增時保留其格式。嚴格驗證要涵蓋 payload 的每層、大小與 status 相依關係。[request／response schemas](examples/README.md) 是本版規劃契約的可解析範例。

### Server-only 與 model-visible 分離

Evidence repository 保存 session、turn、input／lease epoch、media generation、scopeHash、line／route／mapping version、policy time、releaseId、corpusEpoch、profile IDs、來源及答案 hashes。Provider context 只給 status、必要公開 reason、有限的核准文字與引用，不給 tenant mapping、管理者、token、storage URI 或全量 audit。

模型 echo 的 evidenceSetId 不能建立 authority；服務端回查已有 binding。乘客只聽簡短答案與必要條件，不念內部 ID；若要展示政策 URL，使用另經核准的 public URL，不把 GCS signed URL 帶進 provider context。

## 5. 管理 API 與最小管理介面

以下 routes **待建立**，以 `/api/admin/passenger-knowledge` 為暫定 prefix。若既有管理 API 有固定 prefix，施工時對齊並更新契約；不得以 `OpenRoute` 省略 admin 身分。Tenant／line 權限從管理者 principal 及資源授權驗證，不套用模型 capability。

| Method／相對路徑 | 請求重點 | 成功／錯誤與權限 |
| --- | --- | --- |
| GET `/documents` | cursor、limit≤50、受權限約束的 partition/status filter | 200；只列允許範圍，總數不可洩漏別租戶 |
| POST `/documents` | policyKey、title、targetPartitionIds | 201；`knowledge_document_write`，scope 全數驗證 |
| POST `/documents/{id}/versions` | source metadata、expectedDocumentVersion | 201＋versionId；建立 draft，不自動公開 |
| POST `/versions/{id}/upload-authorizations` | MIME、declaredSize、sourceSha256 | 201；server 決定 object key、TTL、generation 條件；回應僅管理端 |
| POST `/versions/{id}/ingestions` | uploaded object handle、expectedRowVersion | 202＋jobId；Idempotency-Key 必填；讀回物件再入列 |
| GET `/jobs/{id}` | 無 | 200；state、step、可重試 errorCode、warnings，不回秘密 |
| GET `/versions/{id}/preview` | cursor | 200；原件定位、解析 blocks、chunks／answer units、scope／前版 diff |
| PATCH `/versions/{id}` | scope／時間／條件／answer units、expectedRowVersion | 200；只編 draft；已核准內容改動需新版本；409 stale |
| POST `/versions/{id}/submit-review` | expectedRowVersion | 200；內容／索引完整才進 in_review |
| POST `/versions/{id}/reviews` | decision=approve/reject、reason、expectedContentHash | 201；`knowledge_content_review`；留 before/after hash |
| POST `/releases` | partitionId、versionIds、profileIds、expectedEpoch | 201 draft release；不可讓未授權 tenant 入列 |
| POST `/releases/{id}/preflight` | expectedManifestHash | 200 validation report；查 scope、衝突、完整性、audio QA，不改 active head |
| POST `/releases/{id}/publish` | expectedEpoch、expectedManifestHash | 200 readback receipt；`knowledge_publish`，Idempotency-Key 必填；409競態、422不完整 |
| POST `/versions/{id}/revocations` | partitionId、reasonCode、expectedEpoch | 200 new epoch／receipt；`knowledge_revoke`；獨立於發布能力 |
| POST `/partitions/{id}/rollbacks` | targetReleaseId、expectedEpoch、reason | 200 新 release／epoch；不得復活撤回內容 |
| GET `/audit-events` | scoped cursor/filter | 200；`knowledge_audit_read`，敏感內容限制顯示 |

所有寫入先驗 principal、resource scope、CSRF／session 保護（依既有管理 auth 方式）、strict DTO、idempotency 與 row version。相同 key／相同內容返回同 receipt；相同 key／不同內容回 409。URI 不接受任意外部 fetch。權限名稱為本版邏輯能力，需接現有 RBAC，不另創不受管理的權限系統。

管理 UI 必須提供：狀態／來源／有效期清單、解析前後對照、完整條件編輯、同 policy 衝突提示、送審與核准紀錄、發布預檢與回讀、撤回／回退理由、唯讀 audit。初期可在既有管理應用新增一個知識頁；UI 路徑／owner／write scopes 依 06 正式補入。只提供 SQL 手改資料不算管理功能完成。

## 6. 錯誤及不回答

| 情況 | API／tool 行為 | 語音行為 |
| --- | --- | --- |
| 非法 tool／unknown fields／空或超長 query | 400，零檢索 | 丟棄 proposal，核准短句 |
| Capability 缺失／過期 | 401，沿用 voice proof error family | 僅有 current authority 才重取一次；舊 audio 不恢復 |
| 缺 scope／跨 session／撤銷 line | 403 | 終止 knowledge lane，不改查其他 corpus |
| Input／lease／owner／profile 已變 | 409 stale family | 取消舊工具結果及音訊 |
| Durable context 缺失 | 409 `VOICE_KNOWLEDGE_CONTEXT_UNAVAILABLE`（新增） | 可信可澄清欄位才提問，其他承接人工 |
| Budget／速率限制 | 429 `VOICE_KNOWLEDGE_RATE_LIMITED`（新增） | 有限安全回應，不密集重試 |
| DB／必要 provider 故障 | 503 `VOICE_KNOWLEDGE_UNAVAILABLE`（新增） | 說目前無法確認，不能宣稱政策不存在 |
| Deadline | 504 `VOICE_KNOWLEDGE_TIMEOUT`（新增） | 取消工作；晚到成功丟棄 |
| 有效 no_answer／conflict／out_of_scope | 200＋typed payload | 依 action／reason 執行，禁止模型常識補答 |

新增 error codes 要加入既有 strict catalog；API 不洩漏隱藏 scope 是否存在、內部文件或私人 URI。沒有受控即時工具時，USE_OPERATIONAL_TOOL 只能說無法查詢或承接專人，不能產生任意 URL 呼叫。

## 7. 原生語音與播出控制

### 7.1 不將主對話改回 ASR／TTS 串行

乘客音訊直接送 native voice session。建立 session 前能限制 tools、scope、response budget 和播出 lane，但程式此時不知道原始音訊完整語意；語意由 native model 提議後再驗證。可選逐字稿只供旁路稽核／測試，不是每輪必經輸入。

Provider audio delta 一律先進可取消 staging buffer；未知 lane 預設 deny。綁定 providerSessionId／responseId／itemId／inputEpoch／leaseEpoch／mediaGeneration／outputGeneration。Policy query 前已生成的音訊不能因後來檢索成功而追溯放行。

### 7.2 初版政策播報採核准 answer-unit 音訊

為達成播放前可驗證內容，正式初版政策答案選擇已聽校的 immutable asset，綁定 answerUnit/version/textHash/audioHash/locale/codec。Native model 負責理解問句與提出 tool query；後端決定適用答案並播放核准資產。核准是內容發布時的工作，不是每通電話人工審查。

這是對前一版「檢查完文字就讓 native audio 自由播放」的具體修正。政策回答犧牲一部分自由改寫，換得可驗證版本；一般 native 對話仍依已測範圍運作。不能任意拼接片語改變條件；多段答案須有核准的組合模板與完整 QA。

### 7.3 自然生成政策語音的後續模式

若要直接播放模型自然生成的政策答案，必須先完整或按完整語義單元緩衝，再以獨立且可度量的 spoken-content validation 驗波形所表達的事實、否定、數字、條件與例外；未通過就不放行。Provider 自己的 transcript 只能關聯 response，不能當獨立內容證明。

模式名稱預定 `validated_native`，預設關閉。驗證器、方言、false accept/reject、完整緩衝延遲未驗收前，不得開啟；故障回核准資產或人工。額外語音理解若用於此處，是輸出驗證支路，不是重新採用每輪 ASR→LLM→TTS。

直接 provider SIP／sideband 不能單靠後端文字檢查保證已送出的聲音可擋回。本專案 GCE Gateway 持有 media path，才有緩衝及放行位置。[OpenAI 官方播放前檢查說明](https://developers.openai.com/api/docs/guides/voice-server-controls)

### 7.4 不讓 RAG 取代交易確認

地址、時間、人數、金額、訂單結果仍由 UV-NATIVE-003 及既有 canonical readback／confirmation／receipt 路徑處理。RAG evidence／audio 完播不能修改或滿足 draftVersion、snapshotHash、recordingCheckpoint、readback proof、乘客確認。PBX marker 也不證明乘客理解。

## 8. 新內部 playback authorization

所有下列端點僅供具 `session_execute`＋`knowledge_read_passenger` 的現行 worker。Trusted worker instance 由已驗證的 session lease／owner 身分取得，不能相信 body 自報 ID。`POST .../knowledge/playback-preparations` 接受 strict `{evidenceSetId,answerUnitId,answerUnitVersion,inputEpoch,mediaGeneration}`，驗證相同 session／scope／current evidence，返回 server-only asset descriptor、固定 generation／hash 與有限期下載 handle，供 worker 預取；它不授予播放權，也不消除稍後的重新驗證。

```http
POST /api/callcenter/voice/sessions/{voiceSessionId}/knowledge/playback-authorizations
Authorization: Bearer {voice-capability}
```

Worker-only strict body：evidenceSetId、answerUnitId、answerUnitVersion、inputEpoch、mediaGeneration、playbackTaskId。沒有 tenant／URI；模型沒有這個工具。

服務端以 primary DB 交易／鎖驗 evidence、current authority、scope、active epoch、revocation、asset hash、語言與有效期。與 publish/revoke 使用同一 partition head 序列化邊界，確保撤回 commit 後不再核發新 permit。相同 playbackTaskId 只能對應一份工作；內容不同重試回409，已過期則明確失效。

回傳 server-only permit：permitId、playbackTaskId、answer unit／asset immutable refs、audioSha256、codec、durationMs、corpusEpoch、inputEpoch、mediaGeneration、startBefore、stopBy。起始預設：取得授權後 2 秒內開始、單一完整政策單元最長 15 秒；stopBy 不超過 evidence expiry／來源生效界線。更長條文須有完整核准分段，每段重新取得 permit。超出上限時拒絕，不截斷條件。

Worker 經 preparation 先取得資產、核對完整 audio hash，準備播放時才請求 permit，避免下載耗盡 2 秒開始期限。新增 worker-only `POST .../knowledge/playback-authorizations/{permitId}/claim`，以同 capability 與 strict `{playbackTaskId,inputEpoch,mediaGeneration}` body 原子 CAS 將 granted→claimed；claim 也在同 head 邊界重驗 current authority、epoch、撤回與期限。首次成功回 `firstClaim=true`；重送只回原 receipt 與 `firstClaim=false`，不能取得新的播放機會。首次回應遺失或不確定是否已播放時，丟棄舊工作，依目前對話狀態重新決策；不能無條件重播，也不聲稱跨 DB／電話有 exactly-once 音訊。

Worker 在送出第一幀前檢查 claim receipt、generation、owner、`now < startBefore`；開始後每次 queue write 檢查 generation、owner、`now < stopBy`。startBefore 只限制第一次開始，不能誤用成所有 2 秒以上音訊都被切斷。短期簽名 URL 只能存在私有 transport，不能送給 provider。Permit 綁定單一 worker session instance／lease，跨 process replay 不產生新播放；worker restart 不重用既有 claimed permit。狀態回報只作 audit，不以「completed」表示乘客理解或交易確認。

若 permit 先於 revoke 合法發出，仍可能有在途聲音；撤回事件清本地 queue、取消 response、flush PBX，並受 stopBy 約束。不能承諾撤回後電話端立即零聲音；跨系統強 barrier 若要實現需另有協定及測試。若 flush 失敗，停止後續 writes，標記 failure 並走受控斷開／客服策略，不能沿用舊 queue。

## 9. 實際接線與 DI

核心 knowledge module 提供 repository／retriever／publication，不反向 import VoiceBookingModule。Voice-specific resolver/runtime/playback controller 由 VoiceBookingModule 註冊，factory 注入既有 voice repository、durable scope reader 及新 knowledge service，避免 circular import。

必改接點：

| 既有檔案 | 要完成的接線 |
| --- | --- |
| `voice-booking.controller.ts` | 將知識 runtime 實際傳入手動建立的 `VoiceDomainToolPorts`；現有 RAG002 write scope 漏此檔，先補正式範圍 |
| `voice-domain-tool-ports.ts`／`voice-tool-gateway.service.ts` | 明確唯讀分支、scope mapping、前後重驗、typed result；不落入 handoff fallback |
| `voice-booking.module.ts`／`voice-capability.service.ts` | 真正 DI、issuer delegation 與新 scope；缺 dependency 失敗，不 fallback fixture |
| `packages/contracts/src/voice-dialogue.ts`／`unattended-voice.ts` | proposal/result/intent/error/scope 的單一 schema |
| Worker `call-turn-coordinator.ts` | 新 scope issuance、工具回傳、evidence ref、barge-in 與語言切換失效 |
| Worker `dialogue-engine.ts`／`reply-guard.ts`／`intent-routing/` | 四種結果與安全 action；不得回播查詢前模型答案 |
| Worker `server/voice-api-client.ts`／composition | permit client、deadline、buffer 與最終 sink fence |
| `providers/native-voice/shared-gate-bridge.ts` | 目前獨立五工具表需同步更新，優先由 canonical schema 產生 |
| Worker `language/language-router.ts` | 語言 aliases／native capability 與可信選擇；由 native owner 協作，不靜默越權改檔 |

需有 Nest composition 測試走 controller→gateway→domain port→knowledge service→typed result，以及 worker 正常入口→sink。只 new 一個 retrieval class 或測 `guardSpokenReply()` 回 false，不足以驗收整合。
