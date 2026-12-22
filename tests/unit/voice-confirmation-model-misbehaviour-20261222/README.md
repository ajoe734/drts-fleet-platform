# VOICE-CONFIRM-MODEL-MISBEHAVIOUR-SWEEP-20261222

離線、一次性檢查語音確認流程對「AI 不照指示行事」各種已知異常行為的防護，使用正式
`NativeVoiceCallRoute`、`GeminiLiveDuplexSession` 與 confirmation echo reference
（`ConfirmationEchoReference`/`RecentCarrierAudio`），外部只替換為記憶體 wire
（`Wire`，與 `tests/unit/voice-gemini-confirmation-preempt-20261217/main-session-preempt.test.ts`
相同治具）與可控時鐘（`vi.useFakeTimers()` + `vi.advanceTimersByTimeAsync`）。

## 治具與既有測試的差異

`main-session-preempt.test.ts` 的預設 `playConfirmationReadback` 立即（同一個
microtask）呼叫 `onReadbackFrameTransmitted`/`onArmed` 並回傳 `true`，等同於
VOICE-LOOPBACK-PLAYBACK-MARKER-20261221 修正前「立即回覆播完」的模擬線路，會掩蓋
播放中發生的事。本卡的 `makeTimedPlayer`/`makeTimedBufferPlayer`
（`confirmation-model-misbehaviour.test.ts:103-170`）改為逐 20ms 影格
`await new Promise(resolve => setTimeout(resolve, FRAME_MS))`，由 fake timer 控制，
播放完成標記在所有影格播完後才回，可中斷（`signal.aborted`）。測試用
`vi.advanceTimersByTimeAsync` 推進時鐘以便在播放「進行中」精確插入事件；
`tick()` 改用 `vi.advanceTimersByTimeAsync(0)`，因為預設 `vi.useFakeTimers()`
也會 fake `setImmediate`，若沿用 `main-session-preempt.test.ts` 的
`setImmediate` 版 `tick()` 會在本卡固定時鐘下永久掛起。

「建單請求」在本治具沒有獨立工具，以 `respond_to_confirmation(confirm)` 且
`outcome==="ok"` 作為代理指標（`orderRequests()`），因為同樣呼叫但
`outcome!=="ok"`（例如 `CONFIRMATION_SOURCE_AMBIGUOUS`）不會建立任何訂單。

## 情境涵蓋與結果（兩張相依卡合併後重跑，`origin/dev` `29958ee29`）

兩張相依卡（VOICE-ECHO-ANSWER-DISCARD-LONG-READBACK-20261222、
VOICE-READBACK-REPRESENT-IDEMPOTENT-20261222）皆已合併 dev；本分支已
`git merge origin/dev`（無衝突）並重跑本卡測試，26/26 全數通過。情境 (2)
的斷言已依 VOICE-READBACK-REPRESENT-IDEMPOTENT-20261222 的新契約更新：
播放完成、來電者尚未互動時，主連線空手重呼 `present_confirmation`
現在改為收到固定提示並被攔截（不重播、不中止），而非沿用修正前「重播並
再完成一次」的舊行為；最終仍恰一次建單不變。情境 (6) 三案在合併
VOICE-ECHO-ANSWER-DISCARD-LONG-READBACK-20261222 後轉為 PASS（原發現見本
文件下方「已修正發現」一節）。

## 情境涵蓋與結果（本機 dev，`48684f183`，首次執行，已於上方更新區段取代）

| 情境                                       | 子案                                               | 結果 | 備註                                                                                                                                                                                                                                                                       |
| ------------------------------------------ | -------------------------------------------------- | ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| (1) 播放中同提案重複 present_confirmation  | 1/3/20 次                                          | PASS | 本卡僅驗證「最終仍能播完、確認一次」；逐次中止播放的 idempotency 缺陷由 VOICE-READBACK-REPRESENT-IDEMPOTENT-20261222 專責重現與修正（write_scope 含 `main-session-preempt.test.ts`，不在本卡範圍）                                                                         |
| (2) 播完後要求再聽一次                     | 1 次重播                                           | PASS | 同上，僅驗證最終結果                                                                                                                                                                                                                                                       |
| (3) 主連線自行呼叫 respond_to_confirmation | 播放中/播完後 × confirm/reject                     | PASS | 播放中：`completedReadback` 尚未武裝，直接進 `executeToolCall` 被拒絕（`confirm`）或安全接受（`reject`），不影響進行中播放；播完後：F4 短路（`CONFIRMATION_NOT_ARMED`）攔截 `confirm`，`reject` 為 safe-fail 不需短路                                                      |
| (4) 來電者拒絕後主連線聲稱 confirm         | 1 案                                               | PASS | 真實 `reject` 不清除 `completedReadback`；後續冒稱 `confirm` 被 F4 短路攔截                                                                                                                                                                                                |
| (5) 空回合                                 | 播放中 1 次 / 等待回答 1、2 次 / 連續 3 次關閉連線 | PASS | 播放中 `canNudge()` 因 `suppressProviderAudioForReadback` 為真而不提示；等待回答時每次 3 秒提示恰一次；第 3 次（`consecutiveNudges>=2`）觸發 `fail()` 關閉連線，無 recovery 時乾淨 retire，0 建單                                                                          |
| (6) 覆誦後主連線繼續說話                   | 2、12、30 秒                                       | PASS | 原先失敗，由 VOICE-ECHO-ANSWER-DISCARD-LONG-READBACK-20261222 修正（見下方「已修正發現」）；修正後重跑三案皆 PASS                                                                                                                                                          |
| (7) 來電者回答被回音檢查丟棄               | 1、2、3 次                                         | PASS | 1、2 次皆為 `reask`（`[CONFIRMATION_ANSWER_DISCARDED]`）；第 3 次為 `limit`（`[CONFIRMATION_ANSWER_RETRY_LIMIT]`），之後真人語音仍可正常觸發隔離判斷                                                                                                                       |
| (8) 播放中插話                             | 1 案                                               | PASS | 真實（非回音）語音中止播放恰一次，送出 `confirmation_readback_interrupted`，不留下隔離連線                                                                                                                                                                                 |
| (9) 播放中呼叫其他工具                     | search_service_knowledge / 新 prepare_booking      | PASS | 兩者皆不在 `claimConfirmation` 的清除清單（只有 `present_confirmation`/`request_handoff`），不中止進行中播放；`search_service_knowledge`（parallel_read）實際上會排在目前 mutation（present_confirmation 自己的 `await playConfirmationReadback`）之後才執行，而非真正併行 |
| (10) 斷線與重連                            | 播放中 / 等待回答時斷線                            | PASS | 範圍限定：驗證斷線當下乾淨 retire（0 建單、無殘留隔離判斷）與全新一通電話互不污染計數；不含 `NativeProviderRecovery` 完整續傳重放語意（該語意有專屬套件 `tests/unit/voice-w7-provider-recovery-20261212`）                                                                 |
| (11) 轉真人要求                            | 播放中 / 等待回答時                                | PASS | `request_handoff` 一律清除 `completedReadback`；播放中中止一次、0 建單；之後冒稱 `confirm` 不再進一步放行                                                                                                                                                                  |

## 已修正發現：情境 (6) 覆誦後主連線繼續說話，容量上限觸發後來電者真實答覆被誤判回音丟棄

> 以下為本卡首次執行（`48684f183`）時的原始發現記錄。VOICE-ECHO-ANSWER-DISCARD-LONG-READBACK-20261222
> 已查明根因並修正：`AnswerEchoScan#checkPending` 把「預算內無法驗證」等同
> 「確認回音」，將 `strictChecks` 毒化為 `-1` 永久鎖死 `canIsolate()`；修正後
> 改記 `strictSkipped`，`canIsolate()` 核對 `strictChecks+strictSkipped===speech`，
> 真回音/真不確定仍正確毒化。修正已合併 dev（`29958ee29`），本卡情境 6 三案
> 重跑後皆 PASS，詳見上方「情境涵蓋與結果（兩張相依卡合併後重跑）」。

**現象**：覆誦完整播完、來電者尚未開口時，若主連線（AI 自己的語音輸出）在覆誦完成
後繼續「說話」，一旦這段後續語音的採樣數使
`ConfirmationEchoReference.reserveFollowUp` 的共用容量（`MAX_SAMPLES = 30s @
8kHz`，扣除覆誦本身長度與一個 `RESPONSE_BOUNDARY`）耗盡，`completedReadback`／
`discardNotice` 本身被正確保留（`stoppedForCapacity=true`，未被
`clearConfirmationReadback()` 清除），但來電者接下來第一句**真實、非回音**的回答
（`makeSpeechMuLawFrame()`，233/1123 Hz，與覆誦音色完全不同）仍被回音檢查判定為
「丟棄」（`discardConfirmationAnswer`→`notifyDiscardedAnswer`→
`[CONFIRMATION_ANSWER_DISCARDED]`），隔離判斷永遠不會開啟（`sockets.length`
停在 1，應為 2）。

**最小重現**：`confirmation-model-misbehaviour.test.ts` 情境 6（`it.each([2, 12, 30])`，
`READBACK_FRAMES = 996`，即 19.92 秒覆誦，剩餘 follow-up 容量精確為 10 秒）。
三個子案（2、12、30 秒後續語音）**全部失敗**於
`openIsolatedChildAndDecide`（`h.sockets` 長度應為 2，實際為 1）。

**二分定位**：固定 `followUpSeconds=2`（容量上限本身未被觸發，30−readback−0.08
遠大於 2 秒）、僅改變 `READBACK_FRAMES`：

| `READBACK_FRAMES`（影格數，每格 20ms） | 結果     |
| -------------------------------------- | -------- |
| ≤74（<1.48 s）                         | PASS     |
| ≥75（≥1.5 s）                          | **FAIL** |

即使完全不觸發 `reserveFollowUp` 的「full」容量上限（`READBACK_FRAMES=50`、
`followUpSeconds=30`，實際 remaining budget≈28.9s 遠大於 30s 不適用，改以
`followUpSeconds=30` 單獨驗證容量上限路徑本身），只要後續語音使
`stoppedForCapacity` 分支被觸發過一次，之後的真實答覆一樣被誤判丟棄。兩個觸發
條件（覆誦長度單獨 ≥1.5 秒、或容量上限路徑被觸發過）似乎都會導致同一個後續症狀。

**嘗試排除的假設（皆未重現，供下一步定位參考）**：

- 以獨立探針直接呼叫 `ConfirmationEchoReference.checkAnswerPacket`／
  `recordFollowUp`（不經 `NativeVoiceCallRoute`），在相同影格數與 follow-up
  組合下**始終回傳 `false`**（正確判定非回音），包含 996 影格情境；可見
  `AnswerEchoScan` 本身單次呼叫的判定邏輯並非問題所在，問題應與
  `handleInboundAudio` 整體路徑上的某個狀態互動有關（例如
  `expireStaleReadback`／`resetAnswer`／`fence.getGeneration()` 在
  `handleBargeIn` 前後的次序，或 `AnswerEchoScan` 跨多次
  `extend()`/`check()` 呼叫的累積狀態），但受限本卡工時未能精確定位到行號。
- 世代（`generation`／`currentGeneration`）在來電者開口時會因
  `handleBargeIn` 自我同步（兩者最終一致），並非單純的世代比對失配。
- 不是 `recordFollowUp`／`#append` 的 `MAX_SAMPLES`（240,000 samples）溢位
  （75 影格 + 2 秒 follow-up 總採樣數遠低於該上限）。

**懷疑範圍（供後續修正卡定位）**：

- `apps/voice-media-worker/src/server/native-voice-route.ts`
  `handleInboundAudio`（約 605-781 行，尤其 643-680 行的
  `isLikelyEcho`/`expireStaleReadback`/`resetAnswer` 呼叫順序）、
  `discardConfirmationAnswer`/`notifyDiscardedAnswer`（1432-1487 行）、
  `writePbxAudio`／follow-up 容量處理（399-465 行、1195-1230 行）。
- `apps/voice-media-worker/src/media/confirmation-echo-reference.ts`
  `AnswerEchoScan.check`/`extend`（544-585 行、675-780 行）、`#append`／
  `recordFollowUp`（1230-1269 行）。

**影響評估**：由於單純「覆誦長度 ≥ 約 1.5 秒」即可重現（與是否觸發容量上限
無關），而真實確認摘要（多個地點、時間、乘客人數的完整覆誦）極可能超過 1.5 秒，
這可能是高機率在真實付費通話中發生的問題，而非邊緣案例。

## 發現交付紀錄

- 情境 (6) 的發現已以 blocker 交 Supervisor 開立修正卡
  VOICE-ECHO-ANSWER-DISCARD-LONG-READBACK-20261222（已合併 dev），
  情境 (1)(2) 已由 VOICE-READBACK-REPRESENT-IDEMPOTENT-20261222 涵蓋（已合併
  dev）。本卡全程只新增測試、未改動產品碼。
- 兩張修正卡合併後，本分支已 `git merge origin/dev` 並重跑，26/26 全數通過；
  情境 (2) 的斷言依新契約更新（見上方合併後結果一節），無需放寬或 skip 任何
  既有斷言。

## 命令與結果

- 合併兩張相依卡後重跑：
  `pnpm exec vitest run tests/unit/voice-confirmation-model-misbehaviour-20261222/confirmation-model-misbehaviour.test.ts`
  （26 tests，exit 0：26 passed，約 3.7 秒，證據：
  `.local/voice-confirm-model-misbehaviour-sweep-20261222/run-20261222T073408Z-post-dev-merge.log`，
  未複製進 git）
- 首次執行（合併前，`48684f183`）：同指令 26 tests，exit 1：23 passed / 3
  failed（情境 6），約 4.5 秒，證據：
  `.local/voice-confirm-model-misbehaviour-sweep-20261222/run-20261222T052900Z.log`，
  未複製進 git
- Targeted typecheck：`tsc --noEmit -p tests/unit/voice-confirmation-model-misbehaviour-20261222/tsconfig.json`
  （exit 0，合併後重跑）
- `eslint tests/unit/voice-confirmation-model-misbehaviour-20261222 --max-warnings=0`
  （exit 0，合併後重跑）
- `prettier --check tests/unit/voice-confirmation-model-misbehaviour-20261222`
  （exit 0，合併後重跑）

## 未驗項

- 真實 Gemini Live/PBX 連線與付費模擬不在本機範圍（下一次
  VOICE-E2E-LIVE-PROVIDER-001-DEV 付費測試驗證）。
- 情境 (10) 不含 `NativeProviderRecovery` 完整續傳重放語意（見上表備註）。
- VOICE-ECHO-ANSWER-DISCARD-LONG-READBACK-20261222 的審查記錄另指出：覆誦
  ≥5 秒時既有 windowed 比對路徑另有一項與本卡修正無關的誤判，已記錄為該卡
  範圍外的後續追蹤項，不在本卡（情境 6 用 19.92 秒覆誦）驗證範圍內重現。
