# VOICE-LOCATION-REJECT-DEGRADED-20261223 · 地點服務不穩時仍記住來電者的否決

## 問題

來電者否決地點時，模型以 `refine` 帶 `reject_candidate_refs`。舊版要等供應商查詢成功，
才把否決和新的候選清單一起寫入。供應商不健康、回降級結果、拋錯，或查詢途中該次呼叫逾時，
否決都會遺失。之後模型若仍拿舊參照訂車，伺服器會補做選定並建立提案，覆誦的正是剛被否決的地點。

來源：`VOICE-LOCATION-SELECT-MISSED-20261223`（PR #4412）的獨立審查，記錄在 canonical root 的
`.local/voice-location-select-missed-20261223/review-38819809a/REVIEW.md`。

## 修正

只改 `apps/api/src/modules/geo/voice-location.service.ts` 與
`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`。

1. **先記錄否決，再查供應商**（`executeConversationalResolve` 的 refine、store 的
   `recordRejection`）。核對地點工作、欄位、版本、線索與候選歸屬後，以既有的通話鎖與版本比對
   交易寫入候選參照與 `place:` 鍵，同時清除既有選定、讓舊提案失效。供應商不健康時也會寫入。
2. **`unavailable` 回覆附上接續所需資料**：`location_task_ref`、新的 `resolution_version`、
   未被否決的候選與到期時間。記錄否決後查詢拋錯，也回 `unavailable`，不再讓整次呼叫失敗。
   沒有帶否決的 `refine`、`search`、`select` 行為不變。
3. **供應商正常時，整次 `refine` 仍只前進一版**。查詢結果寫入時，在同一交易內先退回記錄否決
   時加的那一版，再走既有寫入。media worker 只接受剛好加一的修改，加二會讓它不再追蹤該地點。
4. **明確 `select` 可選回被否決的地點**：同一次寫入移除候選參照與 `place:` 鍵，另留
   `turned_down:` 標記。這個標記只擋伺服器代選，不擋明確 `select`，也不影響 `refine` 結果。
   否決之前送出的 `select` 版本不符，會被拒絕，不會撤銷否決。
5. **伺服器補做的選定不得撤銷否決**。補做時不移除任何否決。寫入前在通話鎖內再查同通話、同欄位
   的全部否決，涵蓋補做期間才由另一筆搜尋記下的否決。

同通話同欄位重新 `search` 的兩種情形（同 `task_ref` 覆蓋同列、未帶 `task_ref` 另開一列），由
PR #4412 的 `withEarlierRejections` 在交易內沿用否決。本卡讓降級時的否決也進入這個紀錄。沒有改
`voice-booking.repository.ts`。

## F3：重連後不還原補做的選定

**會影響來電者，但本卡範圍內無法安全修正。**

- **影響**：伺服器補做選定後，若語音模型連線中斷重連，且訂車沿用搜尋的 `task_ref`，worker 不會
  還原該地點，模型可能要來電者再說一次。不會訂錯地點，因為提案仍須完整覆誦並由來電者確認。
- **原因**：worker 的 `restoreLocation` 要求版本與它記得的相同。補做選定讓資料庫前進一版，worker
  不知道。API 端只能回報不實的版本才能騙過比對，這樣不安全。
- **所需範圍**：`apps/voice-media-worker/src/server/native-provider-recovery.ts` 與
  `tests/unit/voice-w7-provider-recovery-20261212/`。`prepare_booking` 成功時已回傳
  `selected_locations`（含版本與 `location_ref`），worker 據此更新紀錄即可，API 不必再改。

**同一檔案還有一項與本卡有關**。降級時否決會讓版本加一，但 worker 不記錄 `unavailable` 的結果，
仍停在舊版。以離線工具直接呼叫 `restoreLocation` 的結果：

| 情境（之後才重連）                         | 舊版                       | 修正版 |
| ------------------------------------------ | -------------------------- | ------ |
| 降級時否決                                 | 還原，被否決的地點仍列候選 | 不還原 |
| 降級時否決，接著 `refine`、`select` 新地點 | 還原新地點                 | 不還原 |
| 上一列之後又以同一 `task_ref` 重新搜尋     | 還原                       | 還原   |
| 供應商正常時否決                           | 還原                       | 還原   |

所以「降級時否決，之後又重連」的通話，來電者可能要多說一次地點。這是版本必須前進的代價，換到的是
否決前送出的 `select` 無法撤銷否決。建議與 F3 同一張工單修正：`recordLocation` 接受 `refine` 的
`unavailable`，條件是版本剛好加一且沒有 `location_ref`。

## 證據

| 驗收項                                | 原始碼位置                  | 舊版 → 修正版                     | 測試                                                                     |
| ------------------------------------- | --------------------------- | --------------------------------- | ------------------------------------------------------------------------ |
| 四種失敗後以舊參照訂車                | refine、`recordRejection`   | 建立提案 → 拒絕、0 筆提案         | `is not booked through its old …`（三種參照）、`… as the dropoff either` |
| 重新搜尋又找到同一地點                | `withEarlierRejections`     | 建立提案 → 先向來電者確認         | `is not booked when … finds it again`（兩種搜尋）                        |
| 供應商恢復後行為正確                  | refine                      | 版本不符 → 排除該地點，可訂別處   | `stays out of the results once geo is back …`                            |
| 明確 select 可用                      | select 的 `lifted`          | 可用 → 可用，舊版本的 select 被拒 | `can still be chosen by an explicit select`                              |
| 否決上車不影響下車                    | 既有欄位條件                | 可用 → 可用                       | `can still be the other stop`                                            |
| 清除既有選定並讓舊提案失效            | `recordRejection`           | 都保留 → 清除並失效               | `loses the selection …`、PG `retires the proposal …`                     |
| 回覆可接續                            | refine 的 `unavailable`     | 沒有參照與版本 → 可直接接續       | `says where to continue`、`offers what the caller did not turn down …`   |
| 不合法的 refine 不寫入                | refine 的前置核對           | 不寫入 → 不寫入                   | `records nothing for a refine that is not valid`                         |
| 整次 refine 只前進一版，worker 仍追蹤 | `upsertLocationTask` 的退版 | 加一 → 加一                       | `advances the version once …`                                            |
| 補做期間才否決                        | `selectsRejectedPlace`      | 建立提案 → 拒絕、0 筆提案         | `never chooses a place turned down while …`                              |

### 執行結果

環境：本 VM，未啟動資料庫，未呼叫供應商。舊版為 `8136dd566`（已含 PR #4412），修正版的正式程式為
`013d7e952`，其後只改本文件。

| 範圍                                              |  通過 | 失敗 |             略過 |
| ------------------------------------------------- | ----: | ---: | ---------------: |
| 本卡離線測試                                      |    55 |    0 |                0 |
| 同一套離線測試在舊版                              |     9 |   46 |                0 |
| 既有地點、語音與契約測試（262 個檔案中的 261 個） | 7,110 |    0 | 74，另 2 項 todo |
| 本卡真 PostgreSQL 測試                            |     — |    — | 32，待 hosted CI |
| API 型別、本卡測試型別、eslint、prettier          |  通過 |    0 |                — |

- **舊版通過的 9 項**都是原本就正確的行為，例如否決上車不影響下車、供應商正常時只前進一版。
- **高負載下有 3 項逾時或即時播放失敗**，單獨重跑全過，上表已計入。檔案為
  `voice-gemini-confirmation-preempt-20261217/main-session-preempt`（同檔第一次單獨重跑又有另一項失敗，
  第二次 102 項全過）、`ops-terminal-lifecycle-20261105/terminal-work-items`、
  `voice-callback-http-workbench-20261018/callback-null-deadline`。三者都不引用本卡修改的程式。
- **未完成的 1 個檔案**是 `system-remediation/sr-live-driver-001/evidence`：本機單獨執行 55 秒仍無結果。
  它是司機端證據檢查，不引用本卡修改的程式，由 hosted CI 執行。
- **突變檢查**：逐一改壞 15 項條件，每一項都有測試失敗；不改動時 55 項全過。

```bash
# 離線
pnpm exec vitest run tests/unit/voice-location-reject-degraded-20261223
# 真 PostgreSQL（ci-integ 的 *r03-* 關卡會執行，並要求實跑數大於 0、沒有略過）
UV_BOOKING_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run \
  tests/integration/voice-customer-service/r03-location-reject-degraded.integration.test.ts
```

## 限制

- **真 PostgreSQL 測試尚未實跑**。依工單要求，本 VM 不啟動資料庫，要等 hosted CI 執行 32 項才有證據。
- 重連後的還原問題見上方 F3 一節。
- 查詢途中該次呼叫逾時，否決會保留，但 worker 仍依既有規則處理沒有結果的呼叫，本卡沒有改。
- 記錄否決時若通話狀態已變（來電者又開口、換手），寫入會被既有檢查擋下，與其他地點修改相同。
- 降級時同一次 `refine` 帶的新線索不會保存，模型要在供應商恢復後重送。
- 「同一地點」以供應商的地點識別碼判斷，沿用既有規則。
- 沒有以真實模型重跑。
