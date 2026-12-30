# VOICE-PREPARE-AFTER-REJECTION-20261230 · 拒絕覆誦後更正同一筆叫車

F20 電話語音叫車。拒絕或更正只允許準備下一版。必須重新覆誦並取得同意才可建單。

## run39 與免費走查

- 在主工作區核對 `.local/voice-e2e-live-provider-001-dev-5/run39-live-20261230/full-booking-52695720666-bfc5fa45a53df4ae28426af171048aef9e2f665b/receipt.json`。原檔 64,222 bytes，SHA-256 為 `4037e77343a66589cd3307cdf7df23c6a094348d53c5a735670fad30aed10502`。原 run 的版本為 `bfc5fa45a53df4ae28426af171048aef9e2f665b`。本卡基底 `36d34e0b9338b81ab1a496c1c3bf43a2837ed25f` 的 domain ports、repository、confirmation service 和 native provider recovery 與該版相同。
- `calls[0].tools` 記錄選定時間 62.300、62.891 及 63.659 秒，88.448 秒拒絕覆誦，之後補充時間，138.762 秒最後一次準備。最早選定至重試相隔約 76.5 秒。兩次到達 API 的準備都沒有 `task_ref`，`diagnostics.location_calls` 顯示兩次的兩個地點都已由模型選定。收據未保存原始參照值及第二次的時間值，重現採用任務指定的原參照與 scheduled。API 第二次回 `rejected / RESOURCE_NOT_ACCESSIBLE`，最後為 `branch_limit`，確認和 slot 均為 invalidated，提案仍是 prepared，無收據。
- 檢查原 run 版本 `tests/e2e/voice-audio/provider/full-booking/walkthrough/gemini.mjs` 的 `Dialogue.proceed`、`continueAfter`、`prompted` 與 `RecordedDialogue.arguments`、`prompted`。免費替身沒有一律傳 `task_ref`。B02 腳本在覆誦前處理 `timing_mode_mismatch`，成功準備後記住提案，收到拒絕會說 declined。回放只取紀錄中的參數鍵，遇到 `CONFIRMATION_RESULT` 便退出回放。兩者都沒有走到拒絕後改時間再準備。基底版的預設腳本只準備即時單。

## 正式 API 重現及修正邊界

`tests/integration/voice-prepare-after-rejection-20261230/prepare-after-rejection.integration.test.ts` 沿用 `postgres-call.ts` 與 `w7-journey-geo/postgres-harness.ts`。每套在隔離 PostgreSQL 建庫，套用正式 migration（含 V0147），結束刪除該測試庫。實際執行 worker 任務與加密快照、`VoiceToolGatewayService.executeToolCall`、`VoiceDomainToolPorts`、`VoiceLocationService`、`VoiceConfirmationService`、repository 和建單。使用合成地理供應商、通話、模型、簽章及傳輸，透過正式服務函式呼叫，未啟動 HTTP 監聽。只改人數的 API 測試用 `call.direct` 單獨驗證閘道，未經媒體端攔截。邊界測試在真實流程後設置處理中、已接受、已綁定和換車標記。

1. 僅新增案例的 `2794a84fcd65f174fd8c63a2ba6cbca61c6429ff` 在第二次準備失敗。錯誤訊息與 `suggested_next_actions` 唯一對應原版 `voice-domain-tool-ports.ts` 的 `savePreparedProposal` 第 4084–4090 行 `taskBindingConflict()`。兩次 search 各有自己的 task，首次 prepare 另有建單 task。拒絕後 `VoiceConfirmationService.respondToProposalConfirmation` 將確認記為 invalidated、decision 為 reject，提案回到 prepared。未帶 task_ref 的新事件又分配新 task。時間改變通過 `distinctTrip`，但兩個搜尋 task 既不屬於新 task，也不符合無快照的種子資料條件。`unboundSelectedStopOwner` 查到原提案仍引用地點，`compared` 只有原建單 task，因而走到上述拒絕。這次失敗與地點期限無關。
2. `VoiceBookingRepository.findDeclinedBooking` 在通話鎖內先取本工作階段最後一個 slot，再核對租約、已完成覆誦、未接受、reject 或 correct、原提案、用途與摘要雜湊。沒有完整播放的中斷、其他原因的失效或換車不能提供此證明。reject 後提案可能仍為 prepared，correct 後為 invalidated。
3. `savePreparedProposal` 沿用 `selectedStopOwners` 的欄位、唯一性、候選及效期檢查。在既有 `resource_versions` 以 location_task_ref 記錄已選定的版本，讓原搜尋列重新選定時仍可證明歸屬。舊資料仍可比對原 location_ref 或直接歸屬的 task。任一地點與上次拒絕的提案相關，就須兩者都能證明，非直接歸屬的地點仍須通過快照與其他提案占用檢查。另一筆旅程若也用到這些地點，不推斷任務。
4. 原 task、operation、intent、最新版本、持有人、授權與收據檢查在相同交易執行。新 payload 使用原 task 並重算雜湊，回應取實存 task。舊版失效，同一事件重播仍使用原 proposal_ref。無法綁定時沿用固定的重選地點或帶原 task_ref 指引。未改明確同意、覆誦字句、費用、派車與換車政策，未新增依賴或 migration。

## 整通電話只改人數仍會失敗

API 在拒絕或更正覆誦後可接受原地點、原時間及新的人數。兩個 `passenger_count` 案例在 `correct` 後分別用共用及獨立的地點任務，透過正式閘道驗證同一任務產生第二版、覆誦「乘客 2 位」與同事件重送。若來電者只改人數且模型省略 `task_ref`，媒體端仍可能在送到 API 前回 `RESOURCE_NOT_ACCESSIBLE`。

`apps/voice-media-worker/src/server/native-provider-recovery.ts` 的 `preparationTarget` 只比較兩個地點和時間，`NativeTasks.record` 未因拒絕或更正而清除原目標。`native-voice-route.ts` 第 3857、3957 行先查 `NativeTasks.rejection`，判為重複便不呼叫 API。原測試以合成工具回應驅動正式 `NativeProviderRecovery.recordToolResult` 和 `NativeTasks.rejection`，reject、correct 均重現。

依 Supervisor 2026-12-30 更新的驗收，媒體端由 **VOICE-PASSENGER-COUNT-AFTER-REJECTION-20261230** 接續，避免與 #4983 同改該檔。後續修復仍須攔截尚未拒絕、跨任務、換車、已接受與已建單的請求。本卡從 `17468c0ffc9554ac9d476f3ac2da0265a818fbd6` 移出這兩個失敗案例，保留 PostgreSQL 的 API 驗證。可用以下命令讀取原重現檔。

```bash
git show 17468c0ffc9554ac9d476f3ac2da0265a818fbd6:tests/unit/voice-prepare-after-rejection-20261230/passenger-count.test.ts
```

## 本機驗證紀錄

2026-12-30，指定工作樹，Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、PostgreSQL 16.4（`postgis/postgis:16-3.4`）。下表紀錄檔位於主工作區 `.local/voice-prepare-after-rejection-20261230/`。表內版本縮寫對應各紀錄首行的完整 SHA。未跑付費測試、部署或發布，未驗證共用 dev 或正式站。

本輪只調整測試範圍與本文件。沿用 `17e82a645e219a3767ce185fb169dbad67be697c` 的 PostgreSQL 52/52 及離線 1053/1053 結果。下列差異檢查核對產品、整合案例與既有離線案例均未改動。候選版專項重跑的完整 SHA、退出碼與結果記在同目錄的 `scope-20261230-0845-*.log` 和 [PR #4998](https://github.com/ajoe734/drts-fleet-platform/pull/4998)。獨立審查及完整 CI 由同一候選的交付流程追蹤。

| 情境                                                               | 正式依據與修改位置                                                                | 重現與結果                                                                                                               | 命令、退出碼與證據                                                                                                                                                                                              | 限制                                                                             |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| run39 與免費走查                                                   | 上述收據與 `gemini.mjs`                                                           | `bfc5fa45` 的模型第二次準備遭拒，免費腳本未覆蓋此分支                                                                    | `sha256sum` 與 `git show` 成功，原始路徑與雜湊見上文                                                                                                                                                            | 未重新撥打                                                                       |
| 拒絕後即時改預約、舊提案失效、再確認只建一單                       | `findDeclinedBooking`、`savePreparedProposal`、`handlePrepareBooking`             | `2794a84` 原碼重現拒絕 → `aa64a33` 專項與綁定測試 15/15 → `17e82a6` 再通過                                               | 下列 PostgreSQL 命令依序選專項、前兩組、全部，退出 1、0、0，見 `red.log`、`first-api.log`、`postgres.log`                                                                                                       | 合成來電，實際建單與查庫                                                         |
| 更正任一地點、只改人數、同一執行事件重播                           | 地點列與版本校驗、`VoiceToolGatewayService.executeToolCall`                       | `bd68fb2` 專項 11/11 → `17e82a6` 專項 13/13，維持同一 intent，重播未多建提案                                             | PostgreSQL 專項和整體命令退出 0，見 `expanded.log`、`postgres.log`                                                                                                                                              | `call.answer` 送正式 API，未將回答回寫給 worker。人數項另以 `call.direct` 驗 API |
| 跨通話、跨任務、混用、過期、已確認、處理中、已建單、換車、錯誤指引 | 選定地點與 task 綁定、確認狀態、`taskBindingConflict`                             | `17e82a6` 專項 13、既有綁定 14、建單後再答 25，共 52/52 通過，未跳過                                                     | PostgreSQL 整體命令退出 0，見 `postgres.log`                                                                                                                                                                    | 部分狀態由測試直接設置，詳上文                                                   |
| 媒體端只改人數                                                     | `NativeTasks.record`、`NativeTasks.rejection`、`native-voice-route.ts` 第 4075 行 | `aa64a33` 加入重現案後兩例失敗，測試收在 `bd68fb2`。`17e82a6` 重跑 reject、correct 仍有 2/2 失敗                         | 在 `17e82a6` 執行下列歷史單元命令退出 1，見 `worker-count.log`、`worker-count-current.log`                                                                                                                      | 移至上述人數更正任務，未計入通過數                                               |
| 原有離線回歸                                                       | provider recovery、換車預檢、Gemini 地點恢復                                      | `17e82a6` 三組 1053/1053 通過，未跳過                                                                                    | 下列既有單元命令退出 0，見 `offline.log`                                                                                                                                                                        | 未含上一列新增的兩個失敗案例                                                     |
| 建置、型別與格式                                                   | 共用套件、API、兩組新增測試、四個改動的 TS 檔                                     | `36d34e0` 建置及 `aa64a33` API 型別通過。`bd68fb2` 測試把 spy 的 context 推斷為空物件，`17e82a6` 註明 gateway 型別後通過 | build 與 `pnpm --filter @drts/api typecheck` 退出 0，見 `build.log`、`typecheck-api-1.log`。下列專項 tsc 退出 2 → 0，見 `typecheck-tests-1.log`、`typecheck-tests.log`。ESLint、Prettier 退出 0，見 `style.log` | 後一版 tsc 僅檢查新增測試與引入的程式                                            |

## 重跑

只使用獨立測試用 PostgreSQL 管理庫，設定 `UV_BOOKING_TEST_DATABASE_URL`。未設定時整合案例略過，不能作為驗收。

```bash
git diff --exit-code 17e82a645e219a3767ce185fb169dbad67be697c HEAD -- . \
  ':(exclude)tests/unit/voice-prepare-after-rejection-20261230/**'
timeout 480s pnpm --filter @drts/contracts build
timeout 300s pnpm --filter @drts/control-plane-auth build
test -n "$UV_BOOKING_TEST_DATABASE_URL" || exit 1
# 只重跑 13 個專項時，僅保留第一個測試路徑。
timeout -k 10s 900s node node_modules/vitest/vitest.mjs run --no-file-parallelism --maxConcurrency=1 --testTimeout=30000 --reporter=verbose \
  tests/integration/voice-prepare-after-rejection-20261230 \
  tests/integration/voice-customer-service/r03-prepare-booking-task-binding-20261216.integration.test.ts \
  tests/integration/voice-customer-service/confirm-repeat-after-commit.integration.test.ts
timeout -k 10s 900s node node_modules/vitest/vitest.mjs run --no-file-parallelism --maxConcurrency=1 --testTimeout=30000 \
  tests/unit/voice-w7-provider-recovery-20261212 \
  tests/unit/voice-w7-rebook-preflight-20261212/preflight.test.ts \
  tests/unit/voice-gemini-location-ref-recovery-20261229

# E 指向上列主工作區的證據目錄。tsconfig.json 使用本次工作樹的絕對路徑。
timeout -k 20s 1200s node --max-old-space-size=4096 node_modules/typescript/bin/tsc -p "$E/tsconfig.json" --noEmit
files=(apps/api/src/modules/voice-booking/{voice-domain-tool-ports,voice-booking.repository}.ts tests/integration/voice-prepare-after-rejection-20261230/*.ts)
timeout -k 10s 480s node node_modules/eslint/bin/eslint.js --max-warnings=0 "${files[@]}"
timeout -k 10s 300s node node_modules/prettier/bin/prettier.cjs --check "${files[@]}" tests/unit/voice-prepare-after-rejection-20261230/README.md
```

以下為歷史單元命令，僅適用於仍含該重現檔的 `17e82a6` 或 `17468c0ffc`。

```bash
timeout -k 10s 420s node node_modules/vitest/vitest.mjs run --no-file-parallelism --maxConcurrency=1 --testTimeout=30000 --reporter=verbose \
  tests/unit/voice-prepare-after-rejection-20261230/passenger-count.test.ts
```
