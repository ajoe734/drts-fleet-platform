# DRTS 原生語音 + SIP + GCP 實作拆解與既有 UV 任務對齊

> **2026-12-07 目標設計更新：** 本文的「語音產品目標、工具／對話控制、切換與功能完成定義」不再作為新版語音客服的設計依據。
> 已確認方向見 [SD-DP-20261207-001](../01-decisions/SD-DP-20261207-001-llm-voice-customer-service.md)，完整設計由[目標架構](../02-architecture/target-voice-customer-service-architecture.md)統一導覽。
> 本文保留為原設計／原驗收的追溯；仍適用的 PBX、交易、去重、資料歸屬與稽核基礎繼續沿用。新文件不表示新版已實作或部署，原有通過紀錄也不等於新目標驗收通過。

- 文件代號：UV-PLAN-20261130-004
- 狀態：Proposed execution plan；須經架構審查後納入正式 task board
- 基線：dev @ 99cbd71fd0f74755993d2138b49846de9f4543d7
- 架構：[UV-ADR-20261130-001](../02-architecture/voice-native-sip-gcp-architecture-20261130.md)
- 部署：[UV-RUN-20261130-002](voice-sip-trunk-gcp-provisioning-runbook-20261130.md)
- RAG：[UV-ADR-20261130-003](../02-architecture/voice-rag-and-dialogue-governance-20261130.md)

> 本計畫將 11/30 新決策對齊既有 UV-EXEC 任務，不另造平行叫車交易系統。尚未修改正式 manifest/task board，不代表任務已派工、外部門檻已通過或資源已建立。

## 1. 必須統一的架構決策

既有 SD v0.2 §3.1 以 TWM ASR + 文字 LLM + TWM TTS 為參考基線，OpenAI Realtime/Gemini Live 為替代候選；本次方向改為 native speech-to-speech primary。正式修改 SD 與 manifest 前，reviewer 應確認：

1. Native audio 是主要 live path；ASR transcript 只作可選 side-channel，不作每輪必經控制鏈。
2. 第一 live adapter 候選 OpenAI Realtime；既有 adapter 是 fixture，不可宣稱 live。
3. 電話控制目標採 GCE/Asterisk PBX + DRTS Voice Gateway；Provider-direct SIP 保留為隔離 PoC 對照。
4. GCE/PBX 不持有訂單真值；工具仍經 DRTS API、line scope、capability、draft version、confirmation 與 idempotency receipt。
5. Passenger RAG 是新增 read-only 工具，與 Platform Admin Assistant corpus 隔離。
6. GCS 是目標錄音儲存；現有 S3 adapter 不等於 GCS adapter 已完成。
7. 正常叫車仍由 AI 完成，不新增正常訂單逐筆真人批准。

## 2. 既有 UV 任務對齊

| 任務 | 原責任 | 本次補充 | 外部 gate |
|---|---|---|---|
| UV-EXEC-008 | CTI adapter/媒體 worker | Carrier SIP、Asterisk ARI controller、chan_websocket media transport；分離 SIP signalling/RTP media | Carrier 資料 |
| UV-EXEC-009 | 本地停播、media fence | PBX playback flush、media generation、provider cancel/truncate、實際播放 offset | fixture 可先做 |
| UV-EXEC-010 | 雙向錄音與 checkpoint | PBX 雙向錄音、segment sealing、GCS generation/hash、建單前 checkpoint | GCS live credentials |
| UV-EXEC-011 | TWM ASR/TTS/語言路由 | 改為 native audio primary；transcript/ASR optional side-channel；逐語言驗證 | live provider + PSTN |
| UV-EXEC-012 | 對話引擎與工具閘道 | provider event/tool proposal 正規化；不得直接 mutation | fixture 可先做 |
| UV-EXEC-014/015 | 回讀確認、建單、receipt | 維持既有 gate；加入 native audio 播放證據及 barge-in invalidation | 真實媒體 |
| UV-EXEC-017 | 真人轉接 | Asterisk SIP transfer、agent answer、control ownership、busy/no-answer/callback | 客服 SIP endpoint |
| UV-EXEC-023 | 媒體部署與回退 | 區分 Cloud Run control-plane 與 GCE PBX/media-plane；GCE provision/deploy/drain/rollback | GCP 權限 |
| UV-EXEC-026 | 原生語音候選 adapter | fixture/live 分離；實作 provider session/audio/tool/cancel/truncate/usage/errors | Provider key |
| UV-EXEC-027 | 供應商/營運準備盤點 | Carrier handoff questionnaire：DID、並發、codec、TLS/SRTP、transfer、billing | 唯讀可做 |
| UV-EXEC-028 | PSTN/語言/轉接/容量驗收 | GCE Asterisk test DID、RTP/SRTP、DTMF、native provider、barge-in、GCS、SIP transfer | 測試授權 |
| UV-EXEC-029 | Pilot/回退 | PBX failover/drain/rollback、值班與 kill switch | 營運核准 |

### 2.1 新增 Passenger RAG 工作包

建議暫用 ID：UV-RAG-001（正式登錄前先檢查衝突）。

- Corpus governance：核准/撤回/有效日期/line/product/service area/language。
- Retrieval：metadata hard filter + lexical/vector hybrid；先用 PostgreSQL full-text 建可測版本，pgvector 是否必要由 holdout evidence 決定。
- API tool：read-only search_service_knowledge；scope 從 authenticated call session 取得，模型不可傳 tenant/line scope。
- Answer guard：evidence id/version binding、no-answer/conflict/out-of-scope、離題與敏感資料拒答。
- Tests：過期規則、跨 line、無答案、政策衝突、prompt injection、RAG 誤答即時車況。

### 2.2 新增 GCE/Asterisk 工作包

建議暫用 ID：UV-PBX-001（正式登錄前先檢查衝突）。

1. Infrastructure：GCE VM、static IP、service account、firewall allowlist、Secret Manager、DNS；IaC 優先，先唯讀盤點，禁止覆蓋。
2. PBX：Asterisk supported release、PJSIP trunk、ARI、Stasis dialplan、RTP range、TLS/SRTP、DTMF、OPTIONS qualify。
3. Media bridge：ARI bridge/ExternalMedia/chan_websocket、codec adaptation、call correlation。
4. Human handoff：SIP transfer、agent answer、control ownership、busy/no-answer/callback。
5. Operations：health/readiness、drain、logs/metrics、patching、backup/restore、failover test。

GCE 2 vCPU/8 GiB 僅為試點 sizing 假設，非容量保證；不配置 GPU。正式 HA 至少跨 zone，且 Carrier 須支援 secondary SIP destination 或等效路由。

## 3. 依賴與波次

```mermaid
flowchart TD
 A["Architecture review / update SD"] --> B["UV-EXEC-027 carrier readiness"]
 A --> C["UV-PBX-001 GCE/Asterisk"]
 A --> D["UV-RAG-001 Passenger RAG"]
 C --> E["UV-EXEC-008 SIP/ARI/media"]
 E --> F["UV-EXEC-009 media fence"]
 F --> G["UV-EXEC-026 live native provider"]
 D --> H["UV-EXEC-012 dialogue/tool governance"]
 G --> I["UV-EXEC-010 recording + GCS"]
 H --> J["UV-EXEC-014/015 confirmation + receipt"]
 I --> J
 J --> K["UV-EXEC-017 SIP handoff"]
 B --> L["UV-EXEC-028 PSTN acceptance"]
 G --> L
 K --> L
 L --> M["UV-EXEC-029 controlled pilot"]
```

### Wave 0 — 架構與現況鎖定
- 修訂 SD v0.3，明確將 native audio primary 取代舊 ASR/TTS baseline。
- 更新 UV manifest 的 summary/dependencies/artifacts/acceptance/test commands。
- 唯讀盤點 GCP project、region、API/DB region 與權限；不建立資源。
- 整理 Carrier handoff questionnaire；未取得資料前 SIP CIDR/ports 都是 placeholder。

### Wave 1 — Repo/fixture 工程
- ARI controller、PJSIP dialplan fixtures、call/session correlation contract。
- Provider-agnostic native audio contract 與 OpenAI live adapter（fixture/live 分離）。
- Media fence、barge-in/cancel/truncate tests。
- Passenger RAG corpus schema、retrieval API、scope guard、holdout tests。
- GCS adapter contract/unit tests；無 credentials 不標 live pass。

### Wave 2 — GCP 與電信測試環境
- 取得部署授權後建立測試 GCE、static IP、allowlist firewall、Secret Manager。
- 安裝 Asterisk、配置 test SIP trunk，驗證 SIP/RTP/DTMF。
- 部署 Gateway，接 native provider 與 DRTS API。
- 接 GCS recording/checkpoint，驗 immutable manifest。
- 驗證真人 SIP transfer 到客服測試分機。

### Wave 3 — 完整叫車與安全驗收
- 真實音訊測地址歧義、插話更正、語言、噪音、長停頓。
- 驗資格、草稿、回讀、確認、唯一建單、派遣狀態播報。
- 測離題、RAG 無答案、錯誤政策、跨 line、prompt injection、虛構 ETA/車資。
- 故障注入 provider disconnect、PBX restart、one-way RTP、API timeout、GCS failure、transfer busy。
- 同一 holdout 做供應商比較與成本報告。

### Wave 4 — Pilot/Production readiness
- 至少雙 zone PBX 與 Carrier failover。
- active call drain、kill switch、值班告警、備援回撥。
- 法務/個資錄音政策與供應商資料處理核准。
- 以真實 CDR、模型帳單、GCP 帳單及人工處理成本計算單通成本。
- UV-EXEC-029 required_acceptance 全部有真實證據才可開 pilot。

## 4. 工程規則

- 不把 SIP/RTP 公開給 Cloud Run；PBX/media plane 用 GCE 或等效具 UDP/SIP 能力的受控基礎設施。
- 不對 0.0.0.0/0 開放 SIP/RTP；僅允許 Carrier 公布 CIDR。
- ARI/AMI/Gateway admin 不公開。
- Secrets 不進 repo/image/log。
- Gateway 不直連 Cloud SQL 業務表；mutation 經 DRTS API。
- 結果未知先查 durable receipt，不盲目重送。
- Transcript 可作旁路紀錄，不等於乘客確認。
- generated/sent/played/recorded 是不同證據。
- fixture/mock/sandbox/live PSTN/pilot 分開標示。
- 本計畫不自動授權採購、開通電話、建立付費資源或聯絡真實乘客。

## 5. 每個任務必備交付

Task-ID、owner、cross-family reviewer、依賴、精確 source commit、changed files、實際測試命令與結果、unit/contract/integration/e2e evidence 分類、安全負向測試、rollback/drain 說明及外部 blocker。不得使用 passWithNoTests 或以 fixture 冒充 live。

## 6. 外部條件

- GCP project/region/VPC/subnet 與建立 GCE/IP/firewall 的授權。
- Carrier、test DID、SIP peer、signalling/media CIDR、auth、codec、SRTP、並發、transfer、備援。
- OpenAI/Gemini live API project/key 與費用上限。
- 客服 SIP 分機/測試電話。
- 錄音告知、同意、保存、刪除與跨境處理政策核准。
- 真實電話測試授權與 pilot owner/on-call。

缺少外部資料不阻擋 repo/fixture/adapter/RAG/IaC code preparation，但不得標記 live-ready。
