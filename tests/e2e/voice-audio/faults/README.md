# 語音故障排程與恢復判定

`VOICE-E2E-FAULT-001-DEV` 交付兩個純資料函式。起始基準為本輪 `git fetch origin` 後的 `origin/dev` 與本地 HEAD `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d`。已核對 [#3885](https://github.com/ajoe734/drts-fleet-platform/pull/3885)（合併 `5a490d70a`）的[架構 §5–6](../../../../docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md)、[執行計畫](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)、[驗收 §4、§6–7](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)及[原案例 VA-R04 至 R09](../../../fixtures/voice-customer-service/cases-86.json)。

**接回位置**由原卡 `VOICE-E2E-FAULT-001` 在 `VOICE-E2E-COMPOSE-001` 的唯一入口接事件來源、隔離邊界與 API-DB 讀回。此模組不啟動通話、不操作邊界、不送工具、不連 DB、不觸發重連。`ok` 只表示輸入符合本次離線條件。以下合成向量的實際通話、真人、真 PG 及 D2 驗收數均為 0。

## 從事件決定觸發位置

```js
import * as readback from "../api-db/readback.ts";
import { scheduleFaults, assessRecovery } from "./fault-policy.mjs";

// 在支援 TypeScript 的正式呼叫端，使用本次通話的單調時鐘與累積觀測。
const schedule = scheduleFaults(plan, events, nowMs);
const results = schedule.map((trigger) =>
  assessRecovery(trigger, observationsByKind[trigger.kind], nowMs, readback),
);
```

`plan` 包含非空字串 `seed`、`callIdHash`、`sessionIdHash`、`operationRef`，非負整數 `generation`、`startedAtMs`，正整數 `triggerTimeoutMs`、`recoveryTimeoutMs`、`cleanupTimeoutMs`，以及不重複的 `faults` 陣列。沒有席位交接須明列 `handoff: null`，有交接則預先固定 `{ handoffId, lease, mediaAckVersion }`。ID 依同一 run 的關聯方式比對，保留原始讀回在受控記憶體內。不可把 schedule、業務 ID、原始聲音或憑證寫入公開診斷。

`events` 由正式呼叫端提供，每筆有 `eventId`、`type`、`atMs`、`callIdHash`、`sessionIdHash`、`generation`。業務觸發事件另帶同一 `operationRef`。只採用截至 `nowMs` 的有效前綴。相同事件重送不重算，同 ID 衝突或時間倒退會拋錯，錯通話、錯 session、錯代次及別筆操作不會觸發。毫秒值及期限和必須是安全整數。

| 故障                  | 觸發事件                  | 實際故障觀測                                             | 恢復觀測與額外條件                                                                   |
| --------------------- | ------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `hangup`              | `operation_accepted`      | `sip_bye`                                                | `receipt_reconciled`，依下節驗三次讀回及重送                                         |
| `barge_in`            | `assistant_audio_started` | `barge_in`，`assistantPlaying` 和 `outputCleared` 都為真 | `audio_resumed`                                                                      |
| `echo`                | `assistant_audio_started` | `echo_observed`                                          | `audio_resumed`                                                                      |
| `rtp_loss`            | `rtp_frame`               | `packet_loss`，`lostPacketCount > 0`                     | `audio_resumed`                                                                      |
| `rtp_jitter`          | `rtp_frame`               | `packet_jitter`，`jitterMs > 0`                          | `audio_resumed`                                                                      |
| `rtp_reorder`         | `rtp_frame`               | `packet_reorder`，`reorderedPacketCount > 0`             | `audio_resumed`                                                                      |
| `provider_disconnect` | `receipt_committed`       | `provider_disconnected`                                  | `session_restored`，新代次、原 snapshot 關聯與舊代確認拒絕證據                       |
| `api_timeout`         | `receipt_committed`       | `api_timeout`                                            | `operation_reconciled`，`lookup` 必須是 `get_operation_status` 且沿用 `operationRef` |
| `worker_restart`      | `operation_accepted`      | `worker_stopped`                                         | `worker_ready`，兩次 `workerIdHash` 非空且不同                                       |

每種故障是獨立探針。對媒體事件，`mediaWindow`（預設 1）指定可選的前 N 次相符事件。SHA-256 輸入為 `JSON.stringify([seed, kind])`，前 32 位元選序號，下 32 位元排同時觸發的優先順序，平手時採 `FAULT_KINDS` 順序。業務事件固定採第一次。增加後續事件不會重抽。呼叫端只在首次得到 `triggered` 時執行該探針一次，重播排程不應重送故障。`waiting` 與 `timeout` 都不算已觸發。

所有等待都由呼叫端推進 `nowMs`。觸發區間為 `[startedAtMs, triggerDeadlineMs)`，恢復期限從 `triggeredAtMs` 加 `recoveryTimeoutMs`，清場上限再加 `cleanupTimeoutMs`（未觸發時從觸發期限算）。剛好到期已太遲。允許稍後重評已在期限內取得的觀測，不可把未來資料當作已發生。

## 正式讀回與判定範圍

輸入欄位及可重播向量見 [observations 和 activeCall](./fault-policy.test.mjs)。各檢查點屬於同一次探針，帶相同通話、session、代次及 `atMs`。`fault` 與 `recovery` 的 `triggerId` 都須對上觸發事件，且 `triggeredAtMs <= fault.atMs < recovery.atMs`。呼叫端應保留衝突與拒絕紀錄，不能只挑最後成功的讀回。

1. `confirmation` 提供原確認的 `decision`、`confirmationId`、`proposalVersion`、`playbackGeneration` 和 `expiresMs`。`confirm` 須早於到期，且在 `before` 之前或同時。播放代次依 [API 的正整數限制](../../../../apps/api/src/modules/voice-booking/voice-booking.controller.ts)，對照 `before.playbackGeneration`，與連線代次分開檢查。
2. 在 [bindVoiceAudioReadback(run, fixture)](../api-db/readback.ts) 的正式範圍內，以相同 session、intent、proposal、confirmation、operation、order 和展示證據呼叫 `createdBooking`。將故障前及恢復後的原始結果分別放在 `before.booking`、`recovery.booking`。該讀回已驗證 intent 的唯一 command、確認的唯一訂單、授權、派遣工作及 `readHangup`。沿用 [V0088](../../../../infra/migrations/V0088__voice_runtime_identity_linkage.sql) 的意圖唯一性和 [V0147](../../../../infra/migrations/V0147__voice_continuous_llm_multi_task.sql) 的 session／operation 關聯。同一通話的其他合法意圖獨立核對。
3. `recovery.commands` 收錄本次 intent 的 [VoiceBookingCommandService.query](../../../../apps/api/src/modules/voice-booking/voice-booking-command.service.ts) 終態命令，將 `callId` 依 run 的規則投影為 `callIdHash`。只允許一筆 `succeeded` 的 `create_owned_order`，比對 `commandId`、`intentId`、`orderId`、`resultVersion` 與兩次讀回。`durableCommitCount` 必須為 1、`unexpectedWrites` 必須為 0，取自同一操作和 run 的[實際證據](../evidence/format.mjs)。不得預填。可接受訂單版本前進，收據不得更換。
4. 掛斷沿用 [booking-probe.ts](../api-db/booking-probe.ts) 的順序。先保留掛斷前讀回，帶相同 `close` 於關閉後及重送對帳後各讀一次。`closed.booking` 介於 BYE 和 `replay` 之間。`replay` 記同一操作對已關閉 session 重送確認實際得到的 `voice_session_not_owner`。將三份快照交正式 `assertHangupReplay` 處理錄音工作、首次綁定和版本變化。缺任一讀回或驗證器均拒絕。其他故障探針保持通話開啟，不附 `closed` 和 `replay`。
5. 轉接要有 `handoff({ phase: "acknowledged", ... })` 的正式結果，與雙向封包數 `callerToAgentPackets`、`agentToCallerPackets` 及 `answeredMs < mediaAcknowledgedMs` 一起放入 `recovery.handoff`。核對 human owner、公開 connected、租約、ACK 版本及時間。掛斷案須在掛斷前完成 ACK。無交接時明列 `null`。
6. 媒體恢復須有 `receivedFrameCount > 0` 及 `echoAssessment: "checked_non_echo"`。補靜音不計實收。provider 恢復要求原 session 的下一代、`snapshot` 中同代的 `sessionIdHash`、`operationRef`、`receiptId` 和 `orderId`，以及斷線後原代次 `staleConfirmation` 的 `rejected`、`stale_generation` 觀測。封包量測和時間線只比對未合併 `3dfed72e5` 與 `e17e825dd` 的介面，沒有引入這兩個版本。
7. `cleanup` 帶 `callIdHash`、`atMs` 及 evidence v2 的 `openChannels`、`openBridges`、`openExternalMedia`、`openProviderSessions`、`orphanedFixtures`、`orphanedOffers`、`orphanedRecordings`，須在恢復後全數為 0。缺值不能補零。即使前面失敗也會回報清場狀態。

`assessRecovery` 回傳 `ok`、最後通過的檢查點 `lastSuccessfulStage`、`firstFailedStage`、驗收分類 `failureCategory`、固定 `reason`、自觸發起算的 `recoveryMs` 與 `cleanup`。無可用恢復時間時為 `null`。失敗停在第一個未滿足條件，保留清場結果。正式執行另由 [EVIDENCE](../evidence/README.md) 核對完整時間線、artifact、來源與獨立評分。

這裡驗的是有故障前建單讀回的恢復。若受理時仍為 pending，尚無可用的 `createdBooking`，會保留缺件。原卡仍須實測 VA-R09 掛斷後才收斂的命令與通知、VA-R07 真交易回滾與重啟、VA-R06 正式路由恢復。[NativeVoiceCallRoute.handleDuplexEvent](../../../../apps/voice-media-worker/src/server/native-voice-route.ts) 的基準版 `ended` 只清理，不能憑 `reconnected` 分支給予恢復信用。

## 驗證紀錄

基準沒有此模組，無舊產品故障重現主張。下表列本卡開發期間的反例與修正，程式與測試版本 `216c9e9f87ca3610ee7feff5118bbac9ad7bf3b2`，最終文件與同 SHA 交審資訊由 handoff 記錄。測試以合成觀測代替外界輸入，掛斷比對載入正式 TypeScript 函式。

| 情境                                        | 依據及修正                                                                                               | 實跑／限制                                                          |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 同 seed、重送事件、錯通話和到期             | `scheduleFaults` 對固定時鐘與九種事件排序，衝突、倒退及非有限時間均拒絕                                  | `9f9e9341a` 排程 4/4，退出 0。實際注入由原卡執行                    |
| 受理後第二筆交易、錯單、舊代確認及恢復期限  | `7dd1a9659` 先列反例。`sameReceipt`、`verifiedReplay`、`assessRecovery` 核對讀回，49 ms 通過、50 ms 拒絕 | `0a0343ab8` 8/8，退出 0。PG 未執行                                  |
| 缺中間重送、期限欄位遺失、播放代次 0        | `741297f07` 在 `0a0343ab8` 實作上三項誤放。補重送時序、完整期限及正值檢查                                | 舊版 3 敗，退出 1。`7d5689e11` 含期限正例 4/4，整組 20/20，退出 0   |
| 同通話錯觸發、兩份關閉證據同缺 session 版本 | `03e37ca4e` 在 `7d5689e11` 實作上兩項誤放。綁定恢復來源，`hasClosure` 先查完整性                         | 舊版 2 敗，退出 1。`216c9e9f8` 含合法錄音完成與期限正例 4/4，退出 0 |
| 假接通、未清資源、缺失證據與故障後恢復      | `acknowledged`、`checkCleanup`、`observedFault`、`observedRecovery` 與首敗輸出                           | 下列 31 項含正反例，沒有真席位或通話驗收                            |
| 同 SHA 審查、CI 與合併                      | Claude 獨審及 GitHub bus 依候選記錄                                                                      | 待原流程確認，merge SHA 另記                                        |

Node.js 22.23.2，從儲存庫根目錄執行。故障判定 31/31、既有 evidence 120/120、API-DB 三個離線 suite 332/332，失敗、取消及略過均為 0。以下單元、語法、格式和差異檢查退出 0。

```sh
timeout 60s node --test tests/e2e/voice-audio/faults/fault-policy.test.mjs
timeout 60s node --test tests/e2e/voice-audio/evidence/evidence.test.mjs
timeout 10s node --check tests/e2e/voice-audio/faults/fault-policy.mjs
timeout 10s node --check tests/e2e/voice-audio/faults/fault-policy.test.mjs
timeout 30s ./node_modules/.bin/prettier --check tests/e2e/voice-audio/faults
git diff --check origin/dev...HEAD
timeout 10s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
```

一般安裝可用以下兩條檢查。此工作樹的套件連結失效，直接 ESLint 找不到 `@eslint/js`（退出 2），Vitest 匯入 NestJS 失敗（退出 1，實跑 0）。只在檢查行程內解析到 pnpm 已安裝的依賴，沿用原設定，ESLint 9.39.4 無警告、Vitest 4.1.4 三個 suite 通過，均退出 0。該機重跑命令與差異紀錄見 `.local/voice-e2e-fault-001-dev/offline-checks.sh` 和 `checks.txt`。未改共用依賴。

```sh
timeout 60s ./node_modules/.bin/eslint tests/e2e/voice-audio/faults --max-warnings=0
timeout 90s env -u VOICE_AUDIO_PG_CONTROL_URL -u DATABASE_URL -u UV_BOOKING_TEST_DATABASE_URL VOICE_AUDIO_HOSTED_PG=0 ./node_modules/.bin/vitest run tests/e2e/voice-audio/api-db/{readback,handoff,dispatch}.test.ts --maxWorkers=1 --no-cache
```
