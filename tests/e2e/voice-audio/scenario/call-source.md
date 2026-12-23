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

COMPOSE 負責把下列輸入接上。每個入口只能產生自己看得到的事件，沒有入口接受文字、工具結果或成功宣告。

| 入口                         | 來源                                                                           | 產生的事件                                                                                         |
| ---------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `observeUa(frame)`           | [`ua_caller.py`](./ua_caller.py)，由 [`createUaCaller`](./ua-caller.mjs) 啟動  | `sip_invite`、`sip_answer`、`rtp_first_frame`、`sip_bye`，以及聽到的 assistant 語音起迄            |
| `observeAri(message)`        | ARI WebSocket 的原始訊息                                                       | `bridge_join`、`handoff_connected`                                                                 |
| `observeFetch(fetchImpl)`    | 包住 `createApiObserverCore` 的 `fetchImpl`，原樣轉送 Worker 的 Voice API 往返 | `tool_call_*`、`proposal_presented`、`confirmation_decided`、`receipt_committed`、其餘 `handoff_*` |
| `observeProvider(event)`     | Worker 的 `subscribeNativeProviderObservation`                                 | 與受理結果合併為 `session_ready`                                                                   |
| `selectTurn({phase, audio})` | 依聽到的音訊判讀，回 `{ turnId, reason }`，無法判斷時回 `null`                 | 決定可釋放的輪次，判讀理由與音訊 SHA-256 留在 `diagnostics().turnChoices`                          |
| `readReceipt(request)`       | 獨立 DB 讀回，回 `{ operationRef, receiptId }`                                 | `receipt_committed` 的唯一依據                                                                     |

- **同一通話**：SIP Call-ID 在撥號前產生，依序對應 ARI 通道的 `protocol_id`、受理請求的 `providerCallId` 與 session。別通的通道、session、交接都不會推進本案。provider 觀測不帶通話識別，因此一個 Worker 行程一次只跑一通。
- **時間**：UA 與 Node 共用 `CLOCK_MONOTONIC`。來源各自到達，前一階段未到時先保留，`atMs` 取條件齊備的時間，`sourceAtMs` 保留原始時間。沒有固定 sleep，所有等待都有期限。
- **回讀**：`present_confirmation` 回應後聽到的語音，加上 `readback-completed` 回覆 `armed: true`，才成立 `proposal_presented`。其他語音須經 `selectTurn`。
- **插話**：C04 從 UA 實際聽到回讀的時刻起算 1150 ms。鬧鐘晚到超過 20 ms 就不送，記在 `lateBargeIns`。
- **交接**：attempt 為 `handoffId` 加撥接次數。預約後須觀測到接管或完成換發的新租約，ACK 的租約、席位、attempt 都相符才算接通。回應沒有佇列與響鈴期限，須由固定設定傳入，缺少就不產生 `handoff_requested`。
- **診斷**：`recording()` 含停止後的事件，供完整錄製檢核。`diagnostics()` 列出缺少的觀測、卡住的階段、實際播放起迄與撥接失敗。

## VA-H08 停止點

第 2 步可由正式往返核對。第 3 步 `evt_h08_two_way` 維持 `unsupported_event_ref`，因為合併後的契約沒有席位端的雙向音訊觀測。乘客腿兩個方向都有 RTP，或收到有效 `pbx-media-ack`，都不能代表兩人互相聽見。要解除須補上：

1. 隔離席位 UA，以及綁定同一 attempt 的 `agentChannelIdHash`、`relayChannelIdHash`、`callerBridgeIdHash`、`bridgeIdHash`。
2. `callerToAgentPackets`、`agentToCallerPackets`，兩端各自聽到對方內容的錄音依據。
3. 客服畫面上的權威收據與交接摘要。案例另要求真人席位確認，模擬端不計真人服務。

## 驗收對照

| 驗收項或缺陷                 | 依據與修改位置                                                                     | 舊版重現 → 本版結果                                                                                                                 |
| ---------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 乘客端從未掛斷               | R09 第 2 步。`execution.mjs` 的 `instructions`、`advance`、`dispatch`              | 基準 `382ffd3b5` 停在第 1 步、沒有指令。本版送一次 `hangup`，觀測到 BYE 後停在第 3 步 `evt_r09_converge`。只送指令而無 BYE 會逾時。 |
| VA-H08 雙向音訊              | 上節。`call-source.test.mjs` 第 1、2 項                                            | 兩版都停在 `evt_h08_two_way`。新增反例：乘客腿雙向 RTP、有效 ACK、自稱雙向的訊框都不能通過。                                        |
| 真實事件推進                 | `call-source.mjs`                                                                  | 基準沒有接線。VA-B01 由原始格式的四路輸入走完，完整錄製通過事後檢核，移除收據即失敗。                                               |
| 缺事件、逾時、掛斷、無人接聽 | 同上                                                                               | 依序為 `missing_event`、`event_timeout`、`call_ended`、`no_answer`，並列出最後觀測與卡住的階段。                                    |
| 撤回、租約到期、錯通話 ACK   | `handoffProgress`、reducer                                                         | 撤回後不接通。到期、未換發租約、他人席位、他案或他次 attempt 的 ACK 均不成立。                                                      |
| 更正與舊提案                 | `readbackCompleted`、`bindReadback`                                                | C03 只回覆新版提案，重送的舊完成通知無效。回讀前已結束的語音不會被當成回讀。                                                        |
| 不注入文字、工具或成功       | `observeFetch`、`receiptCommitted`、`detectForbiddenInjections`                    | 回應自稱成功但無 DB 收據時不記收據。指令只含音檔識別，掛斷帶媒體或文字即違規。觀測失敗不改動 Worker 收到的回應。                    |
| UA 與 PBX 實撥               | [`run-isolated.sh`](./run-isolated.sh)、[`isolated-call.mjs`](./isolated-call.mjs) | 首次實撥發現最後一段未播完就掛斷，以及函式庫輸出混入觀測。`spoken()` 與獨立輸出已修正。                                             |

## 執行檢查

```sh
timeout 120s node --unhandled-rejections=strict --test tests/e2e/voice-audio/scenario/*.test.mjs
tests/e2e/voice-audio/scenario/run-isolated.sh NEW_PRIVATE_EVIDENCE_DIRECTORY PBX_PACKAGE
```

離線測試以可推進的時鐘及原始格式訊框執行正式模組。`ua-caller.test.mjs` 實際執行 `ua_caller.py`，只替代 PJSUA2 函式庫。

`run-isolated.sh` 在只有 loopback 的容器內，用真 PJSUA2 與固定版 PBX 撥三通：兩輪對話、1150 ms 插話、對端掛斷，另以封包獨立核對插話位置並確認通道清空。assistant 是測試音，Voice API 與 provider 回應是替身，因此只證明 SIP、bridge、RTP、播音與掛斷的接線，不計任何案例通過。候選 SHA、結果與證據雜湊記在本卡 handoff。

## 真實通話尚缺條件

真實 provider 通話數為 0。下列條件齊備前不宣稱案例通過：

1. 真 provider 通話的費用授權，以及同時具備正式 API、Worker、DB、PBX 與憑證的隔離 hosted runner。
2. COMPOSE 接線。ARI 訊息須由既有代理分流，若用相同應用名稱另開連線，Asterisk 會中斷 Worker 的事件，本模組以 `ari_stream_replaced` 停止。
3. `selectTurn` 的語音判讀器。儲存庫目前沒有。
4. `readReceipt` 接 [`readback.ts`](../api-db/readback.ts)，以及固定的交接佇列與響鈴期限（Worker 預設 20 秒）。
5. VA-H08 的席位 UA 與上述欄位。
6. 47 案缺少的 84 段語音，見[素材清單](./README.md)。

`provider_connected` 只表示連線已開啟，不代表 provider 已完成設定。UA 目標固定為 `127.0.0.1:15060`，hosted runner 須把 PBX 放在同一網路空間。
