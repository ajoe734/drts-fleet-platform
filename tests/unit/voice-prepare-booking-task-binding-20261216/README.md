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

## 實際觸發的分支（先重現後確認，見下方「重現」）

- `apps/api/src/modules/geo/voice-location.service.ts`
  `executeConversationalResolve` 的 `mode === "search"` 分支（修正前第 426
  行）：`task_ref` 省略時，每次都用 `randomUUID()` 另開一個新任務。同一趟
  行程的上車點 search、下車點 search、下車點重查 search 因此各自落在三個
  不同的 `task_ref`。
- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
  `handlePrepareBooking`（修正前第 3064 行起）：`task_ref` 省略時再用
  `deterministicRef("task", voiceSessionId, "prepare_booking",
  newTaskSeed(...))` 推出*第四個*、與前三者都不同的 `task_ref`。
- `savePreparedProposal`（同檔）在 `prepare_booking` 區段最後、約第 2358
  行的檢查：

  ```ts
  if (
    !sameTask &&
    !orphanSeededStops &&
    !owners.some((row) => compared.has(row.taskRef))
  )
    return conflict();
  ```

  `owners` 是上車/下車兩個 `voice.location_task` 列各自的 `task_ref`
  （兩者互不相同，且都不等於 `handlePrepareBooking` 剛推出的第四個
  `task_ref`），所以 `sameTask` 恆為 `false`。`orphanSeededStops` 只在
  `directGen1NoSnapshot`（本通從未寫入過對話快照）時才成立；真實通話在
  `prepare_booking` 當下一定已有快照（`needsSnapshot && restored` 為真），
  所以 `orphanSeededStops` 也是 `false`。這是全新一趟行程的第一次
  `prepare_booking`，`compared` 在迴圈跑完後仍是空集合，三個條件全真 →
  `conflict()`。另一個分支假說（`needsSnapshot && !restored`，快照存在但
  `content.tasks` 為空或欄位不符）不是本案觸發路徑；見下方「重現」。

## 修正（只補「省略時怎麼決定 task_ref」，不放寬任何檢查）

- `voice-location.service.ts`：`mode=search` 省略 `task_ref` 時，改呼叫新
  的 `store.findActiveTripTaskRef(voiceSessionId)`，找本通「還沒有任何
  `voice.intent` 綁定」的既有 `location_task.task_ref` 並沿用；找不到才退
  回原本的 `randomUUID()` 新開任務。上車 search 永遠是第一筆，必然沿用失
  敗退回新開；後續的下車 search、下車重查 search 因此落在同一個任務。
- `voice-domain-tool-ports.ts`：
  - 在 `handleResolveLocation` 組出的 `store` 介接層新增
    `findActiveTripTaskRef` 實作：對 `voice.location_task` 做
    `NOT EXISTS`（`voice.intent` 同 `task_ref`）查詢，取
    `updated_at` 最新的一筆。
  - `handlePrepareBooking` 省略 `task_ref` 時，先呼叫新的
    `findSharedUnboundTaskRef(voiceSessionId, pickup_location_ref,
    dropoff_location_ref)`：直接查兩個站點各自的
    `voice.location_task.task_ref`，只有「兩者相同且都還沒有任何
    `voice.intent`」才採用那個共用值；否則維持原本的
    `deterministicRef(...)` 新值（走回舊的 `conflict()` 路徑，不新增任何
    放寬）。這個查詢只是「猜」要用哪個 `task_ref`，猜錯的唯一後果是
    `savePreparedProposal` 既有的 `sameTask`/`owners` 檢查仍然用原本的鎖
    （`FOR SHARE`）重新驗證一次，不會跳過任何安全檢查。
- 取捨：沒有新增欄位、資料表或鬆綁任何既有比對式；兩個新方法都是唯讀查
  詢，決策結果仍然要通過 `savePreparedProposal` 既有的全部一致性檢查
  （`sameTask`、`owners`、`FOR SHARE` 鎖、session/scope/lease/inputEpoch/
  confirmationState 等）才會真的寫入。沒有修改
  `VOICE_BASELINE_SYSTEM_INSTRUCTIONS`；僅在 `packages/contracts` 的
  `task_ref` 省略仍允許（schema 本就 `.optional()`，未改動）。
  `prepare_booking`/`prepare_booking_change`/`prepare_booking_cancellation`
  等其他工具省略 `task_ref` 時的既有推導方式不變：本卡驗收只要求
  `prepare_booking` 這個建單入口，`prepare_booking_change` 等已經要求
  `booking_ref` 消歧，不受影響。

## 重現

`tests/integration/voice-customer-service/r03-prepare-booking-task-binding-20261216.integration.test.ts`
（檔名含 `r03-`，符合 CI 的 VOICE-R03 PostgreSQL gate 條件，以真實資料庫執
行而非 skip）：

- 透過正式 `VoiceDomainToolPorts.executeToolCall` 呼叫
  `resolve_location`/`prepare_booking`，只有外部 geo HTTP 邊界是假的
  （`health`/`search`/`resolve`，與
  `w7-r03-journey-geo.integration.test.ts` 的 `geoHarness` 同一種做法），
  `VoiceLocationService`、`VoiceBookingRepository`、官方 V0147 migration
  schema 全部是真的。
- 透過 `VoiceSessionService.persistDialogueSnapshot`（正式加密寫入路徑）
  建立一筆內容非空的對話快照（`content.tasks` 放一個與本次建單無關的
  `kind:"inquiry"` 填充任務，確保 `content.tasks.length > 0`，否則
  `readSessionTasks` 會在更早的 `!tasks?.length` 分支短路，走不到本案真正
  觸發的 `!sameTask && !orphanSeededStops && ...` 分支）。沒有手寫任何快
  照密文或欄位。
- 主測試情境：上車點 search/select、下車點 search/select、下車點重查
  search/select、`prepare_booking`，全程不帶 `task_ref` → 修正前必定在
  `savePreparedProposal` 第 2358 行附近的檢查回
  `RESOURCE_NOT_ACCESSIBLE`，修正後應回 `ok` 且兩個站點的
  `voice.location_task.task_ref` 與下單後 `voice.intent.task_ref` 三者一
  致。

## 反向測試（安全邊界不變）

同一檔案另外兩個情境：

1. 第一趟行程成功建單（`task_ref` 已綁定 `voice.intent`）後，同一通再對
   上車點做一次「仍不帶 `task_ref`」的 search，必須拿到一個全新、不同的
   `task_ref`，不可誤用已綁定的任務（保護 VA-G11 式去回程兩趟行程互相隔
   離的既有語意）。
2. 上車點、下車點分別以模型「明確給定、彼此不同」的 `task_ref`
   resolve/select 後，`prepare_booking` 省略 `task_ref`：兩站 `task_ref`
   不同，`findSharedUnboundTaskRef` 回傳 `undefined`，維持舊行為同樣的
   `RESOURCE_NOT_ACCESSIBLE` 拒絕、零 `voice.intent` 寫入、訊息維持固定字
   串（不帶乘客輸入、地址、電話或內部 ID）。

## 已知限制 / 尚未驗證

- 本機沒有 PostgreSQL（VM 限制 + 環境未設
  `UV_BOOKING_TEST_DATABASE_URL`），新 PG 測試本輪只做到 `tsc`
  （scoped project include）、`eslint`、`prettier` 乾淨；舊碼回歸、新碼
  通過、CI job log 檔名確認皆待 hosted CI 執行。
- 真實通話驗證（Gemini/OpenAI provider 真的不帶 `task_ref` 也能建單）由
  `VOICE-E2E-LIVE-PROVIDER-001-DEV-4` 執行，本卡不宣稱真實通話已成功。
- `VOICE-W7-REBOOK-PREFLIGHT-20261212`（PR #3887）也修改
  `savePreparedProposal`/`voice-agent-tools.ts`；本卡合併前需以最新 `dev`
  重新整合、保留其語意（未在本輪動作，待實際合併時機再處理）。

## 受影響既有測試（本機已跑，193＋1595 個全綠，無刪除/放寬任何既有斷言）

- `tests/unit/voice-agent-tool-schema-parity-20261215/**`
- `tests/unit/voice-location-select-guidance-20261216/**`
  （含 `prepare-booking-location-ref-guard.test.ts`）
- `tests/unit/voice-w7-provider-wire-20261212/dispatcher.test.ts`
- `tests/unit/audit-voice-application-regression-20261018/voice-domain-tool-ports.test.ts`
- `tests/unit/voice-customer-service/{contract,book,gemini,openai}.test.ts`
- `tests/unit/voice-w7-sip-replay-prep/seams.ts`
- `tests/unit/voice-customer-service/**`、
  `tests/unit/voice-w7-provider-recovery-20261212/**`、
  `tests/unit/audit-voice-application-wiring-20261003/**`（額外全量回歸）
