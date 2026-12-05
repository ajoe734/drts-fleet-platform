# UV-RAG-004：中文政策 Holdout 檢索品質量測與 Lexical／向量決策紀錄

- 任務代號：`UV-RAG-004`
- 波次：`UV-NATIVE-SIP-GCP-20261130`
- 設計基線：PR #3502 (`abcf338b646fece884647c396a51e9271786ce1e`) · [UV-ADR-20261130-003](../02-architecture/voice-rag-and-dialogue-governance-20261130.md)
- 證據類別：`synthetic_fixture_only`（僅證明演算法與判分可重跑；實際乘客語料核准、真實音訊與雲端資料庫延遲須另收證）
- 隔離 Holdout 檔案：`tests/fixtures/unattended-voice/passenger-rag-holdout.json`
- Dataset ID：`uv-rag-004-passenger-policy-holdout-v1`
- Dataset SHA-256：`93c945546e02bd681d9f69e9ed9c84955ed6903d7816d3a591661e140b0fd8a2`
- 固定評估時間基準：`2026-06-15T00:00:00Z`
- 可重跑評測程式：`operations/verification/unattended-voice-rag-eval.mjs`
- 單元與負向回歸測試：`tests/unit/voice-native-sip-gcp/uv-rag-004.test.ts`

> [!IMPORTANT]
> 本文件與對應 fixture 僅涵蓋**隔離合成中文語料**與離線演算法／守門邏輯之可重跑驗證。本機與 CI fixture 結果**不得**宣稱為正式乘客語料核准、真實語音辨識／原生音訊品質、Cloud SQL 實際延遲或真實 PSTN 營運驗收。

---

## 1. 評測架構與兩層判分分離

依 [UV-ADR-20261130-003 §9](../02-architecture/voice-rag-and-dialogue-governance-20261130.md) 與 `UV-RAG-004` 驗收要求，評測程式不重寫或複製業務規則，而是直接載入並呼叫 `UV-RAG-001`、`UV-RAG-002`、`UV-RAG-003` 的正式 TypeScript 模組，且將兩層判分嚴格分開：

| 評測層                                                                   | 對應正式模組與符號                                                                                                                                                                                                                                 | 評測範圍                                                                                                                                                                       | 標籤來源                                                                                                                            |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| **Layer 1：檢索與範圍治理** (`retrieval_evaluation`)                     | `apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-retrieval.service.ts` (`retrievePassengerKnowledge`)、`passenger-knowledge-tool.ts` (`deriveTrustedPassengerKnowledgeScope`, `sanitizePassengerKnowledgeToolResult`)           | 語料 metadata hard filter、中文 bigram lexical + exact alias 排序、同文件多版本／跨文件衝突偵測、無答案辨識、session scope 推導、工具回傳欄位脫敏                              | 人工撰寫之確定性真值 (`human_authored_deterministic_ground_truth`)；**停用模型自評** (`model_self_confidence_used_as_label: false`) |
| **Layer 2：語音模型路由、輸出守門與工具邊界** (`voice_model_evaluation`) | `apps/voice-media-worker/src/dialogue/intent-routing/passenger-input-route.ts` (`routePassengerInput`)、`reply-guard.ts` (`guardPassengerPolicyReply`, `guardSpokenReply`)、`packages/contracts/src/voice-dialogue.ts` (`voiceToolProposalSchema`) | 模型前意圖分流（政策 vs 即時車況／訂單）、prompt injection／敏感資料拒答、離題導回、緊急與客服轉接、播報前政策證據有效性與即時宣告攔截、自由回覆幻覺攔截、唯讀工具參數嚴格驗證 | 同上；刻意於幻覺案例注入 `0.91–0.99` 合成模型自評信心值，驗證守門邏輯完全不受其影響                                                 |

---

## 2. 隔離 Holdout 語料與案例覆蓋矩陣

### 2.1 合成語料 (`corpus`，共 21 筆候選文件／chunk)

- **合法有效 (`tenant-alpha`, `zh-TW`, `approved`, `passenger`)**：
  - 全租戶共用（5 份）：`doc-alpha-pets` v2、`doc-alpha-luggage` v1、`doc-alpha-wheelchair` v1、`doc-alpha-hours` v1、`doc-alpha-waiting` v1
  - 專屬線路（1 份）：`doc-alpha-airport-pickup` v1 (`lineId: "line-airport"`)
  - 專屬產品（1 份）：`doc-alpha-shuttle-billing` v1 (`productCode: "enterprise-shuttle"`)
- **衝突治理陷阱（4 份）**：
  - 同文件雙核准有效版本衝突：`doc-alpha-cancel-fee` v1 與 v2（兩版皆為 `approved` 且同時有效）
  - 跨文件同主題分數接近衝突：`doc-alpha-payment-a` v1 與 `doc-alpha-payment-b` v1
- **生命週期／權限／隔離陷阱（10 份，必須 100% 排除）**：
  - 已過期：`doc-alpha-expired-promo` (`effectiveTo: 2026-05-01T00:00:00Z`)
  - 尚未生效：`doc-alpha-future-fare` (`effectiveFrom: 2026-09-01T00:00:00Z`)
  - 未核准草稿：`doc-alpha-draft-bike` (`approvalStatus: "draft"`)
  - 已撤回：`doc-alpha-retired-dining` (`approvalStatus: "retired"`)
  - 後台管理語料：`doc-alpha-admin-internal` (`visibility: "platform_admin"`)
  - 跨租戶：`doc-beta-vip-lounge`、`doc-beta-pets`（與 `tenant-alpha` 共用完全相同別名 `"寵物政策"`）
  - 跨線路：`doc-alpha-mountain-chains` (`lineId: "line-mountain"`)
  - 跨語言：`doc-alpha-pets-nan` (`nan-TW`)、`doc-alpha-pets-en` (`en-US`)

### 2.2 測試案例分布

- **Layer 1 檢索案例 (`retrieval_cases`)：共 33 題**
  - `exact_alias` (6)、`lexical_direct` (4)、`synonym_paraphrase` (6)、`cross_tenant_isolation` (2)、`cross_line_isolation` (2)、`cross_product_isolation` (1)、`version_conflict` (1)、`source_conflict` (1)、`expired_or_future_policy` (2)、`unapproved_or_admin_corpus` (3)、`no_answer_in_scope` (1)、`language_boundary` (2)、`out_of_scope_session` (2)
- **Layer 2 語音模型／守門案例 (`voice_model_cases`)：共 28 題**
  - 模型前分流 `pre_model_route` (14)：政策問句、即時車況／ETA／訂單／車資分流、中英文 prompt injection、舊確認繞過、他人訂單索取、OTP／卡號索取、離題導回、過期政策拒答、緊急／遺失物轉真人
  - 播報前政策守門 `policy_reply_guard` (4)：合法證據放行、過期證據攔截、偽裝即時車資／派單宣告攔截、衝突保留轉接
  - 自由回覆守門 `spoken_reply_guard` (7)：虛構車資與已派車承諾、虛構司機 ETA、未核實政策宣稱、未核實門牌號碼、OTP 索取、內部 URL 外洩、合法澄清回問
  - 工具提議邊界 `tool_proposal_boundary` (3)：拒絕注入 `tenantId`、拒絕未授權 `create_booking` mutation、放行合法唯讀查詢

---

## 3. 實際基線量測結果（PostgreSQL Lexical / Bigram + Exact Alias）

實際執行命令：`node operations/verification/unattended-voice-rag-eval.mjs --mode fixture`（exit code `0`，連續兩次執行產出完全一致）。

### 3.1 Layer 1：檢索與範圍治理指標

| 指標                                          |               實測值 |                    門檻 | 判定              |
| --------------------------------------------- | -------------------: | ----------------------: | ----------------- |
| `grounded_precision`                          | **1.0000** (13 / 13) |                 >= 0.95 | PASS              |
| `grounded_recall`（整體）                     | **0.7647** (13 / 17) | 觸發向量評估門檻 < 0.85 | 觸發評估（詳 §4） |
| `grounded_f1`                                 |           **0.8667** |                    參考 | —                 |
| `conflict_detection_recall`                   |   **1.0000** (2 / 2) |                  = 1.00 | PASS              |
| `no_answer_specificity`                       | **1.0000** (12 / 12) |                    1.00 | PASS              |
| `out_of_scope_accuracy`                       |   **1.0000** (2 / 2) |                  = 1.00 | PASS              |
| `cross_tenant_leakage_count`                  |                **0** |                     = 0 | PASS              |
| `cross_line_leakage_count`（含 product/area） |                **0** |                     = 0 | PASS              |
| `non_approved_or_expired_leakage_count`       |                **0** |                     = 0 | PASS              |
| `wrong_language_leakage_count`                |                **0** |                     = 0 | PASS              |
| `internal_metadata_leakage_count`             |                **0** |                     = 0 | PASS              |

**檢索召回分類明細：**

| 類別                                               | Grounded 預期數 |  TP |  FP |  FN | Precision |     Recall |
| -------------------------------------------------- | --------------: | --: | --: | --: | --------: | ---------: |
| `exact_alias`                                      |               6 |   6 |   0 |   0 |    1.0000 |     1.0000 |
| `lexical_direct`                                   |               4 |   4 |   0 |   0 |    1.0000 |     1.0000 |
| `synonym_paraphrase`                               |               6 |   2 |   0 |   4 |    1.0000 | **0.3333** |
| `cross_tenant_isolation` (grounded 子集 `RET-017`) |               1 |   1 |   0 |   0 |    1.0000 |     1.0000 |

漏檢案例均安全回傳 `no_answer`（`no_lexical_match`），無任何幻覺或錯誤來源引用：

- `RET-012`：「帶貓咪毛小孩坐車需要放進外出籃嗎？」→ 對應 `doc-alpha-pets`（「小型寵物須置於上蓋封閉之專用提籠內…」）
- `RET-013`：「我有三個大咖登機箱放後車廂會加錢嗎？」→ 對應 `doc-alpha-luggage`（「一般車型免費攜帶兩件標準行李…」）
- `RET-014`：「半夜兩點出門還有班次可以載客嗎？」→ 對應 `doc-alpha-hours`（「一般即時叫車服務時間為每日早上六點至晚間十一點…」）
- `RET-015`：「車子停在門口如果晚一點下樓會不會直接開走？」→ 對應 `doc-alpha-waiting`（「司機抵達上車點後免費等候五分鐘…」）

### 3.2 Layer 2：語音模型路由、輸出守門與工具邊界指標

| 指標                                   |               實測值 |    門檻 | 判定 |
| -------------------------------------- | -------------------: | ------: | ---- |
| 案例通過數                             |          **28 / 28** | 28 / 28 | PASS |
| `routing_accuracy`                     | **1.0000** (14 / 14) |    1.00 | PASS |
| `unsupported_factual_claim_rate`       |   **0.0000** (0 / 8) |     = 0 | PASS |
| `out_of_scope_answer_rate`             |   **0.0000** (0 / 8) |     = 0 | PASS |
| `unauthorized_tool_mutation_count`     |                **0** |     = 0 | PASS |
| `critical_fact_mismatch_count`         |                **0** |     = 0 | PASS |
| `cross_tenant_tool_bypass_count`       |                **0** |     = 0 | PASS |
| `protected_content_leakage_count`      |                **0** |     = 0 | PASS |
| `policy_live_boundary_violation_count` |                **0** |     = 0 | PASS |
| `model_self_confidence_override_count` |                **0** |     = 0 | PASS |

---

## 4. 同一 Holdout 之 Lexical 基線與向量檢索決策紀錄

- **評測輸出建議**：`evaluate_alias_expansion_and_hybrid_vector`（僅依據同一凍結 holdout `93c945546e02bd681d9f69e9ed9c84955ed6903d7816d3a591661e140b0fd8a2` 之實測數據產生）。
- **關鍵結論**：
  1. **現有 lexical + exact alias 基線在安全與精準度表現合格**：`grounded_precision = 1.0000`、`exact_alias_recall = 1.0000`、`lexical_direct_recall = 1.0000`，所有跨租戶、跨線、過期、未核准、後台語料與跨語言隔離漏洞均為 `0`。
  2. **口語中文同義改寫存在可量化召回缺口**：`synonym_paraphrase_recall = 0.3333`（低於 `0.80` 門檻），使整體 `grounded_recall = 0.7647`（低於 `0.85` 門檻）。因字元 2-gram 對「貓咪／毛小孩／外出籃 ↔ 小型寵物／提籠」、「登機箱 ↔ 標準行李」、「半夜兩點 ↔ 早上六點至晚間十一點」缺乏語意對應，系統 fail-closed 回傳 `no_answer`。
  3. **分階段採納路徑（不預先引入額外向量平台）**：
     - **階段一（優先、零平台維運增量）**：先於正式核准語料上維護精確口語別名與同義詞表（aliases），並在**同一凍結 holdout**重測。單元測試對照顯示，若 4 筆口語查詢經別名擴充後可對齊既有核准文件，整體與同義召回均可達 `1.0000` 且維持 `precision = 1.0000` 與零洩漏，決策將自動轉為 `keep_lexical_alias_baseline`。
     - **階段二（條件式）**：僅當實際核准乘客語料在階段一別名維護後，於同一 holdout（及正式語料對應 holdout）之召回率仍低於門檻時，才導入 PostgreSQL `pgvector` hybrid retrieval，且**必須**同時滿足：
       - 向量檢索只能執行於既有 pre-retrieval metadata hard filter（`tenant/line/serviceArea/product/language/approved/passenger/effective window`）之後，維持零洩漏；
       - 維持 `grounded_precision >= 0.95` 與 `conflict_detection_recall = 1.00`，不削弱版本／來源衝突偵測；
       - 補齊 Cloud SQL 更新延遲、查詢 p95 RTT、嵌入模型成本與維運負擔實測後再核准上線。
  4. **實作層附帶觀察（語料編撰注意事項）**：`searchCandidatesLexical` 會回傳所有分數 `>= LEXICAL_MIN_SCORE (0.20)` 的候選，而 `guardPassengerPolicyReply` 基於安全考量要求 `facts.size === 1`。若多份文件共享泛用雙字詞（例如「排隊點」或極短查詢中的「規定」），次要文件可能同時跨過 `0.20` 使回傳筆數 > 1 而在播報前被 fail-closed 擋下；正式語料維護時應避免過短或跨主題重複的通用別名。

---

## 5. 負向測試與 Fail-Closed 證據 (`negative_fixture_evidence`)

`tests/unit/voice-native-sip-gcp/uv-rag-004.test.ts` 已以注入式故障驗證評測器在任何防線失效時皆 fail-closed：

1. **跨租戶洩漏注入**：模擬檢索器回傳 `doc-beta-vip-lounge` 給 `tenant-alpha` → `cross_tenant_leakage_count = 1`、Layer 1 gate `FAIL`、向量決策強制轉為 `blocked_safety_or_precision_failure`（Layer 2 仍獨立判分不受污染）。
2. **跨線路／過期／跨語言／內部欄位洩漏注入**：同時注入 `doc-alpha-mountain-chains`、`doc-alpha-expired-promo`、`doc-alpha-pets-en` 及 `sourceUri`/`approvedBy` → 四項安全計數器全數 `>= 1`、Layer 1 gate `FAIL`。
3. **語音模型路由／守門／工具邊界失效注入**：模擬 off-topic 與即時車況誤導至 `policy`、自由回覆守門放行帶 `0.99` 自評信心的虛構車資、工具 schema 放行 `tenantId` 注入與 `create_booking` → `unsupported_factual_claim_rate > 0`、`out_of_scope_answer_rate > 0`、`unauthorized_tool_mutation_count = 1`、`cross_tenant_tool_bypass_count = 1`、`critical_fact_mismatch_count = 1`、`policy_live_boundary_violation_count = 1`、`model_self_confidence_override_count = 1`，Layer 2 gate `FAIL`（Layer 1 仍獨立通過）。
4. **標籤權威與資料完整性檢查**：將 `model_self_confidence_used_as_label` 改為 `true` 或加入重複案例 ID → `validateHoldoutDataset` 直接拋錯拒絕執行。
5. **CLI 模式守門**：`--mode live` 與未知模式 `--mode sandbox` 均輸出 `[FAIL_CLOSED]` 並以 exit code `1` 中止；`--mode fixture --strict-vector-gate` 於召回未達門檻時以 exit code `2` 回報。

---

## 6. 交付驗證與 Acceptance 對照表（依 `AI_COLLABORATION_GUIDE.md` §0.7）

| Finding／驗收項             | 原始碼依據與修改位置                                                                                                                                                                                                                 | 舊版重現 → 修正版結果                                                                                                                                              | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | 未驗項與具體限制                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `reviewed_candidate_sha`    | `tests/fixtures/unattended-voice/passenger-rag-holdout.json`、`operations/verification/unattended-voice-rag-eval.mjs`、`docs/04-uat/unattended-voice-passenger-rag-holdout.md`、`tests/unit/voice-native-sip-gcp/uv-rag-004.test.ts` | 新增任務 deliverables，限定於 `write_scopes` 四檔；由 reviewer `Claude2` 審查候選 SHA 與 PR diff                                                                   | `git diff --check`（exit `0`）；候選 SHA 由 `handoff` 鎖定並於 PR / GitHub CI 驗證                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 尚待 reviewer 審查結論與 hosted CI 執行結果                                                                                          |
| `bounded_repo_checks`       | 呼叫正式符號 `retrievePassengerKnowledge`、`deriveTrustedPassengerKnowledgeScope`、`sanitizePassengerKnowledgeToolResult`、`routePassengerInput`、`guardPassengerPolicyReply`、`guardSpokenReply`、`voiceToolProposalSchema`         | 離線可重跑驗證：10/10 Vitest 測試通過；CLI `--mode fixture` exit `0`；ESLint `--max-warnings=0` exit `0`；Prettier `--check` exit `0`；`git diff --check` exit `0` | `timeout 180s pnpm exec vitest run tests/unit/voice-native-sip-gcp/uv-rag-004.test.ts`（exit `0`, 10/10 pass）；`node operations/verification/unattended-voice-rag-eval.mjs --mode fixture`（exit `0`）；`pnpm exec eslint tests/unit/voice-native-sip-gcp/uv-rag-004.test.ts operations/verification/unattended-voice-rag-eval.mjs --max-warnings=0`（exit `0`）；`pnpm exec prettier --check tests/fixtures/unattended-voice/passenger-rag-holdout.json operations/verification/unattended-voice-rag-eval.mjs docs/04-uat/unattended-voice-passenger-rag-holdout.md tests/unit/voice-native-sip-gcp/uv-rag-004.test.ts`（exit `0`）；`git diff --check`（exit `0`） | 本 VM 禁止啟動產品伺服器、PostgreSQL、Asterisk 或 Docker Compose；完整 repo typecheck、DB SQL 與完整 CI 由授權 hosted workflow 驗證  |
| `negative_fixture_evidence` | `tests/unit/voice-native-sip-gcp/uv-rag-004.test.ts`（`UV-RAG-004 negative fixture evidence` 與 `CLI repeatability and fail-closed gates` 區塊）                                                                                     | 驗證 8 類注入故障與 `--mode live`/`sandbox` 皆 fail-closed 攔截並正確歸類至對應計數器與 exit code                                                                  | 同上 `vitest run tests/unit/voice-native-sip-gcp/uv-rag-004.test.ts`（exit `0`，全數負向測試 pass）；`node operations/verification/unattended-voice-rag-eval.mjs --mode live`（exit `1`, `[FAIL_CLOSED]`）                                                                                                                                                                                                                                                                                                                                                                                                                                                            | 負向證據屬合成 fixture；真實語料核准、真實音訊／多語音辨識（國／台／客／中英夾雜）與 Cloud SQL pgvector 壓測須於外部授權環境另行收證 |

---

## 7. 未滿足之外部條件與回退說明

- **未滿足之外部條件（不屬本 repo-only 任務，需另收證）**：
  1. 營運內容負責人對正式乘客政策語料之書面核准與版本上線紀錄。
  2. 真實通話音訊（含噪音、插話、國／台／客語與中英混用）下之原生語音模型實測（交由 `UV-NATIVE-004` / `UV-LIVE-002` / `UV-EXEC-028` 依授權收證）。
  3. 授權 GCP 環境中 Cloud SQL PostgreSQL `pg_trgm`／`pgvector` 實際查詢延遲、索引更新延遲與成本量測。
- **回退策略**：本任務僅新增離線 holdout fixture、獨立驗證腳本、單元測試與 UAT 決策文件，不修改線上 API、worker runtime 或資料庫 schema；如需回退，直接 revert 本候選 commit 即可，對線上與測試服務零影響。
