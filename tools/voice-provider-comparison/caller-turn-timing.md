# 來電時序離線驗收

VOICE-COMPARE-CALLER-TURN-TIMING-20261229 補上 F20 語音叫車比較的資料正確性檢查。比較工具在覆誦回執到達時可能搶答，空檔也缺少讓 worker 量測線路底噪的封包。這兩種情形都會造成確認失敗。

## 重跑

在有工作區依賴的 repo 根目錄執行下列指令。測試會乾淨編譯目前 HEAD 的 worker，核對來源與編譯結果，再使用本機回環連線。全程使用合成訊號與測試用憑證，無須設定供應商金鑰。

```bash
timeout 420s node_modules/.bin/vitest run tests/unit/voice-provider-comparison/{caller-media,compiled-worker-e2e}.test.ts -t 'comparison caller|caller timing|S3 through S6' --reporter=verbose
```

## 判讀結果

| 觸發條件                         | 實作與檢查位置                                                                                               | 驗收結果                                                                                                                                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 整段音訊同時送達，或插話清除播放 | `ari-loopback-leg.mjs` 的 `isPlaybackQuiet` 使用既有依訊息長度排程的播放佇列。由 `caller-media.test.ts` 驗證 | 兩段 200 與 300 毫秒的音訊需播滿 500 毫秒，再等指定安靜時間。FLUSH_MEDIA 同時取消播放中及排隊中的音訊，重新計算安靜時間                                                              |
| 來電者等待、開始說話、掛斷       | `caller-media.mjs` 的 `startCallerMedia`，由 `live-driver.mjs` 的 `openCall` 建立                            | 每 20 毫秒只送一包 160 位元組 μ-law。沒發話時送 0xff，關閉、中止、掛斷均停止                                                                                                         |
| S1 確認時機或底噪不足            | `compiled-worker-e2e.test.ts` 的 caller timing，`offline-booking.mjs` 的腳本與假 API                         | 兩者皆缺、只等播放、只送靜音均已覆誦且收到三個來電回合，建單 0 筆，S2 略過。只等播放時，報告 `metrics.tool_errors` 保留 `respond_to_confirmation` 的 `CONFIRMATION_SOURCE_AMBIGUOUS` |
| S1 與 S2 全程                    | 同一個編譯後的 worker 分別使用 Realtime 和 Live 協定                                                         | 查詢與選擇上下車地點，備單、覆誦、確認後建立 1 筆。以收據的 booking_ref 準備取消，再覆誦及確認，核對同筆已取消                                                                       |
| S3 至 S6 共用播完再說的規則      | `sendUtteranceAndWait` 和 S3 through S6 測試                                                                 | 四通均送靜音並等候整批開場語音播完。另測 S4 有效確認後只詢問取消條件，保留原單                                                                                                       |
| 同 SHA 審查、CI、合併 dev        | `same_sha_independent_review_ci_dev_merge`                                                                   | 由工單與 GitHub bus 記錄候選 SHA 及合併結果                                                                                                                                          |

負例只在測試中跳過 PBX 播放等待或丟棄空檔靜音。音檔自帶的前後靜音照送。合成確認音包含短暫近似提示音的起音和較輕的尾音，藉此檢查 worker 的回音及線路量測。兩種協定走實際的隔離確認和轉寫路徑，假 API 需取得 worker 綁定來電、覆誦與發話的證據才會變更記憶體中的訂單。

離線替身涵蓋 PBX、供應商、TTS、API 及訂單儲存。這項驗收不涵蓋真實模型辨識、正式資料庫、實體電話或部署。舊驅動重現、測試 SHA、退出碼和執行紀錄見工單指向的 `.local/voice-compare-caller-turn-timing-20261229/RESULTS.md`。
