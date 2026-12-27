# 原生唯讀通話的 Worker stage 與驗收

`VOICE-E2E-COMPOSE-001-DEV-33`，屬於 `VOICE-E2E-COMPOSE-001`。

這兩個模組讓一通唯讀 SIP 電話走正式 Worker `main()` 與真供應商連線，並判定
「模型自己選了唯讀工具，API 的輸出也原樣送回同一條連線」。目前只有離線測試，
沒有接上任何供應商。[`run-harness.mjs`](./run-harness.mjs) 仍拒絕所有 live 要求，
本卡沒有改它。

- [`native-worker-stage.mjs`](./native-worker-stage.mjs)：`worker` stage。沿用
  [`worker-stage.mjs`](./worker-stage.mjs)，另外核對核准、預算、設定、平台、PBX 與核准映像中的程式。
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
  readWorkerProgram: (request) =>
    createWorkerProgramReader({
      image: current.settings.workerImage, // <名稱>@sha256:<摘要>
      observerSource: `${current.settings.source}/compose/native-readonly.mjs`,
      command: system.command,
    })(request),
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
- `readWorkerProgram` 沒有預設值。預期雜湊必須來自核准的映像，或另外從同一候選建置的
  `dist`，再用 `readProgram()` 計算。不可讀取即將啟動的 Worker 自己的檔案當預期值。
- `current.settings` 要到 `api_db` 啟動時才有值，所以上例在呼叫時才建立讀取函式。
- Worker 以 TCP 連回 harness 的 `127.0.0.1:18096`，所以兩者要在同一個網路命名空間。
- `current.events`、`current.observer`、`current.emptyPbx` 仍由接線的 `startWorker` 建立。
- `loadCallModules()` 已提供 `checkWorkerProfileConsistency`、`readSlot`、`effects` 和
  `buildMainDialogueSystemInstructions`。

整合卡還要處理：

1. live 授權閘門。`runHarness` 在呼叫任何 factory 之前就拒絕，何時放行由整合卡決定。
2. 原生接線不能帶 `VOICE_ISOLATED_IDENTITY_ORIGIN`，也不能掛 `/identity.mjs` 或
   `/provider.mjs`。Worker 與 API 要用執行平台的 Google 身分。
3. 時間上限。原生 `worker` 與 `provider` stage 是 35 與 30 秒，現有值是 25 與 15 秒，四段相加變成
   305 秒，超過 `../run.mjs` 的 `acquireMs`（280 秒）。一次問答各步上限相加約 62 秒，超過
   `callMs`（45 秒）。沿用現值仍會安全停止，只是較慢的通話會判為失敗。要調高時，須一併重算
   [`README.md`](./README.md) 的 900 秒總上限。
4. 通話名額。這通電話會用掉核准的一個供應商連線，但不算任何案例的結果。名額依這個 Worker
   回報過的所有連線計算，已關閉或沒接通的也算。一個 stage 只能啟動一個 Worker，所以計數不會歸零。
   名額足夠時，也要等先前的連線都結束才會撥號，因為核准的同時連線數是 1。
   同一份核准若交給兩個 run，要由受控端的預算預留阻擋。
5. profile。兩個 factory 收到的 `profile` 與 `approvedScope.profile` 都必須是
   `D2_sip_audio_live_provider`。`runHarness` 會把 `request.profile` 原樣傳入，不要另外改名。

## 何時停止

| 時點                                | 核對內容                                                                                                             | 代碼                                                                                                                                                                                    |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 建立 factory，任何 stage 都未啟動   | live scope 與真供應商、候選 SHA、執行授權、預算預留、核准摘要、費率、金額上限、有效時間                              | `not_a_native_scope`、`candidate_mismatch`、`missing_execution_authorization`、`missing_budget_reservation`、`authorization_*`、`budget_*`、`invalid_*`、`outside_authorization_window` |
| 同上                                | 正式解析函式算出的供應商、模型、路由與 hosted transport 相符，且沒有把連線或程式導向替身的設定                       | `provider_mismatch`、`model_mismatch`、`route_disabled`、`hosted_transport_not_configured`、`redirected_worker`                                                                         |
| 建立 `worker` 或 `provider` factory | 要求的 `profile` 與核准的 `scope.profile` 都是 `D2_sip_audio_live_provider`。離線 profile 就算兩邊相同也不接受       | `invalid_profile`                                                                                                                                                                       |
| Worker 啟動前                       | PBX 是指定版本與識別碼的 Asterisk，平台是核准的 Cloud Run 區域，核准映像的摘要、候選 SHA 與程式雜湊可讀              | `unsupported_pbx`、`unsupported_platform`、`unverified_worker_program`                                                                                                                  |
| 啟動 Worker 的同一刻                | 執行識別、完整 scope 與有效時間仍等於建立 factory 時固定的值，而且這個 stage 還沒啟動過 Worker                       | `foreign_authorization`、`outside_authorization_window`、`worker_already_started`                                                                                                       |
| 交出 Worker 前                      | Worker 回報的啟動參數只有一個 `--import`，入口與整個 `dist` 的雜湊等於核准映像，觀測檔相同                           | `injected_worker_command`、`unknown_worker_entry`、`changed_worker_program`、`foreign_observer`、`redirected_worker`                                                                    |
| `ua.dial` 的同一刻                  | 再核對一次固定的識別、scope 與有效時間，這個 Worker 回報過的連線數還低於核准數，而且先前的連線都已結束               | `foreign_authorization`、`outside_authorization_window`、`no_approved_session`、`overlapping_connection`                                                                                |
| 撥號後，直到掛斷                    | 每 25 毫秒核對一次有效時間、連線數、同時連線數與觀測是否中斷。讀資料庫或等待下一步時也照樣核對，不符就由通話自己掛斷 | 同上，另有 `worker_lost`、`pbx_events_lost`、`capture_failed`、`call_dropped`                                                                                                           |
| 接通後、播放問句前                  | 供應商確認的主機、模型、協定、區域、prompt 與工具摘要都等於核准值                                                    | `*_mismatch`、`changed_instructions`、`forced_tool_choice`、`session_not_acknowledged`                                                                                                  |
| `ua.play` 與主動掛斷的同一刻        | 再核對一次。已過期就不播放問句，也不會產生收據。掛斷之後才過期，不影響結果                                           | 同上，另有 `call_already_ended`                                                                                                                                                         |
| 最後一次讀取之後，寫收據之前        | 再核對觀測、錄音與執行是否中斷，然後才判定。從這裡到寫出收據沒有任何等待，所以判定的就是寫入的內容                   | `worker_lost`、`pbx_events_lost`、`cancelled` 與「如何判定」的所有代碼                                                                                                                  |

有效時間含 `validFrom`、不含 `validUntil`。建立 factory 後再修改 `request` 或收據，不會延長時間。

入口不看檔名與路徑。`createWorkerProgramReader()` 以核准的映像摘要另開一個無網路、唯讀的容器，
只讀檔案、不執行 `main()`，算出入口與 `dist` 全部檔案的雜湊。執行中的 Worker 再以同一函式回報
自己的雜湊。只換入口時代碼是 `unknown_worker_entry`，只換旁邊的模組時是 `changed_worker_program`。
拒絕時 Worker 會先停止，觀測連接埠也會關閉。

倉庫內的 ARI 模擬器 `AriLoopbackProtocolCore` 沒有 Asterisk 版本，識別碼也不同，因此會在
`unsupported_pbx` 停止。`worker-profile.ts` 事前無法確認 OpenAI 的 `region` 與 Gemini 的
`protocol`，所以只有這兩項延到接通後，用 GAP3 的 session 紀錄核對。

## 如何判定

Worker 端以 GAP3 的 `subscribeNativeProviderObservation` 訂閱原生事件。GAP3 只說「結果已送出」，
沒有輸出內容的摘要。觀測檔因此包住 `createNativeProviderProjection` 這個觀測函式，
在同一個 `tool_result_sent` 事件補上實際送出文字的 SHA-256，並記下供應商或單次回應
是否強制使用工具。它在 socket 送出之後才執行，不能改變送出的內容。

| 核對               | 來源                                                                                                                                                                                                                        |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 模型選擇工具       | 供應商傳入的 `arguments_complete`。session 與每次 `response.create` 的 `tool_choice` 都不可強制，prompt 必須是正式文字加當時時間                                                                                            |
| 呼叫對應 API 要求  | `call_id` 摘要等於 API 觀測的 `providerCallId`。OpenAI 另比對回應輪次。工具名稱不變，契約標為唯讀                                                                                                                           |
| 原生連線           | 以連線摘要識別。API 要求的 `providerConnectionGeneration` 必須是 1，因為這通電話只能有一條連線。Gemini 的 `providerCallId` 前綴也必須是 1                                                                                   |
| DB session         | 由 PBX channel 從資料庫讀出，再與 API 要求的路徑及 context 比對。它和原生連線是兩個識別，各自核對                                                                                                                           |
| 執行與結果         | `context.executionRef` 必須由這次呼叫產生，`data.tool` 等於要求的工具，`data.correlation_ref` 等於 `context.executionRef`，`outcome` 是 `ok`。雜湊相同只代表 Worker 原樣轉送，不代表結果正確                                |
| 輸出送回同一連線   | 該連線的 `output_sha256` 等於 API 回應 `data` 的摘要，順序在呼叫之後。OpenAI 還要有接續的回應                                                                                                                               |
| 雙向 RTP           | 封包檔中，工具呼叫前有至少 0.5 秒可聽見的來電語音，結果送回後有至少 0.5 秒可聽見的回答。無遺失、正常掛斷、掛斷後無 RTP                                                                                                      |
| 零副作用           | 撥號前與掛斷後，訂單、派遣、指派、任務、派遣工作、收據與已用確認都是 0                                                                                                                                                      |
| 沒有待確認         | 掛斷前後各讀一次 session：`confirmation_state` 是 `absent`、`active_confirmation_id` 是空值、沒有訂單或轉接，而且 `findActiveSessionConfirmation()` 找不到任何用途的未結確認。`readSlot()` 只連到新訂單的確認，不能單獨使用 |
| 收據只寫最後狀態   | 副作用計數是最後一次讀取。讀完才一次判定全部紀錄，讀取期間多出的連線、事件或中斷都會讓判定失敗                                                                                                                              |
| 單一連線與單一執行 | 只接受一條供應商連線且事件序號連續。另一個 Worker、錯誤金鑰、漏掉的紀錄或觀測中斷都會留下永久失敗                                                                                                                           |

成功時寫出 `native-readonly.json`，只有雜湊與計數。`selection` 是 `model`，`caseResult` 是
`null`，`livePasses` 是 0。`sessions.used` 是這個 Worker 至今用掉的全部連線數，不只這一通。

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
- 程式雜湊只涵蓋 `dist`，不含 `node_modules`。套件由映像摘要固定，`worker` stage 讀回的
  `workerImageDigest` 會核對它。若接線把其他檔案掛到容器的 `node_modules`，本模組看不出來。
- GAP3 只在 socket 開啟後回報 `provider_connected`，仍在連線中的 socket 看不到。這裡能確認的是所有
  回報過的連線都已結束。一個 Worker 在這個 stage 中只接這一通電話，撥號前沒有其他來源會開新連線。
- `readWorkerProgram` 與 PBX、平台共用 10 秒（`environmentTimeoutMs`）。開發 VM 高負載時讀一次映像約
  0.5 至 2.8 秒。
- `VOICE_NATIVE_REALTIME_API_KEY` 等憑證由接線傳入，本模組不取得也不輸出。

## 驗收證據

基底是 `origin/dev` 的 `2dff6029656906f347b1b182418409f889e2d6b8`。最終 SHA、完整命令輸出與
SHA-256 記在開發機的 `.local/voice-e2e-compose-001-dev-33/`，第二輪在 `round2/`，本輪在 `round3/`。環境是開發 VM、
Node 22.23.2。測試中的外部替身有供應商 socket、業務 API、SIP 來電端、tcpdump、資料庫、平台區域與
PBX 版本回應。判定、核准預檢、Worker 程式碼與確認紀錄的 repository 都沒有替身。設定核對另有一組
測試使用正式的 `checkWorkerProfileConsistency`，啟動正式 `main()` 的測試則代入固定結果。

| 驗收項                   | 原始碼依據與修改位置                                                                                            | 測試                                                                     | 未驗項與限制                    |
| ------------------------ | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------- |
| 1. 原生 Worker stage     | `isolated-wiring.mjs` 寫死 hosted transport `false` 並以 `--eval` 注入替身。新增 `native-worker-stage.mjs`      | `native-worker-stage.test.mjs`，另以轉譯後的正式 `main()` 啟動並正常結束 | 未建正式 Worker 映像            |
| 2. 原生事件與 API 的對應 | `provider-stage.mjs` 會改工具名稱，GAP3 沒有輸出摘要。新增 `native-readonly.mjs`                                | `native-readonly.test.mjs`，OpenAI 與 Gemini 正式 session 各一次         | 真模型、真 RTP 未執行           |
| 3. 離線拒絕路徑          | 同上兩個檔案，`run-harness.mjs` 未改                                                                            | 兩個測試檔。逐項移除檢查時，每次都有測試失敗                             | 無                              |
| 4. 正式入口仍拒絕 live   | `../run.mjs`，未改。以核准的 live scope 執行時，結束碼 2、`live_not_authorized`、`livePasses` 0、沒有啟動 stage | `native-worker-stage.test.mjs` 最後一項                                  | 完整 CI、獨立審查與合併在交付後 |

審查 `526fd533051e9f3a32ef9a6db8513c6e213b0b0a` 時退回六項。下列測試先在該版執行，都因「該拒絕而沒有拒絕」
失敗，修正後通過。

| 退回項            | 修改位置                                                                                                     | 舊版結果                                                            | 修正後                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1. 過期仍可撥號   | `native-worker-stage.mjs` 的 `authorizationProblem`、`startWorker`；`native-readonly.mjs` 的 `checkApproval` | `validUntil` 當下仍撥號。預檢後延長 `request`，過期的 Worker 仍啟動 | 前 1 毫秒可撥號，`validUntil` 起不可啟動也不可撥號，延長無效                           |
| 2. 同名包裝入口   | `readProgram`、`workerIdentityProblem`、`checkProgram`、`createWorkerProgramReader`                          | 注入替身的 `dist/server.js` 被接受                                  | 包裝入口與被換掉的模組都拒絕，子程序結束且連接埠關閉。另以真 Docker 映像與掛載覆蓋驗證 |
| 3. 連線代次       | `judgeTools`、`callOf`                                                                                       | 代次 2、前綴 `2:` 都通過並寫出收據                                  | `foreign_native_generation`，沒有收據                                                  |
| 4. 工具與執行錯配 | `judgeTools`                                                                                                 | `tool` 或 `correlation_ref` 不符仍通過                              | `foreign_tool_result`、`foreign_execution`。正例的 API 替身依要求回覆                  |
| 5. 連線用量       | `connectionsSpent`、`checkApproval`、收據的 `sessions.used`                                                  | 用掉 2 條仍通過，收據寫 1                                           | 撥號前以 `no_approved_session` 停止，收據記全部用量                                    |
| 6. 待確認         | `readSession`                                                                                                | 非新訂單的確認未被發現                                              | 八種用途都拒絕。另以正式 migration 建立的 PostgreSQL、正式服務與查詢驗證               |

審查 `155227790a34bbf62e434d9d3f62b5e0fb1a62f6` 時退回四項，上一輪的六項已通過回歸。本輪新增或擴充的
23 項測試先在該版執行，22 項失敗，另 1 項是原本就會拒絕的對照。修正後全數通過。審查者的 P1 至 P4
診斷也用原命令重跑。

| 退回項                | 修改位置                                                                                                      | 舊版結果                                                         | 修正後                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| A. profile            | `isNativeProfile`，由 `native-worker-stage.mjs` 的 `checkApproval` 與 `createNativeProviderStageFactory` 使用 | 要求或核准是離線 profile，或兩邊都是，仍以 hosted transport 啟動 | 建立 factory 時以 `invalid_profile` 停止，沒有任何動作。兩邊都是 `D2_sip_audio_live_provider` 時照常啟動 |
| B. 撥號後到期         | `openNativeReadonlyCall` 的 `check`、`startWatch`、`checkStep`                                                | 到期後仍播放問句。掛斷前讀資料庫時到期，仍通過並寫出收據         | 到期後不播放。讀取期間到期會立刻掛斷，讀取沒有回應也一樣，都沒有收據。掛斷後才到期仍通過                 |
| C. 連線重疊           | `countConnections`、`checkApproval`                                                                           | 核准 2 條時，前一條未關閉仍撥號並通過                            | 撥號前以 `overlapping_connection` 停止，通話中出現第二條也立刻結束。已關閉的前一條照常通過，收據記 2 條  |
| D. 最後讀取時失去觀測 | `diagnose` 的最後一段                                                                                         | 已記錄 `worker_lost` 仍寫出收據                                  | 先讀完副作用計數，再核對並一次判定。中斷、多出的連線或事件、取消都沒有收據。另以真的觀測 socket 驗證     |

```bash
pnpm --filter '@drts/api^...' run build
node --test --expose-gc tests/e2e/voice-audio/compose/native-readonly.test.mjs
node --test --expose-gc tests/e2e/voice-audio/compose/native-worker-stage.test.mjs
```

語音離線必跑清單會自動收進這兩個測試檔。
