# VA-B01 來電端與回放檢核

VOICE-E2E-COMPOSE-001-DEV-34 處理即時叫車與防止誤建單。基準為
`origin/dev` 的 `ace7a47fea8556ec3a9db353ecbf4fd2f9dff872`。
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
  一般追問才用 [startListening](../provider/full-booking/caller.mjs) 的辨識結果選分支。
  多段無法唯一配對或被插話就停止。私有目錄由原通話清場。
- `currentPlayback()` 每次同步讀取本通最新觀測。提供 `callId`、`sessionId`、
  `inputEpoch`、`ready`、`busy`、`drained`、`interrupted`。只有告知同意完成後
  才能以 `phase: "admitted"` 呼叫第一次。之後每次在 Worker 回合完成、
  UA 收完後呼叫一次，提供 `phase: "completed"`、UA 的 `speechId`、
  `startedAtMs` 和 `audioSha256`、Worker 完成時間 `atMs` 和 `playbackGeneration`。
  覆誦另需實際觀測到 present 和 ACK 的 `presentedAtMs`、`armedAtMs`。
  所有時間都用同一單調毫秒鐘，只有正式到期時間用 UTC。
  入口需保留有界等待與 AbortSignal，缺資料不能拿計時器或預期腳本補齊。
- 正式作答時，`currentPlayback().readback` 必須在同一通、同一輪提供下列四欄。
  在整輪重讀時保持相同，僅留在記憶體。兩路音訊須獨立取得。缺少參考音訊時，
  辨識結果僅供診斷，即使全文吻合也不能作答。
  - `playbackId` 取自 Worker 的 `playReadback` 計畫，須與 present 及 DB 的
    `readback_playback_id` 相同。不可拿 provider response ID 代替。
  - `scriptSha256` 是該次合成請求實際輸入文字的 UTF-8 SHA-256，
    須與 API 及 DB 的權威覆誦逐字吻合。不能從預期腳本填入。
  - `renderedPcmu` 是同次合成結果經 Worker
    [wavToMuLawCarrierFrames](../../../../apps/voice-media-worker/src/server/native-booking-output.ts)
    轉出的全部 20 ms 幀，依序串成 Uint8Array。參考
    [full-booking](../provider/full-booking/runtime.mjs) 的 `live.readback`。
  - `receivedPcmu` 是該次播放送到 UA 的完整 PCMU Uint8Array。
    由本通封包擷取取出播放區間內連續、有序的入站 RTP payload，含頭尾靜音。
    [playbacksOf／heardUpToNow](../faults/isolated/media.mjs) 可協助定位，
    不能按內容挑出相似幀拼接、補包或只交封包比例。無法唯一對應時停止。
    來電端只統一 μ-law 的兩種零值，逐位元組核對全段，再按
    [SpeechDetector](../scenario/ua_caller.py) 的連續三幀起音及尾端靜音規則
    核對 UA 實際寫出的 WAV。多段語音仍會停在 `incomplete_playback`。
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
| reject                                                          | 上述替代回答，來源限定 utt_c12_01  | 可用（#4792）。只作 DEV-31 技術反例，不改 VA-C12       |

基準共 16 個分支，其中 13 個為 `missing_branch_audio`。
`VOICE-E2E-86-RUN-001-DEV-6` 接回獨立的 [booking-responses.mjs](./booking-responses.mjs) 輔助目錄後，共 10 個分支可用（3 原案例 + 7 通過雙 ASR 2×11 ≥ 8/11 的輔助語音：`pickup`、`dropoff`、`party`、`timing`、`repeat`、`pardon`、`unclear`），6 個分支維持 `missing_branch_audio`（2 個未達雙 ASR 門檻：`route`、`correct`；4 個依 `VA-B01` 明確拒絕：`entrance`、`needs`、`contact`、`affirm`）。各分支起源以 `origin`（`original_case_turn` / `b01_auxiliary_response` / `unsupported_branch`）嚴格區分，並核對允許階段（`allowed_stages`）與次數上限。完整來源、雜湊與雙 ASR 結果見 [booking-responses.md](./booking-responses.md)。

`questionBranch` 已在 B01 端按實際問項與對話歷史判定，不再沿用 `full-booking/policy.mjs` 的粗分類：門/入口/車門/大廳/樓層/棟館（如「請問要在哪個門上車」「請問要在哪一個門上車」「請問您要在哪個車門上車」，區分門與門牌）→ `entrance`、車型/車種/幾人座/行李/輪椅/兒童座椅/寵物/特殊需求/付款/計程車類型/統編（如「請問您要什麼車型」）→ `needs`、簡繁電話/聯絡人（如「請問現在的聯絡人是誰」「请问现在的联络人是谁」）→ `contact`、中壢/`VA-R06`/其他路街、行政區或非 B01 地標（如「南港公園」）/錯門牌/錯園區期別/起訖對調（`PLACE_TOKEN_RE` 與精確肯定值同時接受 `示例市` 及 `cases-86.json:1244` 的 `示例` 前綴；透過 `STOP_NOUN_HEAD`（含 `地方`）與 `PICKUP_ROLE_NOUN`（不含 `目前位置`）／`DROPOFF_ROLE_NOUN` 共用 `上車點`、`下車點`、`上車處`、`下車處`、`出發點`、`上車的地方`、`下車的地方` 等角色名詞，並透過共用 `STOP_LINK_PARTICLE`（涵蓋 `要在`、`是要在`、`打算在`、`安排在` 等連接詞，不含 `到`/`去`）與按分句彙整的 `stopRoleFlags`（`clauseMeta`）先以明示角色約束單一地點衝突；`postPickupActionRe` 共用 `WH_PICKUP_FOLLOW` 攔截「到南港等您上車／讓司機接您」等對調；經 `splitClauses` 與 `hasSwappedStopRole` 保留分句邊界、涵蓋 `搭車`/`乘車`/`坐車`/`搭乘` 與正反問角色型式 `是不是`/`是不是在`/`是否為`，僅在有實際下一欄證據如後續地點標籤或明確開放問句時才將相鄰動作當標籤，絕不把句尾 `是嗎`/`是不是`/`是否` 當成下一欄，同時攔截倒裝等式對調如「松壽路二十號是您的下車點嗎」，保留方向一致正例含無標點聯合起訖如「上車松壽路20號下車園區街3號對嗎」與「上車在松壽路二十號下車在南港軟體園區二期是嗎」）／錯人數／一般命題否定與量詞矛盾（先剝離 `unclearCue`、`不好意思`/`沒錯`/`有沒有` 及 `A不A` 正反問後檢核 `[不沒]`、`並非`、`超過`、`一位以上` 等，如「乘客不只一位」「您不想現在出發」）／改動與取消語意（如「改掉」「更換」「刪除」）／預約或指定鐘點宣稱 → `correct`（判定前保留中文原始數字以 `foldText` + `parseZhInt` 解析，避免 `二十三號`、`十三號`、`十一位` 被單字折疊破壞）、接客地點用語（`pickupWhCueRe`／`pickupBareNounRe` 共用 `WH_PLACE`（含 `哪裡` 與 `什麼地方`）及 `WH_PICKUP_FOLLOW`（含 `等您上車`、`等您搭車`、`讓司機接您`、`等您` 等），區分「提及」與「詢問」，如「請問要到哪裡接您」「請問要到什麼地方接您」「請問司機要到哪裡等您上車」「請問要去什麼地方搭車」「請問要到哪裡讓司機接您」「好的，要去南港軟體園區二期，請問您要在哪裡上車」）→ `pickup`（不因含「到哪／到什麼地方」誤判為 `route` 或 `dropoff`，不重複計入「搭車去哪裡／坐車到哪裡」的同一個「哪裡」，且已述另一端只問上車時不再誤判 `route`，無明示角色時禁止單靠地名選檔）、下車地點用語（`dropoffWhCueRe` 同樣共用 `WH_PLACE` 與 `WH_PICKUP_FOLLOW` 依方向判別並避免可選量詞回溯，如「請問到哪裡下車」「請問您要搭車去哪裡」「請問您要搭車去什麼地方」「好的，從松壽路二十號出發，請問您要去哪裡」「上車松壽路20號下車地點是哪裡」「請問您現在要搭車去哪裡」）→ `dropoff`（同樣區分已述起點與所問目的地，不以單純地名回播，且 `現在要搭車` 含開放問詞時不當成獨立時間問項）、聯合起訖與雙向問句（如「請問您的上下車地點」「请问您的上下车地址」「請問您的上下車點」「請重新確認上下車地點」「您從哪裡出發到哪裡」「請問您要從哪裡搭車到哪裡」「請問您要從什麼地方搭車到什麼地方」及「起訖點」）→ `route`（缺檔保持 `missing_branch_audio`，不得只播目的地或重播原單）、明確出發時間（如「請問要幾點上車」「請問您幾點需要上車」「請問您幾點需要出發到南港」「請問您搭車到南港，幾點出發」「請問您搭車到南港，預計幾點出發」「請問您希望幾點前出發」「請問您幾點前上車」「請問幾點出發到南港」「您要現在出發嗎」「請問您現在需要叫車嗎」）→ `timing`（即時時間副詞受分句與 `openWhCue` 守衛，僅在無開放問詞的獨立確認問句或無其他開放欄位時觸發）、多欄位同時詢問、抵達時間或期限（`asksArrivalTime` 改為分句判定，在無 `ARRIVAL_VERB_TIME_RE` 時才由同分句 `DEP_TIME_ASK_RE` 排除出發問項，並透過 `TIME_BEFORE_DAO_ARRIVAL_RE`／`DAO_DEST_BEFORE_TIME_RE` 辨識「到＋目的地／幾點」；`EXPLICIT_DROPOFF_DIRECTION_RE` 的地名 lookahead 不跨問詞 `幾`/`哪`/`什麼`/`何時`，避免後段「幾點出發」遮蔽或製造對調；如「請問幾點在哪裡上車」「請問要幾點下車」「您希望幾點到南港」「請問您搭車到南港會是幾點」「請問您搭車到南港預計會是幾點」「請問您幾點需要到南港」「请问您几点需要到南港」「請問您幾點打算到目的地」「請問您希望幾點鐘到南港」「您希望幾點半到南港」「您希望幾點前到南港」「您希望幾點抵達南港」）、車程/距離/車資/路況（如「到南港要多久」）、乘客子群體（如「請問您有幾位小孩」）、無法確認的方位修飾（如「松壽路二十號的對面」「斜對面」「南港軟體園區二期的對面」「附近」）、僅詢問現址的無角色地名問句或現址名詞（`asksCurrentLocation` 涵蓋 `目前位置`/`現在位置`/`當前位置`/`所在地`/`現址`，如「您的目前位置是松壽路二十號對嗎」「松壽路二十號是您的目前位置對嗎」「您現在在南港軟體園區二期對嗎」「您在示例南港軟體園區二期對嗎」「您是不是在南港軟體園區二期」）或僅含時間副詞的開放問句（如「請問您現在需要什麼服務」）→ `pardon`，不以出發時間、目的地、總人數或原單重述代答，亦不將現址澄清歸為 `pickup`、`affirm` 或 `repeat`。只有明確要求完整重述（如「請再說一次完整需求」）或緊接首輪 `request` 後的裸「請再說一次」才可重播 `utt_b01_01`（受次數上限約束）；追問回覆後的裸「請再說一次」一律轉 `pardon`，不得重播原訂單。多輪核對先經上述矛盾／改動／方位修飾閘門，再排除不清楚或未聽懂語句（如「不太清楚」「沒聽懂」「沒有聽懂」）、開放式追問（如「是幾位」）與選擇題（如「還是」「或」「其他地方」），並以 `AFFIRM_PICKUP_SCHEMAS`／`AFFIRM_DROPOFF_SCHEMAS` 要求明確角色或方向／動作（排除 `目前位置` 及無上／下車動作的裸「您在某地」）及 `isExactAffirmativeProposition` 要求整句在剝除禮貌前後綴後必須完全符合單一、無修飾、肯定之精確 B01 命題（取代子字串比對）；任何模糊、多餘子句、現址澄清或修飾語一律轉 `pardon`，僅明確且一致的封閉式核對才可歸 `affirm`（維持無音檔拒絕，絕不得觸發確認）。覆誦後 `intent` 為 `affirm`、`yes`、`unclear` 或未指定時一律選用 `unclear` 非確認語音，絕不選 `utt_b01_02`。
[policy.nextTurn](../provider/full-booking/policy.mjs) 只判斷分支，不使用 DEV-4 的句子。
兩個地圖都用 audio-pickup、audio-dropoff，故另核對
[COMPOSE 合成地址](./isolated-wiring.mjs) 和提案完整條件。南港軟體園區二期在此地圖
對應示例市南港區園區街3號。DEV-4 中壢的兩個地址均不相符。

原案 evt_b01_rb 要求預估費率。[handlePrepareBooking](../../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts)
在即時一般計程車的覆誦說「預估費率依跳表計費」（VCS-JOURNEYQA-001-DEV-10）。
[離線提案](../../../unit/voice-readback-length-20261224/offline-call.ts)接正式產品目錄，正例直接使用
API 回傳的整句，測試不補字。目錄不是只按表計費、預約或其他產品時，覆誦不提費率，
確認會被 `missing_rate` 或 `wrong_booking` 擋下。
提案另有接送指示或行李時，API 會在費率之前唸出，本案沒有要求這些條件，所以同樣擋下。漏費率負例由測試從正式覆誦刪去該句。比對只接受本案
即時、一位、一般計程車、無額外行李或需求及已知地點與計費用語。
依 [VoiceLocationService](../../../../apps/api/src/modules/geo/voice-location.service.ts)
分別核對 placeId、normalizedAddress、司機地址和 pickupPlan 的乘客描述與覆誦附註。
松壽路已在上車地址中，正式覆誦會省略重複的道路附註。下車若帶南港軟體園區二期，
則依提案核對完整地標或入口文字，含實際的「地標」標籤。拒絕無須同意費率。

## 驗證和證據

```sh
timeout 120 pnpm --filter @drts/control-plane-auth build
timeout 120 pnpm --filter @drts/contracts build
timeout 120 node --test tests/e2e/voice-audio/compose/booking-caller.test.mjs
```

主機執行正式提案回歸。另在已有 `/usr/bin/espeak-ng` 與 `/usr/bin/ffmpeg` 的
full-booking 隔離映像內執行同一測試檔，核對輸出包含 `rendered B01 readback`。
主機沒有這兩個工具時不登錄該案。映像需能唯讀存取同版程式、建置輸出及套件。
以下三項為 Claude 對候選 `589b23eca67c6b9a740e183e707c6e6ae20e58a5` 的退修。

| 觸發情境                                 | 基準與修正檢核                                                                                                                                                | 邊界                                                                    |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| 有道路或地標時 wrong_booking             | 正式 [book](../../../unit/voice-readback-length-20261224/offline-call.ts) 產生無線索、道路、地標、兩者皆有四種提案。matchesRequest 接受相符附註，拒絕矛盾道路 | Geo 後端與儲存層用記憶體資料                                            |
| 括號及地標標籤阻擋作答                   | words 與 checkSummary 核對完整句子。四種正式覆誦可選 reject，也可原樣選 utt_b01_02。刪去費率後禁止確認                                                        | 模擬辨識只驗選檔                                                        |
| 逐字 ASR 擋下正確覆誦                    | heardReadback 核對真合成聲音與 UA 偵測結果。帶費率正例送出確認，截斷、錯地、替換播放均擋下                                                                    | 離線 espeak-ng、正式 Worker 編碼、合成 RTP 及通話事件、UA play 用記錄器 |
| 固定兩段無法回答追問                     | 基準 compileCase 只有兩段，nextTurn 可回 party 或 pickup。檢查原檔及轉碼雜湊、不同首問、重述後再追問與缺件原因                                                | 不補錄、不代答                                                          |
| 短缺、錯地、截斷或過期仍可能送確認       | 舊 runBooking 看封包比例與 ACK。新測試核對整句、地址與條件、同輪提案、播放完成、競態與單次發送                                                                | 合成正反事件                                                            |
| 以替身判定語意                           | 既有 full-booking 映像內離線辨識實際 request 音檔回放，當作覆誦應拒絕。主機無辨識器時另驗 recognition_error                                                   | 不判定模型語意通過                                                      |
| same_sha_independent_review_ci_dev_merge | 由原卡 handoff 鎖定 SHA，Claude 獨立審查及 GitHub bus 記錄完整 CI 和合併                                                                                      | 本機結果不涵蓋這些閘門                                                  |

`caller.evidence()` 只輸出固定分支和原因、原案關係、模擬標記、狀態、時間、
世代與序號，以及通話、channel、session、回程 WAV、PCMU、辨識、權威文字、
提案、確認、播放與所選素材的 SHA-256。另記完整音訊的 `rendered_sha256`、
`received_sha256`，與 UA 分段的 `pcmu_sha256` 分開。不得輸出原始 frame、辨識文字、路徑或交換內容。
本機版本、命令、結束碼、通過／失敗／跳過數及最終 SHA 記於主工作區
`.local/VOICE-E2E-COMPOSE-001-DEV-34/rework-589b23eca6/`。未執行真 provider、付費、部署、外撥、D2 live 或 D3。
