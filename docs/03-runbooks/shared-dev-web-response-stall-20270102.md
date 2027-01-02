# 乘客站與車隊站同時停頓

SHARED-DEV-WEB-RESPONSE-STALL-20270102 影響 F01 取消與行程讀回、F02 登入後的聯絡電話驗證，也讓共用測試站的部署驗收逾時。2027-01-02 在開發 VM 重現。**兩種 API 資源配置下，三項乘客操作都通過五秒門檻。** 本機高峰讀回由 14.202 秒降至 1.990 秒，使用 #5065 配置時由 9.469 秒降至 1.160 秒。測試站只讀取歷史紀錄，未部署、未更動站上資料，沒有寄信或送續約 A、B。

## 目前能確定的事

1. 兩站都在等共用 API。只保留 11 項讀取、拿掉訂單、司機任務與報表三份大回應後，兩站仍有六筆請求在 48.309 毫秒內一起完成。此時 API 事件迴圈最長延遲 5,864 毫秒，車隊站 85、乘客站 64。
2. 營運監控只按派遣狀態計數，讀一次卻重算 5,060 次派遣候選，單次同步計算約 4.23 秒。另測兩波派遣清單也算了 6,232 次。即使拿掉這兩項計算，兩波訂單與報表仍可讓行程讀回等 6.298 秒。兩者都會在共用 API 造成等待。
3. 只移除首頁全量司機任務時，取驗證碼、取消、行程讀回最慢仍需 15.047、16.081、16.830 秒。監控改為只讀狀態，首頁只讀未結訂單、參與計算或顯示的派遣和報表狀態後，兩組都在五秒內完成三項操作。沒有調整逾時、重試、測試並行度或資格判定。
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

## 修正與資料邊界

- `apps/api/src/modules/operational-observability/operational-observability.service.ts` 的 `getSnapshot` 沿用原記憶體來源，呼叫 `OwnedMobilityService.listDispatchJobs("status")`，只給 `buildDispatchMetrics` 每筆的狀態。原本的 `listDispatchJobs()`、正式派遣、候選及指派仍各自判斷即時資格。沒有儲存候選或以歷史 ETA 取代即時查詢。
- `apps/ops-console-web/lib/working-lists.ts` 只為首頁加 `view=dashboard`。派遣看板仍取 `recentDays=30`，完整歷史與按單明細仍使用原入口。訂單和派遣沿用 `OwnedMobilityController` 的路由、限流及 `parseRecentDaysWindow`。非法天數回 400，未帶時間窗保留完整入口，`orderId` 優先於派遣時間窗。
- `owned-mobility.repository.ts` 的 `orderListQuery` 讓首頁只串流所有未完成且未取消的訂單，包括 30 天前建立的訂單。`listDispatchJobsForRead` 依訂單的建立時間選取。未結訂單保留全部派遣，包含非待派狀態及同單多筆，依原本的建立時間降序、派遣 ID 排序。近 30 天的結案訂單仍保留 matching、reserved、queued、redispatch_required，避免少算廣播中筆數、佇列與平均 ETA。欄位來自 V0011 的 `ops.phase1_owned_orders` 及 `ops.phase1_dispatch_jobs`，由 `persistChangesWithExecutor` 同步寫入狀態與 JSON。記憶體路徑套用相同條件。保留的每筆仍經 `buildDispatchJobSnapshot`，PG 路徑從已提交訂單判斷，未更動 `listEligibleDispatchCandidates` 或原錯誤處理。
- `app/dashboard/page.tsx` 的 `loadQueue` 在完整未結集合排序。先保留同單最後一筆派遣的狀態，按原優先序及時間取前五列，再分別用 `/api/driver/tasks?orderId=…` 取該單所有任務，沿用 `pickCurrentTask`。未結集合與全部相關派遣交給原 `buildDispatchInsights`。`list` 依 `toApiListData` 的分頁契約拒絕非第一頁、總頁數或總筆數不符的回覆。未提供分頁欄位的原清單仍接受。單列失敗只影響該列，訂單或派遣讀不到就不顯示推算的前五列。讀取共用原六秒期限，未更動版面或色彩。
- `reporting-filing.controller.ts` 仍限定 platform、ops 身分。`listReportJobsForRead` 及 `listReportJobsFrom` 完成已提交資料讀取、存取權、排除專用匯出及稽核後，首頁回覆逐筆狀態與分頁資訊。原 `buildOperationsOverview` 對報表只依 status 計數。未改租戶入口或一般清單。資料庫仍需讀完整報表工作，失敗時保留錯誤，首頁標示不可用。

## 同負載重驗

第二輪證據在主目錄 `.local/shared-dev-web-response-stall-20270102/verify/`。下表以同一份 `controls.mjs`、同一個 `stall_ready` 範本對照。兩波同發，間距 0，保留高峰同步讀回及取消後兩種讀回。每組有兩筆 OTP、兩筆取消、六筆讀回與兩個首頁。時間從客戶端發出至讀完本文，各欄列最慢毫秒值。服務啟動與帳戶準備不計入請求耗時。只有乘客三項適用五秒門檻，另檢查首頁來源是否全部成功。

| 標記  | API vCPU / MiB / semi-space MiB |       OTP |      取消 |      讀回 |     首頁 | 首頁上游失敗 / 總數 | API 最長迴圈延遲 / GC ms | 退出碼 |
| ----- | ------------------------------- | --------: | --------: | --------: | -------: | ------------------: | -----------------------: | -----: |
| pre1  | 1 / 512 / 預設                  | 13234.709 | 13380.078 | 14202.013 | 6177.866 |             15 / 28 |              3525 / 3469 |      1 |
| post1 | 1 / 512 / 預設                  |  1929.423 |  1945.922 |  1990.158 | 2648.676 |              0 / 32 |                932 / 441 |      0 |
| pre2  | 2 / 1024 / 16                   |  8688.937 |  8821.346 |  9469.010 | 6902.724 |              9 / 28 |               2357 / 695 |      1 |
| post2 | 2 / 1024 / 16                   |  1118.497 |  1153.349 |  1160.212 | 1976.677 |              0 / 32 |                682 / 147 |      0 |

- `pre1/2` 三端建置自 `85443c4797306a1d646aff642cbfd84719ddf2db`，已含按單讀司機任務。`post1/2` 的 API 與車隊站建置自 `7118d5d3944fd557a35176b9138d8159f12350cd`，乘客站沿用同一份未變建置。見 `before.sha256`、`after.sha256`、`checks` 與 `compare-latency.log`。兩組資源只改 API，#5065 參數依 `deploy-dev.yml` 的 Node 啟動參數、CPU、記憶體與連線池。
- 修正前四次首頁皆為 HTTP 200 但有來源逾時，沒有啟動後續任務查詢。修正後兩波各多查兩筆司機任務，四次首頁都有表格，沒有來源失敗、缺少本文或記憶體終止。這是兩組各一次的受控重現，不能推估雲端百分位數。其餘入口仍可能產生大型回應，第三、四個雲端時窗也缺少首頁負載吻合的證據。
- `edge.sql` 只在獨立合成副本改動 8 筆歷史訂單、8 筆派遣與 3 份報表。`compare.sh` 經正式 HTTP 取得原 30 天加未結的 2,863 筆訂單、3,122 筆派遣，及首頁的 8 筆訂單、12 筆派遣。逐筆比對相關內容與順序一致，6 筆待派 ETA 同為 227、229、12、244、8、6，平均 121 分鐘。舊未結同單兩筆都保留，舊結案仍待派的反例只在完整歷史或明細出現。兩路各 60 份報表、3 份失敗。三種本文由 13,362,445、641,752、10,410,922 B 降至 37,446、2,592、1,562 B。再讀一般清單、完整 4,600 筆訂單與 5,060 筆派遣均逐筆不變。`assign.sh` 前後全量 4,523 筆任務，五單共八筆與單筆查詢相符。見 `compare.log`、`assign.log`，退出 0。

## 重跑及逐項驗證

從核准的工作樹執行。腳本、`windows-input.json`、`cloud.py`、`cloud.log`、`exits`、`checks`、`summary.py`、`results.txt` 和小型紀錄均在上述 VM 目錄。每輪的 `標記.log` 內有版本、參數與 CLIENT，`標記-wstall-{api,3003,3009}.jsonl` 為分段時間，`.err` 為錯誤或來源耗時。先確定 `wstall-api`、`wstall-3003`、`wstall-3009` 未使用，逐輪執行，以下示範在獨立 Bash 子程序重跑同發的高峰檢查及清單對照。新紀錄寫入獨立目錄。

```bash
set -euo pipefail
src=/home/lupin/workspace/drts-fleet-platform/.local/shared-dev-web-response-stall-20270102
E=$(mktemp -d "$src/recheck-XXXXXXXX")
export E
cp "$src"/{db.sh,round.sh,load.mjs,trace.cjs,controls.sh,controls.mjs,extra.sh,extra.mjs,profile.sh,profile.cjs,assign.sh,assign.mjs} "$E/"
cp "$src"/verify/{verify.py,edge.sh,edge.sql,compare.sh,compare.mjs} "$E/"
export DRTS_CANDIDATE_SHA=$(git rev-parse HEAD)
timeout 120 pnpm --filter @drts/control-plane-auth build
timeout 300 pnpm --filter @drts/api build
timeout 360 pnpm --filter @drts/passenger-app-web build
timeout 360 pnpm --filter @drts/ops-console-web build
trap 'if test -s "$E/pg.id"; then docker rm -fv "$(cat "$E/pg.id")"; fi' EXIT
timeout -k 15 360 bash "$E/db.sh" > "$E/db.log" 2>&1
DB_TEMPLATE=stall MODE=prepare timeout -k 15 180 bash "$E/round.sh" prep 1 512 0 > "$E/prep.log" 2>&1
MODE=web GAP=0 timeout -k 15 180 bash "$E/controls.sh" post1 1 512 0 > "$E/post1.log" 2>&1
MODE=web GAP=0 timeout -k 15 180 bash "$E/controls.sh" post2 2 1024 16 > "$E/post2.log" 2>&1
timeout 45 python3 "$E/verify.py" post1 post2
timeout 60 bash "$E/edge.sh"
DB_TEMPLATE=stall_compare MODE=web timeout -k 15 180 bash "$E/compare.sh" compare 2 1024 16 > "$E/compare.log" 2>&1
MODE=web timeout -k 15 180 bash "$E/assign.sh" assign 1 512 0 > "$E/assign.log" 2>&1
```

其他定位輪次替換高峰檢查命令。`round.sh` 參數依序為標記、CPU、MiB、semi-space（0 表示預設），`MODE=idle|api|web`，`GAP=0|8230`。`extra.sh` 用 `MODE=web|obs|dispatch|nobulk`，`profile.sh` 用 `obs|dispatch`，`controls.sh` 用 `web|skip|skipReports|skipOrders|skipOrdersReports`。用 `assign.sh` 單獨比對司機任務。PostGIS 映像沒有 python3，`db-common.sh` 取密碼發出警告，容器內 psql 使用完整隔離資料庫 URL，`db.log` 有遷移完成、150 筆版本和實際資料筆數。測試結束已移除本輪容器與其匿名卷，關閉 Next 及 Chromium。

| 驗收項                   | 依據及舊版 → 本輪                                                                               | 檢查與證據                                                                                                                                                                                                                                         | 未驗或限制                          |
| ------------------------ | ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| 四種原因                 | `read-dev-request-latency.py` 與兩站分段時間。基線新增案例有 3 個錯誤，`ed58939b0c` 後 7 項通過 | `python3 -m unittest tools/ci/test_read_dev_request_latency.py`，退出 1 → 0，`reader-{red,green}.log`。`de38b21f56` 合跑 `test_delivery_workflow_contract.py`、`test_read_dev_fleet_document_failure_log.py` 共 143 項退出 0，`workflow-check.log` | 雲端缺跨服務逐筆追蹤                |
| 整批放行                 | `forward`、`DashboardPage` 及 API，`orig`、`both`、`nobulk` 如上                                | 實際重現兩站請求不同時開始、集中完成，退出碼 1、2、1 保留                                                                                                                                                                                          | 僅 VM，未逐筆複製雲端               |
| 三項各不超過五秒         | 兩個舊版資源組合均失敗，修正後兩組皆通過                                                        | `verify/compare-latency.log`、`verify/{pre1,pre2,post1,post2}*` 及上表，`verify.py` 退出 0                                                                                                                                                         | 僅隔離 VM，未部署                   |
| 首頁數字、完整性及反例   | 同時比較完整清單、看板與首頁，並檢查拒絕、逾時和分頁截斷                                        | `verify/compare.log`、`verify/assign.log`、`verify/postgres.log` 與下列回歸，均退出 0                                                                                                                                                              | HTTP 資料為合成案例                 |
| 同候選獨審、CI、合併 dev | 由原卡鎖定候選及 PR                                                                             | 本機結果不能代替獨審、必要 CI 或合併紀錄                                                                                                                                                                                                           | 待 Claude2 同 SHA 獨審及 GitHub bus |

### 第一輪網站修正

以下本機檢查以 `de38b21f56` 的應用來源為準。兩輪首頁測試搬移後的重跑方式見[營運後台映像建置](#營運後台映像建置)。

- 首頁測試以正式首頁搭配合成 SDK、健康回覆與語系，驗證 7 筆指標、平均 ETA、前五列司機、403、全關閉與截斷。舊版 4 敗 → 4 過，退出 1 → 0，見 `dashboard-before.log`、`dashboard-suite.log`。

- `pnpm --filter @drts/ops-console-web test` 27 檔 252 項。`vitest list --filesOnly` 核對當時套件不含首頁測試，故 `ci-integ.yml` 另跑該測試。`pnpm exec vitest run` 選取 `terminal-work-items.test.ts`、`ops-lists-open-or-recent-20261118.test.ts`、`health-observability-source-truth.test.ts` 共 27 項。見 `package-vitest.log`、`pkg-files.log`、`siblings.log`。
- API、乘客站與車隊站 build，車隊站 typecheck，改動的 TS/TSX ESLint、Prettier 含工作流程。見 `build-*.log`、`ops-types.log`、`lint.log`、`format.log`。
- `browser.cjs` 沿用 #5064 的 Chromium 實測，將模擬任務 API 改為按訂單查。未指定環境時本機缺 IAP（500），開發模式導覽與舊版測試模式不同，兩次比較均退出 1。改用原 `DRTS_ENV=test` 重新比對，正常中英文與空資料中文經時間正規化後全文同 `329514df12f47e6fbbe24feacd27c13301968e57`。任務或報表逾時有不可用提示，拒絕訂單讀取顯示權限提示。開發模式另以 JS 開啟頁面，模擬客訴逾時再點立即重新整理，數字恢復且無頁面錯誤。見 `browser-test.log`、`interactive.log`，兩項均退出 0，這是合成上游的瀏覽器檢查。

### 第二輪 API 與首頁回歸

下列都是開發 VM 結果。檔名相對 `verify/`，`checks` 記錄各命令啟動版本和退出碼。新增反例先在修改前的產品碼執行，失敗原因均為行為差異。

| 觸發條件與實際入口                                               | 修改前 → 修改後                                                                                                                                                              | 重跑命令與證據                                                                                                                                                                                        |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 一筆 matching 派遣，監控只需要狀態                               | `85443c4797` 額外查一次資格 → `b00ddc7b77c2f2c953a117bb6c9cc81c51c5d2bf` 零次，緊接的一般清單仍查一次，2 過                                                                  | `pnpm --filter @drts/api exec vitest run tests/unit/operational-observability.service.test.ts`，退出 1 → 0，`obs-{red,green}.log`。使用真實派遣服務與合成供車來源                                     |
| 舊未結、同單多筆、結案仍待派、資格變動和失敗、報表拒絕或讀取錯誤 | `b00ddc7b77` 回傳 3 筆而非 1 筆訂單且帶完整報表 → `d2dcad017b9bfa3e2488e4db89c121c655941f94` 2 過，供車變更後即時 ETA 4 → 13，保留稽核及匯出排除                             | `pnpm exec vitest run tests/unit/shared-dev-web-response-stall-20270102`，退出 1 → 0，`dashboard-api-{red,green}.log`。記憶體歷史資料及報表儲存邊界為合成資料                                         |
| 首頁、看板、明細的 GET 條件，派遣截斷與報表失敗                  | `d2dcad017b` 首頁仍發三個舊查詢，兩個測試檔各一敗 → `7118d5d394` 首頁 6 過，生命週期、時間窗及健康共 27 過                                                                   | [首頁測試](#營運後台映像建置)和 `pnpm exec vitest run tests/unit/ops-terminal-lifecycle-20261105/terminal-work-items.test.ts`，退出 1 → 0，`dashboard-ui-{red,green}.log`、`terminal-{red,green}.log` |
| PG 正式 schema 的時間窗、同時間排序與完整訂單串流                | `325503b7ac77c5bebf5c2c68c3ded0d81c7b107c` 增加 PG 反例，透過 `OwnedMobilityRepository.persistChanges` 寫入交易再回滾，與 `bounded-report-memory.test.ts` 合跑 16 過，無略過 | `timeout -k 15 550 bash "$src/verify/pg-tests.sh"`，退出 0，`postgres.log`。啟動遷移時為 `7118d5d394`，Vitest 前列印實測 SHA，兩版只差該測試                                                          |
| Chromium 正常頁面、慢來源及權限                                  | `7118d5d394` 中英文與空資料同第一輪基準，訂單、派遣、任務、報表超時及訂單 403 都有提示。客訴逾時後點重新整理恢復                                                             | 上游為合成伺服器。依下列命令，退出 0，`browser.log`、`interactive.log`。Next 提示 standalone 建置應用獨立 server 啟動，瀏覽器以 `next start` 實測並核對回應 SHA，負載執行 standalone                  |

`325503b7ac` 的 `pnpm --filter @drts/api exec vitest run` 選取監控、派遣單筆及取消、訂單合規、controller、repository、service、報表共 8 檔 256 過。`pnpm exec vitest run` 選取前述 27 項及跨實例報表、候選與指派、轉派健康共 6 檔 50 過。`pnpm --filter @drts/ops-console-web test --maxWorkers=1` 27 檔 252 過。三個 Python 套件同第一輪共 143 過。修改的 TS/TSX 通過 ESLint，連工作流程通過 Prettier。見 `regression-{api,root,ops}.log`、`workflow.log`、`lint.log`、`format.log`，均退出 0。這些是相關回歸，未在本機執行全倉 CI。

```bash
export SHA=$(git rev-parse HEAD)
DRTS_ENV=test timeout -k 15 130 node "$src/verify/browser.cjs" test normal empty \
  '/api/orders?recentDays=30&view=dashboard' '/api/dispatch/tasks?recentDays=30&view=dashboard' \
  '/api/driver/tasks?orderId=t1' '/api/reports/jobs?view=dashboard' denied
DRTS_ENV=development timeout -k 15 50 node "$src/verify/browser.cjs" interactive
```

### 完整 CI 的報表清單型別修正

Claude2 已獨立核准 `1306a49fe317bcfa44df78c021a2578b67432c0c`。[PR #5068 的完整 CI](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53267121884/job/164959658881) 隨後在 `pnpm run typecheck` 的根目錄檢查退出 2。`tests/unit/reporting-filing-cross-instance-read-20261029.test.ts:244` 對一般清單讀取 `jobId`，TypeScript 卻把首頁的僅含狀態回覆也列為可能結果。舊版獨立建置 API 及執行跨實例、路由測試 18 項都能通過，兩者均未檢查該呼叫端的型別。

`ReportingFilingController.listReportJobs` 現在依參數提供多載。省略 `view` 時沿用 `ReportingFilingService.listReportJobsForRead` 的完整項目型別，傳入 `"dashboard"` 時只公開 `status`，執行時才能確定的字串則保留兩種可能。Nest 路由、身分、服務查詢、專用匯出排除、稽核及序列化沒有變更。原跨實例測試未修改。`dashboard-reads.test.ts` 在同一組正式控制器回覆檢查兩種靜態型別及實際資料、筆數和拒絕案例。

開發 VM 證據相對於主目錄 `.local/shared-dev-web-response-stall-20270102/ci-53267121884/`。下表的修正版為 `6c6e1ec421d672c47a3e36c00804ea7235b5ab37`，舊版為上述 PR 原候選。

| 觸發情境                               | 舊版 → 修正版                                                                                          | 命令與紀錄                                                                                                                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 不帶 `view` 的跨實例讀取               | 舊版 `TS2339`、退出 2 → 修正版退出 0                                                                   | Node 22.24.0、pnpm 10.33.0 隔離容器執行 `pnpm typecheck:root`，見 `previous-root.log`、`corrected-root.log`。原 CI 錯誤見 `hosted-typecheck.txt`                                                  |
| 完整清單可讀所有欄位、首頁只取狀態     | `1b7446a7f50a3de032c2714d08e54ed3fb0a6f93` 只加斷言，原呼叫和完整項目型別都失敗，退出 2 → 修正版退出 0 | `pnpm exec tsc -p "$src/ci-53267121884/tsconfig.reports.json" --noEmit`，繼承根目錄設定，只選上述兩個測試檔。見 `reports-red.log`、`new-assertions-red.log`、`reports-green.log`                  |
| HTTP 回覆與存取邊界                    | 編譯後兩版控制器 JS 的 SHA-256 同為 `93a18af249cda6ffe75529d54e2b14085d4f0aa6c74027719056f06946460ba7` | `pnpm --filter @drts/api build`、`pnpm --filter @drts/api exec tsc -p tsconfig.json` 及 `sha256sum --check` 均退出 0。見 `base-api.log`、`emitted.log`、`old-controller.sha256`、`compare-js.log` |
| 報表、跨實例、匯出、路由及結案清單     | 首輪 65 過，`terminal-work-items.test.ts:391` 在 5 秒逾時，退出 1。相同命令與時限重跑 66 過，退出 0    | `pnpm exec vitest run --maxWorkers=1`，五檔路徑見 `reports-runtime.log`、`reports-recheck.log`。首頁另 6 過，API 監控、匯出及限流另 64 過，見 `dashboard.log`、`api-service.log`                  |
| 正式資料庫清單反例、唯讀工具與工作流程 | PostGIS 16 項無略過，三組 Python 143 項，ESLint、Prettier 均退出 0                                     | 沿用上節 `verify/pg-tests.sh` 和 Python 命令。見 `postgres.log`、`tools.log`、`lint.log`、`format.log`                                                                                            |

首次並行建置、根目錄檢查碰到 worker 的記憶體限流，兩者退出 124。第一個離線容器的 pnpm 嘗試切換版本，在啟動 tsc 前停止，退出 137。上表使用本機已備妥的 pnpm 10.33.0。完整 `pnpm run typecheck` 記於 `full-typecheck.log`。最終提交的建置和瀏覽器重驗以 `candidate-*.log` 的 SHA 為準，兩站同發與完整清單比對見 `recheck/{latency,compare,assign}.log` 及 `recheck/checks`。這些 VM 檢查均不代替新候選的獨立審查、必要 CI 與合併紀錄。

**未涵蓋的負載**　Claude2 在舊候選另測兩次重疊的無條件 `GET /api/dispatch/tasks`。此路徑會重算所有即時 ETA，在 2 vCPU 合成情境下取消需 5.681 秒。歷史第三、四窗各見一次讀取，未見兩次重疊。詳主目錄 `.local/review-shared-dev-web-response-stall-20270102/README.md`。本輪只修正型別，仍無法從歷史紀錄逐筆判定雲端成因。

### 營運後台映像建置

SHARED-DEV-OPS-IMAGE-BUILD-20270102 處理 [deploy-dev 53289129432 的建置失敗](https://github.com/ajoe734/drts-fleet-platform/actions/runs/53289129432/job/165029598823)。`a83c8ac2c9e19d021c6cac2866a6d23b3541ece3` 的營運後台 `tsconfig.json` 排除套件根目錄的 `tests`，仍會檢查 `app/dashboard/tests/unit/page.test.ts`。完整工作樹有共用的 `ui-module-loader`，營運後台 Dockerfile 沒有複製根目錄 `tests`，因此 Next.js 在第 8 行找不到該模組。

重跑前先建置 `@drts/contracts` 和 `@drts/control-plane-auth`。從專案根目錄執行下列命令。第一行也是 `ci-integ.yml` 現在的首頁檢查，後續整包測試照常執行。

```bash
pnpm --filter @drts/ops-console-web exec vitest run tests/unit/ops-dashboard-page.test.ts
pnpm --filter @drts/ops-console-web test --maxWorkers=1
pnpm test:unit tests/unit/web-image-build-scope-20270102
```

開發 VM 使用 Node 22.23.2、pnpm 10.33.0，紀錄在主目錄 `.local/shared-dev-ops-image-build-20270102/`。各檔開頭有完整 SHA 和命令，最後一行是退出碼。最終候選重跑見 `candidate-*.log`。

| 驗收項                        | 舊版與修正版                                                                                                                                                                                                                  | 證據與限制                                                                                                                                                                 |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 隔離建置                      | `image-next.sh` 用 `git archive` 只取 Dockerfile 的 deps、build 所複製來源，確認沒有根目錄 `tests`，執行 `pnpm --filter @drts/ops-console-web build`。基線 TS2307 退出 1，`5d210c5837` 產生 standalone 的 `server.js`，退出 0 | `image-before.log`、`image-moved.log`。驗證 Next.js 建置，未打包 Expo、推送映像或部署                                                                                      |
| 首頁案例與產品行為            | `5d210c5837` 搬移原檔，只調整 loader 和應用根目錄兩個相對路徑。搬移前後 6 項均通過，套件 28 檔 258 項通過，退出 0                                                                                                             | `dashboard-base.log`、`dashboard-moved.log`、`ops-moved.log`。首次缺 contracts 的 dist，補建後重跑。沿用正式頁面與合成上游，未改產品程式                                   |
| 合併前檢查                    | `ac89e91118` 依各站實際 tsconfig 取檔，以 TypeScript 解析靜態模組路徑，對照各站 Dockerfile 的 COPY。平台管理站單獨複製 loader，允許該檔。還原基線原檔後僅營運後台第 8 行失敗，移除後 12 站通過                                | `check-guard.sh original`、`restored-red.log`、`guard-green.log`，退出 1 → 0。`namespace-red.log` 另驗證 `export * as` 也會被擋。涵蓋現有單行 COPY，不推算執行時拼接的路徑 |
| CI 測試入口                   | 搬移後舊 `--dir` 找不到測試，退出 1。`28030243d1` 改指新檔，6 項通過，工作流程契約、分片及逾時共 45 項通過，退出 0                                                                                                            | `ci-old-dir.log`、`ci-new-file.log`、`workflow-tests.log`、`unit-workflow.log`                                                                                             |
| 同候選獨審、必要 CI、合併 dev | 以原卡交接的候選 SHA 及 PR 為準                                                                                                                                                                                               | 待 Claude2 獨審及 GitHub bus 收錄結果                                                                                                                                      |
