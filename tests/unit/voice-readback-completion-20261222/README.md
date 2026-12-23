# VOICE-READBACK-COMPLETION-NOT-MARKED-20261222

付費模擬第 21 次（GitHub run 51017955639，候選 `c1f6ae1aa`）B01-reject：覆誦播完、
播放標記也回來，worker 卻沒有回報已播完。本卡只做離線重現與修正，沒有付費呼叫。
**本卡通過不代表實測驗收通過。**

## 結論

`playConfirmationReadback` 不是卡住，是提早返回 `false`。

第 21 次的候選把 `present_confirmation` 的 10 秒工具時限也套在覆誦播放上。約 24 秒的
覆誦播到第 10 秒，等待標記的動作就以 `TimeoutError` 中止。逾時不會送 `FLUSH_MEDIA`，
所以 PBX 照樣播完並回傳標記，但已經沒有人在等。這與收據的 `markers=1`、
`cancelled_messages=0`、`completed=0` 及沒有 readback-completed 呼叫一致。

主要缺陷已由 #4320（`73bc60447`，DEV-FIX-45D0C4DEA8E788D7）修正並合併到 dev，改為覆誦
自有的 45 秒時限。該提交晚於第 21 次的候選。本卡另外找到同一原因的剩餘缺口：TTS 合成
最長 15 秒，加上最長 30 秒覆誦，在 45 秒時限內沒有餘裕留給 API 回報，仍會播完卻回報
中斷。本卡把時限改為 55 秒（15 + 30 + 10）。

任務列出的其他假設：

| 假設                                | 結果                                                               |
| ----------------------------------- | ------------------------------------------------------------------ |
| 播放中第二次 `present_confirmation` | 排除。收到忙碌回覆，不呼叫 API，不影響播放                         |
| 播放中另一次 `capturePlaybackFence` | 排除。等待標記期間會直接拒絕，不推進 `playbackGeneration`          |
| 標記 id 不符                        | 排除。不符的標記被忽略，正確標記仍會完成                           |
| `invalidatePlaybackBoundary`        | 只在 flush、斷線或丟棄音訊時發生；收據 `cancelled_messages=0` 不符 |

收據沒有記錄 worker 內部的中止原因，因此「逾時」是以同版程式碼重現得到，不是收據直接
記載。第二次呼叫收到的是否為忙碌回覆，收據同樣沒有記錄。

## 測試範圍

既有測試沒有串完整條路：full-booking `offline.mjs` 以替身取代
`playConfirmationReadback`；`voice-live-turn-stall-20261222` 用自製的 Asterisk 替身，也
沒有經過 `PbxGateway`。

本測試使用正式的 `PbxGateway`、`StasisCallController`、`AriHttpClient`、
`ExternalMediaSocket`、`attachNativeVoiceCallBridge`、`NativeVoiceCallRoute`、
`GeminiLiveDuplexSession`、工具執行器與覆誦播放器，對接正式的
`AriLoopbackProtocolCore`。涵蓋 loopback 自己計時，以及由 harness 計時（第 21 次的
模式）。替身只有 TCP 連線、admission、Voice API client、provider 連線與 TTS 音檔。
不開任何連接埠。

`AbortSignal.timeout` 必須接到假時鐘，否則模擬的 24 秒不會觸發時限，缺陷會被遮蔽。

## 結果

同一份測試檔在三個版本執行
`timeout 300 npx vitest run tests/unit/voice-readback-completion-20261222`：

| 案例                                            | `c1f6ae1aa` | dev `67c537cf4` | 本卡 |
| ----------------------------------------------- | ----------- | --------------- | ---- |
| 24 秒覆誦、0.5 秒後重複呼叫、來電者回答（3 案） | 失敗        | 通過            | 通過 |
| 合成 14.9 秒加 30 秒覆誦                        | 失敗        | 失敗            | 通過 |
| 不符的標記與第二次 capture                      | 通過        | 通過            | 通過 |
| 插話、PBX flush、掛斷：不回報完成（3 案）       | 通過        | 通過            | 通過 |

失敗案例的中止原因都是 `TimeoutError`。fence、錄音告知檢查與武裝條件都沒有改。

## 交給 VOICE-E2E-LIVE-PROVIDER-001-DEV-4

- 該卡分支在 `d00ed871e` 尚未包含 #4320。沒有先併入 dev 就再跑付費模擬，會重現同一
  失敗。是否再跑由使用者決定。
- 建議 harness 另外記錄 `confirmation_readback_interrupted` 的次數與時間，以及覆誦訊號
  的中止原因（`TimeoutError` 或 `AbortError`）。

## 驗證

| 檢查                                                         | 結果                                          |
| ------------------------------------------------------------ | --------------------------------------------- |
| `timeout 590 npx vitest run $(ls -d tests/unit/voice-*)`     | 退出碼 0；5,662 通過、67 跳過（既有）、0 失敗 |
| `node --test tests/d2/voice-customer-service/*.test.mjs`     | 退出碼 0；341 通過                            |
| ESLint、Prettier（變更檔案）                                 | 通過                                          |
| `tsc`（worker 原始碼加本測試，contracts 對應到本分支原始碼） | 0 錯誤                                        |
| worker 套件自己的 `tsc -p tsconfig.json`                     | 本機 contracts 建置過期而失敗，待 CI          |

原始輸出與退出碼在主工作區 `.local/voice-readback-completion-not-marked-20261222/`。
