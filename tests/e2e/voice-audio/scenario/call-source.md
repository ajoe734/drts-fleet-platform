# 通話觀測轉接

`VOICE-E2E-SCENARIO-001` 把選定的 [PJSUA2 2.17](../sip-ua-spike/README.md)、固定版 Asterisk、正式 Voice API 與 Worker 的 provider 觀測，接到既有 [`executeCase`](./execution.md) 的 `source`、`clock`、`send`。時間線與事後檢核仍用 [`timeline.mjs`](./timeline.mjs) 和 [`verification.mjs`](./verification.mjs)，沒有第二套執行器。

## 接線方式

```js
const clock = createRunClock();
const ua = createUaCaller({
  directory,
  playbackAssets,
  assetRoot,
  clock,
  onFrame: (frame) => line.observeUa(frame),
});
const line = createCallSource({
  caseId,
  playbackIndex,
  callId,
  hashId,
  clock,
  ua,
  selectTurn,
  readReceipt,
  handoff: { queueId, ringTimeoutMs },
});
const { execution, verification } = await executeAndVerifyCase(
  {
    caseId,
    playbackIndex,
    callIdHash: line.callIdHash,
    source: line.source,
    send: line.send,
    clock,
    timeoutMs,
    signal,
  },
  verificationOptions,
);
await ua.spoken(); // 最後一段播完後，依案例繼續觀測或呼叫 ua.hangup()
```

**案例走完的判定**：`execution.reason === "steps_complete"` 與 `verification.passed === true` 必須同時成立，COMPOSE 不得只看後者。`verification.passed` 只表示被要求的檢查成立，沒走到的步驟列在 `execution.reason` 與 `execution.gaps`。例如 VA-H08 的 ACK 有效、兩個預期工具都已觀測到時，`passed` 為 true，但 `reason` 仍是 `unsupported_event_ref`，這通沒有走完。兩者都成立也只是離線契約證據（`D1_offline_contract`），不是 hosted 通過，也不是真人服務。

COMPOSE 負責把下列輸入接上。每個入口只能產生自己看得到的事件，沒有入口接受文字、工具結果或成功宣告。

| 入口                         | 來源                                                                               | 產生的事件                                                                                                |
| ---------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `observeUa(frame)`           | [`ua_caller.py`](./ua_caller.py)，由 [`createUaCaller`](./ua-caller.mjs) 啟動      | `sip_invite`、`sip_answer`、`rtp_first_frame`、`sip_bye`，以及聽到的 assistant 語音起迄與播放中的累積音訊 |
| `observeAri(message)`        | ARI WebSocket 的原始訊息                                                           | `bridge_join`、`handoff_connected`                                                                        |
| `observeFetch(fetchImpl)`    | 包住 `createApiObserverCore` 的 `fetchImpl`，原樣轉送 Worker 的 Voice API 往返     | `tool_call_*`、`proposal_presented`、`confirmation_decided`、`receipt_committed`、其餘 `handoff_*`        |
| `observeProvider(event)`     | Worker 的 `subscribeNativeProviderObservation`                                     | 與受理結果合併為 `session_ready`                                                                          |
| `selectTurn({phase, audio})` | 依聽到的音訊判讀，回 `{ turnId, reason }`，無法判斷時回 `null`。`audio` 一定有內容 | 決定可釋放的輪次，判讀理由與音訊 SHA-256 留在 `diagnostics().turnChoices`                                 |
| `readReceipt(request)`       | 獨立 DB 讀回，回 `{ operationRef, receiptId }`                                     | `receipt_committed` 的唯一依據                                                                            |

- **同一通話**：SIP Call-ID 在撥號前產生，依序對應 ARI 通道的 `protocol_id`、受理請求的 `providerCallId` 與 session。別通的通道、session、交接都不會推進本案。provider 觀測不帶通話識別，因此一個 Worker 行程一次只跑一通。
- **時間**：UA 與 Node 共用 `CLOCK_MONOTONIC`。來源各自到達，前一階段未到時先保留，`atMs` 取條件齊備的時間，`sourceAtMs` 保留原始時間。沒有固定 sleep，所有等待都有期限。
- **線路格式**：`apps/api` 的全域 `SnakeCaseInterceptor` 把所有回應鍵名轉成 snake_case，Worker 收到後才轉回 camelCase。`observeFetch` 位於兩者之間，因此回應以 snake_case 讀取，Worker 送出的請求以 camelCase 讀取，交還 Worker 的回應不變。測試與實撥的替身都經 [`formal-wire.mjs`](./formal-wire.mjs) 載入同一支正式序列化函式。
- **工具來源**：provider 觀測雜湊的是原始呼叫 ID。Gemini 送到 API 的 ID 多了 `<連線 generation>:` 前綴，去除後與工具名稱都相符，才記為 `origin: provider_wire`。對不上的列在 `diagnostics().unmatchedTools`，包括 Worker 自行發起的查詢，以及 Gemini 獨立連線的確認判讀。
- **回讀**：`present_confirmation` 回應後聽到的語音，加上 `readback-completed` 回覆 `armed: true`，才成立 `proposal_presented`。其他語音須經 `selectTurn`。
- **插話**：C04 從 UA 實際聽到回讀的時刻起算 1150 ms。鬧鐘晚到超過 20 ms 就不送，記在 `lateBargeIns`。R05 沒有固定時點，須在播放中認出內容。UA 每 500 ms 以 `speech_heard` 交出這段語音到目前為止的錄音，`selectTurn` 以 `phase: "playing"` 判讀，認出後才插話。播完才認出、判讀晚到或始終認不出都不播。86 案中只有 R05 使用此方式，其他案例不要求也不採用播放中的錄音。
- **交接**：attempt 為 `handoffId` 加撥接次數。預約後須觀測到接管或完成換發的新租約，ACK 的租約、席位、attempt 都相符才算接通。回應沒有佇列與響鈴期限，須由固定設定傳入，缺少就不產生 `handoff_requested`。`handoff_requested` 帶有來電通道，事後檢核才能分辨席位通道與來電通道。來電通道撥號後才知道，呼叫端無法事先填入檢核選項。
- **診斷**：`recording()` 含停止後的事件，供完整錄製檢核。`diagnostics()` 列出缺少的觀測、卡住的階段、實際播放起迄、撥接失敗與對不上來源的工具。Worker 不送 `x-request-id`，因此真實通話的 `requestIdHash` 會留空。

## VA-H08 停止點

第 2 步可由正式往返核對。第 3 步 `evt_h08_two_way` 維持 `unsupported_event_ref`，因為合併後的契約沒有席位端的雙向音訊觀測。乘客腿兩個方向都有 RTP，或收到有效 `pbx-media-ack`，都不能代表兩人互相聽見。因此交接判讀可以通過，案例仍沒有走完。要解除須補上：

1. 正式流程已能接通隔離席位 UA，仍缺綁定同一 attempt 的 `agentChannelIdHash`、`relayChannelIdHash`、`callerBridgeIdHash`、`bridgeIdHash`。
2. `callerToAgentPackets`、`agentToCallerPackets`，兩端各自聽到對方內容的錄音依據。
3. 客服畫面上的權威收據與交接摘要。案例另要求真人席位確認，模擬端不計真人服務。

## 驗收對照

| 驗收項或缺陷                 | 依據與修改位置                                                                                                       | 舊版重現 → 本版結果                                                                                                                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 乘客端從未掛斷               | R09 第 2 步。`execution.mjs` 的 `instructions`、`advance`、`dispatch`                                                | 基準 `382ffd3b5` 停在第 1 步、沒有指令。本版送一次 `hangup`，觀測到 BYE 後停在第 3 步 `evt_r09_converge`。只送指令而無 BYE 會逾時。                                                                                  |
| VA-H08 雙向音訊              | 上節。`call-source.test.mjs` 中名稱含 two-way 的兩項                                                                 | 兩版都停在 `evt_h08_two_way`。新增反例：乘客腿雙向 RTP、有效 ACK、自稱雙向的訊框都不能走完第 3 步。                                                                                                                  |
| 正式回應格式（F1）           | `call-source.mjs` 的 `observeFetch` 一節、`formal-wire.mjs`                                                          | `ae6d1f9a9` 以 camelCase 讀回應，正式格式下停在 `session_ready`、播出 0 段。本版走完 B01、C03、C04、R09 與 H08 可觀測的步驟。測試綁定 `AppModule` 註冊的序列化，未經序列化的回應不能開始通話。                       |
| VA-R05 播放中插話（F2）      | `ua_caller.py` 的 `SpeechDetector`、`speechHeard`、`judge`                                                           | `ae6d1f9a9` 在播放中固定給 `audio: null`，看音訊的判讀器永遠不放行。本版在認出進度播報後插話，再等 DB 收據。反例：認不出、播完才認出、判讀晚到、沒有播放中錄音、認成別案，都不播。                                   |
| Gemini 工具來源（F3）        | `wireCallOf`、`unmatchedTools`                                                                                       | `ae6d1f9a9` 的 Gemini 工具一律沒有 `origin`，診斷也未列出。本版去除前綴後相符。反例：generation 不符、缺前綴、工具名稱不符、OpenAI 帶冒號的 ID、Worker 自行發起的呼叫，都不記來源並列入診斷。                        |
| 交接請求缺來電通道（F4）     | `call-source.mjs` 的 `handoffReserved`                                                                               | `9cb10b346` 沒帶已知的來電通道，ACK 完全有效時交接判讀仍是 `non_isolated_agent_channel`。本版通過且理由為空，真席位 UA 接聽時也不再出現此理由。反例：席位通道等於來電通道時，理由恰為 `non_isolated_agent_channel`。 |
| 沒走完卻判為通過（F5）       | 「案例走完的判定」一節                                                                                               | `9cb10b346` 只因 F4 才沒有通過。本版寫明兩個條件須同時成立，並以測試鎖住：`verification.passed` 為 true 時，`reason` 與 `gaps` 仍停在 `evt_h08_two_way`，不算走完。                                                  |
| 真實事件推進                 | `call-source.mjs`                                                                                                    | 基準沒有接線。VA-B01 由原始格式的四路輸入走完，完整錄製通過事後檢核，移除收據即失敗。                                                                                                                                |
| 缺事件、逾時、掛斷、無人接聽 | 同上                                                                                                                 | 依序為 `missing_event`、`event_timeout`、`call_ended`、`no_answer`，並列出最後觀測與卡住的階段。                                                                                                                     |
| 撤回、租約到期、錯通話 ACK   | `handoffProgress`、reducer                                                                                           | 撤回後不接通。到期、未換發租約、他人席位、他案或他次 attempt 的 ACK 均不成立。撤回、無人接聽、到期各自直接斷言交接判讀的結果與理由，不只看整體。                                                                     |
| 更正與舊提案                 | `readbackCompleted`、`bindReadback`                                                                                  | C03 只回覆新版提案，重送的舊完成通知無效。回讀前已結束的語音不會被當成回讀。                                                                                                                                         |
| 不注入文字、工具或成功       | `observeFetch`、`receiptCommitted`、`detectForbiddenInjections`                                                      | 回應自稱成功但無 DB 收據時不記收據。指令只含音檔識別，掛斷帶媒體或文字即違規。觀測失敗不改動 Worker 收到的回應。                                                                                                     |
| UA 與 PBX 實撥               | [`run-isolated.sh`](./run-isolated.sh)、[`isolated-call.mjs`](./isolated-call.mjs)                                   | 首次實撥發現最後一段未播完就掛斷，以及函式庫輸出混入觀測。`spoken()` 與獨立輸出已修正。                                                                                                                              |
| 席位 UA 實撥                 | [`isolated-seat.mjs`](./isolated-seat.mjs)、[`seat_ua.py`](./seat_ua.py)、[`formal-worker.mjs`](./formal-worker.mjs) | 單次 originate：接聽、無人接聽、響鈴中撤回都如預期。正式流程原本**受阻**：PBX 接受 `/dial`，但沒有任何 SIP 封包送往席位。[下表](#缺陷與修正)的修正合併後，席位收到 INVITE 並接聽，正式 Worker 送出 `pbx-media-ack`。 |

## 執行檢查

```sh
timeout 120s node --unhandled-rejections=strict --test tests/e2e/voice-audio/scenario/*.test.mjs
tests/e2e/voice-audio/scenario/run-isolated.sh NEW_PRIVATE_EVIDENCE_DIRECTORY PBX_PACKAGE
```

離線測試以可推進的時鐘及原始格式訊框執行正式模組。`ua-caller.test.mjs` 實際執行 `ua_caller.py`，只替代 PJSUA2 函式庫。

`run-isolated.sh` 在只有 loopback 的容器內，用真 PJSUA2 與固定版 PBX 撥八通，約兩分鐘。解包前先以 [`verify_pbx.py`](../asterisk/isolated/verify_pbx.py) 核對套件，結果寫入證據目錄的 `pbx-package.json`。它的固定值跟著現行模組清單更新，其他版本的套件一律拒絕，本目錄不另存雜湊。前四通是兩輪對話、C04 的 1150 ms 插話、R05 在進度播報中插話、對端掛斷。另以封包獨立核對兩種插話的位置並確認通道清空。R05 沒有編造收據，因此預期停在第 3 步 `event_timeout`。assistant 是測試音，Voice API 與 provider 回應是替身，因此只證明 SIP、bridge、RTP、播音與掛斷的接線，不計任何案例通過。候選 SHA、結果與證據雜湊記在本卡 handoff。

後四通是 VA-H08，由 PBX 呼叫另一支隔離的 PJSUA2 席位 UA，兩種撥法分開列結果：

- **單次 originate**（`seat-answers`、`seat-does-not-answer`、`handoff-withdrawn`）：只證明席位 UA 與觀測層。正式 `PbxGateway` 不這樣撥，不能當作交接已接通。
- **正式流程**（`formal-handoff`）：由正式 `PbxGateway` 受理來電、建橋、收送音訊並開啟中繼，`attachPbxHandoffWorker` 預約、撥接、接管、完成並送出 `pbx-media-ack`。兩者直接從候選的 Worker 原始碼載入，腳本不呼叫 `PbxAgentLegs`，也沒有自己的 ARI 用戶端。`summary.json` 的 `formal_handoff` 列出走到哪一步、第一個缺少的步驟、ARI 事件連線數，以及正式程式建立的通道與橋接如何結束：`deleted_by_worker` 由 Worker 刪除，`already_gone` 在 Worker 刪除時已不存在（PBX 回 404），`left_behind` 兩者皆非。中繼通道會隨 Worker 先關閉的媒體連線結束，因此列在 `already_gone`。

正式流程只有一條 ARI 事件連線，就是 `PbxGateway` 自己的。腳本包住它的連線工廠，把原始訊息交給 `observeAri`，因此同名應用不會另開連線，也不會出現 `ari_stream_replaced`。Voice API 仍是替身，涵蓋 `processHandoff` 實際呼叫的讀取、預約、接管、完成與權限核發，並跟著租約世代拒絕不符的請求。`pbx-media-ack` 的替身只回覆正式 Worker 送來的請求，腳本與替身都沒有送出它的路徑。因此 ACK 只能由正式 Worker 經 `VoiceApiClient` 送出，沒有送出時交接判讀不通過。席位 UA 不計真人服務。有效 ACK 也不是雙向互聽，VA-H08 仍停在 `evt_h08_two_way`。

離開碼 0 表示八通都如預期且正式流程取得 ACK。3 表示其他通話如預期，但正式流程沒有接通。其他值表示有通話失敗，包括正式流程出現第二條 ARI 事件連線、沒有替身的請求，或 `left_behind` 不為空。

### 缺陷與修正

正式流程要實撥取得 `pbx-media-ack`，須先有下列修正。沒有 SHA 的列在寫入時尚未合併，合併 SHA 由本卡回報原卡 `VOICE-E2E-SCENARIO-001`。

`VOICE-E2E-SCENARIO-001-DEV-14` 以現行套件在本 VM 的隔離容器實撥，離開碼 0：正式流程依序走完 `origin_recorded`、`dial_accepted`、`seat_rang`、`seat_answered`、`seat_bridge_prepared`、`media_ack`，ARI 事件連線只有一條，沒有未預期的請求，結束後 PBX 沒有通道、橋接或監聽埠。候選 SHA、套件雜湊、八通結果與證據雜湊記在該卡 handoff。這是替身 Voice API 與 provider 下的隔離證據，不是 hosted 或真人服務。

| 缺陷                                                                                                                        | 修正                                                                                                                         | 合併 SHA                                   | 狀態                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------ |
| PBX 固定模組清單缺 `bridge_holding.so`，PBX 記錄 `Could not create class stasis`，Worker 把它當成 `no_answer`               | [#4462](https://github.com/ajoe734/drts-fleet-platform/pull/4462)（`DEV-FIX-0F4CD98381F6E0FB`）。須以新模組清單重建 PBX 套件 | `c2ab0d7c7f4c3a3c7289b1ad0ed2f24e0f7cd4f3` | 已合併，套件已重建。實撥時席位收到 INVITE 並接聽                                     |
| `setupBridge` 先等中繼的 `StasisStart` 才交出連線識別，但 Asterisk 22.12.0 要媒體連上才送                                   | [#4459](https://github.com/ajoe734/drts-fleet-platform/pull/4459)（`DEV-FIX-C4D621091E97D3EF`）                              | `e193891683518ffcf4942bb6402f8decdcd9c041` | 已合併。離線測試與實撥都走到 `media_ack`                                             |
| `external-media-protocol.ts` 不接受 22.12.0 的 `MEDIA_START`                                                                | `DEV-FIX-827AE0DC0283D26A`，[#4418](https://github.com/ajoe734/drts-fleet-platform/pull/4418)                                | `8ae09aa83ddc2dcd81b2d3c6c86f70c801607e63` | 已合併                                                                               |
| 腳本沒有 `PbxGateway` 與 `PbxHandoffWorker`，席位轉接直接呼叫 `PbxAgentLegs`                                                | [#4467](https://github.com/ajoe734/drts-fleet-platform/pull/4467)（`VOICE-E2E-SCENARIO-001-DEV-13`）                         | `1c974efd53ea27c63125f00899b311b3d6254033` | 已合併                                                                               |
| `run-isolated.sh` 以 `sip-ua-spike` 的 41 模組歷史固定值檢查套件，`apply-config.mjs` 卻要求現行模組清單，沒有套件能通過兩者 | `VOICE-E2E-SCENARIO-001-DEV-14`，改用 `verify_pbx.py`，並把它讀取的鎖檔目錄加入 sparse checkout                              | 見該卡 handoff                             | 修正前現行套件與 41 模組套件都停在 PBX 啟動前。修正後現行套件通過，41 模組套件被拒絕 |
| 中繼通道隨媒體連線結束後，Worker 的刪除得到 404，腳本卻把它列為 `left_behind`，並多等 10 秒                                 | `VOICE-E2E-SCENARIO-001-DEV-14`，`isolated-seat.mjs` 分開列出 `already_gone`，`isolated-call.mjs` 要求 `left_behind` 為空    | 見該卡 handoff                             | 離線替身照此順序回應後，舊腳本失敗，新腳本通過                                       |

離線測試以替身 PBX 重現這些順序，不是實撥。含 #4459 時全部通過。不含 #4459 時（DEV-13 併入前實跑 12 項，6 項失敗），正式 Worker 開了中繼通道卻等不到 `StasisStart`，8 秒後清理，停在 `seat_answered`，缺 `seat_bridge_prepared`，沒有 ACK。

## 真實通話尚缺條件

真實 provider 通話數為 0。下列條件齊備前不宣稱案例通過：

1. 真 provider 通話的費用授權，以及同時具備正式 API、Worker、DB、PBX 與憑證的隔離 hosted runner。
2. COMPOSE 接線。ARI 訊息須取自正式連線的原始訊息，若用相同應用名稱另開連線，Asterisk 會中斷 Worker 的事件，本模組以 `ari_stream_replaced` 停止。八通隔離通話中的 `formal-handoff` 已照此接線。
3. `selectTurn` 的語音判讀器。儲存庫目前沒有。R05 還需要它能從未說完的語音判讀，並在播報結束前回覆。
4. `readReceipt` 接 [`readback.ts`](../api-db/readback.ts)，以及固定的交接佇列與響鈴期限（Worker 預設 20 秒）。
5. 「VA-H08 停止點」列出的席位端觀測欄位。正式 `pbx-media-ack` 已在隔離環境實撥取得，但有效 ACK 不是雙向互聽。`no_oracle_injection_and_handoff` 由原卡負責人登錄，再由 Claude2 核對，本文件不代為判定。
6. 47 案缺少的 84 段語音，見[素材清單](./README.md)。

`provider_connected` 只表示連線已開啟，不代表 provider 已完成設定。UA 目標固定為 `127.0.0.1:15060`，hosted runner 須把 PBX 放在同一網路空間。
