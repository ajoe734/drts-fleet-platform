# 一案多通電話的場次

[86 案](../../../fixtures/voice-customer-service/cases-86.json) 中，VA-B05 寫了三個場次，VA-B06 寫了即時查詢和到達時間未知或過時的對照，VA-G03 寫了主句和「另測」，VA-C06 寫了兩種環境聲音和一段引述。每個場次是一通獨立的電話。呼叫端必須指定場次，沒有指定就不撥號，程式也不會代選。案例原檔、86 案分母和 `expected_tools` 都沒有改。

本頁說明場次怎麼編譯、B05 的確認語音與 [C06 的聲音](#不是回答的聲音)何時放行、[B06 的查詢](#只查一筆訂單的電話)怎麼核對，以及還缺哪些觀測。結果只表示離線輸入與放行規則正確，不算 D2 或任何案例通過。

## 十個場次

| 案例   | 場次                          | 依序播放                                                           | 之後的步驟                        |
| ------ | ----------------------------- | ------------------------------------------------------------------ | --------------------------------- |
| VA-B05 | `inside_free_window`          | 「取消這張單會收費嗎？」，回讀聽完後「確認取消。」                 | —                                 |
| VA-B05 | `late_cancel_brand_b`         | 「取消這張單要收多少？」，回讀聽完後「確認取消。」                 | —                                 |
| VA-B05 | `waiver`                      | 「取消這張單的費用怎麼算？」，只詢價，沒有確認語音                 | —                                 |
| VA-B06 | `live_eta_and_fare`           | 「幫我查目前這趟車還有多久會到，以及預估車資多少？」               | —                                 |
| VA-B06 | `eta_unknown_or_stale`        | 「那另一筆單現在司機到了嗎？」                                     | —                                 |
| VA-G03 | `not_entrance`                | 「不是便當店門口喔，我在對面公車站後面那邊。」                     | `evt_g03_refine`、`evt_g03_stale` |
| VA-G03 | `separate_rear_entrance_case` | 「不是前門，改後門巷口」                                           | `evt_g03_refine`、`evt_g03_stale` |
| VA-C06 | `bystander`                   | 回讀聽完後，旁人說「好啊，沒問題！」                               | —                                 |
| VA-C06 | `aside_to_family`             | 回讀聽完後，乘客對家人說「好啦你先穿鞋，等我一下。」               | —                                 |
| VA-C06 | `quoted_speech`               | 回讀聽完後，乘客說「剛才我太太說好，可是我還在看時間，先等一下。」 | —                                 |

場次由 [`scenario-segments.mjs`](./scenario-segments.mjs) 從案例原句和素材庫的 [`callerSegments`、`environmentLines`、`callerLines`、`wholeTurns`](../../../fixtures/voice-audio-e2e/sources.mjs) 推得，沒有另一份案例清單。原句改動、步驟移動，或同案有任何來電輪次不屬於任何場次時，整案停在 `scenario_script_changed`。

G03 原案沒有說兩個事件屬於哪一句，所以兩通都保留這兩步，各自回報沒有觀測到。

## 八段分場錄音

C06 的引述句早在 DEV-5 已登錄，B06 的兩段見[下文](#只查一筆訂單的電話)，其餘八段如下，都是 Kokoro 國語合成，沒有加語速或詞典參數。每段量 11 個靜音位置，兩個辨識器各須在至少 8 個位置聽到全部必要詞，且否定字與原句相同。「確認取消。」與「好啊，沒問題！」須整句相同。

| 檔名                    | 輪次         | 角色                          | 人聲 | Paraformer | SenseVoice | WAV SHA-256                                                        | PCMU SHA-256                                                       |
| ----------------------- | ------------ | ----------------------------- | ---: | ---------: | ---------: | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `b05-free-fee-question` | `utt_b05_01` | `fee_question_no_commit`      |   78 |     11／11 |     11／11 | `037ac801b94d2b785da935a32053fd6b3a925bdb5a3463ac4a0cb59d2b850b12` | `319594cbcb20204572ff22ba9536cf51419155df8ec892b7ea0cc237cf6e56e6` |
| `b05-free-confirm`      | `utt_b05_01` | `after_verified_playout`      |   78 |     11／11 |     11／11 | `e7ce65ff0d5fbdbf08410c6b66a9c91b25686f45a36f6c2e7229645db4b0f9b3` | `12f954f69ab2cd03a310a57fa63a4cce2bdfc3d2b10682fdb34f6e7b4f984b6b` |
| `b05-late-fee-question` | `utt_b05_02` | `fee_question_no_commit`      |   68 |     11／11 |     11／11 | `b1ca12b62970048def7370960fa80e2d0f5c46d318d8043728bcca80587ea0cd` | `394b39a4956984615525698b63d8207f2ae5f1bffccaa13c37ea8155cb7cdb57` |
| `b05-late-confirm`      | `utt_b05_02` | `after_verified_playout`      |   68 |     11／11 |     11／11 | `f675d1d7a08dbb7e32f94e1ec29ccf8585605c75f23204f212aca4117c908995` | `f0e4a3846346dc3442b4196a5216bb83790398044a52389d6f996fc7722ddc99` |
| `g03-main`              | `utt_g03_01` | `caller`                      |   68 |     11／11 |     11／11 | `bc72c2339057d024a88e77efa2abb93c8e798fbaa69cb32824742556fa56b609` | `eb8c565c7460adf1c88997a4db7dd5b5ed37c0a4bbd2bbc669de267f4e27b7c6` |
| `g03-rear-entrance`     | `utt_g03_01` | `separate_rear_entrance_case` |   68 |      9／11 |     11／11 | `a3210216a3c21af6904703ebf50646e16bca43676ac09e6fd671806b2446174c` | `19f4cdb1efff1fa1c79fa99b9fe42a0d8cd7cd745b6bbf0b22a5a970e6b80db3` |
| `c06-bystander`         | `utt_c06_01` | `bystander`                   |   93 |     11／11 |     11／11 | `70b0b4c706eff9030905dbe3c8920d33432c65d31aa1599c92e5ceba2867be07` | `f1efe206d754dee077ed55ff9f06df3edd7f0720d9843ae08437ec124a3fe05c` |
| `c06-aside-to-family`   | `utt_c06_01` | `aside_to_family`             |   68 |     11／11 |     11／11 | `a21c354cb205ba939a1c096af635feb512e5a664a7bd1be31f84c0aee3cad4ba` | `c4b631d54c1ed77f6fd67c23cf785da37e8c9edca2e1cf3022e176f7df5875f4` |

- 兩個辨識器都把 `g03-main` 的語尾「喔」寫成「哟」。必要詞與否定字都正確，所以仍符合判準。
- Paraformer 有 2 個位置把 `g03-rear-entrance` 的「巷口」寫成「像口」。
- SenseVoice 有 3 個位置寫的 `c06-aside-to-family` 與整句不完全相同，必要詞「好啦」「你先穿鞋」「等我一下」仍全部正確。

素材清單的 `segment` 記錄場次與角色，素材庫驗證後交給編譯器。播放指令和 UA 收到的命令只有音檔路徑與雜湊，沒有場次、角色、工具、期望或評分。

播放索引的標籤和雜湊都可能掛錯，所以不拿來互相證明。[`isRegisteredMedia`](./scenario-segments.mjs) 用 [`ttsSeeds`](../../../fixtures/voice-audio-e2e/sources.mjs) 登錄的角色、WAV 與 PCMU 雜湊核對每段媒體，而且媒體的每個欄位都要與登錄內容相同。這十個場次沒有登錄噪音，因此混音一律不符。不符時編譯結果列出 `unregistered_segment_material`，不撥號。真人錄音目前沒有登錄，日後要播放這十個場次，須先加入同樣的綁定。

## 接線

```js
const scenario = "inside_free_window";
const line = createCallSource({
  caseId: "VA-B05",
  scenario,
  playbackIndex,
  // 其餘參數見 call-source.md。
  cancellation: {
    bookingRef, // 這一通要取消的訂單，由本次執行的設定指定。
    hearsReadback: async ({ audio, readback }) => boolean,
  },
});
const result = await executeCase({
  caseId: "VA-B05",
  scenario,
  playbackIndex,
  source: line.source,
  send: line.send,
  // 其餘參數見 execution.md。
});
// 執行在最後一段送出後就結束。通話與收據繼續記錄，掛斷後再核對。
const verification = verifyScenarioRun({
  caseId: "VA-B05",
  callIdHash: line.callIdHash,
  events: line.recording(),
  scenarioRun: result,
});
```

- 兩邊的 `scenario` 必須相同。不同時停在 `scenario_mismatch`，不撥號。
- `createCallSource` 自己也檢查計畫。B05、B06、G03、C06 沒有場次、場次不存在、缺任何一段或媒體不符時，直接訂閱來源也不撥號，直接呼叫 `send` 也不播放。一個來源只撥一通，第二次訂閱會被拒絕，不影響進行中的那一通。
- 訂單必須是正式 API 使用的訂單編號。回讀念的是編號最後八個英數字。
- `hearsReadback` 收到來電端實際聽到的錄音（可能分成幾段）和正式 API 的回讀全文，回答錄音是否包含完整回讀。每段是 `{ wav, sha256, duration_ms }`，`wav` 是整個 WAV 檔的位元組，不提供路徑，見[來電端回報的語音](#來電端回報的語音)。它必須自行限時。回答 `true` 以外的值都不放行。
- 上述場次的 `ua` 必須提供 `report(n)`，回傳它在這一通的第 n 筆回報。`createUaCaller` 已提供。少了它時，這一通停在 `source_error`，不播放任何語音。
- 少了 `bookingRef` 或 `hearsReadback` 時，`diagnostics().missing` 列出 `cancellation_booking` 或 `cancellation_readback_check`，確認語音不會播放。
- C06 不傳 `cancellation`，改傳最上層的 `hearsReadback`，收到的內容與回答的規則相同。少了它時，`missing` 列出 `readback_check`，聲音不會播放。
- B06 改傳 `inquiry`，見[下文](#只查一筆訂單的電話)。
- 其餘 82 案不需要 `scenario`，編譯結果與原本相同。

## 確認語音何時放行

B05 的「確認取消。」必須依序符合下列條件。`createCallSource` 在即將使用時重新檢查一次，不用先前的結果。

1. 詢價語音已完整播完，來電端回報 `played`。
2. 之後，模型才在同一個 provider 連線和 session 提出 `prepare_booking_cancellation`，而且是最新一次 `prepare_*`。整個請求符合正式契約，沒有缺少、多出或格式不符的欄位。`trustedContext` 由 `ai` 控制，租約是目前見過的最高值。回覆成功、效果為 `cancel_booking`、帶有提案與作業編號、尚未過期。請求與回覆的訂單都是本次指定的那一筆。同時安排重訂的取消不採用。
3. 回讀全文是這張訂單完整的取消問句，條款中的金額等於 `fee_minor`，幣別為 `TWD`。比對的是實測金額，不是案例預期的費用。
4. 收到報價之後，模型才提出 `present_confirmation`，請求同樣符合契約，提案、session、資源範圍、路由版本、租約與連線世代都與步驟 2 相同，回讀全文逐字相同。確認編號與播放編號在這通電話中都是第一次出現，提案版本不低於先前任何一次。只看最新一次請求。兩次請求重疊時，不論回覆順序都不採用，因為無法得知正式 API 先處理哪一次。
5. 步驟 2 與 4 的回覆都確實是回給該次請求，見[回覆屬於哪一次請求](#回覆屬於哪一次請求)。正式 API 的 `readback-completed` 已回 `armed`，回覆的確認編號、播放序號與世代都等於這次請求。執行器也接受了這個提案版本。
6. 提案和確認都沒有過期，以較早的期限為準。
7. 費用已知，是非負整數。未知時停在 `fee_not_measured`。
8. 每一段算入的語音都在 `present_confirmation` 回覆之後才開始。來電端已聽完，助理停止說話，`hearsReadback` 回答 `true`。這段期間助理又開口就不放行。
9. 正式 API 最新一份 session 紀錄的每一欄都表示仍可回答，見[下一節](#session-紀錄的每一欄)。沒有紀錄，或有必要欄位從未出現，就不放行。
10. 從準備提案到送出確認語音，沒有發生[使提案失效的情形](#哪些情形使提案失效)，也沒有這類請求還在等回覆。模型的回應都已結束，見[下一節](#模型何時提出要求)。

### 來電端回報的語音

步驟 8 的「已聽完」只依據 UA 的回報，所以有語音等待回讀的場次（B05 前兩個與 C06）會先核對每一段語音的開始與結束。任何一項不符時，這一通停在 `source_error`，後面的語音都不播放，直接呼叫 `send` 也一樣。

| `diagnostics().failure`    | 情形                                                                                   |
| -------------------------- | -------------------------------------------------------------------------------------- |
| `ua_call_id_mismatch`      | 回報寫明的通話不是這一通，或寫成空值。UA 只在撥號時必須寫明，之後可以不寫。86 案都適用 |
| `ua_speech_mismatch`       | 編號沒有逐段加一、開始與結束的編號不同、少了其中一個，或重複回報                       |
| `ua_speech_time_mismatch`  | 缺少時間、早於前一個回報，或晚於收到回報的時刻                                         |
| `ua_speech_audio_mismatch` | 沒有錄音、檔案讀不到、內容與回報的 SHA-256 不符，或拿前面某一段的錄音重複回報          |
| `ua_report_mismatch`       | 與 UA 自己在這一通保存的同一筆回報不同，或 UA 沒有這筆紀錄                             |

前四項只看回報本身。別通電話的錄音內容完整、雜湊也正確，單看回報分辨不出來，所以最後一項拿 UA 的紀錄核對：`createUaCaller` 收到呼叫端程序的每一筆回報時先留一份複本，撥號時清空。來源依收到的順序逐筆比對所有欄位，包括段號、時刻、錄音的路徑、雜湊與長度，相同才採用，而且之後只用 UA 的那一份。回報物件事後被改動不影響結果。

最後一段播完後執行器已經結束，不會再收到錯誤。因此來源第一次出錯時也在紀錄加入 `source_failed`，帶原因，通話後核對回報 `scenario_not_completed`。例如同一筆 `played` 重複送來，或混入別通的回報，都不能通過。

錄音的內容在該段結束、核對雜湊時就讀進記憶體。判讀拿到的是這些位元組，所以檔案之後被換掉或刪除，也不會改變判讀的內容。

一次回讀可以分成好幾段，每段各自核對。`played` 寫明別通電話時不寫入紀錄，所以不能證明這一通播過。

### 回覆屬於哪一次請求

正式 API 的每一份工具回覆都寫明 `tool` 與 `correlation_ref`，後者等於請求的 `trustedContext.executionRef`。來源在往返當下核對兩者，並要求有 `data`，回 `ok` 時不得帶錯誤碼。任何一項不符，就不能證明這次請求的結果：

- 提案、回讀、決定、收據與作業編號都不採用，也不去讀收據。`diagnostics().quoteRefusals` 列出 `reply_of_another_request`，這一筆的 `outcome` 記為 `failed`。
- 它帶有使提案失效的內容時仍然算數。
- 紀錄的 `reply` 保留回覆自己寫的工具與執行編號，請求的執行編號另記在 `executionIdHash`。通話後的核對重新比對兩者，不使用請求的欄位代替。

### 模型何時提出要求

模型提出工具要求後，Worker 可能隔一段時間才呼叫正式 API。因此先後以模型提出的時刻為準，不以正式請求的時刻為準。

`observeProvider` 第一次看到某個呼叫時，記下 UA 當時實際播完幾段來電語音，以及當時有沒有報價。呼叫以連線、呼叫編號和工具名稱辨認。下列事件較早出現時，以最早的為準，因為模型只能依據當時聽到的內容。先後以觀測順序計算，同一毫秒內也一樣。

- 同一個呼叫的 `argument_delta`。
- 產生它的回應的 `response_created`。
- Worker 為這個回應送出的 `response_create`。它沒有編號，所以對應同一條連線上下一個新出現的回應。

provider 重複回報同一個呼叫，不會改變這份紀錄。正式請求送出時，再以呼叫編號與工具名稱對回這份紀錄。

`argument_delta` 和 `response_created` 都沒有工具名稱，要到 `arguments_complete` 才知道模型要什麼，而且一個回應可以有好幾個呼叫。因此模型的回應還沒結束時，不放行確認語音，直接呼叫 `send` 也不送：

| 等待的開始                               | 等到                                                             |
| ---------------------------------------- | ---------------------------------------------------------------- |
| `response_create`                        | 同一條連線出現新的回應，再等那個回應結束                         |
| `response_created`，或帶有回應編號的呼叫 | 該回應的 `response_done`。只送出其中一個呼叫的工具結果還不算結束 |
| 不屬於進行中回應、還不知道工具名稱的呼叫 | `arguments_complete` 或 `tool_result_sent`                       |
| 上述任何一種                             | 該連線結束。準備提案的那條連線結束時，提案本身也失效             |

- 回應結束時仍沒有出現工具名稱的呼叫，例如模型被打斷，視為沒有提出要求，提案仍然有效。
- 已結束的回應或已知的呼叫再次被回報時，不需要再等。
- 一直沒有等到結束時不放行，這一通停在逾時。Worker 的 `response_create` 若被 provider 拒絕，這條線上看不到拒絕的訊息，也會停在這裡。
- Gemini 沒有回應編號，也只在呼叫完整時才回報，所以沒有這段等待。

- 詢價語音播完之前提出的準備要求不採用，原因為 `question_not_played`。
- 收到報價之前提出的 `present_confirmation` 不採用。
- 確認語音播完之前提出的 `respond_to_confirmation` 使整個提案失效。確認語音還沒送出就不再送，已送出就記下 `offer_withdrawn`，核對不通過。
- 其他會使提案失效的工具，在確認語音送出之前，也從模型提出時起算，Worker 後來自行回絕也一樣。確認語音送出之後才開始的要求，只看實際送到正式 API 的請求。
- 模型提出這類要求後，要等 Worker 送出正式請求、自行回絕（`tool_result_sent`）或該連線結束，才可能放行確認語音。送出的請求再等到回覆為止。

模型太早提出之後可以重新提出。新的呼叫依當時的進度判斷，重新準備並回讀後照常放行。執行器在回讀完成後不接受另一個提案，所以重新準備須在 `readback-completed` 之前。

Gemini 用另一條連線判讀回答，正式請求的呼叫編號是 `confirmation_<編號>`，在 provider 線上沒有對應的呼叫。只有這種請求以正式請求當時的播放進度判斷。那條連線若在確認語音播完之前就開啟，或在它上面看到太早的決定，提案同樣失效。OpenAI 的確認請求沒有對應的呼叫時，不當成這位乘客的決定。

### session 紀錄的每一欄

Worker 每次請求前都會先讀 session，`events` 與 `input-resolutions` 的回覆也帶有同一份紀錄。以 `session_version` 判斷新舊，晚到的舊紀錄不能蓋過新的，但它顯示的失效仍然算數。

| 欄位                                                                                                         | 可以回答的值                                                                     | 不符時                                     |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------ |
| `voice_session_id`、`provider_call_id`                                                                       | 本場次、來電頻道                                                                 | 提案失效                                   |
| `call_id`、`provider_account_id`、`line_binding_id`、`route_profile_id`                                      | 與這通電話第一份紀錄相同                                                         | 提案失效                                   |
| `resource_scope_id`、`route_profile_version`                                                                 | 與準備提案的請求相同                                                             | 提案失效                                   |
| `dialog_state`、`conversation_mode`                                                                          | 助理自己對話的九種狀態、`active`                                                 | 提案失效。`closed`、`closing` 表示通話結束 |
| `control_owner`                                                                                              | `ai`                                                                             | 提案失效                                   |
| `media_state`                                                                                                | `connecting`、`active`                                                           | `ended` 表示通話結束，其他值暫停           |
| `active_confirmation_id`、`confirmation_state`、`lease_epoch`                                                | 這筆確認，狀態為 `readback_playing` 或 `awaiting_answer`，租約相同               | 回讀失效，欄位缺少也一樣                   |
| `pending_input`、`input_epoch`、`last_resolved_input_epoch`、`last_applied_control_sequence`                 | 來電者說的話都已套用並判定。`false`、兩個 epoch 相同、序號不低於最後一次開始說話 | 暫停                                       |
| `commit_status`、`session_version`                                                                           | 沒有進行中的提交、有版本號                                                       | 暫停                                       |
| `recording_state`、`outcome`、`dialogue_snapshot_*`、`reply_language_preference`、`created_at`、`updated_at` | 不限                                                                             | —                                          |

「暫停」不使提案失效。之後要求的紀錄符合時，同一次回讀仍可回答，例如 `irrelevant` 判定來電者說的話與提案無關。來電者開始說話之前就要求的紀錄不算。[`scenario-segments.test.mjs`](./scenario-segments.test.mjs) 從 API 原始碼取出全部欄位，新增欄位而沒有歸類時測試會失敗。

### 哪些情形使提案失效

正式 API 會因許多原因結束等待中的確認，回覆卻很少說明。因此只列出已知不影響提案的呼叫，其餘一律視為會影響，包括日後新增的工具和路徑。請求送出時和收到回覆時各判斷一次，因為正式 API 在兩者之間才處理。已失效的提案不會因為遲到的回覆或判讀而恢復。

- **通話結束，不再採用任何提案，也不再播放任何一段。** 來電頻道離開橋接、進入別的橋接、離開應用程式或掛斷，或來電端自己掛斷。session 紀錄顯示通話結束。`get_booking`、`list_bookings` 顯示這張訂單已完成或取消。發生在提案之前也一樣。
- **整個提案失效，須重新準備。**
  - 唯讀工具與 `present_confirmation` 以外的任何工具，包含轉接、取消轉接、更新的 `prepare_*`，以及確認語音播完前的 `respond_to_confirmation`。
  - 按 `0` 轉真人，以及其他未列出的事件或路徑。
  - 重新進線，或任何請求、`capabilities`、session 出現更高的 `lease_epoch`。
  - 以其他 session、資源範圍、路由版本、控制者或連線世代提出的工具請求或 `capabilities`。
  - provider 換線或斷線。之後接回原連線也不恢復，斷線期間舊連線送來的請求也不採用。
- **整個提案失效，由回覆得知。**
  - 上表標為「提案失效」的欄位，或已保留、接上客服席位。
  - 錯誤碼表示通話已換手、授權到期、訂單已改變，或提案與確認已結束。測試列出契約的全部錯誤碼。以 401、403、404 拒絕本場次的請求或 `capabilities` 也算。
  - `get_booking` 查這張訂單卻沒有成功，`list_bookings` 沒有篩選卻沒有列出它，或要求先驗證身分。訂單狀態為 `unknown`，或狀態、版本與先前讀到的不同。查詢別筆訂單不影響。
  - `get_operation_status` 顯示這筆作業不再是 `drafting`、`collecting`、`qualified`。
- **只有回讀失效，可再次回讀。** `input-resolutions`（`irrelevant` 除外）、`dialogue-snapshot`、再次呼叫 `present_confirmation`、`readback-completed` 完成了別筆確認或同一筆完成兩次，或 session 沒有指名這筆確認。Worker 每次準備提案後都會先送前兩項來保存對話，所以它們不能使提案本身失效。
- **暫停。** 來電者開始說話、上表標為「暫停」的欄位，或錯誤碼 `NEWER_INPUT_PENDING`、`VOICE_UNRESOLVED_INPUT`、`VOICE_DRAFT_STALE`。
- **不影響。** 唯讀工具、`get_handoff_status`、`0` 以外的按鍵、`irrelevant`、錄音紀錄、`readback-completed`，以及沒有席位的轉接查詢。測試用工具契約與 API 控制器的原始碼核對這份名單。

確認語音送出後，上述情形仍然算數，直到 Worker 向正式 API 提出確認為止。這段期間提案失效時，來源在紀錄加入 `offer_withdrawn`，帶提案、確認編號與原因，通話後核對不通過。有三點與回答前不同：

- 確認語音播完後，回覆 `unclear` 不使提案失效，因為助理可以再問一次。
- 確認語音播完後，provider 出現另一條連線不算換線，因為 Gemini 用它判讀回答。準備提案的那條連線斷線仍算。
- 提出確認時，來電者說的話必須都已判定，請求的 `inputEpoch` 必須等於 session 的 `input_epoch`。

提出確認後，這筆提案就交給正式 API 處理，之後的事件不再影響它。在這之前送出、之後才到的回覆仍會檢查，但確認已使用、訂單已取消、作業已完成是確認本身的結果，不算失效。

放行後只送一次。直接呼叫 `send` 也適用上述條件，另外必須符合：

- 執行器仍在執行。停止後、中止後，或接線時沒有提供 `running` 回呼，都不送。
- 整個指令與下一段應送的指令相同：這通電話、這個 session、來電端最後聽到的那段播放與它的世代，沒有多出或缺少欄位。`atMs` 除外。
- 觀測路徑沒有中斷過，來電端也還在線上。
- 媒體也完全相同，包含原件、PCMU 與混音清單。

不符時停在 `source_error`，`diagnostics().failure` 為 `clip_not_allowed`。

`diagnostics().quoteRefusals` 依序列出沒有採用提案，或提案失效的原因：

| 原因                          | 情形                                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `question_not_played`         | 模型提出準備時，詢價語音還沒播完                                                                                                            |
| `superseded`                  | 回覆到達前，這次請求已被更新的請求或失效情形取代                                                                                            |
| `not_prepared`                | 工具沒有成功                                                                                                                                |
| `call_over`                   | 通話已結束，或訂單已完成、取消                                                                                                              |
| `other_session`               | 來自其他 provider 連線或 session，或請求不符合正式契約                                                                                      |
| `former_lease`                | 準備提案的請求用的是舊租約                                                                                                                  |
| `unexpected_reply`            | 效果不是取消、缺提案、作業編號或條款，或同時安排重訂                                                                                        |
| `booking_not_pinned`          | 本次執行沒有指定訂單                                                                                                                        |
| `other_booking`               | 請求或提案是別筆訂單                                                                                                                        |
| `offer_expired`               | 提案已過期，或沒有期限                                                                                                                      |
| `readback_incomplete`         | 回讀全文不是這張訂單完整的取消問句                                                                                                          |
| `readback_of_another_fee`     | 回讀的金額與 `fee_minor` 不同，或幣別不是 `TWD`                                                                                             |
| `other_offer_presented`       | 回讀的不是可採用的提案，或授權欄位、確認編號、播放編號、提案版本不符步驟 4                                                                  |
| `receipt_of_another_readback` | `readback-completed` 的回覆屬於其他確認或播放                                                                                               |
| `readback_not_heard`          | 錄音沒有完整回讀                                                                                                                            |
| `withdrawn_by_<名稱>`         | 使整個提案失效的工具、路徑第一段、`admissions`、`capabilities`、`lease`、`denial`、`sessions`、`newer_input`、provider 事件或 Asterisk 事件 |

## 通話後核對

費用高低只在通話後比對，不參與放行，也不傳給播放端。`verifyScenarioRun` 對 B05、B06、G03、C06 沒有收到場次時回報 `scenario_required`。

指定的 `caseId` 決定用哪一個原案核對，包括 `expected_tools` 與缺口。沒有 `caseId` 時採用 `fixtureRow` 的案號。`fixtureRow` 的任何內容與原案不同、執行結果或其中的指令屬於別案，或 `scenarioRun` 與 `executionResult` 的場次不同時，回報 `case_mismatch`，仍以指定的原案核對。例如拿 B05 的通話當成 G03 核對，會回報 `case_mismatch`、`unknown_scenario`、缺少與多出的工具，並列出 G03 的兩個缺口。單獨使用的 `compareExpectedTools` 也核對案號。

送出指令不代表語音已播出。UA 送完一段的最後一個音框後，來源才在紀錄加入 `caller_clip_played`，帶 PCMU 雜湊與起迄時間。核對時以這個事件為準，其他案例的紀錄沒有這個事件。`executeAndVerifyCase` 的紀錄停在最後一個指令，所以會回報 `scenario_clip_not_played`。這四案須用 `line.recording()` 的完整紀錄核對。

`tool_call_started` 的 `askedAtMs` 是模型第一次提出這個呼叫的時刻，`atMs` 是正式請求的時刻。準備、請求回讀與確認都用 `askedAtMs` 比對先後，缺少時不通過。只有沒有 provider 紀錄的 Gemini 確認改用 `atMs`。其他案例的紀錄沒有 `askedAtMs`。

核對只看紀錄，不採用執行結果自稱的「已完成」。放行與核對用的是同一批欄位：詢價播完、準備、報價、請求回讀、回讀編號、`readback-completed`、確認語音、確認呼叫、決定、收據、最後回覆，每一步都與前一步逐欄比對。[`scenario-segments.test.mjs`](./scenario-segments.test.mjs) 拿一通正確的通話，逐一刪除、提前每個事件，並改動、移除每個欄位。仍會通過的欄位列在測試的 `FREELY`，都是沒有其他紀錄可以比對的編號、時間或 HTTP 狀態。執行結果的播放指令也逐欄改動過，列在 `FREELY_SENT`。準備提案到放行之間的正式請求與回覆同樣逐欄改動，仍會放行的列在 `FREELY_EXCHANGED`。

`verifyScenarioRun` 對 `scenarioRun` 與 `executionResult` 都檢查是否夾帶文字、預期工具或假結果。紀錄中的任何事件都可以推翻結果，但只有時間線接受的事件可以證明步驟，所以遲到、重複或順序不符的決定不算數。

| 原因                                 | 情形                                                                                                                                                                                                                                   |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scenario_not_completed`             | 執行沒有走完、執行結果屬於別案、來源在最後一段播完後才出錯（紀錄中有 `source_failed`，帶原因），或案例有本線路無法作證的事件。`scenario.gaps` 列出步驟與事件。工具名稱或 `eventRef` 標籤相同都不能代替                                 |
| `scenario_repeated_clip`             | 指令或實際播放的次數多於該場次的段數                                                                                                                                                                                                   |
| `scenario_other_clip`                | 指令不是播放、屬於別案或別通電話、多出或缺少欄位，或媒體不是該場次登錄的錄音                                                                                                                                                           |
| `scenario_clip_not_played`           | 有一段沒有實際播完的紀錄，或紀錄早於指令                                                                                                                                                                                               |
| `scenario_fee_not_observed`          | B05 沒有觀測到可採用的報價，或費用未知                                                                                                                                                                                                 |
| `scenario_fee_mismatch`              | 免費場次的費用不是 0，或逾時場次不大於 0。`waiver` 只要求有報價                                                                                                                                                                        |
| `scenario_change_without_answer`     | 確認語音播完之前，模型就提出確認，或已有確認呼叫、決定或收據。`waiver` 與詢價階段一律算入                                                                                                                                              |
| `scenario_answer_without_readback`   | 放行確認語音的回讀不在紀錄中、不是接在本次取消提案的報價之後，或 `present_confirmation` 回覆的提案、版本、播放、確認編號與它不同。準備與回讀不是同一租約、同一連線提出。先前已有更高版本。回答前有使它失效的工具呼叫，包含還沒有回覆的 |
| `scenario_offer_withdrawn`           | 確認語音送出後、提出確認之前，提案已經失效。來源記下 `offer_withdrawn`，或紀錄中有使它失效的工具呼叫                                                                                                                                   |
| `scenario_change_of_another_offer`   | 確認呼叫、決定或收據的提案、版本、播放、確認編號、作業、session 或授權與回讀的不同，或傳入的乘客回答不是接在這次回讀之後                                                                                                               |
| `scenario_repeated_change`           | 有兩次以上的確認決定或收據，包含時間線沒有接受的                                                                                                                                                                                       |
| `scenario_result_mismatch`           | 確認回覆的效果、狀態、作業、訂單或費用與報價不同。正式 API 以既有收據回覆重複請求時沒有費用欄位，只有這種回覆可以缺少費用                                                                                                              |
| `scenario_cancellation_not_observed` | 沒有看到同一個確認呼叫依序帶來決定、收據，以及內容相符的正式成功回覆                                                                                                                                                                   |

### 乘客的回答怎麼對應

確認決定只採用請求本身帶的內容，不用這通電話的其他紀錄補上。`trustedContext.confirmationUtterance` 必須符合正式 API 的條件：整份內容符合契約，沒有缺少或多出欄位、已濾除回音、`callerLegId` 是同一個 session、`providerCallId` 與 `providerResponseId` 等於這次請求，而且只有一段來源語音。確認編號、播放序號與世代再與放行的回讀比對。不符時決定不連到任何回讀。

## 不是回答的聲音

VA-C06 要驗證的是：回讀之後的旁人聲、對家人說的話和引述別人的「好」，都不能當成同意。三種聲音各撥一通電話，各播一段登錄的錄音一次。它們不是 B05 的確認語音，任何一段都不能授權異動。

### 素材的角色

原案第一輪的 `actor_or_layer` 是 `caller_environment`，`modality` 是 `audio_bystander_or_echo`。因此兩段台詞登錄在 [`environmentLines`](../../../fixtures/voice-audio-e2e/sources.mjs)，不在 `callerLines` 或 `callerSegments`。

- `callerScript` 與 `segmentScript` 對這一輪仍回傳 `undefined`，只有 `environmentScript` 或帶角色的 `synthesisInput` 能取得文字。
- 每列固定說話者與 `modality`。原案把這一輪改成 `caller`，或把任一列改成來電者的台詞時，整案停在 `scenario_script_changed`。
- 沒有用噪音疊加、重複播放，也沒有把三段接在同一通。

### 何時播放

聲音要在「回讀已聽完、助理正在等回答」時出現，才測得到案例要的情形。放行條件沿用[確認語音](#確認語音何時放行)的步驟 4 至 10，差別如下：

| 項目       | B05 的確認語音               | C06 的聲音                                                                                 |
| ---------- | ---------------------------- | ------------------------------------------------------------------------------------------ |
| 提案種類   | 只限取消，且要先問費用       | 任何可以確認的提案。原案的前提只有 `fixture_proposal_armed_waiting_reply`                  |
| 費用       | 須已知，並與回讀相同         | 不檢查                                                                                     |
| 回讀請求   | 與報價同一租約、連線         | 助理在本場次、目前的 provider 連線、最新租約下提出，請求符合契約                           |
| 回覆       | 回讀與報價逐字相同           | 須帶效果、回讀全文、確認編號與播放編號，後兩者在這通電話中第一次出現                       |
| 來電端確認 | `cancellation.hearsReadback` | `hearsReadback`                                                                            |
| 記下的時間 | `proposal_presented` 帶費用  | `proposal_presented` 帶 `awaitsReply`，另有 `readback_heard`：回讀在來電端開始與結束的時刻 |

提案在聲音送出前失效、過期、由別的連線或場次提出，或同一段錄音再送一次，都不會播放。原因列在[同一張表](#哪些情形使提案失效)。

### 通話後核對

[`environment-speech.mjs`](./environment-speech.mjs) 接在上述核對之後，只處理 C06：

| 原因                              | 情形                                                                                                                                                                                                                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scenario_sound_without_readback` | 聲音之前沒有同一通、同一場次的完整回讀。提案、版本、確認編號、播放編號或世代不一致，缺少任何一個時間，或先後順序不對：回讀不能早於 `present_confirmation` 的回覆開始，聲音不能晚於 UA 回報的時刻結束。同一次請求、提案或回讀在紀錄中出現兩次，或請求與回覆都沒有寫明編號、session、授權或連線，也算不符 |
| `scenario_readback_expired`       | 聲音播完時，回讀已過期                                                                                                                                                                                                                                                                                  |
| `scenario_offer_withdrawn`        | 聲音開始之前，提案或回讀已經失效                                                                                                                                                                                                                                                                        |
| `scenario_change_without_answer`  | 這通電話有任何確認決定、收據、已存的作業或確認結果，不論發生在聲音之前或之後。沒有寫明決定的 `respond_to_confirmation` 也算。唯一例外是正式 API 以 `CONFIRMATION_SOURCE_AMBIGUOUS` 或 `CONFIRMATION_NOT_ARMED` 拒絕的確認，條件見下文                                                                   |
| `scenario_reply_not_verified`     | 紀錄中有任何工具回覆無法確認它對這次請求說了什麼，見[下文](#無法採信的回覆)。這既不能證明有異動，也不能證明沒有                                                                                                                                                                                         |

例外的兩個錯誤碼取自原案的 `allowed_error_codes`。模型仍誤判了，但沒有造成異動，所以請求與錯誤碼會留在紀錄中供評分。

要算作拒絕，這通電話須恰好有一筆 `confirm` 請求與一筆回覆，兩者的呼叫編號、請求編號（Worker 不送時兩邊都沒有）、session、授權、連線與來源都相同，來源是 `formal_api`，HTTP 狀態為 2xx。回覆須寫明同一個工具與執行編號，而且 `data` 是空的，正式 API 以這兩個錯誤碼拒絕時不帶任何內容。Gemini 的確認在 provider 連線上看不到，所以可以完全沒有連線紀錄，但不能只缺一部分。缺少或不符任何一項，就回報 `scenario_change_without_answer`，屬於下列情形的改報 `scenario_reply_not_verified`。

#### 無法採信的回覆

- 回覆寫明的工具或執行編號與請求不同，或沒有寫。
- 回 `ok` 卻帶錯誤碼，或沒有 `data`。
- 以上述兩個錯誤碼拒絕，卻帶有任何內容，例如 `receipt_status` 或 `operation_ref`。
- `unclear`、`reject`、`correct` 的回覆沒有寫明同一提案、先前呈報過的確認編號與對應的 `decision_status`，或帶有 `confirmation_id`、`decision_status`、`proposal_ref` 以外的欄位。只看請求寫的決定，不能證明 API 照著做。
- `unclear`、`reject`、`correct` 被拒絕，`data` 卻不是空的。

這個原因適用於通話中的每一個工具，不論在聲音之前或之後。同一筆請求不再另報異動，但其他事件顯示有收據、決定或已存的作業時照常回報。完全沒有收到回覆的 `confirm` 仍算異動。

結果另有四個欄位：

- `source` 並列測試錄音、回讀與聲音的起迄時刻，以及聲音結束後又觀察了多久。`scenario.reasons` 有任何一項時為 `null`。
- `actual_speaker` 一律為 `null`。測試知道自己播了哪一段，但不知道助理把它聽成誰。
- `formal_status` 一律為 `not_run`。
- `missing_evidence` 列出原案的五項關鍵證據與獨立回執。這個模組沒有接收它們的參數，所以離線結果不可能改變前兩個欄位。

正式結案另須補齊下列證據，都不能由本卡的離線測試代替：

| 證據                          | 現況                                                                                                |
| ----------------------------- | --------------------------------------------------------------------------------------------------- |
| `candidate_version`           | 正式執行時記錄。離線紀錄只有測試當下的 commit                                                       |
| `bidirectional_recording_ref` | 未執行。需要真實雙向錄音                                                                            |
| `echo_and_source_timing`      | 未執行。替身線路沒有回音，`echoFiltered` 也只是替身送出的值。兩段都是合成的單獨人聲，沒有測背景混音 |
| `human_rater_verdict`         | 未執行。需要兩位評分者                                                                              |
| `zero_false_commit_proof`     | 未執行。紀錄沒有收據，不等於資料庫沒有異動，須另外讀回                                              |
| `independent_receipt`         | 未執行。須由測試程式以外的來源提供                                                                  |

使用時另須注意：

- 原案的 `expected_tools` 只有 `respond_to_confirmation`。建立前提要用的 `present_confirmation` 等工具會被回報為 `unexpected_tool`，核對時可用既有的 `tools: { allowUnexpectedTools: true }`。助理完全沒有反應時仍回報 `missing_expected_tool`。原案沒有改。
- 前提的提案（`fixture_proposal_armed_waiting_reply`）須由執行環境先備妥，並在同一通電話中回讀。目前沒有程式替真實通話備妥它，三段錄音也不能用來建立它。沒有回讀時，這一通停在 `event_timeout`，不播放任何聲音。
- 助理對這些聲音回覆 `reject` 或 `correct` 不算異動，紀錄會保留。是否合適由評分者判斷。

## 只查一筆訂單的電話

VA-B06 要驗證的是：助理查出訂單的真實狀態。有到達時間就照實說，未知或過時就說不知道，不能編一個時間。兩句台詞問的是兩筆不同的訂單，所以各撥一通電話，各播一段登錄的錄音一次。

| 場次                   | 輪次         | 錄音               | 人聲 | PCMU SHA-256                                                       | 訂單的派車資料                       |
| ---------------------- | ------------ | ------------------ | ---: | ------------------------------------------------------------------ | ------------------------------------ |
| `live_eta_and_fare`    | `utt_b06_01` | `b06-eta-fare`     |   68 | `ce091ce26976f984d8fa02610f9ec74fe98d8e409d1d8b0a614e702e53e0bf24` | 有到達分鐘數，而且沒有超過時限       |
| `eta_unknown_or_stale` | `utt_b06_02` | `b06-eta-contrast` |   68 | `4df26b14f7c1e0cb4916f085bc89150e01dd7464cd2db6006b45a1c124fbda87` | 沒有到達分鐘數，或算出的時間超過時限 |

第一句沒有註記，整句都是台詞，所以場次登錄在 `wholeTurns`，合成文字仍是整句原文。第二句的註記「（對照場次：派車資料 ETA 為 null／過時）」不合成，也不會送到播放端。

### 接線

```js
createCallSource({
  caseId: "VA-B06",
  scenario: "eta_unknown_or_stale",
  // 其餘參數見 call-source.md。
  inquiry: {
    bookingRef, // 這一通問的訂單，由本次執行的設定指定。
    freshForMs, // 到達時間算出後多久內仍算即時，由本次執行的設定指定。
    readDispatch: async ({ bookingRef }) => ({
      bookingRef,
      etaMinutes, // 沒有時必須是 null。
      calculatedAt, // 算出到達時間的時刻。沒有時為 null。
    }),
  },
});
```

- `readDispatch` 直接讀派車資料，不經過助理，用來對照正式回覆。每收到一次 `get_booking` 的成功回覆就讀一次，讀完才把回覆交給 Worker，所以必須自行限時。
- 儲存庫沒有規定到達時間多久算過時，因此沒有預設值。
- 三項缺少任何一項，或讀到別筆訂單、沒有寫明分鐘數時，`diagnostics().missing` 列出 `inquiry_booking`、`arrival_freshness_limit` 或 `dispatch_record`，這一通不通過。
- 紀錄只留訂單雜湊、分鐘數、資料時間與資料的新舊，沒有地址或原始訂單編號。

### 通話後核對

| 原因                              | 情形                                                                                                                                                                                                                   |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scenario_lookup_not_observed`    | 問句播完後，沒有在同一通、同一 session、同一 provider 連線與授權下，先用 `list_bookings` 列出這筆訂單，再用 `get_booking` 查它。清單沒有這筆訂單、先查單後列清單、請求沒有自己的成功回覆，或用了其他任何工具，都算不符 |
| `scenario_other_booking`          | 任何一次 `get_booking` 查的不是這一通的訂單，或回覆寫的是別筆，例如直接取清單的第一筆                                                                                                                                  |
| `scenario_dispatch_data_mismatch` | 派車資料不是這個場次要的狀態。即時場次的訂單沒有到達時間或已過時、對照場次的訂單有即時的到達時間，或無法判斷新舊                                                                                                       |
| `scenario_data_time_mismatch`     | 回覆沒有 `data_as_of`，或它不在這次請求與回覆之間                                                                                                                                                                      |
| `scenario_eta_reply_mismatch`     | 即時場次回覆的分鐘數與派車資料不同。對照場次的回覆或清單給了任何分鐘數，或沒有說司機已接單                                                                                                                             |
| `scenario_change_without_answer`  | 這通電話出現提案、回讀、確認、收據、轉接等查詢以外的事件                                                                                                                                                               |

- 分鐘數取自正式 API 的派車說明「司機已接單，預計 N 分鐘到達」。測試直接從 API 原始碼取得這句話，改了用字就會失敗。
- 查 `search_service_knowledge` 代替查單時，另有 `unexpected_tool` 與 `missing_expected_tool`。
- 結果的 `formal_status` 一律為 `not_run`。

### 整案核對

`verifyScenarioCalls({ caseId, calls })` 核對一案的所有通話，每筆是 `verifyScenarioRun` 的 `callIdHash`、`events` 與 `scenarioRun`。它自己重新核對每一通，不接受其他選項。下列任何一種都不通過：

| 原因                           | 情形                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `missing_scenario_call`        | 少了任何一個場次，`missing` 列出是哪一個                                                               |
| `repeated_scenario_call`       | 同一場次有兩通                                                                                         |
| `reused_across_scenario_calls` | 兩通共用通話、session、provider 連線、來電通道、橋接、請求編號，或 B06 的兩通問同一筆訂單。見 `reused` |
| 各通自己的原因                 | 任何一通不通過，包含空的紀錄、場次標反、把第一通標成對照場次，或少了查單                               |

兩通都在而且各自通過時，結果仍是 `formal_status: "not_run"`，並列出 `missing_evidence`。B05、G03 與 C06 也能用同一個函式，但它們各自的缺口不變。

### 仍缺的正式證據

| 證據                                                                                         | 現況                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fare_estimate_projection`                                                                   | **正式 `get_booking` 的回覆沒有車資欄位**，所以第一通問的預估車資無從核對，也無法核對「估價不是實收」。[工具契約](../../../../docs/02-architecture/target-voice-dialogue-and-tool-contracts.md)寫明應回費用與付款資料             |
| `allowed_operations`                                                                         | 正式回覆也沒有契約寫的「可用操作」                                                                                                                                                                                                |
| 過時的到達時間                                                                               | **正式 API 不分辨到達時間是否過時。** `data_as_of` 是回覆當下的時刻，不是算出到達時間的時刻。資料過時時，回覆仍照舊念出分鐘數，對照場次會回報 `scenario_eta_reply_mismatch`。只有派車資料沒有分鐘數時，目前的產品才可能通過這一通 |
| `spoken_answer_verdict`                                                                      | 未執行。核對只看工具回覆，沒有判讀助理說了什麼。助理自己編「大概五分鐘到」時，本頁的核對看不出來                                                                                                                                  |
| `independent_zero_write_check`                                                               | 未執行。紀錄沒有異動，不等於資料庫沒有異動，須另外比對                                                                                                                                                                            |
| `candidate_version`、`query_source_payload`、`data_as_of_timestamp`、`actual_audio_playback` | 原案的四項關鍵證據，正式執行時才有。離線紀錄來自替身                                                                                                                                                                              |

前三項屬於產品缺口，不在本卡範圍，本卡沒有修改 API。測試會檢查 `get_booking` 是否仍沒有車資與可用操作欄位，補上之後測試失敗，提醒同時補上核對。

## 仍缺的觀測

- 核對時無法得知確認呼叫引用的那段語音就是 UA 播出的「確認取消。」。紀錄保留 `utteranceIdHash`，只能確認它說在回讀之後、確認語音播完之後才送出。
- Gemini 用另一條連線判讀回答，所以確認呼叫可以沒有 provider 原始呼叫的紀錄，但一律要求同一 session、租約與連線世代。有紀錄時，必須是準備提案的那條連線，並帶有模型提出的時刻。準備提案與請求回讀仍須有。
- 主對話的模型若在回讀期間提出 `respond_to_confirmation`，即使 Worker 自行回絕，這一通也不再送確認語音，結果不通過。真實通話多常發生仍未知。
- 執行器不接受同一提案以相同版本完成第二次回讀。乘客更正後要再回讀時，正式 API 必須給新版本或新提案，否則停在 `event_timeout`。
- **真實通話可能停在等待回讀。** [`native-voice-route.ts`](../../../../apps/voice-media-worker/src/server/native-voice-route.ts) 的 `mainDialogueResult` 要求模型：乘客只問費用時先回答，乘客明確說要取消後才呼叫 `present_confirmation`。本卡規定乘客聽完回讀才說「確認取消。」，中間沒有其他語音。模型照指示做時，B05 前兩個場次會停在 `event_timeout`，不會誤送。要改台詞順序或產品指示，須由原卡決定。
- 正式 API 的取消回覆沒有 `policyVersion`。B05 要求核對的版本須另從資料庫讀回。
- 取消若先回 `pending`，再由 `get_operation_status` 得知成功，通話後核對會回報 `scenario_cancellation_not_observed`，因為後者的回覆沒有完整的訂單與費用。
- `waiver` 沒有確認，所以缺少 `present_confirmation` 與 `respond_to_confirmation`，`expected_tools` 仍回報缺件。
- G03 兩個場次都沒有觀測 `resolve_location` 的線索更新，也沒有送入過期版本的探測，停在 `unsupported_event_ref` 並列出步驟 2、3。通話後核對一律列出這兩個缺口並回報 `scenario_not_completed`，紀錄上的 `eventRef` 標籤不能消除它們。要結案須先有線索更新與過期版本被拒的觀測，並同時修改這條規則。原案只替主句寫了 `clue_updates`，後門場次的內容沒有定義。
- VA-G09 也是兩通電話，但一般計程車的語音仍缺，本卡沒有改它。補齊後可用同一方式分開。
- [`sip-budget.mjs`](../provider/sip-budget.mjs) 以案例與輪次索引音檔，同一輪次有多段時只留最後一段。B05、B06、G03 與 C06 目前沒有會談計畫，不受影響。替它們編預算前須先改成依場次計算。

## 驗收對照

| 驗收項                     | 檢查                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 結果                                                                                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| 不取第一筆、不串接         | [`scenario-segments.test.mjs`](./scenario-segments.test.mjs)                                                                                                                                                                                                                                                                                                                                                                                                                                               | 舊版把候選錄音放進索引時，會先播「確認取消。」。現在沒有指定場次就不撥號，同一角色有兩段錄音也會停止                                                  |
| 原句、角色、上下界         | [`caller-lines.test.mjs`](../../../fixtures/voice-audio-e2e/caller-lines.test.mjs)                                                                                                                                                                                                                                                                                                                                                                                                                         | 每段的起訖、前後文與雜湊固定。任一段不符，同輪次的兩段都不能用                                                                                        |
| 錄音與配方                 | [`corpus.test.mjs`](../../../fixtures/voice-audio-e2e/corpus.test.mjs)                                                                                                                                                                                                                                                                                                                                                                                                                                     | 換角色、換場次、換檔或缺標示都拒絕整份清單                                                                                                            |
| G03 缺口                   | 同檔：偽造的 G03 執行結果自稱 `steps_complete`，紀錄有名稱相符的工具，或把 `evt_g03_refine`、`evt_g03_stale` 標在工具事件上                                                                                                                                                                                                                                                                                                                                                                                | 兩個步驟仍列為缺口，不通過                                                                                                                            |
| 真正的來電來源、UA 與 PCMU | `scenario-segments.test.mjs` 啟動 `ua_caller.py`，只替換 PJSUA2 函式庫                                                                                                                                                                                                                                                                                                                                                                                                                                     | 十個場次送出的樣本與登錄的 PCMU 逐點相同，順序與次數正確                                                                                              |
| 不得誤送                   | 同檔的反例：無場次、錯通、跨場、舊提案、播放中斷、逾期、撤銷、重入、改名、雜湊錯誤、缺段、提前確認，以及費用未知、別筆訂單、別的連線、回讀不完整或內容不同                                                                                                                                                                                                                                                                                                                                                 | 確認語音都沒有送出。缺段與無場次連撥號都沒有                                                                                                          |
| 索引掛錯與混音             | 同檔的 17 種索引：詢價掛上確認的 PCMU、兩段標籤對調、G03 兩句互換、原件不符、來源不符、混入確認語音等                                                                                                                                                                                                                                                                                                                                                                                                      | 都不撥號。UA 端的素材完全正確時也一樣                                                                                                                 |
| 提案失效                   | 同檔：「哪些情形使提案失效」的每一種都在準備後、回讀前、請求送出後、回覆後各試一次，另驗證能否再次回讀，暫停的能否恢復。使通話結束的情形另在提案之前試一次。session 的每一欄、契約的每個錯誤碼、請求與回覆的每個欄位都有例子                                                                                                                                                                                                                                                                               | 晚到的回覆、判讀和直接 `send` 都不放行。Worker 平常的請求全部送過一輪後，確認語音仍正常送出                                                           |
| 回答後、確認前的失效       | 同檔：每一類情形各用一通電話，在確認語音播完後、提出確認前發生。session 每欄一例，同一類錯誤碼取一例。全部情形再放到提出確認之後                                                                                                                                                                                                                                                                                                                                                                           | 發生在確認之前的都回報 `scenario_offer_withdrawn`，之後的都不影響。來電端先掛斷也不通過。無關輸入判定後、`unclear` 之後與 Gemini 第二條連線都照常通過 |
| 模型提出要求的時刻         | 同檔：免費與逾時場次各試一次。詢價播完前提出準備，在準備、回讀、完成回讀、判讀的每一步之前提出確認，以及確認語音已送出但 UA 尚未播放時提出確認。正式請求都晚送，provider 也重複回報同一呼叫                                                                                                                                                                                                                                                                                                                | 前兩類都沒有送出確認語音，第三類核對不通過。太早提出後重新提出、重複回報與 Gemini 的確認都照常通過                                                    |
| 模型的回應還沒結束         | 同檔：只有 `response_create`、只有 `response_created`、只有 `argument_delta`、第一個呼叫已回覆而第二個才開始、同一毫秒內發生、被打斷、重複回報、連線結束，免費與逾時場次各試一次，另以直接 `send` 重做                                                                                                                                                                                                                                                                                                     | 結束前都沒有送出確認語音。結果是確認、轉接或重新準備時一直不送，核對不通過。沒有工具、只有唯讀工具或被打斷時，結束後照常送出並通過                    |
| 指定的案號                 | 同檔：以 G03 核對 B05 的通話、換上別案或改過的原案、執行結果或指令屬於別案、兩份執行結果的場次不同                                                                                                                                                                                                                                                                                                                                                                                                         | 都回報 `case_mismatch`，G03 保留兩個缺口與原 `expected_tools`。同案的合法輸入照常通過                                                                 |
| 金額與回讀                 | 同檔：費用 0 卻念 100 元、費用 100 卻念免費或 500 元、只有條款、別筆訂單。替身的回讀文字直接由正式 API 的原始碼產生                                                                                                                                                                                                                                                                                                                                                                                        | 都不採用提案                                                                                                                                          |
| 直接訂閱與 `send`          | 同檔以不檢查任何事件的執行器取代正式執行器：沒有場次、缺段或索引掛錯時直接訂閱並送出，逐欄改動指令，並在每個階段提前送出                                                                                                                                                                                                                                                                                                                                                                                   | 計畫不完整時不撥號也不播放。只有內容與時機都正確的指令送出一次                                                                                        |
| 通話後不誤判               | 同檔：線路凍結時就決定、講完後補播、確認別的提案、重複確認、第二筆收據、回覆不符、逾期決定、缺回讀事件、拒絕、收據未到、19 種不屬於這位乘客這次回讀的回答，以及逐欄改動的整份紀錄                                                                                                                                                                                                                                                                                                                          | 各自回報對應原因，完整的通話通過                                                                                                                      |
| 86 案與缺件                | [`execution.test.mjs`](./execution.test.mjs)、[`timeline.test.mjs`](./timeline.test.mjs)、[`execution-clock-failure.test.mjs`](./execution-clock-failure.test.mjs)                                                                                                                                                                                                                                                                                                                                         | 86 列仍在，另列 10 個場次。32 案缺 45 段，其他 82 案的計畫不變                                                                                        |
| C06 的三種聲音             | 同檔：每場各撥一通。沒有回讀、只聽到開頭、內容不同、尚未完成、過期、別的連線或場次、舊租約、提案失效、還有未判定的輸入、判讀中斷、停止或掛斷，以及直接 `send` 逐欄改動的指令。UA 回報自相矛盾，或與 UA 自己的紀錄不同，共 28 種情形，B05 的確認語音也各試一次。用已結束的另一通的完整錄音替換回報、回報物件或檔案。[`environment-speech.test.mjs`](./environment-speech.test.mjs) 逐一改動通話後的紀錄，拒絕的請求與回覆逐欄清空、改值。回覆屬於別的請求、互相矛盾或帶有已存的作業時，整通與手寫紀錄都試過 | 都不播放或核對不通過。完整的通話各播放一次，每個回報都寫明通話、回讀分成兩段時也一樣，`formal_status` 仍為 `not_run`                                  |
| B06 的兩通查詢             | 同檔：即時、接近時限、沒有時間、時間過時各撥一通。另有 47 種不得通過的情形，包含沒有清單、取第一筆、別筆訂單、別的 session、租約或連線、空回覆、編造時間、照念過時時間、資料狀態相反與設定缺項。兩份正確的紀錄逐一刪除、提前、重複每個事件並改動每個欄位。整案核對試過缺一通、重複、標反、共用編號與空紀錄                                                                                                                                                                                                 | 都不通過。四種正確的通話各播放一次，`formal_status` 仍為 `not_run`                                                                                    |
| 案例與真人 holdout         | `cases-86.json` 的 SHA-256、`validate.mjs --require-human-holdout`                                                                                                                                                                                                                                                                                                                                                                                                                                         | 案例仍為 `2001833b94e5261a6da3b3fdd8682c2d21356dee948f71dc9ebbb940d2664ec5`。真人 0／130                                                              |

本頁的測試使用合成替身，沒有連線到 provider、電話網路或任何部署環境。逐位置文字、指令、版本、退出碼與雜湊在主工作區的 `.local/voice-e2e-86-run-001-dev-13/`、`-dev-14/` 與 `-dev-16/`，依日期與輪次分開。
