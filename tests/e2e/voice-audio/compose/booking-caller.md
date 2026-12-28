# VA-B01 來電端與回放檢核

VOICE-E2E-COMPOSE-001-DEV-34 處理即時叫車與防止誤建單。基準為
`origin/dev` 的 `ace7a47fea8556ec3a9db353ecbf4fd2f9dff872`。
依[執行計畫 A1](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)
與[驗收 4.1](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)，
保留 #3885、#4072 的原案例、分母和單一入口。此模組只選擇來電音檔。
`sent` 僅表示已交給 UA。仍須獨立核對實際送達、正式判斷、唯一收據、
錄音、派遣和清場。這裡不產生業務通過紀錄。

## 單趟叫車的回答範圍

原始 `utt_b01_01` 只提供本程的一組起訖、一位乘客與即時出發。覆誦前，
`questionBranch` 先核對整輪語意，再由 `step` 檢查所選分支的次數。

- 「我再幫您叫一輛車」與「我幫您再派一台車」都在加車。無論這段說明在問句前後，均先澄清。兩次各叫一輛或明述兩位乘客會走 `correct`，缺檔時停止。
- 「先去哪裡再去哪裡」有兩個目的地。即使前一站已說出或分成不同子句，仍不可用原目的地代答。重複接人點也一樣。「從哪裡上車再到哪裡下車」仍為 `route`，「上車後再去哪裡」只問目的地。
- 「還有幾位上車」詢問額外乘客，先播 `pardon`。單純轉問「另外請問幾位乘客」仍可回答總人數。再次核對、單欄追問和完整重述各自適用原有門檻。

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

| 觸發與分支                                                      | 原始關係                           | 基準結果                                                |
| --------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------- |
| request                                                         | utt_b01_01                         | 可用。僅明確要求重述整句時可再播，受 B01 同分支上限約束 |
| pickup、dropoff、route、entrance、party、timing、contact、needs | utt_b01_01 的追問                  | 缺各別回答                                              |
| affirm、repeat、pardon                                          | utt_b01_01 後的核對或澄清          | 缺獨立音檔                                              |
| confirm                                                         | evt_b01_rb → utt_b01_02            | 音檔可用，須另通過完整覆誦檢核                          |
| correct、unclear                                                | evt_b01_rb → utt_b01_02 的替代回答 | 缺獨立音檔                                              |
| reject                                                          | 上述替代回答，來源限定 utt_c12_01  | 可用（#4792）。只作 DEV-31 技術反例，不改 VA-C12        |

基準共 16 個分支，其中 13 個為 `missing_branch_audio`。
`VOICE-E2E-86-RUN-001-DEV-6` 接回獨立的 [booking-responses.mjs](./booking-responses.mjs) 輔助目錄後，共 10 個分支可用（3 原案例 + 7 通過雙 ASR 2×11 ≥ 8/11 的輔助語音：`pickup`、`dropoff`、`party`、`timing`、`repeat`、`pardon`、`unclear`），6 個分支維持 `missing_branch_audio`（2 個未達雙 ASR 門檻：`route`、`correct`；4 個依 `VA-B01` 明確拒絕：`entrance`、`needs`、`contact`、`affirm`）。各分支起源以 `origin`（`original_case_turn` / `b01_auxiliary_response` / `unsupported_branch`）嚴格區分，並核對允許階段（`allowed_stages`）與次數上限。完整來源、雜湊與雙 ASR 結果見 [booking-responses.md](./booking-responses.md)。

「我知道您的目的地」是已知欄位陳述。只剝離「我想知道」或「我不知道」等索取資訊的前綴。只有整句符合本次行程的已知欄位陳述才能略過，再依後續問句選檔。「請您」或「麻煩您」後若是接送動作，保留「您」為主詞。指定專車超出原案，走 `needs` 缺件。辨識成「我幫您轎車」時無法核實前半句，只播 `pardon` 請求澄清，兩次後再遇歧義就停止。不得把「轎車」直接替換為「叫車」，也不得把安全澄清算成原問項辨識成功。

`questionBranch` 已在 B01 端按實際問項與對話歷史判定，不再沿用 `full-booking/policy.mjs` 的粗分類（`first` 與 `summary` 維持呼叫 `policy.nextTurn`，一般追問則在 `booking-caller.mjs` `step` 內直接按實際 B01 `questionBranch` 套用 `maxTurns`、`pardonLimit` 與同分支 3 次上限，並保留同通、收聽、AI 控權、`confirmation_state === "absent"` 與 `changed_intent` 守衛，避免舊分類將兩次 `pardon` 後的「什麼時候出發／哪裡搭車」誤判 `no_branch`，或將三次 `pickup`／`party` 後的首次 `timing`、`entrance`、`needs` 誤判 `branch_limit`）：門/入口/車門/大廳/樓層/棟館（以 `車門(?!牌)` 區分門與門牌，如「請問要在哪個門上車」「請問要在哪一個門上車」「請問您要在哪個車門上車」→ `entrance`，而「請問上車門牌幾號」「請問上車的門牌幾號」「請問下車門牌幾號」分別回 `pickup`／`dropoff`）→ `entrance`、車型/車種/車款/幾人座/行李/輪椅/兒童座椅/寵物/特殊需求/付款/計程車類型/統編/其他或額外需求/協助上下車/行動不便/輔具/推車/收據（含「哪種車」「哪一種車」「哪種計程車」「哪一款車」「哪台車」「什麼計程車」「其他需求」「還有其他需求」「協助上車」「協助下車」「上下車協助」「需要收據」，如「請問您要什麼車型」「請問您要哪一種車來接您」「好的您是一位乘客請問您有其他需求嗎」，保留泛問「需要什麼服務」「有什麼我可以協助您的」→ `pardon` 與「請再說一次完整需求」→ `request`）→ `needs`、簡繁電話/聯絡人/本人/代叫車（如「請問現在的聯絡人是誰」「请问现在的联络人是谁」「好的您是一位乘客請問是本人乘車嗎」「請問這趟是代叫車嗎」）→ `contact`、中壢/`VA-R06`/其他路街、行政區或非 B01 地標（如「南港公園」）/錯門牌/錯園區期別/起訖對調（`PLACE_TOKEN_CORE` 與 `PLACE_TOKEN_RE` 及精確肯定值同時接受 `示例市` 及 `cases-86.json:1244` 的 `示例` 前綴；透過 `STOP_NOUN_HEAD`（含 `地方`）與 `PICKUP_ROLE_NOUN`（不含 `目前位置`）／`DROPOFF_ROLE_NOUN` 共用 `上車點`、`下車點`、`上車處`、`下車處`、`出發點`、`上車的地方`、`下車的地方` 等角色名詞，並透過共用 `STOP_LINK_PARTICLE`（涵蓋 `要在`、`是要在`、`打算在`、`安排在` 等連接詞，不含 `到`/`去`）與按分句彙整的 `stopRoleFlags`（`clauseMeta`）先以明示角色約束單一地點衝突；`PICKUP_ACTION_RE` 收緊為明確接客動作（排除 `直接`、`接送`、`接單`、`轉接`、`下載` 等複合詞及 `載到`/`載去`，保留 `接您`/`接你`/`接客`/`接人`/`直接接您上車`/`接一下` 與 `載客`/`載您`），`DROPOFF_ACTION_RE` 同步涵蓋 `(?:送|載)(?:您|你|乘客)?(?:到|去)`；`WH_PLACE` 改以明確地點尾詞（`WH_PLACE_EXPLICIT`，含 `哪個上車點`／`哪個下車點`，並支援行政區與路段問法如 `哪一區`／`哪個區`／`哪區`／`哪個行政區`／`哪一行政區`／`什麼區`／`行政區`／`地區`／`區域`／`哪一段路`，排除 `區別`／`區分`／`區間`／`區隔`）或受限的裸「哪」lookahead（`WH_BARE_PLACE_LOOKAHEAD`）取代可選尾詞，僅地點問句可按接送動作選址，絕不讓「哪一天」「哪一個時段」「哪一種車」「哪位司機」「哪一位乘客」「哪個地標」「哪一站」「哪個城市」誤匹配；`districts` 與 `streets` 檢查同步排除含 `甚` 之疑問詞並將 `行政區` 列入白名單，避免誤判 `correct`。`scanWhPlaceAsks` 另回傳已解析問詞區間 `resolvedSpans`；`pickupNonWhPlaceCueRe`、`dropoffNonWhPlaceCueRe` 與 `jointRouteWhRe` 透過 `SAFE_WHAT_FOLLOW`／`SAFE_PICKUP_WHAT_FOLLOW`／`SAFE_DROPOFF_WHAT_FOLLOW` 收緊「什麼／甚麼」後綴並改用 `matchAll` 逐句收集已解析區間；配合 `partyWhRe`、`explicitTimingWhRe` 與含出發動詞時才計入的 `dateTimeslotWhRe`，凡句內仍有任何未被覆蓋之 `OPEN_WH_TOKEN_RE` 開放問詞（`hasUnresolvedOpenWh`），即在選檔前一律轉 `pardon`，避免退回已陳述欄位或只答雙站問句之另一端，亦不誤觸 `branch_limit`。此外，透過整句錨定的開放問句驗證（`stripOpenWhFrame`、`OPEN_PARTY_SCHEMAS`／`isOpenPartyClause` 驗證總乘客數並涵蓋「乘客人數是多少」等問法，`OPEN_TIMING_SCHEMAS`／`isOpenTimingClause` 分離本次乘客出發時間與司機接客時間（移除司機與一般出發動詞的任意搭配，僅允許司機搭配 `來接您`／`接乘客`／`讓您上車`／`等您上車`／`派車` 等接客動作，`DEP_VERB_RIGHT_RE` 同步納入 `來`/`去`/`過來`），並於 `scanWhPlaceAsks` 以 `WH_PLACE_FRAME_LEAD_RE` 保留主詞與行程修飾後，透過整句錨定的乘客左側白名單（`ANCHORED_PASSENGER_ORIGIN_LEFT_RE`、`ANCHORED_PASSENGER_LOC_LEFT_RE`、`ANCHORED_PASSENGER_DIR_LEFT_RE`、`ANCHORED_PASSENGER_STRONG_DROPOFF_LEFT_RE`、`ANCHORED_PASSENGER_PRE_PICKUP_LEFT_RE`、`ANCHORED_PASSENGER_PRE_DROPOFF_LEFT_RE`，含 `WH_TAXI_RIDE_VERB` 排除步行／捷運等非叫車動作，並追蹤前一段 `prevFollowEnd` 與尾段 `afterFollow`／`coveredEnd`）及獨立的司機接客／送達白名單（`ANCHORED_DRIVER_SERVE_LEFT_RE`、`ANCHORED_DRIVER_CARRY_DROPOFF_LEFT_RE`、`STRICT_DRIVER_WH_PICKUP_FOLLOW_RE`、`STRICT_DRIVER_WH_DROPOFF_FOLLOW_RE`）核實主詞、行程範圍、動作與完整後續；非 WH 地點問句（`pickupNonWhPlaceCueRe`／`dropoffNonWhPlaceCueRe`）同步以 `matchAnchoredNonWh` 錨定左側與尾段，移除未錨定之 `jointRouteWhRe` 並於 `c.asksRoute` 判定後檢查 `!c.asksRoute && c.wh.ambiguous`；是非問句（`POLAR_PICKUP_SCHEMAS`／`POLAR_DROPOFF_SCHEMAS`）同步拆出 `POLAR_PASSENGER_SUBJ_MODAL` 與 `POLAR_DRIVER_SUBJ_MODAL`／`POLAR_DRIVER_PICKUP_POST_ACTION`／`POLAR_DRIVER_DROPOFF_POST_ACTION`；第 2 步新增序數乘客 `第(\d+|...)位/名/個人` 不為 1 轉 `correct` 守衛；故「第二位乘客」「上次／回程」「司機從哪裡出發／司機幾點出發」「走到哪裡」等無依據或矛盾問句一律停止並走 `pardon`／`correct`，同時保留「司機要到哪裡接您」「希望司機幾點來接您」「這次從哪裡上車」「上下車地點在哪裡」等有效正例；進一步於 `ANCHORED_DRIVER_SERVE_LEFT_RE`／`POLAR_PICKUP_SCHEMAS` 移除司機起點介詞（`從`/`由`）並收緊 `STRICT_DRIVER_WH_PICKUP_FOLLOW_RE`／`STRICT_DRIVER_WH_DROPOFF_FOLLOW_RE`／`OPEN_TIMING_DRIVER_PICKUP_VERB`／`POLAR_DRIVER_PICKUP_POST_ACTION`（排除 `過來`/`過去`/`來`/`去` 與泛指 `接客`/`載客`/`接人`/`接乘客`/`各位`/`大家`/`走`），拆出 `STRICT_PASSENGER_ORIGIN_FOLLOW_RE`、`STRICT_PASSENGER_PICKUP_FOLLOW_RE`／`STRICT_SERVICE_PICKUP_FOLLOW_RE`、`STRICT_PASSENGER_DROPOFF_FOLLOW_RE`／`STRICT_SERVICE_DROPOFF_FOLLOW_RE`（配合 `WH_HAS_EXPLICIT_PASSENGER_SUBJ_RE` 與 `matchAnchoredNonWh`）及 `OPEN_TIMING_NO_PASSENGER_SUBJ_LEAD`／`NO_SUBJ_MODAL`／`POLAR_NO_SUBJ_MODAL`，並自 `PICKUP_ROLE_NOUN`、`PRE_PICKUP_WH_CORE`、`PICKUP_NON_WH_CORE`、`OPEN_TIMING_DEP_VERB`、`DEP_VERB_STR`、`DEP_VERB_LEFT_RE` 移除 `接客`/`載客`，使司機來處帶接客目的（如「請問司機從哪裡過來接您」）及乘客另接他人（如「請問您要去哪裡接人」「請問您幾點去接客」「您在松壽路二十號接客對嗎」）皆轉 `pardon`／`correct` 而不誤播或誤報 `branch_limit`；並以 `CONFIRM_FRAME_PREFIX` 取代 `AFFIRM_LEAD`／`POLAR_LEAD` 中被獨立剝離的「我／這邊／先／再／幫您／跟您」（同步補齊 `BARE_CONFIRM_CLAUSE_RE` 之 `們`/`為您`/`為你`），確保「我現在出發對嗎」「我去南港軟體園區二期對嗎」不誤歸 `affirm`／`timing`／`dropoff`，同時保留「我跟您確認一下，您在松壽路二十號上車對嗎」等正例；進一步拆分 `STATED_PASSENGER_PICKUP_PREFIX`／`STATED_SERVICE_PICKUP_PREFIX`、`ANCHORED_PASSENGER_PICKUP_NON_WH_PREFIX_RE`／`ANCHORED_PASSENGER_DROPOFF_NON_WH_PREFIX_RE`（`STATED_SERVICE_PICKUP_PREFIX` 僅限 `您|你` 且不得前接 `WH_PASSENGER_SUBJ`），將 `接一下` 自 `STRICT_PASSENGER_PICKUP_FOLLOW_RE` 移入 `STRICT_SERVICE_PICKUP_FOLLOW_RE`，並於 `ANCHORED_DRIVER_CARRY_DROPOFF_LEFT_RE`、`STRICT_*` 與 `POLAR_*` 排除泛指 `乘客` 受詞（保留 `PICKUP_ACTION_RE`/`DROPOFF_ACTION_RE` 對調攔截與「接到您後」「司機接到您後要載您到哪裡」等正例），同時保留 `OPEN_WH_LEAD_RE` 內之 `您|你|要|想` 並拆離 `OPEN_TIMING_PASSENGER_*`、`OPEN_TIMING_SERVICE_*`、`OPEN_TIMING_DRIVER_*`（將 `派車|接送` 移出乘客動詞，並自司機／服務接客時間排除 `預計|預估|大概|大約|最晚|最慢|會|能|可以` 等預測／期限詞），使「請問您接到乘客後要去哪裡」「請問司機預計幾點會來接您」「請問司機最晚幾點會來接您」轉 `pardon`／`correct` 而不誤播 `dropoff`／`timing` 或誤報 `branch_limit`；移除未錨定之 `partyWhRe`／`explicitTimingWhRe`／`dateTimeslotWhRe` 與 `hasUnresolvedSubstantiveClause` 的 `!hasAnyOpenAsk` 豁免，避免帶未驗證後續動作或實質子句之開放問句誤播 `party`/`timing`/`pickup`/`dropoff` 或誤報 `branch_limit`）、裸欄位提問規則（`barePickupPromptRe`／`bareDropoffPromptRe`／`bareRoutePromptRe`／`jointRouteWhAskRe`／`barePartyPromptRe`／`bareTimingPromptRe`）與整句是非命題規則（`isPolarB01Clause`、`stripPolarFrame`、`POLAR_PICKUP_SCHEMAS`／`POLAR_DROPOFF_SCHEMAS`／`POLAR_PARTY_SCHEMA`／`POLAR_TIMING_SCHEMAS` 與 `IMMEDIATE_CHOICE_PROPOSITION_RE`），取代原本對單一子句內主語名詞、地點／出發詞或「一位乘客」的寬鬆子字串放行（不再於 `resolvesAnyB01` 計入 `statedParty`／`statedPickup`／`statedDropoff`／`statedTiming`）。凡帶或不帶「請問」的是非問句、裸欄位主語或未解析實質子句（`hasUnresolvedQuestionClause`、`hasUnresolvedSubstantiveClause`，僅豁免整輪 `explicitFullRepeat` 及純確認／禮貌應答／客服安排確認尾句），或含未解析開放問詞／開放問詞混搭是非問句（`WH_CONFLICT_POLAR_RE`、`immediateTimingPolarClauseRe`），即使前句或同句已陳述人數、起點、終點或即時出發，亦一律轉 `pardon` 而不得代答或誤觸 `branch_limit`（如「請問您一個人需要幫忙嗎」「您一個人需要幫忙嗎」「請問您的上車地點方便停車嗎」「請問您的目的地方便停車嗎」「請問您現在出發需要幫忙嗎」「請問一位乘客是您自己嗎」皆轉 `pardon`；明確缺項如「需要協助上車嗎」仍維持 `needs` 阻擋）；同時保留有效整句是非問句（如「請問您一個人嗎」→ `party`、「請問您在松壽路上車嗎」→ `pickup`、「請問您去南港嗎」→ `dropoff`、「請問您現在出發嗎」→ `timing`、「請問您要去南港軟體園區二期我直接幫您安排對嗎」→ `dropoff`）、裸欄位提問（如「請問您的上車地點」→ `pickup`）與多輪精確確認。當同時出現前句陳述與明確新問句（`hasExplicitNewQuestionClause` 或 `hasAckRestatement`）時，僅以真正被問之 `questionClauses` 判定 `statedClauses`（保留雙站協調確認如「在松壽路二十號上車，南港軟體園區二期下車對嗎」）。`variants` 補齊 `协/额/项/据/携/辅`，否定剝離同步支援 `AB不AB`（避免「方便不方便」誤落 `correct`）。已知欄位陳述句（`isAck`）亦不納入無明示問項時的 `statedPickup`／`statedDropoff` 回填（仍保留 Step 2 的矛盾地址 `correct` 檢查，且確認句仍檢查原始 `openWhCue`）。`scanWhPlaceAsks`、`sliceFollowSegment` 與 `classifyFollowAction` 改依同一問項內的有界後續動作判定地點角色（涵蓋 `比較方便接您`、`才能接您上車`、`方便您上車`、`方便您下車` 等間隔詞；`STRONG_DROPOFF_PRE_RE` 涵蓋 `上車後要去哪裡` 與 `從<地點>出發要去哪裡` 避免被後句覆蓋為 `pickup`，遇相反接客動作或非語氣詞之殘留尾詞則保守轉 `pardon`；並透過 `AGENT_REMARK_BOUNDARY_RE`（含 `AGENT_REMARK_TIME_LEAD`、`AGENT_REMARK_DRIVER_SUBJ` 與主詞前負向回看，涵蓋獨立陳述之「司機會來接您」「稍後會有司機來接您」「我會找司機來接您」「我會請司機來接您」，同時保留「讓司機來接您」「等司機來接您」「司機會比較方便接您」）、`NEW_QUESTION_BOUNDARY_RE`、`PARTY_QUERY_BOUNDARY_RE` 與 `NEW_STOP_ROLE_NOUN_RE` 在客服後續說明、新問項、人數問項或新地點角色名詞前切斷，同時保留 `哪個上車點`／`哪個下車點`，並將 `WH_PLACE` 擴充至 `哪條路`／`街`／`大道` 等路名問法、排除 `路線`／`路程`／`路況`），遇 `司機要到哪裡`／`到哪裡比較方便`／雙向衝突、`路口` 等方位修飾，或方向性「到／去＋哪」後出現非語氣詞之殘留歧義尾詞（`SAFE_BARE_DIRECTION_FOLLOW_RE`，例如辨識成「哪條路上上去」／「哪條路上」／「哪裡上去」）則保守回 `pardon`；`splitClauses` 區分 `listen.py` 句中換行停頓、無標點已陳述欄位後之新子句（`splitAfterStatedField` 處理無標點且無 `請問` 的人數／即時／起點／終點陳述接續新問句，排除單句確認、修飾詞、雙站路線與抵達時間子句）、無標點句中 `請問` 新問項、問句結尾 `呢`（`splitAfterQuestionNe` 僅在該子句含問詞或後句為明確新問句起首時切斷，保留主題標記「請問司機呢要到哪裡」）、已知欄位確認陳述句尾 `了`（`splitAfterAckLe` 呼叫 `isAcknowledgedFieldClause`，切開無標點且無 `請問` 之「好的我知道您的上車地點了您要去哪裡」「上車地址我知道了目的地是哪裡」，同時排除問詞、疑問／請求詞、意欲助動詞如「我想知道」、不確定詞與否定如「我不知道／還沒記下來」）與客服後續說明（保留 `嗎`／`對不對`／`呢` 等句末界線、無標點句中 `請問` 切句，以及非懸空句尾接新問句起首／`AGENT_REMARK_BOUNDARY_RE`／時間／人數／角色名詞時的切句，合併句中懸空停頓與單純問答語氣詞），讓多行辨識文字保持問詞／地名與動作連貫且不把後續說明綁到前一問詞；`hasSwappedStopRole` 的 `nextFieldRoleAskRe` 支援可選開頭敬語與所有格，涵蓋 `搭車`/`乘車`/`坐車`/`搭乘` 與正反問角色型式，僅在有實際下一欄證據如後續地點標籤或明確開放問句時才將相鄰動作當標籤，絕不把句尾 `是嗎`/`是不是`/`是否` 當成下一欄，同時攔截倒裝等式對調與「到南港讓您上車／等司機來接您／等司機」等對調，保留方向一致正例含無標點聯合起訖）／錯人數（排除「哪／這／那／每／任」前綴避免誤判 `哪一位`）／一般命題否定與量詞矛盾（先剝離 `unclearCue`、`不好意思`/`沒錯`/`有沒有` 及 `A不A`／`AB不AB` 正反問後檢核 `[不沒]`、`並非`、`超過`、`一位以上` 等）／改動與取消語意／預約（排除 `現在還是預約` 即時選擇，涵蓋「預約哪一天上車」「預約哪天出發」「預約幾點上車」）或指定鐘點宣稱 → `correct`（判定前保留中文原始數字以 `foldText` + `parseZhInt` 解析）、接客地點用語（`hasOpenPickupAsk` 結合 `wh.pickup`、`pickupNonWhPlaceCueRe` 與 `pickupBareNounRe`，排除 `isAck` 已知欄位陳述句，並收緊 `幾號` 須帶門牌／路名／地點角色上下文避免「幾月幾號上車」誤作門牌，保留「松壽路幾號上車」「上車地址是幾號」「上車的門牌幾號」「從哪上車」，如「請問司機要到哪裡讓您上車」「好的我知道目的地了請問上車地點」）→ `pickup`、下車地點用語（`hasOpenDropoffAsk` 同樣結合 `wh.dropoff` 與 `dropoffNonWhPlaceCueRe` 並排除 `isAck` 已知欄位陳述句，如「好的我知道您的上車地點了請問您要去哪裡」「上車地址我知道了，請問目的地是哪裡」「您的上車地點我已經記下來了，請問您要去哪裡」）→ `dropoff`、已述「一位乘客」不阻擋其他明確新問項（`hasPartyAsk` 僅在 `hasOpenPartyAsk`、`hasPartyQuestionClause` 或無其他明確新問項時才計入 `statedClauses` 內的 `statedParty`，且 `partyMentionRe`/`partyQuestionRe` 排除 `哪一位` 等指示詞，保留「好的，一位乘客對嗎」→ `affirm`、「請問幾位乘客要去哪裡」與「請問一位乘客在松壽路二十號上車對嗎」→ `pardon`）、聯合起訖與雙向問句（如「請問您的上下車地點」「請問您的上車地點和目的地」「請問您哪裡上車要去哪裡」「您從哪裡出發到哪裡」及「起訖點」，且 `hasJointRouteAsk` 排除 `isAck`）→ `route`（缺檔保持 `missing_branch_audio`）、明確出發時間與出發日期時段問句（`DATE_TIMESLOT_TOKEN` 含 `哪一天`/`哪天`/`哪一個時段`/`幾月幾號`，僅於具出發／上車／搭車動詞時經 `c.hasDateTimeslotWithDep` 回已知即時出發；無出發動詞或下車日期時段則轉 `pardon`；如「請問您要在哪一天上車」「請問您要哪天出發」「請問您要在哪一個時段搭車」「請問您是幾月幾號上車」「請問您幾點出發到南港」「請問您現在需要叫車嗎」）→ `timing`（即時時間副詞受 `statedClauses`、`openWhCue`、`AGENT_REMARK_START_RE`（排除「我馬上幫您叫車」「司機會馬上接您」等陳述式客服說明）與 `immediateTimingPolarClauseRe` 守衛，辨識 `現在要出發嗎要去哪裡`／`現在要出發對不對要去哪裡`／`是不是現在要出發要去哪裡` 與 `現在在哪裡我馬上幫您叫車` 等複合問句為 `pardon`）、多欄位同時詢問、人員身分問句（`asksPersonIdentity` 涵蓋 `誰`、`哪位`、`哪一位`、`哪個司機`、`哪一個乘客` 等，避免誤套 `pickup` 或 `party`）、無出發動詞之日期／時段問句、抵達時間或期限（`asksArrivalTime` 納入 `DATE_TIMESLOT_TOKEN`、`日期`、`時段` 與非門牌 `幾[號日]`，如「請問您計劃哪一天下車」「請問您幾號下車」「請問您哪一天到達南港」，並跨分句記憶先前目的地 `seenDestClause`）、車程/距離/車資/路況、乘客子群體、無法確認的方位修飾、僅詢問現址的無角色地名問句或現址名詞（`asksCurrentLocation` 涵蓋 `目前位置`/`現在位置`/`當前位置`/`所在地`/`現址`）或僅含時間副詞的開放問句 → `pardon`，不以出發時間、目的地、總人數或原單重述代答，亦不將現址澄清歸為 `pickup`、`affirm` 或 `repeat`。只有明確要求完整重述（如「請再說一次完整需求」）才可重播 `utt_b01_01`（受次數上限約束）；即使緊接原單，單說「請再說一次」也一律轉 `pardon`，不得重播原訂單。多輪核對先經上述矛盾／改動／方位修飾閘門，再排除不清楚或未聽懂語句、開放式追問與選擇題，並以 `AFFIRM_PICKUP_SCHEMAS`／`AFFIRM_DROPOFF_SCHEMAS` 要求明確角色或方向／動作及 `isExactAffirmativeProposition` 要求整句完全符合單一、無修飾、肯定之精確 B01 命題；任何模糊、多餘子句、現址澄清或修飾語一律轉 `pardon`，僅明確且一致的封閉式核對才可歸 `affirm`（維持無音檔拒絕，絕不得觸發確認）。覆誦後 `intent` 為 `affirm`、`yes`、`unclear` 或未指定時一律選用 `unclear` 非確認語音，絕不選 `utt_b01_02`。進一步於選檔與計次前補齊整輪行程與乘客歸屬檢查（`hasOutOfScopeTrip` 攔截 `回程`/`返程`/`來回`/`下一趟`/`上次`/`昨天`/加叫多叫/第二趟等而不誤傷 `再一次`、`再次` 或裸 `另外`；`hasOutOfScopePassenger` 攔截 `另一位`/`其他乘客`/`別人`/`他人`/`朋友`/`同事`/`家人` 等且位於 Step 1 `contact`/`needs` 之後以保留 `幫朋友叫車` 與 `其他需求`；Step 2 擴充多車數量與明日／明早／今晚等未來時間，非即時選擇之 `預約`/`預定` 一律轉 `correct`），並將 `isAgentRemarkConfirmClause`、`scanWhPlaceAsks`、`matchAnchoredNonWh`、`POLAR_AGENT_REMARK_TAIL_RE` 改為整句錨定且僅相容 B01 當前即時單趟之客服／司機說明白名單（`COMPLETE_B01_AGENT_REMARK_RE`／`COMPLETE_B01_AGENT_REMARK_CONFIRM_RE`），將 `isAcknowledgedFieldClause` 移除 `.{0,16}` 萬用字元並改為整句錨定之 `ACK_AFTER_FIELD_RE`／`ACK_BEFORE_*_RE`，杜絕未列詞之跨行程客服備註（如「我幫您安排共乘」）或跨行程已知欄位陳述（如「我已經記下您回程的目的地了」）在分句與選檔階段被豁免而誤播 `pickup`/`dropoff`/`timing`/`party` 或誤觸 `branch_limit`。
[policy.nextTurn](../provider/full-booking/policy.mjs) 只用於首輪 `request` 與覆誦後作答的閘門及分支，一般追問的上限（`maxTurns`、`pardonLimit`、同分支 3 次）由本模組按實際 `questionBranch` 計次，不使用 DEV-4 的句子。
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
