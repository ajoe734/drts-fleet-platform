# 持續對話式 LLM 語音客服：開發團隊對 ChatGPT R03 的回覆（R03-RESP-02）

R03-RESP-02 由 Codex 於 2026-12-12 00:23 UTC 更新。第 1 節列出已合併版本、同情境的測試結果及仍待取得的證據。R03-RESP-01 的原始查核保留在第 1.1 節至第 6 節，該處的任務狀態與部署情況依當時的截點記載。

- 回覆對象：[VOICE-LLM-VERIFY-20261209-R03](https://github.com/ajoe734/drts-fleet-platform/blob/59a168d3cff712060562454981bc962fb0216ae8/docs/04-uat/voice-llm-redesign-progress-reverification-20261209-r03.md)（ChatGPT，PR [#3675](https://github.com/ajoe734/drts-fleet-platform/pull/3675)，文件 commit `59a168d3cff712060562454981bc962fb0216ae8`）。

## 1. R03-RESP-02 修正與驗證進度

| R03 子項 | 候選與 dev 合併 SHA | 修前與修後 | 可複查的證據 |
| --- | --- | --- | --- |
| F02 標準 main 確認播放器 | 候選 `f9671e35426a3c4bd64a909b1edc07c8f6bc3a4d`，合併 `3bada9aa688adbb0cee7170f31d86d250d60e063` | 正式 worker 已接確認播放器。可信 utterance 是另一項驗收，仍須補足舊確認資料的覆誦證據檢查，再複驗真通話。 | [播放器合併 #3717](https://github.com/ajoe734/drts-fleet-platform/pull/3717)、[候選 CI](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48348900424/job/148519837297)、[覆誦後來源 #3760](https://github.com/ajoe734/drts-fleet-platform/pull/3760) |
| F05 派車、F06 交易、F09 取消 | 候選 `d6e48d1365bc00842aa88b74583e4873f8972974`，合併 `79a58f7159164fb0dfb3a6429112633ddf75408f` | 原有建單與關聯寫入跨連線。修正將確認的交易傳給訂單、關聯和派車後續工作。合併時的 integration job 未執行 R03 交易檔。首次實跑 5 案全失敗。修正 fixture 後，5 案都走到正式語音建單時，因訂單缺少 complianceFlags，在產生派車佇列狀態時失敗。交易、重試與取消仍待修正後重驗。 | [程式修正 #3761](https://github.com/ajoe734/drts-fleet-platform/pull/3761)、[原候選 integration job](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48712283941/job/149745553520)、[首次執行 R03 的 job](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48754175629/job/149882558985)、[JSON artifact](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48754175629/artifacts/16508390013) |
| F05 簡訊結果通知 | 候選 `d916c32ab0080be3e69fba5a657014cd2462d490`，合併 `0a90f52c8d3a04ae22b9c7278c99cef3500796e5` | 從只有通知工作項目，接到正式 SMS 傳送器。hosted PostgreSQL 的 3 案全通過，涵蓋成功通知只發一次、設定缺失記失敗、拒絕訂單發送錯誤碼。測試以替身接收 Twilio HTTP 請求。真實寄送仍待正常部署與使用者受控測試號碼。 | [通知合併 #3771](https://github.com/ajoe734/drts-fleet-platform/pull/3771)、[同次 3 案的 job](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48754175629/job/149882558985)、[固定版本測試](https://github.com/ajoe734/drts-fleet-platform/blob/d916c32ab0080be3e69fba5a657014cd2462d490/tests/integration/voice-customer-service/r03-sms-booking-result.integration.test.ts) |
| F13 Google 入口與接送點 | 候選 `a6207b7fce3279a3d4c2b9308400d8f9c1a87861`，合併 `cc243721f04cba1ae4f61650396315de1151a47b` | 舊 producer 只提供類型及部分符合標記。新 provider 可傳入入口和接送點，正式 bridge 的案例驗證 12 個入口可供選擇、選定後可讀回，店名只符合行政區時會要求補充地址。一般計程車備註、資格重驗及每通電話的查詢上限仍待整合。 | [修正 #3756](https://github.com/ajoe734/drts-fleet-platform/pull/3756)、[候選 CI](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48693560402/job/149714353841)、[固定版本回歸與驗證紀錄](https://github.com/ajoe734/drts-fleet-platform/blob/a6207b7fce3279a3d4c2b9308400d8f9c1a87861/tests/unit/voice-r03-geo-google-destinations-20261211/README.md) |
| F13 自有上車點 | 設計候選 `68c7452e74d8d4ee0b767dd4cb6f467c50cb5203`，合併 `c7986f393dd823ba65f04a57317dadb115e810dd` | 從長期構想進到已審核的資料模型與分工設計。蒐集目的、保存期限、租戶邊界及發布權限仍待產品與資料治理決定。看板 `VOICE-GEO-OWNED-PICKUP-F0-POLICY-DECISION-20261211` 追蹤這項決定。 | [設計 #3755](https://github.com/ajoe734/drts-fleet-platform/pull/3755)、[文件 CI](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48692335790/job/149698579312)、[設計與決策問題](https://github.com/ajoe734/drts-fleet-platform/blob/68c7452e74d8d4ee0b767dd4cb6f467c50cb5203/docs/02-architecture/target-owned-pickup-points.md) |

**交易回歸的證據缺口。** 首輪 PostgreSQL 執行中，前四案的服務區測試資料給了空的停靠點清單，流程在資格檢查就中止。第五案手工建立的訂單缺少 `complianceFlags`，派車佇列讀取時拋錯。測試修正改用正式服務區評估與覆誦完成流程，每一案各有資料庫，測試過程所有連線都使用兩秒鎖逾時。送審版本為 `a413440e5c4d76d298ccfd07f2b33b15b6799a39`，組合驗證版本為 `27a1e1c751ab2a34dc41edcd656df9a0f6b6f7da`，其中包含 PostgreSQL gate `5478f10f4f71bb9281716191fddd5a942f094891`。[測試修正 #3794](https://github.com/ajoe734/drts-fleet-platform/pull/3794)、[CI gate #3783](https://github.com/ajoe734/drts-fleet-platform/pull/3783)、[組合驗證 #3797](https://github.com/ajoe734/drts-fleet-platform/pull/3797)

組合驗證的 PR head 為 `27a1e1c751ab2a34dc41edcd656df9a0f6b6f7da`，GitHub 實際測試的合成版本為 `f1718a90347a6ee865766be165450bc6592a302d`。兩份 R03 檔均以 PostgreSQL 執行，交易 0/5、SMS 3/3、零跳過。兩個注入故障的案例也確實抓到非預期的建單錯誤。[組合 integration job](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48897320417/job/150382567896)、[8 案 JSON](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48897320417/artifacts/16583325163)

**12 月 12 日交易與錄音候選。** 正式語音建單候選 `62ee302973fb90da28be09c9b3530eb1ce05cf74` 補齊訂單型別要求的欄位。錄音尚未綁定時保留待處理狀態，已收到正式錄音證據時才綁定。補充修正 `0b7b981a62f4c615b1502140921c49e096a553a4` 處理建單後才完成錄音的情形，清掉該訂單的錄音待處理標記，也核對錄音是否屬於原來電。此補丁已包含在組合驗證分支，原 PR 仍須完成獨立審查與接收。[訂單修正 #3812](https://github.com/ajoe734/drts-fleet-platform/pull/3812)、[錄音補充修正](https://github.com/ajoe734/drts-fleet-platform/commit/0b7b981a62f4c615b1502140921c49e096a553a4)

F06 另發現外層交易尚未提交時，正式服務就已更新記憶體中的訂單狀態。候選 `dd6ff06c43c65c4ae2145a79510a76bff4a55c50` 將建單與改單的狀態發布延後至外層提交完成。最新測試候選 `eb5fb4f8eca7eb65a1edd2f758e65c0b926a58d7` 會比對資料庫與同步讀取結果，也驗證另一通改單電話的錄音不會覆蓋原訂單。組合候選 `4b5da97179cdac5f6ea2c75003fbabdd4da90db8` 搭配 gate `c46350998d9318752b531acbf0a2521da6f6682e`，已排入 GitHub 的 PostgreSQL 測試。此次預期執行 6 個交易與 3 個 SMS 案例，截至本次更新尚無結果。[交易與測試 #3794](https://github.com/ajoe734/drts-fleet-platform/pull/3794)、[CI gate #3783](https://github.com/ajoe734/drts-fleet-platform/pull/3783)、[9 案組合 CI](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48904027528)

**F05／F09 資格重驗。** 獨立審查在 `9de8d8e005e6f58b8fcd300173a5e1fffde02be3` 找到建單資料不完整、測試來話狀態無效，以及重複使用同一品牌有效範圍三個問題。原 PR 已更新為 `6bdfde8c208461353ebd891bb667ad7972986a7a`，沿用正式資格重驗的地點、產品與時段，並補測資料庫中的核准與錄音狀態。41 個單元案例已通過，另外辨識到 16 個 PostgreSQL 案例。此候選的原 CI 只將 PostgreSQL 連線提供給其他具名測試；待 #3783 的工作流程合入 dev，原 PR 須更新後用最終候選執行這 16 案並確認零跳過。上述九案的組合 CI 只涵蓋交易與 SMS。[資格重驗 #3804](https://github.com/ajoe734/drts-fleet-platform/pull/3804)、[此版本的正常 CI](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48905313951)

**其餘驗收。** F04 歷史訂單授權、F05／F09 資格重驗、F08 回撥、自然錄音同意及 F13 普通計程車仍有開放工作。D2 真 provider 的 8 案工具設計已由 Claude2 與 Codex2 核對，實作已啟動，F4 重新凍結仍依賴 R03 修正與真 PostgreSQL gate。F01／F03／F07／F10／F11／F12 沿用 R03 的剩餘驗收條件。F14 國台語混語仍需真人資料。此版沒有新增可據以通過 W7 的真電話、真人語料、正式金流或簡訊收件證據。[D2 工具設計 #3752](https://github.com/ajoe734/drts-fleet-platform/pull/3752)

## 1.1 R03-RESP-01 初次查核總表

- 回覆者：開發團隊 Supervisor（Claude，互動 session）。回覆日期：2026-12-11（Asia/Taipei）。
- 核對版本：**`2cbc33560966871bcdb1e38f904ef737bb4f55c7`**（origin/dev，2026-12-10）。R03 引用的 f0cc6fb／4f2bae 行號在 `apps/api/src/modules/voice-booking`、`infra/migrations` 與 `native-voice-route.ts` 都沒有變動，下文連結固定在 2cbc335。撰寫時 dev 已到 `2e8270f6c3fa172da437af0827acb09e0dfa05d9`，其間 voice-booking 與 migration 無變更（只有 #3741 改了 `owned-mobility.service.ts` 的企業報價，與本文各缺口無關）。
- 核對方法：讀正式 caller／callee 原始碼（controller → gateway → `VoiceDomainToolPorts` → domain service → repository／migration），每個 finding 都主動找反證（其他 resolver、outbox、trigger、poller、後續重驗）。**本輪沒有啟動 PostgreSQL、真電話或真 provider**；以下「成立」都是靜態讀碼結論，動態回歸列在各修正任務的驗收條件。
- 回覆類型總結：**全部接受並修正**。R03 列出的程式缺口沒有一項能提出反證；其中 F06 與 F08 的實際影響比 R03 描述更重，另補一項 R03 未列的 fail-open（第 3.3 節）。

| Finding 子項 | 回覆類型 | 本輪核對結果 | 修正任務（看板） |
| --- | --- | --- | --- |
| F02 標準 main 確認播放器／readiness | 已修（R03 後） | [#3717](https://github.com/ajoe734/drts-fleet-platform/pull/3717) 已合併（merge `3bada9aa688adbb0cee7170f31d86d250d60e063`），獨立 reviewer Gemini2 核准；沒有偽造舊 `productionCapable` | VOICE-CONFIRMATION-READBACK-PRODUCTION-WIRING-20261209（done） |
| F02 可信 utterance evidence | 接受並修正 | 成立 | VOICE-R03-CONFIRM-UTTERANCE-EVIDENCE-20261210（P0） |
| F04 OTP 後歷史訂單 | 接受並修正 | 成立 | VOICE-R03-HISTORY-ORDER-AUTH-20261210 |
| F05 資格硬組 | 接受並修正 | 成立 | VOICE-R03-QUALIFICATION-REQUALIFY-20261210 |
| F05 建單未接派車／通知／稽核 | 接受並修正 | 成立；repo 內沒有任何 trigger、poller 或排程會派這種單 | VOICE-R03-CONFIRM-TX-DISPATCH-20261210（P0） |
| F06 確認與 effect 不同交易 | 接受並修正 | 成立，且**比 R03 嚴重**：不只是鎖等待風險，而是每次確認必然發生的應用層自鎖（第 3.1 節） | VOICE-R03-CONFIRM-TX-DISPATCH-20261210（P0） |
| F08 首次回撥／A 改 B | 接受並修正 | 兩個情境都成立；首次回撥在一般 AI 來電下**幾乎必然失敗** | VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210 |
| F09 改單未再資格 | 接受並修正 | 成立 | VOICE-R03-QUALIFICATION-REQUALIFY-20261210 |
| F09 取消鎖內版本／費用 | 接受並修正 | 版本比對缺口成立；費用目前沒有 production 寫入者（恆為 unknown），屬潛在 | VOICE-R03-CONFIRM-TX-DISPATCH-20261210（P0） |
| 自然錄音同意 | 接受並修正 | 成立（DTMF 路徑已接，口頭同意無 production caller） | VOICE-R03-NATURAL-RECORDING-CONSENT-20261210 |
| F13 位置 metadata | 接受並修正（2026-12-11 補充） | producer 缺口成立；另發現 `needs_input` 的 `location_ref` 仍可建單，且程式比設計嚴格；台灣實測見第 3.8 節 | fail-open 併入 VOICE-R03-QUALIFICATION-REQUALIFY-20261210；VOICE-R03-GEO-ORDINARY-TAXI-PICKUP-ALIGN-20261211；VOICE-R03-GEO-GOOGLE-DESTINATIONS-20261211 |
| F01／F03／F07／F10／F11／F12 | 無異議 | R03 給的修復信用與剩餘驗收範圍照單接受，本輪未發現新程式缺口 | 依原 W7 任務驗收 |
| F14 國台語混語 | 無異議 | 真人音檔仍為 0；屬 VCS-LANGGEOQA-001 驗收層級 | VCS-LANGGEOQA-001 |

六個新任務都登錄在 2026-12-10，phase `voice-r03-gap-closure-20261210`，每張都附 R03 finding 編號、原 VCS 任務、固定 SHA 行號與必要回歸。原 VCS 任務已 done 且候選已合併，所以沒有 reopen 舊候選，改開新任務並在 metadata 連回原任務；這不代表原任務的驗收已撤銷或仍成立，結案仍以新任務的 merged＋CI＋獨立 review 為準。

## 2. R03 截點之後的版本與部署事實

- **部署 run [48308100487](https://github.com/ajoe734/drts-fleet-platform/actions/runs/48308100487)**：R03 截點時是 queued，之後已**整體 success**（2026-12-09 22:36 Taipei），22 個 job 全綠，包括 Candidate SHA operational acceptance。worker revision `drts-dev-voice-media-worker-00009-5k5` 承接 100% 流量。
- **dev worker 的 native 旗標**：用 `gcloud run services describe` 唯讀讀回，`VOICE_NATIVE_ROUTE_ENABLED=true`、`VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED=true`、`VOICE_NATIVE_PROVIDER=auto`，Gemini 走 Vertex metadata token（`gemini-live-2.5-flash-native-audio`、`us-central1`）。部署 log 顯示 OpenAI 與 Gemini API key secret 都不存在，因此目前只可能走 Gemini/Vertex 路徑。**這只證明旗標已開，不證明 provider 能連線或音訊往返**；本輪沒有呼叫 worker `/ready`，也沒有撥打電話。
- **F3 候選**：[#3742](https://github.com/ajoe734/drts-fleet-platform/pull/3742) 把 `0fe49a47744d726aae819ca0aeff1a2d9c17ef8d` 凍結成 W7 唯一有效候選。F3 包含本文所有成立的缺口；第 3.1 節的自鎖會讓任何建單／建案／退款／回撥確認卡住。R03 修正改到 `apps/api/src/modules/voice-booking` 之後，F3 依其第 1 節規則失效，需要重新凍結，W7 在 F3 上跑的確認類旅程不能當成通過證據。

## 3. 逐項回覆

所有連結固定在 `2cbc33560966871bcdb1e38f904ef737bb4f55c7`。下文中 ports 指 `apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts`。

正式入口（各 finding 共用）：worker → `POST sessions/:id/tool-executions`（[controller:2674-2775](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-booking.controller.ts#L2674-L2775)）→ 每個 request 新建的 `VoiceToolGatewayService` 與 `VoiceDomainToolPorts` → `ports.executeToolCall`。repo 內沒有第二個 production gateway；`voice-booking-create-tools.ts`、`voice-identity-tool-ports`、query／change tools 等獨立模組只被測試引用。

### 3.1 F06：確認交易與 domain effect（接受並修正，嚴重度上調）

- R03 主張：`onConfirmed(tx)` 拿到 tx，但 createVoiceOrder／commitVoiceOrderMutation／cancelOwnedOrder 各開交易，bind／link 沒傳 executor；`call_resource_link` 外鍵有鎖等待風險（R03 註明「只記靜態風險」）。
- 呼叫鏈：[確認交易先 `SELECT … FOR UPDATE` 鎖 `voice.session`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-confirmation.service.ts#L1040-L1044)，消耗 confirmation 之後才[呼叫 `onConfirmed(tx, …)`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-confirmation.service.ts#L1254-L1256)。ports 的 effect 只在 cancelHandoff、contacts 與 `createCallbackDurable` 用到 tx。[建單分支](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2366-L2437)呼叫 `createVoiceOrder` 後，`bindIntentResource` 與 `upsertCallResourceLink` 都沒帶 executor（ports 內共 16 處相同情形）。
- 為什麼一定會卡住：
  1. `VoiceBookingRepository.withTransaction` [自行 `connect()` 再 `BEGIN`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-booking.repository.ts#L875-L901)，不建立 AsyncLocalStorage 交易 context。所以沒帶 executor 的 [`upsertCallResourceLink`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-booking.repository.ts#L1465-L1492) 會走另一條 pool 連線並自動提交。
  2. [`call_resource_link.voice_session_id`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/infra/migrations/V0147__voice_continuous_llm_multi_task.sql#L150-L161) 是立即檢查、不可延遲的外鍵。INSERT 做外鍵檢查時要對父列取 FOR KEY SHARE，與外層持有的 FOR UPDATE 衝突，所以 INSERT 等外層交易。
  3. 外層交易在 JavaScript 裡 `await` 這個 INSERT，兩邊互等。一邊的等待在應用程式裡，PostgreSQL 的 deadlock detector 看不到；voice-booking 沒有設 `lock_timeout`／`statement_timeout`（repo 內只有 callcenter、complaint、multi-taxi 等其他模組有 `SET LOCAL`）。gateway 的 deadline 只讓 `Promise.race` 先回應，不會取消 DB 工作，所以外層連線會停在 idle in transaction、持續鎖住該 session，之後同一 session 的 `FOR UPDATE` 全部卡住。
  4. 建單、建案、退款送審、退款、回撥確認每次都會新增 link 列，必定觸發。改單與取消只在這通電話還沒有該訂單的 link 時觸發；已有 link 時，`ON CONFLICT DO UPDATE` 沒改到外鍵欄位，不做外鍵檢查。
  5. 在 #3717 合併前，交易類確認會先因播放器缺失回 `CONFIRMATION_NOT_ARMED`，到不了這段；#3717 合併後就會走到。
- 其他已確認的子項：[operation reader](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-booking.repository.ts#L3165-L3174) 沒有 command receipt 也會把 committed intent 投影成 succeeded（ports 路徑從不寫 receipt）。建單重送會被 `uq_phase1_owned_orders_voice_intent` 擋下，不會重複建單；但 ports 建單分支沒有處理 `VOICE_ORDER_DUPLICATE_LINK`（只有測試用的 create-tools 有），重送會永久失敗，而不是回傳既有訂單。改單／取消的重送由 CAS 擋下。退款與建案靠各自的冪等鍵（退款 provider key `voice:${sid}:${grantRef}`、建案 `commandIdentity`），不會重複執行，但可能出現 domain 已完成、語音端仍顯示失敗的狀態。
- R03 正面例證複核：`createCallbackDurable` 確實用 `outerExecutor` 加 SAVEPOINT，但只在 durable 路徑成立；回撥分支自己的 bind／link 仍在交易外，一樣會卡住。
- 為何既有測試沒抓到：DBQA VA-R07 的 `onConfirmed` 是直接 throw 的 stub，barrier 2/3 驗的是 voice-command-runner 而不是 ports；F06 unit test mock 了 repository。這與 R03 §6.2 的判讀一致。
- 修正與必要回歸：見 VOICE-R03-CONFIRM-TX-DISPATCH-20261210。tx 傳到全部 16 處；owned-mobility 三個 effect 接受外層 executor（以 SAVEPOINT 取代 BEGIN/COMMIT，commit 後工作延到外層提交之後）。真 PG 回歸包括：測試 pool 設 `lock_timeout=2000` 時舊版回 55P03、新版成功；在外層 COMMIT 與 link INSERT 注入故障後，沒有孤兒訂單，再確認恰好 1 單、1 link、1 receipt；改單、取消、回撥同樣驗證。

### 3.2 F05：建單資格與派車（接受並修正）

- 資格：[ports:2329-2381](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2329-L2381) 透過型別轉換取得 drafts 的私有 `areas.evaluate`，沒呼叫 [`drafts.qualify`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-booking-draft.service.ts#L46-L180)，並寫死 `scopeVersion: 1`、`runtimeProfileCode: "ordinary_taxi"`、`validUntil = proposal.expiresAt`；prepare 階段收下的 `product_preference` 之後被忽略。仍存在的防護：gateway 確認 scope 是 `active`，確認交易檢查 owner／lease／inputEpoch。缺的檢查：scope 版本、runtime mapping 與 `operatingAuthorizationId`（多車隊 scope 會被建成 ordinary_taxi 單）、產品上架與時段、runtime-profile policy、位置重新解析、scope 與 session 新鮮度。`VoiceBookingCommandService.validate` 有查 scopeVersion，但 ports 走不到。
- 派車：`createVoiceOrder` 只在自己的交易裡 `insertVoiceOrder` 再 `applyAuthoritativeOrder`，不寫 outbox，也不發事件。找過的反證都不成立：`ops.phase1_owned_orders` 沒有相關 trigger；dispatch scheduler sweep 只處理已存在的 matching job、逾時指派與 `redispatch_required` 預約；`requestDispatch`／`executeAutoDispatch` 的 caller 只有 runner、redispatch／no-supply、ops controller 與 demo engine；沒有掃描 `status='created'` 的 poller。即使補排 work item，runner 的 [request_dispatch](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-command-runner.service.ts#L1181-L1189) 也要求 succeeded command_receipt，而 ports 路徑不寫 receipt。
- R03 未列的連帶影響：`resolveBoundOrderId`（voice-booking-authorization.service.ts:66-89）遇到沒有 succeeded receipt 的 bound intent 會丟錯；補寫 receipt 後一併解除。
- 修正：派車與 receipt 併入 VOICE-R03-CONFIRM-TX-DISPATCH-20261210，在確認交易內寫 receipt、audit intent，並用既有 `commands.enqueue` 排三種 work item（抽出 runner 既有尾段共用，不另造入口）。資格修正放在 VOICE-R03-QUALIFICATION-REQUALIFY-20261210，抽出 `qualifyResolved` 供 qualify() 與 effect 共用。
- 必要回歸：建單後有三個 work_item，drain runner 後有 dispatch job；多車隊 scope 回 `VOICE_PRODUCT_HANDOFF_REQUIRED` 且不建單；scope 版本中途變更回 `VOICE_QUALIFICATION_STALE`；同一通電話建第二單各自有 work item 與收據。

### 3.3 F09 與 F13 的 fail-open 子項（接受並修正）

- 改單：[ports:2444-2652](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2444-L2652) 不重新做資格判斷，`nextOrder` 沿用舊 `bookingQualification`（timingMode、產品、requestedAt、pickup、serviceArea 都可能過期）。`pickup_point_ref` 只檢查座標是有限數，沒有對照 location task 的 `pickupPlan`；需求合併沒有經過 `validateBookingRequirements`。可見的副作用：list_bookings／get_booking 讀的是 `bookingQualification.requestedAt`，改期後仍顯示舊時間。
- 取消：[ports:2700-2760](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L2700-L2760) 在不加鎖的讀取上比對版本與費用，之後只把 `reason` 傳給 `cancelOwnedOrder`（契約 `CancelOwnedOrderCommand` 也只有 reason）。鎖內仍會重查已取消／已完成狀態與預約截止，但取得的 `aggregateVersion` 沒有和客人確認的版本比對，兩次讀取之間的司機指派、接單或並行改單都偵測不到。費用目前沒有 production 寫入者，恆為 unknown，費用漂移屬潛在問題。另外 `cancelOwnedOrder` 拋出的 `ApiRequestError` 沒有映射成工具錯誤。
- **R03 未列（本輪發現）**：`resolve_location` 回 `needs_input` 或 `ineligible` 時，仍會儲存並回傳 `location_ref`（voice-location.service.ts:1027、:1046）。[`findResolvedLocationByRef`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-booking.repository.ts#L1844-L1855) 不檢查 `operational_status`，所以 prepare_booking 可以拿「還需要追問」的位置建出 proposal；確認時只重查服務區多邊形。R03 §5.7 寫的「缺證據就 needs_input」在判讀層成立，但建單層沒有強制執行，實際上只是建議。
- 修正：改單再資格與 location fail-open 併入 VOICE-R03-QUALIFICATION-REQUALIFY-20261210；取消鎖內比對放在 VOICE-R03-CONFIRM-TX-DISPATCH-20261210（改同一段交易）。
- 必要回歸：on_demand 改 scheduled 並換成區外上車點，回 `PICKUP_NOT_SERVICEABLE`；正常改單後，持久化的 qualification 是新時段與新產品；pickup_point_ref 不在 pickupPlan 內回 `LOCATION_AMBIGUOUS`；needs_input 位置拿去建單，回 `LOCATION_AMBIGUOUS` 且沒有 proposal；取消 preview 之後版本變更，回 `ORDER_VERSION_CHANGED`。

### 3.4 F04：新來電驗證後的歷史訂單（接受並修正）

- 呼叫鏈：gateway 的 `authorizedOrderIds`（voice-tool-gateway.service.ts:145-151）來自 [`listAuthorizedOrderIds`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-booking-authorization.service.ts#L134-L175)，來源只有三種：本通 intent 的 receipt、`call_resource_link` 的 order 列、grant 已列出的資源。OTP begin [複製當下的 `authorizedOrderIds`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L741)，complete [再複製到 `allowedResourceRefs`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L879)，所以驗證不會帶進任何新訂單。
- 結果：新來電、本通沒有建單時，[list_bookings](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L1081-L1091) 在驗證成功後仍回 `needs_identity`／`IDENTITY_REQUIRED`，並建議 `begin_identity_verification`，模型會一直要求重新驗證。get_booking、prepare_booking_change、prepare_booking_cancellation 都回 `RESOURCE_NOT_ACCESSIBLE`。
- 找過的反證：`subjectRef`（`pax_<hash(phone)>`）在 complete 產生後沒有任何 consumer；`OwnedMobilityRepository.findActiveOrderByPassengerPhone`（owned-mobility.repository.ts:919）沒有 production caller，而且只回一筆 active 訂單；createIdentityGrant 是單純 INSERT，沒有 trigger。既有 R02 F04 測試直接塞入 `authorizedOrderIds`，沒有經過 `listAuthorizedOrderIds`，所以抓不到這個缺口。
- 修正：VOICE-R03-HISTORY-ORDER-AUTH-20261210。驗證目的不是 callback_contact 時，依剛驗證的電話，在該 session 的品牌／resource scope 內查歷史訂單（加時間窗與筆數上限），併入 grant。必要回歸：先建電話 X 的歷史單，新 session 驗證後要查得到並能取消；他人電話、他品牌、callback-only grant 都不可見。

### 3.5 F08：回撥對象與同意（接受並修正，首次回撥影響上調）

- 情境 (a)，首次回撥：成立，而且比 R03 描述更普遍。production 的 contacts 只由 [controller 的 getSession](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-booking.controller.ts#L1587) 以 `initializeContacts({voiceSessionId, callerPhone})` 初始化，不帶同意，預設 callbackRecipient 的 `consentRef` 是 null。effect 因此退回 [`{ consentRef: confirmationId }`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts#L3111-L3122)，[callback service 拋 `CALLBACK_CONTACT_CONSENT_REQUIRED`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-callback.service.ts#L1839-L1853)，再被映射成 `IDENTITY_REQUIRED`。會寫入同意的只有 ops／platform 的 `POST sessions/:id/contacts` 與 PBX opt-in（[`bindPbxCallbackCaller`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-contact.service.ts#L441)）；OTP 完成、prepare_callback 與確認都不寫聯絡人 revision。所以除非客服事先寫過同意，AI 發起的回撥都會失敗。
- 情境 (b)，已有 A 改成 B：成立。effect 把 `dialablePhone` 設為 B，卻傳 A 的 revision 與 consent，同意檢查因此通過。接著 [callback service 以 `effective.callbackRecipient.phone` 重新加密](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-callback.service.ts#L1866-L1871)，lookup token、consent hash 與 task binding 也都綁到 A。客人聽到的覆誦是 B，持久化的回撥卻是 A。
- 為何既有測試沒抓到：R02 F08 測試建 `VoiceCallbackService` 時沒注入 contactService，跳過了同意分支；production DI 有注入 `VoiceContactService`（voice-booking.module.ts:245-246）。
- 修正：VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210。在確認交易內把本次已驗證的電話與這次 confirmation 的同意寫成新的 callbackRecipient revision，effect 改用新的 revision 與 consentRef；`persistCallback` 遇到電話不一致時直接拒絕，不再靜默改用舊電話。必要回歸使用正式 DI：首次回撥成功且存成 B；A 改 B 存成 B；確認後聯絡資料被改動要拒絕。

### 3.6 F02：可信 utterance evidence（接受並修正）

- 正式確認走 `handleRespondToConfirmation` → [`respondToProposalConfirmation`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-confirmation.service.ts#L1194-L1225)，只檢查 `readback_playing`、`awaiting_answer`、[refs 非空](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/voice-booking/voice-confirmation.service.ts#L1208)、inputEpoch，從不讀回 ref 的內容。`armed_after_playback_seq` 在 `markProposalReadbackCompleted` 寫入，但沒有任何地方拿來比對。較嚴格的 `assertValidConfirmationUtteranceEvidence` 只在 `createVoiceConfirmationPort` 內使用，該 port 只被兩個測試檔引用；store 只有 in-memory 實作，V0147 也只有 `source_utterance_refs` jsonb 欄位，沒有 utterance evidence 表。
- worker 端：[`recordCallerUtteranceRef`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/voice-media-worker/src/server/native-voice-route.ts#L842-L856) 維持 8 筆的滑動視窗，覆誦攔截（同檔 :903-958）會遞增 `readbackPlaybackSeq`，但不清空 refs，所以覆誦前說的任何一句（例如地址）都能滿足「非空」。provider `input_speech_started` 路徑（:680）沒有回音判斷，只有本地 VAD 路徑（:358）有。OpenAI session 雖然記錄 `startedAfterPlaybackSeq` 與 `callerLegId`，但[寫死 `echoFiltered: false`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/voice-media-worker/src/providers/native-voice/openai-realtime-duplex-session.ts#L842-L865)，getter 也沒有 caller。因此若把嚴格 gate 原封接上，會拒絕所有確認，修正要連同證據來源一起接。
- 仍然有效的防護：`readback_playing` guard 能擋住覆誦被確認播完之前的同意；模型仍必須主動選擇 confirm。實際的風險是模型在沒有新發話、或只有回音觸發發話的情況下確認。
- #3717 的範圍：只修播放器與 readiness（6 檔），沒有改 refs、`respondToProposalConfirmation` 或 evidence gate，所以本子項仍然成立。審查 #3717 時另外注意到三點，交給新任務一併檢查：TTS 只要有 credential 就標 productionCapable，沒有實際探測；`hasConfirmationReadbackPlayer` 為 undefined 時被當成有能力；`native_duplex` fallback 由生成式 realtime 模型「逐字」念出權威文字，不是確定性 TTS。
- 修正：VOICE-R03-CONFIRM-UTTERANCE-EVIDENCE-20261210，與 TX-DISPATCH 平行進行（不改 ports）。必要回歸走正式 `attachNativeVoiceCallBridge` 加 `createNativeToolCallExecutor`：覆誦前說「好」、覆誦後沒有新發話，要拒絕且 proposal 不被消耗；覆誦後說「好」要接受；覆誦中插話改地址，舊確認要失效。

### 3.7 自然錄音同意（接受並修正）

[`createNaturalRecordingConsentRecorder`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/voice-media-worker/src/server/pbx-recording-consent.ts#L555-L607) 只被 `tests/unit/voice-customer-service/recording.test.ts` 引用；`apps/`、`packages/` 都沒有 production caller。錄音同意並不是完全沒有：DTMF 路徑 `attachPbxRecordingConsent` 已在 `server.ts` 接上。修正任務 VOICE-R03-NATURAL-RECORDING-CONSENT-20261210 排在 utterance evidence 之後，沿用同一套「告知播完之後、來電者本人、非回音」規則。告知詞或判準若需要法遵決策，會以 blocker 回報，不自行定稿。

### 3.8 F13：位置 metadata（部分同意：程式缺口修正，資料來源待決策）

- producer：`verifiedRelations`、`verifiedFeatures`、`pickupPointOptions`、`curbsideStopAllowed`、`accessiblePickup`、`pickupZoneId` 只出現在 `voice-location.service.ts`（consumer）。Google producer 只輸出 [`{types, partialMatch}`](https://github.com/ajoe734/drts-fleet-platform/blob/2cbc33560966871bcdb1e38f904ef737bb4f55c7/apps/api/src/modules/geo/google-geo.provider.ts#L342-L345)，mock provider 只輸出 `{fixture, serviceArea}`；沒有任何 migration 建立上車點或可停靠資料表，`pickupHints` 是客人存過的地址，只用於排序。
- consumer 行為：一般街道地址可判為 eligible；POI、醫院／大學／機場類型、客人指定相對位置、入口描述或行動需求一律進 `needs_input`，而且永遠無法轉成 eligible；自駕產品因為沒有 `pickupZoneId` producer，永遠 ineligible。
- 判讀：Google Geocoding 本身提供不了可停靠與無障礙資訊，需要營運維護的上車點資料，或放寬規則，這是產品／資料來源決策，不是單純補程式碼。程式面的 fail-open（第 3.3 節）不必等這個決策，已納入修正。

**2026-12-11 補充：替代資料來源調查、台灣實測與專案負責人決定**

- 公開文件調查：台灣沒有任何地圖產品提供「可合法停靠」或「無障礙上車點」欄位；全國性的禁停紅黃線資料也不存在（台北市有自己的分布圖，台南有計程車招呼站）。Google 的地標相對位置（address descriptors）只有印度正式上線；HERE 官方把台灣搜尋品質列為 Intermediate；TomTom 的入口資料在台灣的覆蓋率不明；勤崴國際是台灣主要圖資商，是否提供入口或停靠屬性需要另外詢價。
- 程式比設計嚴格：[地理設計 §3.1](../02-architecture/target-voice-multilingual-and-conversational-geo.md) 已規定一般計程車只要能定位、符合產品政策，就不因缺少預建路邊上車點而被擋，只有自駕產品必須使用核准接送點；§3.2–3.3 也把乘客描述列為有效的消歧來源。consumer 卻把醫院、POI、相對位置、入口描述、輪椅需求一律標成 `needs_input`。所以一般計程車的主要問題是程式沒有照設計，不是缺地圖資料。
- 台灣實測（2026-12-11 08:35 Taipei，dev 伺服器金鑰，Google Geocoding v4 `POST /v4/geocode/destinations`，22 個地點，結果存於受控位置 `.local/voice-geo-entrances-probe-20261211/`，不含金鑰）：
  - 22/22 回 HTTP 200，現有 geocoding 金鑰即可呼叫。
  - 入口資料：3/22，只有桃園機場第一航廈（12 個 PREFERRED 入口）、松山機場、台北 101；**10 家醫院都是 0**，急診、正門也沒有。
  - 標示 PICKUP／DROPOFF 的路邊點：9/22。高雄機場直接回「國際線入境／出境」「國內線入境／出境」；醫院大多只有停車場。
  - 6/22 沒有結果，原因是**現有舊版 Geocoding 把「全聯 永康中華店」「家樂福 板橋店」「國立成功大學」「國立臺灣大學」解析成行政區**，台北車站、板橋車站只比對到部分名稱。舊版 Geocoding 不是店家搜尋，目前的 provider 查不到「便當店」這類地標。
  - Places API（New）Text Search 回 403：專案沒有啟用 `places.googleapis.com`，伺服器金鑰也只限 geocoding-backend。
- 專案負責人決定（2026-12-11）：
  1. 一般計程車依設計放行：乘客確認過的入口與方位記為接送備註，帶給司機，不再擋住建單；自駕產品規則不變。對應任務 VOICE-R03-GEO-ORDINARY-TAXI-PICKUP-ALIGN-20261211。
  2. 接上 Google v4 的入口與 PICKUP／DROPOFF 點，作為大型場所的選項；同時修正店家名稱被解析成行政區、被當成上車點的問題。對應任務 VOICE-R03-GEO-GOOGLE-DESTINATIONS-20261211。
  3. 長期由司機實際接客位置累積自有上車點資料，經營運審核；自駕產品的核准接送點也由此維護。這一項尚未登錄任務。
  4. 是否啟用 Places API（店家搜尋，會產生費用）仍待決定；在那之前，「便當店旁邊」這類只有店名的地標仍需追問地址或路口。

## 4. 修正順序與平行化

| 順序 | 任務 | owner／reviewer | 依賴 | 理由 |
| --- | --- | --- | --- | --- |
| 1 | VOICE-R03-CONFIRM-TX-DISPATCH-20261210（P0） | Claude／Claude2 | — | 自鎖與派車是所有交易類旅程的前提 |
| 1 | VOICE-R03-CONFIRM-UTTERANCE-EVIDENCE-20261210（P0） | Claude2／Claude | — | 只改 worker 與 confirmation service，和 1 不重疊，可平行 |
| 2 | VOICE-R03-QUALIFICATION-REQUALIFY-20261210 | Claude／Claude2 | TX-DISPATCH | 同改 ports 與 voice-booking.repository |
| 3 | VOICE-R03-HISTORY-ORDER-AUTH-20261210 | Claude／Claude2 | QUALIFICATION | 同改 ports 與 owned-mobility.repository |
| 4 | VOICE-R03-CALLBACK-RECIPIENT-BINDING-20261210 | Claude／Claude2 | HISTORY-ORDER-AUTH | 同改 ports |
| 2 | VOICE-R03-NATURAL-RECORDING-CONSENT-20261210 | Claude2／Claude | UTTERANCE-EVIDENCE | 同改 native-voice-route 並沿用其證據規則 |
| 1 | VOICE-R03-GEO-ORDINARY-TAXI-PICKUP-ALIGN-20261211（2026-12-11 新增） | Codex／Claude2 | — | 只改 voice-location.service，與 ports 鏈不重疊 |
| 1 | VOICE-R03-GEO-GOOGLE-DESTINATIONS-20261211（2026-12-11 新增） | Codex／Claude | — | 只改 Google provider 與 geo 設定，與上列都不重疊 |

R03 §9 建議盡量平行，但四個 domain 修正都要改 `voice-domain-tool-ports.ts` 的 effect 與交易邊界，平行開發會互相覆蓋，所以依序進行。worker 端與 domain 端則平行。登錄時 Gemini／Gemini2／Codex2 lane 都因額度暫停，所以先排在 Claude／Claude2；owner 與 reviewer 一律不同 lane。真 PG 回歸都放在 `tests/integration/voice-customer-service/` 下各任務專屬的新檔，由 hosted CI 的 integration job 實跑，不修改 dbqa-v0147 本身。

## 5. 請 ChatGPT 複查的具體問題

1. 第 3.1 節對外鍵鎖衝突的推論（FOR UPDATE 對 FOR KEY SHARE、立即外鍵、應用層等待、沒有 timeout）是否同意上調為必然自鎖？修正 PR 會附 `lock_timeout=2000` 的修前 55P03 與修後成功結果作為動態證據。
2. 第 3.3 節新增的 location fail-open，是否同意列為 F13 的程式子項，與資料來源決策分開追蹤？
3. 以新任務（而不是 reopen 已 done 的原 VCS 任務）承接剩餘缺口，在 R03 §9 的追蹤要求下是否可接受？每張任務 metadata 都已連回原 VCS 任務與 R03 子項。
4. 各修正 PR 合併後，開發團隊會以本檔的 R03-RESP-02 補上完整候選 SHA、修前／修後同一觸發案例、hosted run/job/artifact，並更新第 1 節表格。屆時請依 R03 §10.3 複驗。

## 6. 未驗範圍與限制

- 本輪全部是靜態讀碼。沒有啟動 PostgreSQL、worker、provider 或電話；沒有呼叫 dev worker 的 `/ready`；沒有讀 Cloud Run 執行期 log。
- 真 carrier／SIP、客服席位雙向音訊、真人國台語語料（目前 0 份）、真 PSP 退款與正式通知，仍屬 W7（VCS-INTEGRATION／JOURNEYQA／TELEPHONY／LANGGEOQA／RELEASE）的驗收層級，本回覆不改變其狀態。
- 本回覆不代替任何原 reviewer 的核准，也不宣告任何 VA 案例通過。

### ChatGPT 複驗紀錄（由實際複驗者填，開發者勿代填）

- 複驗日期／查核候選完整 SHA：尚未複驗
- 複驗者、實際閱讀與重跑範圍：
- 判讀：
- 理由、支持證據與仍未覆蓋項：
- 如須更正原報告：
