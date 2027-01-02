# 派遣看板開啟時，其他人讀取訂單和行程會逾時

SHARED-DEV-DISPATCH-BOARD-RECOMPUTE-20270102 影響 F01 乘客行程、F09 調度員派車和 F10 司機接單。2027-01-02 在開發 VM 重現。**同一批 3,084 筆歷史派遣，單獨讀看板的事件迴圈最長停頓從 4,731 降至 57 毫秒。** Chromium 開啟已指派看板時，同時送出的五項讀取全數回 200。未部署，未送續約 A、B。

## 觸發條件與修正

[部署驗收 53299964267](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53299964267) 的版本是 `a0be82acdab44e0d82494c2290ba343b62835cc2`。[唯讀紀錄 53306740789](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53306740789) 的三筆 364,926 B 派遣讀取分別花 5.783、5.780、6.153 秒。13:47:34.220 UTC 開始的那筆與 34.551 開始、5.852 秒後回 503 的訂單明細重疊。原檔在主目錄 `.local/deploy-53299964267/lat2/windows.json`，173,744 B，SHA-256 `4f8917802076b5c9328c3fa06cc41b1b666bef43d059019bf403f37860c14429`。紀錄只列路徑，30 天條件由看板呼叫端確認。VM 重現停頓和其他讀取受阻，舊版同發未重現 503。

- `OwnedMobilityService.listDispatchJobsForRead` 之前會讀出每筆派遣的完整訂單，逐筆執行 `listEligibleDispatchCandidates`。供車放大組 3,084 次資格計算用了 4,502 ms，其中 3,498 ms 花在 `reconcileSupplyLifecycleForAll`。兩項是巢狀計時。
- 清單仍依 `OwnedMobilityRepository.listDispatchJobsForRead` 選取與排序。V0011 的 `ops.phase1_owned_orders`、`ops.phase1_dispatch_jobs` 以狀態欄及 JSON 保存快照。現在只對進行中派遣的訂單 ID 去重後呼叫 `listOrdersForRead(ids, "open")`。已完成、取消、讀不到訂單或派遣已結束時回傳派遣副本，保留原 ETA，包括 null。資料庫未命中時不查記憶體，讀取錯誤仍傳出。
- `hasLiveDispatchEta` 對未結訂單保留 matching、reserved、queued、redispatch_required 和 assigned。後者是進行中派遣，見 `r14-approved-renewal.ts` 的 `R14_ACTIVE_OPEN_DISPATCH_JOB_STATUSES` 和 `app/dispatch/page.tsx` 的 assigned 表格。它仍不計入待派佇列。記憶體清單改用訂單 ID 對照表，與資料庫清單共用 `buildDispatchJobSnapshots`。
- `RegulatoryRegistryService.withDispatchListSupply` 只涵蓋資料庫讀取完成後的同步 map。第一個候選查詢整理全體供車，當次其餘查詢仍各自判定服務商品、授權、停派、上車地點及 ETA。離開或丟錯時由 finally 恢復原狀。沒有跨請求快取。無供車或商品停用仍沿用該筆保存值。候選明細、派車、改派與司機接受時的正式資格檢查、五秒連線上限、限流及驗收門檻均未改動。

## 入口盤點

| 呼叫端                                                                 | 處理方式                                                                                                                   |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `app/dispatch/page.tsx`、`lib/working-lists.ts`                        | `GET /api/dispatch/tasks?recentDays=30` 保留舊未結與近期結案、同單多筆及原排序。頁面先排除結案訂單，才為可見列取候選明細。 |
| `app/sos/board/page.tsx`、`app/review/page.tsx`、未帶時間窗的 SDK      | 經同一控制器與服務，完整清單保留全部歷史。SOS 對照任務，review 按訂單找最新派遣後取單筆候選，兩者都受益於服務端修正。      |
| `app/dispatch/[dispatchId]/page.tsx`、首頁                             | `orderId` 仍優先。首頁 `view=dashboard` 仍保留結案單的待派列，佇列深度不變，計算平均值時使用這些列的保存 ETA。             |
| `AssistantReadToolRegistry.listDispatchJobs`                           | 同步記憶體入口走相同快照邏輯，仍依可讀訂單過濾並遮罩。營運監控原本只讀 `listDispatchJobs("status")`，繼續不算 ETA。        |
| `listDispatchCandidates`、`listQueueEntries`、`listDriverTasksForRead` | 單筆候選需檢查當下資格，車輛排班照已提交的排隊位置及出勤計算，司機任務按訂單補資料。三者都沒有逐筆重算歷史派遣候選。       |

## VM 量測與原始紀錄

以下檔案相對於主目錄 `.local/shared-dev-dispatch-board-recompute-20270102/`。基線為上述部署版本，修正版 API 建置於 `a4a6f13a17b0667223a924e3701ad6303d83735d`，下表重跑於 `4ae661f285104d656c6cb81943075496b8c59106`，二者只差測試。最終候選用 `candidate-*` 和 `checks` 的完整 SHA 查核。

沿用[前次停頓檢查](shared-dev-web-response-stall-20270102.md)的 `verify/db.sh`、正式 150 筆遷移與 `container-memory.mjs` 日期分布，4,600 筆關閉訂單、5,060 筆派遣、4,523 筆任務。隔離 PostGIS 16-3.4。原供車有 47 輛車、7 名司機，放大組沿用前次獨審 `h/scale.sql` 的供車部分至 134 輛、730 人，未裁減訂單或派遣。兩組都測。Node 22 Alpine，API 2 vCPU、1 GiB、老生代 256 MiB、semi-space 16 MiB、連線池 6。另列 1 vCPU、512 MiB、預設 semi-space 對照。只用合成資料及本機回環網路，簡訊、地圖、付款用測試模式。

`observe.cjs` 保留正式方法的輸入和結果，用 `monitorEventLoopDelay` 每 10 ms 採樣。API 就緒後重設，客戶端讀完整個回應再取值。`<標記>-dbrec-*.jsonl` 的第二筆 `maxDelayMs` 是此區間，第一筆為啟動，清理時另取一次。下列數字單位是 ms，HTTP 耗時取自 `<標記>.log` 的 CLIENT，停頓取整輪最大值。舊版因超過 500 ms 退出 1，修正版均退出 0。

| 入口與資料                | 舊版標記、HTTP、停頓     | 修正版標記、HTTP、停頓                                | 修正版資格計算 |
| ------------------------- | ------------------------ | ----------------------------------------------------- | -------------- |
| 30 天，放大供車           | base-scaled，5015，4731  | fix-scaled，196 / 106 / 100，57                       | 0              |
| 30 天，原供車             | base-original，1268，998 | fix-original，223 / 81 / 69，82                       | 0              |
| 30 天，原供車，1 vCPU     | base-single，1900，1745  | fix-single，150 / 68 / 295，115                       | 0              |
| 無條件 5,060 筆，放大供車 | 見下表混合資料全量比對   | fix-full，235，68。fix-double 兩次同發，218 / 280，74 | 0              |

### 逐筆比對與同發

- `base-mixed.log` 和 `fix-mixed.log` 使用獨立副本，以 `verify/edge.sql` 與 `mixed.sql` 建立八筆未結訂單，並避免量測時跨過 30 天界線。七筆進行中與待派的 ETA 依回覆順序為 12、244、10、244、8、6、6。逐筆查候選，兩筆各有兩人，其餘為空。僅去除每次評估時間 `service_product_context.evaluated_at`，比較完整候選陣列的 SHA-256，包含順序。另將舊版非進行中列的 ETA 換成 PG 保存值，再比對完整有序清單雜湊。30 天 3,093 筆、全量 5,060 筆、首頁 12 筆、指定未結及結案各 2 筆都相符。歷史 ETA 與保存值不同的筆數依序由 1,415、2,298、4、0、0 全部降為零。見 `compare.mjs`、`stored.json`、`fix-verify.log`。
- `base-parallel.log` 的乘客讀回最慢 5,985 ms。`fix-parallel.log` 和 `fix-driver.log` 各三波，每波看板、訂單明細、任務與乘客兩種讀回都在第一個回應結束前送出。分別用營運身分讀全量任務、司機身分讀自己的任務及 task-views。共 33 筆 GET 全部 200，無 `DATABASE_POOL_ACQUIRE_TIMEOUT`。整波最長停頓分別 696、753 ms。單獨讀全量任務也有 707 ms，見 `fix-tasksonly.log`。此項另記原卡之後再做，500 ms 門檻單獨量測派遣清單。
- `during.sh` 用 Playwright Chromium 開真實 Next.js 的 `/dispatch?board=assigned`。API 收到 30 天派遣讀取時通知另一個客戶端，五項 GET 於 53–59 ms 後發出。訂單明細 218 ms，司機 task-views 與 tasks 各 124 筆，2,520 / 2,579 ms，乘客行程及紀錄 2,605 / 2,625 ms。皆 200，無連線池逾時。畫面可見 BRM-000005 及 244m，已取消 BRM-004599 未列入，五項候選查詢成功。整次開頁含訂單、全量司機任務及其他來源，最長停頓 542 ms。見 `during.log`、`during-{dbrec,dbweb}-*.jsonl`，退出 0。

## 檢查及重跑

| 觸發情境                                                      | 版本、命令、結果與限制                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 結案仍 matching、未結單的已結束派遣、遺失訂單、例外後再查供車 | `3915ae9214f25e0883b20310abfa24dc714300c0` 只加測試，`pnpm exec vitest run tests/unit/shared-dev-dispatch-board-recompute-20270102` 兩敗，結案 ETA 61 被改為 4。修正後兩過，退出 1 → 0，見 `red-anchor.log`、`narrow.log`。第一項合成供車，第二項使用實際 registry。                                                                         |
| 前次首頁假設與商品停用                                        | `a4a6f13a17` 的 `narrow-siblings.log`、`siblings-api.log` 各一敗。原首頁假設結案仍查供車，原停用案例以無車建立 no_supply。改驗證 3 次即時查詢與 2 筆歷史值，另用真正 matching 驗證商品停用、其他錯誤照傳。`4ae661f285` 的 `dashboard-fixed.log`、`scoped-fixed.log` 退出 0。                                                                 |
| 冷讀、記憶體未更新及同時間排序                                | `timeout -k 15 550 bash "$E/pg-tests.sh"` 走正式 repository 與交易，18 過，無略過，`postgres.log` 退出 0。                                                                                                                                                                                                                                   |
| 相關回歸                                                      | `bash "$E/regress.sh" fix` 含各命令與時限。API 13 檔 317 過，根目錄 10 檔 64 過、無 DB 時略過的 1 項已在 PG 通過，營運後台 28 檔 258 過。見 `fix-{api,root,ops}.log`。API 與後台 build、`pnpm typecheck:root`、改動的 TypeScript ESLint 與 Prettier 退出 0，見 `fix-build.log`、`ops-build.log`、`typecheck.log`、`lint.log`、`format.log`。 |
| 測量工具                                                      | 首次取摘要誤用全域 crypto，改匯入 node:crypto 後重跑，取上述有摘要的 base-original。首次瀏覽器掛載缺目錄退出 125，先建掛載點後 `browser2.log` 與 `during.log` 通過。                                                                                                                                                                         |
| 獨立審查、必要 CI、合併 dev                                   | 以原卡鎖定的 SHA 和 PR 為準，待 Claude2 及 GitHub bus 記錄。VM 檢查無法證明共用站已部署。                                                                                                                                                                                                                                                    |

在 VM 可直接執行 `timeout 25 python3 "$E/verify.py" fix` 重驗紀錄。重新量測時另建空目錄，僅沿用小型腳本，從各版本已建置的工作樹跑同一隔離範本，不切換現役工作樹。基線和修正版都先執行 `timeout 240 pnpm --filter @drts/api build`，其 prebuild 會建置 contracts 和 control-plane-auth。

```bash
set -euo pipefail
export ROOT=/home/lupin/workspace/drts-fleet-platform
export SRC="$ROOT/.local/shared-dev-web-response-stall-20270102"
src="$ROOT/.local/shared-dev-dispatch-board-recompute-20270102"
E=$(mktemp -d "$ROOT/.local/dispatch-check-XXXXXXXX")
export E
cp "$src"/*.{sh,mjs,cjs,py,sql} "$E/"
trap 'if test -s "$E/pg.id"; then docker rm -fv "$(cat "$E/pg.id")"; fi' EXIT
timeout -k 10 340 bash "$SRC/verify/db.sh"
MODE=prepare DB_TEMPLATE=stall timeout -k 10 150 bash "$E/round.sh" prepare 2 1024 16
timeout 60 bash "$E/template.sh"
pg=$(cat "$E/pg.id")
docker exec -i "$pg" psql -U postgres -d mixed -v ON_ERROR_STOP=1 < "$E/mixed.sql"
docker exec "$pg" psql -U postgres -d mixed -Atc "SELECT json_object_agg(dispatch_job_id, record->'latestEtaMinutes') FROM ops.phase1_dispatch_jobs" > "$E/stored.json"
# 在基線建置跑，預期超過門檻，退出 1
bash "$E/check.sh" base-scaled timeout 150 bash "$E/round.sh" base-scaled 2 1024 16 || test "$?" = 1
bash "$E/suite.sh" base mixed
# 在修正版建置跑，沿用上面的 E
bash "$E/suite.sh" fix scaled original single full double mixed parallel driver tasksonly
timeout 25 python3 "$E/verify.py" fix
DRTS_CANDIDATE_SHA=$(git rev-parse HEAD) timeout 370 pnpm --filter @drts/ops-console-web build
DB_TEMPLATE=mixed timeout -k 15 225 bash "$E/during.sh" during 2 1024 16
```
