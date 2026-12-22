# VCS-CLEANUP-001：53 項盤點逐項處置確認與全 repo reference 證據

> **2026-12-15 後續驗證：** 以下保留 12/08 的查核快照及任務歷史，不代表目前所有殘留已清除。
> 六個 unit-only factory、孤兒型別與未用語言 heuristic 已由 #4075（2026-12-16）與 #4229（2026-12-21）移除；embedded confirmation/state、舊 worker composition 與退休 app 尚有具體搬遷工作。
> 請讀[最新驗證](../04-uat/project-remediation-verification-20261215.md)、[逐組測試承接](../04-uat/voice-factory-cleanup-verification-20261215.md)與[V09後續收斂](project-remediation-work-items-20261215.md#v09)。本註記不改寫原卡已記錄的 done／候選歷史。

- 日期：2026-12-08，Asia/Taipei。
- 任務：`VCS-CLEANUP-001`（owner `Claude`，reviewer `Claude2`）。
- 查核基準：此 worktree `claude/vcs-cleanup-001`，fork 自 `origin/dev@687ba218a0818f748295f8ad65c7fec053dddefe`（含 `VCS-COMPOSE-001` #3684）。本文件所有「已確認」結論均以此 SHA 的實際原始碼為準；凍結候選 F 已合併，merge SHA `527724b19293821ee38ed7005c2158102cbfa33c`（PR #3686），第 7 節記錄其與交審 SHA 的樹狀一致性複核，完整 manifest 見 [release-candidate.md](../04-uat/voice-customer-service-release-candidate.md)。
- 依據：[53 項盤點](voice-architecture-inventory-and-selective-refactoring.md)、[33 項任務](target-voice-customer-service-execution-tasks.md#7-53-項盤點與19工具沒有漏分工)、[86 驗收 VA-A03](../04-uat/target-voice-customer-service-acceptance.md)、[稽核報告](../04-uat/voice-llm-redesign-completion-audit-20261208.md)、[異議回覆索引](../04-uat/voice-llm-redesign-verification-feedback-20261208.md)。
- 範圍：本次只讀碼與執行既有 scoped 單元測試，沒有啟動產品服務、PG/Compose 或瀏覽器伺服器（VM 限制），沒有修改 33 項任務板之外的產品碼。`apps/voice-media-worker/src/dialogue/intent-routing/` 在此 SHA 已不存在，本任務對該 write_scope 無需新增程式變更；交付即為本證據文件與下方 release-candidate 文件。

## 1. 任務板相依狀態（查核時點）

查核時 `ai-status.sh list` 顯示 53 項盤點對應的全部 25 個上游任務（`VCS-REGISTER-001` 至 `VCS-COMPOSE-001`，含 `VCS-EVAL-001`）均為 `done`，`reviewer` 均已 approve；`VCS-CLEANUP-001` 是目前唯一 `backlog`，`VCS-DBQA-001`／`VCS-INTEGRATION-001`／`VCS-JOURNEYQA-001`／`VCS-TELEPHONY-001`／`VCS-LANGGEOQA-001`／`VCS-RELEASE-001` 均為 `blocked`，等待本任務凍結的候選 F。這是本次 53 項逐項核對的機器狀態依據，不是本文件自行宣告。

## 2. 53 項盤點逐項處置確認

下表沿用盤點文件原 ID／分類；「處置確認」是本次在上述基準 SHA 對實際原始碼的查核結果，不是重新執行各 owning task 的完整驗收。D／部分 D 類（移除責任）逐項直接讀碼確認；其餘 A／B／C 類以 owning task 的 `done`＋reviewer 時間戳記為交付閉合證據，僅對第 3 節全 repo reference 掃描命中的檔案額外直接核對。

### 2.1 對話、契約、確認與持久化（I01–I18）

> R03 §8 補充核對基準：`origin/dev@b1722d447e0b1c0f1ab79807790b2eb20c075d12`（2026-12-16）。以下將原以 `done` 結案的列補齊實際 production caller／接線依據；未見於單一入口的新 caller 亦據實註明。

| ID | 分類 | Owning task（已 done） | 處置確認（production caller 依據） |
| --- | --- | --- | --- |
| I01 | B | VCS-CONTRACT-001 | `voiceAgentToolCallSchema`／contract schema 由 `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts:16,287`、`apps/voice-media-worker/src/providers/native-voice/shared-gate-bridge.ts:3,45` 與 `native-provider-recovery.ts:5` 直接使用（舊 `VOICE_TOOL_CATALOG` 常數在 production 0 引用） |
| I02 | C | VCS-CONTRACT-001 | `VOICE_SPOKEN_REPLY_RULES` 定義於 `packages/contracts/src/voice-dialogue.ts:62`，由 `apps/api/src/common/llm-gateway/voice-dialogue-transport.ts:3,75` 引用 |
| I03 | D | VCS-COMPOSE-001 | **直接確認**：`intent-routing/passenger-input-route.ts` 已不存在（原路徑 `apps/voice-media-worker/src/dialogue/intent-routing/`，整個目錄已刪除，見第 3 節）；`containsProtectedVoiceContent` 已搬到 `apps/voice-media-worker/src/dialogue/reply-guard.ts`，沒有遺留 dangling import |
| I04 | D | VCS-COMPOSE-001 | **直接確認**：`intent-router.ts`／`VoiceIntentRouter.route` 已不存在，repo 無任何 caller（見第 3 節） |
| I05 | C | VCS-COMPOSE-001 | `intent-routing-guard.ts`／`capability-registry.ts` 已刪除；能力驗證由 `VoiceCapabilityService`（`apps/api/src/common/auth/voice-capability.guard.ts:12`、`voice-booking.controller.ts:37,455,670`、`voice-booking.module.ts:68`）負責 |
| I06 | B | VCS-COMPOSE-001 | `VoiceDialogueEngine` 由 `apps/voice-media-worker/src/dialogue/call-turn-coordinator.ts:12,61,208`、`dialogue-persist-port.ts:129` 與 `voice-dialogue-provider.ts:19` 使用 |
| I07 | B | VCS-STATE-001 | `VoiceDialogueState` 由 `apps/voice-media-worker/src/dialogue/call-turn-coordinator.ts:15,209`、`dialogue-engine.ts:5`、`dialogue-persist-port.ts:2` 及 `native-provider-recovery.ts:3` 讀寫 |
| I08 | B | VCS-COMPOSE-001 | `CallTurnCoordinator` 由 `apps/api/src/modules/voice-booking/voice-booking.controller.ts:2773,3199` 與 `voice-session.service.ts:748,2146` 搭配 `apps/voice-media-worker/src/dialogue/call-turn-coordinator.ts` 運作 |
| I09 | C | VCS-AUDIO-001 | `apps/voice-media-worker/src/dialogue/reply-guard.ts`（`checkSpokenSurface`／`containsProtectedVoiceContent`）提供關鍵回讀內容保護；`native-voice-route.ts` 執行 readback 音訊輸出控制 |
| I10 | B | VCS-COMPOSE-001 | `VoiceToolGatewayService` 由 `apps/api/src/modules/voice-booking/voice-booking.controller.ts:81,2774,2842` 呼叫，並由 `call-turn-coordinator.ts:394,1910` 觸發遠端 tool call |
| I11 | B | VCS-COMPOSE-001 | `executeToolCall` 為單一工具執行入口：`voice-tool-gateway.service.ts:59` → `voice-domain-tool-ports.ts:646`（由 `voice-booking.controller.ts:2790` 暴露） |
| I12 | B | VCS-STATE-001 | `DIALOG_STATE_TRANSITIONS` 由 `apps/api/src/modules/voice-booking/voice-session.service.ts:129,1084,1097` 執行狀態轉移檢查 |
| I13 | A＋B | VCS-STATE-001 | `VoiceDialoguePersistPort` 由 `apps/api/src/modules/voice-booking/voice-booking.controller.ts:1921`、`voice-session.service.ts:2465` 與 `apps/voice-media-worker/src/dialogue/call-turn-coordinator.ts:23,238,498` 接線 |
| I14 | B | VCS-ORDERCORE-001 | 核對結果：`promoteQualifiedDialogueDraft` 僅定義於 `voice-booking.repository.ts:1252`（無非測試外部 caller）；正式建單提案與 task 選擇由 `VoiceDomainToolPorts.savePreparedProposal`（`voice-domain-tool-ports.ts:1894`）呼叫 `repository.createOrGetTaskIntent`／`createProposal` |
| I15 | B | VCS-AUTH-001 | `VoiceBookingAuthorizationService` 由 `voice-booking.controller.ts:60,463`、`voice-domain-tool-ports.ts:1281,3110,3327,4854` 與 `callcenter.service.ts:30` 呼叫 |
| I16 | B | VCS-CONFIRM-001 | `VoiceConfirmationService` 由 `voice-booking.controller.ts:84,478`、`voice-booking.module.ts:17,137` 與 `voice-domain-tool-ports.ts:624,4009` 注入並執行確認交易；test-only `createVoiceConfirmationPort` 處置見 §9 |
| I17 | B | VCS-STATE-001 | V0147 多 task／多資源連結表由 `voice-booking.repository.ts:1479`、`voice-domain-tool-ports.ts`（`upsertCallResourceLink`）、`voice-booking-authorization.service.ts:310` 與 `callcenter.service.ts:889` 讀寫 |
| I18 | B | VCS-STATE-001、VCS-CONFIRM-001 | `VoiceEvidenceService`／`VoiceBookingMetricsService` 由 `voice-booking.controller.ts:42,105,450,492`、`voice-booking.module.ts:63,172`、`voice-confirmation.service.ts:218` 與 `voice-command-runner.service.ts:169` 呼叫 |

### 2.2 原生語音、PBX、知識與地理（N01–N19）

| ID | 分類 | Owning task（已 done） | 處置確認（production caller 依據） |
| --- | --- | --- | --- |
| N01 | B | VCS-TRANSPORT-001 | `apps/voice-media-worker/src/server.ts` `main()` 呼叫 `createRuntimeHostedNativeVoiceAccess`（來自 `dialogue-provider-composition.ts`），不再只靠 options 注入 |
| N02 | B | VCS-OPENAI-001 | `dialogue-provider-composition.ts` 由 `apps/voice-media-worker/src/server.ts:15,134,658` 與 `native-voice-route.ts:1917` 呼叫建立 provider session |
| N03 | B＋D | VCS-AUDIO-001 | `NativeVoiceCallRoute`（`apps/voice-media-worker/src/server/native-voice-route.ts`）具 `suppressProviderAudioForReadback` 門控分支，由 `server.ts` 接線呼叫 |
| N04 | B | VCS-OPENAI-001 | `duplex-transport.ts` 由 `dialogue-provider-composition.ts:23`、`openai-realtime-duplex-session.ts`、`gemini-live-duplex-session.ts:17` 與 `hosted-native-websocket.ts:1` 使用 |
| N05 | B＋D | VCS-OPENAI-001 | **直接確認**：`shared-gate-bridge.ts` 已無 `DRTS_REALTIME_TOOLS` 常數定義，僅保留一行歷史說明註解（見第 3 節），catalog 已由 contract schema 生成 |
| N06 | B | VCS-OPENAI-001 | `OpenAiRealtimeDuplexSession` 由 `apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts:10,108,140` 具現化使用 |
| N07 | A＋B／E | VCS-GEMINI-001 | `GeminiLiveDuplexSession` 由 `apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts:13,342` 具現化使用 |
| N08 | A＋B | VCS-TRANSPORT-001 | `hosted-native-websocket.ts`／`comparison-collector.ts` 由 `dialogue-provider-composition.ts:19` 與 `native-network-transport.ts:5` 接線 |
| N09 | B | VCS-HANDOFF-001 | `VoiceHandoffService.enqueueWaitingHandoff` 由 `voice-handoff-tool-ports.ts:54`（`VoiceHandoffToolPorts.executeHandoffTool` → `VoiceDomainToolPorts.executeToolCall:669`）呼叫；舊 `createVoiceHandoffCoordinationPort` 已於 §9 刪除 |
| N10 | B | VCS-PBX-001 | `PbxHandoffWorker` 由 `apps/voice-media-worker/src/server.ts:27,561` 啟動與管理 |
| N11 | A＋B | VCS-PBX-001 | `PbxGateway` 由 `apps/voice-media-worker/src/server.ts:26,126,244`、`pbx-handoff-worker.ts:14` 與 `pbx-recording-source.ts:41` 呼叫 |
| N12 | A＋B | VCS-COMPOSE-001 | PBX endpoints（`voice-booking.controller.ts`）均為 `sessions/:sessionId/handoffs/:handoffId/pbx-*` 具名子路徑（見第 3 節），非被廢止的通用 `sessions/:sessionId/handoffs` 入口 |
| N13 | A＋B | VCS-HANDOFF-001 | `VoiceHandoffQueueService` 由 `voice-handoff.service.ts`、`callcenter.controller.ts:41`、`callcenter.service.ts:35,135` 與 `callcenter-assist.service.ts:10,214` 呼叫 |
| N14 | A＋B | VCS-RECORDING-001 | `pbx-recording-source.ts` 由 `apps/voice-media-worker/src/server.ts:17,281` 與 `pbx-gateway.ts:183,241` 使用 |
| N15 | A＋B／E | VCS-RECORDING-001 | `recording-adapter-factory.ts` 由 `apps/voice-media-worker/src/server.ts:16,28` 使用 |
| N16 | A＋B | VCS-AUTH-001 | `VoiceCapabilityService` 由 `voice-booking-command-access.ts:10,180`、`voice-booking.controller.ts:37,455` 與 `voice-pbx-admission.service.ts` 驗證 capability token／scopes |
| N17 | A＋B | VCS-RAG-001 | `PassengerKnowledgeRetrievalService` 由 `voice-booking.controller.ts:97,488` 與 `voice-domain-tool-ports.ts:39,630` 透過 `search_service_knowledge` 呼叫 |
| N18 | A＋C／D | VCS-LANGUAGE-001 | **直接確認**：`language-router.ts` 已無 `class VoiceLanguageRouter`，數字選語 class／exports 已清除；現有 `replyLanguagesFromEnv`／`resolveReplyLanguage`／`evaluateLanguageCapabilityEvidence` 由 `apps/voice-media-worker/src/dialogue/call-turn-coordinator.ts` 直接呼叫 |
| N19 | A＋B | VCS-GEO-001 | `VoiceLocationService`／`GeoService` 由 `voice-booking.controller.ts:91,496`、`voice-booking-draft.service.ts:15,70` 與 `voice-domain-tool-ports.ts:864` 透過 `resolve_location` 呼叫 |

### 2.3 訂單、驗證、客服與金流（D01–D13、U01–U03）

| ID | 分類 | Owning task（已 done） | 處置確認（production caller 依據） |
| --- | --- | --- | --- |
| D01 | B | VCS-COMPOSE-001 | `VoiceDomainToolPorts` 由 `voice-booking.module.ts:93`、`voice-booking.controller.ts:88,483,2777` 注入 `VoiceToolGatewayService` 作為唯一正式工具執行入口 |
| D02 | C／D | VCS-CHANGE-001 | **直接確認**：`voice-operation-policy.service.ts` 已不存在，repo 無 `VoiceOperationPolicyService`／`mockActiveOrders` 的實際程式引用（僅 1 處確認性註解＋1 處 fixture 說明文字，見第 3 節），取消已走 `cancelOwnedOrder` 真交易 |
| D03 | A＋B | VCS-ORDERCORE-001 | `OwnedMobilityService.cancelOwnedOrder` 由 `voice-domain-tool-ports.ts:4994` 與 `owned-mobility.controller.ts:165,915` 呼叫 |
| D04 | B | VCS-BOOK-001 | `VoiceBookingDraftService` 由 `voice-booking.controller.ts:83,476`、`voice-booking.module.ts:23,136` 與 `voice-domain-tool-ports.ts:4253,4707`（`qualifyResolved`）呼叫 |
| D05 | A＋B | VCS-BOOK-001 | `OwnedMobilityService.createVoiceOrder`（`owned-mobility.service.ts:4762`）由 `voice-domain-tool-ports.ts:4375` 正式建單；`PassengerBookingService` 保留給乘客端 `passenger-app/booking/` 端點 |
| D06 | A＋B | VCS-QUERY-001 | `PassengerBookingService.getRideList`／`getRide`／`assertRideOwner` 僅由 `apps/api/src/modules/passenger-app/booking/passenger-booking.controller.ts:106,126` 等乘客端呼叫；語音查詢由 `voice-domain-tool-ports.ts:1670,1706` 經 `VoiceBookingAuthorizationService`＋`OwnedMobilityService.getOrderForRead` 執行（舊 `voice-booking-query-tools.ts` 已於 §9 刪除） |
| D07 | A＋B／E | VCS-BOOK-001 | `MultiTaxiService` 由 `multi-taxi.controller.ts:48,55` 與 `agency-portal.service.ts:31,232` 呼叫；語音線別→產品對應透過 `VoiceDomainToolPorts`＋`VoiceBookingDraftService` 執行 |
| D08 | B | VCS-ORDERCORE-001 | `OwnedMobilityService.updateTenantBooking`／`previewTenantBookingFare` 由 `owned-mobility.controller.ts:347,356`、`tenant-partner.controller.ts:1664` 與 `tenant-console-web`／`enterprise-dispatch-web` 呼叫 |
| D09 | A＋B | VCS-CASE-001 | `ComplaintService.createComplaintCase` 等客訴方法由 `voice-domain-tool-ports.ts:5157,5305`、`complaint.controller.ts:33,54` 與 `callcenter.controller.ts:490` 呼叫 |
| D10 | A＋B | VCS-COMPOSE-001 | `callcenter.controller.ts:479,487,505` 提供 `transferToComplaint` 多資源關聯端點，並由 `apps/ops-console-web/app/callcenter/page.tsx:610` 呼叫 |
| D11 | A＋B／E | VCS-REFUND-001 | `PaymentRefundService`（`evaluateVoiceRefundEligibility`／`executeVoicePolicyRefund`）由 `voice-domain-tool-ports.ts:3668,5257` 與 `voice-booking.controller.ts:94,502` 呼叫；舊 `voice-refund-tools.ts` 已於 §9 刪除 |
| D12 | A＋B | VCS-AUTH-001 | `PassengerOtpService` 由 `voice-domain-tool-ports.ts:1087,1250`（`begin_identity_verification`／`complete_identity_verification`）、`voice-booking.controller.ts` 與 `passenger-otp.controller.ts` 呼叫 |
| D13 | A＋B | VCS-CALLBACK-001 | `VoiceCallbackService.createCallbackDurable` 由 `voice-domain-tool-ports.ts:5433` 與 `voice-callback.controller.ts:142` 呼叫；舊 `voice-callback-tools.ts` 已於 §9 刪除 |
| U01 | B | VCS-UI-001 | `apps/ops-console-web/app/callcenter/ai-assist-panel.tsx:65,78,89` 由 `apps/ops-console-web/app/callcenter/page.tsx:76,3184` 掛載渲染 |
| U02 | B | VCS-UI-001 | `voice-call-resources` 由 `apps/api/src/modules/callcenter/callcenter.service.ts:39` 與 `callcenter-assist.service.ts:9` 匯入組合多資源投影 |
| U03 | B | VCS-UI-001 | `apps/ops-console-web/app/callcenter/page.tsx:61,2074` 呼叫／連結 `voice-callbacks` 多任務關聯畫面 |

**小結：** 53 項中標示 D／部分 D（I03、I04、N03 部分、N05 部分、N18 部分、D02）的移除責任，本次在審查 SHA 均直接確認舊檔案／舊 class／舊常數已不存在且無殘留 production caller；其餘 A／B／C／E 類已由對應 owning task 的 `done` 狀態與 reviewer 核准覆蓋交付閉合。19 工具（`resolve_location` 至 `present_confirmation` 等）的 owner 對照表（執行任務文件第 7 節）亦全數對應到上述已 done 任務，沒有漏分工。

## 3. 全 repo reference 掃描（舊入口殘留檢查）

對整個 repo（排除 `node_modules`/`dist`/`.git`，含 `.ts`/`.tsx`/`.js`/`.mjs`）掃描盤點文件第 8 節「廢棄清理矩陣」列出的具名舊 symbol：

```
grep -rln \
  -e "dialogue/intent-routing" -e "VoiceOperationPolicyService" \
  -e "\bDRTS_REALTIME_TOOLS\b" -e "class VoiceLanguageRouter" \
  -e "class VoiceHandoffOnlyToolPorts" -e "sessions/:sessionId/handoffs[\"']\)" \
  --include=*.ts --include=*.tsx --include=*.js --include=*.mjs \
  --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.git .
```

命中 5 個檔案，逐一核對如下（皆非production 多入口殘留）：

| 檔案 | 命中內容 | 判讀 |
| --- | --- | --- |
| `tests/unit/voice-customer-service/compose.test.ts` | 測試標題與斷言「不應重新出現舊 classifier 目錄」 | 既有防回歸測試，非殘留入口 |
| `tests/unit/voice-llm-redesign-20261207/voice-llm-redesign.test.ts` | `VOICE-LLM-09` 防回歸測試的禁止 pattern 清單 | 既有防回歸測試；**本次額外發現其 `collectSourceFiles` 掃描根包含 `apps/ops-console-web/src`，該路徑在本 repo 不存在（實際前端原始碼在 `apps/ops-console-web/app`／`components`／`lib`），導致該測試從未真正掃描前端檔案。這是既有防回歸測試的掃描盲區，檔案屬 `VCS-COMPOSE-001` write_scope，非本任務可寫範圍；已記錄於第 6 節殘留風險，交原 owner／Supervisor 協調修正** |
| `apps/voice-media-worker/src/providers/native-voice/shared-gate-bridge.ts` | 註解一句「取代舊 5 工具 `DRTS_REALTIME_TOOLS`」 | 歷史說明註解，無實際常數定義 |
| `apps/api/src/modules/voice-booking/voice-booking.controller.ts` | 多個 `@Post("sessions/:sessionId/handoffs/:handoffId/pbx-*")` | 具名 PBX 內部子路徑（N12 保留項），非被廢止的通用 `sessions/:sessionId/handoffs` 入口；regex 以子路徑形式不匹配被禁止的精確字串 |
| `operations/verification/unattended-voice-eval.mjs` | 一行註解「`DRTS_REALTIME_TOOLS` wire-level function-calling catalog」 | 歷史說明註解 |

**因應上述掃描盲區，本次額外對 `apps/ops-console-web/app`、`apps/ops-console-web/components`、`apps/ops-console-web/lib` 直接重跑同一組 pattern（含上面排除的目錄），結果：0 命中。** 即本次在實際前端原始碼中沒有找到任何舊 classifier／舊常數／舊路由殘留；全 repo（含既有測試盲區覆蓋不到的部分）在本次查核時點確認乾淨。

另外對「新舊 engine 長期並存」相關的 feature flag／env 樣板（`VOICE_ENGINE_V1/V2`、`legacy_voice_*`、`intent_routing_enabled`、`classifier_fallback` 等命名）做大小寫不敏感掃描，`.ts`/`.tsx`/`.yml`/`.yaml`/`.env*`/`.json`：0 命中，沒有找到雙引擎 flag 或相容 alias。

## 4. 合法保留入口（不屬於待清理範圍）

以下在全 repo reference 掃描中屬於正常命中，依盤點文件第 8 節末段「不能全文搜尋 `intent` 後刪光」原則保留：

- `voice.intent` 持久命令欄位（V0088 等 migration／repository 的資料行為，是訂單動作紀錄，不是模型前 classifier）。
- 既有格式驗證／資料校驗 regex（UUID、schema、電話格式等），與「替模型決定乘客需求與業務路徑」的分類規則無關。
- `request_handoff` 工具的語意轉接（`customer_request`／`assistant_judgment`）與 PBX 內部 `pbx-*` 子路徑協定，責任與目標一致，非誤名通用入口。
- `language-router.ts` 現有 `replyLanguagesFromEnv`／`resolveReplyLanguage`／`evaluateLanguageCapabilityEvidence`：coordinator 實際使用的自然語言偏好與分層能力記錄，非數字選語 IVR。

## 5. 本次執行的 scoped 檢查

```
npx vitest run tests/unit/uv-exec-011.test.ts tests/unit/uv-exec-020.test.ts
# Test Files  2 passed (2); Tests  31 passed (31)

npx vitest run tests/unit/voice-native-sip-gcp/
# Test Files  1 failed | 17 passed (18); Tests 921 passed | 15 skipped (936)
```

`tests/unit/voice-native-sip-gcp/uv-ci-dependency-archive-compat.test.ts` 失败原因是 `Cannot find package 'tar'`：`tar@8.0.4` 已在 `package.json`／`pnpm-lock.yaml` 宣告，但本機共用 `node_modules` 未安裝該套件（與既有 `project-shared-node-modules-missing-otplib`／`...-zod` 已知環境限制同類）。這是本機環境缺套件，不是本任務或 production 程式缺陷；未對共用 `node_modules` 做 `pnpm install`（會破壞其他 worktree 共用安裝，依既有規範），也未修改該測試檔（不在本任務 write_scope）。其餘 17 個測試檔、921 個測試全數通過，覆蓋 PBX admission/kill-switch、native duplex、RAG、recording 等既有 `uv-native-*`/`uv-pbx-*`/`uv-rag-*`/`uv-rec-*` 回歸。

`tests/unit/uv-exec-011.test.ts`／`tests/unit/uv-exec-020.test.ts`（本任務 write_scope）在審查 SHA 均已是更新後的新語意斷言（多工持久語言 session、reply-guard 內容安全），沒有殘留 DTMF 數字選語或 mock 取消分流的舊預期，不需要本次再修改。

`tests/unit/voice-llm-redesign-20261207/voice-llm-redesign.test.ts -t VOICE-LLM-09`（唯讀驗證，不在 write_scope）：1 passed，7 skipped（既有防回歸測試在此 SHA 通過，但見第 3/6 節掃描盲區說明）。

## 6. 已知殘留產品缺口（不阻擋本次凍結 F，列入 F2 範圍提示）

本任務依 acceptance 原則「先凍結 F 再做外部驗收；發現產品缺陷由原 owner 修原 task，重凍結 F2」，以下殘留缺口不屬於 53 項盤點的移除/清理責任，不阻擋本次凍結；若經原 owner 確認仍存在，修正後需重凍結 F2 並在此標明受影響的舊證據範圍：

| 稽核 finding | 本次直接讀碼觀察（審查 SHA） | 現況 |
| --- | --- | --- |
| F12（多單 UI／reader-writer） | `voice-call-resources.ts`（PR #3660）已實作多資源投影；`callcenter-assist.repository.ts` 的 `submittedOrderId` 單欄位用於「單筆 assist draft 編輯中」語意，與多單 call-level 關聯是不同責任 | 已有對應修正與回覆文件 `voice-llm-verification-response-f12-20261208-r01.md`；視為已處理，不在本任務範圍重開 |
| F02（自然確認回讀完成缺 caller） | `markProposalReadbackCompleted` 在審查 SHA 的 `apps/` 下仍無任何非測試 caller | 未見回覆文件，靜態觀察與原稽核一致；屬 `VCS-CONFIRM-001`/`VCS-AUDIO-001` 範圍，不在本任務 write_scope，交原 owner 依既有回覆流程處理 |
| F04（OTP 跨 request challenge persistence） | `voice-booking.controller.ts:2716` 每次請求仍 `new VoiceDomainToolPorts(...)` | 未見回覆文件，靜態觀察與原稽核一致；屬 `VCS-AUTH-001`/`VCS-QUERY-001` 範圍，不在本任務 write_scope |
| VOICE-LLM-09 防回歸測試掃描盲區 | 見第 3 節：`collectSourceFiles` 對 `apps/ops-console-web/src` 不存在的路徑靜默回空陣列，前端原始碼實際上未被該測試掃描到 | 本次已用等價掃描直接核對前端目錄（0 命中，目前乾淨），但往後該既有測試仍無法攔截前端新回歸；修正該測試檔屬 `VCS-COMPOSE-001` write_scope，建議 Supervisor 協調該任務 owner 補上正確路徑 |

以上皆非本次「53 項盤點清理」責任內的 D 類待移除項，是另一層的產品接線完整度問題，與本任務的 VA-A03（D 類模組清理）判準不同，不影響本任务本身的完成判準。

## 7. VA-A03 判讀（被 D 類標為廢棄的模組清理）

依 [VA-A03](../04-uat/target-voice-customer-service-acceptance.md) 判準「舊 route、compat alias、feature flag、環境變數、測試與文件依賴一併移除；只留歷史 git 記錄」：

- 第 2 節逐項確認全部 D／部分 D 項目（I03、I04、N03 部分、N05 部分、N18 部分、D02）的舊檔案／class／常數已不存在。
- 第 3 節全 repo reference 掃描（含對既有測試盲區的額外手動覆蓋）沒有找到殘留的舊 route、compat alias、feature flag 或環境變數。
- 第 4 節列出的保留入口均為合法產品責任，非清理對象。
- 第 5 節 scoped 測試通過（本任務 write_scope 的兩個測試檔；`voice-native-sip-gcp` 僅 1 個因本機環境缺套件失敗，非產品缺陷）。

**結果：`passed`**（本次查核時點，審查 SHA `687ba218a0818f748295f8ad65c7fec053dddefe`；候選修正後實際交審 SHA 為 `a87f740bb3368433dbb677ae6892582f869940a6`，reviewer `Claude2` 已核准）。

**VA-A03 on F（凍結候選）複核：** 候選已於 2026-12-08T22:48:41Z 以 PR [#3686](https://github.com/ajoe734/drts-fleet-platform/pull/3686) squash merge 進 `dev`，merge SHA 為 `527724b19293821ee38ed7005c2158102cbfa33c`（即 F，見 [release-candidate.md](../04-uat/voice-customer-service-release-candidate.md) 第 3 節）。`git diff a87f740bb3368433dbb677ae6892582f869940a6 527724b19293821ee38ed7005c2158102cbfa33c --stat` 輸出為空，即 F 的完整檔案樹與 reviewer 核准的交審 SHA `a87f740bb` 逐字元相同（squash merge 未引入任何額外變更）。因此上方第 2–5 節基於 `a87f740bb`／其前身 `687ba218a` 所做的逐項核對、全 repo reference 掃描與 scoped 測試，其結論對 F 本身同樣有效，不需重跑；VA-A03 判讀為 **`passed` on F**。

## 8. 結論

53 項盤點的移除/清理責任已逐項確認落地，全 repo reference 掃描確認沒有殘留多入口（含對既有防回歸測試盲區的手動補充驗證），VA-A03 判讀為 `passed`。第 6 節列出的殘留產品缺口（F02、F04、既有防回歸測試盲區）不屬本任務清理範圍，已轉交對應 owner／Supervisor，不阻擋本次凍結候選 F；详见 [release-candidate.md](../04-uat/voice-customer-service-release-candidate.md) 的凍結規則與後續 F2 條件。

## 9. R03 §8 — 14 個 voice-booking test-only factory 逐項核對與處置

- 任務：`VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211`（owner `Gemini2`，reviewer `Claude`）。
- 核對基準 SHA：`origin/dev@522aed85f59ecd8604d5c1d7769cadb5ba3674a3`（承接 `b1722d447e0b1c0f1ab79807790b2eb20c075d12`；經 `tests/unit/voice-r03-tool-factory-cleanup-20261211/factory-callers.test.ts` 掃描 Git index 全部 TS/JS 原始檔與全 repo `rg` 複核）。
- 單一正式入口：`VoiceBookingController` → `VoiceToolGatewayService` → `VoiceDomainToolPorts.executeToolCall`（handoff 工具委派至 `VoiceHandoffToolPorts.executeHandoffTool`）。
- 本階段處置：14 個 factory 於 `origin/dev@522aed85f59ecd8604d5c1d7769cadb5ba3674a3` 均確認 **0 個 production caller**。其中 **13 個已完成刪除**（6 個檔案整檔刪除：`voice-booking-create-tools.ts`、`voice-booking-change-tools.ts`、`voice-booking-query-tools.ts`、`voice-callback-tools.ts`、`voice-identity-tool-ports.ts`、`voice-refund-tools.ts`；2 個留存檔移除 test-only factory：`voice-handoff-tool-ports.ts` 移除 `createVoiceHandoffCoordinationPort`、`voice-confirmation.service.ts` 移除 `createVoiceConfirmationPort` 與其僅測試用 store／helper 區塊），並將相關測試改寫為經 `VoiceDomainToolPorts.executeToolCall`／`VoiceConfirmationService`／`VoiceHandoffToolPorts` 驗證（純舊 factory 行為的測試移除）；1 個（`createVoiceStatePersistencePort`）依驗收規則保留為 DBQA 測試用 primitive。

| # | Factory 名稱 | 定義位置 | Production caller 核對 | 處置與引用邊界 | 核對 SHA |
| --- | --- | --- | --- | --- | --- |
| 1 | `createVoiceBookingCreateToolPort` | `voice-booking-create-tools.ts`（原位於 `apps/api/src/modules/voice-booking/`，已整檔刪除） | 0（排除 `tests/`、`*.test.ts`、`*.spec.ts`） | **已刪除（整檔刪除）**：`tests/unit/voice-customer-service/book.test.ts` 與 `tests/unit/voice-native-sip-gcp/uv-pbx-002.test.ts` 均已改寫至 `VoiceDomainToolPorts.executeToolCall`，並整檔刪除 `voice-booking-create-tools.ts` | `522aed85f59ecd8604d5c1d7769cadb5ba3674a3` |
| 2 | `createVoiceBookingCreateEffectHandler` | `voice-booking-create-tools.ts`（已整檔刪除） | 0 | **已刪除（整檔刪除）**：隨 `voice-booking-create-tools.ts` 整檔刪除；`book.test.ts` 建單測試已改經 `VoiceDomainToolPorts.executeToolCall` | `522aed85f59ecd8604d5c1d7769cadb5ba3674a3` |
| 3 | `createVoiceBookingChangeToolPort` | `voice-booking-change-tools.ts`（原位於 `apps/api/src/modules/voice-booking/`，已整檔刪除） | 0 | **已刪除（整檔刪除）**：刪除 `voice-booking-change-tools.ts`；`change.test.ts` 已改經 `VoiceDomainToolPorts.executeToolCall` | `522aed85f59ecd8604d5c1d7769cadb5ba3674a3` |
| 4 | `createVoiceBookingChangeEffectHandler` | `voice-booking-change-tools.ts`（已整檔刪除） | 0 | **已刪除（整檔刪除）**：隨 `voice-booking-change-tools.ts` 一併刪除；`change.test.ts` 已改經 `VoiceDomainToolPorts.executeToolCall` | `522aed85f59ecd8604d5c1d7769cadb5ba3674a3` |
| 5 | `createVoiceBookingCancellationEffectHandler` | `voice-booking-change-tools.ts`（已整檔刪除） | 0 | **已刪除（整檔刪除）**：隨 `voice-booking-change-tools.ts` 一併刪除；`change.test.ts` 取消／費用漂移測試已改經 `VoiceDomainToolPorts.executeToolCall` | `522aed85f59ecd8604d5c1d7769cadb5ba3674a3` |
| 6 | `createVoiceBookingQueryToolPort` | `voice-booking-query-tools.ts`（原位於 `apps/api/src/modules/voice-booking/`，已整檔刪除） | 0（僅測試引用；原 `voice-booking-change-tools.ts` 引用已隨該檔刪除） | **已刪除（整檔刪除）**：刪除 `voice-booking-query-tools.ts`；`query.test.ts` 查詢與讀取失敗測試已改經 `VoiceDomainToolPorts.executeToolCall`（移除僅舊 factory 實作的 `status`/`from`/`to` 過濾測試） | `522aed85f59ecd8604d5c1d7769cadb5ba3674a3` |
| 7 | `createVoiceCallbackToolPort` | `voice-callback-tools.ts`（原位於 `apps/api/src/modules/voice-booking/`，已整檔刪除） | 0 | **已刪除（整檔刪除）**：刪除 `voice-callback-tools.ts`；`callback.test.ts` 已改經 `createCallbackFixture`＋`VoiceDomainToolPorts.executeToolCall` | `522aed85f59ecd8604d5c1d7769cadb5ba3674a3` |
| 8 | `createVoiceCallbackEffectHandler` | `voice-callback-tools.ts`（已整檔刪除） | 0 | **已刪除（整檔刪除）**：隨 `voice-callback-tools.ts` 一併刪除；`callback.test.ts` 已改經 `VoiceDomainToolPorts.executeToolCall` 驗證單筆 DB 交易與 `TOO_LATE_CONNECTING` fail-closed | `522aed85f59ecd8604d5c1d7769cadb5ba3674a3` |
| 9 | `createVoiceIdentityToolPort` | `voice-identity-tool-ports.ts`（原位於 `apps/api/src/modules/voice-booking/`，已整檔刪除） | 0 | **已刪除（整檔刪除）**：刪除 `voice-identity-tool-ports.ts`；`auth.test.ts` 保留 `VoiceBookingAuthorizationService` 與 `VoiceContactService` 測試並改寫 OTP 驗證經 `VoiceDomainToolPorts.executeToolCall` | `522aed85f59ecd8604d5c1d7769cadb5ba3674a3` |
| 10 | `createVoiceRefundToolPort` | `voice-refund-tools.ts`（原位於 `apps/api/src/modules/voice-booking/`，已整檔刪除） | 0 | **已刪除（整檔刪除）**：刪除 `voice-refund-tools.ts`；`refund.test.ts` `prepare_refund` 測試已改經 `VoiceDomainToolPorts.executeToolCall` | `522aed85f59ecd8604d5c1d7769cadb5ba3674a3` |
| 11 | `createVoiceRefundAutoEffectHandler` | `voice-refund-tools.ts`（已整檔刪除） | 0 | **已刪除（整檔刪除）**：隨 `voice-refund-tools.ts` 一併刪除；`refund.test.ts` `respond_to_confirmation` 退款測試已改經 `VoiceDomainToolPorts.executeToolCall` | `522aed85f59ecd8604d5c1d7769cadb5ba3674a3` |
| 12 | `createVoiceHandoffCoordinationPort` | `apps/api/src/modules/voice-booking/voice-handoff-tool-ports.ts` | 0 | **已刪除**：自 `voice-handoff-tool-ports.ts` 移除（保留正式 `VoiceHandoffToolPorts`、`HandoffExecutionContext`、`toPublicHandoffStatus`）；`handoff.test.ts` 與 `callback.test.ts` 已改經 `VoiceDomainToolPorts.executeToolCall`／`VoiceHandoffService.cancelHandoff` | `522aed85f59ecd8604d5c1d7769cadb5ba3674a3` |
| 13 | `createVoiceConfirmationPort` | `apps/api/src/modules/voice-booking/voice-confirmation.service.ts` | 0 | **已刪除**：自 `voice-confirmation.service.ts` 移除 `createVoiceConfirmationPort` 與其僅測試用 `InMemoryVoiceConfirmationSlotStore`／`VoiceConfirmationSlotStore`／`StoredConfirmationProposal`／`assertValidConfirmationUtteranceEvidence`（保留正式 `VoiceConfirmationService`）；`confirm.test.ts`、`w7-dryrun-replay-precheck.test.ts`、`tests/unit/voice-no-pbx-acceptance/scenarios.test.ts` 與 `tests/unit/voice-w7-sip-replay-prep/seams.ts` 已改經 `VoiceConfirmationService`／`VoiceDomainToolPorts.executeToolCall`；`tests/unit/voice-w7-sip-replay-prep/replay.ts:1537`（`VA-C11`）已同步為正式 `VoiceConfirmationService.respondToProposalConfirmation`（#3818）回傳之 `CONFIRMATION_SOURCE_AMBIGUOUS`，`replay.test.ts` 55/55 全過 | `522aed85f59ecd8604d5c1d7769cadb5ba3674a3` |
| 14 | `createVoiceStatePersistencePort` | `apps/api/src/modules/voice-booking/voice-booking.repository.ts:3342` | 0 | **保留為 DBQA 測試用 primitive**：依驗收規則保留，`tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts:639` 依賴它建立真實 DBQA schema state port（`tests/unit/voice-customer-service/state.test.ts` 同步保留其單元回歸；`confirm.test.ts` 不再引用） | `522aed85f59ecd8604d5c1d7769cadb5ba3674a3` |

### 9.1 PR #4072 C13 對照與保留邊界

- **與 PR #3984（`codex/project-remediation-20261215`，head `afd2d1879fbc5d1f44a6ff419ca62d198026dab6`，open／CI 綠燈／0 review／未 merge 進 `dev`）比對**：
  - PR #3984 已刪除上述 6 個獨立 factory 檔案（#1–#11）、清理 `voice-customer-service-ports.ts` 的 6 個舊 port 型別、於 `formal-domain-regression.test.ts` 新增對應回歸與 `it.fails`／`it.todo` 預期失敗（涵蓋 V02／V03／V14）、移除 `channel-partner-portal-web`／`fleet-partner-portal-web`／`language-router.ts` 舊 heuristic 與 fixture，並補齊 39／43 份後續修正與驗收規格（`project-remediation-work-items-20261215.md` 等）；但尚未移除 `createVoiceHandoffCoordinationPort`（#12）與 `createVoiceConfirmationPort`（#13），亦未遷移 `confirm.test.ts`、`handoff.test.ts`、`w7-dryrun-replay-precheck.test.ts`、`tests/unit/voice-no-pbx-acceptance/scenarios.test.ts`、`tests/unit/voice-w7-sip-replay-prep/seams.ts` 與 `tests/unit/voice-w7-sip-replay-prep/replay.ts`。
  - 本分支嚴守 `VOICE-R03-TEST-ONLY-TOOL-FACTORY-CLEANUP-20261211` 之 `write_scopes`，**不覆寫既有 PR #3984**，亦**不重複或越權執行** worker composition 清理（`apps/voice-media-worker/src/server.ts`、`apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts`）、退休應用殼移除（`apps/passenger-web`、`apps/concierge-portal-web`、`apps/tenant-portal-web`）或 workspace／lockfile／Playwright／CI workflow 修改（`pnpm-workspace.yaml`、`pnpm-lock.yaml`、`playwright.config.ts`、`.github/workflows/`）。
- **C13 明確保留項目確認**：
  - Native duplex 正式工廠：`composeNativeVoiceDuplexSessionFactory`（`apps/voice-media-worker/src/dialogue/dialogue-provider-composition.ts:394`、`apps/voice-media-worker/src/server.ts:324`）未變動。
  - 正式收據 mapper：`mapOperationReceiptRow`（`apps/api/src/modules/voice-booking/voice-booking.repository.ts:3211`）未變動。
  - 權限與能力驗證邊界：`VoiceBookingAuthorizationService`、`VoiceCapabilityService` 與退休 404 契約均未變動。
  - DBQA 測試用 primitive：`createVoiceStatePersistencePort`（`apps/api/src/modules/voice-booking/voice-booking.repository.ts:3342`）及 `tests/integration/voice-customer-service/dbqa-v0147.integration.test.ts` 完整保留；所有舊測試行為已先遷移至 `VoiceDomainToolPorts.executeToolCall`／`VoiceConfirmationService`／`VoiceHandoffToolPorts` 才刪除影子入口。

### 9.2 離線驗證與交接證據（§0.7）

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼、執行版本與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| R03 §8（14 個 test-only factory 清理與 `VA-C11` 回放同步） | 刪除 6 檔＋2 留存檔移除 `createVoiceHandoffCoordinationPort`／`createVoiceConfirmationPort`；遷移 11 測試檔至正式入口並同步 `tests/unit/voice-w7-sip-replay-prep/replay.ts:1537` | `replay.test.ts` 於舊斷言 `CONFIRMATION_NOT_ARMED` 失敗（53/55，僅 `VA-C11` 2 assertions 失敗）→ 同步正式 `VoiceConfirmationService.respondToProposalConfirmation`（#3818）之 `CONFIRMATION_SOURCE_AMBIGUOUS` 後 55/55 通過 | `pnpm exec vitest run tests/unit/voice-w7-sip-replay-prep/replay.test.ts`（55/55 passed, exit 0）；受影響 unit tests 67 files / 818 passed（exit 0）；`factory-callers.test.ts`（12/12 passed, 13 `missingDefinitions`, exit 0）；`@drts/api` typecheck（先建置 `@drts/contracts`／`@drts/control-plane-auth`）與兩個測試子專案 tsconfig typecheck（exit 0）；ESLint `--max-warnings=0`（exit 0）；`rg` 確認 `apps/` 與 `packages/` 零殘留 import；`check_commit_trailers.py` 與 `check_canonical_consistency.py --ci`（exit 0） | 本 VM 依 `AGENTS.md` 不啟動 dev server、PG、Docker、瀏覽器或 `pnpm install`；完整 hosted CI（含整合／E2E／build）於 handoff 後由 GitHub bus 轉正式 PR 觸發 |
| PR #4072 C13（不重複清理／保留保護邊界） | `docs/03-runbooks/voice-customer-service-cleanup-evidence.md` §9.1；`apps/api/src/modules/voice-booking/voice-booking.repository.ts`；未碰 worker／退休 apps／CI | 比對 PR #3984 `afd2d1879fbc5d1f44a6ff419ca62d198026dab6`，確認保留 `composeNativeVoiceDuplexSessionFactory`、`mapOperationReceiptRow`、權限／404 與 `createVoiceStatePersistencePort` | `git diff --name-status b1722d447..HEAD`（全數落於 `write_scopes`）；`rg` 確認保留 symbol 完整存在；`check_canonical_consistency.py --ci`（0 findings, exit 0） | 退休 apps、worker composition 與 PR #3984 本身之合併／審查由各自 owner 與 C13 後續切分處理 |
