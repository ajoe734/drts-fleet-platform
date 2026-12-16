# D2 hosted live-provider harness — 設計與實作規格

Task: `VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211`；原設計 Codex，設計審閱通過 Claude2／Codex2（`VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211-UNBLOCK-PLANNING-DECISION`），實作接續 Gemini2（協作 `offline-contract.mjs` 由 Codex 提供於 `7190b6e88`）。2026-12-12。
**設計已通過並完成 scope 內實作；本文件保留原審定邊界，不將 dry-run 或 synthetic 音訊當作 VCS-INTEGRATION-001／F14／真人 PSTN 驗收。**

`VOICE-W7-D2-PROVIDER-OBSERVATIONS-20261212`（Claude2，2026-12-16）：§7 隨 `VOICE-W7-PROVIDER-WIRE-OBSERVATION-20261212`／`-TURN-BINDING-20261212`／`-SESSION-RECOVERY-20261212` 三個 product-side 相依卡合併同步更新；修正 `tests/d2/voice-customer-service/prepared-case-caller.test.mjs` 的 C07 schema 拒絕判讀（原案例誤將被拒 call ID 的重播視為應再次派送，已改為驗證正式 session 拒絕該重播、仍受理新 ID，並新增報告邊界矛盾派送注入案例）。純離線程式與單元測試變更，未修改 `apps/voice-media-worker`；F4 真實 hosted 驗收留 VCS-INTEGRATION-001。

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

執行 envelope：concurrency=1、Job tasks=1、max-retries=0、task timeout=15m、每案最多60s／provider session、合計最多8 session（R06 的重建須計入；預算不足則減少可跑案數並明列）、synthetic caller audio 每案≤20s，provider output 每案≤30s；watchdog 到界立即斷線／停止新 action。workflow 最長30m，finally cancel execution 並刪除本 run 的 Job，不碰既有資源。artifact 保存7天。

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
- `tools/voice-d2-live-provider/live-observation-bridge.mjs`：純記憶體事件橋接層，將真實 API proxy 請求／回應與 ARI ExternalMedia 觀測（`outbound_audio`、`FLUSH_MEDIA`、`session_read` 週期輪詢）轉譯為 `validateEvidenceEvent` allowlist timeline，使 **VA-A01／VA-A02／VA-A04／VA-A05／VA-R05**（5/8 案）可經未修改候選 `main()` 邊界流量實跑與判讀，同時維持 **VA-R01／VA-R03／VA-R06**（3/8 案）在缺少對應產品 provider-wire observer／fault seam 或 OpenAI delta 協議時嚴格 fail-closed `not_run`（絕不假 pass）。
- `tools/voice-d2-live-provider/synthetic-audio.mjs`、`same-turn-results.mjs`、`scenario-evaluator.mjs`、`job-runner.mjs`、`cli.mjs`、`probe.Containerfile`：無個資固定語料（涵蓋 VA-A01/A02/A04/A05/R03/R05/R06 及 VA-R05 插話語料）與 G.711 u-law 20ms 編碼／靜音判別、VA-R03 同輪 `provider_turn_sha256` 與相異 `call_id_sha256` 嚴格判讀（缺證 `not_run`、重複／外來 call 或順序違規 `fail`）、8 案誠實判讀、Job 執行入口與 runner preflight／collect CLI。
- `tests/d2/voice-customer-service/*.test.mjs`：純記憶體 D1 單元測試（不在本 VM 開啟任何 server 或 port listener）。

## 7. 未修改產品碼邊界與後續 product-seam 卡點（誠實分界）

依 §2 與本任務 `write_scopes`，本 harness 不修改 `apps/voice-media-worker`、不注入 global WebSocket monkeypatch：

- **可於未修改候選 `main()` + 既有 API／ARI 邊界直接實跑（5/8 案）**：`VA-A01`（共享或獨立 formal boot/session trace）、`VA-A02`（真實 provider 音訊／工具回應因果證明 Vertex 已接受 19-tool `setupComplete`）、`VA-A04`（真實 `/tool-executions` → 後續可聽 provider 回覆 → `attachPbxHandoffWorker` 週期 `GET /sessions/:id` 訂閱 → 負向 503 subprocess）、`VA-A05`（`case_id="VA-A05"` 標記之真實 API/DB 2xx 工具回執 + A/B/C/D/E caller 矩陣與明列 `unverified_branches`）、`VA-R05`（真實 `accepted`/`pending` → 實際送出 `barge_in_text` → 觀察未修改 worker 送出 `FLUSH_MEDIA` → 邊界延遲後之真實終態收據；缺 pending fixture 時 fail-closed `not_run`）。
- **需後續獨立擴 scope 至 `apps/voice-media-worker` 之窄 seam 才可完成實測（原 3/8 案，現狀見下，皆待 F4 實際 hosted dispatch 才有真 pass/fail）**：
  1. `VA-R01`：Gemini Live 協議無 `arguments.delta`（`gemini-live-duplex-session.ts:392`），維持 `not_run: provider_protocol_has_no_arguments_delta`，此為 provider 協議層限制、非待修 bug。`VOICE-W7-PROVIDER-WIRE-OBSERVATION-20261212`（`1d901642f`，#3835）已交付 `native-provider-observation.ts` 的 provider-wire observer（`createNativeProviderProjection`／`subscribeNativeProviderObservation`，涵蓋 OpenAI `argument_delta`/`arguments_complete`），但該 hook 目前僅於其自身單元測試呼叫，尚未由 `apps/voice-media-worker/src/server.ts` 接上實際連線；完整原案仍需授權 OpenAI Realtime 執行環境並由 product 端接上此 observer，兩者皆不在本卡 `write_scopes` 內，繼續 `not_run`。
  2. `VA-R03`：`VOICE-W7-PROVIDER-TURN-BINDING-20261212`（`f072287ee`，#3961）已讓 `native-confirmation-wiring.ts`／`native-voice-route.ts` 把真實 provider wire response id 回填進 `voice-api-client.ts` 的 `providerResponseId`，不再是逐 call `resp_${providerCallId}` 預設；`same-turn-results.mjs`／`api-observer-proxy.mjs`（§6，本為已預先依誠實規則寫成、等待此真值字段的既有程式碼，本卡未再修改）已可在真實同輪兩個 provider 呼叫發生時給出非 `not_run` 判讀，不會再把舊預設值誤判為同輪。本卡僅完成離線回歸驗證此既有判讀邏輯未鬆動；實際 hosted 同輪雙呼叫觀測仍待 F4。
  3. `VA-R06`：`VOICE-W7-PROVIDER-SESSION-RECOVERY-20261212`（`8e99c96f0`，#3968）已在 `native-voice-route.ts` 的 `"ended"` 分支接上 `this.recovery.schedule(previous)`，通話仍有效時會自行重連並遞增 generation，取代原本「`ended` 不會自動重連」的狀態；`apiProxy` 既有的 `dialogue_snapshot`、`generation >= 2` 與 409 stale-generation 轉譯（§6）維持不變，可觀測此重連。harness 在無特權 Cloud Run Job 外部對指定連線強制造成一次斷線仍是未解的 infra 限制（§3 VA-R06 前置條件），此限制與本次已修正的「product 端不會自動重連」無關；缺斷線前置條件時繼續 `not_run`，不得由 harness 直接呼叫 reconnect／注入 snapshot 代替。
