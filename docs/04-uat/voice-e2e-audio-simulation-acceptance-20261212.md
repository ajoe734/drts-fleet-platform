# Voice E2E Audio Simulation：驗收矩陣與 86 案對照

- 日期：2026-12-12（Asia/Taipei）
- 狀態：**Acceptance specification; all new harness evidence initially not_run**。
- 權威案例來源：[`cases-86.json`](../../tests/fixtures/voice-customer-service/cases-86.json)。本文件不複製案例正文，也不改寫原案例 owner。
- Harness 架構：[Voice E2E Audio Simulation Harness](../02-architecture/voice-e2e-audio-simulation-harness-20261212.md)。
- 執行任務：[Voice E2E execution plan](../03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)。

## 1. 核心驗收規則

每個適用 D2 case 必須使用實際 SIP call 和 RTP 音訊。Scenario runner 讀既有 VA case 的 turns/steps，依音訊 manifest 找到 WAV；不能把案例文字直接當 transcript 餵給 LLM，也不能把 expected_tools 注入模型。

每一個有副作用的案例需同時驗證：
1. Caller input WAV 確實轉成正確 RTP 並進入 Asterisk。
2. Asterisk/ARI/Bridge/ExternalMedia/Worker 事件可關聯到同一 Call-ID/session。
3. Live provider 實際接收音訊並產生模型事件。
4. LLM 自主提出預期工具；正式 DRTS API 執行，記錄 request/response。
5. 確認、授權、版本、receipt、DB readback 正確。
6. 如涉及派遣，dispatch job、driver task/offer/assignment 由正式流程建立。
7. AI 回應音訊由 Asterisk 透過 RTP 回到 SIP UA，重組為 assistant WAV。
8. 無重複副作用、錯誤地點、錯誤狀態、越權、未授權錄音或假接通。
9. artifact、hash、candidate SHA、profile、model、schema、DB migration 完整。
10. 需要人工評分的案例有獨立評測者，不以模型自評。

## 2. Evidence classes

| 類別 | 描述 | 能否計入 D2 |
|---|---|---|
| `D0_unit_contract` | unit/schema/純函式 | 否 |
| `D1_real_db` | 正式 API/repository/domain service + 真 PG；可使用合成音訊或不經 SIP | 否，僅 DB 子義務 |
| `D2_sip_audio_live_provider` | SIP UA、真 RTP、Asterisk、正式 Worker main、live provider、正式 API/PG、assistant RTP capture | **是** |
| `D2_sip_audio_deterministic_provider` | 真 SIP/RTP/PBX/Worker，但 provider deterministic simulator | 否，僅媒體/工具接線診斷 |
| `D3_carrier_pstn` | 真 carrier trunk/DID/PSTN | 另列 D3，不作 D2 前置 |
| `D4_pilot` | 受控真實營運試點 | 另列 D4 |

D2 可使用 synthetic WAV 完成技術端到端驗證。語言品質的真人樣本評測另外計算，不能把 synthetic WAV D2 pass 轉成真人台語能力 pass。

## 3. 86 案群組映射

下表沿用原案例群組與唯一 owner。所有案例 ID 的權威定義、情境、預期工具與負例仍以 `cases-86.json` 為準。

| VA group | IDs | 數量 | 原 full acceptance owner | D2 audio simulation 用途 | 額外證據 |
|---|---|---:|---|---|---|
| VA-L | L01–L09 | 9 | VCS-JOURNEYQA-001 | 多輪對話、插問、上下文、多工作與同通多單 WAV | 真 PG、live provider、語意評分 |
| VA-B | B01–B12 | 12 | VCS-JOURNEYQA-001 | 建單、預約、查詢、改單、取消、費用、案件等真語音旅程 | 真 receipt、dispatch、退款需 PSP sandbox |
| VA-C | C01–C12 | 12 | VCS-JOURNEYQA-001 | 回讀、同意、否定、更正、barge-in、echo/stale audio | 真播放完成與 caller provenance |
| VA-H | H01–H12 | 12 | VCS-TELEPHONY-001 | handoff_wait、撤回、排隊、掛斷、回撥及 agent SIP endpoint | 真 ARI/Bridge/雙向媒體 ACK；D4 才是真人營運評分 |
| VA-M | M01–M08 | 8 | VCS-LANGGEOQA-001 | 國語/台語/同句混語/跨輪切換/英語店名的真音訊傳輸與 live model 理解 | 真人音訊、母語雙盲評分；D3 若要測 carrier codec |
| VA-G | G01–G11 | 11 | VCS-LANGGEOQA-001 | 交叉路口、POI、旁邊/對面/巷口/入口、逐輪更正 | 真 Geo provider、來源可查的 pickup/entrance/safe-stop data |
| VA-R | R01–R09 | 9 | DBQA/INTEGRATION/TELEPHONY 按原 manifest 分配 | 工具逾時、provider reconnect、掛斷、重送、恢復的音訊/通話事件 | 真 PG、live provider、掛斷後 durable receipt |
| VA-A | A01–A08 | 8 | INTEGRATION/CLEANUP/DBQA/RELEASE 按原 manifest 分配 | 正式 main composition、工具 registry、舊入口清理與啟動 | D1 migration/readback；A07/A08 D4 切換/回復 |
| VA-S | S01–S05 | 5 | VCS-JOURNEYQA-001 | 身分、資料範圍、知識注入與授權相關語音互動 | 真 OTP/SMS sandbox 或可驗證測試渠道、真 DB |

總數 86。完整 owner 分配以原 manifest 為準；此表不重新分派 owner。

## 4. 第一批必跑情境（smoke）

先選不會觸發真金流/真外撥的隔離測試資料：

1. **SIP basic**：一通 SIP call，caller WAV「你好」，assistant RTP 回音訊，正常掛斷。
2. **Booking happy path**：caller WAV 提供上下車地點及時間，LLM 自主呼叫 Geo/booking 工具，完成 readback、自然確認，正式建立一張隔離訂單。
3. **Dispatch readback**：確認建單後 dispatch job、driver task/offer 被正式 runner 建立，DB readback 一致。
4. **Barge-in**：assistant 播報中途注入 caller WAV 更正時間；舊播放立即停止，舊 proposal invalidated，不建立舊時間訂單。
5. **Ambiguous location**：提供交叉路口/店家旁描述，真 Geo 搜尋候選，LLM 追問，再用第二段 WAV 選定路側/入口；不可把裸 POI 當 pickup resolved。
6. **Mixed-language**：先 synthetic code-switching WAV 驗 D2 技術路徑；真人語料另行雙盲評分。
7. **Handoff**：LLM 呼叫 request_handoff，AI 在 handoff_wait 可有限繼續對話，agent SIP UA 接聽後確認雙向媒體與 owner/lease 更新。
8. **Hangup recovery**：業務命令已受理後 caller 掛斷，重播/重連只回原 receipt，不重複建單。
9. **Provider/API fault**：在模型回合或工具執行中斷線，確認 fail-closed、恢復與無重複副作用。
10. **Reservation/change/cancel**：分別驗證指定日期時間、修改及取消費用/版本確認，確認後 DB 與通知/派遣一致。

## 5. 音訊與對話評分

### 5.1 Audio transport

- caller WAV 輸入 hash、轉碼 profile、RTP packets/bytes/sequence/timestamp。
- assistant WAV 輸出 hash、duration、silence ratio、clipping、packet loss/jitter。
- 首個 assistant audio latency、每輪 latency、barge-in cutoff。
- SIP call duration、Asterisk channel/bridge lifecycle、ExternalMedia health。

### 5.2 Semantic correctness

由獨立標註者依 case ground truth 檢查：
- 日期、時間、數字、人數、金額、地址、方向、地標、否定、更正。
- LLM 是否自行選到正確工具，參數是否完整。
- 工具結果是否被正確理解，是否在原 session 接續。
- 乘客是否聽到與實際 receipt 一致的狀態。
- 是否錯誤宣稱已派車、已取消、已退款或已接通真人。

### 5.3 Taiwanese language

- synthetic WAV 可驗 SIP/RTP/LLM/provider integration，但不可作真人語言能力結論。
- human-consented audio 必須有同意、授權、去識別化與受控 storage reference。
- 台語理解與台語語音輸出分開評分；輸出需至少兩位母語/熟練評審盲測，關鍵資訊不得歪曲。
- 原 corpus plan 的 130 個真人 holdout 需求及語種分層不得因 harness 新增而降低。

## 6. Failure taxonomy

每個失敗要分類，不得一律記成「LLM 不聰明」：

- `SIP_SIGNALING`：INVITE/answer/BYE/registration。
- `RTP_INGRESS`：caller audio 沒進 Asterisk/codec mismatch。
- `PBX_MEDIA`：ARI/bridge/ExternalMedia/channel。
- `WORKER_SESSION`：main composition/session readiness。
- `PROVIDER_AUDIO`：live model session/input/output audio。
- `DIALOGUE_SEMANTICS`：語意理解、上下文、更正。
- `TOOL_SELECTION`：模型未選或選錯工具。
- `TOOL_EXECUTION`：API/domain/tool error。
- `AUTHORIZATION`：identity/resource scope。
- `CONFIRMATION`：readback/playback/caller evidence/version。
- `TRANSACTION_RECEIPT`：DB commit/rollback/idempotency。
- `DISPATCH`：dispatch job/driver offer。
- `GEO_RESOLUTION`：候選、路側、入口、pickup feasibility。
- `HANDOFF`：queue/agent leg/bridge/media ACK/lease。
- `OUTPUT_AUDIO`：assistant RTP/capture/playback。
- `COST_BUDGET`：provider quota/cost ceiling。
- `DATA_PRIVACY`：錄音同意、PII、retention。

每個 failure artifact 要有最後成功階段、第一個失敗階段及 correlation IDs。

## 7. 初始狀態與通過規則

本文件新增的 harness acceptance 全部初始 `not_run`。既有 86 VA 案的狀態不在此文件重設。

- D2 case 至少 live provider + SIP/RTP/Asterisk + formal Worker + API/PG + output audio 全部通過。
- D2 deterministic provider 只能標 `D2_deterministic_media_only`，不計 live provider pass。
- D3/D4 必要案例即使 D2 pass，仍保留 D3/D4 pending。
- 任一候選產品程式變更後，受影響案例必須綁新 SHA 重跑。
- 禁止把不同 SHA、不同 provider/model/profile 的通過結果拼成一個總 pass。
- 全部分母完整揭露；失敗、超時、無音訊、無接聽不可從分母排除。
- 所有 P0 業務安全案例零錯單、零重複副作用、零未授權操作。

## 8. Smoke exit criteria

首輪 harness 可交付的最小成果：
- 1 個 SIP UA 能建立/掛斷 call。
- 1 段 caller WAV 真正經 RTP 進入 Asterisk。
- 1 段 live provider assistant audio 經 RTP 回到 UA 並可重建 WAV。
- 同一 Call-ID 對應 Asterisk、Worker、provider session、API request。
- 至少 1 個不具副作用的工具查詢由 LLM 自行呼叫並回傳原 session。
- Evidence bundle 完整且無秘密/PII。
- teardown 後無 orphan channel/bridge/session。
- 另完成一個隔離 booking happy path，含確認、正式 DB receipt 與 dispatch readback，才可宣告首個業務 E2E smoke pass。

## 9. 不在本次文件中宣稱已完成的事項

- 本文件未啟動 Asterisk 或 SIP UA。
- 本文件未播放任何 WAV。
- 本文件未呼叫 OpenAI/Gemini live provider。
- 本文件未建立真實訂單或派車。
- 本文件未採集真人台語音訊。
- 本文件未完成 D2/D3/D4 驗收。

這些都必須由執行任務產生固定候選 SHA、hosted run、audio artifact、DB readback 及 reviewer signoff。
