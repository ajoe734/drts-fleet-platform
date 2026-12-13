# DRTS 原生語音叫車、SIP 與 GCP 部署目標架構

> **2026-12-07 目標設計更新：** 本文的「對話入口、工具清單／結果回送、確認與轉接控制權時點」不再作為新版語音客服的設計依據。
> 已確認方向見 [SD-DP-20261207-001](../01-decisions/SD-DP-20261207-001-llm-voice-customer-service.md)，完整設計由[目標架構](../02-architecture/target-voice-customer-service-architecture.md)統一導覽。
> 本文保留為原設計／原驗收的追溯；仍適用的 PBX、交易、去重、資料歸屬與稽核基礎繼續沿用。新文件不表示新版已實作或部署，原有通過紀錄也不等於新目標驗收通過。

- 文件代號：UV-ADR-20261130-001
- 日期：2026-11-30
- 狀態：Proposed；待電信商 handoff、供應商 live API 與端到端驗收
- 基線分支：dev；基線 commit：99cbd71fd0f74755993d2138b49846de9f4543d7
- 本文件是目標設計，不代表 SIP trunk、GCE、模型帳號或正式電話已開通。

## 1. 決策摘要

DRTS 無人語音叫車以原生 speech-to-speech 作為主要對話路徑；不再要求每輪對話必須經過「ASR 完整轉文字 → 文字 LLM → TTS」串行處理。逐字稿仍可作為字幕、客服輔助、搜尋與稽核旁路資料，但不是唯一業務真值。

**目標營運拓樸：**
1. 台灣電信商提供 DID 與 SIP trunk。
2. SIP trunk 接入 GCP Compute Engine 專用 PBX 節點，部署 Asterisk。
3. Asterisk 負責 SIP dialog、RTP/SRTP、DTMF、bridge、電話路由與真人分機轉接。
4. DRTS Voice Gateway 初期與 Asterisk 同機部署，透過 ARI 控制通話、透過 Asterisk WebSocket media channel 收送雙向音訊。
5. Gateway 連接原生語音供應商；第一 live candidate 為 OpenAI Realtime，Gemini Live 保留為後續公平比較候選。
6. DRTS API/Cloud Run 繼續擁有身分、地址、服務資格、訂單、確認、派遣與訂單狀態真值。
7. Passenger RAG 僅提供核准服務知識；即時車況與交易結果必須查 DRTS API。
8. 錄音封存至 private Cloud Storage；資料庫保存索引、manifest、hash、權限與保留資訊。

### 1.1 Asterisk 是否必要、是否需授權

Asterisk 是自行安裝在 GCE VM 的開源 PBX 軟體，不是 GCP 託管服務。一般自架使用不需購買 Asterisk runtime 授權；GCE VM、固定 IP、網路流量、電信 trunk、通話及模型 API 仍會收費。Asterisk GPLv2 的使用/散布義務依實際修改、整合與散布方式評估；商業支援/授權是可選項，正式產品仍應作授權審查。

採 Asterisk 的原因是 DRTS 必須掌握真人轉接、錄音、播放佇列、barge-in、PBX 故障與供應商替換。它不是唯一可行接法。

### 1.2 Provider-direct SIP 與自有 PBX

既有 `docs/04-uat/unattended-voice-candidate-adapter.md` 已記錄 OpenAI Realtime SIP 候選。兩種拓樸都應保留比較：

| 路線 | 路徑 | 優點 | 代價 | 定位 |
|---|---|---|---|---|
| Provider-direct SIP | Carrier SIP → OpenAI Realtime SIP → DRTS webhook/API | 元件少，最快驗證語音模型與 PSTN | PBX 控制、錄音、真人轉接、供應商替換受供應商能力限制 | 隔離 DID 的快速 PoC |
| Self-managed PBX | Carrier SIP → GCE/Asterisk → DRTS Gateway ↔ provider | 電話控制權在 DRTS，模型可替換，集中管理轉接/錄音 | 自行維運 PBX、安全、HA、媒體品質 | **目標營運架構** |

不可只比較接通速度；必須比較真人轉接、雙向錄音證據、插話、模型替換、電信相容性、成本與故障恢復。

## 2. 系統拓樸

```mermaid
flowchart TB
  Caller["乘客 PSTN / 手機 / 市話"] <--> Carrier["台灣電信商 DID + SIP Trunk"]
  subgraph GCP["Google Cloud"]
    subgraph VM["Compute Engine：drts-voice-pbx"]
      Ast["Asterisk：PJSIP / RTP-SRTP / Dialplan"]
      Ari["ARI Controller"]
      Gw["DRTS Voice Gateway：provider session / barge-in / tool bridge"]
      Rec["雙向錄音與 media checkpoint"]
      Ast <--> Ari
      Ast <-->|"本機 WebSocket media"| Gw
      Ast --> Rec
    end
    API["Cloud Run：DRTS API"]
    DB[("Cloud SQL PostgreSQL")]
    RAG["Passenger RAG"]
    GCS[("Private Cloud Storage")]
    Obs["Cloud Logging / Monitoring"]
    API <--> DB
    API <--> RAG
    Rec --> GCS
    Gw -->|"HTTPS + workload identity"| API
    Gw --> Obs
  end
  Model["OpenAI Realtime；後續比較 Gemini Live"]
  Agent["真人客服 SIP 分機／電話"]
  Carrier <-->|"SIP signalling + RTP/SRTP"| Ast
  Gw <-->|"WSS native audio"| Model
  Ast <-->|"SIP transfer"| Agent
```

### 2.1 責任邊界

| 元件 | 擁有責任 | 不得擁有 |
|---|---|---|
| Carrier | DID、PSTN、trunk、CDR、並發通道 | 訂單真值 |
| Asterisk | SIP/RTP、DTMF、bridge、轉接、PBX 錄音 | 地址/資格/派遣判斷 |
| Voice Gateway | call/session binding、provider session、音訊轉換、barge-in、工具協調 | 直接 SQL 寫訂單 |
| Native voice provider | 語音理解、自然回應、工具提議 | 直接建立/修改訂單 |
| DRTS API | 身分、line scope、地址/資格、草稿、確認、receipt、派遣 | 依模型自述判定成功 |
| Cloud SQL | session、draft version、confirmation、receipt、audit | 大型錄音二進位 |
| Cloud Storage | 私有錄音、核准知識文件 | 公開分享 |
| 客服工作台 | 例外承接 | 正常訂單逐筆人工批准 |

## 3. 一通電話流程

1. 乘客撥 DID，Carrier 將 SIP INVITE 送到 Asterisk。
2. Asterisk 驗證可信 trunk peer，套用 inbound dialplan，送入 `Stasis(drts-voice)`。
3. ARI Controller 收到 call event；可信的 trunk/DID 設定決定 line/tenant，不可接受任意 SIP header 作為權限依據。
4. Gateway 向 DRTS API 建立 call session，取得短效、限 callId/lineId/tools 的 capability。
5. Gateway 建立 native voice session，送入受限指令與工具 schema。
6. Asterisk ExternalMedia/WebSocket media 將電話音訊交給 Gateway；Gateway 將 provider 音訊送回 Asterisk。
7. 模型提出工具請求；API 驗證 schema、session、line scope、draft version、capability、rate limit 與政策。
8. 地址/資格查 Geo 與 eligibility；政策查 Passenger RAG；即時車況查 order/dispatch API。
9. API 建立 versioned draft，回讀由後端 canonical fields 產生；乘客確認當前版本後才受理交易。
10. API 回傳 durable receipt，只有讀回成功結果後才能播報「已受理」。受理、派遣中、司機接單、ETA 是不同狀態。
11. 例外時 Asterisk 執行真正 SIP transfer；真人 leg 接通後才移交控制權。
12. 掛斷後 finalize 錄音、上傳 GCS、驗證 generation/hash/manifest。

## 4. 原生語音供應商

Provider abstraction 至少支援 session create/close、雙向 audio frame、可選 transcript side-channel、tool proposal、response cancel、conversation truncate、事件序號、usage、錯誤與 reconnect。

第一 live candidate：OpenAI Realtime；現有 `OpenAiRealtimeFixtureAdapter` 是 fixture，不能視為 live adapter。第二候選 Gemini Live，需實作其音訊格式與事件語意。Claude 消費者 App 的 voice mode 不等於可嵌入 DRTS 的 server API；只有確認存在符合需求的公開 API 後才納入同等比較。

Codec 以 Carrier SDP 與 provider API 實際規格為準。G.711 μ-law/A-law 8 kHz 常見於電話，但不可假設所有 trunk/provider 都相同；必要時 Gateway 做重採樣/轉碼並量測延遲。

公平比較必須使用相同 holdout 音訊、相同 DRTS tools、相同服務政策，測建單正確率、欄位錯誤、超範圍回答、barge-in stop latency、首段可理解音訊延遲、故障恢復與實際帳單。Fixture 的固定 latency/outcome 不可當 live 成績。

## 5. 插話、關鍵播報與確認

原生語音可能邊生成邊播放；事後看 transcript 無法收回已送到電話的錯誤音訊。

- 一般問候/澄清可低延遲串流。
- 地址、人數、時間、費用、資格、readback、交易/派遣結果等關鍵內容，必須先有後端權威資料並通過 output guard；必要時緩衝後播放。
- Barge-in 時先同步清空本地/PBX 待播音訊，再 cancel provider response，按已送達/播放 offset truncate（若 provider 支援），遞增 media generation，並使舊 readback/confirmation 失效。
- `generated`、`sent`、`played`、`recorded` 為不同證據狀態。PBX playback marker 不證明乘客理解或同意。
- 乘客明確確認必須綁定當前 draft version；地址/時間更改後舊確認失效。

## 6. RAG 與即時資料界線

Passenger RAG 使用獨立核准語料，與 Platform Admin Assistant 語料隔離。每筆文件帶 source URI/hash、tenant/line/serviceArea/product scope、language、effective dates、approval status、approver、version、visibility=passenger。先做可信 metadata hard filter，再 lexical+vector hybrid retrieval。無有效來源或來源衝突回傳 no_answer/conflict，不得猜測。

RAG 不回答即時可用車、司機、ETA、個人訂單、付款/實際車資、建單/取消/派遣是否成功；這些必須查 DRTS API。範圍控制由 intent/capability router 與 output guard 雙層執行，不能只靠 system prompt。

## 7. GCP 部署拓樸

| 資源 | 用途 | 部署決策 |
|---|---|---|
| Compute Engine VM | Asterisk + Voice Gateway | 試點單節點；正式至少跨 zone 雙節點 |
| Static external IP + DNS | SIP trunk destination | 由 Carrier allowlist |
| Cloud Run API | 業務 API、工具授權、RAG | 沿用並補接線 |
| Cloud SQL | 交易/通話狀態 | 沿用；評估與台灣語音節點的 RTT |
| Cloud Storage | 錄音與知識原件 | private bucket、retention、audit |
| Secret Manager | SIP/provider credentials | 不進 repo/image/log |
| Artifact Registry | Gateway image | pin image digest |
| Cloud Logging/Monitoring | 通話與媒體觀測 | 不記錄原始秘密/不必要個資 |

試點 sizing 可由 2 vCPU/8 GiB 起始，僅是待壓測假設，非容量承諾。GCE 不需 GPU。Cloud Run 不直接接收 SIP/RTP；現有 voice worker Cloud Run WebSocket 範本可作 HTTP control/media service，但本目標拓樸把 PBX 與長連線音訊控制留在 GCE。需核對現有 workflow 是否已實際部署該 worker，不可由 YAML 存在推定已部署。

正式 HA 要有跨 zone 節點、Carrier primary/secondary route、drain、健康檢查與 callback/handoff。既有 SIP/RTP 通話通常不能無縫遷移，需明訂斷線補救。

## 8. 安全與合規

- SIP signalling 優先 TLS；media 優先 SRTP。若 Carrier 僅提供 RTP，須記錄風險、來源 allowlist、網路隔離與核准。
- SIP/RTP ingress 僅允許 Carrier 公布 CIDR；不得對全網開放 5060/5061/RTP。
- ARI、AMI、SSH、Gateway admin 僅 loopback/private/IAP，不暴露公網。
- Gateway→API 使用 workload identity/短效 ID token；API 再驗證每通 call capability/line scope。
- Secret Manager 保存 SIP/provider secrets；禁止寫入 repo、image、shell history 或 log。
- GCS private、public access prevention、uniform bucket-level access、audit、retention。
- 錄音告知、同意、保存期間、刪除/法律保留、跨境處理需法務/個資政策核准。
- 全域 kill switch 可停止新 AI call、停止 AI 建單並導向真人/回撥。

## 9. 外部驗收與禁止事項

本文件不授權建立 GCP 資源、購買/開通 DID/SIP、啟用付費模型、正式 AI 建單或改變服務政策。每項需另有授權。

Live gate：Carrier SIP INVITE/ACK/BYE；雙向 RTP/SRTP/DTMF；真實 native provider session；插話/停播；工具 scope；draft/confirmation/receipt；雙向錄音及 immutable manifest；真人 SIP transfer；故障恢復；並發容量與成本。未通過的能力保持關閉。

## 10. 官方參考

- Asterisk: https://docs.asterisk.org/
- ARI: https://docs.asterisk.org/Configuration/Interfaces/Asterisk-REST-Interface-ARI/
- WebSocket Channels: https://docs.asterisk.org/Configuration/Channel-Drivers/WebSocket/
- External Media: https://docs.asterisk.org/Development/Reference-Information/Asterisk-Framework-and-API-Examples/External-Media-and-ARI/
- OpenAI Realtime: https://developers.openai.com/api/docs/guides/realtime
- OpenAI Realtime SIP: https://developers.openai.com/api/docs/guides/realtime-sip
- Gemini Live: https://ai.google.dev/gemini-api/docs/live
- GCP Compute Engine: https://cloud.google.com/compute/docs
- Cloud Run WebSockets: https://cloud.google.com/run/docs/triggering/websockets
