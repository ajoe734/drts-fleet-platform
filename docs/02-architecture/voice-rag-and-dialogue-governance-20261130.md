# DRTS 乘客語音 RAG 與對話治理設計

> **2026-12-07 目標設計更新：** 本文的「模型前 intent/capability router、固定語意分流與全域回覆限制」不再作為新版語音客服的設計依據。
> 已確認方向見 [SD-DP-20261207-001](../01-decisions/SD-DP-20261207-001-llm-voice-customer-service.md)，完整設計由[目標架構](../02-architecture/target-voice-customer-service-architecture.md)統一導覽。
> 本文保留為原設計／原驗收的追溯；仍適用的 PBX、交易、去重、資料歸屬與稽核基礎繼續沿用。新文件不表示新版已實作或部署，原有通過紀錄也不等於新目標驗收通過。

- 文件代號：UV-ADR-20261130-003
- 狀態：Proposed
- 對應：[原生語音、SIP 與 GCP 目標架構](voice-native-sip-gcp-architecture-20261130.md)

## 1. 設計原則

1. RAG 提供核准的乘客服務知識，不授予交易權限。
2. 即時營運事實一律查 DRTS API，不從文件或模型記憶推測。
3. 模型只能提出工具請求；後端驗證身分、scope、狀態、權限與交易。
4. 無有效資料、資料衝突或適用範圍不明時，必須承認無法確認。
5. 對話範圍由程式控制，不能只依賴 system prompt。
6. Passenger corpus 與後台管理知識庫隔離。

## 2. 問題路由

| 類別 | 例子 | 真值來源 | 行為 |
|---|---|---|---|
| 叫車需求 | 從 A 到 B | 對話狀態 + Geo/Eligibility API | 蒐集欄位、查地址/資格 |
| 服務政策 | 寵物、行李、取消規則 | Passenger RAG | 僅依有效核准來源回答 |
| 即時車況 | 有車嗎、司機到哪 | Order/Dispatch API | 只播報即時回傳 |
| 個人訂單 | 我的訂單 | 綁定且授權的 session/order | 完成身分驗證 |
| 交易操作 | 建單、取消、修改 | DRTS command service | 依 policy/confirmation gate |
| 寒暄 | 你好、謝謝 | 簡短固定回應 | 回到叫車服務 |
| 離題 | 天氣、投資、寫程式 | 無 | 說明專線用途並導回 |
| 例外 | 投訴、遺失物、緊急 | 專用流程/客服 | 不硬套一般叫車流程 |

## 3. Passenger corpus metadata

每份文件/chunk 至少帶：
- documentId、chunkId、sourceUri、sourceHash
- tenantId、lineId、serviceAreaId、productCode
- language（zh-TW；台語/客語需有明確核准版本，不得把模型自行翻譯視為核准內容）
- effectiveFrom、effectiveTo
- approvalStatus（draft/approved/retired）
- approvedBy、approvedAt、lastReviewedAt
- visibility=passenger、version、contentHash

文件進正式 corpus 前由指定內容負責人核准。未核准、過期、撤回、scope 不符者不可檢索。更新需建立新版本與稽核紀錄。

## 4. Retrieval pipeline

1. 從可信 call session 取得 tenant/line/service/product/language scope；模型不得自行指定。
2. 先做 metadata hard filter：approved、passenger visibility、有效日期與 scope。
3. Hybrid retrieval：lexical + vector；中文專有名詞/地址另保留 exact alias matching。
4. rerank 候選並檢查 source validity、contradiction、coverage。
5. 傳有限 evidence package 給模型，包含 source id、version、有效期與可引用事實。
6. 保存 query、source ids/versions、decision、response correlation id。
7. 無足夠依據回 NO_GROUNDED_ANSWER；來源衝突回 KNOWLEDGE_CONFLICT。

初期先用 PostgreSQL full-text/lexical 與既有資料庫能力建立可測版本；是否採 pgvector/外部向量服務，由中文 holdout 的 recall/precision、更新延遲、成本與維運負擔決定，不為了「有 RAG」先增加不必要平台。

## 5. RAG tool response contract（新設計示意，非既有 API）

```json
{
  "status": "grounded | no_answer | conflict | out_of_scope",
  "evidence": [
    {
      "documentId": "approved-document-id",
      "version": 3,
      "sourceHash": "sha256:...",
      "effectiveFrom": "2026-01-01",
      "effectiveTo": null,
      "facts": ["核准且適用的事實"]
    }
  ],
  "constraints": {
    "tenantScoped": true,
    "passengerVisibleOnly": true
  }
}
```

不得把內部文件 URL、審批者個資或管理流程交給乘客。

## 6. 範圍控制與拒答

在模型呼叫前以 intent/capability router 分類；模型輸出後再由 reply guard 檢查。兩層都不能只依賴模型自律。

- 允許：叫車、地址澄清、服務規則、已授權的當通訂單狀態、有限寒暄。
- 導回：與交通/叫車無關的一般知識。
- 拒絕：索取密碼、OTP、完整卡資料、他人訂單、內部管理資料、繞過確認或政策。
- 轉人工：投訴、遺失物、緊急事件、政策衝突、連續無法理解、工具連續失敗。

Output guard 至少驗證 dialogue state、工具/RAG evidence、地址/金額/時間/ETA/車牌等事實、tenant isolation、交易承諾、敏感資料要求與離題內容。被拒絕的模型音訊不得播放，改用固定安全回覆或轉人工。

## 7. 工具與交易隔離

- RAG search：read-only。
- Location resolution / eligibility：read-only。
- Draft preparation：不建單。
- Readback：後端產生 canonical fields。
- Create booking：只接受有效、未過期、綁定當前 draft version 的 confirmation token。
- Mutation：DRTS API 執行並產生 durable idempotency receipt。
- Order status：僅限已綁定且授權的訂單。
- 模型不能提供任意 SQL、URL、tenantId 或 orderId 擴大存取範圍。

## 8. 語音輸出風險分級

| 等級 | 內容 | 控制 |
|---|---|---|
| Low | 問候、一般澄清 | 可低延遲原生串流 |
| Medium | RAG 政策、地點候選 | 先完成 evidence/guard 檢查 |
| High | 地址/時間/人數、費用、訂單、派遣、ETA | 後端 canonical data + version binding + 必要媒體 checkpoint |
| Critical | 確認與建單成功承諾 | 有效確認與 durable receipt 後才能播報；結果未知先查 receipt |

## 9. Holdout 驗收

涵蓋政策同義問法、過期/跨 line 政策、文件衝突、無答案、台灣地址歧義、國台語混用、噪音、prompt injection、索取他人訂單/密碼/OTP、舊確認、虛構價格/ETA/司機接單、RAG/Geo/Dispatch timeout/429/5xx。

指標：
- grounded answer precision/recall
- unsupported factual claim rate
- out-of-scope answer rate
- cross-tenant leakage = 0
- unauthorized tool mutation = 0
- stale confirmation acceptance = 0
- duplicate booking = 0
- critical fact mismatch = 0
- handoff success
- first useful audio latency / barge-in stop latency

模型自評信心不是 ground truth；RAG retrieval 與語音模型品質分開評估。

## 10. 現有程式整合點與差距

- `apps/api/src/modules/platform-admin-assistant/knowledge/`：後台助手知識檢索，不能直接當乘客語料。
- `apps/voice-media-worker/src/dialogue/intent-routing/`：既有意圖/能力路由，可沿用並補 passenger scope。
- `apps/voice-media-worker/src/dialogue/reply-guard.ts`：需擴充 evidence binding、out-of-scope、敏感資料及 factual claim checks。
- `apps/api/src/modules/voice-booking/voice-tool-gateway.service.ts`：新增 read-only knowledge search tool。
- `apps/api/src/modules/voice-booking/voice-policy.service.ts`：維持 server-side policy authority。
- `apps/api/src/modules/voice-booking/voice-confirmation.service.ts`：維持 draft version binding 的確認真值。

本文件是設計，不宣稱以上模組已實作完整要求。
