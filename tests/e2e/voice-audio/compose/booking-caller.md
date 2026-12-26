# VA-B01 來電端與回放檢核

VOICE-E2E-COMPOSE-001-DEV-34 處理即時叫車與防止誤建單。基準為
`origin/dev` 的 `1d64278b5fc468c780f3dc73cfb4b2d80472cbc7`。
依[執行計畫 A1](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)
與[驗收 4.1](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)，
保留 #3885、#4072 的原案例、分母和單一入口。此模組只選擇來電音檔。
`sent` 僅表示已交給 UA。仍須獨立核對實際送達、正式判斷、唯一收據、
錄音、派遣和清場。這裡不產生業務通過紀錄。

## 接到同一通 COMPOSE

基準的 [runBooking](./drive-call.mjs) 直接播放兩段固定錄音。
DEV-30/31 在共用入口負責同通告知、DTMF、橋接核對和收據流程。
DEV-33 的唯讀通話不能當成建單或拒絕的 session。本卡提供可匯入的
[bookingMaterials](./booking-caller.mjs)，未改上述入口或開啟原生連線。

```js
const material = await bookingMaterials(current.corpus.manifest);
const frames = [];
const ua = createUaCaller({
  directory,
  playbackAssets: material.playbackAssets,
  assetRoot,
  clock,
  onFrame: (frame) => frames.push(frame),
});
// 在這個 UA 已接聽、完成告知同意與 checkBridge 後才綁定。
const slot = await modules.readSlot(run, fixture, links.caller);
const caller = material.bind({
  ua,
  frames,
  directory,
  callId,
  channel: links.caller,
  sessionId: slot.voice_session_id,
  dbCallId: slot.call_id,
  clock,
  signal,
  run,
  fixture,
  modules,
  readback,
  observer: current.observer,
  currentPlayback,
  intent,
});
const row = await caller.reply();
```

- 一通一個 UA、一個私有目錄和一條從 `calling` 起的即時 frame 陣列。SIP Call-ID、
  PBX channel、DB call_id、voice_session_id 各有自己的來源。沿用
  [ua-caller](../scenario/ua-caller.mjs) 的 `played`、`speech_started`、
  `speech_ended`，以檔案路徑、SHA-256、8 kHz 單聲道及長度核對整段 WAV。
  只把轉回的 PCMU 送進 [startListening](../provider/full-booking/caller.mjs)。
  多段無法唯一配對或被插話就停止。私有目錄由原通話清場。
- `currentPlayback()` 每次同步讀取本通最新觀測。提供 `callId`、`sessionId`、
  `inputEpoch`、`ready`、`busy`、`drained`、`interrupted`。只有告知同意完成後
  才能以 `phase: "admitted"` 呼叫第一次。之後每次在 Worker 回合完成、
  UA 收完後呼叫一次，提供 `phase: "completed"`、UA 的 `speechId`、
  `startedAtMs` 和 `audioSha256`、Worker 完成時間 `atMs` 和 `playbackGeneration`。
  覆誦另需實際觀測到 present 和 ACK 的 `presentedAtMs`、`armedAtMs`。
  所有時間都用同一單調毫秒鐘，只有正式到期時間用 UTC。
  入口需保留有界等待與 AbortSignal，缺資料不能拿計時器或預期腳本補齊。
- `observer.exchanges` 沿用 `observeBookingApi` 的成功 HTTP 交換，核對同 session
  唯一且有序的 present_confirmation 和 confirmation_readback。
  `modules.readSlot`、`modules.capturePresentation` 沿用
  [正式讀回](../provider/full-booking/database.ts)。確認前經 `bookingReadback.beforeAnswer`
  和再次讀回，核對相同版本、epoch、提案、播放序號及到期時間。辨識或讀回期間
  若有新語音、換提案、轉接或取消，停止發話。
- `intent()` 回傳本次合成來電的意向。只有明確 `confirm` 才能選確認。
  `reject` 用另一通的拒絕素材，`correct` 和其餘不明意向都不得轉同意。
  此函式不代表 Worker 的回答判定。DEV-31 仍須驗證拒絕與七項零副作用。
  `blocked` 後結束該輪，不重送。最後一段仍須核對 `played` 並等 `ua.spoken()`。
- 只有合成測試可傳 `simulateRecognition`。傳入後整通都不呼叫 `ua.play`，
  僅能得到 `would_play` 或 `blocked`。不可將替身文字當成語意證據。

## 素材和實際缺口

`material.rows` 由 [validateCorpus](../../../fixtures/voice-audio-e2e/validate.mjs)
及 [compileCase](../scenario/timeline.mjs) 檢查核准的 dev_tuning synthetic_tts。
`turn_id` 記錄原案關係，不代表可用同一音檔代答。

| 觸發與分支                                                      | 原始關係                           | 基準結果                                               |
| --------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------ |
| request                                                         | utt_b01_01                         | 可用。僅明確要求重述整句時可再播，受 nextTurn 上限約束 |
| pickup、dropoff、route、entrance、party、timing、contact、needs | utt_b01_01 的追問                  | 缺各別回答                                             |
| affirm、repeat、pardon                                          | utt_b01_01 後的核對或澄清          | 缺獨立音檔                                             |
| confirm                                                         | evt_b01_rb → utt_b01_02            | 音檔可用，須另通過完整覆誦檢核                         |
| correct、unclear                                                | evt_b01_rb → utt_b01_02 的替代回答 | 缺獨立音檔                                             |
| reject                                                          | 上述替代回答，來源限定 utt_c12_01  | 基準缺 #4792。合入後只作 DEV-31 技術反例，不改 VA-C12  |

基準共 16 個分支，其中 14 個為 `missing_branch_audio`。
[policy.nextTurn](../provider/full-booking/policy.mjs) 只判斷分支，不使用 DEV-4 的句子。
兩個地圖都用 audio-pickup、audio-dropoff，故另核對
[COMPOSE 合成地址](./isolated-wiring.mjs) 和提案完整條件。南港軟體園區二期在此地圖
對應示例市南港區園區街3號。DEV-4 中壢的兩個地址均不相符。

原案 evt_b01_rb 要求預估費率。[handlePrepareBooking](../../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts)
的即時叫車覆誦目前沒有此欄，即使辨識完全吻合也會擋下確認並回報
`missing_rate`。合成正例用跳表費率作為完整條件範例。比對只接受本案
即時、一位、一般計程車、無額外行李或需求及已知地點與計費用語。
完整 ASR 仍須吻合權威覆誦，未涵蓋的用語保守停止。拒絕無須同意費率。

## 驗證和證據

```sh
timeout 120 node --test tests/e2e/voice-audio/compose/booking-caller.test.mjs
```

| 觸發情境                                 | 基準與修正檢核                                                                                                 | 邊界                   |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------- |
| 固定兩段無法回答追問                     | 基準 compileCase 只有兩段，nextTurn 可回 party 或 pickup。檢查原檔及轉碼雜湊、不同首問、重述後再追問與缺件原因 | 不補錄、不代答         |
| 短缺、錯地、截斷或過期仍可能送確認       | 舊 runBooking 看封包比例與 ACK。新測試核對整句、地址與條件、同輪提案、播放完成、競態與單次發送                 | 合成正反事件           |
| 以替身判定語意                           | 既有 full-booking 映像內離線辨識實際 request 音檔回放，當作覆誦應拒絕。主機無辨識器時另驗 recognition_error    | 不判定模型語意通過     |
| same_sha_independent_review_ci_dev_merge | 由原卡 handoff 鎖定 SHA，Claude 獨立審查及 GitHub bus 記錄完整 CI 和合併                                       | 本機結果不涵蓋這些閘門 |

`caller.evidence()` 只輸出固定分支和原因、原案關係、模擬標記、狀態、時間、
世代與序號，以及通話、channel、session、回程 WAV、PCMU、辨識、權威文字、
提案、確認、播放與所選素材的 SHA-256。不得輸出原始 frame、辨識文字、路徑或交換內容。
本機版本、命令、結束碼、通過／失敗／跳過數及最終 SHA 記於本工作樹
`.local/VOICE-E2E-COMPOSE-001-DEV-34/`。未執行真 provider、付費、部署、外撥、D2 live 或 D3。
