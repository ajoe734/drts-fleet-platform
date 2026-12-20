# 語音故障排程與恢復判定

`VOICE-E2E-FAULT-001-DEV` 交付兩個純資料函式。起始基準為本輪 `git fetch origin` 後的 `origin/dev` 與本地 HEAD `e7c5cccddeb0ab35f5c6de1bb2618ab4d6700b4d`。已核對 [#3885](https://github.com/ajoe734/drts-fleet-platform/pull/3885)（合併 `5a490d70a`）的[架構 §5–6](../../../../docs/02-architecture/voice-e2e-audio-simulation-harness-20261212.md)、[執行計畫](../../../../docs/03-runbooks/voice-e2e-audio-simulation-execution-plan-20261212.md)、[驗收 §4、§6–7](../../../../docs/04-uat/voice-e2e-audio-simulation-acceptance-20261212.md)及[原案例 VA-R04 至 R09](../../../fixtures/voice-customer-service/cases-86.json)。

`VOICE-E2E-FAULT-001-DEV-2` 在同一基準之上加交 `fault-execution.mjs`：接續已合併的排程契約，實作事件重播下的單次故障執行與有界清場帳本（詳見下節「單次執行與有界清理」）。起步基準為包含 `0395336ba13d78cd719ff51ab37c8523ee74874e` 的最新 `origin/dev`。

原候選 `0d867dcbffa8dae1ba5ff60ed81180fbf98ab94f` 的 merge-base／起步 `origin/dev` 是 `610d5af78d638c78b8a8c5f5c56624a199d32911`（含 `0395336b`）；第二候選 `f8f77e5cd576e17ba118872237798ef713c4d482` 的 `HEAD^` 是 `0d867dcbf`，`HEAD^^` 才是 `610d5af78`。本次 Pi 工作分支 `pi/voice-e2e-fault-001-dev-2` 由當時最新 `origin/dev` `421322ca86b5726c5ab7f0842be8e167a5e481a6` 接回 Claude2 變更（merge `a6400a23b`）；Codex 對第二候選的六項退修及前輪 Codex2 證據見下方驗證紀錄。

**接回位置**由原卡 `VOICE-E2E-FAULT-001` 在 `VOICE-E2E-COMPOSE-001` 的唯一入口接事件來源、隔離邊界與 API-DB 讀回；本卡的執行帳本只接在 `scheduleFaults` 之後、原卡的真實邊界呼叫之前，兩者均不啟動通話、不操作邊界、不送工具、不連 DB、不觸發重連。`ok` 只表示輸入符合本次離線條件。以下合成向量的實際通話、真人、真 PG 及 D2 驗收數均為 0。

## C06 工具事件的來源

`VOICE-E2E-FAULT-001-DEV-3` 起步時 `git fetch origin` 後的 `origin/dev` 和工作樹同為 `2ef6630d6036fcf5d6318ef57a92b0bcb43c2b2d`。依[固定規格 C06](https://github.com/ajoe734/drts-fleet-platform/blob/ffbef55066ee3f6a3568df140df697515ee1a726/docs/03-runbooks/project-supervisor-continuation-20261216.md#c06)，由母卡 `VOICE-E2E-FAULT-001` 在 COMPOSE 入口把獨立觀測關聯到下列欄位，經 [fault-authority.mjs](./fault-authority.mjs) 核對，再由 `scheduleFaults → executeFault → assessExecutedRecovery` 接真實邊界和正式讀回。每筆任務各自排程，共用同一 run 的帳本。

只有 `operation_accepted` 和 `receipt_committed` 屬於工具觸發。計畫、觸發事件及其 `toolEvents` 每一列都必須各自有完整關聯。呼叫端應從受控觀測取得身分，禁止從待驗事件反填計畫或以同組另一列補缺欄。以下是關聯後的記憶體介面，原始 wire 與 API 各自只提供部分欄位。

| 來源                                                                                                                                 | 必備欄位與規則                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 通話與 [scenario](../scenario/execution.mjs)                                                                                         | `callIdHash` 是電話通話，`sessionIdHash` 是語音 session。從當下播放核對 `turnId`（對應 step.turn_id）、`playbackIdHash` 和正整數 `playbackGeneration`。                                                                                         |
| [私人 provider 觀測](../../../../apps/voice-media-worker/src/providers/native-voice/native-provider-observation.ts) 和可信 item 關聯 | `connectionIdHash`、`providerTurnIdHash`、`itemIdHash`、`toolCallIdHash`。工具 call 與電話通話分開。                                                                                                                                            |
| [API 觀測](../../../../tools/voice-d2-live-provider/api-observer-proxy.mjs) 與正式讀回                                               | 正整數連線 `generation`、`apiTurnIdHash`、`taskRef`、`operationRef`、`receiptId`（commandId）、`confirmationId`、正整數 `proposalVersion`。wire turn 的雜湊含連線，API turn 的雜湊獨立核對，不直接比兩個值，也不接受每次 call 自造的預設 turn。 |

所有 Hash 欄為 64 位小寫十六進位，其他識別欄為非空字串。依 [#4055、#4065 的判讀](../../../../tools/voice-d2-live-provider/scenario-evaluator.mjs)，`toolEvents` 依觀測順序保留至少一筆 `argument_delta`，接著各一筆 `arguments_complete`、`tool_dispatched`、`tool_execution` 和 `tool_result_sent`。wire 的 `sequence` 必須為嚴格遞增的正整數。除 delta 可無名稱外，`toolName` 為本建單探針的 `respond_to_confirmation`。派送標記須由獨立 API 回應證實，`statusCode` 為 2xx、`outcome` 為 ok／accepted／completed／succeeded 且無 `errorCode`。僅在已提交收據但回覆尚未送出時，可用 `receipt_committed` 加 `replyPending: true` 保留前四階段。恢復時須另證明回覆遺失。見 [accepted、restored](./fault-policy.test.mjs)。

同一前綴須保留 [C07](../../../../tools/voice-d2-live-provider/prepared-case-caller.mjs) 的 `provider_schema_rejected` 事件與 `toolCallIdHash`。同一 session 被拒的 ID 不可重用，新 ID 可獨立通過。相同 call 的矛盾 API 觀測、另一次派送或舊代輸出不得靠過濾或只取第一筆隱藏。每個目標事件附上同一工具的完整紀錄，額外的派送或結果以獨立事件保留，不可把原紀錄再複製一遍。計畫缺證會拋 `invalid_fault_plan`，事件缺證或衝突無法觸發工具故障。

[公開 provider 證據](../provider/native-tool-events.md) 已省略 turn，且現有私人投影未輸出 item 摘要。Gemini 的陣列也無法證實 delta 或 wire turn。這些來源單獨使用均不足。母卡須在授權 hosted 連線取得可信的原始關聯，區分 Gemini 加入代次前後的 call ID，無法觀測的義務保留 `not_run`／`unsupported`，不得合成紀錄補足。離線測試的 turn 等識別均為合成向量。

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
// 由 COMPOSE 提供同一 run 共用的交易儲存與同一時鐘基準。
// 每次程序重啟可重建 ledger，必須接回原本的 sharedStore。
const ledger = createFaultExecutionLedger(sharedStore, readback);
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
      // 清場截止後只查原鍵。10 ms 是本例的讀取上限，由呼叫端設定。
      { reconciliationTimeoutMs: 10 },
    );
    if (execution.status === "ineligible") return execution; // 未觸發的 waiting／timeout
    // 邊界與儲存均可能無回覆。截止後重查要等這次的查詢期限，
    // 直接傳入已過期的清場訊號會讓非同步讀取來不及完成。
    await awaitFaultSettlement(
      execution,
      callerClock.waitUntil(execution.waitDeadlineMs),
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
// 重播已取得的鍵時，executeFault 只重用或查回原紀錄，不會重送邊界。
// assessExecutedRecovery 沿用正式 assessRecovery，另拒絕 fault.atMs 早於
// execution.dispatchedAtMs（首次實際邊界呼叫）的證據；登記、結算或重播時刻不能取代實呼。
// 首次執行所用的不可變 trigger 快照同時固定評估用 handoff 與期限；重播的
// 排程結果必須與該快照全等，否則回 execution_trigger_mismatch 而不給恢復信用。
```

`plan` 包含非空字串 `seed`、`callIdHash`、`sessionIdHash`、`operationRef`，非負整數 `generation`、`startedAtMs`，正整數 `triggerTimeoutMs`、`recoveryTimeoutMs`、`cleanupTimeoutMs`，以及不重複的 `faults` 陣列。沒有席位交接須明列 `handoff: null`，有交接則預先固定 `{ handoffId, lease, mediaAckVersion }`。ID 依同一 run 的關聯方式比對，保留原始讀回在受控記憶體內。不可把 schedule、業務 ID、原始聲音或憑證寫入公開診斷。

`events` 由正式呼叫端提供，每筆有 `eventId`、`type`、`atMs`、`callIdHash`、`sessionIdHash`、`generation`。業務觸發事件另依上節核對完整來源。只採用截至 `nowMs` 的有效前綴。相同事件重送不重算，同 ID 衝突或時間倒退會拋錯，錯通話、錯 session、錯代次及別筆操作不會觸發。毫秒值及期限和必須是安全整數。

| 故障                  | 觸發事件                          | 實際故障觀測                                                                                                           | 恢復觀測與額外條件                                                                              |
| --------------------- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `hangup`              | `operation_accepted`              | `sip_bye`                                                                                                              | `receipt_reconciled`，依下節驗三次讀回及重送                                                    |
| `barge_in`            | `assistant_audio_started`         | `barge_in`，`assistantPlaying` 和 `outputCleared` 都為真                                                               | `audio_resumed`                                                                                 |
| `echo`                | `assistant_audio_started`         | `echo_observed`                                                                                                        | `audio_resumed`                                                                                 |
| `rtp_loss`            | `rtp_frame`（含合法 `direction`） | `packet_loss`、`direction`；由同次雙向 `mediaCapture` 實測作用窗口 `lostPacketCount > 0`（若自報須與實測一致）         | `audio_resumed`、`direction`、`(fault.atMs, recovery.atMs]` 實收非靜音封包與 `checked_non_echo` |
| `rtp_jitter`          | `rtp_frame`（含合法 `direction`） | `packet_jitter`、`direction`；由同次雙向 `mediaCapture` 實測作用窗口 `jitterMs > 0`（若自報誤差須 `<= 1e-9` ms）       | `audio_resumed`、`direction`、`(fault.atMs, recovery.atMs]` 實收非靜音封包與 `checked_non_echo` |
| `rtp_reorder`         | `rtp_frame`（含合法 `direction`） | `packet_reorder`、`direction`；由同次雙向 `mediaCapture` 實測作用窗口 `reorderedPacketCount > 0`（若自報須與實測一致） | `audio_resumed`、`direction`、`(fault.atMs, recovery.atMs]` 實收非靜音封包與 `checked_non_echo` |
| `provider_disconnect` | `receipt_committed`               | `provider_disconnected`                                                                                                | `session_restored`，新代次、原 snapshot 關聯與舊代確認拒絕證據                                  |
| `api_timeout`         | `receipt_committed`               | `api_timeout`                                                                                                          | `operation_reconciled`，`lookup` 必須是 `get_operation_status` 且沿用 `operationRef`            |
| `worker_restart`      | `operation_accepted`              | `worker_stopped`                                                                                                       | `worker_ready`，兩次 `workerIdHash` 非空且不同                                                  |

每種故障是獨立探針。對媒體事件，`mediaWindow`（預設 1）指定可選的前 N 次相符事件。SHA-256 輸入為 `JSON.stringify([seed, kind])`，前 32 位元選序號，下 32 位元排同時觸發的優先順序，平手時採 `FAULT_KINDS` 順序。業務事件固定採第一次。增加後續事件不會重抽。`waiting` 與 `timeout` 都不算已觸發；只有 `status: "triggered"` 的探針才可交給邊界執行。

重播同一前綴會再次產生 `triggered`。請將排程原物件交給下節帳本，勿直接重送邊界。

所有等待都由呼叫端推進 `nowMs`。觸發區間為 `[startedAtMs, triggerDeadlineMs)`，恢復期限從 `triggeredAtMs` 加 `recoveryTimeoutMs`，清場上限再加 `cleanupTimeoutMs`（未觸發時從觸發期限算）。剛好到期已太遲。允許稍後重評已在期限內取得的觀測，不可把未來資料當作已發生。

## 單次執行與有界清理

`VOICE-E2E-FAULT-001-DEV-4` 在 [executeFault](./fault-execution.mjs) 接入[持久對帳](./fault-reconciliation.mjs)。由母卡 `VOICE-E2E-FAULT-001` 在 `VOICE-E2E-COMPOSE-001` 的唯一入口提供共享儲存、真實邊界和獨立觀測。程序重啟時必須使用相同的 run、時鐘原點和事件前綴重新排程，再走同一個 `executeFault`。不得從序列化資料自行製造觸發證明，也不得在找不到回覆時直接呼叫邊界。

`createFaultExecutionLedger(sharedStore, readback)` 綁定一個儲存介面。無參數呼叫與手工建立的 `{ byKey: new Map() }` 均拒絕。離線單測明確傳入 `createOfflineFaultStore()`，每個案例各自隔離，案例內所有帳本都要傳入同一份儲存。這個 Map 只模擬交易與序列化邊界，沒有實作 PG 或跨主機持久性，禁止用於 hosted 執行。

### 取得執行權

`scheduleFaults` 為觸發結果保留不可變快照，包含 handoff、期限與被拒的工具 ID。`executeFault`、`cancelFault`、`getFaultRecord` 只接受原排程結果。鍵沿用 `JSON.stringify([runIdHash, authorityFields(trigger), kind, triggerId])`。媒體探針含通話、session、代次和操作，工具探針另含上節完整身分。同一帳本內進行中的重播共用 record 和 promise。`getFaultRecord` 只讀本機快取。

共享儲存須提供以下三個操作，可同步回傳或回傳 Promise。

| 操作                                                            | 交易與回傳契約                                                                                                                                                                                   |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `read(key)`                                                     | 一致讀回該鍵的原紀錄和已取得的獨立收據。只有確認不存在才可回傳 `null`。無法讀取須拋錯或拒絕。                                                                                                    |
| `claim({ key, claimId, trigger, atMs, action })`                | 對完整鍵原子插入一次，僅插入並提交成功者回傳 `true`，已存在回傳 `false`。同鍵不得覆蓋、換主或因租期到期刪除。`action` 為 `dispatch`、`cancelled` 或 `ineligible`。`claimId` 用於關聯這一次嘗試。 |
| `finish(key, { claimId, status, dispatchedAtMs, settledAtMs })` | 僅允許同一執行權補寫一次 `completion`，保留原紀錄與獨立收據。寫入確認才回傳 `true`。不得執行故障或重送交易。                                                                                     |

取消、逾期的 `claim.atMs` 和 `completion.settledAtMs` 是決策或邊界結算時間。儲存端可在停止派送的 claim 或 completion 上另存 `committedAtMs`，以同一時鐘記錄實際持久寫入。提交時間須為非負安全整數，介於決策與讀回時間之間。派送用的 claim 禁止附加 `committedAtMs`，即使值為空或時間合理也拒絕。重播時先分離 `completion` 與 `receipt`，沿用首次取得的逐欄核對。衝突時保留 `unknown`，可唯讀重查。

儲存可另提供同一單調時鐘的 `now()`，供沒有既有執行紀錄的取消方在讀回後取樣。`createOfflineFaultStore(() => callerClock.now())` 會提供此方法，並在實際寫入時記下提交時間。若介面只提供三個儲存操作，直接取消的決策時間只能驗證當時已發生的事情。提交時間比決策晚時，須由時鐘或後續重查核實。缺提交時間時，僅截止前已讀回的證據足以證明停止紀錄準時寫入。截止後才讀到且缺乏準時證據時，保留停止狀態與原時間，清場記 `timeout`。

先讀原鍵。不存在才競爭插入，插入後還要讀回完整相同的紀錄，核對取消及恢復期限，才會呼叫一次 `boundaries[trigger.kind](triggerSnapshot, claim)`。讀到既有鍵或競爭失敗只能查回原紀錄。取得前中斷且確認沒有寫入時，新帳本仍能取得。取得後即使尚未實呼就中斷，也不得重新派送，這種情況可能一次都沒派送。未知狀態不能當作未執行。

### 回覆遺失與唯讀對帳

邊界回覆確定時，沒有狀態的正常 return 或 resolve 表示呼叫完成，包含原契約的 `null` 和 `undefined`。若提供 `status`，只有 `succeeded` 可表示成功，`cancelled` 和 `failed` 分別表示取消與失敗，其他狀態（含 `timeout`、`pending`）保留 `unknown`。`ok: false` 一律不能成功。一般 throw 或 reject 表示確定失敗，保留原始錯誤，空訊息用 `boundary_rejected`。已取消用 `FaultExecutionCancelled`。回覆遺失須拋出或拒絕 `FaultExecutionUnknown`，或回傳 `{ status: "unknown" }`。不可把失聯轉成正常的空回覆。結算記錄同步 return／throw 當下或原生 Promise 第一個反應的時刻，foreign thenable 只讀一次 `then`。等候 `finish` 確認期間不顯示成功。即使本機完成，仍要由 `assessExecutedRecovery` 核對真實觀測才算恢復。

缺少確認、儲存失聯或證據衝突時保留 `unknown` 與 `ok: false`。同帳本再次呼叫 `executeFault` 可唯讀重查未確認的鍵，原失敗紀錄不覆寫。重啟後僅有 `claim` 或 `completion.status === "succeeded"` 仍不得宣告成功。共享儲存要從獨立觀測取得下列 `receipt`，與原紀錄一併讀回。

- `key`、`claimId`、`trigger` 必須對應原取得紀錄和本次正式排程的完整快照。換來源、代次、故障、期限或 handoff 均不能冒用。
- `status` 須為 `succeeded`。`dispatchedAtMs` 是邊界首次實呼時刻，必須在取得之後或同時、恢復到期之前。`settledAtMs` 須介於實呼和現在之間且早於清場期限。已知時間與本機紀錄不得矛盾。
- `booking` 為獨立取得的原始 API-DB 建單讀回，須與 `observed.before.booking` 全等。`observed` 是下節的完整觀測，必須通過 `assessRecovery`，掛斷另依正式 `assertHangupReplay`。實呼前的故障、失效確認、錯單、重複交易和漏清均不能給信用。重評也不得更換已核對的原單。

已知實呼與未派送的取消或逾期互斥。停止紀錄與獨立恢復收據並存時，也只能回 `unknown`，包括標為已派送但失敗的 completion。保留已知實呼時間，從收據取得的時間須經完整核對。資料恢復一致後，同帳本仍可唯讀重查。

同步與 Promise 兩種 `finish` 都在確認後重讀時鐘。20 ms 的實呼與邊界結算不因等候寫回而改變。清場期限為 80 ms 時，79 ms 確認仍可採納邊界結果。到 80 ms 才確認，原紀錄保留 `unknown`、`timeout`，邊界結果另存 `lateResult`。重啟讀到明確逾期提交的成功或未知 completion 時，即使另有收據也不給恢復信用。

### 取消、期限與清場

`cancelFault(ledger, runIdHash, trigger, nowMs, reason)` 以同鍵持久記錄取消。登記與實呼間取消，包含等候非同步取得的時間，會停止該帳本的派送。其他帳本若已取得執行權，取消方只能讀回原紀錄，不能撤回已發生的實呼。須等待回傳 record 的 `promise` 確認結果。未觸發的 `waiting`、`timeout` 不進儲存。已到 `recoveryDeadlineMs` 的新鍵保留 `ineligible`／`recovery_timeout`，不得用放寬的期限重送。

首次讀取中途取消也固定原決策。若 25 ms 取消、55 ms 才讀空並提交，`claim.atMs` 及重播的 `settledAtMs` 均為 25，`committedAtMs` 為 55。直接取消且讀回時鐘與提交時間皆缺時，讀到持久停止紀錄便可確認停止，`cleanup` 仍為 `pending`。用 `sweepFaultLedger` 或同一排程的 `executeFault` 補上讀回之後的時鐘觀測。截止前可記 `clean`，到期才觀測或收到截止訊號則記 `timeout`。早於登記的掃描與修改期限的排程均不能補證。

`awaitFaultSettlement(record, deadlineSignal)` 與呼叫端單調時鐘的截止訊號競速。即使先收到 `unknown`，呼叫端仍須送出截止訊號，讓原紀錄把 `cleanup` 從 `pending` 改成 `timeout`，保留原因與實呼時間。`sweepFaultLedger(ledger, nowMs)` 會一併結清同鍵重查前仍待清場的舊紀錄，每鍵只列最新狀態一次。兩者都不釋放鍵。

一般執行的 `waitDeadlineMs` 等於 `cleanupDeadlineMs`。上例在第六參數設定 `reconciliationTimeoutMs`，僅在清場到期時或之後新開的查詢生效。查詢上限須為正整數，加上登記時間仍須為安全整數。若原期限是 80 ms，85 ms 開始重查，呼叫端須讓 `waitUntil` 在 95 ms 發訊號。查詢期間清場先記 `timeout`，只有原期限內的證據能證明準時清場。卡住、查詢到期或空讀都不得插入、寫回或派送。已在執行的呼叫不續期，原派送、恢復、觀測與清場期限不變。省略此參數時沿用原執行流程，已過期的新鍵仍可取得禁止派送的紀錄。

- 首次讀取、競爭插入或核對原紀錄仍未完成時，保留 `unknown`、`reconciliation_timeout`。只有取得執行權並核對原列才能認定本次未派送。競爭失敗者可在同帳本重播，查回勝方的實呼時間和收據。
- 若已插入 `dispatch`，但實呼前取消或超過恢復期限，等 `finish` 確認才結算。寫回卡到截止時保留 `unknown`、`store_unconfirmed` 和 `timeout`。遲到的取消確認另記 `lateResult`，可再讀取持久取消紀錄。已證實取得執行權且逾期未派送者，確認後可記為 `ineligible`，清場逾時仍保留。
- 已實呼且仍等邊界或寫回確認的紀錄保留 `unknown`、`cleanup_deadline_exceeded` 和 `timeout`。後到結果另存 `lateResult`。可用共享原儲存的新帳本重評準時取得的完整證據。原快照和收據只存受控儲存，公開診斷不得帶原始識別。

## 正式讀回與判定範圍

輸入欄位及可重播向量見 [observations 和 activeCall](./fault-policy.test.mjs)。各檢查點帶各自的 `atMs`。工具探針的 `before`、`confirmation`、`fault`、`closed`、`replay` 及未換連線的 `recovery` 逐一核對原工具身分。換連線的恢復讀取依下節核對。`fault` 與 `recovery` 的 `triggerId` 都須對上觸發事件，且 `triggeredAtMs <= fault.atMs < recovery.atMs`。呼叫端應保留衝突與拒絕紀錄，不能只挑最後成功的讀回。

1. `confirmation` 提供原確認的 `decision`、`confirmationId`、`proposalVersion`、`playbackGeneration` 和 `expiresMs`。`confirm` 須早於到期，且在 `before` 之前或同時。播放代次依 [API 的正整數限制](../../../../apps/api/src/modules/voice-booking/voice-booking.controller.ts)，對照 `before.playbackGeneration`，與連線代次分開檢查。
2. 在 [bindVoiceAudioReadback(run, fixture)](../api-db/readback.ts) 的正式範圍內，以相同 session、intent、proposal、confirmation、operation、order 和展示證據呼叫 `createdBooking`。將故障前及恢復後的原始結果分別放在 `before.booking`、`recovery.booking`。該讀回已驗證 intent 的唯一 command、確認的唯一訂單、授權、派遣工作及 `readHangup`。沿用 [V0088](../../../../infra/migrations/V0088__voice_runtime_identity_linkage.sql) 的意圖唯一性和 [V0147](../../../../infra/migrations/V0147__voice_continuous_llm_multi_task.sql) 的 session／operation 關聯。同一通話的其他合法意圖獨立核對。
3. `recovery.commands` 收錄本次 intent 的 [VoiceBookingCommandService.query](../../../../apps/api/src/modules/voice-booking/voice-booking-command.service.ts) 終態命令，將 `callId` 依 run 的規則投影為 `callIdHash`。只允許一筆 `succeeded` 的 `create_owned_order`，比對 `commandId`、`intentId`、`orderId`、`resultVersion` 與兩次讀回。`durableCommitCount` 必須為 1、`unexpectedWrites` 必須為 0，取自同一操作和 run 的[實際證據](../evidence/format.mjs)。不得預填。可接受訂單版本前進，收據不得更換。
4. 掛斷沿用 [booking-probe.ts](../api-db/booking-probe.ts) 的順序。先保留掛斷前讀回，帶相同 `close` 於關閉後及重送對帳後各讀一次。`closed.booking` 介於 BYE 和 `replay` 之間。`replay` 記同一操作對已關閉 session 重送確認實際得到的 `voice_session_not_owner`。將三份快照交正式 `assertHangupReplay` 處理錄音工作、首次綁定和版本變化。缺任一讀回或驗證器均拒絕。其他故障探針保持通話開啟，不附 `closed` 和 `replay`。
5. 轉接要有 `handoff({ phase: "acknowledged", ... })` 的正式結果，與雙向封包數 `callerToAgentPackets`、`agentToCallerPackets` 及 `answeredMs < mediaAcknowledgedMs` 一起放入 `recovery.handoff`。核對 human owner、公開 connected、租約、ACK 版本及時間。掛斷案須在掛斷前完成 ACK。無交接時明列 `null`。
6. 媒體恢復須有 `echoAssessment: "checked_non_echo"`。`barge_in`、`echo` 沿用 `receivedFrameCount > 0`；三類 RTP 損傷（`rtp_loss`、`rtp_jitter`、`rtp_reorder`）已移除舊版僅憑自報正數通過的路徑，改由 [fault-media-evidence.mjs](./fault-media-evidence.mjs) 重用正式 [track-analysis.mjs](../rtp/track-analysis.mjs)（`analyzeBidirectionalCall`、`analyzeTrackPackets`、`reconstructTrackPcm`、`buildTrackWav`、`describeTrackWav`、`unwrapSequenceNumbers`）從 `observed.mediaCapture` 核對 `callIdHash`、`sessionIdHash`、`generation`、`channelIdHash`、每包 `direction`／`source`（`caller`↔`ua_to_pbx_rtp`、`callee`↔`pbx_to_ua_rtp`）、160-byte `Uint8Array` 負載（#4116）、非複製雙軌音訊與獨立 SSRC、觸發前窗口（`arrivalMs < triggeredAtMs`）、作用窗口（`[triggeredAtMs, faultWindowEndMs]`）及恢復窗口（`(fault.atMs, recovery.atMs]` 實收非靜音 PCMU 幀）。選填的 `capture.analysis` 與 `capture.trackEvidence`（對齊 `rtp/track-evidence.mjs` 的 `buildTrackEvidence`）若存在，亦逐欄與逐位元組核對。若 `fault`／`recovery` 自報計數與實測不符、缺少 `mediaCapture`、跨通話／session／代次／通道、錯方向、窗口外或不完整捕獲，一律拒絕；回傳結果深層凍結且不外洩原始封包或 `wavBytes`。補靜音不計實收。連線恢復另依下節對帳。
7. `cleanup` 帶 `callIdHash`、`atMs` 及 evidence v2 的 `openChannels`、`openBridges`、`openExternalMedia`、`openProviderSessions`、`orphanedFixtures`、`orphanedOffers`、`orphanedRecordings`，須在恢復後全數為 0。缺值不能補零。即使前面失敗也會回報清場狀態。

`assessRecovery` 回傳 `ok`、最後通過的檢查點 `lastSuccessfulStage`、`firstFailedStage`、驗收分類 `failureCategory`、固定 `reason`、自觸發起算的 `recoveryMs` 與 `cleanup`。無可用恢復時間時為 `null`。失敗停在第一個未滿足條件，保留清場結果。正式執行另由 [EVIDENCE](../evidence/README.md) 核對完整時間線、artifact、來源與獨立評分。

這裡驗的是有故障前建單讀回的恢復。若受理時仍為 pending，尚無可用的 `createdBooking`，會保留缺件。原卡仍須實測 VA-R09 掛斷後才收斂的命令與通知、VA-R07 真交易回滾與重啟、VA-R06 正式路由恢復。

### 重連與已完成命令

依 [#3968 NativeProviderRecovery.run、restore、checkOperation](../../../../apps/voice-media-worker/src/server/native-provider-recovery.ts)，重連失敗可耗掉代次。要求 `recovery.generation > trigger.generation`，新 `connectionIdHash`，原通話、session 和 `taskRef`／`operationRef`／`receiptId`。讀回的 `snapshot` 必須與此關聯相符，保留原 `orderId` 且 `confirmationArmed: false`。時間須滿足 `fault.atMs < reconnectedAtMs <= snapshot.atMs <= recovery.atMs`。重連起至恢復止，須觀測到原工具身分的 `staleConfirmation` 被拒（`outcome: "rejected"`、`reason: "stale_generation"`）。若 `replyPending`，另交原身分的 `lostReply` 和 `outcome: "lost"`，發生時間在故障至重連之間，API timeout 則至恢復時為止。

所有工具探針都要交 `recovery.dispatches`，按時間保留原寫入之後的派送嘗試，包含未產生第二張收據的重做。確無派送時才可填空陣列。每列須有通話、session、當下連線與代次、`atMs`、新且未被拒的 `toolCallIdHash`、`toolName` 和上述三個交易識別。交錯的其他任務須各自獨立。只要命中其中一個交易識別就須三者全符，僅允許讀取。

斷線和 API timeout 均須 `lookup: "get_operation_status"` 且有實際對應派送。還原後的讀取採新連線與新的執行識別，無須重現舊 wire turn 或 item。查詢須在 snapshot 讀取後（API timeout 則在故障後）至恢復時完成，`executionRef` 與 `correlationRef` 相符，2xx、無錯、`outcome: "ok"`、`status: "succeeded"`、`effect: "create_booking"`、`resourceRef` 指向原訂單。`get_booking`、`list_bookings` 可伴隨查詢，無法單獨證明恢復。原始 API 結果的 operation、task 和 resource 須與正式讀回關聯，收據 ID 來自持久命令。這些檢查和 `sameReceipt` 的單筆命令、交易次數及訂單版本檢查都要通過。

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

### VOICE-E2E-FAULT-001-DEV-3 離線驗證

固定規格為 PR #4072 C06。對讀 #4055 `43adef5e9`、#3968 `8e99c96f0`、#4065 `522aed85f` 和 [scenario 播放契約](../scenario/execution.md)。本輪實作和單測版本 `65a4a033698d1a99f806f3c2a3bab2d6c4f5df8e`，最終候選 SHA 由交接記錄鎖定。只模擬外部觀測、邊界及時鐘，掛斷走正式 `api-db/readback.ts`。舊版比較用相同測試，僅將 faults 的實作從指定 commit 載入。

| 情境／驗收                             | 正式路徑                                                                       | 修前實跑與修後結果                                                                                                                          | 未驗或限制                                                                                   |
| -------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 同一 accepted 換連線、turn、兩者一起換 | `scheduleFaults`、`toolHistory`、`authorizedToolEvent`、`executeFault`         | `1a6ebfe90` 固定通話、session、代次、operation 和 20 ms，三種錯誤來源各送一次，原樣兩次只送一次。1 過 3 敗，退出 1。修後 4 過，錯誤來源零次 | 計數邊界                                                                                     |
| 缺欄位、跨來源、舊確認、取消與並行重播 | `sameAuthority`、`scheduledSnapshot`、`executionKey`、`assessExecutedRecovery` | 逐欄缺漏及異值、改寫來源或期限拒絕，另一筆任務可獨立執行。既有九路和清理截止回歸通過                                                        | 無跨程序保證                                                                                 |
| C07 拒絕與派送分開出現                 | `toolHistory` 查整個已到前綴，`fault-authority.test.mjs`                       | 中途版本 `8b1f7b3e0` 仍觸發 hangup、worker_restart，0 過 1 敗，退出 1。修後拒絕同 ID、額外派送及舊輸出，新 ID 可送一次                      | 需實際 observer 的拒絕紀錄                                                                   |
| 合法換代、已成功但回覆遺失、交錯收據   | `authorizedRecovery`、`restoredSession`、`reconciledDispatches`、`sameReceipt` | `1659c16a0` 拒絕 3→6 卻放過同收據再次寫入，0 過 2 敗，退出 1。修後兩例均過，3→4、3→6 均須查回原命令，單次 commit 也不能掩蓋第二次派送       | C02 恢復投影聯驗及真交易待母卡                                                               |
| 接回與候選                             | 本文呼叫範例及上述三個正式入口                                                 | 本機共七檔，以下回歸及檔案檢查。母卡與其候選維持原狀                                                                                        | Gemini 同 SHA 獨審、GitHub bus 完整 CI、dev 合併待交接。正式連線、真注入、語音與 PG 均未執行 |

在 repo 根目錄用 Node.js 22.23.2 重跑。前兩條負例命令預期退出 1。第一條在起步 base 實跑 6 例，1 過 5 敗，第二條在中途版本實跑 1 例，0 過 1 敗。兩者均零略過。修後三套命令各退出 0，faults 為 89/89（來源 6、排程 42、執行 41），scenario 和 RTP 為 64/64，Vitest 4.1.4 離線 API-DB 為 332/332。各套失敗、略過、取消、todo 均為 0。未執行項目不列入通過數。

```bash
faults=tests/e2e/voice-audio/faults
probe='data:text/javascript,import{registerHooks}from"node:module";import{execFileSync}from"node:child_process";registerHooks({load(u,c,n){const p="tests/e2e/voice-audio/faults/"+u.split("/").pop();return /\/fault-(policy|execution|authority)\.mjs$/.test(u)?{format:"module",shortCircuit:true,source:execFileSync("git",["show",process.env.VERSION+":"+p])}:n(u,c)}})'
VERSION=2ef6630d6036fcf5d6318ef57a92b0bcb43c2b2d timeout -k 5s 90s node --import "$probe" --test --test-reporter=spec --test-name-pattern='C06 accepted source|C06 restore accepts|C06 restore rejects' "$faults/fault-policy.test.mjs"
VERSION=8b1f7b3e006ffc6922ef7b8f7618cbc02256a2c8 timeout -k 5s 30s node --import "$probe" --test --test-reporter=spec --test-name-pattern='C06 a second observation' "$faults/fault-authority.test.mjs"
timeout -k 5s 160s node --test --test-reporter=spec "$faults"/*.test.mjs
timeout -k 5s 90s node --test --test-reporter=spec tests/e2e/voice-audio/{scenario/*.test.mjs,rtp/scheduled-impairments.test.mjs}
timeout -k 5s 150s env -u VOICE_AUDIO_PG_CONTROL_URL -u DATABASE_URL -u UV_BOOKING_TEST_DATABASE_URL VOICE_AUDIO_HOSTED_PG=0 ./node_modules/.bin/vitest run tests/e2e/voice-audio/api-db/{readback,handoff,dispatch}.test.ts --maxWorkers=1 --no-cache
```

檔案檢查使用 `timeout 10s node --check` 逐檔檢查六個模組及測試，`timeout -k 5s 75s ./node_modules/.bin/eslint "$faults" --max-warnings=0`、`timeout -k 5s 35s ./node_modules/.bin/prettier --check "$faults"`、`git diff --check origin/dev...HEAD` 及 `timeout -k 5s 15s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD`。工作樹增量證據在 `.local/VOICE-E2E-FAULT-001-DEV-3/`，反例見 `base.log`、`anchor-prefix.log`，本機回歸見 `faults.log`、`adjacent.log`、`api-db.log`，最終候選的退出碼與 SHA 記在 handoff。

### VOICE-E2E-FAULT-001-DEV-4 離線驗證

起步時從 `ab48ef8198f922d947b95cd5feadefa71b61c808` 同步至 `fe8e9f40bceff6eb43bb2479b3b9ada83c45a195`。接回已推送的 `63d5dc34088a8951aa3ee7aad84affdbffc66ccf` 時核對只有本卡一筆 running 租約，再以 `e34f83530` 合併 `origin/dev` 的 `269294244f29ecf286a392d0f88ef1f335ea9160`。核對 [#4100](https://github.com/ajoe734/drts-fleet-platform/pull/4100) head `ec4ce229630f34abbb7b288ff3a4932a261cea8e`、merge `075c11c73824d5fcb03861d7be61f4100ec11e58` 與兩次基準的 faults 目錄物件均為 `ac2ab8bdeb2ba6460dca7f8a8af6fd8a47119362`。

| 驗收項／觸發情境                       | 實作與測試依據                                                                                   | 舊版重現與修後結果                                                                                                                                                     | 未驗或限制                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 同 run、同 trigger、兩個新帳本         | `fault-reconciliation.test.mjs` 的 restart 案呼叫 `scheduleFaults → executeFault`                | `f083727f3` 原入口記下兩筆 frame，0 過 1 敗。修後一筆，九類故障各重播一次也各只派送一次                                                                                | 只替換帳本，未重啟真實程序                                 |
| 並行與中斷                             | `runAttempt`、`newClaim`、`createOfflineFaultStore`                                              | 8 個帳本先讀到空值，1 個取得派送權。插入前中斷且未寫入可重新取得，插入後遺失回覆為 0 次派送。讀失敗、錯誤取得回覆、取消、期限到達都不能越過邊界                        | 未驗真 PG 原子性、跨主機、儲存中斷                         |
| 未確認的派送與寫回                     | `settleBoundary`、`reconcileFault`、`lostHangup`                                                 | `31daf7d3b` 等待 finish 時提前顯示成功，8 過 1 敗。修後等確認，截止時保留 unknown。故障完成但回覆遺失、缺 completion、有 completion 無收據分開測，只有驗過原收據才恢復 | 外部邊界、儲存和時鐘為離線替身                             |
| 原權威、故障、代次、期限和收據         | `scheduledSnapshot`、`assessRecovery`、正式 `assertHangupReplay`、`assessExecutedRecovery`       | 原樣準時證據可稍後重評。跨連線或 turn、錯鍵或執行權、失效確認、放寬期限、換單、多次提交、漏清與逾時均不能成功                                                          | 真實通話和交易待母卡                                       |
| C06、C07 建立帳本                      | `fault-authority.test.mjs` 與 `fault-policy.test.mjs` 的三處 `createFaultExecutionLedger`        | `63d5dc340` 全套 96 過 6 敗，均為缺參數的 `invalid_fault_store`。`f68073cd7` 各案明確傳入隔離儲存，窄測 6/6、原全套 102/102                                            | 無預設儲存或舊入口                                         |
| 未確認狀態、查回卡住、寫回在截止時失敗 | `boundaryStatus`、`markTimedOutIfPending`、`runAttempt`，重現測試 `b06d49cca`                    | `f68073cd7` 將 timeout 誤當成功、讀取卡住誤報未派送、遲來的拒絕仍待清理，0 過 3 敗。修後 3/3，保留已知派送時間，查回逾時仍為 unknown，寫回失敗以失敗時刻判清場         | 單調時鐘與受控 Promise                                     |
| #4115 ① 等待 claim 跨截止              | `pendingRecord`、`runAttempt`、`executeFault`、`lostHangup`                                      | `0b62aac84` 把勝方已送的鍵判成未派送，1 過 5 敗。修後 6/6，首次讀前清理、兩種截止、回覆前重播均可再查。85 ms 讀回 20 ms 實呼與原掛斷收據，合計只送一次                 | 兩個帳本共享離線儲存，正式讀回核對掛斷                     |
| #4115 ② 未知回覆後的單筆截止           | `awaitFaultSettlement`、`sweepFaultLedger` 共用 `markTimedOutIfPending`                          | `0b62aac84` 收到 pending、timeout、unknown 後清場仍 pending，0 過 3 敗。修後 3/3，80 ms 單筆截止即為 timeout，保留 receipt_pending 和派送時間，重播唯讀                | 時鐘與截止訊號由測試控制                                   |
| #4115 ③ 取消或逾期的寫回未確認         | `runAttempt`、`finish`、`cancelRecord`、`expireUndispatched`                                     | `0b62aac84` 寫入前報 clean，0 過 8 敗。修後 8/8，25 ms 取消、79 ms 確認可結清。卡住、遲到、拒絕均不提前結清，遲到確認保留原逾時。逾期正例保留，均零派送                | 僅延遲取得回覆及寫入，未驗 PG 交易                         |
| 截止後才讀到空值                       | `runAttempt` 在首次讀取前後核對狀態                                                              | 中途版 `9b045eedd` 把逾時讀取轉成逾期插入，0 過 1 敗。修後 1/1，保留 reconciliation_timeout，重播後仍零寫入、零派送                                                    | 首次查詢回覆由 Promise 控制                                |
| #4115 再審① 遲寫後重讀清場             | `createOfflineFaultStore`、`matchesFaultClaim`、`reconcileFault`、`stopped`                      | `4ea8ad78f` 4 過 4 敗。修後 9/9。同帳本和新帳本都保留 25／70 ms 的決策，79 ms 提交可結清，80／85 ms 提交或逾期才讀且缺時間戳為 timeout。取消、逾期均零派送             | 共用時鐘與隔離 Map，未驗真實提交時間                       |
| #4115 再審② 停止紀錄衝突               | `reconcileFault`、`restore`、`lostHangup`、正式 `assessRecovery`                                 | `4ea8ad78f` 1 過 7 敗。修後 10/10。停止與已知實呼或獨立收據矛盾時為 unknown，保留 20 ms 實呼，修復資料後可重查。異來源與不合理提交時間無法通過，真正失敗或取消可查回   | 合成掛斷觀測，使用正式 API-DB 讀回                         |
| #4115 再審③ 截止後非同步讀回           | 上例的 `executeFault`、`runAttempt`、`awaitFaultSettlement`                                      | `4ea8ad78f` 直接使用已到期訊號，0 過 1 敗。修後 3/3。85 ms 重查限定至 95 ms，原 80 ms 清場期限不動。可查回原收據，卡住有界返回，逾時空讀無補插                         | 有界訊號由呼叫端提供，未測網路延遲                         |
| #4115 再審④ 批次清場漏舊紀錄           | `executeFault`、`markTimedOutIfPending`、`sweepFaultLedger`                                      | `4ea8ad78f` 0 過 1 敗。修後 2/2。即使最新查詢已成功，截止時仍結清同鍵被替換的所有 unknown，保留原因與實呼時間，每鍵只報一次                                            | 同一帳本持有舊紀錄，僅一次實呼                             |
| #4115 三審① 同步 finish 跨截止         | `settleBoundary`、`reconcileFault`、`assessExecutedRecovery`                                     | `5a39c8f25` 12 過 7 敗。修後 19/19。20 ms 實呼及結算，79 ms 採原結果，80／85 ms 確認均保留 unknown 與 lateResult。重查拒收逾期提交，合計只送一次                       | 合成掛斷，正式 API-DB 讀回                                 |
| #4115 三審② 派送 claim 多出提交時間    | `matchesFaultClaim`、`reconcileFault`、`lostHangup`                                              | `5a39c8f25` 0 過 2 敗。修後 2/2。同步及 Promise 重播均拒絕附加時間欄的派送權，保留 unknown、ok=false。移除異常欄後同帳本查回原收據，僅一次實呼                         | 讀回隔離儲存，未測跨主機                                   |
| #4115 三審③ 直接取消與首次讀中取消     | `bindFaultStore`、`cancelFault`、`runAttempt`、`cancelRecord`、`observeStopCleanup`              | `5a39c8f25` 0 過 16 敗。修後 16/16。25 ms 決策、55 ms 提交分開記，79 ms 有證可結清，80／85 ms 截止。時鐘與戳記皆缺須補觀測，零實呼                                     | 控制讀寫時序，未驗 PG 提交                                 |
| 同版獨審、CI、合併與接回               | 原卡 `VOICE-E2E-FAULT-001` 在 `VOICE-E2E-COMPOSE-001` 唯一入口注入同一交易儲存與獨立 API-DB 觀測 | 交接記錄鎖定最終候選。由 Codex 同 SHA 獨審與 GitHub bus 追蹤完整 CI 及 dev 合併                                                                                        | hosted、dev 合併及母卡外部驗收待原流程，母卡與其候選未變更 |

**Codex 三審退修**（[PR #4115](https://github.com/ajoe734/drts-fleet-platform/pull/4115)）。原候選 `5a39c8f25003782c7202ce46d504cea0088fbf00`，generation `e712e2ed09234ffb92ee31913b3ee526`。本輪同步後 `origin/dev` 為 `74534bd705fe938cea150376f76ac97a7d835a32`，與 #4100 head、merge 和基準 `269294244` 的 faults 目錄相同。沿用原分支與七檔授權，本輪改五檔。

先用 `2d70673f5` 的測試跑原候選，12 過 23 敗。① `3c8f7981f` 同步寫回不增加 Promise 等待，含原生 Promise 首次反應窄測 27/27。② `9d1f83a87` 統一核對派送權，含合法停止時間窄測 18/18。③ `a4a970683` 重現無時鐘即報 clean，0 過 1 敗，`ec1237fbe` 修後含原取消路徑 32/32。再用 `2f38edbec` 發現 25 ms 取消後以 24 ms 掃描會誤列 clean，15 過 1 敗，`f6a43fbdc` 修後 16/16。

以最終實作與測試版 `f6a43fbdc6299451cef628e1fc5b18d6a3daa91b` 交叉核對。原實作配本輪 37 例為 **12 過 25 敗**。本輪實作配原候選全部舊測試為 **138 過 1 敗**，唯一差異在 `fault-execution.test.mjs` 的 `cancelling before any dispatch`。原例缺讀回時鐘與提交時間卻要求立即 clean。本輪保留該正例全部斷言，提供 35 ms 讀回時鐘，另驗兩者皆缺時先 pending，79 ms 有觀測可結清，80／85 ms 才觀測則 timeout。以上反例退出 1。

Node.js 22.23.2、Vitest 4.1.4 實跑本輪 **37/37**、前兩輪 **24/24** 與 **17/17**、執行及對帳 **128/128**、C06 與 C07 **6/6**。範圍有重疊，均含於九類故障全套 **176/176**。scenario 與排定 RTP **64/64**、其他 RTP **197/197**、離線 API-DB **332/332**。修後各套退出 0，失敗、取消、略過及 todo 均為 0。只模擬外部邊界、儲存與時鐘。hosted、真實程序重啟、PG、跨主機、通話及交易未執行，由母卡在 COMPOSE 接回。

主儲存庫 `.local/VOICE-E2E-FAULT-001-DEV-4/` 下的 `clock-*.log` 記錄版本、命令及退出碼。反例見 `clock-{repeat-old,observe-old,sweep-old,final-old,previous-tests}.log`，各處窄測見 `clock-{finish,claim,cancel,sweep}.log`，修後見 `clock-final-{review,prior,initial,narrow,callers,faults,adjacent,rtp-rest,api-db}.log`。最終候選與遠端、PR head 對照由 handoff 及 `clock-pr-head.json` 記錄，另見 `clock-{head-faults,quality,push}.log`。以下沿用文末的 `faults`、`probe`、回歸及檔案檢查命令。

```bash
clock_cases='finish confirmation|dispatch claim forbids|direct cancellation|cancellation during the first'
IMPL_REF=5a39c8f25 TEST_REF=f6a43fbdc timeout -k 5s 60s node --import "$probe" --test --test-reporter=spec --test-name-pattern="$clock_cases" "$faults"/fault-{execution,reconciliation}.test.mjs
IMPL_REF=f6a43fbdc TEST_REF=5a39c8f25 timeout -k 5s 160s node --import "$probe" --test --test-reporter=spec "$faults"/*.test.mjs
timeout -k 5s 60s node --test --test-reporter=spec --test-name-pattern="$clock_cases" "$faults"/fault-{execution,reconciliation}.test.mjs
```

**Codex 再審退修**（[PR #4115](https://github.com/ajoe734/drts-fleet-platform/pull/4115)）。原候選 `4ea8ad78fe29fc623b340fba70c55c7191333390`，generation `a88ad35e58844eb6803c8f2a17fb34f1`。同步後 `origin/dev` 為 `3a701de20`，與 #4100、merge-base `269294244` 的 faults 目錄相同。先以 `3bc8cb344` 的測試重現 **5 過 13 敗**，退出 1。四項修正依序為 `7a70683e1`、`9502b0152`、`fb122f8af`、`4c3c7e1f9`。

中途版 `4c3c7e1f9` 在重查時提前更改舊紀錄，上一輪 16 過 1 敗，faults 137 過 1 敗。由 `cd7a82d36` 改為等截止訊號或批次清場。補測 `3f0190231` 發現收據路徑誤收早於決策的提交時間，0 過 1 敗。以上失敗均退出 1。修正與最終測試版本 `7ce687ae35fc295932a56f4673e700112afa148a` 已統一核對寫入時序。

Node.js 22.23.2、Vitest 4.1.4 實跑本輪 **24/24**、上一輪 **17/17**（另用原候選測試檔核對 17/17）、執行與對帳 **91/91**、C06 與 C07 **6/6**。這些範圍互有重疊，均含於九類故障全套 **139/139**。scenario 與排定 RTP **64/64**，其餘 RTP **197/197**，離線 API-DB **332/332**。修後各套退出 0，失敗、取消、略過和 todo 均為 0。未執行 hosted、PG、真實程序重啟、跨主機、通話或交易，原卡在 COMPOSE 接續。

沿用文末 `faults`、`probe` 與回歸、檔案檢查命令。主儲存庫 `.local/VOICE-E2E-FAULT-001-DEV-4/` 下的 `readback-*.log` 記錄版本、命令與退出碼。重現見 `readback-{4ea8ad78f,repeat-old,prior,faults,commit-old}.log`，窄測見 `readback-{time,conflict,query,sweep,prior-repeat,commit,original17}.log`。修後整體結果見 `readback-final-{review,prior,narrow,callers,faults,adjacent,rtp-rest,api-db}.log`。最終候選由 handoff 與 `readback-pr-head.json` 核對，另見 `readback-{head-faults,quality,push}.log`。

```bash
review='cancellation during claim|expiry during claim|contradictory|consistent stops|bounded post-deadline|bulk cleanup'
IMPL_REF=4ea8ad78f TEST_REF=3bc8cb344 timeout -k 5s 60s node --import "$probe" --test --test-reporter=spec --test-name-pattern="$review" "$faults"/fault-{execution,reconciliation}.test.mjs
IMPL_REF=4c3c7e1f9 TEST_REF=4c3c7e1f9 timeout -k 5s 60s node --import "$probe" --test --test-reporter=spec --test-name-pattern='losing claim' "$faults/fault-reconciliation.test.mjs"
IMPL_REF=cd7a82d36 TEST_REF=3f0190231 timeout -k 5s 60s node --import "$probe" --test --test-reporter=spec --test-name-pattern='contradictory commit times' "$faults/fault-execution.test.mjs"
timeout -k 5s 60s node --test --test-reporter=spec --test-name-pattern="$review|stop cleanup" "$faults"/fault-{execution,reconciliation}.test.mjs
```

**Codex 獨審退修**（[PR #4115](https://github.com/ajoe734/drts-fleet-platform/pull/4115)）。原候選 `0b62aac848c9f121d60b4dcb3c228cc8906e19db`，generation `e7653c6e618545cf99a65a04bf78e3a2`。重新 fetch 後 `origin/dev` 仍為 `269294244`，工作樹與遠端分支、PR head 一致。測試 `843df0de6` 在原候選 1 過 16 敗，補測 `c25b54cad` 在中途版 0 過 1 敗，兩次退出 1，取消、略過和 todo 均為 0。上表三項修正分別見 `358fd72f1`、`9a65d8a9b`、`9b045eedd`，另在 `a6740167b` 保留逾時讀取的唯讀行為。

**退修後重跑**使用 Node.js 22.23.2、Vitest 4.1.4，實作與測試版本 `a6740167b4709baf03e0e269289a483a7812b970`。退修三組 **17/17**、執行與對帳 **75/75**、C06 與 C07 呼叫端 **6/6** 均包含在 faults **123/123**（來源 6、排程 42、執行 46、對帳 29）。scenario 與排定的 RTP 故障 **64/64**，其餘 RTP **197/197**，離線 API-DB **332/332**。各套退出 0，失敗、取消、略過與 todo 均為 0。只模擬外部邊界、儲存與時鐘。未執行 hosted、PG、真實程序重啟、跨主機、通話或交易驗收。

退修證據在主儲存庫 `.local/VOICE-E2E-FAULT-001-DEV-4/`。下列命令沿用文末的 `faults` 和 `probe`。前兩條重現分別見 `rework-0b62aac84.log`、`rework-9b045eedd.log`，修後退修組見 `rework-review.log`。其餘沿用文末的回歸及檔案檢查命令，見 `rework-{callers,narrow,faults,adjacent,rtp-rest,api-db,quality}.log`。最終 SHA 與三處比對結果由 handoff 及 `rework-pr-head.json` 記錄。

```bash
cases='losing claim|sweep before the first read|single deadline|cancellation during claim|expiry during claim'
IMPL_REF=0b62aac84 TEST_REF=843df0de6 timeout -k 5s 60s node --import "$probe" --test --test-reporter=spec --test-name-pattern="$cases" "$faults"/fault-{execution,reconciliation}.test.mjs
IMPL_REF=9b045eedd TEST_REF=c25b54cad timeout -k 5s 30s node --import "$probe" --test --test-reporter=spec --test-name-pattern='a late empty read' "$faults/fault-reconciliation.test.mjs"
timeout -k 5s 60s node --test --test-reporter=spec --test-name-pattern="$cases" "$faults"/fault-{execution,reconciliation}.test.mjs
```

**首輪離線紀錄**使用 Node.js 22.23.2、Vitest 4.1.4，實作與測試版本 `3a4882c77885f4e8d440df77dd8be4d28f2b552a`。執行與對帳 **57/57**，包含於 faults **105/105**（來源 6、排程 42、執行 45、對帳 12）。scenario 與排定的 RTP 故障 **64/64**，其餘 RTP **197/197**，離線 API-DB **332/332**。修後各套退出 0，失敗、取消、略過與 todo 均為 0。八檔語法、ESLint、Prettier、差異及提交尾註檢查的最終結果由 handoff 記錄。

以下四個舊版重現命令各預期退出 1。從保有分支歷史的工作樹以 Git 載入當時的模組和測試，不改動工作樹。增量證據位於主儲存庫 `.local/VOICE-E2E-FAULT-001-DEV-4/`，依序是 `repeat-restart.log`、`31daf7d3b-finish.log`、`repeat-faults.log`、`repeat-edge.log`。原分支實跑見 `63d5dc340-faults.log`，修後見 `callers.log`、`f68073cd7-faults.log`、`narrow.log`、`faults.log`、`adjacent.log`、`rtp-rest.log`、`api-db.log` 及 `quality.log`。

```bash
faults=tests/e2e/voice-audio/faults
probe='data:text/javascript,import{registerHooks}from"node:module";import{execFileSync}from"node:child_process";registerHooks({load(u,c,n){const name=u.split("/").pop();if(!/^fault-(execution|reconciliation|authority|policy)(\.test)?\.mjs$/.test(name))return n(u,c);const ref=name.endsWith(".test.mjs")?process.env.TEST_REF:process.env.IMPL_REF;return{format:"module",shortCircuit:true,source:execFileSync("git",["show",ref+":tests/e2e/voice-audio/faults/"+name])}}})'
IMPL_REF=f083727f3 TEST_REF=f083727f3 timeout -k 5s 45s node --import "$probe" --test --test-reporter=spec --test-name-pattern='restart with two fresh ledgers' "$faults/fault-reconciliation.test.mjs"
IMPL_REF=31daf7d3b TEST_REF=35521b7fb timeout -k 5s 45s node --import "$probe" --test --test-reporter=spec "$faults/fault-reconciliation.test.mjs"
IMPL_REF=63d5dc340 TEST_REF=63d5dc340 timeout -k 5s 160s node --import "$probe" --test --test-reporter=spec "$faults"/*.test.mjs
IMPL_REF=f68073cd7 TEST_REF=b06d49cca timeout -k 5s 30s node --import "$probe" --test --test-reporter=spec --test-name-pattern='unrecognized boundary status|bounded reconciliation|a rejected finish' "$faults/fault-reconciliation.test.mjs"

timeout -k 5s 60s node --test --test-reporter=spec --test-name-pattern='C07 a rejected ID|C06 accepted source|C06 restore after a lost result' "$faults"/fault-{authority,policy}.test.mjs
timeout -k 5s 80s node --test --test-reporter=spec "$faults"/fault-{execution,reconciliation}.test.mjs
timeout -k 5s 160s node --test --test-reporter=spec "$faults"/*.test.mjs
timeout -k 5s 90s node --test --test-reporter=spec tests/e2e/voice-audio/{scenario/*.test.mjs,rtp/scheduled-impairments.test.mjs}
timeout -k 5s 90s node --experimental-transform-types --test --test-reporter=spec tests/e2e/voice-audio/rtp/{arrival-validation,interrupt-cutoff,playback-cutoff,track-analysis,track-evidence}.test.mjs
timeout -k 5s 150s env -u VOICE_AUDIO_PG_CONTROL_URL -u DATABASE_URL -u UV_BOOKING_TEST_DATABASE_URL VOICE_AUDIO_HOSTED_PG=0 ./node_modules/.bin/vitest run tests/e2e/voice-audio/api-db/{readback,handoff,dispatch}.test.ts --maxWorkers=1 --no-cache
for file in "$faults"/*.mjs; do timeout -k 5s 10s node --check "$file" || exit 1; done
timeout -k 5s 75s ./node_modules/.bin/eslint "$faults" --max-warnings=0
timeout -k 5s 35s ./node_modules/.bin/prettier --check "$faults"
git diff --check origin/dev...HEAD
timeout -k 5s 15s python3 tools/ci/git/check_commit_trailers.py --base origin/dev --head HEAD
```

### VOICE-E2E-FAULT-001-DEV-5 離線驗證與接回契約

原卡 `VOICE-E2E-FAULT-001` 保留原交付與外部驗收；本卡不代行外部操作，不改原卡或其候選。初始基準為 `75f31766c868da3186b0d9938ecf23f633dd1675`，本輪自 anchor commit `c0ee0ea361388e06644d1af41ff632ff50d9ac92` 接續並以 `git merge --no-edit origin/dev` 同步最新 `origin/dev` `5621687e845d47608f97a56a9273dfe8f25c1b8d`（[PR #4126](https://github.com/ajoe734/drts-fleet-platform/pull/4126)，merge commit `5a5b0d9d53c645266a0cc7cfacf02e81c9f4f645`）。已對讀 [PR #4115](https://github.com/ajoe734/drts-fleet-platform/pull/4115)（`10e80ddf324a24d7123c5c87cffadbb467da302a`）、[PR #4116](https://github.com/ajoe734/drts-fleet-platform/pull/4116)（`b5b66125f50d15933336d0d75172b365500e4e26`）、[track-analysis.mjs](../rtp/track-analysis.mjs)、[track-evidence.mjs](../rtp/track-evidence.mjs) 及 [scheduled-impairments.test.mjs](../rtp/scheduled-impairments.test.mjs)（`VOICE-E2E-RTP-001-DEV-5`，[PR #4087](https://github.com/ajoe734/drts-fleet-platform/pull/4087)，原寫入者 `Gemini2`）。

**`VOICE-E2E-RTP-001-DEV-9` 分析器契約核對**：

- 查核時 `VOICE-E2E-RTP-001-DEV-9`（[PR #4128](https://github.com/ajoe734/drts-fleet-platform/pull/4128)，`da372916ab407ee228ea65091356b7f2d01d6bfb`）尚為 `OPEN`、尚未併入 `origin/dev`。
- [fault-media-evidence.mjs](./fault-media-evidence.mjs) 呼叫 `analyzeBidirectionalCall(capture.packets)` 時未傳入任何非 PT 0 的 `profile` 覆寫，且 `verifyOptionalAnalysis` 逐欄核對 `supplied.profile` 全等於 `PCMU_TRACK_PROFILE`（PT 0 / 8 kHz）、`verifyOptionalTrackEvidence` 核對 `track.payloadType === profile.payloadType`。已在 [fault-media-evidence.test.mjs](./fault-media-evidence.test.mjs) 補測 PT `8`／`128` 封包遭 `unexpected_payload_type` 拒絕、以及 `analysis.profile.payloadType` 竄改遭 `analysis_capture_mismatch` 拒絕，與 `RTP-DEV-9` 的固定 PT 0 契約完全相容。

**正式入口、移除舊路徑與 `scheduled-impairments.test.mjs` 契約同步**：

- 新增純資料模組 [fault-media-evidence.mjs](./fault-media-evidence.mjs)，匯出 `RTP_FAULT_KINDS`、`RTP_DIRECTIONS`、`RTP_SOURCE_BY_DIRECTION`、`isRtpFault`、`isRtpDirection`、`isRtpSourceForDirection`、`verifyBidirectionalRtpCapture` 及 `assessRtpFaultMedia`。
- [fault-policy.mjs](./fault-policy.mjs) 的 `scheduleFaults` 支援選填 `plan.direction`，對 `rtp_frame` 強制要求合法 `direction`（若附 `source` 亦須對應），並將 `direction` 鎖定於不可變 `trigger` 快照。
- `observedFault` 已移除 `rtp_loss`、`rtp_jitter`、`rtp_reorder` 僅憑自報正數通過的舊分支，不保留可繞過驗證的相容路徑；`assessRecovery` 在 `fault` 與 `recovery` 兩階段統一改用 `assessRtpFaultMedia`（`faultVerified` 與 `recoveryVerified` 分離判定，避免恢復缺證誤歸因至 `fault`）。
- 依已核准的 8 檔 `write_scopes`，於同步 `origin/dev` 的 `5a5b0d9d53c645266a0cc7cfacf02e81c9f4f645` 先重現 [scheduled-impairments.test.mjs](../rtp/scheduled-impairments.test.mjs) 舊契約 1 過 5 敗，再讓所有封包與 `rtp_frame` 事件帶正確 `direction`／`source`（`plan.direction` 同步鎖定），並改以 `buildObservedFromBidirectionalCapture` 將同次雙向 `mediaCapture` 交給正式 `assessRecovery`，移除預設自報 `lostPacketCount`、`jitterMs`、`reorderedPacketCount` 與全軌 `receivedFrameCount`。既有獨立 RFC 3550 抖動／遺失／重排／WAV 雜湊計算、雙向對稱、乾淨分軌（含手填正數與缺捕獲）、錯方向（含複製對向計數）、首尾邊界缺包及同種子重跑反例全數保留，修後 6/6 全過。

**COMPOSE 接回介面與尚缺的真實 hosted 證據**：

- 母卡 `VOICE-E2E-FAULT-001` 於 `VOICE-E2E-COMPOSE-001` 唯一入口接回時，須提供：
  1. 含 `direction`（`"caller"` 或 `"callee"`）、`channelIdHash`（64 位小寫十六進位，可於 `plan.channelIdHash` 一併鎖定）、對應 `source`（`"ua_to_pbx_rtp"`／`"pbx_to_ua_rtp"`）及選填 `sequenceNumber`（uint16）的 `rtp_frame` 觸發事件。
  2. 同次通話的 `observed.mediaCapture`：`{ callIdHash, sessionIdHash, generation, channelIdHash, packets, captureStartedMs?, captureEndedMs?, analysis?, trackEvidence?, trackEvidenceProvenance? }`，其中 `packets` 須為雙向 8 kHz PCMU 20 ms 160-byte `Uint8Array`（PT 0）捕獲，每包強制帶與外層一致的 `callIdHash`、`sessionIdHash`、`generation`、`channelIdHash`、`direction`／`source`，並具觸發前、作用中、雙向各自獨立的作用期（`[activeWindowStartMs, max(fault.atMs, measuredImpairmentMs)]`）與恢復期（`(max(fault.atMs, measuredImpairmentMs), recovery.atMs]`）覆蓋及嚴格位於最後一段實測損傷之後的恢復非靜音封包（先以全軌展開序號首次到達去重再分窗）。作用窗口另依展開序號前進度（`seq > maxPreActiveSeq`）與隔離窗口外尾段之 `windowOrigin`（僅取 `arrivalMs <= faultWindowEndMs` 之同軌封包）排除觸發前／派送前遲到舊幀（即使省略 `sequenceNumber` pin 或 `dispatchedAtMs > triggeredAtMs`）；對向作用期與恢復期各自核對該時段的展開序號進度與名義 RTP 時序，本向恢復期亦核對 `preOrigin` 名義時序下界（`> recoveryFloorMs + JITTER_TOLERANCE_MS`，單一觸發前包時並以 `recoveryWindowOrigin` 複核），不得以早於恢復下界的遲到舊音訊代證；`rtp_jitter` 恢復下界則改以嚴格多數之觸發前基準（`verifiedPreBaseline`）辨別回穩與新持續偏移，避免單一觸發前包偏移將持續偏移誤判回穩。若提供 `sequenceNumber` pin，須在展開序號範圍內並經自身或相鄰實包名義時序驗證，且排除 `seq < triggerSeq` 的舊幀避免污染作用期。經正式分析器驗證 RTP timestamp 與展開序號一致後，以已核實的 pin 和 `triggeredAtMs` 固定本向 RTP 媒體鐘原點；作用期、缺包與恢復音訊共用該原點，不再讓相鄰包到達偏移、窗口內中位數或僅一個觸發前包改變有 pin 的窗口歸屬。保留真實 arrival、遲到補包排除、對向捕獲時序與無 pin 驗證。`rtp_jitter` 保留全軌驗證並以作用窗口實測及抗殘差門檻判定，不受窗口外乾淨長尾衰減影響。
  3. 若附 `trackEvidence`，須同步提供 `trackEvidenceProvenance: { runKey, runNamespaceHash, externalMediaIdHash, rtpTraceSha256 }`（`runKey` 不會寫入回傳結果），以完整重算 `observedShape`、雙向獨立 `ssrcHash`、`silencePpm`、控制 trace SHA-256 及 `assistantOutput.pcmSha256`。
  4. 帶相同 `direction`（及選填相符 `channelIdHash`）的 `observed.fault` 與 `observed.recovery`（可選填與實測相符的計數；缺失不放行，不符即拒）。
  5. `assessRecovery` 與 `assessRtpFaultMedia` 支援選填 `options.dispatchedAtMs`（首次實際邊界呼叫時間），作為實測損傷作用窗口的下界（觸發前基準仍嚴格要求 `arrivalMs < trigger.triggeredAtMs`）。`assessExecutedRecovery`（傳入 `record.dispatchedAtMs`）與 `reconcileFault`（傳入已驗證的 `sent`）現均轉傳此下界至 `assessRecovery`，拒絕派送前實測損傷與早於實呼的 `fault.atMs`（保留 `fault_before_dispatch`、前置階段首敗及獨立清場判定）。
- 尚缺的真實 hosted 證據：授權隔離 hosted 環境的真實 SIP/Asterisk/PJSUA2 雙向 RTP 捕獲、真實網路層／媒體層故障注入、真實 PostgreSQL 交易與跨主機持久儲存對帳，以及正式 `buildTrackEvidence` 產生之受控 artifact。本卡僅執行離線合成測試，未啟動任何服務或宣稱已完成真實故障注入。

**驗證矩陣（AI_COLLABORATION_GUIDE.md §0.7）**：

證據目錄：`/home/lupin/workspace/drts-fleet-platform/.local/VOICE-E2E-FAULT-001-DEV-5/`（同步基準 `origin/dev` `5621687e845d47608f97a56a9273dfe8f25c1b8d`，merge `5a5b0d9d53c645266a0cc7cfacf02e81c9f4f645`，Node.js v22.23.2、Vitest 4.1.4）。

| Finding／驗收項                                       | 原始碼依據與修改位置                                                                                                        | 舊版重現 → 修正版結果                                                                                                | 命令、退出碼、執行版本與證據位置                                                                                                                                                  | 未驗項與具體限制                           |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 反例重現：乾淨分軌／錯方向／缺捕獲＋手填正數          | `fault-media-evidence.mjs`、`fault-policy.mjs`（移除 `observedFault` RTP 舊分支）、`fault-media-evidence.test.mjs`          | 基準 `75f31766c` 0 過 3 敗（退出 1，三類反例均被誤放）→ 修正版全部於 `fault`/`RTP_INGRESS`/`invalid_fault` 拒絕      | `baseline-repro.log`（`BASE_SHA=75f31766c` probe，退出 1，0/3 pass, 3 fail, 0 skip）；修後含於 `faults-final.log`                                                                 | 合成 PCMU 封包，非真實網路捕獲             |
| `scheduled-impairments.test.mjs` 舊契約重現與遷移     | `tests/e2e/voice-audio/rtp/scheduled-impairments.test.mjs`（`direction`/`source`、`buildObservedFromBidirectionalCapture`） | 同步後 `5a5b0d9d5` 1 過 5 敗（退出 1，`timeout` 無方向）→ 遷移並補手填／缺捕獲／錯方向複製反例後 6 過 0 敗           | `scheduled-impairments-pre-fix.log`（退出 1，1/6 pass, 5 fail, 0 skip）→ `scheduled-impairments-post-fix.log`（退出 0，6/6 pass, 0 fail, 0 skip）                                 | 合成雙向 PCMU 封包，非 PBX/PJSUA2 捕獲     |
| 三類有效損傷、雙向對稱、回繞、選填分析與 PT 0 契約    | `fault-media-evidence.mjs`、`fault-media-evidence.test.mjs`、`fault-policy.test.mjs`                                        | 涵蓋 `caller`/`callee` 三類損傷、16-bit/32-bit 回繞、正式 `buildTrackEvidence` 與非 PT 0／`profile.payloadType` 拒絕 | `timeout -k 5s 160s node --test --test-reporter=spec tests/e2e/voice-audio/faults/*.test.mjs`（退出 0，192/192 pass, 0 fail, 0 skip），`faults-final.log`                         | PR #4128 尚為 OPEN，未併入 `origin/dev`    |
| 跨通話／session／代次／通道、窗口外、不完整捕獲與恢復 | `verifyBidirectionalRtpCapture`、`assessRtpFaultMedia`、`scheduleFaults`、`assessRecovery`                                  | 涵蓋跨關聯、錯 `source`、複製音訊、共用 SSRC、非法 payload（#4116）、觸發前／恢復後、靜音恢復、方向篡改全數拒絕      | 同上 `faults-final.log`（192/192 pass, 0 fail, 0 skip, 0 cancelled, 0 todo）                                                                                                      | 真實時鐘漂移與跨主機對帳待母卡             |
| 九類故障、執行帳本、重播對帳與相鄰回歸                | `fault-policy.test.mjs`、`fault-execution.test.mjs`、`fault-reconciliation.test.mjs`                                        | RTP Node 全套、RTP Vitest、scenario 與離線 API-DB 全過                                                               | `rtp-all-node.log`（退出 0，231/231 pass）；`rtp-vitest.log`（退出 0，6/6 pass）；`scenario-final.log`（退出 0，58/58 pass）；`api-db-final.log`（退出 0，332/332 pass，PG 排除） | 未跑 hosted PG／服務／真實故障注入         |
| 語法、ESLint、Prettier、覆蓋率、差異與 trailers       | 本卡 8 檔寫入範圍                                                                                                           | 全部 0 警告、0 錯誤；`check_test_coverage.py` 128 檔全過                                                             | `node --check`、`eslint --max-warnings=0`、`prettier --check`、`check_test_coverage.py`、`git diff --check`、`check_commit_trailers.py`（最終 commit 結果見 handoff）             | 同 SHA 獨審、完整 CI 與 dev 合併待後續     |
| 獨審、CI 與 dev 合併                                  | 本卡 8 檔寫入範圍                                                                                                           | 本輪以正式 commit／單次 non-force push／draft PR 交 `Codex2` 獨審                                                    | PR URL、`CANDIDATE_SHA` 與三處 SHA 一致性見 `ai-status.sh show VOICE-E2E-FAULT-001-DEV-5`                                                                                         | 完整 hosted CI、dev 合併與真實 hosted 證據 |

**Codex2 獨審退修（PR #4133，原候選 `0f9c578930df19ba165a0979e8b992ec5ec8bfd8`，基準 `5621687e845d47608f97a56a9273dfe8f25c1b8d`）**：

在原 8 檔範圍內先重現全部 5 對照與 8 反例（`reopen-0f9c57893-repro.log`，5/13 符合預期、8 反例誤得 `ok=true`）並完成 #1–#5 及 `dispatchedAtMs` 下界支援（anchor `c2363d44b71a321a4a024bd36ee540bfbc44ede1`）。寫入範圍核准新增 `fault-execution.mjs` 與 `fault-reconciliation.mjs` 後，再於 `c2363d44b` 重現 Finding #6（`finding6-pre-fix-repro.log`），完成正式執行／對帳入口接線與觸發前基準窗分離、補齊 `rtp_loss`／`rtp_jitter`／`rtp_reorder` 與派送邊界回歸。

| Finding／觸發情境                                                | 原始碼依據與修改位置                                                                                                                                                                                                          | 原 SHA `0f9c57893` / `c2363d44b` 重現 → 修正結果                                                                                                                                                                                            | 命令、退出碼、執行版本與證據位置                                                                              | 未驗項與具體限制                                       |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| #1 `applyLoss(c,1,1)` 20 ms 觸發前缺口誤算作用期 loss            | `fault-media-evidence.mjs`（`resolveTriggerSequence`、全軌 `uniqueEntries` 依 RTP 時序界定缺口）                                                                                                                              | `ok=true`, `activeLost=1` → `unverified_rtp_fault` 拒絕；`applyLoss(c,2,1)` 40 ms、回繞與 `rtp_frame.sequenceNumber` 鎖定均通過                                                                                                             | `reopen-0f9c57893-repro.log` → `rework-in-scope-verify.log`（13/13，exit 0）                                  | 合成封包，非真實網路                                   |
| #2 `count=211` 等距 20 ms 浮點抖動殘差 `8.5e-14 ms`              | `fault-media-evidence.mjs`（`MIN_EFFECTIVE_JITTER_MS = 1e-9`、`firstActiveJitterEntry`）                                                                                                                                      | `ok=true`（含自報 `0`）→ `unverified_rtp_fault` 拒絕；實際 +1 ms 抖動仍通過                                                                                                                                                                 | 同上 `reopen-0f9c57893-repro.log` → `rework-in-scope-verify.log`                                              | 合成時鐘，非真實漂移                                   |
| #3 舊包遲到副本冒充作用期 reorder/jitter 或非靜音恢復            | `fault-media-evidence.mjs`（`extractUniqueTrackEntries` 全軌先驗去重後再分窗）                                                                                                                                                | reorder/jitter 副本與 `0xff` 靜音恢復加副本三例均誤得 `ok=true` → 前兩例 `fault/unverified_rtp_fault`、第三例 `silent_recovery_audio`                                                                                                       | 同上 `reopen-0f9c57893-repro.log` → `rework-in-scope-verify.log`                                              | 離線合成封包                                           |
| #4 損傷前聲音冒充恢復、`d[0]` 缺對向作用及恢復覆蓋               | `fault-media-evidence.mjs`（`recoveryFloorMs`／`measuredImpairmentSeq`、`incomplete_bidirectional_capture`）                                                                                                                  | 140 ms 掉包後全靜音誤靠 80–120 ms 通過、對向僅 `d[0]` 誤過 → 分別以 `silent_recovery_audio`、`incomplete_bidirectional_capture` 拒絕                                                                                                        | 同上 `reopen-0f9c57893-repro.log` → `rework-in-scope-verify.log`                                              | 離線合成封包                                           |
| #5 舊 `trackEvidence`、缺 trace、共用 ssrcHash、跨通道與跨代重放 | `fault-media-evidence.mjs`（`verifyOptionalTrackEvidence` 搭 `trackEvidenceProvenance`、`observedShape`、`verifyBidirectionalRtpCapture` 強制每包 `sessionIdHash`/`generation` 與 `scope.channelIdHash`）、`fault-policy.mjs` | 五子項全誤得 `ok=true` → 五子項全拒（`ssrcSwap`/`delTrace`/`sharedSsrc`/`wrongChan`/`genReplay` 皆 `false`）；`runKey` 不外洩                                                                                                               | 同上 `reopen-0f9c57893-repro.log` → `rework-in-scope-verify.log`                                              | 需 COMPOSE 接回真實受控 `trackEvidenceProvenance`      |
| #6 實呼 85 ms 前的 40 ms 掉包不得證明故障                        | `fault-execution.mjs`（傳入 `record.dispatchedAtMs`）、`fault-reconciliation.mjs`（傳入 `sent`）、`fault-policy.mjs`（保留 `fault_before_dispatch` 與下界驗證）、`fault-media-evidence.mjs`（分離 `< triggeredAtMs` 基準窗）  | `c2363d44b` 兩入口對 40 ms 掉包皆誤得 `ok=true` → 兩入口皆拒（`invalid_fault`／`unknown`），`faultAt=84` 保持 `fault_before_dispatch`／`receipt_mismatch`，100 ms 掉包通過；補 `rtp_jitter`／`rtp_reorder`、錯方向、錯窗口與 80/85 邊界回歸 | `finding6-pre-fix-repro.log` → `finding6-post-fix-verify.log`（exit 0）；涵蓋於 `faults-post-finding6.log`    | 離線合成封包與儲存，非真實 PG／hosted                  |
| 本輪回歸（0 fail, 0 skip）                                       | 本卡 10 檔 `write_scopes`                                                                                                                                                                                                     | `faults` 203/203、`rtp` 231/231、`scenario` 58/58；#1–#5 全數維持無回歸                                                                                                                                                                     | Node v22.23.2；`faults-post-finding6.log`、`rtp-post-finding6.log`、`scenario-post-finding6.log`（均 exit 0） | 尚未完成 hosted CI、dev 合併與真實 hosted 故障注入證據 |

**Codex 獨審退修（PR #4133，原候選 `35fcd0a4acc702c26598938108ea86b116054643`，merge-base `5621687e845d47608f97a56a9273dfe8f25c1b8d`）**：

前輪 Codex2 於 `0f9c578930df19ba165a0979e8b992ec5ec8bfd8` 的 #1–#6 原例在此版維持回歸通過，但 #4 的覆蓋與恢復變體在下列四項及實呼／重啟兩入口仍可重現。先於 `35fcd0a4a` 唯讀重現（`reopen-35fcd0a4a-repro.log`，`MEDIA_PROBE_EXIT=1`、`EXEC_RECON_PROBE_EXIT=1`、`OVERALL_EXIT=1`），於共同驗證入口 `assessRtpFaultMedia`（`fault-policy.mjs:550` → `fault-execution.mjs:593` / `fault-reconciliation.mjs:212`）完成修正並於 `fault-media-evidence.test.mjs`、`fault-execution.test.mjs`、`fault-reconciliation.test.mjs` 補齊回歸。

| Finding／觸發情境                                                             | 原始碼依據與修改位置                                                                                                                                                                                 | 舊版 SHA `35fcd0a4a` 重現 → 修正版結果                                                                                                                                                                                                       | 命令、退出碼、執行版本與證據位置                                                                                                                    | 未驗項與具體限制                                       |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| #1 對向 `[0, 9]` 稀疏捕獲，單一恢復包代證作用期                               | `fault-media-evidence.mjs`（`assessRtpFaultMedia` 分離 `otherActiveFaultEntries` `[activeWindowStartMs, activeFaultPhaseEndMs]` 與 `otherRecoveryEntries` `(activeFaultPhaseEndMs, recovery.atMs]`） | `callee=[0,9]` 與 `both=[0,9]` 均誤得 `ok=true` → 皆於 `fault`/`incomplete_bidirectional_capture`（政策層 `invalid_fault`）拒絕；完整對向、`[d[0],d[2],d[9]]` 通過，僅 `<=60 ms` 仍於 `recovery` 拒絕                                        | Node v22.23.2；`reopen-35fcd0a4a-repro.log`（exit 1）→ `reopen-35fcd0a4a-post-fix.log`（exit 0）；`PR #4133 rework #1`                              | 合成 PCMU 封包，非真實網路捕獲                         |
| #2 無關 `sequenceNumber=500` 與 pin 前舊幀 `1001` 延遲至 70 ms                | `fault-media-evidence.mjs`（先驗 `preEntries`/`otherPreEntries`，再核對展開 `triggerSeq` 範圍、自身或相鄰實包 `pred`/`succ` 名義時序；`activeEntries` 排除 `entry.seq < triggerSeq`）                | 三類 `pin=500` 皆誤得 `ok=true`、`pin=1002` 配 `1001` 延遲於 `rtp_jitter`/`rtp_reorder` 誤得 `ok=true` → 三類全拒（`fault`/`unverified_rtp_fault`）；保留 16-bit 回繞真掉包、觸發幀亂序／遲到補齊、延遲舊幀加 pin 後真損傷正例               | 同上 `reopen-35fcd0a4a-repro.log`（exit 1）→ `reopen-35fcd0a4a-post-fix.log`（exit 0）；`PR #4133 rework #2`                                        | 離線合成封包                                           |
| #3 雙段抖動（`3,[8]`＋`7,[8]`），`>=140 ms` 全靜音誤靠 80–120 ms 恢復         | `fault-media-evidence.mjs`（改取作用窗口最後一段 `lastActiveJitterEntry`，並以 `returnedToBaseline` 區分單脈衝回穩包與持續偏移；`recoveryFloorMs = activeFaultPhaseEndMs`）                          | `silent>=140` 誤得 `ok=true` → `faultVerified=true`、`recovery`/`silent_recovery_audio`（政策層 `missing_recovery_proof`）；全有聲（`receivedFrameCount=2`）通過，`>68 ms` 全靜音與持續偏移靜音尾段均拒絕，保留 `scheduled-impairments` 正例 | 同上 `reopen-35fcd0a4a-repro.log`（exit 1）→ `reopen-35fcd0a4a-post-fix.log`（exit 0）；`PR #4133 rework #3`                                        | 離線合成封包                                           |
| #4 長乾淨尾段（`count=500`）使全軌 RFC jitter 衰減至 `1.4e-14 ms`             | `fault-media-evidence.mjs`（`rtp_jitter` 保留全軌驗證與 `activeWindow.jitterMs > MIN_EFFECTIVE_JITTER_MS`＋`lastActiveJitterEntry !== null`，移除 `fullTrack.analysis.jitterMs` 下界誤拒）           | `count=12` 通過、`count=500` 誤拒（`invalid_fault`）→ 兩者皆通過且 `activeWindow.jitterMs` 同為 `0.70156529545784 ms`（全軌衰減至 `1.4006228305032097e-14`）；乾淨 500 包軌仍拒 `unverified_rtp_fault`                                       | 同上 `reopen-35fcd0a4a-repro.log`（exit 1）→ `reopen-35fcd0a4a-post-fix.log`（exit 0）；`PR #4133 rework #4`                                        | 合成時鐘，非真實漂移                                   |
| 實呼與重啟兩路共同驗證（`buildRestartRtpHarness`、`buildRtpDispatchFixture`） | `fault-execution.test.mjs`、`fault-reconciliation.test.mjs`（兩路皆經 `fault-policy.mjs:550` → `assessRtpFaultMedia`，並擴充選填 `sequenceNumber`）                                                  | `pin=1001`＋`callee=[0,7]` 與 `pin=500`＋完整對向於兩路皆誤得 `ok=true` → 兩路皆拒（`fault`/`invalid_fault`、重啟為 `unknown`），實呼各 1 次；`pin=1001` 完整對向通過，`callee=[0]` 與 `dropIdx=2` 均拒絕                                    | 同上 `reopen-35fcd0a4a-repro.log` → `reopen-35fcd0a4a-post-fix.log`；涵蓋於 `faults-post-reopen2.log`（exit 0）                                     | 離線合成儲存與時鐘，非真實 PG／程序重啟                |
| 本輪全套回歸（0 fail, 0 skip）                                                | 本卡既有 10 檔 `write_scopes`（本輪異動 5 檔）                                                                                                                                                       | `faults` 209/209、`rtp` 231/231、`scenario` 58/58、離線 `api-db` 332/332（3 files，排除 PG）；皆 0 fail、0 cancelled、0 skip、0 todo                                                                                                         | Node v22.23.2、Vitest 4.1.4；`faults-post-reopen2.log`、`rtp-post-reopen2.log`、`scenario-post-reopen2.log`、`api-db-post-reopen2.log`（均 exit 0） | 尚未認列 hosted CI、dev 合併與真實 hosted 故障注入證據 |

**Codex 獨審退修（PR #4133 第二輪，原候選 `5fd28fb6e7ce5f956169c72553aa80e4a02c58c7`，merge-base `5621687e845d47608f97a56a9273dfe8f25c1b8d`）**：

前版 `35fcd0a4acc702c26598938108ea86b116054643` 的原例回歸通過，但 #1–#3 的窗口歸屬與抖動恢復仍有 13 項可重現誤判。先於 `5fd28fb6e` 唯讀重現（`reopen-5fd28fb6e-repro.log`，`PROBE_FAILURES=13`、`PROBE_EXIT=1`），依 §0.7 先修遲到舊幀的作用期歸屬與雙向覆蓋，再修抖動恢復，並於 `fault-media-evidence.test.mjs`、`fault-execution.test.mjs`、`fault-reconciliation.test.mjs` 補齊回歸。

| Finding／觸發情境                                                          | 原始碼依據與修改位置                                                                                                                                                                                                                 | 舊版 SHA `5fd28fb6e` 重現 → 修正版結果                                                                                                                                                                                                                                                                            | 命令、退出碼、執行版本與證據位置                                                                                                                    | 未驗項與具體限制                                                                                           |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| #1 未帶 pin 之 `1001` 20→70 ms 及派送後 `1002` 40→110 ms（實呼與重啟兩路） | `fault-media-evidence.mjs`（新增 `medianNumber`、`maxPreActiveSeq`、`runningMaxArrivalSeq`、`preOrigin`／`trackOrigin` 名義時序過濾，`activeLostPacketCount` 亦略過 `s <= maxPreActiveSeq`，並強化 `recoveryEntries` 下界）          | #1A 省略 pin 延遲 `1001→70` 兩類誤過（實測 jitter `4.3847830966115` ms、reorder `1`）；#1B `rtp_jitter`/`rtp_reorder` 含 `pin=1001` 與無 pin 兩路共 8 例誤過 → 全部於 `fault`/`unverified_rtp_fault`（政策層 `invalid_fault`、重啟 `unknown`）拒絕，保留合法觸發幀亂序／遲到／回繞與 `c[5]=125` 正例（`calls=1`） | Node v22.23.2；`reopen-5fd28fb6e-repro.log`（exit 1）→ `reopen-5fd28fb6e-post-fix.log`（`PROBE_FAILURES=0`, exit 0）；`PR #4133 round-2 #1`         | 離線合成封包，非真實網路捕獲                                                                               |
| #2 對向 `[d[0], d[4]]` 加遲到舊幀 `d[1]@100`、`d[2]@120`（實呼與重啟兩路） | `fault-media-evidence.mjs`（新增 `otherPreActiveEntries`、`otherMaxPreActiveSeq`、`otherPreOrigin`、`otherNominalMs`、`isOtherInClosedWindow`；`otherRecoveryEntries` 嚴格要求 `nominalMs > recoveryFloorMs + JITTER_TOLERANCE_MS`） | `rtp_loss`（`pin=1001`、caller 掉 idx 5）對向 `[0,4]` 拒絕，但加 `late1@100`、`late2@120` 後實呼與重啟兩路皆誤過 → 兩路皆於 `fault`/`invalid_fault`（重啟 `unknown`）拒絕；完整 `d` 與 `[d[0],d[4],d[5],d[6]]` 通過（`calls=1`）                                                                                  | 同上 `reopen-5fd28fb6e-repro.log`（exit 1）→ `reopen-5fd28fb6e-post-fix.log`（exit 0）；`PR #4133 round-2 #2`                                       | 離線合成封包與儲存                                                                                         |
| #3 `stepSilent` 加觸發前 `1001` 偏移 `+8 ms` 倒推抖動恢復下界              | `fault-media-evidence.mjs`（改以作用窗口相鄰時序 `prevWasSteadyInActive`、`departingConsistentPreBaseline` 與三類回穩條件判定 `returnedToBaseline`，移除對單一 `preActiveBaselineEntry` 之相同偏移倒推）                             | `offset=8` 誤收 4 幀而得 `ok=true`（`offset=0,7,9` 拒）→ `offset=0,7,8,9` 全於 `recovery`/`silent_recovery_audio`（政策層 `missing_recovery_proof`）拒絕，四種有聲對照全過（`receivedFrameCount=3`），保留 `scheduled-impairments` 與首包單脈衝正例                                                               | 同上 `reopen-5fd28fb6e-repro.log`（exit 1）→ `reopen-5fd28fb6e-post-fix.log`（exit 0）；`PR #4133 round-2 #3`                                       | 合成時鐘，非真實漂移                                                                                       |
| 本輪全套回歸（0 fail, 0 skip）                                             | 本卡既有 10 檔 `write_scopes`（本輪異動 5 檔）                                                                                                                                                                                       | `faults` 216/216、`rtp` 231/231、`scenario` 58/58、離線 `api-db` 332/332（3 files，排除 PG）；皆 0 fail、0 cancelled、0 skip、0 todo                                                                                                                                                                              | Node v22.23.2、Vitest 4.1.4；`faults-post-reopen3.log`、`rtp-post-reopen3.log`、`scenario-post-reopen3.log`、`api-db-post-reopen3.log`（均 exit 0） | 尚未完成本候選 hosted CI、Codex 獨審、dev 合併與真實 hosted 證據（SIP/Asterisk/PJSUA2、真 PG、跨主機儲存） |

**Codex 獨審退修（PR #4133 第三輪，原候選 `7e250e9cde1bbb5c75051be1b6b6f189d808dc13`，相鄰前版 `5fd28fb6e7ce5f956169c72553aa80e4a02c58c7`，merge-base `5621687e845d47608f97a56a9273dfe8f25c1b8d`）**：

相鄰前版 `5fd28fb6e7ce5f956169c72553aa80e4a02c58c7` 的 13 個原例（含對向遲到補包）在 `7e250e9cd` 已有回歸通過，但 #1 舊幀歸屬與 #3 持續偏移誤判恢復及本向恢復期舊音訊仍可重現。正式呼叫路徑：`fault-execution.mjs:593` `assessExecutedRecovery` 或 `fault-reconciliation.mjs:212` `reconcileFault` → `fault-policy.mjs:550,560,587` `assessRecovery` → `fault-media-evidence.mjs:465` `assessRtpFaultMedia`。先於 `7e250e9cd` 唯讀重現（`reopen-7e250e9cd-repro.log`，`MEDIA_PROBE` 22/32 exit 1、`RECON_PROBE` 32/40 exit 1，共 18 項不符含 Codex 17 例與 `-1` 負向偏移），依 §0.7 先隔離作用窗口基準、再修持續偏移回穩判定與本向恢復期名義時序，於 `fault-media-evidence.test.mjs`、`fault-execution.test.mjs`、`fault-reconciliation.test.mjs` 補齊回歸。

| Finding／觸發情境                                                                                      | 原始碼依據與修改位置                                                                                                                                                                                     | 舊版 SHA `7e250e9cd` 重現 → 修正版結果                                                                                                                                                                                                                                                                | 命令、退出碼、執行版本與證據位置                                                                                                                    | 未驗項與具體限制                                                                                           |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| #1 窗口外尾段時序污染作用期 `trackOrigin`（`count=20` 尾段 `+20/-1`；兩路 `c[4]=110` 尾段 `+0/+4/+5`） | `fault-media-evidence.mjs`（`assessRtpFaultMedia`：以 `entriesThroughFaultWindow` 隔離 `arrivalMs > faultWindowEndMs` 之尾段封包，改算 `windowOrigin`，並以 `preConsistent`／`allowedActiveEntry` 判別） | `c[1] 20→70` 加尾段 `+20` 誤過（`jitter=4.3847830966115` ms、`reorder=1`），`pin=1002` `c[2] 40→70` 加尾段 `-1` 誤拒；兩路 `c[4]=110` 加尾段 `+5` 皆誤過 → 全部依預期於 `fault`/`unverified_rtp_fault`（政策 `invalid_fault`、重啟 `unknown`）拒絕，`c[3]+50`、`tail-1`、`c[5]=125` 全過（`calls=1`） | Node v22.23.2；`reopen-7e250e9cd-repro.log`（exit 1）→ `reopen-7e250e9cd-post-fix.log`（72/72 pass, exit 0）；`PR #4133 round-3 #1`                 | 離線合成封包，非真實網路捕獲                                                                               |
| #2 單一觸發前包偏移使 `pulseThenStepSilent` 誤判回穩（前包偏移 `1/7/8/9/-1`；兩路 `+0/+1`）            | `fault-media-evidence.mjs`（新增 `findMajorityOffset` 計算嚴格多數 `verifiedPreBaseline`，僅在 `!prevWasSteadyInActive` 且回到 `verifiedPreBaseline` 時視為脈衝回穩）                                    | 前包偏移 `1/7/8/9/-1` 之靜音案與兩路 `+1` 靜音案皆誤得 `ok=true` → 全部於 `recovery`/`silent_recovery_audio`（政策 `missing_recovery_proof`、重啟 `unknown`）拒絕，所有有聲對照與首包單脈衝全過（`calls=1`）                                                                                          | 同上 `reopen-7e250e9cd-repro.log` → `reopen-7e250e9cd-post-fix.log`（exit 0）；`PR #4133 round-3 #2`                                                | 合成時鐘，非真實漂移                                                                                       |
| #3 本向 `recoveryEntries` 放行名義早於恢復下界之遲到舊音訊（`rtp_loss` `c[4] 80→110`/`c[5] 100→115`）  | `fault-media-evidence.mjs`（`ownNominalMs` 核對 `> recoveryFloorMs + JITTER_TOLERANCE_MS`，單一觸發前包時並以 `recoveryWindowOrigin` 複核；保留 `arrivalMs <= recovery.atMs` 以相容既有早到重排正例）    | 媒體／政策與兩路 `c[5] 100→115` 靜音案皆誤得 `ok=true` → 全部於 `recovery`/`silent_recovery_audio`（政策 `missing_recovery_proof`、重啟 `unknown`）拒絕，未延遲靜音續拒、有聲對照全過（`calls=1`）                                                                                                    | 同上 `reopen-7e250e9cd-repro.log` → `reopen-7e250e9cd-post-fix.log`（exit 0）；`PR #4133 round-3 #3`                                                | 離線合成封包與儲存                                                                                         |
| 本輪全套回歸（0 fail, 0 skip）                                                                         | 本卡既有 10 檔 `write_scopes`（本輪異動 5 檔：`fault-media-evidence.mjs`、其 `.test.mjs`、`fault-execution.test.mjs`、`fault-reconciliation.test.mjs`、`README.md`）                                     | `faults` 221/221、`rtp` 231/231、`scenario` 58/58、離線 `api-db` 332/332（3 files，排除 PG）；皆 0 fail、0 cancelled、0 skip、0 todo                                                                                                                                                                  | Node v22.23.2、Vitest 4.1.4；`faults-post-reopen4.log`、`rtp-post-reopen4.log`、`scenario-post-reopen4.log`、`api-db-post-reopen4.log`（均 exit 0） | 尚未完成本候選 hosted CI、Codex 獨審、dev 合併與真實 hosted 證據（SIP/Asterisk/PJSUA2、真 PG、跨主機儲存） |

**Codex PR #4133 第四輪退修：原候選 `c2f3b1193da50c7eb09df5dfb9ff95b6704bdc7c`（相鄰前版 `7e250e9cde1bbb5c75051be1b6b6f189d808dc13`）；新候選於 `pi/voice-e2e-fault-001-dev-5`，SHA 以交接狀態為準。** 14:45:22 Codex 唯讀審查於原候選得到兩路 56/74、直接判定 6/9（皆 exit 1，0 skip）；前一輪尾段、回穩與舊音訊原例已通過。本輪依原提交歷史經 `git merge --no-ff gemini/voice-e2e-fault-001-dev-5` 併入本任務指定的隔離 `pi` 分支（原 PR #4133 head 保留 `c2f3b1193`，未 reset/rebase/force push；新候選另以 draft PR 交審）。正式呼叫路徑：`fault-execution.mjs:assessExecutedRecovery` 與 `fault-reconciliation.mjs:reconcileFault` → `fault-policy.mjs:assessRecovery` → `fault-media-evidence.mjs:assessRtpFaultMedia`。本輪故障注入及 receipt/replay 均為離線替身，並未 mock 掉正式判定。

| Finding／觸發條件 | 原始碼及修正邊界 | 原 SHA 反例 → 本輪修正 | 命令／版本／證據 | 未驗／限制 |
| --- | --- | --- | --- | --- |
| #1 loss `sent=85` 掉 c[4]、鄰包 `+0/+4/+5/+6` | `fault-media-evidence.mjs:assessRtpFaultMedia`：正式分析器先驗序號與 RTP timestamp；有 pin 後用 `triggeredAtMs - triggerSeq * packetizationMs` 固定本向媒體鐘。作用包與缺口均依同一時基，而非鄰包推算缺口時序；無 pin 路徑及全軌遲到補包驗證保留 | 舊 `+5/+6` 兩路誤過、`+0/+4` 拒 → 四種舊缺口皆拒，掉 c[5] 四種皆過；ack 與 lost_reply 重播各只呼叫一次 | Node v22.23.2；`fault-reconciliation.test.mjs` round4 37 組 × 2 入口（74 個斷言），見 `pi-round4-faults.log`；舊數據見 Codex 14:45:22 退修 | 合成 RTP／儲存，非真實 PBX |
| #2 jitter/reorder `sent=101` 舊 c[5] 延遲，前幀 `+0/+1/+2` | 同上：pin 序號前的 1005 名義 100 ms，永不能由 arrival 偏移移至派送後；仍用真實 arrival 計算窗口實測 jitter/reorder，保留觸發包延遲正例 | 舊 `+1/+2` 兩類兩路誤過 → 三種偏移皆拒；真實觸發包延遲／回繞／去重回歸通過 | 同上；`fault-media-evidence.test.mjs` round4 直接媒體反例 | 同上 |
| #3 `sent=45` 恢復前舊 c[5] 100→115、前包 `+0/+1/+2/+3`、後續靜音 | 同一已核實的 pin 媒體鐘亦供 `recoveryEntries` 使用，不再由 preOrigin／windowOrigin 推移舊音訊；仍要求 arrival 在恢復窗口且 seq 新於損傷 | 舊 `+2/+3` 兩路誤過 → 四種靜音皆拒（媒體 `silent_recovery_audio`、政策 `missing_recovery_proof`、重播 `unknown`），四種有聲皆過 | 同上；直接媒體回歸與 ack／replay 均涵蓋 | 同上 |
| 反向誤拒：掉／延遲觸發包，相鄰包提前 1 ms | pin 自身缺失時用相鄰包驗證；已確認後以 pin 名義時間判斷，不靠前包偏移 | 舊直接 3/9 符合 → 3 類 × 前包 -1/0/+1 共 9 組，正式媒體＋政策入口皆通過；兩路 sent20 c[2] 39/40/41 共 9 組亦通過 | `pi-round4-faults.log`，Node v22.23.2，0 skip | 合成時鐘；真實漂移待 hosted |
| 全套及接回 | 上述 3 檔 + 此 README；既有九類故障、對向覆蓋與 COMPOSE 五項接口不變 | `faults` 223/223、`rtp` 244/244、`scenario` 58/58（0 fail、0 skip、exit 0；RTP 數含當前 origin/dev 新增 13 例） | `timeout -k 5s 160s node --test --test-reporter=spec tests/e2e/voice-audio/{faults,rtp,scenario}/*.test.mjs` 分別執行；原址 `/home/lupin/workspace/drts-fleet-platform/.local/VOICE-E2E-FAULT-001-DEV-5/pi-round4-{faults,rtp,scenario}.log` | 新 SHA Codex 獨審／完整 CI／dev 合併與 hosted SIP、Asterisk、PJSUA2、PG／跨主機證據未完成；母卡保留外部驗收 |
