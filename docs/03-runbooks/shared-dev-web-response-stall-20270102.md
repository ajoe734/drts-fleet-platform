# 乘客站與車隊站同時停頓

SHARED-DEV-WEB-RESPONSE-STALL-20270102 影響 F01 取消與行程讀回、F02 登入後的聯絡電話驗證，也讓共用測試站的部署驗收逾時。2027-01-02 在開發 VM 重現。**五秒門檻仍未達標。** 本輪只讀取測試站歷史紀錄，所有測試操作都在隔離環境，沒有部署。

## 目前能確定的事

1. 兩站都在等共用 API。只保留 11 項讀取、拿掉訂單、司機任務與報表三份大回應後，兩站仍有六筆請求在 48.309 毫秒內一起完成。此時 API 事件迴圈最長延遲 5,864 毫秒，車隊站 85、乘客站 64。
2. 營運監控只按派遣狀態計數，讀一次卻重算 5,060 次派遣候選，單次同步計算約 4.23 秒。另測兩波派遣清單也算了 6,232 次。即使拿掉這兩項計算，兩波訂單與報表仍可讓行程讀回等 6.298 秒。要在既有 1 vCPU、512 MiB 下解決，需一起處理重算和資料量。
3. 已移除車隊首頁的全量司機任務讀取，保留原排序、指標及異常提示。改後在三項乘客操作同時發出的測試中，最慢 OTP 15.047 秒、取消 16.081 秒、行程讀回 16.830 秒。其餘 API 修正需補原卡的寫入範圍。
4. 雲端只看得到各服務的區間。**本機重現兩站同時放行，也量到進入 API 處理器前的等待。仍未重現一筆 API 在雲端紀錄結束後，又經過 15 秒才收到回應的完整時序。** 不據此推斷所有雲端慢請求成因相同。

## 核對兩次原始執行與六個時窗

先核對 [部署驗收 53239396160 的乘客工作](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53239396160/job/164876085033)。03:19:14.700–.770 UTC 建立乘客、車隊兩個 context，03:19:17.154 完成供車準備並開始登入。`tests/e2e/pax-review-shared-order/rehearsal-passenger.ts` 的 `requestContactPhoneOtp` 在登入冷卻期滿後送出 POST，03:20:34.786 步驟失敗，錯誤為 `Request timed out`。此時第一窗的 OTP 尚有約 2.05 秒才結束。[同一輪另一個工作](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53239396160/job/164876084990) 在 03:19:36.136–03:20:54.144 跑 15 項測試，使用一個 worker。兩個 job 的時間重疊。不能把第一窗的八筆放行直接算給兩台測試機。

[原六窗 53247082426](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53247082426/artifacts/18443819348) 的 `windows.json` 沒有大小或來源。沿用 [#5065 的唯讀查詢與時窗](shared-dev-api-stall-20270102.md)，核對 GitHub 變數為 `drts-dev-devcc-20260825`、`us-central1`，以 `ed58939b0cc43b6cca0fbfa918e3d0778de733e2` 執行 [53259882790](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53259882790) 的 `readonly-dev-request-latency`。移除新增兩欄，逐窗、逐服務、依序比較，2,502 筆均與原附件一致。這次讀取不作候選 CI 證據。

- `responseBytes` 只接受非負 64 位帶號範圍內的整數或十進位字串，沿用 HTTP 紀錄定義，與本機量的本文位元組分列。
- `sourceGroup` 是每次執行為各有效來源隨機分配的 96 位標記。正規化 IPv6 及 IPv4 映射位址，同一附件的各站各窗共用一次記憶體對照。未知值為 null。只輸出標記，不寫出位址、固定雜湊或對照表。下表的 g 加數字是 `cloud.py` 依首次出現順序產生的簡稱。來源可能共用網路出口或經過代理，無法用它識別 runner、使用者或追蹤跨站單筆請求。

各窗長 180 秒，均為 UTC。結束時間用 `timestamp + latency` 估算，毫秒顯示取到小數三位。前四窗含 API、車隊站、乘客站、平台管理站，末兩窗未查乘客站。

| 部署 run、版本與起點                        | 兩站觀察                                                                                                                                 | 同期 API 及限制                                                                                                               |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 53239396160 · `0228dd9cdd` · 01-02 03:18:45 | g18 的 7 筆車隊 GET 和 1 筆 OTP 於 03:20:36.778–.878 結束。OTP 由 19.810 起等 17.031 秒，1,367 B。車隊 GET 最久 21.214 秒，873–1,668 B。 | g4 同路徑 201 於 19.868–.930，644 B。g5 的兩波車隊首頁於 03:19:40.367、48.604 開始，經 6.137、6.132 秒結束。來源與 g18 不同。 |
| 53197480563 · `f0ce90e58b` · 01-01 21:05:15 | g35 的 `/me` 等 12.345 秒，21:06:58.133 結束，兩筆車隊 GET 在 .114、.115 結束。                                                          | 同時段 `/me` 為 0.390 秒。兩次首頁來源 g21。綁卡等待期間缺相符 POST，無法歸因。                                               |
| 53103444823 · `d7f2704cd1` · 01-01 07:27:40 | 07:29:29.772–.860 共七筆，含 g47 取消 15.127 秒、1,196 B，及 g46 車隊 GET。另一筆取消稍後回 409。                                        | 取消 201 為 0.057 秒、473 B。派遣工作 352,662 B 用 10.415 秒。全窗沒有 `/dashboard`。                                         |
| 52947550071 · `684f24d8be` · 12-31 10:57:45 | g57 的 `/record` 等 15.537 秒，3,445 B，10:59:30.008 結束。g58 的四筆車隊 GET 在 .012–.023 結束。                                        | 讀回 0.053 秒、2,723 B。派遣工作 350,940 B 用 6.870 秒。窗內五次首頁均在 0.06 秒內結束。                                      |
| 53220450124 · `f0ce90e58b` · 01-02 00:06:00 | g63 首頁耗時 33.765 秒，車隊站有啟動紀錄。                                                                                               | 報表耗時 27.915 秒。                                                                                                          |
| 53225175233 · `f0ce90e58b` · 01-02 00:49:00 | g71 首頁耗時 31.477 秒，車隊站有啟動紀錄。                                                                                               | 營運監控耗時 12.516 秒。                                                                                                      |

第一窗車隊上游 g3 每波 14 項讀取，訂單 8,315,027 B、司機任務 7,457,298 B、報表 11,749,013 B。三項每波共 27,521,338 B，兩波 55,042,676 B。第二波客訴一直處理到 03:20:35.413。期間 03:20:30.602、.609 的兩筆 API 健康檢查各只需 4、3 毫秒。第三、四窗均無訂單或報表清單 GET，兩窗各有 20 筆司機任務 GET，不能僅用車隊首頁解釋這兩窗。末兩窗訂單每筆 8,373,763 B，任務與報表大小同第一窗。

部署 SHA 依窗序去重為 `0228dd9cdd493e4c67dcf91addd7d6d9ef1cffce`、`f0ce90e58b9d6b182a088356f795cae268d5a191`、`d7f2704cd12a66277a5bbae52491de5567b720f0`、`684f24d8beb60ec9b6a6d594da0d1f9fdb2e185f`。

專案主目錄 `.local/` 下的檔案可依 SHA-256 核對。原檔保留在原處。

| 路徑                                                              | 位元組 | SHA-256                                                            |
| ----------------------------------------------------------------- | -----: | ------------------------------------------------------------------ |
| `deploy-53239396160/164876085033.log`                             | 119293 | `6f831e87c3b6d06750d75a61574d808b7f5d89029b47bb786296c52caaf63815` |
| `stall-review-20270102/windows.json`                              | 494214 | `77908a0df19b2e62aac5d67f8ea3a7a2c775b2a2af26d78955f398ddb7bcb6dd` |
| `shared-dev-web-response-stall-20270102/53259882790/windows.json` | 709035 | `d2b3444095868535cd4aad4f0f0a76c07d79cbeac89f571d1d546182362e80dd` |

## 隔離重現與四個假設

開發 VM 的基線是已合併 #5065 的 `79d86eba4a22f72a2272df97a92841e1f80b82c8`。`ed58939b0cc43b6cca0fbfa918e3d0778de733e2` 只改唯讀工具與測試，應用相同。首頁修正為 `de38b21f56eba355bf5b8ee0e6f6a2f31f7324dd`，API 和乘客站未改。下文檔案相對於主目錄 `.local/shared-dev-web-response-stall-20270102/`。

- PostGIS 16-3.4 套 150 筆正式遷移，沿用 #5065 的 `container-memory.mjs` 合成資料與日期分布。4,600 筆歷史訂單都已關閉，5,060 筆派遣、4,523 筆任務、360 筆客訴、60 份報表。初次 `idle.log` 在準備階段因缺示範供車模板收到 503，未進入測試。改在隔離副本暫存 40 輛合成車，讓正式 `/api/ops/review-demo/prepare` 建好模板，再放回 40 輛，共 47 輛。每輪從同一模板複製新資料庫。`population.log` 記有近 30 天關閉訂單 2,855 筆及其 3,113 筆派遣，另由 API 建立本輪活躍訂單。
- 無對外網路，正式 API、兩站 Next standalone、客戶端分容器共用 loopback，Node 22 Alpine。兩站各 1 vCPU、512 MiB，API 連線池上限 6、老生代上限 256 MiB，保留 #5065 的連線等待處理。比較 API 的原資源、同資源僅加 `--max-semi-space-size=16`、#5065 的 2 vCPU 與 1 GiB 加同一參數。沒有修改部署。地圖、簡訊、付款用既有測試模式，無雲端身分取得或平台代理。
- 經乘客站正式 `forward` 完成兩位合成乘客登入、資料更新、付款方式、報價及預約。`load.mjs` 以 fetch、獨立連線的 `node:http` 各送一波，車隊 `GET /dashboard` 經 `DashboardPage` 發出工作清單讀取。原版每波 14 項，另有 session。每波起點後 750 ms 以不同測試號碼取聯絡電話 OTP，並取消該位乘客的訂單。取消成功立即讀 `rides/:id` 及 `review-demo/rides/:id/record`，斷言同一訂單且 `cancelled`。`peak` 另於 750 ms 同步讀回第三位乘客已取消的行程，避免只量到尖峰過後。
- `trace.cjs` 記 Node HTTP request、writeHead、finish 或 close，Undici 建立上游請求、收到標頭、解析完本文的 trailers 或 error，客戶端另記發出、標頭和收完本文。finish 代表交出資料，無法單獨證明對方收完。跨程序採同 VM 的 `performance.timeOrigin + performance.now()`，毫秒以內的先後不作因果推論。GC 與事件迴圈延遲從就緒後計到結束，包含帳戶準備，不能與請求耗時相加。

### 兩次分段樣本

下表為相對客戶端發出時間的毫秒值，按同路徑交換先後配對，保留原檔供核對。第一筆是 `orig` 較早送達的 OTP，另一次 OTP 更慢。第二筆是 `nobulk` 第一個設定讀取。

| 事件                          |               OTP |          乘客設定 |
| ----------------------------- | ----------------: | ----------------: |
| 客戶端發出，Unix 毫秒         | 1798871409430.625 | 1798871738449.009 |
| 網站收到                      |               1.9 |               5.6 |
| 網站建立上游請求              |               7.7 |              19.3 |
| API 的 Node 發出 request 事件 |            6016.2 |            5110.6 |
| API writeHead / finish        | 15724.3 / 15724.9 |   5113.5 / 5114.0 |
| 網站收到標頭 / 讀完本文       | 15725.1 / 15725.3 |   5114.3 / 5114.5 |
| 網站 finish                   |           15727.5 |            5117.9 |
| 客戶端收到標頭 / 讀完本文     | 15728.0 / 15728.8 |   5117.2 / 5118.6 |

`nobulk` 另在波後 900、2,200 ms 送兩站探針。以該輪 `LOAD` 為零，車隊兩筆 `/control-plane-proxy/incidents` 於 981.6、2227.6 ms 開始，9312.1、9320.5 ms 完成。乘客兩筆 OTP 於 9332.2、9343.1 ms 完成，兩筆取消於 9355.5、9360.4 ms 完成。六筆客戶端也在 41.1 ms 內收完。完整首頁加探針的 `both` 中，一筆車隊 incidents 和兩筆乘客設定在 7470.6–7539.7 ms 結束，另有 OTP 503。未逐筆複製第一窗的八筆組合。

| 假設             | 支持或排除的依據                                                                                                                     | 判斷界線                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| 大回應堵住傳輸   | 拿掉三份大回應仍同步放行。上表兩筆從上游標頭到本文讀完約 0.2 ms。`direct` 的訂單本文 13,349,118 B，兩次標頭後收完分別約 156、52 ms。 | 大清單增加工作量，傳輸頻寬飽和並非本機現象的必要條件。無站上分段資料，雲端代理等待仍未知。                                  |
| API 計時漏掉停頓 | 設定讀取自 API request 到 finish 僅 3.4 ms，網站發出到 API request 已過 5.09 秒。`obs` 的直接 `/health` 也等 7.481 秒。              | 本機確認 API 進入處理器前有等待。Cloud Run latency 的起訖無法從附件對應到這些程序事件，不能宣稱站上 0.06 秒就是處理器時間。 |
| 測試端收得慢     | 第三、四窗有不同來源同批結束。兩種客戶端都慢，直接打 API 也慢，網站 finish 到客戶端收完通常只有毫秒。                                | 可排除單一測試機或瀏覽器作為全部案例的共同解釋。第一窗單看同組來源無法排除。                                                |
| 網站處理大回應   | `orig` API 事件迴圈最長延遲 3,672 ms，兩站各 63、68 ms。`nobulk` 不讓網站接收那三份大清單仍重現。                                    | 網站處理會花時間，未見足以解釋兩站同步卡住的本機停頓。沒有證據支持改乘客代理或延長時限。                                    |

### 負載結果

以下是兩個客戶端各項成功回應最慢毫秒值。讀回取兩個行程入口最大值。計時到本文結束，超過 5,000 ms 退出 1，非預期回應或斷言錯誤退出 2。503、取消未成功而未讀回、首頁約六秒的資料不可用均保留，不列為成功。波距 8,230 ms 對照第一窗，驗收保留兩波同發。

| 標記                           | API CPU / MiB / semi-space MiB | 波距 ms |               OTP |     取消 |   讀回 | API GC ms | 退出碼 |
| ------------------------------ | ------------------------------ | ------: | ----------------: | -------: | -----: | --------: | -----: |
| idle2，無首頁                  | 1 / 512 / 預設                 |       0 |                92 |      129 |    128 |        52 |      0 |
| orig                           | 1 / 512 / 預設                 |       0 |             16199 |    16047 |   1365 |      4601 |      1 |
| semi                           | 1 / 512 / 16                   |       0 |             14103 |    14218 |   1241 |      1404 |      1 |
| pr5065                         | 2 / 1024 / 16                  |       0 |             10774 |    10957 |    713 |       911 |      1 |
| gap                            | 1 / 512 / 預設                 |    8230 |              9701 |    12110 |   6556 |      5182 |      1 |
| semigap                        | 1 / 512 / 16                   |    8230 |              7406 |     7425 |   7473 |      1549 |      1 |
| prgap                          | 2 / 1024 / 16                  |    8230 |             10285 |    13119 |   7239 |      1262 |      1 |
| direct，兩波 14 項與乘客皆直連 | 1 / 512 / 預設                 |       0 | 14623，另一次 503 | 兩次 503 | 未執行 |      3967 |      2 |
| both，原首頁加兩站探針         | 1 / 512 / 預設                 |       0 | 18168，另一次 503 |    18044 |   1108 |      5710 |      2 |
| scoped，按訂單查任務           | 1 / 512 / 預設                 |       0 | 14515，另一次 503 |    14212 |   1924 |      3818 |      2 |
| scopedSemi                     | 1 / 512 / 16                   |       0 |             12039 |    12097 |   1096 |       800 |      1 |
| scoped5065                     | 2 / 1024 / 16                  |       0 |              9184 |     9451 |    593 |       644 |      1 |
| peak，按訂單查任務加高峰讀回   | 1 / 512 / 預設                 |       0 |             15047 |    16081 |  16830 |      4302 |      1 |

只調新生代降低本輪 GC 時間，完整負載仍超標。各列為單輪，不能由此估算穩定改善幅度。`direct` 共九個 503，其中乘客三個是連線取得逾時。首頁 HTTP 200 仍可包含不可用欄位，判斷時檢查 `ops.read` 以及瀏覽器文字，不能用 HTML 中 Next 的錯誤樣式字串判定是否成功。

### 把計算與搬運分開

以下僅用來定位，所有省略讀取的組合均不作驗收。`extra.sh` 以 API 直讀指定的首頁來源，乘客操作、車隊小請求仍走各站。

- `obs` 每波只取營運監控。OTP、取消最慢 7,800、7,818 ms，一筆車隊健康檢查 500，退出 2。`dispatch` 每波只取近 30 天加所有未結派遣，最慢 4,790、4,828 ms，退出 0。`nobulk` 改 semi-space 16，保留兩種計算和其餘九項，最慢 8,577、8,598 ms，退出 1。
- `profile.sh` 另計實際方法呼叫，未替換結果。`obsProfile` 其中一個連線重設，退出 2。成功的一次 `OperationalObservabilityService.getSnapshot` 用 `listDispatchJobs` 4,230 ms，其中 `buildDispatchJobSnapshot` 5,060 次共 4,223 ms，`getEligibleCandidates` 共 2,975 ms。`dispatchProfile` 兩波 `listDispatchJobsForRead` 走了 6,232 次 snapshot，合計 4,174 ms，取消最慢 5,739 ms，退出 1。兩輪各有 5,063、6,235 次 `reconcileSupplyLifecycleForAll`。為巢狀計時，帶探針的輪次另列。
- `controls.sh` 同 `peak` 的乘客操作，直接讀每波其餘九項，移除監控、派遣、訂單、任務和報表。`small` 讀回最慢 192 ms。各自加回報表 `addReports` 或訂單 `addOrders` 為 2,343 或 3,402 ms，三輪退出 0。一起加回 `addBoth` 為 6,298 ms，退出 1。僅將 semi-space 改 16 的 `addSemi` 為 3,411 ms，退出 0。即使只看這兩份清單也有可量測的壓力。

## 正式入口與尚需的範圍

`apps/ops-console-web/app/dashboard/page.tsx` 的 `loadQueue` 保留 `lib/working-lists.ts` 的 30 天與所有未結訂單。先用完整集合做原有排序，`buildDispatchInsights` 仍取全部相關訂單和派遣計算數量及平均 ETA。只對畫面五列以 `/api/driver/tasks?orderId=…` 取各自全部任務，沿用 `pickCurrentTask`。`OwnedMobilityController.listDriverTasks` 原有權限與 `OwnedMobilityRepository.listDriverTasksForRead` 的 `WHERE order_id = $1` 維持原狀。沒有未結訂單就不取任務，單列失敗只影響該列。`list` 依 `toApiListData` 的分頁契約拒絕非第一頁、總頁數或總筆數不符的資料。無分頁欄位的原清單仍接受。沒有改版面、時限、重試、驗收排程或派遣看板。

目前授權只涵蓋網站及診斷。以下是同卡仍需申請的 API 與回歸測試，未修改。不得拿省略讀取、固定數或失敗回空陣列代替。

| 檔案                                                                                                                                      | 所需修改及不可改變的行為                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/src/modules/owned-mobility/owned-mobility.service.ts`                                                                           | `listDispatchJobs`、`listDispatchJobsForRead`、`buildDispatchJobSnapshot` 分開計數與需要即時 ETA 的讀取。保留所有 pending 工作、未結訂單的即時 ETA 及一般清單行為。 |
| `apps/api/src/modules/operational-observability/operational-observability.service.ts`                                                     | `getSnapshot` 給 `buildDispatchMetrics` 的派遣資料只使用 status，避免每筆重新判斷車輛資格。                                                                         |
| `apps/api/src/modules/owned-mobility/owned-mobility.controller.ts`、`apps/api/src/modules/owned-mobility/owned-mobility.repository.ts`    | 在既有訂單與派遣入口提供首頁專用讀取，讓查詢排除不參與指標及隊列的歷史資料，完整保留舊未結、同單多筆派遣、原順序及其他呼叫端。                                      |
| `apps/api/src/modules/reporting-filing/reporting-filing.controller.ts`                                                                    | 首頁 `buildOperationsOverview` 只按 status 統計失敗報表。在 `listReportJobsForRead` 原存取權、篩選及稽核後，僅傳所需狀態，保留報表不可用提示與一般清單。            |
| `apps/api/tests/unit/operational-observability.service.test.ts`、`tests/unit/ops-terminal-lifecycle-20261105/terminal-work-items.test.ts` | 驗證真實計數不會再算每筆 ETA，並讓既有 GET 契約測試區分首頁、一般清單和單筆入口，拒絕其他未預期讀取。                                                               |

## 重跑及逐項驗證

從核准的工作樹執行。腳本、`windows-input.json`、`cloud.py`、`cloud.log`、`exits`、`checks`、`summary.py`、`results.txt` 和小型紀錄均在上述 VM 目錄。每輪的 `標記.log` 內有版本、參數與 CLIENT，`標記-wstall-{api,3003,3009}.jsonl` 為分段時間，`.err` 為錯誤或來源耗時。先確定 `wstall-api`、`wstall-3003`、`wstall-3009` 未使用，逐輪執行，以下示範在獨立 Bash 子程序重跑同發的高峰檢查。新紀錄寫入獨立目錄。

```bash
set -euo pipefail
src=/home/lupin/workspace/drts-fleet-platform/.local/shared-dev-web-response-stall-20270102
E=$(mktemp -d "$src/recheck-XXXXXXXX")
export E
cp "$src"/{db.sh,round.sh,load.mjs,trace.cjs,controls.sh,controls.mjs,extra.sh,extra.mjs,profile.sh,profile.cjs,assign.sh,assign.mjs} "$E/"
export DRTS_CANDIDATE_SHA=$(git rev-parse HEAD)
timeout 120 pnpm --filter @drts/control-plane-auth build
timeout 300 pnpm --filter @drts/api build
timeout 360 pnpm --filter @drts/passenger-app-web build
timeout 360 pnpm --filter @drts/ops-console-web build
trap 'if test -s "$E/pg.id"; then docker rm -fv "$(cat "$E/pg.id")"; fi' EXIT
timeout -k 15 360 bash "$E/db.sh" > "$E/db.log" 2>&1
DB_TEMPLATE=stall MODE=prepare timeout -k 15 180 bash "$E/round.sh" prep 1 512 0 > "$E/prep.log" 2>&1
MODE=web GAP=0 timeout -k 15 180 bash "$E/controls.sh" peak 1 512 0 > "$E/peak.log" 2>&1
```

其他輪次替換最後一行。`round.sh` 參數依序為標記、CPU、MiB、semi-space（0 表示預設），`MODE=idle|api|web`，`GAP=0|8230`。`extra.sh` 用 `MODE=web|obs|dispatch|nobulk`，`profile.sh` 用 `obs|dispatch`，`controls.sh` 用 `web|skip|skipReports|skipOrders|skipOrdersReports`。用 `assign.sh` 單獨比對司機任務。PostGIS 映像沒有 python3，`db-common.sh` 取密碼發出警告，容器內 psql 使用完整隔離資料庫 URL，`db.log` 有遷移完成、150 筆版本和實際資料筆數。測試結束已移除本輪容器與其匿名卷，關閉 Next 及 Chromium。

| 驗收項                   | 依據及舊版 → 本輪                                                                                                                          | 檢查與證據                                                                                                                                                                                                                                                                                        | 未驗或限制                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| 四種原因                 | `read-dev-request-latency.py` 與兩站分段時間。基線新增案例有 3 個錯誤，`ed58939b0c` 後 7 項通過                                            | `python3 -m unittest tools/ci/test_read_dev_request_latency.py`，退出 1 → 0，`reader-{red,green}.log`。`de38b21f56` 合跑 `test_delivery_workflow_contract.py`、`test_read_dev_fleet_document_failure_log.py` 共 143 項退出 0，`workflow-check.log`                                                | 雲端缺跨服務逐筆追蹤                      |
| 整批放行                 | `forward`、`DashboardPage` 及 API，`orig`、`both`、`nobulk` 如上                                                                           | 實際重現兩站請求不同時開始、集中完成，退出碼 1、2、1 保留                                                                                                                                                                                                                                         | 僅 VM，未逐筆複製雲端                     |
| 三項各不超過五秒         | `orig` 到 `scoped` 仍超標，`peak` 三項皆失敗                                                                                               | 上表、`results.txt` 與各輪原始檔                                                                                                                                                                                                                                                                  | 待 API 修正後重跑相同負載                 |
| 首頁數字、完整性及反例   | `app/dashboard/tests/unit/page.test.ts` 呼叫正式首頁，替換 SDK、健康回覆與語系。7 筆指標與平均 ETA、排序後 5 筆司機、403、全關閉、分頁截斷 | `pnpm exec vitest run --dir apps/ops-console-web/app/dashboard`，舊首頁 4 敗 → 4 過，退出 1 → 0，`dashboard-before.log`、`dashboard-suite.log`。`assign.sh` 退出 0，五單八筆在正式 API 的任務、司機、狀態、時間及次序一致，本文共 14,554 B，前後全清單均 4,523 筆、單次 7,826,973 B，未知訂單回空 | 高負載首頁仍有來源逾時                    |
| 同候選獨審、CI、合併 dev | 目前僅為進度提交                                                                                                                           | 未交接，未執行候選 CI                                                                                                                                                                                                                                                                             | 待同版 Claude2 獨審、必要 CI 及原整合流程 |

以下本機檢查以 `de38b21f56` 的應用來源為準，先列通過項，另保留瀏覽器環境設定失敗的紀錄。

- `pnpm --filter @drts/ops-console-web test` 27 檔 252 項。`vitest list --filesOnly` 核對套件不含新測試，故 `ci-integ.yml` 另跑上述首頁命令。`pnpm exec vitest run` 選取 `terminal-work-items.test.ts`、`ops-lists-open-or-recent-20261118.test.ts`、`health-observability-source-truth.test.ts` 共 27 項。見 `package-vitest.log`、`pkg-files.log`、`siblings.log`。
- API、乘客站與車隊站 build，車隊站 typecheck，改動的 TS/TSX ESLint、Prettier 含工作流程。見 `build-*.log`、`ops-types.log`、`lint.log`、`format.log`。
- `browser.cjs` 沿用 #5064 的 Chromium 實測，將模擬任務 API 改為按訂單查。未指定環境時本機缺 IAP（500），開發模式導覽與舊版測試模式不同，兩次比較均退出 1。改用原 `DRTS_ENV=test` 重新比對，正常中英文與空資料中文經時間正規化後全文同 `329514df12f47e6fbbe24feacd27c13301968e57`。任務或報表逾時有不可用提示，拒絕訂單讀取顯示權限提示。開發模式另以 JS 開啟頁面，模擬客訴逾時再點立即重新整理，數字恢復且無頁面錯誤。見 `browser-test.log`、`interactive.log`，兩項均退出 0，這是合成上游的瀏覽器檢查。
