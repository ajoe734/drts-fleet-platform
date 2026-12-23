# VOICE-LOCATION-SELECT-MISSED-20261223 · 模型漏掉選定地點時仍能完成叫車

## 問題

付費模擬第 22 次（GitHub run `51408490862`，序號 26，候選 `940416fe7`）有兩通
相關通話。`940416fe7` 到本卡 base `5fed50e43`，`apps/voice-media-worker/src`、
`apps/api/src`、`packages/contracts/src` 沒有差異。

- **B01（`calls[0]`）**：上下車各搜尋一次，各得一個候選。模型沒有呼叫
  `mode=select`，兩次直接 `prepare_booking`，都被拒 `LOCATION_AMBIGUOUS`，之後
  改向來電者重問地點，10 輪用盡，以 `branch_limit` 結束。
- **B01-reject（`calls[1]`）**：模型有選定，但同一地點連續三次重送 select，都被拒
  `ORDER_VERSION_CHANGED`。三次都在第一個有效提案之前。

### 重現結果：拒絕內容少了什麼

在 base `5fed50e43` 以正式工具契約與 API 埠重播：

- **B01**：`prepare_booking` 被拒時 `data` 是空物件，訊息只說要先
  `mode=select`。缺少 `location_task_ref`、`resolution_version`、候選參照，也沒說
  是哪一個地點、為什麼不能用。模型只能靠記得先前的搜尋結果自行補齊。
- **B01-reject**：每次 select 都會讓 `resolution_version` 加一，所以重送同一組參數
  必然版本不符。回應沒說「已經選好了」，也沒給 `location_ref`，模型只能再送一次。

## 修正

只改 `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`。

1. **`prepare_booking` 補做漏掉的選定**（`usableBookingStops`、`missedSelection`）。
   全部符合才會補做：
   - 是本通話、同一欄位最近處理的那筆地點工作；
   - 參照是該筆的 `location_task_ref`、`task_ref` 或目前的 `candidate_ref`；
   - 恰有一個候選，未過期，也從未選定過；需要選接送點時已附上有效的接送點；
   - 來電者在本通話沒有為這個欄位否決過它，包含先前其他搜尋中的否決。

   補做時呼叫明確 select 用的同一個 `handleResolveLocation`，因此供應商重新解析、
   停靠限制、產品規則、版本比對與通話鎖都照常執行。以上條件兩個地點都符合，才開始
   查詢供應商。兩個地點同時查詢，合計最多 6 秒；逾時就回 `rejected` 並附下一步，遲到的
   結果不寫入。成功時多回傳 `selected_locations`，供之後更正使用。

2. **其他情況維持拒絕，但給出可直接送出的下一步**（`nextLocationStep`）。
   `data.locations.<pickup|dropoff>` 內有 `status` 與完整的 `next_call`。`fill` 只列出
   必須由對話補上的參數。只有以下三種狀態需要問來電者：
   - `candidate_choice_required`：要從幾個候選或接送點中選一個；
   - `details_required`：需要更多說明。來電者剛否決唯一候選時也回這個，下一步是 `refine`，
     同一地點不會再列出來；
   - `caller_confirmation_required`：再搜尋又只找到來電者否決過的地點。`candidate_ref` 列在
     `fill`，須先向來電者確認。

   否決紀錄由 `withEarlierRejections` 在每次搜尋或 `refine` 寫入時，於通話鎖內沿用到新的
   候選清單，另以 `turned_down:` 標記。它只阻止伺服器代選，不影響明確 select，也不影響
   `refine` 的結果。

3. **重送的 select 冪等回傳**（`repeatedSelection`）。同一候選仍是有效選定、且還沒有
   任何提案使用它時，回 `ok`、原本的 `location_ref` 與 `idempotent_replay: true`，不寫入
   任何資料。
4. **不覆誦已被換掉的地點**（`handlePresentConfirmation`）。media worker 會在它看過的
   選定改變時作廢提案，但看不到伺服器補做的選定，所以由 API 擋下。單純過期不在此擋，
   仍由成立訂單時的既有檢查拒絕。

### 刻意不做的事

- **改單與換車不補做選定**，只回傳下一步。改單的覆誦只說「更新上車地點」，不含完整
  地址，來電者無從核對。
- **已被提案使用的地點，舊 select 仍拒絕**。這是既有測試
  `voice-w7-provider-recovery-20261212` C02 規定的行為。
- **B01-reject 中較早的一次 select 仍會被拒**：它帶了錯誤的版本，當時也還沒有選定。
- **契約沒有變動**，所以沒有鏡像或產生檔需要同步。
- **沒有改 media worker**，兩個服務沒有部署先後的問題。

### 請審查者留意

- 正式的 `prepare_booking` 憑證只有 `session_execute`，沒有 `address_resolve`。補做選定
  沿用這張憑證。缺少 `address_resolve` 時 Google Destinations 預算為零，不會多打那支
  API；`stores the same location an explicit select stores` 證明存下的地點與明確 select
  相同。
- 補做失敗或超過 6 秒一律回 `rejected`。`prepare_booking` 若沒有明確結果，media worker 會
  直接結束通話。只有整個請求已被取消（8 秒時限已到或連線中斷）時才會拋錯，那時 gateway
  已經先結束這次呼叫。
- 6 秒的依據：供應商單次查詢最多 5 秒（`google-geo.provider.ts`），API 每次工具呼叫 8 秒
  （`voice-booking.controller.ts`），worker 等 10 秒（`native-voice-route.ts`）。
- 其中一個地點失敗或太慢時，另一個可能已經選好。回應會標成 `already_selected` 並附
  `location_ref`，模型不必重做。

## 退修紀錄

### 候選 `8c19c9d12`（審查：Claude，2026-12-23）

審查證據在 canonical root 的
`.local/voice-location-select-missed-20261223/review-8c19c9d12/REVIEW.md`。

| Finding                               | 修改位置                                                        | `8c19c9d12` → 修正版                                                           | 測試                                                                                       |
| ------------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| F1 再搜尋後自動選定來電者否決過的地點 | `withEarlierRejections`、`turnedDownEarlier`、`missedSelection` | 建立提案並覆誦被否決的地點 → 拒絕、0 筆提案、不寫入                            | `a place the caller turned down that … finds again`（PostgreSQL 五種再搜尋方式，離線兩種） |
| F1 下一步不得是直接 select            | `nextLocationStep`                                              | `select_required` 或新的 `search` → `caller_confirmation_required` 或 `refine` | 同上，及 `a candidate the caller turned down`                                              |
| F1 來電者改變心意                     | 明確 select 未改                                                | 可用 → 可用，續期時不再重問                                                    | 同一組測試的後半段                                                                         |
| F1 另一欄位、其他通話不受影響         | `withEarlierRejections` 的查詢條件                              | 可補做 → 可補做                                                                | `counts a turned-down place only for the same call and the same stop`                      |
| F2 兩次都慢但各自成功                 | `usableBookingStops`                                            | 拋出 `voice_aborted` → 建立提案（各 4.5 秒，時限 8 秒）                        | `books within the 8 s turn …`、離線 `asks about both stops at once …`                      |
| F2 供應商慢到超過時限                 | `MISSED_SELECT_BUDGET_MS`                                       | 等到供應商回答或逾時 → 6 秒回 `rejected` 並附下一步，遲到的結果不寫入          | `answers with the next step …`、離線 `gives the next step …`                               |
| F2 註解與 README 不符                 | 本文件與 `usableBookingStops` 註解                              | 已更正                                                                         | 不適用                                                                                     |
| F3 重連後 worker 不還原補做的選定     | 不在範圍，未改                                                  | 寫入「限制」                                                                   | 不適用                                                                                     |

## 證據

環境：本 VM，隔離的 `postgis/postgis:16-3.4` 容器（tmpfs，`127.0.0.1:55471`，用完已停止
並清除）。正式程式為 `38f721c65`，其後只改測試與本文件。下表的舊版為 base `5fed50e43`，
退修項目的對照見上一節。

| 驗收項                       | 原始碼位置                                           | 舊版 → 修正版                                    | 測試                                                                               |
| ---------------------------- | ---------------------------------------------------- | ------------------------------------------------ | ---------------------------------------------------------------------------------- |
| 重播 B01，不必重問地點       | `usableBookingStops`                                 | 拒絕 → 建立提案，確認後恰一筆訂單                | `replays B01 …`（三種參照）                                                        |
| 完整覆誦兩個地址並確認才建單 | `handlePrepareBooking`                               | 舊版到不了 → 確認前 0 筆，否決後 0 筆            | `replays B01 …`、`creates no order when the caller rejects …`                      |
| 零個候選                     | `openCandidates`                                     | `data` 為空 → 拒絕並附下一步                     | `with no candidate`                                                                |
| 多個候選                     | `missedSelection`                                    | 同上                                             | `with several candidates`                                                          |
| 來電者否決過                 | `openCandidates`、`turnedDownEarlier`                | 同上                                             | `a candidate the caller turned down`、`… still listed on the row`、`… finds again` |
| 過期                         | `missedSelection`                                    | 同上                                             | `an expired search …`                                                              |
| 版本不符                     | `missedSelection`、版本比對                          | 同上                                             | `… earlier version …`、`when the search changes while …`                           |
| 屬於其他通話                 | `currentLocationTask`                                | 同上，且不透露該通話內容                         | `a reference from another call …`                                                  |
| 屬於其他欄位                 | `currentLocationTask`                                | 同上                                             | `a reference that belongs to the other stop`                                       |
| 可營運驗證不略過             | `handleResolveLocation`                              | 舊版到不了 → `PICKUP_NOT_SERVICEABLE` 或要求補充 | `keeps the checks of an explicit select`                                           |
| 服務範圍不略過               | 成立訂單時的既有檢查                                 | 舊版到不了 → 確認後拒絕，0 筆訂單                | `creates no order outside the service area`                                        |
| 下一步可直接使用             | `nextLocationStep`                                   | 無資料 → 只照 `next_call` 就能建提案             | `reaches a proposal through next_call alone`                                       |
| 重送 select                  | `repeatedSelection`                                  | 三次 `ORDER_VERSION_CHANGED` → 三次相同結果      | `replays B01-reject …` 與其負向測試                                                |
| 改單、換車不補做             | `handlePrepareBookingChange`、`handlePrepareBooking` | 拒絕 → 拒絕並附下一步                            | `does not complete a missed select for an existing order`                          |

### 執行結果

| 範圍                                                |  通過 | 失敗 |             略過 | 退出碼 |
| --------------------------------------------------- | ----: | ---: | ---------------: | -----: |
| 本卡測試（離線 18、PostgreSQL 45）                  |    63 |    0 |                0 |      0 |
| 既有語音單元套件（231 個檔案，未設資料庫）          | 6,811 |    0 | 67，另 2 項 todo | 見下方 |
| 契約（`tests/contract`、wire、tool schema parity）  |   597 |    0 |                0 |      0 |
| 真 PostgreSQL 整合（`*r03-*` 18 檔、compose、dbqa） |   341 |    3 |                4 |      1 |
| API 與本卡測試的型別檢查、eslint                    |  通過 |    0 |                — |      0 |

- **3 項失敗與 4 項略過**都是測試自己限制只能在 GitHub Actions 執行：退款探測
  （VA-B09、VA-B10 兩項）與 `w7-r03-rebook`。本機沒有偽造該環境變數，由 hosted CI 證明。
- **第一輪因機器負載過高有兩處失敗，單獨重跑後通過**，上表為重跑後的合計：
  - `voice-gemini-confirmation-preempt-20261217` 有 5 項即時播放測試失敗。它不引用 API
    程式，單獨重跑 102 項全過。
  - 兩個轉接套件（28 項）套用資料庫遷移時超過測試自己的 180 秒上限，單獨重跑全過。它們需要
    `psql`，本機沒有安裝，使用同一映像檔內的 16.4 版。
- **上一候選 `8c19c9d12` 對照**：同一套 63 項測試，15 項失敗、48 項通過。失敗的全是 F1、F2 的
  新情境，以及否決後下一步改為 `refine` 的既有測試。
- **審查者的原始探測**改指向修正版後重跑：兩種再搜尋方式都是 `rejected`、0 筆提案；逾時案例
  在 6.1 秒回 `rejected`，兩個地點都沒有寫入；F3 仍為 `dropped`，與「限制」所述相同。
- **base 對照**（上一輪執行，未重跑）：離線 12 項失敗、1 項通過；PostgreSQL（當時 35 項）
  28 項失敗、7 項通過。通過的都是舊版本來就會拒絕的情境。
- **突變檢查**：逐一移除 24 項條件，每一項都有對應情境的測試失敗；不改動時 63 項全過。本輪新增
  11 項：否決紀錄的沿用、連續再搜尋、欄位與通話範圍、向來電者確認、明確選回後續期、否決後
  的下一步、6 秒預算、遲到寫入、接送點先行檢查。其餘 13 項沿用上一輪。

```bash
# 離線
pnpm exec vitest run tests/unit/voice-location-select-missed-20261223/missed-select.offline.test.ts
# 真 PostgreSQL（需要可建立資料庫的連線）
UV_BOOKING_TEST_DATABASE_URL=postgresql://… \
  pnpm exec vitest run tests/unit/voice-location-select-missed-20261223
```

## 限制

- **重連後，worker 不會還原補做選定的地點**（F3）。訂車沿用搜尋的 `task_ref` 時，worker 的
  `restoreLocation` 仍記版本 1，資料庫已是 2，因此捨棄該地點；明確 select 則會保留。這是審查者
  直接呼叫 `restoreLocation` 得到的結果，沒有跑完整重連。該檔（`native-provider-recovery.ts`）
  不在本卡範圍，建議與下方的換車問題一起另立工單。
- 「同一地點」以供應商的地點識別碼判斷，與 `refine` 既有的否決規則相同。供應商若以不同識別碼
  回傳同一地址，會視為另一個地點，來電者仍會在完整覆誦時聽到並可否決。
- 來電者否決過又明確選回的地點，若之後重新搜尋而模型又漏掉 select，會再向來電者確認一次。
- 收據沒有記錄模型當時傳的是哪一種參照。三種搜尋結果參照都已涵蓋；若它傳的是地址文字
  或自編參照，仍會被拒，但會收到可直接送出的下一步。
- 沒有以真實模型重跑。本卡不得觸發付費模擬，真實通話的改善要等下一次獲准的模擬才能證明。
- PostgreSQL 測試不在 `ci-integ.yml` 的 `*r03-*` 清單內，在 hosted 單元工作中會因沒有資料庫
  而略過。離線的 18 項會在 hosted CI 執行，其中包含 F1 的兩種再搜尋方式與 F2 的兩種慢速情境。
- 整庫 `pnpm typecheck:root` 在本機超過 worker 的 4 GB 記憶體上限，沒有完成，由 hosted CI
  執行。
- **另一個既有問題，本卡未修**：換車要求（`prepare_booking_change` 回
  `requires_rebooking`）沒有 `operation_ref`，media worker 的 `recordToolResult` 會因此
  拋錯，`native-voice-route.ts` 接著結束通話。測試中以正式的 `NativeProviderRecovery`
  觀察到拋錯，結束通話則是讀碼所得。該檔不在本卡範圍。
