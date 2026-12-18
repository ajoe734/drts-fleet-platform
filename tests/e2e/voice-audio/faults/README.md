# 語音故障排程與恢復判定

`VOICE-E2E-FAULT-001-DEV` 交付兩個純資料函式。起始基準為本輪 `git fetch origin` 後的 `origin/dev` 與本地 HEAD `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d`。已核對 [#3885](https://github.com/ajoe734/drts-fleet-platform/pull/3885)（合併 `5a490d70a`）的[架構 §5–6](../../../../docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md)、[執行計畫](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)、[驗收 §4、§6–7](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)及[原案例 VA-R04 至 R09](../../../fixtures/voice-customer-service/cases-86.json)。

`VOICE-E2E-FAULT-001-DEV-2` 在同一基準之上加交 `fault-execution.mjs`：接續已合併的排程契約，實作事件重播下的單次故障執行與有界清場帳本（詳見下節「單次執行與有界清理」）。起步基準為包含 `0395336ba13d78cd719ff51ab37c8523ee74874e` 的最新 `origin/dev`。

原候選 `0d867dcbffa8dae1ba5ff60ed81180fbf98ab94f` 的 merge-base／起步 `origin/dev` 是 `610d5af78d638c78b8a8c5f5c56624a199d32911`（含 `0395336b`）；第二候選 `f8f77e5cd576e17ba118872237798ef713c4d482` 的 `HEAD^` 是 `0d867dcbf`，`HEAD^^` 才是 `610d5af78`。本次 Pi 工作分支 `pi/voice-e2e-fault-001-dev-2` 由當時最新 `origin/dev` `421322ca86b5726c5ab7f0842be8e167a5e481a6` 接回 Claude2 變更（merge `a6400a23b`）；Codex 對第二候選的六項退修及前輪 Codex2 證據見下方驗證紀錄。

**接回位置**由原卡 `VOICE-E2E-FAULT-001` 在 `VOICE-E2E-COMPOSE-001` 的唯一入口接事件來源、隔離邊界與 API-DB 讀回；本卡的執行帳本只接在 `scheduleFaults` 之後、原卡的真實邊界呼叫之前，兩者均不啟動通話、不操作邊界、不送工具、不連 DB、不觸發重連。`ok` 只表示輸入符合本次離線條件。以下合成向量的實際通話、真人、真 PG 及 D2 驗收數均為 0。

## 從事件決定觸發位置

```js
import * as readback from "../api-db/readback.ts";
import { scheduleFaults } from "./fault-policy.mjs";
import {
  assessExecutedRecovery,
  awaitFaultSettlement,
  createFaultExecutionLedger,
  executeFault,
} from "./fault-execution.mjs";

// 呼叫端的單調時鐘：now() 回傳非負安全整數 ms，waitUntil(deadline)
// 由呼叫端推進時鐘並在抵達 deadline 時 resolve 當下整數 ms。
// ledger 只屬於本次 run；跨程序仍需邊界端持久去重。
const ledger = createFaultExecutionLedger();
const schedulingNowMs = callerClock.now();
const schedule = scheduleFaults(plan, events, schedulingNowMs);
const results = await Promise.all(
  schedule.map(async (trigger) => {
    const execution = executeFault(
      ledger,
      runIdHash,
      trigger,
      boundariesByKind,
      () => callerClock.now(),
    );
    if (execution.status === "ineligible") return execution; // waiting/timeout/逾期不等待
    // 邊界永不回應時不可直接 await execution.promise；須由呼叫端時鐘提供
    // 有界截止訊號。若成功先結算，cleanup 已由執行帳本分類。
    await awaitFaultSettlement(
      execution,
      callerClock.waitUntil(execution.cleanupDeadlineMs),
    );
    if (execution.status !== "succeeded" || execution.firstFailedStage)
      return execution; // 失敗／取消／unknown／逾期後到成功均不可評為恢復
    return assessExecutedRecovery(
      execution,
      trigger,
      observationsByKind[trigger.kind],
      callerClock.now(),
      readback,
    );
  }),
);
// 重播同一前綴時重呼 executeFault 只會讀回既有 record，不會重送邊界。
// assessExecutedRecovery 沿用正式 assessRecovery，另拒絕 fault.atMs 早於
// execution.dispatchedAtMs（首次實際邊界呼叫）的證據；登記、結算或重播時刻不能取代實呼。
// 首次執行所用的不可變 trigger 快照同時固定評估用 handoff 與期限；重播的
// 排程結果必須與該快照全等，否則回 execution_trigger_mismatch 而不給恢復信用。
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
  awaitFaultSettlement,
  createFaultExecutionLedger,
  executeFault,
  sweepFaultLedger,
} from "./fault-execution.mjs";

const ledger = createFaultExecutionLedger();
// boundaries 依 FAULT_KINDS 鍵名，值是呼叫端對該故障種類的真實邊界呼叫，回傳
// Promise、thenable 或同步結果。同步 return/throw 當下即記結算時刻，不延至
// 下一個微任務；Promise/thenable 在實際結算時重讀同一單調時鐘。
// 此模組不呼叫 RTP、工具或 DB；不接受固定數字冒充結算時刻。
const record = executeFault(ledger, runIdHash, trigger, boundaries, () =>
  callerClock.now(),
);
if (record.status !== "ineligible")
  await awaitFaultSettlement(
    record,
    callerClock.waitUntil(record.cleanupDeadlineMs),
  );
```

去重鍵由 `runIdHash`、`trigger.callIdHash`、`sessionIdHash`、`generation`、`operationRef`、`kind` 及 `triggerId` 以 `JSON.stringify` 編碼成單一字串（而非以分隔字元 `join`）：任一欄位本身若含有分隔字元，單純 `join` 會讓兩組不同的元組拼出同一個字串而互相覆蓋；`JSON.stringify` 的引號與逸出規則讓每個欄位邊界保持無歧義，即使欄位值本身帶有任意控制字元也不會碰撞。這與 §0.7 要求的隔離維度一致：錯通話、錯 session、錯代次、別筆操作或不同故障種類都落在不同鍵，互不影響、互不阻塞。同一鍵不論是在第一次邊界呼叫已完成後才重播，或是在仍進行中時就並行再送一次，`executeFault` 都只回傳同一筆既有 record（附帶同一個 `promise`），邊界函式只會被呼叫一次——這正是直接逐次呼叫邊界會造成的重複副作用。

`executeFault` 將首次實際呼叫邊界的單調時刻留在 `dispatchedAtMs`（未呼叫為 `null`）。正式接法用 `assessExecutedRecovery` 沿用 `assessRecovery` 全部判定，但拒絕 `fault.atMs < dispatchedAtMs`；不能用較早的 BYE／恢復證據，或登記、結算、重播時刻，冒充此次派送造成的故障。先按首次派送固定的 trigger 快照評估，並拒絕與該快照不全等的傳入 trigger（`execution_trigger_mismatch`）；同鍵重播不能放寬 handoff 或期限，同內容新物件可以晚重評。時序錯誤以正式故障分類呈現（例如掛斷為 `SIP_SIGNALING`，細節為 `fault_before_dispatch`），且若 baseline／confirmation 已先失敗不改寫首敗；後續 recovery／receipt／handoff／cleanup 失敗也不能蓋過 fault 時序首敗，清理結果仍獨立呈現。`executeFault` 在派送邊界前會把呼叫當下的 `trigger` 及非空 `handoff` 複製凍結成快照，去重鍵與實際交給邊界的物件都固定在這份快照上；呼叫端若在登記之後、邊界真正呼叫之前，原地改寫了同一個 `trigger` 物件（例如把同一個可變欄位重複用於下一個代次的排程結果），不會回頭污染已登記的這一次派送——快照與即時物件分離正是為了阻擋這種登記時機與派送內容不一致的情形。

record 的 `status` 依序經過 `"pending"`（已登記，但結果尚未確定——此時不得視為成功）到終態之一：`"succeeded"`、`"failed"`（邊界 reject 一般錯誤）、`"cancelled"`（邊界 reject `FaultExecutionCancelled`，或在邊界真正開始前就被 `cancelFault` 攔截，兩者都表示這次不該執行而非執行失敗）或 `"unknown"`（見下段）。`dispatched` 欄位只在邊界真正開始呼叫的那一刻才從 `false` 變成 `true`——登記（`ledger` 已有這筆 record）與派送（邊界函式真的被呼叫）是兩個不同時間點，兩者之間有一個微任務的間隙（見下段取消）。`lastSuccessfulStage`／`firstFailedStage` 取值於 `"registered"`、`"dispatched"`、`"settled"`（`EXECUTION_STAGES`）或 `"dispatch"`／`"boundary"`（`firstFailedStage` 的實際值），與 `assessRecovery` 既有欄位同構，方便沿用同一套檢視習慣。不符合 `status: "triggered"` 的輸入回傳 `status: "ineligible"`，`dispatched` 為 `false`，邊界完全不會被呼叫；`reason` 為 `"waiting"`、`"timeout"`、`"not_triggered"` 之一，或是下段的 `"recovery_timeout"`。

一旦 `nowMs` 已到達該次觸發的 `recoveryDeadlineMs`，任何這次呼叫此後才能產生的故障觀測都不可能再被 `assessRecovery` 判為合時（它本身就拒絕 `fault.atMs >= recoveryDeadlineMs` 的觀測），因此 `executeFault` 對一個**從未登記過的新鍵**會直接回傳 `status: "ineligible"`、`reason: "recovery_timeout"`，不呼叫邊界，避免只造成真實副作用卻注定拿不到可驗收結果的派送。已登記但尚未派送的鍵，微任務真正呼叫前也重讀時鐘；若已到恢復期限，保留原鍵與 `lastSuccessfulStage: "registered"`，標 `ineligible`／`recovery_timeout`／`firstFailedStage: "dispatch"`，不派送。即使先在清理期限 sweep，同樣歸因未派送的 dispatch（清理為 timeout），不會誤稱邊界 unknown。若鍵已登記，重播一律回傳既有 record，不受重播時間影響，避免重送並允許期限內真實證據稍後重評。

`cancelFault(ledger, runIdHash, trigger, nowMs, reason)` 讓呼叫端取消一次具體觸發（例如通話已掛斷）。有三種情形，結果各不相同：鍵從未登記過，留下全新墓碑；鍵已登記但邊界尚未真正開始（`dispatched` 仍是 `false`，即登記與派送之間的那道微任務間隙）——取消在原地把 record 轉成 `"cancelled"`，`executeFault` 內排隊的派送續行遇到已取消的 record 會直接跳過邊界呼叫，回呼次數維持 0；鍵已經真正派送（進行中或已結算）——取消只會原封不動地回傳既有 record，不能追回已送出的邊界呼叫，也不構成新的一次送出。墓碑的 `cleanup` 同樣依 `nowMs` 是否早於 `cleanupDeadlineMs` 判定 `"clean"` 或 `"timeout"`，不會不論時間一律寫成 `"clean"`。

`sweepFaultLedger(ledger, nowMs)` 是有界清理：對每筆已終結的 record，依結算時間是否早於該筆的 `cleanupDeadlineMs` 把 `cleanup` 定為 `"clean"` 或 `"timeout"`（執行本身成功但清場逾期時仍記為 `"timeout"`）；對**已派送**但仍是 `"pending"` 且已過 `cleanupDeadlineMs` 的 record，因為邊界呼叫可能仍在進行、結果不明，改記為 `"unknown"`，同時把 `firstFailedStage` 定為 `"boundary"`、`reason` 定為 `"cleanup_deadline_exceeded"`（兩者只在尚未有值時才寫入，不覆蓋既有判定），並保留原 record 供查驗，**不會**重新送出、也不會被移除——忘記一個鍵會讓同一觸發事件的重播重新呼叫邊界，是此模組唯一不能發生的事。若邊界之後才真的結算，同一 record 仍是 `unknown`／`ok: false`，`firstFailedStage: "boundary"`、`reason: "cleanup_deadline_exceeded"` 與逾期當下的 `lastSuccessfulStage: "dispatched"` 不變；後到成功／失敗／取消的狀態、結果、錯誤及結算時刻另記在 `lateResult`，不覆蓋首敗。即使未先 sweep，結算讀時鐘發現到期也走同一分類；準時結算即時標記 clean，晚 sweep 不會改寫。「有界」指每筆 record 的清場狀態都在其自身 `cleanupDeadlineMs` 視窗內確定，不是指 ledger 的記憶體大小有上限。

`awaitFaultSettlement(record, deadlineSignal)` 是前述單筆逾時判定的正式對外介面：直接 `await record.promise` 在邊界永遠不回應時會無限等待，這個函式改成與呼叫端自備的 `deadlineSignal`（一個在呼叫端自己的單調時鐘抵達所選截止時刻時才會 resolve、附帶當下 `nowMs` 的 promise）賽跑，保證回傳不晚於那個截止時刻；本模組本身不啟動任何計時器，時鐘推進的動作完全由呼叫端持有與觸發。若截止訊號先到且 record 仍是 `"pending"` 且已過 `cleanupDeadlineMs`，就依與 `sweepFaultLedger` 相同的規則處理（已派送為 `unknown`，未派送為 `ineligible`）；若邊界先真的結算，依結算時刻分類並回傳真實結果或逾期 unknown；同刻的微任務排序不會讓逾期變成功。回傳同一 record，後到結果寫入 `lateResult`，不會重送或掩蓋首敗。

原生 Promise 在其**第一個**結算反應即以同一單調時鐘記錄結果（79 ms 已結算不可因另一個中介 Promise 的微任務在 80 ms 才跑而誤判 timeout）；foreign thenable 仍須同化巢狀結果，不能重讀其 `then`。觸發快照錯配時，先由正式判定器的 trigger 閘門取得該快照故障種類的分類，不讓缺失的 `before` 或 `confirmation` 把 `SIP_SIGNALING` 錯誤改成下游類別；原始評估的 cleanup 仍獨立保留。

一般 reject（包括無值、`null`、`0`）和同步 throw（包括 `false`、`null`）均為 `failed`，無錯誤訊息（包括 `new Error("")`）時 reason 為 `boundary_rejected`，原始拒絕值仍留在 `error`；只有 `FaultExecutionCancelled` 是 `cancelled`。對 foreign thenable 僅讀取一次 `then` 並以原物件作接收者，在 Promise 結算時才讀時鐘；同步值仍在邊界返回當下結算。同步 return `null` 或 Promise resolve `undefined` 仍是成功。截止後的拒絕保留 `unknown` 首敗並另記 `lateResult.status: "failed"`，不因拒絕值為 falsy 而變成成功。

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

基準沒有執行帳本，一樣無舊產品故障重現主張。本卡第一輪候選 `0d867dcbffa8dae1ba5ff60ed81180fbf98ab94f`（generation `78405b267fc74744af7529684db4a542`）經 Codex2 獨審退回六項缺陷；以下是**第二候選 f8f77e5 的歷史修正紀錄**，不是本次最終驗證結論。Codex 隨後以同版重現其中的數字時鐘及後到結果問題，並補出四項新反例，見緊接下表的本輪紀錄：

| 缺陷                                                                                                | 原因                                                                                   | 修正                                                                                                                                                                                                                                                                                                     | 迴歸                                                                                                                                                |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. 新鍵在恢復期限已過仍會真的派送（70／80／85 三點各實呼 1 次）                                     | 舊版只擋 `waiting`／`timeout`，未對照 `assessRecovery` 本身也拒絕逾期觀測              | `executeFault` 對**從未登記過**的新鍵加恢復期限閘門（`nowMs >= recoveryDeadlineMs` → `ineligible`／`recovery_timeout`）；已登記鍵的重播不受影響                                                                                                                                                          | 69/70/80/85 四點：69 呼叫 1 次、70／80／85 各 0 次，退出 0                                                                                          |
| 2. `settledAtMs` 記成派送當下的 `nowMs`，不是邊界真正結算的時刻                                     | `.then`／`.catch` 直接重用進入函式時的 `nowMs` 閉包變數                                | `now` 可傳入呼叫端的單調時鐘讀取函式，派送與結算各讀一次；純數字呼叫端行為不變                                                                                                                                                                                                                           | 三變體（成功／失敗／取消）皆以 40 派送、81 重播仍 pending、90 結算，`settledAtMs===90` 且 sweep 判為 timeout，退出 0                                |
| 3. 待決逾清場期限只標 `unknown`，`firstFailedStage`／`reason` 仍是 `null`；無逾期可返的正式等待介面 | `sweepFaultLedger` 原本只改 `status`／`cleanup`                                        | 新增 `markTimedOutIfPending` 同時補 `firstFailedStage: "boundary"`／`reason: "cleanup_deadline_exceeded"`（只在未設時寫入，不覆蓋）；新增匯出 `awaitFaultSettlement(record, deadlineSignal)`，與呼叫端自備的截止訊號賽跑，逾期回傳不等真正結算，之後若真的結算仍更新同一筆 record 且不清除先前的逾時標記 | 40 派送、80 sweep 得 unknown／boundary／cleanup_deadline_exceeded；之後成功仍保留 boundary；`awaitFaultSettlement` 在邊界掛起時於截止點返回，退出 0 |
| 4. 登記與真正派送混為一談：登記當下 `dispatched` 已是 `true`，同輪取消攔不住後續真實呼叫            | `dispatched: true` 在同步 `pendingRecord` 時就寫死，與微任務才真正呼叫邊界的時間點脫節 | `dispatched` 改在派送微任務內才翻 `true`；`cancelFault` 對「已登記但未派送」的鍵原地轉為 `cancelled`，派送續行偵測到已取消即跳過邊界呼叫                                                                                                                                                                 | 登記後同輪未 await 直接取消：邊界計數 0；dispatched 後才取消：既有 record 原樣返回、計數維持 1，兩個時點皆覆蓋，退出 0                              |
| 5a. 派送用的是即時 `trigger` 參照，登記後、微任務前遭外部改寫會污染已登記的派送內容                 | `boundary(trigger)` 捕捉可變物件參照                                                   | 進入函式即凍結淺拷貝快照，去重鍵與邊界呼叫都固定在快照上                                                                                                                                                                                                                                                 | 登記代次 3 後原地改寫同一物件為代次 4 排程結果，再真送代次 4：邊界觀測 `[3, 4]`、兩筆 record 各自鍵不同，退出 0                                     |
| 5b. 去重鍵用分隔字元 `join`，欄位值本身含分隔字元時兩組不同元組可拼出同一字串而碰撞                 | `executionKey` 用 `.join("\u0000")`                                                    | 改用 `JSON.stringify([...])`，引號與逸出規則保證欄位邊界無歧義                                                                                                                                                                                                                                           | 建構 `(operationRef, triggerId)` 分別為 `("operation", "A\0hangup\0B")` 與 `("operation\0hangup\0A", "B")`：鍵不同、各呼叫 1 次（共 2 次），退出 0  |
| 6. ESLint 兩個未使用的 `no-await-in-loop` disable；README 缺實際基準、直接重送對照與新舊結果        | 本專案設定未啟用 `no-await-in-loop`，disable 被判定未使用                              | 移除兩處 disable；README 補本輪實際基準 SHA、上表缺陷→修正對照與完整驗證紀錄                                                                                                                                                                                                                             | `eslint --max-warnings=0` 退出 0                                                                                                                    |

以下為前輪修正後仍需本輪核對的既有保證（沿用第一輪已核對的正例，重跑確認未被上述修正破壞）：同一事件前綴連續或並行重播只呼叫邊界一次；`waiting`／`timeout` 一律 `ineligible`；`triggered` 缺必要欄位則拋 `invalid_trigger`，邊界計數 0；邊界一般錯誤與 `FaultExecutionCancelled` 分流為 `"failed"`／`"cancelled"`，兩者重播都不再呼叫邊界；未登記前取消留下墓碑且阻擋後續重播；兩個不同通話各自觸發同一故障種類互不干擾；九種故障種類各自路由到各自的邊界；執行後的結果仍可餵給正式 `assessRecovery`（dispatch 於 recoveryDeadlineMs 之前完成，評估時刻與派送時刻分屬兩個獨立時鐘讀數，不再混用同一個過晚的 `nowMs`）。

第二候選執行帳本單測 22/22，`fault-policy.test.mjs` 31/31；以下為前輪指令，並非本輪的新跑數：

```sh
timeout 60s node --test --test-reporter=spec tests/e2e/voice-audio/faults/fault-execution.test.mjs tests/e2e/voice-audio/faults/fault-policy.test.mjs
timeout 10s node --check tests/e2e/voice-audio/faults/fault-execution.mjs
timeout 10s node --check tests/e2e/voice-audio/faults/fault-execution.test.mjs
timeout 30s ./node_modules/.bin/prettier --check tests/e2e/voice-audio/faults
git diff --check origin/dev...HEAD
timeout 10s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
```

前輪 53/53（22+31）通過，失敗／取消／略過均為 0；以下是第二候選另外執行過的指令，不冒充本次跑數：

```sh
timeout 60s ./node_modules/.bin/eslint tests/e2e/voice-audio/faults --max-warnings=0
timeout 90s env -u VOICE_AUDIO_PG_CONTROL_URL -u DATABASE_URL -u UV_BOOKING_TEST_DATABASE_URL VOICE_AUDIO_HOSTED_PG=0 ./node_modules/.bin/vitest run tests/e2e/voice-audio/api-db/{readback,handoff,dispatch}.test.ts --maxWorkers=1 --no-cache
```

### Pi 接手 Codex 退修：同一原卡交接與本輪證據

原卡 `VOICE-E2E-FAULT-001` 接真實邊界、程序重啟及 API-DB 持久對帳；下列僅本機合成回呼／正式 `scheduleFaults`、`assessRecovery`、`executeFault` 的離線核對。Codex [PR #4025](https://github.com/ajoe734/drts-fleet-platform/pull/4025) 對 `f8f77e5cd576e17ba118872237798ef713c4d482`（generation `395b422a1fdd4015bff39d6c9658cb54`）記錄 27 通過／18 不符／0 略過。舊版實際反例由該次審查記錄；本輪新增測試定位於 `fault-execution.test.mjs` 尾端，勿將本機通過算作 hosted CI 或真人驗收。

| 退修情境／所需驗收                                                      | 原始碼與修正邊界                                                                                                                                                                    | 舊候選重現 → 本輪結果                                                                            | 未驗範圍                   |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | -------------------------- |
| #1 登記 69、微任務前時鐘到 70／80／85（含先 sweep）                     | `executeFault` 在真正派送前重讀時鐘，逾期鍵保留不重送                                                                                                                               | 舊版三次各實呼 1 → 新測 69 一次、其餘零次                                                        | 真邊界                     |
| #2 前輪同缺陷：數字 40 登記、90 結算，三種結果誤記 40                   | `readClock` 強制 reader；`settleBoundary` 結算時讀同一 clock；41 準時結算、90 晚 sweep 保留 clean                                                                                   | 舊版三種誤判 clean → 數字明確拒絕，函式讀 90 並分類 timeout                                      | 實體單調時鐘               |
| #3 前輪同缺陷：80 sweep／單筆 deadline、後到 success／reject 與同刻賽跑 | `markTimedOutIfPending`、`settleBoundary`、`awaitFaultSettlement`：逾期保留 unknown／boundary／cleanup_deadline_exceeded／dispatched；後到結果隔離在 `lateResult`，準時結算即 clean | 舊版首敗／最後階段被蓋或漏分類 → 三結果 × 三條 deadline 路徑、同刻及晚掃回歸                     | 真清理及跨程序恢復         |
| #4 同步 throw 一般錯誤／取消                                            | `executeFault` 同步 try/catch 接回同一 `settleBoundary`                                                                                                                             | 舊版 promise reject、帳本 pending → failed／cancelled 皆 resolve、一次邊界                       | 真邊界                     |
| #5 `handoff` 登記 h1/2/3 後原地改為 h2/5/6                              | `executeFault` 複製凍結內層 handoff，保留 null／既有頂層隔離                                                                                                                        | 舊版派送看到 h2/5/6 → 派送 h1/2/3                                                                | 真席位交接                 |
| #6 README 時鐘／評估：72 首次執行、waiting／timeout 被假評為成功        | README 拆排程整數、派送讀取函式與評估整數，先拒絕 ineligible／失敗；`assessRecovery` 僅在執行成功後呼叫                                                                             | 舊版 invalid_fault_plan／錯誤評成功 → 20 派送、72 評估可通過；72 首送、waiting、timeout 均無邊界 | 真觀測／交易               |
| 原卡既有 acceptance：重播／九路／取消／錯通話                           | `executionKey`、`cancelFault`、正式判定器及此檔既有回歸；直接並行呼叫邊界 2 次 vs ledger 1 次                                                                                       | 前兩候選正例 → 本輪回歸保留                                                                      | 真通話／CI／merge 由原流程 |

本次 Node.js 22.23.2（Vitest 4.1.4）。`timeout -k 5s 180s node --test --test-reporter=spec tests/e2e/voice-audio/faults/fault-execution.test.mjs tests/e2e/voice-audio/faults/fault-policy.test.mjs`：60/60（29+31）通過，失敗／取消／略過／todo 均 0，退出 0；首輪補測前 59/59 同樣退出 0。`timeout 65s ./node_modules/.bin/eslint tests/e2e/voice-audio/faults --max-warnings=0`、`timeout 35s ./node_modules/.bin/prettier --check tests/e2e/voice-audio/faults`、兩個檔的 `timeout 10s node --check` 及 `git diff --check` 各退出 0。`timeout 100s env -u VOICE_AUDIO_PG_CONTROL_URL -u DATABASE_URL -u UV_BOOKING_TEST_DATABASE_URL VOICE_AUDIO_HOSTED_PG=0 ./node_modules/.bin/vitest run tests/e2e/voice-audio/api-db/{readback,handoff,dispatch}.test.ts --maxWorkers=1 --no-cache`：3 files、332/332 通過，退出 0；PG 環境明確排除，這不是真實資料庫測試。CI、review、merge 及真實通話／交易均待原流程，不宣稱通過；原卡交接點仍為 `scheduleFaults` 之後、真實邊界之前。

### Pi 接手 Codex 第二輪退修（PR #4037）

上一候選 `59db792393f66b3e94deaccd6597268cc5eeb7f3`、generation `7893b823155e4d9a9e6d34f4aed42e74`，Codex 審查記於 task machine truth；前輪 `f8f77e5cd576e17ba118872237798ef713c4d482` 的數字時鐘和後到覆寫已修，但 #6 早於實呼的 BYE 仍誤放。本輪先在 `fault-execution.test.mjs` 加時序最小負例，於未修的 `59db79239` 上用限時 Node 單測得到 1 fail／0 skip：`dispatchedAtMs` 缺失（觀測仍被原正式 `assessRecovery` 視作 ok）；之後補相同正式讀回／邊界回歸，不用測試自建判定器取代正式路徑。以下全部是**離線合成邊界**，非真通話、真交易或跨程序證據。

| Finding／驗收                                                              | 原始碼依據與修正位置                                                                                                                                                             | 上一候選重現 → 本輪結果                                                                                                                                                | 未驗範圍                         |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| 1. falsy reject 被視為 resolve；後到拒絕誤為 succeeded                     | `settleBoundary` 明確傳 rejected 布林值；同步 throw／Promise reject 共用同一分流                                                                                                 | Codex 5 種誤為成功、後到 3 種誤標成功 → 無值、null、0、false 各進 failed／boundary，三路後到皆保留 unknown 並記 lateResult.failed；resolve undefined／return null 通過 | 真邊界錯誤類別                   |
| 2. 前輪 #6：登記後才實呼，但早到 BYE 被評成功                              | `executeFault` 保留首次 `dispatchedAtMs`；`assessExecutedRecovery` 先要求成功執行、沿用正式 `assessRecovery`，再拒絕早於實呼的故障觀測；README 正式接法使用同一函式              | 20 登記、22／40 實呼及 40 登記／實呼，BYE 21：前版 README 錯放（正式 policy 單獨仍通過）→ 72 評估與 85 同鍵重評均拒絕；20 實呼／21 BYE 正例兩次通過，皆只呼叫一次      | 真 BYE 來源                      |
| 3. 尚未派送 70／80／85 被歸因 unknown/boundary，先 sweep 與未 sweep 不一致 | `expireUndispatched` 共用於 dispatch 閘門、單筆 deadline／sweep；保留 key、registered 與 dispatch 首敗，已派送未決才屬 unknown/boundary                                          | Codex 80／85 四種情形錯歸因 → 70／80／85 × 先掃／不掃皆零呼叫、ineligible/recovery_timeout/dispatch；69 真派送、80 sweep 為 unknown/boundary                           | 真清理                           |
| 4. 同步 return 受下一筆邊界時鐘影響                                        | `executeFault` 同步返回時直接結算，Promise／thenable 仍依實際結算                                                                                                                | Codex 同輪第一筆 return ok 誤記 80 unknown → worker_restart 同步 return/throw 都結算 40 clean；真正 pending 到 80 仍 unknown/timeout，後到結果隔離                     | 真時鐘                           |
| 原卡 acceptance／既有保證                                                  | `scheduleFaults` 九故障正式觸發、執行帳本的 run／call／session／generation／operation／kind／triggerId 去重與取消、正式 readback 與 `assessRecovery`；前輪已覆蓋的失敗與期限路徑 | 此輪整套 fault 單測涵蓋上述新案與既有案，零略過；CI、獨審與合併仍待同候選流程                                                                                          | 真通話／交易／跨程序與 hosted CI |

本輪 Node.js 22.23.2、Vitest 4.1.4。舊版最小負例：`timeout -k 5s 90s node --test --test-name-pattern='official readback rejects fault evidence predating' tests/e2e/voice-audio/faults/fault-execution.test.mjs` 在 `59db79239` 上 1 敗／0 略過、退出 1（缺首次實呼時間）；同一測試在本候選含 20／22／40 正反例均過。修後 `timeout -k 5s 180s node --test --test-reporter=spec tests/e2e/voice-audio/faults/{fault-execution,fault-policy}.test.mjs`：64/64（33+31）通過、失敗／取消／略過／todo 均 0，退出 0。`timeout -k 5s 120s env -u VOICE_AUDIO_PG_CONTROL_URL -u DATABASE_URL -u UV_BOOKING_TEST_DATABASE_URL VOICE_AUDIO_HOSTED_PG=0 ./node_modules/.bin/vitest run tests/e2e/voice-audio/api-db/{readback,handoff,dispatch}.test.ts --maxWorkers=1 --no-cache`：3 files、332/332 通過，退出 0，PG 明確排除。`prettier --write` 僅限原三檔；ESLint（故障資料夾 `--max-warnings=0`）、兩個 `node --check`、`git diff --check`、`check_commit_trailers.py --base origin/dev --head HEAD` 退出 0，提交後再以完整 SHA 核對。前候選審查的 63/63 正向與 4/8、README 7/2、重評 2/3、派送前 1/3、同步 2/1 反例皆是 Codex 舊版跑數，不能冒充本輪結果。未做真實通話／交易、PG、跨程序去重、hosted CI／merge 或原卡外部驗收；待 Codex 同候選獨審及 GitHub bus。

### Pi 接手 Codex 第三輪退修（PR #4037）

Codex 退回上一候選 `e78dc5226e198eec306fd64e46960acb5cf84ab7`（generation `327c5f1d87254048b7f24f973fc55b4f`）；base／merge-base `421322ca86b5726c5ab7f0842be8e167a5e481a6`，含 `0395336b`。上一候選四項退修已在該候選 64/64 離線單測通過，這次新增歸屬、複合失敗及 thenable 問題。先補三組最小正式路徑回歸，在未修的 `e78dc522` 實作上跑 `timeout -k 5s 130s node --test --test-reporter=spec --test-name-pattern='executed assessment pins|earliest fault timing failure|thenables read then' tests/e2e/voice-audio/faults/fault-execution.test.mjs`：**0 pass／3 fail、退出 1**（錯配 trigger 仍 ok、cleanup 蓋過 fault、then getter 讀 2 次）；不是套件／fixture 失敗。以下修正先留本地 anchor `0cd3b036df20ec7f0c83827e8dec3f81ffcd0d90`，完整候選由本輪 handoff 記錄。

| Finding／驗收                      | 原始碼依據與修改邊界                                                                                                                                                   | 舊候選重現 → 修正版結果                                                                                                                                                                                                                                     | 未驗／限制                                                                   |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 1. 首次派送歸屬與重播期限／handoff | `executeFault` 將實呼用的不可變快照綁到 record；`assessExecutedRecovery` 只用快照交正式 `assessRecovery` 並對傳入 trigger 做全等核對，錯配拒絕，原鍵不重送             | 舊候選 generation、call、session、operation、event、kind 原地改寫仍可誤給信用；handoff／49ms 恢復／1ms 清理重播原 plan 亦誤放 → 六種歸屬錯配均拒絕、三種重播不得放寬、原 plan 72/85 保留首敗；同內容新物件及準時證據 85 重評通過（正式 readback／合成觀測） | 真邊界、交接與跨程序                                                         |
| 2. 早於實呼 fault 與後續複合失敗   | `assessExecutedRecovery` 以正式判定器無 fault 時的前置階段判定時序首敗；原始 assessment 的 cleanup 獨立保留；分類沿用 `SIP_SIGNALING`（不再用不存在的 `FAULT_TIMING`） | 舊候選遇漏清、漏恢復、雙寫、假交接或漏 cleanup 首敗被後續失敗蓋過 → 五種情形均 fault／fault_before_dispatch、confirmation、recoveryMs=null；cleanup 分別 leaked／clean／missing，baseline／confirmation 更早失敗不被覆蓋                                    | 真 BYE 來源與清理                                                            |
| 3. 非穩定 then getter／空錯誤訊息  | `executeFault` 僅取一次 then，以原 thenable 為接收者交 Promise 同化；`settleBoundary` 用非空訊息或 `boundary_rejected`，原 error 不變                                  | 舊候選 getter 讀兩次、未呼叫第一次 then 卻記 succeeded → getter 只讀一次、拒絕 failed 與成功 succeeded；空字串 Error、無值拒絕均保留 error 且 reason 有值；同步值仍當下結算                                                                                 | 真邊界 thenable                                                              |
| 原卡交接／本卡其餘驗收             | 正式 `scheduleFaults`、`assessRecovery` 與原有 ledger 九路、去重、取消、逾期、未知結果及正式讀回                                                                       | 舊候選 64/64；修正版 67/67（36 執行 + 31 排程判定）、零失敗、零取消、零略過、零 todo                                                                                                                                                                        | 真人通話、真交易、真 PG、跨程序持久對帳、hosted CI／review／merge 仍待原流程 |

本輪 Node 22.23.2、Vitest 4.1.4：三組舊版負例見上（0 pass／3 fail，退出 1），修正版限時單測 `timeout -k 5s 200s node --test --test-reporter=spec tests/e2e/voice-audio/faults/{fault-execution,fault-policy}.test.mjs` **67/67**（36+31），fail／cancelled／skipped／todo 均 0、退出 0。必要回歸載入正式 `api-db/readback.ts` 而非測試自造判定器；邊界僅以計數／deferred 模擬，不注入真 RTP 或觸發服務。`timeout -k 5s 150s env -u VOICE_AUDIO_PG_CONTROL_URL -u DATABASE_URL -u UV_BOOKING_TEST_DATABASE_URL VOICE_AUDIO_HOSTED_PG=0 ./node_modules/.bin/vitest run tests/e2e/voice-audio/api-db/{readback,handoff,dispatch}.test.ts --maxWorkers=1 --no-cache`：3 檔 **332/332**，退出 0，明確排除 PG。兩個 `node --check`、三檔 Prettier、faults ESLint `--max-warnings=0`、`git diff --check origin/dev...HEAD`、`check_commit_trailers.py --base origin/dev --head HEAD` 均退出 0。上述離線數字不得列為原卡真實通話／交易／跨程序驗收；本卡同版 Codex 審查及 hosted CI、merge 均待 handoff 後 GitHub bus。

### Pi 接手 Codex 第四輪退修（PR #4037）

Codex 對上一候選 `8a5530aaf27bd73a6c1ab5335e47b341993614e4`（generation `d8eede9e134d4bd1a3b549e1004aa259`）獨審退回兩個新問題；前輪三組歸屬、時序、thenable 原反例已排除。基準／merge-base 為 `421322ca86b5726c5ab7f0842be8e167a5e481a6`，包含 `0395336ba13d78cd719ff51ab37c8523ee74874e`。先在原 `fault-execution.test.mjs` 補兩個最小負例：未修的 `8a5530a` 上 `timeout -k 5s 110s node --test --test-name-pattern='native Promise first reaction|mismatched execution trigger keeps' tests/e2e/voice-audio/faults/fault-execution.test.mjs` **0 pass／2 fail／0 skip、退出 1**；第一例在 79 ms 讀 gate 後 `settledAtMs` 仍為 null、第二例缺 `before` 時分類變為 `TRANSACTION_RECEIPT`。測試只模擬邊界回呼和單調時鐘，判定仍走正式 `scheduleFaults`、`assessRecovery` 和 `api-db/readback.ts`。

| Finding／驗收                                                       | 原始碼依據、修正位置                                                                                                                                                                                                     | 舊候選重現 → 新版結果                                                                                                                                                                                                                                                                          | 未驗範圍                                                                        |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| #1 原生 Promise 在 79 結算，80 才推截止訊號                         | `executeFault` 原先以 `Promise.resolve({then:…})` 再 `.then` 包住原生 Promise；現有原生 `Promise.prototype.then` 直接掛首個 fulfilled／rejected 反應記時，foreign thenable 仍單讀並同化；`settleBoundary` 依當下時鐘分類 | 舊版 79 仍 pending 並誤記 80 unknown；新測 fulfilled／Error reject／FaultExecutionCancelled reject 均記 79 clean，80 真結算為 unknown、lateResult；同一鍵重播只一次；README 在 20 實呼、79 結算、85 重評可取得原恢復信用                                                                       | 真時鐘、真邊界及跨程序                                                          |
| #2 trigger 錯配且 baseline／confirmation 缺件                       | `assessExecutedRecovery` 從首次 `triggerSnapshot` 走正式 `assessRecovery` trigger 閘門取故障分類，保留原 assessment cleanup                                                                                              | 舊版缺 before → TRANSACTION_RECEIPT、缺 confirmation → CONFIRMATION；新測原 handoff、49ms 恢復與 1ms 清理各在 85 同鍵重播，三種觀測均為 trigger／execution_trigger_mismatch／SIP_SIGNALING，cleanup 獨立；原 plan 不錯配而缺件仍報 baseline／TRANSACTION_RECEIPT 或 confirmation／CONFIRMATION | 真觀測與交接                                                                    |
| 本卡 acceptance：九種故障、連續／並行重播、範圍隔離、取消與有界清理 | 正式 `scheduleFaults`、`assessRecovery`、`executeFault`、`awaitFaultSettlement` 與兩套 fault 單測；本輪新案以同筆 record、replay 只一次及準時／真到期正反例驗證                                                          | 本機限時整套結果見下；不以離線呼叫冒充產品驗收                                                                                                                                                                                                                                                 | 真通話、真交易、真 PG、跨程序持久去重、hosted CI、同候選獨審與 merge 仍待原流程 |

本輪 Node.js 22.23.2、Vitest 4.1.4；本地修正 anchor `4bc6be6ab`。限時窄測 `timeout -k 5s 110s node --test --test-name-pattern='native Promise first reaction|README settlement credits|mismatched execution trigger keeps|thenables read then' tests/e2e/voice-audio/faults/fault-execution.test.mjs`：4 pass／0 fail／0 skipped，退出 0。全套 `timeout -k 5s 200s node --test --test-reporter=spec tests/e2e/voice-audio/faults/fault-execution.test.mjs tests/e2e/voice-audio/faults/fault-policy.test.mjs`：**70/70**（39 執行 + 31 排程），0 fail／0 cancelled／0 skipped／0 todo、退出 0。離線 API-DB `timeout -k 5s 150s env -u VOICE_AUDIO_PG_CONTROL_URL -u DATABASE_URL -u UV_BOOKING_TEST_DATABASE_URL VOICE_AUDIO_HOSTED_PG=0 ./node_modules/.bin/vitest run tests/e2e/voice-audio/api-db/{readback,handoff,dispatch}.test.ts --maxWorkers=1 --no-cache`：3 檔 332/332、退出 0，PG 明確排除。`timeout -k 5s 65s ./node_modules/.bin/eslint tests/e2e/voice-audio/faults --max-warnings=0`、`timeout -k 5s 35s ./node_modules/.bin/prettier --check tests/e2e/voice-audio/faults`、兩個 `timeout 10s node --check tests/e2e/voice-audio/faults/fault-execution{,.test}.mjs`、`git diff --check origin/dev...HEAD`、`timeout 15s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD` 全部退出 0（trailer 9 commits）。

原卡 `VOICE-E2E-FAULT-001` 不變；由原卡在唯一入口接真實故障邊界、程序重啟及 API-DB 持久對帳。僅限本機離線合成邊界，尚未驗 hosted CI、獨立審查、合併、真通話、真交易、真 PG 或跨程序冪等；同版候選須經 Codex 審核及 GitHub bus CI 後合併。
