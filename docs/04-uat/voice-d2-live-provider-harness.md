# D2 hosted live-provider harness — 設計與實作規格

Task: `VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211`；原設計 Codex，設計審閱通過 Claude2／Codex2（`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211-UNBLOCK-PLANNING-DECISION`），實作接續 Gemini2（協作 `offline-contract.mjs` 由 Codex 提供於 `7190b6e88`）。2026-12-12。
**設計已通過並完成 scope 內實作；本文件保留原審定邊界，不將 dry-run 或 synthetic 音訊當作 VCS-INTEGRATION-001／F14／真人 PSTN 驗收。**

`VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212`（Claude2，2026-12-16，retry 4）：上一輪誤判 `subscribeNativeProviderObservation` 未接上 `server.ts`（實際已由 `dialogue-provider-composition.ts`／`createHostedNativeVoiceTransportFactory` 接上，§7 已修正此描述），且未合併 `origin/dev` 的 `VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212-DEV-2`（R01 observation-binding 判讀）。本輪：(1) 合併 DEV-2；(2) 新增 `tools/voice-d2-live-provider/provider-wire-observer.mjs`，以既有 `c07-provider-observer.mjs` 相同的 `--import` 子行程 + IPC 慣例，opt-in（預設關閉，`D2_PROVIDER_WIRE_OBSERVE=1` 只在選到 VA-R01/R03/R06 時設定）訂閱 worker 自身的 `subscribeNativeProviderObservation`，把真實 wire 觀測轉送回 job-runner；(3) `live-observation-bridge.mjs` 新增 `onProviderWireObservation`，把全精度 wire 欄位（`call_id_sha256`／`connection_sha256`／`sequence`／`provider_turn_sha256`／`tool_name`）存進只供內部判讀、從不落地 `timeline.json` 的 `evaluationEvents`（與 allowlist 過的公開 `timeline` 保持同一次序，供 `scenario-evaluator.mjs` 的陣列位置排序判讀使用），並由真實 `provider_connected`/`provider_disconnected` 序列推導 `session_reconnected`；(4) 修正 `same-turn-results.mjs` 把 API 側 `provider_turn_sha256`（`api-observer-proxy.mjs` 雜湊 `providerResponseId`）誤與 wire 側 turn（`native-provider-observation.ts` 雜湊 `connection_sha256+response_id`）直接比對、導致 VA-R03 永遠無法通過的問題，改為 wire 側互比、API 側兩筆自洽互比，並新增同輪兩工具反序送回後「下一輪僅一次 `response_create`」判讀；(5) `scenario-evaluator.mjs` VA-R06 新增「舊操作不重做」子檢查，並修正 `proposal_revalidated` 原本只綁在 `stale_generation_rejected` 同一筆的問題，新增獨立的 `PROPOSAL_EXPIRED` 重驗路徑（兩者皆可觸發，不互相取代）。純離線程式與單元測試變更（271/271 通過），未修改 `apps/voice-media-worker`；VA-R06 的控制斷線當時尚未完成，後續見 §7.3。F4 真實 hosted 驗收留 VCS-INTEGRATION-001。

`VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212`（Claude2，2026-12-16，review round 2 retry）：Round 2 reviewer reopen 找出 5 項阻擋 finding（`.local/VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212/review-round2-a11b096c03e9.md`），本輪修正其中 4 項：(1) `live-observation-bridge.mjs` 的 `onProviderWireObservation` 原本只用單一 `lastProviderConnection` 比對、且全程以目前 `activeCaseId` 歸屬事件，導致前一個已結束 case 的非同步斷線事件（IPC 延遲送達）會誤記到下一個 case、在其第一次連線就誤判 `session_reconnected`；改為以 `connection_sha256` → 開啟當下 case 的 Map 綁定歸屬，並以每案一個 `Set` 記錄已見連線；新增 `expectedWireProvider`（由 `job-runner.mjs` 依 `VOICE_NATIVE_PROVIDER` 帶入）比對 `event.provider`，不符即整筆事件捨棄；並把 `argument_delta`/`arguments_complete`/`tool_result_sent`/`provider_disconnected` 四種 allowlist 內事件也投影進公開 `timeline`（`evaluationEvents` 仍保留全精度、不重複）。(2) `scenario-evaluator.mjs` 的 `evaluateArgumentDispatchBinding`（VA-R01）原本完全不檢查 `event.provider`，導致錯 provider 的 wire 事件也能通過；新增比對 run 層 provider 對應的 wire provider（`openai_realtime`→`openai`、`gemini_live`→`gemini_vertex`），缺欄位維持不過、不符即判定污染（fail）。(3) `same-turn-results.mjs` 全面重寫：新增 slow/fast 共用 `connection_sha256`＋provider 比對、該連線上事件 `sequence` 嚴格遞增檢查、`sent`/`response_create` 之連線＋provider 一致性、API 側兩筆完成須為真 2xx 非錯誤且共用 `session_sha256`／正整數 `generation`、`api_response_received` 須早於對應 `tool_result_sent`，以及「兩工具結果送回之間」出現 `response_create` 視為提前觸發下一輪（fail，而非先前的靜默忽略）。(4) VA-R06 三項修正：(a) 真實 `VoiceBookingController.executeToolCall` 對任何結果（含 `outcome:"rejected"`）一律回 HTTP 201（NestJS POST 預設值），`live-observation-bridge.mjs` 原本把 `STALE_GENERATION`／`PROPOSAL_EXPIRED` 判讀放在 `is2xx` 的 `else` 分支、導致 201 的真實拒絕被誤判為成功；改為先以 `error_code` 獨立判讀兩種拒絕（不看 status code），且 `api-observer-proxy.mjs` 新增把請求端 `toolCall.args.proposal_ref`／`task_ref`／`operation_ref` 雜湊為 `proposal_ref_sha256`（因為 `PROPOSAL_EXPIRED` 回應本身 `data:{}` 無收據、retry 又換新 `providerCallId`，舊有以 receipt/call-id 關聯的作法對真實觀測永遠無法比對上）。(b) `native-provider-recovery.ts` 真實重連恢復流程會對每個斷線前任務呼叫 `get_operation_status` 核對狀態，這是唯讀讀取非重做；`scenario-evaluator.mjs` 新增 `READ_ONLY_RECONCILIATION_TOOL_NAMES`（`get_operation_status`／`get_booking`／`list_bookings`）排除在「舊操作重新派送」判讀之外，並要求必須真的存在斷線前完成的「寫入類」操作才能讓該子項算通過（不再於 0 筆時空洞通過）。(c) `api-observer-proxy.mjs` 的 `classifyVoiceApiEndpoint` 新增 `http_method` 區分 `POST /dialogue-snapshot`（斷線前存檔）與 `GET /dialogue-snapshot`（斷線後正式復原讀取）；`live-observation-bridge.mjs` 只在「斷線後的 GET」才判定 `snapshot_loaded`；`scenario-evaluator.mjs` 新增 `session_reconnected`／`snapshot_loaded`／`proposal_revalidated` 皆須晚於各自前置事件（`provider_disconnected`／reconnect）的陣列位置檢查，杜絕構造事件以錯誤順序矇混通過。離線測試 297/297 通過（詳見 §7.2），未修改 `apps/voice-media-worker`。第 5 項（`[R2-F5]` VA-R06 前置條件式單次斷線）當時未完成，後續見 §7.3。

`VCS-INTEGRATION-001-DEV-5`（Claude2，2026-12-24）：VA-R06 改為真的關閉隔離 Job 內的供應商連線。`provider_disconnected` 只來自 Worker 的實際觀測，工具不再自行寫入。做法、離線證據與仍缺的資料準備見 §7.3。本次沒有連供應商、觸發 workflow 或部署，也沒有產生費用。

`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211`（Gemini2，2026-12-25，條件 7 log 隱私退修）：移除 workflow 層 `env` 中以 `vars.*` 傳入的執行身分與合成 DNIS（原導致 GitHub Actions 在遮罩步驟前之步驟標頭印出明文）。改為：(1) GCP WIF 登入後於 shell step 以 `gcloud run services describe`（優先 `drts-dev-voice-media-worker`，空值回退 `api_service`）讀取 `spec.template.spec.serviceAccountName`，先 `::add-mask::` 再執行「執行身分不得等於部署身分」檢查與雜湊；(2) `VOICE_D2_SYNTHETIC_DNIS` 改為只讀 `secrets.VOICE_D2_SYNTHETIC_DNIS`（禁用 `vars.*` 或 `secrets || vars`），dry-run 在未設該 secret 時維持可執行，live run 需由 Supervisor 先行建立該 repo secret；(3) 新增 `tests/d2/voice-customer-service/workflow-log-privacy.test.mjs` 靜態檢查與 `runtime_identity` shell 行為測試；(4) 條件 7 隱私掃描須一併涵蓋原始 job log（`gh api --allow-escape-sequences /repos/<owner>/<repo>/actions/jobs/<job_id>/logs`）與成品／文件。本次未修改 repo secrets／vars，未觸發 workflow 或付費呼叫。

## 1. 執行位置、版本與身分

新增 `.github/workflows/voice-d2-live-provider-probe.yml`，只有 `workflow_dispatch`；輸入 `candidate_sha`（完整小寫 40 hex）、`cases`（八案 allowlist、去重、拒絕未知值）與 `dry_run`（預設 true）。workflow 先驗輸入再 checkout 該 SHA、核對 `git rev-parse HEAD`。runner 工具版本與被測產品版本分別記錄，不以 workflow branch 名稱充當產品版本。

GitHub hosted runner 只建 image、部署及收證；正式 worker/API 與音訊 leg 全在 dev GCP Cloud Run Job。2026-12-11 唯讀分頁查核 repository variables：`DEV_GCP_PROJECT_ID=drts-dev-devcc-20260825`、`DEV_GCP_REGION=us-central1`。執行前重新解析 live variables；拒絕歷史 suspended project。沿用 `DEV_WIF_PROVIDER`／`DEV_WIF_SERVICE_ACCOUNT` 與 live worker 的 runtime SA；不新增 key、不授權 IAM、不修改 `deploy-dev.yml`、既有 service 或公開 ingress。

Job 用候選 SHA 建出的 worker/API 產物、既有 dev Secret Manager 引用與 Cloud SQL PostgreSQL/PostGIS；不把候選 worker 對到版本不符的 API。正式 schema 與 domain repositories 保留；fixture 只能用隔離 synthetic scope，不能改現有乘客資料。先核對 candidate migration 與 hosted schema 是否相容；需 migration 時阻擋並交既有部署流程，不在 probe 偷跑 migration。未取得隔離資料／必要 API scope 時逐案 `not_run`，不以 memory repository 補洞。

部署身分缺 Job create/update/execute/read/delete、Artifact Registry push 或 runtime SA act-as 權限，或 runtime SA 缺 `roles/aiplatform.user`／既有 API invoker 與 routeScopes，報告具體 principal 與缺少 role/permission 給 Supervisor；公開資料只用 principal 的 SHA256，完整 principal 留 `.local/`。不自行 grant。Vertex token 必須由正式 `GoogleMetadataVertexAiAccessTokenSource` 從 metadata server 取得。

## 2. 正式呼叫鏈與替換邊界

正式鏈保持：`server.main()` → `composeVoiceMediaProviders()`／`createRuntimeHostedNativeVoiceAccess()` → `composeNativeVoiceDuplexSessionFactory()` → `attachNativeVoiceCallBridge()`／`NativeVoiceCallRoute` → `createNativeToolCallExecutor()` → `VoiceApiClient` → API module／正式 repository。不得注入假的 provider factory、transport、executor、回讀完成、權威 snapshot 或成功收據；不覆寫 `productionCapable`。

**優先方案是 Job 內的 loopback ARI／ExternalMedia protocol leg**（放 `tools/voice-d2-live-provider/`），讓未修改的 `main()` 經正式 `createPbxGatewayFromEnv()` 連入：只替換電話、橋接與音訊裝置。這是 synthetic PBX 邊界，沒有 Asterisk、PSTN、真電話或真人 handoff 證明。PBX admission／capability／recording consent 仍由正式 API 授權；不得由 leg 簽發、攔截替換或偽造授權。所有 listener 僅 Job loopback，VM 不啟動任何 listener。

已查明 `main()` 的 gateway 是函式區域變數，並無可從 `tools/` 傳入的 audio-leg 參數（`server.ts:244,528`）。因此不能直接以 `NativeVoiceCallRoute` 自組第二套 loop 冒充 main。reviewer 先判讀 loopback leg 能否覆蓋正式 admission、回讀 boundary 與觀測需求；若必須加 main 的窄型別 audio-leg/observer seam，先以 blocker 請 Supervisor 擴 `apps/voice-media-worker/src/server.ts` 等精確 scope，未擴 scope 不修改產品碼，也不改 module loader/global WebSocket 偷渡注入。

音訊由 repo 自製的無個資固定 utterance 經已授權 hosted TTS 產生，記文字／PCM hash、版本、license，轉正式 leg 的 ulaw 8kHz 20ms frame；不用真人錄音。provider 回音只保留 byte count、codec、hash 與時間，不公開 raw audio/transcript。靜音不能當作已產生工具呼叫；未觀測到指定場景就 `not_run`。模型回覆含合成測資也先 allowlist 投影，不能直接記錄。

## 3. 八案觸發與判讀

所有指定工具呼叫必須源自真 provider；fault controller 只延遲、斷線或重排已存在的邊界事件，不造 tool calls/results。固定 seed／prompt／音訊 hash；每案一次、無自動重抽直到通過。外部 provider 無法產生指定情境須明列原因。

| Case   | 觸發與必要證據；不足時不得 pass                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| VA-R01 | 真 provider arguments delta 未閉合時 executor 計數為 0，完整 schema 驗證後立即執行；MR/RMR/RRM 三序列都留 call ID／response boundary／execute 時序。Gemini `receiveTools()` 接收完整 `functionCalls[].args`，沒有 OpenAI `arguments.done`；網路封包分片不等於 arguments delta。完整原案需已授權 OpenAI runtime secret 或 reviewer 認可且保留原語義的 provider-specific 規格；只有 Gemini 時該子項 `not_run: provider_protocol_has_no_arguments_delta`，不能改 fixture／宣稱原案通過。 |
| VA-R03 | 以合成語音要求同輪 get_booking＋search_service_knowledge；API 邊界對既有 response 分別延遲至少 400ms／50ms，保留內容。驗證原 call ID、先快後慢、各一次回送、單一 scheduler 無相互取消。沒有同輪兩 call 就 not_run。                                                                                                                                                                                                                                                                   |
| VA-R05 | 正式 prepare／confirmation／respond_to_confirmation 產生真 pending operation；延遲既有終態通知至乘客合成插話之後。驗證初始 result 每 call 一次、輸出 fence 推進、正式 durable event 可讀且回同 session，正式 DB 收據未丟失／重複。缺可用回讀或 pending fixture 就 not_run，不捏造 accepted。                                                                                                                                                                                          |
| VA-R06 | 隔離資料中已有一筆真終態收據及一筆逾期 proposal，再切斷真 provider connection；觀察正式 runtime 自行重建 generation+1、權威 snapshot／receipt、過期重驗與舊 generation fence。不得由 harness 直接呼叫 reconnect／注入 snapshot 代替產品恢復；正式 runtime 不恢復時為 fail。                                                                                                                                                                                                           |
| VA-A01 | 候選 source 的 main→native route→唯一 tool-executions 端點完整 caller 清單與 hosted boot trace；獨立 reviewer 核對無 legacy intent/regex 業務 router。靜態掃描本身不算 D2。                                                                                                                                                                                                                                                                                                           |
| VA-A02 | 候選 registry 的 19 schemas／registry hash、OpenAI/Gemini catalog、API handler 逐項矩陣；真 setup 使用同一 catalog，provider setup ACK 是必要的 D2 證據。不能只比工具名稱或自製 hash。                                                                                                                                                                                                                                                                                                |
| VA-A04 | 無測試 factory 注入的正式 main 啟動、真 provider tool→API/DB→result→可聽 output、回讀與正式 handoff event 訂閱；另開負向 subprocess 移除必要 provider 設定，驗證 unavailable／無 fixture fallback。health 200 或 readiness flag 不能單獨 pass。                                                                                                                                                                                                                                       |
| VA-A05 | 列 A/B/C/D/E→正式 domain caller 矩陣，關聯 isolated fixture 的 API／DB receipt／audit IDs；ownership、交易、geo、case、refund、callback、handoff、recording 的未走分支逐項未驗。synthetic leg 不能替代真 PBX proof；此案 D2 與真人 PSTN 驗收分開。                                                                                                                                                                                                                                    |

## 4. 證據、隱私與費用界限

artifact `voice-d2-<candidate-sha>-<run-id>` 含：`manifest.json`（candidate／tool SHA、image digest、run URL、Job execution、設定版本與 hash、synthetic=true、dry_run）、`case-results.json`（八案各自 pass/fail/not_run、reason、子項與證據 refs）、`cohort-report.json`（嚴格通過既有 cohort-report.schema.json）、allowlist event timeline／caller matrix。cohort schema `additionalProperties=false`，不能塞 `case_results` 或 `synthetic`；逐案 companion JSON 與 manifest 表達，cohort 記 `live_provider`、synthetic 計數、真人 count=0、五語層 insufficient、Taiwanese evaluated=false。未測指標用 schema 許可的 null/零分母，不假填通過；未執行項保留分母。

log／artifact／PR 禁止 token、電話、email、原始 payload 或例外全文。shell 在呼叫任何 Node／gcloud 前先 `::add-mask::` runtime/deployer principal、secret 值與敏感 fixture 值，禁止 `set -x`；metadata token 永不離開 Job。Job 自身所有 stdout/stderr 包括子程序只允許結構化 allowlist，raw trace 不上 Cloud Logging／GitHub。收證用固定事件 enum／相對時間／opaque ID hash，不下載原始 Cloud Logging。artifact 上傳前做 deny-pattern 檢查，失敗即不發布該檔並輸出安全 reason code。

執行 envelope：concurrency=1、Job tasks=1、max-retries=0、task timeout=15m、一般 provider session 每條最多 60s（含 Gemini 確認判讀短連線）；VA-R06 兩條對話連線（斷線前與重連後）依付費 run 33 實測覆誦與判讀耗時使用 `vaR06ConversationSessionMaxSeconds = 120`（兩條各預留 2× 單連線保守費用上界）；合計最多 8 session（上限不提高，R06 的重建與 Gemini 判讀短連線皆計入；預算不足則減少可跑案數並明列）、synthetic caller audio 每案≤20s（含每句句首 100ms 與句尾 400ms 靜音），provider output 每案≤30s；watchdog 到界立即斷線／停止新 action。workflow 最長30m，finally cancel execution 並刪除本 run 的 Job，不碰既有資源。artifact 保存7天。

**付費上限規劃為每 dispatch US$5（provider/TTS＋Job compute）**。實作前需以官方當時單價、可限制的 token/audio 上限及 compute 配額建立保守 worst-case 預算，先 reserve 全次上界；不可限制的項目或缺單價就 preflight not_run，不能把15分鐘 timeout冒充美元硬上限。image 建置在 GitHub hosted runner，不另開 Cloud Build。dry_run 預設只做設定／IAM／schema／image／Job 啟動與安全報告 round trip，不開 provider/TTS，不產生業務 effect；它只證明工具可用。正式8案需另外 dispatch。

## 5. 審閱、實作與驗收次序

Claude2 先對 §2 邊界、§3 protocol 差異、§4 計費與報告作設計判讀；Supervisor 如有需要擴 scope，再由原 owner 實作。只寫 task allowlist 的 workflow、tools、tests/d2 與文件。D1 可在 VM 跑有 timeout 的 unit／typecheck／lint；禁止 pnpm install、Docker、PG、product server、browser／Playwright。

設計通過後先完成窄單元：輸入／report 驗證 → 正式 main 的 hosted synthetic leg → 各場景／負向／清理 → current-dev 手動 dry-run，取得 run/Job/artifact。dry-run 需要已發布 workflow 的 ref，候選／tool 版本可追溯；無 workflow 或 IAM 時留下具體 blocker，不宣稱成功。正式 VCS-INTEGRATION-001 驗收只由該任務在重新凍結 F4 上執行；本任務不替它 record acceptance。完成實作後才用 final candidate SHA／branch／PR handoff；checkpoint 不是完成候選。

R03 對應：§4 F01／F03、§7 VCS-INTEGRATION-001；來源固定 `59a168d3cff712060562454981bc962fb0216ae8`，不可把目前本地缺少該檔誤判為沒有 finding。逐項驗證與未驗限制見 [原 task evidence](evidence/voice-d2-live-provider-design-20261211.md)。

## 6. 實作模組對應

- `.github/workflows/voice-d2-live-provider-probe.yml`：`workflow_dispatch` 專用入口，先以 `::add-mask::` 遮罩 principal／敏感值，再呼叫 `node tools/voice-d2-live-provider/offline-contract.mjs` 驗證 `CANDIDATE_SHA`、`CASES`、`DRY_RUN`，checkout 候選 SHA 並驗證 `git rev-parse HEAD`，在 GitHub hosted runner 建置候選 image、跑一次性 Cloud Run Job（`tasks=1`, `max-retries=0`, `task-timeout=900`），只回收 `d2_harness_channel="sanitized_bundle"` 並上傳 7 天 artifact，`always()` 取消 execution 並刪除一次性 Job。
- `tools/voice-d2-live-provider/offline-contract.mjs`：dispatch 參數驗證、8 案 `not_run` 報告與 allowlist timeline envelope 驗證（Codex 協作交付於 `7190b6e88`）。
- `tools/voice-d2-live-provider/budget-and-privacy.mjs`：保守 worst-case US$5 預算預留（含 Cloud Run Job compute、Gemini/OpenAI session 與 Cloud TTS 上限；缺單價或超限 fail closed）與 deny-pattern 隱私門禁（擋 token／JWT／email／台灣電話／stack trace／raw key 且不回顯）。
- `tools/voice-d2-live-provider/report-builder.mjs`：產出 `manifest.json`、`case-results.json`、嚴格對照 `cohort-report.schema.json` 驗證之 `cohort-report.json`（零外掛嚴格 JSON Schema 檢查）、`timeline.json` 與 `caller-matrix.json`，上傳前逐檔過隱私門禁。
- `tools/voice-d2-live-provider/static-inspector.mjs`：候選 source 稽核（VA-A01 唯一入口、VA-A02 19 工具 schema／canonical SHA256／provider catalog／API handler 矩陣、VA-A05 A/B/C/D/E formal caller 矩陣、read-only migration 相容性檢查）。
- `tools/voice-d2-live-provider/loopback-ws.mjs` & `ari-loopback-leg.mjs`：零相依 RFC 6455 WebSocket 與 Asterisk 22.6.0 ARI REST／Events WS／ExternalMedia `chan_websocket` loopback leg，供未修改候選 `server.ts` `main()` 連入；不簽發任何 admission／capability／consent。
- `tools/voice-d2-live-provider/api-observer-proxy.mjs`：Job 內透明 loopback API proxy，原封不動轉送 worker OIDC `Authorization` 並核對 `x-drts-candidate-sha`，提供 `createApiObserverCore` / `setActiveCase(caseId, { faultProfile, onBeforeDelayedResponse })` / `waitForIdle()` 以逐案標記 `case_id`、解析真實 `VoiceApiClient` 請求欄位（`trustedContext.providerCallId`／`providerConnectionGeneration`）與 `apps/api` `{ data }` 回應封包，並執行 VA-R03／VA-R05 既有回應邊界延遲與 allowlist 觀測（不偽造 per-call `provider_turn_sha256`）。
- `tools/voice-d2-live-provider/live-observation-bridge.mjs`：純記憶體事件橋接層。`onApiRequest`/`onApiObservation`/`onAriObservation`/`onAriOutboundAudio` 等將真實 API proxy 請求／回應與 ARI ExternalMedia 觀測轉譯為 `validateEvidenceEvent` allowlist 的公開 `timeline`，使 **VA-A01／VA-A02／VA-A04／VA-A05／VA-R05** 可經未修改候選 `main()` 邊界流量實跑與判讀。`onProviderWireObservation`（本卡新增）接收 `provider-wire-observer.mjs` 轉送的真實 wire 事件，將其全精度欄位（`call_id_sha256`／`connection_sha256`／`sequence`／`provider_turn_sha256`／`tool_name`，`validateEvidenceEvent` allowlist 不收這些欄位）與公開 `timeline` 的同一批事件，依**真實發生順序**一併存入只供內部判讀的 `evaluationEvents`（`getState()` 回傳，從不寫入 `timeline.json`；`job-runner.mjs` 把它、而非 `timeline`，當作 `evaluateAllCases` 的 `events` 輸入，避免把兩批事件各自成塊串接而打亂真實交錯順序），並由真實 `provider_connected`→`provider_disconnected`→另一個真實 `provider_connected` 序列推導 `session_reconnected`（絕不無中生有）。
- `tools/voice-d2-live-provider/provider-wire-observer.mjs`（本卡新增）：以既有 `c07-provider-observer.mjs` 相同的 `--import` 子行程 + IPC 慣例，opt-in（預設關閉；`job-runner.mjs` 只在選到 `VA-R01`／`VA-R03`／`VA-R06` 時設 `D2_PROVIDER_WIRE_OBSERVE=1` 並加掛此 `--import`）訂閱候選 worker 自身既有的公開 API `subscribeNativeProviderObservation`（`hosted-native-websocket.ts`，見 §7.1），把真實觀測透過既有 IPC channel 轉送回 job-runner；不監聽任何 port、不改寫 global WebSocket、不偽造事件。同一 IPC 也接收關閉一條供應商連線的要求，並回報有沒有關閉（§7.3）。
- `tools/voice-d2-live-provider/synthetic-audio.mjs`、`same-turn-results.mjs`、`scenario-evaluator.mjs`、`job-runner.mjs`、`cli.mjs`、`probe.Containerfile`：無個資固定語料（涵蓋 VA-A01/A02/A04/A05/R03/R05/R06 及 VA-R05 插話語料）與 G.711 u-law 20ms 編碼／靜音判別、8 案誠實判讀、Job 執行入口與 runner preflight／collect CLI。`same-turn-results.mjs`（VA-R03）本卡修正：wire 側（`sent`）與 wire 側互比 `provider_turn_sha256`，API 側（`completed`）只互相自洽比對、不再與 wire 側 turn 直接比對（兩者雜湊輸入不同，見 §7.2），並新增「兩個工具反序送回後，下一輪僅能有一次 `response_create`」判讀（0 次 inconclusive、2+ 次 `fail`）。`scenario-evaluator.mjs`（VA-R06）本卡新增「已完成操作不得於重連後重新派送」子檢查，並修正 `proposal_revalidated` 新增獨立的 `PROPOSAL_EXPIRED` 重驗路徑。
- `tests/d2/voice-customer-service/*.test.mjs`：純記憶體 D1 單元測試（不在本 VM 開啟任何 server 或 port listener）。

## 7. 與產品碼的邊界

本 harness 執行未修改的候選 Worker，不注入 global WebSocket monkeypatch。它只使用 `hosted-native-websocket.ts` 的兩個程序內函式：`subscribeNativeProviderObservation` 訂閱觀測，`closeObservedNativeProviderConnection` 關閉一條被觀測的連線。沒有人訂閱時，兩者都不影響通話。

### 7.1 已修正的事實錯誤：`subscribeNativeProviderObservation` 其實早已接上 `server.ts`

本文件先前版本誤稱該 hook「尚未由 `apps/voice-media-worker/src/server.ts` 接上實際連線」。查證：`server.ts` → `dialogue-provider-composition.ts:333,365`（OpenAI／Gemini 兩條路徑皆同）→ `createHostedNativeVoiceTransportFactory`（`hosted-native-websocket.ts:161-167`）在**每一次**真實連線時都呼叫內部的 `observeConnection(pinned.provider)`，把 `FramedNetworkTransport` 的 frame hook 接上 `native-provider-observation.ts` 的 `createNativeProviderProjection`；只是在沒有人呼叫公開的 `subscribeNativeProviderObservation(observer)` 之前，`observeConnection` 直接 no-op（`observers.size === 0` 時回傳 `undefined`），對產品行為完全無感、無額外開銷。真正缺的從來不是「product 端接上 observer」，而是「**harness 端訂閱它**」——本卡新增的 `provider-wire-observer.mjs`（§6）補上這一段：以 `--import` 子行程 + IPC（與既有 `c07-provider-observer.mjs` 同一慣例）呼叫 `subscribeNativeProviderObservation`，把真實觀測轉送回 `job-runner.mjs`。此訂閱 opt-in、預設關閉、不監聽 port、不改寫 global WebSocket、不改 `server.ts`／`hosted-native-websocket.ts` 一行程式碼。

### 7.2 本卡實作範圍內（離線可驗證、已完成）

- **VA-R01**（openai_realtime）：`provider-wire-observer.mjs` 轉送的真實 `argument_delta`/`arguments_complete`/`tool_result_sent`（含 `call_id_sha256`／`connection_sha256`／`sequence`／`provider_turn_sha256`／`tool_name`／`provider`）與既有 `api-observer-proxy.mjs` 觀測一併餵進 `scenario-evaluator.mjs` 的 `evaluateArgumentDispatchBinding`。Round 2 新增：比對每一列 wire 事件的 `provider` 與 run 層 provider 對應之真實 wire provider（`openai_realtime`→`openai`、`gemini_live`→`gemini_vertex`）；不符視為污染（`fail`），缺欄位維持不過（never pass）。`tests/d2/voice-customer-service/live-observation-wiring.test.mjs`、`r01-observation-binding.test.mjs` 以與真實 wire/API 雜湊輸入一致的合成事件證明全鏈路可通到 `pass`，並新增錯 provider／缺 provider 的負向回歸。gemini_live 協議無 `arguments.delta`（`gemini-live-duplex-session.ts:392`），維持 `not_run: provider_protocol_has_no_arguments_delta`——此為 provider 協議層限制、非待修 bug。
- **VA-R03**：修正 `same-turn-results.mjs` 原本把 API 側（`completed`，`api-observer-proxy.mjs` 雜湊裸 `providerResponseId`）與 wire 側（`slow`/`fast`，`native-provider-observation.ts` 雜湊 `connection_sha256 + ":" + response_id`）的 `provider_turn_sha256` 直接比對的問題——兩者雜湊輸入不同，對真實觀測永遠不可能相等，導致此案事實上永遠無法通過。修正後：wire 側（`sent`）只與 wire 側互比；API 側（`completed`）改為互相自洽比對（同一真實 provider turn 的兩筆 API 完成，各自雜湊同一個 `providerResponseId`，故彼此相等）、不再與 wire 側 turn 比對。Round 2 全面重寫，新增：`slow`/`fast`/`sent`/`response_create` 須共用同一 `connection_sha256` 且 `provider` 與 run 層一致；該連線上所有攜帶 `sequence` 的事件須嚴格遞增；兩筆 API `completed` 須為真 2xx 非錯誤結果、共用同一 `session_sha256` 與正整數 `generation`；每個 call 的 `api_response_received`（bridge marker）須早於其 `tool_result_sent`；「兩個工具反序送回後，下一輪必須恰好派送一次 `response_create`」判讀擴充為：第一個結果送出後、第二個結果送出前出現的 `response_create` 視為提前觸發下一輪（`fail`，而非先前的靜默忽略），送出後 0 次維持 `not_run`／inconclusive、2 次以上 `fail`。`VOICE-W7-PROVIDER-TURN-BINDING-20261212`（`f072287ee`，#3961）已讓真實 provider wire response id 回填進 `voice-api-client.ts` 的 `providerResponseId`；本卡確保這些既有 hosted 觀測一旦發生，`same-turn-results.mjs` 真的能給出 `pass`（而非因前述雜湊誤比對永遠卡在 `fail`）。
- **VA-R06**（觀測面）：`live-observation-bridge.mjs` 的 `onProviderWireObservation` 把真實 `provider_connected`/`provider_disconnected` 存進內部 `evaluationEvents`，並由「斷線後又觀測到一個真正不同的新連線」推導 `session_reconnected`（`generation` = 該案累積觀測到的連線數，絕不無中生有、絕不由 harness 自己呼叫 reconnect）。Round 2 新增：(a) 以 `connection_sha256` → 開啟當下 case 的 Map 綁定每條連線的歸屬案件（而非全程套用當下 `activeCaseId`），杜絕前一個已結束 case 的非同步斷線事件誤記到下一個 case；以每案一個 `Set`（而非單一 `lastProviderConnection`）記錄已見連線；`expectedWireProvider` 比對每筆事件的 `provider`。(b) `VoiceBookingController.executeToolCall` 對任何結果（含 rejected）一律回 HTTP 201，`STALE_GENERATION`／`PROPOSAL_EXPIRED` 判讀已改為直接看 `error_code`（不再看 status code 是否為 2xx），且新增以請求端 `toolCall.args.proposal_ref`／`task_ref`／`operation_ref` 雜湊的 `proposal_ref_sha256`（`api-observer-proxy.mjs`）作為 `proposal_revalidated` 的主要關聯鍵（`PROPOSAL_EXPIRED` 回應本身 `data:{}` 無收據，retry 又換新 call id，舊有 `receipt_sha256`／`call_id_sha256` 關聯對真實觀測永遠對不上）。(c) `scenario-evaluator.mjs` 新增「已完成『寫入類』操作（有真實 `receipt_sha256` 的 2xx 派送，發生在 `provider_disconnected` 之前，且 `tool_name` 不是唯讀的 `get_operation_status`/`get_booking`/`list_bookings`）不得在 `session_reconnected` 之後以新 call id 重新派送」子檢查（`old_operation_not_redispatched_after_reconnect`；0 筆斷線前完成操作時不再空洞通過）；`get_operation_status` 等唯讀核對讀取永遠不計入此檢查。(d) `api-observer-proxy.mjs` 新增 `http_method` 區分 `POST`（存檔）／`GET`（復原讀取）`/dialogue-snapshot`；`snapshot_loaded` 只在「斷線後的 GET」才成立；`session_reconnected`／`snapshot_loaded`／`proposal_revalidated` 皆新增陣列位置須晚於各自前置事件的檢查。`VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212`（`8e99c96f0`，#3968）已讓 `native-voice-route.ts` 的 `"ended"` 分支在通話仍有效時自行重連並遞增 generation；本卡確保這些既有 hosted 觀測一旦發生，上述判讀邏輯是正確、互相獨立、且已離線回歸驗證的。未驗限制：跨 `session_reconnected`／`snapshot_loaded`／`proposal_revalidated`／`stale_generation_rejected` 是否共用同一 `session_sha256` 的一致性，離線 `caseEvents` 的公開欄位不足以完整比對（`validateEvidenceEvent` allowlist 不含 `session_sha256`），留待 VCS-INTEGRATION-001 的真實 hosted 多連線／多 session 觀測驗證。控制斷線與連線歸屬的規則見 §7.3。

### 7.3 VA-R06 的控制斷線

`VCS-INTEGRATION-001-DEV-5`，原卡 `VCS-INTEGRATION-001`。基準為 `origin/dev` 的 `f3fae084b4ab3410305994263dbcf9f4db0eaf36`。`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211-DEV-3`（#4560）只新增文件，沒有改到本卡的檔案。

#### 做法

1. `live-observation-bridge.mjs` 的 `takeProviderDisconnectTarget()` 在前置條件成立時回傳要關閉的連線雜湊，整案最多一次。它不寫入任何事件。
2. `job-runner.mjs` 的 `requestProviderDisconnect()` 在每筆 API 觀測後詢問一次，拿到雜湊就經 IPC 要求 Worker 關閉。
3. `provider-wire-observer.mjs` 在 Worker 程序內呼叫 `closeObservedNativeProviderConnection()`，並回報有沒有關閉。
4. 該函式走傳輸層原有的 `close()`。Worker 觀測到 `provider_disconnected`，通話收到 `closed_by_provider`，之後由產品自行重連。

結果寫在 `manifest.json` 的 `iam_preflight.worker_boot.provider_disconnect`：

| 值              | 意義                                                               |
| --------------- | ------------------------------------------------------------------ |
| `not_requested` | 前置條件沒有成立，或沒有可關閉的連線                               |
| `requested`     | 已要求，但 Worker 沒有回覆                                         |
| `closed`        | Worker 已關閉該連線                                                |
| `not_closed`    | 沒有關閉任何連線：連線已不在，或候選版本早於本卡而沒有這個關閉函式 |

關閉函式只認得「建立時已有訂閱者、訂閱者仍在、而且還開著」的連線，其他一律回傳 `false`。它不從套件的 `index.ts` 匯出，也沒有網路或環境變數入口。

#### 前置條件與連線歸屬

同一通 VA-R06 必須依序出現兩件事：

1. 一筆工作已成立。`respond_to_confirmation` 回 `ok`，且收據與先前 `prepare_*` 回傳的 `operation_ref` 相同。只準備好、來電者不同意或回答不清楚都不算。
2. 另一筆提案被拒絕為 `PROPOSAL_EXPIRED`。重複回答已成立的提案也會得到同一代碼，所以必須是不同的 `proposal_ref`。

順序不能相反。Worker 在工作成立後會存快照，存檔途中斷線時產品會結束通話而不重連。提案被拒絕後不存快照。

下列兩種關閉不算 VA-R06 的斷線，也不會推導出重連：

- Gemini 每次判讀來電者的口頭回答都另開一條短連線，判讀完就關閉。通話用的是最先開啟的那一條，要關閉的也是它。
- Harness 掛斷後，所有連線都會正常關閉。

#### 真跑時前置條件能否成立

**目前不能成立。** VA-R06 現行語句是「請幫我查詢目前這通通話裡已經完成的預約紀錄。」它只查詢，不會成立工作，也不會產生提案，所以控制斷線不會執行。以下缺項交 `VCS-INTEGRATION-001` 另行安排，本卡沒有處理：

| 缺項             | 現況                                                                                                                                      | 需要                                             |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| 多輪語句         | `synthetic-audio.mjs` 的 VA-R06 只有一句                                                                                                  | 同一通內訂第一筆並同意、再訂第二筆、逾時後才回答 |
| 逾期的提案       | 沒有這一案的資料準備。訂車提案的效期為 180 秒（`voice-domain-tool-ports.ts` 的 `handlePrepareBooking`），單案的供應商連線規劃上限為 60 秒 | 隔離資料，讓第二筆提案在通話中已逾期             |
| 斷線後的時間     | 送完語音後只等 8 秒就掛斷                                                                                                                 | 足夠產品重連、讀回快照，再讓來電者重新確認       |
| 費用預估         | `budget-and-privacy.mjs` 將 VA-R06 計為 2 條連線                                                                                          | 計入 Gemini 判讀回答的連線，本案至少兩次         |
| 舊代次拒絕的判讀 | `stale_generation_rejected` 只認 `STALE_GENERATION` 與 `VOICE_GENERATION_STALE`。`apps`、`packages` 與 `infra` 都沒有這兩個代碼           | 改用產品實際的舊代次證據，否則資料備齊後仍不通過 |
| 逾期後重驗的判讀 | `proposal_revalidated` 要求同一個 `proposal_ref` 之後成功。逾期的提案不會再成功，重新準備會得到新的 `proposal_ref`                        | 改以同一筆工作關聯新舊提案，否則仍不通過         |

最後兩項的程式在 `live-observation-bridge.mjs` 與 `scenario-evaluator.mjs`，屬於恢復結果的判讀，本卡沒有修改。

#### 驗收對照

Node.js v22.23.2，於本 VM 執行。程式版本 `5521f87a9008d38e2de27e714a69cc1a2ed4c434`，之後只修改本文件。供應商只用記憶體內的 socket 替身。原始輸出在主工作目錄的 `.local/vcs-integration-001-dev-5/`。

| 驗收項                 | 舊版（基準）                                                              | 修正版                                                                                                          |
| ---------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 真的關閉連線           | 前置條件成立時記下 `provider_disconnected`，socket 的 `readyState` 仍為 1 | OpenAI 與 Gemini 的正式 session 各試一次。該連線關閉一次，session 收到一次 `closed_by_provider`，重連後不再關閉 |
| 紀錄只來自 Worker      | 工具自行寫入                                                              | 回傳目標時沒有新增任何紀錄，斷線紀錄在 Worker 回報後才出現                                                      |
| 只限同程序且有訂閱     | 沒有入口                                                                  | 訂閱前建立的連線、訂閱者已離開的連線都關不掉。後來的訂閱者不能接手。套件 `index.ts` 沒有匯出                    |
| 沒有訂閱時行為不變     | 不適用                                                                    | `voice-w7-provider-wire-20261212` 與 `voice-w7-provider-recovery-20261212` 原有測試沒有修改，全數通過           |
| 不明、已關閉或其他案例 | 不適用                                                                    | 都沒有關閉任何連線，回傳 `false` 或不送出要求                                                                   |
| 候選版本沒有關閉函式   | 不適用                                                                    | 以獨立子程序載入去掉該函式的 Worker 模組，回報 `not_closed`，VA-R06 為 `not_run`，沒有斷線或重連紀錄            |
| Gemini 判讀回答的連線  | 判讀兩次回答就記成斷線加重連，且不再觸發控制斷線                          | 不記為斷線或重連，關閉的是通話用的連線                                                                          |
| 掛斷                   | 只掛斷就由 `not_run` 變成 `fail`                                          | 維持 `not_run`                                                                                                  |
| 前置條件               | 只準備一筆、該筆逾期，就算兩項都成立                                      | 九種不完整的組合都不觸發                                                                                        |
| 舊標記已移除           | 不適用                                                                    | 在 `docs`、`tools`、`tests`、`apps`、`packages` 與 `.github` 搜尋舊函式名與其兩個狀態名，沒有結果               |

| 檢查                                                               | 結果                                                                                           |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| 新測試在基準的產品碼與工具上執行                                   | 單元測試 8 項全部失敗。D2 測試檔因缺少新匯出而無法載入。主要缺口另以 `repro-base.test.ts` 重現 |
| `tests/d2/voice-customer-service/*.test.mjs`                       | 406 通過，0 失敗，0 略過。基準為 396                                                           |
| `tests/unit/voice-w7-provider-wire-20261212` 與本卡單元測試等 7 檔 | 134 通過，0 失敗，0 略過                                                                       |
| `tests/unit/voice-w7-provider-recovery-20261212`                   | 1046 通過，0 失敗，0 略過                                                                      |
| 正式通話路由（一次性探針，沒有提交）                               | 兩家供應商在指定連線關閉後都自行重連、讀回快照並核對兩筆工作                                   |
| 逐一破壞 30 處防護                                                 | 30 處都被測試發現                                                                              |
| 型別檢查與 lint                                                    | Worker 與本卡單元測試的 `tsc` 為 0，相關檔案的 `eslint` 為 0                                   |

root 的 `tsc` 在本機有 2 個錯誤，都在本卡未改的 `tests/unit/pax-web-auth-ui-20261009`。只檢查那兩個檔案也會出現，與本卡變更無關，完整結果以 CI 為準。

```sh
node --test tests/d2/voice-customer-service/*.test.mjs
pnpm exec vitest run tests/unit/voice-w7-provider-wire-20261212 tests/unit/voice-d2-provider-disconnect
```

#### 接回

合併後把完整 SHA 回報 `VCS-INTEGRATION-001`。`VOICE-E2E-FAULT-001` 的 `provider_disconnect` 可沿用 `closeObservedNativeProviderConnection()`，以觀測到的 `connection_sha256` 指定連線。以上都是離線結果，不算 VA-R06 通過。八案實測與授權仍由原卡處理。

### 7.4 VA-R06 多輪腳本、逾期資料準備、關聯判讀與 VA-R05 現況核對

`VCS-INTEGRATION-001-DEV-6`，原卡 `VCS-INTEGRATION-001`。基準為 `origin/dev` 的 `4e0fce4b9ed494d1f464df6245fc6531e2a43dd2`（已以 `git merge-base --is-ancestor` 驗證包含 `29945c40b99ff87fd79ef605d33f11226ea41008` 與 `b90c9cad6a487ee05959a01d69b4ed8999927281`）。PR #4597（`29945c40b99ff87fd79ef605d33f11226ea41008`）只修改 workflow log 隱私與測試；於基準版重核後，§7.3 所列 6 項 VA-R06 缺口與 VA-R05 疑點皆**尚未修正**。本卡不修改 `apps/` 或 `packages/` 產品碼，不觸發 workflow，不連供應商，不部署，不使用付費額度；離線通過不算 VA-R05 或 VA-R06 實測通過。

#### 缺口重核與修正摘要

| 缺口 | 基準（`4e0fce4b9ed494d1f464df6245fc6531e2a43dd2`） | 修正內容 |
| --- | --- | --- |
| VA-R06 #1 多輪腳本 | `synthetic-audio.mjs` 僅一句查詢，不會成立工作或產生提案 | 直接替換為 `turns`（`requestFirst` / `confirmFirst` / `requestSecond` / `confirmSecondExpired` / `resumeAfterReconnect` / `confirmSecondRevalidated` / `clarifyLocation`）；第 3 輪恢復明確地點（「東三門」、「第一航廈」）並縮短至 **64 個漢音節 / 71 字**（<= 400 字），每句保證句首至少 **100ms（5 個 `0xff` 靜音封包）**與句尾至少 **400ms（20 個 `0xff` 靜音封包）**。含句首／句尾靜音：230ms/漢音節 **913 封包（18.26s）**、4.5 音節/秒＋150ms 停頓 **941 封包（18.82s）**、5.0 音節/秒＋150ms 停頓 **871 封包（17.42s）**，皆 `<= 1,000` 封包（20s 上限不提高） |
| VA-R06 #2 逾期資料準備 | 訂車提案效期 180 秒（`voice-domain-tool-ports.ts:4177`），無逾期準備 | 新增 `tools/voice-d2-live-provider/r06-fixture.mjs`（參考 `g08-fixture.mjs`）：僅在第一筆已同意成立、第二筆已準備並完成 `readback-completed`（`armed: true`）後，以 compare-and-set `UPDATE voice.proposal` 只讓本通的第二筆提案逾期，不碰第一筆或其他資料 |
| VA-R06 #3 事件驅動等待 | `job-runner.mjs` 送完語音固定等 8 秒即掛斷 | 新增 `createVaR06SignalRouter`、`sendAbortableAudioFrames` 與 `runVaR06ReactiveCaller`（純事件驅動，無固定等待）；依 `readback_completed`、`tool_observation`、`provider_prompt_completed`、`provider_disconnected`、`session_reconnected`、`snapshot_loaded`、`proposal_revalidated` 依序送出下一句；第 1、3 步若系統在覆誦前追問，僅送一次 `clarifyLocation`，重複追問即以 `unexpected_followup_prompt` 立即停止；轉人工、掛斷、逾時或未成功逾期即停止不再作答；工具不自行重連或注入快照 |
| VA-R06 #4 連線預算 | `budget-and-privacy.mjs` 將 VA-R06 計為 2 條，未計入 Gemini 判讀短連線 | 新增 `plannedProviderSessionsForCase`：Gemini Live 的 VA-R06 計 5 條（2 條對話 + 3 條確認判讀），VA-R05 計 2 條（1 條對話 + 1 條確認判讀）；上限維持 **US$5** 與 **8 條連線**不提高；全八案 Gemini 計為 12 條並拒絕執行（`budget_exhausted` / `session_count_exceeds_envelope`） |
| VA-R06 #5 舊代次證據 | `live-observation-bridge.mjs` 只認產品不存在的 `STALE_GENERATION` 與 `VOICE_GENERATION_STALE` | 移除兩個不存在的錯誤碼判斷；不再由它們發出 `stale_generation_rejected`。`stale_generation_rejected` 維持不通過（`reason: "missing_product_stale_generation_observation"`），並附 `required_product_observation` |
| VA-R06 #6 新舊提案關聯 | `api-observer-proxy.mjs` 把 `proposal_ref`/`task_ref`/`operation_ref` 併成一欄，且判讀要求同一個 `proposal_ref` 之後成功 | Proxy 改為分開記錄 `proposal_ref_sha256`、`task_ref_sha256`、`operation_ref_sha256`、`confirmation_decision`、`decision_status` 及 `confirmation_readback` 的 `confirmation_id_sha256`/`readback_armed`。Bridge 與 evaluator 改以同一筆工作的 `task_ref`/`operation_ref` 關聯重連後 `prepare_*` 產生的**新** `proposal_ref`，且須獲明確同意成立；不同工作、僅重備、僅覆誦或 reject/unclear/correct 皆不計入；重連後重備未成交的第二筆不會誤判為重做舊工作 |
| VA-R05 疑點 | 腳本從未同意，判讀卻認非契約值 `"accepted"` 與 `"pending"` | 核對 `packages/contracts/src/voice-agent-tools.ts:1382-1390`：`voiceToolOutcomeSchema` 不含 `"accepted"`。一般訂車於 DB transaction 內同步回 `"ok"`，API 唯一回 `"pending"` 處為 `voice-domain-tool-ports.ts:6042`（換車 savepoint 失敗且拋錯）；Worker 端 `"pending"`（`native-confirmation-wiring.ts:217-233`、`native-voice-route.ts:3004-3020`）僅於執行途中被取消時在本地回傳，不經過 API proxy。本卡移除 `"accepted"`，並在 `job-runner.mjs` live 模式將 `VA-R05` 維持 `not_run: fixture_unavailable`（不開付費連線） |

#### 需要的產品觀測點與外部資料（本卡未修改 `apps/` 或 `packages/`）

1. **VA-R06 `stale_generation_rejected`**：`apps/voice-media-worker/src/server/native-voice-route.ts:2697-2712`（`enqueueToolProposal`）及 `:2810-2814,2836,3033,3093,3335`（`isConnectionCurrent()`）在舊代次被攔截時靜默 `return`，不呼叫 API，也不經 `subscribeNativeProviderObservation` 發出任何事件；`native-confirmation-wiring.ts:122-126` 拋出的內部錯誤也被靜默吞掉。需要產品在 `native-provider-observation.ts` / `native-voice-route.ts` 補發 digest-only 的舊代次攔截觀測事件，此子項才能誠實判定通過。
2. **VA-R05 `pending` 與 durable event**：一般訂車不會從 `apps/api` 回傳 `outcome: "pending"`，且 `native-provider-observation.ts` 未揭露 Worker 本地 `pending` 或 `appendApplicationEvent` 終態回寫。需要專屬的隔離 `pending` 產生機制（或改用可觸發之換車不確定情境）以及 durable application event 的可觀測介面，才可實跑 VA-R05。

#### Gemini Live 分批執行清單（上限維持 US$5 / 8 條連線）

| Provider / 批次 | `cases` 參數 | 規劃連線數 | 保守預留金額（USD） | 結果 |
| --- | --- | --- | --- | --- |
| Gemini Live 全八案 | `VA-R01,VA-R03,VA-R05,VA-R06,VA-A01,VA-A02,VA-A04,VA-A05` | 12 | 拒跑（超 8 條上限） | `budget_exhausted`（`session_count_exceeds_envelope`） |
| Gemini Live 第 1 批 | `VA-R01,VA-R03,VA-R05,VA-A01,VA-A02,VA-A04,VA-A05` | 7（7 單位 × 60s） | `$0.36633` | 允許（<= US$5，<= 8 條） |
| Gemini Live 第 2 批 | `VA-R06` | 5（2×120s + 3×60s = 7 單位） | `$0.33433` | 允許（<= US$5，<= 8 條） |
| OpenAI Realtime 全八案 | `VA-R01,VA-R03,VA-R05,VA-R06,VA-A01,VA-A02,VA-A04,VA-A05` | 8（2×120s + 6×60s = 10 單位） | `$1.96865` | 允許（<= US$5，<= 8 條） |

#### 仍缺的環境設定（本卡未自行建立）

- Repository variable：`VOICE_D2_R06_PGSERVICE_SECRET_VERSION`
  - 用途：指定掛載至 `/var/run/drts-d2-r06/pg_service.conf` 的 Secret Manager 版本（格式 `<secret_name>:<numeric_version>`），供 `r06-fixture.mjs` 以 PostgreSQL service `voice_d2_r06` 執行 scoped compare-and-set `UPDATE voice.proposal`（僅讓本通第二筆未確認提案逾期）。
  - Workflow 行為：live 模式選到 `VA-R06` 且缺少或格式不符時，於 `preflight` 拒絕並標記 `fixture_unavailable`；`dry_run` 不要求此設定。
- 既有 secret：`VOICE_D2_SYNTHETIC_DNIS`（見 PR #4597，live 模式必要，未設時拒跑）。

#### 第 2 輪退修修復（對照 Claude2 審查 `5f7b0e41d2faacb5a2c4a7a8dbff8a29ed803c30`）

| Finding | 原始碼依據與修改位置 | 舊版 `5f7b0e41d` 問題 → 修正版結果 | 驗證方式與證據位置 |
| --- | --- | --- | --- |
| F1 句尾靜音 | `tools/voice-d2-live-provider/synthetic-audio.mjs`（`ULAW_SILENCE_BYTE`、`QUIET_FRAME_RMS_THRESHOLD`、`MIN_TRAILING_SILENCE_FRAMES=20` / `400ms`、`countTrailingQuietFrames`、`ensureTrailingSilenceFrames`）、`job-runner.mjs`（`sendTurn`） | 句尾 0ms 靜音，產品 `native-voice-route.ts` 需 300ms 才呼叫 `requestConfirmationDecision()` → 每句保證至少 **400ms（20 個 `0xff` 靜音封包）**，並在 `synthesizeMultiTurnCaller` 與 `sendTurn` 雙重把關（保留 100ms 餘裕） | 正式 `NativeVoiceCallRoute`（Vitest）：`requestFirst` 與 `confirmFirst` 皆直接送入工具輸出封包，`requests.length === 1`、`marked === ["conf-1"]`（`.local/vcs-integration-001-dev-6/native-route-f1-f4-pass.log`） |
| F2 語音 20s 上限 | `tools/voice-d2-live-provider/synthetic-audio.mjs`（`SYNTHETIC_UTTERANCES["VA-R06"]`、`synthesizeMultiTurnCaller`） | 六句 118 音節，保守估算 32.5s、5 音節/秒 23.6s，撥號前即丟 `caller_audio_budget_exceeded` → 縮短為 **60 個漢音節 / 66 字**（上限維持 **20s / 1,000 封包**與 **400 字**不提高）。含 6×20 靜音封包：保守估算 **992 封包（19.84s）**、5.0 音節/秒+150ms 停頓 **765 封包（15.3s）** | `r06-recovery-scenario.test.mjs` Gap 1 以兩種合理語速實測皆通過；仍拒絕 >400 字與 >1,000 封包（含靜音） |
| F3 整通逾時上限 | `tools/voice-d2-live-provider/job-runner.mjs`（`runVaR06ReactiveCaller`：`preDisconnectTimeoutMs`、`postDisconnectTimeoutMs`、`caseTimeoutMs`） | 單一 `caseTimeoutMs=55_000` 橫跨兩條連線與三次覆誦，模擬在 4/6 或 5/6 句逾時 → 維持 `EXECUTION_ENVELOPE.perCaseProviderSessionMaxSeconds = 60`（單條連線 60s 預算假設不變），改為 **斷線前連線 60s ＋ 斷線後連線 60s（整通硬上限 120s）**；斷線事件到達後才啟動第二段 60s | 縮放模擬（`SCALE=40`）約 78s（第一條 ~46s、第二條 ~32s）完成 6/6 句；第一條卡住仍於 `preDisconnectTimeoutMs` 逾時 |
| F4 覆誦與提問區分 | `tools/voice-d2-live-provider/job-runner.mjs`（`createVaR06SignalRouter`）、`live-observation-bridge.mjs`（`hasProviderDisconnected`） | 任一 `rms >= 0.01` 封包即發 `provider_prompt_ready`，會插斷覆誦並讓正式路由不送 `readback-completed` → `present_confirmation` 期間抑制音訊提問判定；非覆誦音訊須待播放結束＋靜默視窗才發 `provider_prompt_completed`（OpenAI `response_done` 僅在已聽見音訊時加速收斂）；`provider_disconnected` 改由 `bridge.hasProviderDisconnected("VA-R06")` 守門，排除 Gemini 確認判讀短連線關閉 | `r06-recovery-scenario.test.mjs` Gap 3 + 正式 `NativeVoiceCallRoute` F4 測試：`confirmation_readback_completed` 正常寫入、覆誦途中 0 插話（`.local/vcs-integration-001-dev-6/native-route-f1-f4-pass.log`） |
| F5 送音期間事件遺失與即時中止 | `tools/voice-d2-live-provider/job-runner.mjs`（`runVaR06ReactiveCaller` 事件緩衝 `eventLog` + `seq`、`sendAbortableAudioFrames`） | `waitFor` 在 `sendTurn` 結束後才註冊，送音期間到達的成交/斷線/覆誦會遺失；轉人工/掛斷/逾時仍送完剩餘封包 → 啟動時即常駐監聽並以 `eventSeq` 單調緩衝事件；逐封包檢查 `AbortSignal` 與 `stopped`，停止後 **0 封包**再送出 | `r06-recovery-scenario.test.mjs` Gap 3（F5A 送音途中事件不遺失、F5B `handoff_observed`/`call_ended`/`timeout` 後 0 封包、`sendAbortableAudioFrames` 中止驗證） |
| F6 整通離線替身與證據路徑 | `tests/d2/voice-customer-service/r06-recovery-scenario.test.mjs`（F6 整合測試）、主工作目錄 `.local/vcs-integration-001-dev-6/` | 原先兩個測試分開且 `.local` 檔不存在於主工作目錄 → 新增單一通話整合替身，串接 `SYNTHETIC_UTTERANCES`→`synthesizeMultiTurnCaller`→`runVaR06ReactiveCaller`→`createVaR06SignalRouter`→`AriLoopbackProtocolCore`→`createApiObserverCore`→`createR06Fixture`→`createLiveObservationBridge`→`requestProviderDisconnect`→`evaluateAllCases`（涵蓋直覆誦與提示後重備兩路徑、Gemini 三條短連線與 F1/F3/F4/F5 時序，並證明控制斷線剛好觸發一次） | 所有引用 log 皆已落盤於主工作目錄 `.local/vcs-integration-001-dev-6/` |

**R1 修正說明（取代第 2 輪「約 46s」估算）**：第 2 輪文件誤估第一條連線約 46s。依付費 run 33（GitHub run `51738461453`）實測收據（覆誦音訊 15.46s、說完到判讀約 1.3s、模型準備約 3s），第一條連線至控制斷線實際約 **60.3s**，60s 上限不足。第 3 輪維持 **US$5** 與 **8 條連線**上限不變，也維持一般連線與 Gemini 判讀短連線 60s 不變；僅將 VA-R06 的兩條對話連線改為 `vaR06ConversationSessionMaxSeconds = 120`（兩條合計 240s），並同步於 `budget-and-privacy.mjs` 以 2× 單連線保守費用預留（Gemini 第 2 批 `$0.33433`、OpenAI 全八案 `$1.96865`），使斷線前留有約 **59.7s** 餘裕（遠高於 >=10s 要求）。

#### 第 3 輪退修修復（對照 Claude2 審查 `ae80ec67d1b0bd2fcc4e87837e796e3201c045aa`）

| Finding | 原始碼依據與修改位置 | 舊版 `ae80ec67d` 問題 → 修正版結果 | 驗證方式與證據位置 |
| --- | --- | --- | --- |
| R1 第一條連線 60s 不足（連續第 2 輪） | `tools/voice-d2-live-provider/budget-and-privacy.mjs`（`vaR06ConversationSessionMaxSeconds: 120`、`plannedProviderSessionDurationsForCase`、`reserveRunBudget`）、`job-runner.mjs`（`runVaR06ReactiveCaller` 預設 120s+120s） | 實測 run 33 耗時下 60s 在斷線前逾時（4/6 句） → 僅將 VA-R06 兩條對話連線調整為 120s 並同步 2× 預算預留（不提高 US$5 / 8 條上限）；實測值 4 組情境皆 6/6 完成、斷線約 60.3s（留 >=59s 餘裕） | 正式 `NativeVoiceCallRoute`（Vitest）＋ fake-timer F3/F6；`.local/vcs-integration-001-dev-6/round3-native-route-pass.log` |
| R2 首封包競態先到 Worker | `tools/voice-d2-live-provider/api-observer-proxy.mjs`（`deferObservation` / `flushObservations`，於 `res.end` 完成後才呼叫 `onObservation`）、`synthetic-audio.mjs`（`MIN_LEADING_SILENCE_FRAMES = 5` / `100ms`、`ensureLeadingSilenceFrames`）、`job-runner.mjs`（`sendTurn` 句首補靜音） | `onObservation` 早於 HTTP 回應送達，首封包有聲會觸發插話作廢覆誦 → Proxy 先寫完 HTTP 回應再 flush 觀測，且每句保證句首 100ms（5 個 `0xff` 靜音封包）；測試移除 `setTimeout(..., 5)` 延後 | 正式 `NativeVoiceCallRoute` 同步訊號 + 首封包有聲測試、真實雙程序 HTTP+WS 探針（`.local/vcs-integration-001-dev-6/round3-native-route-pass.log`、`round3-race-and-inflight-pass.log`） |
| R3 覆誦前追問不回答 | `tools/voice-d2-live-provider/synthetic-audio.mjs`（恢復「東三門」、「第一航廈」，新增 `clarifyLocation`）、`job-runner.mjs`（`requestAndAwaitReadback`） | 模型追問時來電者沉默至逾時（1/6 句） → 恢復明確地點，並對第 1、3 步追問給一次固定回答 `clarifyLocation`；重複追問或缺少該句立即以 `unexpected_followup_prompt` 停止 | `r06-recovery-scenario.test.mjs` Gap 1/Gap 3 + 正式 `NativeVoiceCallRoute` R3 單次追問與重複追問中止 |
| R4 整合測試縮時真實計時器不穩 | `tests/d2/voice-customer-service/r06-recovery-scenario.test.mjs`（`t.mock.timers.enable` + `pumpFakeTimersUntil`） | 40 倍縮時真實計時器在單核搶佔下 12 次有 2 次逾時 → F3 與 F6 全面改用 Node 內建 fake timers 以 1:1 實測時序確定性執行 | 單核綁定 `taskset -c 0/1` 12 次併行全數通過（`.local/vcs-integration-001-dev-6/round3-flake-pass.log`） |
| R5 上游 502/503 後 `inFlightTools` 卡住 | `tools/voice-d2-live-provider/api-observer-proxy.mjs`（新增獨立 `onUpstreamFailure` callback，維持 `onObservation` 僅上報 `pbx_admission` 失敗契約）、`job-runner.mjs`（`router.onApiFailure` 釋放 `inFlightTools`/`readbackActive`/`reprepareStarted`，於 `runJob` 接線） | 502/503 未通知 router，之後所有提問被抑制 → 釋放對應守衛並重新排程提問完成，且不污染 `onObservation`/`proxy`/`bridge` 觀測陣列 | `r06-recovery-scenario.test.mjs` R5+R6 測試 + 獨立 502/503 探針（`.local/vcs-integration-001-dev-6/round3-race-and-inflight-pass.log`） |
| R6 `external_media_flush` 誤清 `readbackActive` | `tools/voice-d2-live-provider/job-runner.mjs`（`onAriObservation` 移除 `readbackActive = false`；`confirmation_readback` 負責清除） | 正式路由覆誦開始送 `FLUSH_MEDIA`，清除 `readbackActive` 導致覆誦抑制失效 → `FLUSH_MEDIA` 只重置提問計時，保留 `readbackActive` | `r06-recovery-scenario.test.mjs` R5+R6 與 F6 覆誦開始模擬 `external_media_flush` |
| R7 測試缺口（突變存活） | `tests/d2/voice-customer-service/r06-recovery-scenario.test.mjs`（補 `has_receipt`、成立後等系統說完、等 `snapshot_loaded`、`sendTurn` 補靜音與 router 全部守衛） | 拔除 3 個關鍵守衛時舊測試仍全過 → 補齊正向/負向斷言並執行突變檢查，全數守衛皆被抓到 | 突變檢查紀錄：`.local/vcs-integration-001-dev-6/round3-mut-pass.log` |

#### §0.7 驗證紀錄與接回

| Finding／驗收項 | 原始碼依據與修改位置 | 舊版重現 → 修正版結果 | 命令、退出碼與證據位置 | 未驗項與具體限制 |
| --- | --- | --- | --- | --- |
| 基準版、第 1 輪與第 2 輪失敗重現 | `tools/voice-d2-live-provider/{synthetic-audio,api-observer-proxy,budget-and-privacy,job-runner,r06-fixture}.mjs`、`tests/d2/voice-customer-service/{budget-and-privacy,r06-recovery-scenario}.test.mjs` | 基準 `4e0fce4b9` exit 1；第 1 輪 `5f7b0e41d` exit 1；第 2 輪 `ae80ec67d`（`round2-ae80ec67d-fail.log` 與 `review-claude2-ae80ec67d/`）exit 1 → 第 3 輪全數通過（exit 0） | `timeout 60 node --test tests/d2/voice-customer-service/r06-recovery-scenario.test.mjs`；主工作目錄 `.local/vcs-integration-001-dev-6/baseline-fail.log`、`round1-5f7b0e41d-fail.log`、`round2-ae80ec67d-fail.log` | 離線替身測試，不算 live 實測 |
| 正式 `NativeVoiceCallRoute` R1+R2+R3 驗證 | `apps/voice-media-worker/src/server/native-voice-route.ts`（未修改）+ 工具 `synthetic-audio.mjs` / `api-observer-proxy.mjs` / `job-runner.mjs` | 第 2 輪：R1 4/6 句逾時、R2 首封包有聲停在第 2 句、R3 追問停在第 1 句 → 第 3 輪 **7/7 通過（exit 0）**：實測 4 組斷線在 59.9–62.9s（餘裕 57.1–60.1s）、單次追問斷線 66.3s（餘裕 53.7s）、重複追問 16.4s 中止、無延後訊號+首封包有聲 1 次判讀（無句首靜音對照 0 次） | `timeout 120 pnpm exec vitest run`（腳本與 log：主工作目錄 `.local/vcs-integration-001-dev-6/native-route-r1-r2-r3.test.ts`、`round3-native-route-pass.log`） | 未連真實 Cloud TTS／Gemini／OpenAI |
| R4 單核併行穩定度、R5/R2 探針與 R7 突變檢查 | `tests/d2/voice-customer-service/r06-recovery-scenario.test.mjs`、`tools/voice-d2-live-provider/*` | 第 2 輪：R4 2/12 逾時、R2 120/120 語音先到、R5 502 後 0 提問、R7 3 守衛存活 → 第 3 輪 R4 **12/12 exit 0**、R2 40/40 **0 次語音先到**（首有聲封包 +94.95 至 +134.36ms）、R5 502/503 後皆 1 提問且 `obsCount=0`、R7 **11/11 突變全數抓到（control rc=0）** | 主工作目錄 `.local/vcs-integration-001-dev-6/round3-flake-pass.log`、`round3-race-and-inflight-pass.log`、`round3-mut-pass.log` | 離線本機驗證 |
| D2 整體回歸與語法／lint | `tests/d2/voice-customer-service/*.test.mjs`（未改 `apps/` 或 `packages/`，其他六案判定不變） | 第 2 輪 419/419 → 第 3 輪 **421 通過 / 0 失敗 / 0 略過（exit 0）** | `node --check`、`timeout 60 pnpm exec eslint`、`timeout 90 node --test tests/d2/voice-customer-service/*.test.mjs`；Node.js `v22.23.2`；主工作目錄 `.local/vcs-integration-001-dev-6/round3-d2-tests-pass.log` | 未連供應商、未部署、未觸發 workflow；VA-R06 `stale_generation_rejected` 與 VA-R05 待產品補觀測點／fixture |

接回：合併後把完整 merge SHA、測試結果、上述 Gemini 分批清單與仍缺設定（`VOICE_D2_R06_PGSERVICE_SECRET_VERSION`）及產品觀測點需求回報 `VCS-INTEGRATION-001`。**離線通過不算 VA-R05 或 VA-R06 實測通過。**
