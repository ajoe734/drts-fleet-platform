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

## 實際觸發的分支

- `apps/api/src/modules/geo/voice-location.service.ts`
  `executeConversationalResolve` 的 `mode === "search"` 分支（修正前）：
  `task_ref` 省略時，每次都用 `randomUUID()` 另開一個新任務。同一趟行程的
  上車點 search、下車點 search、下車點重查 search 因此各自落在三個不同的
  `task_ref`。
- `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`
  `handlePrepareBooking`（修正前）：`task_ref` 省略時再用
  `deterministicRef("task", voiceSessionId, "prepare_booking",
newTaskSeed(...))` 推出*第四個*、與前三者都不同的 `task_ref`。
- `savePreparedProposal`（同檔）在 `prepare_booking` 區段最後的檢查：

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
  `prepare_booking` 當下一定已有快照，所以 `orphanSeededStops` 也是
  `false`。這是全新一趟行程的第一次 `prepare_booking`，`compared` 在迴圈
  跑完後仍是空集合，三個條件全真 → `conflict()`。

## 修正（只補「省略時怎麼決定 task_ref」，不放寬任何檢查）

### 1. `resolve_location(search)` 省略 `task_ref` 時的欄位感知沿用

`voice-location.service.ts` 的 `mode=search` 分支改呼叫新的
`store.findActiveTripTaskRef(voiceSessionId, field)`；找不到合格候選才退
回原本的 `randomUUID()` 新開任務。`findActiveTripTaskRef`（新增於
`voice-domain-tool-ports.ts`）：

- 只看「還沒有任何 `voice.intent` 綁定」的 `location_task` 列（`NOT EXISTS`
  查詢），且只看「最新一列尚未過期」（`expires_at > now()`）的任務 —— 避免
  復活一個已經被放棄超過 2 分鐘的舊任務。
- 以任務目前已有的欄位集合判斷是否合格：**只有兩種情況**算合格 ——
  (a) 該任務目前只有「對側欄位」（例如正在找 dropoff，任務目前只有
  pickup），代表這是同一趟行程還缺一個站點；(b) 該任務兩個欄位都已經有
  （pickup+dropoff 都在），代表這是對同一趟行程其中一腳的重查。**任務目前
  只有「同一欄位」絕不合格**——這正是 VA-G11 去回程兩趟行程都先搜 pickup、
  都不帶 `task_ref` 時，第二次搜尋必須拿到全新任務、不可誤併第一趟 pickup
  的保護：第一趟任務此時只有 `pickup` 欄位，而第二次搜的欄位也是
  `pickup`（同欄位，不是對側），不合格，正常退回新開。
- 若合格候選不只一個（跨 session 不會發生，但同一 session 若曾經有多趟都
  卡在「只有對側欄位」的未綁定行程，理論上可能同時有多個合格候選），一律
  視為無法判斷，退回新開而不是亂猜。

這讓「上車 search、下車 search、下車重查 search」三次都落在同一個任務上
（因為 (a)(b) 兩種情況依序成立），同時讓 VA-G11 式的「兩趟行程都先搜同一
欄位」維持隔離。

### 2. `prepare_booking` 省略 `task_ref` 時的既有唯讀猜測（未變更設計，僅沿用）

`handlePrepareBooking` 省略 `task_ref` 時呼叫 `findSharedUnboundTaskRef`：
直接查兩個站點各自的 `voice.location_task.task_ref`，只有「兩者相同且都
還沒有任何 `voice.intent`」才採用那個共用值；否則維持原本的
`deterministicRef(...)` 新值（走回舊的 `conflict()` 路徑，不新增任何放
寬）。這個查詢只是「猜」要用哪個 `task_ref`，猜錯的唯一後果是
`savePreparedProposal` 既有的 `sameTask`/`owners` 檢查仍然用原本的鎖
（`FOR SHARE`）重新驗證一次，不會跳過任何安全檢查。因為搜尋階段的欄位感
知沿用（上一節）只會在**省略 `task_ref`** 的呼叫裡生效，模型明確帶
`task_ref` 的呼叫完全不經過它，兩種情境不會混淆：若上車、下車分別被模型
明確指定成不同的 `task_ref`（刻意保持兩趟行程獨立，VA-G11 式），
`findSharedUnboundTaskRef` 一定看到兩個不同值而回傳 `undefined`，不會誤
併；若兩者都是省略 `task_ref` 的自動沿用結果，它們本來就該落在同一個任
務上，`findSharedUnboundTaskRef` 會看到相同值。

### 3. 拒絕訊息帶可執行下一步（新增 `taskBindingConflict()`）

`savePreparedProposal` 內新增 `taskBindingConflict()`，只用在
`prepare_booking` 區段「兩站未共享一個仍未綁定任務」的最終檢查
（`!sameTask && !orphanSeededStops && !owners.some(...)`，取代原本的泛用
`conflict()`）。訊息固定為：

> Cannot bind the proposal to an unsubmitted action in this session. Call
> resolve_location again for pickup and dropoff (omit task_ref so both land
> on the same trip), then retry prepare_booking without task_ref.

並附 `suggested_next_actions: ["resolve_location"]`。不帶乘客輸入、地址、
電話、內部 ID 或例外細節；只告訴模型「重查兩站再重試」這一個固定步驟，避
免像 hosted run 49733750833 那樣用相同參數連續重試三次。其餘所有
`conflict()` 呼叫點（非任務綁定類的拒絕，例如 session/lease/confirmation
狀態不符）維持原訊息不變，沒有擴大影響範圍。

### 取捨

沒有新增欄位、資料表或鬆綁任何既有比對式；兩個新方法都是唯讀查詢，決策結
果仍然要通過 `savePreparedProposal` 既有的全部一致性檢查（`sameTask`、
`owners`、`FOR SHARE` 鎖、session/scope/lease/inputEpoch/confirmationState
等）才會真的寫入。沒有修改 `VOICE_BASELINE_SYSTEM_INSTRUCTIONS`；
`packages/contracts` 的 `task_ref` 省略仍允許（schema 本就 `.optional()`，
未改動）。`prepare_booking_change`/`prepare_booking_cancellation` 等其他
工具省略 `task_ref` 時的既有推導方式不變：本卡驗收只要求 `prepare_booking`
這個建單入口，其餘工具已經要求 `booking_ref` 消歧，不受影響。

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
- 透過 `VoiceSessionService.persistDialogueSnapshot`（正式加密寫入路徑）
  建立一筆內容非空的對話快照（`content.tasks` 放一個與本次建單無關的
  `kind:"inquiry"` 填充任務，確保 `content.tasks.length > 0`）。沒有手寫
  任何快照密文或欄位。

### §0.7 驗證表

| Finding／驗收項                                                                                          | 原始碼依據與修改位置                                                                                                      | 舊版重現 → 修正版結果                                                                                                                                   | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                 | 未驗項與具體限制                                                                                                            |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 主情境：全程不帶 `task_ref` 仍能建單 (`no_task_ref_trip_books_and_merged`)                               | `voice-location.service.ts` search 分支 + `voice-domain-tool-ports.ts` `findActiveTripTaskRef`/`findSharedUnboundTaskRef` | 舊碼：`savePreparedProposal` 最終檢查回 `RESOURCE_NOT_ACCESSIBLE`。新碼：`prepare_booking` 回 `ok`，兩站與 `voice.intent.task_ref` 三者一致             | PG 測試第一個 it block；待 hosted VOICE-R03 PG gate 執行（本機無 PG，`UV_BOOKING_TEST_DATABASE_URL` 未設）                                                                                                                       | 舊碼 fail / 新碼 pass 的實際執行結果待 hosted CI；本機僅能靜態核對分支與行號                                                |
| P0-1（native-provider-recovery regression）                                                              | `apps/voice-media-worker/src/server/native-provider-recovery.ts:492-503` `recordLocation`                                 | 不適用（本卡未修改此檔，見下方「協調：native-provider-recovery.ts」）                                                                                   | 不適用                                                                                                                                                                                                                           | **未修復**：不在本卡 `write_scopes`；已用 `blocker --scope` 請求授權，內含確切 diff 建議（見下節）                          |
| P0-2（VA-G11 多趟行程隔離 / 顯式任務覆寫）                                                               | `findActiveTripTaskRef` 新增「對側欄位 / 兩欄位已滿」資格檢查 + 單一候選檢查 + `expires_at > now()`                       | 舊猜測（`ORDER BY updated_at DESC LIMIT 1`，無欄位檢查）會誤併同欄位的第二趟行程；新版同欄位的第二次搜尋恆退回新開任務                                  | 單元：`tests/unit/voice-no-pbx-acceptance/scenarios.test.ts -t VA-G11` 193/193 通過（見下）；PG：新增 it block                                                                                                                   | VA-G11 單元測試用 in-memory store，不觸發這段新邏輯（`repo.isEnabled()` 為 false）；PG 新 it block 待 hosted CI             |
| P1-3（拒絕訊息可執行下一步）                                                                             | `voice-domain-tool-ports.ts` 新增 `taskBindingConflict()`，取代最終檢查的 `conflict()`                                    | 舊：固定泛用訊息、`suggested_next_actions` 為空。新：固定可執行訊息 + `suggested_next_actions: ["resolve_location"]`                                    | PG 測試「does not merge stops ... different task_refs」it block 斷言新訊息；待 hosted CI 實際執行                                                                                                                                | 待 hosted CI 執行結果                                                                                                       |
| P1-4a（prepare_booking 不得借用已綁定站點）                                                              | `savePreparedProposal` 既有 `checkDraftBooking`/`compared` 邏輯（本卡未鬆綁）                                             | 新增 PG it block：重複用同一對已綁定站點二次 `prepare_booking`（省略 `task_ref`）→ 仍拒絕，intent 數維持 1                                              | PG 測試「never re-binds stops a prior intent already owns」                                                                                                                                                                      | 待 hosted CI 執行結果                                                                                                       |
| P1-4b（跨 session location_ref 拒絕）                                                                    | `findLocationByLocationRef`/`selectedStopOwners` 既有 session 範圍查詢（本卡未變更）                                      | 新增 PG it block：session B 用 session A 的 `location_ref` 省略 `task_ref` 呼叫 `prepare_booking` → 拒絕，兩邊 intent 皆 0                              | PG 測試「rejects a location_ref from a different voice session」                                                                                                                                                                 | 待 hosted CI 執行結果                                                                                                       |
| P1-4c（同通兩趟顯式 `task_ref` 隔離、零覆寫）                                                            | `findActiveTripTaskRef` 欄位資格檢查                                                                                      | 新增 PG it block：兩次都省略 `task_ref`、都搜 `field=pickup` → 兩個不同 task_ref，且第一筆 `location_task` 列的 `resolution_version` 仍是 1（未被覆寫） | PG 測試「mints two separate tasks ... VA-G11 outward/return ... without overwriting the first」                                                                                                                                  | 待 hosted CI 執行結果                                                                                                       |
| P1-4d（version/expiry/scope/lease/inputEpoch/sessionVersion/service-area/confirmation 檢查不因本卡放寬） | 這些檢查全部位於 `savePreparedProposal`/`executeConversationalResolve` 既有程式碼，本卡未觸碰                             | 新增 PG it block 之一（CAS/版本）：省略 `task_ref` 的 search 之後，用錯誤的 `expected_resolution_version` 仍被拒絕                                      | PG 測試「still enforces select's resolution-version CAS」；其餘子項（scope/lease/inputEpoch/sessionVersion/confirmation）由既有 `r03-geo-ports`、`w7-r03-journey-geo`、`dbqa-v0147` 等既有 PG 套件涵蓋，本卡未修改相關程式碼路徑 | scope/lease/inputEpoch/sessionVersion/confirmation 未在本檔新增逐項 PG 反向測試，依既有套件覆蓋範圍（見「受影響既有測試」） |
| P1-4e（search 不自動選定）                                                                               | `executeConversationalResolve` search 分支回傳（本卡未變更此行為）                                                        | `searchAndSelect` 輔助函式新增 `expect(data.location_ref).toBeUndefined()`，套用到所有既有／新增情境                                                    | PG 測試全部 it block                                                                                                                                                                                                             | 待 hosted CI 執行結果                                                                                                       |
| P2（prettier）                                                                                           | `tests/unit/voice-prepare-booking-task-binding-20261216/README.md`、PG 測試檔本身                                         | 修正前 `prettier --check` 對兩檔皆為非 0；修正後兩檔皆通過                                                                                              | `pnpm exec prettier --write` 後 `pnpm exec prettier --check` exit 0（本機已執行，見下）                                                                                                                                          | 無                                                                                                                          |

## 協調：`apps/voice-media-worker/src/server/native-provider-recovery.ts`（P0-1，未修復，已請求 scope）

reviewer 指出：本卡的欄位感知沿用（上節「修正 1」）讓同一趟行程的 dropoff
search、dropoff 重查 search 落在「已被 issued」（`collectingBookings` 已
記錄）或「與先前選定同一 `location_task_ref`」（`prior` 已記錄）的狀態，
而 `native-provider-recovery.ts:492-503` 的 `recordLocation` 目前假設
「省略 `task_ref` 的 search 必定是全新任務」，對這兩種合法重用一律
`return`（不記錄），導致 live worker 本地的斷線重連復原狀態漏記這兩筆
站點。這個檔案**不在本卡 `write_scopes`**，依規範不可自行修改；已用
`blocker --scope` 向協調流程請求授權。確切建議修改（僅此一處，供核准後直
接套用）：

```diff
     if (args.mode === "search") {
       if (
-        args.task_ref ? args.task_ref !== taskRef || !issued : prior || issued
+        args.task_ref
+          ? args.task_ref !== taskRef || !issued
+          : known && known.status !== "collecting"
       )
         return;
     } else if (
```

理由：`prior`（同一 `location_task_ref` 之前已被記錄過）在舊設計下只可能
因重放／異常出現，現在卻是 dropoff 重查的正常路徑（ON CONFLICT 保留舊
`location_task_ref`，只是版本遞增），不應再視為可疑。`issued`
（`collectingBookings` 已有該任務）同理，現在是「同一趟行程第二個站點」
的正常路徑。唯一仍須擋下的是 `known && known.status !== "collecting"`——
該任務已經进入 `prepare_booking`（`prepared`）或確認（`awaiting_confirmation`）
階段，不該再被省略 `task_ref` 的 search 綁回去；此判斷不需要知道欄位，純
粹防止把一個已經在走確認/下單流程的任務誤判成「還在收集中」。不影響
`args.task_ref` 顯式分支（維持原邏輯不變）。此檔不在本卡 `write_scopes`
內其餘任何既有邏輯都不需要改動。

## 已知限制 / 尚未驗證

- 本機沒有 PostgreSQL（VM 限制 + 環境未設 `UV_BOOKING_TEST_DATABASE_URL`），
  新 PG 測試本輪只做到 `tsc`、`eslint`、`prettier` 乾淨；舊碼回歸、新碼通
  過、CI job log 檔名確認皆待 hosted CI 執行。
- 全repo `pnpm typecheck:root` 預設記憶體下會 OOM；加大
  `NODE_OPTIONS=--max-old-space-size=6144` 後可完整跑完，剩餘 88 行錯誤全
  部落在 `apps/passenger-app-web`、`apps/tenant-console-web` 與其對應測
  試（`@drts/passenger-client`、`@drts/tenant-auth` 模組解析問題），與本
  卡修改的 voice/geo 檔案無關，不在本卡範圍。`apps/api`、
  `apps/voice-media-worker` 的 scoped `tsc --noEmit`（先建置
  `@drts/contracts`、`@drts/control-plane-auth`）皆乾淨通過。
- 真實通話驗證（Gemini/OpenAI provider 真的不帶 `task_ref` 也能建單）由
  `VOICE-E2E-LIVE-PROVIDER-001-DEV-4` 執行，本卡不宣稱真實通話已成功。
- `VOICE-W7-REBOOK-PREFLIGHT-20261212`（PR #3887）也修改
  `savePreparedProposal`/`voice-agent-tools.ts`；本卡合併前需以最新 `dev`
  重新整合、保留其語意（未在本輪動作，待實際合併時機再處理）。
- P0-1（`native-provider-recovery.ts`）未修復，已用 `blocker --scope` 請
  求授權，見上節。

## 受影響既有測試（本機已跑，皆全綠，無刪除/放寬任何既有斷言）

- `tests/unit/voice-prepare-booking-task-binding-20261216/**`、
  `tests/unit/voice-agent-tool-schema-parity-20261215/**`、
  `tests/unit/voice-location-select-guidance-20261216/**`（含
  `prepare-booking-location-ref-guard.test.ts`）、
  `tests/unit/voice-w7-provider-wire-20261212/dispatcher.test.ts`、
  `tests/unit/audit-voice-application-regression-20261018/voice-domain-tool-ports.test.ts`、
  `tests/unit/voice-customer-service/{contract,book,gemini,openai}.test.ts`、
  `tests/unit/voice-w7-sip-replay-prep/seams.ts` — 11 套件 193/193 通過
  （`pnpm exec vitest run <上述路徑> --maxWorkers=2`，exit 0）。
- `tests/unit/voice-no-pbx-acceptance/**`（含 VA-G11）、
  `tests/unit/voice-customer-service/**`、
  `tests/unit/voice-w7-provider-recovery-20261212/**`、
  `tests/unit/audit-voice-application-wiring-20261003/**` — 48 套件
  1519/1519 通過（額外全量回歸，`pnpm exec vitest run <上述路徑>
--maxWorkers=2`，exit 0）。
- `pnpm exec eslint`（本卡修改的三個原始碼/測試檔）exit 0；
  `pnpm exec prettier --check`（含本 README）exit 0。
