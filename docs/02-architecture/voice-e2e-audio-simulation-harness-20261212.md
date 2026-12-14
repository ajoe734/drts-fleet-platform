# DRTS Voice E2E Audio Simulation Harness

- 初稿：2026-12-12；本次校正：**2026-12-13（Asia/Taipei）**。
- 狀態：**部分支援模組已合併；完整 D2-Audio-SIP 業務閉環尚無本次審查可核實的通過證據**。
- 校正者：ChatGPT；方法為程式、canonical 驗收、案例 manifest 與 PR 讀回。本次文件校正沒有啟動 PBX、播放 WAV、呼叫 live provider 或建立測試訂單。
- 基準：`ajoe734/drts-fleet-platform` dev **`a9fe501a14bc84e17fd06f0c7728892095e9c16d`**。PR 狀態是 2026-12-13 快照；後續執行須另固定候選 SHA。
- 產品依據：[目標架構](target-voice-customer-service-architecture.md)、[工具契約](target-voice-dialogue-and-tool-contracts.md)、[多語言與地理定位](target-voice-multilingual-and-conversational-geo.md)。
- 驗收依據：[canonical D0–D4 與 86 案](../04-uat/target-voice-customer-service-acceptance.md)、[唯一案例 manifest](../../tests/fixtures/voice-customer-service/cases-86.json)、[評測協定](../04-uat/voice-customer-service-evaluation-protocol.md)。
- 後續工作：[保留原 15 個任務的執行計畫](../03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)、[驗收矩陣](../04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)。

## 1. 決策摘要

建立可重複執行的 **SIP/PBX 音訊端到端測試 profile：D2-Audio-SIP**。受控 WAV 經 SIP user agent 的 RTP 進入 Asterisk，再由正式 Stasis/ARI/Bridge/ExternalMedia 路徑進入 Voice Media Worker；正式 Worker composition 使用真正的 OpenAI Realtime 或 Gemini Live provider。LLM 在持續對話中自行理解需求、追問及選擇工具，正式 DRTS API 執行工具，資料庫留下權威收據，AI 的回覆音訊再經 Asterisk/RTP 回到 UA。

第一個交付目標是 **一條實際完成的叫車閉環**：聽取 caller WAV、自然追問、位置消歧、回讀、聽取確認、建立一張隔離訂單、正式派遣讀回、播出與收據一致的結果、完整掛斷及清理。先完成這條閉環，才擴成 10 個 smoke 情境及逐案證據矩陣。

本 profile 不需要先有 carrier PSTN。隔離 SIP/Asterisk 環境可以完成這項工程驗證。既有非 SIP 的正式 composition/live-provider D2 證據仍按原案例要求保留；本文件不把所有 D2 改成 SIP，也不把直接 API 測試、mock provider 或純文字輸入算作 D2-Audio-SIP。

## 2. 沿用 canonical D0–D4

| 層級 | 原定責任 | 本 harness 的關係 | 不能據此宣稱 |
|---|---|---|---|
| D0 目標設計審查 | 工具、狀態、範圍、遷移、驗收與盤點一致 | 本文件與差異決議屬此層 | 已開發、單元測試通過或完整通話 |
| D1 契約與業務測試 | unit/schema/contracts、授權、確認、交易、去重、競態、真 DB、故障注入 | 重用現有測試及已合併 API/DB 支援模組 | 真 provider、真電話或真人語言能力 |
| D2 正式入口接線 | 正式 composition/native adapter、工具循環、回讀、事件及恢復；真 provider | **D2-Audio-SIP 是新增的具名執行 profile**，增加真 SIP/PBX/雙向 RTP 證據 | 所有 D2 原案例都必須 SIP；D3 或 D4 已通過 |
| D3 真實語音與電話 | 代表性國台語、混語、地址、插話、實際線路、暖轉接、回撥及實際客服席位 | 使用有同意的人聲、分層 holdout、獨立評分、真席位及適用電話線路 | 只接 PSTN 就完成 D3，或只用 synthetic WAV 就完成語言驗收 |
| D4 受限試點與切換 | 受控 cohort、營運承接、容量、切換／回復、持續監測 | 沿用原試點及發布責任 | 一次順利通話等於長期營運可用 |

順序仍是 D0 → D1 → D2 → D3 → D4。unit 與 schema 測試屬 D1，不得再標 D0。D3 同時包含真人語言與實際席位等責任，不能縮成電信商 PSTN 一項。

`D2_sip_audio_live_provider` 是 D2-Audio-SIP 的證據 profile。deterministic provider 的診斷 profile 統一命名為 **`media_only_deterministic`**，只能證明聲音傳輸及受控元件行為，對 D2 真 provider 通過數的貢獻是 **0**。合成 WAV 經完整真 provider 路徑可以證明 D2 技術接線；素材來源仍為 synthetic，不產生 D3 真人能力結論。

## 3. 目標拓樸與真實性

```mermaid
flowchart TD
  Scenario["事件驅動 WAV 對話"] --> UA["SIP UA 與雙向 RTP"]
  UA <--> PBX["Asterisk 與正式 ARI 媒體路徑"]
  PBX <--> Worker["正式 Voice Worker composition"]
  Worker <--> Model["真 native provider"]
  Worker <--> API["正式 API 與工具執行"]
  API <--> DB["PostgreSQL / PostGIS 收據"]
  API --> Dispatch["既有派遣與 driver task"]
  UA --> Evidence["不可變證據與獨立審查"]
  Worker --> Evidence
  DB --> Evidence
```

1. UA 真正建立 SIP dialog，保留 Call-ID、INVITE/answer/BYE 與雙向 RTP；直接呼叫 Worker 不能取代這段。
2. Asterisk 使用固定 package、所需正式模組、PJSIP、Stasis、ARI、bridge 與 ExternalMedia。dialplan `Playback` 是 PBX 播音，不能冒充 caller RTP 輸入。
3. Worker 使用正式 `main()` composition、API client、session/confirmation/handoff 實作。測試只能控制環境及外部輸入，不建立第二條 production voice entrypoint。
4. provider 必須是真正設定的 native provider。每通記錄 provider/model/protocol，不能靜默 fallback 到模擬器。
5. 正式 API/DB 使用隔離 tenant、brand、line、service area、driver/vehicle pool 及真正 migrations。LLM 實際選工具，工具的授權、確認、交易與 dispatch 走原實作。
6. UA 擷取回程 RTP 並重建可播放的 assistant WAV。provider transcript、audio event 或非空 RTP counter 個別都不足以證明乘客聽到正確結果。

## 4. 音訊素材與封裝

### 4.1 重用現有 corpus

直接使用 [CORPUS 模組](../../tests/fixtures/voice-audio-e2e/README.md) 的 manifest、來源驗證、轉碼及 `validateCorpus()` 介面。`playbackAssets` 提供可播放素材，評分標籤與原腳本留在評測側；不可把 ground truth、預期工具或語意標籤送入被測 LLM。

每段素材需有 case/turn/utterance ID、去識別 speaker、`source_type`、授權與同意、語言及聲學分層、原檔與轉碼 SHA-256、格式、時長、tuning/holdout 分區。真人音訊、同意書與識別對照置於受控儲存；Git 只保留允許公開的去識別 metadata、固定版本 URI/hash。dev_tuning 與 final_holdout 的 speaker、script family、recording session 及素材不能交叉。

2026-12-13 repository 只有 **3 個邏輯素材：2 段合成國語及 1 段程序噪音**；各有 WAV 與 PCMU 表示，不能算成 6 個語料。它們不足以完成閉環所需的追問、確認、改單及混語分支。已驗證的真人 holdout 為 **0／130**。`--require-human-holdout` 的拒絕是缺少真人樣本的正確結果，不能為取得綠燈降低門檻。

### 4.2 SIP UA 與媒體 profile

沿用 `VOICE-E2E-SIP-UA-SPIKE-001` 比較 SIPp、PJSUA/PJSIP、baresip；先核實雙向音訊、動態片段播放、插話、擷取、掛斷與可控故障。2026-12-13 的 [PR #3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850) 仍 open；PJSUA2 與 synthetic ARI/ExternalMedia peer 的 spike 不是正式 Worker/LLM 通話。

- 基準 codec：PCMU/G.711 μ-law、8,000 Hz、mono、20 ms，每包 160 samples。
- 轉碼記錄工具版本、來源／目標格式及兩端 hash；不能把 PCM 位元組當成 μ-law。
- 保留 RTP sequence、timestamp、SSRC、payload type、arrival time、packet count、loss/jitter；caller 與 assistant 分軌保存。
- 檢查空音訊、全靜音、clipping、時長及聲道。音檔非空仍須核對聲音來源與內容，避免把 echo 或 synthetic peer 回音當成模型回覆。

## 5. 封閉迴路的多輪 WAV 對話

Scenario Runner 讀取 canonical `cases-86.json` 及已合併 `loadCaseMap()` 的映射。它扮演受控測試 caller，根據 **實際回覆及可觀測事件** 選擇下一段有 provenance 的 WAV，不是照固定秒數把整串錄音依次丟入。

例如模型先問上車地點、先問時間，或要求從兩個入口中選一個，都應有明列的合法分支。runner 等待實際 assistant 音訊與回合完成，依該回覆選擇對應片段；遇到沒有素材或不在允許分支內的追問，記錄 `blocked` 或 `failed` 及缺口，不能偷偷注入文字或工具結果把流程推下去。分支判斷保留收到的音訊、觀測、選擇理由及所播放素材 hash，供獨立審查。

有副作用的自然確認必須在本次實際 proposal 的回讀與播放完成後，播放與其內容相符的 caller 確認。不能預播「對」、重用先前回合的同意，或用計時器假造播放完成／caller evidence。若實際回讀有誤，caller 分支應更正或拒絕，而非照預期腳本一律確認。

Runner 可以觀察 tool start/end、receipt、ARI/media ACK 等事件作等待及事後比對；**不能依 `expected_tools` 呼叫工具、注入 arguments、指定 LLM 下一個工具或偽造成功回覆**。測試側的分支判讀不屬產品意圖分類器，不進入正式客服路由，也不能取代 LLM 的持續對話與工具選擇。

### 5.1 可控動作與等待

- caller WAV、靜音、噪音與在實際 assistant 播音期間的 barge-in。
- 真正掛斷 SIP call，觀察已受理命令的 durable receipt 及重送去重。
- 在測試網路或 transport proxy 施加 RTP loss/jitter、provider 斷線、API timeout；不偽造 provider 成功事件。
- 隔離 agent SIP endpoint 接聽、雙向音訊、橋接、lease/owner 及 ACK；模擬席位只證明媒體接線，真人席位另在 D3 驗收。
- 使用 bounded event wait：SIP answered、bridge ready、provider ready、實際 input delivery、assistant audio 起止、工具完成、DB readback、handoff 接通、teardown。每項保存開始／結束、timeout 與最後觀測值。

### 5.2 重連是正式產品責任

基準版 [NativeVoiceCallRoute](https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/apps/voice-media-worker/src/server/native-voice-route.ts) 的 `handleDuplexEvent()`／`ended` 分支清除輸入及輸出，註解明列此路徑不嘗試 reconnect；處理 `reconnected` 事件不等於主動恢復。provider adapter 已有 `reconnect()`，比較測試中的呼叫也不能替正式 caller 路徑背書。

VA-R06 不能只靠新的 fault runner 宣告完成。原 VCS 產品 owner 須完成正式 route 的受控重連、generation 更新、權威 snapshot/receipt 恢復與舊 proposal fencing，再用真斷線驗證。Harness 不可自行呼叫 reconnect、注入 authoritative snapshot 或另建恢復入口來代替產品修復。既有 fail-closed 行為和完整自動恢復需分開評定。

## 6. Evidence Bundle

重用 [EVIDENCE 模組](../../tests/e2e/voice-audio/evidence/README.md) 的不可變 manifest、獨立 plan/scope pins、bundle hash、artifact verifier 及 run-scoped correlation。至少包含：

- candidate SHA、DB schema/migration、部署 image digest/revision、Asterisk package/module digest。
- provider/model/protocol、prompt/tool-schema hash、codec、corpus/fixture/case-map 版本。
- SIP Call-ID、channel/bridge、Worker/provider session、工具 request、operation receipt 的去識別關聯。
- caller/assistant WAV hash、固定受控 URI、RTP/ARI timeline；確認音訊實際走到 provider transport 的 `input_delivered` 證據。
- 真 provider audio/tool events、LLM 自主 tool trace、API 結果、proposal/version、回讀播放與 caller 確認 provenance。
- 正式 DB readback、dispatch job/task/offer、handoff agent leg/bridge/media ACK/lease；適用的錄音及掛斷後收據。
- latency、barge-in cutoff、loss/jitter、duration、usage/cost、teardown，以及逐案結果、失敗分類與 reviewer。

JSON schema 通過、hash 相符或 `structuralLivePasses` 不等於真通話驗收。`validateBundle`、實際 artifact bytes 驗證、授權 collector 來源、業務語意及獨立審查都需完成，才可評定適用案例。Hash 證明檔案一致性，不獨自證明事件確實發生。

canonical 報告沿用 `not_run`、`blocked`、`failed`、`passed`、`not_applicable`。模組底層 `pass`/`fail` 欄位與 canonical 狀態的對照需由單一報告介面明示，不建立另一份案例狀態帳本。GitHub artifact/log 不得含 secrets、完整電話、OTP、未去識別地址或真人原音；只公開去識別摘要及受控證據引用。

## 7. D2-Audio-SIP profile 的通過條件

此節只約束 **選用本 profile 的 run**，不重定義所有 canonical D2。

1. UA 真建 SIP call，Asterisk channel/bridge/ExternalMedia 可關聯。
2. caller WAV 真經 RTP 及正式 Worker 送到 live provider；不能只證明 packet 進了 PBX。
3. 正式 Worker composition、真 native session、LLM 自主工具選擇及正式 API 均可核實，無模擬器 fallback。
4. 有副作用時確認、權限、版本與 transaction receipt 正確；真 DB 及適用 dispatch readback 一致。
5. assistant 真模型音訊經 RTP 回到 UA，可播放且內容符合權威結果；音訊不可來自 echo 或 synthetic peer。
6. case 要求的掛斷、插話、故障、重連及恢復符合預期；沒有重複交易、虛報成功或假接通。
7. 同一候選與已聲明 profile 的證據、成本及 teardown 完整；需要獨立評測的義務已履行。

D2 pass 不抵銷仍需 D1、D3、D4 的義務。77 案具 D2 義務，不等於 77 案都只要 D2；其餘 9 案分層見[驗收矩陣](../04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)。

## 8. 隔離、清理與執行環境

- 每 run 固定唯一 ID 與專用 tenant/brand/line/driver/vehicle scope；重用 API-DB 的 seed、readback、ownership 檢查及 cleanup。
- 測試號碼、SMS、回撥、Geo、PSP 與派遣均使用 case 明列且已授權的隔離資源。退款送審與真正 PSP sandbox 退款依原案例分開驗證。
- 結束後核對 channel、bridge、ExternalMedia、provider session、DB seeds/outbox/offers、錄音物件；按 retention 保留證據，先關閉連線再清理本 run 資料。
- provider concurrency、rate、每通最長時間與每 run 費用設上限；不同 agent/PR 不能混用 session 或證據 scope。
- 遵守 [AGENTS.md](../../AGENTS.md)：工作 VM 不啟動產品／E2E server、PBX、DB 或 Docker。實際 runtime 在授權 hosted runner／隔離環境執行。

## 9. CI 分工

| 類型 | 內容 | 驗收信用 |
|---|---|---|
| D1 unit/contracts | corpus、case-map、RTP framing、runner 分支、evidence validator | 該元件的 D1，不能算 D0 或完整通話 |
| D1 real DB | 正式 migrations/services/repositories、scope、交易與派遣讀回 | 真 DB 子義務，仍非 live LLM |
| PBX package / `media_only_deterministic` | 固定 package、SIP/RTP/雙向 capture、受控媒體與 fault 診斷 | 媒體／元件證據；D2 真 provider 通過數為 0 |
| D2-Audio-SIP | 真 Asterisk、正式 Worker、真 provider、API/DB、閉環音訊 | 本 profile 的逐案 D2；需 hosted、成本與 secrets 控制 |
| D3 | 真人 holdout、母語評分、真席位、適用實際線路與回撥 | 各項 D3 子義務；不是只有 PSTN |
| D4 | 受限 cohort、營運接手、切換／回復與監測 | 原試點與發布 gate |

CI 的 no-skip discovery 與 hosted D1 可以先獨立完成；正式 D2 workflow 最後接上同一 COMPOSE 入口。不能讓 CI 等待「所有 leaf 完成」，再讓 COMPOSE 反過來等待 CI。

## 10. 2026-12-13 已見交付與剩餘

| 項目 | 讀回證據 | 校正後判定／下一步 |
|---|---|---|
| CASE-MAP | [#3851](https://github.com/ajoe734/drts-fleet-platform/pull/3851)、`tests/e2e/voice-audio/case-map/` | 已合併，重用 86 案、77 個 D2 義務與原 owner 映射；不是 86 案執行完成 |
| API-DB | [#3853](https://github.com/ajoe734/drts-fleet-platform/pull/3853)、`tests/e2e/voice-audio/api-db/` | 已合併 seed/readback/dispatch/cleanup；沿用其真 DB 證據，接上實際音訊 run |
| EVIDENCE | [#3854](https://github.com/ajoe734/drts-fleet-platform/pull/3854)、`tests/e2e/voice-audio/evidence/` | 已合併 bundle/validator/artifact verifier；尚需真 caller/provider/DB artifacts 及獨立審查 |
| CORPUS | [#3855](https://github.com/ajoe734/drts-fleet-platform/pull/3855)、`tests/fixtures/voice-audio-e2e/` | 已合併 schema/來源檢查與 3 素材；補閉環分支素材及真人 0／130 缺口 |
| SIP UA spike | [#3850](https://github.com/ajoe734/drts-fleet-platform/pull/3850) open | synthetic peer 的媒體 spike，不能計完整正式 Worker/LLM 通話；仍需 hosted 實證及整合 |
| CI | [#3863](https://github.com/ajoe734/drts-fleet-platform/pull/3863)、[固定版 workflow](https://github.com/ajoe734/drts-fleet-platform/blob/a9fe501a14bc84e17fd06f0c7728892095e9c16d/.github/workflows/ci.yml) | 已合併 spike discovery 與 isolated PostGIS D1 gate；只是本計畫 CI 的部分交付，未因此完成 D2-Audio-SIP workflow |
| provider 恢復 | 正式 `NativeVoiceCallRoute` 的 `ended` 路徑 | 產品重連工作仍需完成；harness 負責真斷線與結果驗證 |

現有 EVIDENCE `format.mjs` 仍有兩個帶 D2 前綴的 deterministic 舊標記；CORPUS README 也仍有把單元測試稱 D0 的歷史說明。**這份文件沒有改動其程式或歷史證據。** 原 EVIDENCE／COMPOSE／CORPUS owner 應依本校正統一新產出為 `media_only_deterministic` 及 D1，更新 schema/validator/report/tests，移除並行的新舊命名；既有不可變 bundle 只保留為原版本歷史，不能重寫 hash 或補記 live pass。

## 11. 重用與產品邊界

繼續使用固定 Asterisk package（#3821）、上游模組與補丁證據（#3813）、既有 ARI/ExternalMedia/Worker composition、live-provider harness（#3752）及已合併模組。COMPOSE 只提供唯一測試啟動與證據整合入口；不重寫訂單、派遣、工具 registry、provider adapter 或正式客服路由。

最小 Asterisk runtime 由 ASTERISK 任務先提供可測 PJSIP/ARI endpoint，不依賴 SIP UA 選型結束；SPIKE 使用該 runtime 驗 UA，之後同一 ASTERISK 任務再完成選定 UA 與正式 Worker 媒體整合。這是原任務內的兩個交付階段，不新增一套 PBX 或平行產品入口。

若真測發現正式產品缺陷，例如 provider 自動重連、確認 provenance 或人員接通判定，回到原 VCS owner 修正式路徑，再重凍結候選及回歸。不得在測試 adapter 補一條讓測試變綠、正式產品卻不具備的功能。

## 12. 非目標

本工作建立受控、可重複的音訊模擬與驗證能力，不重設 LLM 持續對話架構、不另建意圖分類／數字 IVR、不更換訂單引擎、不把 synthetic caller 當真人語言證據，也不代替 D3 真人席位或 D4 試點責任。既有非 SIP D2 與真 DB 歷史驗收各按原 scope 保留。
