# VA-B01 雙連線離線對照

在 Node 測試中使用正式 Gemini 雙工 session 和記憶體 socket。訂車和派遣走原 driveCall、createNativeProviderStageFactory 和 bookingReadback。API、資料庫、通話及錄音輸入為合成資料。只接受鎖定版本、綁定該輪次的離線 worker。這個入口不撥號，不產生 SIP、D2 或 D3 成功結果。兩步都保留 live_not_authorized。

主對話建立後，先封存工具對、回讀、錄音同意及 ARI 來電腿。乘客回答後，由原生觀測器驗證原始傳輸、主對話與確認子連線。獨立的 API 觀測須有同一筆播放 ACK，位置在呈現與確認判讀之間。確認當下的輸入版本、回答和 SQL 必須一致。只允許原生觀測器驗出的單次憑證通過第二條連線檢查，未帶憑證仍只接受同一條連線。真實 GeminiLiveDuplexSession 在未啟用輸入逐字稿時觸發的 N1-N2 本地 `prepare_booking(on_demand)` 時序澄清（`needs_input`、不呼叫 API）由 `judgeNativeBooking` 嚴格驗明後，才可在 API 訂車序列前對齊。打到 API 的 `prepare_booking` 仍只允許一次；未帶原生憑證時沿用原單連線與單次 `prepare_booking` 規則。

訂車時固定同通及同筆訂單的 SQL 結果，結案及派單前後再查。確認錄音、收據、派遣工作和最後的派單編號都一致。對照包括錯綁、等待時換單、缺少回覆、早到或重複呼叫、關閉及中止。

從專案根目錄執行以下測試。

```sh
timeout -k 10s 300s node --test --test-concurrency=1 tests/e2e/voice-audio/compose/{drive-call,native-booking-bridge}.test.mjs tests/e2e/voice-audio/provider/native-booking-tools.test.mjs
```

正式環境仍須原本的授權、音訊、SIP、實際工作程序與訂單證據。離線測試不調整任何營運門檻。

兩份既有測試檔各自當作程式入口時註冊原本的案例。匯入測試輔助函式時只提供函式，避免同案在不同檔案重複登記。
