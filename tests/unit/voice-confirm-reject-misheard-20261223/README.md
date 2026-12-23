# VOICE-CONFIRM-REJECT-MISHEARD-20261223

付費模擬第 22 次（GitHub run 51408490862，候選 `940416fe7`）B01-reject：來電者拒絕，
隔離判斷卻送出 `confirm`；API 以 `CONFIRMATION_SOURCE_AMBIGUOUS` 擋下，之後沒有重問，
通話無聲等待約 33 秒。本卡只做離線重現與修正，沒有付費呼叫。
**離線通過不代表付費模擬或實機通話通過。**

## 結論

三個缺陷互相遮蔽，必須一起修：

1. **誤判**：送往判斷連線的音訊缺少起音，也把較輕的音節換成靜音，而且沒有任何檢查能
   否決模型的 `confirm`。
2. **佐證被拒**：判斷連線送出工具呼叫後，緊接著結束自己的回合（`turnComplete`）。
   worker 把它當成斷線，撤銷了還在等 API 的判斷，送出的 `sourceUtteranceRefs` 因此是
   空陣列。成立的條件是 `voice-confirmation.service.ts` 的
   `trustedContext.sourceUtteranceRefs.length === 0`，後面的逐欄比對沒有執行到。
   **API 的檢查是對的，沒有修改，也沒有放寬。**
3. **卡住**：同一次關閉也讓 API 結果無處可送，主對話不知道判斷失敗，沒有人再開口。

只修第 2 項時，六種拒絕說法都會在真 PostgreSQL 寫入一筆成功的回電
（見下表「變異檢查」）。

## 逐項證據

「舊版」是 `5fed50e43` 的三個 worker 原始碼檔，搭配本目錄同一份測試。

| 驗收項                   | 修改位置                                                                                                            | 舊版 → 修正版                                                                                                                                                                                                                                    | 測試                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| (1) 起音與輕音節         | `native-voice-route.ts`：`assessCallerLevel`、`collectAnswerLead`、`handleInboundAudio`                             | reject 音檔 85 個封包，舊版從 572 RMS 開始，前面的 102、240 遺失，中段 100–370 RMS 全變靜音；修正版送出 52 個封包，兩者都保留                                                                                                                    | `answer-audio.test.ts`                                              |
| (1) 不依賴模型的保護     | `native-confirmation-wiring.ts`：`isExplicitConsent`；`gemini-live-duplex-session.ts`：`confirmationTranscript`     | 舊版原樣轉送 `confirm`；修正版只有在獨立的輸入轉錄全句都是同意用語時才送 `confirm`，否則改送 `unclear`                                                                                                                                           | `spoken-consent.test.ts`、`caller-refusal.test.ts`、PostgreSQL 套件 |
| (2) 佐證                 | `gemini-live-duplex-session.ts`：`finishIsolatedTurn`                                                               | 舊版：真 API 回 `CONFIRMATION_SOURCE_AMBIGUOUS`、`refs=[]`、沒有佐證；修正版：`ok`，回電 1 筆、確認 1 筆                                                                                                                                         | `api-evidence.postgres.test.ts`                                     |
| (2) 回合結束的時間差     | 同上                                                                                                                | `VOICE-E2E-LIVE-PROVIDER-001-DEV-4` 的離線重現：API 每步 8 ms，`turnComplete` 在工具呼叫後 3、5、10、15 ms 到達。舊版 36 案全失敗：同意沒有佐證、結果沒有回到主對話、誤判的 `confirm` 原樣送出；修正版同意成立一次，拒絕、更正與無法判定都不成立 | `caller-refusal.test.ts`                                            |
| (2) 每一欄的負向測試     | 無（API 未改）                                                                                                      | 來源缺少／多筆／不符、佐證缺少、回音、播放序號前後、世代前後、通話、確認編號、回應、工具呼叫、請求編號、inputEpoch、武裝時的 epoch：全部仍拒絕、不寫入，並重問                                                                                   | `api-evidence.postgres.test.ts`                                     |
| (3) 有限次重問，再轉人工 | `native-voice-route.ts`：`finishIsolatedDecision`、`retryConfirmation`、`watchConfirmation`、`handOverConfirmation` | 舊版 0 次重問；修正版重問 2 次、最後提示 1 次，再呼叫既有的 `request_handoff` 並告知來電者結果。每次無聲等待上限 8 秒。回音參考上限 30 秒，26 秒覆誦後的重問會超出；此時仍照樣提示並轉人工                                                       | `caller-refusal.test.ts`、PostgreSQL 套件                           |

### 「不要被切成要」的假設

起音遺失與輕音節變靜音**屬實**。但本機語音辨識（Vosk 中文模型）聽舊版送出的 reject 音訊，
仍辨識得出否定詞。因此音訊截斷是缺陷，**不能證明**它就是這次誤判的唯一原因；付費模擬的
收據沒有保存送判音訊。這也是為什麼保護不能只靠補音訊。

同一合成器的八個短句中，修正版 `confirm`、`reject` 與兩個短句會送判；三個短句被既有的
回音檢查丟棄並重問；一個短句全程低於 VAD，不會開啟判斷。音檔與測試覆誦是同一合成
語者，回音檢查較容易誤判，所以比例不能推論到真人。

### 保護只往安全方向改判

- `confirm` 可以降為 `unclear`。`reject`、`correct`、`unclear` 一律原樣送出。
- 沒有收到轉錄、2.5 秒內不完整、含任何同意用語以外的字、問句、只有「要」，都不算同意。
- 起音前音訊超過 1 秒、尾音超過 0.5 秒、聲音跨過覆誦結尾、線路底噪沒有量到，或回答的是
  「要不要轉真人」，都標為不確定，`confirm` 會降為 `unclear`。
- 轉錄只留在記憶體，不寫入紀錄，也不送往 API。

### 判斷結果怎麼回到主對話

- 同意、拒絕、更正，以及重問也無法解決的 API 錯誤（例如提案過期）：以
  `[CONFIRMATION_RESULT]` 把 API 的實際結果傳給主對話。
- `CONFIRMATION_SOURCE_AMBIGUOUS`、`NEWER_INPUT_PENDING` 與無法判定：只傳
  `[CONFIRMATION_ANSWER_DISCARDED]`，說明沒有取得可用答覆並要求立即重問。兩種都傳會讓
  主模型回應兩次，所以只選一種。次數用盡後改傳轉接真人的結果。

### 沒有把覆誦回音帶入

起音前與輕音節只有在音量高於「覆誦播放期間這條線路實際回傳的音量」（第 95 百分位的
2 倍）時才送出。另外仍用既有回音比對，確定相同就整段捨棄。達到 VAD 音量的部分，回音
檢查與先前完全相同。

## 執行結果

環境：開發 VM、Node 22、Vitest 4.1.4、隔離的 PostgreSQL 容器（用完即刪）。

| 命令                                                                                                                                                |  通過 | 失敗 | 略過 |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ----: | ---: | ---: |
| `npx vitest run tests/unit/voice-confirm-reject-misheard-20261223/{answer-audio,caller-refusal}.test.ts`，舊版原始碼                                |     5 |   87 |    1 |
| 同上，修正版                                                                                                                                        |    92 |    0 |    1 |
| `spoken-consent.test.ts`，修正版                                                                                                                    |    54 |    0 |    0 |
| `UV_BOOKING_TEST_DATABASE_URL=… npx vitest run …/api-evidence.postgres.test.ts`，修正版                                                             |    31 |    0 |    0 |
| 同上，舊版原始碼（同意一次、拒絕一次兩案）                                                                                                          |     0 |    2 |   29 |
| 變異檢查：保留其他修正，但讓 `isExplicitConsent` 永遠回傳 `true`，六種拒絕                                                                          |     0 |    6 |   25 |
| `UV_BOOKING_TEST_DATABASE_URL=… npx vitest run tests/integration/voice-customer-service/r03-confirm-utterance-evidence.integration.test.ts`，修正版 |    98 |    0 |    0 |
| 全部 `tests/unit/voice*`，175 個檔案，修正版                                                                                                        | 6,023 |    0 |   99 |
| 其他目錄中引用語音 worker 或相關服務的 45 個檔案，修正版                                                                                            |   718 |    0 |    0 |

產品程式自 `1f984ce3a` 起沒有再改；之後只動測試與本文件。全部 voice 測試另有 2 項 todo。

### 既有測試的修改

5 個既有檔案的 provider 替身原本沒有送出輸入轉錄，新保護因此不成立確認。只替替身補上
轉錄訊息，沒有刪除或放寬斷言，也沒有讓缺少轉錄的 `confirm` 通過：

- `voice-confirmation-readback-wiring-20261209/main-confirmation-readback-wiring.test.ts`
- `voice-live-turn-stall-20261222/turn-stall.test.ts`
- `voice-readback-completion-20261222/readback-completion.test.ts`
- `voice-no-audio-readback-stall-20261222/no-audio-readback-stall.test.ts`
- `voice-r03-confirm-utterance-evidence-20261210/confirmation-providers.test.ts`：原本把
  「回合一結束就撤銷判斷」（本次的缺陷）寫成預期行為。改為第一次 `turnComplete` 不撤銷，
  第二次才關閉並撤銷；其餘撤銷情境的斷言不變。

### 型別檢查

候選 `1f984ce3a` 的 CI（run 51424277904，job 158901519340）在 Typecheck 失敗，錯誤都在
`caller-refusal.test.ts` 的 API 替身型別。上一輪只檢查了 worker 原始碼，沒有跑包含測試檔的
root 設定。已在本機重現並修正：本次變更的 10 個測試檔、`apps/voice-media-worker` 與
`apps/api` 的型別檢查都是 0 錯誤。本機 root 檢查仍有其他 App 的錯誤，原因是本機沒有連結
`@drts/tenant-auth`、`@drts/passenger-client` 等套件，沒有一筆在語音檔案；root 的完整結果以
CI 為準。

略過的 1 項是本機音檔擷取，需要 `VOICE_CONFIRM_CORPUS`。CI 沒有替 `tests/unit` 提供
PostgreSQL，所以 `api-evidence.postgres.test.ts` 在 CI 會略過，結果以本機執行為準。

替身：provider socket、PBX 通話端、HTTP 與 capability 傳輸、簡訊寄送與驗證碼。單元測試
另以替身取代 API。route、VAD、回音檢查、Gemini session、執行器、覆誦播放器、API 服務、
repository 與 migration 都是正式程式碼。

## 未驗證與限制

- **Gemini 是否穩定回傳輸入轉錄**：官方文件有 `inputTranscription`，但沒有保證與工具呼叫
  的先後，也沒有在手動語音活動模式下的實測紀錄。缺少的證據是一次真實連線的事件順序。
  若它不回傳，所有同意都會變成重問，最後轉人工：不會誤下單，但也無法自動完成。
- **第 22 次的 `turnComplete` 時點**：收據沒有記錄判斷連線的事件。重現結果與收據的錯誤碼、
  `response=none`、沒有重問三者一致，但不是收據直接記載。
- **模型在真實通話是否還會誤判**：離線無法判定，保護的設計前提就是它可能再發生。
- 線路底噪或回音很大時，低於底噪兩倍的輕音節無法與回音區分，仍會變成靜音。
- 全句音量都低於 VAD 時不會開啟判斷，由主對話處理；它沒有佐證，API 不會成立確認。
- OpenAI 路徑沒有獨立轉錄，沒有第 1 項的轉錄保護。
- 錄音告知的同意使用同一種隔離判斷，也沒有第 1 項的保護。它不建立預約，不在本卡範圍，
  建議另開卡。
