# 語音故障排程與恢復判定

`VOICE-E2E-FAULT-001-DEV` 交付兩個純資料函式。起始基準為本輪 `git fetch origin` 後的 `origin/dev` 與本地 HEAD `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d`。已核對 [#3885](https://github.com/ajoe734/drts-fleet-platform/pull/3885)（合併 `5a490d70a`）的[架構 §5–6](../../../../docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md)、[執行計畫](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)、[驗收 §4、§6–7](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)及[原案例 VA-R04 至 R09](../../../fixtures/voice-customer-service/cases-86.json)。

`VOICE-E2E-FAULT-001-DEV-2` 在同一基準之上加交 `fault-execution.mjs`：接續已合併的排程契約，實作事件重播下的單次故障執行與有界清場帳本（詳見下節「單次執行與有界清理」）。起步基準為包含 `0395336ba13d78cd719ff51ab37c8523ee74874e` 的最新 `origin/dev`。

**接回位置**由原卡 `VOICE-E2E-FAULT-001` 在 `VOICE-E2E-COMPOSE-001` 的唯一入口接事件來源、隔離邊界與 API-DB 讀回；本卡的執行帳本只接在 `scheduleFaults` 之後、原卡的真實邊界呼叫之前，兩者均不啟動通話、不操作邊界、不送工具、不連 DB、不觸發重連。`ok` 只表示輸入符合本次離線條件。以下合成向量的實際通話、真人、真 PG 及 D2 驗收數均為 0。

## 從事件決定觸發位置

```js
import * as readback from "../api-db/readback.ts";
import { scheduleFaults, assessRecovery } from "./fault-policy.mjs";
import {
  createFaultExecutionLedger,
  executeFault,
} from "./fault-execution.mjs";

// 在支援 TypeScript 的正式呼叫端，使用本次通話的單調時鐘與累積觀測。ledger 綁定本次
// run，跨程序重啟或多個 run 不共用。
const ledger = createFaultExecutionLedger();
const schedule = scheduleFaults(plan, events, nowMs);
const executions = schedule.map((trigger) =>
  executeFault(ledger, runIdHash, trigger, boundariesByKind, nowMs),
);
// 之後每次重播同一事件前綴，對已處理過的 triggerId 重呼 executeFault 只會拿回同一筆
// record，不會再呼叫 boundariesByKind[trigger.kind]。
const results = await Promise.all(
  executions.map(async (execution, index) => {
    const trigger = schedule[index];
    await execution.promise;
    if (execution.status !== "succeeded" && execution.status !== "ineligible")
      return execution; // 失敗、取消或未知：保留記錄，不假冒已恢復
    return assessRecovery(
      trigger,
      observationsByKind[trigger.kind],
      nowMs,
      readback,
    );
  }),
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

每種故障是獨立探針。對媒體事件，`mediaWindow`（預設 1）指定可選的前 N 次相符事件。SHA-256 輸入為 `JSON.stringify([seed, kind])`，前 32 位元選序號，下 32 位元排同時觸發的優先順序，平手時採 `FAULT_KINDS` 順序。業務事件固定採第一次。增加後續事件不會重抽。`waiting` 與 `timeout` 都不算已觸發；只有 `status: "triggered"` 的探針才可交給邊界執行。

正式接法不是由呼叫端自行記得「只在首次 triggered 時執行一次」——`scheduleFaults` 對同一前綴重播本來就會再產出同一個 `triggered` 物件，直接逐次呼叫邊界會重複送出。真正的單次保證由下節 [`fault-execution.mjs`](./fault-execution.mjs) 的執行帳本提供：呼叫端把每個 `triggered` 結果連同邊界函式一起交給 `executeFault`，由帳本依通話、session、代次、操作、故障種類及觸發事件去重，同一事件連續或並行重播都只讓邊界跑一次。

所有等待都由呼叫端推進 `nowMs`。觸發區間為 `[startedAtMs, triggerDeadlineMs)`，恢復期限從 `triggeredAtMs` 加 `recoveryTimeoutMs`，清場上限再加 `cleanupTimeoutMs`（未觸發時從觸發期限算）。剛好到期已太遲。允許稍後重評已在期限內取得的觀測，不可把未來資料當作已發生。

## 單次執行與有界清理

`fault-execution.mjs` 只做一件事：把一個 `status: "triggered"` 的結果交給呼叫端提供的邊界函式執行，並保證同一次真實發生的觸發事件在同一個 `ledger` 內最多只執行一次。它不排程（直接消費 `scheduleFaults` 的輸出，`waiting` 與 `timeout` 一律不會交給邊界）、不新增故障種類、不注入 RTP、不驅動 SCENARIO 時間線、不擁有 COMPOSE 入口；那些仍是原卡與其他既有模組的範圍。

```js
import {
  createFaultExecutionLedger,
  executeFault,
  sweepFaultLedger,
} from "./fault-execution.mjs";

const ledger = createFaultExecutionLedger();
// boundaries 依 FAULT_KINDS 鍵名，值是呼叫端對該故障種類的真實邊界呼叫，回傳
// Promise。此模組不呼叫 RTP、工具或 DB，純粹路由、去重與記錄結果。
const record = executeFault(ledger, runIdHash, trigger, boundaries, nowMs);
await record.promise; // 一律 resolve 為 record 本身，永不 reject
```

去重鍵由 `runIdHash`、`trigger.callIdHash`、`sessionIdHash`、`generation`、`operationRef`、`kind` 及 `triggerId` 組成，與 §0.7 要求的隔離維度一致：錯通話、錯 session、錯代次、別筆操作或不同故障種類都落在不同鍵，互不影響、互不阻塞。同一鍵不論是在第一次邊界呼叫已完成後才重播，或是在仍進行中時就並行再送一次，`executeFault` 都只回傳同一筆既有 record（附帶同一個 `promise`），邊界函式只會被呼叫一次——這正是直接逐次呼叫邊界會造成的重複副作用。

record 的 `status` 依序經過 `"pending"`（已登記、已交給邊界，但結果尚未確定——此時不得視為成功）到終態之一：`"succeeded"`、`"failed"`（邊界 reject 一般錯誤）、`"cancelled"`（邊界 reject `FaultExecutionCancelled`，表示這次不該執行而非執行失敗）或 `"unknown"`（見下段）。`lastSuccessfulStage`／`firstFailedStage` 取值於 `"registered"`、`"dispatched"`、`"settled"`，與 `assessRecovery` 既有欄位同構，方便沿用同一套檢視習慣。不符合 `status: "triggered"` 的輸入回傳 `status: "ineligible"`，`dispatched` 為 `false`，邊界完全不會被呼叫。

`cancelFault(ledger, runIdHash, trigger, nowMs, reason)` 讓呼叫端在邊界尚未派送前取消單一具體觸發（例如通話已掛斷）；一旦該鍵已經登記（不論仍在進行、已成功或已失敗），取消動作只會原封不動地回傳既有 record——取消不能追回已送出的邊界呼叫，也不構成新的一次送出。

`sweepFaultLedger(ledger, nowMs)` 是有界清理：對每筆已終結的 record，依結算時間是否早於該筆的 `cleanupDeadlineMs` 把 `cleanup` 定為 `"clean"` 或 `"timeout"`（執行本身成功但清場逾期時仍記為 `"timeout"`）；對仍是 `"pending"` 且已過 `cleanupDeadlineMs` 的 record，因為邊界呼叫可能仍在進行、結果不明，改記為 `"unknown"` 並保留原 record 供查驗，**不會**重新送出、也不會被移除——忘記一個鍵會讓同一觸發事件的重播重新呼叫邊界，是此模組唯一不能發生的事。若邊界之後才真的結算，同一 record 物件會被原地更新，`"unknown"` 只是該次掃描當下的快照，不是終局判定。「有界」指每筆 record 的清場狀態都在其自身 `cleanupDeadlineMs` 視窗內確定，不是指 ledger 的記憶體大小有上限。

這整個帳本只活在目前行程的記憶體裡，是同一 run 內的最佳努力去重，不是跨程序的冪等保證；行程重啟後 ledger 清空，不代表之前已執行過的觸發事件還能被辨識。若呼叫端需要跨程序的冪等，須自行在邊界那一側用等同去重鍵（`runIdHash` + 通話 + session + 代次 + 操作 + 故障種類 + `triggerId`）做持久化約束，這不是本模組能補足或聲稱已達成的保證。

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

### `fault-execution.mjs`（VOICE-E2E-FAULT-001-DEV-2）

基準沒有執行帳本，一樣無舊產品故障重現主張。下表為本卡開發期間先列的反例，沒有跨輪退修。

| 情境                                                                     | 依據                                                                                                       | 實跑／限制                               |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| 同一事件前綴連續兩次取得 `triggered`，第二次送入時第一次邊界呼叫尚未完成 | `executeFault` 在呼叫邊界前先同步登記 record；後送入者一律附加同一個既有 record／`promise`，不再次呼叫邊界 | 邊界呼叫計數斷言 1 次（非 2 次），退出 0 |
| `waiting`／`timeout` 狀態、缺少必要觸發欄位                              | 非 `status: "triggered"` 一律回傳 `status: "ineligible"`，`dispatched: false`，邊界計數維持 0              | 退出 0                                   |
| 邊界一般錯誤 vs. 邊界以 `FaultExecutionCancelled` 主動取消               | 兩者在 `catch` 分流成 `"failed"` 與 `"cancelled"`，`reason` 各自保留；兩種終態重播都不再呼叫邊界           | 退出 0                                   |
| 已登記但未派送即被呼叫端取消，之後重播同一 triggerId                     | `cancelFault` 在未登記時留下墓碑 record；重播命中墓碑，邊界計數維持 0                                      | 退出 0                                   |
| 已派送（進行中或已結算）後才呼叫 `cancelFault`                           | 既有 record 原樣回傳，取消不能追回已送出的邊界呼叫，也不覆寫真實結果                                       | 退出 0                                   |
| 清場期限已過但邊界仍未結算                                               | `sweepFaultLedger` 標記 `"unknown"`／`cleanup: "timeout"`，record 保留於 ledger，之後重播仍不呼叫邊界      | 退出 0                                   |
| 邊界執行成功但結算時間已過清場期限                                       | `status: "succeeded"` 與 `cleanup: "timeout"` 分開記錄，不互相掩蓋                                         | 退出 0                                   |
| 兩個不同通話（不同 `callIdHash`）各自觸發同一故障種類                    | 去重鍵含 `callIdHash`／`sessionIdHash`／`generation`，互不干擾；一邊失敗不影響另一邊                       | 退出 0                                   |
| 九種故障種類各自路由到各自的邊界                                         | `FAULT_KINDS` 全覆蓋，逐一呼叫對應 `boundaries[kind]`                                                      | 退出 0                                   |
| 執行後的結果仍可餵給正式 `assessRecovery`                                | 沿用 `fault-policy.test.mjs` 的 hangup 讀回夾具，`scheduleFaults` → `executeFault` → `assessRecovery` 串接 | `assessment.ok === true`，退出 0         |

執行帳本單測 15/15，失敗、取消及略過均為 0；全部 15 項皆為正反例斷言（含上表 10 類情境的細分），不啟服務、不操作網路、不偽造正式觀測。以下為本輪實際執行並讀完結果的指令：

```sh
timeout 60s node --test tests/e2e/voice-audio/faults/fault-execution.test.mjs
timeout 60s node --test tests/e2e/voice-audio/faults/fault-policy.test.mjs
timeout 10s node --check tests/e2e/voice-audio/faults/fault-execution.mjs
timeout 10s node --check tests/e2e/voice-audio/faults/fault-execution.test.mjs
timeout 30s ./node_modules/.bin/prettier --check tests/e2e/voice-audio/faults
git diff --check origin/dev...HEAD
timeout 10s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
```

本輪未重跑 `evidence.test.mjs`、ESLint 或 API-DB 的 Vitest 離線 suite：三者涵蓋的程式碼未變動，任務範圍（`write_scopes`）亦只限 `fault-execution.mjs`／`fault-execution.test.mjs`／本檔。真實通話、API-DB 持久對帳與程序重啟仍由原卡 `VOICE-E2E-FAULT-001` 接手驗收，本節離線結果不得列入真實通話或交易驗收。

一般安裝可用以下兩條檢查。此工作樹的套件連結失效，直接 ESLint 找不到 `@eslint/js`（退出 2），Vitest 匯入 NestJS 失敗（退出 1，實跑 0）。只在檢查行程內解析到 pnpm 已安裝的依賴，沿用原設定，ESLint 9.39.4 無警告、Vitest 4.1.4 三個 suite 通過，均退出 0。該機重跑命令與差異紀錄見 `.local/voice-e2e-fault-001-dev/offline-checks.sh` 和 `checks.txt`。未改共用依賴。

```sh
timeout 60s ./node_modules/.bin/eslint tests/e2e/voice-audio/faults --max-warnings=0
timeout 90s env -u VOICE_AUDIO_PG_CONTROL_URL -u DATABASE_URL -u UV_BOOKING_TEST_DATABASE_URL VOICE_AUDIO_HOSTED_PG=0 ./node_modules/.bin/vitest run tests/e2e/voice-audio/api-db/{readback,handoff,dispatch}.test.ts --maxWorkers=1 --no-cache
```
