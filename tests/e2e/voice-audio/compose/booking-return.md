# VA-B01 掛斷前的派車狀態播報

`createBookingReturnCheck` 驗證訂單成立後、司機尚未接單的回答。確認前的覆誦仍由 booking-caller 處理。每通只能依序觀察一次。缺件、重入及順序錯誤都會封鎖後續判定。全程不主動撥號、不授權、不建立報表紀錄。

## 接在同一個 driveCall

1. 限通過原生供應商及部署版本檢查的受控通話。使用同一個 run、fixture、modules、signal、runId、candidateSha、profile、approved、workerBuild、buildInstructions。把原本 C04 讀者及 DEV-30 的 readBookingCapture 放在 modules。ARI 事件使用本通在現有事件串列的範圍，欄名為 `ari`。callId 來自 UA，channel、media、bridge 來自 checkBridge，session、confirmation 來自送出確認語音前鎖定的資料列。presentation 使用 capturePresentation 原件及 createdBooking 原有的 assertedCallerPhone、principalId、sourceUtteranceRefs。confirm 是已驗證語料中的 utt_b01_02，含 id、sha256、ulaw。
2. 原生監聽器保留本通完整 observation，readApi 等待同一觀測器閒置後，只讀本通的 admissions、executions、exchanges 和 sha。frames 及 directory 必須來自同一個 createUaCaller。物件來自受控程序的私有觀測，禁止用報表 JSON、呼叫者輸入或預填布林值代替。
3. 收到 respond_to_confirmation 成功 API 回覆即觸發首次讀回。不能延後語音、調整掛斷或重排事件來湊證據。UA 收完整一個 speech_ended 後即觸發第二次讀回。兩次都須在對應窗口完成，保留原有錄音、通知及掛斷行為。收尾取同一 capture 的原始 bytes、Worker 持久化的 close 及現有派遣讀回 offer。以下為呼叫順序，接線由共用入口的負責人合入。

```js
const check = createBookingReturnCheck({
  run, fixture, modules, signal, runId, candidateSha,
  profile, approved, workerBuild, buildInstructions,
  callId, channel, media, bridge, session, confirmation, presentation, confirm,
  observation, readApi, ari, frames, directory, nativeFrames, playout,
});
const first = await check.beforePlayback();
// 在 UA 回報此段已結束後執行
const second = await check.afterPlayback();
// 既有掛斷、錄音封存與派遣讀回都完成後執行
const result = await check.finish({ pcap: bytes, close, offer });
```

## 觀測來源與限制

- nativeFrames 是同一原生連線的唯讀伺服器接收紀錄。每筆帶 runId、candidateSha、connection_sha256、at_ms 和原始 frame。依序取得 function_call_output 的 conversation.item.done 或 conversation.item.created、該次回答所有 response.output_audio.delta、response.output_audio.done 及狀態已完成的 response.done。禁止從外送紀錄推造收件。單有 tool_result_sent 無法證明收到。只處理有回應識別碼及同編碼 PCMU 的 OpenAI 原生一次回答。其他協定、重試、多段語音、缺任何一段或缺原始收件都不得通過。
- playout 是同一回應在 Worker 真正寫到媒體插座的每個 20 ms PCMU 片段。沿用上述連線、run、版本和 UTC 毫秒，記 callId、channel、media、sessionId、generation、playbackId、responseId、從 0 起連續的 index 及原始 pcmu。只取本次播放，不能從原生 delta 回填。可聽前後的額外發話由完整 PCAP 及 UA 回報攔截。UA 的 atMs 是 Linux 單調時鐘毫秒，與同機 process.hrtime.bigint 換算至 UTC。跨機或未共用時鐘域不得套用。
- DEV-33 的現有監聽只投影工具與回應事件。尚缺原始伺服器收到結果的回執、完整原生音訊和實際媒體寫入紀錄。DEV-30 的獨立診斷使用合成 peer，亦無這些正式觀測。入口應在缺件時保留 blocked、reason 及 missing，不得用預設答案、TTS 或舊語音填補。
- 兩次讀回皆須確認同一訂單版本、唯一成功收據、待處理或租用的派遣工作及零 job、assignment、task。掛斷後再用 C04 與 offered 比對一張指派及待接受的司機任務。這筆資料不能倒推發話時已接單。掛斷後查到其他狀態，或無法確認錄音終態，都不覆蓋原判定。
- 原始 WAV 在 UA 私有目錄，用音檔摘要及完整邊界核對後，只送實收音訊進現有 startListening。辨識文字只留在記憶體。僅接受明確陳述「訂單成立」及「仍在安排」的整句，其他措辭保留待查。回應 verified 只供後續封存核對。caseResult 維持 null，livePasses 維持 0。受控入口仍須核實來源、版本、權限、清場和完整驗收。任何 simulation 都只走單元測試，即使通過所有比對也只回傳 blocked 及 simulation_only。
- 本檔及測試不輸出內容、原始識別碼、路徑或例外。暫存音訊和原始觀測由原入口在清場時回收，不得納入公開成品。

## 離線測試

在儲存庫根目錄以 Node 22.23.2 執行。測試建立合成 PCAP 和私有 WAV，其波形對照使用現有合成音訊，語意判定使用測試替身，不使用雲端、PBX、資料庫或正式額度。

```sh
timeout 120s node --test --experimental-test-isolation=none tests/e2e/voice-audio/compose/booking-return.test.mjs
```

## 僅用原入口既有資料檢查回傳時段

同一個檢查物件提供 `await check.inspectWindow(bytes)`。只在 booking.pcap 完整、UA 已結束，且私有目錄與原生觀測仍未清場時呼叫。參數是 drive-call.mjs 的原始 bytes。source 的 readApi 以閉包呼叫 current.observer.readonly()，不要傳報表或摘要。ARI 使用同通 offset 後的事件，確認單用 armed.session、armed.confirmation。傳入同一通的 clips[1]、frames 與 directory。使用正式入口已取得的 readBookingCapture，無此讀者時正式檢查保留缺件。原始 PCAP 和 WAV 不出私有目錄。

此診斷僅在 API 同通確認成功後，以時鐘換算、實體橋接、PCMU 包序、完整接收段及 WAV 逐樣本比對找出一段回傳音訊。API 的 atMs 為同程序 performance.now() 整毫秒，使用 performance.timeOrigin 轉 UTC，排除精度不明的邊界毫秒。UA 時刻沿用同主機單調時鐘轉換。跨程序搬移或裁切時段不能得到有效結果。雙向 WAV 雜湊可與 booking 的 uaToPbx、pbxToUa 對照，禁止拿另一通的 media.json 補證。調用不會推進正式檢查階段，永遠 blocked，caseResult 為 null，livePasses 為 0。

transport_only 僅確認同一通的 API 觀測之後有此段波形，無法判定模型收到工具結果、是哪個來源送音、回話語意或發話時資料庫狀態。相似音訊、答錯話與其他辨識來源不得計為通過。missing 列出此診斷沒有驗證的其餘項目。合成對照只驗證測試機制。原生證據與語意一律走原有 beforePlayback、afterPlayback、finish。
