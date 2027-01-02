# 司機任務清單失敗後的訂單讀取

工單 `DRIVER-TASK-FALLBACK-REQUEST-STORM-20270102` 對應 [F10 司機接單到完成行程](../01-product/drts-finish-line-20261226.md)。司機開啟當前行程時，需要讀到訂單上的上下車座標。清單降級時逐筆讀取歷史訂單，會耗盡同一端點的額度。

**修正後，每個畫面每批最多嘗試 4 次明細，歷史任務不發明細請求。** 本機在 820 筆已完成任務後加一筆進行中、一筆待接，注入一次批次 503，任務頁的明細請求從 822 次降至 2 次。下一輪輪詢補齊 822 筆摘要。未部署或送出續約 A/B。

## 共享測試站的原始事件

[deploy-dev 53299964267，第 1 次執行，工作 165069053207](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53299964267/job/165069053207) 使用 `a0be82acdab44e0d82494c2290ba343b62835cc2`。`arrived-cancellation-journey.ts:228` 呼叫 `readDriverRoute`，15 秒內看不到兩組座標。

- 在主工作目錄 `.local/deploy-53299964267/add/results/*/safe-progress.json` 的回應順序中，索引 95、96 分別是 `task-views` 和 `tasks` 的 503，索引 98 的 `tasks` 為 200，第一筆明細在索引 100。全程共 820 個不同任務、855 次訂單 GET，其中 180 次為 200，675 次為 429。兩個清單都失敗的單次載入沒有可展開的任務，觸發逐筆讀取的是成功取得但缺少摘要的清單。
- [對照執行 53239396160](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53239396160) 使用 `0228dd9cdd493e4c67dcf91addd7d6d9ef1cffce`。同目錄 `prev.zip` 同一情境無清單 503，4 個任務、53 次訂單 GET 全為 200。
- **兩個 503 的來源未知。** 紀錄僅有角色、方法、路徑和狀態，無錯誤本文、追蹤碼或請求間的關聯。開發 VM 唯讀查詢 Cloud Logging 因需要重新驗證而退出 1。[#5065](https://github.com/ajoe734/drts-fleet-platform/pull/5065) 的 `database.service.ts` 在取得連線逾時 5 秒時可回傳 `SERVICE_DEGRADED`，但沒有該次請求的 `DATABASE_POOL_ACQUIRE_TIMEOUT` 證據，不能歸因。

## 讀取規則

- `apps/driver-app/app/index.tsx` 的 `loadWorkspaceData` 和 `app/jobs.tsx` 的 `loadTasks` 共用 `lib/task-order-summaries.ts`。批次 503 時沿用既有 `/driver/tasks` 備援。批次本身若回 429，該次停止，不再改讀舊清單。維持既有 15 秒輪詢，任務頁有緊急通知或平台邀約時為 5 秒。
- `groupOrders` 以 `orderId` 去重。依 `UnifiedDriverTaskView` 契約，批次已提供的 `orderSummary` 優先，明確的 `null` 或訂單編號不符均不補查。缺欄時，進行中任務先讀，有待接任務時至少保留一格。自營走 `getDriverTaskOrder(taskId)`，外部走 `getOrder(orderId)`，兩者共用 4 次上限，失敗也計入。若有更多未提供摘要的工作，超出上限的項目等批次恢復。
- 歷史資料只從 `driver-jobs-cache.ts` 的 `getDriverJobsSnapshot` 取得，須符合當次司機、登入週期、任務、訂單與來源平台。沒有相符資料時沿用「產品待同步」等現有顯示。登入週期變更即丟棄遲到的結果，不用新身分續讀舊任務。
- 明細依序讀取。SDK 的 `ApiClientError.statusCode` 可辨認 429，未提供 `Retry-After`，因此收到 429 後立即停止同批讀取，首頁與任務頁在同一登入週期內共用 5 分鐘明細退避。批次摘要照常採用。`app/trip.tsx` 仍獨立查詢所選任務的完整訂單，保留路線版本核對。若伺服器已封鎖該端點，仍須等封鎖解除。

## 驗收紀錄

開發 VM 使用 Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4。舊版為上述 `a0be82acda`，只加入回歸測試的提交為 `052f6236d48181e8a7c0607add6de60945f88b1b`。修正版為 `878926c593ab72a000b87e17a60b9ca691ae2b2a`，`apps/driver-app` 的 Git tree 為 `4dc9743bd03fa51a6d47b79d5693002828a3f56b`。下列檔名相對於本工單工作樹的 `.local/driver-task-fallback-request-storm-20270102/`。交接前另按儲存庫的 Prettier 格式化首頁，司機端 Git tree 為 `457049140dc258882b8cb97523b436c8d10f2290`。正式候選 SHA 由交接紀錄綁定，最後複驗的版本與結果見 `candidate-*.log`。

| 觸發情境或驗收項           | 原始碼與檢查                                                                              | 原始結果與修正結果                                                                                                                                                       | 退出碼與證據                                                                                | 限制                           |
| -------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- | ------------------------------ |
| 820 筆歷史任務、一次 503   | Jobs 正式畫面、SDK、`loadDriverOrderSummaries`                                            | 舊版讀 822 次，修正版只讀進行中及待接各一次。另測 0、820、8,200 筆歷史加多筆未結案，均最多 4 次                                                                          | 舊版 1，`baseline-jobs.log`。新版 0，`scope-priority-after.log`                             | HTTP 由測試提供                |
| 快取、待接優先及切換帳號   | `summarySource`、`getDriverJobsSnapshot`、登入週期                                        | 中間版本 `a20badc751` 讓同步失敗項目擠掉待接項目，最後一次回應也可能在登出後返回。修正後均通過，跨身分、跨任務、跨平台與明確缺值均不取舊資料                             | 1 → 0，`scope-priority-before.log`、`scope-priority-after.log`                              | 使用記憶體快取                 |
| 429                        | SDK 實際解析 HTTP 429，Jobs 與摘要函式                                                    | 清單 429 不轉舊端點。明細第 2 次回 429 就停止，299,999 毫秒仍不補查，第 300,000 毫秒可再讀。期間批次結果可用                                                             | 0，`scope-priority-after.log`                                                               | 模擬時鐘，未對站上施壓         |
| 自動恢復與上下車座標       | Expo 網頁、Chromium 147、Playwright 點選任務列                                            | 首頁與任務頁各只補查 2 筆。下一輪任務頁顯示 822 筆金額，點選後約 1.7 秒看到兩組座標。另測 `task-views` 持續 503、`tasks` 首次 503，不等恢復就點選，約 2.2 秒看到兩組座標 | 0，`browser-verified.log`、`browser-immediate.log`、`jobs-*.png`、`home-*.png`、`trip*.png` | 本機合成資料，未重跑共享站旅程 |
| 兩個清單 503 的原因        | 原始工作紀錄、`safe-progress.json` 與對照壓縮檔                                           | 已核對請求數及失敗位置。伺服器原因未知                                                                                                                                   | 讀取 0，`incident-readback.log` 含來源路徑、長度和 SHA-256。雲端查詢 1，`cloud-503.log`     | 缺少對應的伺服器診斷           |
| 限流及門檻不變             | `getDriverTaskOrder` 的 `READ_HEAVY_RATE_LIMIT`、`GLOBAL_RATE_LIMIT` 與 `readDriverRoute` | 維持每分鐘 180 次、封鎖 5 分鐘、座標檢查 15 秒                                                                                                                           | 0，`git diff --exit-code a0be82acda HEAD -- apps/api tests/e2e`                             | 僅核對差異                     |
| 同候選獨審、必要 CI 與合併 | 草稿 PR 指向 `dev`                                                                        | 交 Claude2 審查相同 SHA，通過後由 GitHub bus 啟動完整 CI 並記錄合併                                                                                                      | 待候選流程回寫                                                                              | 草稿快速檢查不計入             |

## 重跑

從儲存庫根目錄執行。窄範圍檢查只選 10 例，略過的 51 例包含在完整司機端檢查中。畫面測試替換原生元件、儲存與 HTTP 邊界，使用正式 Jobs、輪詢與 API client。瀏覽器使用正式 Expo 匯出及靜態伺服器，Playwright 攔截 API，使用合成登入資料與訂單。測完關閉瀏覽器與伺服器。

```bash
timeout 90s pnpm --filter @drts/driver-app exec vitest run tests/unit/task-order-summaries.test.ts tests/unit/driver-ops-instruction-screens.test.tsx -t 'driver order summary fallback|820 past tasks|task-views 429'
timeout 300s pnpm --filter @drts/driver-app exec vitest run --maxWorkers=4
timeout 90s pnpm --filter @drts/control-plane-auth build
timeout 120s pnpm exec vitest run tests/unit/driver-order-list-summary-20261017 --maxWorkers=2
timeout 140s pnpm --filter @drts/driver-app typecheck
timeout 180s pnpm --filter @drts/driver-app lint
```

完整司機端 67 檔 1,738 例、既有摘要 3 檔 8 例、型別與 lint 均退出 0。見 `driver-all.log`、`root-suite.log`、`typecheck-local.log`、`lint.log`。一次外層程序以 143 結束，已另行重跑並讀取完整退出碼。

本機 Expo 最初找不到套件，已用指定修復工具重建工作樹本機依賴及缺少的套件連結。瀏覽器首輪合成訂單缺 `proofRequirements` 導致行程頁未載入，補齊正式必填欄位後重跑。未調整產品門檻。成功匯出記錄在 `web-export-local.log`。以下指令需有上述本機證據目錄內的 `browser.cjs`，可攜回歸案例則在 `apps/driver-app/tests/unit/`。

```bash
export CI=1 EXPO_NO_TELEMETRY=1 EXPO_PUBLIC_API_URL=http://127.0.0.1:43197
timeout 220s pnpm --filter @drts/driver-app exec expo export -p web --output-dir dist --max-workers 3
(
  set -e
  DRIVER_WEB_STATIC_PORT=43197 node tests/e2e/system-remediation/sr-driver-web-001/driver-web-static-server.mjs &
  server=$!
  trap 'kill "$server" 2>/dev/null || true; wait "$server" 2>/dev/null || true' EXIT
  probe=.local/driver-task-fallback-request-storm-20270102/browser.cjs
  timeout 75s node "$probe"
  IMMEDIATE=1 timeout 60s node "$probe"
)
```
