# VA-B01 掛斷前的訂單與派車播報

F20 電話叫車的訂單與派遣狀態必須正確。依[驗收 §4.1 和 §5](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)，本卡只檢查乘客確認後的最後一句。確認前的覆誦由 [DEV-34](./booking-caller.md) 處理。#3885、#4072 的原案例、分母、執行入口與獨立審查均保留。

**目前的通話缺少原生收件與 Worker 送音原件。** [DEV-33](./native-readonly.md) 的 `tool_result_sent` 只證明送出，`judgeMedia` 只計可聽幀。現有 `runBooking` 使用合成 peer，`heard().length >= 2` 可能把較早的兩段也算進去。這三種觀測都不能讓 `audible_dispatch_status_statement` 通過。

## 接入 driveCall

[booking-return.mjs](./booking-return.mjs) 只匯出 `createBookingReturnCheck`。以下是 [drive-call.mjs](./drive-call.mjs) 的接線位置，供負責共用入口的 DEV-30 使用。這三個檔案沒有更改入口、撥號、啟動供應商或調整掛斷時間。

1. 在 `openCall` 取得 `runId`、`candidateSha`、`run`、`api.fixture` 和 `modules`。只用 `runBooking` 本通的 `callId`、`offset`、`links`、`clips[1]`、`armed`、`frames` 和 `directory`。沿用 `onFrame` 的完整記憶體陣列。獨立 SIP basic 的 `media.json`、確認前的 `receivedFrames` 或其他執行的報表無法補足這些資料。
2. 在原生通話撥號前，從 `ctx.resources.get("worker").native` 保存 `start = { events: native.observation.events.length, sessions: native.observation.sessions.length }`。原有 profile、授權、預算、Worker 映像以及失聯停話檢查照常執行。使用 `native-worker-stage.mjs` 的 `observerUrl` 和 `readWorkerProgram` 結果 `program` 作為 `workerBuild`。不得從受檢 Worker 自填預期雜湊。
3. `bookingReadback.beforeAnswer` 在播放確認音檔前用 `capturePresentation` 鎖定資料。成功回答到達 API 觀測器時，使用該原件及 `bookingReadback.booking` 傳給 C04 的 `assertedCallerPhone`、`principalId`、`sourceUtteranceRefs` 組成同一個 `presentation`。勿從消耗後的確認資料列回填。
4. 在同一個 `runBooking` 閉包按下列順序呼叫。若僅作傳輸診斷，可省略 `native`、`start`、`workerBuild`、`approved`、`profile`、`buildInstructions`、`presentation`，只呼叫 `inspectWindow`。該方法永遠回傳 `blocked`，不改變其餘三步的狀態。

```js
const check = createBookingReturnCheck({
  run,
  fixture,
  modules: { ...modules, readBookingCapture },
  runId,
  candidateSha,
  signal,
  profile,
  native,
  start,
  workerBuild,
  approved: approvedScope,
  buildInstructions: modules.buildMainDialogueSystemInstructions,
  callId,
  channel: links.caller,
  media: links.media,
  bridge: links.bridge,
  session: armed.session,
  confirmation: armed.confirmation,
  presentation,
  confirm: clips[1],
  frames,
  directory,
  get ari() {
    return current.events.slice(offset);
  },
  readApi: () => current.observer.readonly(),
});

// respond_to_confirmation 成功回覆已寫入 observer，Worker 尚未送出回答
const before = await check.beforePlayback();
// 同一 UA 收到最後一段 speech_ended，尚未呼叫 ua.hangup()
const after = await check.afterPlayback();
// UA 已結束且 tcpdump 已收尾。沿用原始 booking.pcap 的 bytes
const diagnostic = await check.inspectWindow(bytes);
// 在 verifyDispatch 持有 recorderClose 與 store.offered 的原件時，私有目錄清場前
const result = await check.finish({ pcap: bytes, close, offer });
```

`before` 與 `after` 只能回報 `observed` 或 `blocked`。任何一步失敗、重入或亂序都須保留原有缺件和失敗，照常清場。不可延後送音以等待資料庫。共用入口須自行傳遞閉包中原已取得的值，基底尚未呼叫這個函式。DEV-30 的 `readBookingCapture` 尚未合入時，可用 `readCapture` 診斷只有 PCMU 的擷取。正式路徑必須有原讀者，且 RFC 4733 的 1 鍵、160 ms 與先後順序相符。

## 判定依據

| 核對             | 證據與拒絕條件                                                                                                                                                                                                                                                                                 |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 同一版本、同一通 | `terminalApi` 讀 `observeBookingApi().readonly()`。API SHA、PBX admission、session、確認回執、提案、操作、任務、原生通話及回應、實際成功回覆都須相符。API 投影的 `receipt_sha256` 在此是操作參照的摘要。建單 command ID 與版本另由正式 C04 讀回。                                              |
| 發話時           | `readSlot`、`bindVoiceAudioReadback().createdBooking`、`effects` 在回答前後各讀一次。須同訂單、版本、唯一成功收據、同一筆 pending 或 leased 的派遣工作，且 job、assignment、task 均為零。無法證明時封鎖。                                                                                      |
| 原生回答         | `nativeAnswer` 重用 `workerIdentityProblem` 和 `judgeConnection`。只接受有識別碼、成功結束的 OpenAI GA 單次 PCMU 回答。伺服器須回傳同一工具輸出。送音、原生增量、輸出項目、完成事件及 BYE 順序均須成立。未支援的協定、強制工具、額外連線、多段或不完整回答都保留缺件。                         |
| 實際聲音         | `checkBridge`、`readCall`、`judgeMedia` 核對同一橋接與雙向 RTP。以當版 manifest 確認來電片段。逐樣本比對完整 Worker 寫出、PBX 回程和 `heard-N.wav`，只合併 G.711 的兩種零碼。重建 UA 三幀起音、35 幀靜音切段，排除錯序、重複、漏幀、截頭尾、額外發話、回聲、純音及拒絕素材。                   |
| 語意             | 只把 UA 私有 WAV 還原的 PCMU 送入 `provider/full-booking/caller.mjs` 的 `startListening`，使用本機 Vosk 自由辨識，不送候選文字。整句必須同時表達訂單成立與正在安排。沒有 offer 時連「正在等候司機確認」也沒有依據。接單、車牌、ETA、否定、問題、含糊或辨識失敗均封鎖。未知說法可能被保守拒絕。 |
| 掛斷後           | 從同一個 `recorderClose`、C04 錄音終態、`offered` 及原 dispatch 讀回核對同收據、工作、job、assignment、司機、車輛及唯一 `pending_acceptance` 任務。掛斷後的指派不能倒推發話當時已有司機。                                                                                                      |

三種時間須來自同一主機。API 的整數 `performance.now()` 以 `performance.timeOrigin` 換算，排除邊界毫秒。UA 的 `CLOCK_MONOTONIC` 用 `process.hrtime.bigint()` 對齊。Worker 和 PCAP 使用 UTC。跨主機或邊界含糊時不採認。

## 原生缺件與輸出

正式檢查從同一受控 `native.observation` 讀取以下私有原件。目前 DEV-33 沒有蒐集這三項。把自填的陣列、成功旗標或逐字稿交給檢查器無法補件。

- `nativeFrames` 依接收順序包含 `conversation.item.done` 或 `conversation.item.created` 的 `function_call_output`、`response.created`、全部 `response.output_audio.delta`、`response.output_audio.done`、`response.done`。每筆保留 `frame`、`at_ms`、`runId`、`candidateSha`、`connection_sha256`。須從同 socket 服務端回傳取得。
- `playout` 沿用時間、版本、執行及連線欄位。由 `NativeVoiceCallRoute.writePbxAudio` 對應到 `ExternalMediaSocket` 實際傳送回呼，記下 `callId`、`channel`、`media`、`sessionId`、`generation`、`playbackId`、`responseId`、從零連續的 `index` 及 `pcmu`。只接收完整 20 ms 幀的整數倍。不得用生成內容或入列時刻推造寫出紀錄。
- `timing` 取同一 `VoiceMediaOutputFence.getPlaybackTiming(responseId)` 的完成快照。生成與送出時長須相等，佇列清空，播放 ID、代次與實際寫出相同。

只保存固定分類、時間、版本、計數、雜湊及缺件清單。原始音訊、路徑、辨識文字、識別碼與例外不得寫入公開報表。即使比對一致，`simulation` 也只能得到 `blocked / simulation_only`。所有結果的 `caseResult` 均為 `null`、`livePasses` 均為 0。沒有 D2 live、D3、正式通話或部署驗收。

## 本卡重驗

基底 `origin/dev` 為 `c91dab4feb573973f0fa95bfee11191c44b8ecc6`。開發 VM 的去識別證據、各階段 SHA、命令與失敗紀錄在主工作區 `.local/voice-closeout-20261226/dev-35/`。合成 PCAP、UA、Worker、資料庫及時鐘是測試資料。API 投影、回送觀測器、媒體讀者與判定執行正式函式。已有完整語音映像時，同一測試檔另以本機合成和獨立 Vosk 跑過完整 WAV 對照。正例仍僅計單測。

```sh
timeout -k 6s 150s node --test --experimental-test-isolation=none tests/e2e/voice-audio/compose/booking-return.test.mjs
```
