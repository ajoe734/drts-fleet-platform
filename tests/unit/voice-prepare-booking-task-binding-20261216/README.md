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
- `savePreparedProposal`（同檔）在 `prepare_booking` 區段的兩處既有檢查
  （緊接 `orphanSeededStops` 之後的早期檢查，以及迴圈跑完後的最終檢查）
  現在都多一個 `!unboundSelectedStops` 選項：

  ```ts
  const unboundSelectedStopOwner = async (row) => {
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
    for (const other of tasks) {
      if (other.taskRef === row.taskRef || !other.activeProposalRef) continue;
      const proposal = await repo.findProposalByRef(
        other.activeProposalRef,
        tx,
      );
      if (
        proposal &&
        !["invalidated", "expired"].includes(proposal.status) &&
        proposal.locationEvidenceRefs.includes(row.locationRef)
      )
        return false;
    }
    return true;
  };
  ```

  `unboundSelectedStops` 只在 `tool === "prepare_booking" &&
!stops?.task_ref`（模型省略 `task_ref`）且 `owners.length > 0` 時才嘗試
  評估；owners（上車/下車各自現在的 `voice.location_task` 擁有者）**每一
  個**都要同時通過上面全部條件，任一失敗整體視為 `false`，退回原本的
  `conflict()`/`taskBindingConflict()`。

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

| Finding／驗收項                                                                                              | 原始碼依據與修改位置                                                                                                                                                            | 舊版重現 → 修正版結果                                                                                                                                                                                                                                                                                                                                                                                                                    | 命令、退出碼、執行版本與證據位置                                                                                                                                                | 未驗項與具體限制                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 主情境：全程不帶 `task_ref` 仍能建單 (`no_task_ref_trip_books_and_merged`)                                   | `voice-location.service.ts` search 分支（還原為恆新開）+ `voice-domain-tool-ports.ts` `unboundSelectedStops`/`unboundSelectedStopOwner`                                         | 舊碼（reopen 前）：`savePreparedProposal` 最終檢查回 `RESOURCE_NOT_ACCESSIBLE`。新碼：pickup/dropoff/dropoff 重查各自新開任務，`prepare_booking` 回 `ok`，`voice.intent` 只有一筆、`task_ref` 是全新值，與任一 placeholder 任務都不同                                                                                                                                                                                                    | PG 測試第一個 it block（`books a single trip when the model omits task_ref everywhere...`）；待 hosted VOICE-R03 PG gate 執行（本機無 PG，`UV_BOOKING_TEST_DATABASE_URL` 未設） | 舊碼 fail / 新碼 pass 的實際執行結果待 hosted CI；本機僅能靜態核對分支與行號                                                                                                                           |
| P0-2（VA-G11 多趟行程隔離 / 顯式任務覆寫，reopen 指出的回歸）                                                | 還原 `findActiveTripTaskRef`：search 不再讀取任何既有任務，`fields.size===2` 誤併第一趟上/下車點的路徑已不存在                                                                  | 新增 PG it block「does not overwrite an explicit-task_ref trip's resolved stops...(reopen D1)」：第一趟明確 `task_ref` 已有上下車點、未 prepare；第二趟省略 `task_ref` 的新 search 之後，第一趟兩列的 `location_task_ref/field/resolution_version/location_ref` 原封不動                                                                                                                                                                 | PG 測試「does not overwrite...(reopen D1)」；單元 `tests/unit/voice-no-pbx-acceptance/scenarios.test.ts -t VA-G11`                                                              | 待 hosted CI 執行結果                                                                                                                                                                                  |
| P0-1（native-provider-recovery.ts 相容性，reopen 指出的回歸）                                                | 本輪完全還原 search/prepare 的沿用邏輯，不再讀取/依賴任何既有任務；見「為什麼這樣設計是安全的」一節                                                                             | 已不是「漏修」而是「不再需要修」：`recordLocation` 對省略 `task_ref` 的每次 search 仍各自視為全新任務，行為與本卡存在之前一致；merge 後的 `collecting` booking task 恰好是 `unboundSelectedStopOwner` 要求的形狀                                                                                                                                                                                                                         | 靜態核對 `native-provider-recovery.ts:468-515,828-879`（唯讀，本卡未修改此檔，write_scopes 不含它）                                                                             | 真實 worker 行為的端到端驗證屬 `VOICE-E2E-LIVE-PROVIDER-001-DEV-4` 範圍                                                                                                                                |
| P1-3（拒絕訊息可執行下一步，且在現行 worker 下真的可行）                                                     | `voice-domain-tool-ports.ts` `taskBindingConflict()` 訊息更新                                                                                                                   | 舊（reopen 前）訊息要求「省略 task_ref 重新 search」，在現行 worker 下會被 `recordLocation` 丟掉；新訊息要求「重新 search+select 取得新 location_ref，或帶既有 prepare_booking 的 task_ref」，兩者皆為 worker 可行路徑                                                                                                                                                                                                                   | PG 測試「rejects prepare_booking omitting task_ref when pickup and dropoff were explicitly resolved under two different task_refs...」斷言新訊息字面值                          | 待 hosted CI 執行結果                                                                                                                                                                                  |
| P1-4a（prepare_booking 不得借用已綁定站點 / 同一對站點重複建單）                                             | `savePreparedProposal` 既有 `checkDraftBooking`/`compared`/`distinctTrip` 邏輯（本卡未鬆綁，`unboundSelectedStops` 不影響這段迴圈的執行）                                       | PG it block：重複用同一對已綁定站點二次 `prepare_booking`（省略 `task_ref`）→ 仍拒絕，intent 數維持 1                                                                                                                                                                                                                                                                                                                                    | PG 測試「prepare_booking omitting task_ref never re-binds stops a prior intent already owns」                                                                                   | 待 hosted CI 執行結果                                                                                                                                                                                  |
| P1-4a'（已被另一任務有效提案引用的地點不能被接納，reopen D2）                                                | `unboundSelectedStopOwner` 新增的跨任務 `activeProposalRef`/`locationEvidenceRefs` 檢查                                                                                         | 見下方「D2 測試的性質」說明：`selectedStopOwners` 的既有唯一性檢查與 `select` 永遠產生隨機 `location_ref` 這兩個既有不變式，使得「同一 session 內兩個不同任務的目前列合法地共享同一個 `location_ref`」在真實流程中不可達；PG it block 改為直接對真實 `voice.proposal` 列的 `location_evidence_refs` 做精確、有文件說明的前置設定（不碰 `savePreparedProposal` 本身），驗證新增的跨任務檢查在「假設發生 location_ref 巧合碰撞」時仍會拒絕 | PG 測試「rejects prepare_booking omitting task_ref when one still-unbound stop's location_ref is already evidence in another task's live proposal (reopen D2)」                 | 這是 defense-in-depth 探針，不是可由真實 `resolve_location` 呼叫鏈自然觸發的狀態；真正會被模型撞到的「借用已綁定站點」情境由上一行 P1-4a 的 `distinctTrip`/`compared` 既有機制保護，與本卡新增邏輯無關 |
| P1-4b（跨 session location_ref 拒絕）                                                                        | `findLocationByLocationRef`/`selectedStopOwners` 既有 session 範圍查詢（本卡未變更）                                                                                            | PG it block：session B 用 session A 的 `location_ref` 省略 `task_ref` 呼叫 `prepare_booking` → 拒絕，兩邊 intent 皆 0                                                                                                                                                                                                                                                                                                                    | PG 測試「rejects a location_ref from a different voice session」                                                                                                                | 待 hosted CI 執行結果                                                                                                                                                                                  |
| P1-4c（同通兩趟顯式 `task_ref` 隔離、零覆寫 / VA-G11 同欄位）                                                | search 已還原為恆新開，不存在欄位資格判斷                                                                                                                                       | PG it block：兩次都省略 `task_ref`、都搜 `field=pickup` → 兩個不同 task_ref，且第一筆 `location_task` 列的 `resolution_version` 仍是 1（未被覆寫）                                                                                                                                                                                                                                                                                       | PG 測試「mints two separate tasks ... VA-G11 outward/return ... without overwriting the first」                                                                                 | 待 hosted CI 執行結果                                                                                                                                                                                  |
| D3（確認前更正：refine/select 換新 location_ref 後帶既有 task_ref 再 prepare，只有一筆有效草稿，舊提案退役） | `savePreparedProposal` 既有 `sameTask`/`prior.proposalRef !== proposalRef` 時 `invalidated` 舊提案的邏輯（本卡未變更，`unboundSelectedStops` 不涉入這條 `sameTask` 為真的路徑） | PG it block：merge 出的 booking 先 prepare 成功一次；對 pickup 的 `location_task` 做 `refine`+`select` 拿新 `location_ref`；帶第一次回傳的 `task_ref` 再 `prepare_booking` 一次 → `ok`，新舊 `proposal_ref` 不同，`voice.proposal` 只有第一筆是 `invalidated`、第二筆是 `prepared`，`voice.intent` 仍只有一筆                                                                                                                            | PG 測試「lets the caller correct a merged booking's pickup before confirmation, retiring the old draft (reopen D3)」                                                            | 待 hosted CI 執行結果                                                                                                                                                                                  |
| P1-4d（version/expiry/scope/lease/inputEpoch/sessionVersion/service-area/confirmation 檢查不因本卡放寬）     | 這些檢查全部位於 `savePreparedProposal`/`executeConversationalResolve` 既有程式碼，本卡未觸碰                                                                                   | PG it block（CAS/版本）：省略 `task_ref` 的 search 之後，用錯誤的 `expected_resolution_version` 仍被拒絕                                                                                                                                                                                                                                                                                                                                 | PG 測試「still enforces select's resolution-version CAS」；其餘子項由既有 `r03-geo-ports`、`w7-r03-journey-geo`、`dbqa-v0147` 等既有 PG 套件涵蓋，本卡未修改相關程式碼路徑      | scope/lease/inputEpoch/sessionVersion/confirmation 未在本檔新增逐項 PG 反向測試，依既有套件覆蓋範圍                                                                                                    |
| P1-4e（search 不自動選定）                                                                                   | `executeConversationalResolve` search 分支回傳（本卡未變更此行為）                                                                                                              | `searchAndSelect` 輔助函式斷言 `expect(data.location_ref).toBeUndefined()`，套用到所有既有／新增情境                                                                                                                                                                                                                                                                                                                                     | PG 測試全部 it block                                                                                                                                                            | 待 hosted CI 執行結果                                                                                                                                                                                  |
| P2（prettier／eslint）                                                                                       | `tests/unit/voice-prepare-booking-task-binding-20261216/README.md`、PG 測試檔、兩個原始碼檔                                                                                     | 修正前 `prettier --check` 對 README/PG 測試檔皆非 0；修正後四檔皆通過；`eslint` 全部乾淨                                                                                                                                                                                                                                                                                                                                                 | 本機已執行（見下「受影響既有測試」）                                                                                                                                            | 無                                                                                                                                                                                                     |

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

## 受影響既有測試（本機已跑，皆全綠，無刪除/放寬任何既有斷言）

- `tests/unit/voice-prepare-booking-task-binding-20261216/**`、
  `tests/unit/voice-agent-tool-schema-parity-20261215/**`、
  `tests/unit/voice-location-select-guidance-20261216/**`（含
  `prepare-booking-location-ref-guard.test.ts`）、
  `tests/unit/voice-w7-provider-wire-20261212/dispatcher.test.ts`、
  `tests/unit/audit-voice-application-regression-20261018/voice-domain-tool-ports.test.ts`、
  `tests/unit/voice-customer-service/{contract,book,gemini,openai}.test.ts`、
  `tests/unit/voice-w7-sip-replay-prep/**`、
  `tests/unit/voice-no-pbx-acceptance/**` — 14 套件 254/254 通過
  （`pnpm exec vitest run <上述路徑>`，exit 0）。
- `tests/unit/voice-customer-service/**`、
  `tests/unit/voice-w7-journey-geo/**` — 25 套件 273/273 通過（額外全量
  回歸，`pnpm exec vitest run <上述路徑>`，exit 0）。
- `tests/integration/voice-customer-service/{r03-geo-ports,w7-r03-journey-geo,w7-r03-handoff-recovery}.integration.test.ts`
  — 本機無 PG，皆 `skip`（0 failed），import/編譯本身乾淨（本卡未修改這
  三個檔案，僅在 `write_scopes` 內列出以備日後協調整併）。
- `pnpm exec eslint`（本卡修改的三個原始碼/測試檔）exit 0；
  `pnpm exec prettier --check`（含本 README）exit 0；`apps/api` 範圍
  `tsc --noEmit` exit 0；全 repo `NODE_OPTIONS=--max-old-space-size=6144
pnpm exec tsc --noEmit -p tsconfig.json` exit 0，輸出中無任何本卡觸碰
  檔案的錯誤。
