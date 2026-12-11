# 自有接送點資料：觀測、營運審核與產品使用

- 任務：`VOICE-GEO-OWNED-PICKUP-POINTS-DESIGN-20261211`；owner Codex，獨立 reviewer Claude。
- 日期：2026-12-11 UTC；狀態：目標設計，尚未實作。本文的新增欄位、流程與數值均為設計提案；§11 的產品／治理決策通過後才可啟用。
- 讀碼基準：`c50b7b211b4e60c0802cc550e4ce3e6726587b85`。本任務只新增本文，不改 consumer、資料庫、UI 或部署。

## 1. 決策來源與邊界

[團隊 R03 回覆 §3.8 F13，2026-12-11 補充、決定 3](https://github.com/ajoe734/drts-fleet-platform/blob/e07ebb1cb82d3ed455136d1d85ca76ecd2eb92d3/docs/04-uat/voice-llm-verification-response-r03-20261210.md#38-f13位置-metadata部分同意程式缺口修正資料來源待決策)要求長期累積司機實際接客位置，經營運審核，並讓自駕核准接送點沿用。該回覆目前在 PR #3743 的固定候選，未假設已合併。

同節決定 1、2 分別交由 `VOICE-R03-GEO-ORDINARY-TAXI-PICKUP-ALIGN-20261211` 與 `VOICE-R03-GEO-GOOGLE-DESTINATIONS-20261211` 承接。本文不取代這兩項：一般計程車能定位且符合產品政策時，不以自有點庫存在為接單前提；乘客確認的入口／方位是會合備註，不能升格為合法停靠或無障礙認證。依據為[對話地理設計 §3.1–3.3、§4](target-voice-multilingual-and-conversational-geo.md)。

自有點庫補的是「經審核可供特定產品、時段使用的實際接送位置」，不是另一套地圖、旅程追蹤或訂單權威。司機成功接客，只能證明曾有一次會合，不能證明該處允許停靠、適合輪椅或可供自駕。一般產品核准也不能自動成為自駕核准。

L1 限制仍適用：`phase1_prd_detailed_v1.md` §4.2 的 `av_pilot`、§16.1，及 `phase1_service_contracts_v1.md` §9 僅保留 Phase 2 接點。本文設計自駕可沿用的資料，不啟用 AV runtime，不改 owned／forwarded 權威。

## 2. 可重用資料與流程盤點

以下均核對實際 schema／symbol；「可重用」不表示資料已足以核准點位。

| 資料／流程                | 檔案、symbol／資料表                                                                                                                                                                                                                                                                                                                                    | 現況、沿用方式與缺口                                                                                                                                                                                                                                                                                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 到達、開始、完成接客旅程  | `apps/api/src/modules/owned-mobility/owned-mobility.controller.ts`：`arrivePickup`、`startDriverTask`、`completeDriverTask`；`owned-mobility.service.ts`：`arrivedPickup`、`startDriverTask`、`recordOwnedWaypointVisit`、`applyCompleteDriverTask`                                                                                                     | 既有 driver realm、`driver:write` 與 `assertDriverTaskAccess` 驗證所屬任務。`arrived_pickup → on_trip`、`startedAt`、`driver.started_trip` trace 可作接客里程碑。旅遊路線另走 pickup_depart waypoint 路徑，蒐集必須涵蓋，不能只攔單一路徑。                                                                                             |
| 實際起點座標的缺口        | `packages/contracts/src/index.ts`：`DriverStartTaskCommand` 只有 `startedAt`；`DriverArrivedPickupCommand` 只有時間與可選 waypoint sequence                                                                                                                                                                                                             | 事件沒有接客 GPS。不能把 `order.pickup` 的預訂座標當成實際接客點，不能從完成時的 GPS 回推起點。後續在既有開始交易旁建立最小觀測投影，不創建第二套開始／完成事件。                                                                                                                                                                       |
| 訂單與 trip 權威          | `infra/migrations/V0006__ops_orders_dispatch_and_trips.sql`：`ops.orders`、`dispatch_assignments`、`trips`、`dispatch_trace_logs`；`V0011__phase1_runtime_snapshots.sql`：`ops.phase1_owned_orders`、`phase1_driver_tasks`、`phase1_dispatch_trace_logs`；`owned-mobility.repository.ts`：`listDriverTasksForRead`、`findDriverTaskForRead`、持久化方法 | 基礎 relational trip 與目前 runtime JSON snapshot 並存；現行 service／repository 路徑才是抽取入口，不另造 trip 表或假設 task ID 等於 V0006 trip UUID。資料型別與跨表映射須由 repository 解決。                                                                                                                                          |
| 完成旅程與法定紀錄        | `owned-mobility.service.ts`：`buildMultiTaxiCertificateEvent`、`buildMultiTaxiTripOperationalRecord`；`reporting.repository.ts`；`infra/migrations/V0135__multi_taxi_trip_record_truth_retention.sql`                                                                                                                                                   | 已有 `pickupAt = task.startedAt`、完成狀態、`reporting.multi_taxi_trip_operational_records` 與兩曆年保存／legal-hold guard。沿用完成事實；不複製路線摘要、車牌、費用、證明照或整段 route evidence 到點庫。不能只採 multi_taxi certificate 而漏掉其他 owned 產品。                                                                       |
| 司機位置事件              | `packages/contracts/src/phase1-delta-supply-eligibility.ts`：`DriverLocationHeartbeatEnvelope`；`infra/migrations/V0034__phase1_delta_supply_eligibility_mobile_reporting.sql`：`telemetry.driver_location_events`；`V0035__driver_location_event_id_text.sql`                                                                                          | 已有 eventId、deviceId、driverId、vehicleId、taskId、sequenceNo、recordedAt／receivedAt、lat／lng、accuracyM、workState、out_of_order。只在開始附近選一筆，不另設 GPS 上報管道或讀完整軌跡。event_id 已改 text，不能以早期 UUID schema 設計外鍵。                                                                                       |
| 最新位置與查驗            | `regulatory-registry.repository.ts`（`apps/api/src/modules/regulatory-registry/`）：`recordDriverLocationEvent`、`findLatestDriverLocation`、`findLatestDriverHeartbeatEvent`、`findDriverHeartbeatEventByRecordedAt`；`infra/migrations/V0019__driver_locations.sql`：`ops.phase1_driver_locations`                                                    | 最新位置會被後續行車覆蓋；既有 recordedAt 查詢部分與 current location 關聯，不是歷史起點區間查詢。需在開始當下凍結一筆，或為既有 repository 增加有界 task／時間查詢；不能在數小時後拿 latest location 當起點。                                                                                                                          |
| saved addresses／常用地址 | `infra/migrations/V0013__phase1_source_of_truth_snapshots.sql`：`core.phase1_tenant_addresses`；`tenant-partner.repository.ts`、`tenant-partner.service.ts`：`listAddressesForRead`、`upsertAddress`；`packages/contracts/src/index.ts`：`TenantAddressRecord`                                                                                          | 已有 tenant 歸屬的地址、地理來源與品質欄位，可在同一授權範圍提供場所身分／別名線索。不是公共點位，也沒有停靠審核；不得將租戶地址整批公開或重新建立一張 saved-address 表。                                                                                                                                                               |
| `pickupHints` 的實際來源  | `callcenter-assist/callcenter-assist.repository.ts`：`findRecentPickupsByPhone`；`frequent-places.service.ts`：`forPhone`；`frequent-places.ts`：`aggregateFrequentPlaces`；`voice-booking/voice-booking.controller.ts`：`pickupHints`；`voice-domain-tool-ports.ts`：`handleResolveLocation`                                                           | 目前取過去 365 天的歷史訂單 pickup，含 assigned 至 completed 多種狀態，以電話提示查詢、60m／同 placeId 聚合，再供 `normalizeCandidates` 排序；不是已完成接客的實測 GPS。ANI 不是身分證明，不向未驗證者讀出儲存地址；只重用排序／distance helper 思路，不能沿用這組狀態或 60m 規則建公共點庫。                                           |
| 既有場所／叫車點          | `infra/migrations/V0003__core_master_data.sql`：`core.sites`、`core.call_points`                                                                                                                                                                                                                                                                        | site 屬 tenant，call_point 屬 site，已有名稱、地址、座標與 active_flag（預設 concierge）。對已登錄場所保存引用，不能再造其名稱／聯絡資料權威，也不能把叫車帳務／進線點當成路邊核准點；公共地標可能沒有 tenant site，不可為此虛造租戶。                                                                                                  |
| 服務區、停靠政策與審核    | `infra/migrations/V0047__service_area_geofence_authority.sql`、`V0048__service_area_review_lifecycle.sql`；`service-area/service-area.repository.ts`；`service-area.service.ts`：`submitStopPolicyForReview`、`publishStopPolicy`、`retireStopPolicy`、`evaluate`；`service-area.controller.ts`                                                         | `ops.service_area_boundaries`、`ops.stop_policies` 已有 geometry、產品、方向、allow／deny／manual_review、有效期、版本及 draft／review／active／retired。重用範圍／停靠權威、GIS 與 audit 模式，不另造 service-area／approved-zone 幾何表。現行 publish 允許 draft 或 review，且共用 foundation:write，並未提供本文所需的獨立核准權限。 |
| 語音 consumer 與保存政策  | `geo/voice-location.service.ts`：`normalizeCandidates`、`executeConversationalResolve`；`geo/google-geo.provider.ts`：候選 metadata；`voice-booking/voice-domain-tool-ports.ts`：`handleResolveLocation`；[保存政策](../03-runbooks/evidence-retention-and-evidentiary-access-policy.md) §2–5                                                           | consumer 欄位已有，Google 基準版 metadata 僅 types／partialMatch。沿用同一 Geo／語音工具與 location task CAS；新資料投影必須補 producer、選點座標與版本重驗，不能只填 metadata 就聲稱完成。                                                                                                                                             |

上表中省略模組前綴的 service／repository 檔均在 `apps/api/src/modules/` 相應模組內。正式 migration 的流水號由實作當時分配；本文不預占號碼。

## 3. 目標資料模型與權威

在既有 Geo 模組維護點位目錄，既有 service-area 模組維護可服務政策。以下是**建議的新增投影／關聯**，不是新 trip、GPS、saved-address 或服務區主檔。

### 3.1 點位身分與版本

建議 `ops.owned_pickup_points` 保存穩定 `point_id`、owner scope、目前核准版本指標與停用 epoch；`ops.owned_pickup_point_versions` 保存不可覆寫的版本。兩者只承載新增接送點概念；geometry 採既有 PostGIS SRID 4326、索引慣例。

| 欄位組         | 目標欄位與限制                                                                                                                                                                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 身分、歸屬     | `point_id`、單調 `version`、`owner_scope`（platform／tenant）、`tenant_id`（tenant 必填）、`visibility`（internal／tenant_only／public_approved）。公共發布須另經核准，不能由 tenant=null 自動推定 public。穩定點位身分與版本複合唯一。                                                          |
| 點位           | `position`（Point,4326，經度在前）、`position_accuracy_m`、`coordinate_source`、`coordinate_verified_at`；車輛停靠點與可選的行人入口位置分開，不用場所中心替代。GPS 誤差不是停靠區半徑。                                                                                                         |
| 所屬場所       | `site_id`／`call_point_id` 可選引用既有權威；runtime text ID 用明確 authority+ref 對映，不硬轉 UUID。`external_place_refs` 含 provider、placeId、查驗時間；公共場所無 site 時用審核過的展示名稱及行政區，不複製 tenant 聯絡人。多對多關聯允許同一接送區服務不同設施；不能只憑 proximity 建關聯。 |
| 入口／方位     | `entrance_ref`、`entrance_label`、`meeting_description`、`road_segment_ref`、`road_side`、`approach_direction`、`level`；未知可空。描述提供可見招牌／道路側別，不含乘客姓名、房號或私宅習慣。`relation` 必須相對於確定的場所／入口，不能宣稱全候選均 beside／opposite。                          |
| 停靠與無障礙   | `curbside_stop_status` 為 unknown／allowed／prohibited，`accessible_pickup_status` 為 unknown／verified／not_accessible，各自附證據、核實者、有效期。unknown 不轉 true；完成接客次數不能產生 allowed。輪椅可達動線、路緣／坡道、車輛上下客空間分項記錄，不能拿建築有電梯等同接送點可用。         |
| 適用產品與方向 | `service_product_codes` 使用現有產品權威；`stop_direction` 用 pickup／dropoff／both；依產品綁定 `service_area_id + version`、`stop_policy_id + version`、有效時段、車種／設備限制。單點可以普通車核准、自駕未核准，不增加第二套產品 enum。                                                       |
| 狀態、時效     | 版本 `status` 沿用 draft／review／active／retired；`effective_from`、有限的 `effective_until`、`review_due_at`、`supersedes_version`、`content_hash`。rejected、suspended、expired 作 review decision／停用原因或衍生不可用狀態，避免改動既有共用 enum。active 也必須通過時效與停用檢查。        |
| 來源與證據     | `source_kind`（completed_pickup_observation／driver_report／ops_manual／provider_reference）、`evidence_refs`、`review_decision_ref`、`policy_version`。每個事實有來源，不能以一個 confidence 取代證據。provider 資料與自有實測分開，不把 Google 內容重新標成 owned。                            |

點位版本不是 service area version。點位綁定 `ops.stop_policies` 的核准區／方向／產品版本，`pickup_zone_id` 提案使用被核准的具體 stop_policy_id，另保存 policyCode 與 version；同 policyCode 建新版會產生不同 stop_policy_id（`createStopPolicy`），因此它不是跨版本穩定 zone ID。producer 必須查驗被引用版本是否仍 active／有效，不能自動跟隨新版；換版後需重新核准關聯並同步可信 allowlist。既有 allowlist 的字串命名如不同，F5 必須做明確對映與相容性驗收，不能猜測等價。不能把任意 point_id 塞進 approvedPickupZones。對自駕同一個區可以含多個點位，但每個點仍需核准，不因落在 allow polygon 內就自動可用。

### 3.2 觀測與證據投影

建議 `ops.owned_pickup_observations` 僅保留一次完成接客的最小投影：去重 token、一筆起點 position／accuracy、粗化日期、產品、scope、來源品質及 `expires_at`。原始 order／task／heartbeat 參照隔離於受限 evidence link，供短期查核；不放進公共點位版本或送給 LLM。來源表仍保有原始完成事實與 GPS。

`ops.owned_pickup_point_evidence` 關聯點位版本、觀測摘要或人工核實證據；內容包含 evidence kind、來源 authority、受控 reference／hash、核實項目、observedAt、validUntil、retentionPolicyVersion。審核沿用 audit-notification 記錄 actor、scope、reason、舊新版本與決定，不另造 audit 系統。低樣本精確日期與可重識別連結不進公共版本。

資料庫約束包含有限時效、scope 一致、point/version 複合參照、lat/lng 有效、唯一去重 token。active 指標切換、版本核准、審核 audit 與 cache 失效通知須原子持久化；唯讀／持久化失敗不得假成功。發布後座標、描述、產品與證據只能建立下一版，舊訂單引用維持可追溯。

## 4. 蒐集來源與「完成接客」判準

### 4.1 既有司機實際接客資料

1. 由既有開始交易（一般 `startDriverTask` 與 travel `pickup_depart`）捕捉開始附近的一筆 heartbeat 候選，留在受限短期 staging。沿用原 task event／trace 及持久化邊界；以 durable outbox／可重跑投影處理失敗，不能在核心接客命令內等待外部聚類或地圖 API。
2. 驗證登入司機、當時 assignment、task、vehicle 與 heartbeat 的一致性；不採無 taskId、已換派、demo／mock、forwarded 無自有履約權威或無法證明 provenance 的資料。不得因 driver ID 相同就抓另一筆任務 GPS。
3. 初始品質參數提案：recordedAt 距可信開始事件時間不超過前後 30 秒、receivedAt 延遲不超過 120 秒、accuracyM 非空且 ≤20m、座標有效、非 out_of_order，且 workState 為 arrived／on_trip。客戶端 startedAt 須與伺服器時間／事件順序合理；明顯時鐘偏移不採。若有多筆選最近、同距離選較佳 accuracy，再以 eventId 決定，確保重跑一致。缺資料即跳過，不能補 POI 中心或 order.pickup。
4. **只有正式完成旅程、已持久化且開始／完成對得上的紀錄才晉升為聚類輸入**。`arrived_pickup`、`on_trip`、proof_pending、取消、no-show、失敗接客不進候選生成；完成前 staging 只供待驗，不可發布。後來撤銷完成或發現測試資料時，撤銷該觀測並重算受影響候選。這是較保守的「完成接客」蒐集定義，不改既有 trip 狀態。
5. 以 `HMAC(scope + canonical task identity + pickup milestone)` 去重；金鑰受控且有到期日。相同事件重送、任務重載、outbox 重試只產生一次觀測。低品質拒收只記無個資 reason code／計數。聚合器只讀晉升後的單點投影，不查乘客完整軌跡。

有界歷史 backfill 也適用上述條件；無可靠開始時附近 heartbeat 的舊 trip 標為不足，不用整段 route evidence 拼接還原。完成事件可能數小時後才到，因此必須先凍結起點；不能以最新位置表做回填。前後窗口、誤差門檻及可收集產品須依 §11 批准並用真實資料校準，本文未授權上線蒐集。

### 4.2 司機回報與營運新增

司機回報是**待決入口**：若開放，僅已授權司機可對自己完成的任務或既有核准點提交位置更正／停用問題，沿用 task access；不能指定乘客或其他司機旅程、核准自己回報、公開任意私宅。完成前的事故／禁停回報可走現有營運通報，但不作完成接客觀測。文字／照片需去除人臉、車牌、姓名與 EXIF，提供無照片回報；回報本身保持 draft，永不直接供語音使用。

營運可手動建立候選，例如公共接送區、設施提供的停靠圖或現勘。輸入座標、場所關聯、方向、來源授權、停靠／無障礙的分項證據及有效期，仍走同一審核流程；手動不代表可繞過核准。私宅地址只在原授權工作中使用，沒有公開轉用權限就不得發布至公共點庫。

## 5. 聚類與候選產生

以下數值為可測的初始設定提案，不是法定標準或自動核准規則；參數／演算法版本與輸入窗口寫入候選證據。

1. 以 scope、產品、已核實場所關聯、道路側別／樓層／方向分區；unknown side 不自動併入已知 side。無道路或入口證據、涵蓋多條道路的誤差範圍標記需人工定位，不能靠地圖 snap 猜測。相同 placeId 不代表相同入口。
2. 滾動 30 天內，以距離 ≤15m 的鄰近觀測形成群；以 medoid 作代表點，**全群至 medoid ≤20m**，超界拆群，防止鏈式擴散跨過馬路。不同入口、道路側、上下層或 approach 不合併，即使距離很近；不得直接沿用 frequent-places 的 60m／同 placeId 合併規則。
3. 候選門檻提案：至少 5 次不同完成任務、3 位不同司機、分布至少 3 天；同一司機重複回報不得增加獨立樣本。去重／司機多樣性在受限服務內用窗口內 HMAC 計算，候選只顯示門檻是否達成與粗化數量，不附人員 token。達門檻不等於匿名或允許公開。
4. 若距既有點 ≤20m 且身分／道路側一致，提議增補證據或下一版，不自動移動 active 座標；衝突則提出分點／合點審核。保留 merge/split lineage，舊 point_ref 不靜默轉到馬路另一側。
5. 未達門檻保持短期觀測，期限到即刪除；人工現勘可建立低樣本候選，但必須以獨立現勘證據審核，不偽裝成群聚支持。候選內容限位置分布範圍、資料品質、粗化日期／數量、衝突與待核實欄位，不能附乘客清單。
6. 聚類只產生 draft、排序與重複提示。禁止從群數、Google 的 PICKUP tag、回報次數或模型解讀自動產生合法停靠、accessible 或自駕核准。

## 6. 營運審核、權限、下架與過期

### 6.1 流程及發布條件

沿用 `draft → review → active → retired`。審核拒絕時記理由並退 draft；active 更新建立新 draft，舊核准版本在有效期內仍可用，除非停用。review 要求具體核對：場所／入口身分、停靠點座標與道路側、各項證據授權與時效、可停靠及無障礙狀態、產品／方向／時間／設備限制、服務區／停靠政策、私宅與敏感場所公開風險。證據不足可以保持 unknown 或退回，不以「常有接客」補成通過。

公共發布前必須由有權核准者確認來源可以轉用且內容已去識別；醫院訪次不公開成個人醫療線索。無障礙證據必須涵蓋該接送點的實際動線，且不強迫乘客過街。普通車 active 點可以有 unknown 可停靠屬性，但輸出必須保持 unknown，不宣稱合法保證；自駕另須 §9 的逐產品核准。

### 6.2 最小權限方案（角色映射待決）

| 能力           | 提案授權邊界                                                                                                                                                         |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 系統蒐集／聚類 | service identity，只能讀完成事實與開始附近一筆位置、寫 draft 投影，不能 publish。                                                                                    |
| 司機提交       | 若產品批准開放，driver realm + driver:write + 自己任務權威；只能提交／讀回報收據，不能讀他人觀測或審核 evidence。                                                    |
| 營運編輯者     | scope 內建立／修正 draft、submit-review；不能核准自己編輯的版本。                                                                                                    |
| 核准者         | 需獨立的發布能力、精確 scope 與 expectedVersion；不能僅因持有現行 foundation:write 就取得新點庫核准能力。實際由 ops_user、platform_admin 或專職角色承接待 §11 決定。 |
| 緊急停用者     | 指定營運能力可立即 suspend；恢復須重新核准，所有操作附 reason／audit。tenant 管理員不可停用別的 tenant 或公共權威。                                                  |
| 語音／乘客讀取 | 只讀 scope 允許、當前核准、未過期的精簡點位，不得查原旅程、司機 token 或私人證據。LLM 不能寫狀態或權限。                                                             |

這是目標權限模型，不宣稱現有 service-area publish 已有四眼原則；實作需在現有 auth／audit 架構補能力檢查，涵蓋直接 API、替代入口與 UI。錯誤 scope、舊版核准、缺 evidence、自己審自己與重複提交均須拒絕；審核採 CAS，並發只允許一個核准結果。

### 6.3 停用、過期與快取

收到施工、禁停、入口封閉、無障礙動線失效或證據造假等可信訊息，先停用受影響點／產品／方向。設立穩定點位的 deny/tombstone 與 revocation epoch，不能只從搜尋結果刪除：否則 Google 入口或舊快取會把同位置重新當選項。既有 service-area deny／manual_review 仍以當時評估為準，不由自有點覆寫。

有效期限提案：普通點最多 180 天重新審核、自駕最多 90 天，或更早的證據／政策到期日。到期立即停止核准投影，無人回報不等於自動續期；若只是不再提供核准資料，一般計程車仍依一般政策定位與協調。明確禁停／封閉不可藉普通車 fallback 繞過。

搜尋快取提案 TTL ≤60 秒且含 point/version、policy version、scope、revocation epoch；select、prepare、commit 都直接重驗當前權威，不靠 TTL 作安全邊界。停用後舊 proposal 失效、舊 select 回應需重新選點；已受理訂單不靜默改座標，走正式改單／營運協調，通知執行方；自駕任務交既有安全／行控流程處置，不讓語音控制車輛。

## 7. 與 voice-location consumer 的對應與缺口

producer 放在既有 Geo service 的候選補充／解析流程，經受控 repository 取核准點；Google provider 僅產生供應商事實。不要在 LLM prompt 裡注入可信布林，也不新建平行 resolve_location 工具。以下 camelCase 是 `GeocodeCandidate.metadata`，snake_case 是現行選項格式。

| 現有 consumer 欄位／讀取位置                                           | 自有資料對應及限制                                                                                                                                                                                                                    |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pickupPointOptions` → `pickup_point_options`（`normalizeCandidates`） | 每個可用點輸出 `pickup_point_ref`（point_id+version 的後端不透明參照）、`label`、可選 `entrance_id`、`relation`、`curbside_stop_allowed`、`accessible`、`pickup_zone_id`。ref 必須屬於同一候選／scope／版本；多點不得不問就挑第一個。 |
| `curbsideStopAllowed`／option `curbside_stop_allowed`                  | allowed→true，prohibited→false，unknown→省略／null。只用所選點、方向、產品、時段的有效證據；不能把一個入口的 true 搬到整個醫院，不能用候選層 true 抵銷另一個選項的 false。                                                            |
| `accessiblePickup`／option `accessible`                                | verified→true，not_accessible→false，unknown→省略／null。現行 consumer 用 selected option OR candidate true；多入口時須禁止候選層總括 true，並對所選點重驗，避免 A 的坡道讓 B 被當無障礙。需求超出已核實範圍仍須協調。                |
| `pickupZoneId`／option `pickup_zone_id`                                | 只有該產品已核准的 stop policy 才輸出具體版本的 record ID；自駕另與 `runtimeMapping.approvedPickupZones` 交集。候選層 zone 不可覆蓋所選點的 zone；多點時只供 option 使用。                                                            |
| `entranceId`、`requiresEntranceSelection`、`campusId`／types           | 由已核實場所／入口映射；保留大型場所消歧，不把 venue placeId 當 entranceId。選入口與選車輛停靠點是不同動作。                                                                                                                          |
| `verifiedRelations`、`verifiedFeatures`                                | 只輸出來源核實、綁定此場所與點位的事實／可見特徵；乘客方位備註保持 caller-reported，不偽造成 verified。現行字串 includes 判斷不是證據授權，需以結構化 reference/version 補強。                                                        |
| `pickupHints`                                                          | 保持授權範圍內候選排序；不產生公共點、不改核准值，也不向未驗證來電者揭露歷史地址。                                                                                                                                                    |
| `pickupPlan`／`resolvedLocationPayload`                                | 除現行 pickupPointRef、entranceId，需保存 point_version、policy version、核准依據、position source、validUntil 及現場待判事項，供 prepare／commit 重驗及司機接收。                                                                    |

**必修的座標接線邊界**：基準版 `executeConversationalResolve` 選完 option 後仍以候選呼叫 `geo.resolve`，`resolvedLocationPayload.address` 直接取 provider address，沒有套用 option 停靠座標；且要求 `coordinateSource === provider_candidate`。所以單填 metadata 可能仍把醫院中心送去派車。後續必須讓後端以 ref 解析核准點座標，保留原場所 provider identity，明確定義 owned point 的 provenance／契約，不能冒稱 Google provider_candidate，也不能使用模型傳入的 lat/lng。選點、版本、scope、產品及政策在同一 location task CAS 邊界驗證。

候選 ref／location_ref 是 session 中的短期參照，不等於穩定 point_id。現行解析約 120 秒到期；即使 session snapshot 未到期，核准點撤回也必須使 prepare／commit 重驗失敗。獨立存在的 `needs_input` fail-open 修正仍由 R03 程式任務承接；本文不宣告它已修好。

## 8. 與 Google v4 入口資料合併

現有實測來源為 canonical root 的 `.local/voice-geo-entrances-probe-20261211/results.json`，2026-12-11 00:35:10 UTC，18,715 bytes，SHA-256 `7c4c534d85d0eb66b1d190901cb5ee30636d17c859ca3383fc2ae99cf7796f46`。本輪只讀摘要，不複製檔案、不重打 API。22 筆都 HTTP 200，只有 3/22 有 entrances、醫院 0/10；9/22 有 PICKUP／DROPOFF navigation usage，6/22 無 destinations。`places-results.json` 是 8 筆 Text Search HTTP 403，不能據此宣稱 Places 可用。這些是單次樣本，不推論全台覆蓋率或所有供應商能力。

合併先核對 place identity、行政區、入口／道路側；只拿名稱相似或距離相近不合併。舊 Geocoding 回到行政區、partial match 或場所身分不確定時，不把附近 owned 點掛上去冒稱匹配。未知店家仍追問地址／路口；不因點庫設計而啟用付費 Places。

同一位置與使用情境的優先序：

1. 當前服務區／停靠 deny、人工安全封閉與 revocation tombstone 先排除或要求人工；有衝突不以舊核准覆蓋新危險訊息。
2. 同 scope、方向、產品、時間有效的自有核准點作接送權威。與 Google 明確映射為同入口時，展示一個選項，停靠／無障礙／自駕資格以自有證據與政策決定，保留兩個來源參照。
3. 未映射或不同入口的 Google v4 entrances／navigationPoints 仍可並列作供應商入口／導航選項，保留 label、usage、source、查詢時間；`PREFERRED` 不代表合法，`PICKUP` 不代表自駕核准，PARKING 不等於路邊上車。沒有 owned 證據時保持停靠／無障礙 unknown。
4. 無兩者時保留可信場所／街道及乘客確認的會合描述，普通車依決定 1 的產品政策走協調；自駕拒絕未核准點。

同一點的資料衝突（位置偏差超過提案 20m、不同側／層、封閉或無障礙相反）進 review／必要時停用，不平均座標或覆寫自有版本。Google 結果缺失不自動刪除獨立現勘核准點；也不能將 Google 的變更靜默標成自有實測。供應商快取、展示歸屬、轉用及保存條款須在接線前確認；本文不授權永久複製外部圖資。

## 9. 自駕核准接送點沿用

維持一份 point identity／evidence，不建第二套自駕點庫。新增自駕產品核准關聯，綁定特定 point version、stop policy version、服務區／ODD、車種能力、pickup/dropoff 方向、開放時段、核准人及期限。普通車核准不填這份關聯。

`voice-domain-tool-ports.ts::handleResolveLocation` 目前以可信 runtime profile `av_pilot` 判 productKind，從 `runtimeMapping.approvedPickupZones` 取允許區；`service-area/autonomous-service-area.ts::assertAutonomousServiceArea` 要求整體及所有 stops 均 serviceable。後續須同時滿足：點位有效、自駕關聯有效、zone 在可信 runtime allowlist、pickup **與 dropoff** 均通過服務區／停靠、ODD／路線／車輛／時段／可售運能合格。單有 pickupZoneId 或普通車成功接客不足以通過。

搜尋／select／prepare_booking／最終提交與派遣時皆重驗；運行範圍或點位版本改變，使未提交資格快照失效並要求重新確認。既有已受理任務依安全營運流程處理，不能偷偷改成普通車或替換入口。這些是 Phase 2 接線驗收要求，不代表本文件啟用自駕服務。

## 10. 隱私、去識別與有限保存

沿用[Evidence Retention And Evidentiary Access Policy](../03-runbooks/evidence-retention-and-evidentiary-access-policy.md) §2 的「不得未定義或永久保存」、§3 audited access、§4 legal hold、§5 刪除例外，以及 `phase1_system_analysis_v1.md` §11.4 的明確保存策略。原 trip、proof／audit 仍遵守既有政策；multi_taxi 原紀錄另受 V0135 的兩曆年下限保護。新點庫的短 TTL 不刪原始法定紀錄，也不能藉法定保存把所有 GPS 複製到新用途。

以下是**新衍生資料的政策提案**，不是把它們冒認成現有 voice_telemetry family；新增 family／目的、告知與授權範圍需 §11 決策後，由後續治理任務更新政策／catalog 才能收集。

| 資料層                           | 保存上限提案、清除與限制                                                                                                                                                                                                                                              |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 開始時單點 staging               | 從開始起最多 7 天；完成即晉升或品質不符即刪，7 天仍未完成即刪、不回填整段軌跡。只含單點及驗證需要的受限 link，不含路線。                                                                                                                                              |
| 完成觀測與短期證據 link          | 完成後最多 30 天，聚類窗口同為 30 天；移除 order/task/event/person link 及窗口金鑰。HMAC 屬假名化而非匿名，存續期間仍視為受限個資。只允許目的限定的系統與授權 evidence reviewer 存取，記錄 audit。                                                                    |
| draft 候選、未核准司機回報與附件 | 建立起最多 90 天，未核准即刪；精確個人 link 仍不得超過前項 30 天。回報文字／照片先去識別，若不能去除則不進公共證據。聚類只留粗化摘要，不因 candidate 重跑而延長原觀測 TTL。                                                                                           |
| 已核准點與不含個資的審核證據     | 普通版有效期 ≤180 天、自駕 ≤90 天；版本到期或被取代後最多保存 730 天，屆時刪除精確內容／附件。可保留無座標／無描述的 reference tombstone 至最後相依訂單依法保存結束；期限由相依紀錄 retain_until 明確算出，不得以「可能有用」無限延長。新版本不能延長舊版本內容期限。 |
| 審核 audit／legal hold           | 沿用 audit_log 180 天 hot +550 天 archive 及既有 legal hold 權限／原因；若法定原紀錄／案件仍有引用，依政策 §5 保護必要 evidence，隔離限制讀取、記明 case 與保留依據。hold 只延後清除，不恢復點位可用性；解除後執行到期清理。                                          |

公開點位不得含乘客 ID／電話／姓名／完整地址歷史、精確接客時間、司機 ID、device／vehicle ID、order／task ID、trace、原話或個人移動序列。公開只供已核准場所／道路側的會合資訊；家庭住址、低樣本或敏感場所的訪次不得因達門檻而自動公開。先判可轉用目的、再最小化與去識別；3 位司機門檻不是匿名保證。

清除工作必須覆蓋 staging、觀測、索引、附件、快取、衍生候選與對應 backup 到期策略，提供乾跑、刪除計數、跨 scope 拒絕與 hold 測試。作業只輸出不含座標／身分的結果及 policy version。聚類不得讀乘客軌跡、語音內容、證明照片或歷史目的地，也不得將觀測送第三方模型訓練。若來源授權或保存政策未核准，蒐集保持關閉，營運可先處理有獨立授權的公共現勘資料。

## 11. 待產品／治理決策（不在本任務定案）

| 問題                                     | 建議決策者、要確認的範圍與未決時行為                                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 是否開放司機回報、是否需照片／獎勵？     | 產品＋司機營運；是否限自己完成任務、可否只回報既有點、反濫用及回報回覆 SLA。未決不新增司機入口。                                     |
| 誰能編輯、核准與緊急停用？               | 平台／租戶營運治理；角色映射、四眼規則、自駕是否另需安全核准。未決不得給現有 foundation:write 自動發布權。                           |
| 公共、tenant_only 與私宅／醫療設施邊界？ | 產品＋隱私治理；自有資料二次利用目的、告知／授權、跨 tenant 合併條件。未決只內部候選，不跨 tenant 聚合、不公開個人場所。             |
| 窗口、樣本與重審時效是否合適？           | 營運＋資料負責人；以真實已授權資料校準 30秒／20m、15m／20m 聚類、5次／3人／3天及 180／90 天期限。未決不啟用自動蒐集與候選發布。      |
| 新衍生資料保存 family／到期清除？        | 隱私／合規＋資料營運；批准 §10 的 7／30／90／730 天上限、hold 與 backup 清除。未決不得新增長期持久化用途。                           |
| 合法停靠與無障礙的證據標準？             | 營運＋產品／合規；設施許可、現勘或主管機關資料由誰認可、何時失效、無障礙需核實哪些設備／動線。未決保持 unknown，不作安全或法規保證。 |
| Google 條款／Places 成本與自駕啟用？     | 採購／產品＋安全營運；確認外部圖資展示／保存權利，Places 是否啟用另案決策；自駕資格仍受 L1 Phase 2 gate，不因本文自動開啟。          |

由 Supervisor 決定是否轉入正式產品決策與 `PHASE1_OPEN_QUESTIONS.md`；本任務 scope 不含該檔，不自行登錄任務、改權限或做商業承諾。

## 12. 可執行的後續工作草案

以下代號僅為文件內工作分解，**不是已登錄 task**。write_scopes 為 Supervisor 檢查平行衝突後的草案；`<allocated>` 表示實作時分配的新檔名。資料庫／UI 互動需使用既有授權 hosted workflow，本 VM 不啟動 DB、開發伺服器或 browser/E2E server。

| 草案工作                            | 依賴                                                             | write_scopes 草案                                                                                                                                                                                                                                                                                           | 驗收與完成證據                                                                                                                                                                                                          |
| ----------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F0 治理與保存批准                   | §11 相關決策                                                     | `docs/03-runbooks/evidence-retention-and-evidentiary-access-policy.md`、`apps/api/src/modules/audit-notification/**`、`apps/api/src/modules/voice-booking/voice-retention.service.ts`（只有確認可共用才改）、`operations/database/<allocated-owned-pickup-retention>.*`、專屬 unit／hosted integration 測試 | 定義新 family、purpose、角色、有限 TTL；乾跑／到期刪除、hold／解除、跨 scope、backup／附件清除均有證據；不改原 trip 法定下限。                                                                                          |
| F1 Migration／repository／contracts | F0、模型與角色決策                                               | `infra/migrations/V<allocated>__owned_pickup_points.sql`、`apps/api/src/modules/geo/owned-pickup-point*.ts`、`apps/api/src/modules/geo/geo.module.ts`、`packages/contracts/src/**`、專屬 `tests/integration/owned-pickup-points/**`                                                                         | 正式 schema 的 scope、座標、版本、去重、時效約束；CAS 並發、不可覆寫核准版、publication/audit 原子性；使用正式 repository 的真 PG hosted 測試，附 run/job/artifact。                                                    |
| F2 完成接客蒐集與聚類               | F1、品質／二次利用決策                                           | `apps/api/src/modules/owned-mobility/owned-mobility.service.ts`、`owned-mobility.repository.ts`、`apps/api/src/modules/regulatory-registry/regulatory-registry.repository.ts`、`apps/api/src/modules/geo/owned-pickup-collection*.ts`、`owned-pickup-clustering*.ts`、專屬 unit／integration 測試           | 正式 start/complete 與 travel waypoint caller：一次完整接客→一點；重送一次、換派／取消／no-show／過期／壞 GPS 零點；完成後不採 latest location；同側聚合、對向／樓層與鏈狀拆群；機密與軌跡未流入候選。                  |
| F3 審核 API／營運 UI                | F1、F0、核准角色／證據標準決策；F2 可供樣本但不阻擋手動新增      | `apps/api/src/modules/geo/owned-pickup-point*.ts`、`apps/ops-console-web/**`（指定接送點審核頁／client）、`packages/api-client/src/**`、專屬 unit／hosted UI 測試                                                                                                                                           | 手動新增→submit→獨立審核→發布→撤回／到期完整流程；scope／角色／自己審自己／CAS 負例；遮蔽原始個資、審核 evidence 有 audit；無障礙未知不顯示為認證。                                                                     |
| F4 producer 與語音選點接線          | F1、F3、普通計程車 ALIGN 與 GOOGLE-DESTINATIONS 兩任務的最終契約 | `apps/api/src/modules/geo/{geo.service.ts,voice-location.service.ts,geo.module.ts,owned-pickup-point*.ts}`、`apps/api/src/modules/voice-booking/{voice-domain-tool-ports.ts,voice-booking.repository.ts}`、`packages/contracts/src/**`、專屬 unit／hosted integration 測試                                  | 真 producer→consumer→prepare/commit→派遣位置：多入口選 B 得 B 座標與版本；owned 核准優先、Google unknown、停用 tombstone 不復活；A 無障礙不得污染 B；點缺失不新增普通車 gate；過期／跨候選／scope／撤回於 commit 被拒。 |
| F5 自駕產品核准關聯與資格重驗       | F4、F3、自駕安全／Phase 2 gate、可信 approvedPickupZones 設定    | `apps/api/src/modules/service-area/**`、`apps/api/src/modules/geo/owned-pickup-point*.ts`、`apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`、`apps/api/src/modules/owned-mobility/**`（限定既有資格／派遣 caller）、`packages/contracts/src/**`、專屬 hosted integration 測試                | 同一 point 普通車核准仍自駕拒絕；point/policy/ODD/雙端/方向/車種/時間/運能全部合格才可提交；allowlist 不符、政策變更、撤回、舊版提交拒絕；不啟用車輛控制。                                                              |
| F6 可選司機回報                     | F1、F3、司機回報決策                                             | `apps/driver-app/**`（限定回報入口）、`apps/api/src/modules/geo/owned-pickup-report*.ts`、`packages/contracts/src/**`、`packages/api-client/src/**`、專屬 unit／hosted UI 測試                                                                                                                              | 自己完成任務可回報、他人任務拒絕；回報只產 draft、無法自審；附件去識別與 TTL、關閉 feature 後無入口／API 拒絕。不阻擋 F2 的系統蒐集。                                                                                   |

以上 scopes 中模組內省略目錄的檔名，均相對該列完整模組路徑；正式登錄時須展開成精確檔案／允許目錄，與當時 caller／migration 重新核對，不直接把整個 app 授予無限改動。每項須有同 candidate SHA 的 CI、獨立 review 與 merge；真環境驗收另列，不能用本設計的內容檢查替代。

## 13. 本任務驗收與交接證據

本節是原 task 的設計／驗收 artifact；後續退修在此逐項補充 finding、相鄰候選 SHA 與結果，不覆蓋未解項。

| Finding／驗收項                                                           | 依據與修改位置                                                                      | 同一觸發案例：修前 → 本設計                                                                                                                     | 驗證證據與未驗範圍                                                                                                                                                   |
| ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R03 §3.8 F13／決定 3：司機實際接客未有資料設計                            | §2–6；正式 start／complete／heartbeat caller 與 migrations                          | 基準版有開始／完成時間及 GPS 事件，沒有自有點核准 producer → 本文定義單點投影、完成後晉升、去重、分側聚類及人工審核，明列尚缺的 repository 接線 | 內容／引用靜態核對；不改 runtime，因此實際功能前後相同，未宣稱點庫已可用。                                                                                           |
| consumer 對應、Google 合併、自駕沿用                                      | §7–9；`normalizeCandidates`、`handleResolveLocation`、`assertAutonomousServiceArea` | 醫院 B 入口需求仍可能 needs_input、自駕缺 zone 會拒絕 → 設計要求 B 專屬座標／資格／版本、owned 優先、provider unknown、普通車不因無點而擋       | 基準碼與 R03／本地 probe 摘要比對；產品行為修復屬 F4/F5 與既有兩個 GEO 任務，未執行 provider／電話／browser 驗收。                                                   |
| 隱私、期限與待決事項                                                      | §4–5、§10–11；既有 retention policy §2–5、V0135                                     | 不得把歷史地址或全軌跡當公共上車點 → 只取完成單點、隔離假名連結、有限期限與目的核准 gate                                                        | 內容核對；新增 family、真實清除、角色核准尚待 F0，不冒用既有 family 或自行批准新用途。                                                                               |
| 後續任務、scope                                                           | §12                                                                                 | 原先只有長期決定 → migration、蒐集、審核 UI、producer、自駕等均有依賴／scopes／驗收草案                                                         | 未自行建 task 或修改 scope 外檔案；是否登錄由 Supervisor 決定。                                                                                                      |
| `voice_geo_owned_pickup_points_design_20261211_merged_with_ci_and_review` | 本文、task candidate／PR                                                            | 缺設計 → 單檔可審查設計候選                                                                                                                     | 本機內容／格式檢查、候選 SHA 與 hosted run/job 見本節下方及 PR。獨立 review、同 SHA CI、merge 與 acceptance 由 candidate lifecycle 記錄；本機檢查不授予 acceptance。 |

本輪核對紀錄（2026-12-11 UTC）：

- 初始設計 anchor：`eaf7c4b6c`，已普通 push；靜態自查後修正 repository symbol 為 `listDriverTasksForRead`／`findDriverTaskForRead`，並釐清 `createStopPolicy` 每版產生新 ID，避免把 stop_policy_id 誤寫為跨版本穩定 ID。沒有先前退修 finding。
- 內容核對：§2 所列來源、consumer 選點座標、來源 probe 的 hash／size、§11 決策 gate、§12 每列依賴／scope／驗收及全部 acceptance 的覆蓋已逐項檢查；純文件變更不做產品動態前後比較。修前缺本文，修後有可審查的目標設計，runtime 行為保持基準版。
- `timeout 60s node tools/ci/check-repo-classification.mjs`：exit 0，8,222 repository files；`git diff --check`：exit 0。最終候選另跑 scoped Prettier、引用存在性與 commit trailers，結果寫於 PR／handoff，完整候選 SHA 取自 `git rev-parse HEAD`，不在同一 commit 內容中自引用。
- hosted run/job：候選推送與 PR 建立後由既有 CI／GitHub bus 收錄，連結與狀態以 PR 的同 SHA checks 及 machine truth 為準；交接時若尚 pending，明列 pending，不以 anchor 的結果替代。
- 未執行／不適用：產品 unit、真 PG、browser、電話、provider／Google 新 probe、部署。原因是本任務僅文件，不交付 runtime；後續 F0–F6 才需相應驗收。本 VM 未啟動產品服務。review、CI／merge、required acceptance 尚由獨立 reviewer 與 lifecycle 完成。
