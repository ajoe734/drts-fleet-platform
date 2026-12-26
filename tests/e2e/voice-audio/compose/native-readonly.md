# 原生唯讀通話的 Worker stage 與驗收

`VOICE-E2E-COMPOSE-001-DEV-33`，屬於 `VOICE-E2E-COMPOSE-001`。

這兩個模組讓一通唯讀 SIP 電話走正式 Worker `main()` 與真供應商連線，並判定
「模型自己選了唯讀工具，API 的輸出也原樣送回同一條連線」。目前只有離線測試，
沒有接上任何供應商。[`run-harness.mjs`](./run-harness.mjs) 仍拒絕所有 live 要求，
本卡沒有改它。

- [`native-worker-stage.mjs`](./native-worker-stage.mjs)：`worker` stage。沿用
  [`worker-stage.mjs`](./worker-stage.mjs)，另外核對核准、預算、設定、平台與 PBX。
- [`native-readonly.mjs`](./native-readonly.mjs)：Worker 端觀測、`provider` stage、
  通話驅動與判定。

## 接回整合卡

四個 stage 的介面不變，`driveCall()` 也不用改。`current`、`system` 與 readers 都是
[`isolated-wiring.mjs`](./isolated-wiring.mjs) 現有的物件。

```js
worker: createNativeWorkerStageFactory({
  stasisApp, ariUsername, secrets, probeReady,
  observeResources: current.readback.worker,
  approval: { request, controller }, // ../provider/preflight.mjs 的兩個輸入
  env, // Worker 設定，核對後原樣使用
  checkWorkerProfileConsistency, // ../provider/worker-profile.ts
  readPlatformRegion, // createCloudRunRegionReader() 的回傳值
  readAsteriskInfo, // GET /ari/asterisk/info
  startWorker, // 只能執行 node <nodeArgs> dist/server.js
}),
provider: createNativeProviderStageFactory({
  open: (input) => openNativeReadonlyCall({ ...input, current, system }),
  observeResources: current.readback.provider,
}),
```

- 用容器時，把 `native-readonly.mjs` 這一個檔案掛進 Worker，例如掛到
  `/native-readonly.mjs`，並設 `observerUrl: "file:///native-readonly.mjs?observe-worker"`。
  Worker 會回報該檔的 SHA-256，與 harness 端不同就停止。
- 不用容器時省略 `startWorker`，stage 會以子程序啟動 `dist/server.js`，環境變數只有
  `env` 與 stage 自己加的項目。
- Worker 以 TCP 連回 harness 的 `127.0.0.1:18096`，所以兩者要在同一個網路命名空間。
- `current.events`、`current.observer`、`current.emptyPbx` 仍由接線的 `startWorker` 建立。
- `loadCallModules()` 已提供 `checkWorkerProfileConsistency`、`readSlot`、`effects` 和
  `buildMainDialogueSystemInstructions`。

整合卡還要處理：

1. live 授權閘門。`runHarness` 在呼叫任何 factory 之前就拒絕，何時放行由整合卡決定。
2. 原生接線不能帶 `VOICE_ISOLATED_IDENTITY_ORIGIN`，也不能掛 `/identity.mjs` 或
   `/provider.mjs`。Worker 與 API 要用執行平台的 Google 身分。
3. 時間上限。原生 `worker` 與 `provider` stage 各 30 秒，現有值是 25 與 15 秒，四段相加變成
   300 秒，超過 `../run.mjs` 的 `acquireMs`（280 秒）。一次問答各步上限相加約 62 秒，超過
   `callMs`（45 秒）。沿用現值仍會安全停止，只是較慢的通話會判為失敗。要調高時，須一併重算
   [`README.md`](./README.md) 的 900 秒總上限。
4. 通話名額。這通電話會用掉核准的一個供應商連線，但不算任何案例的結果。

## 何時停止

| 時點                              | 核對內容                                                                                       | 代碼                                                                                                                                                                                    |
| --------------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 建立 factory，任何 stage 都未啟動 | live scope 與真供應商、候選 SHA、執行授權、預算預留、核准摘要、費率、金額上限、有效時間        | `not_a_native_scope`、`candidate_mismatch`、`missing_execution_authorization`、`missing_budget_reservation`、`authorization_*`、`budget_*`、`invalid_*`、`outside_authorization_window` |
| 同上                              | 正式解析函式算出的供應商、模型、路由與 hosted transport 相符，且沒有把連線或程式導向替身的設定 | `provider_mismatch`、`model_mismatch`、`route_disabled`、`hosted_transport_not_configured`、`redirected_worker`                                                                         |
| Worker 啟動前                     | PBX 是指定版本與識別碼的 Asterisk，平台是核准的 Cloud Run 區域，且仍在有效時間內               | `unsupported_pbx`、`unsupported_platform`、`outside_authorization_window`                                                                                                               |
| 撥號前                            | Worker 回報的啟動參數只有一個 `--import`，入口是 `dist/server.js`，觀測檔相同                  | `injected_worker_command`、`unknown_worker_entry`、`foreign_observer`、`redirected_worker`                                                                                              |
| 接通後、播放問句前                | 供應商確認的主機、模型、協定、區域、prompt 與工具摘要都等於核准值                              | `*_mismatch`、`changed_instructions`、`forced_tool_choice`、`session_not_acknowledged`                                                                                                  |

倉庫內的 ARI 模擬器 `AriLoopbackProtocolCore` 沒有 Asterisk 版本，識別碼也不同，因此會在
`unsupported_pbx` 停止。`worker-profile.ts` 事前無法確認 OpenAI 的 `region` 與 Gemini 的
`protocol`，所以只有這兩項延到接通後，用 GAP3 的 session 紀錄核對。

## 如何判定

Worker 端以 GAP3 的 `subscribeNativeProviderObservation` 訂閱原生事件。GAP3 只說「結果已送出」，
沒有輸出內容的摘要。觀測檔因此包住 `createNativeProviderProjection` 這個觀測函式，
在同一個 `tool_result_sent` 事件補上實際送出文字的 SHA-256，並記下供應商或單次回應
是否強制使用工具。它在 socket 送出之後才執行，不能改變送出的內容。

| 核對               | 來源                                                                                                                             |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| 模型選擇工具       | 供應商傳入的 `arguments_complete`。session 與每次 `response.create` 的 `tool_choice` 都不可強制，prompt 必須是正式文字加當時時間 |
| 呼叫對應 API 要求  | `call_id` 摘要等於 API 觀測的 `providerCallId`。OpenAI 另比對回應輪次。工具名稱不變，契約標為唯讀                                |
| 原生與 DB session  | 原生連線以連線摘要識別，DB session 由 PBX channel 從資料庫讀出。只有 API 要求同時帶兩者，兩邊各自核對                            |
| 輸出送回同一連線   | 該連線的 `output_sha256` 等於 API 回應 `data` 的摘要，順序在呼叫之後。OpenAI 還要有接續的回應                                    |
| 雙向 RTP           | 封包檔中，工具呼叫前有至少 0.5 秒可聽見的來電語音，結果送回後有至少 0.5 秒可聽見的回答。無遺失、正常掛斷、掛斷後無 RTP           |
| 零副作用           | 撥號前與掛斷後，訂單、派遣、指派、任務、派遣工作、收據與已用確認都是 0，session 也沒有待確認或轉接                               |
| 單一連線與單一執行 | 只接受一條供應商連線且事件序號連續。另一個 Worker、錯誤金鑰、漏掉的紀錄或觀測中斷都會留下永久失敗                                |

成功時寫出 `native-readonly.json`，只有雜湊與計數。`selection` 是 `model`，`caseResult` 是
`null`，`livePasses` 是 0。

與 DEV-32 的分界：DEV-32 的 deterministic 收據由腳本供應商改寫工具名稱，標示為
`deterministic_peer_rewrite`。本模組不讀那份收據，也不接受 deterministic scope。兩者都不能
當作 D2 live 或 D3 結果。

## 限制

- 尚未連過真供應商。測試中的供應商是記憶體 socket，只證明正式 session、工具執行與 API
  client 程式碼會產生可核對的紀錄。模型是否真的選工具，要等核准的 live 執行。
- OpenAI 可能回報帶日期的模型版本，例如 `gpt-realtime-2025-08-28`。比對時只去掉結尾日期，
  收據保留原值。Gemini 不在確認訊息重複設定，模型與 prompt 是該 socket 送出且被接受的值。
- 問句用語料中唯一詢問一般資訊的錄音 `utt_l02_02`（合成語音，取消費用）。真模型能否聽懂、
  是否改為反問都未知。未選 `search_service_knowledge` 時會以 `tool_not_selected` 或
  `no_answer` 失敗，不會重播或補送工具。
- `VA-L02` 沒有計價連線，所以執行必須另含一個已計價案例才會有預算。
- 模型先送出無效參數、再重試時，Worker 不會為第一次呼叫 API。此時判為
  `unmatched_tool_result` 或 `unmatched_api_request`，屬於保守的失敗。
- `budgetReservation` 只核對存在與上限。預留是否真的成立，由受控端負責。
- `VOICE_NATIVE_REALTIME_API_KEY` 等憑證由接線傳入，本模組不取得也不輸出。

## 驗收證據

基底是 `origin/dev` 的 `ace7a47fea8556ec3a9db353ecbf4fd2f9dff872`。最終 SHA、完整命令輸出與
SHA-256 記在開發機的 `.local/voice-e2e-compose-001-dev-33/`。環境是開發 VM、Node 22.23.2。
外部邊界的替身有供應商 socket、業務 API、SIP 來電端、tcpdump、資料庫、平台區域與 PBX
版本回應。判定、核准預檢與 Worker 程式碼都沒有替身。設定核對另有一組測試使用正式的
`checkWorkerProfileConsistency`，啟動正式 `main()` 的測試則代入固定結果。

| 驗收項                   | 原始碼依據與修改位置                                                                                       | 舊版與修正版                                                                                           | 測試                                                                     | 未驗項與限制                     |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | -------------------------------- |
| 1. 原生 Worker stage     | `isolated-wiring.mjs` 寫死 hosted transport `false` 並以 `--eval` 注入替身。新增 `native-worker-stage.mjs` | 舊：只有注入替身的啟動方式。新：只接受 `node --import <觀測檔> dist/server.js`，注入時停止             | `native-worker-stage.test.mjs`，另以轉譯後的正式 `main()` 啟動並正常結束 | 未建 Worker 映像，未在容器中執行 |
| 2. 原生事件與 API 的對應 | `provider-stage.mjs` 會改工具名稱，GAP3 沒有輸出摘要。新增 `native-readonly.mjs`                           | 舊：`tool_result_sent` 只有呼叫與工具名稱。新：同一事件有 `output_sha256`，並與 API 回應相符           | `native-readonly.test.mjs`，OpenAI 與 Gemini 正式 session 各一次         | 真模型、真 RTP 與真資料庫未執行  |
| 3. 離線拒絕路徑          | 同上兩個檔案，`run-harness.mjs` 未改                                                                       | 跨執行、第二個 socket、呼叫或結果錯配、替身、ARI 模擬器、缺授權或預算，都以固定代碼停止                | 兩個測試檔。逐項移除其中 73 處檢查或設定，每次都有測試失敗               | 無                               |
| 4. 正式入口仍拒絕 live   | `../run.mjs`，未改                                                                                         | 以核准的 live scope 執行 `../run.mjs`，結束碼 2、`live_not_authorized`、`livePasses` 0、沒有啟動 stage | `native-worker-stage.test.mjs` 最後一項                                  | 完整 CI、獨立審查與合併在交付後  |

```bash
pnpm --filter '@drts/api^...' run build
node --test --expose-gc tests/e2e/voice-audio/compose/native-readonly.test.mjs
node --test --expose-gc tests/e2e/voice-audio/compose/native-worker-stage.test.mjs
```

語音離線必跑清單會自動收進這兩個測試檔。
