# 配對錄音封存與逐版讀回

`UV-EXEC-028-DEV-12`。[`checkpointPairedArchive`](paired-archive.ts) 把一通電話的兩軌 PCM 交給 Worker 正式的 [`RecordingContinuation`](../../../../apps/voice-media-worker/src/recording/recording-continuation.ts)、`ObjectStoreRecorderObjectStore` 與 `ImmutableRecordingManifests` 封存，再依儲存端分配的版本逐一讀回。它取代測試裡直接回傳 `objectVersion: "1"` 與空 `checkpointRefs` 的 `finalizeRecording`。

這是測試函式，不是另一個執行入口，也不改產品。接上真 PBX 與資料庫由 `UV-EXEC-028-DEV-13` 處理。

## 接法

```ts
const store = new ArchiveTestStore(); // 每通一個
const archive = await checkpointPairedArchive(
  {
    voiceSessionId,
    carrierChannelId,
    captureId,
    scope,
    journal,
    client: store,
  },
  activeCapture,
);
// 掛斷後
const closed = await archive.close(terminalCapture, {
  closedEventId,
  stasisEndAt,
  inboundSha256,
  outboundSha256,
});
// 當作 runner 的 finalizeRecording
const finalization = await closed.finalize(scope);
const evidence = closed.evidence();
store.clear(); // 放在 finally
```

| 輸入              | 來源                                                                                                                        |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `journal`         | `append`、`read` 分別接 `VoiceBookingRepository` 的 `appendRecordingContinuation`、`readRecordingContinuation`              |
| `scope`           | API 核發的授權範圍，原樣傳入，不要自行組合。`recordingId` 是 `[voiceSessionId, legId]` 的 SHA-256，不符會拒絕               |
| `captureId`       | 啟動 PBX 錄音時產生的 UUID，和 `recordingId` 是兩個不同的值。取自啟動當下，不可取自讀回的錄音。掛斷前後兩份錄音都要相同     |
| `activeCapture`   | 取得錄音同意後、掛斷前，由 `AriHttpClient.readPairedRecording` 讀回                                                         |
| `terminalCapture` | 掛斷後經 [`cutPbxPairedCaptureAtStasisEnd`](../../../../apps/voice-media-worker/src/recording/pbx-paired-pcm.ts) 截止的錄音 |
| `closedEventId`   | 已寫入資料庫的 `call.ended` 事件 ID                                                                                         |
| `stasisEndAt`     | 同一筆事件的時間，不可取自待測的錄音。這是事件時間，錄音終點另以 PBX 截止點為準，兩者可以不同                               |
| 兩個 SHA-256      | 從 PBX 原始錄音檔另外解碼取得，依來電端、系統端的順序。若改用 `terminalCapture` 自己計算，就驗不出內容錯誤                  |

呼叫規則：

- 每段錄音只呼叫一次 `checkpointPairedArchive`。已有檢查點時，第二次會在寫入前拒絕。
- 寫入中途失敗可以重試，但要用同一份輸入。`close` 與 `finalize` 可重複呼叫，已登記的物件不會再寫，結果相同。
- 第一次通過核對的 `close` 會固定事件 ID、StasisEnd 與錄音終點。之後任何一項不同都會拒絕，包括只改 StasisEnd。
- `client` 只接受 `ArchiveTestStore`。傳入真實儲存桶的用戶端會被拒絕。
- 儲存端預設用本機時鐘。PBX 與測試須在同一台主機，否則「檢查點早於掛斷」的比對沒有意義。
- 每次 `close` 回傳的入口都指向同一段錄音，共用驗證結果。`evidence()` 只在最近一次 `finalize` 全部讀回相符後才有值。最近一次失敗，或之後又呼叫過 `close`，所有入口都要等重新 `finalize` 成功才能再取。並行時以最後開始的那次為準。
- `evidence()` 的內容是毫秒數、位元組數、片段數與版本數，不含通話、錄音或物件識別。
- 紀錄裡沒有授權時仍可封存，只供純音訊的隔離測試。`evidence()` 不會標示有沒有授權，正式流程要另外確認已掛接。

## 驗證內容

`close` 在寫入前核對：擷取 UUID、頻道、長度、UTC 起訖、PBX 截止點、StasisEnd、檢查點早於掛斷、檢查點前綴未變、兩軌不相同且都有聲音，以及兩軌各自的 SHA-256。

`finalize` 從儲存端讀回檢查點、最終清單和每個音訊片段，核對版本、時間、長度與 SHA-256，再把每一軌接起來和 PBX 錄音逐位元組比對。它也核對紀錄裡的片段、檢查點、關閉與終態沒有缺漏或重複，終態的授權等於目前掛接的授權，且重複執行得到同一版本。

| 情境                             | 結果                                                                                                                    |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| 掛斷在檢查點、音框中間或音框邊界 | 封存並讀回兩軌，重做不增加版本。其中一例的輸入由 Worker 正式的 PBX 解碼與截止函式產生                                   |
| 掉軌、靜音軌、截斷               | 拒絕，不寫入                                                                                                            |
| 兩軌交換、回音混入、兩軌相同     | 拒絕，不寫入                                                                                                            |
| 掛斷邊界不符                     | 拒絕：截止點不同、錄音晚於 StasisEnd、終點早於檢查點、檢查點晚於掛斷                                                    |
| 儲存端回傳異常                   | 檢查點、最終清單、兩個方向的片段，各試版本、內容、時間、長度改變與讀不到。只在第一次或最後一次讀取出錯也會拒絕          |
| 紀錄被改                         | 換版、錯摘要、缺檢查點、缺片段、清空索引、換成另一通的清單或檢查點，全部拒絕                                            |
| Worker 存錯但摘要一致            | 音訊內容錯、檢查點長度錯、把檢查點當成最終清單，全部拒絕                                                                |
| 寫入成功但回覆遺失               | 紀錄端沒有重複事件。儲存端重試後多一個無人引用的版本，最終清單不引用它                                                  |
| 識別不符                         | 錯 session、錯 leg、錯擷取、錯頻道，以及把 `recordingId` 和 `captureId` 互相代用，全部拒絕                              |
| 重試時改掛斷時間                 | 音訊與事件 ID 都相同，只改 StasisEnd 也拒絕。同值重試成功，不增加版本                                                   |
| 錄音授權                         | 終態帶目前已掛接的授權。未掛接、終態缺授權、授權人被換、已有新的掛接、授權紀錄整組消失或整組被換，全部拒絕              |
| 多次 `close`                     | 任一入口的 `finalize` 或 `close` 讀回失敗，所有入口都不再給證據。重新驗證成功後恢復。較舊的一次晚完成也不會蓋掉新的失敗 |

測試另用自己的 SHA-256 與 JSON 解析讀回，不只依賴函式自己的判斷。

## 執行

```bash
timeout 120s pnpm exec vitest run tests/e2e/voice-audio/api-db/paired-archive
```

不需要資料庫、網路或 PBX。既有的 PR 單元測試與語音離線清單會自動收錄這兩個測試檔。

## 不能推論的事

- 儲存端在記憶體內，沒有驗證 GCS 的權限、保留期限或版本行為。
- 音訊檢查點只代表當時已錄到的聲音，不代表乘客同意錄音或確認訂車。
- 本卡的音訊是合成單音。封存結果與 PBX 一致，不代表 PBX 錄對了人。真通話要另外拿來電原音和系統播放的聲音各自比對方向。
- 沒有經過電信線路，`livePasses` 維持 0，不能登錄 `live_bidirectional_recording_evidence`。
