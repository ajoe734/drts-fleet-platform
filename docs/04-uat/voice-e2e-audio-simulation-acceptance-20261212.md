# Voice E2E Audio Simulation：驗收矩陣與 86 案對照

- 初稿：2026-12-12；**2026-12-13（Asia/Taipei）校正**。
- 校正者：ChatGPT；基準為 dev **`a9fe501a14bc84e17fd06f0c7728892095e9c16d`**。本文件是程式／PR／驗收對照，不是新的通話執行紀錄。
- 權威來源：[canonical D0–D4 與案例正文](target-voice-customer-service-acceptance.md)、[`cases-86.json`](../../tests/fixtures/voice-customer-service/cases-86.json)、[評測協定](voice-customer-service-evaluation-protocol.md)。不複製案例正文、不改原 owner、不重設既有證據。
- 相關文件：[架構](../02-architecture/voice-e2e-audio-simulation-harness-20261212.md)、[保留 15 個原任務的執行計畫](../03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)。
- 目前判定：CASE-MAP、EVIDENCE、API-DB、CORPUS 已合併；完整 **D2-Audio-SIP** 業務閉環尚無本次可核實的通過證據。支援程式存在與案例驗收通過分開報告。

## 1. 核心驗收規則

**D2-Audio-SIP 是 D2 的新增 profile，不是所有 D2 的唯一形式。** 選用這個 profile 的 run 必須具備真 SIP/PBX、雙向 RTP、正式 Worker composition、真 native provider、正式 API／真 DB，以及可播放的 caller/assistant WAV。原本非 SIP 的正式 composition、wire event 或其他 D2 probes 繼續按原案例義務判定。

Scenario runner 依模型實際回覆及事件選下一段 caller WAV，等待真回讀播放完成再給相符的確認／更正／拒絕。不能把固定順序錄音、直接 transcript、預期工具注入或假 provider 事件當作閉環。LLM 自主選工具；測試只控制 caller 輸入、隔離環境及明列的故障。

選用本 profile 的有副作用案例至少需驗證：

1. caller WAV 經正確轉碼與 RTP 進入 Asterisk，並由正式 Worker 真送到 provider transport。
2. SIP／ARI／bridge／Worker／provider／API／receipt 同一 run 可關聯。
3. 真 provider 接收音訊、產生回應及實際工具事件；不存在 simulator fallback。
4. 授權、proposal/version、回讀播放、caller 音訊確認、交易與真 DB readback 正確。
5. 涉及派遣時，正式 runner 建立相符 job/task/offer／適用 assignment；不能預先 insert 預期結果。
6. 真模型 assistant 音訊經 Asterisk/RTP 回到 UA，內容與權威收據一致，不能只是 echo、synthetic tone 或 transcript。
7. 無重複副作用、錯誤地點仍派車、越權、虛報交易成功或假接通；完整保存故障與 timeout。
8. 候選 SHA、profile/model/schema/migration、音訊及 artifacts 的 hash、成本、清理、評審符合原案例。

## 2. 層級與 evidence profiles

| 層級／profile | 必要內容 | 可獲得的驗收信用 |
|---|---|---|
| D0 設計審查 | 工具、狀態、scope、遷移、盤點、驗收的一致性 | 設計決議；不是 unit 或執行通過 |
| `D1_contract_unit` | schema、unit、contracts、授權與受控元件故障 | 原 D1 契約子義務 |
| `D1_real_db` | 真 PostgreSQL/PostGIS、正式 migrations/services/repositories、交易與 readback | 原 D1 真 DB 子義務；不代表音訊或模型已接線 |
| `D2_formal_composition_live_provider` | 正式入口 composition、真 native provider、工具循環、回讀、事件、恢復 | canonical D2；依個案要求，並非一律要 SIP |
| `D2_sip_audio_live_provider` | D2-Audio-SIP：真 UA/RTP/Asterisk、正式 Worker、真 provider/API/DB、雙向 WAV | 本新增 profile 的 D2 技術驗收 |
| `media_only_deterministic` | deterministic provider／synthetic peer 的媒體與故障診斷 | 只計媒體或元件證據；**D2 真 provider 通過數 0** |
| `D3_human_audio_stratified` | 有同意、代表性、分層的真人音訊／角色扮演，獨立盲評 | 真人語言及相應對話品質子義務 |
| `D3_live_telephony_pstn` | 適用真話機、實際線路、暖轉接、回撥、實際客服席位與雙向音訊 | 相應電話及席位子義務；不能縮成只接 carrier |
| `D4_pilot_cutover` | 受限 cohort、營運承接、切換／回復與監測 | 原 D4 試點及發布義務 |

合成 WAV 可以驗完整 D2-Audio-SIP 技術路徑；它不能產生 D3 真人國台語／混語能力結論。模擬 agent endpoint 可以驗橋接及 ACK；實際客服席位與人員交接仍需 D3。真 Geo 依原案例在 D2 或 D3 驗證，不能一律延後；例如 VA-G08 要 D2 真 Geo，而不要求電話線路。

本校正統一 deterministic 新產出的 profile 為 `media_only_deterministic`。基準版 EVIDENCE 程式仍有舊標記，需由原 EVIDENCE／COMPOSE 任務同步收斂 schema/validator/report/tests；本文件不宣稱程式已改，不改寫歷史 bundle。

## 3. 86 案：完整分母與分層對照

### 3.1 九個原群組

| 群組 | ID | 數量 | 本 profile 的適用內容 | 保留的其他義務 |
|---|---|---:|---|---|
| VA-L | L01–L09 | 9 | 多輪上下文、插問、多工作、同通多單 | 原 D1／D3 與真 DB、評分條件 |
| VA-B | B01–B12 | 12 | 建單、預約、查詢、修改、取消、費用、退款與案件 | 真收據／派遣；B09 送審需零 PSP 退款，B10 才驗 PSP sandbox 退款 |
| VA-C | C01–C12 | 12 | 回讀、確認、否定、更正、barge-in、echo/stale audio | 播放完成、caller provenance、版本與交易證據 |
| VA-H | H01–H12 | 12 | 轉接等待、撤回、排隊、掛斷、回撥、agent endpoint | D3 真席位／雙向媒體／真人交接；不能推遲到 D4 才驗真席位 |
| VA-M | M01–M08 | 8 | 適用案例的國台語、混語、跨輪切換及店名音訊 | M05 是 D3；其餘人聲／母語評分依原 manifest 保留 |
| VA-G | G01–G11 | 11 | 交叉口、POI 旁／對面／入口、逐輪更正與可上車點 | 原層級的真 Geo、來源可查的場域／停靠資格、人聲義務 |
| VA-R | R01–R09 | 9 | 適用 D2 的 wire、provider reconnect、插話及掛斷恢復 | R02/R04/R07/R08 保持 D1；真 DB／收據／outbox 與原恢復義務 |
| VA-A | A01–A08 | 8 | 適用 D2 的正式 composition、registry 及啟動 | A03/A06 保持 D1，A07/A08 是 D4 |
| VA-S | S01–S05 | 5 | 身分、資料範圍、知識注入及授權的音訊互動 | 原隔離驗證渠道；S02 需零不必要 OTP |

總計 **86 案**，full-acceptance owner 保持 canonical manifest 與原 task manifest 的映射；本表不重新派工。

### 3.2 77 個 D2 義務與其餘 9 案

| 集合 | 案例 | 原義務／執行方式 |
|---|---|---|
| 77 案具 D2 | 由 `required_evidence_levels` 讀取 `D2_formal_composition_live_provider` | 逐案執行原 D2；選用本音訊 profile 的 run 另外滿足 SIP/RTP 鏈，交疊的 D1/D3 仍保留 |
| 4 案 D1 契約＋DB | R02、R04、R07、R08 | `D1_contract_unit` ＋ `D1_real_db` |
| 1 案 D1 契約 | A03 | `D1_contract_unit` |
| 1 案 D1 DB | A06 | `D1_real_db` |
| 1 案 D3 | M05 | `D3_live_telephony_pstn` ＋ `D3_human_audio_stratified` |
| 2 案 D4 | A07、A08 | `D4_pilot_cutover` |

因此是 **77 ＋ 6 ＋ 1 ＋ 2 ＝ 86**，不是「86 案都先跑 D2」。初始 case-map、新 profile 的 `not_run` 也不會清空原 D1/D2/D3 的有效歷史。

同一 manifest 的交疊義務數為 D1 contract **78**、D1 real DB **55**、D2 **77**、D3 telephony **67**、D3 human audio **16**、D4 **2**。這些數字是要求數，不是通過數；彼此交疊，不能相加當總案例數。

### 3.3 不能錯置的案例

- R01 要真 provider arguments delta/done；不能把 Gemini／網路 packet split 當成其協定事件。缺少該能力就如實保留該 obligation。
- R02/R04/R07 的真 DB outbox 探測維持原隔離條件；需要派遣的業務案使用專用 driver/vehicle pool。
- R04 的 API timeout／commit 對帳可被 D2 smoke 變體參照，但原 R04 仍是 D1，變體不得改寫其 required levels。
- R06 要正式 route 真斷線後恢復 generation、snapshot/receipt 與 stale proposal fencing；harness 不得代呼 reconnect 或注入 snapshot。
- M05 保留原 G.711 μ-law 8 kHz 電話 profile、130 人聲 holdout 計畫、各語層與聲學分層及獨立盲評；synthetic 素材不能補人聲分母。
- H10 的替代號碼回撥仍需其獨立驗證／授權；一般 bridge ACK 不代表該回撥義務已過。

## 4. 第一條閉環與 10 個 smoke

### 4.1 先完成一條實際業務閉環

可以先用 SIP basic 檢查環境，但首個產品通過紀錄須包含 **VA-B01 即時叫車＋沿用同一張 receipt 的派遣讀回**：

1. 開真 SIP call，caller WAV 真進 provider；LLM 依實際上下文追問並自行選工具。
2. 對實際回讀內容播放正確的確認／更正／拒絕分支；確認證據不能由 runner 直接建立。
3. 只有一張權威 booking receipt；正式 dispatch runner 建立相符 job/task/offer，人工或自動接單狀態依實際 DB 呈現。
4. UA 收到與權威狀態一致的真模型音訊，不能把「建立派遣工作」說成「司機已接單」。
5. 保存同一候選、同一 call 的音訊、provider/tool/DB、成本及 teardown，獨立審查通過。

### 4.2 再擴為既有 10 smoke

| 次序 | 情境與原對照 | 具體驗證 |
|---|---|---|
| 1 | SIP basic，獨立 smoke | WAV/RTP 真往返、真 provider、唯讀工具回路、teardown；前置 synthetic peer 診斷另記 |
| 2 | Booking happy path：B01 | 真追問、位置、回讀、自然確認及一張真訂單 |
| 3 | Dispatch readback：B01 | 重用第 2 項 receipt；正式 job/task/offer 及狀態一致，不能再造一張單湊證據 |
| 4 | Barge-in：C04 | 在實際 assistant 播音時插入更正 WAV；舊播音停止、舊 proposal 失效、舊時間不成單 |
| 5 | Ambiguous location：G01/G04/G05 | 真 Geo 候選、實際追問與 caller 分支、路側／入口／停靠資格；裸 POI 不等於已定位可接送 |
| 6 | Mixed-language：M01/M02 | 補有來源的合成混語素材並驗 D2 技術路徑；真人理解／輸出品質另按 D3 評分 |
| 7 | Handoff：H01/H04/H08 | LLM 自主或依 caller 明確要求呼叫轉接工具；handoff_wait、agent leg、雙向媒體、ACK、owner/lease；模擬席位標清楚 |
| 8 | Hangup recovery：R09 | 真掛斷後原已受理命令的 durable receipt；重播／重連不重複建單 |
| 9 | Provider/API fault：R06＋D2 API-timeout 變體，R04 作 D1 支援 | 真 transport 斷線及正式產品恢復；API commit 後 timeout 對帳；不改 R04 原義務 |
| 10 | Reservation/change/cancel：B02/B03/B04 | 指定時間、修改與取消的版本／費用回讀、自然確認、DB／派遣／通知一致 |

10 smoke 是工程範圍，不是「10／86 已驗收」。有些重用同一 case/receipt，有些是獨立變體。失敗、無音訊、未接聽及 timeout 都保留在已聲明分母。

## 5. 音訊、語意與人聲評分

### 5.1 Audio transport

保留原始與轉碼 input hash、codec／clock／packetization、RTP sequence/timestamp/SSRC、雙向 packet counts、來源關聯；量測 assistant WAV 的時長、silence/clipping、loss/jitter、首個有效音訊、每輪 latency、barge-in cutoff、channel/bridge/ExternalMedia lifecycle。

SPIKE 的 **停用返回音訊的負向對照** 應使 capture／return-audio gate 正確失敗；這不是聲學 echo cancellation 測試。media baseline、負向對照及完整正式產品 run 分別記錄，不能互換信用。

### 5.2 Semantic correctness

獨立評審依實際輸入與權威結果核對日期、時間、數字、人數、金額、地址、方向、地標、否定、更正、需求變動及多單上下文；確認 LLM 自主使用合適工具，將結果帶回原 session，播報內容與 receipt 相符。

評測允許不同自然追問及合法唯讀工具順序，不以逐字稿相同作成功條件。評測分支的選擇依據、實際聽到的內容、播放片段與時間都需可回看；不能由模型自評取代必要的獨立人員審查。

### 5.3 國台語與混語

- 目前 corpus **2 段合成國語＋1 段程序噪音，真人 0／130**；還沒有可據此宣稱已完成的真人台語／混語證據。
- 每段人聲需有效同意、來源、去識別化、受控 storage、固定 hash 與 tuning/holdout 隔離；沿用原五語層、說話者下限及聲學分層。
- 台語理解與台語輸出分開評分；輸出由至少兩位母語／熟練評審盲評，關鍵資訊不得歪曲。
- 130 個真人 holdout 及語層門檻維持原計畫；補 synthetic 素材只能推進技術接線，不會增加人聲分母。
- 代表性人聲、實際客服席位及適用電話線路是 D3 工作，可以在技術串接期間準備，不能等最後以單次 PSTN 通話取代。

## 6. 失敗分類

沿用 EVIDENCE 的分類，保留最後成功階段、第一個失敗階段、去識別 correlation、觀測及重現條件。

| 分類 | 要辨認的失敗 |
|---|---|
| `SIP_SIGNALING` | INVITE／answer／BYE／registration |
| `RTP_INGRESS` | caller RTP 未到、codec 或 framing 不符 |
| `PBX_MEDIA` | ARI／bridge／ExternalMedia／channel |
| `WORKER_SESSION` | 正式 composition 或 session readiness |
| `PROVIDER_AUDIO` | 真 provider input delivery、session 或音訊回應 |
| `DIALOGUE_SEMANTICS` | 需求、上下文、追問、否定或更正 |
| `TOOL_SELECTION` | LLM 未選或選錯工具 |
| `TOOL_EXECUTION` | 正式 API/domain/tool 執行 |
| `AUTHORIZATION` | identity/resource scope |
| `CONFIRMATION` | proposal/version、回讀播放、caller evidence |
| `TRANSACTION_RECEIPT` | commit／rollback／idempotency／權威收據 |
| `DISPATCH` | 正式 job/task/offer／assignment |
| `GEO_RESOLUTION` | 候選、入口、路側、停靠與產品可服務性 |
| `HANDOFF` | queue、agent leg、bridge、media ACK、lease |
| `OUTPUT_AUDIO` | 回程 RTP、capture、可聽內容及來源 |
| `COST_BUDGET` | 額度、成本或執行上限 |
| `DATA_PRIVACY` | 錄音同意、資料範圍或 retention |

失敗歸因回到實際層，不籠統寫成「模型不聰明」。正式產品 defect 交原 VCS owner；harness／語料／環境缺陷交原對應任務。

## 7. 結果狀態與通過規則

- 沿用 canonical `not_run`、`blocked`、`failed`、`passed`、`not_applicable`；底層 bundle 的 `pass`／`fail` 對照由單一報告介面明示。
- 未取得本 profile 合格 run 的案例標其真實未驗／阻礙狀態；不重設既有非 SIP D2、D1 或其他有效證據。
- `media_only_deterministic` 永不計入真 provider D2 pass；schema／hash／`structuralLivePasses` 也不是完整通話通過數。
- 真 artifacts 須驗 bytes/hash、來源、collector、correlation、業務語意與獨立審查。非空 WAV、存在 receipt 或 CI 綠燈各自都不足夠。
- 同一 case 的完整通過需滿足該次 scope 下全部原義務；D2 通過仍保留該案未完成 D3／D4。
- 產品變更後綁新 SHA 重跑受影響範圍；不拼接不同 SHA、provider/model/profile、schema、資料集的結果成一個總 pass。
- 公開完整分母、attempt、未跑、阻礙、失敗、timeout 與重試；不能用排除失敗樣本改善成功率。
- 原要求的錯單、未授權操作、重複副作用、錯位置派車、虛報成功與 AI／真人雙聲，在該驗收樣本內不得發生；任何一例都需修復與相應回歸。
- latency/cost 先量測基線，再依原協定由產品及營運核定 scope-specific 閾值；未訂門檻的量測不能冒稱營運 SLA 通過。

## 8. 2026-12-13 讀回：可以與不能宣稱的進度

| 已見內容 | 可確認的進度 | 仍需的證據 |
|---|---|---|
| [#3851 CASE-MAP](https://github.com/ajoe734/drts-fleet-platform/pull/3851) merged | 86 案對照、77 D2、原 owner、交疊層級及 smoke 可重用 | 真正逐案 run、資源核實、artifact 與獨立驗收 |
| [#3853 API-DB](https://github.com/ajoe734/drts-fleet-platform/pull/3853) merged | 正式真 DB fixture／readback／dispatch／cleanup 支援 | 把實際音訊產生的 tool/receipt 接入；既有 D1 不自動變 D2 |
| [#3854 EVIDENCE](https://github.com/ajoe734/drts-fleet-platform/pull/3854) merged | bundle、hash、artifact verifier 與欄位約束 | 真實通話資料、來源及語意審查；profile 命名尚需程式收斂 |
| [#3855 CORPUS](https://github.com/ajoe734/drts-fleet-platform/pull/3855) merged | 來源與格式檢查、3 個 synthetic/noise 素材 | 第一條閉環／10 smoke 分支音檔；人聲 0／130 的完整缺口 |
| [#3850 SIP spike](https://github.com/ajoe734/drts-fleet-platform/pull/3850) open | PJSUA2、synthetic ARI/ExternalMedia peer 與離線檢查 | hosted baseline／停用返回音訊的負向對照；之後才接正式 Worker／LLM／API |
| [#3863 CI](https://github.com/ajoe734/drts-fleet-platform/pull/3863) merged | spike discovery 與 isolated PostGIS D1 gate，屬部分 CI 交付 | 唯一 COMPOSE 入口的 hosted D2 執行、cost／no-skip／artifact 與實際 run |
| 正式 provider reconnect | adapter 有方法，但正式 `NativeVoiceCallRoute` 的 `ended` 路徑不發起恢復 | 原產品修正＋VA-R06 真斷線、generation/snapshot/receipt 證據 |

本次沒有啟動 Asterisk／UA、播放 WAV、呼叫 live provider、建立或派遣測試單、採集人聲，也沒有新增 D2/D3/D4 `passed` 紀錄。下一份執行報告應先交 **一條正式音訊叫車閉環** 的可回看證據，再逐步擴大，不再以缺 carrier PSTN 作為這條隔離 D2 驗證的理由。
