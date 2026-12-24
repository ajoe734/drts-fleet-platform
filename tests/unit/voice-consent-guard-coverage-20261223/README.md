# VOICE-CONSENT-GUARD-COVERAGE-20261223

上游卡 `VOICE-CONFIRM-REJECT-MISHEARD-20261223`（PR #4413，`873a86126`）讓 Gemini 路徑的 `confirm`
必須另有獨立轉錄佐證。本卡把同一個保護補到 OpenAI 路徑，以及通話錄音告知的口頭同意。
只做離線重現與修正，沒有呼叫付費供應商。**離線通過不代表真實 OpenAI 連線或實機通話通過。**

## 結論

1. **OpenAI 路徑原本會把拒絕送成確認。** 來電者說「不要」而模型回 `confirm` 時，舊版直接把 `confirm`
   連同佐證送到 API。現在只有該次回答的獨立轉錄整句都是同意用語才會送出，否則改送 `unclear`、
   重問，用完次數後轉人工。
2. **錄音告知原本只看模型的判斷，兩家供應商都一樣。** 來電者說「不同意」而模型回 `confirm` 時，舊版
   記成 `granted: true`。現在同樣要有轉錄佐證，否則不記同意，維持既有的「不錄音」結果。
3. 兩處都用同一個 `isExplicitConsent`，沒有新增或修改詞表。

## 錄音同意的現行規格

規格明確，沒有改動，也沒有動任何對來電者播放的文字：

- `voice-pbx-admission.service.ts` 的 `readScopedRecordingConsent` 只認 `granted === true`。
- 明確拒絕記為 `granted: false`；含糊不記錄，繼續等到 12 秒視窗結束，結果是不錄音。
- 按鍵同意與口頭同意並行，先到者為準。本卡沒有改按鍵。

## 怎麼取得 OpenAI 的獨立轉錄

Realtime 只轉錄「提交到輸入緩衝區」的音訊，不轉錄夾在 `response.create` 裡的音訊；通話本身的緩衝區又由
供應商的 VAD 切段，與送判的那一段不一定相同。所以另開一條連線，只送入**與判斷完全相同的位元組**，提交後
等轉錄，用完即關（`openai-answer-transcript.ts`）。這條連線不會要求模型回應。

`item_id` 必須與這次提交的唯一項目相符。連不上、被拒、失敗、逾時 6 秒、提前關閉、空白、多於一個項目、
或只有部分文字，一律當成沒有轉錄，不得確認。
依據：[Realtime transcription](https://developers.openai.com/api/docs/guides/realtime-transcription)。

## 對照表

| 驗收項                                     | 原始碼位置                                                                                                                                                   | 舊版（`873a86126`）→ 本卡                                                              | 測試                                                    |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| (1) OpenAI 的 `confirm` 要有該次回答的轉錄 | `openai-answer-transcript.ts`；`openai-realtime-duplex-session.ts`：`requestConfirmationDecision`、`confirmationTranscript`；`native-confirmation-wiring.ts` | 21 種拒絕、更正、問句、含糊都送出 `confirm` → 全部改為 `unclear` 並重問                | `openai-answer.test.ts`                                 |
| (1) 沒有可對應的轉錄就不得成立             | 同上                                                                                                                                                         | 17 種缺少或對不上的情況都送出 `confirm` → 都不成立                                     | 同上「without a transcript that belongs to it」         |
| (1) 重問，用完後轉人工                     | `native-voice-route.ts`：`repeatsQuestions`、`requestPendingResponse`、`finishRequestedDecision`、`discardConfirmationAnswer`                                | OpenAI 沒有重問 → 重問 2 次、最後提示 1 次，再呼叫既有的 `request_handoff`，只呼叫一次 | 同上「hands over to a person」                          |
| (2) 錄音告知                               | `native-voice-route.ts`：`createRecordingConsentConfirmationSlot`                                                                                            | 19 種說法 × 2 家供應商都記成 `granted: true` → 都不記同意                              | `recording-consent.test.ts`、`recording-notice.test.ts` |
| 只能往安全方向改判                         | 同上                                                                                                                                                         | `reject`、`correct`、`unclear` 即使轉錄是「好」也不會變成同意                          | 兩個檔案的「never raises」                              |
| 明確同意仍成立一次                         | 同上                                                                                                                                                         | 成立一次，之後再說話或沉默 120 秒都不重複                                              | 「confirms … exactly once」「records … as consent」     |
| 轉錄不寫入紀錄                             | 同上                                                                                                                                                         | API 請求、所有 socket 送出的訊息與 console 都不含轉錄文字                              | 「reaches neither the logs, the API nor the dialogue」  |

舊版的失敗是同一組測試在舊版程式上執行的結果：145 案中 119 案失敗。錄音告知的 38 案
（19 種說法 × 2 家）全部被記成 `granted: true`。部分失敗只是因為舊版沒有轉錄連線可檢查（例如正向案例的「連線用完即關」），不算誤判。

## 錄音告知多出來的限制

錄音告知不能像訂單摘要那樣重播，所以來電者說過「沒有被完整判斷」的話之後，**這個視窗內就不再接受口頭
同意**；口頭拒絕與按鍵仍然有效。會觸發的情況：

- 模型回 `confirm`，但轉錄不是明確同意，或沒有轉錄。
- 判斷連線結束或失敗，沒有給出結果。
- 判斷還在進行，來電者又開口，包括輕聲。
- 口頭判斷開始後不到 0.3 秒就有語音，可能漏聽了開頭的「不」。
- 回答超過 8 秒，或混有告知本身的回音而無法使用。

另外，送判音訊改為上次判斷以來的**全部**原始音訊。舊版會把較輕的音節換成靜音，「不同意」的「不」因此可能
消失。

## 代價與限制

- **搶答的人口頭同意不會成立。** 告知播完後，要等 API 寫入完成才開始聽。在那之後 0.3 秒內開口的，只能
  按鍵。要改善得從播完那一刻就開始保留音訊，位置在 `pbx-recording-consent.ts`，不在本卡範圍。
- **「我同意」「我同意錄音」「可以錄音」不在共用詞表內**，不會成立口頭同意；「同意」「好」「可以」會。這是
  沿用上游詞表的結果，是否擴充由審查決定。
- **OpenAI 每次確認多開一條連線並多一次轉錄費用。** 轉錄與判斷同時進行，但超過 6 秒就當成沒有轉錄。
- OpenAI 線路有回音或背景聲時，明確同意也可能被重問或轉人工，與上游卡 README 量測的 Gemini 代價相同；
  本卡沒有另外量測。
- 供應商若沒有提供「重問」能力（`relayConfirmationResult`），路由不會因為「先前有一句沒判到」而擋下後面的
  同意，因為它無法重問。該次回答本身仍要通過轉錄檢查。目前正式的兩家供應商都有這個能力。

## 未驗項

- 真實 OpenAI 連線：`gpt-transcribe` 是否可用於這個帳號、事件順序、實際延遲。測試中的事件依公開文件撰寫。
- 真實電話線路上的回音與搶答比例。
- OpenAI 路徑沒有另做 PostgreSQL 端到端測試；API 沒有修改。
