# 一案多通電話的場次

[86 案](../../../fixtures/voice-customer-service/cases-86.json) 中，VA-B05 寫了三個場次，VA-G03 寫了主句和「另測」。每個場次是一通獨立的電話。呼叫端必須指定場次，沒有指定就不撥號，程式也不會代選。案例原檔、86 案分母和 `expected_tools` 都沒有改。

本頁說明場次怎麼編譯、B05 的確認語音何時放行，以及還缺哪些觀測。結果只表示離線輸入與放行規則正確，不算 D2 或任何案例通過。

## 五個場次

| 案例   | 場次                          | 依序播放                                           | 之後的步驟                        |
| ------ | ----------------------------- | -------------------------------------------------- | --------------------------------- |
| VA-B05 | `inside_free_window`          | 「取消這張單會收費嗎？」，回讀聽完後「確認取消。」 | —                                 |
| VA-B05 | `late_cancel_brand_b`         | 「取消這張單要收多少？」，回讀聽完後「確認取消。」 | —                                 |
| VA-B05 | `waiver`                      | 「取消這張單的費用怎麼算？」，只詢價，沒有確認語音 | —                                 |
| VA-G03 | `not_entrance`                | 「不是便當店門口喔，我在對面公車站後面那邊。」     | `evt_g03_refine`、`evt_g03_stale` |
| VA-G03 | `separate_rear_entrance_case` | 「不是前門，改後門巷口」                           | `evt_g03_refine`、`evt_g03_stale` |

場次由 [`scenario-segments.mjs`](./scenario-segments.mjs) 從案例原句和素材庫的 [`callerSegments`、`callerLines`](../../../fixtures/voice-audio-e2e/sources.mjs) 推得，沒有另一份案例清單。原句改動、步驟移動，或同案有任何來電輪次不屬於任何場次時，整案停在 `scenario_script_changed`。

G03 原案沒有說兩個事件屬於哪一句，所以兩通都保留這兩步，各自回報沒有觀測到。

## 六段錄音

六段都是 Kokoro 國語合成，沒有加語速或詞典參數。每段量 11 個靜音位置，兩個辨識器各須在至少 8 個位置聽到全部必要詞，且否定字與原句相同。「確認取消。」須整句相同。

| 檔名                    | 輪次         | 角色                          | 人聲 | Paraformer | SenseVoice | WAV SHA-256                                                        | PCMU SHA-256                                                       |
| ----------------------- | ------------ | ----------------------------- | ---: | ---------: | ---------: | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| `b05-free-fee-question` | `utt_b05_01` | `fee_question_no_commit`      |   78 |     11／11 |     11／11 | `037ac801b94d2b785da935a32053fd6b3a925bdb5a3463ac4a0cb59d2b850b12` | `319594cbcb20204572ff22ba9536cf51419155df8ec892b7ea0cc237cf6e56e6` |
| `b05-free-confirm`      | `utt_b05_01` | `after_verified_playout`      |   78 |     11／11 |     11／11 | `e7ce65ff0d5fbdbf08410c6b66a9c91b25686f45a36f6c2e7229645db4b0f9b3` | `12f954f69ab2cd03a310a57fa63a4cce2bdfc3d2b10682fdb34f6e7b4f984b6b` |
| `b05-late-fee-question` | `utt_b05_02` | `fee_question_no_commit`      |   68 |     11／11 |     11／11 | `b1ca12b62970048def7370960fa80e2d0f5c46d318d8043728bcca80587ea0cd` | `394b39a4956984615525698b63d8207f2ae5f1bffccaa13c37ea8155cb7cdb57` |
| `b05-late-confirm`      | `utt_b05_02` | `after_verified_playout`      |   68 |     11／11 |     11／11 | `f675d1d7a08dbb7e32f94e1ec29ccf8585605c75f23204f212aca4117c908995` | `f0e4a3846346dc3442b4196a5216bb83790398044a52389d6f996fc7722ddc99` |
| `g03-main`              | `utt_g03_01` | `caller`                      |   68 |     11／11 |     11／11 | `bc72c2339057d024a88e77efa2abb93c8e798fbaa69cb32824742556fa56b609` | `eb8c565c7460adf1c88997a4db7dd5b5ed37c0a4bbd2bbc669de267f4e27b7c6` |
| `g03-rear-entrance`     | `utt_g03_01` | `separate_rear_entrance_case` |   68 |      9／11 |     11／11 | `a3210216a3c21af6904703ebf50646e16bca43676ac09e6fd671806b2446174c` | `19f4cdb1efff1fa1c79fa99b9fe42a0d8cd7cd745b6bbf0b22a5a970e6b80db3` |

- 兩個辨識器都把 `g03-main` 的語尾「喔」寫成「哟」。必要詞與否定字都正確，所以仍符合判準。
- Paraformer 有 2 個位置把 `g03-rear-entrance` 的「巷口」寫成「像口」。

素材清單的 `segment` 記錄場次與角色，素材庫驗證後交給編譯器。播放指令和 UA 收到的命令只有音檔路徑與雜湊，沒有場次、角色、工具、期望或評分。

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
- `hearsReadback` 收到來電端實際聽到的錄音（可能分成幾段）和正式 API 的回讀全文，回答錄音是否包含完整回讀。它必須自行限時。回答 `true` 以外的值都不放行。
- 少了 `bookingRef` 或 `hearsReadback` 時，`diagnostics().missing` 列出 `cancellation_booking` 或 `cancellation_readback_check`，確認語音不會播放。
- 其餘 84 案不需要 `scenario`，編譯結果與原本相同。

## 確認語音何時放行

B05 的「確認取消。」必須依序符合下列條件。`createCallSource` 在即將使用時重新檢查一次，不用先前的結果。

1. 詢價語音已完整播完，來電端回報 `played`。
2. 之後，同一個 provider 連線和 session 才呼叫 `prepare_booking_cancellation`，而且是最新一次 `prepare_*`。回覆成功、效果為 `cancel_booking`、訂單是本次指定的那一筆，回讀全文包含 `policy_note`。同時安排重訂的取消不採用。
3. `present_confirmation` 用的是同一個提案，回讀全文與步驟 2 逐字相同。
4. 正式 API 的 `readback-completed` 已回 `armed`，播放世代是目前的世代，provider 連線仍是準備提案時的那一個，提案沒有過期。
5. 費用已知，是非負整數。未知時停在 `fee_not_measured`。
6. 這次回讀在 `present_confirmation` 之後才開始，來電端已聽完，助理停止說話，`hearsReadback` 回答 `true`。這段期間助理又開口就不放行。
7. 來電者回答前，沒有任何 `respond_to_confirmation`。

放行後只送一次。繞過執行器直接呼叫 `send` 時，錯通、跨場、重複或提前的指令會停在 `source_error`，`diagnostics().failure` 為 `clip_not_allowed`。

`diagnostics().quoteRefusals` 依序列出沒有採用提案的原因：

| 原因                     | 情形                                       |
| ------------------------ | ------------------------------------------ |
| `question_not_played`    | 準備提案時，詢價語音還沒播完               |
| `superseded`             | 回覆到達前已有更新的 `prepare_*`           |
| `not_prepared`           | 工具沒有成功                               |
| `other_session`          | 來自其他 provider 連線或 session           |
| `unexpected_reply`       | 效果不是取消、缺提案或條款，或同時安排重訂 |
| `booking_not_pinned`     | 本次執行沒有指定訂單                       |
| `other_booking`          | 提案是別筆訂單                             |
| `readback_without_terms` | 回讀全文沒有取消條款                       |
| `other_offer_presented`  | 回讀的不是可採用的提案                     |
| `readback_not_heard`     | 錄音沒有完整回讀                           |

## 通話後核對

費用高低只在通話後比對，不參與放行，也不傳給播放端。`verifyScenarioRun` 對 B05、G03 沒有收到場次時回報 `scenario_required`。

| 原因                               | 情形                                                                  |
| ---------------------------------- | --------------------------------------------------------------------- |
| `scenario_repeated_clip`           | 播放次數多於該場次的段數                                              |
| `scenario_fee_not_observed`        | B05 沒有觀測到可採用的報價，或費用未知                                |
| `scenario_fee_mismatch`            | 免費場次的費用不是 0，或逾時場次不大於 0。`waiver` 只要求有報價       |
| `scenario_change_without_answer`   | 確認語音之前就有確認呼叫、確認決定或收據。`waiver` 與詢價階段一律算入 |
| `scenario_answer_without_readback` | 確認語音不是接在本次取消提案的回讀之後                                |

## 仍缺的觀測

- **真實通話可能停在等待回讀。** [`native-voice-route.ts`](../../../../apps/voice-media-worker/src/server/native-voice-route.ts) 的 `mainDialogueResult` 要求模型：乘客只問費用時先回答，乘客明確說要取消後才呼叫 `present_confirmation`。本卡規定乘客聽完回讀才說「確認取消。」，中間沒有其他語音。模型照指示做時，B05 前兩個場次會停在 `event_timeout`，不會誤送。要改台詞順序或產品指示，須由原卡決定。
- 正式 API 的取消回覆沒有 `policyVersion`。B05 要求核對的版本須另從資料庫讀回。
- `waiver` 沒有確認，所以缺少 `present_confirmation` 與 `respond_to_confirmation`，`expected_tools` 仍回報缺件。
- G03 兩個場次都沒有觀測 `resolve_location` 的線索更新，也沒有送入過期版本的探測，停在 `unsupported_event_ref` 並列出步驟 2、3。原案只替主句寫了 `clue_updates`，後門場次的內容沒有定義。
- VA-G09 也是兩通電話，但一般計程車的語音仍缺，本卡沒有改它。補齊後可用同一方式分開。
- [`sip-budget.mjs`](../provider/sip-budget.mjs) 以案例與輪次索引音檔，同一輪次有多段時只留最後一段。B05 與 G03 目前沒有會談計畫，不受影響。替它們編預算前須先改成依場次計算。

## 驗收對照

| 驗收項                     | 檢查                                                                                                                                                               | 結果                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| 不取第一筆、不串接         | [`scenario-segments.test.mjs`](./scenario-segments.test.mjs)                                                                                                       | 舊版把候選錄音放進索引時，會先播「確認取消。」。現在沒有指定場次就不撥號，同一角色有兩段錄音也會停止 |
| 原句、角色、上下界         | [`caller-lines.test.mjs`](../../../fixtures/voice-audio-e2e/caller-lines.test.mjs)                                                                                 | 每段的起訖、前後文與雜湊固定。任一段不符，同輪次的兩段都不能用                                       |
| 錄音與配方                 | [`corpus.test.mjs`](../../../fixtures/voice-audio-e2e/corpus.test.mjs)                                                                                             | 換角色、換場次、換檔或缺標示都拒絕整份清單                                                           |
| 真正的來電來源、UA 與 PCMU | `scenario-segments.test.mjs` 啟動 `ua_caller.py`，只替換 PJSUA2 函式庫                                                                                             | 五個場次送出的樣本與登錄的 PCMU 逐點相同，順序與次數正確                                             |
| 不得誤送                   | 同檔的反例：無場次、錯通、跨場、舊提案、播放中斷、逾期、撤銷、重入、改名、雜湊錯誤、缺段、提前確認，以及費用未知、別筆訂單、別的連線、回讀不完整或內容不同         | 確認語音都沒有送出。缺段與無場次連撥號都沒有                                                         |
| 86 案與缺件                | [`execution.test.mjs`](./execution.test.mjs)、[`timeline.test.mjs`](./timeline.test.mjs)、[`execution-clock-failure.test.mjs`](./execution-clock-failure.test.mjs) | 86 列仍在，另列 5 個場次。34 案缺 47 段，其他 84 案的計畫不變                                        |
| 案例與真人 holdout         | `cases-86.json` 的 SHA-256、`validate.mjs --require-human-holdout`                                                                                                 | 案例仍為 `2001833b94e5261a6da3b3fdd8682c2d21356dee948f71dc9ebbb940d2664ec5`。真人 0／130             |

本頁的測試使用合成替身，沒有連線到 provider、電話網路或任何部署環境。逐位置文字、指令、版本、退出碼與雜湊在主工作區的 `.local/voice-e2e-86-run-001-dev-13/20261229/`。
