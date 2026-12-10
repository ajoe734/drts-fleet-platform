# 語音客服原有架構盤點與選擇性重構計畫

- 日期：2026-12-07，Asia/Taipei。
- 固定程式基準：[`dev@05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a`](https://github.com/ajoe734/drts-fleet-platform/commit/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a)。本次讀碼以此版本為準，不能推論未檢視的後續提交或線上 revision。
- 順序：先形成[目標架構](../02-architecture/target-voice-customer-service-architecture.md)、[工具契約](../02-architecture/target-voice-dialogue-and-tool-contracts.md)、[國台語與地理設計](../02-architecture/target-voice-multilingual-and-conversational-geo.md)及[驗收](../04-uat/target-voice-customer-service-acceptance.md)，交叉審查後才進行本盤點。
- 交付範圍：程式事實、重用取捨、相依清理、計畫及驗收追溯。**本次沒有修改產品 runtime、刪除產品碼、執行 migration、撥打電話或部署。**

## 1. 盤點結論

現有專案不是只有空殼。API 已有 session／scope 授權、持久化、確認與收據、真實訂單交易、PBX 橋接、案件及地圖等可沿用基礎；但語音控制仍包含模型前 regex 分流、模型後 intent guard、state 及 API gateway 的再次覆寫。單獨修改 prompt 或刪除一個 classifier 檔案，無法得到使用者要求的持續 LLM 工具對話。[C01][C02][C03][C04][C05][C06]

具體需要重整的是：正式 native tool loop 與 composition、單一工具契約、多工作狀態及一通多單關聯、自然語音確認、廣泛 domain 能力接線、混語／模糊地址、人工排隊與媒體接管時點。重用已有可靠基礎，逐一替換錯誤假設；不整套重寫，也不留下永久舊新入口。

### 分類定義

| 類別 | 判準 | 開發處置 |
| --- | --- | --- |
| A 重用 | 責任與目標一致，已有可辨識正式 caller／交易或協定邊界 | 保留；驗證擴充接線後原有不變條件仍成立 |
| B 重構 | 主要能力可用，但狀態、介面、scope、資料基數或事件時點需改 | 在原模組演進，所有 caller／tests 同步改 |
| C 替換 | 現有方法與目標互相衝突，但其對外責任仍需要 | 在同一正式邊界以新契約替代，刪除原實現與專用設定 |
| D 移除 | 目標沒有此責任，或與單一正式路徑重複 | 查清 import、route、配置、測試、文件後刪除；以 git 歷史追溯 |
| E 待確認 | 原碼不足以證明正式接線、外部能力或實際使用範圍 | 列明缺少何種證據；不得以存在檔案或測試名稱改判 A／完成 |

同一檔案可含「A 的交易基礎＋B 的接線＋D 的舊分流」。下表標主處置並拆明保留與刪改內容，不按檔名整批刪除。

## 2. 目前開發進度的證據層級

| 層級／能力 | 固定版本可證明的狀態 | 尚不能推論的部分 |
| --- | --- | --- |
| 語音契約與對話引擎 | 已有 Zod schema、六個工具、slots、意圖路由、state、bounded turn 與 stale epoch 控制 | 不等於目標 19 工具或同通多工作已完成 [C01][C02][C03][C04][C05][C06] |
| 持久性與當通授權 | 已有 snapshot CAS、receipt-bound ownership、command／confirmation 及真資料庫整合測試原始碼 | 未執行本次候選測試；單一 active create intent 仍限制多單 [C07][C11][C12][C13][C15] |
| 自然確認 | `VoiceConfirmationService.accept` 有 speech 與 DTMF 分支；speech 綁 `asr_final`、`confirm_booking` 與固定句 regex | 不是任何自然回答的同一 native LLM 確認；PBX 公開證據契約仍要求 digit 1 [C01][C14] |
| 原生模型與媒體 | 有 adapter、route、provider event 與媒體權威程式；Gemini及collector已有tool response | 已核對共用loop缺統一結果介面、main缺native依賴注入、部分分支丟棄provider audio；需補正式接線，見下方原生清單 |
| 業務範圍 | 已有正式訂單、取消、乘客預約、案件及付款基礎；語音層的能力不等於各 domain 可用程度 | 預約、通用改單、取消、案件、受限退款等需逐一接到正式工具，不能只開 capability flag |
| 人工承接 | 已有 durable handoff queue、席位、prepared bridge、owner commit、activation／recovery 基礎 | 新設計的 waiting-mode、撤回、takeover lease 重綁與 connected 公開投影尚需改造 |
| 語言／地點 | 有語言設定、Geo search／resolve、候選重查與入口欄位 | 國台語混用、自然台語輸出、路口相對位置與各產品停靠規則需獨立證據 |
| 真電話與營運 | 本次只讀 repo；未核對當前 deployed revision、供應商帳戶、線路、席位及實際 cohort | 對當前 live 準備度標 E；不能宣稱已上線，也不能把舊缺憑證紀錄當現在仍未配置 |

舊 [acceptance manifest](../04-uat/unattended-voice-acceptance-manifest.json) 的範圍是原設計 48 AC，summary 記錄 `conditional=6 / live=4 / pending=36 / pass=2`；其中 pass 定義是 hermetic harness。這些歷史分類不是新版完整服務完成率。[舊 live telephony 報告](../04-uat/unattended-voice-live-telephony-evidence.md) 頁首另有 2026-10-02 audit notice，指出下方 benchmark/load 是 synthetic fixture，不能當真 PSTN 或正式 SLA。

本 clone 沒有可讀的 `ai-status.json`／`current-work.md`；它們是機器工作狀態，不由本盤點補造或改寫。因此進度用「已找到的原碼／正式 caller／待補契約／待實測」表達，沒有捏造完成百分比，也沒有在本次文件變更啟動任何開發任務。

## 3. 已核對的現行呼叫路徑

```mermaid
flowchart TD
    S["server.ts / media-worker-server"] --> N["native-voice-route"]
    S --> T["VoiceCallTurnCoordinator"]
    N --> P["passenger-input-route"]
    T --> E["VoiceDialogueEngine"]
    E --> P
    E --> I["IntentRoutingGuard / DialogueState"]
    I -.-> T
    T --> A["VoiceApiClient.requestHandoff"]
    A --> C["Controller: sessions/:id/handoffs"]
    C --> G["VoiceToolGatewayService"]
    G --> D["VoiceDomainToolPorts / Handoff ports"]
    D --> R["現有 domain、repository 與 PBX"]
```

此圖是程式呼叫與注入關係，**不是宣稱 native 入口已在正式環境完整啟動**。`requestHandoff`／`handoffs` 雖以轉接命名，實際承接通用工具批次；gateway 又依 `output.intent` 重寫模型提案。目標切換要同時修 worker、controller、gateway、contracts，不能新增一條 `tool-executions` 後留下舊通用入口繼續執行。[C06][C09][C10]

## 4. 對話、契約、確認與持久化逐項處置

測試欄是已找到的相關原始碼／回歸責任，不表示本次已執行或通過；T-* 路徑見第 7 節。VA-* 是新目標驗收案例。

| ID／分類 | 檔案與 symbol | 正式 caller／現況證據 | 保留與必要變動 | 測試／驗收 |
| --- | --- | --- | --- | --- |
| I01 B | `packages/contracts/src/voice-dialogue.ts`：`voiceToolProposalSchema`、`voiceDialogueOutputSchema` | worker/provider 與 API gateway 共用；目前六工具、單 intent、最多三工具 [C01] | 保留 strict schema；改唯一 registry 與目標工具／結果，移除意圖決定路徑；工具預算保留為資源限制，不用來固定業務類別 | T01、T02；VA-A02、L01–L09 |
| I02 C | 同檔：`VOICE_SPOKEN_REPLY_RULES`、PBX disclosure/readback evidence | prompt 與 PBX/API 驗證引用；強制國語、禁模型說費用／ETA／歷史，確認要求 `asterisk-dtmf`／digit 1 [C01] | 改有效工具事實可說、混語與目的別自然確認；保留 scope、版本、播放與來源驗證 | T03、T04；VA-C、M |
| I03 D | `apps/voice-media-worker/src/dialogue/intent-routing/passenger-input-route.ts`：`routePassengerInput` | `dialogue-engine.ts` 及 `native-voice-route.ts` 在模型前呼叫；regex 將投訴／遺失物當 human request [C02] | 刪正常對話前置語意路由及固定路徑建構；`containsProtectedVoiceContent` 另被 reply guard 引用，須隨替換一起整理，不能留下 dangling import | T01、T05；VA-L03、H03、A01 |
| I04 D | `…/intent-routing/intent-router.ts`：`VoiceIntentRouter.route` | `IntentRoutingGuard` 呼叫；amend/reservation 等導向 handoff，多車與重複來電也有分流 [C03] | 移除以 intent 決定業務 handler 的責任；真實產品資格、重複命令與不可用能力改由 domain/tool 條件判斷 | T02；VA-B02–B05、L04 |
| I05 C | `…/intent-routing/intent-routing-guard.ts`、`capability-registry.ts` | engine 建 guard，預設能力禁 cancel/amend/reservation/multi_vehicle；guard 改寫 tools/terminal [C04] | 移除語意覆寫；能力設定歸單一後端 registry，未接線的功能可回 unavailable，但不自動轉人 | T02；VA-A01–A03、B12 |
| I06 B | `…/dialogue/dialogue-engine.ts`：`turn`、`boundedStage` | coordinator 建立；先 route 再模型、guard、state；非 policy 路由中模型提出 knowledge tool 會被拒 [C05] | 保留 deadline、abort、epoch、持久提交對帳；將主要責任整合進單一 native event loop，移除前後固定路由／policy 專路 | T01、T05、T06；VA-L02、R01–R08 |
| I07 B | `apps/voice-media-worker/src/dialogue/dialogue-state.ts`：`apply`、`unresolvedAddress` | engine／coordinator 使用；reason map 再次把 cancel/amend/reservation/complaint/lost_property 轉人，固定兩輪不清楚／地址修復即轉 [C18] | 重用可序列化 snapshot、history；改多 task/location revision、焦點與獨立 operation，刪類別 handoff 與固定兩輪終止 | T01、T03；VA-L、G03、G11 |
| I08 B | `…/dialogue/call-turn-coordinator.ts`：`attach`、`persistDraft`、`executeTools` | media worker 呼叫；有可信 input epoch、control queue、API tool batch；native 地點要求 query 字面出現在當輪 transcript [C07] | 保留來源、epoch、CAS／晚到結果處理；改 utterance 因果綁定、同一 session 工具回送、多工作；移除 intent→purpose 與字面 query gate | T06；VA-M08、R02–R08、A04 |
| I09 C | `…/dialogue/reply-guard.ts`：`guardSpokenReply` | engine 及 native 出口使用；commitment regex 即使有工具事實仍可攔截費用／退款／ETA [C08] | 保留資料來源、敏感資訊與播放權威責任；以受控關鍵回讀＋授權結果替代一般原生語音的全域關鍵字禁說／固定句 fallback | T03、T05；VA-B06、M06、A03 |
| I10 B | `apps/api/src/modules/voice-booking/voice-tool-gateway.service.ts`：`execute` | controller 每批建立；schema 後又依 intent 覆寫 handoff，handoff 後 stopped [C06] | 保留逐工具認證、scope、owner/lease 與資源狀態檢查；刪 semantic rewrite，改單一工具執行與可恢復結果、waiting-mode 能力 | T01、T02、T05；VA-H04–H12、A01 |
| I11 B | `…/voice-booking.controller.ts`：`requestHandoff`；worker `server/voice-api-client.ts` 同名方法 | `@Post("sessions/:sessionId/handoffs")` 實際手動組 gateway/domain ports；`VoiceBookingModule` 注入依賴 [C09][C10] | 同步改為正式 executeToolCall／tool-executions；移除誤名通用 route/alias。PBX 內部 bridge/readback 協定依職責保留 | T06；VA-A01–A04 |
| I12 B | `…/voice-session.service.ts`：`DIALOG_STATE_TRANSITIONS` | controller、handoff、callback及持久化使用；reporting只能closed/handoff，handoff_pending無一般AI恢復 [C11] | 保留session/owner/version/CAS；分離通話、工作、轉接；收據完成只更新action，撤回排隊可回正常服務 | T07、T06；VA-L09、H05、R05 |
| I13 A＋B | `…/voice-session.repository.ts`、worker `dialogue/dialogue-persist-port.ts` | service/controller與trusted coordinator形成snapshot／control event鏈；有取消中提交對帳 [C12] | 保留加密、版本、CAS、purge／事件去重；擴充新snapshot內容、多task與application event checkpoint，不能丟掉晚到已提交狀態 | T06、T08；VA-R05–R08 |
| I14 B | `apps/api/src/modules/voice-booking/voice-booking.repository.ts`：`promoteQualifiedDialogueDraft`／`findActiveCreateIntent` | draft/authorization/evidence/order-fence/metrics均讀；insert按session衝突、查create intent `LIMIT 1` [C13] | 改task/action選擇與call–resource關聯；保留per-action去重、draft版本、receipt。不能僅新增表而讓reader仍取第一單 | T07、T08；VA-L04、G11、A06 |
| I15 B | `…/voice-booking-authorization.service.ts`、`voice-order-fence.ts` | gateway查當通訂單；callcenter／multi-taxi等人工入口也使用voice fence [C15] | 重用匹配succeeded receipt的ownership；改多資源授權及pending action查詢，防AI/人工重複處理；不信可寫linkedOrderId | T08；VA-S01、H09、L04 |
| I16 B | `…/voice-confirmation.service.ts`：`beginReadback`／`accept` | controller/PBX證據與command acceptance使用；speech已存在，但只接受`asr_final`＋固定確認叫車句regex；另有DTMF [C14] | 保留locks、播放證據、版本、期限與單次消耗；替換為同一native LLM語意decision來源，泛化effect/purpose、單active slot | T04、T08；VA-C01–C12 |
| I17 B | `infra/migrations/V0082__call_session_order_cardinality.sql`、`V0086__voice_persistence_domain_schema.sql`、`V0088__voice_runtime_identity_linkage.sql` | canonical與runtime兩組call/order資料有一通一單約束；voice.intent是持久命令，不是classifier [C16][C19][C20] | 新migration改相關基數與回填；保留每action唯一性與歷史證據。不可改寫舊migration或重建錯誤call唯一索引 | T07、T08；VA-A06–A08、L04 |
| I18 B | `…/voice-evidence.service.ts`、`voice-booking-metrics.service.ts` 的 `findActiveCreateIntent` caller | 證據查詢與metrics沿同一active create假設，module evidence factory亦引用 [C17] | 跟隨明確action/proposal取得證據與統計；歷史錄音、稽核、retention繼續保留，不用單一主要訂單當整通真值 | T04、T08；VA-C11、R05、A06 |

## 5. 原生語音、PBX、知識與地理處置

本節 `N-*` 的測試若簡寫 `uv-native-* / uv-pbx-* / uv-rec-* / uv-rag-*`，完整目錄均為 `tests/unit/voice-native-sip-gcp/`。它們包括 fixture、socket replay 與正式組件的測試；不是本輪真電話通過證明。

| ID／分類 | 檔案與 symbol | 正式 caller／現況證據 | 保留與必要變動 | 測試／驗收 |
| --- | --- | --- | --- | --- |
| N01 B | `apps/voice-media-worker/src/server.ts`：CLI `main()` | `require.main` 真入口 options預設空物件；native factory依`options.nativeVoiceTransportFactory`或`nativeVoiceDuplexSessionFactory`，WAV renderer/native provider/output authority也依options [N01] | 保留API binding、PBX、錄音、shutdown；把真transport、native scheduler/tools及回讀接入正式composition，不能只靠測試注入或env flag | uv-native-002/003；VA-A04、R、M08 |
| N02 B | `apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts`：`composeNativeVoiceDuplexSessionFactory` | main呼叫；沒有transportFactory或token便回undefined；這個factory建立OpenAI session [N02] | 重用factory/config邊界，接實際供應商transport；Gemini有class不等於這裡已啟用 | uv-native-002；VA-A04 |
| N03 B＋D | `apps/voice-media-worker/src/server/native-voice-route.ts`：`NativeVoiceCallRoute` | attach bridge正式路徑；input starter依supportsInputTranscript，有outputAuthority/narration時略過provider audio，工具等response terminal [N03] | 保留call/epoch/fence；重構同session tool loop與正常native音訊，拆轉錄和input causal event；刪全面丟音訊分支 | uv-native-002/003；VA-R01/R03/R05、M08、C04/C05 |
| N04 B | `apps/voice-media-worker/src/providers/native-voice/duplex-transport.ts`：`NativeAudioDuplexSession` | route與OpenAI/Gemini共用interface；無統一submitToolResult [N04] | 重用audio/cancel/truncate/events，補tool result/application event與來源關聯；不用重寫各provider協定 | uv-native-001；VA-L08、R |
| N05 B＋D | `apps/voice-media-worker/src/providers/native-voice/shared-gate-bridge.ts`：`DRTS_REALTIME_TOOLS` | OpenAI/Gemini/fixture/collector共用；手寫五工具，缺canonical已有的RAG [N05] | 刪重複catalog，由registry生成；保留schema與fence；barge-in不能誤刪正常確認slot | uv-native-001/004；VA-A02、C04/C05 |
| N06 B | `apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts` | factory建立；有audio/reconnect/requestResponse，speech事件受transcript設定控制，未找到function_call_output發送 [N06] | 重用協定及重連；補原call ID結果回送與input事件解耦，不能另開文字對話補結果 | uv-native-001/002/004；VA-L08、M08、R |
| N07 A＋B／E | `apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts`：`sendToolResponse` | comparison collector實際呼叫；有generation/call ID檢查與functionResponses；未找到main factory正式選用 [N07] | 保留已實作tool response，統一介面；正式產品選用及等價插話協定列E。不可說所有adapter都沒有回送 | uv-native-004；VA-R02/R03/R06 |
| N08 A＋B | `apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket.ts`、`comparison-collector.ts` | 已有network transport factory及hosted評測caller；main未注入 [N08] | 重用transport與評測，核對產品接線；signed benchmark runner不是正式電話runtime，live效能仍E | uv-native-004；VA-A04、D2/D3 |
| N09 B | `apps/api/src/modules/voice-booking/voice-handoff.service.ts`：`initiateHandoff` | tool ports/controller呼叫；enqueue立即改coordinator、lease+1、handoff_pending [N09] | 重用CAS/summary/durable queue；拆enqueue與takeover，waiting保留AI、接管才fence與rebind | uv-pbx-003；VA-H04–H12 |
| N10 B | `apps/voice-media-worker/src/handoff/pbx-handoff-worker.ts`：`processHandoff` | server有PBX/API時attach；目前reserve/dial前先fence AI [N10] | 改等待時點；保留answered→prepare→complete→activate及清理／回撥重試 | uv-pbx-003、uv-pbx-003-callback；VA-H |
| N11 A＋B | `apps/voice-media-worker/src/pbx/pbx-gateway.ts`：completion／activation／recovery | worker正式呼叫；已有relay ready、ARI proof、DB owner commit、verify owner、activate與lost-reply對帳 [N11] | 保留proof/attempt/lease/generation/cleanup；補takeover重綁與durable media ack。不能稱現有handoff毫無接通檢查 | uv-pbx-003；VA-H06–H09 |
| N12 A＋B | `apps/api/src/modules/voice-booking/voice-booking.controller.ts` PBX endpoints、`VoiceHandoffService` prepare/verify | VoiceApiClient→controller→service驗同session/scope/endpoint/origin/attempt [C09][N09] | PBX內部協定與通用AI工具入口職責不同，保留；改takeover/rebind/ack的合法狀態，connected投影等真正媒體 | uv-pbx-003；VA-H06–H08 |
| N13 A＋B | `apps/api/src/modules/callcenter/voice-handoff-queue.service.ts`、`voice-handoff-queue.repository.ts` | handoff與客服claim入口；DB queue、single-open、claim/bridge共用交易 [N12] | 保留持久queue和locks；增cancel-vs-takeover、最新摘要、多工作與media狀態 | uv-pbx-003；VA-H05/H06/H09 |
| N14 A＋B | `apps/voice-media-worker/src/recording/pbx-recording-source.ts`：`createPbxRecordingContinuationSource` | main真建source；已有directional／paired PCM、可信scope、coverage、closure [N13] | 重用錄音來源、checkpoint與continuation；自然確認證據接入同鏈。不可引用factory舊註解推論整套無closure | uv-rec-002、uv-rec-002-pbx-paired-source；VA-C、R07 |
| N15 A＋B／E | `apps/voice-media-worker/src/recording/recording-adapter-factory.ts`、object store clients及API recording factory | main選GCS/S3，API有finalize authority；舊adapter仍有`UnconfiguredRecordingClosureLedger`，新continuation已有closure [N14][N13] | 分清兩條基礎責任再整合，保留物件存放／journal／immutable receipt；live bucket、retention配置列E | uv-rec-001/002；VA-C11、A05 |
| N16 A＋B | `apps/api/src/common/auth/voice-capability.service.ts`、guard、module factories | workload issue/controller驗session/resourceScope/routeProfile/lease/scopes [N15] | 重用可信機器能力，增加新tool/action scope；乘客identity grant仍是不同責任，不讓模型自造權限 | T06、uv-rag-002；VA-S、R02 |
| N17 A＋B | `apps/api/src/modules/voice-passenger-knowledge/`：retrieval、repository、scope filter | knowledge module exports，VoiceBookingModule imports，controller正式傳給domain ports；已有approved/visible/effective scope與來源 [N16] | 重用RAG與lexical alias，不另建vectorDB；拆除前置policy分類，由LLM自主選工具，混語query需驗收 | uv-rag-001/002/003；VA-L02、S04 |
| N18 A＋C／D | `apps/voice-media-worker/src/language/language-router.ts` | class有1/2/3提示，但apps中未找到正式instantiate；coordinator真用replyLanguagesFromEnv/resolveReplyLanguage [N17] | 保留已驗證回覆能力概念；清理無需要的數字選語class/exports/tests，改自然偏好。不能以class存在聲稱線上真的播IVR | `tests/unit/uv-exec-011.test.ts`、T03；VA-M |
| N19 A＋B | `apps/api/src/modules/geo/voice-location.service.ts`、`geo.service.ts`與domain ports `selectedLocation` | GeoModule→draft注入；已有provider/入口/來源/120秒新鮮度；selectedLocation已重查stable identity→fresh candidate ID [N18][D01] | 重用可信地理和候選重查；加task/revision、typed更正、路口／相對位置及各產品接送資格；不是只刪exact gate | uv-exec-013、qualified-readback-composition；VA-G01–G11 |

## 6. 訂單、驗證、客服與金流處置

| ID／分類 | 檔案與 symbol | 正式 caller／現況證據 | 保留與必要變動 | 測試／驗收 |
| --- | --- | --- | --- | --- |
| D01 B | `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`：`execute`、`prepareBooking` | controller正式組裝；接Geo、status、RAG與booking deps，prepare目前傳on_demand [D01][C09] | 保留真domain ports和可信scope，擴目標工具、獨立prepare/present、task與結果回送 | `voice-domain-tool-ports.test.ts`、`qualified-readback-composition.test.ts`（`tests/unit/audit-voice-application-regression-20261018/`）；VA-A02/B02/G08 |
| D02 C／D | `apps/api/src/modules/voice-booking/voice-operation-policy.service.ts`：取消／查詢scaffold | module有註冊，但controller建gateway未傳optional policy；在apps/packages exact methods查無正式evaluate/executeCancel caller，tests直接呼叫 [D02][C09] | executeCancel尾端改`mockActiveOrders`、費用硬碼50；替換真交易後刪正式mock路徑，勿把module registration或單元綠燈當取消可用 | T02；VA-B04/B05/B12/C09 |
| D03 A＋B | `apps/api/src/modules/owned-mobility/owned-mobility.service.ts`：`cancelOwnedOrder` | controller與multi-taxi呼叫；持久分支鎖order/assignment/task並更新資源、quota、jobs/outbox [D03] | 重用真取消；同交易加入voice grant、proposal、確認消耗與fee/policy/version。正式voice必需持久分支，不能用system bypass；account_passenger只適用相應multi-taxi產品 | `tests/unit/pax-booking-history-20261009/production-cancellation-fixture.ts`、`tests/unit/owned-referral-business-journey/four-stage-cancellations.test.ts`；VA-B04/C09/R07 |
| D04 B | `apps/api/src/modules/voice-booking/voice-booking-draft.service.ts` | domain ports／controller正式注入；型別有scheduled，但實作拒絕非on_demand [D04] | 重用contacts/location/qualification與immutable draft，依可售產品接scheduled能力，不刪草稿基礎 | `tests/unit/uv-exec-013.test.ts`、T04；VA-B01/B02/C01 |
| D05 A＋B | `apps/api/src/modules/passenger-app/booking/passenger-booking.service.ts`：`createRide`；repository `commitBooking` | PassengerAppModule/controller；檢查scheduled fare snapshot ownership/expiry/route/time，走trusted multi-taxi與共同交易 [D05] | 重用預約與receipt、snapshot檢查；新增適用產品voice adapter，不能把模型passengerConfirmedAt當證據或所有電話單冒作多元計程車 | `tests/unit/pax-booking-history-20261009/booking-atomicity.test.ts`、`tests/unit/pax-qa-20261009/booking-history.postgres.test.ts`；VA-B02/R02/R04 |
| D06 A＋B | 同service：`getRideList`、`getRide`、`assertRideOwner` | passenger controller正式讀取，repository及multi-taxi核訂單歸屬 [D05] | 重用ownership與安全不可見結果；建立voice/代理grant及最小投影，不用ANI或模型verifiedPhone | `booking-access.test.ts`、`booking-realm-guard.test.ts`（同booking-history目錄）；VA-L06/B06/S01 |
| D07 A＋B／E | `apps/api/src/modules/multi-taxi/multi-taxi.service.ts`：`createTrustedPassengerRide` | PassengerBookingService呼叫；核營運授權、passenger及shared commit，建立order/access token [D06] | 重用符合產品的授權交易；voice line→product mapping需明確配置，普通計程車適用範圍列E，不能假定全通用 | `apps/api/tests/unit/multi-taxi-passenger-authority.test.ts`；VA-B01/B02/B12 |
| D08 B | `apps/api/src/modules/owned-mobility/owned-mobility.service.ts`：`updateTenantBooking` | tenant controller入口；有真locks/CAS與route/resource/cutoff/governance檢查，屬企業訂單 [D03] | 重用規則，抽唯讀preview與合法passenger/voice command；既有prepare可能寫governance，不能直接包成無副作用工具或假扮tenant | `tests/unit/tenant-booking-lifecycle-canonical-flow-20261015/lifecycle-commands.test.ts`；VA-B03/B11/C09 |
| D09 A＋B | `apps/api/src/modules/complaint/complaint.service.ts`、`complaint.repository.ts`：乘客intake | PassengerComplaintService驗booking後建case；repository真transaction/ownership/idempotency/timeline，passenger controller目前只有POST [D07] | 重用建案；補voice source、prepare/confirm/append及乘客可見get_customer_case。不可把ForOps調查資料整包回模型 | `tests/unit/pax-receipt-complaint-20261009/complaint-intake.test.ts`、`tests/unit/pax-qa-20261009/receipt-complaint.postgres.test.ts`；VA-B07/B08/S01 |
| D10 A＋B | `apps/api/src/modules/callcenter/callcenter.controller.ts`：`transferCallToComplaint` | POST transfer-to-complaint建CRM case後link call，有command idempotency [D08] | 重用電話案件關聯；這個transfer是建案，不是PBX轉接；改多資源關聯而非刪真正handoff | `apps/api/tests/integration/int-cti-complaint-link-ack.test.ts`；VA-B07/L05/A06 |
| D11 A＋B／E | `apps/api/src/modules/passenger-app/payment/payment-refund.service.ts`及controller | 正式platform route需billing:write/platform_admin；只接reason、退款全額，原PSP/去重/未知讀回已存在 [D09] | 重用PSP與journal；補受限政策退款command與review effect。現碼不證明部分退款／voice自動核准，不能給AI admin | `tests/unit/pax-payment-core-20261009/refund-workflow.test.ts`、`tests/unit/pax-qa-20261009/payment-http.test.ts`；VA-B09/B10/R04/S01 |
| D12 A＋B | `apps/api/src/modules/passenger-app/otp/passenger-otp.service.ts` | OTP controller接受provider/purpose/target；現purpose是login/link/verify_contact_phone [D10] | 重用challenge/expiry/attempt/消耗；補voice用途與resource grant、callback_contact。登入token或contact驗證不能等同全域voice權限；市話有適用替代方式 | `tests/unit/pax-otp-20261009/otp.test.ts`、`tests/unit/pax-qa-20261009/otp-oauth.postgres.test.ts`；VA-S01/S05/H10 |
| D13 A＋B | `apps/api/src/modules/voice-booking/voice-callback.service.ts`、`voice-callback.controller.ts` | controller→createCallbackDurable；PBX handoff→createPbxCallback，真DB task/receipt/sealed contact/consent版本；PBX現要求coordinator/handoff owner和digit 1 [D11] | 重用callback全基礎；改AI waiting/native同意、限callback contact_ref、取代原handoff的CAS/fence與對帳，不能把整個callback叫mock重寫 | `tests/unit/voice-callback-create-receipt-20261018/create-receipt.postgres.hosted.test.ts`、`tests/unit/voice-native-sip-gcp/uv-pbx-003-callback.test.ts`；VA-H10/H11/C11/R02 |

### 6.1 客服前端及 API client 相依

| ID／分類 | 檔案／正式責任 | 保留與必要變動 | 測試／驗收 |
| --- | --- | --- | --- |
| U01 B | `apps/ops-console-web/app/callcenter/ai-assist.ts`：`AssistDraftView`／`applyAssistDraft`；`ai-assist-panel.tsx`：`HandoffQueueList` [U01] | 保留真人已編欄位不被AI覆寫、以offers提示新值及queue顯示；單submittedOrderId擴多task/action/receipt與media狀態 | `apps/ops-console-web/tests/unit/callcenter-ai-assist.test.ts`、`callcenter-ai-exceptions.test.ts`；VA-L04/H08/H09 |
| U02 B | `apps/ops-console-web/app/callcenter/page.tsx`：`buildSessionActions`及單order/dispatch trace讀取 [U02] | 現依linkedOrderId；同步改多資源工作列表、收據與queued/connecting/human權威，不能只改DB漏前端 | 同上；VA-A06/H08/L05 |
| U03 B | `apps/ops-console-web/app/callcenter/voice-callbacks/page.tsx`；`packages/api-client/src/index.ts`：`listVoiceCallbackTasks` [U03] | 保留sealed contact／consent與正式callback端；擴多任務關聯及callback/handoff互斥狀態，更新client types | 同callback與客服測試；VA-H10/H11/A06 |

人工工作台的資料標籤、輔助提示與既有人員操作入口，不等於要刪的自主語音 intent classifier。保留人工工作流程及授權，讓它與AI共用相同resource/action/receipt，避免誤刪營運能力。

## 7. 測試依賴與證據使用方式

| 代號 | 已存在的測試原始碼 | 本次重構用途 |
| --- | --- | --- |
| T01 | `tests/unit/uv-exec-012.test.ts` | bounded turn、stale epoch、tool gateway；替換其舊intent假設，保留取消／競態責任 |
| T02 | `tests/unit/uv-exec-020.test.ts` | 現有能力分流／取消policy測試含mock；分流預期須重寫，不能用條件取消單元測試當真取消接線證明 |
| T03 | `tests/unit/callcenter-ai-assist-20261111/natural-replies.test.ts`、`voice-dialogue-rules.test.ts` | 自然回覆及state；將禁說／固定兩輪轉人的舊預期改成新語意與資料權威 |
| T04 | `tests/unit/uv-exec-014.test.ts` | 確認與證據基礎；新增native回答與多effect、purpose、播放／輸入競態 |
| T05 | `tests/unit/voice-native-sip-gcp/uv-rag-002.test.ts`、`uv-rag-003.test.ts` | 真實scope/knowledge接線與fixture場景；保留知識授權，刪「必須模型前分流」預期 |
| T06 | `tests/unit/audit-voice-application-wiring-20261003/` 中coordinator、snapshot、cancelled persist、capability composition測試 | 保留可信epoch、模糊提交與控制事件恢復；改同一native tool loop；非真電話證據 |
| T07 | `tests/unit/uv-exec-007.test.ts`、`apps/api/tests/integration/uv-exec-002.integration.test.ts` | session／repository／基數遷移；區別資料庫整合與單元替身 |
| T08 | `tests/integration/unattended-voice-postgres.integration.test.ts` | 已有真PostgreSQL兩實例race/crash、mixed-entry fence、callback與snapshot案例；需隔離test DB，擴充多action及handoff新時點 |

本盤點只讀上述測試及其依賴，**沒有執行這些測試**。`UV_BOOKING_TEST_DATABASE_URL` 測試要求明確隔離環境；本次不為取得綠燈啟動本機產品或資料庫。新[驗收文件](../04-uat/target-voice-customer-service-acceptance.md)是完整目標判準，舊測試保留有價值的不變條件，衝突的預期在實作時一併更新，不能留下新舊兩套相反綠燈。

## 8. 廢棄清理矩陣

| 待廢棄的責任 | 不能漏掉的相依 | 移除時點與完成證據 |
| --- | --- | --- |
| 模型前乘客語句regex分類 | engine、native route、passenger helper exports、reply guard import、pre-model policy/handoff tests | 新native loop完成後整組移除；正式caller trace沒有前置分類 |
| 模型後intent覆寫／類別固定轉人 | IntentRoutingGuard、IntentRouter、DialogueState reason map、API gateway map、prompt、tests | 同一變更波移除；取消/預約/客訴負例與正常完成都通過 |
| 單一工作／一通一單 | snapshot、repository LIMIT 1、三組migration的約束、authorization、order-fence、evidence、metrics及UI | 資料回填、reader/writer協同切換；同通兩單且每action去重成立 |
| 舊數字選語設計／未找到正式caller的class與固定句確認 | language router、prompt、PBX evidence schema、recording/callback目的、confirm regex、播放器事件；未證實現行線路播放選語IVR | 自然語音確認與混語驗收完成；保留可選輔助按鍵但不形成第二服務入口 |
| 重複provider工具清單／誤名handoffs通用入口 | shared bridge、provider catalog、client/controller、schema、測試及文件 | 單registry生成並同步切route；無永久compat alias／舊SDK出口 |
| 正式mock取消／硬編碼費用 | voice policy的mock map、正式注入、預覽與commit、測試fixture邊界 | 真domain接通且有收據；fixture僅存測試，不被production composition引用 |
| 全域禁止模型說有效事實／丟棄所有native audio | spoken rules、reply guard、native output authority、一般narration與確認播放器 | 重要回讀局部控制、正常native回覆可播；ownership和插話fence保留 |
| 新舊engine長期並存 | feature flags、路由、env樣板、部署參數、健康檢查、操作手冊、舊測試期待 | 協調切換後列出唯一正式版本；用git歷史保留舊實現，不留備援分類器 |

程式清理以「責任與caller」為單位。不能全文搜尋 `intent` 後刪光，也不能把所有regex移除：UUID、schema、格式或可信資料校驗仍有用途。移除的是替模型決定乘客需求與業務路徑的分類規則。

## 9. 工作包、依賴與完成條件

以下 W0–W7 是里程碑；可交給 agent 的細分內容已補為[33 項平行任務規格](target-voice-customer-service-execution-tasks.md)及[task manifest](target-voice-customer-service-task-manifest.json)，涵蓋53項盤點、19工具與86驗收的責任對照。這些是待開發定義，不是已啟動或已完成任務；正式登錄由 `VCS-REGISTER-001` 沿既有 control plane 執行。

| 工作包 | 依賴 | 具體交付 | 完成證據 |
| --- | --- | --- | --- |
| W0 目標與盤點 | 本套文件 | 固定範圍、19工具、資料/權威邊界、A/B/C/D/E與未決證據 | 文件交叉審查，沒有把目標冒稱現況 |
| W1 單registry與native執行接線 | W0 | schema、execute入口、結果回同session、input因果、正式main注入；準備刪舊分流 | VA-A01/A02/A04、R01/R03/M08；真provider讀工具循環 |
| W2 多工作與自然確認 | W0，與W1協調契約 | task/action、多資源關聯、新confirmation evidence、現有receipt恢復、migration | VA-L04/L05、C全組、A06；真DB競態 |
| W3 正式domain能力 | W1/W2 | 預約、查改取消、case、voice grant、callback contact、受限refund命令 | VA-B與S；真業務收據，正式路徑無mock |
| W4 混語與Geo | W1，與W2/W3地點契約一致 | 多語能力證據、typed線索修訂、候選scope、產品化pickup validation | VA-M、VA-G；真電話／可信地圖與營運資料 |
| W5 暖轉與人工工作台 | W1/W2，可與W3並行 | waiting、撤回、takeover、lease rebind、activation ack、callback競態、權威交接 | VA-H全組；真席位與媒體證據 |
| W6 清理與協調切換 | W1–W5各開放範圍完成 | 刪舊路由及相依、資料dry run、reader/writer/UI同步、drain、回復演練 | VA-A03/A05–A08，無殘留舊入口 |
| W7 產品完整驗收 | W6及所需外部條件 | 全cohort、各語言／產品範圍、延遲容量與完整工作結果 | UAT全部必需案例有相應證據；未測能力仍明列 |

內部工作包依細分任務的真正硬依賴並行，某項完成就放行其後續，不等整個 W1/W2/W3 全部完成。契約、資料、共用交易、PBX及正式接線各有單一 writer，禁止平行 agent 直接修改同一共享檔；caller 破壞性切換由同一 COMPOSE 候選閉合。對外只有一個正式系統。W1 的讀工具示範、W3 某一項交易或W5單次轉人成功，都不等於完整語音客服完成。

## 10. 資料遷移、切換與回復

1. **建立相依清單。** 核對所有 `findActiveCreateIntent`、call/order linkage、confirmation及receipt reader/writer；識別使用canonical與runtime資料表的程式，不只改一個索引。
2. **新增前向migration。** 擴充多task/action/call–resource關聯及新證據欄位；回填歷史單一關聯，對帳訂單、付款、案件與receipt數量及identity。保留`voice.intent`、action key與歷史錄音／稽核。
3. **驗證不變條件。** 同一action重試只有一個業務效果；同通多單不互覆；舊linkedOrderId不再作唯一權威。新的資料約束能支持新行為，不能只移除unique而失去所有去重。
4. **準備一致發版包。** worker/API/contracts/controller/UI及工具設定一起完成。移除舊通用route、router與alias；未開放能力明確不可執行，不留兩套不同引擎靠flag切換。
5. **協調切換。** 暫停新的AI進線，既有通話drain或完成人工交接；處理所有accepted操作的持久收據。部署一致版本、核對唯一正式路徑與資料完整性，完成smoke後才恢復新進線。
6. **回復策略。** 必要時暫停AI新受理，由真實可用的既有營運承接；只有能讀取新資料且符合相同業務不變條件的完整版本可以回復。不可把一通多單資料丟回只懂單單的舊engine，不重建舊call唯一索引、不刪已完成receipt。

drain是一次切換期間的通話收尾，不是永久保留legacy/v2路由。歷史資料來源版本可以保存作稽核，不意味需要相容的舊執行API。DB與外部PBX／PSP也不宣稱跨系統原子提交，依原action／attempt持久對帳與補償。

## 11. E 類未知與下一步證據

| 未知項 | 為何不能由本次讀碼判定 | 需要的證據 |
| --- | --- | --- |
| 當前線上revision及設定 | repo HEAD、部署檔與實際運行可不同 | 授權環境的deployed SHA、worker/API/PBX設定與可追溯部署紀錄 |
| 國台語／混語品質 | language enum、prompt與adapter存在不證明電話品質 | 固定provider/model/profile的分層真人音訊、任務／誤確認／輸出評分 |
| 真SIP線路、媒體及客服席位 | 舊報告或目前原碼不證明現行外部配置 | 當前線路測試、bridge/activation、雙向可聽、無席位與回撥演練 |
| 各產品的路口／入口／停靠資料 | Geo抽象與欄位存在不代表provider及營運資料齊全 | 已配置資料源、版本、一般計程車規則、自駕approved points/ODD與真案例 |
| 自動退款政策及部分退款 | 管理端退款基礎不能推定voice有政策授權或partial能力 | 產品policy、受限command、PSP契約、去重及對帳證據 |
| 具體SLO與容量／成本 | 本次未量測，不用合成報告推估已達成 | 真電話cohort及p50/p95/p99、並發、失敗率、實際設定與費用來源 |
| 全部外部caller／資料遷移影響 | 目前可查repo邊界，無外部client inventory | 上線前caller/route使用記錄、資料dry run與部署協調清單 |

上述未知不阻止設計與可重用程式重構，也不應拿來把正常業務全部轉人工；它們界定的是哪一種能力尚缺何種實際證據。

## 固定版本原始碼來源

以下連結一律固定於本次基準；本文的新工具、資料模型與工作包是設計處置，不由這些來源宣稱已實作。

[C01]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/packages/contracts/src/voice-dialogue.ts
[C02]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/dialogue/intent-routing/passenger-input-route.ts
[C03]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/dialogue/intent-routing/intent-router.ts
[C04]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/dialogue/intent-routing/intent-routing-guard.ts
[C05]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/dialogue/dialogue-engine.ts
[C06]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-booking/voice-tool-gateway.service.ts
[C07]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/dialogue/call-turn-coordinator.ts
[C08]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/dialogue/reply-guard.ts
[C09]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-booking/voice-booking.controller.ts
[C10]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/server/voice-api-client.ts
[C11]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-booking/voice-session.service.ts
[C12]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/dialogue/dialogue-persist-port.ts
[C13]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-booking/voice-booking.repository.ts
[C14]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-booking/voice-confirmation.service.ts
[C15]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-booking/voice-order-fence.ts
[C16]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/infra/migrations/V0088__voice_runtime_identity_linkage.sql
[C17]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-booking/voice-evidence.service.ts
[C18]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/dialogue/dialogue-state.ts
[C19]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/infra/migrations/V0082__call_session_order_cardinality.sql
[C20]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/infra/migrations/V0086__voice_persistence_domain_schema.sql
[N01]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/server.ts
[N02]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts
[N03]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/server/native-voice-route.ts
[N04]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/providers/native-voice/duplex-transport.ts
[N05]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/providers/native-voice/shared-gate-bridge.ts
[N06]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts
[N07]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts
[N08]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket.ts
[N09]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-booking/voice-handoff.service.ts
[N10]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/handoff/pbx-handoff-worker.ts
[N11]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/pbx/pbx-gateway.ts
[N12]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/callcenter/voice-handoff-queue.service.ts
[N13]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/recording/pbx-recording-source.ts
[N14]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/recording/recording-adapter-factory.ts
[N15]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/common/auth/voice-capability.service.ts
[N16]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-passenger-knowledge/passenger-knowledge-retrieval.service.ts
[N17]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/voice-media-worker/src/language/language-router.ts
[N18]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/geo/voice-location.service.ts
[D01]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts
[D02]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-booking/voice-operation-policy.service.ts
[D03]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/owned-mobility/owned-mobility.service.ts
[D04]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-booking/voice-booking-draft.service.ts
[D05]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/passenger-app/booking/passenger-booking.service.ts
[D06]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/multi-taxi/multi-taxi.service.ts
[D07]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/complaint/complaint.repository.ts
[D08]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/callcenter/callcenter.controller.ts
[D09]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/passenger-app/payment/payment-refund.service.ts
[D10]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/passenger-app/otp/passenger-otp.service.ts
[D11]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/api/src/modules/voice-booking/voice-callback.service.ts
[U01]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/ops-console-web/app/callcenter/ai-assist.ts
[U02]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/ops-console-web/app/callcenter/page.tsx
[U03]: https://github.com/ajoe734/drts-fleet-platform/blob/05f0578c379c5eb5fbfd5fe1b26b43f98079fb0a/apps/ops-console-web/app/callcenter/voice-callbacks/page.tsx
