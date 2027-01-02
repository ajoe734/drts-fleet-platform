# 司機任務清單失敗後的訂單讀取

工單 `DRIVER-TASK-FALLBACK-REQUEST-STORM-20270102` 對應 [F10 司機接單到完成行程](../01-product/drts-finish-line-20261226.md)。司機開啟當前行程時，需要讀到訂單上的上下車座標。清單降級時逐筆讀取歷史訂單，會耗盡同一端點的額度。

**每個畫面每批最多嘗試 4 次明細。批次失敗改讀 `/driver/tasks` 時，歷史任務不發明細請求。** 本機在 820 筆已完成任務後加一筆進行中、一筆待接，注入一次批次 503，任務頁的明細請求從 822 次降至 2 次。下一輪輪詢補齊 822 筆摘要。未部署或送出續約 A/B。

## 共享測試站的原始事件

[deploy-dev 53299964267，第 1 次執行，工作 165069053207](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53299964267/job/165069053207) 使用 `a0be82acdab44e0d82494c2290ba343b62835cc2`。`arrived-cancellation-journey.ts:228` 呼叫 `readDriverRoute`，15 秒內看不到兩組座標。

- 在主工作目錄 `.local/deploy-53299964267/add/results/*/safe-progress.json` 的回應順序中，索引 95、96 分別是 `task-views` 和 `tasks` 的 503，索引 98 的 `tasks` 為 200，第一筆明細在索引 100。全程共 820 個不同任務、855 次訂單 GET，其中 180 次為 200，675 次為 429。兩個清單都失敗的單次載入沒有可展開的任務，觸發逐筆讀取的是成功取得但缺少摘要的清單。
- [對照執行 53239396160](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53239396160) 使用 `0228dd9cdd493e4c67dcf91addd7d6d9ef1cffce`。同目錄 `prev.zip` 同一情境無清單 503，4 個任務、53 次訂單 GET 全為 200。
- **兩個 503 的來源未知。** 紀錄僅有角色、方法、路徑和狀態，無錯誤本文、追蹤碼或請求間的關聯。開發 VM 唯讀查詢 Cloud Logging 因需要重新驗證而退出 1。[#5065](https://github.com/ajoe734/drts-fleet-platform/pull/5065) 的 `database.service.ts` 在取得連線逾時 5 秒時可回傳 `SERVICE_DEGRADED`，但沒有該次請求的 `DATABASE_POOL_ACQUIRE_TIMEOUT` 證據，不能歸因。

## 讀取規則

- `apps/driver-app/app/index.tsx` 的 `loadWorkspaceData` 和 `app/jobs.tsx` 的 `loadTasks` 共用 `lib/task-order-summaries.ts`。批次 503 時沿用既有 `/driver/tasks` 備援。批次本身若回 429，該次停止，不再改讀舊清單。維持既有 15 秒輪詢，任務頁有緊急通知或平台邀約時為 5 秒。
- `groupOrders` 以 `orderId` 去重。依 `UnifiedDriverTaskView` 契約，批次已提供的 `orderSummary` 優先，明確的 `null` 或訂單編號不符均不補查。缺欄時，進行中任務先讀，有待接任務時至少保留一格。自營走 `getDriverTaskOrder(taskId)`，外部走 `getOrder(orderId)`，兩者共用 4 次上限，失敗也計入。若有更多未提供摘要的工作，超出上限的項目等批次恢復。
- 備援時歷史資料只從 `driver-jobs-cache.ts` 的 `getDriverJobsSnapshot` 取得，須符合當次司機、登入週期、任務、訂單與來源平台。沒有相符資料時沿用「產品待同步」等現有顯示。登入週期變更即丟棄遲到的結果，不用新身分續讀舊任務。
- 舊版 `task-views` 成功但省略 `orderSummary` 時，首頁仍需已完成的自營行程車資。先排進行中與待接任務，只有剩餘次數足夠補齊全部缺漏時，才會查詢未快取的自營已完成行程。這些請求共用同一個 4 次上限和 429 退避。任務頁與首頁的 `/driver/tasks` 備援都不啟用這項相容行為。
- 明細依序讀取。SDK 的 `ApiClientError.statusCode` 可辨認 429，未提供 `Retry-After`，因此收到 429 後立即停止同批讀取，首頁與任務頁在同一登入週期內共用 5 分鐘明細退避。批次摘要照常採用。`app/trip.tsx` 仍獨立查詢所選任務的完整訂單，保留路線版本核對。若伺服器已封鎖該端點，仍須等封鎖解除。

## PR #5075 完整 CI 失敗後的修正與複驗

Claude2 核准的上一版 `d7efa3c7107ed86c87f1fae28d65982d185c30b3` 在 [ci-integ 53309105392](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53309105392) 有兩個單元測試分片失敗。以下證據來自開發 VM，目錄為主工作目錄的 `.local/driver-task-fallback-request-storm-20270102/owner-ci-53309105392/`。前一輪隔離工作樹的本機紀錄已無法讀取，本輪從 Git 原始碼、CI 日誌及原始事件重新核對。

| 觸發情境                                                                                                        | 原始碼依據與修改位置                                                                                                           | 舊版重現與修正結果                                                                                                                                                                  | 命令、退出碼與證據                                                                                                                         | 限制                                      |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| [分片 3 的首頁通知](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53309105392/job/165093010988)   | `source-module-loader.ts` 將未註冊的 `@/` 指向管理端。首頁改用 `../lib/driver-jobs-cache` 取得同一個 `getDriverJobsCacheScope` | 原候選 4 例載入失敗，`91299b7b7e` 已讀、全部已讀、清除身分與卸載均通過                                                                                                              | Vitest `driver-workspace-receipts.test.tsx`，`before-receipts.log` 1 → `after-receipts.log` 0                                              | 保留既有載入器與斷言                      |
| [分片 2 的已完成車資](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53309105392/job/165093011033) | `loadWorkspaceData` 依 `taskFallbackMode` 傳入 `includeCompletedFares`，`loadDriverOrderSummaries` 在同一佇列排定讀取          | 原候選 `home-completed` 沒有發出請求，5 過 1 敗。`47e845a48a` 透過任務編號取得報價，6 例全過，包含外部訂單、拒絕與不可用                                                            | Vitest `driver-home-order.test.ts`，`before-home.log` 1 → `after-home.log` 0                                                               | 沿用正式首頁、SDK 與既有模擬 HTTP         |
| 只有一筆已完成任務                                                                                              | `driver-ops-instruction-screens.test.tsx` 掛載首頁並推進輪詢                                                                   | `fb9cec443d` 在成功缺欄時失敗。`47e845a48a` 在 503 降級、清單 429、成功但缺欄、成功有摘要時，明細依序為 0、0、1、0 次                                                               | `before-home-polls.log` 1 → `after-home-polls.log` 0，選跑 3 例，略過 51 例                                                                | 用模擬時鐘、原生元件及 HTTP               |
| 820 筆歷史、快取、429 與自動恢復                                                                                | `baseline.mjs` 用 `git show` 載入原版三個產品檔，沿用相同 Jobs 案例。另用 Chromium 開啟 Expo 正式畫面                          | `a0be82acda` 讀 822 次。修正後首頁及任務頁各只讀進行中與待接。下一輪首頁顯示已完成 820 趟，任務頁顯示 822 筆金額。批次持續 503 且舊清單首次 503 時，點入行程後 2.353 秒出現兩組座標 | `before-820.log` 1 → `driver-regression.log`、`after-budget.log`、`web-local.log` 0。截圖見 `home-*.png`、`jobs-*.png`、`persist-trip.png` | 本機合成資料。429 退避邊界由 SDK 測試驗證 |
| 503 來源、伺服器限流與門檻                                                                                      | `readback.py` 核對上方兩次執行，`git diff --exit-code origin/dev...HEAD -- apps/api packages tests/e2e tests/unit`             | 再次核對 855 次明細裡有 675 次 429。沒有修改服務端或既有根測試                                                                                                                      | `incident-readback.log` 0，含來源路徑、大小及 SHA-256。差異檢查 0                                                                          | 兩個 503 的伺服器原因仍未知               |
| 同版審查、CI、合併                                                                                              | 沿用 [PR #5075](https://github.com/ajoe734/drts-fleet-platform/pull/5075)                                                      | 新候選須重新獨審、完整 CI 及合併 `dev`                                                                                                                                              | 候選 SHA 由交接綁定，GitHub bus 追蹤                                                                                                       | 尚未合併                                  |

### 本輪重跑方式

開發 VM 上的程式與測試提交為 `c36a936c9aeb428d94fee206e73b53c85e41048a`，`apps/driver-app` 的 Git tree 為 `16bf044e5c1bb3135c4483f718729d98de3d8a70`。Node 22.23.2、pnpm 10.33.0、Vitest 4.1.4、Chromium 147。最初 Expo 找不到工作樹外的路由套件。指定工具重建本地依賴後，仍缺少部分已安裝套件的連結，Expo 與型別檢查分別退出 1、2。依宣告版本補回工作樹內的連結，依賴檢查、匯出和型別檢查均退出 0。見 `node-repair.log`、`missing-links.log`、`node-health.log`、`expo-ready.log` 及 `typecheck-local.log`。

在只更新本文件的 `13db7d0efafaaa21b5e0911cfe05efd6bbb3095a` 上複驗，司機端 Git tree 相同。相關根測試 82 例、靜態檢查、Expo 與 Chromium 均退出 0，詳 `candidate-{root,static,expo,web}.log` 和 `13db7d0efa/` 截圖。點入行程後 1.344 秒看見兩組座標，無「缺少座標」提示。

兩次三個 worker 的司機端複驗各有 1 例失敗。`driver-root-navigator.test.ts` 第一次在第 3556 行讀到空的離線定位佇列，第二次在第 2450 行讀到空的心跳任務編號。該檔單獨執行 45 例通過，完整套件以 `--maxWorkers=1` 重跑 1,740 例全過，沒有變更斷言或測試逾時。其 29 個司機端靜態相依檔案未含本次改動，間歇失敗原因未確認。詳 `candidate-driver.log`、`candidate-driver-rerun.log`（各退出 1）、`candidate-navigator.log`、`candidate-driver-serial.log`、`navigator-deps.log`（各退出 0）。

下列指令從工單工作樹執行。程式提交的司機端 67 檔 1,740 例與根目錄相關 15 檔 82 例全數通過，無略過，見 `driver-regression.log`、`root-regression.log`。lint 退出 0，見 `lint.log`。最後兩行需要本機證據目錄的腳本。`web.sh` 啟動儲存庫的靜態伺服器，使用 Playwright 攔截合成 API，退出時關閉。`baseline.mjs` 的原版測試預期因 822 次請求退出 1。

```bash
timeout 100s pnpm --filter @drts/control-plane-auth build
timeout 180s pnpm --filter @drts/driver-app typecheck
timeout 180s pnpm --filter @drts/driver-app lint
timeout 320s pnpm --filter @drts/driver-app exec vitest run --maxWorkers=3
pax=tests/unit/pax-review-shared-order-demo-20261015
timeout 360s pnpm exec vitest run --maxWorkers=2 tests/unit/notice-flags-canonical-delivery-flow-20261015 tests/unit/driver-order-list-summary-20261017 "$pax"/driver-{home-order,acceptance-caller,completion-order,task-order}.test.ts
evidence=/home/lupin/workspace/drts-fleet-platform/.local/driver-task-fallback-request-storm-20270102/owner-ci-53309105392
CI=1 EXPO_NO_TELEMETRY=1 EXPO_PUBLIC_API_URL=http://127.0.0.1:43298 timeout 220s pnpm --filter @drts/driver-app exec expo export -p web --output-dir dist --max-workers 3
bash "$evidence/web.sh" old home jobs persist
timeout 95s pnpm --filter @drts/driver-app exec vitest run tests/unit/driver-ops-instruction-screens.test.tsx --config "$evidence/baseline.mjs" -t '820 past tasks'
```

Claude2 的非阻擋觀察已留在原卡。清單遭限流且無快取時，首頁可能暫時顯示沒有行程。四筆明細若各耗時約 4.5 秒，首頁下一輪更新可能捨棄前一輪結果。本輪新增首頁清單 429 檢查，登入切換由共用摘要函式測試涵蓋。

## 首次交審紀錄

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

首次交審的司機端 67 檔 1,738 例、既有摘要 3 檔 8 例、型別與 lint 均退出 0。一次外層程序以 143 結束，已另行重跑。首次瀏覽器合成訂單缺 `proofRequirements` 導致行程頁未載入，補齊正式必填欄位後重跑。前述表格保留當時的證據名稱。複驗請使用上方本輪指令及主工作目錄的紀錄。
