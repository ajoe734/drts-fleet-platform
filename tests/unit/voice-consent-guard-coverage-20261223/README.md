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

引用位置（行號以 dev `73fa80703` 為準）：

- `docs/02-architecture/phase1-unattended-voice-booking-sa-20260906.md:178`（UV-FR-001）：拒絕錄音時
  「不能照常錄音建單」。
- `apps/api/src/modules/voice-booking/voice-pbx-admission.service.ts:1651`：只有 `granted === true` 的紀錄能開始錄音。
- `apps/voice-media-worker/src/server/pbx-recording-consent.ts:315`、`:342`：按鍵的既有規則。第一個答覆
  不論同意或拒絕都先鎖定；有按鍵遺失時不採用後面的答覆，理由寫明「a dropped tone could be a refusal」。
- `docs/04-uat/voice-llm-verification-response-r03-20261210.md:136`（§3.7）：口頭同意沿用「告知播完之後、
  來電者本人、非回音」的規則；告知詞或判準若需要法遵決策，以 blocker 回報。

沒有任何一處寫明「第一句沒被判斷時，第二句的『好』算不算」。本卡採用與按鍵相同的處理：第一句可能就是
拒絕，所以不採用後面的同意。這只會少錄，不會多錄。是否需要法遵決策，由審查判定。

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

舊版的失敗是同一組測試在舊版程式上執行的結果：`873a86126` 上 145 案中 120 案失敗；換成 dev `73fa80703`
的程式，加上靜音保底的 5 案，150 案中 122 案失敗。錄音告知的 38 案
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

## 既有測試的調整

保護要求每個 `confirm` 都有轉錄，所以 8 個既有測試檔的供應商替身補上轉錄，錄音告知的案例在說話前補一段
安靜。程式的保護沒有因此放寬。只有兩處改了斷言：

| 檔案                                            | 原本                                 | 現在                                                       |
| ----------------------------------------------- | ------------------------------------ | ---------------------------------------------------------- |
| `main-confirmation-readback-wiring.test.ts`     | 整通只有 1 條連線                    | 1 條通話連線，加上每次確認 1 條轉錄連線（6 筆需求共 7 條） |
| `speech-consent-capture.test.ts` 的 `re-arms …` | 第一句沒有結果，第二句判為同意並記錄 | 第二句改判為拒絕並記錄，仍證明會立刻重新聆聽               |

- **連線有上限**：每次送判只開一條，拿到轉錄、失敗、逾時 6 秒、掛斷或有新的送判時就關閉，所以同時最多
  1 條通話加 1 條轉錄。同一份摘要最多重問到額度用完，之後轉人工，不再開新連線。安靜或通話閒置時不會開。
- **第二句的「好」不是被改記成拒絕**，而是不記錄，結果是不錄音；按鍵仍可同意。測試改用拒絕，是因為只有
  拒絕還能在該視窗內成立。「好」不成立的案例在 `recording-consent.test.ts` 的「an answer that nothing judged」。

## 與靜音保底（VOICE-SILENT-CALL-GUARD-20261224）並存

合併 dev `73fa80703` 時有兩個檔案衝突，兩邊行為都保留：重問與靜音保底共用同一組固定提示，全部移到
`spoken-event-prompts.ts`，文字與 dev 完全相同。`recovery.test.ts` 與 dev 的修改不重疊。

靜音保底仍只適用 Gemini，本卡沒有擴大或縮小它。`silent-call-guard.test.ts` 直接驗證：

- 線路持續送安靜封包，或完全沒有封包，保底都在第 8 秒與第 13 秒提示，然後轉真人。
- Gemini 沒有轉錄時改為 `unclear`；模型之後都不說話，仍會轉真人，靜音不超過 18.5 秒。
- OpenAI 的轉錄連線完全沒有回應時，6 秒後立即重問，不結束通話、不重連、不轉真人，之後的明確同意仍成立一次。
- 轉錄連線每次回答只開一條，額度用完後不再開。

刻意改壞程式時測試會失敗：把安靜封包當成來電者說話，保底案例失敗；轉錄時限改成 9 秒，OpenAI 案例失敗。

## 合併 dev 後的測試結果

2026-12-24 在開發 VM 執行，產品程式與本候選相同。整機負載約 20 至 28。

| 範圍                                                          | 通過  | 失敗 | 略過          |
| ------------------------------------------------------------- | ----- | ---- | ------------- |
| 本卡（4 個檔案）                                              | 150   | 0    | 0             |
| 同一組測試，只把 `voice-media-worker/src` 換成 dev            | 28    | 122  | 0             |
| 全部 voice、uv-exec、unattended-voice（含本卡，不含資料庫）   | 9,388 | 0    | 782，2 項待辦 |
| 真 PostgreSQL：確認佐證、錄音同意、回電對象、派車、靜音、覆誦 | 223   | 1    | 4             |

- 第一次執行有 26 項失敗，都是固定時限在高負載下不足。單獨重跑或把時限放寬到 60 秒後全部通過。
- `readback-completion` 先前 1 項逾時，這次高負載下 5 項逾時。同時各跑一份比較：dev 37.2 秒、本卡 33.7 秒，
  兩邊 8 項都通過，沒有變慢。
- PostgreSQL 的 1 項失敗是 `voice-readback-length-20261224/readback.postgres.test.ts` 的
  「changes both stops …」，回 `readback_too_long`。換成 dev 的程式也同樣失敗；案例用執行當下的時間組摘要。
  本卡沒有修改 `apps/api`。另有 1 項第一次執行時等待覆誦逾時，重跑通過。略過的 4 項是 `w7-r03-rebook`，只在 GitHub Actions 執行。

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
