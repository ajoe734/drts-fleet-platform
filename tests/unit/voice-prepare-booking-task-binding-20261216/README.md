# VOICE-PREPARE-BOOKING-TASK-BINDING-20261216 · 模型不帶 task_ref 時仍要能建單

## 問題與既有證據

hosted run `49733750833`（候選 `c634bfb8cf`，收據 artifact
`full-booking-49733750833-*`）B01-reject 通話：模型 3 次
`resolve_location(mode=search)`（皆未帶 `task_ref`，各回 1 筆候選）→ 3 次
`mode=select` 成功（`has_location_ref=true`，`operational_status`
達到 `operationally_validated`）→ 3 次 `prepare_booking`（同樣未帶
`task_ref`）全部回 `RESOURCE_NOT_ACCESSIBLE`
「Cannot bind the proposal to an unsubmitted action in this session.」，
零訂單。`#4059`（`VOICE-LOCATION-SELECT-GUIDANCE-20261216`）已證實 select
指引有效，這是下一個卡點。

## 第一輪修正（`863bbd62a`）與 reopen（`e94b84946`）

第一輪讓 `resolve_location(search)` 省略 `task_ref` 時沿用
`findActiveTripTaskRef` 猜的「本通唯一未綁定行程任務」，`prepare_booking`
省略 `task_ref` 時沿用 `findSharedUnboundTaskRef`。Reviewer（Gemini2）
reopen 後，Supervisor 於 2026-12-16T11:35Z 讀過兩輪 diff，指出：

1. **P0-2 未解**：`findActiveTripTaskRef` 在候選任務「兩欄位都已滿」
   （`fields.size === 2`）時也會重用；若第一趟用明確 `task_ref` 已建好
   上下車點但尚未 `prepare`（無 `intent`），第二趟不帶 `task_ref` 的上車
   點 search 會拿到第一趟的任務，`upsertLocationTask` 的
   `ON CONFLICT (voice_session_id, task_ref, field)` 會覆寫第一趟的上車
   點列。
2. `findActiveTripTaskRef`/`findSharedUnboundTaskRef` 都在 call lock
   之外另開交易查詢，查詢到寫入之間有競態。
3. 提議的 worker 修法（`prior || issued` 改成
   `known && known.status !== "collecting"`）會放寬
   `apps/voice-media-worker/src/server/native-provider-recovery.ts`
   復原邏輯的安全不變式，且 API／worker 是兩個分開部署的 Cloud Run
   服務，改了還有部署先後不一致的風險。
4. 拒絕訊息要模型「省略 `task_ref` 重新 search 再 prepare」，在現行
   worker 下正是會被 `recordLocation` 丟掉（silently dropped）的路徑。

本輪（本 README 對應的程式碼狀態）依 Supervisor 的裁決整個方向：

- **還原** `voice-location.service.ts`／`voice-domain-tool-ports.ts` 的
  `findActiveTripTaskRef` 與 `findSharedUnboundTaskRef`：`search` 省略
  `task_ref` 時一律 `randomUUID()` 新開任務（回到本卡存在之前的行為）；
  `handlePrepareBooking` 省略 `task_ref` 時一律
  `deterministicRef(...)` 新開任務。**完全不碰
  `apps/voice-media-worker/**`\*\*。
- 修正改在 `savePreparedProposal` 既有的 call-locked 交易**內**新增
  `unboundSelectedStops` 條件（與既有 `orphanSeededStops` 並列），讓
  `prepare_booking` 可以把兩個「各自仍是全新、未綁定」的 placeholder 任務
  合併進自己這筆新建單，而不需要 search／prepare 端猜測或沿用任何
  `task_ref`。

## 實際觸發的分支（本輪修正位置）

- `apps/api/src/modules/geo/voice-location.service.ts`
  `executeConversationalResolve` 的 `mode === "search"` 分支：`task_ref`
  省略時恆為 `task_${randomUUID().slice(0, 12)}`（不再查詢/沿用任何既有
  任務）。
- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
  `handlePrepareBooking`：`task_ref` 省略時恆為
  `deterministicRef("task", voiceSessionId, "prepare_booking",
newTaskSeed(...))`（同上，不再查詢）。
- `savePreparedProposal`（同檔）在 `prepare_booking` 區段的三處既有檢查
  （緊接 `orphanSeededStops` 之後的早期檢查 Gate 1、迴圈跑完後的最終檢查
  Gate 2、以及確認前更正用的 Gate 3——比對 `prior` 與新 `details` 的
  `locationEvidenceRefs`/`timing` 是否相同）現在都多一個
  `!unboundSelectedStops` 選項（第三輪 reopen 前只有 Gate 1／Gate 2 有，
  詳見下節）：

  ```ts
  const unboundSelectedStopOwner = async (row, excludeTaskRef) => {
    const ownerTask = tasks.find((t) => t.taskRef === row.taskRef);
    if (
      !row.locationRef ||
      !ownerTask ||
      ownerTask.kind !== "booking" ||
      ownerTask.status !== "collecting" ||
      ownerTask.operationRef ||
      ownerTask.activeProposalRef ||
      !restored?.snapshot.content.locationTaskRefs?.includes(
        row.locationTaskRef,
      ) ||
      intents.some((i) => i.taskRef === row.taskRef)
    )
      return false;
    const { rows: liveClaims } = await tx.query(
      `SELECT EXISTS (
         SELECT 1 FROM voice.proposal
         WHERE voice_session_id = $1 AND task_ref <> $2
           AND status NOT IN ('invalidated', 'expired')
           AND location_evidence_refs ? $3
       ) AS claimed`,
      [sid, excludeTaskRef, row.locationRef],
    );
    return !liveClaims[0]?.claimed;
  };
  let unboundSelectedStops =
    tool === "prepare_booking" &&
    owners.length === 2 &&
    owners[0].taskRef !== owners[1].taskRef &&
    owners.every((row) => row.taskRef !== taskRef);
  if (unboundSelectedStops)
    for (const row of owners)
      if (!(await unboundSelectedStopOwner(row, taskRef))) {
        unboundSelectedStops = false;
        break;
      }
  ```

  `unboundSelectedStops` 只在 `tool === "prepare_booking"` 且
  `owners.length === 2`（上下車都已選定）時才嘗試評估，要求：(a) 兩個
  owner 彼此不是同一個任務（防止 VA-R06 AD 的 duplicate-task 回歸，見下
  節）；(b) **沒有任何**一個 owner 已經屬於這次呼叫的 `taskRef`（混合比
  對——一個 owner 已是自己的任務、另一個是借來的陌生任務——必須整組退回
  既有檢查，不可用這條路徑，見下節的 VA-R06 AD "mixed" 分析）；(c) 每個
  owner 都要通過 `unboundSelectedStopOwner`。任一條件失敗整體視為
  `false`，退回原本的 `conflict()`/`taskBindingConflict()`。

## 為什麼這樣設計是安全的（讀 native-provider-recovery.ts 後的結論）

讀 `apps/voice-media-worker/src/server/native-provider-recovery.ts` 的
`recordLocation`（約 468-515 行）與 `merge()`（約 828-879 行）確認：

- 一次省略 `task_ref` 的 `search` 呼叫，在 worker 端會被記成
  `{taskRef, kind:"booking", status:"collecting"}` 這筆 task，並把它的
  `location_task_ref` 加進 `content.locationTaskRefs`，於該回合結束時透
  過 `VoiceSessionService.persistDialogueSnapshot` 寫入。這正是
  `unboundSelectedStopOwner` 要求 owner 任務必須滿足的形狀
  ——所以「全程省略 `task_ref`」的三次 search／select 不需要 worker 端
  任何改動，到 `prepare_booking` 時兩個 placeholder 任務的狀態天生就符合
  合併條件。
- 一個**明確但從未出現過**的 `task_ref`（`args.task_ref` 有值但
  `issued`/`known` 皆為否）則不會被 `recordLocation` 記錄（函式直接
  `return`，不建立 task）。也就是說，模型若明確替上車/下車各自指定不同
  `task_ref`，worker 根本不會把它們寫成快照裡的 `collecting` booking
  task，`unboundSelectedStopOwner` 的 `tasks.find(...)` 必然找不到對應項
  而判定不合格——這與「刻意要求模型自行追蹤/回傳 `task_ref`」的既有語意
  完全一致，不需要額外的「是否為伺服器自動產生」旗標。
- `collecting` 任務留在快照裡不影響既有復原邏輯；`projectPreparation` 在
  新任務名下沒有地點時會原樣重放。worker 的 `rejection()` 不會攔不帶
  `task_ref` 或帶 `collecting` 任務的 `prepare_booking`。

因此本輪修正**完全不觸碰** `apps/voice-media-worker/**`，也不需要任何跨
服務部署順序協調。

## 第三輪 reopen（`d9ccd67b` → 本輪，Gemini2 2026-12-16T16:04Z）

Hosted VOICE-R03 PG gate 跑 `d9ccd67b`（PR #4070）FAILED（run
`49838458255`，job `153566388297`，merge commit `0dae8ea251ef`）：
`r03-prepare-booking-task-binding-20261216.integration.test.ts:1144`
（reopen D3 的 `lets the caller correct a merged booking's pickup before
confirmation...`）預期 `ok`，實得 `RESOURCE_NOT_ACCESSIBLE`。同一輪 reviewer
另在本機 `pnpm exec vitest run
tests/unit/voice-w7-provider-recovery-20261212/recovery.test.ts` 發現 4 個
既有案例（`VA-R06 AD (1,'omitted',...)`／`(2,'omitted',...)`）從 `rejected`
回歸成 `ok`，並指出 D2 reopen 測試的「跨任務 `location_evidence_refs`」
檢查其實從未真正觸發過（靠舊的 `distinctTrip`/`checkDraftBooking` 機制碰
巧也拒絕，見下）。逐項定位與修正：

1. **D3 根因（確認）**：`firstPrepare` 把上車（`task_p1`）＋下車
   （`task_d1`）兩個 placeholder 合併進新建的 `bookingTaskRef`
   （`task_b1`）之後，`voice.location_task` 的列**仍然**留在 `task_p1`／
   `task_d1`（本卡從第一輪起就刻意不改寫 `location_task.task_ref`——
   `native-provider-recovery.ts:486-490` 的 refine/select 復原邏輯要求
   `taskRef` 跟上一輪一致，改了會壞掉）。呼叫端更正上車點
   （`refine`+`select` 拿新 `location_ref`，`location_task.task_ref` 仍是
   `task_p1`）後，帶著 `prepare_booking` 第一次回傳的
   `task_ref=task_b1` 重新 `prepare_booking`：`owners` 仍是
   `[task_p1 的列, task_d1 的列]`，兩者都 `!== task_b1`，所以
   `sameTask === false`；而舊版 `unboundSelectedStops` 的前置條件是
   `!stops?.task_ref`（模型省略 `task_ref`），這次呼叫明確帶
   `task_ref=task_b1`，所以 `unboundSelectedStops` 恆為 `false`。
   `sameTask`/`orphanSeededStops`/`unboundSelectedStops` 三者皆
   `false`，於是 Gate 1（緊接 `orphanSeededStops` 之後的早期檢查）、
   Gate 2（`compared`/`distinctTrip` 迴圈跑完後的最終檢查）都會拒絕；
   即使放過前兩關，Gate 3（`!sameTask` 時凍結 `locationEvidenceRefs`/
   `timing` 跟 `prior`（第一次的提案）必須完全相同）也會因為上車點的
   `location_ref` 已經改變而拒絕。
2. **修正**：
   - `unboundSelectedStops` 的門檻改成「每個 owner 都**不**已經是這次
     `taskRef` 自己（`owners.every((row) => row.taskRef !== taskRef)`）」
     ——不再要求 `!stops?.task_ref`，讓帶著既有 `task_ref` 做確認前更正
     的重送也能走這條路。**刻意**不是「只要有一個 owner 是自己就放行」：
     見下方 VA-R06 AD "mixed" 分析，部分吻合（一個 owner 已是自己、另一
     個是借來的陌生任務）必須整組退回既有檢查，否則會放寬成可以借用任
     何未綁定但不屬於自己的站點。
   - `unboundSelectedStopOwner` 判斷某個 location_ref 是否已被「別的任
     務」的有效提案引用時，改成直接查詢權威的 `voice.proposal`（見下一
     節），並新增 `excludeTaskRef` 參數：查詢時用
     `task_ref <> excludeTaskRef`（呼叫處永遠傳目前這次呼叫的
     `taskRef`）排除「自己這個任務目前的提案」——這正是 D3 需要的：
     `task_b1` 自己先前那筆 `prepared` 的提案（`firstProposalRef`）引用
     了 `task_p1`／`task_d1` 原本的 `location_ref` 完全合法，不能被當成
     「被別人借用」。
   - Gate 3（`!sameTask` 時凍結 stop／timing 的那段）新增
     `!unboundSelectedStops`：一旦上面的檢查已經證明這次呼叫的 owners
     全部是自己任務的、未被別人借走的未綁定 placeholder，這就是對自己這
     筆草稿的合法更正，不是借用別的行程的站點，不應該被凍結。
   - **PG 測試修正**（`recordPreparedBookingTask` 輔助函式，鏡照
     `native-provider-recovery.ts` 約 813-824 行 `reconcile()` 在
     `prepare_booking` 成功後把任務寫成
     `{taskRef, kind, status:"prepared", operationRef, activeProposalRef}`
     的真實形狀）：舊版 D3 測試在 `firstPrepare` 成功後從未把這個狀態寫
     回快照，導致 `task = tasks.find(t => t.taskRef === taskRef)` 在
     `secondPrepare` 時找不到 `task_b1`（`task` 為 `undefined`）。這本身
     就會讓流程誤判成「全新任務的第一次寫入」（`!task?.operationRef` 為
     `true`），在看到 DB 裡已經有 `matches.length > 0` 時直接
     `return conflict()`——跟 `unboundSelectedStops` 的修正是兩個獨立但
     都必要的修正；任一個不做，D3 都會失敗（手段不同：前者是
     Gate1/2/3，後者是更早的「全新任務」短路）。
3. **VA-R06 AD 回歸根因（確認）**：`selectedTrip()` 把上車／下車都綁在
   同一個既有任務 `T1`（`choice = search("dropoff", ..., pickup.task_ref)`
   明確帶 `pickup.task_ref`）；`omitted` 模式只把**這次 prepare_booking
   呼叫自己**的 `task_ref` 設成 `undefined`（讓它另外產生全新任務
   `T3`），但 `pickup_location_ref`/`dropoff_location_ref` 仍然是 `T1` 底
   下**同一個**任務的兩個列。舊版 `unboundSelectedStopOwner` 只檢查快照
   裡 `other.activeProposalRef` 指到的提案，從未檢查「兩個 owner 其實是
   不是同一個任務」，於是把這個「一個已經配好對、尚未 prepare 的既有任
   務」誤判成「兩個獨立的未綁定 placeholder」而放行合併，鑄出重複任務
   `T3`。修正（`owners[0].taskRef !== owners[1].taskRef`）直接擋下：兩個
   owner 本來就同一個任務時，`unboundSelectedStops` 恆為 `false`，必須用
   那個任務自己的 `task_ref` 去 prepare，不能被省略 `task_ref` 的第三次
   呼叫「偷走」重新配對。本機 `recovery.test.ts` 全數 909/909 通過（含全
   部 9 種 `mode` × 2 種 `generation` × 2 種 `direct` 組合，零放寬斷言）。
   - **VA-R06 AD "mixed" 模式交叉檢查（本輪新增的防護，不是既有回歸，
     是本輪草稿曾經差點引入的新洞）**：`mixed` 模式讓
     `dropoff_location_ref` 換成完全不相關的另一個任務 `T2` 的下車點，
     但 `task_ref` 仍明確帶 `T1`（跟上車點同一個任務）。此時
     `owners[0].taskRef(T1) !== owners[1].taskRef(T2)`（彼此不同）會通
     過，若只檢查這一條（本輪草稿的第一版）`unboundSelectedStops` 會誤
     判為可合併，讓 `T1` 的 `prepare_booking` 偷到 `T2` 的下車點——這正
     是「沒有任何一個 owner 已經是 `taskRef` 自己」這條額外門檻要擋的：
     `owners[0].taskRef === taskRef(T1)`，不符合「全部都不是自己」，整
     組退回既有檢查（`sameTask`/`orphanSeededStops`/`compared` 機制），
     跟本卡存在之前完全一致地拒絕。已在 `recovery.test.ts` 的
     `mode === "mixed"` 案例本機驗證（期望 `rejected`，本機通過）。
4. **D2 測試是假陽性（確認並修正）**：舊版 `unboundSelectedStopOwner` 只
   迭代快照裡的 `tasks` 陣列找「別的任務」的 `activeProposalRef`；D2 測
   試裡的 `explicitTask`（明確、從未出現過的 `task_ref`）依照
   `recordLocation` 的 `issued` 語意本來就不會被記進快照（跟「拒絕 D1/
   前面 explicit-task 測試」用的同一個事實），所以舊版迴圈永遠找不到
   `explicitTask`，`unboundSelectedStopOwner` 對兩個新 owner 都回傳
   `true`，`unboundSelectedStops` 被誤判成 `true`。測試仍然斷言
   `rejected`，但那次拒絕其實是巧合：測試把下車點重查到跟
   `explicitTask` 原本下車點**同一個地方**（兩次都用
   `buildFakeGeo()` 預設的 `dropoff-1` 候選，沒呼叫 `requeryDropoff()`），
   讓既有 `distinctTrip`（判斷是否為「已證實不同的行程」）判定「不是不
   同行程」而在 `checkDraftBooking` 內直接 `return conflict()`——跟本卡
   新增的跨任務檢查完全無關。修正兩處：
   - 產品碼：`unboundSelectedStopOwner` 改成直接查 `voice.proposal`
     （見上）——不再依賴快照是否記得 `explicitTask`，查的是這個
     session 裡**當下**任何未失效/未過期的提案是否已經引用這個
     `location_ref`，自然涵蓋 `explicitTask` 這種從未上快照的任務。
   - 測試：下車點重查前呼叫 `requeryDropoff()`，讓它解析到真的不同的地
     方（`dropoff-2`），使舊的 `distinctTrip` 機制獨立判定「是不同行
     程」（不會再搶先拒絕），這樣唯一能讓 `secondPrepare` 被拒絕的就只
     剩本輪新增的跨任務 `voice.proposal` 查詢——隔離出這個測試真正在驗
     證的東西。

## 第四輪 reopen（`04ee0044e`／PR #4070 → 本輪，Gemini2 審查，task 板 Last Update 2026-12-16T16:50:44Z）

Gemini2 審查 `04ee0044ea7e7c6641917bed44758e5f25168fee`（PR #4070）時在本機
`pnpm exec vitest` 全綠、hosted CI fast checks／API unit shards 通過的基礎上，
另外在單純靜態推導中找到兩個第三輪未堵上的缺口。兩者都只動
`voice-domain-tool-ports.ts`，不動 `voice-location.service.ts`；修正後上一節
「第三輪 reopen」描述的三個 Gate（Gate 1／Gate 2／Gate 3）結構不變，只收緊
`unboundSelectedStops` 的前置條件與 `unboundSelectedStopOwner`/
`checkDraftBooking` 內部的借用判斷。

### Finding 1［P0］：顯式但未經證實的 `task_ref` 繞過 Gate 1

第三輪的 `unboundSelectedStops` 門檻只檢查「兩個 owner 彼此不同、且都不是
這次呼叫自己的 `taskRef`」，同時把 `!unboundSelectedStops` 留在 Gate 1
（緊接 `orphanSeededStops` 之後那段）的 OR 分支裡。推導後發現 Gate 1 自己
的另一半條件——`task ? !task.operationRef || !task.activeProposalRef :
!!stops?.task_ref`——其實已經各自獨立涵蓋了兩種合法形狀（整個省略
`task_ref`，或 D3 的「已 prepare、有自己 `activeProposalRef`」這種編輯）：
這兩種合法形狀下，不需要 `unboundSelectedStops` 參與，Gate 1 本來就不會
拒絕。`unboundSelectedStops` 留在 OR 裡反而讓它能單獨繞過 Gate 1，造成三種
情境誤放行（owners 固定是兩個仍在 `collecting`、互不相同的 placeholder
任務，如本卡存在以來就有的 `task_p1`/`task_d1`）：

1. **`invented`**：`stops?.task_ref` 是一個從未被任何呼叫發出過、`tasks`
   快照裡也找不到對應項的字串（`task` 為 `undefined`）。
2. **hijack another collecting task**：`stops?.task_ref` 是快照裡另一個
   同樣仍在 `collecting`、沒有 `operationRef` 的 placeholder 任務。
3. **overwrite an explicit-task prepared draft**：`stops?.task_ref` 是一個
   自己已經 `prepare` 過、擁有自己一組 `voice.location_task` 列（而非
   透過合併借來）的任務；三者的共同點是 `owners` 全部是「別人的」、跟
   這個 `taskRef` 完全無關的 placeholder 對。

修正（`voice-domain-tool-ports.ts`）：

- 把 `!unboundSelectedStops` 從 Gate 1 的 OR 移除——Gate 1 自己的條件已經
  正確處理兩種合法形狀，不需要它。
- `unboundSelectedStops` 的賦值式新增一個前置條件：
  `!stops?.task_ref || (!!task?.operationRef && !!task?.activeProposalRef)`
  ——明確要求「這次呼叫的 `task_ref` 要嘛整個省略，要嘛必須是已經
  `prepare` 過、有自己 `activeProposalRef` 的既有任務」，直接擋下
  `invented`／hijack 兩種（`task` 不存在或存在但 `operationRef`/
  `activeProposalRef` 缺）。
- 即使滿足上面那條，再加一個資料庫內查詢：`stops?.task_ref` 有值時，
  查 `voice.location_task WHERE voice_session_id=$1 AND task_ref=$2`
  是否有任何一列。D3 的合法編輯裡，`taskRef`（例如 `task_b1`）本身從
  第一輪起就刻意不會直接擁有 `location_task` 列（列永遠留在被合併進來
  的 `task_p1`/`task_d1` 上）；查到任何一列就代表這個 `task_ref` 曾經
  自己直接 `resolve_location` 過，擋下「overwrite an explicit-task
  prepared draft」。
- 三種情境被擋下後，實際拒絕分支：`invented`／hijack 在 Gate 1 直接以
  `conflict()` 拒絕；explicit-task-overwrite 因為跟 D3 同形狀，Gate 1
  本身放行，但後面既有的 `tasks` 迴圈／`compared`（Gate 2）比對會發現
  `owners` 跟 `compared` 裡的 taskRef 對不上（`owners` 是借來的 Trip 2
  placeholder，`compared` 只會收到 `explicitTask` 自己），以
  `taskBindingConflict()` 拒絕——跟第三輪 D3/D2 兩節已經驗證過的
  「compared 比對」機制完全相同，沒有新增邏輯分支。

PG 反向測試（`r03-prepare-booking-task-binding-20261216.integration.test.ts`）
新增三個 it block，分別對應 `invented`／hijack／explicit-task-overwrite，
各自斷言 `rejected`、零新 intent、且被借用方（`other`/`explicitTask`）的
既有列/提案完全不變。

### Finding 2［P1，第二輪 reopen 即已提出、本輪才真正修正］：respond_to_confirmation(correct) 後的重複草稿

`checkDraftBooking` 的 `borrowsFromOther`（§「第三輪 reopen」第 2 點）與
`unboundSelectedStopOwner` 的「即時借用」查詢組合起來，在下列時序下仍會
誤放行出重複草稿：

1. 省略 `task_ref` 合併 `task_p1`＋`task_d1` 成 `task_b1`（P1）並
   `prepare_booking` 成功。
2. `present_confirmation` → `respond_to_confirmation(decision:"correct")`：
   `voice-confirmation.service.ts` 的 `respondToProposalConfirmation`
   （約 1189-1216 行）把 `P1` 的 `voice.proposal.status` 改成
   `invalidated`，但**不**改動 `voice.intent.status`（仍是
   `drafting`/`isDraftIntent`為真）——`task_b1` 本身沒有被放棄，只是在
   等一次「更正後」的重新 `prepare_booking`。
3. 呼叫端把上車點 refine 成**真的不同的地方**（不只是換一個
   `location_ref`——同一個地方換 `location_ref` 會被既有
   `distinctTrip`/`distinctStop` 判定成「不是不同行程」而提早擋下，蓋掉
   本輪真正要驗證的分支；`requeryPickup()` 輔助函式比照既有
   `requeryDropoff()` 加入，讓 refine 後拿到真的不同 `placeId`），下車點
   不動。
4. 省略 `task_ref` 重送 `prepare_booking`（而不是帶回上一步拿到的
   `task_b1`）。

舊碼：`unboundSelectedStopOwner` 判斷下車點（仍是 `loc_d1`）是否「被別人
借走」時，SQL 只排除 `status NOT IN ('invalidated','expired')`——`P1` 已經
是 `invalidated`，被整句排除，下車點看起來「沒人借走」，連同上車點（全新
`location_ref`，自然也沒人借走）兩個都通過
`unboundSelectedStopOwner`，`unboundSelectedStops` 判定為 `true`，直接
繞過 Gate 1／Gate 2／Gate 3，放行出第二個草稿 `task_b2`——`task_b1` 原本
那筆仍在等更正的草稿從此孤兒化，乘客端看到兩筆重複叫車。

修正（`unboundSelectedStopOwner` 的即時借用查詢）：改成 JOIN
`voice.intent`，排除條件從單純的 `status NOT IN (...)` 改成「除非這個
proposal 同時符合：屬於一個仍是草稿（`drafting`/`collecting`/`qualified`，
即 `isDraftIntent` 那三個狀態）的 intent，**而且**是它所屬
`(intent_id, operation_ref)` 當前的最新一版（`proposal_version =
MAX(...)`)」否則一律視為「借走」，即使 `status='invalidated'`。這樣
`task_b1` 的 `P1`（仍是草稿 intent 的最新一版，即使已 `invalidated`）會
正確地讓下車點判定為「仍被 `task_b1` 借走」，`unboundSelectedStopOwner`
對下車點回傳 `false`，`unboundSelectedStops` 整體變 `false`，退回原本的
`tasks`／`checkDraftBooking`／`compared` 機制（Gate 2），其中 `compared`
只會收到 `task_b1` 自己（`owners` 是 `task_p1`/`task_d1`，不在
`compared` 裡），以 `taskBindingConflict()` 正確拒絕。

同時把 `checkDraftBooking` 的 `borrowsFromOther`（原本只比對
`row.taskRef === otherTaskRef`）加上
`proposal.locationEvidenceRefs.includes(row.locationRef)`：一個 owner的
`location_ref` 若直接出現在被比對任務（這裡是 `task_b1`）當前提案的
`locationEvidenceRefs` 裡（這次是下車點 `loc_d1`），即使它的
`row.taskRef`（`task_d1`）跟 `otherTaskRef`（`task_b1`）不同，也算
「借用」，避免後面不必要地嘗試用 `otherLocs`（`task_b1` 自己直接擁有的
`voice.location_task` 列——恆為零列，見 Finding 1 的分析）去「補齊」一個
其實已經透過合併取得證據的提案。這一步在本情境下本身不改變
`checkDraftBooking` 的回傳值（`task_b1` 擁有零列，補齊迴圈本就是
no-op，兩種定義下 `checkDraftBooking` 都回傳 `true`），單純是依
Supervisor 裁決沿用、收緊語意一致性，真正擋下這個 repro 的是上面
`unboundSelectedStopOwner` 查詢的修正。

PG 反向測試新增一個 it block：成功 `prepare_booking` → `present_confirmation`
→ `respond_to_confirmation(decision:"correct")` → `requeryPickup()` →
`refine`+`select` 上車點 → 省略 `task_ref` 重送 `prepare_booking`，斷言
`rejected` 且 `voice.intent` 仍只有 `task_b1` 這一筆（不會多出
`task_b2`）。

## 歷史記錄：`r03-qualification.integration.test.ts` 在第二輪的失敗根因

第二輪候選 `e94b84946`（hosted run `49787037130`，job `153385876445`）曾讓
`tests/integration/voice-customer-service/r03-qualification.integration.test.ts`
（不在本卡 `write_scopes`，屬既有共用 PG 套件）第 586 行附近
（`on_demand to scheduled plus an out-of-area pickup rejects and preserves
the original qualification`）失敗。根因：那一輪新增的
`findSharedUnboundTaskRef`（`handlePrepareBooking` 省略 `task_ref` 時沿用
「本通唯一未綁定任務」）把 `prepare_booking_change` 的 intent 綁到了種子
資料（test fixture 直接寫入、非真實呼叫鏈產生）的
`location_task.task_ref` 上，破壞了 `orphanSeededStops`（原本假設種子資
料的任務必然是「孤兒」、不會被其他路徑綁定）這個前提。第三輪
（`d9ccd67b`，本輪的基底）已把 `findActiveTripTaskRef`／
`findSharedUnboundTaskRef` 整個撤回，search／`handlePrepareBooking` 省略
`task_ref` 時一律各自新開任務，不再查詢/沿用任何既有任務，所以這個根因
已不存在；`d9ccd67b` 的 hosted VOICE-R03 PG gate（run `49838458255`，job
`153566388297`）確認 `r03-qualification.integration.test.ts` 16/16 全數
通過。本輪（第三輪 reopen）未修改 `findActiveTripTaskRef`／
`findSharedUnboundTaskRef` 相關邏輯（因為它們已不存在），所以這個結果應
該維持不變；`dev` 上另一張卡 `VOICE-W7-REBOOK-PREFLIGHT-20261212`
（PR #3887，審查中）也修改 `savePreparedProposal`，合併前仍需以最新
`dev` 重新整合（見下方「已知限制」）。

## 拒絕訊息（`taskBindingConflict()`，已更新）

`savePreparedProposal` 的 `taskBindingConflict()` 訊息從上一輪的「省略
`task_ref` 重新 search 再 prepare」（在現行 worker 下會被
`recordLocation` 丟掉，不可行）改為：

> These two locations do not belong to the same unsubmitted booking. Call
> resolve_location to search and select again for the location that needs
> correcting, then retry prepare_booking with its new location_ref. If you
> already have a prepare_booking result, pass that result's task_ref
> instead.

`suggested_next_actions: ["resolve_location"]` 不變。這條路徑（重新
search＋select 拿新 `location_ref`，或是帶已有 `prepare_booking` 回傳的
`task_ref`）在現行 worker 下都是可行路徑，不會被
`recordLocation`/`rejection()` 吞掉。不含乘客輸入、地址、電話、內部 ID
或例外細節。其餘所有 `conflict()` 呼叫點（非任務綁定類拒絕）維持原訊息
不變。

## 重現 / 驗證

`tests/integration/voice-customer-service/r03-prepare-booking-task-binding-20261216.integration.test.ts`
（檔名含 `r03-`，符合 CI 的 VOICE-R03 PostgreSQL gate 條件，以真實資料庫執
行而非 skip）：

- 透過正式 `VoiceDomainToolPorts.executeToolCall` 呼叫
  `resolve_location`/`prepare_booking`，只有外部 geo HTTP 邊界是假的
  （`health`/`search`/`resolve`，與
  `w7-r03-journey-geo.integration.test.ts` 的 `geoHarness` 同一種做法），
  `VoiceLocationService`、`VoiceBookingRepository`、官方 V0147 migration
  schema 全部是真的。
- 新增 `recordCollectingBookingTask` 輔助函式：每次省略 `task_ref` 的
  `search` 呼叫之後，先用正式的 `VoiceSessionRepository.
casUpdateSessionControl`（CAS 鎖定的既有控制面推進方法，production 本就
  用它推進 session_version）把回合推進一格，再用正式
  `VoiceSessionService.getDialogueSnapshotRestoration` 讀回目前快照、把
  worker 真實會寫的 `{taskRef, kind:"booking", status:"collecting"}` 併
  入 `content.tasks`、把 `location_task_ref` 併入
  `content.locationTaskRefs`，最後用正式
  `VoiceSessionService.persistDialogueSnapshot`（加密寫入路徑）寫回。沒有
  手寫任何快照密文、欄位或 session_version 遞增邏輯——全部透過正式方法。
- `searchAndSelect` 輔助函式在每次省略 `task_ref` 的 `search` 之後、
  `select` 之前自動呼叫上面這個輔助函式，讓後續的 `prepare_booking`
  呼叫面對的快照與真實 worker 寫入形狀一致。
- 明確帶 `task_ref` 的 search（`searchAndSelectWithTask`/
  `searchAndSelectExplicit`）刻意**不**呼叫這個輔助函式，因為真實
  `recordLocation` 對一個從未出現過的明確 `task_ref` 根本不會記錄 task
  （見上節）。

### §0.7 驗證表

| Finding／驗收項                                                                                                          | 原始碼依據與修改位置                                                                                                                                                                                                                                                                                                                                                                               | 舊版重現 → 修正版結果                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 命令、退出碼、執行版本與證據位置                                                                                                                                                                           | 未驗項與具體限制                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 主情境：全程不帶 `task_ref` 仍能建單 (`no_task_ref_trip_books_and_merged`)                                               | `voice-location.service.ts` search 分支（還原為恆新開）+ `voice-domain-tool-ports.ts` `unboundSelectedStops`/`unboundSelectedStopOwner`                                                                                                                                                                                                                                                            | 舊碼（reopen 前）：`savePreparedProposal` 最終檢查回 `RESOURCE_NOT_ACCESSIBLE`。新碼：pickup/dropoff/dropoff 重查各自新開任務，`prepare_booking` 回 `ok`，`voice.intent` 只有一筆、`task_ref` 是全新值，與任一 placeholder 任務都不同                                                                                                                                                                                                                                                                                                                                              | PG 測試第一個 it block（`books a single trip when the model omits task_ref everywhere...`）；待 hosted VOICE-R03 PG gate 執行（本機無 PG，`UV_BOOKING_TEST_DATABASE_URL` 未設）                            | 舊碼 fail / 新碼 pass 的實際執行結果待 hosted CI；本機僅能靜態核對分支與行號                                                                                                                           |
| P0-2（VA-G11 多趟行程隔離 / 顯式任務覆寫，reopen 指出的回歸）                                                            | 還原 `findActiveTripTaskRef`：search 不再讀取任何既有任務，`fields.size===2` 誤併第一趟上/下車點的路徑已不存在                                                                                                                                                                                                                                                                                     | 新增 PG it block「does not overwrite an explicit-task_ref trip's resolved stops...(reopen D1)」：第一趟明確 `task_ref` 已有上下車點、未 prepare；第二趟省略 `task_ref` 的新 search 之後，第一趟兩列的 `location_task_ref/field/resolution_version/location_ref` 原封不動                                                                                                                                                                                                                                                                                                           | PG 測試「does not overwrite...(reopen D1)」；單元 `tests/unit/voice-no-pbx-acceptance/scenarios.test.ts -t VA-G11`                                                                                         | 待 hosted CI 執行結果                                                                                                                                                                                  |
| P0-1（native-provider-recovery.ts 相容性，reopen 指出的回歸）                                                            | 本輪完全還原 search/prepare 的沿用邏輯，不再讀取/依賴任何既有任務；見「為什麼這樣設計是安全的」一節                                                                                                                                                                                                                                                                                                | 已不是「漏修」而是「不再需要修」：`recordLocation` 對省略 `task_ref` 的每次 search 仍各自視為全新任務，行為與本卡存在之前一致；merge 後的 `collecting` booking task 恰好是 `unboundSelectedStopOwner` 要求的形狀                                                                                                                                                                                                                                                                                                                                                                   | 靜態核對 `native-provider-recovery.ts:468-515,828-879`（唯讀，本卡未修改此檔，write_scopes 不含它）                                                                                                        | 真實 worker 行為的端到端驗證屬 `VOICE-E2E-LIVE-PROVIDER-001-DEV-4` 範圍                                                                                                                                |
| P1-3（拒絕訊息可執行下一步，且在現行 worker 下真的可行）                                                                 | `voice-domain-tool-ports.ts` `taskBindingConflict()` 訊息更新                                                                                                                                                                                                                                                                                                                                      | 舊（reopen 前）訊息要求「省略 task_ref 重新 search」，在現行 worker 下會被 `recordLocation` 丟掉；新訊息要求「重新 search+select 取得新 location_ref，或帶既有 prepare_booking 的 task_ref」，兩者皆為 worker 可行路徑                                                                                                                                                                                                                                                                                                                                                             | PG 測試「rejects prepare_booking omitting task_ref when pickup and dropoff were explicitly resolved under two different task_refs...」斷言新訊息字面值                                                     | 待 hosted CI 執行結果                                                                                                                                                                                  |
| P1-4a（prepare_booking 不得借用已綁定站點 / 同一對站點重複建單）                                                         | `savePreparedProposal` 既有 `checkDraftBooking`/`compared`/`distinctTrip` 邏輯（本卡未鬆綁，`unboundSelectedStops` 不影響這段迴圈的執行）                                                                                                                                                                                                                                                          | PG it block：重複用同一對已綁定站點二次 `prepare_booking`（省略 `task_ref`）→ 仍拒絕，intent 數維持 1                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | PG 測試「prepare_booking omitting task_ref never re-binds stops a prior intent already owns」                                                                                                              | 待 hosted CI 執行結果                                                                                                                                                                                  |
| P1-4a'（已被另一任務有效提案引用的地點不能被接納，reopen D2，第三輪修正為查真實 `voice.proposal`）                       | `unboundSelectedStopOwner` 改成查詢權威的 `voice.proposal`（`task_ref <> excludeTaskRef AND status NOT IN ('invalidated','expired') AND location_evidence_refs ? $locationRef`），不再只看快照 `tasks` 裡的 `activeProposalRef`                                                                                                                                                                    | 第二輪舊碼：`explicitTask` 從未記進快照，舊版迴圈找不到它，`unboundSelectedStopOwner` 誤判 `true`；測試仍 `rejected`，但是巧合地靠既有 `distinctTrip`（下車點重查到同一個地方）而非本卡新增邏輯。第三輪新碼 + 測試改用 `requeryDropoff()`（下車點換成真的不同地方，讓 `distinctTrip` 獨立判定「是不同行程」）後，唯一仍會拒絕的路徑就是新的跨任務 `voice.proposal` 查詢                                                                                                                                                                                                            | PG 測試「rejects prepare_booking omitting task_ref when one still-unbound stop's location_ref is already evidence in another task's live proposal (reopen D2)」                                            | 這是 defense-in-depth 探針，不是可由真實 `resolve_location` 呼叫鏈自然觸發的狀態；真正會被模型撞到的「借用已綁定站點」情境由上一行 P1-4a 的 `distinctTrip`/`compared` 既有機制保護，與本卡新增邏輯無關 |
| P0（VA-R06 AD duplicate-task 回歸，第三輪 reviewer 本機發現）                                                            | `unboundSelectedStops` 新增 `owners[0].taskRef !== owners[1].taskRef` 與 `owners.every(row => row.taskRef !== taskRef)` 兩個前置門檻                                                                                                                                                                                                                                                               | 第二輪舊碼：`recovery.test.ts` 的 `VA-R06 AD (1/2,'omitted',direct=true/false)` 4 案例從 `rejected`（0 intent）回歸成 `ok`（兩個已配對的既有 stop 被誤判成「兩個獨立的未綁定 placeholder」而合併進第三個新任務）。第三輪新碼：同一任務的兩個 owner 不再滿足 `unboundSelectedStops`，4 案例皆回到 `rejected`                                                                                                                                                                                                                                                                        | 本機 `pnpm exec vitest run tests/unit/voice-w7-provider-recovery-20261212/recovery.test.ts` exit 0，909/909 通過（這個檔案不在本卡 `write_scopes`，未修改，只跑來驗證production fix）                      | 無（純單元測試，本機可完整執行，非 PG）                                                                                                                                                                |
| P1-4b（跨 session location_ref 拒絕）                                                                                    | `findLocationByLocationRef`/`selectedStopOwners` 既有 session 範圍查詢（本卡未變更）                                                                                                                                                                                                                                                                                                               | PG it block：session B 用 session A 的 `location_ref` 省略 `task_ref` 呼叫 `prepare_booking` → 拒絕，兩邊 intent 皆 0                                                                                                                                                                                                                                                                                                                                                                                                                                                              | PG 測試「rejects a location_ref from a different voice session」                                                                                                                                           | 待 hosted CI 執行結果                                                                                                                                                                                  |
| P1-4c（同通兩趟顯式 `task_ref` 隔離、零覆寫 / VA-G11 同欄位）                                                            | search 已還原為恆新開，不存在欄位資格判斷                                                                                                                                                                                                                                                                                                                                                          | PG it block：兩次都省略 `task_ref`、都搜 `field=pickup` → 兩個不同 task_ref，且第一筆 `location_task` 列的 `resolution_version` 仍是 1（未被覆寫）                                                                                                                                                                                                                                                                                                                                                                                                                                 | PG 測試「mints two separate tasks ... VA-G11 outward/return ... without overwriting the first」                                                                                                            | 待 hosted CI 執行結果                                                                                                                                                                                  |
| D3（確認前更正：refine/select 換新 location_ref 後帶既有 task_ref 再 prepare，只有一筆有效草稿，舊提案退役）             | `unboundSelectedStops` 放寬到 `owners.every(row => row.taskRef !== taskRef)`（不再要求省略 `task_ref`）+ `unboundSelectedStopOwner` 的 `excludeTaskRef` 排除自己任務的現有提案 + Gate 3（`!sameTask` 凍結段）新增 `!unboundSelectedStops` + 測試新增 `recordPreparedBookingTask`（鏡照 worker `reconcile()` 把成功的 `prepare_booking` 寫成 `{status:"prepared",operationRef,activeProposalRef}`） | 第二輪舊碼（`d9ccd67b`，hosted run `49838458255`/job `153566388297` FAILED）：`unboundSelectedStops` 門檻要求省略 `task_ref`，這裡明確帶著第一次回傳的 `task_ref` 重送，恆為 `false`；加上測試從未把 `firstPrepare` 的 `prepared` 狀態寫回快照，`task` 查不到，Gate1/Gate2 的「全新任務」短路直接因 `matches.length>0` 回 `conflict()`；Gate3 即使繞過前兩關也會因為上車點的 `locationEvidenceRefs` 已改變而凍結。第三輪新碼：三個獨立修正點都補上後 → `ok`，新舊 `proposal_ref` 不同，`voice.proposal` 只有第一筆是 `invalidated`、第二筆是 `prepared`，`voice.intent` 仍只有一筆 | PG 測試「lets the caller correct a merged booking's pickup before confirmation, retiring the old draft (reopen D3)」                                                                                       | 待 hosted CI 執行結果                                                                                                                                                                                  |
| P1-4d（version/expiry/scope/lease/inputEpoch/sessionVersion/service-area/confirmation 檢查不因本卡放寬）                 | 這些檢查全部位於 `savePreparedProposal`/`executeConversationalResolve` 既有程式碼，本卡未觸碰                                                                                                                                                                                                                                                                                                      | PG it block（CAS/版本）：省略 `task_ref` 的 search 之後，用錯誤的 `expected_resolution_version` 仍被拒絕                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | PG 測試「still enforces select's resolution-version CAS」；其餘子項由既有 `r03-geo-ports`、`w7-r03-journey-geo`、`dbqa-v0147` 等既有 PG 套件涵蓋，本卡未修改相關程式碼路徑                                 | scope/lease/inputEpoch/sessionVersion/confirmation 未在本檔新增逐項 PG 反向測試，依既有套件覆蓋範圍                                                                                                    |
| P1-4e（search 不自動選定）                                                                                               | `executeConversationalResolve` search 分支回傳（本卡未變更此行為）                                                                                                                                                                                                                                                                                                                                 | `searchAndSelect` 輔助函式斷言 `expect(data.location_ref).toBeUndefined()`，套用到所有既有／新增情境                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | PG 測試全部 it block                                                                                                                                                                                       | 待 hosted CI 執行結果                                                                                                                                                                                  |
| P2（prettier／eslint）                                                                                                   | `tests/unit/voice-prepare-booking-task-binding-20261216/README.md`、PG 測試檔、兩個原始碼檔                                                                                                                                                                                                                                                                                                        | 修正前 `prettier --check` 對 README/PG 測試檔皆非 0；修正後四檔皆通過；`eslint` 全部乾淨                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 本機已執行（見下「受影響既有測試」）                                                                                                                                                                       | 無                                                                                                                                                                                                     |
| Finding 1［P0，第四輪 reopen］（invented／hijack／explicit-task-overwrite 三種繞過 Gate 1）                              | `voice-domain-tool-ports.ts`：移除 Gate 1 OR 裡的 `!unboundSelectedStops`；`unboundSelectedStops` 新增前置條件 `!stops?.task_ref \|\| (!!task?.operationRef && !!task?.activeProposalRef)`；`stops?.task_ref` 有值時另查 `voice.location_task` 是否已有該 `task_ref` 自己的列                                                                                                                      | 舊碼（`04ee0044e`）：三種情境都因 `unboundSelectedStops` 單獨成立而繞過 Gate 1（或 Gate 1 放行後被 Gate 2 擋下視為已存在的保護，但 `unboundSelectedStops` 本身的誤判仍是缺陷）；新碼：`invented`／hijack 在 Gate 1 直接 `conflict()`；explicit-task-overwrite 因與 D3 同形狀通過 Gate 1，但 `owners`/`compared` 不對應，被既有 Gate 2 的 `taskBindingConflict()` 擋下，`explicitTask` 原本的 proposal/intent 完全不變                                                                                                                                                              | PG 測試三個新 it block（`invented`／`hijack`／`explicit-task-overwrite`，見「第四輪 reopen」小節）                                                                                                         | 待 hosted CI 執行結果；本機僅能靜態核對分支與行號（無 PG）                                                                                                                                             |
| Finding 2［P1，第二輪即已提出、第四輪才真正修正］（respond_to_confirmation(correct) 後省略 task_ref 重送誤產生重複草稿） | `voice-domain-tool-ports.ts`：`unboundSelectedStopOwner` 的即時借用查詢 JOIN `voice.intent`，改成「除非屬於仍是草稿的 intent 且是其最新一版 proposal」否則一律視為借走（即使 `status='invalidated'`）；`checkDraftBooking` 的 `borrowsFromOther` 另外比對 `proposal.locationEvidenceRefs.includes(row.locationRef)`                                                                                | 舊碼：`respond_to_confirmation(correct)` 後 `P1` 變 `invalidated`，舊查詢的 `status NOT IN ('invalidated','expired')` 把它整句排除，下車點誤判「沒人借走」，`unboundSelectedStops` 整體成立，繞過 Gate 1/2/3，省略 `task_ref` 重送 `prepare_booking` 回 `ok` 並多出 `task_b2`；新碼：下車點正確判定「仍被 `task_b1` 這個草稿借走」，`unboundSelectedStops` 變 `false`，退回既有 `compared` 機制，以 `taskBindingConflict()` 拒絕，`voice.intent` 仍只有 `task_b1` 一筆                                                                                                             | PG 測試新 it block（「rejects prepare_booking omitting task_ref when a refined stop's unchanged sibling is still evidence in another task's own, still-draft ... latest proposal (reopen P1 Finding 2)」） | 待 hosted CI 執行結果；本機僅能靜態核對分支與行號（無 PG）                                                                                                                                             |

### D2 測試的性質（為什麼不是一般正向/反向測試）

Supervisor 要求的「已被另一任務有效提案引用的地點不能被接納」反向測試，
逐步推導後發現：`selectedStopOwners`（既有程式碼）對每個
`location_ref` 都要求 session 內「剛好一列」`voice.location_task` 符合
（`FOR SHARE` 查詢，`rows.length !== 1` 直接判定無法判斷），而
`resolve_location(select)` 每次都另外產生一個隨機 `location_ref`
（`locref_${randomUUID()}`，與候選內容無關）。兩者疊加之後，「兩個不同
任務的『目前』列合法地共享同一個 `location_ref`」在任何由真實
`search`/`select` 呼叫鏈產生的資料狀態下都不可達——真正會撞到的情境
（模型拿同一組 `location_ref` 重試、或撞到同一筆 evidence 的『同一趟』
重放）都已經由 P1-4a 那段既有的 `distinctTrip`/`checkDraftBooking`
機制（本卡完全沒有修改）攔住，與本卡新增的 `unboundSelectedStopOwner`
跨任務檢查無關。

因此 PG 測試裡這一個 it block 明確以「假設性碰撞」為前提：先用正式呼叫
鏈建立一筆已 prepare 的任務與 proposal，再用一行直接 `UPDATE
voice.proposal SET location_evidence_refs = ...` 把它的既有
`location_evidence_refs` 改成「巧合包含」一個全新、真正省略 `task_ref`
產生的 placeholder 的 `location_ref`（這一步只調整歷史 proposal 的
evidence 指標這個前置條件，不觸碰也不模擬 `savePreparedProposal`
本身），驗證新增的跨任務檢查確實會把它判定為「已被借用」而拒絕。這段
新增程式碼目前是 defense-in-depth（配合 Supervisor 指示「沿用
checkDraftBooking／borrowsFromOther」保留），不是修這個 bug 的必要條件。

## 取捨

- 沒有新增欄位、資料表或鬆綁任何既有比對式；`unboundSelectedStops`
  只增加一個可以讓最終檢查通過的額外途徑，所有既有的
  `sameTask`/`owners`/`FOR SHARE` 鎖、session/scope/lease/inputEpoch/
  confirmationState 檢查、以及 `checkDraftBooking`/`distinctTrip` 迴圈
  全部原樣保留、無條件執行。
- 沒有修改 `VOICE_BASELINE_SYSTEM_INSTRUCTIONS`；`packages/contracts` 的
  `task_ref` 省略仍允許（schema 本就 `.optional()`，本輪未改動）。
- `prepare_booking_change`/`prepare_booking_cancellation` 等其他工具省
  略 `task_ref` 時的既有推導方式不變：`unboundSelectedStops` 只在
  `tool === "prepare_booking"` 時才可能成立，其餘工具仍只能靠
  `sameTask`/`orphanSeededStops` 通過，不受影響。
- **完全不改** `apps/voice-media-worker/**`：上一輪請求加入
  `write_scopes` 的 `native-provider-recovery.ts` 修改需求，本輪隨著
  search 端還原為恆新開任務而消失，已撤回；跨服務部署先後風險不再存在。

## 已知限制 / 尚未驗證

- 本機沒有 PostgreSQL（VM 限制 + 環境未設 `UV_BOOKING_TEST_DATABASE_URL`），
  新 PG 測試本輪只做到 `tsc`、`eslint`、`prettier` 乾淨；舊碼回歸、新碼通
  過、CI job log 檔名確認皆待 hosted CI 執行。
- 全 repo `pnpm typecheck:root` 預設記憶體下會 OOM；加大
  `NODE_OPTIONS=--max-old-space-size=6144` 後可完整跑完，剩餘錯誤全部落
  在 `apps/passenger-app-web`、`apps/tenant-console-web` 與其對應測試
  （`@drts/tenant-auth` 模組解析問題等），與本卡修改的 voice/geo 檔案無
  關，不在本卡範圍（本輪確認：輸出裡沒有任何一行提到
  `voice-domain-tool-ports`、`voice-location.service` 或本卡的 PG 測試
  檔）。`apps/api` 的 scoped `tsc --noEmit`（先建置 `@drts/contracts`、
  `@drts/control-plane-auth`）乾淨通過。
- 真實通話驗證（Gemini/OpenAI provider 真的不帶 `task_ref` 也能建單）由
  `VOICE-E2E-LIVE-PROVIDER-001-DEV-4` 執行，本卡不宣稱真實通話已成功。
- `VOICE-W7-REBOOK-PREFLIGHT-20261212`（PR #3887）也修改
  `savePreparedProposal`/`voice-agent-tools.ts`；本卡合併前需以最新 `dev`
  重新整合、保留其語意（未在本輪動作，待實際合併時機再處理）。

## 受影響既有測試（第四輪本機已重跑，皆全綠，無刪除/放寬任何既有斷言）

- `tests/unit/voice-prepare-booking-task-binding-20261216/**`、
  `tests/unit/voice-agent-tool-schema-parity-20261215/**`、
  `tests/unit/voice-location-select-guidance-20261216/**`（含
  `prepare-booking-location-ref-guard.test.ts`）、
  `tests/unit/voice-w7-provider-wire-20261212/dispatcher.test.ts`、
  `tests/unit/audit-voice-application-regression-20261018/voice-domain-tool-ports.test.ts`、
  `tests/unit/voice-customer-service/**`、
  `tests/unit/voice-w7-sip-replay-prep/**`、
  `tests/unit/voice-no-pbx-acceptance/**`、
  `tests/unit/voice-w7-journey-geo/**`、
  `tests/unit/voice-w7-provider-recovery-20261212/recovery.test.ts`
  （**不在**本卡 `write_scopes`、本輪未修改，但這是第三輪 reviewer 發現
  回歸的檔案，特地本機重跑驗證 production fix 仍成立，含全部 `VA-R06 AD`
  的 9 種 `mode` × 2 種 `generation` × 2 種 `direct` 組合）— 合計 36 套件
  1401/1401 通過（`pnpm exec vitest run <上述路徑>`，exit 0，2026-12-16
  第四輪重跑）。
- `tests/integration/voice-customer-service/r03-prepare-booking-task-binding-20261216.integration.test.ts`
  本機單獨重跑：本機無 PG，14 個 it block（含本輪新增的 4 個）全部
  `skip`（0 failed），import/編譯本身乾淨
  （`pnpm exec vitest run tests/integration/voice-customer-service/r03-prepare-booking-task-binding-20261216.integration.test.ts`，
  exit 0）。
- `tests/integration/voice-customer-service/{r03-geo-ports,w7-r03-journey-geo,w7-r03-handoff-recovery}.integration.test.ts`
  — 本機無 PG，皆 `skip`（0 failed），import/編譯本身乾淨（本卡未修改這
  三個檔案，僅在 `write_scopes` 內列出以備日後協調整併）。
- `pnpm exec eslint`（本卡修改的兩個檔案：`voice-domain-tool-ports.ts`、
  PG 測試檔）exit 0；`pnpm exec prettier --check`（同兩檔 + 本 README）
  exit 0；全 repo
  `NODE_OPTIONS=--max-old-space-size=6144 pnpm exec tsc --noEmit -p
tsconfig.json` exit 0，輸出僅有 `tenant-console-web`/`passenger-app-web`/
  `bank-console-web`（`@drts/tenant-auth`、`@drts/passenger-client` 等模組
  解析問題）既有、與本卡無關的錯誤，無任何一行提到
  `voice-domain-tool-ports`、`voice-location.service` 或本卡的 PG 測試
  檔。

## 第五輪（PR #4070 reviewer hosted CI 核驗 → 本輪修正測試斷言，Claude2）

Reviewer（Gemini2）對第四輪候選 `869156152e0fabcf670eeeaf77519d7f56ac8af4`
（HEAD==PR #4070 head）做 code review 與本機驗證（`eslint`/`prettier`/
`tsc --noEmit` 乾淨、`pnpm exec vitest` 35 套件 1399/1399 通過，含
`recovery.test.ts` 909/909 VA-R06 AD），確認第四輪 Finding 1（Gate 1 /
explicit-task_ref zero-location_task guard）與 Finding 2
（live-claims + `borrowsFromOther`）的 production fix 本身正確。另外觸發
hosted run `49860064668` / job `153643378000`（merge commit
`14d0b91756d435ac8c6099aa4e398f74b7f0a51d`）實際以 PostgreSQL 執行全部
16 個 `r03-*` 整合測試檔；本卡自己的
`r03-prepare-booking-task-binding-20261216.integration.test.ts` 14 個 it
block 中 13 個通過，其餘 15 個 `r03-*` PG 套件（含
`r03-qualification`、D1/D2/D3、Finding 1a/1c/2）全部通過，合計 268/269。

**唯一失敗（1/269，`job 153643378000`）**：測試斷言本身的 off-by-one，不是
production code 缺陷——

- 位置：本檔（PG 測試）第四輪新增的 hijack 測試「rejects prepare_booking
  when an explicit task_ref names another still-collecting placeholder
  task, hijacking a different pair of unbound stops (reopen P0 Finding
  1b)」，舊行號 L1327-1337。
- 根因：`other = await searchAndSelect(ports, voiceSessionId, "pickup")`
  內部先 `search`（`voice.location_task` 新建列，
  `resolution_version = 1`）再 `select`（CAS 推進，`resolution_version`
  變成 `2`），所以 `searchAndSelect` 回傳時 `other` 這個
  `location_task` 列的 `resolution_version` 已經是 `2`；舊斷言誤寫成
  `resolution_version: 1`，與 `select` 的既有 CAS 推進行為（本卡未改動
  這段）不符，不是 Gate 1/2/3 或 `unboundSelectedStops` 的任何路徑造成。
- 證據：同一次 hosted CI run 裡，緊鄰在它之前的 `prepareResult.outcome
toBe("rejected")` 與 `intentRows toHaveLength(0)` 兩個斷言（驗證
  hijack 確實被拒絕、零 intent）皆已通過；只有最後核對
  `voice.location_task` 列未被動過的斷言因期望值寫錯而失敗。
- 修正：把 `const inventedTaskRef = ...` 之後、`prepareResult = await
ports.executeToolCall(...)` 之前新增一次
  `beforeRows`（查詢同一個 `location_task_ref` 的
  `field`/`resolution_version`/`location_ref`），`prepare_booking` 之後
  原本的 `otherRows` 斷言改成 `expect(otherRows).toEqual(beforeRows)`——
  與本檔既有的 P0-2（VA-G11）測試在 L918-936 用的 `beforeRows`/`afterRows`
  快照比對是同一種既有模式，不新增業務邏輯假設、不依賴寫死的版本號。
  `voice-domain-tool-ports.ts` 本輪未改動。

| Finding／驗收項                                                   | 原始碼依據與修改位置                                                                                  | 舊版重現 → 修正版結果                                                                                                                                                                                         | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                       | 未驗項與具體限制                                                                                |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 第四輪 reviewer 核驗：Finding 1/Finding 2 production fix 是否正確 | `voice-domain-tool-ports.ts`（本輪未改動，唯讀核對）                                                  | hosted run `49860064668` / job `153643378000`：16 個 `r03-*` PG 套件 268/269 pass，唯一失敗項與 production code 無關（見下一行）                                                                              | hosted CI run `49860064668` / job `153643378000`（merge `14d0b91756d435ac8c6099aa4e398f74b7f0a51d`）；reviewer 本機 `eslint`/`prettier`/`tsc --noEmit` 乾淨、`vitest` 35 套件 1399/1399（含 `recovery.test.ts` 909/909）               | 無，reviewer 已核驗                                                                             |
| 測試斷言 off-by-one（Finding 1b hijack 測試，L1331-1337）         | 本檔（PG 測試）；`other` 的 `location_task.resolution_version` 在 `select` 後已是 `2`，舊斷言誤寫 `1` | 舊：斷言期望 `resolution_version: 1`，實際 `select` 後是 `2`，job `153643378000` 中此斷言失敗（其餘兩個斷言皆通過）；新：改為 `prepare_booking` 前後各查一次同一筆 `location_task` 列並比對相等，不寫死版本號 | 本機 `pnpm exec prettier --check`、`pnpm exec eslint` 僅對本檔 exit 0；`NODE_OPTIONS=--max-old-space-size=8192 pnpm run typecheck:root` exit 0；PG 執行結果待下一次 hosted CI（本機無 `UV_BOOKING_TEST_DATABASE_URL`，見上方既有限制） | 新斷言本身的 PG 執行結果待 hosted CI 重跑；本機僅能核對編譯與型別正確，無法本機跑通 PG it block |
