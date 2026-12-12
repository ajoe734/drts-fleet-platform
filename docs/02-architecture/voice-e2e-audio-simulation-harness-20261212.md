# DRTS Voice E2E Audio Simulation Harness

- 日期：2026-12-12（Asia/Taipei）
- 狀態：**Proposed / implementation specification**；本文件是下一階段工程規格，不代表 harness 已實作或已執行。
- 目標 repo：`ajoe734/drts-fleet-platform`
- 產品架構依據：[持續對話式 AI 語音客服目標架構](target-voice-customer-service-architecture.md)、[工具契約](target-voice-dialogue-and-tool-contracts.md)、[多語言與對話式地理定位](target-voice-multilingual-and-conversational-geo.md)。
- 既有驗收依據：[86 案驗收規格](../04-uat/target-voice-customer-service-acceptance.md)、[86 案 fixtures](../../tests/fixtures/voice-customer-service/cases-86.json)、[評測協定](../04-uat/voice-customer-service-evaluation-protocol.md)。

## 1. 決策摘要

本專案必須建立可重複執行的 **SIP/PBX audio-injection end-to-end harness**。測試輸入是預錄 WAV/PCM 或受控產生的音訊片段，透過 SIP user agent 建立真實 SIP call，將 RTP 音訊送進 Asterisk；Asterisk 依正式 Stasis/ARI/Bridge/ExternalMedia 路徑連接 Voice Media Worker；Worker 使用真正設定的 OpenAI Realtime 或 Gemini Live provider；模型提出的工具由正式 DRTS API 執行；最後由 SIP user agent 擷取回程 RTP，產生 AI 輸出音訊及完整事件證據。

**不得把直接呼叫 Voice Worker class、直接呼叫 API tool endpoint、文字 transcript 注入、mock provider 或記憶體狀態機，稱為本規格的端到端音訊驗收。**這些可作較低層測試，但必須標為 D1/unit/component，不得取代本規格 D2。

本規格也不要求先有 carrier PSTN。隔離測試網路中的 SIP UA ↔ Asterisk ↔ Worker ↔ live model ↔ DRTS API/DB，足以驗證主要語音產品流程。真實電信商 trunk、DID、carrier codec/interconnect 才屬額外 D3 telephony acceptance。

## 2. 測試層級與證據分類

| 層級 | 路徑 | 可證明事項 | 不可宣稱 |
|---|---|---|---|
| D0 | schema、unit、純函式 | 契約與單元邏輯 | 完整通話 |
| D1 | 真 API/正式 repositories/真 PostgreSQL，音訊或模型可替身 | 業務交易、資料一致性、故障恢復 | live model speech-to-speech |
| **D2-Audio-SIP** | **真 SIP UA + 真 Asterisk + 真 RTP WAV injection/capture + 真 Voice Worker + live native provider + 正式 API/DB** | **不依賴 PSTN 的完整語音服務與業務流程** | carrier PSTN 品質或實際乘客營運 |
| D2-Geo/Language | D2-Audio-SIP + 真 Geo provider/有來源的場域資料 + 人工評分音訊 | 混語理解、位置消歧、可接送點流程 | 未採集的真人語料品質 |
| D3 | D2 + carrier SIP trunk/PSTN/DID | 電信網路、carrier codec、真實線路及路由 | 大規模營運穩定度 |
| D4 Pilot | D3 + 受控乘客/司機/客服試點 | 營運流程、服務品質、成本 | 未經觀察的全面正式營運 |

D2-Audio-SIP 是本次新增的必要工程驗收層。每個案例必須標明其實際證據層級。任何 mock、fixture、TTS 產生的測試輸入都不得偽裝成真人音訊；但 synthetic WAV 透過真實 SIP/RTP/Asterisk/Live provider 的完整路徑，仍可作 D2 合成語音技術驗收。

## 3. 目標拓樸

```mermaid
flowchart LR
  subgraph Test["隔離 E2E 測試網路"]
    Corpus["WAV Corpus / Scenario Runner"]
    UA["SIP UA / RTP Injector + Capture"]
    PBX["Asterisk 22.12 / PJSIP / ARI"]
    Worker["DRTS Voice Media Worker"]
    Model["OpenAI Realtime 或 Gemini Live"]
    API["DRTS API / Tool Gateway"]
    DB[("PostgreSQL + PostGIS")]
    Dispatch["既有派遣 / Driver Task"]
    Evidence["Evidence Collector"]
    Corpus --> UA
    UA <-->|SIP + RTP| PBX
    PBX <-->|ARI / Bridge / ExternalMedia| Worker
    Worker <-->|Native audio + tool events| Model
    Worker <-->|authenticated API| API
    API <--> DB
    API --> Dispatch
    UA -->|caller/assistant RTP capture| Evidence
    PBX -->|ARI/channel/bridge events| Evidence
    Worker -->|session/tool/audio events| Evidence
    API -->|operation receipts/audit| Evidence
    DB -->|read-only verification| Evidence
  end
```

### 3.1 每一層的真實性要求

1. **SIP UA**：必須真的向 Asterisk 註冊或依測試設定發起 SIP INVITE，建立通話 channel；不能由測試程式直接呼叫 Worker。
2. **RTP**：乘客音訊以真實 RTP packet stream 送入 Asterisk。至少支援 PCMU/G.711 μ-law 8kHz mono 作為基準 profile；其他 codec 另列 profile。
3. **Asterisk**：執行正式載入的 DRTS 所需模組、dialplan/Stasis application、ARI event stream、bridge 與 ExternalMedia；收集 channel、bridge、hangup cause、RTP counters。
4. **Voice Worker**：使用正式 `main()` composition、正式 API client、正式 session/confirmation/handoff state machine。不得用 test-only constructor 代替正式啟動組裝。
5. **Native provider**：D2 必須使用 live OpenAI Realtime 或 Gemini Live。provider 可由 scenario profile 選擇，但不得在同一通測試中偷偷 fallback 到 mock。
6. **DRTS API/DB**：使用隔離測試 tenant/brand/line/service area 及真正 PostgreSQL/PostGIS migrations。工具呼叫走正式 API/authorization/domain services。
7. **派遣**：使用隔離 driver/vehicle supply fixtures，但要由正式 dispatch command/runner 建立 task/offer；不得直接 insert 假派遣結果。
8. **輸出音訊**：SIP UA 擷取 Asterisk 回送的 RTP，重組成 WAV，並保留 packet loss/jitter/codec metadata。只拿模型 event transcript 不算音訊輸出驗證。

## 4. 音訊輸入與 SIP UA 設計

### 4.1 Corpus 格式

每個 audio utterance manifest 至少包含：

- `utterance_id`、`case_id`、`turn_id`、`speaker_id`（去識別）。
- `source_type`: `synthetic_tts` / `human_consented` / `noise_overlay`。
- 授權/同意狀態、資料來源、語言層、口音/語速/噪音層。
- 原始檔 SHA-256、sample rate、channels、sample format、duration。
- 轉碼 profile 及轉碼後檔案 SHA-256。
- 預期語意標籤：日期、時間、地址線索、否定、更正、人數、特殊需求等；此標籤只供評測，不注入 LLM。
- 是否屬 dev_tuning 或 final_holdout；兩者 speaker/script family/recording session 嚴格隔離。

真人音訊及含個資音訊不可提交公開 Git。repo 只存 manifest、去識別摘要及受控 storage URI/hash。synthetic audio 可在受控條件下存放；需明確標註，不得冒充真人樣本。

### 4.2 SIP UA 選型

先盤點現有環境是否已有 SIPp、PJSUA/PJSIP、baresip 或等效 UA；優先重用既有依賴。選型須滿足：

- 能建立/掛斷 SIP call 並收集 SIP response。
- 能以固定 RTP payload/clock rate 注入 WAV。
- 能同步擷取回程 RTP。
- 能在通話中按時間表注入多段語音、靜音、噪音及插話。
- 能在測試時控制 packet loss/jitter/delay（至少可在可控網路層注入）。
- 支援雙向媒體；不能只用 Asterisk dialplan Playback 播放乘客音檔，因那是 PBX 播給乘客，不是乘客 RTP 注入。

建議先做最小 spike 比較：
- SIPp：適合可重複 SIP signaling 與 RTP PCAP replay；檢查雙向媒體 capture、動態 barge-in 能力是否足夠。
- PJSUA/PJSIP 或 baresip：較適合程式化全雙工音訊 callback、播放/錄音與動態插話。
- 若 SIPp 無法滿足同通動態雙向音訊，採 PJSIP/baresip UA 作 media endpoint，SIPp 保留作 signaling/load 工具。
- 不要為測試另建一套產品 PBX；UA 只屬測試 harness。

### 4.3 RTP/PCM 規格

- 基準：PCMU/G.711 μ-law、8,000 Hz、mono、20ms packetization（160 samples/packet）。
- 轉碼必須記錄來源與目標格式、命令/版本、輸入輸出 hash；不得把 16k/24k PCM 當成 8k μ-law 直接送出。
- RTP timestamp、sequence number、SSRC、payload type、packet arrival time 必須可追蹤。
- WAV 需檢查 clipping、空音訊、duration、sample rate、channel count。
- caller 與 assistant 的雙向錄音分軌保存；輸出 WAV 要能回放及由人工評分。

## 5. Scenario Runner 與多輪對話時間線

Scenario Runner 讀取既有 `cases-86.json`，不另創第二份權威案例清單。以 adapter 將每案 `reproducible_inputs.turns_or_steps` 轉成 SIP UA 時間線：

- caller audio：播放指定 utterance WAV。
- silence：等待模型回覆/工具完成，按 case timeout 控制。
- barge-in：在 assistant RTP 正播放時注入新的 caller RTP。
- interruption/drop：掛斷 SIP call，驗證已受理命令的 durable completion/reconciliation。
- network fault：在測試網路施加 jitter/loss/reorder/temporary disconnect。
- provider fault：使用 provider 支援的可控錯誤或測試 proxy 斷線；不得偽造 provider 成功事件。
- human handoff：由隔離 SIP agent endpoint 接聽，雙向傳送音訊並驗證橋接；無真人客服時可用明確標示的 agent simulator endpoint 驗證 PBX 媒體，不得把它算真人服務品質評分。

Runner 不得把 `expected_tools` 當成實際工具呼叫注入。它只能讀取 expected values 供事後 assertion；實際工具 trace 必須由 Worker/API 觀測取得。

### 5.1 等待條件

不得只用固定 sleep。使用可觀測條件與 bounded timeout：
- SIP call answered / bridge created。
- caller RTP frame count 到達預期門檻。
- native session ready。
- assistant RTP frame 開始/停止。
- tool call started/completed。
- DB receipt/dispatch job 出現。
- handoff queue/agent leg/media ACK 到達。
- call teardown 與 cleanup 完成。

每個 wait 記錄開始/結束時間、條件、timeout 與最後觀測值。

## 6. Evidence Bundle

每次 run 產生不可變的 run manifest 與每 case evidence。至少包括：

- repo SHA、candidate ID、DB migration/schema version。
- deployment image digest、Cloud Run revision（若用 hosted worker）、Asterisk binary/package digest、module manifest。
- provider/model/region/API protocol、prompt/tool schema hash、音訊 profile。
- SIP Call-ID、Asterisk channel/bridge IDs、ARI event timeline、RTP packet counters。
- input/output audio SHA-256、受控 storage URI、provenance。
- native provider event timeline（session created、input committed、response started/audio delta/completed、tool call/output）。
- tool execution trace、request correlation IDs、API status、duration。
- confirmation proposal/version、playback-start/end evidence、caller utterance provenance。
- DB readback：task/action/order/case/receipt IDs、versions、dispatch job/offer/assignment。
- handoff queue/agent leg/bridge/media ACK、recording consent/evidence。
- 指標：first assistant audio latency、turn latency、tool latency、barge-in cutoff、packet loss/jitter、call duration、model usage/cost。
- 結果：pass/fail/blocked/not_run、失敗分類、artifact links、reviewer。

不得在 GitHub artifact 或 log 寫入 API keys、OTP、完整電話號碼、未去識別地址或原始個資音訊。Evidence manifest 保存 hash/URI，不保存秘密。

## 7. D2 Gate：什麼才算真正通過

一個 case 的 D2 pass 必須同時滿足：

1. SIP call 由 UA 真正建立，Asterisk 接聽且 channel/bridge 證據存在。
2. 乘客 WAV 以 RTP 進入 Asterisk，音訊格式及 packet counters 正確。
3. 正式 Worker main composition 建立 live native session；provider 身分可驗證，無 mock/fallback。
4. LLM 自己選擇工具；工具由正式 DRTS API 執行，沒有 Runner 注入 expected tool。
5. 需要副作用時，確認證據、proposal version、授權及 transaction receipt 全部正確。
6. 業務結果在真 PostgreSQL 可 read back；涉及派遣時，dispatch job/driver task/offer 也可 read back。
7. AI 回程 RTP 被 UA 擷取並產生可回放音訊；不得只用 transcript 當 output。
8. 失敗/逾時/重連/掛斷案例符合預期，沒有重複交易、幽靈 accepted、錯誤接通或資料外洩。
9. 每案證據完整，固定同一 candidate SHA/profile/config/data version。
10. 有人工語意評分的案例須由獨立評測者完成，不由模型自評。

D2 通過不代表 D3 PSTN 或 D4 pilot 通過；D3/D4 另依原 UV-LIVE-001/002、UV-EXEC-028/029 授權與驗收。

## 8. 隔離與清理

- 每個 run 使用唯一 run ID、tenant/brand/line、DB namespace 或可完整清理的 seed IDs。
- 測試電話號碼採合成號碼或隔離 SIP URI；不得觸發真 SMS/外撥/PSP，除非該 case 明確配置受控 sandbox 並經核准。
- 測試派遣只使用專用 driver/vehicle pool；禁止觸及營運司機。
- 每次 run 後檢查 channel、bridge、ExternalMedia、provider session、DB seed、dispatch offer、recording object 均已結束或按測試保留政策保存。
- 清理工作不得刪除正式業務資料；以 run-scoped ownership 驗證後清理。
- provider budget、併發、速率、最長通話時間及單 run 花費設硬上限；超限立即停止新增 calls。
- 同一 live provider key 不在不同 PR/agent 間共用未隔離 session。

## 9. CI 分層

| CI 類型 | 執行內容 | 是否可在每次 PR 執行 |
|---|---|---|
| Unit/contract | runner、manifest、RTP framing、evidence validator | 是 |
| PBX package | 固定 Asterisk package/module build & verify | 依現有 CI 分區 |
| D1 PG | 正式 migration/repository/transaction | 是，hosted PostGIS |
| D2 SIP+Live provider | 真 Asterisk + SIP UA + live model + API/DB | 排程/手動受控 workflow，需成本預算與 secret |
| D2 offline audio replay | 真 Asterisk/Worker 可搭 deterministic provider simulator；只驗媒體管線，不宣稱 live LLM | 可在 PR CI |
| D3 PSTN | Carrier trunk/DID | 不在一般 PR CI；授權後受控執行 |
| D4 Pilot | 受控營運 | 專案 release gate |

**deterministic provider simulator 只能用於媒體傳輸、故障、RTP framing 測試；不得把它的 LLM 行為或工具選擇結果算成 D2 live provider pass。**

## 10. 與既有設計的關係

- 保留唯一的 86 案 `cases-86.json` 作為驗收權威來源；本 harness 只新增音訊 artifact mapping/runner adapter，不複製一份 VA 案例規格。
- 保留既有 D1 DBQA、工具與 PBX unit suites；D2 補足真實音訊路徑。
- 重用 #3821 固定 Asterisk runtime package、#3813 上游版本/補丁證據、既有 ARI/ExternalMedia/Worker composition、#3752 live provider profile。
- 若現有測試環境禁止啟動 PBX/DB 的工作 VM，則 D2 必須在授權 hosted runner/GCP isolated test project 執行；不能為了方便違反 AGENTS.md。
- 不另建 production voice entrypoint、不改正式對話架構、不引入第二套工具 registry。
- 真實 PSTN 保留為 D3，而不是 D2 的前置條件。

## 11. 非目標

本工作不負責：重新設計 LLM 對話架構、建立新訂單引擎、替換 Asterisk、實際電信商合約、未授權撥打外部電話、真實乘客試點、公開儲存真人音訊。只建立受控、可重複的完整音訊模擬與驗證能力。
