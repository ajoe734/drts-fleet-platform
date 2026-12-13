# SR-LIVE-PUSH-001 夥伴原生通知 B／C 驗收規格與離線回歸對照

狀態：**待驗（尚未取得真實夥伴端點／原生 App 授權資源，未執行真實外送與真機實測）**

---

## 1. 任務追溯與接回位置

| 項目                             | 說明                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 原卡（外部驗收與最終交付）       | `SR-LIVE-PUSH-001`（`status: blocked`，`external_gate: true`）。保留全部真實外部操作、指定共享環境驗收與六項 `required_acceptance`；本開發子卡不改動原卡狀態、不改原卡候選、不代行外部操作。                                                                                                                                                                                                                                                              |
| 開發子卡（本文件撰寫與離線核對） | `SR-LIVE-PUSH-001-DEV`（Owner：`Gemini`、Reviewer：`Claude2`）。只處理可獨立驗證之驗收規格修正與離線回歸對照；經獨立審查及同版 CI 合併至 `dev` 後，須將最終候選 SHA、PR 參照與同版 CI 結果接回原卡 `SR-LIVE-PUSH-001` 及本文件 `docs/04-uat/system-remediation-20260906/SR-LIVE-PUSH-001.md`。                                                                                                                                                            |
| 草稿來源與分支比對               | 取自專用工作區 `/home/lupin/.local/state/development-supervisor/work/docs/04-uat/system-remediation-20260906/SR-LIVE-PUSH-001.md`（基準 `a9fe501a14bc84e17fd06f0c7728892095e9c16d`、SHA256 `828f5c86a45457a4f5aee93ab8533d83a9f049d597b7e37146cd0b105a0c8d7f`）。已比對最新 `origin/dev`（`0c84d3253`，`dev` 原無本文件且無其他既有修改），修正原草稿將 B 層與 C 層前置條件混用之處，補齊冷啟動收件／點擊與負向邊界案例，並逐項對照離線測試與未實測項目。 |

權威設計依據：

- [夥伴通知 SA/SD v1.0](../../02-architecture/partner-notification-20260917/01_system_sa_sd.md)（§1 六項決策、§3 端點綁定與治理、§4 訂單路由快照、§5 五類事件與 2026-10-05 決定 A 取消通知、§6 酬載與隱私、§7 `delivered` 證據階梯、§8 單一重試 owner、§9 錯誤分類、§10 點擊回行程、§14 A／B／C 三層驗收）
- [乘客通知依來源分流補篇](../../02-architecture/passenger-notification-channel-routing-20261006.md)（D1–D3 管道分流與 `no_notification_channel`、D2 雙快照互斥）
- [A 層受控接收器 QA 紀錄](./SR-PARTNER-NOTIFY-QA-20260917.md)（僅供內部回歸參考，`controlled_receiver_verified` 不可替代 B 層或 C 層）

---

## 2. 共用紀錄與去識別規範

1. **三層嚴格隔離**：B 層（夥伴端點）與 C 層（夥伴原生裝置）須各自建立獨立驗收紀錄。不得以 A 層（受控接收器）關閉 B 層，也不得以 B 層（`partner_accepted`）冒充 C 層（`device_received` / `opened`）。受控接收器僅供內部回歸測試使用。
2. **版本綁定與必填欄位**：每筆實測紀錄須完整記載：
   - 基準完整 SHA（Base SHA）
   - 候選完整 SHA（Candidate SHA）
   - 實際部署 SHA（Deployed SHA，於授權共享環境驗證）
   - 執行命令與實際退出碼／結果
   - UTC 時間戳
   - 去識別資源代號（端點代號、裝置代號、測試帳戶代號）
   - 受控證據索引
   - 若基準／候選／部署版本不符，必須分開保存紀錄，不得混用舊版結果。
3. **分段延遲時間戳（SA/SD §14）**：須分開記錄 `occurred → queued`、`queued → attempt`、`attempt → partner_accepted`、`partner → device/open` 之時間戳，不得將夥伴端點 HTTP 回應時間冒充裝置送達延遲。
4. **隱私與機密禁令（SA/SD §6）**：驗收紀錄與證據索引嚴禁附帶原始推播內文個資（電話、住戶姓名、房號、地址、起訖點、GPS、軌跡、車牌、司機姓名、支付資料）、帳號憑證、簽章 secret、access token、handoff artifact 或可登入跳轉網址。

---

## 3. B 層與 C 層分開之前置條件與證據要求

> 原草稿將「端點代號、原生 App 版本、測試裝置代號」並列為單一前置條件並停止整組外送。依 SA/SD §14，B 層與 C 層屬於不同責任邊界與閘門，前置條件與證據要求必須分開核對。

### 3.1 B 層：真實夥伴 HTTPS 端點層（目標狀態：`partner_endpoint_verified`）

#### B 層前置條件（缺任一項即停止 B 層外送；不得以平台自建端點或受控接收器替代）

1. **授權夥伴與隔離公開 HTTPS 端點**：取得授權方書面確認之真實夥伴身分與隔離測試用公開 HTTPS 端點代號（不跟隨 HTTP redirect，禁止私有／loopback／link-local／metadata IP 與混雜私有位址之 DNS 解析）。
2. **綁定狀態與指紋一致**：`PartnerEntryNotificationBinding` 狀態須為 `ready`，且符合 `entry.tenantId == binding.tenantId == webhook.tenantId`、`entry.partnerId == binding.partnerId`、entry 為 `active`、webhook 為 `active`，並已完成對應 `binding.version` 與當前 `validatedEndpointFingerprint` 之合約測試（`passenger.notification.test.v1`）。
3. **顯式事件 Allowlist**：端點 `events` 與綁定 `eventTypes` 皆須顯式訂閱允許測試之 `passenger.<event>.v1` 事件（禁止 wildcard；測試取消通知須顯式訂閱 `passenger.trip_cancelled.v1`）。
4. **簽章與政策凍結確認**：確認 HMAC-SHA256 簽章密鑰版本，以及已核准之端點重試政策（`maxAttempts`、backoff 初始值／倍數／上限、10 秒平台連線＋讀取總 deadline、4 KiB ack body 上限）。

#### B 層證據要求（對應原卡 `authorized_partner_test_endpoint`、`partner_endpoint_receipt_and_durable_outbox_evidence`、`live_candidate_sha`）

1. 授權方核准之去識別端點代號與綁定設定快照（含 `bindingId`、`version`、`validatedEndpointFingerprint`）。
2. 實際 HTTPS request／response 遮罩證據：含 HMAC-SHA256 簽章驗簽結果、HTTP 200／201／202 狀態碼、wire payload allowlist 核對及無 SA/SD §6 禁用欄位檢查。
3. 匹配之 `partner_ack_v1` 回執：`notification_id`、`delivery_id`、`partner_entry_slug` 三者須與本次派送一致，`status` 為 `accepted` 或 `duplicate`，且帶有非空真實 `receipt_id`（嚴禁 `receipt-${outboxId}` 合成回執）。
4. 持久 outbox 與關聯資料表回讀：`ops.consumer_notification_outbox`、`mobility.phase1_order_partner_notification_routes`、`mobility.phase1_partner_notification_sequences`、`mobility.phase1_partner_notification_delivery_contexts`、`ops.phase1_push_delivery_claims`／`ops.phase1_push_delivery_receipts`；核對 `deliveryTarget=partner_endpoint`、`deliveryStage=partner_accepted`、`downstreamStatus=unknown` 與重試時傳出完全相同 bytes。

### 3.2 C 層：夥伴原生 App 與真實測試裝置層（目標狀態：Pilot 放行）

#### C 層前置條件（缺任一項即停止 C 層實測；須在 B 層端點與持久 outbox 路徑核實後執行）

1. **B 層路徑可用**：對應 `entrySlug` 之 B 層端點、簽章、匹配 ACK 與持久 outbox 路徑已核實可用（但 B 層通過不等於 C 層通過）。
2. **授權原生 App 版本與平台範圍**：授權方確認可實測之夥伴原生 App 版本與支援平台清單（夥伴支援雙平台時，iOS 與 Android 均須驗證；僅支援單平台時須於紀錄明列未支援平台限制）。
3. **授權測試裝置與系統權限紀錄**：已授權之去識別測試裝置代號與 OS 版本，並預先確認裝置之系統通知權限狀態（若使用者於 OS 關閉通知權限，不得宣稱裝置必然收件）。
4. **授權測試住戶與負向對照條件**：已核身之授權測試住戶帳戶（活躍 `PartnerUserIdentityLink`），以及供登出（link revoked）、切換帳戶、錯 `entrySlug` 驗證之對照測試帳戶／條件與允許事件範圍。

#### C 層證據要求（對應原卡 `authorized_test_device`、`device_delivery_evidence`、`native_notification_click_fresh_handoff_evidence`、`live_candidate_sha`）

1. 授權方核准之原生 App 版本、平台清單與去識別測試裝置代號索引。
2. **背景與冷啟動收件證據**：裝置於**背景（background）**及**冷啟動（cold start，App 完全終止狀態）**實際收到推播通知之去識別證據（含事件代號、裝置端接收 UTC 時間戳、與夥伴 `receipt_id`／回執時間對照、以及允許重送情境下同一事件不重複呈現之去重確認）。
3. **點擊通知取得 fresh handoff 證據**：於背景與冷啟動點擊通知後，原生 App 確認當前登入住戶、透過夥伴後端呼叫 `POST /api/partner/entries/{entrySlug}/notification-navigation/resolve` 取得全新短期單次 handoff（120 秒、single-use）、交換 fresh HttpOnly session 並依最新訂單狀態導向正確畫面（`assigned → trip`、`cancelled → cancelled`、`completed → receipt`）之去識別證據。
4. **負向安全與清理證據**：session 失效、App 登出（link `revoked`）、切換住戶帳號、錯 `entrySlug`、重放已消耗／逾時 artifact 均被一致拒絕（403／一致不可用提示，無訂單枚舉），既有合法 session 不被未授權覆寫或已登出清理完成，且導航失敗不自動新建訂單。

---

## 4. 驗收步驟、拒絕條件與待附證據總表

| 編號與步驟                                        | 所屬層級 | 驗收及拒絕條件                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 待附證據                                                                                |
| ------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **B-1** 派車、改派、ETA、到場、乘車證明與取消出列 | B 層     | 每筆事件須比對建單凍結之 `OrderPartnerNotificationRoute`、單調 `event_sequence`、不可變 `delivery_context` 與單一 claim／lease／fence owner；取消訂單寫入 `trip_cancelled`（TTL 7 日，固定文案）並令先前未送之派車／改派／ETA／到場通知轉為 `notification_obsolete`，取消通知本身須繼續投遞。若任一階段缺 route（`route_missing`）、雙快照並存（`route_ambiguous`）或 entry 變更租戶（`owner_changed`），須停止外送且不得猜測收件人。                                                                                           | 事件代號、投遞代號、路由快照代號、`event_sequence`、重試次數與 outbox／context 最終狀態 |
| **B-2** 夥伴 ACK、重試與錯誤分類                  | B 層     | 僅限 HTTPS 200／201／202，且回應 JSON 的 `notification_id`、`delivery_id`、`partner_entry_slug` 三者一致、`status` 為 `accepted` 或 `duplicate`、並附非空真實 `receipt_id`，始得記為 `partner_accepted`。204、空 body、HTML 200、缺 `receipt_id`、超過 4 KiB、無 body reader、讀取中斷或 ID 錯配須拒絕（`partner_ack_invalid`／`manual_only`），嚴禁合成回執。逾時重試須送出完全相同 bytes 並接受 `duplicate`；不超過凍結 `maxAttempts`；不啟動第二套 tenant retry timer；ack 後 DB 寫入失敗須拋未知錯誤並在 lease 到期後恢復。 | 去識別關聯表、遮罩 HTTP request／response、真實 `receipt_id`、失敗重試與恢復紀錄        |
| **B-3** 隱私 allowlist、端點安全與非夥伴管道排除  | B 層     | 核對 wire payload 不含 SA/SD §6 禁用欄位；確認公開 HTTPS／禁 redirect／禁私有位址。電話、無人語音、企業派車、夥伴人員代訂與外部平台轉單之 `no_notification_channel`（`retryDisposition=none`）須**另列為預期未投遞**，不得計入 B／C 成功數，也不得啟用第一方備援或 Web Push 補足結果。                                                                                                                                                                                                                                          | payload 欄位遮罩檢查表、端點安全檢查結果、預期未投遞對照計數                            |
| **C-1** 原生 App 背景收件與去重                   | C 層     | 原生 App 處於背景狀態時接收授權事件；逐事件比對夥伴 `receipt_id`／回執時間與裝置收件時間。於允許重送測試案例中，核對同一 `notification_id` 於裝置端無重複呈現；若某平台不支援或裝置通知權限關閉，須明列限制。                                                                                                                                                                                                                                                                                                                   | 夥伴端回執時間與裝置端（iOS／Android）背景收件時間對照、去重呈現結果                    |
| **C-2** 原生 App 冷啟動收件與點擊後 fresh handoff | C 層     | 原生 App 完全終止（冷啟動、無記憶體會話）時接收系統推播；點擊該通知啟動 App 後，須先核對當前登入住戶，透過夥伴後端呼叫 resolve API 取得全新短期單次 handoff，建立 fresh HttpOnly session 並導入正確訂單與最新正式狀態頁面（`trip`／`cancelled`／`receipt`），不得呈現推播內過期車牌／ETA／狀態；同時確認原 handoff artifact 不可重用（120 秒／single-use）。                                                                                                                                                                    | 冷啟動系統推播收件紀錄、resolve 新交接結果、頁面最終狀態判定與重放拒絕紀錄              |
| **C-3** 背景通知點擊後 fresh handoff              | C 層     | App 自背景點擊通知後，取得新 handoff、建立 fresh HttpOnly session、載入正確訂單及最新正式狀態，並確認舊交接不可重用、不沿用過期通知欄位。                                                                                                                                                                                                                                                                                                                                                                                       | 新交接結果、頁面狀態判定與單次消耗清理紀錄                                              |
| **C-4** 冷啟動與點擊負向及安全邊界案例            | C 層     | 涵蓋：session 失效後冷啟動點擊、App 登出（link `revoked`）、切換不同住戶帳戶後點擊前一位住戶通知、跨 `entrySlug` 存取、已結束／已取消行程點擊、重放已消耗或超過 120 秒之過期 artifact。所有越權或失效案例均須回 403／一致不可用訊息（無訂單枚舉）、保留合法既有 session 不被未授權覆寫或完成登出清理、且導航失敗不得自動建立新訂單。                                                                                                                                                                                            | 負向案例測試矩陣、403／409／410 拒絕結果與 session 狀態／清理確認                       |

---

## 5. 既有離線回歸測試逐項對照與未實測項目

### 5.1 本輪已實測通過之離線測試（總計 13 個測試檔、140 個測試通過，0 跳過，退出碼 0）

| 對應驗收領域                                                           | 既有離線測試檔案                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 實測涵蓋行為                                                                                                                                                                                                                                                                                                            | 本輪實測結果與 Mock／Stub 邊界                                                                                                            |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **B-2** 匹配 ACK（`partner_ack_v1`）                                   | [webhook-dispatch-partner-ack-v1.test.ts](../../../tests/unit/system-remediation/sr-partner-notify-ack-20260917/webhook-dispatch-partner-ack-v1.test.ts)                                                                                                                                                                                                                                                                                                               | 保留一般 tenant webhook status-only 不讀 body；驗證 200 `accepted`／201 `duplicate` 與非合成 `receipt_id`；拒絕 204、空 body、HTML 200、ID 錯配、缺 `receipt_id`、非法狀態、>4 KiB、無 body reader、讀取中斷及 500 非 2xx 狀態。                                                                                        | **14/14 passed**（exit 0）。Mock：`WebhookFetch`；未連真實夥伴端點。                                                                      |
| **B-2** 精準派送 façade 與單次嘗試治理                                 | [partner-notification-dispatch-facade.test.ts](../../../tests/unit/system-remediation/sr-partner-notify-ack-20260917/partner-notification-dispatch-facade.test.ts)                                                                                                                                                                                                                                                                                                     | 驗證 `dispatchNotificationAttemptByWebhookId` 精準端點查找、caller scope 驗證、單次嘗試派送與回執解析。                                                                                                                                                                                                                 | **13/13 passed**（exit 0）。Mock：`WEBHOOK_FETCH` 與記憶體 `TenantPartnerService`。                                                       |
| **B-1 / B-2** 持久 outbox claim／lease／fence 與回執交易               | [push-delivery-durability.test.ts](../../../tests/unit/system-remediation/sr-push-durability-20260911/push-delivery-durability.test.ts)、[repository.test.ts](../../../tests/unit/system-remediation/sr-partner-notify-transport-20260918/repository.test.ts)                                                                                                                                                                                                          | 驗證並行 worker claim 互斥、lease 到期 reclaim 遞增 `fence_token`、provider 失敗釋放 claim、ack 後 DB 失敗／fence 遺失拋 `PassengerPushPersistenceUnknownError`；驗證同一交易寫入 receipt／`delivery_contexts`／outbox outcome／釋放 claim，任一步失敗即 `ROLLBACK`。                                                   | **12/12 passed** + **8/8 passed**（exit 0）。Mock：DB client／provider port 測試替身，非真實 PostgreSQL。                                 |
| **B-1 / B-3** 路由快照凍結、事件序號與路由互斥                         | [multi-taxi-order-partner-notification-route.test.ts](../../../tests/unit/system-remediation/sr-partner-notify-route-20260917/multi-taxi-order-partner-notification-route.test.ts)、[owned-mobility-outbox-event-sequence.test.ts](../../../tests/unit/system-remediation/sr-partner-notify-route-20260917/owned-mobility-outbox-event-sequence.test.ts)、[route-exclusion.test.ts](../../../tests/unit/push-channel-route-exclusion-20261008/route-exclusion.test.ts) | 驗證建單凍結寫入 `OrderPartnerNotificationRoute`、`assignment_disclosure_ready` 與 `trip_cancelled` 同交易原子分配持久 `event_sequence`、以及夥伴與第一方路由快照表互斥檢查。                                                                                                                                           | **7/7 passed** + **6/6 passed** + **10/10 passed**（exit 0）。Mock：stub DB executor／services，非真實 PG advisory lock。                 |
| **B-3** 無管道與雙快照分流決策                                         | [channel-outcome-decision-table.test.ts](../../../tests/unit/push-channel-router-20261006/channel-outcome-decision-table.test.ts)                                                                                                                                                                                                                                                                                                                                      | 驗證 `none → no_notification_channel`（`retryDisposition=none`、`result=provider_not_configured`）、`ambiguous → route_ambiguous`（`manual_only`、`provider_error`）、`first_party_app → configuration_blocked`。                                                                                                       | **3/3 passed**（exit 0）。純函式決策表，無 I/O。                                                                                          |
| **B-3** HTTPS 端點安全、DNS 隔離與綁定治理                             | [https-client.test.ts](../../../tests/unit/system-remediation/sr-partner-notify-transport-20260918/https-client.test.ts)、[governance.test.ts](../../../tests/unit/system-remediation/sr-partner-notify-transport-20260918/governance.test.ts)、[partner-notify.test.ts](../../../tests/unit/system-remediation/sr-partner-notify-qa-20260917/partner-notify.test.ts)                                                                                                  | 驗證拒絕 loopback／link-local／metadata 位址與混雜私有 DNS，僅允許公開 HTTPS；驗證綁定狀態轉移、版本衝突 409 與啟動門檻。                                                                                                                                                                                               | **16/16 passed** + **24/24 passed** + **5/5 passed**（exit 0）。Mock：`node:https`／`node:dns`（於 `https-client.test.ts`）。             |
| **C-2 / C-3 / C-4** 點擊通知 resolve API 與 BFF fresh handoff 生產路徑 | [partner-notification-navigation.test.ts](../../../tests/unit/system-remediation/sr-partner-notify-nav-20260917/partner-notification-navigation.test.ts)、[notification-navigation-production-path.test.ts](../../../tests/unit/system-remediation/sr-partner-notify-nav-20260917/notification-navigation-production-path.test.ts)                                                                                                                                     | 驗證 resolve 拒絕無 API key、缺路由、跨租戶、identity link `revoked`（logout）與乘客 ID 不符（account switch），並依最新狀態（`assigned→trip`、`cancelled→cancelled`、`completed→receipt`）簽發 handoff；驗證 BFF 單次消耗、重放（403／409）、>120 秒過期（403／410）、跨 entry 與跨 subject 403 且不破壞既有 session。 | **8/8 passed** + **14/14 passed**（exit 0）。Mock：記憶體 `next/headers` cookie jar 與 `embed-api` bridge stub，非真實原生 App／WebView。 |

### 5.2 未實測與受環境限制項目（明確保留待驗，不計為通過）

1. **`transport.test.ts` 與 `worker.test.ts` 本機依賴缺口（待同版 CI 核對）**：
   - [transport.test.ts](../../../tests/unit/system-remediation/sr-partner-notify-transport-20260918/transport.test.ts) 與 [worker.test.ts](../../../tests/unit/system-remediation/sr-partner-notify-transport-20260918/worker.test.ts) 覆蓋 `MultiTaxiModule` DI 綁定、派車／取消不變 bytes 重試與 `duplicate` 處理、5 次 `maxAttempts`、事件過期／取代／作廢及 worker 重啟恢復。
   - 本輪於隔離工作樹執行 `transport.test.ts` 時，因工作樹未安裝 `apps/api/node_modules/nodemailer`（由 `MultiTaxiModule` 間接引入之 `remote-smtp-mail.transport.ts` 匯入），報 `Cannot find package 'nodemailer'`（exit 1）；`worker.test.ts` 亦匯入 `MultiTaxiModule`，故兩者皆**不計入本機通過數**，列為待同版完整依賴 CI 驗證項目。
2. **真實 PostgreSQL 與 A 層受控環境整合測試（受 VM 限制未於本機執行）**：
   - 依 VM 限制不於本機啟動 PostgreSQL、產品服務、瀏覽器測試伺服器或 Docker Compose。歷史 A 層 `controlled_receiver_verified` 證據見 [SR-PARTNER-NOTIFY-QA-20260917.md](./SR-PARTNER-NOTIFY-QA-20260917.md)，僅代表內部受控接收器驗證，不得替代 B／C。
3. **B 層真實夥伴 HTTPS 端點實測（未執行）**：
   - 缺少授權方確認之真實夥伴測試端點（`authorized_partner_test_endpoint`）與實際往返回執／持久 outbox 線上證據（`partner_endpoint_receipt_and_durable_outbox_evidence`）。
4. **C 層真實夥伴原生 App 與真機實測（未執行）**：
   - 缺少授權原生 App 版本（iOS／Android）與真實測試裝置（`authorized_test_device`）、背景與冷啟動收件實證（`device_delivery_evidence`），以及真機點擊背景／冷啟動通知後取得 fresh handoff、登出／換帳／錯 entry 驗證證據（`native_notification_click_fresh_handoff_evidence`）。
5. **指定共享環境部署與 `live_candidate_sha` 實測（未執行）**：
   - `pnpm exec playwright test -c playwright.system-remediation.config.ts sr-live-push-001` 須於取得外部授權資源後，在授權共享環境對指定部署 SHA 執行，並綁定最終 `live_candidate_sha`。

---

## 6. 原卡 `SR-LIVE-PUSH-001` 六項保留驗收與接回檢查表

| `required_acceptance` 鍵值                             | 所屬層級 | 目前狀態           | 原卡接回條件（外部實測取得後補齊）                                                                 |
| ------------------------------------------------------ | -------- | ------------------ | -------------------------------------------------------------------------------------------------- |
| `authorized_partner_test_endpoint`                     | B 層     | 待驗（保留於原卡） | 授權方確認真實夥伴測試端點代號、綁定 `ready` 快照與允許事件清單                                    |
| `partner_endpoint_receipt_and_durable_outbox_evidence` | B 層     | 待驗（保留於原卡） | 遮罩 HTTPS request／response、真實 `accepted`/`duplicate` `receipt_id` 與持久 outbox／context 回讀 |
| `authorized_test_device`                               | C 層     | 待驗（保留於原卡） | 授權原生 App 版本、平台範圍（iOS／Android 或單平台限制）與去識別測試裝置代號／通知權限紀錄         |
| `device_delivery_evidence`                             | C 層     | 待驗（保留於原卡） | 裝置於背景與冷啟動收件之 UTC 時間戳、夥伴回執時間對照與重送去重不重複呈現紀錄                      |
| `native_notification_click_fresh_handoff_evidence`     | C 層     | 待驗（保留於原卡） | 背景與冷啟動點擊取得短期單次 fresh handoff、導入正確訂單最新狀態與負向／清理紀錄                   |
| `live_candidate_sha`                                   | B＋C 層  | 待驗（保留於原卡） | 指定共享環境部署之實際完整候選 SHA 與同 SHA 檢查／實測命令結果                                     |

---

## 7. `AI_COLLABORATION_GUIDE.md` §0.7 交付品質與驗收對照表（`SR-LIVE-PUSH-001-DEV`）

| Finding／驗收項                                                   | 原始碼依據與修改位置                                                                                                                                                                                                                              | 舊版重現 → 修正版結果                                                                                                                                                                                                    | 命令、退出碼、執行版本與證據位置                                                                                                                                                                                                                                                       | 未驗項與具體限制                                                                                                     |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| 分開列出 B 夥伴端點與 C 原生裝置的前置條件及證據要求              | [01_system_sa_sd.md](../../02-architecture/partner-notification-20260917/01_system_sa_sd.md) §1、§3、§7、§14；修改 [SR-LIVE-PUSH-001.md](./SR-LIVE-PUSH-001.md) §3                                                                                | 草稿 `828f5c86...` 將 B 端點與 C 原生 App／裝置前置條件混為同一段且整組停止 → §3.1 與 §3.2 明確拆分 B 層與 C 層前置條件、停止條件及各自對應 `required_acceptance` 證據                                                   | 本機文件比對與連結檢查 `python3` script（25 links checked, `missing=0`, exit 0）；基準 `0c84d3253`                                                                                                                                                                                     | 尚未取得真實夥伴端點與原生 App 授權；B／C 實測留原卡 `SR-LIVE-PUSH-001`                                              |
| 涵蓋匹配 ACK、持久 outbox、背景與冷啟動收件及點擊後 fresh handoff | [01_system_sa_sd.md](../../02-architecture/partner-notification-20260917/01_system_sa_sd.md) §4–10；[passenger-notification-channel-routing-20261006.md](../../02-architecture/passenger-notification-channel-routing-20261006.md) D1–D3；修改 §4 | 草稿僅簡略提及背景送達與點擊，缺冷啟動與負向邊界案例 → §4 補齊 `B-1`～`B-3` 與 `C-1`～`C-4`（含冷啟動收件、點擊取得 fresh handoff、單次消耗、登出／切換帳號／錯 entry／逾時拒絕與 `no_notification_channel` 隔離）       | `timeout 180s pnpm exec vitest run tests/unit/system-remediation/sr-partner-notify-ack-20260917/webhook-dispatch-partner-ack-v1.test.ts tests/unit/system-remediation/sr-partner-notify-nav-20260917/partner-notification-navigation.test.ts`（**2 files / 22 tests passed, exit 0**） | 真實裝置背景／冷啟動與真機 OS 通知權限尚未實測                                                                       |
| 逐項對照既有離線測試並明列未實測部分                              | §5.1 與 §5.2 對照 13 個離線通過套件及 2 個缺本機 `nodemailer` 套件                                                                                                                                                                                | 草稿僅列 2 個測試檔超連結 → §5.1 逐項映射 ACK、façade、outbox durability／repository、route／sequence／exclusion、channel decision table、HTTPS／governance／QA 與 navigation resolve／BFF 生產路徑；§5.2 明列未實測項目 | 11 個持久／路由／安全／導向相關離線套件 `timeout 180s pnpm exec vitest run ...`（**11 files / 118 tests passed, exit 0**）；`transport.test.ts` 本機缺 `nodemailer`（exit 1，未計通過）                                                                                                | `transport.test.ts`、`worker.test.ts` 待同版完整依賴 CI；PG 實庫、Playwright 與 B／C 實測未於 VM 執行                |
| 文件連結及差異檢查通過並完成獨立審查與同版 CI                     | [SR-LIVE-PUSH-001.md](./SR-LIVE-PUSH-001.md)、[AI_COLLABORATION_GUIDE.md](../../../AI_COLLABORATION_GUIDE.md) §0.7                                                                                                                                | 新增規範文件經連結檢查、Prettier 格式檢查、staged 生成物檢查與 `git diff --cached --check`                                                                                                                               | `prettier --check`、`git diff --cached --check`、`check_staged_generated_files.py --staged`、`check_commit_trailers.py` 皆 exit 0（詳見交付候選紀錄）                                                                                                                                  | 獨立審查（`Claude2`）與同版 GitHub CI 待 `handoff` 後由審核流程與 GitHub bus 記錄，完成後接回原卡 `SR-LIVE-PUSH-001` |
