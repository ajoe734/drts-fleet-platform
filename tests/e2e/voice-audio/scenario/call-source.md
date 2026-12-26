# 通話觀測轉接

`VOICE-E2E-SCENARIO-001` 把選定的 [PJSUA2 2.17](../sip-ua-spike/README.md)、固定版 Asterisk、正式 Voice API 與 Worker 的 provider 觀測，接到既有 [`executeCase`](./execution.md) 的 `source`、`clock`、`send`。時間線與事後檢核仍用 [`timeline.mjs`](./timeline.mjs) 和 [`verification.mjs`](./verification.mjs)，沒有第二套執行器。

## 接線方式

```js
const clock = createRunClock();
const ua = createUaCaller({
  directory,
  playbackAssets,
  assetRoot,
  clock,
  onFrame: (frame) => line.observeUa(frame),
});
const line = createCallSource({
  caseId,
  playbackIndex,
  callId,
  hashId,
  clock,
  ua,
  selectTurn,
  readReceipt,
  handoff: { queueId, ringTimeoutMs },
});
const { execution, verification } = await executeAndVerifyCase(
  {
    caseId,
    playbackIndex,
    callIdHash: line.callIdHash,
    source: line.source,
    send: line.send,
    clock,
    timeoutMs,
    signal,
  },
  verificationOptions,
);
await ua.spoken(); // 最後一段播完後，依案例繼續觀測或呼叫 ua.hangup()
```

**案例走完的判定**：`execution.reason === "steps_complete"` 與 `verification.passed === true` 必須同時成立，COMPOSE 不得只看後者。`verification.passed` 只表示被要求的檢查成立，沒走到的步驟列在 `execution.reason` 與 `execution.gaps`。例如 VA-H08 的 ACK 有效、兩個預期工具都已觀測到時，`passed` 為 true，但 `reason` 仍是 `unsupported_event_ref`，這通沒有走完。兩者都成立也只是離線契約證據（`D1_offline_contract`），不是 hosted 通過，也不是真人服務。

COMPOSE 負責把下列輸入接上。每個入口只能產生自己看得到的事件，沒有入口接受文字、工具結果或成功宣告。

| 入口                         | 來源                                                                               | 產生的事件                                                                                                |
| ---------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `observeUa(frame)`           | [`ua_caller.py`](./ua_caller.py)，由 [`createUaCaller`](./ua-caller.mjs) 啟動      | `sip_invite`、`sip_answer`、`rtp_first_frame`、`sip_bye`，以及聽到的 assistant 語音起迄與播放中的累積音訊 |
| `observeAri(message)`        | ARI WebSocket 的原始訊息                                                           | `bridge_join`、`handoff_connected`                                                                        |
| `observeFetch(fetchImpl)`    | 包住 `createApiObserverCore` 的 `fetchImpl`，原樣轉送 Worker 的 Voice API 往返     | `tool_call_*`、`proposal_presented`、`confirmation_decided`、`receipt_committed`、其餘 `handoff_*`        |
| `observeProvider(event)`     | Worker 的 `subscribeNativeProviderObservation`                                     | 與受理結果合併為 `session_ready`                                                                          |
| `selectTurn({phase, audio})` | 依聽到的音訊判讀，回 `{ turnId, reason }`，無法判斷時回 `null`。`audio` 一定有內容 | 決定可釋放的輪次，判讀理由與音訊 SHA-256 留在 `diagnostics().turnChoices`                                 |
| `readReceipt(request)`       | 獨立 DB 讀回，回 `{ operationRef, receiptId }`                                     | `receipt_committed` 的唯一依據                                                                            |

- **同一通話**：SIP Call-ID 在撥號前產生，依序對應 ARI 通道的 `protocol_id`、受理請求的 `providerCallId` 與 session。別通的通道、session、交接都不會推進本案。provider 觀測不帶通話識別，因此一個 Worker 行程一次只跑一通。
- **時間**：UA 與 Node 共用 `CLOCK_MONOTONIC`。來源各自到達，前一階段未到時先保留，`atMs` 取條件齊備的時間，`sourceAtMs` 保留原始時間。沒有固定 sleep，所有等待都有期限。
- **線路格式**：`apps/api` 的全域 `SnakeCaseInterceptor` 把所有回應鍵名轉成 snake_case，Worker 收到後才轉回 camelCase。`observeFetch` 位於兩者之間，因此回應以 snake_case 讀取，Worker 送出的請求以 camelCase 讀取，交還 Worker 的回應不變。測試與實撥的替身都經 [`formal-wire.mjs`](./formal-wire.mjs) 載入同一支正式序列化函式。
- **工具來源**：provider 觀測雜湊的是原始呼叫 ID。Gemini 送到 API 的 ID 多了 `<連線 generation>:` 前綴，去除後與工具名稱都相符，才記為 `origin: provider_wire`。對不上的列在 `diagnostics().unmatchedTools`，包括 Worker 自行發起的查詢，以及 Gemini 獨立連線的確認判讀。
- **回讀**：`present_confirmation` 回應後聽到的語音，加上 `readback-completed` 回覆 `armed: true`，才成立 `proposal_presented`。其他語音須經 `selectTurn`。
- **插話**：C04 從 UA 實際聽到回讀的時刻起算 1150 ms。鬧鐘晚到超過 20 ms 就不送，記在 `lateBargeIns`。R05 沒有固定時點，須在播放中認出內容。UA 每 500 ms 以 `speech_heard` 交出這段語音到目前為止的錄音，`selectTurn` 以 `phase: "playing"` 判讀，認出後才插話。播完才認出、判讀晚到或始終認不出都不播。86 案中只有 R05 使用此方式，其他案例不要求也不採用播放中的錄音。
- **交接**：attempt 為 `handoffId` 加撥接次數。預約後須觀測到接管或完成換發的新租約，ACK 的租約、席位、attempt 都相符才算接通。回應沒有佇列與響鈴期限，須由固定設定傳入，缺少就不產生 `handoff_requested`。`handoff_requested` 帶有來電通道，事後檢核才能分辨席位通道與來電通道。來電通道撥號後才知道，呼叫端無法事先填入檢核選項。
- **診斷**：`recording()` 含停止後的事件，供完整錄製檢核。`diagnostics()` 列出缺少的觀測、卡住的階段、實際播放起迄、撥接失敗與對不上來源的工具。Worker 不送 `x-request-id`，因此真實通話的 `requestIdHash` 會留空。

## VA-H08 停止點

第 2 步可由正式往返核對。第 3 步 `evt_h08_two_way` 維持 `unsupported_event_ref`，因為這一步要求真人客服互聽確認，並在客服畫面看到權威收據。乘客腿兩個方向都有 RTP，或收到有效 `pbx-media-ack`，都不能代表兩人互相聽見。因此交接判讀可以通過，案例仍沒有走完。

隔離實撥已補上乘客與**模擬席位**互聽的證據（見「[轉接後的互聽](#轉接後的互聽)」），這不會解除停止點。要解除仍須補上：

1. 真人席位的雙向互聽確認。模擬端不計真人服務。
2. 客服畫面上的權威收據與交接摘要。
3. 真實 Voice API 下的同一流程。隔離實撥的 API 是替身。
4. `mediaAck` 的受控證據參照。隔離實撥只寫本機證據目錄，不寫受控儲存，因此 `connection` 缺這一欄。

## 驗收對照

| 驗收項或缺陷                 | 依據與修改位置                                                                                                           | 舊版重現 → 本版結果                                                                                                                                                                                                                                                           |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 乘客端從未掛斷               | R09 第 2 步。`execution.mjs` 的 `instructions`、`advance`、`dispatch`                                                    | 基準 `382ffd3b5` 停在第 1 步、沒有指令。本版送一次 `hangup`，觀測到 BYE 後停在第 3 步 `evt_r09_converge`。只送指令而無 BYE 會逾時。                                                                                                                                           |
| VA-H08 雙向音訊              | 上節。`call-source.test.mjs` 中名稱含 two-way 的兩項                                                                     | 兩版都停在 `evt_h08_two_way`。新增反例：乘客腿雙向 RTP、有效 ACK、自稱雙向的訊框都不能走完第 3 步。                                                                                                                                                                           |
| 正式回應格式（F1）           | `call-source.mjs` 的 `observeFetch` 一節、`formal-wire.mjs`                                                              | `ae6d1f9a9` 以 camelCase 讀回應，正式格式下停在 `session_ready`、播出 0 段。本版走完 B01、C03、C04、R09 與 H08 可觀測的步驟。測試綁定 `AppModule` 註冊的序列化，未經序列化的回應不能開始通話。                                                                                |
| VA-R05 播放中插話（F2）      | `ua_caller.py` 的 `SpeechDetector`、`speechHeard`、`judge`                                                               | `ae6d1f9a9` 在播放中固定給 `audio: null`，看音訊的判讀器永遠不放行。本版在認出進度播報後插話，再等 DB 收據。反例：認不出、播完才認出、判讀晚到、沒有播放中錄音、認成別案，都不播。                                                                                            |
| Gemini 工具來源（F3）        | `wireCallOf`、`unmatchedTools`                                                                                           | `ae6d1f9a9` 的 Gemini 工具一律沒有 `origin`，診斷也未列出。本版去除前綴後相符。反例：generation 不符、缺前綴、工具名稱不符、OpenAI 帶冒號的 ID、Worker 自行發起的呼叫，都不記來源並列入診斷。                                                                                 |
| 交接請求缺來電通道（F4）     | `call-source.mjs` 的 `handoffReserved`                                                                                   | `9cb10b346` 沒帶已知的來電通道，ACK 完全有效時交接判讀仍是 `non_isolated_agent_channel`。本版通過且理由為空，真席位 UA 接聽時也不再出現此理由。反例：席位通道等於來電通道時，理由恰為 `non_isolated_agent_channel`。                                                          |
| 沒走完卻判為通過（F5）       | 「案例走完的判定」一節                                                                                                   | `9cb10b346` 只因 F4 才沒有通過。本版寫明兩個條件須同時成立，並以測試鎖住：`verification.passed` 為 true 時，`reason` 與 `gaps` 仍停在 `evt_h08_two_way`，不算走完。                                                                                                           |
| 真實事件推進                 | `call-source.mjs`                                                                                                        | 基準沒有接線。VA-B01 由原始格式的四路輸入走完，完整錄製通過事後檢核，移除收據即失敗。                                                                                                                                                                                         |
| 缺事件、逾時、掛斷、無人接聽 | 同上                                                                                                                     | 依序為 `missing_event`、`event_timeout`、`call_ended`、`no_answer`，並列出最後觀測與卡住的階段。                                                                                                                                                                              |
| 撤回、租約到期、錯通話 ACK   | `handoffProgress`、reducer                                                                                               | 撤回後不接通。到期、未換發租約、他人席位、他案或他次 attempt 的 ACK 均不成立。撤回、無人接聽、到期各自直接斷言交接判讀的結果與理由，不只看整體。                                                                                                                              |
| 更正與舊提案                 | `readbackCompleted`、`bindReadback`                                                                                      | C03 只回覆新版提案，重送的舊完成通知無效。回讀前已結束的語音不會被當成回讀。                                                                                                                                                                                                  |
| 不注入文字、工具或成功       | `observeFetch`、`receiptCommitted`、`detectForbiddenInjections`                                                          | 回應自稱成功但無 DB 收據時不記收據。指令只含音檔識別，掛斷帶媒體或文字即違規。觀測失敗不改動 Worker 收到的回應。                                                                                                                                                              |
| UA 與 PBX 實撥               | [`run-isolated.sh`](./run-isolated.sh)、[`isolated-call.mjs`](./isolated-call.mjs)                                       | 首次實撥發現最後一段未播完就掛斷，以及函式庫輸出混入觀測。`spoken()` 與獨立輸出已修正。                                                                                                                                                                                       |
| 轉接後雙向互聽               | [`seat-audio.mjs`](./seat-audio.mjs)、[`seat_ua.py`](./seat_ua.py)、[`isolated-seat.mjs`](./isolated-seat.mjs) 的 `talk` | 只看 ACK 時，單向、沒有聲音、只聽到自己都會判為互聽，5 項測試全部失敗。本版逐一拒絕並列出理由。離線流程讓音訊實際經過正式 `PbxGateway`。隔離實撥時，刻意改壞的 Worker（放行晚到的 AI 語音、單向、回音、重複回報掛斷、席位掛斷時一併掛掉乘客）都取得 ACK，也都以對應理由失敗。 |
| 席位 UA 實撥                 | [`isolated-seat.mjs`](./isolated-seat.mjs)、[`seat_ua.py`](./seat_ua.py)、[`formal-worker.mjs`](./formal-worker.mjs)     | 單次 originate：接聽、無人接聽、響鈴中撤回都如預期。正式流程原本**受阻**：PBX 接受 `/dial`，但沒有任何 SIP 封包送往席位。[下表](#缺陷與修正)的修正合併後，席位收到 INVITE 並接聽，正式 Worker 送出 `pbx-media-ack`。                                                          |

## 執行檢查

```sh
timeout 300s node --unhandled-rejections=strict --test tests/e2e/voice-audio/scenario/*.test.mjs
tests/e2e/voice-audio/scenario/run-isolated.sh NEW_PRIVATE_EVIDENCE_DIRECTORY PBX_PACKAGE
```

離線測試以可推進的時鐘及原始格式訊框執行正式模組。`ua-caller.test.mjs` 與 `seat-audio.test.mjs` 實際執行 `ua_caller.py` 與 `seat_ua.py`，只替代 PJSUA2 函式庫。

`run-isolated.sh` 在只有 loopback 的容器內，用真 PJSUA2 與固定版 PBX 依序撥十四通。2026-12-26 在本 VM 全程實測 5 分 19 秒，2026-12-25 負載平均 20 至 35 時為 5 分 55 秒。原有九通約 2 分半，其餘是新增的五通，因為正式響鈴為 20 秒，其中兩通要等它走完。時限因此由 270 秒調為 540 秒（PBX 530 秒、通話腳本 480 秒）。十四通放在同一次執行，任何一通失敗或沒有撥出，整次就失敗，不分組。解包前先以 [`verify_pbx.py`](../asterisk/isolated/verify_pbx.py) 核對套件，結果寫入證據目錄的 `pbx-package.json`。它的固定值跟著現行模組清單更新，其他版本的套件一律拒絕，本目錄不另存雜湊。前四通是兩輪對話、C04 的 1150 ms 插話、R05 在進度播報中插話、對端掛斷。另以封包獨立核對兩種插話的位置並確認通道清空。R05 沒有編造收據，因此預期停在第 3 步 `event_timeout`。assistant 是測試音，Voice API 與 provider 回應是替身，因此只證明 SIP、bridge、RTP、播音與掛斷的接線，不計任何案例通過。候選 SHA、結果與證據雜湊記在本卡 handoff。

後十通是 VA-H08，由 PBX 呼叫另一支隔離的 PJSUA2 席位 UA，三種撥法分開列結果：

- **單次 originate**（`seat-answers`、`seat-does-not-answer`、`handoff-withdrawn`）：只證明席位 UA 與觀測層。正式 `PbxGateway` 不這樣撥，不能當作交接已接通。
- **正式流程**（`formal-handoff` 由乘客先掛斷，`formal-handoff-seat-hangs-up` 由席位先掛斷）：由正式 `PbxGateway` 受理來電、建橋、收送音訊並開啟中繼，`attachPbxHandoffWorker` 預約、撥接、接管、完成並送出 `pbx-media-ack`。兩者直接從候選的 Worker 原始碼載入，腳本不呼叫 `PbxAgentLegs`，也沒有自己的 ARI 用戶端。`summary.json` 的 `formal_handoff` 列出第一通走到哪一步、第一個缺少的步驟、ARI 事件連線數，以及正式程式建立的通道與橋接如何結束：`deleted_by_worker` 由 Worker 刪除，`already_gone` 在 Worker 刪除時已不存在（PBX 回 404），`left_behind` 兩者皆非。中繼通道會隨 Worker 先關閉的媒體連線結束，因此列在 `already_gone`。

- **正式流程的失敗路徑**（五通，名稱見「[正式轉接的失敗路徑](#正式轉接的失敗路徑)」）：接線與上一項相同，轉接則必須失敗，或到第二次才接通。

正式流程只有一條 ARI 事件連線，就是 `PbxGateway` 自己的。腳本包住它的連線工廠，把原始訊息交給 `observeAri`，因此同名應用不會另開連線，也不會出現 `ari_stream_replaced`。Voice API 仍是替身，涵蓋 `processHandoff` 實際呼叫的讀取、預約、接管、完成與權限核發，並跟著租約世代拒絕不符的請求。`pbx-media-ack` 的替身只回覆正式 Worker 送來的請求，腳本與替身都沒有送出它的路徑。因此 ACK 只能由正式 Worker 經 `VoiceApiClient` 送出，沒有送出時交接判讀不通過。席位 UA 不計真人服務。有效 ACK 也不是雙向互聽，VA-H08 仍停在 `evt_h08_two_way`。

離開碼 0 表示十四通都如預期：兩通正式流程都取得 ACK 且雙向互聽，五通失敗路徑都符合下節的判定。3 表示其他通話如預期，但 `formal-handoff` 或 `formal-handoff-seat-hangs-up` 沒有接通。其他值表示有通話失敗，包括正式流程出現第二條 ARI 事件連線、沒有替身的請求、`left_behind` 不為空、取得 ACK 後沒有互聽、掛斷處理不符、失敗路徑不符判定，或 PBX 留下通道或橋接。與 `cases-86.json` 不符的項目印成 `DIFFERS`，不影響離開碼，也不會被當成通過。

### 轉接後的互聽

正式 Worker 送出 `pbx-media-ack`、案例停在 `evt_h08_two_way` 之後，腳本依序做三件事。同一時間只有一個聲源，任何一端聽到的聲音都只有一個可能來源：

1. **晚到的 AI 語音**：經正式 `PbxGateway.sendAudio` 送 1850 Hz、900 ms，走的是乘客先前聽到 450 Hz 提示音的同一條路。之後 1.7 秒沒有人說話，兩端的線路都必須安靜。
2. **乘客說話**：播 `utt_c04_01`。VA-H08 沒有用到這段音檔，因此不會與案例指令混淆。
3. **席位說話**：播 1100 Hz、1500 ms。

席位 UA 錄下從接通音訊到通話結束的全部聲音（`seat-heard.wav`），乘客 UA 照舊逐段錄音（`heard-N.wav`）。這段期間乘客 UA 的播放與聽到的語音記在 `seat.talk`，不進入案例的觀測，因此原本「播放等於指令清單」的比對沒有放寬。

[`seat-audio.mjs`](./seat-audio.mjs) 只依錄音與封包判定，`summary.json` 的 `two_way_audio` 是摘要，每通的 `two_way` 是全文：

| 判定               | 依據                                                                                                                                                                                             | 不成立時的理由                                                                        |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| 席位聽到乘客       | 席位錄音須含指定音檔 80% 以上的有聲片段（逐 100 ms 比對波形，相似度 0.9 以上，位移一致）                                                                                                         | `seat_did_not_hear_caller`                                                            |
| 乘客聽到席位       | 乘客錄音須含指定頻率的音 80% 以上的時長                                                                                                                                                          | `caller_did_not_hear_seat`                                                            |
| 只聽到自己         | 任一端錄到自己播的聲音                                                                                                                                                                           | `seat_heard_itself`、`caller_heard_itself`                                            |
| 封包數             | tcpdump 擷取。`callerToAgentPackets` 只計 PBX 送往席位埠 16004、且帶有乘客音檔的封包。`agentToCallerPackets` 只計送往乘客埠 16000、且帶有席位音的封包。靜音封包與 ACK 前的封包都不計             | `no_caller_to_agent_packets`、`no_agent_to_caller_packets`                            |
| 沒有晚到的 AI 語音 | 兩端錄音與線上封包都沒有該頻率，且送出後的安靜區間沒有任何聲音                                                                                                                                   | `caller_heard_late_ai`、`seat_heard_late_ai`、`sound_in_quiet_window`                 |
| 同一次 attempt     | 正式 Worker 送出的完成請求、`handoff_requested`、`handoff_connected`、`handoff_media_ack` 的識別一致。ARI 事件顯示席位與中繼同在一個橋接，乘客與自己的媒體在另一個。欄位依 `evidence/format.mjs` | `another_attempt`、`another_channel`、`another_bridge`，或 `connection.<欄位>:<代碼>` |
| 乘客先掛斷         | 封包中 PBX 向席位送出 BYE 並得到 200，Worker 只回報一次 `caller`                                                                                                                                 | `seat_got_no_bye`、`hangup_not_reported_once`                                         |
| 席位先掛斷         | 之後至少 4 秒乘客沒有收到 BYE，乘客自己的 BYE 仍得到 200，Worker 只回報一次 `agent`                                                                                                              | `caller_did_not_stay`、`caller_left_early`、`hangup_not_reported_once`                |
| 沒有殘留           | 每通結束後、Worker 停止前，PBX 的通道與橋接都是 0                                                                                                                                                | `pbx_resources_remain`                                                                |

- **席位先掛斷不代表已轉給下一位客服**。替身 API 收到 `pbx-drop` 後照正式 API 把交接退回排隊，但這通沒有下一位客服認領，因此只核對乘客仍在線、回報次數與資源清理。
- 每通的交接識別各自隨機產生，別通的 ACK 或完成請求不會相符。
- 兩通的乘客錄音雜湊可能相同，因為播放的是同一段固定波形，路徑沒有改動任何取樣。

### 正式轉接的失敗路徑

五通都由正式 `PbxGateway` 與 `attachPbxHandoffWorker` 預約、撥號與收尾，腳本只決定席位何時接聽、何時斷線或撤回，不呼叫任何清理。

| 通話                             | 席位與故障                                                                                              | 結果                                                                                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `formal-no-answer`               | 響鈴，沒有人接                                                                                          | 響 20 秒後席位收到 CANCEL。`no_answer` 回報一次，沒有接管。席位沒有收到任何封包，乘客之後聽到 AI 測試音，AI 也聽到乘客                                                    |
| `formal-second-attempt`          | 第一次沒有人接，替身客服再次認領，第二次響 2 秒後接聽。響鈴期間重送第一次 attempt 的事件與請求          | ACK 屬於第二次 attempt，之後照「轉接後的互聽」雙向互聽。晚到的兩個請求都得到 409，席位接聽前沒有接管                                                                      |
| `formal-relay-lost`              | 響 1 秒後接聽並立刻說話，AI 也正在說話。中繼的媒體連線在完成橋接之後、啟用之前斷線，AI 隨即再送一段語音 | 沒有 `pbx-media-ack`，席位在數十毫秒內收到 BYE，中繼與橋接都清除。接管後線路上沒有 AI 語音，兩端都沒有聽到對方。席位清除後對外狀態為 `recovering`，乘客與 AI 再次互相聽到 |
| `formal-withdrawn`               | 響 2 秒後乘客撤回，沒有人接                                                                             | 席位約 1 秒後停響，沒有接管。乘客在響鈴期間與之後都與 AI 相通                                                                                                             |
| `formal-withdrawn-then-answered` | 響 2.5 秒後乘客撤回，有人同時接聽並立刻說話                                                             | 接管得到 409，席位在接聽後數十毫秒內收到 BYE，兩端都沒有聽到對方                                                                                                          |

**媒體啟用失敗的注入點**：測試包住中繼的 WebSocket，收到 `pbx-owner/verify` 時關閉它，等它真的結束，再照常回覆 200。另一種作法是拒絕 `pbx-owner/verify`，離線測試已有。選斷線是因為 VA-H07 要的是「橋接證明已完成，媒體卻沒有啟用」：實際故障是媒體連線中斷，API 並不知情，權限檢查仍會通過，只有正式 Worker 自己看得到媒體不在了。晚到的 AI 語音在同一時刻送出，這時席位還沒清除，AI 必須仍被隔離。

**撤回後才接聽的時間點**：正式 Worker 從預約起每秒讀一次通話狀態，發現撤回就取消撥號。要測「有人接起已撤回的電話」，接聽必須落在撤回與下一次讀取之間。腳本因此在兩次讀取中間撤回，並讓席位立刻接聽。

**替身 Voice API** 保留一份交接與通話狀態，依 `voice-handoff.service.ts` 與 `voice-handoff-queue.service.ts` 的規則移動：重複回報相同失敗照收但不再改變狀態，再次認領後給第二次 attempt，並拒絕第一次的識別、舊租約與舊證明。對外狀態由正式 API 的 `deriveHandoffStatus` 與 `resolvePublicHandoffStatus` 算出，兩者直接從原始碼載入。撤回照正式 API 的 `cancelHandoff` 判定：接管前都接受，包括席位正在響鈴（[契約](../../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md) §8.2、§8.3）。接管後媒體沒有確認就失敗時，替身照 `returnToWaitingAi` 以新租約把乘客交還 AI。替身沒有資料庫鎖，因此這兩通證明的是撤回成立後 Worker 與 PBX 的行為。撤回與接管同時發生時只有一方成功，由正式 API 的 `tests/unit/voice-pbx-handoff-recovery/handoff-cancel-race.test.ts` 測試。

`seat-audio.mjs` 的 `judgeFailedHandoff` 依封包、錄音、ARI 查詢與 Worker 送出的請求判定，`summary.json` 的 `failed_handoffs` 是摘要：

| 判定           | 不成立時的理由                                                                                                                                                                               |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 席位腿         | `wrong_number_of_seat_legs`、`more_than_one_seat_leg`、`seat_leg_remains`、`seat_not_withdrawn_while_ringing`、`seat_got_no_bye`、`seat_rang_on_after_withdrawal`（撤回後超過 5 秒仍未結束） |
| 乘客與資源     | `caller_did_not_stay`、`relay_or_bridge_remains`、`pbx_resources_remain`                                                                                                                     |
| 沒有假接通     | `media_ack_after_failure`、`published_as_connected`、`connecting_before_takeover`（席位只是在響鈴就公布接通中）、`takeover_without_answer`、`takeover_after_withdrawal`                      |
| 失敗回報       | `failure_not_reported`、`failure_not_reported_once`、`failure_accepted_after_withdrawal`                                                                                                     |
| 故障確實發生   | `bridge_was_not_prepared`、`fault_not_injected`、`not_withdrawn_while_ringing`、`not_published_as_cancelled`、`seat_did_not_speak`、`ai_was_not_speaking`                                    |
| 誰聽到誰       | `seat_got_audio`、`seat_heard_somebody`、`caller_heard_seat`、`caller_did_not_hear_ai`、`no_ai_packets`、`ai_did_not_hear_caller`                                                            |
| AI 沒有晚到    | `ai_audio_after_takeover`（容許接管前已送出的 300 ms）、`late_ai_not_sent`、`caller_heard_late_ai`、`sound_in_quiet_window`                                                                  |
| 第一次 attempt | `late_report_not_sent`、`late_report_counted`                                                                                                                                                |

- 每一項理由在 `seat-audio.test.mjs` 都有只壞那一處的反例。`formal-handoff.test.mjs` 讓改壞的正式類別跑完整通話：重複回報失敗、保留舊席位腿、失敗後仍送 ACK，各以對應理由失敗。同樣三種改壞的 Worker 也在隔離 PBX 實撥過。
- 這裡沒有接回撥詢問（`VOICE_PBX_CALLBACK_NOTICE_DIR`），無人接聽後 Worker 直接回到等待。
- **每次失敗之後，乘客都要與 AI 相通**，再次轉接則在第一次無人接聽後核對。媒體啟用失敗後，乘客若仍聽不到 AI，判定為 `caller_did_not_hear_ai`，不只是列為差異。AI 在這裡是測試音，因此證明的是線路恢復，不是 AI 說了什麼。
- 席位是模擬端，Voice API 與供應商是替身，真人客服數為 0。五通都不登錄原卡驗收鍵，也不宣稱任何 VA-H 案例通過。

**與 `cases-86.json` 的對照**：每通的 `failed_handoff.expectations` 引用原文並列出實際結果。`met` 為 `null` 表示這裡沒有涵蓋：VA-H05 `tool_and_session` 的佇列鎖與舊單處理、VA-H07 與 VA-H08 的資料庫紀錄，以及 VA-H07 的「受控等待／恢復說明」。最後這項產品沒有固定語音，恢復後由 AI 自己說，而這裡的 AI 是測試音，因此仍待真實供應商驗收。其餘項目在 2026-12-26 實撥都相符。

2026-12-25 首次實撥時有四個產品缺陷，預期沒有改動，由 [#4732](https://github.com/ajoe734/drts-fleet-platform/pull/4732)（`DEV-FIX-A4315D7BD26D3C9D`，合併 SHA `fd7f32f0be6f50f435d2a883158dfcef48031cc4`）修正。含該修正才會通過，這也是本節判定的前提：

| 案例與欄位                     | 修正前的實撥                                                                                                         | 修正後                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| VA-H01、VA-H04（無人接聽）     | 18 次撥號有 3 次沒有回報 `no_answer`，交接停在 `connecting`。Worker 刪除席位通道後只查一次，PBX 還沒銷毀它時查到 200 | 連撥 8 次都回報一次。每次查詢的狀態與時間記在 `failed_handoff.conduct.seatRequests` |
| VA-H01 `domain_and_db_receipt` | 席位只是在響鈴，對外狀態已是 `connecting`                                                                            | `ringing`，接管後才是 `connecting`                                                  |
| VA-H05、VA-H06                 | 響鈴中撤回被正式 API 以 `TOO_LATE_CONNECTING` 拒絕。替身照契約接受後，席位仍續響 18 秒                               | 接管前都可撤回，席位約 1 秒內停響                                                   |
| VA-H07 `dialogue_and_audio`    | 故障後到乘客掛斷的約 12 秒完全無聲                                                                                   | 席位清除後乘客與 AI 恢復相通                                                        |
| VA-H07 `tool_and_session`      | 故障後對外狀態是 `queued`                                                                                            | `recovering`                                                                        |

### 缺陷與修正

正式流程要實撥取得 `pbx-media-ack`，須先有下列修正。沒有 SHA 的列在寫入時尚未合併，合併 SHA 由本卡回報原卡 `VOICE-E2E-SCENARIO-001`。

`VOICE-E2E-SCENARIO-001-DEV-14` 以現行套件在本 VM 的隔離容器實撥，離開碼 0：正式流程依序走完 `origin_recorded`、`dial_accepted`、`seat_rang`、`seat_answered`、`seat_bridge_prepared`、`media_ack`，ARI 事件連線只有一條，沒有未預期的請求，結束後 PBX 沒有通道、橋接或監聽埠。候選 SHA、套件雜湊、八通結果與證據雜湊記在該卡 handoff。這是替身 Voice API 與 provider 下的隔離證據，不是 hosted 或真人服務。

| 缺陷                                                                                                                        | 修正                                                                                                                         | 合併 SHA                                   | 狀態                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------ |
| PBX 固定模組清單缺 `bridge_holding.so`，PBX 記錄 `Could not create class stasis`，Worker 把它當成 `no_answer`               | [#4462](https://github.com/ajoe734/drts-fleet-platform/pull/4462)（`DEV-FIX-0F4CD98381F6E0FB`）。須以新模組清單重建 PBX 套件 | `c2ab0d7c7f4c3a3c7289b1ad0ed2f24e0f7cd4f3` | 已合併，套件已重建。實撥時席位收到 INVITE 並接聽                                     |
| `setupBridge` 先等中繼的 `StasisStart` 才交出連線識別，但 Asterisk 22.12.0 要媒體連上才送                                   | [#4459](https://github.com/ajoe734/drts-fleet-platform/pull/4459)（`DEV-FIX-C4D621091E97D3EF`）                              | `e193891683518ffcf4942bb6402f8decdcd9c041` | 已合併。離線測試與實撥都走到 `media_ack`                                             |
| `external-media-protocol.ts` 不接受 22.12.0 的 `MEDIA_START`                                                                | `DEV-FIX-827AE0DC0283D26A`，[#4418](https://github.com/ajoe734/drts-fleet-platform/pull/4418)                                | `8ae09aa83ddc2dcd81b2d3c6c86f70c801607e63` | 已合併                                                                               |
| 腳本沒有 `PbxGateway` 與 `PbxHandoffWorker`，席位轉接直接呼叫 `PbxAgentLegs`                                                | [#4467](https://github.com/ajoe734/drts-fleet-platform/pull/4467)（`VOICE-E2E-SCENARIO-001-DEV-13`）                         | `1c974efd53ea27c63125f00899b311b3d6254033` | 已合併                                                                               |
| `run-isolated.sh` 以 `sip-ua-spike` 的 41 模組歷史固定值檢查套件，`apply-config.mjs` 卻要求現行模組清單，沒有套件能通過兩者 | `VOICE-E2E-SCENARIO-001-DEV-14`，改用 `verify_pbx.py`，並把它讀取的鎖檔目錄加入 sparse checkout                              | 見該卡 handoff                             | 修正前現行套件與 41 模組套件都停在 PBX 啟動前。修正後現行套件通過，41 模組套件被拒絕 |
| 中繼通道隨媒體連線結束後，Worker 的刪除得到 404，腳本卻把它列為 `left_behind`，並多等 10 秒                                 | `VOICE-E2E-SCENARIO-001-DEV-14`，`isolated-seat.mjs` 分開列出 `already_gone`，`isolated-call.mjs` 要求 `left_behind` 為空    | 見該卡 handoff                             | 離線替身照此順序回應後，舊腳本失敗，新腳本通過                                       |

離線測試以替身 PBX 重現這些順序，不是實撥。含 #4459 時全部通過。不含 #4459 時（DEV-13 併入前實跑 12 項，6 項失敗），正式 Worker 開了中繼通道卻等不到 `StasisStart`，8 秒後清理，停在 `seat_answered`，缺 `seat_bridge_prepared`，沒有 ACK。

## 真實通話尚缺條件

真實 provider 通話數為 0。下列條件齊備前不宣稱案例通過：

1. 真 provider 通話的費用授權，以及同時具備正式 API、Worker、DB、PBX 與憑證的隔離 hosted runner。
2. COMPOSE 接線。ARI 訊息須取自正式連線的原始訊息，若用相同應用名稱另開連線，Asterisk 會中斷 Worker 的事件，本模組以 `ari_stream_replaced` 停止。隔離通話中的正式流程已照此接線。
3. `selectTurn` 的語音判讀器。儲存庫目前沒有。R05 還需要它能從未說完的語音判讀，並在播報結束前回覆。
4. `readReceipt` 接 [`readback.ts`](../api-db/readback.ts)，以及固定的交接佇列與響鈴期限（Worker 預設 20 秒）。
5. 「VA-H08 停止點」列出的條件。正式 `pbx-media-ack` 與模擬席位的雙向互聽已在隔離環境實撥取得，但那不是真人席位。`no_oracle_injection_and_handoff` 由原卡負責人登錄，再由 Claude2 核對，本文件不代為判定。
6. 47 案缺少的 84 段語音，見[素材清單](./README.md)。

`provider_connected` 只表示連線已開啟，不代表 provider 已完成設定。UA 目標固定為 `127.0.0.1:15060`，hosted runner 須把 PBX 放在同一網路空間。
