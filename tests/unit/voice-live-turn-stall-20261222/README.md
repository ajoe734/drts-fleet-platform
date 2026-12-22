# DEV-FIX-45D0C4DEA8E788D7：語音通話停滯（voice-live-turn-stall）

原卡 `VOICE-E2E-LIVE-PROVIDER-001-DEV-4` 保留原交付與外部驗收。本卡只做離線重現與
worker 修正，沒有付費模型呼叫，沒有推送原卡分支，也沒有改 full-booking harness 或
工作流程檔。**本卡通過不代表實測驗收通過。**

基準：`origin/dev` `e19d7e03cee00a50149856738d2d09110241ccfc`。

## 收據

GitHub run 51017955639，候選 `c1f6ae1aa3fee0907a7845fe73e2c77896b221a9`（已含上述基準）。

- 候選 README 記載的主工作區目錄 `c1f6ae1aa/20261222T0930Z/` 在本機找不到，因此以唯讀
  方式重新下載 artifact 17531240895。zip 的 sha256
  `77dd34dcf93bc7c6b509e74ddf6c3d7207c8059fd2043a0b276eb16b831432d8` 與 GitHub 記錄相符。
- `receipt.json` 的 sha256 為
  `60be2e530635287e256b1805034fe4b551d08e8a83430a757ed47e4c48ea77f1`。
- 本機位置：主工作區 `.local/dev-fix-45d0c4dea8e788d7/receipt/`。

## 中斷點

| 項目           | B01（call 0）                                                           | B01-reject（call 1）                                                                  |
| -------------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| 最後有效事件   | 來電者第 2 段（route）之後，provider 結束一個輸出 0 token 的回合        | 96,396 ms 收到播放完成標記，當時 2,426 個回傳封包已全部送達                           |
| 中斷點         | worker 之後沒有送出空回合續推                                           | worker 沒有完成武裝，`confirmation` 停在 `readback_playing`                           |
| 直接證據       | `stall_code=model_no_audio`、`empty_turn_nudges=0`、`usage[1].output=0` | `playout.markers=1`、`cancelled_messages=0`、`readback.completed=0`、`confirmation=0` |
| 最後一次工具   | 無，整通沒有工具呼叫                                                    | 70,181 ms 第二次 `present_confirmation` 的回覆                                        |
| 通話結束的原因 | harness 單輪 60 秒逾時                                                  | 推定同為 harness 單輪 60 秒逾時，不是來電端先掛斷                                     |
| 歸因           | provider 沒出聲是起因；worker 沒有續推使通話無法恢復                    | worker 缺陷                                                                           |

判讀依據：

- `stallCode()` 只有在該輪 `live.completed` 增加且沒有回傳封包時才回報
  `model_no_audio`。所以 B01 的回合確實結束過。候選 README 寫「`live.completed` 未前進」，
  與程式不符。
- `empty_turn_nudges` 從通話開始就計數，不受覆誦是否完成影響。0 代表整通沒有送出續推。
- 兩通的 `elapsed_ms` 減去 60,000 分別為 24,917 與 64,130 ms。後者緊接 65,726 ms 的
  地點工具呼叫，符合 route 音檔送完的時間。`converse()` 每輪以 60 秒為限，而
  `stage="readback"` 時不寫 `stall_code`，所以收據沒有留下逾時代碼。這是推算，收據沒有
  直接記錄結束原因。

## 根因與修正

### B01-reject：工具時限中止了覆誦

`NativeVoiceCallRoute.enqueueToolProposal` 為每次工具執行建立 10 秒時限，
`present_confirmation` 又把同一個訊號傳給覆誦播放。覆誦按實際時間播放，超過 10 秒就一定
被中止：`awaitPlaybackBoundary` 提早拒絕，稍後到達的完成標記沒有人接收，確認永遠不會武裝。
已送到 PBX 的聲音仍會播完，所以來電者聽得到完整覆誦，系統卻不再等答覆。

修正：覆誦改用自己的 45 秒時限（`NATIVE_READBACK_DEADLINE_MS`），與同檔既有的
`playReadback` 路徑共用。單次覆誦音訊上限仍是 30 秒。斷線、插話、掛斷照舊立即中止。
武裝條件沒有放寬，仍須等到完成標記與 API 回應。

既有長覆誦測試沒有發現，是因為 Vitest 的假時鐘不涵蓋 `AbortSignal.timeout`，模擬的
26 秒在真實時間只有數百毫秒。本測試把它接到同一個假時鐘。

### B01：來電者續講會永久取消續推

provider 在句中停頓就結束空回合時，worker 會排定 3 秒後續推。來電者接著說完後半句，
`cancelEmptyTurnNudge()` 直接取消，之後不再排程。若 provider 也沒有回應後半句，雙方都會
一直等下去。空回合帶 `interrupted` 時則從未排程，結果相同。

修正：來電者說話改為暫緩續推（`holdEmptyTurnNudge`），等本機判定語句結束再重新計 3 秒
（`resumeEmptyTurnNudge`）。模型有音訊或工具輸出、改送其他提示或斷線時才真正取消。連續
兩次續推無效就中止連線的上限不變。確認回答收集或判斷期間仍不續推。

收據支持這條路徑，但不能單獨證明：B01 空回合的輸入只比前一回合總量多 71 token，而 route
音檔長 4.74 秒，以每秒約 25 token 估算約 118 token，顯示回合在句子中途就結束。收據沒有
事件時間或 `interrupted` 標記，無法分辨是哪一種空回合。兩種都已重現並修正。

## 假設對照

同一份測試先在未修改的 `e19d7e03c` 產品碼執行，再於修正後執行。修正前 4 失敗、8 通過；
修正後 12 通過。

| 假設或保護                          | 修正前 | 修正後 | 結論                             |
| ----------------------------------- | ------ | ------ | -------------------------------- |
| 26 秒覆誦，標記到達後武裝並隔離判斷 | 失敗   | 通過   | 根因。`interrupted` 取代完成事件 |
| 2 秒覆誦，同一流程                  | 通過   | 通過   | 標記處理與隔離連線本身正常       |
| 完成標記未到                        | 通過   | 通過   | 不武裝；收據顯示標記已到，排除   |
| 覆誦中插話或掛斷                    | 通過   | 通過   | 不武裝                           |
| 句中空回合，provider 不回應後半句   | 失敗   | 通過   | 根因。修正後恰好續推一次         |
| 句中空回合且帶 `interrupted`        | 失敗   | 通過   | 同上                             |
| provider 以音訊或工具回應後半句     | 通過   | 通過   | 不多送續推                       |
| 工具回覆之後的空回合                | 通過   | 通過   | 原本就會續推，排除               |
| 覆誦後的空回合遇到來電者回答        | 通過   | 通過   | 交給隔離判斷，不續推             |

測試使用正式的 `NativeVoiceCallRoute`、`GeminiLiveDuplexSession`、
`createNativeToolCallExecutor`、覆誦播放器與 `ExternalMediaSocket`。替身只有 provider
wire、Asterisk wire（按 8 kHz 實際時間播放後才回標記）、Voice API client 與覆誦音檔。

## 驗證

| 檢查                                                                     | 結果                           |
| ------------------------------------------------------------------------ | ------------------------------ |
| `timeout 300 npx vitest run tests/unit/voice-live-turn-stall-20261222`   | 修正前 4 失敗；修正後 12 通過  |
| `timeout 570 npx vitest run $(ls -d tests/unit/voice-*)`                 | 5,598 通過、67 跳過、0 失敗    |
| ESLint、Prettier（三個變更的 TypeScript 檔）                             | 通過                           |
| `tsc`（worker 全部原始碼加本測試，`@drts/contracts` 對應到本分支原始碼） | 0 錯誤                         |
| worker 套件自己的 `tsc -p tsconfig.json`                                 | 本機 contracts 建置過期，待 CI |

67 項跳過為既有測試，不計為通過。

付費流程核對：`voice-full-booking-sim.yml` 只在 full-booking 目錄或該檔變更時觸發，且限定
分支名稱結尾為 `/voice-e2e-live-provider-001-dev-4`。本分支兩者皆不符合。
`voice-sip-llm-sim.yml` 的路徑也不符，`voice-d2-live-provider-probe.yml` 只能手動觸發。

## 交回原卡

接回位置：`VOICE-E2E-LIVE-PROVIDER-001-DEV-4`。合併版本以本卡 candidate lifecycle 記錄為準。
是否再付費執行由使用者決定。

仍未知：

- B01 的 provider 為何不回應後半句，以及它收到續推後是否會出聲。
- B01 的空回合是否帶 `interrupted`。
- 第二次 `present_confirmation` 是否收到忙碌回覆。收據沒有保留可比對的分類。
- 真 Asterisk 的行為。此收據的媒體路徑是 `ari_loopback`。

harness 建議補上的觀測欄位（交回 Claude2，本卡未改）：

- 每個 `turnComplete` 與 `usage` 的時間、是否 `interrupted`、是否有輸出。
- `confirmation_readback_interrupted` 的次數與時間。目前只計算完成事件。
- `stage="readback"` 逾時也要寫入 `stall_code`，並記錄結束原因是逾時、BYE 或外部中止。
- 忙碌回覆的固定分類碼。

已知但未改：覆誦因其他原因中斷且來電者沒有說話時，worker 只告知模型中斷，不要求它發話。
本收據沒有顯示這種情況，因此未納入修正。
