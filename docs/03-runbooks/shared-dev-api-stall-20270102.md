# 共用測試站 API 間歇停頓

**SHARED-DEV-API-STALL-20270102** 影響乘客預約、取消與車隊首頁，也阻斷多輪部署驗收。這是部署阻斷與產品操作問題。本次只讀取測試站歷史紀錄並在本機施加負載。尚未部署候選，站上改善幅度未知。

## 結論與處置

兩波首頁各送出 14 項讀取，第一波逾時後 API 仍在處理。第二波連不查資料庫的健康檢查也要等 7.745 秒。**本機可重現的共同瓶頸是單一 API 執行個體同時處理多份大清單時，Node 忙於同步計算、轉換資料與回收記憶體，連線也在排隊。** 同樣 6 條連線、每輪 30 個 HTTP 請求，兩波相隔約 8.23 秒的最慢請求由 18.188 秒降至 5.922 秒。同時送出兩波的三輪修正版最慢 12.939 秒，全數成功。

**三波同發已會出現 503。** Claude2 在開發 VM 以相同修正參數測試 `817879ad38`，其中一輪 45 筆請求有 2 筆 HTTP 503，共 5 次取得連線逾時，見主目錄 `.local/review-shared-dev-api-stall-20270102/rounds.log` 的 `cand3w`。

乘客站 OTP、取消與取消後讀回則有另一段延遲。同時段同路徑 API 各只用 0.053 至 0.062 秒，無法把乘客站的 15 至 17 秒歸到這三次 API 查詢。這段延遲仍未解決，由 `SHARED-DEV-WEB-RESPONSE-STALL-20270102` 追查。雲端是否發生連線池排隊、鎖等待、慢 SQL 或長交易仍未知。發布後須看同版兩套驗收與各站耗時，才能判定使用者遇到的停頓有沒有解除。

- `.github/workflows/deploy-dev.yml` 的 **Deploy — api** 明定 2 vCPU、1 GiB，沿用 `apps/api/Dockerfile` 的 Node 入口與老生代上限 256 MiB，另設 `--max-semi-space-size=16`。增加新生代空間與回收時可用 CPU。單一常駐執行個體、資料庫上限 6、付款環境、授權、驗收並行和逾時均維持原值。兩個通知服務 `OpsDispatchEventsService` 和 `OwnedMobilityTaskEventsService` 若都已連上，各自長持一條 `LISTEN`，剩四條供查詢使用。
- **成本與回復**　常駐且不節流，啟用後要多用區域 CPU 配額，可能提高費用。未查得可用額度或實際帳單。若需回復，由發布主控經既有流程回到核准的前版。Cloud Run 會保留先前設定，回復時要核對 CPU、記憶體與命令覆寫均已還原。
- `apps/api/src/common/db/database.service.ts` 對共用 API 的新建池設 `connectionTimeoutMillis=5000`，外部注入池若已有正值則保留。使用 pg-pool 自身的計時與移除等候者機制。取得失敗經 `query`、`connect`、外層 `withTransaction` 送出 HTTP 503，`error.code=SERVICE_DEGRADED`、`error.details.reason=DATABASE_POOL_ACQUIRE_TIMEOUT`，保留可重試分類。這不會自動重送。個別上層如付款 repository 仍可包裝原本的錯誤。
- 只轉換 pg-pool 3.13.0 兩種未帶錯誤碼的取得逾時。SQLSTATE、已取得連線的 SQL、巢狀交易共用的 client、savepoint、回滾與歸還邏輯維持原行為。5 秒約束單次等候，事件迴圈壅塞會延後計時器，整筆 HTTP 也可能有多次取得。未改 production 部署設定。

## 測試站唯讀查詢

[ci-integ 53247082426](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53247082426) 的 `readonly-dev-request-latency` 在分支 SHA `0a4c649ff0bda102b30805012cac5727e328e316` 讀取六個時窗。[去識別化附件 18443819348](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53247082426/artifacts/18443819348) 的 `windows.json` 共 2,502 筆，SHA-256 為 `77908a0df19b2e62aac5d67f8ea3a7a2c775b2a2af26d78955f398ddb7bcb6dd`。這是讀取工具的版本，下表列出當時的部署或驗收版本。

以已推送、含此工作流程的分支為例。先對照 GitHub 的 `DEV_GCP_PROJECT_ID` 與 `DEV_GCP_REGION`，只接受 `drts-dev-devcc-20260825`、`us-central1`。不要開啟其他選用操作。這項診斷不會跳過原本的 CI。

```bash
branch=$(git branch --show-current)
sha=$(git rev-parse HEAD)
test "$(git ls-remote origin "refs/heads/$branch" | cut -f1)" = "$sha" || exit 1
windows='[{"services":["api","passenger","ops","admin"],"start":"2027-01-02T03:18:45Z","end":"2027-01-02T03:21:45Z"}]'
gh workflow run ci-integ.yml --ref "$branch" -f ref="$sha" -f readonly_dev_request_latency="$windows"
# 工作完成後，以本次輸出取得的 run ID 下載
gh run download "$run_id" -n "dev-request-latency-$run_id" -D ".local/dev-request-latency-$run_id"
```

工作流程在取得部署身分前核對完整 SHA、實際 checkout、目標及全部時窗。輸入為 1 至 6 段 UTC 整秒區間，含起點、不含終點，每段最長 180 秒。每段服務選自 `api`、`passenger`、`ops`、`admin`。只用 `gcloud logging read` 讀指定 Cloud Run 的請求與系統啟動紀錄。每段超過 2,000 筆、原始回覆超過 8 MiB、失敗或逾時則整批失敗，縮短時窗再查。空陣列表示沒有相符紀錄。

附件保留 14 天，按時窗及服務分組。僅輸出時間、方法、固定路徑或模板、狀態、耗時，以及啟動時間和有限種類的原因。其他路徑一律 `OTHER`。不保存完整 URL、查詢參數、ID、IP、憑證、內容、原始訊息與程序錯誤。比對只靠時間、方法、路徑模板與狀態，無法跨服務逐筆追蹤。長連線 `/api/ops/dispatch-events` 的存續時間另計。

### 六個時窗的觀察

時間皆為 UTC，下表各起點往後讀 180 秒。前四窗查四個服務，最後兩窗查 API、車隊站、平台管理站。六窗均未見 API 啟動紀錄。

| 原 run 與站上版本          | 起點                | 慢請求及同窗對照                                                                                                                                                           | 能判定的原因類別                                                                                                 |
| -------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| 53239396160 · `0228dd9cdd` | 2027-01-02 03:18:45 | 03:20:19.810 乘客站 POST `/api/passenger-app/review-demo/otp` 201 用 17.031 秒，API 03:20:19.868 的 201 用 0.062 秒。車隊站兩次 GET `/dashboard` 用 6.137、6.132 秒。      | 首頁大量 API 請求重疊，乘客站與 API 間另有未解時差。未見啟動。                                                   |
| 53197480563 · `f0ce90e58b` | 2027-01-01 21:05:15 | 21:06:38.637 與 21:06:45.788 乘客站 GET `/api/passenger-app/me` 用 7.111、12.345 秒，API 用 7.090、0.390 秒。車隊首頁達 29.873 秒。                                        | API 與網站皆有慢讀。綁卡等候的 15 秒內找不到相符的 POST `/api/passenger-app/payment-methods`，綁卡本身原因未知。 |
| 53103444823 · `d7f2704cd1` | 2027-01-01 07:27:40 | 07:29:14.644 乘客站 POST `/api/passenger-app/rides/:id/cancel` 201 用 15.127 秒，API 07:29:14.671 用 0.057 秒。同期 API GET `/api/dispatch/tasks` 用 10.415 秒。           | 乘客站與 API 間有時差，無啟動證據。                                                                              |
| 52947550071 · `684f24d8be` | 2026-12-31 10:57:45 | 10:59:14.471 乘客站 GET `/api/passenger-app/review-demo/rides/:id/record` 200 用 15.537 秒，API 10:59:14.492 用 0.053 秒。同期 API GET `/api/dispatch/tasks` 用 6.870 秒。 | 讀回與取消出現相同的時差，位置未知。                                                                             |
| 53220450124 · `f0ce90e58b` | 2027-01-02 00:06:00 | 00:07:35.295 車隊站 GET `/dashboard` 200 用 33.765 秒。00:07:35.377 車隊站 AUTOSCALING。API GET `/api/reports/jobs` 用 27.915 秒、`/api/orders` 用 20.072 秒。             | 車隊站冷啟動和 API 慢讀並存。                                                                                    |
| 53225175233 · `f0ce90e58b` | 2027-01-02 00:49:00 | 00:50:26.986 車隊站 GET `/dashboard` 200 用 31.477 秒。00:50:27.022 車隊站 AUTOSCALING。API GET `/api/operational-observability` 用 12.516 秒。                            | 車隊站冷啟動和後端慢讀，剩餘時間未知。                                                                           |

第一窗的兩波 API 讀取始於 03:19:40.425 和 03:19:48.656。GET `/api/driver/tasks` 用 42.517 秒、`/api/regulatory-registry/drivers` 用 43.397 秒、`/api/dispatch/tasks` 用 38.937 秒、`/api/complaints` 用 46.753 秒。第二波的 `/api/health`、`/api/auth/session`、`/api/identity/context` 在 03:19:56.408 至 .414 一起結束。健康檢查在 `apps/api/src/main.ts` 直接回應，這種停頓不能只用等待 SQL 解釋。

另有三筆車隊站 GET 於 03:20:15.570 至 .573 開始，03:20:36.78 左右一起結束，接近 OTP 完成的 03:20:36.841。`apps/passenger-app-web/app/api/passenger-app/[...path]/route.ts` 的 `forward` 含上游授權、轉送與回應處理。僅有請求總耗時，無法區分平台排隊、跨服務傳送與站內處理。

## 本機對照與驗收紀錄

2027-01-02 在開發 VM，以 PostGIS 16-3.4 和 `operations/database/db-apply.sh` 套用官方遷移，`admin.schema_migrations` 有 150 筆。沿用 `tests/unit/api-bounded-report-memory-20261231/container-memory.mjs` 的合成資料與 `seedSql()`。保留 4,600 訂單、5,060 派遣工作、4,523 任務、40 車、360 客訴、60 報表，把起日由 4 月 5 日移至 11 月 16 日，末日維持 12 月 31 日，讓近 30 天有較多資料。原分布的基準最慢 14.616 秒，未超標。合成分布無法代表站上每筆資料，滾動視窗也會隨當下時間移動。

以 Node 22.24.0 Alpine 跑編譯後的正式 API，一個容器、無 swap、池上限 6、兩個通知服務照常啟動。依 `apps/ops-console-web/app/dashboard/page.tsx` 的 `Promise.all` 與 `lib/working-lists.ts` 各發 14 個 GET，每波加一筆在起跑後 750 毫秒送出的測試 OTP。兩版的注入時間相同，沒有重試。測量到讀完回應本文為止，單筆達 15 秒或非預期狀態即失敗。地圖及簡訊使用測試替身。直接呼叫 API，沒有經過網站代理或瀏覽器。

| 版本與條件                                     |    波距 |           單筆最慢（秒） | 最長取得連線耗時（秒） |        回收累計（秒） |    退出碼 |
| ---------------------------------------------- | ------: | -----------------------: | ---------------------: | --------------------: | --------: |
| 舊版，1 vCPU、512 MiB                          |       0 |                   17.863 |                  5.308 |                 4.159 |         1 |
| 舊版複驗                                       |       0 |                   18.230 |                  4.759 |                 4.248 |         1 |
| 修正版，2 vCPU、1 GiB、semi-space 16 MiB，三輪 |       0 | 11.203 / 12.939 / 10.605 |  3.344 / 4.224 / 3.308 | 0.807 / 0.868 / 0.745 | 0 / 0 / 0 |
| 舊版複驗                                       | 8.23 秒 |                   18.188 |                  3.217 |                 3.848 |         1 |
| 修正版                                         | 8.23 秒 |                    5.922 |                  1.275 |                 0.874 |         0 |

- 每輪都收到 28 筆 200 和 2 筆 201。舊版逾時的是訂單與司機任務，含約 13.37 MB 的訂單、7.83 MB 的任務。兩次 OTP 在最慢的舊版同發複驗分別為 13.416、13.549 秒，未重現雲端乘客站的 17 秒。只擴至 2 vCPU、1 GiB 且沿用預設新生代的一輪仍達 15.604 秒。單輪耗時受 VM 負載影響。
- `measure.cjs` 用 `perf_hooks` 觀測回收與事件迴圈，包裝真正的 `Pool.connect` 計時，含排程等待。第一輪舊版事件迴圈最高延遲 2.349 秒，池曾有 19 個等候者。修正版仍有排隊，事件迴圈最高延遲也曾達 4.222 秒。各項耗時有重疊，不能相加。
- 舊版另以主機 Node 22.23.2 單核取樣，含啟動的 6,151 個樣本中 1,576 個在 GC，1,022 個在 `OperationalObservabilityService.getSnapshot` 呼叫樹內。`OwnedMobilityService.listDispatchJobs` 逐筆呼叫 `buildDispatchJobSnapshot`，後續經 `getEligibleCandidates` 進入 `reconcileSupplyLifecycleForAll`。清單轉換 `deepToSnakeCase` 也佔用主執行緒。本次保留查詢、派遣資格與回應內容，著手降低每波的回收成本，另限制取連線的等待。

### 版本與證據

下表保留首輪任務工作樹 `.local/shared-dev-api-stall-20270102/` 的檔名，該工作樹的原始紀錄已無法取用。雲端附件與下方隔離重跑程序仍可供核對，獨審與退修證據均在專案主目錄的 `.local/`。舊版 `0a4c649ff0` 的 API 與 `0228dd9cdd493e4c67dcf91addd7d6d9ef1cffce` 一致。修正連線版為 `b68b4390ba9d232e66bf99030c3fdf72ca63e0b4`，啟動參數版為 `d57fe1ffbe1dd1629333b438fdd5b7bf30ee664c`，含 CI 檢查的驗證版為 `02376ab967390f750f4352867a7a67574d6430f9`。後兩版沒有再改 API 來源。

| 驗收項或觸發情境     | 修改位置與判據                                                                                                                         | 舊版與結果                                                                                                                                                                      | 命令、退出碼與證據                                                                                                                                                                                    | 尚待驗證                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 多次部署驗收逾時     | `ci-integ.yml` 的唯讀診斷與 `read-dev-request-latency.py`                                                                              | 以上六窗，無新產品請求                                                                                                                                                          | 上述手動工作流程的讀取工作成功，`windows-input.json`、`windows.json`                                                                                                                                  | 站內各段計時、資料庫內部等待未知                                                                |
| 並行首頁讀取         | `deploy-dev.yml` 的 API 資源及啟動參數                                                                                                 | 舊版 3 輪超標，驗證版 4 輪皆過                                                                                                                                                  | 下節程序與上表退出碼，`dense-base.json`、`base-verify-*.json`、`verified-*.json`、`profile/`                                                                                                          | 僅本機，無法推算站上保證值                                                                      |
| 池滿、交還與交易     | `DatabaseService`、`PassengerOtpRepository.transaction`、`PassengerBookingRepository.listBookingHistories`、`SnakeCaseExceptionFilter` | 持有 6 條 16 秒，14 個等候操作舊版 16,010–16,023 ms 才執行。連線修正版全在 5,002–5,012 ms 回指定 503，等候及遲到的回呼皆為 0。之後 6 組巢狀交易、回滾與查詢恢復，除零保留 22012 | `timeout 40 node "$d/checkout.cjs"`，退出 1 → 0，`checkout-{old,fixed}.txt`。驗證版另實跑 CI 的 `Verify bounded API checkout` 步驟退出 0                                                              | 本機另用不回應的 TCP 連線模擬握手，5,011 ms 回同一 503，見 `handshake.txt`                      |
| 診斷資料外洩與越界   | `tools/ci/test_read_dev_request_latency.py` 只替換 gcloud 程序，驗證實際 CLI、標準輸出、錯誤與附件                                     | 合法、畸形 URL、私人識別字、查詢字串、憑證、錯誤、超界與截斷反例均過                                                                                                            | 驗證版 `python3 -m unittest tools/ci/test_read_dev_request_latency.py tools/ci/test_read_dev_fleet_document_failure_log.py`，119 項，退出 0，`redaction.log`                                          | 沒有讀取應用程式原始日誌                                                                        |
| 部署與資料庫回歸     | 在環境變數加入 `NODE_OPTIONS` 會破壞付款設定測試，改由 `--command`、`--args` 明定                                                      | 連線修正版部署組 6 項失敗。另在壓測資料庫併跑時報表 3 項與結束 hook 逾時。改用依遷移建立的獨立空庫，測試時限未改                                                                | 驗證版 `pnpm exec vitest run` 10 檔 165 項、`pnpm --filter @drts/api exec vitest run` 3 檔 22 項，退出 0。見 `deploy-tests.log`、`deploy-regression.txt`、`clean-regression.txt`、`pg-regression.log` | 完整 CI 待同候選核准                                                                            |
| 獨審、合併與站上驗收 | 原候選交付流程                                                                                                                         | 尚未合併或部署                                                                                                                                                                  | 驗證版工作流程測試 45 項、Python 測試收錄、API typecheck、ESLint、Prettier 均退出 0，見 `workflows.log`、`coverage.log`、`typecheck.log`、`lint.log`、`prettier.log`                                  | Claude2 核准後跑同 SHA 必要 CI，合併 dev。由發布主控部署，同版重跑兩套部署後驗收與供車續約 A、B |

### F17 報表匯出與證據治理復原（驗收 3）

Claude2 退回 [PR #5065](https://github.com/ajoe734/drts-fleet-platform/pull/5065) 的 `817879ad386ac9e6e260c7f53e14a210e97644e3`。當 `AuditLogRepository.append` 在送出 INSERT 前等不到連線，治理服務會把這次寫入列入待確認清單。復原時永遠讀不到該列，法律保全、刪除例外與報表存取就持續回 `EVIDENCE_GOVERNANCE_UNAVAILABLE`。

修正版 `cc3e574a72eb4cb234561852b7d6b9b2e6188aca` 在 `audit-notification.service.ts` 的 `isDefinitePreCommitWriteRejection` 只新增一種確定未寫入的情況。必須是 `ApiRequestError`、HTTP 503、`code=SERVICE_DEGRADED` 且 `error.details.reason=DATABASE_POOL_ACQUIRE_TIMEOUT`。原寫入仍失敗，不自動重送。其他 503 或 COMMIT 回覆不明時，仍須讀到權威稽核列才解除限制。

在開發 VM 使用 Node 22.23.2、PostGIS 16-3.4 與 150 筆正式遷移。主目錄 `.local/shared-dev-api-stall-20270102/governance-recheck/` 內的 `README.md` 記錄建置步驟與完整命令。從待測工作樹建置 API 後，將 `probe_dir` 指向該目錄的絕對路徑，執行 `timeout -k 10 260 bash "$probe_dir/probe.sh"`。前後兩版使用相同探針，結果見 `817879ad38-20270102T051414Z.log`（退出 1）和 `cc3e574a72-20270102T052346Z.log`（退出 0）。

| 觸發情境                                         | 實際入口                                                                                           | 退修版 → 修正版                                                                                                | 驗證與限制                                                                                                                          |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 6 條連線全持有 6 秒                              | `placeEvidenceLegalHold` 經 `commitEvidenceGovernanceLog`、`recordAuditLogAsync`、`recordAuditLog` | 池恢復後每入口強制復原 0/3 → 3/3。修正後各在 5,002–5,004 ms 遇到指定 503，無遲到寫入，重送後清單與資料庫各一筆 | 同步入口觀察背景 append 的拒絕。報表用的 `getEvidenceSubjectGovernance` 可讀，保全後 `deletionSuppressed` 轉為 true。探針未下載檔案 |
| 另種 reason、另種 code 的 503 或 COMMIT 回覆中斷 | 同三入口，共九例                                                                                   | 兩版皆在交易提交前拒絕清單與報表查詢，提交後復原且保留保全                                                     | 只模擬 repository 回覆，INSERT、延遲提交與復原查詢走真實 PostgreSQL                                                                 |
| 法律保全與刪除例外寫入                           | `audit-notification.service.test.ts`，以測試替身模擬連線池                                         | 僅加測試的 `9c11e5225b` 有 12 項復原失敗、18 項反例通過 → 30 項全過                                            | `*-focused.log`（退出 1 → 0）。修正版 API 與根目錄相關回歸 358 + 16 項全過，見 `cc3e574a72-*-regression.log`（退出 0）              |

### 在隔離環境重跑

在 Linux、Docker、Node 22 與已備妥 pnpm 工作區套件的環境，從待測版本根目錄先執行 `timeout 120 pnpm --filter @drts/control-plane-auth build` 及 `timeout 180 pnpm --filter @drts/api build`。下段存為 `.local/stall-check.sh`，從根目錄執行 `timeout -k 20 470 bash .local/stall-check.sh`。測舊版時要先建置舊版，另設 `BASE=1` 選擇舊容器參數。兩版可加 `GAP=8230`。新建具獨立網路空間的資料庫，不使用外部連線資訊或站上資料，退出即清除。日期相對執行日平移。PostGIS 映像缺 Python 時 `db-common.sh` 解析密碼會警告，psql 直接使用完整的本機 URL，須確認 150 筆遷移全部完成。

此獨立版使用同一組 API 路徑與負載，不裝計時探針。在驗證版執行退出 0，30 筆皆成功，最慢 9.157 秒，見 `recipe.log`。上表帶探針的原始測試使用本機 loopback，指令為 `CPUS=2 MEM=1024 timeout -k 12 105 node "$d/dashboard.mjs" verified-1 256 2 0 3 16`，其中 `d=.local/shared-dev-api-stall-20270102`。複驗舊版以 `recheck.mjs` 唯讀掛載從舊 SHA 編譯的唯一異動模組，使用 1 vCPU、512 MiB 與原始啟動參數。

```bash
set -euo pipefail
pg=$(docker run -d --network none -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=stall \
  -v "$PWD/infra/migrations:/work/infra/migrations:ro" \
  -v "$PWD/operations/database:/work/operations/database:ro" postgis/postgis:16-3.4)
api=
trap 'docker rm -fv ${api:+"$api"} "$pg" >/dev/null' EXIT
db=postgresql://postgres:postgres@127.0.0.1:5432/stall
timeout 60 docker exec "$pg" bash -c 'until pg_isready -h 127.0.0.1 -U postgres -d stall -q; do sleep 1; done'
timeout 200 docker exec -e DATABASE_URL="$db" "$pg" bash /work/operations/database/db-apply.sh
fixture=tests/unit/api-bounded-report-memory-20261231/container-memory.mjs
(
  sed -n '1,/^\/\/ ---.*environment$/p' "$fixture" |
    sed "s/2026-04-05T/$(date -u -d '47 days ago' +%F)T/;s/const SERVICE_DATE = .*/const SERVICE_DATE = \"$(date -u -d '2 days ago' +%F)\";/"
  echo 'process.stdout.write(seedSql())'
) | timeout 60 node --input-type=module | timeout 90 docker exec -i "$pg" psql -U postgres -d stall -v ON_ERROR_STOP=1

store=$(realpath "$(realpath apps/api/node_modules/pg)/../../..")
test "$(basename "$store")" = .pnpm
mounts=()
for path in "$store" "$PWD"/apps/api/{dist,node_modules,package.json} "$PWD"/packages/{contracts,control-plane-auth}; do
  mounts+=(-v "$path:$path:ro")
done
cpu=2 mem=1024m young=(--max-semi-space-size=16)
if [[ ${BASE:-0} == 1 ]]; then cpu=1 mem=512m young=(); fi
api=$(docker run -d --network "container:$pg" --cpus "$cpu" --memory "$mem" --memory-swap "$mem" \
  "${mounts[@]}" -w "$PWD" -e DATABASE_URL="$db" -e DATABASE_POOL_MAX=6 \
  -e API_HOST=127.0.0.1 -e API_PORT=3001 -e AUTH_MODE=explicit -e DRTS_ENV=development -e NODE_ENV=production \
  -e JWT_ISSUER=drts-local -e JWT_AUDIENCE=drts-api -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e PASSENGER_OTP_PEPPER="$(openssl rand -hex 32)" -e CONTROLLED_DOWNLOAD_SIGNING_SECRET="$(openssl rand -hex 32)" \
  -e PAX_REVIEW_DEMO_ENABLED=true -e REPORTING_SNAPSHOT_SCHEDULER_ENABLED=false \
  -e MAP_PROVIDER_MODE=mock -e MAP_PROVIDER_BACKEND=mock -e MAP_PROVIDER_NAME=mock \
  node:22-alpine node --max-old-space-size=256 "${young[@]}" apps/api/dist/main.js)
docker run --rm -i --network "container:$pg" -e GAP="${GAP:-0}" node:22-alpine timeout 105 node --input-type=module <<'JS'
import {setTimeout as wait} from "node:timers/promises";
const url = "http://127.0.0.1:3001";
for (let i = 0; ; i++) {
  if (i > 180) throw Error("API did not start");
  if ((await fetch(url + "/health").catch(() => null))?.ok) break;
  await wait(200);
}
const paths = [
  "identity/context", "health", "orders?recentDays=30", "dispatch/tasks?recentDays=30", "driver/tasks",
  "regulatory-registry/vehicles", "regulatory-registry/drivers", "shift-attendance/shifts", "incidents",
  "maintenance", "reports/jobs", "operational-observability", "complaints", "forwarder/orders"
];
const headers = {"x-actor-type":"ops_user", "x-actor-id":"brm-ops", "x-realm":"ops", connection:"close"};
async function measure(path, options = {headers}) {
  const start = performance.now();
  const r = await fetch(url + "/api/" + path, {...options, signal:AbortSignal.timeout(60000)});
  const size = (await r.arrayBuffer()).byteLength;
  const ms = performance.now() - start;
  console.log(path, r.status, size, Math.round(ms));
  if (r.status !== (options.method ? 201 : 200) || ms >= 15000) process.exitCode = 1;
}
await Promise.all([0,1].map(async n => {
  await wait(n * Number(process.env.GAP));
  await Promise.all([...paths.map(path => measure(path)), wait(750).then(() =>
    measure("passenger-app/review-demo/otp", {method:"POST",
      headers:{"content-type":"application/json",connection:"close"},
      body:JSON.stringify({target:"090000000" + n})}))]);
}));
JS
```
