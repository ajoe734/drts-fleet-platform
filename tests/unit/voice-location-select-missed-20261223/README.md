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
   - 恰有一個候選，來電者沒有否決過，未過期，也從未選定過。

   補做時呼叫明確 select 用的同一個 `handleResolveLocation`，因此供應商重新解析、
   停靠限制、產品規則、版本比對與通話鎖都照常執行。兩個地點都判定完才開始寫入。
   成功時多回傳 `selected_locations`，供之後更正使用。

2. **其他情況維持拒絕，但給出可直接送出的下一步**（`nextLocationStep`）。
   `data.locations.<pickup|dropoff>` 內有 `status` 與完整的 `next_call`。`fill` 只列出
   必須由對話補上的參數。只有 `candidate_choice_required` 與 `details_required` 才需要
   問來電者。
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
- 補做失敗一律回 `rejected`，不拋錯。`prepare_booking` 若沒有明確結果，media worker 會
  直接結束通話。

## 證據

環境：本 VM，隔離的 `postgis/postgis:16-3.4` 容器（tmpfs，`127.0.0.1:55471`，用完已停止
並清除）。修正版為 `06ac0315e`，其後只新增本文件。舊版為 base `5fed50e43` 的正式檔案配上
相同測試。

| 驗收項                       | 原始碼位置                                           | 舊版 → 修正版                                    | 測試                                                              |
| ---------------------------- | ---------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------- |
| 重播 B01，不必重問地點       | `usableBookingStops`                                 | 拒絕 → 建立提案，確認後恰一筆訂單                | `replays B01 …`（三種參照）                                       |
| 完整覆誦兩個地址並確認才建單 | `handlePrepareBooking`                               | 舊版到不了 → 確認前 0 筆，否決後 0 筆            | `replays B01 …`、`creates no order when the caller rejects …`     |
| 零個候選                     | `openCandidates`                                     | `data` 為空 → 拒絕並附下一步                     | `with no candidate`                                               |
| 多個候選                     | `missedSelection`                                    | 同上                                             | `with several candidates`                                         |
| 來電者否決過                 | `openCandidates`                                     | 同上                                             | `a candidate the caller turned down`、`… still listed on the row` |
| 過期                         | `missedSelection`                                    | 同上                                             | `an expired search …`                                             |
| 版本不符                     | `missedSelection`、版本比對                          | 同上                                             | `… earlier version …`、`when the search changes while …`          |
| 屬於其他通話                 | `currentLocationTask`                                | 同上，且不透露該通話內容                         | `a reference from another call …`                                 |
| 屬於其他欄位                 | `currentLocationTask`                                | 同上                                             | `a reference that belongs to the other stop`                      |
| 可營運驗證不略過             | `handleResolveLocation`                              | 舊版到不了 → `PICKUP_NOT_SERVICEABLE` 或要求補充 | `keeps the checks of an explicit select`                          |
| 服務範圍不略過               | 成立訂單時的既有檢查                                 | 舊版到不了 → 確認後拒絕，0 筆訂單                | `creates no order outside the service area`                       |
| 下一步可直接使用             | `nextLocationStep`                                   | 無資料 → 只照 `next_call` 就能建提案             | `reaches a proposal through next_call alone`                      |
| 重送 select                  | `repeatedSelection`                                  | 三次 `ORDER_VERSION_CHANGED` → 三次相同結果      | `replays B01-reject …` 與其負向測試                               |
| 改單、換車不補做             | `handlePrepareBookingChange`、`handlePrepareBooking` | 拒絕 → 拒絕並附下一步                            | `does not complete a missed select for an existing order`         |

### 執行結果

| 範圍                                                |  通過 | 失敗 |             略過 | 退出碼 |
| --------------------------------------------------- | ----: | ---: | ---------------: | -----: |
| 本卡測試（離線 13、PostgreSQL 36）                  |    49 |    0 |                0 |      0 |
| 既有語音單元套件（231 個檔案，未設資料庫）          | 6,811 |    0 | 67，另 2 項 todo |      0 |
| 契約（`tests/contract`、wire、tool schema parity）  |   597 |    0 |                0 |      0 |
| 真 PostgreSQL 整合（`*r03-*` 18 檔、compose、dbqa） |   341 |    3 |                4 |      1 |
| API 與本卡測試的型別檢查、eslint                    |  通過 |    0 |                — |      0 |

- **3 項失敗與 4 項略過**都是測試自己限制只能在 GitHub Actions 執行：退款探測
  （VA-B09、VA-B10 兩項）與 `w7-r03-rebook`。本機沒有偽造該環境變數，須由 handoff 後的
  hosted CI 證明。
- 兩個轉接套件（28 項）需要 `psql`，本機沒有安裝，用同一映像檔內的 16.4 版執行後通過。
- **契約套件**在 `8901bce8a` 執行；其後的程式變更只有上面第 4 點的 API 檢查。
- **舊版對照**：離線 12 項失敗、1 項通過；PostgreSQL（當時 35 項）28 項失敗、7 項通過。
  通過的都是舊版本來就會拒絕的情境。
- **突變檢查**：逐一移除 13 項安全條件（候選數、否決、過期、參照歸屬、通話、欄位、換車、
  拋錯、覆誦、重送的四項條件），每一項都至少讓一個測試失敗；不改動時 49 項全過。

```bash
# 離線
pnpm exec vitest run tests/unit/voice-location-select-missed-20261223/missed-select.offline.test.ts
# 真 PostgreSQL（需要可建立資料庫的連線）
UV_BOOKING_TEST_DATABASE_URL=postgresql://… \
  pnpm exec vitest run tests/unit/voice-location-select-missed-20261223
```

## 限制

- 收據沒有記錄模型當時傳的是哪一種參照。三種搜尋結果參照都已涵蓋；若它傳的是地址文字
  或自編參照，仍會被拒，但會收到可直接送出的下一步。
- 沒有以真實模型重跑。本卡不得觸發付費模擬，真實通話的改善要等下一次獲准的模擬才能證明。
- PostgreSQL 測試不在 `ci-integ.yml` 的 `*r03-*` 清單內，在 hosted 單元工作中會因沒有資料庫
  而略過。離線的 13 項會在 hosted CI 執行。
- 整庫 `pnpm typecheck:root` 在本機超過 worker 的 4 GB 記憶體上限，沒有完成，由 hosted CI
  執行。
- **另一個既有問題，本卡未修**：換車要求（`prepare_booking_change` 回
  `requires_rebooking`）沒有 `operation_ref`，media worker 的 `recordToolResult` 會因此
  拋錯，`native-voice-route.ts` 接著結束通話。測試中以正式的 `NativeProviderRecovery`
  觀察到拋錯，結束通話則是讀碼所得。該檔不在本卡範圍。
