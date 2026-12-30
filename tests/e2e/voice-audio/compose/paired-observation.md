# 隔離預約掛斷後的錄音診斷

`runBooking` 已核實 SIP 對話、同意按鍵與原始來電腿。掛斷後，若
`bookingReadback.afterHangup` 回報 `missing_recording_proof`，本機
`booking.json` 才增加 `pairedObservation`。舊收據及成功收據可省略此欄。
這些數值不參與訂車、錄音、轉接、派單或正式案例的通過判定。

| 欄位                                      | 觀測範圍                                                                                                                                     |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `caller`、`callee`                        | 原本 `readCall` 驗過的同一 SIP 對話，分別從話機送出及送回話機。每個方向獨立計算。                                                            |
| `sameCarrierEnds`                         | 在當次讀取開始時已觀測到的 `StasisEnd` 數量。核對通道和 PBX。若 SIP 對話或建立時間矛盾，或事件早於通道建立，排除該筆。其餘重複事件分別計數。 |
| `closureSeen`                             | 該來電腿的 journal 是否有通過原有身分、截止時間及唯一性檢查的 closure。                                                                      |
| `completed`、`orderBound`、`evidenceSeen` | 同次取得的錄音工作是否完成、是否綁定訂單、是否讀到非空的錄音證據參照。只記布林值或 `null`。                                                  |

每向只比較同一 SSRC 中相鄰的 160 取樣 PCMU 封包。序號與 RTP 時戳分別以
16 位及 32 位回捲計算，增量必須為 1 及 160。按鍵、換流、缺包或不合法的
時間會中斷比較。以擷取端 UTC 每 20 毫秒分槽，僅計兩個封包所在槽之間
完整空出的槽。這是擷取端的到包間隔，無法據此認定 PBX 內部有掉音。

- `pairs` 為可比較的相鄰封包對數，`peakUs` 為最大到包間隔，單位為微秒。
- `gaps` 為出現空槽的間隔數，`emptySlots` 為空槽總數，`longest` 為單次最多連續空槽。
- `null` 表示無法判定。缺失的通話方向、缺少身分的事件或逾期才回來的資料都不能當成零。

錄音讀回沿用 8 秒期限，派車讀回沿用 38 秒期限。測試指定 0 代表只讀一次。
每次非同步讀回完成後先檢查中止與期限，才保留這次的工作、收據與診斷。
若後一筆已過期，保留上一筆在期限內取得的結果。逾期後不另查資料補齊證據。
原始識別碼、音訊、逐字稿、錯誤內容和證據參照不寫入新增欄位。

在儲存庫根目錄執行離線回歸，涵蓋缺件、晚到、中止、跨通、舊收據與原有成功及拒絕路徑。

```sh
timeout 240s node --test --test-concurrency=1 tests/e2e/voice-audio/compose/{paired-observation,drive-call,booking-integration,concurrent-calls,rejection-call}.test.mjs
```

## 其他逾時

- 觸發通話已掛斷且媒體歸屬通過，才會等候封存。若為
  `missing_trigger_archive`，在原來的 8 秒內每秒至多抽查一次同通
  journal，使用相同的來電腿和截止檢查。最後一筆期限內的抽查只供
  `pairedObservation` 顯示，不替代成功路徑的完整錄音讀回。
  查詢出錯、來源不符或重複的結案一律為未知。若首個失敗早於封存，
  即使清場也失敗，仍保留首個錯誤，清場結果記在 `released`。
- 預約 `readback_timeout` 在收完封包後，若同一 SIP 通話可唯一辨認完整
  回讀，`readbackTiming.readbackLastToByeUs` 記錄回讀末包到 BYE 的微秒數。
  這個時間差不代表來電端聽完、播放確認送達或訂單成立。
  `speechEndedMs`、`ackMs` 和 `awaitingMs` 只保留原時限內已收到的時序，
  欠缺證據時為 `null`。不把封包時間與程序內單調時鐘直接相減。
