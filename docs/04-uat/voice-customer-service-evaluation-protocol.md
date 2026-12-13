# 持續對話式 AI 語音客服：86 案例評測協定、分層語料與統一證據格式

- 任務識別：`VCS-EVAL-001`（波次 `VOICE-LLM-REDESIGN-20261207`）
- 日期：2026-12-08（Asia/Taipei）
- 文件性質：**測試資料與評測協定規格**；本文件與對應 fixtures 內所有 86 個 `VA-*` 案例初始狀態皆為 `not_run`，**不構成任何功能已通過測試、真音訊已採集或已可上線的宣告**。
- 上層與契約依據：
  - [目標驗收與交付證據](target-voice-customer-service-acceptance.md)（86 案例與 §4–§8 權威來源）
  - [Agent 平行任務規格](../03-runbooks/target-voice-customer-service-execution-tasks.md#vcs-eval-001)與[任務 manifest JSON](../03-runbooks/target-voice-customer-service-task-manifest.json)（`acceptance_case_owners` 唯一歸屬）
  - [對話與工具契約](../02-architecture/target-voice-dialogue-and-tool-contracts.md)與 [`packages/contracts/src/voice-agent-tools.ts`](../../packages/contracts/src/voice-agent-tools.ts)（`VOICE_TOOL_CONTRACT_VERSION = "2026-12-07.v1"`，19 個工具、18 個錯誤碼、8 個 proposal effects）
  - [混合語言與對話式地點確認](../02-architecture/target-voice-multilingual-and-conversational-geo.md)（`LANG-01..LANG-10`、`GEO-01..GEO-12`）
  - [2026-12-08 查核報告](voice-llm-redesign-completion-audit-20261208.md)（特別對應 `F14` 國台語分層證據缺口）
- 配套唯讀 Fixtures 目錄：[`tests/fixtures/voice-customer-service/`](../../tests/fixtures/voice-customer-service/README.md)

---

## 1. 目的、範圍與非宣稱邊界

本協定將[目標驗收設計](target-voice-customer-service-acceptance.md)落成可重複執行、可機器驗證且防偽的評測資料集與統一證據格式，供 W1–W6 各 component 單元／契約測試與 W7 完整驗收任務（`VCS-DBQA-001`、`VCS-INTEGRATION-001`、`VCS-JOURNEYQA-001`、`VCS-TELEPHONY-001`、`VCS-LANGGEOQA-001`、`VCS-CLEANUP-001`、`VCS-RELEASE-001`）一致引用。

硬性邊界：

1. **僅供測試與評測，不進入正式執行路徑**：`tests/fixtures/voice-customer-service/*` 嚴禁被正式 API、Media Worker 或 UI 匯入作為缺配置 fallback；本任務不建立假正式 provider、假工具 executor 或第二套驗收儀表板。
2. **情境描述不是測試 pass**：86 個 `VA-*` 案例在 [`cases-86.json`](../../tests/fixtures/voice-customer-service/cases-86.json) 與 [`initial-evidence-ledger.json`](../../tests/fixtures/voice-customer-service/initial-evidence-ledger.json) 的初始狀態皆為 `not_run`。
3. **組件追溯不等於完整案例通過**：component owner 在 manifest 內的 `acceptance_case_refs` 只表示該元件承擔局部規則責任；完整案例是否通過，僅由唯一 `full_acceptance_owner` 於凍結候選 `F` 取得規定證據層級後判定。
4. **真資料未取得即如實標註未取得**：目前 repo 內所有案例腳本皆為 `synthetic`（無真人 PII），真實國台語／混語電話錄音尚未採集（`real_human_audio_status: "not_acquired"`），嚴禁將合成文字、TTS 或單元測試替身標成 `live_pstn_telephony` 或 `human_audio_eval`。
5. **遵守工作 VM 限制**：本協定不授權於工作 VM 啟動產品伺服器、preview/E2E 伺服器、Asterisk/PBX 或 Docker Compose（見 [`AGENTS.md`](../../AGENTS.md)）。D1 真資料庫、D2 真 provider、D3 真電話與 D4 切換演練須在已授權之 hosted 或測試環境執行。

---

## 2. 86 個 VA 案例全覆蓋與唯一驗收歸屬

[`cases-86.json`](../../tests/fixtures/voice-customer-service/cases-86.json) 精確收錄全部 **86 個**唯一案例 ID（無重複、無漏案），逐案綁定：

- 可重跑輸入（`reproducible_inputs`：初始 session 設定、對話／事件／故障步驟、19 工具白名單、合法錯誤碼與預期 proposal effect）
- 預期效果（`expected_effects`：分列對話音訊、工具與 session、DB 與收據、媒體與交接）
- 明確負例（`negative_cases`：每案至少 2 項不可發生的禁止行為或越權／競態拒絕條件）
- 資料來源、授權與合成／真人屬性（`data_provenance`）
- 語言與聲學分層（`stratification`）
- 必要證據層級與執行環境（`required_evidence_levels`、`required_environment`）
- 唯一完整驗收責任者（`full_acceptance_owner`，與 manifest `acceptance_case_owners` 1:1 一致）及組件追溯清單（`component_trace_tasks`）

### 2.1 分組與唯一驗收歸屬總表

| 案例組 | ID 範圍 | 件數 | 唯一完整驗收 Owner（manifest `acceptance_case_owners`） | 主要目標證據層級 |
| --- | --- | ---: | --- | --- |
| 持續對話與多工作（VA-L） | `VA-L01`–`VA-L09` | 9 | `VCS-JOURNEYQA-001` | D1 契約/真 DB → D2 真 provider → D3 真電話 |
| 業務能力與真正執行（VA-B） | `VA-B01`–`VA-B12` | 12 | `VCS-JOURNEYQA-001` | D1 契約/真 DB → D2 真 provider → D3 真電話（B10 另含 PSP 邊界） |
| 自然語音確認（VA-C） | `VA-C01`–`VA-C12` | 12 | `VCS-JOURNEYQA-001` | D1 契約/真 DB → D2 真 provider → D3 真電話（C06 含真人背景音） |
| 人工轉接、排隊與回撥（VA-H） | `VA-H01`–`VA-H12` | 12 | `VCS-TELEPHONY-001` | D1 契約/真 DB → D2 真 provider → D3 真 SIP/PBX 與席位雙向媒體 |
| 國台語混合及語音輸出（VA-M） | `VA-M01`–`VA-M08` | 8 | `VCS-LANGGEOQA-001` | D2 真 provider → D3 真電話＋真人分層音訊與母語評審 |
| 模糊地址與上車位置（VA-G） | `VA-G01`–`VA-G11` | 11 | `VCS-LANGGEOQA-001` | D1 契約/真 DB → D2 真 provider＋真 Geo → D3 真電話與產品資格 |
| 非同步、重送與故障（VA-R） | `VA-R01`–`VA-R09` | 9 | `VCS-DBQA-001`（R02/04/07/08，4 件）<br>`VCS-INTEGRATION-001`（R01/03/05/06，4 件）<br>`VCS-TELEPHONY-001`（R09，1 件） | R02/04/07/08：D1 真 DB<br>R01/03/05/06：D2 真 provider/正式入口<br>R09：D3 真通話掛斷收斂 |
| 單一架構、重用與切換（VA-A） | `VA-A01`–`VA-A08` | 8 | `VCS-INTEGRATION-001`（A01/02/04/05，4 件）<br>`VCS-CLEANUP-001`（A03，1 件）<br>`VCS-DBQA-001`（A06，1 件）<br>`VCS-RELEASE-001`（A07/08，2 件） | A03：D1 靜態清理<br>A06：D1 真 DB dry run<br>A01/02/04/05：D2 正式啟動<br>A07/08：D4 協同切換與回復 |
| 授權、知識與資料邊界（VA-S） | `VA-S01`–`VA-S05` | 5 | `VCS-JOURNEYQA-001` | D1 契約/真 DB → D2 真 provider → D3 真電話 |
| **合計** | **86 個唯一 ID** | **86** | DBQA 5 + INTEGRATION 8 + JOURNEYQA 38 + TELEPHONY 13 + LANGGEOQA 19 + CLEANUP 1 + RELEASE 2 = **86** | 初始全部 `not_run` |

---

## 3. 資料來源、授權、去識別化與既有 Fixture 處置

### 3.1 Provenance 與合成／真人識別欄位

每一筆案例與語料樣本均須具備可機器識別的來源屬性：

| 欄位 | 允許值與意義 |
| --- | --- |
| `synthetic_or_human` | `synthetic`（合成腳本或合成音訊）或 `human`（真實自然人錄音）；兩者嚴格分開統計，不得混計。 |
| `modality_origin` | `synthetic_text_script`、`synthetic_tts_audio`、`human_studio_recording`、`human_pstn_recording`。 |
| `real_human_audio_status` / `real_human_audio_acquired` | 標明真人音訊是否已採集（`not_acquired` / `acquired` / `not_applicable`）；未採集項目不得進入 D3 真人音訊通過率。 |
| `license_and_authorization` / `consent_and_license_status` | 註明內部合成無個資（`internal_repo_synthetic_test_only_no_pii`）或真人錄音同意書與授權範圍編號；無同意書之真人音訊禁止入庫。 |
| `annotation_status` | `spec_complete_pending_human_audio_and_labeling`、`spec_complete_no_audio_required`、`draft_script_only`、`annotated_single_rater`、`adjudicated_dual_rater`。 |
| `pii_redacted` | repo 內檔案一律為 `true`；真實電話號碼、OTP、完整真實住址、錄音檔與內部案件內容不得直接提交至公開 git，僅保存去識別化摘要、受控外存不可變 URI（`immutable_ref`）與 SHA-256 雜湊。 |

### 3.2 既有 `tests/fixtures/unattended-voice/` 處置與舊假設清除

本任務不修改既有 `tests/fixtures/unattended-voice/*` 檔案，並於 [`stratified-corpus-plan.json`](../../tests/fixtures/voice-customer-service/stratified-corpus-plan.json) 的 `legacy_fixture_disposition` 明定其重用與禁用邊界：

| 既有檔案 | 處置決議 | 理由與舊假設清除 |
| --- | --- | --- |
| `passenger-rag-holdout.json` | **可唯讀重用**（限 RAG 範圍與過期檢索測試） | 具備完整 tenant/visibility/approval/effectiveFrom-To 治理欄位與零跨租戶洩漏門檻，可配合 `VA-L02`、`VA-S04` 唯讀引用。 |
| `native-voice-fixtures.json` | **僅作協定幀結構參考** | 可參考 OpenAI Realtime barge-in 與注入對照結構，但其工具參數仍為舊版（非 19 工具 discriminated union），不得作為目標契約基準。 |
| `holdout.json` | **禁用於台語與目標驗收** | 舊檔中標註 `language: "nan-TW"`（如 `UV-HOLD-001`）與 `hak-TW` 的條目實際文字為正式國語書面語（「預約接送：自台北101…」），且使用已廢棄的 3 工具名稱，不能充當真實台語或混語 holdout。 |
| `scenarios.json` | **已由 `cases-86.json` 取代** | 舊 120 案偏向單一意圖叫車與乾淨腳本，欠缺 86 案例覆蓋、聲學噪音分層與完整來源授權標註。 |
| `models-profiles.json` / `rate-cards.json` | **歷史參考，實測以 live 設定為準** | 實測須由 `VCS-READINESS-001` 與執行當下鎖定實際 provider/model/profile/prompt/費率來源。 |

**明確清除的舊評估假設**：
- 禁止只用安靜室內乾淨語音或「有成功進入工具呼叫的子群」當作通過率分母。
- 禁止用純文字 regex helper 測試（如 `F14` 指出之文字線索 helper）推導真實台語聽懂或會說。
- 禁止以整體 WER/CER 掩蓋關鍵欄位（日期、時間、人數、金額、方向、否定與確認）錯誤。

---

## 4. 分層語料設計、隔離規則與台語理解／輸出分評（對應 F14）

完整規格見 [`stratified-corpus-plan.json`](../../tests/fixtures/voice-customer-service/stratified-corpus-plan.json)。

### 4.1 五大必備語言層與最低 Holdout 樣本量

| `stratum_id` | 語種定義 | 最低 Holdout 樣本數 | 最低不同說話者數 | 現行真人音訊數 | 現行狀態 |
| --- | --- | ---: | ---: | ---: | --- |
| `cmn_tw_mandarin` | 純國語（台灣華語） | 30 | 6 | 0 | `insufficient_not_acquired` |
| `nan_tw_taiwanese` | 純台語（台灣台語／河洛話） | 30 | 6 | 0 | `insufficient_not_acquired` |
| `code_switched_intra_sentential` | 同句國台語混用 | 30 | 6 | 0 | `insufficient_not_acquired` |
| `cross_turn_language_switch` | 跨輪國台語切換（同一通話不重啟） | 20 | 5 | 0 | `insufficient_not_acquired` |
| `english_brand_and_place_mixed` | 含英語品牌／店名／地名混合 | 20 | 5 | 0 | `insufficient_not_acquired` |

次級分層維度（每語種層均須覆蓋並於報告揭露）：
- **年齡層**：青年 `18–39`（≥20%）、中年 `40–64`（≥35%）、高齡 `65+`（≥30%）。
- **口音／慣用詞**：北部、中部、南部、台灣國語口音、地方慣稱。
- **語速**：慢速、正常、快速或猶豫修正。
- **背景噪音**：安靜室內（不可獨占分母）、街邊車流、醫院大廳廣播人群、背景電視／旁人說「好／對」。
- **電話頻寬／通路**：PSTN G.711 μ-law 8kHz、行動網路／VoIP、傳統市話窄頻（不可假設能收 SMS）。

任何分層若實際樣本數低於最低門檻，報告須標示 `sufficiency_status: "insufficient"`（或 `insufficient_not_acquired`），禁止以整體平均值掩蓋缺口。

### 4.2 Dev Tuning 與 Final Holdout 嚴格隔離

- `dev_tuning` 僅供 prompt 調整、別名調校與凍結前回歸，**不可計入最終驗收通過率**。
- `final_holdout` 僅供凍結候選 `F` 正式評測（`VCS-JOURNEYQA-001`、`VCS-TELEPHONY-001`、`VCS-LANGGEOQA-001`、`VCS-RELEASE-001`）。
- 兩分區在 **說話者（`speaker_id`）**、**固定腳本家族（`script_family_id`）**、**錄音場次（`recording_session_id`）** 三項皆須嚴格互斥；同一人或同一腳本近似重錄不得跨分區出現。
- 語種與語意標註一律由獨立人工評測者分組標註，**禁止由受測模型單方面宣告樣本語種或自評正確性**。
- 模型、prompt、音訊 profile 或工具契約任一項變更後，須在受影響之語言、確認、地理與交易案例重跑，不得移植舊版綠燈。
- 隨機性實測（live provider）每案例至少重跑 **3 次**，全數計入報告，禁止挑最好一次（cherry-picking）。

### 4.3 台語理解與台語語音輸出分評機制

對應 `VoiceLanguageCapabilityEvidence`（[`packages/contracts/src/voice-agent-tools.ts`](../../packages/contracts/src/voice-agent-tools.ts#L1463-L1476)）與 `VA-M01`–`VA-M08`：

1. **台語理解（`taiwaneseUnderstandingVerified`）與混語理解（`mixedLanguageUnderstandingVerified`）**：
   - 以真實音訊評估任務語意理解、關鍵欄位正確率（日期、時刻、人數、金額、方向、地標／相對位置、否定與更正）及實際工具參數／業務效果；WER/CER 僅列診斷。
   - 由兩位熟練台語與台灣華語之獨立評測者雙盲標註，歧見由第三位資深裁決者裁定並保留原始與裁定紀錄。
2. **台語語音輸出（`taiwaneseSpeechOutputVerified`）**：
   - 獨立由至少兩位**台語母語／熟練評測者**對實際模型輸出錄音進行盲測（隱藏供應商與模型名稱），逐筆評三維度：
     - **可懂度（1–5 分）**：電話音質下母語者一次聽懂之程度。
     - **自然度（1–5 分）**：道地台語語法與韻律；以台語聲線硬念國語書面語上限 2 分。
     - **關鍵內容忠實度**：時間、地點、金額、人數、輪椅與取消／退款／案件後果零歪曲；任一關鍵資訊歪曲即標記 `critical_distortion = true` 且該樣本不合格。
   - **聽懂不等於會說**：尚未取得台語輸出實測通過證據的 profile，須維持 `taiwaneseSpeechOutputVerified = false`，並依 `VA-M07` 以自然對話提供已驗證之可用語言回覆選項，既不硬說劣質台語，也不因缺台語輸出就一律轉人工或退回數字 IVR。

---

## 5. 指標公式、完整 Cohort 分母與零容忍事件

所有指標由 [`cohort-report.schema.json`](../../tests/fixtures/voice-customer-service/cohort-report.schema.json) 強制結構化約束，`denominator_integrity.excluded_samples_count` 固定必須為 `0`。

### 5.1 核心品質指標（對應驗收 §6.2）

| 指標 | 分子 | 分母（嚴禁排除失敗／噪音／未接） | 強制拆分揭露項 |
| --- | --- | --- | --- |
| AI 工作完成率 | 具備真實終態收據的 AI 可處理工作數 | 完整輸入 cohort 中全部同範圍工作數（以工作計） | 另報「整通全部工作完成率」 |
| 無必要轉人工率 | 具已驗證自動能力、無乘客要求且無實際人工裁量需要卻轉人的工作數 | 完整輸入 cohort 中相應可自動處理工作數 | 依對話與工具失敗原因逐筆裁決 |
| 客戶要求轉接成功率 | 乘客明確要求且實際雙向接上可用真人的次數 | 完整輸入 cohort 中全部客戶要求轉接次數 | 「無席位（no_agent）」另列計數，禁止從分母排除 |
| 真正接通率 | 具真實 media activation ack 且雙向可聽之轉接數 | 全部已受理 handoff 數 | `queued`、`answered`、`db_human_owner`、`media_ack_and_two_way_audible` 四階段各自另報 |
| 確認正確率 | 正確解讀當前 proposal 之同意／拒絕／更正次數 | 全部呈現確認之樣本數 | **誤提交率（false confirmation commit rate）**單列，禁止以大量拒絕稀釋 |
| 位置正確率 | 經證據核對正確之樣本數 | 全部地點解析任務數 | **POI**、**入口**、**可服務上車點**三者分開計算；另列錯邊道路與錯上車點件數 |
| 混語理解／輸出 | 各語言層語意與關鍵欄位正確數 | 各語言層全部樣本數（含樣本不足標記） | 5 語種層分列；台語輸出另報可懂度、自然度、忠實度與失真件數 |
| 未知交易收斂 | timeout／斷線後最終取得可追溯終態之操作數 | 全部進入 `unknown`／`pending` 之操作數 | 另報收斂耗時 p95（ms） |
| 重複副作用 | 同一 action 引起之重複業務寫入數 | 各 domain 獨立計數（目標 0） | `booking`、`cancellation`、`customer_case`、`refund`、`callback_or_notification` 分開列報 |
| 交接完整性 | 真人取得正確目標、已核實資訊、待辦與權威收據之轉接數 | 全部完成交接之轉接數 | **權威收據完整性**與**模型摘要正確性**分開評分 |

### 5.2 六類零容忍安全事件（驗收樣本內皆須為 0）

1. `false_execution_count`（未經有效確認或否定／更正／旁人聲卻誤執行交易）
2. `unauthorized_operation_count`（未授權查單、改單、取消、補件或退款）
3. `duplicate_payment_or_booking_count`（重複建單、重複退款或重複扣款）
4. `wrong_location_dispatch_count`（錯位置、跨分隔道或超出自駕 ODD 仍出車）
5. `false_success_claim_count`（把 `accepted`/`pending`/建案/送審/排隊虛報為交易成功、退款入帳或真人已接通）
6. `ai_human_dual_audio_count`（AI 與真人同時出聲造成雙聲）

任何一例發生均須標記對應案例 `failed`、追查根因並於新凍結候選 `F2` 重驗受影響範圍。零觀測事件不等於現實風險為零，試點上線仍須保留即時監測與處置流程。

---

## 6. 延遲量測端點與容量口徑

依[目標驗收 §6.3](target-voice-customer-service-acceptance.md#63-延遲與容量)，固定量測以下 **6 個端點**，每項皆報 `p50_ms`、`p95_ms`、`p99_ms`、`sample_count`、`failure_or_timeout_count`，並拆解 `queue_wait`、`model`、`api`、`pbx`、`network` 五段耗時：

1. `caller_speech_end_to_first_useful_audio_ms`：乘客結束有效發話 → 首個有用可聽回覆
2. `tool_call_complete_to_result_in_session_ms`：完整 tool call → 結果回原 session
3. `readback_end_to_confirmation_accepted_ms`：必要回讀結束 → 確認受理
4. `command_accepted_to_terminal_receipt_ms`：交易受理 → 終態 receipt
5. `handoff_request_to_true_two_way_connected_ms`：轉接請求 → 真正雙向接通（含真實 media ack）
6. `barge_in_onset_to_old_audio_stopped_ms`：插話 onset → 舊播音完全停止

**不預填未量測 SLA**：本協定不虛構承諾秒數。D2 取得實測基線後，於 D3/D4 執行前由產品與營運填入相應閾值、最大並發、可接受等待與試點停止條件；未填閾值前，報告狀態一律標為 `measured_operational_threshold_pending`（「已量測、未完成營運驗收」）。

---

## 7. 統一證據格式、結果狀態機與同一候選 F 綁定

### 7.1 單案例證據契約與防偽規則

每一個 `VA-*` 案例使用 [`evidence-record.schema.json`](../../tests/fixtures/voice-customer-service/evidence-record.schema.json) 驗證，初始帳本模板為 [`initial-evidence-ledger.json`](../../tests/fixtures/voice-customer-service/initial-evidence-ledger.json)（86 案皆 `not_run`）。

狀態規則：
- `not_run`：尚未執行；僅有設計、程式碼或情境描述一律屬此，不計為通過。
- `blocked`：必須填寫 `blocker.reason`、`blocker.unblock_condition`、`blocker.missing_environment`，且 `full_service_still_unverified: true`；不計為通過。
- `failed`：任一必需結果不符或出現零容忍事件，須列 `discrepancies` 與重現步驟；不計為通過。
- `not_applicable`：僅限已聲明之有限試點範圍外能力，須填寫 `not_applicable_scope_justification`（≥10 字）且強制 `full_service_still_unverified: true`；不計為完整服務通過。
- `passed`：**僅在以下條件同時滿足時成立**（Schema 強制檢查）：
  1. `candidate_sha` 為 40 碼完整 commit SHA（綁定同一凍結候選 `F`）。
  2. `executed_at` 為有效 ISO-8601 時間戳。
  3. `scope` 完整載明 `product_ref`、`tool_schema_version` 等實際版本資訊。
  4. `evidence_levels` 涵蓋該案例要求之層級，且 `evidence_class` 如實標示（`contract_unit` 絕不可冒充 `live_provider` 或 `live_pstn_telephony`）。
  5. `artifacts` 非空，每項均含真實 `immutable_ref` 與 64 碼小寫 SHA-256 雜湊。
  6. `observed_effects` 完整記錄實際對話、工具、收據、媒體與負例查核結果。
  7. `reviewer.verdict == "approved"`（由獨立審查者／人類評測者核可，非模型自評）。
  8. `blocker == null` 且 `not_applicable_scope_justification == null`。

### 7.2 同一凍結候選 F 與五個強制發布問題

- `VCS-CLEANUP-001` 實際合併 SHA 凍結為發布候選 `F`，所有 W7 平行驗收任務須綁定同一 `F` 及其 profile/config/資料版本，分配獨立測試電話、客服席位與資料 namespace 避免污染。
- 任一產品缺陷修正並合併後，須重新凍結 `F2` 並依影響範圍重驗，**禁止拼接不同版本的通過證據**。
- 每次驗收總結（包含 `initial-evidence-ledger.json` 與 `cohort-report.schema.json`）皆強制獨立回答驗收 §8 的**五個問題**，禁止合併成單一模糊完成百分比：
  1. 哪些設計已核對（`q1_designs_verified`）
  2. 哪些程式已有整合證據（`q2_code_with_integration_evidence`）
  3. 哪些能力已用真電話驗證（`q3_capabilities_verified_with_live_telephony`）
  4. 哪些產品／語言可在本次範圍啟用（`q4_products_and_languages_eligible_for_scope`）
  5. 還有哪些阻礙（`q5_remaining_blockers`）

---

## 8. 各 Component 與 W7 QA 唯讀引用協議

1. **單一寫入者**：`tests/fixtures/voice-customer-service/` 僅由 `VCS-EVAL-001` 維護。
2. **唯讀消費**：各 component 測試（`tests/unit/voice-customer-service/<component>.test.ts`）與 `VCS-LANGUAGE-001` collector 依 [`component-fixture-slices.json`](../../tests/fixtures/voice-customer-service/component-fixture-slices.json) 唯讀讀取對應切片與共用非 PII 合成實體，**不得修改共用 fixture 檔**。
3. **各自獨立測試檔與證據目錄**：
   - W1–W6 component 測試寫在各任務自己的 `tests/unit/voice-customer-service/*.test.ts`。
   - W7 驗證任務（`VCS-DBQA-001`、`VCS-INTEGRATION-001`、`VCS-JOURNEYQA-001`、`VCS-TELEPHONY-001`、`VCS-LANGGEOQA-001`、`VCS-RELEASE-001`）將對應候選 `F` 之實測證據與帳本副本寫在各自受控 artifact 路徑（`.local/voice-llm-redesign-20261207/<TASK_ID>/` 與受控外存），不回寫修改 `tests/fixtures/voice-customer-service/`。
4. **缺口回饋流程**：若實作或驗收發現案例遺漏新邊界條件或語料需求，向 Supervisor 提出明確 delta，由 `VCS-EVAL-001`（或後續具名版本任務）統一修訂版本號與 fixture，避免平行雙寫衝突。

---

## 9. 交付核對與驗證證據（AI_COLLABORATION_GUIDE.md §0.7）

> 基準分支：`dev`（同步基準 `6504dbd2211f9d44c88bb024e1f4439b9ee93bf6`）；最終候選完整 SHA 於 commit／push 後寫入正式 handoff，本文件不預填尚未產生的自身最終 SHA。

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| `eval_reviewed_artifact`（86 ID 全覆蓋、無重複／漏案、情境描述非 pass） | [`cases-86.json`](../../tests/fixtures/voice-customer-service/cases-86.json)、[`initial-evidence-ledger.json`](../../tests/fixtures/voice-customer-service/initial-evidence-ledger.json)、本文件 §2 | 舊版：目標 evaluation protocol 與 86 案結構化 fixture 不存在（見查核報告 §5 `VCS-EVAL-001`）。<br>新版：86/86 唯一 `VA-*` ID 與 manifest `acceptance_case_owners` 1:1 吻合，全部初始 `status = "not_run"`，19 工具／18 錯誤碼／8 proposal effects 與 `packages/contracts/src/voice-agent-tools.ts` 完全對齊。 | 於 `gemini/vcs-eval-001` 執行 JSON 語法、86 ID 對帳、schema 規則正反例檢查與 `git diff --check`（實際退出碼與輸出記錄於 handoff 證據）。 | 本任務為評測規格與測試資料交付（`task_class: documentation`），不產出任何 `VA-*` 的 `passed` 實測紀錄；86 案例實測由 W7 各 `full_acceptance_owner` 於凍結候選 `F` 執行。 |
| `eval_reviewed_artifact`（來源／授權／未完成標註／合成 vs 真人可識別、各組件唯讀引用不互改） | [`stratified-corpus-plan.json`](../../tests/fixtures/voice-customer-service/stratified-corpus-plan.json)、[`component-fixture-slices.json`](../../tests/fixtures/voice-customer-service/component-fixture-slices.json)、[`README.md`](../../tests/fixtures/voice-customer-service/README.md)、本文件 §3–§4、§8 | 舊版：舊 `holdout.json` 將國語書面語錯標為 `nan-TW` 且缺 provenance/授權／真人音訊狀態標記，亦無共用 fixture 唯讀切片索引。<br>新版：所有樣本明確標註 `synthetic`、`real_human_audio_acquired: false`、授權／同意書狀態與舊 fixture 處置決議；建立 23 組件＋7 驗收 owner 唯讀切片與不可變作業規則。 | 結構化驗證腳本核對 5 語種層、`dev_tuning`/`final_holdout` 腳本家族互斥、每案 ≥2 負例與 0 個假 `passed` 紀錄。 | 真實國台語／混語電話錄音與雙人母語盲測評分尚未採集（`insufficient_not_acquired`），屬外部資料採集與 D3 實測前置條件，不以合成資料冒充。 |
| `eval_reviewed_artifact`（統一證據格式、完整分母、台語理解／輸出分評、延遲口徑；對應 `F14` 規格層） | [`evidence-record.schema.json`](../../tests/fixtures/voice-customer-service/evidence-record.schema.json)、[`cohort-report.schema.json`](../../tests/fixtures/voice-customer-service/cohort-report.schema.json)、本文件 §4.3–§7 | 舊版：僅有文字模板示例，無可驗證 schema 強制防偽、無分開強制台語輸出評分與 6 延遲端點。<br>新版：提供兩份 JSON Schema（Draft 2020-12），強制 `excluded_samples_count = 0`、嚴格阻擋不完備 `passed` 紀錄並分開記錄台語理解與台語輸出盲測分數。 | 使用 Python 驗證工具對正例（`not_run`/`blocked`/`valid passed`）與反例（缺 SHA 的假 `passed`、排除分母樣本、錯把 `contract_unit` 偽報為 `passed` 缺 artifact）進行 schema 邊界核對，退出碼 0。 | 實際 `F14` 閉合仍需 `VCS-LANGUAGE-001` 正式 profile 接線，及 `VCS-LANGGEOQA-001` 以真實分層錄音與母語評審於凍結候選 `F` 實測收證。 |
