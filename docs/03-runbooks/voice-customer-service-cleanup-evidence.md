# VCS-CLEANUP-001：53 項盤點逐項處置確認與全 repo reference 證據

> **2026-12-15 後續驗證：** 以下保留 12/08 的查核快照及任務歷史，不代表目前所有殘留已清除。
> 六個 unit-only factory、孤兒型別與未用語言 heuristic 已在新的清理候選移除；embedded confirmation/state、舊 worker composition 與退休 app 尚有具體搬遷工作。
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

| ID | 分類 | Owning task（已 done） | 處置確認 |
| --- | --- | --- | --- |
| I01 | B | VCS-CONTRACT-001 | schema／registry 已統一；owning task done，reviewer Claude2 approve |
| I02 | C | VCS-CONTRACT-001 | 固定句確認規則已由新 `VOICE_SPOKEN_REPLY_RULES` 取代；done |
| I03 | D | VCS-COMPOSE-001 | **直接確認**：`intent-routing/passenger-input-route.ts` 已不存在（原路徑 `apps/voice-media-worker/src/dialogue/intent-routing/`，整個目錄已刪除，見第 3 節）；`containsProtectedVoiceContent` 已搬到 `apps/voice-media-worker/src/dialogue/reply-guard.ts`，沒有遺留 dangling import |
| I04 | D | VCS-COMPOSE-001 | **直接確認**：`intent-router.ts`／`VoiceIntentRouter.route` 已不存在，repo 無任何 caller（見第 3 節） |
| I05 | C | VCS-COMPOSE-001 | `intent-routing-guard.ts`／`capability-registry.ts` 已隨目錄刪除；能力設定改由新 registry 管理，done |
| I06 | B | VCS-COMPOSE-001 | `dialogue-engine.ts` 責任併入單一 native tool loop；done |
| I07 | B | VCS-STATE-001 | `dialogue-state.ts` 改多 task/location revision；done |
| I08 | B | VCS-COMPOSE-001 | `call-turn-coordinator.ts` 改 utterance 因果綁定與多工作；done |
| I09 | C | VCS-AUDIO-001 | `reply-guard.ts` 改受控關鍵回讀＋授權結果；done |
| I10 | B | VCS-COMPOSE-001 | `voice-tool-gateway.service.ts` 刪 semantic rewrite，改單一工具執行；done |
| I11 | B | VCS-COMPOSE-001 | `requestHandoff`／`voice-api-client.ts` 同名方法已改為正式 `executeToolCall`／tool-executions；done |
| I12 | B | VCS-STATE-001 | `DIALOG_STATE_TRANSITIONS` 已分離通話／工作／轉接；done |
| I13 | A＋B | VCS-STATE-001 | repository／`dialogue-persist-port.ts` 擴充新 snapshot；done |
| I14 | B | VCS-ORDERCORE-001 | `promoteQualifiedDialogueDraft`／`findActiveCreateIntent` 改 task/action 選擇；done |
| I15 | B | VCS-AUTH-001 | `voice-booking-authorization.service.ts`／`voice-order-fence.ts` 改多資源授權；done |
| I16 | B | VCS-CONFIRM-001 | `voice-confirmation.service.ts` 改 native LLM 語意 decision；done |
| I17 | B | VCS-STATE-001 | V0082/V0086/V0088 基礎上新增 V0147 多 task/action 基數；done |
| I18 | B | VCS-STATE-001、VCS-CONFIRM-001 | `voice-evidence.service.ts`／`voice-booking-metrics.service.ts` 跟隨明確 action/proposal；done |

### 2.2 原生語音、PBX、知識與地理（N01–N19）

| ID | 分類 | Owning task（已 done） | 處置確認 |
| --- | --- | --- | --- |
| N01 | B | VCS-TRANSPORT-001 | `server.ts` `main()` 已接 `createRuntimeHostedNativeVoiceAccess`／`hostedAccess`，不再只靠 options 注入；done（對應稽核 F01 的修正，由 `VCS-COMPOSE-001` #3684 併入） |
| N02 | B | VCS-OPENAI-001 | `dialogue-provider-composition.ts` factory／config 邊界重用；done |
| N03 | B＋D | VCS-AUDIO-001 | `NativeVoiceCallRoute` 已有 `outputAuthority`／`suppressProviderAudioForReadback` 門控分支，非無條件丟音訊；**本次對該分支僅直接讀碼確認其存在且非全面丟棄**，完整正確性以 owning task 的 review/acceptance 證據為準 |
| N04 | B | VCS-OPENAI-001 | `duplex-transport.ts` 補 tool result／application event 關聯；done |
| N05 | B＋D | VCS-OPENAI-001 | **直接確認**：`shared-gate-bridge.ts` 已無 `DRTS_REALTIME_TOOLS` 常數定義，僅保留一行歷史說明註解（見第 3 節），catalog 已由 registry 生成 |
| N06 | B | VCS-OPENAI-001 | `openai-realtime-duplex-session.ts` 補 function_call_output 回送；done |
| N07 | A＋B／E | VCS-GEMINI-001 | `gemini-live-duplex-session.ts` `sendToolResponse` 正式選用；done |
| N08 | A＋B | VCS-TRANSPORT-001 | `hosted-native-websocket.ts`／`comparison-collector.ts` 產品接線；done |
| N09 | B | VCS-HANDOFF-001 | `voice-handoff.service.ts` 拆 enqueue／takeover；done |
| N10 | B | VCS-PBX-001 | `pbx-handoff-worker.ts` 改等待時點；done |
| N11 | A＋B | VCS-PBX-001 | `pbx-gateway.ts` 補 takeover 重綁與 media ack；done |
| N12 | A＋B | VCS-COMPOSE-001 | PBX endpoints（`voice-booking.controller.ts`）均為 `sessions/:sessionId/handoffs/:handoffId/pbx-*` 具名子路徑（見第 3 節），非被廢止的通用 `sessions/:sessionId/handoffs` 入口；done |
| N13 | A＋B | VCS-HANDOFF-001 | `voice-handoff-queue.service.ts` 增 cancel-vs-takeover；done |
| N14 | A＋B | VCS-RECORDING-001 | `pbx-recording-source.ts` 錄音來源／checkpoint 重用；done |
| N15 | A＋B／E | VCS-RECORDING-001 | `recording-adapter-factory.ts` 物件存放／journal 整合；done |
| N16 | A＋B | VCS-AUTH-001 | `voice-capability.service.ts` 增新 tool/action scope；done |
| N17 | A＋B | VCS-RAG-001 | `voice-passenger-knowledge/` RAG 重用，無前置分類；done |
| N18 | A＋C／D | VCS-LANGUAGE-001 | **直接確認**：`language-router.ts` 已無 `class VoiceLanguageRouter`，數字選語 class／exports 已清除；現有 `replyLanguagesFromEnv`／`resolveReplyLanguage`／`evaluateLanguageCapabilityEvidence` 是 coordinator 實際使用的自然偏好與分層能力記錄（檔內註解已標明 F14 殘留：heuristic 無正式 caller，詳見第 6 節） |
| N19 | A＋B | VCS-GEO-001 | `voice-location.service.ts`／`geo.service.ts` 加 task/revision、typed 更正；done |

### 2.3 訂單、驗證、客服與金流（D01–D13、U01–U03）

| ID | 分類 | Owning task（已 done） | 處置確認 |
| --- | --- | --- | --- |
| D01 | B | VCS-COMPOSE-001 | `voice-domain-tool-ports.ts` 擴目標工具；done |
| D02 | C／D | VCS-CHANGE-001 | **直接確認**：`voice-operation-policy.service.ts` 已不存在，repo 無 `VoiceOperationPolicyService`／`mockActiveOrders` 的實際程式引用（僅 1 處確認性註解＋1 處 fixture 說明文字，見第 3 節），取消已走 `cancelOwnedOrder` 真交易 |
| D03 | A＋B | VCS-ORDERCORE-001 | `owned-mobility.service.ts` `cancelOwnedOrder` 已含 voice grant／proposal／fee/version；done |
| D04 | B | VCS-BOOK-001 | `voice-booking-draft.service.ts` 依產品接 scheduled；done |
| D05 | A＋B | VCS-BOOK-001 | `passenger-booking.service.ts` 新增 voice adapter；done |
| D06 | A＋B | VCS-QUERY-001 | `getRideList`／`getRide`／`assertRideOwner` 建 voice/代理 grant；done |
| D07 | A＋B／E | VCS-BOOK-001 | `multi-taxi.service.ts` voice line→product mapping；done |
| D08 | B | VCS-ORDERCORE-001 | `updateTenantBooking` 抽唯讀 preview；done |
| D09 | A＋B | VCS-CASE-001 | `complaint.service.ts` 補 voice source／prepare/confirm/append；done |
| D10 | A＋B | VCS-COMPOSE-001 | `callcenter.controller.ts` transfer-to-complaint 改多資源關聯（與 F12 多單修正同批，見第 6 節） |
| D11 | A＋B／E | VCS-REFUND-001 | `payment-refund.service.ts` 補受限政策退款 command／review effect；done（另見第 6 節 F11 殘留） |
| D12 | A＋B | VCS-AUTH-001 | `passenger-otp.service.ts` 補 voice 用途與 resource grant；done（另見第 6 節 F04 殘留） |
| D13 | A＋B | VCS-CALLBACK-001 | `voice-callback.service.ts`／`.controller.ts` 改用 `createCallbackDurable`；done |
| U01 | B | VCS-UI-001 | `ai-assist.ts`／`ai-assist-panel.tsx` 擴多 task/action/receipt；done |
| U02 | B | VCS-UI-001 | `callcenter/page.tsx` 改多資源工作列表；done（搭配 `voice-call-resources.ts` F12 修正，見第 6 節） |
| U03 | B | VCS-UI-001 | `voice-callbacks/page.tsx`／`api-client` 擴多任務關聯；done |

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
